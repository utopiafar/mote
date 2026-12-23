import type { DatabaseSync } from 'node:sqlite';
import { Context, Service } from '@deepseek-ai/cordis';
import { moteConversationSourceId, resolveCaptureEventTime, type CaptureRecord, type EventTimeBasis } from '@mote/shared';
import { ContextReadService } from '../context-read-service.js';
import {
  createDayFactCollector,
  mergeStructuredProjection,
  normalizeCaptureFact,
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
import { hiddenDependencies, readAssistantCards, touchesExcluded, type AssistantCardSummary } from './plugin-card-context.js';
import { localDateKey, localDayUtcBounds } from './insight-dates.js';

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
  readonly consolidatedAt?: string;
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
  queryAssistantCards(args: { after: string; before: string }): Promise<AssistantCardSummary[]>;
  queryDailyEvidence(args: { startDate: string; endDate: string; timeZone: string }): Promise<DailyEvidenceCountRow[]>;
  queryVisibleCaptures(args: {
    readonly after: string;
    readonly before: string;
    readonly excludeActivityAndDeviceEvents?: boolean;
    readonly includeText?: boolean;
    readonly sampleAcrossRange?: boolean;
    readonly ids?: readonly string[];
    readonly limit?: number;
  }): Promise<VisibleCaptureSummary[]>;
  queryConversationTurns(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
    readonly unmirroredOnly?: boolean;
  }): Promise<ConversationTurnSummary[]>;
  queryHistoricalMemories(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
    /** Count publications, or include them alongside memories dated by their event. */
    readonly consolidations?: 'only' | 'include';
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
  private readonly reader: ContextReadService;

  constructor(ctx: Context, deps: MoteContextServiceDeps) {
    super(ctx, 'moteContext');
    this.db = deps.db;
    this.facts = deps.facts;
    this.resolveTz = deps.defaultTimeZone ?? (explicit => explicit?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    this.reader = new ContextReadService(this.db, { getExcludedSourceIds: deps.getExcludedSourceIds });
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
    return [...this.reader.excludedSourceIds()];
  }

  private visibleCaptureClauses(excludeActivityAndDeviceEvents: boolean): string[] {
    const clauses = [
      'items.fingerprint IS NOT NULL',
      'items.deleted_at IS NULL',
      'items.privacy_excluded = 0',
    ];
    if (this.hasColumn('items', 'canonical_item_id')) clauses.push('items.canonical_item_id IS NULL');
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
    const context = this.reader;
    const excludedIds = context.excludedSourceIds();
    if (excludedIds.size) {
      clauses.push("COALESCE(items.provenance_source_id, 'device:' || items.device_id) NOT IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify([...excludedIds]));
    }
    const orderBy = mode === 'added' ? 'items.occurred_at' : 'COALESCE(items.context_at,items.occurred_at)';
    const rows = this.db.prepare(`SELECT items.id,items.device_id,items.device_name,items.platform,items.occurred_at,items.created_at,
      items.asset_hash,items.mime,items.index_status,items.summary,items.capture_source,items.payload_json,items.uri,items.source_id
      FROM items items WHERE ${clauses.join(' AND ')} ORDER BY ${orderBy},items.id`).iterate(...params) as Iterable<Record<string, unknown>>;
    const shadowed = listAllShadowedIds(this.db);
    const day = createDayFactCollector(query);
    const batch: Array<{ base: NormalizedFact; payload: Record<string, unknown>; uri: string | null }> = [];
    const flush = () => {
      if (!batch.length) return;
      const outputs = context.getStructuredFactOutputs(batch.map(({ base }) => base.id));
      const emptyIds = batch.filter(({ base }) => !base.text).map(({ base }) => base.id);
      const hydrated = hydrateDerivedCaptureText(this.db, emptyIds);
      for (const { base, payload, uri } of batch) {
        const fact = mergeStructuredProjection(base, { payload, uri, outputs: outputs.get(base.id) });
        const extra = !fact.text ? hydrated.get(fact.id) : undefined;
        day.add(extra ? { ...fact, text: extra } : fact);
      }
      batch.length = 0;
    };
    for (const row of rows) {
      const id = String(row.id);
      if (shadowed.has(id) || context.isExcluded(String(row.source_id), String(row.device_id), excludedIds)) continue;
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
      batch.push({ base: normalizeCaptureFact(record), payload: parsed, uri: row.uri == null ? null : String(row.uri) });
      if (batch.length >= 400) flush();
    }
    flush();
    return day.result();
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

  async queryAssistantCards(args: { after: string; before: string }): Promise<AssistantCardSummary[]> {
    if (!['assistant_cards', 'assistant_card_versions', 'items', 'memories', 'evidence_links'].every(name => this.hasTable(name))) return [];
    return readAssistantCards(this.db, args, new Set(this.readExcluded()), this.visibleCaptureClauses(false));
  }

  async queryDailyEvidence(args: { startDate: string; endDate: string; timeZone: string }): Promise<DailyEvidenceCountRow[]> {
    if (!this.readExcluded().length) return readDailyEvidenceStats(this.db, args.startDate, args.endDate, args.timeZone);
    // Materialized memory buckets have no source dimension. Under exclusions
    // rebuild only the requested window from policy-filtered range reads.
    const bounds = localDayUtcBounds(args.startDate, args.endDate, args.timeZone);
    const captures = await this.readVisibleCaptures({ ...bounds, includeText: false }, -1);
    const memories = await this.readHistoricalMemories(bounds, -1);
    const rows: DailyEvidenceCountRow[] = [];
    for (const item of captures) {
      const dateKey = localDateKey(item.timestamp, args.timeZone);
      if (dateKey >= args.startDate && dateKey <= args.endDate) rows.push({
        dateKey, recordKind: 'capture', sourceKind: item.source, sourceId: '', contentRole: item.contentRole ?? '',
        mime: item.mime ?? '', basis: item.eventTimeBasis, count: 1,
      });
    }
    for (const item of memories) {
      const dateKey = localDateKey(item.eventIso, args.timeZone);
      if (dateKey >= args.startDate && dateKey <= args.endDate) rows.push({
        dateKey, recordKind: 'memory', sourceKind: 'memory', sourceId: '', contentRole: '', mime: '', basis: item.eventTimeBasis, count: 1,
      });
    }
    return rows;
  }

  async queryVisibleCaptures(args: Parameters<MoteContextPort['queryVisibleCaptures']>[0]): Promise<VisibleCaptureSummary[]> {
    return this.readVisibleCaptures(args, Math.max(1, Math.min(100_000, args.limit ?? 10_000)));
  }

  private async readVisibleCaptures(args: Parameters<MoteContextPort['queryVisibleCaptures']>[0], limit: number): Promise<VisibleCaptureSummary[]> {
    if (!this.hasTable('items')) return [];
    const excluded = this.readExcluded();
    const excludeActivity = args.excludeActivityAndDeviceEvents !== false;
    const includeText = args.includeText !== false;
    const clauses = this.visibleCaptureClauses(excludeActivity);
    const params: (string | number)[] = [args.before, args.after, args.after];
    if (excluded.length) {
      clauses.push(`NOT EXISTS (SELECT 1 FROM json_each(?) e WHERE e.value IN
        (items.provenance_source_id, items.source_id, 'device:' || items.device_id))`);
      params.push(JSON.stringify(excluded));
    }
    if (args.ids) {
      clauses.push('items.id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(args.ids));
    }
    if (args.sampleAcrossRange) {
      clauses.push('COALESCE(context_at, occurred_at) >= ?');
      params.push(args.after);
    }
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
    const selection = `COALESCE(context_at, occurred_at) < ?
      AND (COALESCE(context_at, occurred_at) >= ? OR context_end >= ?)
      AND ${clauses.join(' AND ')}`;
    // Only load payloads for the sampled IDs, even for a full year of captures.
    const sample = `id IN (SELECT max(id) FROM (
      SELECT id, ntile(?) OVER (ORDER BY COALESCE(context_at, occurred_at), id) AS bucket
      FROM items WHERE ${selection}
    ) GROUP BY bucket)`;
    if (args.sampleAcrossRange) params.unshift(limit);
    const stmt = this.db.prepare(`
      SELECT id, COALESCE(context_at, occurred_at) AS ts, event_time_basis AS basis, mime, summary, payload_json AS json
      FROM items WHERE ${args.sampleAcrossRange ? sample : selection}
      ORDER BY COALESCE(context_at, occurred_at), id LIMIT ?
    `);
    const rows = stmt.all(...params) as Array<{
      id: string;
      ts: string;
      basis: string | null;
      mime: string | null;
      summary: string | null;
      json: string;
    }>;
    const emptyTextIds: string[] = [];
    const out: VisibleCaptureSummary[] = [];
    for (const row of rows) {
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

  async queryConversationTurns(args: Parameters<MoteContextPort['queryConversationTurns']>[0]): Promise<ConversationTurnSummary[]> {
    const excluded = new Set(this.readExcluded());
    if (excluded.has(moteConversationSourceId) || !this.hasTable('conversation_turns')) return [];
    const limit = args.unmirroredOnly && args.limit === undefined ? -1 : Math.max(1, Math.min(50_000, args.limit ?? 2000));
    const question = args.unmirroredOnly ? "substr(json_extract(json, '$.question'), 1, 220)" : "json_extract(json, '$.question')";
    const rows = this.db.prepare(`
      SELECT id, json_extract(json, '$.createdAt') AS createdAt,
        CASE WHEN json_type(json, '$.question') = 'text' THEN ${question} ELSE '' END AS question
      FROM conversation_turns
      WHERE json_valid(json) AND json_extract(json, '$.createdAt') >= ? AND json_extract(json, '$.createdAt') < ?
        AND COALESCE(json_array_length(json, '$.supersededBy'), 0) = 0
        ${args.unmirroredOnly && this.hasTable('items') ? 'AND NOT EXISTS (SELECT 1 FROM items WHERE items.id=conversation_turns.id AND items.fingerprint IS NOT NULL)' : ''}
      ORDER BY createdAt, id
      LIMIT ?
    `).all(args.after, args.before, limit);
    return rows.map(row => ({ id: String(row.id), createdAt: String(row.createdAt), question: String(row.question) }));
  }

  async queryHistoricalMemories(args: Parameters<MoteContextPort['queryHistoricalMemories']>[0]): Promise<HistoricalMemorySummary[]> {
    const limit = args.consolidations && args.limit === undefined ? -1 : Math.max(1, Math.min(50_000, args.limit ?? 2000));
    return this.readHistoricalMemories(args, limit);
  }

  private async readHistoricalMemories(args: Parameters<MoteContextPort['queryHistoricalMemories']>[0], limit: number): Promise<HistoricalMemorySummary[]> {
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
    const windows: string[] = [];
    const params: Array<string | number> = [args.after];
    if (args.consolidations !== 'only') {
      windows.push(`(${eventStartCol} >= ? AND ${eventStartCol} < ?)
        OR (sort_at >= ? AND sort_at < ?)
        OR (${validFromExpr} >= ? AND ${validFromExpr} < ?)
        OR (sort_at IS NULL AND ${eventStartCol} IS NULL AND created_at >= ? AND created_at < ?)`);
      params.push(args.after, args.before, afterMs, beforeMs, args.after, args.before, args.after, args.before);
    }
    if (args.consolidations) {
      const tier = materialized ? 'tier' : "json_extract(json, '$.tier')";
      windows.push(`(created_at >= ? AND created_at < ? AND ${tier} = 'consolidated')`);
      params.push(args.after, args.before);
    }
    const rows = this.db.prepare(`
      SELECT id, created_at, sort_at, ${eventStartCol} AS event_time_start, event_time_basis, ${validFromExpr} AS valid_from, json
      FROM memories
      WHERE ${statusExpr} = 'published'
        AND ${supersededExpr} IS NULL
        AND (${validUntilExpr} IS NULL OR julianday(${validUntilExpr}) > julianday(?))
        AND (${windows.join(' OR ')})
      ORDER BY COALESCE(sort_at, 0) ASC, created_at ASC
      LIMIT ?
    `).all(...params, limit) as Array<{
      id: string;
      created_at: string;
      sort_at: number | null;
      event_time_basis: string | null;
      event_time_start: string | null;
      valid_from: string | null;
      json: string;
    }>;
    const candidates = rows.flatMap(row => {
      try {
        const body = JSON.parse(row.json);
        if (body?.status !== 'published' || body.supersededBy || touchesExcluded(body, excludedSet)) return [];
        return [{ id: row.id, body, row }];
      } catch { return []; }
    });
    const hidden = (excluded.length || args.consolidations) && this.hasTable('evidence_links') && this.hasTable('items')
      ? hiddenDependencies(this.db, candidates, excludedSet, this.visibleCaptureClauses(false)) : new Set<string>();
    return candidates.flatMap(({ id, body, row }) => hidden.has(id) ? [] : [{
      id,
      eventIso: resolveMemoryIso(row),
      ...(body.tier === 'consolidated' ? { consolidatedAt: row.created_at } : {}),
      eventTimeBasis: normalizeBasis(row.event_time_basis, 'occurred'),
      title: typeof body.title === 'string' ? body.title : '',
      statement: typeof body.statement === 'string' ? body.statement : '',
    }]);
  }
}

/** Create a standalone `MoteContextPort` bound to a fresh ephemeral Cordis `Context`
 * for unit tests and direct plugin harnesses without exposing `DatabaseSync` to plugins. */
export function createMoteContextPort(deps: MoteContextServiceDeps): MoteContextPort {
  const ctx = new Context();
  return new MoteContextService(ctx, deps);
}
