import { createHash, randomUUID } from 'node:crypto';
import {
  SPENDING_CATEGORIES,
  normalizeSpendingViewPreferences,
  type SpendingLedgerViewPreferences,
  SPENDING_ENTRY_STATUSES,
  type SpendingCategory,
  type SpendingEntryCreateRequest,
  type SpendingEntryPatchRequest,
  type SpendingEntryStatus,
  type SpendingLedgerEntry,
} from '@mote/shared/spending-ledger';
import type { NormalizedFact } from '../../fact-stream.js';
import { localDateKey, normalizeTimeZone } from '../insight-dates.js';
import type { MoteContextPort } from '../plugin-context-service.js';
import type { PluginStorageOp, PluginStorageScope } from '../plugin-storage.js';
import { yieldTurn } from '../../event-loop-yield.js';

export interface SpendingEntryDraft {
  occurredAt: string;
  merchant: string;
  itemSummary: string;
  amount: number;
  currency: string;
  category: SpendingCategory;
  channel: string;
  evidenceId: string | null;
  evidenceExcerpt: string;
}

interface StoredSpendingDay {
  date: string;
  timeZone: string;
  analyzedAt: string | null;
  updatedAt: string;
}

const NS_ENTRIES = 'entries';
const NS_ENTRY_INDEX = 'entry_index';
const NS_DAYS = 'days';
const NS_PREFERENCES = 'preferences';

function stableEntryId(date: string, draft: SpendingEntryDraft): string {
  const h = createHash('sha256')
    .update(JSON.stringify([
      date,
      draft.evidenceId ?? '',
      draft.merchant.toLowerCase().trim(),
      Math.round(draft.amount * 100),
      draft.currency.toUpperCase(),
    ]))
    .digest('hex');
  return 'sp_' + h.slice(0, 24);
}

function normalizeEntry(raw: SpendingLedgerEntry): SpendingLedgerEntry {
  const category: SpendingCategory = SPENDING_CATEGORIES.includes(raw.category) ? raw.category : 'other';
  const status: SpendingEntryStatus = SPENDING_ENTRY_STATUSES.includes(raw.status) ? raw.status : 'detected';
  return {
    id: String(raw.id),
    date: String(raw.date),
    occurredAt: String(raw.occurredAt),
    merchant: String(raw.merchant),
    itemSummary: String(raw.itemSummary ?? ''),
    amount: Number(raw.amount ?? 0),
    currency: String(raw.currency ?? 'CNY'),
    category,
    channel: String(raw.channel ?? ''),
    status,
    evidenceId: raw.evidenceId ? String(raw.evidenceId) : null,
    evidenceExcerpt: String(raw.evidenceExcerpt ?? ''),
    source: raw.source === 'owner' ? 'owner' : 'inferred',
    ownerNote: String(raw.ownerNote ?? ''),
    createdAt: String(raw.createdAt ?? ''),
    updatedAt: String(raw.updatedAt ?? ''),
  };
}

export class SpendingLedgerStore {
  constructor(
    private readonly storage: PluginStorageScope,
    private readonly context: MoteContextPort,
  ) {}

  ensureSchema(): void {
    // Backed by host-managed `moteStorage`; no plugin-owned SQLite schema.
  }

  async getViewPreferences(): Promise<SpendingLedgerViewPreferences | null> {
    const stored = await this.storage.get<unknown>('view', NS_PREFERENCES);
    return stored == null ? null : normalizeSpendingViewPreferences(stored);
  }

  async saveViewPreferences(prefs: SpendingLedgerViewPreferences): Promise<SpendingLedgerViewPreferences> {
    const normalized = normalizeSpendingViewPreferences(prefs);
    await this.storage.set('view', normalized, NS_PREFERENCES);
    return normalized;
  }

  async gatherDayFacts(
    date: string,
    timeZone: string,
    options?: { undatedImportPolicy?: 'annotated' | 'exclude' },
  ): Promise<NormalizedFact[]> {
    const tz = normalizeTimeZone(timeZone);
    const { dated, undated } = await this.context.queryDayFacts({
      date,
      timeZone: tz,
      sources: ['notification', 'ui_page', 'screen', 'note', 'file'],
      timeMode: 'event_or_added',
      maxDated: 200,
      maxUndated: options?.undatedImportPolicy === 'exclude' ? 0 : 8,
    });
    return [...dated, ...undated].filter(fact => Boolean(fact.text.trim()));
  }

  async isDateAnalyzed(date: string): Promise<boolean> {
    const row = await this.storage.get<StoredSpendingDay>(date, NS_DAYS);
    return Boolean(row?.analyzedAt);
  }

