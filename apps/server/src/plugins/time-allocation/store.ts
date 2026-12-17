import {
  TIME_ALLOCATION_CATEGORIES,
  emptyTimeCategories,
  type TimeAllocationAppEntry,
  type TimeAllocationCategory,
  type TimeAllocationDayRecord,
  type TimeAllocationOverride,
} from '@mote/shared/time-allocation';
import type { NormalizedFact } from '../../fact-stream.js';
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
    const appMap = new Map<string, TimeAllocationAppEntry>();
    let totalMeasuredMs = 0;
    let mediaPlaybackMs = 0;

    // Use the exact same midnight-clipped duration stream as getSummary so
    // single-day analysis and range summaries always agree to the millisecond.
    for (const fact of await this.context.durationFacts({ after, before })) {
      if (!matchesDevice(fact.deviceId)) continue;
      if (fact.source === 'activity' && fact.durationMs > 0) {
        totalMeasuredMs += fact.durationMs;
        const appId = fact.appId || fact.appName || 'unknown';
        const key = `${fact.platform}:${appId}`;
        const existing = appMap.get(key);
        if (existing) {
          existing.durationMs += fact.durationMs;
        } else {
          const category = overrides.get(appId) ?? classifyAppHeuristic(appId, fact.appName);
          appMap.set(key, {
            appId,
            appName: fact.appName || appId,
            platform: fact.platform,
            durationMs: fact.durationMs,
            category,
          });
        }
      } else if (fact.source === 'media') {
        mediaPlaybackMs += fact.durationMs;
      }
    }

    const { dated: contextFacts } = await this.context.queryDayFacts({
      date,
      timeZone: tz,
      sources: ['ui_page', 'screen', 'media'],
      timeMode: 'event_or_added',
      maxDated: 80,
      maxUndated: 0,
    });
    const filteredContext = contextFacts.filter(fact => matchesDevice(fact.deviceId) && (fact.source === 'media' || Boolean(fact.text.trim() || fact.url)));

    const apps = [...appMap.values()].sort((a, b) => b.durationMs - a.durationMs || a.appId.localeCompare(b.appId));
    const categories = emptyTimeCategories();
    for (const app of apps) {
      categories[app.category] = (categories[app.category] ?? 0) + app.durationMs;
    }

    return {
      date,
      timeZone: tz,
      totalMeasuredMs,
      mediaPlaybackMs,
      apps,
      categories,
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
    const categories = emptyTimeCategories();
    const apps: TimeAllocationAppEntry[] = measured.apps.map(app => {
      // Owner explicit overrides ALWAYS win over LLM guesses
      const category = overrides.get(app.appId) ?? refinedCategories.get(app.appId) ?? app.category;
      categories[category] = (categories[category] ?? 0) + app.durationMs;
      return { ...app, category };
    });

    const record: TimeAllocationDayRecord = {
      date: measured.date,
      timeZone: measured.timeZone,
      totalMeasuredMs: measured.totalMeasuredMs,
      mediaPlaybackMs: measured.mediaPlaybackMs,
      categories,
      apps,
      summary,
      focusInsight,
      source: 'inferred',
      analyzedAt: now,
      updatedAt: now,
    };
    await this.storage.set(measured.date, record, NS_DAYS);
    return record;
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

    const measuredByDate = new Map<string, {
      totalMeasuredMs: number;
      mediaPlaybackMs: number;
      appMap: Map<string, TimeAllocationAppEntry>;
    }>();
    const dateSet = new Set(dates);
    if (dates.length) {
      for (const fact of await this.context.durationFactsByDay({ from: dates[0], to: dates.at(-1)!, timeZone: tz })) {
        if (!matchesDevice(fact.deviceId)) continue;
        const date = fact.date;
        if (!dateSet.has(date)) continue;
        let bucket = measuredByDate.get(date);
        if (!bucket) {
          bucket = { totalMeasuredMs: 0, mediaPlaybackMs: 0, appMap: new Map() };
          measuredByDate.set(date, bucket);
        }
        if (fact.source === 'activity' && fact.durationMs > 0) {
          bucket.totalMeasuredMs += fact.durationMs;
          const appId = fact.appId || fact.appName || 'unknown';
          const key = `${fact.platform}:${appId}`;
          const existing = bucket.appMap.get(key);
          if (existing) {
            existing.durationMs += fact.durationMs;
          } else {
            const category = overrideMap.get(appId) ?? classifyAppHeuristic(appId, fact.appName);
            bucket.appMap.set(key, {
              appId,
              appName: fact.appName || appId,
              platform: fact.platform,
              durationMs: fact.durationMs,
              category,
            });
          }
        } else if (fact.source === 'media') {
          bucket.mediaPlaybackMs += fact.durationMs;
        }
      }
    }

    const days: TimeAllocationDayRecord[] = [];
    const totalCategories = emptyTimeCategories();
    const appTotals = new Map<string, TimeAllocationAppEntry>();
    let totalMeasuredMs = 0;
    let totalMediaPlaybackMs = 0;

    for (const date of dates) {
      const stored = storedByDate.get(date) ?? null;
      const bucket = measuredByDate.get(date);
      const measuredApps = bucket
        ? [...bucket.appMap.values()].sort((a, b) => b.durationMs - a.durationMs || a.appId.localeCompare(b.appId))
        : [];
      const measuredCategories = emptyTimeCategories();
      for (const app of measuredApps) {
        measuredCategories[app.category] = (measuredCategories[app.category] ?? 0) + app.durationMs;
      }
      const measuredTotalMs = bucket?.totalMeasuredMs ?? 0;
      const measuredMediaMs = bucket?.mediaPlaybackMs ?? 0;
      let day: TimeAllocationDayRecord;

      if (stored && stored.totalMeasuredMs === measuredTotalMs && stored.mediaPlaybackMs === measuredMediaMs) {
        // Re-apply latest owner overrides cleanly on read
        const cats = emptyTimeCategories();
        const apps = stored.apps.map(app => {
          const category = overrideMap.get(app.appId) ?? app.category;
          cats[category] = (cats[category] ?? 0) + app.durationMs;
          return { ...app, category };
        });
        day = { ...stored, categories: cats, apps };
      } else {
        day = {
          date,
          timeZone: tz,
          totalMeasuredMs: measuredTotalMs,
          mediaPlaybackMs: measuredMediaMs,
          categories: measuredCategories,
          apps: measuredApps,
          summary: stored?.summary ?? '',
          focusInsight: stored?.focusInsight ?? '',
          source: stored ? stored.source : 'measured',
          analyzedAt: stored?.analyzedAt ?? null,
          updatedAt: stored?.updatedAt ?? '',
        };
      }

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
