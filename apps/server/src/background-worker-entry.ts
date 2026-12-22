import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, threadId } from 'node:worker_threads';
import { captureOcrState, type CaptureRecord } from '@mote/shared';
import {
  BACKGROUND_WORKER_BUSY_TIMEOUT_MS,
  type BackgroundWorkerRequest,
  type BackgroundWorkerResponseMap,
  type InsightAutoDateStateWire,
  type MainToWorkerMessage,
  type SpendingDayBatchPlanWire,
  type WorkerToMainMessage,
} from './background-worker-protocol.js';
import type { EvidenceStore } from './evidence-store.js';
import { FactStreamReader } from './fact-stream.js';
import { centralOcrState } from './plugins/central-ocr-state.js';
import { CAPTURE_ITEM_SQL, CAPTURE_ROW_COLS, sourceCaptureCurrentSql } from './unified-storage.js';
import type { VectorScan } from './vector-work.js';
import { decodeVector, vectorDigest } from './vector-codec.js';

if (isMainThread || !parentPort) {
  throw new Error('background-worker-entry must run inside a worker_threads.Worker');
}

const port = parentPort;
const startedAt = Date.now();
const MAX_CACHED_DBS = 4;

type DbMode = 'ro' | 'rw';
type CachedDb = { db: DatabaseSync; path: string; mode: DbMode; lastUsedAt: number };
type ItemRow = {
  id: string;
  json: string;
  received_at: string;
  blob_hash: string | null;
  mime: string | null;
  index_status: CaptureRecord['indexingStatus'];
  summary: string | null;
};

const dbCache = new Map<string, CachedDb>();
const cancelledRequests = new Set<number>();
let lastJournalMode: string | null = null;

function cacheKey(dbPath: string, mode: DbMode): string {
  return `${mode}:${dbPath}`;
}

function closeDbEntry(entry: CachedDb): void {
  try {
    if (entry.db.isTransaction) entry.db.exec('ROLLBACK');
  } catch { /* ignore */ }
  try {
    entry.db.close();
  } catch { /* ignore */ }
}

function closeAllDbs(): void {
  for (const entry of dbCache.values()) closeDbEntry(entry);
  dbCache.clear();
}

function openWorkerDb(dbPath: string, mode: DbMode = 'ro'): DatabaseSync {
  const key = cacheKey(dbPath, mode);
  const existing = dbCache.get(key);
  if (existing) {
    existing.lastUsedAt = Date.now();
    return existing.db;
  }
  if (dbCache.size >= MAX_CACHED_DBS) {
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [entryKey, entry] of dbCache) {
      if (!entry.db.isTransaction && entry.lastUsedAt < oldestAt) {
        oldestAt = entry.lastUsedAt;
        oldestKey = entryKey;
      }
    }
    if (oldestKey) {
      const oldest = dbCache.get(oldestKey)!;
      dbCache.delete(oldestKey);
      closeDbEntry(oldest);
    }
  }
  const db = mode === 'ro' ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  if (mode === 'ro') {
    db.exec(`PRAGMA busy_timeout = ${BACKGROUND_WORKER_BUSY_TIMEOUT_MS}; PRAGMA query_only = ON; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY;`);
  } else {
    db.exec(`PRAGMA busy_timeout = ${BACKGROUND_WORKER_BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY;`);
  }
  try {
    const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
    if (typeof row?.journal_mode === 'string') lastJournalMode = row.journal_mode;
  } catch { /* ignore */ }
  db.function('mote_ocr_status', { deterministic: true }, json => captureOcrState(JSON.parse(String(json))).status);
  dbCache.set(key, { db, path: dbPath, mode, lastUsedAt: Date.now() });
  return db;
}

