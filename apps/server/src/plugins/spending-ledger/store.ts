import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  SPENDING_CATEGORIES,
  SPENDING_ENTRY_STATUSES,
  type SpendingCategory,
  type SpendingEntryCreateRequest,
  type SpendingEntryPatchRequest,
  type SpendingEntryStatus,
  type SpendingLedgerEntry,
} from '@mote/shared/spending-ledger';
import type { FactStreamReader, NormalizedFact } from '../../fact-stream.js';
import { localDateKey, normalizeTimeZone } from '../insight-dates.js';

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

export class SpendingLedgerStore {
  private schemaReady = false;
  constructor(
    private readonly db: DatabaseSync,
    private readonly facts: FactStreamReader,
  ) {}

  ensureSchema(): void {
    if (this.schemaReady) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_spending_ledger_entries (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        merchant TEXT NOT NULL,
        item_summary TEXT NOT NULL DEFAULT '',
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'CNY',
        category TEXT NOT NULL DEFAULT 'other',
        channel TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'detected',
        evidence_id TEXT,
        evidence_excerpt TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'inferred',
        owner_note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_sp_entries_date ON plugin_spending_ledger_entries(date, occurred_at DESC);
      CREATE TABLE IF NOT EXISTS plugin_spending_ledger_days (
        date TEXT PRIMARY KEY,
        time_zone TEXT NOT NULL,
        analyzed_at TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  gatherDayFacts(date: string, timeZone: string, options?: { undatedImportPolicy?: 'annotated' | 'exclude' }): NormalizedFact[] {
    const tz = normalizeTimeZone(timeZone);
    const { dated, undated } = this.facts.queryDay({
      date,
      timeZone: tz,
      sources: ['notification', 'ui_page', 'screen', 'note', 'file'],
      timeMode: 'event_or_added',
      maxDated: 200,
      maxUndated: options?.undatedImportPolicy === 'exclude' ? 0 : 8,
    });
    return [...dated, ...undated].filter(fact => Boolean(fact.text.trim()));
  }

  isDateAnalyzed(date: string): boolean {
    this.ensureSchema();
    const row = this.db
      .prepare('SELECT analyzed_at FROM plugin_spending_ledger_days WHERE date = ?')
      .get(date) as { analyzed_at: string | null } | undefined;
    return Boolean(row?.analyzed_at);
  }

  saveInferredDay(date: string, timeZone: string, drafts: readonly SpendingEntryDraft[], options?: { minAmount?: number }): number {
    this.ensureSchema();
    const now = new Date().toISOString();
    const minAmount = options?.minAmount && Number.isFinite(options.minAmount) && options.minAmount > 0 ? options.minAmount : 0;
    let added = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Remove unconfirmed auto-detected entries for this date before inserting fresh detections,
      // while strictly preserving owner-created, confirmed, or ignored entries.
      this.db.prepare(
        "DELETE FROM plugin_spending_ledger_entries WHERE date = ? AND source = 'inferred' AND status = 'detected'",
      ).run(date);

      const existsStmt = this.db.prepare('SELECT 1 FROM plugin_spending_ledger_entries WHERE id = ?');
      const insertStmt = this.db.prepare(`
        INSERT INTO plugin_spending_ledger_entries
        (id, date, occurred_at, merchant, item_summary, amount, currency, category, channel, status, evidence_id, evidence_excerpt, source, owner_note, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'detected', ?, ?, 'inferred', '', ?, ?)
      `);

      for (const draft of drafts) {
        if (!Number.isFinite(draft.amount) || draft.amount <= 0 || draft.amount < minAmount) continue;
        const id = stableEntryId(date, draft);
        if (existsStmt.get(id)) continue;
        const category: SpendingCategory = SPENDING_CATEGORIES.includes(draft.category) ? draft.category : 'other';
        insertStmt.run(
          id,
          date,
          draft.occurredAt,
          draft.merchant,
          draft.itemSummary,
          Math.round(draft.amount * 100) / 100,
          draft.currency.toUpperCase() || 'CNY',
          category,
          draft.channel,
          draft.evidenceId,
          draft.evidenceExcerpt,
          now,
          now,
        );
        added++;
      }

      this.db.prepare(`
        INSERT INTO plugin_spending_ledger_days (date, time_zone, analyzed_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(date) DO UPDATE SET
          time_zone = excluded.time_zone,
          analyzed_at = excluded.analyzed_at,
          updated_at = excluded.updated_at
      `).run(date, normalizeTimeZone(timeZone), now, now);

      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    return added;
  }

  createOwnerEntry(input: SpendingEntryCreateRequest): SpendingLedgerEntry {
    this.ensureSchema();
    const now = new Date().toISOString();
    const id = 'sp_own_' + randomUUID().replace(/-/g, '').slice(0, 18);
    const occurredAt = input.occurredAt ?? `${input.date}T12:00:00.000Z`;
    const category: SpendingCategory = input.category && SPENDING_CATEGORIES.includes(input.category) ? input.category : 'other';
    const currency = (input.currency ?? 'CNY').trim().toUpperCase() || 'CNY';
    const amount = Math.round(input.amount * 100) / 100;

    this.db.prepare(`
      INSERT INTO plugin_spending_ledger_entries
      (id, date, occurred_at, merchant, item_summary, amount, currency, category, channel, status, evidence_id, evidence_excerpt, source, owner_note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', NULL, '', 'owner', ?, ?, ?)
    `).run(
      id,
      input.date,
      occurredAt,
      input.merchant.trim(),
      (input.itemSummary ?? '').trim(),
      amount,
      currency,
      category,
      (input.channel ?? 'manual').trim(),
      (input.ownerNote ?? '').trim(),
      now,
      now,
    );
    return this.getEntry(id)!;
  }

  getEntry(id: string): SpendingLedgerEntry | null {
    this.ensureSchema();
    const row = this.db
      .prepare('SELECT * FROM plugin_spending_ledger_entries WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapEntry(row) : null;
  }

  patchEntry(id: string, patch: SpendingEntryPatchRequest): SpendingLedgerEntry | null {
    this.ensureSchema();
    const current = this.getEntry(id);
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
    this.db.prepare(`
      UPDATE plugin_spending_ledger_entries
      SET merchant = ?, item_summary = ?, amount = ?, currency = ?, category = ?, status = ?, owner_note = ?, updated_at = ?
      WHERE id = ?
    `).run(next.merchant, next.itemSummary, next.amount, next.currency, next.category, next.status, next.ownerNote, now, id);
    return next;
  }

  deleteEntry(id: string): boolean {
    this.ensureSchema();
    return Number(this.db.prepare('DELETE FROM plugin_spending_ledger_entries WHERE id = ?').run(id).changes) > 0;
  }

  listEntries(from: string, to: string, includeIgnored = true): SpendingLedgerEntry[] {
    this.ensureSchema();
    const sql = includeIgnored
      ? 'SELECT * FROM plugin_spending_ledger_entries WHERE date >= ? AND date <= ? ORDER BY occurred_at DESC, id ASC'
      : "SELECT * FROM plugin_spending_ledger_entries WHERE date >= ? AND date <= ? AND status != 'ignored' ORDER BY occurred_at DESC, id ASC";
    const rows = this.db.prepare(sql).all(from, to) as Record<string, unknown>[];
    return rows.map(row => this.mapEntry(row));
  }

  getSummary(from: string, to: string, timeZone?: string) {
    this.ensureSchema();
    const tz = normalizeTimeZone(timeZone);
    const entries = this.listEntries(from, to, true);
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

  private mapEntry(row: Record<string, unknown>): SpendingLedgerEntry {
    const rawCat = String(row.category ?? 'other') as SpendingCategory;
    const rawStatus = String(row.status ?? 'detected') as SpendingEntryStatus;
    return {
      id: String(row.id),
      date: String(row.date),
      occurredAt: String(row.occurred_at),
      merchant: String(row.merchant),
      itemSummary: String(row.item_summary ?? ''),
      amount: Number(row.amount ?? 0),
      currency: String(row.currency ?? 'CNY'),
      category: SPENDING_CATEGORIES.includes(rawCat) ? rawCat : 'other',
      channel: String(row.channel ?? ''),
      status: SPENDING_ENTRY_STATUSES.includes(rawStatus) ? rawStatus : 'detected',
      evidenceId: row.evidence_id ? String(row.evidence_id) : null,
      evidenceExcerpt: String(row.evidence_excerpt ?? ''),
      source: row.source === 'owner' ? 'owner' : 'inferred',
      ownerNote: String(row.owner_note ?? ''),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
