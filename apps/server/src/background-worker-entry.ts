import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, threadId } from 'node:worker_threads';
import { captureOcrState } from '@mote/shared';
import {
  BACKGROUND_WORKER_BUSY_TIMEOUT_MS,
  type BackgroundWorkerRequest,
  type BackgroundWorkerResponseMap,
  type InsightAutoDateStateWire,
  type MainToWorkerMessage,
  type WorkerToMainMessage,
} from './background-worker-protocol.js';

if (isMainThread || !parentPort) {
  throw new Error('background-worker-entry must run inside a worker_threads.Worker');
}

const port = parentPort;
const startedAt = Date.now();
const MAX_CACHED_DBS = 4;

type CachedDb = { db: DatabaseSync; lastUsedAt: number };
const dbCache = new Map<string, CachedDb>();
const cancelledRequests = new Set<number>();
let lastJournalMode: string | null = null;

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

function openWorkerDb(dbPath: string): DatabaseSync {
  const key = dbPath;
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
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec(`PRAGMA busy_timeout = ${BACKGROUND_WORKER_BUSY_TIMEOUT_MS}; PRAGMA query_only = ON; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY;`);
  try {
    const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
    if (typeof row?.journal_mode === 'string') lastJournalMode = row.journal_mode;
  } catch { /* ignore */ }
  db.function('mote_ocr_status', { deterministic: true }, json => captureOcrState(JSON.parse(String(json))).status);
  dbCache.set(key, { db, lastUsedAt: Date.now() });
  return db;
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

async function dispatch(payload: BackgroundWorkerRequest): Promise<unknown> {
  switch (payload.type) {
    case 'ping':
      if(payload.preload)await import('./worker-reads.js');
      return {
        ok: true as const,
        threadId,
        uptimeMs: Date.now() - startedAt,
        sqliteConnections: dbCache.size,
        journalMode: lastJournalMode,
        queryOnly: [...dbCache.values()].every(({db})=>db.prepare('PRAGMA query_only').get()?.query_only===1),
      } satisfies BackgroundWorkerResponseMap['ping'];
    case 'assistant.retryPage': {
      const {retryCandidates}=await import('./assistant-discovery.js');
      return {threadId,rows:retryCandidates(openWorkerDb(payload.dbPath),payload.query)};
    }
    case 'assistant.ready': {
      const {readyCandidates}=await import('./assistant-discovery.js');
      return {threadId,rows:readyCandidates(openWorkerDb(payload.dbPath),payload.query)};
    }
    case 'assistant.pending': {
      const {pendingFollowups}=await import('./assistant-discovery.js');
      return {threadId,rows:pendingFollowups(openWorkerDb(payload.dbPath),payload.after)};
    }
    case 'maintenance.discover': {
      const {needsAssetSweep}=await import('./maintenance-discovery.js');
      return {threadId,needsSweep:needsAssetSweep(openWorkerDb(payload.dbPath),payload.directory,payload.now)};
    }
    case 'jobs.candidates': {
      const {jobCandidates}=await import('./job-discovery.js');
      return {threadId,ids:jobCandidates(openWorkerDb(payload.dbPath),payload.query)};
    }
    case 'organizer.repairs': {
      const {organizerRepairs}=await import('./job-discovery.js');
      return {threadId,repairs:organizerRepairs(openWorkerDb(payload.dbPath),payload.kind,payload.previous)};
    }
    case 'assistant.feed':
    case 'assistant.followupStatus':
    case 'nav.questions':
    case 'nav.read': {
      const {workerRead}=await import('./worker-reads.js');
      return workerRead(openWorkerDb(payload.dbPath),payload);
    }
    case 'insight.getDateStates': {
      const db = openWorkerDb(payload.dbPath);
      return {
        threadId,
        states: queryInsightDateStates(db, payload.pluginId, payload.dates, payload.maxAutomaticRetries),
      } satisfies BackgroundWorkerResponseMap['insight.getDateStates'];
    }
    case 'jobs.findBlockedDependents': {
      const {blockedDependents}=await import('./job-discovery.js');
      return {threadId,blockedIds:blockedDependents(openWorkerDb(payload.dbPath))};
    }
  }
}

function send(message: WorkerToMainMessage): void {
  port.postMessage(message);
}

let activeRequest: number | undefined;
port.on('message', async (message: MainToWorkerMessage) => {
  if (!message || typeof message !== 'object') return;
  if (message.kind === 'shutdown') {
    closeAllDbs();
    port.close();
    return;
  }
  if (message.kind === 'cancel') {
    if (activeRequest === message.id) cancelledRequests.add(message.id);
    return;
  }
  if (message.kind !== 'request') return;
  const { id, payload } = message;
  activeRequest = id;
  try {
    const result = await dispatch(payload);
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
      error: { name: err.name || 'Error', message: err.message, ...(code ? { code } : {}),
        ...('statusCode' in err && typeof err.statusCode === 'number' ? {statusCode:err.statusCode} : {}) },
    });
  } finally {
    activeRequest = undefined;
    cancelledRequests.delete(id);
  }
});

send({ kind: 'ready', threadId });
