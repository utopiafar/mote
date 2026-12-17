import type { DatabaseSync } from 'node:sqlite';
import { ingestSourcePrecedence } from './ingest-pipeline.js';
import { deleteItemFts, isV2ExternalContentFts, upsertItemFts } from './unified-storage.js';

export interface DeletionResult {
  readonly deletedItemIds: readonly string[];
  readonly promotedItemIds: readonly string[];
  readonly removedEvidenceLinks: number;
  readonly retiredMemoryIds: readonly string[];
  readonly freedAssetHashes: readonly string[];
}

export interface HardDeleteOptions {
  readonly retireMemories?: boolean;
  readonly gcAssets?: boolean;
}

function runInTx<T>(db: DatabaseSync, fn: () => T): T {
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    if (own) db.exec('COMMIT');
    return out;
  } catch (error) {
    if (own && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

/** Explicit transactional deletion service replacing 100+ implicit SQLite cascade triggers.
 * Handles soft/hard delete, canonical-sibling promotion, unified `evidence_links`
 * cleanup, orphaned memory retirement, and unreferenced asset GC. */
export class DeletionService {
  private readonly now: () => string;
  private readonly externalFts: boolean;

  constructor(private readonly db: DatabaseSync, options: { now?: () => string } = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.externalFts = isV2ExternalContentFts(db);
  }

  private promoteNextCanonical(deletedId: string, ts: string): string | undefined {
    const siblings = this.db.prepare(
      'SELECT id,source_id,source_kind,observed_at FROM items WHERE canonical_item_id=? AND deleted_at IS NULL',
    ).all(deletedId) as Array<{ id: string; source_id: string; source_kind: string; observed_at: string }>;
    if (!siblings.length) return undefined;
    siblings.sort((a, b) => {
      const pa = ingestSourcePrecedence(a.source_kind);
      const pb = ingestSourcePrecedence(b.source_kind);
      if (pa !== pb) return pa - pb;
      if (a.observed_at !== b.observed_at) return a.observed_at < b.observed_at ? -1 : 1;
      if (a.source_id !== b.source_id) return a.source_id < b.source_id ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
    const nextWinner = siblings[0]!;
    this.db.prepare('UPDATE items SET canonical_item_id=NULL,updated_at=? WHERE id=?').run(ts, nextWinner.id);
    for (const rest of siblings.slice(1)) {
      this.db.prepare('UPDATE items SET canonical_item_id=?,updated_at=? WHERE id=?').run(nextWinner.id, ts, rest.id);
    }
    return nextWinner.id;
  }

  softDeleteItem(id: string): { deleted: boolean; promotedItemId?: string } {
    return runInTx(this.db, () => {
      const row = this.db.prepare('SELECT id,canonical_item_id,deleted_at FROM items WHERE id=?').get(id) as
        | { id: string; canonical_item_id: string | null; deleted_at: string | null }
        | undefined;
      if (!row || row.deleted_at !== null) return { deleted: false };
      const ts = this.now();
      this.db.prepare('UPDATE items SET deleted_at=?,canonical_item_id=NULL,updated_at=? WHERE id=?').run(ts, ts, id);
      if (!this.externalFts) deleteItemFts(this.db, id);
      const promotedItemId = row.canonical_item_id === null ? this.promoteNextCanonical(id, ts) : undefined;
      return { deleted: true, ...(promotedItemId ? { promotedItemId } : {}) };
    });
  }

  restoreItem(id: string): boolean {
    return runInTx(this.db, () => {
      const row = this.db.prepare('SELECT id,kind,title,content_text,body_text,deleted_at FROM items WHERE id=?').get(id) as
        | { id: string; kind: string; title: string; content_text: string | null; body_text: string; deleted_at: string | null }
        | undefined;
      if (!row || row.deleted_at === null) return false;
      this.db.prepare('UPDATE items SET deleted_at=NULL,updated_at=? WHERE id=?').run(this.now(), id);
      if (!this.externalFts) upsertItemFts(this.db, row.id, row.kind, row.title, row.content_text || row.body_text || '');
      return true;
    });
  }

  hardDeleteItem(id: string, options: HardDeleteOptions = {}): DeletionResult {
    return this.hardDeleteItems([id], options);
  }

  hardDeleteItems(ids: readonly string[], options: HardDeleteOptions = {}): DeletionResult {
    if (!ids.length) {
      return { deletedItemIds: [], promotedItemIds: [], removedEvidenceLinks: 0, retiredMemoryIds: [], freedAssetHashes: [] };
    }
    return runInTx(this.db, () => {
      const ts = this.now();
      const idSet = new Set(ids);
      const deletedItemIds: string[] = [];
      const promotedItemIds: string[] = [];
      const candidateAssets = new Set<string>();
      const candidateMemoryIds = new Set<string>();
      let removedEvidenceLinks = 0;

      // 1. Collect affected items, assets, and linked memories.
      for (const id of idSet) {
        const row = this.db.prepare('SELECT id,asset_hash FROM items WHERE id=?').get(id) as { id: string; asset_hash: string | null } | undefined;
        if (!row) continue;
        deletedItemIds.push(row.id);
        if (row.asset_hash) candidateAssets.add(row.asset_hash);
        if (hasTable(this.db, 'evidence_links')) {
          const links = this.db.prepare(
            "SELECT owner_id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND target_id=?",
          ).all(id) as Array<{ owner_id: string }>;
          for (const l of links) candidateMemoryIds.add(l.owner_id);
        }
      }

      if (!deletedItemIds.length) {
        return { deletedItemIds: [], promotedItemIds: [], removedEvidenceLinks: 0, retiredMemoryIds: [], freedAssetHashes: [] };
      }

      // 2. Mark items being removed so sibling promotion never picks another doomed item.
      for (const id of deletedItemIds) {
        this.db.prepare('UPDATE items SET deleted_at=?,canonical_item_id=NULL WHERE id=?').run(ts, id);
      }
      for (const id of deletedItemIds) {
        const promoted = this.promoteNextCanonical(id, ts);
        if (promoted && !idSet.has(promoted)) promotedItemIds.push(promoted);
      }

      // 3. Remove derived outputs, chunks, evidence_links, FTS entries, and the items themselves.
      const hasOutputs = hasTable(this.db, 'item_outputs');
      const hasChunks = hasTable(this.db, 'item_chunks');
      const hasLinks = hasTable(this.db, 'evidence_links');
      for (const id of deletedItemIds) {
        if (hasOutputs) this.db.prepare('DELETE FROM item_outputs WHERE item_id=?').run(id);
        if (hasChunks) this.db.prepare('DELETE FROM item_chunks WHERE item_id=?').run(id);
        if (hasLinks) {
          const r1 = this.db.prepare("DELETE FROM evidence_links WHERE (owner_type IN ('item','capture') AND owner_id=?) OR (target_type IN ('item','capture') AND target_id=?)").run(id, id);
          removedEvidenceLinks += Number(r1.changes ?? 0);
        }
        if (!this.externalFts) deleteItemFts(this.db, id);
        this.db.prepare('DELETE FROM items WHERE id=?').run(id);
      }

      // 4. Optionally retire memories whose last remaining item evidence was deleted.
      const retiredMemoryIds: string[] = [];
      if (options.retireMemories && candidateMemoryIds.size > 0 && hasTable(this.db, 'memories') && hasLinks) {
        const memCols = new Set((this.db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map(c => c.name));
        const hasStatus = memCols.has('status');
        for (const memId of candidateMemoryIds) {
          const remaining = this.db.prepare(
            "SELECT 1 FROM evidence_links WHERE owner_type='memory' AND owner_id=? AND target_type IN ('item','capture') LIMIT 1",
          ).get(memId);
          if (!remaining) {
            if (hasStatus) {
              const res = this.db.prepare("UPDATE memories SET status='retired',updated_at=? WHERE id=? AND status!='retired'").run(ts, memId);
              if (Number(res.changes ?? 0) > 0) retiredMemoryIds.push(memId);
            } else {
              const res = this.db.prepare('DELETE FROM memories WHERE id=?').run(memId);
              if (Number(res.changes ?? 0) > 0) retiredMemoryIds.push(memId);
            }
          }
        }
      }

      // 5. Optionally GC unreferenced assets.
      const freedAssetHashes: string[] = [];
      if (options.gcAssets && candidateAssets.size > 0 && hasTable(this.db, 'assets')) {
        for (const assetHash of candidateAssets) {
          const inUse = this.db.prepare('SELECT 1 FROM items WHERE asset_hash=? LIMIT 1').get(assetHash);
          if (!inUse) {
            const res = this.db.prepare('DELETE FROM assets WHERE hash=?').run(assetHash);
            if (Number(res.changes ?? 0) > 0) freedAssetHashes.push(assetHash);
          }
        }
      }

      return { deletedItemIds, promotedItemIds, removedEvidenceLinks, retiredMemoryIds, freedAssetHashes };
    });
  }

  hardDeleteSource(sourceId: string, options: HardDeleteOptions = {}): DeletionResult {
    return runInTx(this.db, () => {
      const rows = this.db.prepare('SELECT id FROM items WHERE source_id=?').all(sourceId) as Array<{ id: string }>;
      const result = this.hardDeleteItems(rows.map(r => r.id), options);
      if (hasTable(this.db, 'sources')) {
        this.db.prepare('DELETE FROM sources WHERE id=?').run(sourceId);
      }
      return result;
    });
  }

  gcOrphanAssets(): string[] {
    if (!hasTable(this.db, 'assets')) return [];
    return runInTx(this.db, () => {
      const orphans = this.db.prepare(
        'SELECT a.hash FROM assets a LEFT JOIN items i ON i.asset_hash=a.hash WHERE i.id IS NULL',
      ).all() as Array<{ hash: string }>;
      for (const o of orphans) this.db.prepare('DELETE FROM assets WHERE hash=?').run(o.hash);
      return orphans.map(o => o.hash);
    });
  }
}
