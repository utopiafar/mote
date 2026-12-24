import {revokeMemoryEvidence} from './memory-evidence-revocation.js';
import {allocateSequence,type PgDatabase,type PgTransaction} from './pg-database.js';
import {lockEvidence,removeArtifacts} from './pg-evidence.js';
import {ASSISTANT_REVISION,bumpProjectionRevision,IDEAS_BASE_REVISION,LIBRARY_REVISION,lockProjectionRevisions} from './projection-revisions.js';

async function withdrawArtifacts(db:PgDatabase,tx:PgTransaction,id:string,exceptRevision?:string){
  const linked=await tx.all<{owner_id:string}>(`SELECT owner_id FROM evidence_links WHERE owner_type='ctx_artifact'
    AND target_type='material' AND target_id=$1 AND role LIKE 'material:%'
    AND ($2::text IS NULL OR role<>'material:'||$2)`,[id,exceptRevision??null]);
  if(linked.length)await revokeMemoryEvidence(db,await removeArtifacts(tx,linked.map(row=>row.owner_id)),false);
}

async function withdrawWork(tx:PgTransaction,id:string,erase=false){
  const removed=await tx.all<{item_id:string;revision:string}>(`DELETE FROM pipeline_work_queue
    WHERE kind='assistant_change_work' AND metadata_json->>'material_id'=$1 RETURNING item_id,revision`,[id]);
  const tasks=removed.map(r=>r.item_id);
  if(erase){
    const batches=removed.map(r=>r.revision).filter(Boolean);
    const children=await tx.all<{id:string}>(`SELECT input->>'itemId' AS id FROM jobs
      WHERE kind='batch.item' AND input->>'batchId'=ANY($1::text[])`,[batches]);
    const selections=await tx.all<{id:string}>(`DELETE FROM assistant_control_state WHERE kind='assistant_onboarding_item'
      AND content_text=$1 RETURNING metadata_json->>'selection_id' AS id`,[id]);
    tasks.push(...batches,...children.map(r=>r.id),...selections.map(r=>r.id));
  }
  if(tasks.length)await tx.run(`UPDATE task_records SET state='stale',revision=revision+1,
    input_json=NULL,result_json=NULL,updated_at=now() WHERE id=ANY($1::text[])`,[tasks]);
}

