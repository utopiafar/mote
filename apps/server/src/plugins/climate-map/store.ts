import {
  CLIMATE_WEATHERS,
  DEFAULT_CLIMATE_ACTIVITY_MIX,
  DEFAULT_CLIMATE_SETTINGS,
  type ClimateActivityCategory,
  type ClimateActivityItem,
  type ClimateActivityMix,
  type ClimateAnalysisState,
  type ClimateDayPatch,
  type ClimateDayRecord,
  type ClimateEvidenceItem,
  type ClimateMapSettings,
  type ClimateRecordSource,
  type ClimateWeather,
  type ClimateYearDay,
} from '@mote/shared/climate-map';
import { formatEvidenceRef } from '@mote/shared';
import type { MoteContextPort } from '../plugin-context-service.js';
import type { PluginStorageScope } from '../plugin-storage.js';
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

/** An edit to a previously inferred day is stored as mixed. Confirmation promotes it to owner. */
export function ownerControlsDay(day: StoredClimateDay | null): boolean {
  return day?.source === 'owner' || day?.source === 'mixed';
}

export interface DayContextSnapshot {
  date: string;
  evidence: ClimateEvidenceItem[];
  totalEvidenceCount: number;
  promptLines: string[];
}

export interface ClimateMonthResult {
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
}

interface ClimateCacheEntry<T> {
  revision: string;
  expiresAt: number;
  value: T;
}

const NS_DAYS = 'days';
const NS_META = 'meta';
const META_TIMEZONE_KEY = 'timeZone';
const DAY_CACHE_LIMIT = 256;
const MONTH_CACHE_LIMIT = 64;
const CACHE_TTL_MS = 10_000;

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

