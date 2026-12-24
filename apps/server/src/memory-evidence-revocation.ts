import {recordMemoryOperationChange} from './memory-storage-schema.js';
import {recordMemoryLifecycleEvent} from './memory-lifecycle-events.js';
import type {PgDatabase} from './pg-database.js';
import type {ReleasedMemoryOriginal} from './memory-original-retention.js';
import {bumpProjectionRevision} from './projection-revisions.js';
import {lockEvidence} from './pg-evidence.js';

export async function reconcileSupersededMemoryJobs(db:PgDatabase,batchIds:readonly string[],reason:string){
  if(!batchIds.length)return;
  await db.run(`UPDATE jobs SET state='superseded',fence=NULL,lease_until=0,recovery_deadline=0,
    error=coalesce(nullif(error,''),$2),updated_at=$3 WHERE id=ANY($1) AND state IN ('waiting','blocked')`,[batchIds,reason,Date.now()]);
  await db.run(`WITH affected AS (
    SELECT job_id,bool_or(status='failed') OR EXISTS(SELECT FROM jobs WHERE operation_id='memory:'||b.job_id
      AND kind='memory.input' AND state IN ('blocked','failed','cancelled')) AS failed
    FROM memory_batches b WHERE job_id IN (SELECT job_id FROM memory_batches WHERE id=ANY($1))
    GROUP BY job_id HAVING NOT bool_or(status IN ('pending','running'))
  ) UPDATE memory_jobs j SET json=(j.json-'waitReason')||jsonb_build_object('updatedAt',now(),
      'status',CASE WHEN a.failed THEN 'failed' ELSE 'superseded' END,'errorCode',coalesce(nullif(j.json->>'errorCode',''),$2::text))
    FROM affected a WHERE j.id=a.job_id AND j.status NOT IN ('paused','pausing','cancelled')
    AND NOT EXISTS(SELECT FROM jobs WHERE operation_id='memory:'||j.id AND kind='memory.input' AND state IN ('running','waiting'))
    AND NOT EXISTS(SELECT FROM owner_questions WHERE json->>'operationId'='memory:'||j.id AND json->>'state' IN ('open','deferred'))`,[batchIds,reason]);
}

/** Retire provider access, private work and checkpoints in the same commit.
 * A newer generation carries unacknowledged removals forward. */