export async function onMaterialHeadUpdated(db:PgDatabase,id:string,sourceId:string,sequence:number,revision:string,retired:number,minVisibleSequence:number){
  await db.transaction(async tx=>{
    // Revoking linked artifacts can also bump projections. Claim the journal first.
    if(sequence>0)await tx.run(`INSERT INTO assistant_change_log(seq,kind,identity,source_id,at)
      VALUES($1,'material',$2,$3,clock_timestamp())`,[await allocateSequence(tx,'assistant_change_log'),id,sourceId]);
    await withdrawArtifacts(db,tx,id,retired?undefined:revision);
    if(retired||minVisibleSequence>sequence)await withdrawWork(tx,id);
    // Publishing the head also invalidates assistant content later in the
    // transaction. Take the union in the same order as change-feed tasks.
    if(!retired&&minVisibleSequence<=sequence)
      await lockProjectionRevisions(db,ASSISTANT_REVISION,IDEAS_BASE_REVISION,LIBRARY_REVISION);
    await bumpProjectionRevision(db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
  });
}

/** Called after authority withdrawal in the same transaction as the head deletion. */
export async function forgetMaterialRows(db:PgDatabase,tx:PgTransaction,id:string){
  await withdrawArtifacts(db,tx,id);
  await withdrawWork(tx,id,true);
  await tx.run(`DELETE FROM owner_questions WHERE material_id=$1 OR id IN
    (SELECT l.owner_id FROM evidence_links l JOIN material_state e ON e.content_text=l.target_id
      WHERE l.owner_type='owner_question' AND e.kind='material_evidence' AND e.item_id=$1)`,[id]);
  await tx.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text)
      SELECT 'mat_mr:'||(metadata_json->>'job_id'),item_id,'material_mem_revocation',coalesce(metadata_json->>'revision',revision),metadata_json->>'job_id'
      FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1 AND metadata_json->>'job_id' IS NOT NULL
      ON CONFLICT DO NOTHING`,[id]);
  await tx.run(`DELETE FROM memory_input_authorizations a USING material_state h,pipeline_work_queue r
    WHERE h.kind='material_head' AND h.item_id=$1 AND r.kind='material_memory_request' AND r.item_id=h.item_id
    AND a.source_id=h.content_text AND a.input_key=r.content_text`,[id]);
  await tx.run("DELETE FROM pipeline_work_queue WHERE item_id=$1 AND kind IN ('material_index_request','material_memory_request')",[id]);
  await tx.run("DELETE FROM context_annotations WHERE target_type='item' AND target_id=$1",[id]);
  await tx.run("DELETE FROM assistant_change_log WHERE kind='material' AND identity=$1",[id]);
  await tx.run("DELETE FROM outbound_exports WHERE kind='outbound_export_item' AND item_id=$1",[id]);
  await tx.run(`DELETE FROM evidence_links l USING material_state r WHERE r.item_id=$1 AND
    ((l.owner_type='material_anchor' AND r.kind='material_evidence' AND l.owner_id=r.content_text)
    OR (l.owner_type='material_rev' AND r.kind='material_revision' AND l.owner_id=r.item_id||'@'||r.revision))`,[id]);
  return eraseMaterialContent(tx,[id]);
}

/** Contexts use anchor IDs and shared text uses content hashes. Neither is
 * removed by deleting just the rows keyed by Material ID. */
export async function eraseMaterialContent(tx:PgTransaction,ids:readonly string[]){
  if(!ids.length)return false;
  await tx.run("DELETE FROM memory_input_plans WHERE material_id=ANY($1::text[])",[ids]);
  await tx.run(`DELETE FROM material_state c USING material_state a WHERE a.kind='material_evidence' AND a.item_id=ANY($1::text[])
    AND c.kind='material_evidence_ctx' AND c.id='mat_ec:'||a.content_text`,[ids]);
  const rows=await tx.all<{kind:string;content_text:string}>(`DELETE FROM material_state
    WHERE item_id=ANY($1::text[]) AND kind<>'material_payload' RETURNING kind,content_text`,[ids]);
  const hashes=rows.filter(r=>['material_block','material_block_version'].includes(r.kind)).map(r=>r.content_text).filter(Boolean);
  if(hashes.length){
    await lockEvidence(tx,hashes.map(hash=>'material-payload:'+hash));
    await tx.run(`DELETE FROM material_state p WHERE p.kind='material_payload' AND p.item_id=ANY($1::text[])
      AND NOT EXISTS(SELECT FROM material_state b WHERE b.kind IN ('material_block','material_block_version') AND b.content_text=p.item_id)`,[hashes]);
  }
  return rows.some(r=>r.kind==='material_head');
}

/** A zero-copy block may also belong to an independent, surviving Material.
 * Detach only blocks whose published hash exactly matches the disappearing
 * chunk. Erase materials owned by the forgotten file before calling this. */
export async function detachMaterialChunks(tx:PgTransaction,itemIds:readonly string[]){
  const blocks=await tx.all<{id:string;hash:string}>(`SELECT b.id,b.content_text hash
    FROM item_chunks c JOIN material_state b ON b.metadata_json->>'source_chunk_id'=c.id
    WHERE c.item_id=ANY($1) AND b.kind IN ('material_block','material_block_version')
      AND b.content_text=encode(sha256(convert_to(c.content_text,'UTF8')),'hex') FOR UPDATE OF b`,[itemIds]);
  if(!blocks.length)return;
  await lockEvidence(tx,blocks.map(row=>'material-payload:'+row.hash));
  const ids=blocks.map(row=>row.id);
  await tx.run(`INSERT INTO material_state(id,item_id,kind,revision,content_text)
    SELECT 'mp:'||b.content_text,b.content_text,'material_payload','1',c.content_text
    FROM material_state b JOIN item_chunks c ON c.id=b.metadata_json->>'source_chunk_id'
    WHERE b.id=ANY($1) ON CONFLICT DO NOTHING`,[ids]);
  await tx.run("UPDATE material_state SET metadata_json=metadata_json-'source_chunk_id' WHERE id=ANY($1)",[ids]);
}