  async saveInferredDay(
    date: string,
    timeZone: string,
    drafts: readonly SpendingEntryDraft[],
    options?: { minAmount?: number; partial?: boolean },
  ): Promise<number> {
    const now = new Date().toISOString();
    const minAmount = options?.minAmount && Number.isFinite(options.minAmount) && options.minAmount > 0 ? options.minAmount : 0;
    const existing = await this.storage.list<SpendingLedgerEntry>({
      namespace: NS_ENTRIES,
      prefix: `${date}/`,
      limit: 10_000,
    });
    const ops: PluginStorageOp[] = [];
    const preservedIds = new Set<string>();
    const refreshed = options?.partial ? new Set(drafts.map(draft => draft.evidenceId)) : undefined;
    for (const entry of existing) {
      const value = normalizeEntry(entry.value);
      // A receipt-only pass must not erase detections from unprocessed evidence.
      if (value.source === 'inferred' && value.status === 'detected' && (!refreshed || refreshed.has(value.evidenceId))) {
        ops.push({ type: 'delete', namespace: NS_ENTRIES, key: entry.key });
        ops.push({ type: 'delete', namespace: NS_ENTRY_INDEX, key: value.id });
      } else {
        preservedIds.add(value.id);
      }
    }

    let added = 0;
    const insertedIds = new Set<string>();
    for (const draft of drafts) {
      if (!Number.isFinite(draft.amount) || draft.amount <= 0 || draft.amount < minAmount) continue;
      const id = stableEntryId(date, draft);
      if (preservedIds.has(id) || insertedIds.has(id)) continue;
      const category: SpendingCategory = SPENDING_CATEGORIES.includes(draft.category) ? draft.category : 'other';
      const record: SpendingLedgerEntry = {
        id,
        date,
        occurredAt: draft.occurredAt,
        merchant: draft.merchant,
        itemSummary: draft.itemSummary,
        amount: Math.round(draft.amount * 100) / 100,
        currency: draft.currency.toUpperCase() || 'CNY',
        category,
        channel: draft.channel,
        status: 'detected',
        evidenceId: draft.evidenceId,
        evidenceExcerpt: draft.evidenceExcerpt,
        source: 'inferred',
        ownerNote: '',
        createdAt: now,
        updatedAt: now,
      };
      ops.push({ type: 'set', namespace: NS_ENTRIES, key: `${date}/${id}`, value: record });
      ops.push({ type: 'set', namespace: NS_ENTRY_INDEX, key: id, value: date });
      insertedIds.add(id);
      added++;
    }

    const dayRecord: StoredSpendingDay = {
      date,
      timeZone: normalizeTimeZone(timeZone),
      analyzedAt: now,
      updatedAt: now,
    };
    if (!options?.partial) ops.push({ type: 'set', namespace: NS_DAYS, key: date, value: dayRecord });
    await this.storage.batch(ops);
    return added;
  }

  async createOwnerEntry(input: SpendingEntryCreateRequest): Promise<SpendingLedgerEntry> {
    const now = new Date().toISOString();
    const id = 'sp_own_' + randomUUID().replace(/-/g, '').slice(0, 18);
    const occurredAt = input.occurredAt ?? `${input.date}T12:00:00.000Z`;
    const category: SpendingCategory = input.category && SPENDING_CATEGORIES.includes(input.category) ? input.category : 'other';
    const currency = (input.currency ?? 'CNY').trim().toUpperCase() || 'CNY';
    const amount = Math.round(input.amount * 100) / 100;
    const record: SpendingLedgerEntry = {
      id,
      date: input.date,
      occurredAt,
      merchant: input.merchant.trim(),
      itemSummary: (input.itemSummary ?? '').trim(),
      amount,
      currency,
      category,
      channel: (input.channel ?? 'manual').trim(),
      status: 'confirmed',
      evidenceId: null,
      evidenceExcerpt: '',
      source: 'owner',
      ownerNote: (input.ownerNote ?? '').trim(),
      createdAt: now,
      updatedAt: now,
    };
    await this.storage.batch([
      { type: 'set', namespace: NS_ENTRIES, key: `${record.date}/${id}`, value: record },
      { type: 'set', namespace: NS_ENTRY_INDEX, key: id, value: record.date },
    ]);
    return record;
  }

  async getEntry(id: string): Promise<SpendingLedgerEntry | null> {
    if (!id) return null;
    const date = await this.storage.get<string>(id, NS_ENTRY_INDEX);
    if (!date) return null;
    const row = await this.storage.get<SpendingLedgerEntry>(`${date}/${id}`, NS_ENTRIES);
    return row ? normalizeEntry(row) : null;
  }

