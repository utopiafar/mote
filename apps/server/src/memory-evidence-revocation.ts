import type {StoreDatabase} from './sqlite-database.js';
import type {ReleasedMemoryOriginal} from './memory-original-retention.js';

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
  db.prepare(`UPDATE memory_batches
    SET json=CASE WHEN json_type(json,'$.coverage')='array'
      THEN json_set(
        json_remove(json,'$.private','$.workerGoal','$.workerInstruction'),
        '$.status','invalidated',
        '$.errorCode',?,
        '$.privateRetired',json('true'),
        '$.coverage',json(coalesce((SELECT json_group_array(json_remove(value,'$.reason','$.contextRefs','$.question','$.attributionContext')) FROM json_each(memory_batches.json,'$.coverage')),'[]'))
      )
      ELSE json_set(
        json_remove(json,'$.private','$.workerGoal','$.workerInstruction'),
        '$.status','invalidated',
        '$.errorCode',?,
        '$.privateRetired',json('true')
      ) END
    WHERE id IN (SELECT batch_id FROM memory_batch_dependencies WHERE evidence_id IN (SELECT value FROM json_each(?)))
      AND (json_extract(json,'$.status')!='invalidated' OR coalesce(json_extract(json,'$.errorCode'),'')!=? OR coalesce(json_extract(json,'$.privateRetired'),0)!=1)`).run(reason,reason,selected,reason);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_jobs'").get()){
    const hasJobDeps=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_job_dependencies'").get());
    db.prepare(`UPDATE memory_jobs
      SET json=json_set(json_remove(json,'$.private','$.workPackage.goal','$.workPackage.instruction'),'$.privateRetired',json('true'))
      WHERE coalesce(json_extract(json,'$.privateRetired'),0)!=1
        AND (id IN (SELECT job_id FROM memory_batches WHERE id IN (SELECT batch_id FROM memory_batch_dependencies WHERE evidence_id IN (SELECT value FROM json_each(?))))
          ${hasJobDeps?'OR id IN (SELECT job_id FROM memory_job_dependencies WHERE evidence_id IN (SELECT value FROM json_each(?)))':''})`).run(...(hasJobDeps?[selected,selected]:[selected]));
  }
}
