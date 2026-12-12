import { sourceContentTime, type CaptureInput, type CaptureRecord } from '@mote/shared';
import type { EvidenceStore as Store } from './evidence-store.js';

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
  readonly durationMs: number;
  readonly appId: string;
  readonly appName: string;
  readonly windowTitle: string;
  readonly url?: string;
  readonly pageKind?: string;
  readonly adapterId?: string;
  readonly text: string;
  readonly fields?: Record<string, readonly string[]>;
  readonly notification?: NormalizedNotificationFact;
  readonly media?: readonly NormalizedMediaSessionFact[];
  readonly deviceAction?: string;
}

export interface FactStreamQuery {
  readonly after?: string;
  readonly before?: string;
  readonly sources?: readonly FactSource[];
  readonly appIds?: readonly string[];
  readonly deviceId?: string;
  readonly platform?: string;
  readonly limit?: number;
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

  return {
    id: record.id,
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    platform: record.platform,
    source: record.source,
    capturedAt: record.capturedAt,
    occurredAt: new Date(sourceContentTime(record)).toISOString(),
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
export class FactStreamReader {
  constructor(private readonly store: Store) {}

  query(args: FactStreamQuery = {}): NormalizedFact[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (args.after) {
      clauses.push('c.captured_at >= ?');
      params.push(args.after);
    }
    if (args.before) {
      clauses.push('c.captured_at < ?');
      params.push(args.before);
    }
    if (args.deviceId) {
      clauses.push('c.device_id = ?');
      params.push(args.deviceId);
    }
    if (args.platform) {
      clauses.push("json_extract(c.json, '$.platform') = ?");
      params.push(args.platform);
    }
    if (args.sources?.length) {
      const placeholders = args.sources.map(() => '?').join(',');
      clauses.push(`json_extract(c.json, '$.source') IN (${placeholders})`);
      params.push(...args.sources);
    }
    if (args.appIds?.length) {
      const placeholders = args.appIds.map(() => '?').join(',');
      clauses.push(`json_extract(c.json, '$.appId') IN (${placeholders})`);
      params.push(...args.appIds);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(2000, args.limit ?? 500));
    const rows = this.store.db
      .prepare(`SELECT c.id FROM captures c ${where} ORDER BY c.captured_at ASC, c.id ASC LIMIT ?`)
      .all(...params, limit) as { id: string }[];
    if (!rows.length) return [];
    const current = this.store.currentEvidenceIds(rows.map(row => row.id));
    const ids = rows.map(row => row.id).filter(id => current.has(id));
    if (!ids.length) return [];
    const records = this.store.evidence(ids);
    const byId = new Map(records.map(record => [record.id, record]));
    const result: NormalizedFact[] = [];
    for (const id of ids) {
      const record = byId.get(id);
      if (record) result.push(normalizeCaptureFact(record));
    }
    return result;
  }

  /** Lightweight single-pass duration facts for activity/media summaries without loading screen/page OCR payloads. */
  *durationFacts(args: { after: string; before: string }): Generator<DurationFact> {
    const stmt = this.store.db.prepare(`
      SELECT
        c.captured_at,
        json_extract(c.json, '$.source') AS source,
        json_extract(c.json, '$.platform') AS platform,
        json_extract(c.json, '$.appId') AS app_id,
        json_extract(c.json, '$.appName') AS app_name,
        json_extract(c.json, '$.durationMs') AS duration_ms,
        json_extract(c.json, '$.stateSeries.samples') AS samples_json
      FROM captures c
      WHERE c.captured_at >= ? AND c.captured_at < ?
        AND json_extract(c.json, '$.source') IN ('activity', 'media')
        AND (NOT EXISTS(SELECT 1 FROM source_versions v WHERE v.capture_id = c.id)
          OR EXISTS(SELECT 1 FROM source_heads h WHERE h.capture_id = c.id AND h.deleted = 0))
      ORDER BY c.captured_at ASC, c.id ASC
    `);
    for (const raw of stmt.iterate(args.after, args.before)) {
      const row = raw as {
        captured_at: string;
        source: 'activity' | 'media';
        platform: string | null;
        app_id: string | null;
        app_name: string | null;
        duration_ms: number | null;
        samples_json: string | null;
      };
      let durationMs = Math.max(0, Number(row.duration_ms ?? 0));
      if (row.samples_json) {
        try {
          const samples = JSON.parse(row.samples_json) as Array<{ durationMs?: number }>;
          if (Array.isArray(samples) && samples.length) {
            durationMs = samples.reduce((sum, s) => sum + Math.max(0, Number(s?.durationMs ?? 0)), 0);
          }
        } catch {
          // fall back to scalar durationMs
        }
      }
      yield {
        capturedAt: row.captured_at,
        source: row.source,
        platform: row.platform ?? '',
        appId: row.app_id ?? '',
        appName: row.app_name ?? '',
        durationMs,
      };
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
      const ts = Date.parse(fact.capturedAt);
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
