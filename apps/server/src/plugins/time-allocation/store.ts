import {
  TIME_ALLOCATION_CATEGORIES,
  emptyTimeCategories,
  type TimeAllocationAppEntry,
  type TimeAllocationCategory,
  type TimeAllocationDayRecord,
  type TimeAllocationOverride,
} from '@mote/shared/time-allocation';
import type { DurationFact, NormalizedFact } from '../../fact-stream.js';
import { expandDateRange, localDateKey, localDayUtcBounds, normalizeTimeZone } from '../insight-dates.js';
import type { MoteContextPort } from '../plugin-context-service.js';
import type { PluginStorageScope } from '../plugin-storage.js';

export interface MeasuredDayData {
  date: string;
  timeZone: string;
  totalMeasuredMs: number;
  mediaPlaybackMs: number;
  apps: TimeAllocationAppEntry[];
  categories: Record<TimeAllocationCategory, number>;
  contextFacts: NormalizedFact[];
}

const NS_DAYS = 'days';
const NS_OVERRIDES = 'overrides';

export function classifyAppHeuristic(appId: string, appName: string): TimeAllocationCategory {
  const s = `${appId} ${appName}`.toLowerCase();
  if (/vscode|xcode|intellij|jetbrains|cursor|iterm|terminal|warp|ghostty|github|linear|notion|figma|obsidian|wps|excel|word|keynote|pages|numbers|docs|codex|antigravity/.test(s)) {
    return 'work';
  }
  if (/wechat|tencent\.mm|xin\.mm|lark|feishu|dingtalk|slack|telegram|whatsapp|discord|mail|outlook|messages|teams|zoom|meeting/.test(s)) {
    return 'communication';
  }
  if (/kindle|weread|zhihu|coursera|duolingo|anki|arxiv|read|books|podcast|dedao/.test(s)) {
    return 'learning';
  }
  if (/taobao|tmall|jingdong|jd\.com|pinduoduo|xunmeng|meituan|ele\.me|sankuai|amazon|dewu|xianyu/.test(s)) {
    return 'shopping';
  }
  if (/bilibili|danmaku|youtube|douyin|tiktok|netflix|spotify|netease.*music|qqmusic|steam|game|xhs|xiaohongshu|weibo|instagram|twitter|reddit/.test(s)) {
    return 'entertainment';
  }
  if (/maps|gaode|amap|baidu\.map|didi|uber|calendar|weather|health|fitness|clock|settings|camera|photos|gallery/.test(s)) {
    return 'life';
  }
  return 'other';
}

const DAY_MS = 24 * 60 * 60 * 1000;
type Measurement = Pick<MeasuredDayData, 'apps' | 'totalMeasuredMs' | 'mediaPlaybackMs'>;

function categoriesFor(apps: readonly TimeAllocationAppEntry[]) {
  const categories = emptyTimeCategories();
  for (const app of apps) categories[app.category] += app.durationMs;
  return categories;
}

/** Union already day-clipped [start, end) intervals. Earlier starts take
 * precedence, then longer intervals and stable device/app IDs. Only uncovered
 * tails are charged to apps, so category totals match the activity union.
 * Playback has an independent frontier and can overlap foreground activity. */
function measureIntervals(facts: readonly DurationFact[]): Measurement {
  const intervals = facts.map(fact => {
    const start = Date.parse(fact.startAt);
    return { fact, start, end: start + fact.durationMs };
  }).filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start);
  intervals.sort((a, b) => a.start - b.start || b.end - a.end ||
    a.fact.deviceId.localeCompare(b.fact.deviceId) || a.fact.platform.localeCompare(b.fact.platform) ||
    a.fact.appId.localeCompare(b.fact.appId) || a.fact.appName.localeCompare(b.fact.appName));

  const covered = { activity: -Infinity, media: -Infinity };
  const totals = { activity: 0, media: 0 };
  const apps = new Map<string, TimeAllocationAppEntry>();
  for (const { fact, start, end } of intervals) {
    const source = fact.source;
    // A fall-back civil day can contain 25 hours. Apply the reporting cap
    // before attribution so the last app never exceeds the remaining budget.
    const added = Math.min(end - Math.max(start, covered[source]), DAY_MS - totals[source]);
    if (added <= 0) continue;
    covered[source] = end;
    totals[source] += added;
    if (source === 'media') continue;

    const appId = fact.appId || fact.appName || 'unknown';
    const key = `${fact.platform}:${appId}`;
    const existing = apps.get(key);
    if (existing) existing.durationMs += added;
    else apps.set(key, {
      appId, appName: fact.appName || appId, platform: fact.platform,
      durationMs: added, category: classifyAppHeuristic(appId, fact.appName),
    });
  }
  return {
    totalMeasuredMs: totals.activity,
    mediaPlaybackMs: totals.media,
    apps: [...apps.values()].sort((a, b) => b.durationMs - a.durationMs || a.appId.localeCompare(b.appId) || a.platform.localeCompare(b.platform)),
  };
}

