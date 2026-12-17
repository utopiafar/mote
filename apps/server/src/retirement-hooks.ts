import type {DatabaseSync} from 'node:sqlite';
import {
  EVIDENCE_LINK_OWNER,
  EVIDENCE_LINK_ROLE,
  EVIDENCE_LINK_TARGET,
  deleteEvidenceLinksByOwner,
  deleteEvidenceLinksByTarget,
  hasEvidenceLinksTable,
} from './evidence-links.js';
import {recordMemoryLifecycleEvent} from './memory-lifecycle-events.js';
import {recordMemoryOperationChange} from './memory-storage-schema.js';
import {
  invalidateAssistantCardEvidenceDb,
  onSourceConnectionChangedForCards,
  onSourceConnectionDeletedForCards,
  retireReminderCardsForEvidence,
} from './assistant-card-storage.js';
import {
  invalidateAssistantCommitmentEvidenceDb,
  onSourceConnectionChangedForCommitments,
  onSourceConnectionDeletedForCommitments,
} from './assistant-commitment-storage.js';
import {
  retireOwnerQuestionsForEvidence,
  retireOwnerQuestionsForMaterials,
} from './owner-questions-schema.js';
import {
  invalidateTaskEvidenceDb,
  reconcileRetiredTaskRecords,
  retireTaskRecordsByIds,
} from './task-evidence.js';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,bumpProjectionRevision} from './projection-revisions.js';

function hasTable(db:DatabaseSync,name:string):boolean{
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function hasColumn(db:DatabaseSync,table:string,column:string):boolean{
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).some(c=>c.name===column);
}

/** Explicit replacement for `memory_evidence_edited` trigger. */
export function markDependentMemoriesStale(db:DatabaseSync,evidenceIds:readonly string[]):string[]{
  if(!evidenceIds.length||!hasTable(db,'memories')||!hasEvidenceLinksTable(db))return [];
  const rows=db.prepare(
    `UPDATE memories SET json=json_set(json,'$.status','stale','$.staleReason','evidence_changed')
     WHERE id IN (
       SELECT owner_id FROM evidence_links
       WHERE owner_type=? AND target_type IN ('item','capture') AND role=? AND target_id IN (SELECT value FROM json_each(?))
     )
     RETURNING id,json_extract(json,'$.tier') AS tier`,
  ).all(EVIDENCE_LINK_OWNER.memory,EVIDENCE_LINK_ROLE.evidence,JSON.stringify([...new Set(evidenceIds)])) as Array<{id:string;tier:string|null}>;
  if(rows.length){
    onMemoriesUpdated(db,rows);
    bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
  }
  return rows.map(r=>r.id);
}

/** Explicit replacement for `assistant_cards_memory_changed`,
 * `assistant_commitments_memory_changed`, `memory_event_update`,
 * and `_mote_op_memory_updated`. */
export function onMemoriesUpdated(
  db:DatabaseSync,
  updated:ReadonlyArray<{id:string;tier?:string|null}>,
):void{
  if(!updated.length)return;
  const ids=[...new Set(updated.map(row=>row.id))];
  const now=new Date().toISOString();
  for(const row of updated){
    recordMemoryLifecycleEvent(db,row.id,row.tier,now);
  }
  recordMemoryOperationChange(db,ids);
  invalidateAssistantCardEvidenceDb(db,ids,false);
  invalidateAssistantCommitmentEvidenceDb(db,ids,false);
}

/** Explicit replacement for `memory_original_release_card_removed`,
 * `memory_dependencies` FK CASCADE, `assistant_cards_memories_deleted`,
 * `assistant_commitments_memories_deleted`, `task_memories_deleted`,
 * and `_mote_op_memory_deleted`. */
export function onMemoriesDeleted(db:DatabaseSync,memoryIds:readonly string[]):void{
  if(!memoryIds.length)return;
  const unique=[...new Set(memoryIds)];
  deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.memory,unique);
  if(hasTable(db,'memory_provider_evidence_revocations')){
    const stmt=db.prepare(
      `UPDATE memory_provider_evidence_revocations
       SET json=json_remove(json,'$.releasedOriginal.memoryFingerprints.'||?)
       WHERE json_extract(json,'$.releasedOriginal.memoryFingerprints.'||?) IS NOT NULL`,
    );
    for(const id of unique)stmt.run(id,id);
  }
  recordMemoryOperationChange(db,unique);
  invalidateTaskEvidenceDb(db,unique,true);
  invalidateAssistantCardEvidenceDb(db,unique,true);
  invalidateAssistantCommitmentEvidenceDb(db,unique,true);
  deleteEvidenceLinksByTarget(db,EVIDENCE_LINK_TARGET.item,unique);
}

