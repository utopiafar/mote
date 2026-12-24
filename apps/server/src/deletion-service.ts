import {BROWSING_FOOTPRINT_PLUGIN_ID} from '@mote/shared/browsing-footprint';
import {detachMaterialChunks,eraseMaterialContent} from './material-retirement.js';
import {retireCommitmentEvents} from './assistant-commitment-storage.js';
import {retireCardEvidence} from './assistant-card-storage.js';
import {retireOwnerQuestions} from './owner-questions-schema.js';
import {deleteTaskRecordsByIds,retireTaskRecordsByIds} from './task-evidence.js';
import {materialAnchors} from './evidence-dependencies.js';
import {invalidateEvidenceHistory} from './evidence-history.js';
import type {PgDatabase,PgTransaction} from './pg-database.js';
import type {InvalidationCoordinator} from './invalidation-coordinator.js';
import {ingestSourcePrecedence} from './ingest-pipeline.js';
import {dirtyObservationGroups,lockEvidence,removeArtifacts,writeChanges} from './pg-evidence.js';
import {revokeMemoryEvidence} from './memory-evidence-revocation.js';
import {ACTIONS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {StoreError} from './store-error.js';

// Scrub proposal bodies and their quotes in the deletion transaction, even
// when no client subsequently opens the action. Keep claimed effect receipts.
async function retireActionEvidence(db:PgDatabase,tx:PgTransaction,ids:readonly string[]){
  if(!ids.length)return;
  await lockEvidence(tx,['actions:proposals']);
  const event={title:'来源已删除的日程建议',start:null,end:null,timeZone:null,allDay:false,location:'',description:''};
  const changed=await tx.run(`UPDATE action_proposals SET json=(
    CASE WHEN json->>'status' IN ('proposed','approved','dismissed','stale') THEN
      (CASE WHEN jsonb_typeof(json->'related')='object' THEN jsonb_set(json,'{related,event}',$2::jsonb) ELSE json END - 'message')
      ||jsonb_build_object('event',$2::jsonb,'status','stale')
    ELSE json END
    ||jsonb_build_object('evidence','[]'::jsonb,'version',(json->>'version')::bigint+1,'uncertainty',''))
    WHERE EXISTS(SELECT FROM jsonb_array_elements(json->'evidence') e WHERE e->>'id'=ANY($1::text[]))`,[ids,event]);
  await tx.run("DELETE FROM pipeline_work_queue WHERE kind='action_job' AND item_id=ANY($1)",[ids]);
  if(changed.changes)await bumpProjectionRevision(db,ACTIONS_REVISION);
}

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
  readonly preserveDialogue?: boolean;
  readonly gcAssets?: boolean;
}

export interface DeletionServiceOptions {
  readonly now?: () => string;
  readonly invalidation?: InvalidationCoordinator;
  readonly beforeHide?: (evidenceIds: readonly string[],mode:'hide'|'release',preserveDialogue:boolean) => Promise<Record<string,string>>;
}

type Target={itemIds?:readonly string[];captureIds?:readonly string[];materialIds?:readonly string[];sourceIds?:readonly string[]};
type Id={id:string};
type Original=Id&{observation_key:string|null;asset_hash:string|null;fingerprint:string|null};

