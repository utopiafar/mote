import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  BROWSING_ITEM_KINDS,
  type BrowsingDayDigest,
  type BrowsingFootprintItem,
  type BrowsingItemKind,
} from '@mote/shared/browsing-footprint';
import type { FactStreamReader, NormalizedFact } from '../../fact-stream.js';
import { localDateKey, normalizeTimeZone } from '../insight-dates.js';

export interface BrowsingFootprintItemDraft {
  capturedAt: string;
  platform: string;
  deviceId: string;
  appId: string;
  appName: string;
  kind: BrowsingItemKind;
  title: string;
  summary: string;
  url: string | null;
  topic: string;
  evidenceId: string | null;
  source: 'inferred' | 'heuristic';
}

export interface BrowsingDigestDraft {
  headline: string;
  summary: string;
  topTopics: string[];
}

function stableItemId(date: string, draft: BrowsingFootprintItemDraft): string {
  const h = createHash('sha256')
    .update(JSON.stringify([date, draft.evidenceId ?? '', draft.appId, draft.kind, draft.title.toLowerCase().trim(), draft.url ?? '']))
    .digest('hex');
  return 'bf_' + h.slice(0, 24);
}

function emptyByKind(): Record<BrowsingItemKind, number> {
  return {
    post: 0,
    product: 0,
    article: 0,
    video: 0,
    webpage: 0,
    chat_topic: 0,
    other: 0,
  };
}

export class BrowsingFootprintStore {
  private schemaReady = false;
  constructor(
    private readonly db: DatabaseSync,
    private readonly facts: FactStreamReader,
  ) {}