/** Explicit replacement for `memory_deletion_original_removed` and
 * `memory_deletion_anchor_removed` triggers. Skips IDs that have a
 * `releasedOriginal` receipt so ordinary deletion retains deletion refusals. */
export function cleanupMemoryDeletionDependencies(db:DatabaseSync,evidenceIds:readonly string[]):number{
  if(!evidenceIds.length||!hasTable(db,'memory_deletions')||!hasEvidenceLinksTable(db))return 0;
  const unique=[...new Set(evidenceIds)];
  const hasRevocations=hasTable(db,'memory_provider_evidence_revocations');
  const unreleased=hasRevocations
    ?unique.filter(id=>!db.prepare("SELECT 1 FROM memory_provider_evidence_revocations WHERE id=? AND json_type(json,'$.releasedOriginal')='object'").get(id))
    :unique;
  if(!unreleased.length)return 0;
  const encoded=JSON.stringify(unreleased);
  const affected=db.prepare(
    `SELECT DISTINCT owner_id FROM evidence_links
     WHERE owner_type=? AND target_type='item' AND target_id IN (SELECT value FROM json_each(?))`,
  ).all(EVIDENCE_LINK_OWNER.memoryDeletion,encoded).map(r=>String(r.owner_id));
  if(!affected.length)return 0;
  db.prepare(
    `DELETE FROM evidence_links
     WHERE owner_type=? AND target_type='item' AND target_id IN (SELECT value FROM json_each(?))`,
  ).run(EVIDENCE_LINK_OWNER.memoryDeletion,encoded);
  const affectedJson=JSON.stringify(affected);
  db.prepare(
    `UPDATE memory_deletions SET json=json_set(json,
      '$.dependencies',json((SELECT coalesce(json_group_array(d.target_id),'[]') FROM evidence_links d WHERE d.owner_type='memory_deletion' AND d.owner_id=memory_deletions.id)),
      '$.originKeys',json((SELECT coalesce(json_group_array(DISTINCT k.value),'[]') FROM evidence_links d,json_each(d.metadata_json,'$.originKeys') k WHERE d.owner_type='memory_deletion' AND d.owner_id=memory_deletions.id)),
      '$.lineageKeys',json((SELECT coalesce(json_group_array(DISTINCT k.value),'[]') FROM evidence_links d,json_each(d.metadata_json,'$.lineageKeys') k WHERE d.owner_type='memory_deletion' AND d.owner_id=memory_deletions.id)),
      '$.originalTexts',json('[]'))
     WHERE id IN (SELECT value FROM json_each(?))`,
  ).run(affectedJson);
  const deleted=db.prepare(
    "DELETE FROM memory_deletions WHERE id IN (SELECT value FROM json_each(?)) AND json_array_length(json,'$.dependencies')=0",
  ).run(affectedJson);
  return Number(deleted.changes??0);
}

