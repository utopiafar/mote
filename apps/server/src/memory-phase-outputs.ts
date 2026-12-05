import type {DatabaseSync} from 'node:sqlite';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionFailureReceipt} from './execution-engine.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {encodeMemoryPrivate,decodeMemoryPrivate} from './plugins/memory-private-storage.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';

export const memoryPhaseOutputsSchemaInstallation={owner:'memory-phase-outputs',requires:[],prerequisites:[{owner:'memory',objects:[{type:'table',name:'memory_batches'},{type:'table',name:'memory_jobs'},{type:'table',name:'memory_batch_dependencies'}]},{owner:'execution',objects:[{type:'table',name:'execution_steps'}]}],install:memoryPhaseOutputsSchema} as const satisfies SchemaInstallation;

function memoryPhaseOutputsSchema(db:DatabaseSync){
  db.exec(`CREATE TABLE IF NOT EXISTS memory_phase_outputs(
   step_id TEXT PRIMARY KEY REFERENCES execution_steps(id) ON DELETE CASCADE,
   batch_id TEXT NOT NULL REFERENCES memory_batches(id) ON DELETE CASCADE,
   phase TEXT NOT NULL CHECK(phase IN ('extract','review')),input_hash TEXT NOT NULL,
   output_hash TEXT NOT NULL,json TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS memory_phase_batch ON memory_phase_outputs(batch_id);
   CREATE TRIGGER IF NOT EXISTS memory_phase_batch_retired AFTER UPDATE OF json ON memory_batches
   WHEN json_extract(new.json,'$.status')='invalidated' OR coalesce(json_extract(new.json,'$.privateRetired'),0)=1 BEGIN
    DELETE FROM memory_phase_outputs WHERE batch_id=new.id; END;
   -- A job's privateRetired flag retires shared work-package prose after any
   -- sibling is invalidated. Phase authority belongs to each batch and its
   -- dependencies; cancellation alone revokes the entire job here.
   CREATE TRIGGER IF NOT EXISTS memory_phase_job_cancelled AFTER UPDATE OF json ON memory_jobs
   WHEN json_extract(new.json,'$.status')='cancelled' BEGIN
    DELETE FROM memory_phase_outputs WHERE batch_id IN (SELECT id FROM memory_batches WHERE job_id=new.id); END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_dependency_removed AFTER DELETE ON memory_batch_dependencies BEGIN
    DELETE FROM memory_phase_outputs WHERE batch_id=old.batch_id; END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_late_insert BEFORE INSERT ON memory_phase_outputs
   WHEN NOT EXISTS(SELECT 1 FROM memory_batches b JOIN memory_jobs j ON j.id=b.job_id WHERE b.id=new.batch_id
    AND json_extract(b.json,'$.status') NOT IN ('invalidated','completed') AND coalesce(json_extract(b.json,'$.privateRetired'),0)=0
    AND json_extract(j.json,'$.status') NOT IN ('cancelled','paused'))
   BEGIN SELECT RAISE(ABORT,'Memory phase authority retired'); END;`);
}