// Expiry can remove only part of an owner's rejection. Rebuild identity from
// the surviving edges and discard every copied quote, including mixed quotes.
async function pruneRejections(tx:PgTransaction,ids:readonly string[]){
  const rows=await tx.all<Id>(`SELECT id FROM memory_deletions WHERE id IN (
    SELECT owner_id FROM evidence_links WHERE owner_type='memory_deletion' AND target_type='item' AND target_id=ANY($1)
  ) ORDER BY id FOR UPDATE`,[ids]);
  if(!rows.length)return;
  const affected=rows.map(r=>r.id);
  await tx.run(`DELETE FROM evidence_links WHERE owner_type='memory_deletion' AND owner_id=ANY($1)
    AND target_type='item' AND target_id=ANY($2)`,[affected,ids]);
  await tx.run(`WITH remaining AS (
      SELECT owner_id,target_id,metadata_json FROM evidence_links WHERE owner_type='memory_deletion' AND owner_id=ANY($1)
    ) UPDATE memory_deletions m SET json=json||jsonb_build_object(
      'dependencies',ARRAY(SELECT DISTINCT target_id FROM remaining WHERE owner_id=m.id ORDER BY target_id),
      'originKeys',ARRAY(SELECT DISTINCT k FROM remaining r CROSS JOIN LATERAL jsonb_array_elements_text(r.metadata_json->'originKeys') k
        WHERE r.owner_id=m.id ORDER BY k),
      'lineageKeys',ARRAY(SELECT DISTINCT k FROM remaining r CROSS JOIN LATERAL jsonb_array_elements_text(r.metadata_json->'lineageKeys') k
        WHERE r.owner_id=m.id ORDER BY k),'originalTexts','[]'::jsonb) WHERE m.id=ANY($1)`,[affected]);
  await tx.run(`DELETE FROM memory_deletions WHERE id=ANY($1) AND json->'dependencies'='[]'::jsonb`,[affected]);
}

export class DeletionService {
  constructor(private readonly db:PgDatabase,private readonly options:DeletionServiceOptions={}){}

  private async promote(tx:PgTransaction,ids:string[]){
    const promoted:string[]=[];
    for(const id of ids){
      const siblings=await tx.all<Id&{source_kind:string}>(`SELECT id,source_kind FROM items WHERE canonical_item_id=$1
        AND deleted_at IS NULL AND NOT privacy_excluded AND id<>ALL($2)
        ORDER BY observed_at,source_id,id FOR UPDATE`,[id,ids]);
      siblings.sort((a,b)=>ingestSourcePrecedence(a.source_kind)-ingestSourcePrecedence(b.source_kind));
      if(!siblings.length)continue;
      const winner=siblings[0].id;
      await tx.run('UPDATE items SET canonical_item_id=nullif($2,id),updated_at=now() WHERE canonical_item_id=$1',[id,winner]);
      promoted.push(winner);
    }
    await writeChanges(tx,promoted,'upsert');
    return promoted;
  }

  async releaseOriginalAsset(target:Target,options:{gcAssets?:boolean}={}):Promise<ReleaseAssetResult>{
    return this.db.transaction(async tx=>{
      const ids=[...new Set([...(target.itemIds??[]),...(target.captureIds??[])])];
      await lockEvidence(tx,ids);
      const rows=await tx.all<Original>('SELECT i.id,i.fingerprint,coalesce(i.asset_hash,f.asset_hash) asset_hash FROM items i LEFT JOIN files f ON f.id=i.id WHERE i.id=ANY($1) AND coalesce(i.asset_hash,f.asset_hash) IS NOT NULL AND i.deleted_at IS NULL FOR UPDATE OF i',[ids]);
      const released=rows.map(r=>r.id);
      await tx.run('UPDATE items SET asset_hash=NULL,updated_at=now() WHERE id=ANY($1)',[released]);
      await tx.run('UPDATE files SET asset_hash=NULL WHERE id=ANY($1)',[released]);
      await tx.run("UPDATE file_control_state SET content_text='',metadata_json=metadata_json-'object_hash' WHERE kind='file_version' AND item_id=ANY($1)",[released]);
      await tx.run('DELETE FROM asset_references WHERE owner_id=ANY($1)',[released]);
      await tx.run("DELETE FROM pipeline_work_queue WHERE item_id=ANY($1) AND kind IN ('image_input','perception_job')",[released]);
      await writeChanges(tx,released,'upsert');
      if(released.length)await bumpProjectionRevision(this.db,'library');
      return {releasedItemIds:released,releasedCaptureIds:rows.filter(r=>r.fingerprint).map(r=>r.id),
        freedAssetHashes:options.gcAssets===false?[]:await this.gc(tx,rows)};
    });
  }