function hashInsightInputs(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function notificationEvidenceText(record: Pick<CaptureRecord, 'source' | 'ocrText' | 'metadata'>): string {
  if (record.source !== 'notification' || !record.metadata?.notification) return record.ocrText;
  return JSON.stringify({ notification: record.metadata.notification, ...(record.ocrText ? { capturedText: record.ocrText } : {}) });
}

function normalizeOcrOutput(kind: string, json: string): string | undefined {
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    if (kind === 'perception_result') return JSON.stringify(value);
    if (kind !== 'image_product' || value.kind !== 'ocr') return undefined;
    const transcript = value.payload as { segments?: Array<{ text?: unknown }> } | undefined;
    if (!transcript || !Array.isArray(transcript.segments)) return undefined;
    const text = transcript.segments.map(segment => typeof segment.text === 'string' ? segment.text : '').filter(Boolean).join('\n');
    const { payload: _, ...metadata } = value;
    return JSON.stringify({ ...metadata, text, transcript });
  } catch {
    return undefined;
  }
}

function assembleCaptureRecord(
  row: ItemRow,
  ocrJson: string | undefined,
  jobs: Array<{ kind: unknown; state: unknown; error: unknown }>,
  snapshotIndexJson: string | undefined,
  perceptionEnabled: boolean,
): CaptureRecord {
  const ocr = ocrJson ? JSON.parse(ocrJson) as Record<string, unknown> : undefined;
  const original = JSON.parse(row.json) as CaptureRecord;
  original.ocrText = notificationEvidenceText(original);
  if (snapshotIndexJson && original.provenance?.document) {
    (original.provenance.document as Record<string, unknown>).fileIndex = JSON.parse(snapshotIndexJson);
  }
  const ocrJob = !original.ocrText && captureOcrState(original).status === 'disabled'
    ? jobs.find(j => j.kind === 'ocr')
    : undefined;
  const { transcript: _, text: ocrText, ...ocrMetadata } = ocr ?? {};
  return {
    ...original,
    ...(ocr
      ? { ocrText: typeof ocrText === 'string' ? ocrText : '', ocr: { status: 'completed', updatedAt: ocr.generatedAt } }
      : ocrJob
        ? { ocr: centralOcrState({ state: String(ocrJob.state), error: ocrJob.error === null ? null : String(ocrJob.error) }, perceptionEnabled) }
        : {}),
    ...(ocr
      ? { perception: { results: [{ kind: 'ocr', ...ocrMetadata, textLength: typeof ocrText === 'string' ? ocrText.length : 0 }], layers: ['L1'] } }
      : {}),
    ...(row.blob_hash ? { perceptionJobs: jobs } : {}),
    receivedAt: row.received_at,
    blobHash: row.blob_hash,
    imageMime: row.mime,
    indexingStatus: row.index_status,
    ...(row.summary ? { summary: row.summary } : {}),
  } as CaptureRecord;
}

