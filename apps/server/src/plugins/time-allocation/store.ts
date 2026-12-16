import type { DatabaseSync } from 'node:sqlite';
import {
  TIME_ALLOCATION_CATEGORIES,
  emptyTimeCategories,
  type TimeAllocationAppEntry,
  type TimeAllocationCategory,
  type TimeAllocationDayRecord,
  type TimeAllocationOverride,
} from '@mote/shared/time-allocation';
import type { FactStreamReader, NormalizedFact } from '../../fact-stream.js';
import { expandDateRange, localDateKey, localDayUtcBounds, normalizeTimeZone } from '../insight-dates.js';

export interface MeasuredDayData {
  date: string;
  timeZone: string;
  totalMeasuredMs: number;
  mediaPlaybackMs: number;
  apps: TimeAllocationAppEntry[];
  categories: Record<TimeAllocationCategory, number>;
  contextFacts: NormalizedFact[];
}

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

export class TimeAllocationStore {
  private schemaReady = false;
  constructor(
    private readonly db: DatabaseSync,
    private readonly facts: FactStreamReader,
  ) {}

  ensureSchema(): void {
    if (this.schemaReady) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_time_allocation_days (
        date TEXT PRIMARY KEY,
        time_zone TEXT NOT NULL,
        total_measured_ms INTEGER NOT NULL DEFAULT 0,
        media_ms INTEGER NOT NULL DEFAULT 0,
        categories_json TEXT NOT NULL DEFAULT '{}',
        apps_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT '',
        focus_insight TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'measured',
        analyzed_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plugin_time_allocation_overrides (
        app_id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  listOverrides(): TimeAllocationOverride[] {
    this.ensureSchema();
    const rows = this.db
      .prepare('SELECT app_id, category, updated_at FROM plugin_time_allocation_overrides ORDER BY app_id ASC')
      .all() as { app_id: string; category: string; updated_at: string }[];
    return rows.map(row => ({
      appId: row.app_id,
      category: TIME_ALLOCATION_CATEGORIES.includes(row.category as TimeAllocationCategory)
        ? (row.category as TimeAllocationCategory)
        : 'other',
      updatedAt: row.updated_at,
    }));
  }

  setOverride(appId: string, category: TimeAllocationCategory): TimeAllocationOverride {
    this.ensureSchema();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO plugin_time_allocation_overrides (app_id, category, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(app_id) DO UPDATE SET category = excluded.category, updated_at = excluded.updated_at
    `).run(appId.trim(), category, now);
    return { appId: appId.trim(), category, updatedAt: now };
  }

  deleteOverride(appId: string): boolean {
    this.ensureSchema();
    return Number(this.db.prepare('DELETE FROM plugin_time_allocation_overrides WHERE app_id = ?').run(appId).changes) > 0;
  }

  measureDay(date: string, timeZone: string, options?: { deviceFilter?: string }): MeasuredDayData {
    this.ensureSchema();
    const tz = normalizeTimeZone(timeZone);
    const { after, before } = localDayUtcBounds(date, date, tz);
    const deviceFilter = options?.deviceFilter?.trim().toLowerCase() ?? '';
    const matchesDevice = (deviceId: string) => !deviceFilter || deviceId.toLowerCase().includes(deviceFilter);
    const overrides = new Map(this.listOverrides().map(o => [o.appId, o.category]));
    const appMap = new Map<string, TimeAllocationAppEntry>();
    let totalMeasuredMs = 0;
    let mediaPlaybackMs = 0;

    // Use the exact same midnight-clipped duration stream as getSummary so
    // single-day analysis and range summaries always agree to the millisecond.
    for (const fact of this.facts.durationFacts({ after, before })) {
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

    const { dated: contextFacts } = this.facts.queryDay({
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

  getStoredDay(date: string): TimeAllocationDayRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare('SELECT * FROM plugin_time_allocation_days WHERE date = ?')
      .get(date) as Record<string, unknown> | undefined;
    return row ? this.mapDay(row) : null;
  }

  saveInferredDay(
    measured: MeasuredDayData,
    refinedCategories: ReadonlyMap<string, TimeAllocationCategory>,
    summary: string,
    focusInsight: string,
  ): TimeAllocationDayRecord {
    this.ensureSchema();
    const now = new Date().toISOString();
    const overrides = new Map(this.listOverrides().map(o => [o.appId, o.category]));
    const categories = emptyTimeCategories();
    const apps: TimeAllocationAppEntry[] = measured.apps.map(app => {
      // Owner explicit overrides ALWAYS win over LLM guesses
      const category = overrides.get(app.appId) ?? refinedCategories.get(app.appId) ?? app.category;
      categories[category] = (categories[category] ?? 0) + app.durationMs;
      return { ...app, category };
    });

    this.db.prepare(`
      INSERT INTO plugin_time_allocation_days
      (date, time_zone, total_measured_ms, media_ms, categories_json, apps_json, summary, focus_insight, source, analyzed_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'inferred', ?, ?)
      ON CONFLICT(date) DO UPDATE SET
        time_zone = excluded.time_zone,
        total_measured_ms = excluded.total_measured_ms,
        media_ms = excluded.media_ms,
        categories_json = excluded.categories_json,
        apps_json = excluded.apps_json,
        summary = excluded.summary,
        focus_insight = excluded.focus_insight,
        source = 'inferred',
        analyzed_at = excluded.analyzed_at,
        updated_at = excluded.updated_at
    `).run(
      measured.date,
      measured.timeZone,
      measured.totalMeasuredMs,
      measured.mediaPlaybackMs,
      JSON.stringify(categories),
      JSON.stringify(apps),
      summary,
      focusInsight,
      now,
      now,
    );
    return this.getStoredDay(measured.date)!;
  }

  getSummary(from: string, to: string, timeZone?: string, options?: { deviceFilter?: string }) {
    this.ensureSchema();
    const tz = normalizeTimeZone(timeZone);
    const deviceFilter = options?.deviceFilter?.trim().toLowerCase() ?? '';
    const matchesDevice = (deviceId: string) => !deviceFilter || deviceId.toLowerCase().includes(deviceFilter);
    const dates = expandDateRange(from, to, 90);
    const overrides = this.listOverrides();
    const overrideMap = new Map(overrides.map(o => [o.appId, o.category]));

    const storedByDate = new Map<string, TimeAllocationDayRecord>();
    if (dates.length) {
      const storedRows = this.db
        .prepare('SELECT * FROM plugin_time_allocation_days WHERE date >= ? AND date <= ?')
        .all(dates[0], dates.at(-1)!) as Record<string, unknown>[];
      for (const row of storedRows) {
        const mapped = this.mapDay(row);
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
      for (const fact of this.facts.durationFactsByDay({ from: dates[0], to: dates.at(-1)!, timeZone: tz })) {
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

  private mapDay(row: Record<string, unknown>): TimeAllocationDayRecord {
    const categories = emptyTimeCategories();
    try {
      const parsed = JSON.parse(String(row.categories_json ?? '{}')) as Record<string, unknown>;
      for (const cat of TIME_ALLOCATION_CATEGORIES) {
        if (typeof parsed[cat] === 'number' && Number.isFinite(parsed[cat])) {
          categories[cat] = parsed[cat] as number;
        }
      }
    } catch {
      // keep defaults
    }
    let apps: TimeAllocationAppEntry[] = [];
    try {
      const parsed = JSON.parse(String(row.apps_json ?? '[]'));
      if (Array.isArray(parsed)) apps = parsed;
    } catch {
      // keep empty
    }
    return {
      date: String(row.date),
      timeZone: String(row.time_zone),
      totalMeasuredMs: Number(row.total_measured_ms ?? 0),
      mediaPlaybackMs: Number(row.media_ms ?? 0),
      categories,
      apps,
      summary: String(row.summary ?? ''),
      focusInsight: String(row.focus_insight ?? ''),
      source: row.source === 'inferred' ? 'inferred' : 'measured',
      analyzedAt: row.analyzed_at ? String(row.analyzed_at) : null,
      updatedAt: String(row.updated_at ?? ''),
    };
  }
}