function normalizeStored(raw: Partial<StoredClimateDay> & { date: string; confirmed?: boolean }): StoredClimateDay {
  const weatherRaw = String(raw.weather ?? 'blank');
  const weather: ClimateWeather = (CLIMATE_WEATHERS as readonly string[]).includes(weatherRaw)
    ? (weatherRaw as ClimateWeather)
    : 'blank';
  const sourceRaw = raw.confirmed === true ? 'owner' : String(raw.source ?? 'empty');
  const source: ClimateRecordSource = ['owner', 'inferred', 'mixed', 'empty'].includes(sourceRaw)
    ? (sourceRaw as ClimateRecordSource)
    : 'empty';
  const activityMix = normalizeMix(raw.activityMix);
  const activities: ClimateActivityItem[] = Array.isArray(raw.activities)
    ? raw.activities
        .filter((item): item is ClimateActivityItem => Boolean(item && typeof item === 'object' && typeof item.title === 'string'))
        .map(item => ({
          time: typeof item.time === 'string' ? item.time : '',
          category: (['create', 'collab', 'life', 'chores'].includes(item.category) ? item.category : 'chores') as ClimateActivityCategory,
          title: String(item.title),
        }))
    : [];
  return {
    date: String(raw.date),
    weather,
    keyword: String(raw.keyword ?? ''),
    energy: raw.energy === null || raw.energy === undefined ? null : Number(raw.energy),
    pressure: raw.pressure === null || raw.pressure === undefined ? null : Number(raw.pressure),
    summary: String(raw.summary ?? ''),
    highlight: raw.highlight ? String(raw.highlight) : null,
    ownerNote: String(raw.ownerNote ?? ''),
    source,
    activityMix,
    activities,
    analyzedAt: raw.analyzedAt ? String(raw.analyzedAt) : null,
    updatedAt: String(raw.updatedAt ?? ''),
  };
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

/** Pure async Climate Map store backed strictly by `moteStorage` and `moteContext`.
 * Settings (`honestBlank`, `sources.*`) are owned by `PluginCenter` configuration
 * (no legacy dual-write settings table); `timeZone` override lives in plugin KV meta. */
export class ClimateMapStore {
  private sources: ClimateMapSettings['sources'] = { ...DEFAULT_CLIMATE_SETTINGS.sources };
  private honestBlank: boolean = DEFAULT_CLIMATE_SETTINGS.honestBlank;
  private undatedPolicy: 'annotated' | 'include' | 'exclude' = 'annotated';
  private timeZoneOverride: string | null | undefined = undefined;
  private readonly dayCache = new Map<string, ClimateCacheEntry<ClimateDayRecord>>();
  private readonly monthCache = new Map<string, ClimateCacheEntry<ClimateMonthResult>>();
  private localRevision = 0;
  private dayWrites = Promise.resolve();

  private invalidateReadCache(): void {
    this.localRevision++;
    this.dayCache.clear();
    this.monthCache.clear();
  }

  private async cacheRevision(): Promise<string> {
    const external = this.context.readRevision ? await this.context.readRevision() : 'untracked';
    return `${this.localRevision}:${external}`;
  }

  private readCache<T>(cache: Map<string, ClimateCacheEntry<T>>, key: string, revision: string): T | null {
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.revision !== revision || entry.expiresAt <= Date.now()) {
      cache.delete(key);
      return null;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry.value;
  }

  private writeCache<T>(cache: Map<string, ClimateCacheEntry<T>>, key: string, revision: string, value: T, limit: number): void {
    cache.delete(key);
    cache.set(key, { revision, expiresAt: Date.now() + CACHE_TTL_MS, value });
    while (cache.size > limit) cache.delete(cache.keys().next().value!);
  }

  constructor(
    private readonly storage: PluginStorageScope,
    private readonly context: MoteContextPort,
    private readonly onPersistConfig?: (patch: Readonly<Record<string, string | number | boolean>>) => Promise<void>,
    private readonly onChanged?: () => void,
  ) {}

  ensureSchema(): void {
    // Backed by host-managed `moteStorage`; no plugin-owned SQLite schema.
  }

  applyPluginConfiguration(config: Readonly<Record<string, string | number | boolean>>): void {
    this.undatedPolicy = config.undatedImportPolicy === 'include' || config.undatedImportPolicy === 'exclude'
      ? config.undatedImportPolicy
      : 'annotated';
    if (typeof config.honestBlank === 'boolean') this.honestBlank = config.honestBlank;
    this.sources = {
      notes: typeof config.sourceNotes === 'boolean' ? config.sourceNotes : this.sources.notes,
      chat: typeof config.sourceChat === 'boolean' ? config.sourceChat : this.sources.chat,
      calendar: typeof config.sourceCalendar === 'boolean' ? config.sourceCalendar : this.sources.calendar,
      recordings: typeof config.sourceRecordings === 'boolean' ? config.sourceRecordings : this.sources.recordings,
      captures: typeof config.sourceCaptures === 'boolean' ? config.sourceCaptures : this.sources.captures,
      memories: typeof config.sourceMemories === 'boolean' ? config.sourceMemories : this.sources.memories,
    };
    this.invalidateReadCache();
  }

  private async resolveTz(explicit?: string): Promise<string> {
    if (explicit?.trim()) return normalizeTimeZone(explicit);
    if (this.timeZoneOverride === undefined) {
      const stored = await this.storage.get<string>(META_TIMEZONE_KEY, NS_META);
      this.timeZoneOverride = typeof stored === 'string' && stored.trim() ? normalizeTimeZone(stored) : null;
    }
    if (this.timeZoneOverride) return this.timeZoneOverride;
    return normalizeTimeZone(await this.context.defaultTimeZone());
  }

  async getSettings(fallbackTz?: string): Promise<ClimateMapSettings> {
    return {
      sources: { ...this.sources },
      honestBlank: this.honestBlank,
      timeZone: await this.resolveTz(fallbackTz),
    };
  }

  async updateSettings(patch: Partial<ClimateMapSettings>): Promise<ClimateMapSettings> {
    const configPatch: Record<string, string | number | boolean> = {};
    if (patch.honestBlank !== undefined) {
      this.honestBlank = patch.honestBlank;
      configPatch.honestBlank = patch.honestBlank;
    }
    if (patch.sources) {
      this.sources = { ...this.sources, ...patch.sources };
      if (patch.sources.notes !== undefined) configPatch.sourceNotes = patch.sources.notes;
      if (patch.sources.chat !== undefined) configPatch.sourceChat = patch.sources.chat;
      if (patch.sources.calendar !== undefined) configPatch.sourceCalendar = patch.sources.calendar;
      if (patch.sources.recordings !== undefined) configPatch.sourceRecordings = patch.sources.recordings;
      if (patch.sources.captures !== undefined) configPatch.sourceCaptures = patch.sources.captures;
      if (patch.sources.memories !== undefined) configPatch.sourceMemories = patch.sources.memories;
    }
    if (Object.keys(configPatch).length && this.onPersistConfig) {
      await this.onPersistConfig(configPatch);
    }
    if (patch.timeZone !== undefined) {
      const normalized = normalizeTimeZone(patch.timeZone);
      this.timeZoneOverride = normalized;
      await this.storage.set(META_TIMEZONE_KEY, normalized, NS_META);
    }
    this.invalidateReadCache();
    if (Object.keys(configPatch).length || patch.timeZone !== undefined) await this.onChanged?.();
    return this.getSettings();
  }

  setUndatedImportPolicy(policy: 'annotated' | 'include' | 'exclude'): void {
    this.undatedPolicy = policy;
    this.invalidateReadCache();
  }

  getUndatedImportPolicy(): 'annotated' | 'include' | 'exclude' {
    return this.undatedPolicy;
  }

  async getStoredDay(date: string): Promise<StoredClimateDay | null> {
    const row = await this.storage.get<StoredClimateDay>(date, NS_DAYS);
    return row ? normalizeStored(row) : null;
  }

  async getStoredRange(startDate: string, endDate: string): Promise<Map<string, StoredClimateDay>> {
    const rows = await this.storage.list<StoredClimateDay>({
      namespace: NS_DAYS,
      gte: startDate,
      lte: endDate,
      limit: 5_000,
    });
    const result = new Map<string, StoredClimateDay>();
    for (const row of rows) {
      const parsed = normalizeStored(row.value);
      result.set(parsed.date, parsed);
    }
    return result;
  }

  private saveStored(day: StoredClimateDay, inferred = false): Promise<boolean> {
    // Serialize only the final read and write. Model calls never block an owner edit.
    const write = this.dayWrites.then(async () => {
      if (inferred && ownerControlsDay(await this.getStoredDay(day.date))) return false;
      await this.storage.set(day.date, day, NS_DAYS);
      this.invalidateReadCache();
      await this.onChanged?.();
      return true;
    });
    this.dayWrites = write.then(() => {}, () => {});
    return write;
  }

  /** Count real Mote items per local day across a date window (exact DST-aware UTC bounds). */
  async countEvidenceByDate(
    startDate: string,
    endDate: string,
    timeZone: string,
    sources: ClimateMapSettings['sources'],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const bump = (day: string) => {
      if (day >= startDate && day <= endDate) counts.set(day, (counts.get(day) ?? 0) + 1);
    };
    const { after, before } = localDayUtcBounds(startDate, endDate, timeZone);
    const seenCaptureIds = new Set<string>();

    if (this.context.queryDailyEvidence && (await this.context.excludedSourceIds()).length === 0) {
      const rows = await this.context.queryDailyEvidence({ startDate, endDate, timeZone });
      for (const row of rows) {
        if (row.recordKind === 'memory') {
          if (sources.memories) counts.set(row.dateKey, (counts.get(row.dateKey) ?? 0) + row.count);
          continue;
        }
        if (this.undatedPolicy === 'exclude' && row.basis === 'unknown') continue;
        const bucket = captureBucket(row.sourceKind, row.mime || null, row.contentRole || null);
        if (sources[bucket]) counts.set(row.dateKey, (counts.get(row.dateKey) ?? 0) + row.count);
      }
      if (sources.chat) {
        const turns = await this.context.queryConversationTurns({ after, before, limit: 50_000 });
        if (turns.length) {
          const captures = await this.context.queryVisibleCaptures({ after, before, excludeActivityAndDeviceEvents: true, includeText: false, limit: 100_000 });
          for (const capture of captures) seenCaptureIds.add(capture.id);
        }
        for (const turn of turns) {
          if (!seenCaptureIds.has(turn.id)) bump(localDateKey(turn.createdAt, timeZone));
        }
      }
      return counts;
    }

    const needsCaptures = sources.notes || sources.calendar || sources.recordings || sources.chat || sources.captures;
    if (needsCaptures) {
      const captures = await this.context.queryVisibleCaptures({
        after,
        before,
        excludeActivityAndDeviceEvents: true,
        includeText: false,
        limit: 100_000,
      });
      for (const row of captures) {
        if (this.undatedPolicy === 'exclude' && row.eventTimeBasis === 'unknown') continue;
        const bucket = captureBucket(row.source, row.mime, row.contentRole);
        if (!sources[bucket]) continue;
        const day = localDateKey(row.timestamp, timeZone);
        if (day >= startDate && day <= endDate) {
          seenCaptureIds.add(row.id);
          bump(day);
        }
      }
    }

    if (sources.chat) {
      const turns = await this.context.queryConversationTurns({ after, before, limit: 50_000 });
      for (const turn of turns) {
        if (seenCaptureIds.has(turn.id)) continue;
        bump(localDateKey(turn.createdAt, timeZone));
      }
    }

    if (sources.memories) {
      const memories = await this.context.queryHistoricalMemories({ after, before, limit: 50_000 });
      for (const memory of memories) {
        bump(localDateKey(memory.eventIso, timeZone));
      }
    }

    return counts;
  }

  /** Gather actual Mote evidence items & compact prompt text for one local date.
   * Dated facts and undated added-today imports use independent quotas so bulk
   * undated imports never crowd out the day's real notes, calendar, or memories. */
  async gatherDayContext(
    date: string,
    timeZone: string,
    sources: ClimateMapSettings['sources'],
  ): Promise<DayContextSnapshot> {
    const { after, before } = localDayUtcBounds(date, date, timeZone);
    type Entry = { sortTs: number; item: ClimateEvidenceItem; promptLine: string; undated: boolean };
    const datedItems: Entry[] = [];
    const undatedItems: Entry[] = [];
    const seenCaptureIds = new Set<string>();
    let totalEvidenceCount = 0;

    const needsCaptures = sources.notes || sources.calendar || sources.recordings || sources.chat || sources.captures;
    if (needsCaptures) {
      const captures = await this.context.queryVisibleCaptures({
        after,
        before,
        excludeActivityAndDeviceEvents: true,
        includeText: true,
        limit: 100_000,
      });
      let acceptedDated = 0;
      let acceptedUndated = 0;
      for (const row of captures) {
        if (localDateKey(row.timestamp, timeZone) !== date) continue;
        const bucket = captureBucket(row.source, row.mime, row.contentRole);
        if (!sources[bucket]) continue;

        const basis = row.eventTimeBasis;
        const isUndated = basis === 'unknown';
        if (isUndated && this.undatedPolicy === 'exclude') continue;
        totalEvidenceCount++;
        seenCaptureIds.add(row.id);
        const treatAsBoundedUndated = isUndated && this.undatedPolicy === 'annotated';
        if (treatAsBoundedUndated && acceptedUndated >= MAX_ACCEPTED_UNDATED) continue;
        if (!treatAsBoundedUndated && acceptedDated >= MAX_ACCEPTED_CAPTURES) continue;

        const excerpt = excerptOf(row.summary || row.ocrText || row.windowTitle || row.mood, 160);
        if (!excerpt && !row.windowTitle) continue;

        const kind = captureKindCode(row.source, row.mime, row.contentRole);
        const label = excerptOf(row.windowTitle || row.appName || kind, 60) || kind;
        const time = localTimeHm(row.timestamp, timeZone);
        const ref = formatEvidenceRef('capture', row.id);
        const moodTag = row.mood ? ` [owner mood: ${row.mood}]` : '';
        const undatedTag = treatAsBoundedUndated ? ' [added on this date, original event date unknown]' : '';

        const entry: Entry = {
          sortTs: Date.parse(row.timestamp) || 0,
          item: { ref, kind, label, time, excerpt: excerpt || label, timeBasis: basis },
          promptLine: `[${time}] (${kind}) ${label}${moodTag}${undatedTag}: ${excerptOf(row.ocrText || row.summary || row.windowTitle, 280)}`,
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

    if (sources.chat) {
      const turns = await this.context.queryConversationTurns({ after, before, limit: 50_000 });
      let acceptedTurns = 0;
      for (const turn of turns) {
        if (seenCaptureIds.has(turn.id) || localDateKey(turn.createdAt, timeZone) !== date) continue;
        totalEvidenceCount++;
        if (acceptedTurns >= MAX_ACCEPTED_TURNS) continue;
        const question = excerptOf(turn.question, 220);
        if (!question) continue;
        const time = localTimeHm(turn.createdAt, timeZone);
        acceptedTurns++;
        datedItems.push({
          sortTs: Date.parse(turn.createdAt) || 0,
          item: { ref: `turn:${turn.id}`, kind: 'chat', label: 'Mote Chat', time, excerpt: question, timeBasis: 'observed' },
          promptLine: `[${time}] (chat) Owner: ${question}`,
          undated: false,
        });
      }
    }

    if (sources.memories) {
      const memories = await this.context.queryHistoricalMemories({ after, before, limit: 50_000 });
      let acceptedMemories = 0;
      for (const memory of memories) {
        if (localDateKey(memory.eventIso, timeZone) !== date) continue;
        totalEvidenceCount++;
        if (acceptedMemories >= MAX_ACCEPTED_MEMORIES) continue;
        const title = excerptOf(memory.title, 60) || 'Memory';
        const statement = excerptOf(memory.statement, 220);
        if (!statement) continue;
        const time = localTimeHm(memory.eventIso, timeZone);
        acceptedMemories++;
        datedItems.push({
          sortTs: Date.parse(memory.eventIso) || 0,
          item: { ref: formatEvidenceRef('memory', memory.id), kind: 'memory', label: title, time, excerpt: statement, timeBasis: memory.eventTimeBasis },
          promptLine: `[${time}] (memory) ${title}: ${statement}`,
          undated: false,
        });
      }
    }

    datedItems.sort((a, b) => a.sortTs - b.sortTs);
    undatedItems.sort((a, b) => a.sortTs - b.sortTs);
    const promptBudgetDated = Math.max(0, 50 - Math.min(undatedItems.length, MAX_ACCEPTED_UNDATED));
    const promptSelection = [...datedItems.slice(0, promptBudgetDated), ...undatedItems.slice(0, MAX_ACCEPTED_UNDATED)];
    const evidenceBudgetDated = Math.max(0, 40 - Math.min(undatedItems.length, MAX_ACCEPTED_UNDATED));
    const evidenceSelection = [...datedItems.slice(0, evidenceBudgetDated), ...undatedItems.slice(0, MAX_ACCEPTED_UNDATED)];
    return {
      date,
      evidence: evidenceSelection.map(entry => entry.item),
      totalEvidenceCount,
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
      analysisState: evidenceCount > 0 ? 'unscanned' : 'quiet',
    };
  }

  private storedRecord(stored: StoredClimateDay, evidenceCount: number, evidence: ClimateEvidenceItem[] = []): ClimateDayRecord {
    const analysisState: ClimateAnalysisState = stored.weather !== 'blank' ? 'analyzed' : evidenceCount > 0 ? 'unscanned' : 'quiet';
    return { ...stored, evidence, evidenceCount, analysisState };
  }

  async getDay(date: string, timeZone?: string): Promise<ClimateDayRecord> {
    const settings = await this.getSettings(timeZone);
    const tz = normalizeTimeZone(timeZone ?? settings.timeZone);
    const revision = await this.cacheRevision();
    const key = `${tz}:${date}`;
    const cached = this.readCache(this.dayCache, key, revision);
    if (cached) return cached;
    const stored = await this.getStoredDay(date);
    const ctx = await this.gatherDayContext(date, tz, settings.sources);
    const record = stored
      ? this.storedRecord(stored, ctx.totalEvidenceCount, ctx.evidence)
      : this.emptyRecord(date, ctx.totalEvidenceCount, ctx.evidence);
    this.writeCache(this.dayCache, key, revision, record, DAY_CACHE_LIMIT);
    return record;
  }

  async getMonth(year: number, month: number, timeZone?: string): Promise<ClimateMonthResult> {
    const settings = await this.getSettings(timeZone);
    const tz = normalizeTimeZone(timeZone ?? settings.timeZone);
    const revision = await this.cacheRevision();
    const key = `${tz}:${year}-${month}`;
    const cached = this.readCache(this.monthCache, key, revision);
    if (cached) return cached;
    const keys = monthDateKeys(year, month);
    const startDate = keys[0]!;
    const endDate = keys[keys.length - 1]!;
    const today = localDateKey(new Date(), tz);
    const [stored, evidenceCounts] = await Promise.all([
      this.getStoredRange(startDate, endDate),
      this.countEvidenceByDate(startDate, endDate, tz, settings.sources),
    ]);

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
        ? this.storedRecord(existing, evCount)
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

    const result: ClimateMonthResult = {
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
    this.writeCache(this.monthCache, key, revision, result, MONTH_CACHE_LIMIT);
    return result;
  }

  async getYear(year: number, timeZone?: string): Promise<{
    timeZone: string;
    today: string;
    days: ClimateYearDay[];
    counts: Record<ClimateWeather, number>;
    recordedDays: number;
    blankDays: number;
    sunnyDays: number;
    avgEnergy: number | null;
  }> {
    const settings = await this.getSettings(timeZone);
    const tz = normalizeTimeZone(timeZone ?? settings.timeZone);
    const keys = yearDateKeys(year);
    const startDate = keys[0]!;
    const endDate = keys[keys.length - 1]!;
    const today = localDateKey(new Date(), tz);
    const [stored, evidenceCounts] = await Promise.all([
      this.getStoredRange(startDate, endDate),
      this.countEvidenceByDate(startDate, endDate, tz, settings.sources),
    ]);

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

  async upsertOwnerDay(date: string, patch: ClimateDayPatch, timeZone?: string): Promise<ClimateDayRecord> {
    const settings = await this.getSettings(timeZone);
    const tz = normalizeTimeZone(patch.timeZone ?? timeZone ?? settings.timeZone);
    const existing = await this.getStoredDay(date);
    const ctx = await this.gatherDayContext(date, tz, settings.sources);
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
        source: 'owner',
        activityMix: { ...DEFAULT_CLIMATE_ACTIVITY_MIX },
        activities: [],
        analyzedAt: existing?.analyzedAt ?? null,
        updatedAt: now,
      };
      await this.saveStored(blankRecord);
      return this.storedRecord(blankRecord, ctx.totalEvidenceCount, ctx.evidence);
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
    await this.saveStored(saved);
    return this.storedRecord(saved, ctx.totalEvidenceCount, ctx.evidence);
  }

  async confirmDay(date: string, timeZone?: string): Promise<ClimateDayRecord> {
    const existing = await this.getStoredDay(date);
    if (!existing || existing.weather === 'blank') {
      return this.getDay(date, timeZone);
    }
    const settings = await this.getSettings(timeZone);
    const tz = normalizeTimeZone(timeZone ?? settings.timeZone);
    const ctx = await this.gatherDayContext(date, tz, settings.sources);
    const updated: StoredClimateDay = {
      ...existing,
      source: 'owner',
      updatedAt: new Date().toISOString(),
    };
    await this.saveStored(updated);
    return this.storedRecord(updated, ctx.totalEvidenceCount, ctx.evidence);
  }

  async saveInferredDay(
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
    dayContext?: DayContextSnapshot,
  ): Promise<ClimateDayRecord | null> {
    const settings = await this.getSettings(timeZone);
    const tz = normalizeTimeZone(timeZone ?? settings.timeZone);
    const existing = await this.getStoredDay(date);
    const ctx = dayContext ?? await this.gatherDayContext(date, tz, settings.sources);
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
    if (!await this.saveStored(saved, true)) return null;
    return this.storedRecord(saved, ctx.totalEvidenceCount, ctx.evidence);
  }
}
