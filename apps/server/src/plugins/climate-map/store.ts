import type { DatabaseSync } from 'node:sqlite';
import {
  CLIMATE_WEATHERS,
  DEFAULT_CLIMATE_ACTIVITY_MIX,
  DEFAULT_CLIMATE_SETTINGS,
  type ClimateActivityCategory,
  type ClimateActivityItem,
  type ClimateActivityMix,
  type ClimateDayPatch,
  type ClimateDayRecord,
  type ClimateEvidenceItem,
  type ClimateMapSettings,
  type ClimateRecordSource,
  type ClimateWeather,
  type ClimateYearDay,
} from '@mote/shared/climate-map';
import { formatEvidenceRef, moteConversationSourceId, resolveCaptureEventTime, type EventTimeBasis } from '@mote/shared';
import { readExcludedSourceIds } from '../../fact-stream.js';
import { availableFileAttachmentSql, readableFileSql } from '../../file-access.js';
import { localDateKey, localDayUtcBounds, localTimeHm, monthDateKeys, normalizeTimeZone, yearDateKeys } from './date.js';

const WEATHER_DEFAULTS: Record<ClimateWeather, { energy: number | null; pressure: number | null }> = {
  flow: { energy: 86, pressure: 40 },
  bright: { energy: 78, pressure: 28 },
  calm: { energy: 60, pressure: 20 },
  steady: { energy: 62, pressure: 45 },
  tense: { energy: 74, pressure: 85 },
  drained: { energy: 30, pressure: 42 },
  blank: { energy: null, pressure: null },
};

export interface StoredClimateDay {
  date: string;
  weather: ClimateWeather;
  keyword: string;
  energy: number | null;
  pressure: number | null;
  summary: string;
  highlight: string | null;
  ownerNote: string;
  source: ClimateRecordSource;
  activityMix: ClimateActivityMix;
  activities: ClimateActivityItem[];
  analyzedAt: string | null;
  updatedAt: string;
}

export interface DayContextSnapshot {
  date: string;
  evidence: ClimateEvidenceItem[];
  totalEvidenceCount: number;
  promptLines: string[];
}

