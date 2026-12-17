import type {StoreDatabase} from './sqlite-database.js';
import type {ReleasedMemoryOriginal} from './memory-original-retention.js';
import {publishStepOperationChanges} from './operation-projection.js';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,bumpProjectionRevision} from './projection-revisions.js';

/** Persist terminal `superseded` (or `failed` when another batch genuinely failed)
 * directly onto affected `memory_jobs` and non-running `jobs` rows in the same transaction,
 * replacing legacy read-time `input_invalidated` inference. */
export function reconcileSupersededMemoryJobs(db:StoreDatabase,batchIds:readonly string[],reason:string){
  if(!batchIds.length)return;
  const selectedBatches=JSON.stringify([...new Set(batchIds)]);
  const nowMs=Date.now();
  const hasJobs=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get());
  if(hasJobs){
    const updatedSteps=db.prepare(`UPDATE jobs
      SET state='superseded',fence=NULL,lease_until=0,recovery_deadline=0,error=COALESCE(NULLIF(error,''),?),updated_at=?
      WHERE id IN (SELECT value FROM json_each(?)) AND state IN ('waiting','blocked')
      RETURNING id`).all(reason,nowMs,selectedBatches) as {id:string}[];
    for(const row of updatedSteps)publishStepOperationChanges(db,String(row.id));
  }
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_jobs'").get())return;
  const affectedJobs=db.prepare('SELECT DISTINCT job_id FROM memory_batches WHERE id IN (SELECT value FROM json_each(?))').all(selectedBatches) as {job_id:string}[];
  if(!affectedJobs.length)return;
  const hasQuestions=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_questions'").get());
  const nowIso=new Date().toISOString();
  for(const {job_id:jobId} of affectedJobs){
    const jobRow=db.prepare("SELECT json_extract(json,'$.status') AS status,json_extract(json,'$.errorCode') AS error_code FROM memory_jobs WHERE id=?").get(jobId) as {status:string|null;error_code:string|null}|undefined;
    if(!jobRow||['cancelled','paused','pausing'].includes(String(jobRow.status)))continue;
    const counts=db.prepare(`SELECT
      COALESCE(SUM(json_extract(json,'$.status')='pending'),0) AS pending,
      COALESCE(SUM(json_extract(json,'$.status')='running'),0) AS running,
      COALESCE(SUM(json_extract(json,'$.status')='failed'),0) AS failed,
      COALESCE(SUM(json_extract(json,'$.status')='superseded'),0) AS superseded
      FROM memory_batches WHERE job_id=?`).get(jobId) as {pending:number;running:number;failed:number;superseded:number}|undefined;
    if(!counts||Number(counts.pending)>0||Number(counts.running)>0)continue;
    if(hasJobs){
      const activeInput=db.prepare("SELECT 1 FROM jobs WHERE operation_id=? AND kind='memory.input' AND state IN ('waiting','running') LIMIT 1").get('memory:'+jobId);
      if(activeInput)continue;
    }
    if(hasQuestions){
      const pendingQuestion=db.prepare("SELECT 1 FROM owner_questions WHERE json_extract(json,'$.operationId')=? AND json_extract(json,'$.state') IN ('open','deferred') LIMIT 1").get('memory:'+jobId);
      if(pendingQuestion)continue;
    }
    const failedInput=hasJobs&&Boolean(db.prepare("SELECT 1 FROM jobs WHERE operation_id=? AND kind='memory.input' AND state IN ('blocked','failed','cancelled') LIMIT 1").get('memory:'+jobId));
    if(Number(counts.failed)>0||failedInput){
      if(jobRow.status!=='failed'){
        db.prepare("UPDATE memory_jobs SET json=json_set(json_remove(json,'$.waitReason'),'$.status','failed','$.updatedAt',?) WHERE id=?").run(nowIso,jobId);
        bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
      }
      continue;
    }
    if(Number(counts.superseded)>0){
      const nextError=jobRow.error_code&&jobRow.error_code.length?jobRow.error_code:reason;
      if(jobRow.status!=='superseded'||jobRow.error_code!==nextError){
        db.prepare("UPDATE memory_jobs SET json=json_set(json_remove(json,'$.waitReason'),'$.status','superseded','$.errorCode',?,'$.updatedAt',?) WHERE id=?").run(nextError,nowIso,jobId);
        bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
      }
    }
  }
}

/** Record the durable provider revocation and update the local Memory
 * projection. The evidence owner supplies its existing transaction. */