  async patchEntry(id: string, patch: SpendingEntryPatchRequest): Promise<SpendingLedgerEntry | null> {
    const current = await this.getEntry(id);
    if (!current) return null;
    const now = new Date().toISOString();
    const next: SpendingLedgerEntry = {
      ...current,
      merchant: patch.merchant !== undefined ? patch.merchant.trim() : current.merchant,
      itemSummary: patch.itemSummary !== undefined ? patch.itemSummary.trim() : current.itemSummary,
      amount: patch.amount !== undefined ? Math.round(patch.amount * 100) / 100 : current.amount,
      currency: patch.currency !== undefined ? patch.currency.trim().toUpperCase() || current.currency : current.currency,
      category: patch.category !== undefined && SPENDING_CATEGORIES.includes(patch.category) ? patch.category : current.category,
      status: patch.status !== undefined && SPENDING_ENTRY_STATUSES.includes(patch.status) ? patch.status : current.status,
      ownerNote: patch.ownerNote !== undefined ? patch.ownerNote.trim() : current.ownerNote,
      updatedAt: now,
    };
    await this.storage.set(`${current.date}/${id}`, next, NS_ENTRIES);
    return next;
  }

  async deleteEntry(id: string): Promise<boolean> {
    if (!id) return false;
    const date = await this.storage.get<string>(id, NS_ENTRY_INDEX);
    if (!date) return false;
    const deleted = await this.storage.delete(`${date}/${id}`, NS_ENTRIES);
    await this.storage.delete(id, NS_ENTRY_INDEX);
    return deleted;
  }

  async listEntries(from: string, to: string, includeIgnored = true): Promise<SpendingLedgerEntry[]> {
    const pageSize = 500;
    const out: SpendingLedgerEntry[] = [];
    let cursor: string | undefined;
    while (true) {
      const rows = await this.storage.list<SpendingLedgerEntry>({
        namespace: NS_ENTRIES,
        gte: `${from}/`,
        ...(cursor === undefined ? {} : { gt: cursor }),
        lte: `${to}/\uffff`,
        limit: pageSize,
      });
      for (const row of rows) {
        const entry = normalizeEntry(row.value);
        if (!includeIgnored && entry.status === 'ignored') continue;
        out.push(entry);
      }
      if (rows.length < pageSize) break;
      cursor = rows.at(-1)!.key;
      await yieldTurn();
    }
    out.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id));
    return out;
  }

  async getSummary(from: string, to: string, timeZone?: string) {
    const tz = normalizeTimeZone(timeZone);
    const entries = await this.listEntries(from, to, true);
    const activeEntries = entries.filter(e => e.status !== 'ignored');

    const currencyMap = new Map<string, { currency: string; total: number; count: number }>();
    const categoryMap = new Map<string, { category: SpendingCategory; currency: string; total: number; count: number }>();
    const merchantMap = new Map<string, { merchant: string; currency: string; total: number; count: number }>();
    const dailyMap = new Map<string, { date: string; currency: string; total: number; count: number }>();

    for (const entry of activeEntries) {
      const cur = currencyMap.get(entry.currency) ?? { currency: entry.currency, total: 0, count: 0 };
      cur.total = Math.round((cur.total + entry.amount) * 100) / 100;
      cur.count++;
      currencyMap.set(entry.currency, cur);

      const catKey = `${entry.category}:${entry.currency}`;
      const cat = categoryMap.get(catKey) ?? { category: entry.category, currency: entry.currency, total: 0, count: 0 };
      cat.total = Math.round((cat.total + entry.amount) * 100) / 100;
      cat.count++;
      categoryMap.set(catKey, cat);

      const mKey = `${entry.merchant.toLowerCase()}:${entry.currency}`;
      const mer = merchantMap.get(mKey) ?? { merchant: entry.merchant, currency: entry.currency, total: 0, count: 0 };
      mer.total = Math.round((mer.total + entry.amount) * 100) / 100;
      mer.count++;
      merchantMap.set(mKey, mer);

      const dKey = `${entry.date}:${entry.currency}`;
      const day = dailyMap.get(dKey) ?? { date: entry.date, currency: entry.currency, total: 0, count: 0 };
      day.total = Math.round((day.total + entry.amount) * 100) / 100;
      day.count++;
      dailyMap.set(dKey, day);
    }

    return {
      from,
      to,
      timeZone: tz,
      today: localDateKey(new Date(), tz),
      totalsByCurrency: [...currencyMap.values()].sort((a, b) => b.total - a.total),
      byCategory: [...categoryMap.values()].sort((a, b) => b.total - a.total),
      topMerchants: [...merchantMap.values()].sort((a, b) => b.total - a.total).slice(0, 12),
      dailyTotals: [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
      entries,
    };
  }
}