function clampPercent(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeMix(mix?: Partial<ClimateActivityMix>): ClimateActivityMix {
  if (!mix) return { ...DEFAULT_CLIMATE_ACTIVITY_MIX };
  const create = Math.max(0, Math.round(Number(mix.create) || 0));
  const collab = Math.max(0, Math.round(Number(mix.collab) || 0));
  const life = Math.max(0, Math.round(Number(mix.life) || 0));
  const chores = Math.max(0, Math.round(Number(mix.chores) || 0));
  const total = create + collab + life + chores;
  if (total <= 0) return { ...DEFAULT_CLIMATE_ACTIVITY_MIX };
  const scaled = {
    create: Math.round((create / total) * 100),
    collab: Math.round((collab / total) * 100),
    life: Math.round((life / total) * 100),
    chores: 0,
  };
  scaled.chores = Math.max(0, 100 - scaled.create - scaled.collab - scaled.life);
  return scaled;
}

function excerptOf(raw: unknown, max = 140): string {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isRecordingCapture(source: string, mime: string | null, contentRole: string | null): boolean {
  if (source === 'recording' || source === 'audio') return true;
  if (contentRole === 'transcript') return true;
  if (source === 'file' && mime?.startsWith('audio/')) return true;
  return false;
}

function captureBucket(source: string, mime: string | null, contentRole: string | null): keyof ClimateMapSettings['sources'] {
  if (source === 'note') return 'notes';
  if (source === 'calendar' || source === 'event') return 'calendar';
  if (isRecordingCapture(source, mime, contentRole)) return 'recordings';
  if (source === 'message') return 'chat';
  return 'captures';
}

function captureKindCode(source: string, mime: string | null, contentRole: string | null): string {
  if (source === 'note') return 'note';
  if (source === 'calendar' || source === 'event') return 'calendar';
  if (isRecordingCapture(source, mime, contentRole)) return 'recording';
  if (source === 'file') return 'file';
  if (source === 'message') return 'chat';
  if (source === 'screen' || source === 'ui_page') return 'screen';
  return 'record';
}

const MAX_ACCEPTED_CAPTURES = 80;
const MAX_ACCEPTED_UNDATED = 8;
const MAX_ACCEPTED_TURNS = 60;
const MAX_ACCEPTED_MEMORIES = 60;

export class ClimateMapStore {
  private readonly db: DatabaseSync;
  private readonly defaultTimeZone?: (explicit?: string) => string;
  private readonly getExcludedSourceIds?: () => readonly string[];
  private initialized = false;

  constructor(
    db: DatabaseSync,
    defaultTimeZone?: (explicit?: string) => string,
    getExcludedSourceIds?: () => readonly string[],
  ) {
    this.db = db;
    this.defaultTimeZone = defaultTimeZone;
    this.getExcludedSourceIds = getExcludedSourceIds;
  }

  private excludedSourceIds(): string[] {
    const raw = this.getExcludedSourceIds ? this.getExcludedSourceIds() : readExcludedSourceIds(this.db);
    if (!raw.length) return [];
    return [...new Set(raw.filter(id => typeof id === 'string' && id.length > 0))];
  }

  private memoryTouchesExcludedSource(memoryJson: string, excluded: ReadonlySet<string>): boolean {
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

  private resolveTz(explicit?: string): string {
    if (explicit?.trim()) return normalizeTimeZone(explicit);
    return normalizeTimeZone(this.defaultTimeZone?.() ?? DEFAULT_CLIMATE_SETTINGS.timeZone);
  }

  /** Lazily create plugin-owned tables without modifying core vault schema. */
  ensureSchema(): void {
    if (this.initialized) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS climate_map_days (
        date TEXT PRIMARY KEY,
        weather TEXT NOT NULL,
        keyword TEXT NOT NULL,
        energy INTEGER,
        pressure INTEGER,
        summary TEXT NOT NULL DEFAULT '',
        highlight TEXT,
        owner_note TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'empty',
        activity_mix_json TEXT NOT NULL DEFAULT '{}',
        activities_json TEXT NOT NULL DEFAULT '[]',
        analyzed_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS climate_map_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.initialized = true;
  }

  getSettings(fallbackTz?: string): ClimateMapSettings {
    this.ensureSchema();
    const row = this.db.prepare('SELECT json FROM climate_map_settings WHERE id = 1').get() as { json?: string } | undefined;
    const baseTz = this.resolveTz(fallbackTz);
    if (!row?.json) {
      return {
        sources: { ...DEFAULT_CLIMATE_SETTINGS.sources },
        honestBlank: DEFAULT_CLIMATE_SETTINGS.honestBlank,
        timeZone: baseTz,
      };
    }
    try {
      const parsed = JSON.parse(row.json) as Partial<ClimateMapSettings>;
      return {
        sources: {
          notes: parsed.sources?.notes ?? true,
          chat: parsed.sources?.chat ?? true,
          calendar: parsed.sources?.calendar ?? true,
          recordings: parsed.sources?.recordings ?? true,
          captures: parsed.sources?.captures ?? true,
          memories: parsed.sources?.memories ?? true,
        },
        honestBlank: parsed.honestBlank ?? true,
        timeZone: normalizeTimeZone(parsed.timeZone ?? baseTz),
      };
    } catch {
      return {
        sources: { ...DEFAULT_CLIMATE_SETTINGS.sources },
        honestBlank: DEFAULT_CLIMATE_SETTINGS.honestBlank,
        timeZone: baseTz,
      };
    }
  }

  updateSettings(patch: Partial<ClimateMapSettings>): ClimateMapSettings {
    this.ensureSchema();
    const current = this.getSettings();
    const next: ClimateMapSettings = {
      sources: {
        ...current.sources,
        ...(patch.sources ?? {}),
      },
      honestBlank: patch.honestBlank ?? current.honestBlank,
      timeZone: patch.timeZone !== undefined ? normalizeTimeZone(patch.timeZone) : current.timeZone,
    };
    const now = new Date().toISOString();
    this.db.prepare(
      'INSERT INTO climate_map_settings (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at',
    ).run(JSON.stringify(next), now);
    return next;
  }

  private rowToStored(row: Record<string, unknown>): StoredClimateDay {
    const weatherRaw = String(row.weather ?? 'blank');
    const weather: ClimateWeather = (CLIMATE_WEATHERS as readonly string[]).includes(weatherRaw)
      ? (weatherRaw as ClimateWeather)
      : 'blank';
    const sourceRaw = String(row.source ?? 'empty');
    const source: ClimateRecordSource = ['owner', 'inferred', 'mixed', 'empty'].includes(sourceRaw)
      ? (sourceRaw as ClimateRecordSource)
      : 'empty';
    let activityMix: ClimateActivityMix = { ...DEFAULT_CLIMATE_ACTIVITY_MIX };
    try { activityMix = normalizeMix(JSON.parse(String(row.activity_mix_json ?? '{}'))); } catch {}
    let activities: ClimateActivityItem[] = [];
    try {
      const parsed = JSON.parse(String(row.activities_json ?? '[]'));
      if (Array.isArray(parsed)) {
        activities = parsed
          .filter(item => item && typeof item === 'object' && typeof item.title === 'string')
          .map(item => ({
            time: typeof item.time === 'string' ? item.time : '',
            category: (['create', 'collab', 'life', 'chores'].includes(item.category) ? item.category : 'chores') as ClimateActivityCategory,
            title: String(item.title),
          }));
      }
    } catch {}
    return {
      date: String(row.date),
      weather,
      keyword: String(row.keyword ?? ''),
      energy: row.energy === null || row.energy === undefined ? null : Number(row.energy),
      pressure: row.pressure === null || row.pressure === undefined ? null : Number(row.pressure),
      summary: String(row.summary ?? ''),
      highlight: row.highlight ? String(row.highlight) : null,
      ownerNote: String(row.owner_note ?? ''),
      source,
      activityMix,
      activities,
      analyzedAt: row.analyzed_at ? String(row.analyzed_at) : null,
      updatedAt: String(row.updated_at ?? ''),
    };
  }

  getStoredDay(date: string): StoredClimateDay | null {
    this.ensureSchema();
    const row = this.db.prepare('SELECT * FROM climate_map_days WHERE date = ?').get(date) as Record<string, unknown> | undefined;
    return row ? this.rowToStored(row) : null;
  }

  getStoredRange(startDate: string, endDate: string): Map<string, StoredClimateDay> {
    this.ensureSchema();
    const rows = this.db.prepare('SELECT * FROM climate_map_days WHERE date >= ? AND date <= ? ORDER BY date ASC')
      .all(startDate, endDate) as Record<string, unknown>[];
    const result = new Map<string, StoredClimateDay>();
    for (const row of rows) {
      const parsed = this.rowToStored(row);
      result.set(parsed.date, parsed);
    }
    return result;
  }

  private saveStored(day: StoredClimateDay): void {
    this.ensureSchema();
    this.db.prepare(`
      INSERT INTO climate_map_days (
        date, weather, keyword, energy, pressure, summary, highlight, owner_note,
        source, activity_mix_json, activities_json, analyzed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET
        weather = excluded.weather,
        keyword = excluded.keyword,
        energy = excluded.energy,
        pressure = excluded.pressure,
        summary = excluded.summary,
        highlight = excluded.highlight,
        owner_note = excluded.owner_note,
        source = excluded.source,
        activity_mix_json = excluded.activity_mix_json,
        activities_json = excluded.activities_json,
        analyzed_at = excluded.analyzed_at,
        updated_at = excluded.updated_at
    `).run(
      day.date,
      day.weather,
      day.keyword,
      day.energy,
      day.pressure,
      day.summary,
      day.highlight,
      day.ownerNote,
      day.source,
      JSON.stringify(day.activityMix),
      JSON.stringify(day.activities),
      day.analyzedAt,
      day.updatedAt,
    );
  }

  private hasTable(name: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  }

  /** Match EvidenceStore's current-record and privacy visibility rules without reading excluded/deleted/stale rows. */
  private visibleCaptureClauses(): string[] {
    const clauses: string[] = [
      "COALESCE(json_extract(captures.json, '$.privacy.excluded'), 0) = 0",
      "COALESCE(json_extract(captures.json, '$.privacy.collection'), 'content') != 'activity'",
      "COALESCE(json_extract(captures.json, '$.source'), 'screen') NOT IN ('activity', 'device_event')",
    ];
    if (this.hasTable('source_versions') && this.hasTable('source_heads')) {
      const fileHeadsBranch = this.hasTable('file_heads')
        ? ' OR captures.id IN (SELECT capture_id FROM file_heads)'
        : '';
      clauses.push(
        `(NOT EXISTS(SELECT 1 FROM source_versions v WHERE v.capture_id = captures.id) OR EXISTS(SELECT 1 FROM source_heads h WHERE h.capture_id = captures.id AND h.deleted = 0)${fileHeadsBranch})`,
      );
    }
    if (
      this.hasTable('file_versions') &&
      this.hasTable('file_heads') &&
      this.hasTable('source_connections') &&
      this.hasTable('source_heads')
    ) {
      clauses.push(
        `(NOT EXISTS(SELECT 1 FROM file_versions v WHERE v.capture_id = captures.id) OR ${readableFileSql('captures.id')})`,
      );
      clauses.push(availableFileAttachmentSql(this.db, 'captures.id'));
      if (this.hasTable('file_evidence_links')) {
        clauses.push(
          '(EXISTS(SELECT 1 FROM file_versions own WHERE own.capture_id = captures.id) OR NOT EXISTS(SELECT 1 FROM file_evidence_links l JOIN file_versions parent ON parent.capture_id = l.parent_id WHERE l.capture_id = captures.id))',
        );
      }
    }
    return clauses;
  }

  /** Published, non-superseded memories valid during historical inspection.
   * Unlike live recall (`validUntil > now`), Climate Map reviews past days so
   * expired historical memories remain visible on the day they occurred. */
  private publishedMemoryWhere(): string {
    return [
      "json_extract(json, '$.status') = 'published'",
      "json_extract(json, '$.supersededBy') IS NULL",
      "(json_extract(json, '$.validUntil') IS NULL OR julianday(json_extract(json, '$.validUntil')) > julianday(?))",
    ].join(' AND ');
  }

  private resolveMemoryEventIso(row: { event_time_start?: string | null; sort_at?: number | null; created_at: string; valid_from?: string | null }): string {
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

  private normalizeMemoryBasis(raw: string | null | undefined): EventTimeBasis {
    if (raw === 'occurred' || raw === 'recorded' || raw === 'scheduled' || raw === 'observed' || raw === 'inferred' || raw === 'unknown') {
      return raw;
    }
    return 'occurred';
  }

  private undatedPolicy: 'annotated' | 'include' | 'exclude' = 'annotated';

  setUndatedImportPolicy(policy: 'annotated' | 'include' | 'exclude'): void {
    this.undatedPolicy = policy;
  }

  getUndatedImportPolicy(): 'annotated' | 'include' | 'exclude' {
    return this.undatedPolicy;
  }

  /** Count real Mote items per local day across a date window (exact DST-aware UTC bounds). */
  countEvidenceByDate(startDate: string, endDate: string, timeZone: string, sources: ClimateMapSettings['sources']): Map<string, number> {
    const counts = new Map<string, number>();
    const bump = (day: string) => {
      if (day >= startDate && day <= endDate) counts.set(day, (counts.get(day) ?? 0) + 1);
    };
    const { after, before, afterMs, beforeMs } = localDayUtcBounds(startDate, endDate, timeZone);
    const seenCaptureIds = new Set<string>();
    const excluded = this.excludedSourceIds();
    const excludedSet = new Set(excluded);

    if (this.hasTable('captures')) {
      const visible = this.visibleCaptureClauses().join(' AND ');
      const excludeClause = excluded.length
        ? ` AND COALESCE(json_extract(captures.json, '$.provenance.sourceId'), 'device:' || captures.device_id) NOT IN (${excluded.map(() => '?').join(',')})`
        : '';
      const stmt = this.db.prepare(
        `SELECT id, COALESCE(context_at, captured_at) AS ts, event_time_basis AS basis, json_extract(json, '$.source') AS src, mime, json_extract(json, '$.provenance.document.contentRole') AS content_role FROM captures WHERE COALESCE(context_end, context_at, captured_at) >= ? AND COALESCE(context_at, captured_at) < ? AND ${visible}${excludeClause}`,
      );
      for (const raw of stmt.iterate(after, before, ...excluded)) {
        const row = raw as { id: string; ts: string; basis: string | null; src: string | null; mime: string | null; content_role: string | null };
        if (this.undatedPolicy === 'exclude' && row.basis === 'unknown') continue;
        const bucket = captureBucket(row.src ?? 'screen', row.mime, row.content_role);
        if (!sources[bucket]) continue;
        const day = localDateKey(row.ts, timeZone);
        if (day >= startDate && day <= endDate) {
          seenCaptureIds.add(row.id);
          bump(day);
        }
      }
    }

    if (sources.chat && !excludedSet.has(moteConversationSourceId) && this.hasTable('conversation_turns')) {
      const stmt = this.db.prepare(
        "SELECT id, json_extract(json, '$.createdAt') AS ts, json_extract(json, '$.supersededBy') AS superseded FROM conversation_turns WHERE json_extract(json, '$.createdAt') >= ? AND json_extract(json, '$.createdAt') < ?",
      );
      for (const raw of stmt.iterate(after, before)) {
        const row = raw as { id: string; ts: string | null; superseded: string | null };
        if (!row.ts || seenCaptureIds.has(row.id)) continue;
        if (row.superseded && row.superseded !== '[]') continue;
        bump(localDateKey(row.ts, timeZone));
      }
    }

    if (sources.memories && this.hasTable('memories')) {
      const depExclude = excluded.length && this.hasTable('memory_dependencies') && this.hasTable('captures')
        ? ` AND NOT EXISTS (SELECT 1 FROM memory_dependencies md JOIN captures c ON c.id = md.evidence_id WHERE md.memory_id = memories.id AND COALESCE(json_extract(c.json, '$.provenance.sourceId'), 'device:' || c.device_id) IN (${excluded.map(() => '?').join(',')}))`
        : '';
      const depParams = depExclude ? excluded : [];
      const stmt = this.db.prepare(
        `SELECT created_at, sort_at, event_start, json_extract(json, '$.eventTime.start') AS event_time_start, json_extract(json, '$.validFrom') AS valid_from, json FROM memories WHERE ${this.publishedMemoryWhere()} AND ((event_start IS NOT NULL AND event_start >= ? AND event_start < ?) OR (sort_at IS NOT NULL AND sort_at >= ? AND sort_at < ?) OR (json_extract(json, '$.validFrom') >= ? AND json_extract(json, '$.validFrom') < ?) OR (sort_at IS NULL AND event_start IS NULL AND created_at >= ? AND created_at < ?))${depExclude}`,
      );
      for (const raw of stmt.iterate(after, after, before, afterMs, beforeMs, after, before, after, before, ...depParams)) {
        const row = raw as { created_at: string; sort_at: number | null; event_start: string | null; event_time_start: string | null; valid_from: string | null; json: string };
        if (this.memoryTouchesExcludedSource(row.json, excludedSet)) continue;
        const ts = this.resolveMemoryEventIso(row);
        bump(localDateKey(ts, timeZone));
      }
    }

    return counts;
  }

  /** Gather actual Mote evidence items & compact prompt text for one local date.
   * Dated facts and undated added-today imports use independent quotas so bulk
   * undated imports never crowd out the day's real notes, calendar, or memories. */
  gatherDayContext(date: string, timeZone: string, sources: ClimateMapSettings['sources']): DayContextSnapshot {
    const { after, before, afterMs, beforeMs } = localDayUtcBounds(date, date, timeZone);
    type Entry = { sortTs: number; item: ClimateEvidenceItem; promptLine: string; undated: boolean };
    const datedItems: Entry[] = [];
    const undatedItems: Entry[] = [];
    const seenCaptureIds = new Set<string>();
    const excluded = this.excludedSourceIds();
    const excludedSet = new Set(excluded);

    if (this.hasTable('captures')) {
      const visible = this.visibleCaptureClauses().join(' AND ');
      const excludeClause = excluded.length
        ? ` AND COALESCE(json_extract(captures.json, '$.provenance.sourceId'), 'device:' || captures.device_id) NOT IN (${excluded.map(() => '?').join(',')})`
        : '';
      const stmt = this.db.prepare(
        `SELECT id, COALESCE(context_at, captured_at) AS ts, event_time_basis AS basis, mime, summary, json FROM captures WHERE COALESCE(context_end, context_at, captured_at) >= ? AND COALESCE(context_at, captured_at) < ? AND ${visible}${excludeClause} ORDER BY COALESCE(context_at, captured_at) ASC`,
      );

      let acceptedDated = 0;
      let acceptedUndated = 0;
      for (const raw of stmt.iterate(after, before, ...excluded)) {
        if (acceptedDated >= MAX_ACCEPTED_CAPTURES && acceptedUndated >= MAX_ACCEPTED_UNDATED) break;
        const row = raw as { id: string; ts: string; basis: string | null; mime: string | null; summary: string | null; json: string };
        if (localDateKey(row.ts, timeZone) !== date) continue;
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(row.json) as Record<string, unknown>; } catch { continue; }
        const src = String(parsed.source ?? 'screen');
        const privacy = parsed.privacy as { collection?: string; excluded?: boolean } | undefined;
        if (privacy?.excluded || privacy?.collection === 'activity' || src === 'activity' || src === 'device_event') continue;
        const provenance = parsed.provenance as { document?: { contentRole?: string } } | undefined;
        const contentRole = typeof provenance?.document?.contentRole === 'string' ? provenance.document.contentRole : null;
        const bucket = captureBucket(src, row.mime, contentRole);
        if (!sources[bucket]) continue;

        const basis = (row.basis || resolveCaptureEventTime(parsed as { capturedAt: string }).basis) as EventTimeBasis;
        const isUndated = basis === 'unknown';
        if (isUndated && this.undatedPolicy === 'exclude') continue;
        const treatAsBoundedUndated = isUndated && this.undatedPolicy === 'annotated';
        if (treatAsBoundedUndated && acceptedUndated >= MAX_ACCEPTED_UNDATED) continue;
        if (!treatAsBoundedUndated && acceptedDated >= MAX_ACCEPTED_CAPTURES) continue;

        const appName = typeof parsed.appName === 'string' ? parsed.appName : '';
        const windowTitle = typeof parsed.windowTitle === 'string' ? parsed.windowTitle : '';
        const ocrText = typeof parsed.ocrText === 'string' ? parsed.ocrText : '';
        const mood = typeof parsed.mood === 'string' ? parsed.mood : '';
        const excerpt = excerptOf(row.summary || ocrText || windowTitle || mood, 160);
        if (!excerpt && !windowTitle) continue;

        const kind = captureKindCode(src, row.mime, contentRole);
        const label = excerptOf(windowTitle || appName || kind, 60) || kind;
        const time = localTimeHm(row.ts, timeZone);
        const ref = formatEvidenceRef('capture', row.id);
        const moodTag = mood ? ` [owner mood: ${mood}]` : '';
        const undatedTag = treatAsBoundedUndated ? ' [added on this date, original event date unknown]' : '';

        seenCaptureIds.add(row.id);
        const entry: Entry = {
          sortTs: Date.parse(row.ts) || 0,
          item: { ref, kind, label, time, excerpt: excerpt || label, timeBasis: basis },
          promptLine: `[${time}] (${kind}) ${label}${moodTag}${undatedTag}: ${excerptOf(ocrText || row.summary || windowTitle, 280)}`,
          undated: treatAsBoundedUndated,
        };
        if (treatAsBoundedUndated) {
          acceptedUndated++;
          undatedItems.push(entry);
        } else {
          acceptedDated++;
          datedItems.push(entry);
        }
      }
    }

    if (sources.chat && !excludedSet.has(moteConversationSourceId) && this.hasTable('conversation_turns')) {
      const stmt = this.db.prepare(
        "SELECT id, json_extract(json, '$.createdAt') AS ts, json FROM conversation_turns WHERE json_extract(json, '$.createdAt') >= ? AND json_extract(json, '$.createdAt') < ? ORDER BY ts ASC",
      );
      let acceptedTurns = 0;
      for (const raw of stmt.iterate(after, before)) {
        if (acceptedTurns >= MAX_ACCEPTED_TURNS) break;
        const row = raw as { id: string; ts: string | null; json: string };
        if (!row.ts || seenCaptureIds.has(row.id) || localDateKey(row.ts, timeZone) !== date) continue;
        let parsed: { question?: string; supersededBy?: unknown[] } | undefined;
        try { parsed = JSON.parse(row.json) as { question?: string; supersededBy?: unknown[] }; } catch { continue; }
        if (Array.isArray(parsed?.supersededBy) && parsed.supersededBy.length > 0) continue;
        const question = excerptOf(parsed?.question, 220);
        if (!question) continue;
        const time = localTimeHm(row.ts, timeZone);
        acceptedTurns++;
        datedItems.push({
          sortTs: Date.parse(row.ts) || 0,
          item: { ref: `turn:${row.id}`, kind: 'chat', label: 'Mote Chat', time, excerpt: question, timeBasis: 'observed' },
          promptLine: `[${time}] (chat) Owner: ${question}`,
          undated: false,
        });
      }
    }

    if (sources.memories && this.hasTable('memories')) {
      const depExclude = excluded.length && this.hasTable('memory_dependencies') && this.hasTable('captures')
        ? ` AND NOT EXISTS (SELECT 1 FROM memory_dependencies md JOIN captures c ON c.id = md.evidence_id WHERE md.memory_id = memories.id AND COALESCE(json_extract(c.json, '$.provenance.sourceId'), 'device:' || c.device_id) IN (${excluded.map(() => '?').join(',')}))`
        : '';
      const depParams = depExclude ? excluded : [];
      const stmt = this.db.prepare(
        `SELECT id, created_at, sort_at, event_start, event_time_basis, json_extract(json, '$.eventTime.start') AS event_time_start, json_extract(json, '$.validFrom') AS valid_from, json FROM memories WHERE ${this.publishedMemoryWhere()} AND ((event_start IS NOT NULL AND event_start >= ? AND event_start < ?) OR (sort_at IS NOT NULL AND sort_at >= ? AND sort_at < ?) OR (json_extract(json, '$.validFrom') >= ? AND json_extract(json, '$.validFrom') < ?) OR (sort_at IS NULL AND event_start IS NULL AND created_at >= ? AND created_at < ?))${depExclude} ORDER BY COALESCE(sort_at, 0) ASC, created_at ASC`,
      );
      let acceptedMemories = 0;
      for (const raw of stmt.iterate(after, after, before, afterMs, beforeMs, after, before, after, before, ...depParams)) {
        if (acceptedMemories >= MAX_ACCEPTED_MEMORIES) break;
        const row = raw as { id: string; created_at: string; sort_at: number | null; event_start: string | null; event_time_basis: string | null; event_time_start: string | null; valid_from: string | null; json: string };
        if (this.memoryTouchesExcludedSource(row.json, excludedSet)) continue;
        const ts = this.resolveMemoryEventIso(row);
        if (localDateKey(ts, timeZone) !== date) continue;
        let parsed: { title?: string; statement?: string; status?: string; supersededBy?: string } | undefined;
        try { parsed = JSON.parse(row.json) as { title?: string; statement?: string; status?: string; supersededBy?: string }; } catch { continue; }
        if (parsed?.status !== 'published' || parsed?.supersededBy) continue;
        const title = excerptOf(parsed?.title, 60) || 'Memory';
        const statement = excerptOf(parsed?.statement, 220);
        if (!statement) continue;
        const time = localTimeHm(ts, timeZone);
        const basis = this.normalizeMemoryBasis(row.event_time_basis);
        acceptedMemories++;
        datedItems.push({
          sortTs: Date.parse(ts) || 0,
          item: { ref: formatEvidenceRef('memory', row.id), kind: 'memory', label: title, time, excerpt: statement, timeBasis: basis },
          promptLine: `[${time}] (memory) ${title}: ${statement}`,
          undated: false,
        });
      }
    }

    datedItems.sort((a, b) => a.sortTs - b.sortTs);
    undatedItems.sort((a, b) => a.sortTs - b.sortTs);
    // Dated items take priority in both preview list (40) and prompt budget (50);
    // undated added-today imports occupy their own bounded trailing slice.
    const promptBudgetDated = Math.max(0, 50 - Math.min(undatedItems.length, MAX_ACCEPTED_UNDATED));
    const promptSelection = [...datedItems.slice(0, promptBudgetDated), ...undatedItems.slice(0, MAX_ACCEPTED_UNDATED)];
    const evidenceBudgetDated = Math.max(0, 40 - Math.min(undatedItems.length, MAX_ACCEPTED_UNDATED));
    const evidenceSelection = [...datedItems.slice(0, evidenceBudgetDated), ...undatedItems.slice(0, MAX_ACCEPTED_UNDATED)];
    const totalEvidenceCount = this.countEvidenceByDate(date, date, timeZone, sources).get(date) ?? (datedItems.length + undatedItems.length);
    return {
      date,
      evidence: evidenceSelection.map(entry => entry.item),
      totalEvidenceCount: Math.max(totalEvidenceCount, datedItems.length + undatedItems.length),
      promptLines: promptSelection.map(entry => entry.promptLine),
    };
  }

  private emptyRecord(date: string, evidenceCount: number, evidence: ClimateEvidenceItem[] = []): ClimateDayRecord {
    return {
      date,
      weather: 'blank',
      keyword: '',
      energy: null,
      pressure: null,
      summary: '',
      highlight: null,
      ownerNote: '',
      source: 'empty',
      activityMix: { ...DEFAULT_CLIMATE_ACTIVITY_MIX },
      activities: [],
      evidence,
      evidenceCount,
      analyzedAt: null,
      updatedAt: '',
    };
  }

  getDay(date: string, timeZone?: string): ClimateDayRecord {
    const settings = this.getSettings(timeZone);
    const tz = normalizeTimeZone(timeZone ?? settings.timeZone);
    const stored = this.getStoredDay(date);
    const ctx = this.gatherDayContext(date, tz, settings.sources);
    if (!stored) return this.emptyRecord(date, ctx.totalEvidenceCount, ctx.evidence);
    return {
      ...stored,
      evidence: ctx.evidence,
      evidenceCount: ctx.totalEvidenceCount,
    };
  }

  getMonth(year: number, month: number, timeZone?: string): {
    timeZone: string;
    today: string;
    days: ClimateDayRecord[];
    counts: Record<ClimateWeather, number>;
    recordedDays: number;
    blankDays: number;
    sunnyDays: number;
    stormDays: number;
    avgEnergy: number | null;
    avgPressure: number | null;
  } {
    const settings = this.getSettings(timeZone);
    const tz = normalizeTimeZone(timeZone ?? settings.timeZone);
    const keys = monthDateKeys(year, month);
    const startDate = keys[0]!;
    const endDate = keys[keys.length - 1]!;
    const today = localDateKey(new Date(), tz);
    const stored = this.getStoredRange(startDate, endDate);
    const evidenceCounts = this.countEvidenceByDate(startDate, endDate, tz, settings.sources);

    const counts: Record<ClimateWeather, number> = {
      flow: 0, bright: 0, calm: 0, steady: 0, tense: 0, drained: 0, blank: 0,
    };
    let recordedDays = 0;
    let blankDays = 0;
    let sunnyDays = 0;
    let stormDays = 0;
    let energySum = 0;
    let energyCount = 0;
    let pressureSum = 0;
    let pressureCount = 0;

    const days: ClimateDayRecord[] = keys.map(date => {
      const evCount = evidenceCounts.get(date) ?? 0;
      const existing = stored.get(date);
      const record: ClimateDayRecord = existing
        ? { ...existing, evidence: [], evidenceCount: evCount }
        : this.emptyRecord(date, evCount);

      if (date <= today) {
        counts[record.weather]++;
        if (record.weather === 'blank') {
          blankDays++;
        } else {
          recordedDays++;
          if (record.weather === 'flow' || record.weather === 'bright' || record.weather === 'calm') sunnyDays++;
          if (record.weather === 'tense') stormDays++;
          if (record.energy !== null) { energySum += record.energy; energyCount++; }
          if (record.pressure !== null) { pressureSum += record.pressure; pressureCount++; }
        }
      }
      return record;
    });

    return {
      timeZone: tz,
      today,
      days,
      counts,
      recordedDays,
      blankDays,
      sunnyDays,
      stormDays,
      avgEnergy: energyCount ? Math.round(energySum / energyCount) : null,
      avgPressure: pressureCount ? Math.round(pressureSum / pressureCount) : null,
    };
  }

  getYear(year: number, timeZone?: string): {
    timeZone: string;
    today: string;
    days: ClimateYearDay[];
    counts: Record<ClimateWeather, number>;
    recordedDays: number;
    blankDays: number;
    sunnyDays: number;
    avgEnergy: number | null;
  } {
    const settings = this.getSettings(timeZone);
    const tz = normalizeTimeZone(timeZone ?? settings.timeZone);
    const keys = yearDateKeys(year);
    const startDate = keys[0]!;
    const endDate = keys[keys.length - 1]!;
    const today = localDateKey(new Date(), tz);
    const stored = this.getStoredRange(startDate, endDate);
    const evidenceCounts = this.countEvidenceByDate(startDate, endDate, tz, settings.sources);

    const counts: Record<ClimateWeather, number> = {
      flow: 0, bright: 0, calm: 0, steady: 0, tense: 0, drained: 0, blank: 0,
    };
    let recordedDays = 0;
    let blankDays = 0;
    let sunnyDays = 0;
    let energySum = 0;
    let energyCount = 0;

    const days: ClimateYearDay[] = keys.map(date => {
      const evCount = evidenceCounts.get(date) ?? 0;
      const existing = stored.get(date);
      const day: ClimateYearDay = existing
        ? {
            date,
            weather: existing.weather,
            keyword: existing.keyword,
            energy: existing.energy,
            pressure: existing.pressure,
            source: existing.source,
            highlight: existing.highlight,
            summary: existing.summary,
            evidenceCount: evCount,
          }
        : {
            date,
            weather: 'blank',
            keyword: '',
            energy: null,
            pressure: null,
            source: 'empty',
            highlight: null,
            summary: '',
            evidenceCount: evCount,
          };

      if (date <= today) {
        counts[day.weather]++;
        if (day.weather === 'blank') blankDays++;
        else {
          recordedDays++;
          if (day.weather === 'flow' || day.weather === 'bright' || day.weather === 'calm') sunnyDays++;
          if (day.energy !== null) { energySum += day.energy; energyCount++; }
        }
      }
      return day;
    });

    return {
      timeZone: tz,
      today,
      days,
      counts,
      recordedDays,
      blankDays,
      sunnyDays,
      avgEnergy: energyCount ? Math.round(energySum / energyCount) : null,
    };
  }

  upsertOwnerDay(date: string, patch: ClimateDayPatch, timeZone?: string): ClimateDayRecord {
    const settings = this.getSettings(timeZone);
    const tz = normalizeTimeZone(patch.timeZone ?? timeZone ?? settings.timeZone);
    const existing = this.getStoredDay(date);
    const ctx = this.gatherDayContext(date, tz, settings.sources);
    const now = new Date().toISOString();

    const weather: ClimateWeather = patch.weather ?? existing?.weather ?? 'blank';
    if (weather === 'blank') {
      const blankRecord: StoredClimateDay = {
        date,
        weather: 'blank',
        keyword: '',
        energy: null,
        pressure: null,
        summary: '',
        highlight: null,
        ownerNote: patch.ownerNote !== undefined ? patch.ownerNote.trim() : (existing?.ownerNote ?? ''),
        source: 'empty',
        activityMix: { ...DEFAULT_CLIMATE_ACTIVITY_MIX },
        activities: [],
        analyzedAt: existing?.analyzedAt ?? null,
        updatedAt: now,
      };
      this.saveStored(blankRecord);
      return { ...blankRecord, evidence: ctx.evidence, evidenceCount: ctx.totalEvidenceCount };
    }

    const defaults = WEATHER_DEFAULTS[weather];
    const nextNote = patch.ownerNote !== undefined ? patch.ownerNote.trim() : (existing?.ownerNote ?? '');
    const weatherChanged = patch.weather !== undefined && patch.weather !== existing?.weather;
    const nextKeyword = patch.keyword !== undefined
      ? patch.keyword.trim()
      : (weatherChanged ? '' : (existing?.keyword ?? ''));
    const nextSummary = patch.summary !== undefined
      ? patch.summary.trim()
      : (existing?.summary || nextNote);
    const nextEnergy = patch.energy !== undefined
      ? clampPercent(patch.energy)
      : (existing?.energy ?? defaults.energy);
    const nextPressure = patch.pressure !== undefined
      ? clampPercent(patch.pressure)
      : (existing?.pressure ?? defaults.pressure);
    const hasInferredBacking = Boolean(existing?.analyzedAt || ctx.evidence.length > 0);
    const nextSource: ClimateRecordSource = hasInferredBacking && existing?.source === 'inferred' ? 'mixed' : 'owner';

    const saved: StoredClimateDay = {
      date,
      weather,
      keyword: nextKeyword,
      energy: nextEnergy,
      pressure: nextPressure,
      summary: nextSummary,
      highlight: patch.highlight !== undefined ? (patch.highlight?.trim() || null) : (existing?.highlight ?? null),
      ownerNote: nextNote,
      source: nextSource,
      activityMix: existing?.activityMix ?? { ...DEFAULT_CLIMATE_ACTIVITY_MIX },
      activities: existing?.activities ?? [],
      analyzedAt: existing?.analyzedAt ?? null,
      updatedAt: now,
    };
    this.saveStored(saved);
    return { ...saved, evidence: ctx.evidence, evidenceCount: ctx.totalEvidenceCount };
  }

  confirmDay(date: string, timeZone?: string): ClimateDayRecord {
    const existing = this.getStoredDay(date);
    if (!existing || existing.weather === 'blank') {
      return this.getDay(date, timeZone);
    }
    const updated: StoredClimateDay = {
      ...existing,
      source: 'owner',
      updatedAt: new Date().toISOString(),
    };
    this.saveStored(updated);
    return this.getDay(date, timeZone);
  }

  saveInferredDay(
    date: string,
    inferred: {
      weather: ClimateWeather;
      keyword: string;
      energy: number | null;
      pressure: number | null;
      summary: string;
      highlight: string | null;
      activityMix: ClimateActivityMix;
      activities: ClimateActivityItem[];
    },
    timeZone?: string,
  ): ClimateDayRecord {
    const existing = this.getStoredDay(date);
    const now = new Date().toISOString();
    const preserveOwnerNote = existing?.ownerNote ?? '';
    const source: ClimateRecordSource = inferred.weather === 'blank'
      ? 'empty'
      : preserveOwnerNote ? 'mixed' : 'inferred';

    const saved: StoredClimateDay = {
      date,
      weather: inferred.weather,
      keyword: inferred.keyword.trim(),
      energy: clampPercent(inferred.energy),
      pressure: clampPercent(inferred.pressure),
      summary: inferred.summary.trim(),
      highlight: inferred.highlight?.trim() || null,
      ownerNote: preserveOwnerNote,
      source,
      activityMix: normalizeMix(inferred.activityMix),
      activities: inferred.activities.slice(0, 8),
      analyzedAt: now,
      updatedAt: now,
    };
    this.saveStored(saved);
    return this.getDay(date, timeZone);
  }
}