function createReadOnlyFactReader(db: DatabaseSync, excludedSourceIds: readonly string[]): FactStreamReader {
  const perceptionEnabled = (): boolean => {
    try {
      const row = db.prepare("SELECT json_extract(value,'$.enabled') AS enabled FROM runtime_state WHERE key='perception-effective'").get() as { enabled?: unknown } | undefined;
      return row?.enabled !== 0;
    } catch {
      return true;
    }
  };
  const hasTable = (name: string): boolean =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

  const readRecords = (rows: readonly ItemRow[]): CaptureRecord[] => {
    if (!rows.length) return [];
    const enabled = perceptionEnabled();
    const hasOutputs = hasTable('item_outputs');
    const hasPipelineQueue = hasTable('pipeline_work_queue');
    const ocrById = new Map<string, string>();
    const snapshotById = new Map<string, string>();
    const jobsById = new Map<string, Array<{ kind: unknown; state: unknown; error: unknown }>>();
    const uniqueIds = [...new Set(rows.map(row => row.id))];
    const blobRowIds = [...new Set(rows.filter(row => Boolean(row.blob_hash)).map(row => row.id))];

    if (hasOutputs) {
      const ocrStmt = db.prepare(
        "SELECT item_id AS capture_id,kind,metadata_json AS json FROM item_outputs WHERE item_id IN (SELECT value FROM json_each(?)) AND current=1 AND ((kind='perception_result' AND revision='ocr') OR (kind='image_product' AND json_extract(metadata_json,'$.kind')='ocr')) ORDER BY CASE kind WHEN 'perception_result' THEN 0 ELSE 1 END",
      );
      const snapshotStmt = db.prepare(
        "SELECT item_id AS capture_id,metadata_json AS json FROM item_outputs WHERE item_id IN (SELECT value FROM json_each(?)) AND kind='file_snapshot_index'",
      );
      for (let offset = 0; offset < uniqueIds.length; offset += 500) {
        const chunk = JSON.stringify(uniqueIds.slice(offset, offset + 500));
        for (const row of ocrStmt.all(chunk) as Array<{ capture_id: string; kind: string; json: string }>) {
          const id = String(row.capture_id);
          if (ocrById.has(id)) continue;
          const normalized = normalizeOcrOutput(String(row.kind), String(row.json));
          if (normalized) ocrById.set(id, normalized);
        }
        for (const row of snapshotStmt.all(chunk) as Array<{ capture_id: string; json: string }>) {
          snapshotById.set(String(row.capture_id), String(row.json));
        }
      }
    }

    if (blobRowIds.length && hasPipelineQueue) {
      const jobsStmt = db.prepare(
        "SELECT item_id AS capture_id,revision AS kind,content_text AS state,json_extract(metadata_json,'$.error') AS error FROM pipeline_work_queue WHERE item_id IN (SELECT value FROM json_each(?)) AND kind='perception_job' AND revision='ocr'",
      );
      for (let offset = 0; offset < blobRowIds.length; offset += 500) {
        const chunk = JSON.stringify(blobRowIds.slice(offset, offset + 500));
        for (const row of jobsStmt.all(chunk) as Array<{ capture_id: string; kind: unknown; state: unknown; error: unknown }>) {
          const id = String(row.capture_id);
          let list = jobsById.get(id);
          if (!list) {
            list = [];
            jobsById.set(id, list);
          }
          list.push({ kind: row.kind, state: row.state, error: row.error });
        }
      }
    }

    return rows.map(row =>
      assembleCaptureRecord(
        row,
        ocrById.get(row.id),
        row.blob_hash ? jobsById.get(row.id) ?? [] : [],
        snapshotById.get(row.id),
        enabled,
      ),
    );
  };

  const storeView: Pick<EvidenceStore, 'db' | 'currentEvidenceIds' | 'evidence'> = {
    db,
    currentEvidenceIds(ids: readonly string[]): Set<string> {
      if (!ids.length) return new Set();
      const unique = [...new Set(ids)];
      const found = new Set<string>();
      const stmt = db.prepare(
        `SELECT id FROM items WHERE ${CAPTURE_ITEM_SQL} AND id IN (SELECT value FROM json_each(?)) AND ${sourceCaptureCurrentSql('items.id')}`,
      );
      for (let i = 0; i < unique.length; i += 500) {
        for (const row of stmt.all(JSON.stringify(unique.slice(i, i + 500))) as Array<{ id: string }>) {
          found.add(String(row.id));
        }
      }
      return found;
    },
    evidence(ids: string[]): CaptureRecord[] {
      if (!ids.length) return [];
      const rows = db
        .prepare(`SELECT ${CAPTURE_ROW_COLS} FROM items WHERE ${CAPTURE_ITEM_SQL} AND id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify([...new Set(ids)])) as unknown as ItemRow[];
      const byId = new Map(rows.map(row => [row.id, row]));
      return readRecords(ids.map(id => byId.get(id)).filter((row): row is ItemRow => Boolean(row)));
    },
  };

  return new FactStreamReader(storeView, { getExcludedSourceIds: () => excludedSourceIds });
}

function queryInsightDateStates(
  db: DatabaseSync,
  pluginId: string,
  dates: readonly string[],
  maxAutomaticRetries: number,
): Array<[string, InsightAutoDateStateWire]> {
  if (!dates.length) return [];
  const hasJobs = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get());
  if (!hasJobs) return [];
  const sorted = [...dates].sort();
  const rows = db.prepare(`
    SELECT id, state, input FROM jobs
    WHERE kind = 'plugin.insight.analyze' AND json_extract(input, '$.pluginId') = ?
      AND json_extract(input, '$.date') BETWEEN ? AND ?
    ORDER BY rowid ASC
  `).all(pluginId, sorted[0]!, sorted[sorted.length - 1]!) as Array<{ id: string; state: string; input: string }>;
  const wanted = new Set(dates);
  const latest = new Map<string, { id: string; state: string }>();
  for (const row of rows) {
    let date = '';
    try {
      date = String((JSON.parse(row.input) as { date?: unknown }).date ?? '');
    } catch {
      continue;
    }
    if (wanted.has(date)) latest.set(date, { id: row.id, state: row.state });
  }
  const failedIds = [...latest.values()].filter(step => step.state === 'failed').map(step => step.id);
  const exhausted = new Set<string>();
  const hasRetries = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plugin_insight_auto_retries'").get());
  if (failedIds.length && hasRetries) {
    const retries = db.prepare(`
      SELECT step_id FROM plugin_insight_auto_retries
      WHERE retry_count >= ? AND step_id IN (${failedIds.map(() => '?').join(',')})
    `).all(maxAutomaticRetries, ...failedIds) as Array<{ step_id: string }>;
    for (const retry of retries) exhausted.add(retry.step_id);
  }
  const out: Array<[string, InsightAutoDateStateWire]> = [];
  for (const [date, step] of latest) {
    if (step.state === 'waiting' || step.state === 'running') out.push([date, 'pending']);
    else if (step.state === 'failed' && exhausted.has(step.id)) out.push([date, 'failed']);
  }
  return out;
}

function runVectorScan(
  requestId: number,
  request: Extract<BackgroundWorkerRequest, { type: 'vector.scan' }>,
): BackgroundWorkerResponseMap['vector.scan'] {
  const db = openWorkerDb(request.dbPath, 'ro');
  const norm = Math.hypot(...request.vector);
  const scans: VectorScan[] = [];
  db.exec('BEGIN');
  try {
    for (const query of request.queries) {
      if (cancelledRequests.has(requestId)) {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      const best: Array<{ id: string; score: number; embedding: unknown }> = [];
      let scanned = 0;
      let invalid = 0;
      const iterator = db.prepare(query.sql).iterate(...query.values);
      try {
        for (const row of iterator) {
          if ((scanned & 511) === 0 && cancelledRequests.has(requestId)) {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          }
          scanned++;
          const vector = decodeVector(row.embedding);
          if (!vector || vector.length !== request.vector.length) {
            invalid++;
            continue;
          }
          let product = 0;
          let squared = 0;
          let finite = true;
          for (let i = 0; i < vector.length; i++) {
            const value = vector[i]!;
            if (!Number.isFinite(value)) {
              finite = false;
              break;
            }
            product += value * request.vector[i]!;
            squared += value * value;
          }
          if (!finite || !norm || !squared) {
            invalid++;
            continue;
          }
          const score = product / (Math.sqrt(squared) * norm);
          if (!Number.isFinite(score)) {
            invalid++;
            continue;
          }
          const item = { id: String(row.id), score, embedding: row.embedding };
          const last = best.at(-1);
          if (best.length >= request.limit && last && (item.score < last.score || item.score === last.score && item.id.localeCompare(last.id) >= 0)) {
            continue;
          }
          best.push(item);
          best.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
          if (best.length > request.limit) best.pop();
        }
      } finally {
        iterator.return?.();
      }
      scans.push({
        candidates: best.map(({ id, score, embedding }) => ({
          id,
          score,
          embeddingHash: vectorDigest(embedding),
        })),
        coverage: { candidateLimit: null, scanned, invalid, bounded: false, selection: 'all_indexed_within_scope' },
      });
    }
    db.exec('COMMIT');
    return { threadId, scans };
  } catch (error) {
    if (db.isTransaction) try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

function runGatherSpendingDay(
  request: Extract<BackgroundWorkerRequest, { type: 'insight.gatherSpendingDay' }>,
): BackgroundWorkerResponseMap['insight.gatherSpendingDay'] {
  const db = openWorkerDb(request.dbPath, 'ro');
  db.exec('BEGIN');
  try {
    const reader = createReadOnlyFactReader(db, request.excludedSourceIds);
    const { dated, undated, totalMatched } = reader.queryDay({
      date: request.date,
      timeZone: request.timeZone,
      sources: ['notification', 'ui_page', 'screen', 'note', 'file'],
      timeMode: 'event_or_added',
      maxDated: request.maxDated ?? 200,
      maxUndated: request.undatedImportPolicy === 'exclude' ? 0 : (request.maxUndated ?? 8),
    });
    const facts = [...dated, ...undated].filter(fact => Boolean(fact.text.trim()));
    db.exec('COMMIT');
    return { threadId, facts, totalMatched };
  } catch (error) {
    if (db.isTransaction) try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

function runPlanSpendingBatch(
  requestId: number,
  request: Extract<BackgroundWorkerRequest, { type: 'insight.planSpendingBatch' }>,
): BackgroundWorkerResponseMap['insight.planSpendingBatch'] {
  const db = openWorkerDb(request.dbPath, 'ro');
  db.exec('BEGIN');
  try {
    const dateStates = request.onlyUnscanned
      ? new Map(queryInsightDateStates(db, request.pluginId, request.dates, request.maxAutomaticRetries ?? 3))
      : new Map<string, InsightAutoDateStateWire>();
    const hasAutoState = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plugin_insight_auto_state'").get());
    const stateStmt = hasAutoState
      ? db.prepare('SELECT input_hash FROM plugin_insight_auto_state WHERE plugin_id = ? AND date = ?')
      : undefined;
    const reader = createReadOnlyFactReader(db, request.excludedSourceIds);
    const plans: SpendingDayBatchPlanWire[] = [];

    for (const date of request.dates) {
      if (cancelledRequests.has(requestId)) {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      const skippedState = dateStates.get(date);
      if (skippedState) {
        plans.push({
          date,
          hasEvidence: false,
          inputHash: '',
          evidenceIds: [],
          alreadyAnalyzed: false,
          skippedState,
        });
        continue;
      }
      const { dated, undated } = reader.queryDay({
        date,
        timeZone: request.timeZone,
        sources: ['notification', 'ui_page', 'screen', 'note', 'file'],
        timeMode: 'event_or_added',
        maxDated: request.maxDated ?? 200,
        maxUndated: request.undatedImportPolicy === 'exclude' ? 0 : (request.maxUndated ?? 8),
      });
      const dayFacts = [...dated, ...undated].filter(fact => Boolean(fact.text.trim()));
      if (!dayFacts.length) {
        plans.push({
          date,
          hasEvidence: false,
          inputHash: '',
          evidenceIds: [],
          alreadyAnalyzed: false,
        });
        continue;
      }
      const inputHash = hashInsightInputs([
        request.undatedImportPolicy,
        request.minAmount,
        dayFacts.map(f => [f.id, f.occurredAt, f.text.slice(0, 160)]),
      ]);
      const analyzedRow = stateStmt?.get(request.pluginId, date) as { input_hash?: string } | undefined;
      plans.push({
        date,
        hasEvidence: true,
        inputHash,
        evidenceIds: dayFacts.map(f => f.id),
        alreadyAnalyzed: analyzedRow?.input_hash === inputHash,
        ...(request.includeFacts ? { facts: dayFacts } : {}),
      });
    }
    db.exec('COMMIT');
    return { threadId, plans };
  } catch (error) {
    if (db.isTransaction) try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

function runFindBlockedDependents(
  request: Extract<BackgroundWorkerRequest, { type: 'jobs.findBlockedDependents' }>,
): BackgroundWorkerResponseMap['jobs.findBlockedDependents'] {
  const db = openWorkerDb(request.dbPath, 'ro');
  const hasJobs = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get());
  if (!hasJobs) return { threadId, blockedIds: [] };
  db.exec('BEGIN');
  try {
    const waiting = db.prepare("SELECT id,depends_on FROM jobs WHERE state='waiting' AND depends_on!='[]'").all() as Array<{ id: string; depends_on: string }>;
    if (!waiting.length) {
      db.exec('COMMIT');
      return { threadId, blockedIds: [] };
    }
    const waitingIds = new Set<string>();
    const dependents = new Map<string, string[]>();
    const externalParents = new Set<string>();
    for (const row of waiting) waitingIds.add(row.id);
    for (const row of waiting) {
      let deps: unknown;
      try {
        deps = JSON.parse(row.depends_on);
      } catch {
        continue;
      }
      if (!Array.isArray(deps)) continue;
      for (const raw of deps) {
        if (typeof raw !== 'string') continue;
        let list = dependents.get(raw);
        if (!list) {
          list = [];
          dependents.set(raw, list);
        }
        list.push(row.id);
        if (!waitingIds.has(raw)) externalParents.add(raw);
      }
    }
    if (!externalParents.size) {
      db.exec('COMMIT');
      return { threadId, blockedIds: [] };
    }
    const blockedParents = db.prepare(
      "SELECT id FROM jobs WHERE state IN ('failed','blocked','cancelled','superseded') AND id IN (SELECT value FROM json_each(?))",
    ).all(JSON.stringify([...externalParents])) as Array<{ id: string }>;
    db.exec('COMMIT');
    if (!blockedParents.length) return { threadId, blockedIds: [] };
    const queue = blockedParents.map(row => row.id);
    const blockedWaiting = new Set<string>();
    for (let i = 0; i < queue.length; i++) {
      const children = dependents.get(queue[i]!);
      if (!children) continue;
      for (const childId of children) {
        if (blockedWaiting.has(childId)) continue;
        blockedWaiting.add(childId);
        queue.push(childId);
      }
    }
    return { threadId, blockedIds: [...blockedWaiting] };
  } catch (error) {
    if (db.isTransaction) try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

function dispatch(id: number, payload: BackgroundWorkerRequest): unknown {
  switch (payload.type) {
    case 'ping':
      return {
        ok: true as const,
        threadId,
        uptimeMs: Date.now() - startedAt,
        sqliteConnections: dbCache.size,
        journalMode: lastJournalMode,
      } satisfies BackgroundWorkerResponseMap['ping'];
    case 'vector.scan':
      return runVectorScan(id, payload);
    case 'insight.getDateStates': {
      const db = openWorkerDb(payload.dbPath, 'ro');
      return {
        threadId,
        states: queryInsightDateStates(db, payload.pluginId, payload.dates, payload.maxAutomaticRetries),
      } satisfies BackgroundWorkerResponseMap['insight.getDateStates'];
    }
    case 'insight.gatherSpendingDay':
      return runGatherSpendingDay(payload);
    case 'insight.planSpendingBatch':
      return runPlanSpendingBatch(id, payload);
    case 'jobs.findBlockedDependents':
      return runFindBlockedDependents(payload);
  }
}

function send(message: WorkerToMainMessage): void {
  port.postMessage(message);
}

port.on('message', (message: MainToWorkerMessage) => {
  if (!message || typeof message !== 'object') return;
  if (message.kind === 'shutdown') {
    closeAllDbs();
    port.close();
    return;
  }
  if (message.kind === 'cancel') {
    cancelledRequests.add(message.id);
    return;
  }
  if (message.kind !== 'request') return;
  const { id, payload } = message;
  try {
    const result = dispatch(id, payload);
    send({ kind: 'result', id, threadId, result });
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined;
    send({
      kind: 'error',
      id,
      threadId,
      error: { name: err.name || 'Error', message: err.message, ...(code ? { code } : {}) },
    });
  } finally {
    cancelledRequests.delete(id);
  }
});

send({ kind: 'ready', threadId });