/** Delete `memory_deletions` rows and their `evidence_links` entries atomically. */
export function deleteMemoryDeletionsByIds(db:DatabaseSync,deletionIds:readonly string[]):number{
  if(!deletionIds.length||!hasTable(db,'memory_deletions'))return 0;
  const unique=[...new Set(deletionIds)];
  deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.memoryDeletion,unique);
  return Number(db.prepare('DELETE FROM memory_deletions WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(unique)).changes??0);
}

/** Collect all `ctx_artifact` IDs transitively descending from `rootIds` via `parent` edges. */
export function collectContextArtifactDescendants(db:DatabaseSync,rootIds:readonly string[]):string[]{
  if(!rootIds.length||!hasTable(db,'ctx_artifact_edges'))return [...new Set(rootIds)];
  return db.prepare(
    `WITH RECURSIVE tree(id) AS (
       SELECT value FROM json_each(?)
       UNION
       SELECT e.artifact_id FROM ctx_artifact_edges e JOIN tree t ON e.target_id=t.id WHERE e.edge_kind='parent'
     ) SELECT id FROM tree`,
  ).all(JSON.stringify([...new Set(rootIds)])).map(r=>String(r.id));
}

export function collectContextArtifactsForCaptures(db:DatabaseSync,captureIds:readonly string[]):string[]{
  if(!captureIds.length||!hasTable(db,'ctx_artifact_edges'))return [];
  const direct=db.prepare(
    "SELECT DISTINCT artifact_id FROM ctx_artifact_edges WHERE edge_kind='input' AND target_id IN (SELECT value FROM json_each(?))",
  ).all(JSON.stringify([...new Set(captureIds)])).map(r=>String(r.artifact_id));
  return collectContextArtifactDescendants(db,direct);
}

export function collectContextArtifactsForMaterials(db:DatabaseSync,materialIds:readonly string[]):string[]{
  if(!materialIds.length||!hasTable(db,'ctx_artifact_edges'))return [];
  const direct=db.prepare(
    "SELECT DISTINCT artifact_id FROM ctx_artifact_edges WHERE edge_kind='material' AND target_id IN (SELECT value FROM json_each(?))",
  ).all(JSON.stringify([...new Set(materialIds)])).map(r=>String(r.artifact_id));
  return collectContextArtifactDescendants(db,direct);
}

/** Explicit replacement for `assistant_cards_context_artifacts_deleted`,
 * `assistant_commitments_context_artifacts_deleted`, and
 * `task_context_artifacts_deleted` (and operation-change notification for
 * memories affected by `mem_artifact_dep` until U3-2 removes `artifact_memory_invalidation`). */
export function onContextArtifactsDeleted(db:DatabaseSync,artifactIds:readonly string[]):void{
  if(!artifactIds.length)return;
  const allIds=collectContextArtifactDescendants(db,artifactIds);
  if(!allIds.length)return;
  const encoded=JSON.stringify(allIds);
  if(hasTable(db,'item_artifacts')&&hasTable(db,'memories')){
    const depMemories=db.prepare(
      `SELECT DISTINCT m.id,json_extract(m.json,'$.tier') AS tier FROM item_artifacts ia
       JOIN memories m ON m.id=ia.revision
       WHERE ia.kind='mem_artifact_dep' AND ia.item_id IN (SELECT value FROM json_each(?))`,
    ).all(encoded) as Array<{id:string;tier:string|null}>;
    if(depMemories.length)onMemoriesUpdated(db,depMemories);
  }
  invalidateTaskEvidenceDb(db,allIds,false);
  invalidateAssistantCardEvidenceDb(db,allIds,true);
  invalidateAssistantCommitmentEvidenceDb(db,allIds,true);
}

/** Explicit replacement for `assistant_onboarding_forget`,
 * `owner_question_material_deleted`, `assistant_cards_material_anchor_deleted`,
 * and `memory_deletion_anchor_removed` when `material_heads` rows are deleted. */
export function onMaterialsDeleted(
  db:DatabaseSync,
  materialIds:readonly string[],
  options:{removeQuestionLinks?:boolean;removeExports?:boolean;skipAnchorRetirement?:boolean}={},
):{pendingChangeTasks:string[]}{
  if(!materialIds.length)return {pendingChangeTasks:[]};
  const unique=[...new Set(materialIds)];
  const encoded=JSON.stringify(unique);
  let anchorIds:string[]=[];
  if(hasTable(db,'material_evidence')){
    anchorIds=db.prepare('SELECT id FROM material_evidence WHERE material_id IN (SELECT value FROM json_each(?))').all(encoded).map(r=>String(r.id));
  }
  const ctxArtifacts=collectContextArtifactsForMaterials(db,unique);
  if(ctxArtifacts.length)onContextArtifactsDeleted(db,ctxArtifacts);
  if(anchorIds.length&&!options.skipAnchorRetirement){
    cleanupMemoryDeletionDependencies(db,anchorIds);
    retireOwnerQuestionsForEvidence(db,anchorIds,false,{removeLinks:options.removeQuestionLinks});
    invalidateAssistantCardEvidenceDb(db,anchorIds,true);
    invalidateAssistantCommitmentEvidenceDb(db,anchorIds,true);
    invalidateTaskEvidenceDb(db,anchorIds,true);
  }
  retireOwnerQuestionsForMaterials(db,unique,{removeLinks:options.removeQuestionLinks});
  if(hasTable(db,'item_artifacts')){
    const selectionIds=db.prepare(
      "SELECT json_extract(metadata_json,'$.selection_id') AS id FROM item_artifacts WHERE kind='assistant_onboarding_item' AND content_text IN (SELECT value FROM json_each(?))",
    ).all(encoded).map(r=>r.id).filter((v):v is string=>typeof v==='string'&&v.length>0);
    if(selectionIds.length)retireTaskRecordsByIds(db,selectionIds);
    db.prepare("DELETE FROM item_artifacts WHERE kind='assistant_onboarding_item' AND content_text IN (SELECT value FROM json_each(?))").run(encoded);
    if(options.removeExports){
      db.prepare("DELETE FROM item_artifacts WHERE kind='outbound_export_item' AND item_id IN (SELECT value FROM json_each(?))").run(encoded);
    }
  }
  let pendingChangeTasks:string[]=[];
  if(hasTable(db,'assistant_change_work')){
    pendingChangeTasks=db.prepare(
      `SELECT task_id AS id FROM assistant_change_work WHERE material_id IN (SELECT value FROM json_each(?))
       UNION SELECT started_batch AS id FROM assistant_change_work WHERE material_id IN (SELECT value FROM json_each(?)) AND started_batch IS NOT NULL`,
    ).all(encoded,encoded).map(r=>String(r.id));
  }
  return {pendingChangeTasks};
}

/** Explicit replacement for `file_chunks` deletion triggers across cards,
 * commitments, tasks, and owner questions. */
export function onFileChunksDeleted(db:DatabaseSync,chunkIds:readonly string[],options:{removeQuestionLinks?:boolean}={}):void{
  if(!chunkIds.length)return;
  const unique=[...new Set(chunkIds)];
  retireOwnerQuestionsForEvidence(db,unique,false,{removeLinks:options.removeQuestionLinks});
  invalidateTaskEvidenceDb(db,unique,true);
  invalidateAssistantCardEvidenceDb(db,unique,true);
  invalidateAssistantCommitmentEvidenceDb(db,unique,true);
}

/** Explicit replacement for `source_connections` UPDATE triggers across cards
 * and commitments. */
export function onSourceConnectionChanged(
  db:DatabaseSync,
  sourceId:string,
  previous:Record<string,unknown>|string|undefined,
  next:Record<string,unknown>|string|undefined,
):void{
  const parse=(v:Record<string,unknown>|string|undefined)=>{
    if(!v)return undefined;
    if(typeof v==='string'){try{return JSON.parse(v) as Record<string,unknown>;}catch{return undefined;}}
    return v;
  };
  const prevObj=parse(previous),nextObj=parse(next);
  if(!prevObj||!nextObj)return;
  onSourceConnectionChangedForCards(db,sourceId,prevObj,nextObj);
  onSourceConnectionChangedForCommitments(db,sourceId,prevObj,nextObj);
}

/** Explicit replacement for `source_connections` DELETE triggers across cards
 * and commitments. */
export function onSourceConnectionDeleted(db:DatabaseSync,sourceId:string):void{
  onSourceConnectionDeletedForCards(db,sourceId);
  onSourceConnectionDeletedForCommitments(db,sourceId);
}

/** Delete a `source_connections` row with explicit dependent retirement. */
export function deleteSourceConnectionInTransaction(db:DatabaseSync,sourceId:string):number{
  let pendingChangeTasks:string[]=[];
  if(hasTable(db,'assistant_change_work')){
    pendingChangeTasks=db.prepare(
      'SELECT task_id AS id FROM assistant_change_work WHERE source_id=? UNION SELECT started_batch AS id FROM assistant_change_work WHERE source_id=? AND started_batch IS NOT NULL',
    ).all(sourceId,sourceId).map(r=>String(r.id));
  }
  onSourceConnectionDeleted(db,sourceId);
  const res=hasTable(db,'source_connections')
    ?db.prepare('DELETE FROM source_connections WHERE id=?').run(sourceId)
    :{changes:0};
  if(pendingChangeTasks.length)reconcileRetiredTaskRecords(db,pendingChangeTasks);
  deleteEvidenceLinksByTarget(db,EVIDENCE_LINK_TARGET.source,[sourceId]);
  return Number(res.changes??0);
}

export interface CaptureDeletionPlanOptions {
  readonly retireTasksMode?:'all'|'active';
  readonly retireCardsMode?:'all'|'reminders'|'none';
  readonly retireCommitments?:boolean;
  readonly retireQuestionsMode?:'all'|'pending'|'none';
  readonly removeQuestionLinks?:boolean;
  readonly removeAllTargetLinks?:boolean;
  readonly removeExports?:boolean;
}

export interface PreparedCaptureDeletion {
  readonly captureIds:string[];
  readonly chunkIds:string[];
  readonly materialIds:string[];
  readonly anchorIds:string[];
  readonly pendingChangeTasks:string[];
}

/** Run explicit pre-delete hooks before executing `DELETE FROM captures` inside
 * the caller's transaction. */
export function prepareCaptureDeletion(
  db:DatabaseSync,
  captureIds:readonly string[],
  options:CaptureDeletionPlanOptions={},
):PreparedCaptureDeletion{
  const unique=[...new Set(captureIds)];
  if(!unique.length)return {captureIds:[],chunkIds:[],materialIds:[],anchorIds:[],pendingChangeTasks:[]};
  const encoded=JSON.stringify(unique);
  const chunkIds=hasTable(db,'file_chunks')
    ?db.prepare('SELECT id FROM file_chunks WHERE capture_id IN (SELECT value FROM json_each(?))').all(encoded).map(r=>String(r.id))
    :[];
  const materialIds=hasTable(db,'material_members')
    ?db.prepare("SELECT DISTINCT material_id FROM material_members WHERE kind='capture' AND ref IN (SELECT 'capture:'||value FROM json_each(?))").all(encoded).map(r=>String(r.material_id))
    :[];
  const anchorIds=materialIds.length&&hasTable(db,'material_evidence')
    ?db.prepare('SELECT id FROM material_evidence WHERE material_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(materialIds)).map(r=>String(r.id))
    :[];
  const allEvidenceIds=[...new Set([...unique,...chunkIds,...anchorIds])];

  // Clean up dependent ctx_artifacts before capture delete cascades to them.
  const ctxArtifacts=collectContextArtifactsForCaptures(db,unique);
  if(ctxArtifacts.length)onContextArtifactsDeleted(db,ctxArtifacts);

  // Clean up memory deletion rules whose originals are not marked as releasedOriginal.
  cleanupMemoryDeletionDependencies(db,allEvidenceIds);

  // Retire owner questions.
  const qMode=options.retireQuestionsMode??'all';
  if(qMode!=='none'){
    retireOwnerQuestionsForEvidence(db,allEvidenceIds,qMode==='pending',{removeLinks:options.removeQuestionLinks});
  }

  // Retire tasks.
  const tMode=options.retireTasksMode??'all';
  invalidateTaskEvidenceDb(db,allEvidenceIds,tMode==='all'?true:'retired');

  // Retire assistant cards.
  const cMode=options.retireCardsMode??'all';
  if(cMode==='all')invalidateAssistantCardEvidenceDb(db,allEvidenceIds,true);
  else if(cMode==='reminders')retireReminderCardsForEvidence(db,allEvidenceIds);

  // Retire assistant commitments.
  if(options.retireCommitments!==false){
    invalidateAssistantCommitmentEvidenceDb(db,allEvidenceIds,true);
  }

  // Retire materials cascaded by material_capture_delete (anchors already handled above with the caller's tier options).
  const {pendingChangeTasks}=onMaterialsDeleted(db,materialIds,{
    removeQuestionLinks:options.removeQuestionLinks,
    removeExports:options.removeExports,
    skipAnchorRetirement:true,
  });

  // Also capture any memories referencing these items when using pure v2 or orphan links.
  if(options.removeAllTargetLinks){
    deleteEvidenceLinksByTarget(db,EVIDENCE_LINK_TARGET.item,allEvidenceIds);
    deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.item,unique);
    if(hasColumn(db,'evidence_links','owner_type')){
      db.prepare("DELETE FROM evidence_links WHERE (owner_type='capture' AND owner_id IN (SELECT value FROM json_each(?))) OR (target_type='capture' AND target_id IN (SELECT value FROM json_each(?)))").run(encoded,encoded);
    }
  }

  if(options.removeExports&&hasTable(db,'item_artifacts')){
    db.prepare("DELETE FROM item_artifacts WHERE kind='outbound_export_item' AND item_id IN (SELECT value FROM json_each(?))").run(JSON.stringify([...unique,...materialIds]));
  }

  return {captureIds:unique,chunkIds,materialIds,anchorIds,pendingChangeTasks};
}

/** Run post-delete reconciliation after `DELETE FROM captures` inside the same transaction. */
export function finishCaptureDeletion(db:DatabaseSync,prepared:PreparedCaptureDeletion):void{
  if(prepared.pendingChangeTasks.length){
    reconcileRetiredTaskRecords(db,prepared.pendingChangeTasks);
  }
}

/** Delete `memory_batch` rows and their `evidence_links` (plus any phase outputs). */
export function deleteMemoryBatchLinks(db:DatabaseSync,batchIds:readonly string[]):void{
  if(!batchIds.length)return;
  const unique=[...new Set(batchIds)];
  deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.memoryBatch,unique);
  if(hasTable(db,'item_artifacts')){
    db.prepare("DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(unique));
  }
}

/** Delete `memory_job` rows' `evidence_links`. */
export function deleteMemoryJobLinks(db:DatabaseSync,jobIds:readonly string[]):void{
  deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.memoryJob,jobIds);
}
