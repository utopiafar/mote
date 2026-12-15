import type {DatabaseSync} from 'node:sqlite';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionFailureReceipt} from './execution-engine.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {encodeMemoryPrivate,decodeMemoryPrivate} from './plugins/memory-private-storage.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

export const memoryPhaseOutputsSchemaInstallation={owner:'memory-phase-outputs',requires:[],prerequisites:[{owner:'memory',objects:[{type:'table',name:'memory_batches'},{type:'table',name:'memory_jobs'},{type:'table',name:'memory_batch_dependencies'}]},{owner:'execution',objects:[{type:'table',name:'jobs'}]}],install:memoryPhaseOutputsSchema} as const satisfies SchemaInstallation;

function memoryPhaseOutputsSchema(db:DatabaseSync){
  installUnifiedStorageSchema(db);
  db.exec(`DROP TABLE IF EXISTS memory_phase_outputs;
   DROP TRIGGER IF EXISTS memory_phase_batch_retired;
   DROP TRIGGER IF EXISTS memory_phase_batch_completed;
   DROP TRIGGER IF EXISTS memory_phase_job_cancelled;
   DROP TRIGGER IF EXISTS memory_phase_job_retired;
   DROP TRIGGER IF EXISTS memory_phase_dependency_removed;
   DROP TRIGGER IF EXISTS memory_phase_late_insert;
   CREATE TRIGGER IF NOT EXISTS memory_phase_job_deleted AFTER DELETE ON jobs BEGIN
    DELETE FROM item_artifacts WHERE id='mpo:'||old.id AND kind='memory_phase_output'; END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_batch_deleted AFTER DELETE ON memory_batches BEGIN
    DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=old.id; END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_batch_retired AFTER UPDATE OF json ON memory_batches
   WHEN json_extract(new.json,'$.status')='invalidated' OR coalesce(json_extract(new.json,'$.privateRetired'),0)=1 BEGIN
    DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=new.id; END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_batch_completed AFTER UPDATE OF json ON memory_batches
   WHEN json_extract(new.json,'$.status')='completed' BEGIN
    DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=new.id AND revision='review';
    DELETE FROM item_artifacts WHERE kind='memory_phase_output'
     AND item_id IN (SELECT id FROM memory_batches WHERE job_id=new.job_id)
     AND NOT EXISTS(SELECT 1 FROM memory_batches s WHERE s.job_id=new.job_id AND json_extract(s.json,'$.status') IN ('pending','running','failed'));
   END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_job_retired AFTER UPDATE OF json ON memory_jobs
   WHEN json_extract(new.json,'$.status') IN ('cancelled','completed') BEGIN
    DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id IN (SELECT id FROM memory_batches WHERE job_id=new.id); END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_dependency_removed AFTER DELETE ON memory_batch_dependencies BEGIN
    DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=old.batch_id; END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_late_insert BEFORE INSERT ON item_artifacts
   WHEN new.kind='memory_phase_output' AND NOT EXISTS(SELECT 1 FROM memory_batches b JOIN memory_jobs j ON j.id=b.job_id WHERE b.id=new.item_id
    AND json_extract(b.json,'$.status') NOT IN ('invalidated','completed') AND coalesce(json_extract(b.json,'$.privateRetired'),0)=0
    AND json_extract(j.json,'$.status') NOT IN ('cancelled','paused'))
   BEGIN SELECT RAISE(ABORT,'Memory phase authority retired'); END;`);
}

/** Idempotently prune phase outputs belonging to already-settled batches/jobs.
 * Preserves extract outputs for jobs that still have pending/running/failed
 * sibling batches so findSharedExtraction can reuse them across retries. */
