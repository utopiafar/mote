import type {DatabaseSync} from 'node:sqlite';
import {BROWSING_FOOTPRINT_PLUGIN_ID} from '@mote/shared/browsing-footprint';
import {
  EVIDENCE_LINK_OWNER,
  EVIDENCE_LINK_ROLE,
  EVIDENCE_LINK_TARGET,
  CTX_MATERIAL_ROLE_PREFIX,
  deleteContextArtifactEdges,
  deleteEvidenceLinksByOwner,
  deleteEvidenceLinksByTarget,
  hasEvidenceLinksTable,
} from './evidence-links.js';
import {
  deleteItemFts,
  deleteMaterialsRows,
  FILE_EVIDENCE_OWNER,
  FILE_EVIDENCE_ROLE,
  MATERIAL_REV_OWNER,
  preserveZeroCopyChunks,
  syncFileChunkFtsDelete,
} from './unified-storage.js';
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
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,MEMORY_RESULTS_REVISION,bumpProjectionRevision} from './projection-revisions.js';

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
  bumpProjectionRevision(db,MEMORY_RESULTS_REVISION);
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
  bumpProjectionRevision(db,MEMORY_RESULTS_REVISION);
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

/** Mark a context observation group dirty in `pipeline_work_queue`. */
export function markContextGroupDirty(db:DatabaseSync,groupKeys:string|readonly (string|null|undefined)[]):void{
  if(!hasTable(db,'pipeline_work_queue'))return;
  const list=typeof groupKeys==='string'?[groupKeys]:groupKeys;
  const unique=[...new Set(list.filter((k):k is string=>typeof k==='string'&&k.length>0))];
  if(!unique.length)return;
  const nowMs=String(Date.now());
  const stmt=db.prepare(
    `INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
     VALUES(?,?,'ctx_dirty','1','','{}',1,?,?)
     ON CONFLICT(id) DO UPDATE SET revision=CAST(CAST(revision AS INTEGER)+1 AS TEXT),content_text='',updated_at=excluded.updated_at`,
  );
  for(const key of unique)stmt.run(`ctx_dirty:${key}`,key,nowMs,nowMs);
}

/** Collect all `ctx_artifact` IDs transitively descending from `rootIds` via `parent` edges in `evidence_links`. */
export function collectContextArtifactDescendants(db:DatabaseSync,rootIds:readonly string[]):string[]{
  if(!rootIds.length)return [];
  const unique=[...new Set(rootIds)];
  if(!hasEvidenceLinksTable(db))return unique;
  return db.prepare(
    `WITH RECURSIVE tree(id) AS (
       SELECT value FROM json_each(?)
       UNION
       SELECT e.owner_id FROM evidence_links e JOIN tree t ON e.target_id=t.id
       WHERE e.owner_type='ctx_artifact' AND e.target_type='ctx_artifact' AND e.role='parent'
     ) SELECT id FROM tree`,
  ).all(JSON.stringify(unique)).map(r=>String(r.id));
}

