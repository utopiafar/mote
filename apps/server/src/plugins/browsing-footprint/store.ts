import { createHash } from 'node:crypto';
import {
  BROWSING_ITEM_KINDS,
  type BrowsingDayDigest,
  type BrowsingFootprintItem,
  type BrowsingItemKind,
} from '@mote/shared/browsing-footprint';
import type { NormalizedFact } from '../../fact-stream.js';
import { localDateKey, localDayUtcBounds, normalizeTimeZone } from '../insight-dates.js';
import type { MoteContextPort } from '../plugin-context-service.js';
import type { PluginStorageOp, PluginStorageScope } from '../plugin-storage.js';
import { yieldTurn } from '../../event-loop-yield.js';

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

interface StoredDigest {
  // The narrative can mention inputs omitted from the selected items.
  evidenceIds?: string[];
  date: string;
  timeZone: string;
  headline: string;
  summary: string;
  topTopics: string[];
  analyzedAt: string | null;
  updatedAt: string;
}

const NS_ITEMS = 'items';
const NS_ITEM_INDEX = 'item_index';
const NS_DIGESTS = 'digests';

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

function normalizeItem(raw: BrowsingFootprintItem): BrowsingFootprintItem {
  const kind: BrowsingItemKind = BROWSING_ITEM_KINDS.includes(raw.kind) ? raw.kind : 'other';
  return {
    id: String(raw.id),
    date: String(raw.date),
    capturedAt: String(raw.capturedAt),
    platform: String(raw.platform ?? ''),
    deviceId: String(raw.deviceId ?? ''),
    appId: String(raw.appId ?? ''),
    appName: String(raw.appName ?? ''),
    kind,
    title: String(raw.title ?? ''),
    summary: String(raw.summary ?? ''),
    url: raw.url ? String(raw.url) : null,
    topic: String(raw.topic ?? ''),
    evidenceId: raw.evidenceId ? String(raw.evidenceId) : null,
    source: raw.source === 'heuristic' ? 'heuristic' : 'inferred',
    createdAt: String(raw.createdAt ?? ''),
    updatedAt: String(raw.updatedAt ?? ''),
  };
}

