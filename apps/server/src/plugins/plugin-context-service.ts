import type { DatabaseSync } from 'node:sqlite';
import { Context, Service } from '@deepseek-ai/cordis';
import { moteConversationSourceId, resolveCaptureEventTime, type EventTimeBasis } from '@mote/shared';
import {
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
import { ContextReadService } from '../context-read-service.js';
import { availableFileAttachmentSql, readableFileSql } from '../file-access.js';
import { hydrateDerivedCaptureText, listAllShadowedIds } from '../ingest-adapters.js';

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
  queryFacts(query?: FactStreamQuery): Promise<NormalizedFact[]>;
  queryDayFacts(query: FactDayQuery): Promise<FactDayResult>;
  durationFacts(args: { after: string; before: string }): Promise<DurationFact[]>;
  durationFactsByDay(args: { from: string; to: string; timeZone: string }): Promise<Array<DurationFact & { date: string }>>;
  factWindows(args?: { after?: string; before?: string; windowMinutes?: number; deviceId?: string; limit?: number }): Promise<FactWindow[]>;
  summarizeFactRange(args: { after: string; before: string; deviceId?: string; windowMinutes?: number }): Promise<FactRangeSummary>;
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
    const clauses = ["COALESCE(json_extract(captures.json, '$.privacy.excluded'), 0) = 0"];
    if (excludeActivityAndDeviceEvents) {
      clauses.push("COALESCE(json_extract(captures.json, '$.privacy.collection'), 'content') != 'activity'");
      clauses.push("COALESCE(json_extract(captures.json, '$.source'), 'screen') NOT IN ('activity', 'device_event')");
    }
    if (this.hasTable('connector_sync_state')) {
      const fileHeadsBranch = this.hasTable('file_control_state')
        ? " OR captures.id IN (SELECT item_id FROM file_control_state WHERE kind = 'file_head')"
        : '';
      clauses.push(
        `(NOT EXISTS(SELECT 1 FROM connector_sync_state v WHERE v.kind = 'source_version' AND v.content_text = captures.id) OR EXISTS(SELECT 1 FROM connector_sync_state h WHERE h.kind = 'source_head' AND h.content_text = captures.id AND h.current = 1)${fileHeadsBranch})`,
      );
    }
    if (
      this.hasTable('file_control_state') &&
      this.hasTable('sources') &&
      this.hasTable('connector_sync_state')
    ) {
      clauses.push(`(NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id = 'fv:' || captures.id AND v.kind = 'file_version') OR ${readableFileSql('captures.id')})`);
      clauses.push(availableFileAttachmentSql(this.db, 'captures.id'));
      if (this.hasTable('evidence_links')) {
        clauses.push(
          "(EXISTS(SELECT 1 FROM file_control_state own WHERE own.id = 'fv:' || captures.id AND own.kind = 'file_version') OR NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state parent ON parent.id = 'fv:' || l.owner_id AND parent.kind = 'file_version' WHERE l.owner_type = 'file' AND l.target_type = 'item' AND l.target_id = captures.id AND l.role = 'file_evidence'))",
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

  async queryFacts(query: FactStreamQuery = {}): Promise<NormalizedFact[]> {
    return this.facts.query(query);
  }

  async queryDayFacts(query: FactDayQuery): Promise<FactDayResult> {
    return this.facts.queryDay(query);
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

  async queryVisibleCaptures(args: {
    readonly after: string;
    readonly before: string;
    readonly excludeActivityAndDeviceEvents?: boolean;
    readonly includeText?: boolean;
    readonly limit?: number;
  }): Promise<VisibleCaptureSummary[]> {
    if (!this.hasTable('captures')) {
      if (!this.hasTable('items')) return [];
      const reader = new ContextReadService(this.db, { getExcludedSourceIds: () => this.readExcluded() });
      const excludeActivity = args.excludeActivityAndDeviceEvents !== false;
      const includeText = args.includeText !== false;
      const items = reader.query({
        after: args.after,
        before: args.before,
        includeText,
        limit: Math.max(1, Math.min(100_000, args.limit ?? 10_000)),
      });
      const out: VisibleCaptureSummary[] = [];
      for (const item of items) {
        const payload = item.payload as { kind?: string; contentRole?: string; appName?: string };
        const source = payload.kind ?? (item.modality === 'blob' ? 'file' : item.sourceKind === 'note' ? 'note' : 'screen');
        if (excludeActivity && (source === 'activity' || source === 'device_event')) continue;
        out.push({
          id: item.id,
          timestamp: item.occurredAt,
          eventTimeBasis: normalizeBasis(item.timeBasis, 'observed'),
          source,
          mime: item.mime,
          contentRole: typeof payload.contentRole === 'string' ? payload.contentRole : null,
          appName: typeof payload.appName === 'string' ? payload.appName : '',
          windowTitle: item.title,
          ocrText: includeText ? item.contentText : '',
          summary: item.summary,
          mood: '',
        });
      }
      return out.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    }
    const excluded = this.readExcluded();
    const excludeActivity = args.excludeActivityAndDeviceEvents !== false;
    const includeText = args.includeText !== false;
    const clauses = this.visibleCaptureClauses(excludeActivity);
    const params: (string | number)[] = [args.after, args.before];
    if (excluded.length) {
      clauses.push(`COALESCE(json_extract(captures.json, '$.provenance.sourceId'), 'device:' || captures.device_id) NOT IN (${excluded.map(() => '?').join(',')})`);
      params.push(...excluded);
    }
    const limit = Math.max(1, Math.min(100_000, args.limit ?? 10_000));
    params.push(limit);
    if (!includeText) {
      const rows = this.db.prepare(`
        SELECT id, COALESCE(context_at, captured_at) AS ts, event_time_basis AS basis,
          json_extract(json, '$.source') AS src, mime,
          json_extract(json, '$.provenance.document.contentRole') AS content_role
        FROM captures
        WHERE COALESCE(context_end, context_at, captured_at) >= ?
          AND COALESCE(context_at, captured_at) < ?
          AND ${clauses.join(' AND ')}
        ORDER BY COALESCE(context_at, captured_at) ASC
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
      SELECT id, COALESCE(context_at, captured_at) AS ts, event_time_basis AS basis, mime, summary, json
      FROM captures
      WHERE COALESCE(context_end, context_at, captured_at) >= ?
        AND COALESCE(context_at, captured_at) < ?
        AND ${clauses.join(' AND ')}
      ORDER BY COALESCE(context_at, captured_at) ASC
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
    const afterMs = Date.parse(args.after);
    const beforeMs = Date.parse(args.before);
    const excluded = this.readExcluded();
    const excludedSet = new Set(excluded);
    const eventStartCol = this.hasColumn('memories', 'event_time_start') ? 'event_time_start' : 'event_start';
    const depExclude = excluded.length && this.hasTable('evidence_links') && this.hasTable('captures') && this.hasTable('items')
      ? ` AND NOT EXISTS (SELECT 1 FROM evidence_links el LEFT JOIN captures c ON c.id = el.target_id LEFT JOIN items i ON i.id = el.target_id WHERE el.owner_type='memory' AND el.owner_id = memories.id AND el.target_type IN ('item','capture') AND COALESCE(json_extract(c.json, '$.provenance.sourceId'), CASE WHEN c.id IS NOT NULL THEN 'device:' || c.device_id END, i.source_id) IN (${excluded.map(() => '?').join(',')}))`
      : excluded.length && this.hasTable('evidence_links') && this.hasTable('captures')
        ? ` AND NOT EXISTS (SELECT 1 FROM evidence_links el JOIN captures c ON c.id = el.target_id WHERE el.owner_type='memory' AND el.owner_id = memories.id AND el.target_type IN ('item','capture') AND COALESCE(json_extract(c.json, '$.provenance.sourceId'), 'device:' || c.device_id) IN (${excluded.map(() => '?').join(',')}))`
        : excluded.length && this.hasTable('evidence_links') && this.hasTable('items')
          ? ` AND NOT EXISTS (SELECT 1 FROM evidence_links el JOIN items i ON i.id = el.target_id WHERE el.owner_type='memory' AND el.owner_id = memories.id AND el.target_type IN ('item','capture') AND i.source_id IN (${excluded.map(() => '?').join(',')}))`
          : '';
    const depParams = depExclude ? excluded : [];
    const limit = Math.max(1, Math.min(50_000, args.limit ?? 2000));
    const rows = this.db.prepare(`
      SELECT id, created_at, sort_at, ${eventStartCol} AS event_start, event_time_basis,
        json_extract(json, '$.eventTime.start') AS event_time_start,
        json_extract(json, '$.validFrom') AS valid_from,
        json
      FROM memories
      WHERE json_extract(json, '$.status') = 'published'
        AND json_extract(json, '$.supersededBy') IS NULL
        AND (json_extract(json, '$.validUntil') IS NULL OR julianday(json_extract(json, '$.validUntil')) > julianday(?))
        AND (
          (${eventStartCol} IS NOT NULL AND ${eventStartCol} >= ? AND ${eventStartCol} < ?)
          OR (sort_at IS NOT NULL AND sort_at >= ? AND sort_at < ?)
          OR (json_extract(json, '$.validFrom') >= ? AND json_extract(json, '$.validFrom') < ?)
          OR (sort_at IS NULL AND ${eventStartCol} IS NULL AND created_at >= ? AND created_at < ?)
        )${depExclude}
      ORDER BY COALESCE(sort_at, 0) ASC, created_at ASC
      LIMIT ?
    `).all(args.after, args.after, args.before, afterMs, beforeMs, args.after, args.before, args.after, args.before, ...depParams, limit) as Array<{
      id: string;
      created_at: string;
      sort_at: number | null;
      event_start: string | null;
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
