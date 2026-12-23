import type { DatabaseSync } from 'node:sqlite';
import { resolveCaptureEventTime, structuredMobileFactSchema, type CaptureInput, type CaptureRecord, type EventTimeBasis, type StructuredMobileFact } from '@mote/shared';
import type { EvidenceStore as Store } from './evidence-store.js';
import { localDayUtcBounds, normalizeTimeZone, splitIntervalByLocalDay } from './plugins/insight-dates.js';
import { ContextReadService, type ContextItemView } from './context-read-service.js';
import { hydrateDerivedCaptureText, listAllShadowedIds } from './ingest-adapters.js';

/** Read currently excluded source IDs from persisted `background-model-authorization`
 * state when no live authorization callback is provided. */
export function readExcludedSourceIds(db: DatabaseSync): string[] {
  for (const table of ['runtime_state']) {
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      const row = db
        .prepare(`SELECT value FROM ${table} WHERE key = 'background-model-authorization'`)
        .get() as { value?: string } | undefined;
      if (!row?.value) continue;
      const parsed = JSON.parse(String(row.value)) as { excludedSourceIds?: unknown };
      if (!Array.isArray(parsed.excludedSourceIds)) return [];
      return [...new Set(parsed.excludedSourceIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
    } catch {
      /* ignore */
    }
  }
  return [];
}

/** Read whether the owner's global background model processing switch is ON.
 * Defaults to true when the authorization state is absent in isolated fixtures. */
export function readBackgroundModelAuthorized(db: DatabaseSync): boolean {
  for (const table of ['runtime_state']) {
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      const row = db
        .prepare(`SELECT value FROM ${table} WHERE key = 'background-model-authorization'`)
        .get() as { value?: string } | undefined;
      if (!row?.value) continue;
      const parsed = JSON.parse(String(row.value)) as { state?: unknown };
      return parsed.state === 'on';
    } catch {
      /* ignore */
    }
  }
  return true;
}

export interface FactStreamReaderOptions {
  readonly getExcludedSourceIds?: () => readonly string[];
}

export type FactSource = CaptureInput['source'];

export interface NormalizedNotificationFact {
  readonly action?: string;
  readonly title?: string;
  readonly text?: string;
  readonly bigText?: string;
  readonly subText?: string;
  readonly textLines?: readonly string[];
}

export interface NormalizedMediaSessionFact {
  readonly appId?: string;
  readonly appName?: string;
  readonly title?: string;
  readonly artist?: string;
  readonly album?: string;
  readonly playbackState?: string;
  readonly durationMs?: number;
}

export interface NormalizedFact {
  readonly id: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly platform: string;
  readonly source: FactSource;
  readonly capturedAt: string;
  readonly occurredAt: string;
  readonly eventEnd: string;
  readonly eventTimeBasis: EventTimeBasis;
  readonly eventTimeSource: string;
  readonly durationMs: number;
  readonly appId: string;
  readonly appName: string;
  readonly windowTitle: string;
  readonly url?: string;
  readonly pageKind?: string;
  readonly adapterId?: string;
  readonly appVersion?: string;
  readonly structuredKind?: StructuredMobileFact['kind'];
  readonly structuredConfidence?: number;
  readonly structuredFact?: StructuredMobileFact;
  readonly text: string;
  readonly fields?: Record<string, readonly string[]>;
  readonly notification?: NormalizedNotificationFact;
  readonly media?: readonly NormalizedMediaSessionFact[];
  readonly deviceAction?: string;
}

export type FactTimeMode = 'event' | 'event_or_added' | 'added';

export interface FactStreamQuery {
  readonly after?: string;
  readonly before?: string;
  readonly sources?: readonly FactSource[];
  readonly appIds?: readonly string[];
  readonly deviceId?: string;
  readonly platform?: string;
  readonly sourceIds?: readonly string[];
  readonly timeMode?: FactTimeMode;
  readonly limit?: number;
}

export interface FactDayQuery {
  readonly date: string;
  readonly timeZone: string;
  readonly sources?: readonly FactSource[];
  readonly timeMode?: FactTimeMode;
  readonly maxDated?: number;
  readonly maxUndated?: number;
  readonly dedupeWindowMs?: number;
}

export interface FactDayResult {
  readonly dated: NormalizedFact[];
  readonly undated: NormalizedFact[];
  readonly totalMatched: number;
}

export interface FactAppDuration {
  readonly appId: string;
  readonly appName: string;
  readonly durationMs: number;
  readonly samples: number;
}

export interface FactWindow {
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly deviceId: string;
  readonly countsBySource: Record<string, number>;
  readonly appDurations: readonly FactAppDuration[];
  readonly mediaPlaybackMs: number;
  readonly facts: readonly NormalizedFact[];
}

