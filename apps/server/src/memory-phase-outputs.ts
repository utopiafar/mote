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
   DROP TRIGGER IF EXISTS memory_phase_job_cancelled;
   DROP TRIGGER IF EXISTS memory_phase_dependency_removed;
   DROP TRIGGER IF EXISTS memory_phase_late_insert;
   CREATE TRIGGER IF NOT EXISTS memory_phase_job_deleted AFTER DELETE ON jobs BEGIN
    DELETE FROM item_artifacts WHERE id='mpo:'||old.id AND kind='memory_phase_output'; END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_batch_deleted AFTER DELETE ON memory_batches BEGIN
    DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=old.id; END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_batch_retired AFTER UPDATE OF json ON memory_batches
   WHEN json_extract(new.json,'$.status')='invalidated' OR coalesce(json_extract(new.json,'$.privateRetired'),0)=1 BEGIN
    DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=new.id; END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_job_cancelled AFTER UPDATE OF json ON memory_jobs
   WHEN json_extract(new.json,'$.status')='cancelled' BEGIN
    DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id IN (SELECT id FROM memory_batches WHERE job_id=new.id); END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_dependency_removed AFTER DELETE ON memory_batch_dependencies BEGIN
    DELETE FROM item_artifacts WHERE kind='memory_phase_output' AND item_id=old.batch_id; END;
   CREATE TRIGGER IF NOT EXISTS memory_phase_late_insert BEFORE INSERT ON item_artifacts
   WHEN new.kind='memory_phase_output' AND NOT EXISTS(SELECT 1 FROM memory_batches b JOIN memory_jobs j ON j.id=b.job_id WHERE b.id=new.item_id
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
  return this.engine.runStep({id,operationId:'memory:'+jobId,kind:'memory.phase',pool:'memory.phase',input:{batchId,jobId,phase,inputHash,generation:options.generation},signal:options.signal,
   policy:EXECUTION_POLICIES.modelCall,missingDurableResultCode:'memory_phase_output_missing',validate:options.validate,
   execute:options.execute,commit:output=>{options.assertCommit();const plain=JSON.stringify(output),json=JSON.stringify({output_hash:sha256(plain),private:encodeMemoryPrivate(this.store,output)}),now=new Date().toISOString();this.store.db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'memory_phase_output',?,?,?,1,?,?)").run('mpo:'+id,batchId,phase,inputHash,json,now,now);},
   read:()=>{if(!options.validate())throw new ExecutionFailure('stale','input_changed');return this.read<T>(id,inputHash);},project:()=>{},classify:error=>error instanceof StoreError&&error.statusCode===507?new ExecutionFailure('blocked','storage_full'):new ExecutionFailure('permanent','memory_phase_failed')});
 }
 retryFailed(batchId:string,ownerAction:boolean,generation:string){
  let extractionFailure:ExecutionFailureReceipt|undefined;
  for(const row of this.store.db.prepare("SELECT id FROM jobs WHERE kind LIKE 'memory.phase.%' AND json_extract(input,'$.batchId')=? AND json_extract(input,'$.generation')=? AND state IN ('failed','blocked')").all(batchId,generation)){
   const id=String(row.id),failure=this.engine.failure(id);
   if(failure?.phase==='extract'&&failure.state==='failed'&&(!extractionFailure||failure.at>extractionFailure.at))extractionFailure=failure;
   this.engine.retry(id,ownerAction);
  }
  return extractionFailure;
 }
 /** A successful model transport can explicitly report incomplete evaluation.
  * An owner retry must re-review it, never replay that saved verdict forever. */
 retryReview(batchId:string,ownerAction:boolean){
  for(const row of this.store.db.prepare("SELECT id FROM jobs WHERE kind LIKE 'memory.phase.%' AND json_extract(input,'$.batchId')=? AND json_extract(input,'$.phase')='review' AND state IN ('succeeded','failed','blocked')").all(batchId)){
   this.store.db.prepare("DELETE FROM item_artifacts WHERE id=? AND kind='memory_phase_output'").run('mpo:'+String(row.id));this.engine.retry(String(row.id),ownerAction);
  }
 }
}