function normalizeTopics(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function appExclusion(tokens: readonly string[] = []) {
  const excluded = tokens.map(token => token.trim().toLowerCase()).filter(Boolean);
  return (item: {appId: string; appName: string; url?: string | null}) => {
    const identity = `${item.appId} ${item.appName} ${item.url ?? ''}`.toLowerCase();
    return excluded.some(token => identity.includes(token));
  };
}

export class BrowsingFootprintStore {
  constructor(
    private readonly storage: PluginStorageScope,
    private readonly context: MoteContextPort,
  ) {}

  ensureSchema(): void {
    // Backed by host-managed `moteStorage`; no plugin-owned SQLite schema.
  }

  private async visibleIds(
    ids: readonly string[],
    footprint?: Parameters<MoteContextPort['queryVisibleCaptures']>[0]['footprint'],
  ): Promise<Set<string>> {
    const unique = [...new Set(ids)];
    const visible = new Set<string>();
    for (let i = 0; i < unique.length; i += 500) {
      const batch = unique.slice(i, i + 500);
      const rows = await this.context.queryVisibleCaptures({
        after: '0001-01-01T00:00:00.000Z', before: '9999-12-31T23:59:59.999Z',
        ids: batch, limit: batch.length, includeText: false, footprint,
      });
      for (const row of rows) visible.add(row.id);
    }
    return visible;
  }

  async gatherDayFacts(
    date: string,
    timeZone: string,
    options?: { includeMedia?: boolean; excludedApps?: readonly string[] },
  ): Promise<NormalizedFact[]> {
    const tz = normalizeTimeZone(timeZone);
    const sources: Array<'ui_page' | 'screen' | 'media'> = options?.includeMedia === false
      ? ['ui_page', 'screen']
      : ['ui_page', 'screen', 'media'];
    const { dated, undated } = await this.context.queryDayFacts({
      date,
      timeZone: tz,
      sources,
      timeMode: 'event_or_added',
      maxDated: 200,
      maxUndated: 4,
    });
    const excluded = appExclusion(options?.excludedApps);
    // Analyze the independently permitted captures. Browser topics are a
    // read-time preference and can disappear without changing these inputs.
    const visible = await this.visibleIds([...dated, ...undated].map(fact => fact.id), { excludedApps: options?.excludedApps });
    return [...dated, ...undated].filter(fact => {
      if (!visible.has(fact.id)) return false;
      if (!fact.text.trim() && !fact.url) return false;
      return !excluded(fact);
    });
  }

  async pruneOlderThan(cutoffDate: string): Promise<number> {
    const oldItems = await this.storage.list<BrowsingFootprintItem>({
      namespace: NS_ITEMS,
      lt: `${cutoffDate}/`,
      limit: 20_000,
    });
    if (oldItems.length) {
      const ops: PluginStorageOp[] = [];
      for (const entry of oldItems) {
        ops.push({ type: 'delete', namespace: NS_ITEMS, key: entry.key });
        if (entry.value?.id) {
          ops.push({ type: 'delete', namespace: NS_ITEM_INDEX, key: entry.value.id });
        }
      }
      await this.storage.batch(ops);
    }
    await this.storage.deleteRange({ namespace: NS_DIGESTS, lt: cutoffDate });
    return oldItems.length;
  }

  async hasDayAnalysis(date: string, excludedApps?: readonly string[]): Promise<boolean> {
    const row = await this.storage.get<StoredDigest>(date, NS_DIGESTS);
    // A saved analysis can still be current while its narrative is hidden
    // behind a Browser visit. Only getSummary may expose that narrative.
    if (!row?.analyzedAt || !row.evidenceIds) return false;
    const visible = await this.visibleIds(row.evidenceIds, { excludedApps });
    return row.evidenceIds.every(id => visible.has(id));
  }

  async replaceDayAnalysis(
    date: string,
    timeZone: string,
    items: readonly BrowsingFootprintItemDraft[],
    digest: BrowsingDigestDraft,
    inputIds: readonly string[] = [],
  ): Promise<BrowsingFootprintItem[]> {
    const now = new Date().toISOString();
    const existing = await this.storage.list<BrowsingFootprintItem>({
      namespace: NS_ITEMS,
      prefix: `${date}/`,
      limit: 10_000,
    });
    const ops: PluginStorageOp[] = [];
    for (const entry of existing) {
      ops.push({ type: 'delete', namespace: NS_ITEMS, key: entry.key });
      if (entry.value?.id) {
        ops.push({ type: 'delete', namespace: NS_ITEM_INDEX, key: entry.value.id });
      }
    }
    const saved: BrowsingFootprintItem[] = [];
    for (const draft of items) {
      const id = stableItemId(date, draft);
      const kind: BrowsingItemKind = BROWSING_ITEM_KINDS.includes(draft.kind) ? draft.kind : 'other';
      const record: BrowsingFootprintItem = {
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
      };
      ops.push({ type: 'set', namespace: NS_ITEMS, key: `${date}/${id}`, value: record });
      ops.push({ type: 'set', namespace: NS_ITEM_INDEX, key: id, value: date });
      saved.push(record);
    }
    const evidenceIds = [...new Set([...inputIds, ...items.flatMap(item => item.evidenceId ? [item.evidenceId] : [])])];
    const storedDigest: StoredDigest = {
      evidenceIds,
      date,
      timeZone: normalizeTimeZone(timeZone),
      headline: digest.headline,
      summary: digest.summary,
      topTopics: digest.topTopics.slice(0, 10),
      analyzedAt: now,
      updatedAt: now,
    };
    ops.push({ type: 'set', namespace: NS_DIGESTS, key: date, value: storedDigest });
    const visible = await this.visibleIds(evidenceIds);
    if (evidenceIds.some(id => !visible.has(id))) throw new Error('Browsing evidence changed during analysis');
    await this.storage.batch(ops);
    return saved;
  }

  async deleteItem(id: string): Promise<boolean> {
    if (!id) return false;
    const date = await this.storage.get<string>(id, NS_ITEM_INDEX);
    if (!date) return false;
    await this.storage.batch([
      { type: 'delete', namespace: NS_ITEMS, key: `${date}/${id}` },
      { type: 'delete', namespace: NS_ITEM_INDEX, key: id },
      { type: 'delete', namespace: NS_DIGESTS, key: date },
    ]);
    return true;
  }

  async listItems(args: { from: string; to: string; appId?: string; kind?: BrowsingItemKind; limit?: number; timeZone?: string; excludedApps?: readonly string[] }): Promise<BrowsingFootprintItem[]> {
    const limit = Math.max(1, Math.min(500, args.limit ?? 200));
    const pageSize = 500;
    const filtered: BrowsingFootprintItem[] = [];
    const zone = normalizeTimeZone(args.timeZone);
    const { after, before } = localDayUtcBounds(args.from, args.to, zone);
    const footprint = { preferBrowser: { after, before }, excludedApps: args.excludedApps };
    const excluded = appExclusion(args.excludedApps);
    const byRecency = (a: BrowsingFootprintItem, b: BrowsingFootprintItem) => b.capturedAt.localeCompare(a.capturedAt) || a.id.localeCompare(b.id);
    let cursor: string | undefined;
    while (true) {
      const entries = await this.storage.list<BrowsingFootprintItem>({
        namespace: NS_ITEMS,
        gte: `${args.from}/`,
        ...(cursor === undefined ? {} : { gt: cursor }),
        lte: `${args.to}/\uffff`,
        limit: pageSize,
      });
      const visible = await this.visibleIds(entries.flatMap(entry => entry.value.evidenceId ? [entry.value.evidenceId] : []), footprint);
      for (const entry of entries) {
        const item = normalizeItem(entry.value);
        if (excluded(item)) continue;
        if (item.evidenceId && !visible.has(item.evidenceId)) continue;
        if (args.appId && item.appId !== args.appId) continue;
        if (args.kind && item.kind !== args.kind) continue;
        filtered.push(item);
      }
      filtered.sort(byRecency);
      if (filtered.length > limit) filtered.length = limit;
      if (entries.length < pageSize) break;
      cursor = entries.at(-1)!.key;
      await yieldTurn();
    }
    // Browser topics are a fresh projection. Never copy page data into
    // heuristic storage or submit these observations to an analyzer.
    if (this.context.queryBrowserTopics && (!args.kind || args.kind === 'article') && (!args.appId || args.appId === 'mote.browser')) {
      const topics = await this.context.queryBrowserTopics({ after, before, limit, excludedApps: args.excludedApps });
      for (const browser of topics) {
        const { capturedAt, title, deviceId, uri, evidenceRefs } = browser;
        const evidenceId = evidenceRefs[0].slice('capture:'.length);
        filtered.push({
          id: 'browser-' + evidenceId, date: localDateKey(capturedAt, zone), capturedAt,
          deviceId, platform: 'Chrome', appId: 'mote.browser', appName: 'Mote Browser',
          kind: 'article', title, summary: '', topic: title, url: uri,
          evidenceId, source: 'browser', browser, createdAt: capturedAt, updatedAt: capturedAt,
        });
      }
      filtered.sort(byRecency);
      if (filtered.length > limit) filtered.length = limit;
    }
    return filtered;
  }

  async getSummary(from: string, to: string, timeZone?: string, excludedApps?: readonly string[]) {
    const tz = normalizeTimeZone(timeZone);
    const items = await this.listItems({ from, to, limit: 500, timeZone: tz, excludedApps });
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
        topicMap.set(item.topic.trim(), (topicMap.get(item.topic.trim()) ?? 0) + (item.browser?.visits ?? 1));
      }
    }

    const digestEntries = await this.storage.list<StoredDigest>({
      namespace: NS_DIGESTS,
      gte: from,
      lte: to,
      reverse: true,
      limit: 1_000,
    });
    const countsByDate = new Map<string, number>();
    for (const item of items) {
      countsByDate.set(item.date, (countsByDate.get(item.date) ?? 0) + 1);
    }
    const visible = await this.visibleIds(digestEntries.flatMap(entry => entry.value.evidenceIds ?? []), {
      preferBrowser: localDayUtcBounds(from, to, tz), excludedApps,
    });
    const digests: BrowsingDayDigest[] = digestEntries
      .filter(({ value }) => value.evidenceIds?.every(id => visible.has(id)))
      .map(({ value: row }) => ({
      date: String(row.date),
      timeZone: String(row.timeZone),
      headline: String(row.headline ?? ''),
      summary: String(row.summary ?? ''),
      topTopics: normalizeTopics(row.topTopics),
      itemCount: countsByDate.get(String(row.date)) ?? 0,
      analyzedAt: row.analyzedAt ? String(row.analyzedAt) : null,
      updatedAt: String(row.updatedAt),
    }));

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
}