/** Owned execution checkpoints, not an evictable cache or query evidence. */
export class MemoryPhaseOutputs {
 constructor(private store:Store,private engine:ExecutionEngine){
  installSchemaPlan(store.db,[memoryPhaseOutputsSchemaInstallation]);
 }
 id(batchId:string,phase:'extract'|'review',inputHash:string){return 'memory-phase:'+sha256([batchId,phase,inputHash].join(':'));}
 hasExtraction(batchId:string,inputHash?:string){return Boolean(this.store.db.prepare("SELECT 1 FROM memory_phase_outputs WHERE batch_id=? AND phase='extract' AND (? IS NULL OR input_hash=?) LIMIT 1").get(batchId,inputHash??null,inputHash??null));}
 findSharedExtraction<T>(inputHash:string):T|undefined{
  for(const row of this.store.db.prepare(`SELECT p.output_hash,p.json FROM memory_phase_outputs p
   JOIN memory_batches b ON b.id=p.batch_id JOIN memory_jobs j ON j.id=b.job_id
   WHERE p.phase='extract' AND p.input_hash=?
    AND json_extract(b.json,'$.status')!='invalidated'
    AND coalesce(json_extract(b.json,'$.privateRetired'),0)=0
    AND json_extract(j.json,'$.status')!='cancelled'
   ORDER BY p.rowid DESC LIMIT 8`).all(inputHash) as {output_hash:string;json:string}[]){
   try{
    const payload=decodeMemoryPrivate<T>(this.store,JSON.parse(row.json).private);
    if(sha256(JSON.stringify(payload))===row.output_hash)return payload;
   }catch{/* skip corrupt candidate */}
  }
 }
 findBatchExtractionByDraftKey<T extends {draftKey?:string}>(batchId:string,draftKey:string):T|undefined{
  for(const row of this.store.db.prepare("SELECT output_hash,json FROM memory_phase_outputs WHERE batch_id=? AND phase='extract' ORDER BY rowid DESC").all(batchId) as {output_hash:string;json:string}[]){
   try{
    const payload=decodeMemoryPrivate<T>(this.store,JSON.parse(row.json).private);
    if(sha256(JSON.stringify(payload))===row.output_hash&&payload.draftKey===draftKey)return payload;
   }catch{/* skip corrupt candidate */}
  }
 }
 read<T>(stepId:string,inputHash:string):T|undefined{
  const row=this.store.db.prepare('SELECT input_hash,output_hash,json FROM memory_phase_outputs WHERE step_id=?').get(stepId);if(!row)return;
  try{if(row.input_hash!==inputHash)throw Error();const payload=decodeMemoryPrivate<T>(this.store,JSON.parse(String(row.json)).private);if(sha256(JSON.stringify(payload))!==row.output_hash)throw Error();return payload;}
  catch{throw new ExecutionFailure('permanent','memory_phase_output_invalid');}
 }
 run<T>(options:{batchId:string;jobId:string;phase:'extract'|'review';inputHash:string;generation:string;signal:AbortSignal;validate:()=>boolean;execute:(signal:AbortSignal)=>Promise<T>;assertCommit:()=>void}):Promise<T>{
  const {batchId,jobId,phase,inputHash}=options,id=this.id(batchId,phase,inputHash);
  return this.engine.runStep({id,operationId:'memory:'+jobId,kind:'memory.phase',pool:'memory.phase',input:{batchId,jobId,phase,inputHash,generation:options.generation},signal:options.signal,
   policy:EXECUTION_POLICIES.modelCall,missingDurableResultCode:'memory_phase_output_missing',validate:options.validate,
   execute:options.execute,commit:output=>{options.assertCommit();const plain=JSON.stringify(output),json=JSON.stringify({private:encodeMemoryPrivate(this.store,output)});this.store.db.prepare('INSERT INTO memory_phase_outputs VALUES(?,?,?,?,?,?)').run(id,batchId,phase,inputHash,sha256(plain),json);},
   read:()=>{if(!options.validate())throw new ExecutionFailure('stale','input_changed');return this.read<T>(id,inputHash);},project:()=>{},classify:error=>error instanceof StoreError&&error.statusCode===507?new ExecutionFailure('blocked','storage_full'):new ExecutionFailure('permanent','memory_phase_failed')});
 }
 retryFailed(batchId:string,ownerAction:boolean,generation:string){
  let extractionFailure:ExecutionFailureReceipt|undefined;
  for(const row of this.store.db.prepare("SELECT id FROM execution_steps WHERE kind LIKE 'memory.phase.%' AND json_extract(input,'$.batchId')=? AND json_extract(input,'$.generation')=? AND state IN ('failed','blocked')").all(batchId,generation)){
   const id=String(row.id),failure=this.engine.failure(id);
   if(failure?.phase==='extract'&&failure.state==='failed'&&(!extractionFailure||failure.at>extractionFailure.at))extractionFailure=failure;
   this.engine.retry(id,ownerAction);
  }
  return extractionFailure;
 }
 /** A successful model transport can explicitly report incomplete evaluation.
  * An owner retry must re-review it, never replay that saved verdict forever. */
 retryReview(batchId:string,ownerAction:boolean){
  for(const row of this.store.db.prepare("SELECT id FROM execution_steps WHERE kind LIKE 'memory.phase.%' AND json_extract(input,'$.batchId')=? AND json_extract(input,'$.phase')='review' AND state IN ('succeeded','failed','blocked')").all(batchId)){
   this.store.db.prepare('DELETE FROM memory_phase_outputs WHERE step_id=?').run(row.id);this.engine.retry(String(row.id),ownerAction);
  }
 }
}