  private async gc(tx:PgTransaction,rows:Original[]){
    const freed=await tx.all<{hash:string}>(`DELETE FROM assets a WHERE hash=ANY($1)
      AND NOT EXISTS(SELECT FROM items WHERE asset_hash=a.hash)
      AND NOT EXISTS(SELECT FROM file_control_state WHERE content_text=a.hash OR metadata_json->>'objectHash'=a.hash)
      AND NOT EXISTS(SELECT FROM files WHERE asset_hash=a.hash)
      AND NOT EXISTS(SELECT FROM asset_pins WHERE asset_hash=a.hash)
      AND NOT EXISTS(SELECT FROM asset_references WHERE asset_hash=a.hash)
      AND NOT EXISTS(SELECT FROM item_outputs WHERE content_text=a.hash)
      AND NOT EXISTS(SELECT FROM material_state WHERE metadata_json->>'asset_hash'=a.hash) RETURNING hash`,[rows.map(r=>r.asset_hash)]);
    return freed.map(r=>r.hash);
  }
  gcOrphanAssets(){
    return this.db.transaction(async tx=>this.gc(tx,await tx.all<Original>('SELECT hash AS asset_hash FROM assets')));
  }

  private async remove(target:Target,mode:'hide'|'delete'|'forget',options:HardDeleteOptions&{retireReminders?:boolean}={}){
    return this.db.transaction(async tx=>{
      const sources=[...target.sourceIds??[]];
      await tx.query('SELECT id FROM sources WHERE id=ANY($1) ORDER BY id FOR UPDATE',[sources]);
      const requested=[...new Set([...(target.itemIds??[]),...(target.captureIds??[])])];
      await lockEvidence(tx,requested);
      const rows=await tx.all<Original>(`SELECT id,observation_key,asset_hash,fingerprint FROM items
        WHERE (id=ANY($1) OR source_id=ANY($2)) ${mode==='hide'?'AND deleted_at IS NULL':''} ORDER BY id FOR UPDATE`,[requested,sources]);
      // Take the parent lock before looking for children. A concurrent publication must
      // hold a parent share lock, so it either precedes this scan or sees the tombstone.
      const parents=rows.map(r=>r.id);
      const children=await tx.all<Original>(`WITH RECURSIVE descendants(id) AS (
        SELECT unnest($1::text[]) UNION SELECT e.target_id FROM descendants d JOIN evidence_links e
          ON e.owner_type='file' AND e.owner_id=d.id AND e.target_type='item' AND e.role='file_evidence'
      ) SELECT i.id,i.observation_key,i.asset_hash,i.fingerprint FROM items i JOIN descendants d ON d.id=i.id
        WHERE i.id<>ALL($1) ORDER BY i.id FOR UPDATE OF i`,[parents]);
      rows.push(...children);
      const ids=rows.map(r=>r.id);
      const materialIds=(await tx.all<Id>(`SELECT item_id id FROM material_state WHERE kind='material_head' AND
        (item_id=ANY($1) OR content_text=ANY($2) OR item_id IN (SELECT metadata_json->>'material_id' FROM evidence_links
          WHERE owner_type='material_rev' AND target_type='capture' AND target_id=ANY($3))) FOR UPDATE`,
        [target.materialIds??[],sources,ids.flatMap(id=>[id,'capture:'+id])])).map(r=>r.id);
      const related=await tx.all<Id>(`SELECT id FROM item_chunks WHERE item_id=ANY($1)
        UNION SELECT content_text FROM material_state WHERE kind='material_evidence' AND item_id=ANY($2)
        UNION SELECT id FROM changes WHERE id=ANY($3) AND operation='delete' AND $5
        UNION SELECT id FROM conversation_retired_roots WHERE id=ANY($3) OR json#>>'{scope,sourceId}'=ANY($4) OR json->>'materialId'=ANY($2)
        UNION SELECT id FROM memory_provider_evidence_revocations WHERE json ? 'releasedOriginal'
         AND (id=ANY($3) OR json#>>'{releasedOriginal,record,provenance,sourceId}'=ANY($4)
              OR json#>>'{releasedOriginal,materialId}'=ANY($2))`,[ids,materialIds,requested,sources,mode==='forget']);
      const all=[...new Set([...ids,...related.map(r=>r.id)])];
      const anchors=await materialAnchors(tx,all);
      const anchorIds=anchors.map(r=>r.id);
      if(anchorIds.length){
        const known=new Set(all);
        all.push(...anchorIds.filter(id=>!known.has(id)));
      }
      // A day digest can include uncited originals. Erase the saved
      // analysis in the same transaction even when its plugin is disabled.
      await tx.run(`WITH removed AS (
          DELETE FROM plugin_kv WHERE plugin_id=$1 AND namespace='items'
            AND value_json->>'evidenceId'=ANY($2::text[])
          RETURNING value_json->>'id' AS id,value_json->>'date' AS day
        )
        DELETE FROM plugin_kv WHERE plugin_id=$1 AND (
          (namespace='item_index' AND key IN (SELECT id FROM removed)) OR
          (namespace='digests' AND (key IN (SELECT day FROM removed) OR (value_json->'evidenceIds') ?| $2::text[])))`,
        [BROWSING_FOOTPRINT_PLUGIN_ID,ids]);
      const artifacts=await removeArtifacts(tx,[],all);
      const fileOutputs=await tx.all<Id>("SELECT id FROM item_outputs WHERE kind='file_artifact' AND item_id=ANY($1)",[ids]);
      all.push(...fileOutputs.map(r=>r.id));
      all.push(...artifacts);
      const preservedMemoryIds:string[]=[];
      const preserveDialogue=mode==='hide'||mode==='delete'&&!!options.preserveDialogue;
      let retained:Record<string,string>|undefined;
      let retiredMemoryIds:string[]=[];
      let removedEvidenceLinks=0;
      if(mode==='hide'||options.retireMemories===false){
        retained=await this.options.beforeHide?.(all,mode==='hide'?'hide':'release',preserveDialogue);
        preservedMemoryIds.push(...(await tx.all<Id>("SELECT DISTINCT owner_id id FROM evidence_links WHERE owner_type='memory' AND target_id=ANY($1)",[all])).map(r=>r.id));
      }else{
        // Count direct links before revocation consumes them. Serializing by
        // owner prevents two simultaneous removals both seeing a surviving link.
        const direct=await tx.all<Id>(`SELECT m.id FROM memories m JOIN evidence_links d ON m.id=d.owner_id
          WHERE d.owner_type='memory' AND d.target_type IN ('item','capture','ctx_artifact')
            AND d.target_id=ANY($1) AND d.role IN ('evidence','artifact_dep')
          ORDER BY m.id FOR UPDATE OF m,d`,[all]);
        removedEvidenceLinks=direct.length;
        if(mode==='delete'&&direct.length){
          // An ordinary item purge may detach a corroborating link if another
          // original still supports the record. Never detach a frozen citation
          // or an artifact dependency, or retain a record on privacy forget.
          await tx.run(`DELETE FROM evidence_links d USING memories m
            WHERE d.owner_type='memory' AND d.owner_id=m.id AND d.owner_id=ANY($1)
              AND d.target_id=ANY($2) AND d.target_type IN ('item','capture') AND d.role='evidence'
              AND NOT (m.json ?| ARRAY['evidenceIds','evidence','evidenceRanges'])
              AND EXISTS (SELECT FROM evidence_links r JOIN items i ON i.id=r.target_id
                WHERE r.owner_type='memory' AND r.owner_id=d.owner_id AND r.target_type IN ('item','capture')
                  AND r.role='evidence' AND r.target_id<>ALL($2) AND NOT i.privacy_excluded AND i.deleted_at IS NULL)`,
            [direct.map(row=>row.id),all]);
        }
        retiredMemoryIds=await revokeMemoryEvidence(this.db,all,true);
      }
      // A release receipt must bind to a still-current Material revision.
      // Retire its anchors only after collecting the permitted fingerprints,
      // in the same transaction as the removal and provider revocation.
      if(anchorIds.length)await tx.run(`UPDATE material_state SET current=false,updated_at=now()
        WHERE kind='material_evidence' AND content_text=ANY($1)`,[anchorIds]);
      await invalidateEvidenceHistory(this.db,[...all,...retiredMemoryIds,...materialIds],
        preserveDialogue?'retired':true,retained);
      const links=await tx.all<{owner_type:string;owner_id:string}>(`SELECT DISTINCT owner_type,owner_id FROM evidence_links
        WHERE target_id=ANY($1) OR (target_type='source' AND target_id=ANY($2))`,[[...all,...retiredMemoryIds,...materialIds],sources]);
      const owners=(...types:string[])=>[...new Set(links.filter(l=>types.includes(l.owner_type)).map(l=>l.owner_id))];
      const retiredQuestionIds=owners('owner_question');
      const retiredCommitmentEventIds=owners('assistant_commitment_event','assistant_commitment');
      await retireCommitmentEvents(this.db,[...all,...retiredMemoryIds,...materialIds],sources,mode!=='hide');
      const hide=mode==='hide';
      const cards=hide&&options.retireReminders===false?[]:await retireCardEvidence(this.db,[...all,...retiredMemoryIds,...materialIds],sources,!hide,hide);
      const retiredCardIds=hide?cards:owners('assistant_card');
      const tasks=await retireTaskRecordsByIds(this.db,owners('task'),{activeOnly:hide});
      const retiredTaskIds=hide?tasks.map(row=>row.id):owners('task');
      await retireActionEvidence(this.db,tx,all);
      await retireOwnerQuestions(this.db,retiredQuestionIds);
      if(mode==='forget'){
        await tx.run(`DELETE FROM assistant_cards c WHERE c.id=ANY($1) AND NOT EXISTS (
          SELECT 1 FROM assistant_card_versions v WHERE v.card_id=c.id AND v.private_json IS NOT NULL)`,[retiredCardIds]);
        await tx.run('DELETE FROM assistant_commitment_events WHERE event_id=ANY($1)',[retiredCommitmentEventIds]);
        await tx.run('DELETE FROM owner_questions WHERE id=ANY($1)',[retiredQuestionIds]);
        await deleteTaskRecordsByIds(this.db,retiredTaskIds);
        const rejected=owners('memory_deletion');
        await tx.run('DELETE FROM memory_deletions WHERE id=ANY($1)',[rejected]);
        await tx.run("DELETE FROM evidence_links WHERE owner_type='memory_deletion' AND owner_id=ANY($1)",[rejected]);
        await tx.run("DELETE FROM assistant_card_feedback WHERE seq IN (SELECT feedback_seq FROM assistant_card_feedback_evidence WHERE evidence_id=ANY($1))",[all]);
      }else{
        if(mode==='delete'&&options.retireMemories!==false)await pruneRejections(tx,all);
      }
      const promotedItemIds=await this.promote(tx,ids);
      await dirtyObservationGroups(tx,rows.flatMap(r=>r.observation_key?[r.observation_key]:[]));
      // The source head timestamp orders producer observations. Deletion
      // must not replace that time with the server clock.
      await tx.run("UPDATE connector_sync_state SET current=false WHERE kind='source_head' AND content_text=ANY($1)",[ids]);
      // Invalidate the group's digest before removing its last original.
      // Discovery can retire an empty group without retaining the removed
      // member's private queue payload or requiring a surviving member.
      await tx.run(`UPDATE pipeline_work_queue d SET current=false
        FROM pipeline_work_queue g JOIN pipeline_work_queue gone
          ON gone.kind='mo_input' AND gone.revision=g.revision
          AND gone.content_text=g.metadata_json->>'group_json'
        WHERE gone.item_id=ANY($1) AND g.kind='mo_group'
          AND d.kind='mo_digest' AND d.item_id=g.content_text`,[all]);
      await tx.run(`DELETE FROM pipeline_work_queue WHERE item_id=ANY($1)
        OR (kind='material_index_request' AND item_id=ANY($2))`,[all,materialIds]);
      await tx.run("DELETE FROM runtime_state WHERE key=ANY($1)",[ids.map(id=>'mobile-layout:'+id)]);
      await tx.run("UPDATE memory_input_authorizations SET authorized=false,revoked_at=now() WHERE capture_id=ANY($1)",[ids]);
      await tx.run("UPDATE jobs SET active=false,state='superseded',fence=NULL,payload_json=NULL,result_json=NULL,input='{}' WHERE subject_item_id=ANY($1)",[all]);
      let removedExports=0;
      if(mode==='hide'){
        await tx.run('UPDATE items SET deleted_at=now(),updated_at=now(),canonical_item_id=NULL WHERE id=ANY($1)',[ids]);
        // Hiding a member fences every published revision but leaves the
        // identity available for a CAS rebuild from the surviving members.
        await tx.run(`UPDATE material_state SET metadata_json=metadata_json||jsonb_build_object(
          'min_visible_sequence',greatest(coalesce((metadata_json->>'min_visible_sequence')::int,1),(metadata_json->>'sequence')::int+1))
          WHERE kind='material_head' AND item_id=ANY($1)`,[materialIds]);
      }else{
        await tx.run("DELETE FROM item_outputs WHERE item_id=ANY($1) AND kind<>'ctx_artifact'",[all]);
        // A physical worker may still hold an accepted request. Detach
        // and erase all evidence and execution inputs, keeping only the
        // scoped cleanup address until that worker confirms erasure.
        await tx.run(`UPDATE file_control_state SET item_id=id,revision='cleanup',
          metadata_json=jsonb_build_object('state','cleanup','request_id',metadata_json->'request_id',
            'scope',metadata_json->'scope','configuration',metadata_json->'configuration',
            'stage',metadata_json->'stage','supported',metadata_json->'supported','input','{}',
            'capture_id','','step_id','','generation','','issued_attempt',0)
          WHERE item_id=ANY($1) AND kind='media_execution_call'`,[all]);
        await tx.run('DELETE FROM file_control_state WHERE item_id=ANY($1)',[all]);
        await tx.run("DELETE FROM file_uploads WHERE metadata_json#>>'{ack,id}'=ANY($1) OR source_id=ANY($2)",[ids,sources]);
        await eraseMaterialContent(tx,materialIds);
        await detachMaterialChunks(tx,ids);
        await tx.run('DELETE FROM materials WHERE id=ANY($1)',[materialIds]);
        await tx.run('DELETE FROM asset_references WHERE owner_id=ANY($1)',[all]);
        await tx.run('DELETE FROM context_annotations WHERE target_id=ANY($1)',[[...all,...sources,...materialIds]]);
        removedExports=(await tx.run('DELETE FROM outbound_exports WHERE item_id=ANY($1)',[[...all,...sources,...materialIds]])).changes;
        // A normal release retains the ID-only task lineage for later
        // erasure. Its input and result bodies have already been cleared.
        removedEvidenceLinks+=(await tx.run(`DELETE FROM evidence_links WHERE
          (target_id=ANY($1) AND ($2 OR owner_type NOT IN ('memory','memory_deletion'))
            AND NOT ($4 AND owner_type='task' AND role='evidence'))
          OR (owner_id=ANY($1) AND owner_type IN ('capture','item','file','ctx_artifact','material_anchor'))
          OR (owner_type='material_rev' AND metadata_json->>'material_id'=ANY($3))`,
          [[...all,...all.map(id=>'capture:'+id),...materialIds,...retiredMemoryIds],options.retireMemories!==false,materialIds,preserveDialogue])).changes;
        await tx.run('DELETE FROM items WHERE id=ANY($1)',[ids]);
        if(mode==='forget'){
          await tx.run("DELETE FROM connector_sync_state WHERE item_id=ANY($1) OR content_text=ANY($2)",[sources,ids]);
          await tx.run("DELETE FROM coding_session_events WHERE source_id=ANY($1)",[sources]);
          await tx.run("DELETE FROM coding_session_revisions WHERE source_id=ANY($1)",[sources]);
          await tx.run("DELETE FROM sources WHERE id=ANY($1)",[sources]);
        }
      }
      await writeChanges(tx,ids,'delete');
      const freedAssetHashes=mode==='hide'||options.gcAssets===false?[]:await this.gc(tx,rows);
      const event={captureIds:ids,materialIds,memoryIds:retiredMemoryIds,sourceId:sources[0]};
      if(all.length||sources.length||materialIds.length){
        if(!this.options.invalidation)await bumpProjectionRevision(this.db,'library','assistant','ideas-base');
        else if(mode==='forget')await this.options.invalidation.onItemsForgotten(event);
        else await this.options.invalidation.onItemsDeleted(event);
      }
      return {deletedItemIds:ids,forgottenCaptureIds:rows.filter(r=>r.fingerprint).map(r=>r.id),
        forgottenMaterialIds:materialIds,forgottenSourceIds:sources,promotedItemIds,removedEvidenceLinks,
        retiredMemoryIds,freedAssetHashes,retiredTaskIds,retiredQuestionIds,retiredCardIds,preservedMemoryIds,
        retiredCommitmentEventIds,removedExports};
    });
  }
  async normalDelete(target:Target,options:{retireReminders?:boolean;sourceId?:string}={}):Promise<NormalDeleteResult>{
    const result=await this.remove(target,'hide',options);
    return {...result,hiddenCaptureIds:result.forgottenCaptureIds,hiddenItemIds:result.deletedItemIds};
  }
  privacyForget(target:Target,options:HardDeleteOptions={}):Promise<PrivacyForgetResult>{
    return this.remove(target,'forget',{...options,retireMemories:true});
  }
  async softDeleteItem(id:string){
    const r=await this.normalDelete({itemIds:[id]});
    return {deleted:!!r.hiddenItemIds.length,promotedItemId:r.promotedItemIds[0]};
  }
  async restoreItem(id:string){
    return this.db.transaction(async tx=>{
      await lockEvidence(tx,[id]);
      const restored=await tx.run('UPDATE items SET deleted_at=NULL,updated_at=now() WHERE id=$1 AND deleted_at IS NOT NULL',[id]);
      if(!restored.changes)return false;
      await writeChanges(tx,[id],'upsert');
      await bumpProjectionRevision(this.db,'library','ideas-base');
      return true;
    });
  }
  hardDeleteItem(id:string,options?:HardDeleteOptions){return this.hardDeleteItems([id],options);}
  hardDeleteItems(ids:readonly string[],options?:HardDeleteOptions):Promise<DeletionResult>{
    return this.remove({itemIds:ids},'delete',options);
  }
  hardDeleteSource(sourceId:string,options?:HardDeleteOptions):Promise<DeletionResult>{
    return this.remove({sourceIds:[sourceId]},'forget',options);
  }
  async purgeItemsInTransaction(ids:readonly string[],options:{gcAssets?:boolean;removeAllTargetLinks?:boolean}={}){
    if(!this.db.inTransaction)throw new StoreError('Evidence deletion requires a transaction');
    const r=await this.hardDeleteItems(ids,{gcAssets:options.gcAssets,retireMemories:options.removeAllTargetLinks});
    return {deletedIds:r.deletedItemIds,freedAssetHashes:r.freedAssetHashes};
  }
}
