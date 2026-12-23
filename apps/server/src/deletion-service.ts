import type { DatabaseSync } from 'node:sqlite';
import { ingestSourcePrecedence } from './ingest-pipeline.js';
import { deleteItemFts, deleteMaterialsRows, isV2ExternalContentFts, upsertItemFts } from './unified-storage.js';
import type { InvalidationCoordinator } from './invalidation-coordinator.js';
import {
  EVIDENCE_LINK_OWNER,
  EVIDENCE_LINK_ROLE,
  EVIDENCE_LINK_TARGET,
  deleteEvidenceLinksByOwner,
  deleteEvidenceLinksByTarget,
  hasEvidenceLinksTable,
} from './evidence-links.js';
import {
  invalidateAssistantCardEvidenceDb,
  retireReminderCardsForEvidence,
} from './assistant-card-storage.js';
import { invalidateAssistantCommitmentEvidenceDb } from './assistant-commitment-storage.js';
import {
  retireOwnerQuestionsForEvidence,
  retireOwnerQuestionsForMaterials,
} from './owner-questions-schema.js';
import {
  invalidateTaskEvidenceDb,
  reconcileRetiredTaskRecords,
} from './task-evidence.js';
import {
  cleanupMemoryDeletionDependencies,
  deleteSourceConnectionInTransaction,
  finishCaptureDeletion,
  finishMaterialsDeletion,
  onCodingItemsDeleted,
  onMaterialHeadUpdated,
  onMemoriesDeleted,
  onMaterialsDeleted,
  onSourceHeadMarkedDeleted,
  prepareCaptureDeletion,
  retireBrowsingFootprints,
} from './retirement-hooks.js';
import { ASSISTANT_REVISION, IDEAS_BASE_REVISION, LIBRARY_REVISION, MEMORY_RESULTS_REVISION, bumpProjectionRevision } from './projection-revisions.js';
import { recordConversationLifecycleEvent } from './memory-lifecycle-events.js';

export interface DeletionResult {
  readonly deletedItemIds: readonly string[];
  readonly promotedItemIds: readonly string[];
  readonly removedEvidenceLinks: number;
  readonly retiredMemoryIds: readonly string[];
  readonly freedAssetHashes: readonly string[];
}

export interface ReleaseAssetResult {
  readonly releasedItemIds: readonly string[];
  readonly releasedCaptureIds: readonly string[];
  readonly freedAssetHashes: readonly string[];
}

export interface NormalDeleteResult {
  readonly hiddenItemIds: readonly string[];
  readonly hiddenCaptureIds: readonly string[];
  readonly promotedItemIds: readonly string[];
  readonly retiredTaskIds: readonly string[];
  readonly retiredQuestionIds: readonly string[];
  readonly retiredCardIds: readonly string[];
  readonly preservedMemoryIds: readonly string[];
}

export interface PrivacyForgetResult extends DeletionResult {
  readonly forgottenCaptureIds: readonly string[];
  readonly forgottenMaterialIds: readonly string[];
  readonly forgottenSourceIds: readonly string[];
  readonly retiredCardIds: readonly string[];
  readonly retiredCommitmentEventIds: readonly string[];
  readonly retiredTaskIds: readonly string[];
  readonly retiredQuestionIds: readonly string[];
  readonly removedExports: number;
}

export interface HardDeleteOptions {
  readonly retireMemories?: boolean;
  readonly gcAssets?: boolean;
}

export interface DeletionServiceOptions {
  readonly now?: () => string;
  readonly invalidation?: InvalidationCoordinator;
  readonly beforeHide?: (evidenceIds: readonly string[]) => void;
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

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  if (!hasTable(db, table)) return false;
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === column);
}

function isAssetStillReferenced(db: DatabaseSync, assetHash: string): boolean {
  if (hasColumn(db, 'items', 'asset_hash') && db.prepare('SELECT 1 FROM items WHERE asset_hash=? LIMIT 1').get(assetHash)) return true;
  if (hasTable(db, 'file_control_state')) {
    if (db.prepare("SELECT 1 FROM file_control_state WHERE kind IN ('file_version','file_snapshot_input') AND content_text=? LIMIT 1").get(assetHash)) return true;
    if (db.prepare("SELECT 1 FROM file_control_state WHERE kind='file_asset' AND json_extract(metadata_json,'$.objectHash')=? LIMIT 1").get(assetHash)) return true;
    if (db.prepare("SELECT 1 FROM file_control_state WHERE kind='asset_pin' AND item_id=? AND CAST(revision AS INTEGER)>? LIMIT 1").get(assetHash, Date.now())) return true;
  }
  if (hasTable(db, 'item_outputs') && db.prepare("SELECT 1 FROM item_outputs WHERE kind='file_snapshot_text' AND content_text=? LIMIT 1").get(assetHash)) return true;
  if (hasTable(db, 'material_state') && db.prepare("SELECT 1 FROM material_state WHERE kind IN ('material_block','material_block_version') AND json_extract(metadata_json,'$.asset_hash')=? LIMIT 1").get(assetHash)) return true;
  return false;
}

function gcUnreferencedAssets(db: DatabaseSync, candidates: Iterable<string>): string[] {
  if (!hasTable(db, 'assets')) return [];
  const freed: string[] = [];
  for (const hash of new Set(candidates)) {
    if (!hash || isAssetStillReferenced(db, hash)) continue;
    const res = db.prepare('DELETE FROM assets WHERE hash=?').run(hash);
    if (Number(res.changes ?? 0) > 0) freed.push(hash);
  }
  return freed;
}

/** Explicit transactional deletion service implementing the 3-tier retirement contract
 * without implicit SQLite cascade triggers:
 *  1. `releaseOriginalAsset`: drops binary blob references while keeping text, outputs, memories, and dialogue.
 *  2. `normalDelete`: hides material from library/search and cancels in-flight tasks, open owner questions,
 *     and active reminders, while preserving generated memories and past conversation prose.
 *  3. `privacyForget`: synchronously hard-erases originals, derived outputs, `evidence_links`, linked
 *     memories, cards, commitments, task records, owner questions, and export registrations in one tx. */
export class DeletionService {
  private readonly now: () => string;
  private readonly externalFts: boolean;
  private readonly invalidation?: InvalidationCoordinator;
  private readonly beforeHide?: DeletionServiceOptions['beforeHide'];

