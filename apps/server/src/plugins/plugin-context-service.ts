import type { DatabaseSync } from 'node:sqlite';
import { Context, Service } from '@deepseek-ai/cordis';
import { moteConversationSourceId, resolveCaptureEventTime, type CaptureRecord, type EventTimeBasis } from '@mote/shared';
import {
  normalizeCaptureFact,
  readExcludedSourceIds,
  type DurationFact,
  type FactDayQuery,
  type FactDayResult,
  type FactRangeSummary,
  type FactStreamQuery,
  type FactStreamReader,
  type FactWindow,
  type NormalizedFact,
} from '../fact-stream.js';
import { availableFileAttachmentSql, readableFileSql } from '../file-access.js';
import { hydrateDerivedCaptureText, listAllShadowedIds } from '../ingest-adapters.js';
import { ASSISTANT_REVISION, LIBRARY_REVISION, readProjectionRevision } from '../projection-revisions.js';
import { readDailyEvidenceStats, type DailyEvidenceCountRow } from '../daily-evidence-stats.js';
import { hasUnmaterializedMemoryRows } from '../memory-storage-schema.js';
import { localDayUtcBounds } from './insight-dates.js';

function spreadFacts(facts: readonly NormalizedFact[], cap: number): NormalizedFact[] {
  if (facts.length <= cap) return [...facts];
  if (cap <= 0) return [];
  const high = facts.filter(fact => fact.source === 'notification' || fact.source === 'note');
  const regular = facts.filter(fact => fact.source !== 'notification' && fact.source !== 'note');
  const selected = high.slice(0, cap);
  const remaining = cap - selected.length;
  if (high.length > cap) {
    const step = high.length / cap;
    return Array.from({ length: cap }, (_, index) => high[Math.min(high.length - 1, Math.floor(index * step))]!);
  }
  if (regular.length && remaining > 0) {
    const step = regular.length / remaining;
    for (let index = 0; index < remaining; index++) selected.push(regular[Math.min(regular.length - 1, Math.floor(index * step))]!);
  }
  return selected;
}

export interface VisibleCaptureSummary {
  readonly id: string;
  readonly timestamp: string;
  readonly eventTimeBasis: EventTimeBasis;
  readonly source: string;
  readonly mime: string | null;
  readonly contentRole: string | null;
  readonly appName: string;
  readonly windowTitle: string;
  readonly ocrText: string;
  readonly summary: string | null;
  readonly mood: string;
}

export interface ConversationTurnSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly question: string;
}

export interface HistoricalMemorySummary {
  readonly id: string;
  readonly eventIso: string;
  readonly eventTimeBasis: EventTimeBasis;
  readonly title: string;
  readonly statement: string;
}

export interface MoteContextServiceDeps {
  readonly db: DatabaseSync;
  readonly facts: FactStreamReader;
  readonly defaultTimeZone?: (explicit?: string) => string;
  readonly getExcludedSourceIds?: () => readonly string[];
}

function normalizeBasis(raw: string | null | undefined, fallback: EventTimeBasis = 'occurred'): EventTimeBasis {
  if (raw === 'occurred' || raw === 'recorded' || raw === 'scheduled' || raw === 'observed' || raw === 'inferred' || raw === 'unknown') {
    return raw;
  }
  return fallback;
}

function resolveMemoryIso(row: { event_time_start?: string | null; sort_at?: number | null; created_at: string; valid_from?: string | null }): string {
  if (row.event_time_start && Number.isFinite(Date.parse(row.event_time_start))) {
    return new Date(Date.parse(row.event_time_start)).toISOString();
  }
  if (row.valid_from && Number.isFinite(Date.parse(row.valid_from))) {
    return new Date(Date.parse(row.valid_from)).toISOString();
  }
  if (typeof row.sort_at === 'number' && Number.isFinite(row.sort_at) && row.sort_at > 0) {
    return new Date(row.sort_at).toISOString();
  }
  return row.created_at;
}