export function sameMeasurement(stored: TimeAllocationDayRecord, current: Measurement, timeZone: string): boolean {
  return stored.timeZone === timeZone && stored.totalMeasuredMs === current.totalMeasuredMs &&
    stored.mediaPlaybackMs === current.mediaPlaybackMs && stored.apps.length === current.apps.length &&
    stored.apps.every((app, index) => {
      const other = current.apps[index]!;
      return app.appId === other.appId && app.platform === other.platform && app.durationMs === other.durationMs;
    });
}

function applyOverrides<T extends Measurement>(measurement: T, overrides: ReadonlyMap<string, TimeAllocationCategory>) {
  const apps = measurement.apps.map(app => ({ ...app, category: overrides.get(app.appId) ?? app.category }));
  return { ...measurement, apps, categories: categoriesFor(apps) };
}

function normalizeDay(raw: TimeAllocationDayRecord): TimeAllocationDayRecord {
  const categories = emptyTimeCategories();
  const srcCats = raw.categories && typeof raw.categories === 'object' ? (raw.categories as Record<string, unknown>) : {};
  for (const cat of TIME_ALLOCATION_CATEGORIES) {
    if (typeof srcCats[cat] === 'number' && Number.isFinite(srcCats[cat])) {
      categories[cat] = srcCats[cat] as number;
    }
  }
  const apps = Array.isArray(raw.apps) ? raw.apps : [];
  return {
    date: String(raw.date),
    timeZone: String(raw.timeZone),
    totalMeasuredMs: Number(raw.totalMeasuredMs ?? 0),
    mediaPlaybackMs: Number(raw.mediaPlaybackMs ?? 0),
    categories,
    apps,
    summary: String(raw.summary ?? ''),
    focusInsight: String(raw.focusInsight ?? ''),
    source: raw.source === 'inferred' ? 'inferred' : 'measured',
    analyzedAt: raw.analyzedAt ? String(raw.analyzedAt) : null,
    updatedAt: String(raw.updatedAt ?? ''),
  };
}

export class TimeAllocationStore {
  constructor(
    private readonly storage: PluginStorageScope,
    private readonly context: MoteContextPort,
  ) {}

  ensureSchema(): void {
    // Backed by host-managed `moteStorage`; no plugin-owned SQLite schema.
  }

  async listOverrides(): Promise<TimeAllocationOverride[]> {
    const entries = await this.storage.list<TimeAllocationOverride>({
      namespace: NS_OVERRIDES,
      limit: 5_000,
    });
    return entries.map(({ value }) => ({
      appId: String(value.appId),
      category: TIME_ALLOCATION_CATEGORIES.includes(value.category) ? value.category : 'other',
      updatedAt: String(value.updatedAt ?? ''),
    }));
  }

  async setOverride(appId: string, category: TimeAllocationCategory): Promise<TimeAllocationOverride> {
    const clean = appId.trim();
    const record: TimeAllocationOverride = {
      appId: clean,
      category,
      updatedAt: new Date().toISOString(),
    };
    await this.storage.set(clean, record, NS_OVERRIDES);
    return record;
  }

  async deleteOverride(appId: string): Promise<boolean> {
    if (!appId) return false;
    return this.storage.delete(appId, NS_OVERRIDES);
  }

  async measureDay(date: string, timeZone: string, options?: { deviceFilter?: string }): Promise<MeasuredDayData> {
    const tz = normalizeTimeZone(timeZone);
    const { after, before } = localDayUtcBounds(date, date, tz);
    const deviceFilter = options?.deviceFilter?.trim().toLowerCase() ?? '';
    const matchesDevice = (deviceId: string) => !deviceFilter || deviceId.toLowerCase().includes(deviceFilter);
    const overrides = new Map((await this.listOverrides()).map(o => [o.appId, o.category]));
    const facts = await this.context.durationFacts({ after, before });
    const measured = measureIntervals(facts.filter(fact => matchesDevice(fact.deviceId)));

    const { dated: contextFacts } = await this.context.queryDayFacts({
      date,
      timeZone: tz,
      sources: ['ui_page', 'screen', 'media'],
      timeMode: 'event_or_added',
      maxDated: 80,
      maxUndated: 0,
    });
    const filteredContext = contextFacts.filter(fact => matchesDevice(fact.deviceId) && (fact.source === 'media' || Boolean(fact.text.trim() || fact.url)));

    return {
      date,
      timeZone: tz,
      ...applyOverrides(measured, overrides),
      contextFacts: filteredContext.slice(0, 80),
    };
  }

  async getStoredDay(date: string): Promise<TimeAllocationDayRecord | null> {
    const row = await this.storage.get<TimeAllocationDayRecord>(date, NS_DAYS);
    return row ? normalizeDay(row) : null;
  }