export function revokeMemoryEvidence(db:StoreDatabase,ids:readonly string[],deleted:boolean,releasedOriginal?:ReleasedMemoryOriginal){
  // The same evidence transaction revokes host visibility and records native
  // cleanup. A separate process may perform retention; no process-local
  // callback or remote request can stand in for this durable outbox.
  const priorRevocation=db.prepare('SELECT generation,json,state FROM memory_provider_evidence_revocations WHERE id=?');
  const writeRevocation=db.prepare("INSERT INTO memory_provider_evidence_revocations VALUES(?,?,?,'submitted') ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,json=excluded.json,state='submitted'");
  const deletedMemories=deleted?db.prepare('SELECT memory_id FROM memory_dependencies WHERE evidence_id=?'):undefined;
  const keep=Object.keys(releasedOriginal?.memoryFingerprints??{});
  // A revision makes cards stale through the existing Memory state. Preserve
  // their exact past publication identity for owner history and later forget;
  // it never authorizes another card or survives strict privacy deletion.
  for(const id of ids){
    const prior=priorRevocation.get(id),saved=prior?JSON.parse(String(prior.json)):undefined,retained=prior?.state==='submitted'?saved:undefined;
    const retainedOriginal=releasedOriginal??(!deleted?saved?.releasedOriginal:undefined);
    const dependent=deletedMemories?.all(id).map(row=>String(row.memory_id))??[];
    const memoryIds=[...new Set([...(retained?.memoryIds??[]),...dependent])].filter(memoryId=>!keep.includes(memoryId));
    writeRevocation.run(id,Number(prior?.generation??0)+1,JSON.stringify({evidenceId:id,deleted:deleted||Boolean(retained?.deleted),memoryIds,...(retainedOriginal?{releasedOriginal:retainedOriginal}:{})}));
  }
  // A file can retire thousands of anchors in one commit. Evaluate their
  // shared Memory and checkpoint dependencies once for the whole revision.
  const selected=JSON.stringify(ids),reason=deleted?'evidence_deleted':'evidence_changed';
  if(deleted)db.prepare('DELETE FROM memories WHERE id IN (SELECT memory_id FROM memory_dependencies WHERE evidence_id IN (SELECT value FROM json_each(?))) AND id NOT IN (SELECT value FROM json_each(?))').run(selected,JSON.stringify(keep));
  else db.prepare("UPDATE memories SET json=json_set(json,'$.status','stale','$.staleReason','evidence_changed','$.updatedAt',?) WHERE id IN (SELECT memory_id FROM memory_dependencies WHERE evidence_id IN (SELECT value FROM json_each(?))) AND (json_extract(json,'$.status')!='stale' OR coalesce(json_extract(json,'$.staleReason'),'')!='evidence_changed')").run(new Date().toISOString(),selected);
  db.prepare('DELETE FROM memory_checkpoints WHERE evidence_id IN (SELECT value FROM json_each(?)) OR evidence_id IN (SELECT evidence_id FROM memory_batch_dependencies WHERE batch_id IN (SELECT batch_id FROM memory_batch_dependencies WHERE evidence_id IN (SELECT value FROM json_each(?))))').run(selected,selected);
  const updatedBatches=db.prepare(`UPDATE memory_batches
    SET json=CASE WHEN json_type(json,'$.coverage')='array'
      THEN json_set(
        json_remove(json,'$.private','$.workerGoal','$.workerInstruction'),
        '$.status','superseded',
        '$.errorCode',?,
        '$.privateRetired',json('true'),
        '$.coverage',json(coalesce((SELECT json_group_array(json_remove(value,'$.reason','$.contextRefs','$.question','$.attributionContext')) FROM json_each(memory_batches.json,'$.coverage')),'[]'))
      )
      ELSE json_set(
        json_remove(json,'$.private','$.workerGoal','$.workerInstruction'),
        '$.status','superseded',
        '$.errorCode',?,
        '$.privateRetired',json('true')
      ) END
    WHERE id IN (SELECT batch_id FROM memory_batch_dependencies WHERE evidence_id IN (SELECT value FROM json_each(?)))
      AND (json_extract(json,'$.status')!='superseded' OR coalesce(json_extract(json,'$.errorCode'),'')!=? OR coalesce(json_extract(json,'$.privateRetired'),0)!=1)
    RETURNING id`).all(reason,reason,selected,reason) as {id:string}[];
  if(updatedBatches.length){
    reconcileSupersededMemoryJobs(db,updatedBatches.map(row=>String(row.id)),reason);
  }
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_jobs'").get()){
    const hasJobDeps=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_job_dependencies'").get());
    db.prepare(`UPDATE memory_jobs
      SET json=json_set(json_remove(json,'$.private','$.workPackage.goal','$.workPackage.instruction'),'$.privateRetired',json('true'))
      WHERE coalesce(json_extract(json,'$.privateRetired'),0)!=1
        AND (id IN (SELECT job_id FROM memory_batches WHERE id IN (SELECT batch_id FROM memory_batch_dependencies WHERE evidence_id IN (SELECT value FROM json_each(?))))
          ${hasJobDeps?'OR id IN (SELECT job_id FROM memory_job_dependencies WHERE evidence_id IN (SELECT value FROM json_each(?)))':''})`).run(...(hasJobDeps?[selected,selected]:[selected]));
  }
}