export interface DurationFact {
  readonly capturedAt: string;
  readonly startAt: string;
  readonly deviceId: string;
  readonly source: 'activity' | 'media';
  readonly platform: string;
  readonly appId: string;
  readonly appName: string;
  readonly durationMs: number;
}

export interface FactRangeSummary {
  readonly after: string;
  readonly before: string;
  readonly totalFacts: number;
  readonly countsBySource: Record<string, number>;
  readonly appDurations: readonly FactAppDuration[];
  readonly totalActiveDurationMs: number;
  readonly totalMediaPlaybackMs: number;
  readonly windowCount: number;
}

function measuredDurationMs(record: CaptureRecord): number {
  if (record.stateSeries?.samples?.length) {
    return record.stateSeries.samples.reduce((sum, sample) => sum + Math.max(0, sample.durationMs), 0);
  }
  return Math.max(0, record.durationMs ?? 0);
}

function extractUrl(record: CaptureRecord, fields?: Record<string, readonly string[]>): string | undefined {
  const captureUrl = record.metadata?.capture?.browserUrl;
  if (typeof captureUrl === 'string' && /^https?:\/\//i.test(captureUrl)) return captureUrl;
  const fieldUrl = fields?.url?.[0];
  if (typeof fieldUrl === 'string' && /^https?:\/\//i.test(fieldUrl)) return fieldUrl;
  const noteUrl = record.metadata?.noteOrigin?.url;
  if (typeof noteUrl === 'string' && /^https?:\/\//i.test(noteUrl)) return noteUrl;
  const uri = record.provenance?.uri;
  if (typeof uri === 'string' && /^https?:\/\//i.test(uri)) return uri;
  return undefined;
}

function notificationReadableText(n: NonNullable<NonNullable<CaptureRecord['metadata']>['notification']>): string {
  return [n.title, n.text, n.bigText, n.subText, ...(n.textLines ?? [])]
    .map(v => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean)
    .join('\n');
}

/** Pure projection from an immutable CaptureRecord into a uniform read-only fact. */
export function normalizeCaptureFact(record: CaptureRecord): NormalizedFact {
  const page = record.metadata?.uiPage?.version === 3 ? record.metadata.uiPage : undefined;
  let fields: Record<string, readonly string[]> | undefined;
  let pageKind: string | undefined;
  let adapterId: string | undefined;
  if (page) {
    pageKind = page.objects[0]?.kind;
    adapterId = page.adapterId;
    fields = {};
    for (const field of page.objects[0]?.fields ?? []) {
      fields[field.name] = field.values.map(v => v.text);
    }
  }

  const url = extractUrl(record, fields);
  const rawNotif = record.metadata?.notification;
  const notification: NormalizedNotificationFact | undefined = rawNotif
    ? {
        action: rawNotif.action,
        title: rawNotif.title,
        text: rawNotif.text,
        bigText: rawNotif.bigText,
        subText: rawNotif.subText,
        textLines: rawNotif.textLines,
      }
    : undefined;

  const rawMedia = record.metadata?.media?.sessions;
  const media: NormalizedMediaSessionFact[] | undefined = rawMedia?.length
    ? rawMedia.map(session => ({
        appId: session.appId,
        appName: session.appName,
        title: session.title,
        artist: session.artist,
        album: session.album,
        playbackState: session.playbackState,
        durationMs: session.durationMs,
      }))
    : undefined;

  const deviceAction = record.metadata?.deviceEvent?.action;

  let text = (record.ocrText ?? '').trim();
  if (!text && rawNotif) text = notificationReadableText(rawNotif);
  if (!text && media?.length) {
    text = media
      .map(s => [s.title, s.artist, s.album].filter(Boolean).join(' - '))
      .filter(Boolean)
      .join('\n');
  }
  if (!text && deviceAction) text = deviceAction;

  const resolvedTime = resolveCaptureEventTime(record);

  return {
    id: record.id,
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    platform: record.platform,
    source: record.source,
    capturedAt: record.capturedAt,
    occurredAt: resolvedTime.effectiveAt,
    eventEnd: resolvedTime.effectiveEnd,
    eventTimeBasis: resolvedTime.basis,
    eventTimeSource: resolvedTime.source,
    durationMs: measuredDurationMs(record),
    appId: record.appId ?? '',
    appName: record.appName ?? '',
    windowTitle: record.windowTitle ?? '',
    ...(url ? { url } : {}),
    ...(pageKind ? { pageKind } : {}),
    ...(adapterId ? { adapterId } : {}),
    text,
    ...(fields ? { fields } : {}),
    ...(notification ? { notification } : {}),
    ...(media ? { media } : {}),
    ...(deviceAction ? { deviceAction } : {}),
  };
}

/**
 * Shared read-only fact layer reader over EvidenceStore.
 * Downstream insight plugins consume normalized cross-source facts through this port
 * rather than duplicating raw capture SQL or mutating core tables.
 */
/** Spread-sample an ordered list to `cap` items while preserving high-signal
 * notes/notifications and covering morning, afternoon, and evening evenly. */
function spreadSampleFacts(facts: readonly NormalizedFact[], cap: number): NormalizedFact[] {
  if (facts.length <= cap) return [...facts];
  if (cap <= 0) return [];
  const highPriority: NormalizedFact[] = [];
  const regular: NormalizedFact[] = [];
  for (const fact of facts) {
    if (fact.source === 'notification' || fact.source === 'note') highPriority.push(fact);
    else regular.push(fact);
  }
  const selected: NormalizedFact[] = [];
  if (highPriority.length <= cap) {
    selected.push(...highPriority);
    const remaining = cap - selected.length;
    if (remaining > 0 && regular.length > 0) {
      const step = regular.length / remaining;
      for (let i = 0; i < remaining; i++) {
        selected.push(regular[Math.min(regular.length - 1, Math.floor(i * step))]!);
      }
    }
  } else {
    const step = highPriority.length / cap;
    for (let i = 0; i < cap; i++) {
      selected.push(highPriority[Math.min(highPriority.length - 1, Math.floor(i * step))]!);
    }
  }
  return selected.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
}

/** Both day readers supply hydrated facts in scan order. Preserve the
 * dedupe window across batches and apply each quota only after the scan. */
export function createDayFactCollector(args: FactDayQuery) {
  const dedupeWindowMs = args.dedupeWindowMs ?? 5 * 60_000;
  const datedAll: NormalizedFact[] = [];
  const undatedAll: NormalizedFact[] = [];
  const lastSeenKey = new Map<string, number>();
  let totalMatched = 0;
  return {
    add(fact: NormalizedFact) {
      totalMatched++;
      if (dedupeWindowMs > 0 && fact.source !== 'notification' && fact.source !== 'note') {
        const ts = Date.parse(fact.occurredAt);
        const key = `${fact.source}|${fact.appId}|${fact.url ?? ''}|${fact.windowTitle.slice(0, 80)}|${fact.text.replace(/\s+/g, ' ').slice(0, 120)}`;
        const prev = lastSeenKey.get(key);
        if (prev !== undefined && Number.isFinite(ts) && ts - prev < dedupeWindowMs) return;
        if (Number.isFinite(ts)) lastSeenKey.set(key, ts);
      }
      if (fact.eventTimeBasis === 'unknown') undatedAll.push(fact);
      else datedAll.push(fact);
    },
    result(): FactDayResult {
      return {
        dated: spreadSampleFacts(datedAll, args.maxDated ?? 400),
        undated: spreadSampleFacts(undatedAll, args.maxUndated ?? 8),
        totalMatched,
      };
    },
  };
}

type StructuredProjectionInput = Pick<ContextItemView, 'uri' | 'payload' | 'outputs'>;

function structuredProjection(item: StructuredProjectionInput) {
  const payload = item.payload as {
    fields?: unknown;
    pageKind?: unknown;
    url?: unknown;
    appVersion?: unknown;
    appVersionName?: unknown;
    structuredKind?: unknown;
    structuredConfidence?: unknown;
    structuredFact?: unknown;
    metadata?: {appVersionName?:unknown};
  };
  const output = item.outputs?.find(candidate => candidate.kind === 'structured_fact');
  const metadata = output?.metadata ?? {};
  const rawFact = metadata.fact ?? payload.structuredFact;
  const parsedFact=rawFact === undefined ? undefined : structuredMobileFactSchema.safeParse(rawFact);
  const structuredFact:StructuredMobileFact|undefined=parsedFact?.success?parsedFact.data:undefined;
  const readFields = (raw:unknown):Record<string,readonly string[]>|undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const entries = Object.entries(raw as Record<string,unknown>).flatMap(([key,value]) => Array.isArray(value) && value.every(entry => typeof entry === 'string') ? [[key,[...value]] as const] : []);
    return entries.length ? Object.fromEntries(entries) : undefined;
  };
  const fields = readFields(metadata.fields) ?? readFields(payload.fields);
  const stringValue = (...values:unknown[]) => values.find((value):value is string => typeof value === 'string' && value.length > 0);
  const structuredKind = stringValue(metadata.structuredKind,payload.structuredKind,structuredFact?.kind) as StructuredMobileFact['kind']|undefined;
  const pageKind = stringValue(metadata.pageKind,payload.pageKind,structuredFact&&['content_view','content_feed','media_view'].includes(structuredFact.kind) ? (structuredFact as Extract<StructuredMobileFact,{kind:'content_view'|'content_feed'|'media_view'}>).pageKind : undefined);
  const url = stringValue(item.uri,metadata.url,payload.url,structuredFact?.kind === 'content_view' ? structuredFact.url : undefined);
  const appVersion = stringValue(metadata.appVersion,payload.appVersion,payload.appVersionName,payload.metadata?.appVersionName);
  const confidence = typeof metadata.confidence === 'number' && Number.isFinite(metadata.confidence) ? metadata.confidence : typeof payload.structuredConfidence === 'number' ? payload.structuredConfidence : undefined;
  return {
    ...(url ? {url} : {}),
    ...(pageKind ? {pageKind} : {}),
    ...(appVersion ? {appVersion} : {}),
    ...(structuredKind ? {structuredKind} : {}),
    ...(confidence !== undefined ? {structuredConfidence:confidence} : {}),
    ...(structuredFact ? {structuredFact} : {}),
    ...(fields ? {fields} : {}),
  };
}

export function mergeStructuredProjection(base: NormalizedFact, item: StructuredProjectionInput | undefined): NormalizedFact {
  return item ? { ...base, ...structuredProjection(item) } : base;
}

export function contextItemToNormalizedFact(item: ContextItemView): NormalizedFact {
  const payload = item.payload as { kind?: string; durationMs?: number; appId?: string; appName?: string };
  const sourceRaw = payload.kind ?? (item.modality === 'blob' ? 'file' : item.sourceKind === 'note' ? 'note' : 'screen');
  const durationMs = typeof payload.durationMs === 'number' && Number.isFinite(payload.durationMs) ? Math.max(0, payload.durationMs) : 0;
  const eventEnd = item.occurredEnd ?? (durationMs > 0 ? new Date(Date.parse(item.occurredAt) + durationMs).toISOString() : item.occurredAt);
  return {
    id: item.id,
    deviceId: item.deviceId,
    deviceName: item.deviceName,
    platform: item.platform,
    source: sourceRaw as FactSource,
    capturedAt: item.observedAt,
    occurredAt: item.occurredAt,
    eventEnd,
    eventTimeBasis: item.timeBasis,
    eventTimeSource: item.timeSource,
    durationMs,
    appId: typeof payload.appId === 'string' ? payload.appId : '',
    appName: typeof payload.appName === 'string' ? payload.appName : '',
    windowTitle: item.title,
    ...structuredProjection(item),
    text: item.contentText,
  };
}

export class FactStreamReader {
  private readonly contextReader: ContextReadService;
  constructor(
    private readonly store: Pick<Store, 'db' | 'currentEvidenceIds' | 'evidence'>,
    private readonly options?: FactStreamReaderOptions,
  ) {
    this.contextReader = new ContextReadService(store.db, {
      getExcludedSourceIds: options?.getExcludedSourceIds,
    });
  }

  private hasLegacyCaptures(): boolean {
    if (!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='items'").get()) return false;
    return (this.store.db.prepare('PRAGMA table_info(items)').all() as Array<{ name: string }>).some(c => c.name === 'fingerprint');
  }

  private excludedSourceIds(): string[] {
    const raw = this.options?.getExcludedSourceIds
      ? this.options.getExcludedSourceIds()
      : readExcludedSourceIds(this.store.db);
    if (!raw.length) return [];
    return [...new Set(raw.filter(id => typeof id === 'string' && id.length > 0))];
  }

  private buildWhere(args: FactStreamQuery): { where: string; params: (string | number)[]; orderBy: string } {
    const mode: FactTimeMode = args.timeMode ?? 'event_or_added';
    const clauses: string[] = ['c.fingerprint IS NOT NULL', 'c.deleted_at IS NULL', "COALESCE(json_extract(c.payload_json, '$.privacy.excluded'), 0) = 0"];
    const params: (string | number)[] = [];
    const excluded = this.excludedSourceIds();
    if (excluded.length) {
      const placeholders = excluded.map(() => '?').join(',');
      clauses.push(`COALESCE(json_extract(c.payload_json, '$.provenance.sourceId'), 'device:' || c.device_id) NOT IN (${placeholders})`);
      params.push(...excluded);
    }
    if (mode === 'added') {
      if (args.after) {
        clauses.push('c.occurred_at >= ?');
        params.push(args.after);
      }
      if (args.before) {
        clauses.push('c.occurred_at < ?');
        params.push(args.before);
      }
    } else {
      if (mode === 'event') {
        clauses.push("COALESCE(c.event_time_basis, 'observed') != 'unknown'");
      }
      if (args.after) {
        clauses.push('COALESCE(c.context_end, c.context_at, c.occurred_at) >= ?');
        params.push(args.after);
      }
      if (args.before) {
        clauses.push('COALESCE(c.context_at, c.occurred_at) < ?');
        params.push(args.before);
      }
    }
    if (args.deviceId) {
      clauses.push('c.device_id = ?');
      params.push(args.deviceId);
    }
    if (args.platform) {
      clauses.push("json_extract(c.payload_json, '$.platform') = ?");
      params.push(args.platform);
    }
    if (args.sources?.length) {
      const placeholders = args.sources.map(() => '?').join(',');
      clauses.push(`json_extract(c.payload_json, '$.source') IN (${placeholders})`);
      params.push(...args.sources);
    }
    if (args.appIds?.length) {
      const placeholders = args.appIds.map(() => '?').join(',');
      clauses.push(`json_extract(c.payload_json, '$.appId') IN (${placeholders})`);
      params.push(...args.appIds);
    }
    if (args.sourceIds !== undefined) {
      clauses.push(`COALESCE(json_extract(c.payload_json, '$.provenance.sourceId'), 'device:' || c.device_id) IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(args.sourceIds));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderBy = mode === 'added'
      ? 'c.occurred_at ASC, c.id ASC'
      : 'COALESCE(c.context_at, c.occurred_at) ASC, c.id ASC';
    return { where, params, orderBy };
  }

  query(args: FactStreamQuery = {}): NormalizedFact[] {
    if (!this.hasLegacyCaptures()) {
      const limit = Math.max(1, Math.min(2000, args.limit ?? 500));
      const items = this.contextReader.query({
        after: args.after,
        before: args.before,
        excludedSourceIds: this.excludedSourceIds(),
        ...(args.sourceIds !== undefined ? { sourceIds: args.sourceIds } : {}),
        limit,
      });
      return items
        .map(contextItemToNormalizedFact)
        .filter(fact => {
          if (args.deviceId && fact.deviceId !== args.deviceId) return false;
          if (args.platform && fact.platform !== args.platform) return false;
          if (args.sources?.length && !args.sources.includes(fact.source)) return false;
          if (args.appIds?.length && !args.appIds.includes(fact.appId)) return false;
          if (args.timeMode === 'event' && fact.eventTimeBasis === 'unknown') return false;
          return true;
        })
        .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
    }
    const { where, params, orderBy } = this.buildWhere(args);
    const limit = Math.max(1, Math.min(2000, args.limit ?? 500));
    const rows = this.store.db
      .prepare(`SELECT c.id FROM items c ${where} ORDER BY ${orderBy} LIMIT ?`)
      .all(...params, limit) as { id: string }[];
    if (!rows.length) return [];
    const current = this.store.currentEvidenceIds(rows.map(row => row.id));
    const shadowed = listAllShadowedIds(this.store.db, this.store as Store);
    const ids = rows.map(row => row.id).filter(id => current.has(id) && !shadowed.has(id));
    if (!ids.length) return [];
    const records = this.store.evidence(ids);
    const emptyTextIds = records.filter(r => !(r.ocrText ?? '').trim()).map(r => r.id);
    const hydrated = emptyTextIds.length ? hydrateDerivedCaptureText(this.store.db, emptyTextIds) : new Map<string, string>();
    const byId = new Map(records.map(record => [record.id, record]));
    const result: NormalizedFact[] = [];
    for (const id of ids) {
      const record = byId.get(id);
      if (!record) continue;
      const base = normalizeCaptureFact(record);
      const contextItem = this.contextReader.getById(id,{includeDeleted:true,includePrivacyExcluded:true});
      const fact = mergeStructuredProjection(base, contextItem);
      const extra = !fact.text ? hydrated.get(id) : undefined;
      result.push(extra ? { ...fact, text: extra } : fact);
    }
    return result;
  }

  /** Read an entire local civil day using exact DST-aware UTC boundaries without
   * morning truncation, deduplicating repetitive captures and separating dated
   * facts from undated added-today items with an independent quota. */
  queryDay(args: FactDayQuery): FactDayResult {
    const tz = normalizeTimeZone(args.timeZone);
    const { after, before } = localDayUtcBounds(args.date, args.date, tz);
    if (!this.hasLegacyCaptures()) {
      const items = this.query({ after, before, sources: args.sources, timeMode: args.timeMode ?? 'event_or_added', limit: 2000 });
      const dated = items.filter(f => f.eventTimeBasis !== 'unknown');
      const undated = items.filter(f => f.eventTimeBasis === 'unknown');
      return {
        dated: spreadSampleFacts(dated, args.maxDated ?? 400),
        undated: spreadSampleFacts(undated, args.maxUndated ?? 8),
        totalMatched: items.length,
      };
    }
    const { where, params, orderBy } = this.buildWhere({
      after,
      before,
      sources: args.sources,
      timeMode: args.timeMode ?? 'event_or_added',
    });
    const stmt = this.store.db.prepare(`SELECT c.id FROM items c ${where} ORDER BY ${orderBy}`);
    const day = createDayFactCollector(args);
    const shadowed = listAllShadowedIds(this.store.db, this.store as Store);
    const flushBatch = (batchIds: string[]) => {
      if (!batchIds.length) return;
      const current = this.store.currentEvidenceIds(batchIds);
      const liveIds = batchIds.filter(id => current.has(id) && !shadowed.has(id));
      if (!liveIds.length) return;
      const records = this.store.evidence(liveIds);
      const emptyTextIds = records.filter(r => !(r.ocrText ?? '').trim()).map(r => r.id);
      const hydrated = emptyTextIds.length ? hydrateDerivedCaptureText(this.store.db, emptyTextIds) : new Map<string, string>();
      const byId = new Map(records.map(r => [r.id, r]));
      for (const id of liveIds) {
        const record = byId.get(id);
        if (!record) continue;
        const baseFact = normalizeCaptureFact(record);
        const contextItem=this.contextReader.getById(id,{includeDeleted:true,includePrivacyExcluded:true});
        const merged = mergeStructuredProjection(baseFact, contextItem);
        const extra = !merged.text ? hydrated.get(id) : undefined;
        const fact = extra ? { ...merged, text: extra } : merged;
        day.add(fact);
      }
    };

    const batch: string[] = [];
    for (const row of stmt.iterate(...params) as Iterable<{ id: string }>) {
      batch.push(row.id);
      if (batch.length >= 250) {
        flushBatch(batch.splice(0, batch.length));
      }
    }
    flushBatch(batch);

    return day.result();
  }

  /** Lightweight single-pass duration facts clipped to exact `[after, before)`
   * bounds — splits multi-hour `stateSeries` and scalar `durationMs` cleanly
   * across midnight boundaries. */
  *durationFacts(args: { after: string; before: string; sourceIds?: readonly string[] }): Generator<DurationFact> {
    const afterMs = Date.parse(args.after);
    const beforeMs = Date.parse(args.before);
    if (!Number.isFinite(afterMs) || !Number.isFinite(beforeMs) || beforeMs <= afterMs) return;
    if (!this.hasLegacyCaptures()) {
      const items = this.contextReader.query({ after: args.after, before: args.before, excludedSourceIds: this.excludedSourceIds(), ...(args.sourceIds !== undefined ? { sourceIds: args.sourceIds } : {}), limit: 10_000 });
      for (const item of items) {
        const fact = contextItemToNormalizedFact(item);
        if (fact.source !== 'activity' && fact.source !== 'media') continue;
        if (fact.durationMs <= 0) continue;
        const startMs = Date.parse(fact.occurredAt);
        const endMs = startMs + fact.durationMs;
        if (!Number.isFinite(startMs)) continue;
        const cs = Math.max(afterMs, startMs);
        const ce = Math.min(beforeMs, endMs);
        if (ce > cs) {
          yield { capturedAt: fact.capturedAt, startAt: new Date(cs).toISOString(), deviceId: fact.deviceId, source: fact.source, platform: fact.platform, appId: fact.appId, appName: fact.appName, durationMs: ce - cs };
        }
      }
      return;
    }
    // Widen SQL scan start by 6h (max stateSeries span) and end by 5m (max scalar
    // durationMs) so intervals crossing either boundary are clipped accurately.
    const scanAfter = new Date(afterMs - 6 * 3600_000).toISOString();
    const scanBefore = new Date(beforeMs + 300_000).toISOString();
    const excluded = this.excludedSourceIds();
    const excludeClause = excluded.length
      ? ` AND COALESCE(json_extract(c.payload_json, '$.provenance.sourceId'), 'device:' || c.device_id) NOT IN (${excluded.map(() => '?').join(',')})`
      : '';
    const grantClause = args.sourceIds !== undefined
      ? " AND COALESCE(json_extract(c.payload_json, '$.provenance.sourceId'), 'device:' || c.device_id) IN (SELECT value FROM json_each(?))"
      : '';
    const grantValues = args.sourceIds !== undefined ? [JSON.stringify(args.sourceIds)] : [];
    const stmt = this.store.db.prepare(`
      SELECT
        c.occurred_at AS captured_at,
        c.device_id,
        json_extract(c.payload_json, '$.source') AS source,
        json_extract(c.payload_json, '$.platform') AS platform,
        json_extract(c.payload_json, '$.appId') AS app_id,
        json_extract(c.payload_json, '$.appName') AS app_name,
        json_extract(c.payload_json, '$.durationMs') AS duration_ms,
        json_extract(c.payload_json, '$.stateSeries.samples') AS samples_json
      FROM items c
      WHERE c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
        AND c.occurred_at >= ? AND c.occurred_at < ?
        AND COALESCE(json_extract(c.payload_json, '$.privacy.excluded'), 0) = 0
        AND json_extract(c.payload_json, '$.source') IN ('activity', 'media')${excludeClause}${grantClause}
        AND (NOT EXISTS(SELECT 1 FROM connector_sync_state v WHERE v.kind = 'source_version' AND v.content_text = c.id)
          OR EXISTS(SELECT 1 FROM connector_sync_state h WHERE h.kind = 'source_head' AND h.content_text = c.id AND h.current = 1))
      ORDER BY c.occurred_at ASC, c.id ASC
    `);
    for (const raw of stmt.iterate(scanAfter, scanBefore, ...excluded, ...grantValues)) {
      const row = raw as {
        captured_at: string;
        device_id: string | null;
        source: 'activity' | 'media';
        platform: string | null;
        app_id: string | null;
        app_name: string | null;
        duration_ms: number | null;
        samples_json: string | null;
      };
      const base = {
        deviceId: row.device_id ?? '',
        source: row.source,
        platform: row.platform ?? '',
        appId: row.app_id ?? '',
        appName: row.app_name ?? '',
      };
      let emittedFromSeries = false;
      if (row.samples_json) {
        try {
          const samples = JSON.parse(row.samples_json) as Array<{ at?: string; durationMs?: number }>;
          if (Array.isArray(samples) && samples.length) {
            emittedFromSeries = true;
            for (const sample of samples) {
              const dur = Math.max(0, Number(sample?.durationMs ?? 0));
              const endMs = Date.parse(sample?.at ?? '');
              if (dur <= 0 || !Number.isFinite(endMs)) continue;
              const clippedStart = Math.max(afterMs, endMs - dur);
              const clippedEnd = Math.min(beforeMs, endMs);
              if (clippedEnd <= clippedStart) continue;
              yield {
                ...base,
                startAt: new Date(clippedStart).toISOString(),
                capturedAt: new Date(clippedEnd).toISOString(),
                durationMs: clippedEnd - clippedStart,
              };
            }
          }
        } catch {
          // fall back to scalar durationMs
        }
      }
      if (!emittedFromSeries) {
        const dur = Math.max(0, Number(row.duration_ms ?? 0));
        const endMs = Date.parse(row.captured_at);
        if (dur > 0 && Number.isFinite(endMs)) {
          const clippedStart = Math.max(afterMs, endMs - dur);
          const clippedEnd = Math.min(beforeMs, endMs);
          if (clippedEnd > clippedStart) {
            yield {
              ...base,
              startAt: new Date(clippedStart).toISOString(),
              capturedAt: new Date(clippedEnd).toISOString(),
              durationMs: clippedEnd - clippedStart,
            };
          }
        } else if (Number.isFinite(endMs) && endMs >= afterMs && endMs < beforeMs) {
          yield {
            ...base,
            startAt: row.captured_at,
            capturedAt: row.captured_at,
            durationMs: 0,
          };
        }
      }
    }
  }

  /** Split duration facts by local civil day across `[from, to]` in `timeZone`. */
  *durationFactsByDay(args: { from: string; to: string; timeZone: string; sourceIds?: readonly string[] }): Generator<DurationFact & { date: string }> {
    const tz = normalizeTimeZone(args.timeZone);
    const { after, before } = localDayUtcBounds(args.from, args.to, tz);
    for (const fact of this.durationFacts({ after, before, ...(args.sourceIds !== undefined ? { sourceIds: args.sourceIds } : {}) })) {
      const startMs = Date.parse(fact.startAt);
      const endMs = startMs + fact.durationMs;
      if (fact.durationMs <= 0 || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        continue;
      }
      // Carry the clipped endpoints too. Otherwise a second-day slice
      // appears to start before midnight when compared with other intervals.
      let cursor = startMs;
      for (const slice of splitIntervalByLocalDay(startMs, endMs, tz)) {
        const sliceStart = cursor;
        cursor += slice.durationMs;
        if (slice.date < args.from || slice.date > args.to) continue;
        yield { ...fact, date: slice.date, durationMs: slice.durationMs,
          startAt: new Date(sliceStart).toISOString(), capturedAt: new Date(cursor).toISOString() };
      }
    }
  }

  windows(args: { after?: string; before?: string; windowMinutes?: number; deviceId?: string; limit?: number } = {}): FactWindow[] {
    const windowMinutes = Math.max(5, Math.min(120, args.windowMinutes ?? 15));
    const windowMs = windowMinutes * 60 * 1000;
    const facts = this.query({
      after: args.after,
      before: args.before,
      deviceId: args.deviceId,
      limit: Math.max(1, Math.min(2000, args.limit ?? 1000)),
    });
    const buckets = new Map<string, {
      windowStart: string;
      windowEnd: string;
      deviceId: string;
      countsBySource: Record<string, number>;
      appMap: Map<string, { appId: string; appName: string; durationMs: number; samples: number }>;
      mediaPlaybackMs: number;
      facts: NormalizedFact[];
    }>();

    for (const fact of facts) {
      const ts = Date.parse(fact.occurredAt || fact.capturedAt);
      const startMs = Math.floor((Number.isFinite(ts) ? ts : 0) / windowMs) * windowMs;
      const windowStart = new Date(startMs).toISOString();
      const windowEnd = new Date(startMs + windowMs).toISOString();
      const key = `${fact.deviceId}|${windowStart}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          windowStart,
          windowEnd,
          deviceId: fact.deviceId,
          countsBySource: {},
          appMap: new Map(),
          mediaPlaybackMs: 0,
          facts: [],
        };
        buckets.set(key, bucket);
      }
      bucket.facts.push(fact);
      bucket.countsBySource[fact.source] = (bucket.countsBySource[fact.source] ?? 0) + 1;
      if (fact.source === 'activity' && fact.durationMs > 0) {
        const appKey = fact.appId || fact.appName || 'unknown';
        const entry = bucket.appMap.get(appKey) ?? { appId: fact.appId, appName: fact.appName || fact.appId, durationMs: 0, samples: 0 };
        entry.durationMs += fact.durationMs;
        entry.samples += 1;
        bucket.appMap.set(appKey, entry);
      } else if (fact.source === 'media' && fact.durationMs > 0) {
        bucket.mediaPlaybackMs += fact.durationMs;
      }
    }

    return [...buckets.values()]
      .sort((a, b) => a.windowStart.localeCompare(b.windowStart) || a.deviceId.localeCompare(b.deviceId))
      .map(bucket => ({
        windowStart: bucket.windowStart,
        windowEnd: bucket.windowEnd,
        deviceId: bucket.deviceId,
        countsBySource: bucket.countsBySource,
        appDurations: [...bucket.appMap.values()].sort((a, b) => b.durationMs - a.durationMs || a.appId.localeCompare(b.appId)),
        mediaPlaybackMs: bucket.mediaPlaybackMs,
        facts: bucket.facts,
      }));
  }

  summarizeRange(args: { after: string; before: string; deviceId?: string; windowMinutes?: number }): FactRangeSummary {
    const windows = this.windows({ after: args.after, before: args.before, deviceId: args.deviceId, windowMinutes: args.windowMinutes, limit: 2000 });
    const countsBySource: Record<string, number> = {};
    const appMap = new Map<string, { appId: string; appName: string; durationMs: number; samples: number }>();
    let totalFacts = 0;
    let totalActiveDurationMs = 0;
    let totalMediaPlaybackMs = 0;

    for (const w of windows) {
      totalFacts += w.facts.length;
      totalMediaPlaybackMs += w.mediaPlaybackMs;
      for (const [source, count] of Object.entries(w.countsBySource)) {
        countsBySource[source] = (countsBySource[source] ?? 0) + count;
      }
      for (const app of w.appDurations) {
        totalActiveDurationMs += app.durationMs;
        const key = app.appId || app.appName || 'unknown';
        const entry = appMap.get(key) ?? { appId: app.appId, appName: app.appName, durationMs: 0, samples: 0 };
        entry.durationMs += app.durationMs;
        entry.samples += app.samples;
        appMap.set(key, entry);
      }
    }

    return {
      after: args.after,
      before: args.before,
      totalFacts,
      countsBySource,
      appDurations: [...appMap.values()].sort((a, b) => b.durationMs - a.durationMs || a.appId.localeCompare(b.appId)),
      totalActiveDurationMs,
      totalMediaPlaybackMs,
      windowCount: windows.length,
    };
  }
}