export function collectContextArtifactsForCaptures(db:DatabaseSync,captureIds:readonly string[]):string[]{
  if(!captureIds.length||!hasEvidenceLinksTable(db))return [];
  const direct=db.prepare(
    `SELECT DISTINCT owner_id FROM evidence_links
     WHERE owner_type='ctx_artifact' AND target_type IN ('item','capture') AND role='input'
       AND target_id IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify([...new Set(captureIds)])).map(r=>String(r.owner_id));
  return collectContextArtifactDescendants(db,direct);
}

export function collectContextArtifactsForMaterials(db:DatabaseSync,materialIds:readonly string[],exceptRevision?:string):string[]{
  if(!materialIds.length||!hasEvidenceLinksTable(db))return [];
  const encoded=JSON.stringify([...new Set(materialIds)]);
  const direct=exceptRevision===undefined
    ?db.prepare(
        `SELECT DISTINCT owner_id FROM evidence_links
         WHERE owner_type='ctx_artifact' AND target_type='material' AND role GLOB '${CTX_MATERIAL_ROLE_PREFIX}*'
           AND target_id IN (SELECT value FROM json_each(?))`,
      ).all(encoded).map(r=>String(r.owner_id))
    :db.prepare(
        `SELECT DISTINCT owner_id FROM evidence_links
         WHERE owner_type='ctx_artifact' AND target_type='material' AND role GLOB '${CTX_MATERIAL_ROLE_PREFIX}*'
           AND role!=? AND target_id IN (SELECT value FROM json_each(?))`,
      ).all(`${CTX_MATERIAL_ROLE_PREFIX}${exceptRevision}`,encoded).map(r=>String(r.owner_id));
  return collectContextArtifactDescendants(db,direct);
}

/** Explicit replacement for `context_history_invalidation`,
 * `artifact_memory_invalidation`, `action_semantic_checkpoint_deleted`,
 * `assistant_cards_context_artifacts_deleted`,
 * `assistant_commitments_context_artifacts_deleted`, and
 * `task_context_artifacts_deleted`. */
export function onContextArtifactsDeleted(db:DatabaseSync,artifactIds:readonly string[]):string[]{
  if(!artifactIds.length)return [];
  const allIds=collectContextArtifactDescendants(db,artifactIds);
  if(!allIds.length)return [];
  const encoded=JSON.stringify(allIds);
  if(hasEvidenceLinksTable(db)&&hasTable(db,'memories')){
    const depMemories=db.prepare(
      `SELECT DISTINCT m.id,json_extract(m.json,'$.tier') AS tier FROM evidence_links e
       JOIN memories m ON m.id=e.owner_id
       WHERE e.owner_type='memory' AND e.target_type='ctx_artifact' AND e.role='artifact_dep'
         AND e.target_id IN (SELECT value FROM json_each(?))`,
    ).all(encoded) as Array<{id:string;tier:string|null}>;
    if(depMemories.length){
      const memIdsJson=JSON.stringify(depMemories.map(m=>m.id));
      if(hasTable(db,'memory_checkpoints')){
        db.prepare(
          `DELETE FROM memory_checkpoints WHERE evidence_id IN (
             SELECT target_id FROM evidence_links
             WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence'
               AND owner_id IN (SELECT value FROM json_each(?))
           )`,
        ).run(memIdsJson);
      }
      db.prepare(
        "UPDATE memories SET json=json_set(json,'$.status','stale','$.staleReason','evidence_changed') WHERE id IN (SELECT value FROM json_each(?))",
      ).run(memIdsJson);
      onMemoriesUpdated(db,depMemories);
    }
    deleteEvidenceLinksByTarget(db,EVIDENCE_LINK_TARGET.ctxArtifact,allIds,EVIDENCE_LINK_OWNER.memory);
  }
  if(hasTable(db,'action_semantic_checkpoints')){
    db.prepare('DELETE FROM action_semantic_checkpoints WHERE artifact_id IN (SELECT value FROM json_each(?))').run(encoded);
  }
  if(hasTable(db,'query_runs')){
    db.prepare(
      `UPDATE query_runs SET json=json_set(json,'$.events',json((SELECT json_group_array(json_remove(event.value,'$.message')) FROM json_each(query_runs.json,'$.events') event)))
       WHERE EXISTS(SELECT 1 FROM json_each(query_runs.json,'$.evidenceDependencies.ids') d JOIN json_each(?) removed ON removed.value=d.value)`,
    ).run(encoded);
  }
  if(hasTable(db,'conversation_turns')){
    const cond=`coalesce(json_extract(conversation_turns.json,'$.evidenceDeleted'),0)!=1 AND json_extract(conversation_turns.json,'$.result') IS NOT NULL
      AND EXISTS(SELECT 1 FROM json_each(conversation_turns.json,'$.result.evidenceDependencies.ids') d JOIN json_each(?) removed ON removed.value=d.value)`;
    db.prepare(`UPDATE conversations SET json=json_set(json,'$.revision',coalesce(json_extract(json,'$.revision'),0)+1) WHERE id IN (SELECT conversation_id FROM conversation_turns WHERE ${cond})`).run(encoded);
    db.prepare(`UPDATE conversation_turns SET json=json_set(json,'$.evidenceStale',json('true')) WHERE ${cond}`).run(encoded);
  }
  invalidateTaskEvidenceDb(db,allIds,false);
  invalidateAssistantCardEvidenceDb(db,allIds,true);
  invalidateAssistantCommitmentEvidenceDb(db,allIds,true);
  return allIds;
}

/** Delete `ctx_artifact` rows and all transitive descendants cleanly (with FTS,
 * `evidence_links`, memory/card/commitment/task/action/history invalidation). */
export function deleteContextArtifacts(db:DatabaseSync,rootIds:readonly string[]):string[]{
  const allIds=onContextArtifactsDeleted(db,rootIds);
  if(!allIds.length)return [];
  const encoded=JSON.stringify(allIds);
  if(hasTable(db,'item_outputs')){
    db.prepare("DELETE FROM item_outputs WHERE kind='ctx_artifact' AND id IN (SELECT value FROM json_each(?))").run(encoded);
  }
  deleteContextArtifactEdges(db,allIds);
  if(hasTable(db,'items_fts_keys')){
    for(const id of allIds)deleteItemFts(db,id,'artifact');
  }
  return allIds;
}

export function deleteContextArtifactsByGroup(db:DatabaseSync,groupKey:string):string[]{
  if(!groupKey||!hasTable(db,'item_outputs'))return [];
  const ids=db.prepare("SELECT id FROM item_outputs WHERE kind='ctx_artifact' AND item_id=?").all(groupKey).map(r=>String(r.id));
  return ids.length?deleteContextArtifacts(db,ids):[];
}

export function deleteContextArtifactsForCaptures(db:DatabaseSync,captureIds:readonly string[]):string[]{
  const ids=collectContextArtifactsForCaptures(db,captureIds);
  return ids.length?deleteContextArtifacts(db,ids):[];
}

export function recordUpsertChange(db:DatabaseSync,ids:string|readonly string[],now=new Date().toISOString()):void{
  if(!hasTable(db,'changes'))return;
  const list=typeof ids==='string'?[ids]:ids;
  if(!list.length)return;
  const stmt=db.prepare("INSERT INTO changes(id,operation,changed_at) VALUES(?,'upsert',?)");
  for(const id of new Set(list))if(id)stmt.run(id,now);
}

/** Explicit replacement for `context_evidence_change` trigger on `changes` supersede. */
export function recordSupersedeChange(db:DatabaseSync,ids:string|readonly string[],now=new Date().toISOString()):void{
  const list=[...new Set((typeof ids==='string'?[ids]:ids).filter(Boolean))];
  if(!list.length)return;
  deleteContextArtifactsForCaptures(db,list);
  if(hasTable(db,'items')&&hasColumn(db,'items','observation_key')){
    const keys=db.prepare(
      'SELECT COALESCE(observation_key,mote_observation_key(payload_json)) AS k FROM items WHERE fingerprint IS NOT NULL AND id IN (SELECT value FROM json_each(?))',
    ).all(JSON.stringify(list)).map(r=>(r.k==null?null:String(r.k)));
    markContextGroupDirty(db,keys);
  }
  if(hasTable(db,'changes')){
    const stmt=db.prepare("INSERT INTO changes(id,operation,changed_at) VALUES(?,'supersede',?)");
    for(const id of list)stmt.run(id,now);
  }
}

/** Explicit replacement for `captures_context_insert`, `context_observation_insert`,
 * `perception_ingest`, and `image_capture_intake` triggers. */
export function onCaptureInserted(db:DatabaseSync,captureId:string):void{
  onCapturesInserted(db,[captureId]);
}

/** Batch variant of `onCaptureInserted` for ingest transactions. Fresh inserts
 * already store JS-computed context columns, so the per-item recompute UPDATE is
 * skipped; context artifact cleanup runs once per unique observation key and
 * pipeline queue intake runs per item. */
export function onCapturesInserted(db:DatabaseSync,captureIds:readonly string[]):void{
  if(!hasTable(db,'items')||!captureIds.length)return;
  const hasObs=hasColumn(db,'items','observation_key');
  const placeholders=captureIds.map(()=>'?').join(',');
  const rows=db.prepare(
    `SELECT id,device_id,asset_hash AS blob_hash,mime,fingerprint,payload_json AS json,${hasObs?'observation_key':'NULL AS observation_key'} FROM items WHERE fingerprint IS NOT NULL AND id IN (${placeholders})`,
  ).all(...captureIds) as {id:string;device_id:string;blob_hash:string|null;mime:string|null;fingerprint:string;json:string;observation_key:string|null}[];
  if(!rows.length)return;
  const dirtyKeys=[...new Set(rows.map(row=>row.observation_key).filter((key):key is string=>typeof key==='string'&&key.length>0))];
  for(const key of dirtyKeys)deleteContextArtifactsByGroup(db,key);
  if(dirtyKeys.length)markContextGroupDirty(db,dirtyKeys);
  if(!hasTable(db,'pipeline_work_queue'))return;
  const nowSec=Math.floor(Date.now()/1000)*1000;
  const nowIso=new Date().toISOString();
  for(const row of rows){
    if(!row.blob_hash)continue;
    const parsed=(()=>{try{return JSON.parse(row.json) as {source?:string;appId?:string;platform?:string};}catch{return {};}})();
    if(parsed.source==='screen'){
      db.prepare(
        `INSERT OR IGNORE INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
         VALUES(?,?,'perception_job','ocr','waiting',json_object('error',NULL,'attempts',0,'available_at',0,'requested',0,'auto_eligible',1,'created_at',?),1,?,?)`,
      ).run(`pjob:${row.id}:ocr`,row.id,nowSec,String(nowSec).padStart(16,'0'),nowIso);
    }
    try{
      db.prepare(
        `INSERT OR IGNORE INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
         VALUES('img_in:'||?,?, 'image_input','screen:'||mote_image_device_hash(?),?,
          json_object(
           'capture_id',?,'adapter','mote.capture-image','source_id','screen:'||mote_image_device_hash(?),
           'hash',?,'mime',?,'revision',?,'override_id',NULL,
           'app_id',?,'platform',?,
           'screen_mode',mote_screen_image_mode((SELECT value FROM runtime_state WHERE key='capture-policy-effective'),?,?),
           'auto_eligible',1,'generation',0,'reuse_allowed',1,
           'understanding_enabled',CASE
            WHEN mote_screen_image_mode((SELECT value FROM runtime_state WHERE key='capture-policy-effective'),?,?)='ocr_and_vlm'
            THEN coalesce((SELECT json_extract(value,'$.understandingEnabled') FROM runtime_state WHERE key='perception-effective'),1)
            ELSE 0
           END,
           'semantic_withdrawn',0,
           'policy_json',mote_image_policy((SELECT value FROM runtime_state WHERE key='image-file-policy-effective'),'screen:'||mote_image_device_hash(?),?,NULL),
           'created_at',?
          ),1,?,?)`,
      ).run(
        row.id,row.id,row.device_id,row.blob_hash,
        row.id,row.device_id,row.blob_hash,row.mime,row.fingerprint,
        parsed.appId??'',parsed.platform??'',
        parsed.platform??'',parsed.appId??'',
        parsed.platform??'',parsed.appId??'',
        row.device_id,row.mime,nowSec,nowIso,nowIso,
      );
    }catch{
      // Lightweight DBs without image UDFs skip image intake silently.
    }
  }
}

/** Explicit replacement for `captures_context_update`, `context_observation_update`,
 * and `material_capture_json_change` triggers. */
export function onCaptureJsonUpdated(db:DatabaseSync,captureId:string,previousObservationKey?:string|null):void{
  if(!hasTable(db,'items'))return;
  const hasObs=hasColumn(db,'items','observation_key');
  const hasCtx=hasColumn(db,'items','context_at')&&hasColumn(db,'items','context_end')&&hasColumn(db,'items','event_time_basis');
  if(hasCtx&&hasObs){
    db.prepare('UPDATE items SET context_at=mote_context_time(payload_json),context_end=mote_context_end(payload_json),event_time_basis=mote_event_time_basis(payload_json),observation_key=mote_observation_key(payload_json) WHERE id=? AND fingerprint IS NOT NULL').run(captureId);
  }else if(hasCtx){
    db.prepare('UPDATE items SET context_at=mote_context_time(payload_json),context_end=mote_context_end(payload_json),event_time_basis=mote_event_time_basis(payload_json) WHERE id=? AND fingerprint IS NOT NULL').run(captureId);
  }else if(hasObs){
    db.prepare('UPDATE items SET observation_key=mote_observation_key(payload_json) WHERE id=? AND fingerprint IS NOT NULL').run(captureId);
  }
  const nextObs=hasObs
    ?((db.prepare('SELECT observation_key FROM items WHERE id=?').get(captureId) as {observation_key?:string|null}|undefined)?.observation_key??null)
    :null;
  deleteContextArtifactsForCaptures(db,[captureId]);
  markContextGroupDirty(db,[previousObservationKey,nextObs]);
  recordUpsertChange(db,captureId);
}

/** Explicit replacement for `image_file_intake` trigger on `file_version` insert. */
export function onFileVersionInserted(db:DatabaseSync,captureId:string):void{
  if(!hasTable(db,'file_control_state')||!hasTable(db,'pipeline_work_queue'))return;
  const row=db.prepare("SELECT item_id AS capture_id,json_extract(metadata_json,'$.source_id') AS source_id,revision,json_extract(metadata_json,'$.manifest') AS manifest,NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id=? AND kind='file_version'").get(`fv:${captureId}`) as {capture_id:string;source_id:string;revision:string;manifest:string;object_hash:string|null}|undefined;
  if(!row)return;
  const manifest=(()=>{try{return JSON.parse(row.manifest) as {sha256?:string;processingProfileId?:string;item?:{mimeType?:string;deleted?:boolean|number}};}catch{return undefined;}})();
  const mime=manifest?.item?.mimeType??'';
  if(!mime.startsWith('image/')||Number(manifest?.item?.deleted??0)!==0)return;
  const hash=row.object_hash??manifest?.sha256??null;
  const overrideId=manifest?.processingProfileId??null;
  const nowSec=Math.floor(Date.now()/1000)*1000;
  const nowIso=new Date().toISOString();
  try{
    db.prepare(
      `INSERT OR IGNORE INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
       VALUES('img_in:'||?,?,'image_input',?,?,
        json_object(
         'capture_id',?,'adapter','mote.file-image','source_id',?,
         'hash',?,'mime',?,'revision',?,'override_id',?,
         'app_id','','platform','','screen_mode',NULL,'auto_eligible',1,
         'generation',0,'reuse_allowed',1,
         'understanding_enabled',coalesce((SELECT json_extract(value,'$.understandingEnabled') FROM runtime_state WHERE key='perception-effective'),1),
         'semantic_withdrawn',0,
         'policy_json',mote_image_policy((SELECT value FROM runtime_state WHERE key='image-file-policy-effective'),?,?,?),
         'created_at',?
        ),1,?,?)`,
    ).run(
      row.capture_id,row.capture_id,row.source_id,hash??'',
      row.capture_id,row.source_id,hash,mime,row.revision,overrideId,
      row.source_id,mime,overrideId,nowSec,nowIso,nowIso,
    );
  }catch{
    // Lightweight DBs without image UDFs skip image intake silently.
  }
}

export function onFileVersionsDeleted(db:DatabaseSync,captureIds:readonly string[]):void{
  if(!captureIds.length)return;
  const encoded=JSON.stringify([...new Set(captureIds)]);
  if(hasTable(db,'item_chunks')){
    const chunkIds=(db.prepare("SELECT id FROM item_chunks WHERE item_id IN (SELECT value FROM json_each(?))").all(encoded) as Array<{id:string}>).map(r=>String(r.id));
    if(chunkIds.length){
      preserveZeroCopyChunks(db,chunkIds);
      syncFileChunkFtsDelete(db,chunkIds);
      db.prepare('DELETE FROM item_chunks WHERE item_id IN (SELECT value FROM json_each(?))').run(encoded);
    }
  }
  if(hasTable(db,'item_outputs')){
    const artifactIds=(db.prepare("SELECT id FROM item_outputs WHERE item_id IN (SELECT value FROM json_each(?)) AND kind='file_artifact'").all(encoded) as Array<{id:string}>).map(r=>String(r.id));
    if(artifactIds.length&&hasTable(db,'file_control_state')){
      db.prepare("DELETE FROM file_control_state WHERE kind='file_asset' AND item_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(artifactIds));
    }
    db.prepare("DELETE FROM item_outputs WHERE item_id IN (SELECT value FROM json_each(?)) AND kind IN ('file_artifact','file_summary_page','file_snapshot_text','file_snapshot_index','file_review','file_coverage')").run(encoded);
  }
  if(hasTable(db,'pipeline_work_queue')){
    db.prepare("DELETE FROM pipeline_work_queue WHERE item_id IN (SELECT value FROM json_each(?)) AND kind IN ('file_job','file_step')").run(encoded);
  }
  if(hasTable(db,'file_control_state')){
    db.prepare("DELETE FROM file_control_state WHERE item_id IN (SELECT value FROM json_each(?)) AND kind IN ('file_head','file_version','file_diarization_override','file_config_snapshot','file_semantic_withdrawal','file_semantic_call','file_snapshot_input','media_model_intent')").run(encoded);
  }
  if(hasEvidenceLinksTable(db)){
    db.prepare(`DELETE FROM evidence_links WHERE owner_type='${FILE_EVIDENCE_OWNER}' AND target_type='item' AND role='${FILE_EVIDENCE_ROLE}' AND (owner_id IN (SELECT value FROM json_each(?)) OR target_id IN (SELECT value FROM json_each(?)))`).run(encoded,encoded);
  }
}

export function onFileArtifactsDeleted(db:DatabaseSync,artifactIds:readonly string[]):void{
  if(!artifactIds.length)return;
  const encoded=JSON.stringify([...new Set(artifactIds)]);
  if(hasTable(db,'item_chunks')){
    const chunkIds=(db.prepare("SELECT id FROM item_chunks WHERE json_extract(metadata_json,'$.artifact_id') IN (SELECT value FROM json_each(?))").all(encoded) as Array<{id:string}>).map(r=>String(r.id));
    if(chunkIds.length){
      preserveZeroCopyChunks(db,chunkIds);
      syncFileChunkFtsDelete(db,chunkIds);
      db.prepare("DELETE FROM item_chunks WHERE json_extract(metadata_json,'$.artifact_id') IN (SELECT value FROM json_each(?))").run(encoded);
    }
  }
  if(hasTable(db,'file_control_state')){
    db.prepare("DELETE FROM file_control_state WHERE kind='file_asset' AND item_id IN (SELECT value FROM json_each(?))").run(encoded);
  }
  if(hasTable(db,'item_outputs')){
    db.prepare("DELETE FROM item_outputs WHERE kind='file_review' AND revision IN (SELECT value FROM json_each(?))").run(encoded);
  }
}

/** Explicit replacement for `action_chunk_added` trigger. */
export function recordActionChunkChanges(db:DatabaseSync,chunkIds:readonly string[]):void{
  if(!chunkIds.length||!hasTable(db,'action_chunk_changes'))return;
  const stmt=db.prepare('INSERT INTO action_chunk_changes(id) VALUES(?)');
  for(const id of chunkIds)stmt.run(id);
}

/** Explicit replacement for `action_artifact_changed` trigger. */
export function recordActionChunkChangesForArtifacts(db:DatabaseSync,artifactIds:readonly string[]):void{
  if(!artifactIds.length||!hasTable(db,'action_chunk_changes')||!hasTable(db,'item_chunks'))return;
  db.prepare("INSERT INTO action_chunk_changes(id) SELECT id FROM item_chunks WHERE json_extract(metadata_json,'$.artifact_id') IN (SELECT value FROM json_each(?))").run(JSON.stringify([...new Set(artifactIds)]));
}

/** Explicit replacement for `actions_*_deleted` and `actions_related_*_deleted` triggers. */
export function onActionEvidenceDeleted(db:DatabaseSync,evidenceIds:readonly string[]):void{
  if(!evidenceIds.length)return;
  const encoded=JSON.stringify([...new Set(evidenceIds)]);
  if(hasTable(db,'action_proposals')){
    db.prepare(
      `UPDATE action_proposals SET json=json_set(json,'$.related.event',json('{"title":"来源已删除的日程建议","start":null,"end":null,"timeZone":null,"allDay":false,"location":"","description":""}'))
       WHERE json_type(json,'$.related')='object' AND json_extract(json,'$.status') IN ('proposed','approved','dismissed','stale')
         AND EXISTS(SELECT 1 FROM json_each(action_proposals.json,'$.evidence') e JOIN json_each(?) removed ON removed.value=json_extract(e.value,'$.id'))`,
    ).run(encoded);
    db.prepare(
      `UPDATE action_proposals SET json=json_set(json,'$.evidence',json('[]'),'$.version',json_extract(json,'$.version')+1,
        '$.event',CASE WHEN json_extract(json,'$.status') IN ('proposed','approved','dismissed','stale') THEN json('{"title":"来源已删除的日程建议","start":null,"end":null,"timeZone":null,"allDay":false,"location":"","description":""}') ELSE json_extract(json,'$.event') END,
        '$.uncertainty','','$.status',CASE WHEN json_extract(json,'$.status') IN ('proposed','approved','dismissed','stale') THEN 'stale' ELSE json_extract(json,'$.status') END)
       WHERE EXISTS(SELECT 1 FROM json_each(action_proposals.json,'$.evidence') e JOIN json_each(?) removed ON removed.value=json_extract(e.value,'$.id'))`,
    ).run(encoded);
  }
  if(hasTable(db,'pipeline_work_queue')){
    db.prepare("DELETE FROM pipeline_work_queue WHERE kind='action_job' AND item_id IN (SELECT value FROM json_each(?))").run(encoded);
  }
}

/** Explicit replacement for `image_product_publish` and `image_product_retire` triggers. */
export function onImageProductPublished(db:DatabaseSync,itemId:string,now=new Date().toISOString()):void{
  recordUpsertChange(db,itemId,now);
}
export function onImageProductRetired(db:DatabaseSync,itemId:string,now=new Date().toISOString()):void{
  recordSupersedeChange(db,itemId,now);
}

/** Explicit replacement for `artifact_material_revision_change` and `assistant_change_material` triggers. */
export function onMaterialHeadUpdated(
  db:DatabaseSync,
  materialId:string,
  sourceId:string,
  sequence:number,
  revision:string,
  retired:number,
  minVisibleSequence:number,
):void{
  const stale=retired!==0
    ?collectContextArtifactsForMaterials(db,[materialId])
    :collectContextArtifactsForMaterials(db,[materialId],revision);
  if(stale.length)deleteContextArtifacts(db,stale);
  if(sequence>0&&hasTable(db,'assistant_change_log')){
    db.prepare("INSERT INTO assistant_change_log(kind,identity,source_id,object_id,at) VALUES('material',?,?,NULL,?)")
      .run(materialId,sourceId,Date.now());
  }
  if((retired===1||minVisibleSequence>sequence)&&hasTable(db,'pipeline_work_queue')){
    const taskIds=db.prepare("SELECT item_id AS task_id FROM pipeline_work_queue WHERE kind='assistant_change_work' AND json_extract(metadata_json,'$.material_id')=?").all(materialId).map(r=>String(r.task_id));
    if(taskIds.length)retireTaskRecordsByIds(db,taskIds);
    db.prepare("DELETE FROM pipeline_work_queue WHERE kind='assistant_change_work' AND json_extract(metadata_json,'$.material_id')=?").run(materialId);
  }
}

function retireAssistantChangeWorkForFilter(db:DatabaseSync,whereSql:string,params:readonly (string|number)[]):string[]{
  if(!hasTable(db,'pipeline_work_queue'))return [];
  const rows=db.prepare(`SELECT item_id AS task_id,NULLIF(revision,'') AS started_batch FROM pipeline_work_queue WHERE kind='assistant_change_work' AND (${whereSql})`).all(...params) as Array<{task_id:string;started_batch:string|null}>;
  if(!rows.length)return [];
  const ids=new Set<string>();
  const batches:string[]=[];
  for(const row of rows){
    ids.add(row.task_id);
    if(row.started_batch){ids.add(row.started_batch);batches.push(row.started_batch);}
  }
  if(batches.length&&hasTable(db,'jobs')){
    for(const item of db.prepare(
      "SELECT json_extract(input,'$.itemId') AS id FROM jobs WHERE kind='batch.item' AND json_extract(input,'$.batchId') IN (SELECT value FROM json_each(?))",
    ).all(JSON.stringify(batches)) as Array<{id:string|null}>){
      if(item.id)ids.add(item.id);
    }
  }
  const all=[...ids];
  if(all.length)retireTaskRecordsByIds(db,all);
  db.prepare(`DELETE FROM pipeline_work_queue WHERE kind='assistant_change_work' AND (${whereSql})`).run(...params);
  return all;
}

/** Explicit replacement for `assistant_change_archive_forget` trigger on coding `items` delete. */
export function onCodingItemsDeleted(db:DatabaseSync,items:ReadonlyArray<{sourceId:string;externalId:string}>):void{
  const coding=items.filter(i=>i.externalId.startsWith('coding-session:'));
  if(!coding.length||!hasTable(db,'assistant_change_log'))return;
  for(const {sourceId,externalId} of coding){
    const identities=db.prepare("SELECT identity FROM assistant_change_log WHERE kind='original' AND source_id=? AND object_id=?").all(sourceId,externalId).map(r=>String(r.identity));
    if(identities.length){
      const retired=retireAssistantChangeWorkForFilter(db,"json_extract(metadata_json,'$.root') IN (SELECT value FROM json_each(?))",[JSON.stringify(identities)]);
      if(retired.length)reconcileRetiredTaskRecords(db,retired);
    }
    db.prepare("DELETE FROM assistant_change_log WHERE kind='original' AND source_id=? AND object_id=?").run(sourceId,externalId);
  }
}

/** Explicit replacement for `assistant_change_source_deleted` trigger. */
export function onSourceHeadMarkedDeleted(db:DatabaseSync,captureIds:readonly (string|null|undefined)[]):void{
  const unique=[...new Set(captureIds.filter((id):id is string=>typeof id==='string'&&id.length>0))];
  if(!unique.length||!hasTable(db,'pipeline_work_queue'))return;
  const encoded=JSON.stringify(unique);
  const taskIds=db.prepare("SELECT item_id AS task_id FROM pipeline_work_queue WHERE kind='assistant_change_work' AND json_extract(metadata_json,'$.capture_id') IN (SELECT value FROM json_each(?))").all(encoded).map(r=>String(r.task_id));
  if(taskIds.length){
    retireTaskRecordsByIds(db,taskIds);
    reconcileRetiredTaskRecords(db,taskIds);
  }
  db.prepare("DELETE FROM pipeline_work_queue WHERE kind='assistant_change_work' AND json_extract(metadata_json,'$.capture_id') IN (SELECT value FROM json_each(?))").run(encoded);
}

/** GC unreferenced `material_payload` rows in `material_state`. */
export function gcMaterialBlockPayloads(db:DatabaseSync,payloadHashes:readonly string[]):void{
  if(!payloadHashes.length||!hasTable(db,'material_state'))return;
  const unique=[...new Set(payloadHashes.filter(Boolean))];
  if(!unique.length)return;
  const stmt=db.prepare(
    `DELETE FROM material_state WHERE id=? AND kind='material_payload'
     AND NOT EXISTS(SELECT 1 FROM material_state b WHERE b.kind IN ('material_block','material_block_version') AND b.content_text=? AND json_extract(b.metadata_json,'$.source_chunk_id') IS NULL)`,
  );
  for(const hash of unique){
    stmt.run(`mp:${hash}`,hash);
  }
}

export interface PreparedMaterialDeletion {
  readonly materialIds:string[];
  readonly pendingChangeTasks:string[];
  readonly blockVersionIds:number[];
  readonly payloadHashes:string[];
}

/** Explicit replacement for all `material_heads` / `material_revisions` / `material_evidence`
 * / `material_blocks` / `material_block_versions` delete triggers. */
export function onMaterialsDeleted(
  db:DatabaseSync,
  materialIds:readonly string[],
  options:{removeQuestionLinks?:boolean;removeExports?:boolean;skipAnchorRetirement?:boolean}={},
):PreparedMaterialDeletion{
  if(!materialIds.length)return {materialIds:[],pendingChangeTasks:[],blockVersionIds:[],payloadHashes:[]};
  const unique=[...new Set(materialIds)];
  const encoded=JSON.stringify(unique);
  const hasMat=hasTable(db,'material_state');
  const anchorIds=hasMat
    ?db.prepare("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id IN (SELECT value FROM json_each(?))").all(encoded).map(r=>String(r.id))
    :[];
  const blockVersionRows=hasMat
    ?db.prepare("SELECT rowid AS id,content_text AS payload_hash FROM material_state WHERE kind='material_block_version' AND item_id IN (SELECT value FROM json_each(?))").all(encoded) as Array<{id:number;payload_hash:string}>
    :[];
  const blockHashes=hasMat
    ?db.prepare("SELECT DISTINCT content_text AS payload_hash FROM material_state WHERE kind='material_block' AND item_id IN (SELECT value FROM json_each(?))").all(encoded).map(r=>String(r.payload_hash))
    :[];
  const payloadHashes=[...new Set([...blockVersionRows.map(r=>r.payload_hash),...blockHashes])];
  const ctxArtifacts=collectContextArtifactsForMaterials(db,unique);
  if(ctxArtifacts.length)deleteContextArtifacts(db,ctxArtifacts);
  if(anchorIds.length&&!options.skipAnchorRetirement){
    cleanupMemoryDeletionDependencies(db,anchorIds);
    retireOwnerQuestionsForEvidence(db,anchorIds,false,{removeLinks:options.removeQuestionLinks});
    invalidateAssistantCardEvidenceDb(db,anchorIds,true);
    invalidateAssistantCommitmentEvidenceDb(db,anchorIds,true);
    invalidateTaskEvidenceDb(db,anchorIds,true);
  }
  retireOwnerQuestionsForMaterials(db,unique,{removeLinks:options.removeQuestionLinks});
  if(hasTable(db,'items_fts_keys')){
    for(const id of unique)deleteItemFts(db,id,'material');
  }
  if(hasTable(db,'material_state')){
    db.prepare("DELETE FROM material_state WHERE item_id IN (SELECT value FROM json_each(?)) AND kind IN ('material_searchable','material_coding_snapshot','material_coding_relation')").run(encoded);
    if(anchorIds.length){
      db.prepare("DELETE FROM material_state WHERE kind='material_evidence_ctx' AND item_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(anchorIds));
      db.prepare("DELETE FROM material_state WHERE +kind='material_evidence_ctx' AND id IN (SELECT 'mat_ec:'||value FROM json_each(?))").run(JSON.stringify(anchorIds));
    }
  }
  if(hasTable(db,'pipeline_work_queue')){
    db.prepare("DELETE FROM pipeline_work_queue WHERE item_id IN (SELECT value FROM json_each(?)) AND kind='material_index_request'").run(encoded);
  }
  if(hasTable(db,'context_annotations')){
    db.prepare("DELETE FROM context_annotations WHERE target_type='item' AND target_id IN (SELECT value FROM json_each(?))").run(encoded);
  }
  if(hasTable(db,'pipeline_work_queue')){
    const nowIso=new Date().toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
       SELECT 'mat_mr:'||json_extract(metadata_json,'$.job_id'),item_id,'material_mem_revocation',json_extract(metadata_json,'$.revision'),json_extract(metadata_json,'$.job_id'),'{}',1,?,?
       FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id IN (SELECT value FROM json_each(?)) AND json_extract(metadata_json,'$.job_id') IS NOT NULL`,
    ).run(nowIso,nowIso,encoded);
    if(hasTable(db,'memory_input_authorizations')&&hasMat){
      db.prepare(
        `DELETE FROM memory_input_authorizations WHERE EXISTS(
           SELECT 1 FROM material_state h JOIN pipeline_work_queue r ON r.kind='material_memory_request' AND r.item_id=h.item_id
           WHERE h.kind='material_head' AND h.item_id IN (SELECT value FROM json_each(?))
             AND memory_input_authorizations.source_id=h.content_text
             AND memory_input_authorizations.input_key=r.content_text
         )`,
      ).run(encoded);
    }
    db.prepare("DELETE FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id IN (SELECT value FROM json_each(?))").run(encoded);
  }
  if(hasTable(db,'assistant_control_state')){
    const selectionIds=db.prepare(
      "SELECT json_extract(metadata_json,'$.selection_id') AS id FROM assistant_control_state WHERE kind='assistant_onboarding_item' AND content_text IN (SELECT value FROM json_each(?))",
    ).all(encoded).map(r=>r.id).filter((v):v is string=>typeof v==='string'&&v.length>0);
    if(selectionIds.length)retireTaskRecordsByIds(db,selectionIds);
    db.prepare("DELETE FROM assistant_control_state WHERE kind='assistant_onboarding_item' AND content_text IN (SELECT value FROM json_each(?))").run(encoded);
  }
  if(hasTable(db,'outbound_exports')){
    db.prepare("DELETE FROM outbound_exports WHERE kind='outbound_export_item' AND item_id IN (SELECT value FROM json_each(?))").run(encoded);
  }
  const pendingChangeTasks=retireAssistantChangeWorkForFilter(db,"json_extract(metadata_json,'$.material_id') IN (SELECT value FROM json_each(?))",[encoded]);
  if(hasTable(db,'assistant_change_log')){
    db.prepare("DELETE FROM assistant_change_log WHERE kind='material' AND identity IN (SELECT value FROM json_each(?))").run(encoded);
  }
  return {materialIds:unique,pendingChangeTasks,blockVersionIds:blockVersionRows.map(r=>Number(r.id)),payloadHashes};
}