export async function revokeMemoryEvidence(db:PgDatabase,ids:readonly string[],deleted:boolean,releasedOriginal?:ReleasedMemoryOriginal){
  if(!ids.length)return [];
  return db.transaction(async tx=>{
    const keys=[...new Set(ids)],keep=Object.keys(releasedOriginal?.memoryFingerprints??{});
    await lockEvidence(tx,keys.map(k=>'revoke:'+k));
    const reason=deleted?'evidence_deleted':'evidence_changed';
    const dependencies=await tx.all<{target_id:string;owner_type:string;owner_id:string}>(`SELECT target_id,owner_type,owner_id FROM evidence_links
      WHERE target_id=ANY($1) AND target_type IN ('item','capture','ctx_artifact') AND role IN ('evidence','artifact_dep')
        AND owner_type IN ('memory','memory_batch','memory_job') FOR UPDATE`,[keys]);
    // Follow related cards transitively. UNION terminates cycles and preserves
    // which input caused each revocation for the durable provider outbox.
    const direct=dependencies.filter(r=>r.owner_type==='memory'&&!keep.includes(r.owner_id));
    if(direct.length){
      const derived=await tx.all<{target_id:string;owner_id:string;owner_type:string}>(`WITH RECURSIVE cards(target_id,id) AS (
        SELECT * FROM unnest($1::text[],$2::text[])
        UNION SELECT c.target_id,m.id FROM cards c JOIN memories m ON (m.json->'relatedMemoryIds') ? c.id
          WHERE m.id<>ALL($3)
      ) SELECT target_id,id AS owner_id,'memory' AS owner_type FROM cards`,
        [direct.map(r=>r.target_id),direct.map(r=>r.owner_id),keep]);
      dependencies.push(...derived);
    }
    const matching=(kind:string)=>[...new Set(dependencies.filter(r=>r.owner_type===kind).map(r=>r.owner_id))];
    const memories=matching('memory').filter(id=>!keep.includes(id)),batches=matching('memory_batch');
    for(const id of keys){
      const prior=await tx.get<{json:{deleted:boolean;memoryIds:string[];releasedOriginal?:ReleasedMemoryOriginal};state:string}>(
        'SELECT json,state FROM memory_provider_evidence_revocations WHERE id=$1 FOR UPDATE',[id]);
      const pending=prior?.state==='submitted'?prior.json:undefined;
      const dependent=deleted?dependencies.filter(r=>r.owner_type==='memory'&&r.target_id===id).map(r=>r.owner_id):[];
      const memoryIds=[...new Set([...(pending?.memoryIds??[]),...dependent])].filter(m=>!keep.includes(m));
      const payload={evidenceId:id,deleted:deleted||!!pending?.deleted,memoryIds,
        releasedOriginal:releasedOriginal??(!deleted?prior?.json.releasedOriginal:undefined)};
      await tx.run(`INSERT INTO memory_provider_evidence_revocations AS r(id,generation,json,state) VALUES($1,1,$2,'submitted')
        ON CONFLICT(id) DO UPDATE SET generation=r.generation+1,json=excluded.json,state='submitted'`,[id,payload]);
    }
    type Changed={id:string;tier:string|null};
    let changed:Changed[];
    if(deleted){
      changed=await tx.all<Changed>('DELETE FROM memories WHERE id=ANY($1) RETURNING id,tier',[memories]);
      await tx.run("DELETE FROM evidence_links WHERE owner_type='memory' AND owner_id=ANY($1)",[memories]);
    }else{
      changed=await tx.all<Changed>(`UPDATE memories SET status='stale',updated_at=now(),embedding=NULL,embedding_model=NULL,
        json=json||jsonb_build_object('status','stale','staleReason','evidence_changed','updatedAt',now()) WHERE id=ANY($1)
          AND status<>'stale' RETURNING id,tier`,[memories]);
    }
    for(const row of changed)await recordMemoryLifecycleEvent(db,row.id,row.tier);
    await recordMemoryOperationChange(db,changed.map(r=>r.id));
    await tx.run(`DELETE FROM memory_checkpoints WHERE evidence_id=ANY($1) OR evidence_id IN
      (SELECT target_id FROM evidence_links WHERE owner_type='memory_batch' AND owner_id=ANY($2))`,[keys,batches]);
    await tx.run(`UPDATE memory_batches SET json=(json-ARRAY['private','workerGoal','workerInstruction'])||
      jsonb_build_object('status','superseded','errorCode',$2::text,'privateRetired',true)||
      CASE WHEN jsonb_typeof(json->'coverage')='array' THEN jsonb_build_object('coverage',
        coalesce((SELECT jsonb_agg(value-ARRAY['reason','contextRefs','question','attributionContext']) FROM jsonb_array_elements(json->'coverage')),'[]'))
        ELSE '{}'::jsonb END WHERE id=ANY($1)`,[batches,reason]);
    await tx.run(`UPDATE memory_jobs SET json=(json-'private'#-'{workPackage,goal}'#-'{workPackage,instruction}')||'{"privateRetired":true}'
      WHERE id=ANY($1) OR id IN (SELECT job_id FROM memory_batches WHERE id=ANY($2))`,[matching('memory_job'),batches]);
    await reconcileSupersededMemoryJobs(db,batches,reason);
    if(memories.length||keep.length||batches.length)await bumpProjectionRevision(db,'memory-results','assistant','ideas-base');
    return memories;
  });
}