export function pruneCompletedMemoryPhaseOutputs(db:DatabaseSync){
  if(!db.prepare("SELECT 1 FROM item_artifacts WHERE kind='memory_phase_output' LIMIT 1").get())return 0;
  let removed=0;
  removed+=Number(db.prepare(`DELETE FROM item_artifacts WHERE kind='memory_phase_output'
    AND item_id IN (SELECT b.id FROM memory_batches b JOIN memory_jobs j ON j.id=b.job_id
      WHERE json_extract(j.json,'$.status') IN ('completed','cancelled'))`).run().changes);
  removed+=Number(db.prepare(`DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND revision='review'
    AND item_id IN (SELECT id FROM memory_batches WHERE json_extract(json,'$.status')='completed')`).run().changes);
  removed+=Number(db.prepare(`DELETE FROM item_artifacts WHERE kind='memory_phase_output'
    AND item_id IN (SELECT b.id FROM memory_batches b WHERE json_extract(b.json,'$.status')='completed'
      AND NOT EXISTS(SELECT 1 FROM memory_batches s WHERE s.job_id=b.job_id AND json_extract(s.json,'$.status') IN ('pending','running','failed')))`).run().changes);
  return removed;
}

/** Owned execution checkpoints, not an evictable cache or query evidence. */
export class MemoryPhaseOutputs {
 constructor(private store:Store,private engine:ExecutionEngine){
  installSchemaPlan(store.db,[memoryPhaseOutputsSchemaInstallation]);
  pruneCompletedMemoryPhaseOutputs(store.db);
 }
 id(batchId:string,phase:'extract'|'review',inputHash:string){return 'memory-phase:'+sha256([batchId,phase,inputHash].join(':'));}
 hasExtraction(batchId:string,inputHash?:string){return Boolean(this.store.db.prepare("SELECT 1 FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=? AND revision='extract' AND (? IS NULL OR content_text=?) LIMIT 1").get(batchId,inputHash??null,inputHash??null));}
 findSharedExtraction<T>(inputHash:string):T|undefined{
  for(const row of this.store.db.prepare(`SELECT p.metadata_json AS json FROM item_artifacts p
   JOIN memory_batches b ON b.id=p.item_id JOIN memory_jobs j ON j.id=b.job_id
   WHERE p.kind='memory_phase_output' AND p.revision='extract' AND p.content_text=?
    AND json_extract(b.json,'$.status')!='invalidated'
    AND coalesce(json_extract(b.json,'$.privateRetired'),0)=0
    AND json_extract(j.json,'$.status')!='cancelled'
   ORDER BY p.rowid DESC LIMIT 8`).all(inputHash) as {json:string}[]){
   try{
    const parsed=JSON.parse(row.json) as {output_hash:string;private:string};
    const payload=decodeMemoryPrivate<T>(this.store,parsed.private);
    if(sha256(JSON.stringify(payload))===parsed.output_hash)return payload;
   }catch{/* skip corrupt candidate */}
  }
 }
 findBatchExtractionByDraftKey<T extends {draftKey?:string}>(batchId:string,draftKey:string):T|undefined{
  for(const row of this.store.db.prepare("SELECT metadata_json AS json FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=? AND revision='extract' ORDER BY rowid DESC").all(batchId) as {json:string}[]){
   try{
    const parsed=JSON.parse(row.json) as {output_hash:string;private:string};
    const payload=decodeMemoryPrivate<T>(this.store,parsed.private);
    if(sha256(JSON.stringify(payload))===parsed.output_hash&&payload.draftKey===draftKey)return payload;
   }catch{/* skip corrupt candidate */}
  }
 }
 read<T>(stepId:string,inputHash:string):T|undefined{
  const row=this.store.db.prepare("SELECT content_text AS input_hash,metadata_json AS json FROM item_artifacts WHERE id=? AND kind='memory_phase_output'").get('mpo:'+stepId);if(!row)return;
  try{if(row.input_hash!==inputHash)throw Error();const parsed=JSON.parse(String(row.json)) as {output_hash:string;private:string};const payload=decodeMemoryPrivate<T>(this.store,parsed.private);if(sha256(JSON.stringify(payload))!==parsed.output_hash)throw Error();return payload;}
  catch{throw new ExecutionFailure('permanent','memory_phase_output_invalid');}
 }
 run<T>(options:{batchId:string;jobId:string;phase:'extract'|'review';inputHash:string;generation:string;signal:AbortSignal;validate:()=>boolean;execute:(signal:AbortSignal)=>Promise<T>;assertCommit:()=>void}):Promise<T>{
  const {batchId,jobId,phase,inputHash}=options,id=this.id(batchId,phase,inputHash);
  this.retireWaiting(jobId,batchId,phase,id);
  return this.engine.runStep({id,operationId:'memory:'+jobId,kind:'memory.phase',pool:'memory.phase',generation:{slot:`memory-phase:${batchId}:${phase}`,version:inputHash},input:{batchId,jobId,phase,inputHash,generation:options.generation},signal:options.signal,
   policy:EXECUTION_POLICIES.modelCall,missingDurableResultCode:'memory_phase_output_missing',validate:options.validate,
   execute:options.execute,commit:output=>{options.assertCommit();const plain=JSON.stringify(output),json=JSON.stringify({output_hash:sha256(plain),private:encodeMemoryPrivate(this.store,output)}),now=new Date().toISOString();this.store.db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'memory_phase_output',?,?,?,1,?,?)").run('mpo:'+id,batchId,phase,inputHash,json,now,now);},
   read:()=>{if(!options.validate())throw new ExecutionFailure('stale','input_changed');return this.read<T>(id,inputHash);},project:()=>{},classify:error=>error instanceof StoreError&&error.statusCode===507?new ExecutionFailure('blocked','storage_full'):new ExecutionFailure('permanent','memory_phase_failed')});
 }
 retireWaiting(jobId:string,batchId:string,phase?:'extract'|'review',keepStepId?:string){
  const rows=this.store.db.prepare(
   `SELECT id FROM jobs WHERE operation_id=? AND active=1 AND (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND state='waiting'
    AND json_extract(input,'$.batchId')=?${phase?" AND json_extract(input,'$.phase')=?":''}`
  ).all(...(phase?['memory:'+jobId,batchId,phase]:['memory:'+jobId,batchId])) as {id:string}[];
  const ids=rows.map(r=>r.id).filter(id=>id!==keepStepId);
  if(ids.length)this.engine.retireWaitingSteps(ids,'superseded');
 }
 retireWaitingForJob(jobId:string){
  const rows=this.store.db.prepare(
   "SELECT id FROM jobs WHERE operation_id=? AND active=1 AND (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND state='waiting'"
  ).all('memory:'+jobId) as {id:string}[];
  if(rows.length)this.engine.retireWaitingSteps(rows.map(r=>r.id),'superseded');
 }
 /** Reconcile orphaned dynamic memory.phase.* steps left in state='waiting'
  * after their parent job or batch reached a terminal/non-runnable state. */
 reconcileOrphans(){
  const db=this.store.db;
  const rows=db.prepare("SELECT id,operation_id,input FROM jobs WHERE state='waiting' AND active=1 AND (kind='memory.phase' OR kind LIKE 'memory.phase.%')").all() as {id:string;operation_id:string;input:string}[];
  if(!rows.length)return 0;
  const orphanIds:string[]=[];
  for(const row of rows){
   let jobId:string|undefined,batchId:string|undefined;
   try{
    const parsed=JSON.parse(row.input) as {jobId?:string;batchId?:string};
    jobId=parsed.jobId;batchId=parsed.batchId;
   }catch{orphanIds.push(row.id);continue;}
   if(!jobId||!batchId){orphanIds.push(row.id);continue;}
   const jobStatus=db.prepare("SELECT json_extract(json,'$.status') status FROM memory_jobs WHERE id=?").get(jobId)?.status;
   if(!jobStatus||['completed','failed','cancelled','waiting_for_input'].includes(String(jobStatus))){orphanIds.push(row.id);continue;}
   const batchStep=db.prepare('SELECT state FROM jobs WHERE id=?').get(batchId) as {state?:string}|undefined;
   if(!batchStep||['succeeded','failed','blocked','stale','cancelled'].includes(String(batchStep.state))){orphanIds.push(row.id);continue;}
  }
  return this.engine.retireWaitingSteps(orphanIds,'orphaned');
 }
 latestPhaseFailure(batchId:string,phase:'extract'|'review',generation:string):ExecutionFailureReceipt|undefined{
  let latest:ExecutionFailureReceipt|undefined;
  const rows=this.store.db.prepare("SELECT id,active,json_extract(input,'$.generation') generation FROM jobs WHERE (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND json_extract(input,'$.batchId')=? AND json_extract(input,'$.phase')=? AND state IN ('failed','blocked') ORDER BY rowid DESC").all(batchId,phase) as {id:string;active:number;generation:string|null}[];
  for(const row of rows){
   if(!row.active||row.generation!==generation)continue;
   const failure=this.engine.failure(row.id);
   if(failure?.state==='failed'&&(!latest||failure.at>latest.at))latest=failure;
  }
  return latest;
 }
 /** Discard a saved extraction output when its independent review deterministically
  * overflows model context before dispatch, so retry can repartition the batch. */
 discardExtraction(batchId:string){
  this.store.db.prepare("DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=? AND revision='extract'").run(batchId);
 }
 retryFailed(batchId:string,ownerAction:boolean,generation:string,wakeWaiting=false){
  let extractionFailure:ExecutionFailureReceipt|undefined;
  const rows=this.store.db.prepare("SELECT id,active,json_extract(input,'$.generation') generation,json_extract(input,'$.phase') phase,state FROM jobs WHERE (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND json_extract(input,'$.batchId')=? AND state IN ('waiting','failed','blocked') ORDER BY rowid DESC").all(batchId) as {id:string;active:number;generation:string|null;phase:string|null;state:string}[];
  const retireIds:string[]=[];
  for(const row of rows){
   if(row.state==='waiting'){
    if(!row.active||row.generation!==generation)retireIds.push(row.id);
    else if(wakeWaiting)this.engine.retry(row.id,ownerAction);
    continue;
   }
   if(!row.active||row.generation!==generation)continue;
   const failure=this.engine.failure(row.id);
   if((failure?.phase??row.phase)==='extract'&&failure?.state==='failed'&&(!extractionFailure||failure.at>extractionFailure.at))extractionFailure=failure;
   this.engine.retry(row.id,ownerAction);
  }
  if(retireIds.length)this.engine.retireWaitingSteps(retireIds,'superseded');
  return extractionFailure;
 }
 /** A successful model transport can explicitly report incomplete evaluation.
  * An owner retry must re-evaluate it rather than replaying the saved verdict
  * forever: in two-pass mode, re-review while preserving the valid extraction
  * draft; in direct single-pass mode (no review phase), discard the saved
  * extract output and retry extract. */
 retryReview(batchId:string,ownerAction:boolean,generation?:string){
  const retryPhase=(phase:'extract'|'review')=>{
   const rows=this.store.db.prepare(`SELECT id,state,active,json_extract(input,'$.generation') generation FROM jobs WHERE (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND json_extract(input,'$.batchId')=? AND json_extract(input,'$.phase')=? AND state IN ('waiting','succeeded','failed','blocked') ORDER BY rowid DESC`).all(batchId,phase) as {id:string;state:string;active:number;generation:string|null}[];
   let retried=false;
   const retireIds:string[]=[];
   for(const row of rows){
    const matches=!generation||row.generation===generation;
    if(!retried&&row.active&&matches&&['succeeded','failed','blocked'].includes(row.state)){
     this.store.db.prepare("DELETE FROM item_artifacts WHERE id=? AND kind='memory_phase_output'").run('mpo:'+row.id);
     if(phase==='extract')this.discardExtraction(batchId);
     this.engine.retry(row.id,ownerAction);
     retried=true;
     continue;
    }
    if(row.state==='waiting')retireIds.push(row.id);
   }
   if(retireIds.length)this.engine.retireWaitingSteps(retireIds,'superseded');
   return retried;
  };
  if(!retryPhase('review'))retryPhase('extract');
 }
}