export function finishMaterialsDeletion(db:DatabaseSync,prepared:PreparedMaterialDeletion):void{
  if(prepared.blockVersionIds.length&&hasTable(db,'items_fts_keys')){
    for(const id of prepared.blockVersionIds)deleteItemFts(db,String(id),'material_block');
  }
  if(prepared.payloadHashes.length)gcMaterialBlockPayloads(db,prepared.payloadHashes);
  if(prepared.pendingChangeTasks.length)reconcileRetiredTaskRecords(db,prepared.pendingChangeTasks);
}

/** Explicit replacement for `file_chunks` deletion triggers across cards,
 * commitments, tasks, owner questions, and actions. */
export function onFileChunksDeleted(db:DatabaseSync,chunkIds:readonly string[],options:{removeQuestionLinks?:boolean;captureIds?:readonly string[]}={}):void{
  if(!chunkIds.length)return;
  const unique=[...new Set(chunkIds)];
  onActionEvidenceDeleted(db,unique);
  retireOwnerQuestionsForEvidence(db,unique,false,{removeLinks:options.removeQuestionLinks});
  invalidateTaskEvidenceDb(db,unique,true);
  invalidateAssistantCardEvidenceDb(db,unique,true);
  invalidateAssistantCommitmentEvidenceDb(db,unique,true);
  if(options.captureIds?.length)recordSupersedeChange(db,options.captureIds);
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

/** Explicit replacement for `source_connections` DELETE triggers across cards,
 * commitments, recipe settings, and assistant change feed. */
export function onSourceConnectionDeleted(db:DatabaseSync,sourceId:string):string[]{
  onSourceConnectionDeletedForCards(db,sourceId);
  onSourceConnectionDeletedForCommitments(db,sourceId);
  if(hasTable(db,'memory_control_state')){
    db.prepare("DELETE FROM memory_control_state WHERE kind='memory_recipe_setting' AND item_id=?").run(sourceId);
  }
  const retired=retireAssistantChangeWorkForFilter(db,'content_text=?',[sourceId]);
  if(hasTable(db,'assistant_change_log')){
    db.prepare('DELETE FROM assistant_change_log WHERE source_id=?').run(sourceId);
  }
  return retired;
}

/** Delete a registered `sources` row with explicit dependent retirement. */
export function deleteSourceConnectionInTransaction(db:DatabaseSync,sourceId:string):number{
  const pendingChangeTasks=onSourceConnectionDeleted(db,sourceId);
  const res=hasTable(db,'sources')
    ?db.prepare('DELETE FROM sources WHERE id=?').run(sourceId)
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
  readonly fileArtifactIds:string[];
  readonly materialPlan:PreparedMaterialDeletion;
  readonly anchorIds:string[];
  readonly observationKeys:string[];
}

/** Purge derived copies even if the owning Cordis plugin is disabled.
 * The digest can also cite an input that produced no individual item. */
export function retireBrowsingFootprints(db:DatabaseSync,captureIds:readonly string[]):void {
  if(!captureIds.length||!hasTable(db,'plugin_kv'))return;
  const plugin=BROWSING_FOOTPRINT_PLUGIN_ID,ids=JSON.stringify(captureIds);
  const removed=db.prepare(`DELETE FROM plugin_kv WHERE plugin_id=? AND namespace='items'
    AND json_extract(value_json,'$.evidenceId') IN (SELECT value FROM json_each(?))
    RETURNING json_extract(value_json,'$.id') AS id,json_extract(value_json,'$.date') AS date`).all(plugin,ids);
  if(removed.length)db.prepare("DELETE FROM plugin_kv WHERE plugin_id=? AND namespace='item_index' AND key IN (SELECT value FROM json_each(?))")
    .run(plugin,JSON.stringify(removed.map(row=>row.id)));
  db.prepare(`DELETE FROM plugin_kv WHERE plugin_id=? AND namespace='digests' AND (
    key IN (SELECT value FROM json_each(?)) OR EXISTS(
      SELECT 1 FROM json_each(value_json,'$.evidenceIds') WHERE value IN (SELECT value FROM json_each(?))))`)
    .run(plugin,JSON.stringify(removed.map(row=>row.date)),ids);
}

/** Run explicit pre-delete hooks before executing `DELETE FROM items` inside
 * the caller's transaction. */
export function prepareCaptureDeletion(
  db:DatabaseSync,
  captureIds:readonly string[],
  options:CaptureDeletionPlanOptions={},
):PreparedCaptureDeletion{
  const unique=[...new Set(captureIds)];
  const emptyMat:PreparedMaterialDeletion={materialIds:[],pendingChangeTasks:[],blockVersionIds:[],payloadHashes:[]};
  if(!unique.length)return {captureIds:[],chunkIds:[],fileArtifactIds:[],materialPlan:emptyMat,anchorIds:[],observationKeys:[]};
  retireBrowsingFootprints(db,unique);
  const encoded=JSON.stringify(unique);
  const observationKeys=hasTable(db,'items')&&hasColumn(db,'items','observation_key')
    ?db.prepare('SELECT COALESCE(observation_key,mote_observation_key(payload_json)) AS k FROM items WHERE fingerprint IS NOT NULL AND id IN (SELECT value FROM json_each(?))').all(encoded).map(r=>r.k==null?'':String(r.k)).filter(Boolean)
    :[];
  const chunkIds=hasTable(db,'item_chunks')
    ?db.prepare('SELECT id FROM item_chunks WHERE item_id IN (SELECT value FROM json_each(?))').all(encoded).map(r=>String(r.id))
    :[];
  const fileArtifactIds=hasTable(db,'item_outputs')
    ?db.prepare("SELECT id FROM item_outputs WHERE kind='file_artifact' AND item_id IN (SELECT value FROM json_each(?))").all(encoded).map(r=>String(r.id))
    :[];
  const materialIds=hasEvidenceLinksTable(db)
    ?db.prepare(`SELECT DISTINCT json_extract(metadata_json,'$.material_id') AS material_id FROM evidence_links WHERE +owner_type='${MATERIAL_REV_OWNER}' AND target_type='capture' AND target_id IN (SELECT 'capture:'||value FROM json_each(?))`).all(encoded).map(r=>String(r.material_id))
    :[];
  const anchorIds=materialIds.length&&hasTable(db,'material_state')
    ?db.prepare("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(materialIds)).map(r=>String(r.id))
    :[];
  const allEvidenceIds=[...new Set([...unique,...chunkIds,...anchorIds])];

  // Clean up dependent ctx_artifacts before capture delete.
  deleteContextArtifactsForCaptures(db,unique);
  markContextGroupDirty(db,observationKeys);

  // Scrub action proposals and remove action jobs for deleted captures/chunks.
  onActionEvidenceDeleted(db,[...unique,...chunkIds]);

  // Clean up assistant_change_work / assistant_change_log for deleted captures.
  if(hasTable(db,'pipeline_work_queue')){
    db.prepare("DELETE FROM pipeline_work_queue WHERE kind='assistant_change_work' AND json_extract(metadata_json,'$.capture_id') IN (SELECT value FROM json_each(?))").run(encoded);
  }
  if(hasTable(db,'assistant_change_log')){
    db.prepare("DELETE FROM assistant_change_log WHERE kind='original' AND identity IN (SELECT 'capture:'||value FROM json_each(?))").run(encoded);
  }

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

  // Prepare materials cascaded by removed captures (anchors already handled above).
  const materialPlan=onMaterialsDeleted(db,materialIds,{
    removeQuestionLinks:options.removeQuestionLinks,
    removeExports:options.removeExports,
    skipAnchorRetirement:true,
  });

  if(options.removeAllTargetLinks){
    deleteEvidenceLinksByTarget(db,EVIDENCE_LINK_TARGET.item,allEvidenceIds);
    deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.item,unique);
    if(hasEvidenceLinksTable(db)){
      db.prepare("DELETE FROM evidence_links WHERE (owner_type='capture' AND owner_id IN (SELECT value FROM json_each(?))) OR (target_type='capture' AND target_id IN (SELECT value FROM json_each(?)))").run(encoded,encoded);
    }
  }

  if(options.removeExports&&hasTable(db,'outbound_exports')){
    db.prepare("DELETE FROM outbound_exports WHERE kind='outbound_export_item' AND item_id IN (SELECT value FROM json_each(?))").run(JSON.stringify([...unique,...materialIds]));
  }

  return {captureIds:unique,chunkIds,fileArtifactIds,materialPlan,anchorIds,observationKeys};
}

/** Run post-delete cleanup and reconciliation after `DELETE FROM items` inside
 * the same transaction. */
export function finishCaptureDeletion(db:DatabaseSync,prepared:PreparedCaptureDeletion):void{
  if(!prepared.captureIds.length)return;
  const encoded=JSON.stringify(prepared.captureIds);
  // Replaced perception_capture_delete trigger
  if(hasTable(db,'pipeline_work_queue')){
    db.prepare("DELETE FROM pipeline_work_queue WHERE item_id IN (SELECT value FROM json_each(?)) AND kind IN ('perception_job','image_input','image_attachment_intent')").run(encoded);
  }
  if(hasTable(db,'item_outputs')){
    db.prepare("DELETE FROM item_outputs WHERE item_id IN (SELECT value FROM json_each(?)) AND kind IN ('perception_result','image_product')").run(encoded);
  }
  if(hasTable(db,'file_control_state')){
    db.prepare("DELETE FROM file_control_state WHERE item_id IN (SELECT value FROM json_each(?)) AND kind IN ('image_intake_override','image_exclusion','media_model_intent','file_config_snapshot')").run(encoded);
  }
  // Replaced material_capture_delete trigger (delete materials before chunks so zero-copy copy-on-delete only fires for surviving materials).
  if(prepared.materialPlan.materialIds.length){
    deleteMaterialsRows(db,prepared.materialPlan.materialIds);
  }
  finishMaterialsDeletion(db,prepared.materialPlan);
  // Replaced file_version_artifacts_cascade / file_artifact_reviews_cascade triggers & FK cascades.
  onFileVersionsDeleted(db,prepared.captureIds);
  onFileArtifactsDeleted(db,prepared.fileArtifactIds);
}

/** Delete `memory_batch` rows' `evidence_links` and `memory_phase_drafts`. */
export function deleteMemoryBatchLinks(db:DatabaseSync,batchIds:readonly string[]):void{
  if(!batchIds.length)return;
  const unique=[...new Set(batchIds)];
  deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.memoryBatch,unique);
  if(hasTable(db,'memory_phase_drafts')){
    db.prepare("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(unique));
  }
}

/** Explicit replacement for `memory_phase_batch_retired` / `memory_phase_batch_completed` triggers. */
export function onMemoryBatchChanged(db:DatabaseSync,batchId:string,jobId:string,status:string,privateRetired=false):void{
  if(!hasTable(db,'memory_phase_drafts'))return;
  if(status==='superseded'||privateRetired){
    db.prepare("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=?").run(batchId);
    return;
  }
  if(status==='completed'){
    db.prepare("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=? AND revision='review'").run(batchId);
    if(hasTable(db,'memory_batches')){
      const activeSibling=db.prepare(
        "SELECT 1 FROM memory_batches WHERE job_id=? AND json_extract(json,'$.status') IN ('pending','running','failed') LIMIT 1",
      ).get(jobId);
      if(!activeSibling){
        db.prepare("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id IN (SELECT id FROM memory_batches WHERE job_id=?)").run(jobId);
      }
    }
  }
}

/** Explicit replacement for `memory_phase_job_retired` trigger. */
export function onMemoryJobChanged(db:DatabaseSync,jobId:string,status:string):void{
  if(!['cancelled','completed','superseded'].includes(status))return;
  if(!hasTable(db,'memory_phase_drafts')||!hasTable(db,'memory_batches'))return;
  db.prepare("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id IN (SELECT id FROM memory_batches WHERE job_id=?)").run(jobId);
}

/** Explicit replacement for `memory_phase_job_deleted` trigger. */
export function onExecutionJobsDeleted(db:DatabaseSync,stepIds:readonly string[]):void{
  if(!stepIds.length)return;
  const ids=JSON.stringify([...new Set(stepIds)]);
  if(hasTable(db,'memory_phase_drafts'))db.prepare("DELETE FROM memory_phase_drafts WHERE +kind='memory_phase_output' AND id IN (SELECT 'mpo:'||value FROM json_each(?))").run(ids);
  if(stepIds.some(id=>id.startsWith('lifecycle:'))&&hasTable(db,'memory_control_state'))
    db.prepare("DELETE FROM memory_control_state WHERE kind='mem_int_delivery' AND content_text IN (SELECT value FROM json_each(?))").run(ids);
}

/** Explicit replacement for `memory_phase_late_insert` trigger. */
export function assertMemoryPhaseAuthority(db:DatabaseSync,batchId:string):void{
  if(!hasTable(db,'memory_batches')||!hasTable(db,'memory_jobs'))return;
  const ok=db.prepare(
    `SELECT 1 FROM memory_batches b JOIN memory_jobs j ON j.id=b.job_id
     WHERE b.id=?
       AND json_extract(b.json,'$.status') NOT IN ('superseded','completed')
       AND coalesce(json_extract(b.json,'$.privateRetired'),0)=0
       AND json_extract(j.json,'$.status') NOT IN ('cancelled','paused','superseded')`,
  ).get(batchId);
  if(!ok)throw new Error('Memory phase authority retired');
}

/** Delete `memory_job` rows' `evidence_links`. */
export function deleteMemoryJobLinks(db:DatabaseSync,jobIds:readonly string[]):void{
  deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.memoryJob,jobIds);
}

/** Explicit replacement for `working_memories_conv_delete` trigger. */
export function deleteWorkingMemoryForConversation(db:DatabaseSync,conversationId:string):void{
  if(!hasTable(db,'runtime_state'))return;
  db.prepare('DELETE FROM runtime_state WHERE key=?').run(`wm:${conversationId}`);
}