// Changes to an interpretation revoke permission to reuse its downstream
// products. The original capture is independent and remains available.
export async function retireMemoryProducts(db:PgDatabase,ids:readonly string[],deleted=false){
  if(!ids.length)return;
  await db.transaction(async tx=>{
    const rows=await tx.all<{owner_type:string;owner_id:string;role:string}>(`SELECT owner_type,owner_id,role FROM evidence_links
      WHERE target_type='item' AND target_id=ANY($1) AND owner_type IN ('task','assistant_card','assistant_commitment_event')`,[ids]);
    const owners=(kind:string)=>rows.filter(r=>r.owner_type===kind).map(r=>r.owner_id);
    const events=owners('assistant_commitment_event');
    if(events.length){
      await tx.run(`WITH changed AS (UPDATE assistant_commitment_events SET stale=true,
        private_json=CASE WHEN $2 THEN NULL ELSE private_json END WHERE event_id=ANY($1) RETURNING commitment_id)
        UPDATE assistant_commitments SET revision=revision+1,updated_at=now() WHERE id IN (SELECT commitment_id FROM changed)`,[events,deleted]);
    }
    const versions=rows.filter(r=>r.owner_type==='assistant_card').map(r=>({card:r.owner_id,version:r.role.replace(/^(evidence|context):/,'')}));
    if(versions.length){
      await tx.run(`WITH changed AS (UPDATE assistant_card_versions SET stale=true,private_json=CASE WHEN $2 THEN NULL ELSE private_json END
        WHERE (card_id,version) IN (SELECT card,version FROM jsonb_to_recordset($1) v(card text,version text)) RETURNING card_id,version)
        UPDATE assistant_cards SET state='stale',revision=revision+1,updated_at=now(),accepted_task_id=CASE WHEN $2 THEN NULL ELSE accepted_task_id END
        WHERE (id,current_version) IN (SELECT card_id,version FROM changed)`,[JSON.stringify(versions),deleted]);
    }
    await tx.run(`UPDATE assistant_card_feedback SET stale=true,private_json=CASE WHEN $2 THEN NULL ELSE private_json END
      WHERE seq IN (SELECT feedback_seq FROM assistant_card_feedback_evidence WHERE evidence_id=ANY($1))`,[ids,deleted]);
    if(deleted){
      await tx.run(`UPDATE task_records SET state='stale',revision=revision+1,input_json=NULL,result_json=NULL,
        updated_at=now() WHERE id=ANY($1)`,[owners('task')]);
      await tx.run("DELETE FROM evidence_links WHERE (owner_type='memory' AND owner_id=ANY($1)) OR (target_type='item' AND target_id=ANY($1))",[ids]);
      for(const id of ids)await tx.run(`UPDATE memory_provider_evidence_revocations
        SET json=json #- ARRAY['releasedOriginal','memoryFingerprints',$1]
        WHERE json#>'{releasedOriginal,memoryFingerprints}' ? $1`,[id]);
      await recordMemoryOperationChange(db,ids);
    }
    await bumpProjectionRevision(db,'memory-results','assistant','ideas-base');
  });
}

export async function invalidateMemoryDescendants(db:PgDatabase,id:string,reason:'memory_deleted'|'evidence_changed'){
  const rows=await db.all<{id:string;tier:string|null}>(`WITH RECURSIVE affected(id) AS (
    SELECT $1::text UNION SELECT m.id FROM affected a JOIN memories m ON (m.json->'relatedMemoryIds') ? a.id
  ) UPDATE memories SET status='stale',updated_at=now(),embedding=NULL,embedding_model=NULL,
    json=json||jsonb_build_object('status','stale','staleReason',$2::text,'updatedAt',now())
    WHERE id IN (SELECT id FROM affected) AND id<>$1 RETURNING id,tier`,[id,reason]);
  const ids=rows.map(r=>r.id);
  for(const row of rows)await recordMemoryLifecycleEvent(db,row.id,row.tier);
  await recordMemoryOperationChange(db,ids);
  await retireMemoryProducts(db,ids);
  return ids;
}