  constructor(private readonly db: DatabaseSync, options: DeletionServiceOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.externalFts = isV2ExternalContentFts(db);
    this.invalidation = options.invalidation;
    this.beforeHide = options.beforeHide;
  }

  private promoteNextCanonical(deletedId: string, ts: string): string | undefined {
    if (!hasColumn(this.db, 'items', 'canonical_item_id')) return undefined;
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

  private hideItemRow(id: string, ts: string): { deleted: boolean; promotedItemId?: string } {
    if (!hasTable(this.db, 'items')) return { deleted: false };
    const hasCanonical = hasColumn(this.db, 'items', 'canonical_item_id');
    const row = this.db.prepare(
      hasCanonical ? 'SELECT id,canonical_item_id,deleted_at FROM items WHERE id=?' : 'SELECT id,NULL AS canonical_item_id,deleted_at FROM items WHERE id=?',
    ).get(id) as { id: string; canonical_item_id: string | null; deleted_at: string | null } | undefined;
    if (!row || row.deleted_at !== null) return { deleted: false };
    if (hasCanonical) {
      this.db.prepare('UPDATE items SET deleted_at=?,canonical_item_id=NULL,updated_at=? WHERE id=?').run(ts, ts, id);
    } else {
      this.db.prepare('UPDATE items SET deleted_at=?,updated_at=? WHERE id=?').run(ts, ts, id);
    }
    if (!this.externalFts && hasTable(this.db, 'items_fts_keys')) deleteItemFts(this.db, id);
    const promotedItemId = row.canonical_item_id === null ? this.promoteNextCanonical(id, ts) : undefined;
    return { deleted: true, ...(promotedItemId ? { promotedItemId } : {}) };
  }

  /** Tier 1 — Release original binary asset only. Preserves extracted text/transcripts,
   * `item_outputs`, `item_chunks`, `evidence_links`,
   * `memories`, and past conversations. */
  releaseOriginalAsset(
    target: { itemIds?: readonly string[]; captureIds?: readonly string[] },
    options: { gcAssets?: boolean } = {},
  ): ReleaseAssetResult {
    const own = !this.db.isTransaction;
    const result = runInTx(this.db, () => {
      const ts = this.now();
      const candidateAssets = new Set<string>();
      const releasedItemIds: string[] = [];
      const releasedCaptureIds: string[] = [];

      const hasItemsAsset = hasColumn(this.db, 'items', 'asset_hash');
      if (target.itemIds?.length && hasItemsAsset) {
        for (const id of new Set(target.itemIds)) {
          const row = this.db.prepare('SELECT id,asset_hash FROM items WHERE id=? AND asset_hash IS NOT NULL').get(id) as { id: string; asset_hash: string } | undefined;
          if (!row) continue;
          candidateAssets.add(row.asset_hash);
          this.db.prepare('UPDATE items SET asset_hash=NULL,updated_at=? WHERE id=?').run(ts, id);
          releasedItemIds.push(id);
        }
      }
      if (target.captureIds?.length) {
        const hasFiles = hasTable(this.db, 'file_control_state');
        for (const id of new Set(target.captureIds)) {
          let touched = releasedItemIds.includes(id);
          if (!touched && hasItemsAsset) {
            const row = this.db.prepare('SELECT asset_hash FROM items WHERE id=? AND asset_hash IS NOT NULL').get(id) as { asset_hash: string } | undefined;
            if (row) {
              candidateAssets.add(row.asset_hash);
              this.db.prepare('UPDATE items SET asset_hash=NULL,updated_at=? WHERE id=?').run(ts, id);
              touched = true;
            }
          }
          if (hasFiles) {
            const row = this.db.prepare("SELECT content_text AS object_hash FROM file_control_state WHERE id=? AND kind='file_version' AND content_text!=''").get(`fv:${id}`) as { object_hash: string } | undefined;
            if (row) {
              candidateAssets.add(row.object_hash);
              this.db.prepare("UPDATE file_control_state SET content_text='',metadata_json=json_set(metadata_json,'$.object_hash',null),updated_at=? WHERE id=? AND kind='file_version'").run(ts, `fv:${id}`);
              touched = true;
            }
          }
          if (touched) releasedCaptureIds.push(id);
        }
      }

      const freedAssetHashes = options.gcAssets !== false ? gcUnreferencedAssets(this.db, candidateAssets) : [];
      if (releasedItemIds.length || releasedCaptureIds.length) {
        bumpProjectionRevision(this.db, LIBRARY_REVISION);
      }
      return { releasedItemIds, releasedCaptureIds, freedAssetHashes };
    });

    if (own && this.invalidation && (result.releasedItemIds.length || result.releasedCaptureIds.length)) {
      this.invalidation.bumpProjection(LIBRARY_REVISION);
      for (const captureId of result.releasedCaptureIds) {
        this.invalidation.onItemUpdated({ captureId, cause: 'derived' });
      }
    }
    return result;
  }

  /** Tier 2 — Normal delete. Hides items/captures from library/search and cancels
   * in-flight unfinished tasks, open/deferred owner questions, and open reminder
   * cards, while preserving historical generated memories and past conversation
   * prose (references degrade gracefully to unavailable/deleted original). */
  normalDelete(
    target: { itemIds?: readonly string[]; captureIds?: readonly string[]; materialIds?: readonly string[] },
    options: { retireReminders?: boolean; sourceId?: string } = {},
  ): NormalDeleteResult {
    const own = !this.db.isTransaction;
    const result = runInTx(this.db, () => {
      const ts = this.now();
      const hiddenItemIds: string[] = [];
      const hiddenCaptureIds: string[] = [];
      const promotedItemIds: string[] = [];
      const itemIdSet = new Set(target.itemIds ?? []);
      const captureIdSet = new Set(target.captureIds ?? []);
      const materialIdSet = new Set(target.materialIds ?? []);

      const allTargetIds = new Set<string>([...itemIdSet, ...captureIdSet]);
      // Resolve dependents while the originals and their canonical identities
      // are still readable. A later rebuild must never reopen an old pinned ref.
      const active = allTargetIds.size && hasTable(this.db, 'items') ? this.db.prepare(
        'SELECT id FROM items WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))',
      ).all(JSON.stringify([...allTargetIds])).map(row => String(row.id)) : [];
      const allEvidenceIds = new Set(active);
      if (active.length && hasTable(this.db, 'item_chunks')) {
        for (const row of this.db.prepare('SELECT id FROM item_chunks WHERE item_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(active))) {
          allEvidenceIds.add(String(row.id));
        }
      }
      if (active.length && hasEvidenceLinksTable(this.db) && hasTable(this.db, 'material_state')) {
        const affected = this.db.prepare(`SELECT h.item_id,h.revision,MAX(CAST(json_extract(r.metadata_json,'$.sequence') AS INTEGER)) AS last_sequence,
            CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER) AS head_sequence
          FROM evidence_links m JOIN material_state h ON h.id='mh:'||json_extract(m.metadata_json,'$.material_id')
          JOIN material_state r ON r.id='mr:'||h.item_id||'@'||json_extract(m.metadata_json,'$.revision') AND r.kind='material_revision'
          WHERE m.owner_type='material_rev' AND m.target_type='capture'
            AND m.target_id IN (SELECT 'capture:'||value FROM json_each(?))
            AND h.kind='material_head' AND h.current=1 GROUP BY h.item_id`).all(JSON.stringify(active));
        for (const row of affected) {
          if (row.last_sequence === row.head_sequence) materialIdSet.add(String(row.item_id));
          else this.db.prepare(`UPDATE material_state SET metadata_json=json_set(metadata_json,'$.min_visible_sequence',
            max(coalesce(json_extract(metadata_json,'$.min_visible_sequence'),1),?)) WHERE id=?`).run(Number(row.last_sequence)+1,`mh:${row.item_id}`);
        }
      }
      if (materialIdSet.size && hasTable(this.db, 'material_state')) {
        for (const row of this.db.prepare("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...materialIdSet]))) {
          allEvidenceIds.add(String(row.id));
        }
      }
      if (allEvidenceIds.size) this.beforeHide?.([...allEvidenceIds]);

      // 1. Soft-delete all targeted items/captures in single-track `items` and promote canonical siblings.
      const hiddenSet = new Set<string>();
      for (const id of allTargetIds) {
        const res = this.hideItemRow(id, ts);
        if (res.deleted) {
          hiddenSet.add(id);
          if (itemIdSet.has(id) || !captureIdSet.has(id)) hiddenItemIds.push(id);
          if (res.promotedItemId && !allTargetIds.has(res.promotedItemId)) {
            promotedItemIds.push(res.promotedItemId);
          }
        }
      }

      // 2. Mark source heads deleted without removing retained memories.
      if (hiddenSet.size) {
        retireBrowsingFootprints(this.db, [...hiddenSet]);
        const hasSyncState = hasTable(this.db, 'connector_sync_state');
        const hasChanges = hasTable(this.db, 'changes') && hasColumn(this.db, 'changes', 'operation');
        const insChange = hasChanges ? this.db.prepare("INSERT INTO changes(id,operation,changed_at) VALUES(?,'delete',?)") : undefined;
        for (const id of hiddenSet) {
          if (captureIdSet.has(id)) hiddenCaptureIds.push(id);
          if (hasSyncState) {
            this.db.prepare("UPDATE connector_sync_state SET current=0 WHERE kind='source_head' AND content_text=?").run(id);
            onSourceHeadMarkedDeleted(this.db, [id]);
          }
          if (!this.externalFts && hasTable(this.db, 'items_fts_keys')) {
            deleteItemFts(this.db, id, 'capture');
          }
          insChange?.run(id, ts);
        }
      }

      if (materialIdSet.size && hasTable(this.db, 'material_state')) {
        for (const id of materialIdSet) {
          const head = this.db.prepare("SELECT item_id AS id,content_text AS source_id,CAST(json_extract(metadata_json,'$.sequence') AS INTEGER) AS sequence,revision,CAST(COALESCE(json_extract(metadata_json,'$.min_visible_sequence'),1) AS INTEGER) AS min_visible_sequence FROM material_state WHERE id=? AND kind='material_head' AND current=1").get(`mh:${id}`) as { id: string; source_id: string; sequence: number; revision: string; min_visible_sequence: number } | undefined;
          if (!head) continue;
          // Implicitly affected heads can be rebuilt from surviving members.
          const retired = Number(target.materialIds?.includes(id) === true);
          const floor = Math.max(head.sequence + 1, head.min_visible_sequence);
          this.db.prepare("UPDATE material_state SET current=?,metadata_json=json_set(metadata_json,'$.min_visible_sequence',?),updated_at=? WHERE id=? AND kind='material_head'").run(1-retired, floor, ts, `mh:${id}`);
          this.db.prepare("DELETE FROM material_state WHERE id=? AND kind='material_searchable'").run(`mat_srch:${id}`);
          onMaterialHeadUpdated(this.db, id, head.source_id, head.sequence, head.revision, retired, floor);
          if (!this.externalFts && hasTable(this.db, 'items_fts_keys')) deleteItemFts(this.db, id, 'material');
        }
      }

      const evidenceList = [...allEvidenceIds];
      // Record preserved memories (never delete or retire them in Tier 2!).
      let preservedMemoryIds: string[] = [];
      if (evidenceList.length && hasTable(this.db, 'memories') && hasEvidenceLinksTable(this.db)) {
        preservedMemoryIds = this.db.prepare(
          `SELECT DISTINCT owner_id FROM evidence_links
           WHERE owner_type=? AND target_type IN ('item','capture') AND role=?
             AND target_id IN (SELECT value FROM json_each(?))`,
        ).all(EVIDENCE_LINK_OWNER.memory, EVIDENCE_LINK_ROLE.evidence, JSON.stringify(evidenceList)).map(r => String(r.owner_id));
      }

      // Cancel/supersede ONLY in-flight unfinished tasks (preserve succeeded tasks).
      const retiredTaskRows = invalidateTaskEvidenceDb(this.db, evidenceList, 'retired');
      const retiredTaskIds = retiredTaskRows.map(r => r.id);

      // Supersede pending (open/deferred) owner questions only.
      const retiredQuestionIds = retireOwnerQuestionsForEvidence(this.db, evidenceList, true);
      if (materialIdSet.size) {
        const matQs = retireOwnerQuestionsForMaterials(this.db, [...materialIdSet]);
        retiredQuestionIds.push(...matQs);
      }

      // Retire only open real-time reminder / question cards; keep historical cards intact.
      const retiredCardIds = options.retireReminders !== false
        ? retireReminderCardsForEvidence(this.db, evidenceList)
        : [];

      // Mark `evidenceUnavailable: true` on referencing conversation turns while preserving prose.
      if (evidenceList.length && hasTable(this.db, 'conversation_turns')) {
        const encoded = JSON.stringify(evidenceList);
        const cond = `coalesce(json_extract(conversation_turns.json,'$.evidenceDeleted'),0)!=1 AND json_extract(conversation_turns.json,'$.result') IS NOT NULL
          AND EXISTS(SELECT 1 FROM json_each(conversation_turns.json,'$.result.evidenceDependencies.ids') d JOIN json_each(?) removed ON removed.value=d.value)`;
        const convIds = this.db.prepare(`SELECT DISTINCT conversation_id FROM conversation_turns WHERE ${cond}`).all(encoded).map(r => String(r.conversation_id));
        if (convIds.length) {
          this.db.prepare(
            `UPDATE conversation_turns SET json=json_set(json,'$.evidenceStale',json('true'),'$.evidenceUnavailable',json('true')) WHERE ${cond}`,
          ).run(encoded);
          for (const cid of convIds) {
            this.db.prepare("UPDATE conversations SET json=json_set(json,'$.revision',coalesce(json_extract(json,'$.revision'),0)+1) WHERE id=?").run(cid);
            recordConversationLifecycleEvent(this.db, cid, ts);
          }
        }
      }

      if (hiddenItemIds.length || hiddenCaptureIds.length || materialIdSet.size) {
        bumpProjectionRevision(this.db, IDEAS_BASE_REVISION, LIBRARY_REVISION, ASSISTANT_REVISION);
        if (preservedMemoryIds.length) bumpProjectionRevision(this.db, MEMORY_RESULTS_REVISION);
      }

      return {
        hiddenItemIds,
        hiddenCaptureIds,
        promotedItemIds,
        retiredTaskIds,
        retiredQuestionIds: [...new Set(retiredQuestionIds)],
        retiredCardIds,
        preservedMemoryIds,
      };
    });

    if (own && this.invalidation && (result.hiddenItemIds.length || result.hiddenCaptureIds.length || target.materialIds?.length)) {
      this.invalidation.onItemsDeleted({
        captureIds: [...result.hiddenItemIds, ...result.hiddenCaptureIds],
        materialIds: target.materialIds,
        sourceId: options.sourceId,
      });
    }
    return result;
  }

  /** Tier 3 — Privacy Forget. Synchronously hard-erases originals, derived outputs,
   * `evidence_links`, linked memories, assistant cards, commitments, task records,
   * owner questions, and export registrations inside a single explicit transaction. */
  privacyForget(
    target: {
      itemIds?: readonly string[];
      captureIds?: readonly string[];
      materialIds?: readonly string[];
      sourceIds?: readonly string[];
    },
    options: { gcAssets?: boolean } = {},
  ): PrivacyForgetResult {
    const own = !this.db.isTransaction;
    const result = runInTx(this.db, () => {
      const ts = this.now();
      const itemIdSet = new Set(target.itemIds ?? []);
      const captureIdSet = new Set(target.captureIds ?? []);
      const materialIdSet = new Set(target.materialIds ?? []);
      const sourceIdSet = new Set(target.sourceIds ?? []);

      // Expand source IDs into their owned items and materials.
      if (sourceIdSet.size) {
        const srcJson = JSON.stringify([...sourceIdSet]);
        if (hasTable(this.db, 'items')) {
          const hasSourceCol = hasColumn(this.db, 'items', 'source_id');
          const hasPayloadCol = hasColumn(this.db, 'items', 'payload_json');
          if (hasSourceCol) {
            for (const r of this.db.prepare('SELECT id FROM items WHERE source_id IN (SELECT value FROM json_each(?))').all(srcJson) as Array<{ id: string }>) {
              itemIdSet.add(r.id);
            }
          }
          if (hasPayloadCol) {
            for (const r of this.db.prepare("SELECT id FROM items WHERE source_id IN (SELECT value FROM json_each(?))").all(srcJson) as Array<{ id: string }>) {
              captureIdSet.add(r.id);
            }
          }
        }
        if (hasTable(this.db, 'connector_sync_state')) {
          for (const r of this.db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version' AND item_id IN (SELECT value FROM json_each(?))").all(srcJson) as Array<{ capture_id: string }>) {
            captureIdSet.add(r.capture_id);
          }
        }
        if (hasTable(this.db, 'material_state')) {
          for (const r of this.db.prepare("SELECT item_id AS id FROM material_state WHERE kind='material_head' AND content_text IN (SELECT value FROM json_each(?))").all(srcJson) as Array<{ id: string }>) {
            materialIdSet.add(r.id);
          }
        }
      }

      // Single-track: `captureIdSet` and `itemIdSet` live in the same `items` table.
      const combinedItemIds = new Set<string>([...itemIdSet, ...captureIdSet]);
      const candidateAssets = new Set<string>();
      const existingAllIds: string[] = [];
      const deletedItemIds: string[] = [];
      const existingCaptureIds: string[] = [];
      const promotedItemIds: string[] = [];
      if (combinedItemIds.size && hasTable(this.db, 'items')) {
        const hasAssetCol = hasColumn(this.db, 'items', 'asset_hash');
        for (const id of combinedItemIds) {
          const row = this.db.prepare(hasAssetCol ? 'SELECT id,asset_hash FROM items WHERE id=?' : 'SELECT id,NULL AS asset_hash FROM items WHERE id=?').get(id) as { id: string; asset_hash: string | null } | undefined;
          if (!row) continue;
          existingAllIds.push(row.id);
          if (itemIdSet.has(row.id)) deletedItemIds.push(row.id);
          if (captureIdSet.has(row.id)) existingCaptureIds.push(row.id);
          if (row.asset_hash) candidateAssets.add(row.asset_hash);
        }
        if (existingAllIds.length) {
          const hasCanonical = hasColumn(this.db, 'items', 'canonical_item_id');
          for (const id of existingAllIds) {
            if (hasCanonical) this.db.prepare('UPDATE items SET deleted_at=?,canonical_item_id=NULL WHERE id=?').run(ts, id);
            else this.db.prepare('UPDATE items SET deleted_at=? WHERE id=?').run(ts, id);
          }
          for (const id of existingAllIds) {
            const promoted = this.promoteNextCanonical(id, ts);
            if (promoted && !combinedItemIds.has(promoted)) promotedItemIds.push(promoted);
          }
          if (hasTable(this.db, 'file_control_state')) {
            for (const r of this.db.prepare("SELECT content_text AS object_hash FROM file_control_state WHERE kind='file_version' AND content_text!='' AND item_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(existingAllIds)) as Array<{ object_hash: string }>) {
              candidateAssets.add(r.object_hash);
            }
          }
        }
      }

      // Expand evidence IDs (items + item_chunks + material anchors).
      const evidenceIds = new Set<string>([...combinedItemIds]);
      if (existingAllIds.length && hasTable(this.db, 'item_chunks')) {
        for (const r of this.db.prepare('SELECT id FROM item_chunks WHERE item_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(existingAllIds)) as Array<{ id: string }>) {
          evidenceIds.add(r.id);
        }
      }
      if (existingAllIds.length && hasEvidenceLinksTable(this.db)) {
        for (const r of this.db.prepare("SELECT DISTINCT json_extract(metadata_json,'$.material_id') AS material_id FROM evidence_links WHERE +owner_type='material_rev' AND target_type='capture' AND target_id IN (SELECT 'capture:'||value FROM json_each(?))").all(JSON.stringify(existingAllIds)) as Array<{ material_id: string }>) {
          materialIdSet.add(r.material_id);
        }
      }
      if (materialIdSet.size && hasTable(this.db, 'material_state')) {
        for (const r of this.db.prepare("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...materialIdSet])) as Array<{ id: string }>) {
          evidenceIds.add(r.id);
        }
      }
      const evidenceList = [...evidenceIds];
      const evidenceJson = JSON.stringify(evidenceList);
      const hasLinks = hasEvidenceLinksTable(this.db);
      const linksBefore = hasLinks ? Number((this.db.prepare('SELECT count(*) AS n FROM evidence_links').get() as { n: number }).n) : 0;

      // 1. Hard-erase linked memories (including releasedOriginal fingerprints).
      const retiredMemoryIds: string[] = [];
      if (evidenceList.length && hasTable(this.db, 'memories') && hasLinks) {
        const memIds = this.db.prepare(
          `SELECT DISTINCT owner_id FROM evidence_links
           WHERE owner_type=? AND target_type IN ('item','capture') AND role=?
             AND target_id IN (SELECT value FROM json_each(?))`,
        ).all(EVIDENCE_LINK_OWNER.memory, EVIDENCE_LINK_ROLE.evidence, evidenceJson).map(r => String(r.owner_id));
        if (memIds.length) {
          const deleted = this.db.prepare(
            'DELETE FROM memories WHERE id IN (SELECT value FROM json_each(?)) RETURNING id',
          ).all(JSON.stringify(memIds)).map(r => String(r.id));
          retiredMemoryIds.push(...deleted);
          if (deleted.length) onMemoriesDeleted(this.db, deleted);
        }
      }
      // Clear releasedOriginal receipts and record deletion in provider revocation outbox.
      if (evidenceList.length && hasTable(this.db, 'memory_provider_evidence_revocations')) {
        this.db.prepare(
          `UPDATE memory_provider_evidence_revocations
           SET json=json_remove(json_set(json,'$.deleted',json('true')),'$.releasedOriginal'),state='submitted'
           WHERE id IN (SELECT value FROM json_each(?))`,
        ).run(evidenceJson);
      }

      // 2. Retire/erase assistant cards (v1 versioned ledger or pure v2 table).
      const retiredCardIds = invalidateAssistantCardEvidenceDb(this.db, evidenceList, true);
      if (evidenceList.length && hasLinks && hasTable(this.db, 'assistant_cards') && !hasTable(this.db, 'assistant_card_versions')) {
        const v2Cards = this.db.prepare(
          "SELECT DISTINCT owner_id FROM evidence_links WHERE owner_type='assistant_card' AND target_type IN ('item','capture') AND target_id IN (SELECT value FROM json_each(?))",
        ).all(evidenceJson).map(r => String(r.owner_id));
        if (v2Cards.length) {
          const del = this.db.prepare('DELETE FROM assistant_cards WHERE id IN (SELECT value FROM json_each(?)) RETURNING id').all(JSON.stringify(v2Cards)).map(r => String(r.id));
          retiredCardIds.push(...del);
          deleteEvidenceLinksByOwner(this.db, EVIDENCE_LINK_OWNER.assistantCard, del);
        }
      }

      // 3. Retire/erase assistant commitments (v1 event ledger or pure v2 table).
      const retiredCommitmentEventIds = invalidateAssistantCommitmentEvidenceDb(this.db, evidenceList, true);
      if (evidenceList.length && hasLinks && hasTable(this.db, 'assistant_commitments') && !hasTable(this.db, 'assistant_commitment_events')) {
        const v2Comms = this.db.prepare(
          "SELECT DISTINCT owner_id FROM evidence_links WHERE owner_type IN ('assistant_commitment','assistant_commitment_event') AND target_type IN ('item','capture') AND target_id IN (SELECT value FROM json_each(?))",
        ).all(evidenceJson).map(r => String(r.owner_id));
        if (v2Comms.length) {
          const del = this.db.prepare('DELETE FROM assistant_commitments WHERE id IN (SELECT value FROM json_each(?)) RETURNING id').all(JSON.stringify(v2Comms)).map(r => String(r.id));
          retiredCommitmentEventIds.push(...del);
          deleteEvidenceLinksByOwner(this.db, EVIDENCE_LINK_OWNER.assistantCommitmentEvent, del);
          deleteEvidenceLinksByOwner(this.db, 'assistant_commitment', del);
        }
      }

      // 4. Retire/erase task records.
      const retiredTaskRows = invalidateTaskEvidenceDb(this.db, evidenceList, true);
      const retiredTaskIds = retiredTaskRows.map(r => r.id);

      // 5. Retire/erase owner questions (and remove their evidence_links).
      const retiredQuestionIds = retireOwnerQuestionsForEvidence(this.db, evidenceList, false, { removeLinks: true });
      if (materialIdSet.size) {
        retiredQuestionIds.push(...retireOwnerQuestionsForMaterials(this.db, [...materialIdSet], { removeLinks: true }));
      }

      // 6. Clean up memory deletion rules.
      cleanupMemoryDeletionDependencies(this.db, evidenceList);

      // 7. Wipe referencing conversation turn answers & insights & working memory.
      if (evidenceList.length) {
        if (hasTable(this.db, 'conversation_turns')) {
          const cond = `coalesce(json_extract(conversation_turns.json,'$.evidenceDeleted'),0)!=1 AND json_extract(conversation_turns.json,'$.result') IS NOT NULL
            AND EXISTS(SELECT 1 FROM json_each(conversation_turns.json,'$.result.evidenceDependencies.ids') d JOIN json_each(?) removed ON removed.value=d.value)`;
          const convIds = this.db.prepare(`SELECT DISTINCT conversation_id FROM conversation_turns WHERE ${cond}`).all(evidenceJson).map(r => String(r.conversation_id));
          if (convIds.length) {
            this.db.prepare(
              `UPDATE conversation_turns SET json=json_set(json_remove(json,'$.evidenceStale','$.evidenceUnavailable','$.historyEvidenceDependencies'),'$.evidenceDeleted',json('true'),'$.result',json_object('answer','原始资料已删除或到期，这条历史回答已清除。你可以继续提问，重新检索现有资料。','citations',json('[]'),'trace',json('[]'),'runId',coalesce(json_extract(json,'$.result.runId'),''))) WHERE ${cond}`,
            ).run(evidenceJson);
            for (const cid of convIds) {
              this.db.prepare("UPDATE conversations SET json=json_set(json,'$.revision',coalesce(json_extract(json,'$.revision'),0)+1) WHERE id=?").run(cid);
              recordConversationLifecycleEvent(this.db, cid, ts);
            }
          }
        }
        if (hasTable(this.db, 'conversation_retired_roots')) {
          this.db.prepare('DELETE FROM conversation_retired_roots WHERE id IN (SELECT value FROM json_each(?))').run(evidenceJson);
        }
        if (hasTable(this.db, 'insights')) {
          this.db.prepare(
            `DELETE FROM insights WHERE
              EXISTS(SELECT 1 FROM json_each(insights.json,'$.citations') c WHERE json_extract(c.value,'$.id') IN (SELECT value FROM json_each(?1)))
              OR EXISTS(SELECT 1 FROM json_each(insights.json,'$.evidenceDependencies.ids') d WHERE d.value IN (SELECT value FROM json_each(?1)))
              OR EXISTS(SELECT 1 FROM json_each(insights.json,'$.originalEvidenceDependencies.ids') d WHERE d.value IN (SELECT value FROM json_each(?1)))`,
          ).run(evidenceJson);
        }
      }

      // 8. Remove export registrations (and derived artifacts/outputs/chunks).
      let removedExports = 0;
      const exportTargets = [...new Set([...itemIdSet, ...captureIdSet, ...materialIdSet, ...sourceIdSet])];
      if (exportTargets.length && hasTable(this.db, 'outbound_exports')) {
        removedExports = Number(
          this.db.prepare("DELETE FROM outbound_exports WHERE kind='outbound_export_item' AND item_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(exportTargets)).changes ?? 0,
        );
      }

      // 9. Delete single-track `items` rows (and all dependent outputs, chunks, FTS, hooks, materials).
      const forgottenCaptureIds: string[] = [];
      if (existingAllIds.length) {
        const hasOutputs = hasTable(this.db, 'item_outputs');
        const hasChunks = hasTable(this.db, 'item_chunks');
        const hasExternalId = hasColumn(this.db, 'items', 'external_id');
        const prepared = prepareCaptureDeletion(this.db, existingAllIds, {
          retireTasksMode: 'all',
          retireCardsMode: 'all',
          retireCommitments: true,
          retireQuestionsMode: 'all',
          removeQuestionLinks: true,
          removeExports: true,
        });
        if (hasExternalId) {
          for (const id of existingAllIds) {
            const itemMeta = this.db.prepare('SELECT source_id,external_id FROM items WHERE id=?').get(id) as { source_id: string | null; external_id: string | null } | undefined;
            if (itemMeta?.source_id && itemMeta.external_id?.startsWith('coding-session:')) {
              onCodingItemsDeleted(this.db, [{ sourceId: itemMeta.source_id, externalId: itemMeta.external_id }]);
            }
          }
        }
        const delIds = this.db.prepare('DELETE FROM items WHERE id IN (SELECT value FROM json_each(?)) RETURNING id').all(JSON.stringify(existingAllIds)).map(r => String(r.id));
        const delSet = new Set(delIds);
        for (const id of existingCaptureIds) if (delSet.has(id)) forgottenCaptureIds.push(id);
        if (delIds.length && hasTable(this.db, 'file_control_state')) {
          this.db.prepare("DELETE FROM file_control_state WHERE kind='capture_file' AND item_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(delIds));
        }
        if (delIds.length && hasTable(this.db, 'connector_sync_state')) {
          this.db.prepare("UPDATE connector_sync_state SET current=0 WHERE kind='source_head' AND content_text IN (SELECT value FROM json_each(?))").run(JSON.stringify(delIds));
          onSourceHeadMarkedDeleted(this.db, delIds);
        }
        if (delIds.length && hasTable(this.db, 'changes') && hasColumn(this.db, 'changes', 'operation')) {
          const insChange = this.db.prepare("INSERT INTO changes(id,operation,changed_at) VALUES(?,'delete',?)");
          for (const cid of delIds) insChange.run(cid, ts);
        }
        finishCaptureDeletion(this.db, prepared);
        for (const id of existingAllIds) {
          if (hasOutputs) this.db.prepare('DELETE FROM item_outputs WHERE item_id=?').run(id);
          if (hasChunks) this.db.prepare('DELETE FROM item_chunks WHERE item_id=?').run(id);
          if (!this.externalFts && hasTable(this.db, 'items_fts_keys')) deleteItemFts(this.db, id);
        }
      }

      const forgottenMaterialIds: string[] = [];
      if (materialIdSet.size && hasTable(this.db, 'material_state')) {
        const matList = [...materialIdSet];
        const preparedMat = onMaterialsDeleted(this.db, matList, { removeQuestionLinks: true, removeExports: true });
        const delMats = deleteMaterialsRows(this.db, matList);
        forgottenMaterialIds.push(...delMats);
        finishMaterialsDeletion(this.db, preparedMat);
      }

      // 10. Delete sources (Clean v2 `sources`).
      const forgottenSourceIds: string[] = [];
      for (const sid of sourceIdSet) {
        let deleted = deleteSourceConnectionInTransaction(this.db, sid) > 0;
        if (hasTable(this.db, 'sources')) {
          const r = this.db.prepare('DELETE FROM sources WHERE id=?').run(sid);
          if (Number(r.changes ?? 0) > 0) deleted = true;
        }
        if (deleted) forgottenSourceIds.push(sid);
      }

      // 11. Hard-erase all remaining `evidence_links` & `context_annotations` touching any forgotten entity.
      if (hasLinks && evidenceList.length) {
        const captureRefs = evidenceList.map(id => `capture:${id}`);
        deleteEvidenceLinksByTarget(this.db, EVIDENCE_LINK_TARGET.item, evidenceList);
        deleteEvidenceLinksByTarget(this.db, 'capture', [...evidenceList, ...captureRefs]);
        deleteEvidenceLinksByOwner(this.db, EVIDENCE_LINK_OWNER.item, evidenceList);
        deleteEvidenceLinksByOwner(this.db, 'capture', evidenceList);
        deleteEvidenceLinksByOwner(this.db, 'file', evidenceList);
      }
      if (hasLinks && sourceIdSet.size) {
        deleteEvidenceLinksByTarget(this.db, EVIDENCE_LINK_TARGET.source, [...sourceIdSet]);
      }
      if (hasTable(this.db, 'context_annotations')) {
        if (evidenceList.length) {
          this.db.prepare("DELETE FROM context_annotations WHERE target_type='item' AND target_id IN (SELECT value FROM json_each(?))").run(evidenceJson);
        }
        if (sourceIdSet.size) {
          this.db.prepare("DELETE FROM context_annotations WHERE target_type='source' AND target_id IN (SELECT value FROM json_each(?))").run(JSON.stringify([...sourceIdSet]));
        }
      }
      const linksAfter = hasLinks ? Number((this.db.prepare('SELECT count(*) AS n FROM evidence_links').get() as { n: number }).n) : 0;
      const removedEvidenceLinks = Math.max(0, linksBefore - linksAfter);

      // 12. GC unreferenced assets.
      const freedAssetHashes = options.gcAssets !== false ? gcUnreferencedAssets(this.db, candidateAssets) : [];

      if (deletedItemIds.length || forgottenCaptureIds.length || forgottenMaterialIds.length || forgottenSourceIds.length) {
        bumpProjectionRevision(this.db, IDEAS_BASE_REVISION, LIBRARY_REVISION, ASSISTANT_REVISION);
      }

      return {
        deletedItemIds,
        promotedItemIds,
        removedEvidenceLinks,
        retiredMemoryIds: [...new Set(retiredMemoryIds)],
        freedAssetHashes,
        forgottenCaptureIds,
        forgottenMaterialIds,
        forgottenSourceIds,
        retiredCardIds: [...new Set(retiredCardIds)],
        retiredCommitmentEventIds: [...new Set(retiredCommitmentEventIds)],
        retiredTaskIds: [...new Set(retiredTaskIds)],
        retiredQuestionIds: [...new Set(retiredQuestionIds)],
        removedExports,
      };
    });

    if (own && this.invalidation && (result.deletedItemIds.length || result.forgottenCaptureIds.length || result.forgottenMaterialIds.length || result.forgottenSourceIds.length)) {
      this.invalidation.onItemsForgotten({
        captureIds: [...result.deletedItemIds, ...result.forgottenCaptureIds],
        materialIds: result.forgottenMaterialIds,
        sourceId: result.forgottenSourceIds[0],
      });
    }
    return result;
  }

  softDeleteItem(id: string): { deleted: boolean; promotedItemId?: string } {
    return runInTx(this.db, () => this.hideItemRow(id, this.now()));
  }

  restoreItem(id: string): boolean {
    return runInTx(this.db, () => {
      const hasContentText = hasColumn(this.db, 'items', 'content_text');
      const row = this.db.prepare(
        hasContentText
          ? 'SELECT id,kind,title,content_text,body_text,deleted_at FROM items WHERE id=?'
          : 'SELECT id,kind,title,NULL AS content_text,body_text,deleted_at FROM items WHERE id=?',
      ).get(id) as
        | { id: string; kind: string; title: string; content_text: string | null; body_text: string; deleted_at: string | null }
        | undefined;
      if (!row || row.deleted_at === null) return false;
      this.db.prepare('UPDATE items SET deleted_at=NULL,updated_at=? WHERE id=?').run(this.now(), id);
      if (!this.externalFts && hasTable(this.db, 'items_fts_keys')) upsertItemFts(this.db, row.id, row.kind, row.title, row.content_text || row.body_text || '');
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
    const own = !this.db.isTransaction;
    const result = runInTx(this.db, () => {
      const ts = this.now();
      const idSet = new Set(ids);
      const deletedItemIds: string[] = [];
      const promotedItemIds: string[] = [];
      const candidateAssets = new Set<string>();
      const candidateMemoryIds = new Set<string>();
      let removedEvidenceLinks = 0;

      // 1. Collect affected items, assets, and linked memories.
      const hasLinks = hasEvidenceLinksTable(this.db);
      for (const id of idSet) {
        const row = this.db.prepare('SELECT id,asset_hash FROM items WHERE id=?').get(id) as { id: string; asset_hash: string | null } | undefined;
        if (!row) continue;
        deletedItemIds.push(row.id);
        if (row.asset_hash) candidateAssets.add(row.asset_hash);
        if (hasLinks) {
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
      for (const id of deletedItemIds) {
        if (hasOutputs) this.db.prepare('DELETE FROM item_outputs WHERE item_id=?').run(id);
        if (hasChunks) this.db.prepare('DELETE FROM item_chunks WHERE item_id=?').run(id);
        if (hasLinks) {
          const r1 = this.db.prepare("DELETE FROM evidence_links WHERE (owner_type IN ('item','capture') AND owner_id=?) OR (target_type IN ('item','capture') AND target_id=?)").run(id, id);
          removedEvidenceLinks += Number(r1.changes ?? 0);
        }
        if (!this.externalFts && hasTable(this.db, 'items_fts_keys')) deleteItemFts(this.db, id);
        this.db.prepare('DELETE FROM items WHERE id=?').run(id);
      }

      // 4. Optionally retire memories whose last remaining item evidence was deleted.
      const retiredMemoryIds: string[] = [];
      if (options.retireMemories && candidateMemoryIds.size > 0 && hasTable(this.db, 'memories') && hasLinks) {
        const memCols = new Set((this.db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map(c => c.name));
        const hasStatus = memCols.has('status');
        const deletedMemIds: string[] = [];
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
              if (Number(res.changes ?? 0) > 0) {
                retiredMemoryIds.push(memId);
                deletedMemIds.push(memId);
              }
            }
          }
        }
        if (deletedMemIds.length) onMemoriesDeleted(this.db, deletedMemIds);
        else if (retiredMemoryIds.length) bumpProjectionRevision(this.db, MEMORY_RESULTS_REVISION);
      }

      // 5. Optionally GC unreferenced assets.
      const freedAssetHashes = options.gcAssets && candidateAssets.size > 0
        ? gcUnreferencedAssets(this.db, candidateAssets)
        : [];

      return { deletedItemIds, promotedItemIds, removedEvidenceLinks, retiredMemoryIds, freedAssetHashes };
    });

    if (own && this.invalidation && result.deletedItemIds.length) {
      this.invalidation.onItemsForgotten({ captureIds: result.deletedItemIds });
    }
    return result;
  }

  hardDeleteSource(sourceId: string, options: HardDeleteOptions = {}): DeletionResult {
    return runInTx(this.db, () => {
      const rows = hasTable(this.db, 'items')
        ? this.db.prepare('SELECT id FROM items WHERE source_id=?').all(sourceId) as Array<{ id: string }>
        : [];
      const result = this.hardDeleteItems(rows.map(r => r.id), options);
      if (hasTable(this.db, 'sources')) {
        this.db.prepare('DELETE FROM sources WHERE id=?').run(sourceId);
      }
      return result;
    });
  }

  /** Single-track transactional purge invoked by `EvidenceStore.deleteInTransaction` / `prune`.
   * Caller must hold an active transaction and invoke semantic memory invalidation beforehand. */
  purgeItemsInTransaction(
    ids: readonly string[],
    options: { removeQuestionLinks?: boolean; removeExports?: boolean; removeAllTargetLinks?: boolean; removeAnnotations?: boolean; gcAssets?: boolean } = {},
  ): { deletedIds: string[]; freedAssetHashes: string[] } {
    const unique = [...new Set(ids)];
    if (!unique.length || !hasTable(this.db, 'items')) return { deletedIds: [], freedAssetHashes: [] };
    const ts = this.now();
    const encoded = JSON.stringify(unique);
    const candidateAssets = new Set<string>();
    if (hasColumn(this.db, 'items', 'asset_hash')) {
      for (const r of this.db.prepare('SELECT asset_hash FROM items WHERE asset_hash IS NOT NULL AND id IN (SELECT value FROM json_each(?))').all(encoded) as Array<{ asset_hash: string }>) {
        candidateAssets.add(r.asset_hash);
      }
    }
    if (hasTable(this.db, 'file_control_state')) {
      for (const r of this.db.prepare("SELECT content_text AS h FROM file_control_state WHERE kind='file_version' AND content_text!='' AND item_id IN (SELECT value FROM json_each(?))").all(encoded) as Array<{ h: string }>) {
        candidateAssets.add(r.h);
      }
    }
    const prepared = prepareCaptureDeletion(this.db, unique, {
      removeQuestionLinks: options.removeQuestionLinks,
      removeExports: options.removeExports,
      removeAllTargetLinks: options.removeAllTargetLinks,
    });
    const hasCanonical = hasColumn(this.db, 'items', 'canonical_item_id');
    if (hasCanonical) {
      for (const id of unique) this.db.prepare('UPDATE items SET deleted_at=?,canonical_item_id=NULL WHERE id=?').run(ts, id);
      for (const id of unique) this.promoteNextCanonical(id, ts);
    }
    const deletedIds = this.db.prepare('DELETE FROM items WHERE id IN (SELECT value FROM json_each(?)) RETURNING id').all(encoded).map(r => String(r.id));
    finishCaptureDeletion(this.db, prepared);
    if (hasTable(this.db, 'item_outputs')) this.db.prepare('DELETE FROM item_outputs WHERE item_id IN (SELECT value FROM json_each(?))').run(encoded);
    if (hasTable(this.db, 'item_chunks')) this.db.prepare('DELETE FROM item_chunks WHERE item_id IN (SELECT value FROM json_each(?))').run(encoded);
    if (!this.externalFts && hasTable(this.db, 'items_fts_keys')) {
      for (const id of unique) deleteItemFts(this.db, id);
    }
    if (options.removeAllTargetLinks && hasEvidenceLinksTable(this.db)) {
      const refs = [...unique, ...unique.map(id => `capture:${id}`)];
      deleteEvidenceLinksByTarget(this.db, EVIDENCE_LINK_TARGET.item, unique);
      deleteEvidenceLinksByTarget(this.db, 'capture', refs);
      deleteEvidenceLinksByOwner(this.db, EVIDENCE_LINK_OWNER.item, unique);
      deleteEvidenceLinksByOwner(this.db, 'capture', unique);
    }
    if (options.removeAnnotations && hasTable(this.db, 'context_annotations')) {
      this.db.prepare("DELETE FROM context_annotations WHERE target_type='item' AND target_id IN (SELECT value FROM json_each(?))").run(encoded);
    }
    if (deletedIds.length) {
      const delEncoded = JSON.stringify(deletedIds);
      if (hasTable(this.db, 'file_control_state')) {
        this.db.prepare("DELETE FROM file_control_state WHERE kind='capture_file' AND item_id IN (SELECT value FROM json_each(?))").run(delEncoded);
      }
      if (hasTable(this.db, 'changes') && hasColumn(this.db, 'changes', 'operation')) {
        const ins = this.db.prepare("INSERT INTO changes(id,operation,changed_at) VALUES(?,'delete',?)");
        for (const id of deletedIds) ins.run(id, ts);
      }
      if (hasTable(this.db, 'connector_sync_state')) {
        this.db.prepare("UPDATE connector_sync_state SET current=0 WHERE kind='source_head' AND content_text IN (SELECT value FROM json_each(?))").run(delEncoded);
        onSourceHeadMarkedDeleted(this.db, deletedIds);
      }
      bumpProjectionRevision(this.db, IDEAS_BASE_REVISION, LIBRARY_REVISION, ASSISTANT_REVISION);
    }
    const freedAssetHashes = options.gcAssets ? gcUnreferencedAssets(this.db, candidateAssets) : [];
    return { deletedIds, freedAssetHashes };
  }

  gcOrphanAssets(): string[] {
    if (!hasTable(this.db, 'assets')) return [];
    return runInTx(this.db, () => {
      const orphans = this.db.prepare(
        'SELECT a.hash FROM assets a LEFT JOIN items i ON i.asset_hash=a.hash WHERE i.id IS NULL',
      ).all() as Array<{ hash: string }>;
      return gcUnreferencedAssets(this.db, orphans.map(o => o.hash));
    });
  }
}