  async saveInferredDay(
    measured: MeasuredDayData,
    refinedCategories: ReadonlyMap<string, TimeAllocationCategory>,
    summary: string,
    focusInsight: string,
  ): Promise<TimeAllocationDayRecord> {
    const now = new Date().toISOString();
    const overrides = new Map((await this.listOverrides()).map(o => [o.appId, o.category]));
    // Store the underlying inference separately from the current override,
    // so removing an override works even if analysis ran while it was active.
    const apps = measured.apps.map(app => ({
      ...app, category: refinedCategories.get(app.appId) ?? classifyAppHeuristic(app.appId, app.appName),
    }));

    const record: TimeAllocationDayRecord = {
      date: measured.date,
      timeZone: measured.timeZone,
      totalMeasuredMs: measured.totalMeasuredMs,
      mediaPlaybackMs: measured.mediaPlaybackMs,
      categories: categoriesFor(apps),
      apps,
      summary,
      focusInsight,
      source: 'inferred',
      analyzedAt: now,
      updatedAt: now,
    };
    await this.storage.set(measured.date, record, NS_DAYS);
    return applyOverrides(record, overrides);
  }

  async getSummary(from: string, to: string, timeZone?: string, options?: { deviceFilter?: string }) {
    const tz = normalizeTimeZone(timeZone);
    const deviceFilter = options?.deviceFilter?.trim().toLowerCase() ?? '';
    const matchesDevice = (deviceId: string) => !deviceFilter || deviceId.toLowerCase().includes(deviceFilter);
    const dates = expandDateRange(from, to, 90);
    const overrides = await this.listOverrides();
    const overrideMap = new Map(overrides.map(o => [o.appId, o.category]));

    const storedByDate = new Map<string, TimeAllocationDayRecord>();
    if (dates.length) {
      const storedRows = await this.storage.list<TimeAllocationDayRecord>({
        namespace: NS_DAYS,
        gte: dates[0],
        lte: dates.at(-1)!,
        limit: 1_000,
      });
      for (const row of storedRows) {
        const mapped = normalizeDay(row.value);
        storedByDate.set(mapped.date, mapped);
      }
    }

    const factsByDate = new Map<string, DurationFact[]>();
    if (dates.length) {
      for (const fact of await this.context.durationFactsByDay({ from: dates[0], to: dates.at(-1)!, timeZone: tz })) {
        if (!matchesDevice(fact.deviceId)) continue;
        const bucket = factsByDate.get(fact.date) ?? [];
        bucket.push(fact);
        factsByDate.set(fact.date, bucket);
      }
    }

    const days: TimeAllocationDayRecord[] = [];
    const totalCategories = emptyTimeCategories();
    const appTotals = new Map<string, TimeAllocationAppEntry>();
    let totalMeasuredMs = 0;
    let totalMediaPlaybackMs = 0;

    for (const date of dates) {
      const stored = storedByDate.get(date) ?? null;
      const measured = measureIntervals(factsByDate.get(date) ?? []);
      const day: TimeAllocationDayRecord = stored && sameMeasurement(stored, measured, tz)
        ? applyOverrides(stored, overrideMap)
        : {
            date,
            timeZone: tz,
            ...applyOverrides(measured, overrideMap),
            summary: stored?.summary ?? '',
            focusInsight: stored?.focusInsight ?? '',
            source: stored?.source ?? 'measured',
            analyzedAt: stored?.analyzedAt ?? null,
            updatedAt: stored?.updatedAt ?? '',
          };

      if (day.totalMeasuredMs > 0 || day.mediaPlaybackMs > 0 || day.summary) {
        days.push(day);
      }

      totalMeasuredMs += day.totalMeasuredMs;
      totalMediaPlaybackMs += day.mediaPlaybackMs;
      for (const cat of TIME_ALLOCATION_CATEGORIES) {
        totalCategories[cat] += day.categories[cat] ?? 0;
      }
      for (const app of day.apps) {
        const key = `${app.platform}:${app.appId}`;
        const cur = appTotals.get(key);
        if (cur) {
          cur.durationMs += app.durationMs;
          cur.category = overrideMap.get(app.appId) ?? app.category;
        } else {
          appTotals.set(key, { ...app, category: overrideMap.get(app.appId) ?? app.category });
        }
      }
    }

    return {
      from,
      to,
      timeZone: tz,
      today: localDateKey(new Date(), tz),
      totalMeasuredMs,
      totalMediaPlaybackMs,
      categories: totalCategories,
      topApps: [...appTotals.values()].sort((a, b) => b.durationMs - a.durationMs || a.appId.localeCompare(b.appId)).slice(0, 25),
      days: days.sort((a, b) => b.date.localeCompare(a.date)),
      overrides,
    };
  }
}