  ensureSchema(): void {
    if (this.schemaReady) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_browsing_footprint_items (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT '',
        device_id TEXT NOT NULL DEFAULT '',
        app_id TEXT NOT NULL DEFAULT '',
        app_name TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'other',
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        url TEXT,
        topic TEXT NOT NULL DEFAULT '',
        evidence_id TEXT,
        source TEXT NOT NULL DEFAULT 'inferred',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_bf_items_date ON plugin_browsing_footprint_items(date, captured_at DESC);
      CREATE TABLE IF NOT EXISTS plugin_browsing_footprint_digests (
        date TEXT PRIMARY KEY,
        time_zone TEXT NOT NULL,
        headline TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        top_topics_json TEXT NOT NULL DEFAULT '[]',
        analyzed_at TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  gatherDayFacts(date: string, timeZone: string, options?: { includeMedia?: boolean; excludedApps?: readonly string[] }): NormalizedFact[] {
    const tz = normalizeTimeZone(timeZone);
    const sources: Array<'ui_page' | 'screen' | 'media'> = options?.includeMedia === false
      ? ['ui_page', 'screen']
      : ['ui_page', 'screen', 'media'];
    const { dated, undated } = this.facts.queryDay({
      date,
      timeZone: tz,
      sources,
      timeMode: 'event_or_added',
      maxDated: 200,
      maxUndated: 4,
    });
    const excluded = (options?.excludedApps ?? []).map(token => token.trim().toLowerCase()).filter(Boolean);
    return [...dated, ...undated].filter(fact => {
      if (!fact.text.trim() && !fact.url) return false;
      if (excluded.length) {
        const hay = `${fact.appId} ${fact.appName} ${fact.url ?? ''}`.toLowerCase();
        if (excluded.some(token => hay.includes(token))) return false;
      }
      return true;
    });
  }

  pruneOlderThan(cutoffDate: string): number {
    this.ensureSchema();
    const items = Number(this.db.prepare('DELETE FROM plugin_browsing_footprint_items WHERE date < ?').run(cutoffDate).changes);
    this.db.prepare('DELETE FROM plugin_browsing_footprint_digests WHERE date < ?').run(cutoffDate);
    return items;
  }

  getDigest(date: string): BrowsingDayDigest | null {
    this.ensureSchema();
    const row = this.db
      .prepare('SELECT * FROM plugin_browsing_footprint_digests WHERE date = ?')
      .get(date) as Record<string, unknown> | undefined;
    if (!row) return null;
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM plugin_browsing_footprint_items WHERE date = ?')
      .get(date) as { cnt: number };
    return {
      date: String(row.date),
      timeZone: String(row.time_zone),
      headline: String(row.headline ?? ''),
      summary: String(row.summary ?? ''),
      topTopics: this.parseTopics(row.top_topics_json),
      itemCount: Number(countRow?.cnt ?? 0),
      analyzedAt: row.analyzed_at ? String(row.analyzed_at) : null,
      updatedAt: String(row.updated_at),
    };
  }

  replaceDayAnalysis(
    date: string,
    timeZone: string,
    items: readonly BrowsingFootprintItemDraft[],
    digest: BrowsingDigestDraft,
  ): BrowsingFootprintItem[] {
    this.ensureSchema();
    const now = new Date().toISOString();
    const saved: BrowsingFootprintItem[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM plugin_browsing_footprint_items WHERE date = ?').run(date);
      const insert = this.db.prepare(`
        INSERT OR REPLACE INTO plugin_browsing_footprint_items
        (id, date, captured_at, platform, device_id, app_id, app_name, kind, title, summary, url, topic, evidence_id, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const draft of items) {
        const id = stableItemId(date, draft);
        const kind: BrowsingItemKind = BROWSING_ITEM_KINDS.includes(draft.kind) ? draft.kind : 'other';
        insert.run(
          id,
          date,
          draft.capturedAt,
          draft.platform,
          draft.deviceId,
          draft.appId,
          draft.appName,
          kind,
          draft.title,
          draft.summary,
          draft.url,
          draft.topic,
          draft.evidenceId,
          draft.source,
          now,
          now,
        );
        saved.push({
          id,
          date,
          capturedAt: draft.capturedAt,
          platform: draft.platform,
          deviceId: draft.deviceId,
          appId: draft.appId,
          appName: draft.appName,
          kind,
          title: draft.title,
          summary: draft.summary,
          url: draft.url,
          topic: draft.topic,
          evidenceId: draft.evidenceId,
          source: draft.source,
          createdAt: now,
          updatedAt: now,
        });
      }
      this.db.prepare(`
        INSERT INTO plugin_browsing_footprint_digests (date, time_zone, headline, summary, top_topics_json, analyzed_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(date) DO UPDATE SET
          time_zone = excluded.time_zone,
          headline = excluded.headline,
          summary = excluded.summary,
          top_topics_json = excluded.top_topics_json,
          analyzed_at = excluded.analyzed_at,
          updated_at = excluded.updated_at
      `).run(
        date,
        normalizeTimeZone(timeZone),
        digest.headline,
        digest.summary,
        JSON.stringify(digest.topTopics.slice(0, 10)),
        now,
        now,
      );
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    return saved;
  }

  deleteItem(id: string): boolean {
    this.ensureSchema();
    return Number(this.db.prepare('DELETE FROM plugin_browsing_footprint_items WHERE id = ?').run(id).changes) > 0;
  }

  listItems(args: { from: string; to: string; appId?: string; kind?: BrowsingItemKind; limit?: number }): BrowsingFootprintItem[] {
    this.ensureSchema();
    const clauses = ['date >= ?', 'date <= ?'];
    const params: (string | number)[] = [args.from, args.to];
    if (args.appId) {
      clauses.push('app_id = ?');
      params.push(args.appId);
    }
    if (args.kind) {
      clauses.push('kind = ?');
      params.push(args.kind);
    }
    const limit = Math.max(1, Math.min(500, args.limit ?? 200));
    const rows = this.db
      .prepare(`SELECT * FROM plugin_browsing_footprint_items WHERE ${clauses.join(' AND ')} ORDER BY captured_at DESC, id ASC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map(row => this.mapItem(row));
  }

  getSummary(from: string, to: string, timeZone?: string) {
    this.ensureSchema();
    const tz = normalizeTimeZone(timeZone);
    const items = this.listItems({ from, to, limit: 500 });
    const byAppMap = new Map<string, { appId: string; appName: string; count: number }>();
    const byKind = emptyByKind();
    const topicMap = new Map<string, number>();

    for (const item of items) {
      const appKey = item.appId || item.appName || 'unknown';
      const curApp = byAppMap.get(appKey) ?? { appId: item.appId, appName: item.appName || item.appId || 'Unknown', count: 0 };
      curApp.count++;
      byAppMap.set(appKey, curApp);

      byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;

      if (item.topic.trim()) {
        topicMap.set(item.topic.trim(), (topicMap.get(item.topic.trim()) ?? 0) + 1);
      }
    }

    const digestRows = this.db
      .prepare('SELECT * FROM plugin_browsing_footprint_digests WHERE date >= ? AND date <= ? ORDER BY date DESC')
      .all(from, to) as Record<string, unknown>[];
    const countsByDate = new Map<string, number>();
    for (const item of items) {
      countsByDate.set(item.date, (countsByDate.get(item.date) ?? 0) + 1);
    }
    const digests: BrowsingDayDigest[] = digestRows.map(row => {
      const date = String(row.date);
      return {
        date,
        timeZone: String(row.time_zone),
        headline: String(row.headline ?? ''),
        summary: String(row.summary ?? ''),
        topTopics: this.parseTopics(row.top_topics_json),
        itemCount: countsByDate.get(date) ?? 0,
        analyzedAt: row.analyzed_at ? String(row.analyzed_at) : null,
        updatedAt: String(row.updated_at),
      };
    });

    return {
      from,
      to,
      timeZone: tz,
      today: localDateKey(new Date(), tz),
      totalItems: items.length,
      byApp: [...byAppMap.values()].sort((a, b) => b.count - a.count || a.appName.localeCompare(b.appName)),
      byKind,
      topTopics: [...topicMap.entries()]
        .map(([topic, count]) => ({ topic, count }))
        .sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic))
        .slice(0, 12),
      digests,
      items,
    };
  }

  private mapItem(row: Record<string, unknown>): BrowsingFootprintItem {
    const rawKind = String(row.kind ?? 'other') as BrowsingItemKind;
    return {
      id: String(row.id),
      date: String(row.date),
      capturedAt: String(row.captured_at),
      platform: String(row.platform ?? ''),
      deviceId: String(row.device_id ?? ''),
      appId: String(row.app_id ?? ''),
      appName: String(row.app_name ?? ''),
      kind: BROWSING_ITEM_KINDS.includes(rawKind) ? rawKind : 'other',
      title: String(row.title ?? ''),
      summary: String(row.summary ?? ''),
      url: row.url ? String(row.url) : null,
      topic: String(row.topic ?? ''),
      evidenceId: row.evidence_id ? String(row.evidence_id) : null,
      source: row.source === 'heuristic' ? 'heuristic' : 'inferred',
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private parseTopics(raw: unknown): string[] {
    if (typeof raw !== 'string') return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
    } catch {
      return [];
    }
  }
}