function memoryTouchesExcluded(memoryJson: string, excluded: ReadonlySet<string>): boolean {
  if (!excluded.size) return false;
  try {
    const parsed = JSON.parse(memoryJson) as { evidence?: Array<{ sourceId?: unknown; deviceId?: unknown }> };
    if (!Array.isArray(parsed.evidence)) return false;
    for (const item of parsed.evidence) {
      if (!item || typeof item !== 'object') continue;
      const sourceId = typeof item.sourceId === 'string' && item.sourceId
        ? item.sourceId
        : typeof item.deviceId === 'string' && item.deviceId
          ? `device:${item.deviceId}`
          : undefined;
      if (sourceId && excluded.has(sourceId)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export interface MoteContextPort {
  defaultTimeZone(explicit?: string): Promise<string>;
  excludedSourceIds(): Promise<readonly string[]>;
  readRevision?(): Promise<string>;
  queryFacts(query?: FactStreamQuery): Promise<NormalizedFact[]>;
  queryDayFacts(query: FactDayQuery): Promise<FactDayResult>;
  durationFacts(args: { after: string; before: string }): Promise<DurationFact[]>;
  durationFactsByDay(args: { from: string; to: string; timeZone: string }): Promise<Array<DurationFact & { date: string }>>;
  factWindows(args?: { after?: string; before?: string; windowMinutes?: number; deviceId?: string; limit?: number }): Promise<FactWindow[]>;
  summarizeFactRange(args: { after: string; before: string; deviceId?: string; windowMinutes?: number }): Promise<FactRangeSummary>;
  queryDailyEvidence?(args: { startDate: string; endDate: string; timeZone: string }): Promise<DailyEvidenceCountRow[]>;
  queryVisibleCaptures(args: {
    readonly after: string;
    readonly before: string;
    readonly excludeActivityAndDeviceEvents?: boolean;
    readonly includeText?: boolean;
    readonly limit?: number;
  }): Promise<VisibleCaptureSummary[]>;
  queryConversationTurns(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
  }): Promise<ConversationTurnSummary[]>;
  queryHistoricalMemories(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
  }): Promise<HistoricalMemorySummary[]>;
}

/** Pure async, JSON-serializable, policy-enforcing read-only context facade for
 * Cordis plugins. Enforces `excludedSourceIds`, privacy flags, and currentness
 * without ever exposing a raw SQLite handle. In Phase 2 (T4-2), its internals
 * switch directly to `ContextReadService` with zero plugin API changes. */
export class MoteContextService extends Service implements MoteContextPort {
  private readonly db: DatabaseSync;
  private readonly facts: FactStreamReader;
  private readonly resolveTz: (explicit?: string) => string;
  private readonly getExcluded?: () => readonly string[];

  constructor(ctx: Context, deps: MoteContextServiceDeps) {
    super(ctx, 'moteContext');
    this.db = deps.db;
    this.facts = deps.facts;
    this.resolveTz = deps.defaultTimeZone ?? (explicit => explicit?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    this.getExcluded = deps.getExcludedSourceIds;
  }

  private hasColumn(table: string, col: string): boolean {
    try {
      return (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col);
    } catch {
      return false;
    }
  }

  private hasTable(name: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  }

  private readExcluded(): string[] {
    const raw = this.getExcluded ? this.getExcluded() : readExcludedSourceIds(this.db);
    if (!raw.length) return [];
    return [...new Set(raw.filter(id => typeof id === 'string' && id.length > 0))];
  }

  private visibleCaptureClauses(excludeActivityAndDeviceEvents: boolean): string[] {
    const clauses = [
      'items.fingerprint IS NOT NULL',
      'items.deleted_at IS NULL',
      'items.privacy_excluded = 0',
    ];
    if (excludeActivityAndDeviceEvents) {
      clauses.push("COALESCE(items.privacy_collection, 'content') != 'activity'");
      clauses.push("COALESCE(items.capture_source, 'screen') NOT IN ('activity', 'device_event')");
    }
    if (this.hasTable('connector_sync_state')) {
      const fileHeadsBranch = this.hasTable('file_control_state')
        ? " OR items.id IN (SELECT item_id FROM file_control_state WHERE kind = 'file_head')"
        : '';
      clauses.push(
        `(NOT EXISTS(SELECT 1 FROM connector_sync_state v WHERE v.kind = 'source_version' AND v.content_text = items.id) OR EXISTS(SELECT 1 FROM connector_sync_state h WHERE h.kind = 'source_head' AND h.content_text = items.id AND h.current = 1)${fileHeadsBranch})`,
      );
    }
    if (
      this.hasTable('file_control_state') &&
      this.hasTable('sources') &&
      this.hasTable('connector_sync_state') &&
      Boolean(this.db.prepare("SELECT 1 FROM file_control_state WHERE kind = 'file_version' LIMIT 1").get())
    ) {
      clauses.push(`(NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id = 'fv:' || items.id AND v.kind = 'file_version') OR ${readableFileSql('items.id')})`);
      clauses.push(availableFileAttachmentSql(this.db, 'items.id'));
      if (this.hasTable('evidence_links')) {
        clauses.push(
          "(EXISTS(SELECT 1 FROM file_control_state own WHERE own.id = 'fv:' || items.id AND own.kind = 'file_version') OR NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state parent ON parent.id = 'fv:' || l.owner_id AND parent.kind = 'file_version' WHERE l.owner_type = 'file' AND l.target_type = 'item' AND l.target_id = items.id AND l.role = 'file_evidence'))",
        );
      }
    }
    return clauses;
  }

  async defaultTimeZone(explicit?: string): Promise<string> {
    return this.resolveTz(explicit);
  }

  async excludedSourceIds(): Promise<readonly string[]> {
    return this.readExcluded();
  }

  async readRevision(): Promise<string> {
    const row = this.db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined;
    const hasRevisions = this.hasTable('projection_revisions');
    const localChanges = hasRevisions
      ? 0
      : Number((this.db.prepare('SELECT total_changes() AS changes').get() as { changes?: number } | undefined)?.changes ?? 0);
    return [
      Number(row?.data_version ?? 0),
      hasRevisions ? readProjectionRevision(this.db, LIBRARY_REVISION) : 0,
      hasRevisions ? readProjectionRevision(this.db, ASSISTANT_REVISION) : 0,
      localChanges,
    ].join(':');
  }

  async queryFacts(query: FactStreamQuery = {}): Promise<NormalizedFact[]> {
    return this.facts.query(query);
  }

  async queryDayFacts(query: FactDayQuery): Promise<FactDayResult> {
    if (!this.hasTable('items') || !this.hasColumn('items', 'capture_source')) return this.facts.queryDay(query);
    const { after, before } = localDayUtcBounds(query.date, query.date, query.timeZone);
    const mode = query.timeMode ?? 'event_or_added';
    const clauses = this.visibleCaptureClauses(false);
    const params: string[] = [];
    if (mode === 'added') {
      clauses.push('items.occurred_at >= ?', 'items.occurred_at < ?');
    } else {
      if (mode === 'event') clauses.push("COALESCE(items.event_time_basis, 'observed') != 'unknown'");
      clauses.push('COALESCE(items.context_end, items.context_at, items.occurred_at) >= ?', 'COALESCE(items.context_at, items.occurred_at) < ?');
    }
    params.push(after, before);
    if (query.sources?.length) {
      clauses.push(`items.capture_source IN (${query.sources.map(() => '?').join(',')})`);
      params.push(...query.sources);
    }
    const excluded = this.readExcluded();
    if (excluded.length) {
      clauses.push(`COALESCE(items.provenance_source_id, 'device:' || items.device_id) NOT IN (${excluded.map(() => '?').join(',')})`);
      params.push(...excluded);
    }
    const rows = this.db.prepare(`SELECT items.id,items.device_id,items.device_name,items.platform,items.occurred_at,items.created_at,
      items.asset_hash,items.mime,items.index_status,items.summary,items.capture_source,items.payload_json
      FROM items items WHERE ${clauses.join(' AND ')} ORDER BY COALESCE(items.context_at,items.occurred_at),items.id`).iterate(...params) as Iterable<Record<string, unknown>>;
    const shadowed = listAllShadowedIds(this.db);
    const datedAll: NormalizedFact[] = [];
    const undatedAll: NormalizedFact[] = [];
    const emptyTextIds: string[] = [];
    const lastSeenKey = new Map<string, number>();
    const dedupeWindowMs = query.dedupeWindowMs ?? 5 * 60_000;
    let totalMatched = 0;
    for (const row of rows) {
      const id = String(row.id);
      if (shadowed.has(id)) continue;
      let parsed: Record<string, unknown>;
      try { parsed = JSON.parse(String(row.payload_json)) as Record<string, unknown>; } catch { continue; }
      const record = {
        ...parsed,
        id,
        deviceId: String(row.device_id),
        deviceName: String(row.device_name),
        platform: String(row.platform),
        source: String(row.capture_source),
        capturedAt: String(row.occurred_at),
        receivedAt: String(row.created_at),
        blobHash: row.asset_hash === null ? null : String(row.asset_hash),
        imageMime: row.mime === null ? null : String(row.mime),
        indexingStatus: String(row.index_status),
        summary: row.summary === null ? null : String(row.summary),
      } as CaptureRecord;
      const fact = normalizeCaptureFact(record);
      if (!fact.text.trim()) emptyTextIds.push(id);
      totalMatched++;
      if (dedupeWindowMs > 0 && fact.source !== 'notification' && fact.source !== 'note') {
        const ts = Date.parse(fact.occurredAt);
        const key = `${fact.source}|${fact.appId}|${fact.url ?? ''}|${fact.windowTitle.slice(0, 80)}|${fact.text.replace(/\s+/g, ' ').slice(0, 120)}`;
        const previous = lastSeenKey.get(key);
        if (previous !== undefined && Number.isFinite(ts) && ts - previous < dedupeWindowMs) continue;
        if (Number.isFinite(ts)) lastSeenKey.set(key, ts);
      }
      if (fact.eventTimeBasis === 'unknown') undatedAll.push(fact);
      else datedAll.push(fact);
    }
    if (emptyTextIds.length) {
      const hydrated = hydrateDerivedCaptureText(this.db, emptyTextIds);
      const fill = (fact: NormalizedFact) => !fact.text.trim() && hydrated.has(fact.id) ? { ...fact, text: hydrated.get(fact.id)! } : fact;
      for (let index = 0; index < datedAll.length; index++) datedAll[index] = fill(datedAll[index]!);
      for (let index = 0; index < undatedAll.length; index++) undatedAll[index] = fill(undatedAll[index]!);
    }
    return { dated: spreadFacts(datedAll, query.maxDated ?? 400), undated: spreadFacts(undatedAll, query.maxUndated ?? 8), totalMatched };
  }

  async durationFacts(args: { after: string; before: string }): Promise<DurationFact[]> {
    return [...this.facts.durationFacts(args)];
  }

  async durationFactsByDay(args: { from: string; to: string; timeZone: string }): Promise<Array<DurationFact & { date: string }>> {
    return [...this.facts.durationFactsByDay(args)];
  }

  async factWindows(args: { after?: string; before?: string; windowMinutes?: number; deviceId?: string; limit?: number } = {}): Promise<FactWindow[]> {
    return this.facts.windows(args);
  }

  async summarizeFactRange(args: { after: string; before: string; deviceId?: string; windowMinutes?: number }): Promise<FactRangeSummary> {
    return this.facts.summarizeRange(args);
  }

  async queryDailyEvidence(args: { startDate: string; endDate: string; timeZone: string }): Promise<DailyEvidenceCountRow[]> {
    return readDailyEvidenceStats(this.db, args.startDate, args.endDate, args.timeZone);
  }

  async queryVisibleCaptures(args: {
    readonly after: string;
    readonly before: string;
    readonly excludeActivityAndDeviceEvents?: boolean;
    readonly includeText?: boolean;
    readonly limit?: number;
  }): Promise<VisibleCaptureSummary[]> {
    if (!this.hasTable('items')) return [];
    const excluded = this.readExcluded();
    const excludeActivity = args.excludeActivityAndDeviceEvents !== false;
    const includeText = args.includeText !== false;
    const clauses = this.visibleCaptureClauses(excludeActivity);
    const params: (string | number)[] = [args.before, args.after, args.after];
    if (excluded.length) {
      clauses.push(`COALESCE(items.provenance_source_id, 'device:' || items.device_id) NOT IN (${excluded.map(() => '?').join(',')})`);
      params.push(...excluded);
    }
    const limit = Math.max(1, Math.min(100_000, args.limit ?? 10_000));
    params.push(limit);
    if (!includeText) {
      const rows = this.db.prepare(`
        SELECT id, COALESCE(context_at, occurred_at) AS ts, event_time_basis AS basis,
          capture_source AS src, mime, content_role
        FROM items
        WHERE COALESCE(context_at, occurred_at) < ?
          AND (COALESCE(context_at, occurred_at) >= ? OR context_end >= ?)
          AND ${clauses.join(' AND ')}
        ORDER BY COALESCE(context_at, occurred_at) ASC
        LIMIT ?
      `).all(...params) as Array<{
        id: string;
        ts: string;
        basis: string | null;
        src: string | null;
        mime: string | null;
        content_role: string | null;
      }>;
      return rows.map(row => ({
        id: row.id,
        timestamp: row.ts,
        eventTimeBasis: normalizeBasis(row.basis, 'observed'),
        source: row.src ?? 'screen',
        mime: row.mime,
        contentRole: row.content_role,
        appName: '',
        windowTitle: '',
        ocrText: '',
        summary: null,
        mood: '',
      }));
    }
    const stmt = this.db.prepare(`
      SELECT id, COALESCE(context_at, occurred_at) AS ts, event_time_basis AS basis, mime, summary, payload_json AS json
      FROM items
      WHERE COALESCE(context_at, occurred_at) < ?
        AND (COALESCE(context_at, occurred_at) >= ? OR context_end >= ?)
        AND ${clauses.join(' AND ')}
      ORDER BY COALESCE(context_at, occurred_at) ASC
      LIMIT ?
    `);
    const rows = stmt.all(...params) as Array<{
      id: string;
      ts: string;
      basis: string | null;
      mime: string | null;
      summary: string | null;
      json: string;
    }>;
    const shadowed = listAllShadowedIds(this.db);
    const emptyTextIds: string[] = [];
    const out: VisibleCaptureSummary[] = [];
    for (const row of rows) {
      if (shadowed.has(row.id)) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(row.json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const source = String(parsed.source ?? 'screen');
      const privacy = parsed.privacy as { collection?: string; excluded?: boolean } | undefined;
      if (privacy?.excluded) continue;
      if (excludeActivity && (privacy?.collection === 'activity' || source === 'activity' || source === 'device_event')) continue;
      const provenance = parsed.provenance as { document?: { contentRole?: string } } | undefined;
      const contentRole = typeof provenance?.document?.contentRole === 'string' ? provenance.document.contentRole : null;
      const basis = (row.basis || resolveCaptureEventTime(parsed as { capturedAt: string }).basis) as EventTimeBasis;
      const inlineText = typeof parsed.ocrText === 'string' ? parsed.ocrText : '';
      if (!inlineText.trim()) emptyTextIds.push(row.id);
      out.push({
        id: row.id,
        timestamp: row.ts,
        eventTimeBasis: normalizeBasis(basis, 'observed'),
        source,
        mime: row.mime,
        contentRole,
        appName: typeof parsed.appName === 'string' ? parsed.appName : '',
        windowTitle: typeof parsed.windowTitle === 'string' ? parsed.windowTitle : '',
        ocrText: inlineText,
        summary: row.summary,
        mood: typeof parsed.mood === 'string' ? parsed.mood : '',
      });
    }
    if (emptyTextIds.length) {
      const hydrated = hydrateDerivedCaptureText(this.db, emptyTextIds);
      return out.map(item => (!item.ocrText.trim() && hydrated.has(item.id) ? { ...item, ocrText: hydrated.get(item.id)! } : item));
    }
    return out;
  }

  async queryConversationTurns(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
  }): Promise<ConversationTurnSummary[]> {
    const excluded = new Set(this.readExcluded());
    if (excluded.has(moteConversationSourceId) || !this.hasTable('conversation_turns')) return [];
    const limit = Math.max(1, Math.min(50_000, args.limit ?? 2000));
    const rows = this.db.prepare(`
      SELECT id, json_extract(json, '$.createdAt') AS ts, json
      FROM conversation_turns
      WHERE json_extract(json, '$.createdAt') >= ? AND json_extract(json, '$.createdAt') < ?
      ORDER BY ts ASC
      LIMIT ?
    `).all(args.after, args.before, limit) as Array<{ id: string; ts: string | null; json: string }>;
    const out: ConversationTurnSummary[] = [];
    for (const row of rows) {
      if (!row.ts) continue;
      let parsed: { question?: string; supersededBy?: unknown[] } | undefined;
      try {
        parsed = JSON.parse(row.json) as { question?: string; supersededBy?: unknown[] };
      } catch {
        continue;
      }
      if (Array.isArray(parsed?.supersededBy) && parsed.supersededBy.length > 0) continue;
      out.push({
        id: row.id,
        createdAt: row.ts,
        question: typeof parsed?.question === 'string' ? parsed.question : '',
      });
    }
    return out;
  }

  async queryHistoricalMemories(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
  }): Promise<HistoricalMemorySummary[]> {
    if (!this.hasTable('memories')) return [];
    const materialized = !hasUnmaterializedMemoryRows(this.db);
    const statusExpr = materialized ? 'status' : "json_extract(json,'$.status')";
    const supersededExpr = materialized ? 'superseded_by' : "json_extract(json,'$.supersededBy')";
    const validUntilExpr = materialized ? 'valid_until' : "json_extract(json,'$.validUntil')";
    const validFromExpr = materialized ? 'valid_from' : "json_extract(json,'$.validFrom')";
    const afterMs = Date.parse(args.after);
    const beforeMs = Date.parse(args.before);
    const excluded = this.readExcluded();
    const excludedSet = new Set(excluded);
    const eventStartCol = this.hasColumn('memories', 'event_time_start') ? 'event_time_start' : 'event_start';
    const depExclude = excluded.length && this.hasTable('evidence_links') && this.hasTable('items')
      ? ` AND NOT EXISTS (SELECT 1 FROM evidence_links el LEFT JOIN items i ON i.id = el.target_id AND i.deleted_at IS NULL WHERE el.owner_type='memory' AND el.owner_id = memories.id AND el.target_type IN ('item','capture') AND COALESCE(i.provenance_source_id, CASE WHEN i.fingerprint IS NOT NULL THEN 'device:' || i.device_id END, i.source_id) IN (${excluded.map(() => '?').join(',')}))`
      : '';
    const depParams = depExclude ? excluded : [];
    const limit = Math.max(1, Math.min(50_000, args.limit ?? 2000));
    const rows = this.db.prepare(`
      SELECT id, created_at, sort_at, ${eventStartCol} AS event_time_start, event_time_basis, ${validFromExpr} AS valid_from, json
      FROM memories
      WHERE ${statusExpr} = 'published'
        AND ${supersededExpr} IS NULL
        AND (${validUntilExpr} IS NULL OR julianday(${validUntilExpr}) > julianday(?))
        AND (
          (${eventStartCol} IS NOT NULL AND ${eventStartCol} >= ? AND ${eventStartCol} < ?)
          OR (sort_at IS NOT NULL AND sort_at >= ? AND sort_at < ?)
          OR (${validFromExpr} >= ? AND ${validFromExpr} < ?)
          OR (sort_at IS NULL AND ${eventStartCol} IS NULL AND created_at >= ? AND created_at < ?)
        )${depExclude}
      ORDER BY COALESCE(sort_at, 0) ASC, created_at ASC
      LIMIT ?
    `).all(args.after, args.after, args.before, afterMs, beforeMs, args.after, args.before, args.after, args.before, ...depParams, limit) as Array<{
      id: string;
      created_at: string;
      sort_at: number | null;
      event_time_basis: string | null;
      event_time_start: string | null;
      valid_from: string | null;
      json: string;
    }>;
    const out: HistoricalMemorySummary[] = [];
    for (const row of rows) {
      if (memoryTouchesExcluded(row.json, excludedSet)) continue;
      let parsed: { title?: string; statement?: string; status?: string; supersededBy?: string } | undefined;
      try {
        parsed = JSON.parse(row.json) as { title?: string; statement?: string; status?: string; supersededBy?: string };
      } catch {
        continue;
      }
      if (parsed?.status !== 'published' || parsed?.supersededBy) continue;
      out.push({
        id: row.id,
        eventIso: resolveMemoryIso(row),
        eventTimeBasis: normalizeBasis(row.event_time_basis, 'occurred'),
        title: typeof parsed.title === 'string' ? parsed.title : '',
        statement: typeof parsed.statement === 'string' ? parsed.statement : '',
      });
    }
    return out;
  }
}

/** Create a standalone `MoteContextPort` bound to a fresh ephemeral Cordis `Context`
 * for unit tests and direct plugin harnesses without exposing `DatabaseSync` to plugins. */
export function createMoteContextPort(deps: MoteContextServiceDeps): MoteContextPort {
  const ctx = new Context();
  return new MoteContextService(ctx, deps);
}
