import {deleteEvidenceLinksByOwner,EVIDENCE_LINK_OWNER} from './evidence-links.js';
import type {PgDatabase} from './pg-database.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionFailureReceipt} from './execution-engine.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {parseStoredJson} from './private-storage.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';

// Retiring shared job instructions leaves unrelated batches authorized for
// their own checkpoints. Revocation marks each affected batch in the same
// transaction. Shared extraction still requires an intact job below.
async function assertMemoryPhaseAuthority(db:PgDatabase,batchId:string){
  const ok=await db.get(`SELECT 1 FROM memory_batches b JOIN memory_jobs j ON j.id=b.job_id WHERE b.id=$1
    AND b.status NOT IN ('superseded','completed') AND coalesce((b.json->>'privateRetired')::boolean,false)=false
    AND j.status NOT IN ('cancelled','paused','superseded')
    FOR UPDATE OF b,j`,[batchId]);
  if(!ok)throw new ExecutionFailure('stale','memory_phase_retired');
}

// Two simultaneously admitted recipes may be separate jobs. Keep the
// extraction only while a live peer still needs the same targets. Reuse
// always requires the exact draft hash and current disclosure authority.
const pendingPeer=`EXISTS(
  SELECT FROM memory_batches s JOIN memory_jobs peer ON peer.id=s.job_id
  WHERE s.job_id=ANY($1::text[]) AND s.job_id<>b.job_id
    AND s.status IN ('pending','running') AND peer.status IN ('queued','running')
    AND s.json->>'privateRetired' IS DISTINCT FROM 'true' AND peer.json->>'privateRetired' IS DISTINCT FROM 'true'
    AND jsonb_array_length(s.json->'chunks')>0
    AND jsonb_path_query_array(s.json,'$.chunks[*].id')=jsonb_path_query_array(b.json,'$.chunks[*].id')
    AND jsonb_path_query_array(s.json,'$.chunks[*].fingerprint')=jsonb_path_query_array(b.json,'$.chunks[*].fingerprint')
)`;

/** Also called at startup with no active peers. */
export async function pruneCompletedMemoryPhaseOutputs(db:PgDatabase,active:readonly string[]=[]){
  return (await db.run(`DELETE FROM memory_phase_drafts d USING memory_batches b,memory_jobs j
    WHERE d.kind='memory_phase_output' AND b.id=d.item_id AND j.id=b.job_id AND (
      j.status IN ('cancelled','superseded') OR b.status='superseded' OR b.json->>'privateRetired'='true'
      OR (j.status='completed' OR b.status='completed' AND (d.revision='review' OR NOT EXISTS(
        SELECT 1 FROM memory_batches s WHERE s.job_id=b.job_id AND s.status IN ('pending','running','failed'))))
        AND (d.revision<>'extract' OR NOT ${pendingPeer}))`,[active])).changes;
}

/** Owned execution checkpoints, not an evictable cache or query evidence. */
export class MemoryPhaseOutputs {
 constructor(private store:Store,private engine:ExecutionEngine){
 }
 id(batchId:string,phase:'extract'|'review',inputHash:string){return 'memory-phase:'+sha256([batchId,phase,inputHash].join(':'));}
 async hasExtraction(batchId:string,inputHash?:string){return Boolean(await this.store.db.get("SELECT 1 FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='extract' AND ($2::text IS NULL OR content_text=$3) LIMIT 1",[batchId,inputHash??null,inputHash??null]));}
 /** Only the successful slot for the current assessment pins its read budget.
  * Previous revisions can retain their own private outputs through a retry. */
 private async activeExtractionSlot(jobId:string,batchId:string){
  return this.store.db.get<{id:string;input_hash:string}>(`SELECT d.id,d.content_text AS input_hash FROM jobs j
    JOIN memory_phase_drafts d ON d.id='mpo:'||j.id AND d.content_text=(j.input->>'inputHash')
    WHERE j.operation_id=$1 AND j.active AND j.state='succeeded'
      AND j.input->>'batchId'=$2 AND j.input->>'phase'='extract'
      AND d.kind='memory_phase_output' AND d.revision='extract' AND d.item_id=$2`,
    ['memory:'+jobId,batchId]);
 }
 async activeExtractionId(jobId:string,batchId:string){
  return (await this.activeExtractionSlot(jobId,batchId))?.id;
 }
 /** A migration may only inspect the current successful extraction for
  * this batch and this exact old input, never an extraction from a peer. */
 async currentExtraction<T>(jobId:string,batchId:string,generation:string,inputHash:string){
  const id=this.id(batchId,'extract',inputHash);
  if(!await this.store.db.get(`SELECT 1 FROM jobs WHERE id=$1 AND operation_id=$2 AND active AND state='succeeded'
    AND input->>'batchId'=$3 AND input->>'phase'='extract' AND input->>'generation'=$4 AND input->>'inputHash'=$5`,
    [id,'memory:'+jobId,batchId,generation,inputHash]))return;
  return this.read<T>(id,inputHash);
 }
 async findSharedExtraction<T>(inputHash:string):Promise<T|undefined>{
  for(const row of await this.store.db.all(`SELECT p.metadata_json::text AS json FROM memory_phase_drafts p
   JOIN memory_batches b ON b.id=p.item_id JOIN memory_jobs j ON j.id=b.job_id
   WHERE p.kind='memory_phase_output' AND p.revision='extract' AND p.content_text=$1
    AND (b.json->>'status')!='superseded'
    AND coalesce(b.json->>'privateRetired','false')='false' AND coalesce(j.json->>'privateRetired','false')='false'
    AND (j.json->>'status') NOT IN ('cancelled','superseded')
   ORDER BY p.updated_at DESC LIMIT 8`,[inputHash]) as {json:string}[]){
   try{
    const parsed=JSON.parse(row.json) as {output_hash:string;private:string};
    const payload=parseStoredJson<T>(parsed.private);
    if(sha256(JSON.stringify(payload))===parsed.output_hash)return payload;
   }catch{/* skip corrupt candidate */}
  }
 }
 async findBatchExtractionByDraftKey<T extends {draftKey?:string}>(batchId:string,draftKey:string):Promise<T|undefined>{
  for(const row of await this.store.db.all("SELECT metadata_json::text AS json FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='extract' ORDER BY updated_at DESC",[batchId]) as {json:string}[]){
   try{
    const parsed=JSON.parse(row.json) as {output_hash:string;private:string};
    const payload=parseStoredJson<T>(parsed.private);
    if(sha256(JSON.stringify(payload))===parsed.output_hash&&payload.draftKey===draftKey)return payload;
   }catch{/* skip corrupt candidate */}
  }
 }
 async read<T>(stepId:string,inputHash:string):Promise<T|undefined>{
  const row=await this.store.db.get("SELECT content_text AS input_hash,metadata_json::text AS json FROM memory_phase_drafts WHERE id=$1 AND kind='memory_phase_output'",['mpo:'+stepId]);if(!row)return;
  try{if(row.input_hash!==inputHash)throw Error();const parsed=JSON.parse(String(row.json)) as {output_hash:string;private:string};const payload=parseStoredJson<T>(parsed.private);if(sha256(JSON.stringify(payload))!==parsed.output_hash)throw Error();return payload;}
  catch{throw new ExecutionFailure('permanent','memory_phase_output_invalid');}
 }
 async run<T>(options:{batchId:string;jobId:string;phase:'extract'|'review';inputHash:string;generation:string;signal:AbortSignal;validate:()=>boolean|Promise<boolean>;execute:(signal:AbortSignal)=>Promise<T>;assertCommit:()=>void|Promise<void>}):Promise<T>{
  const {batchId,jobId,phase,inputHash}=options,id=this.id(batchId,phase,inputHash);
  await this.retireWaiting(jobId,batchId,phase,id);
  return await this.engine.runStep({id,operationId:'memory:'+jobId,kind:'memory.phase',pool:'memory.phase',generation:{slot:`memory-phase:${batchId}:${phase}`,version:inputHash},input:{batchId,jobId,phase,inputHash,generation:options.generation},signal:options.signal,
   policy:EXECUTION_POLICIES.modelCall,missingDurableResultCode:'memory_phase_output_missing',validate:options.validate,
   execute:options.execute,commit:async output=>{await options.assertCommit();await assertMemoryPhaseAuthority(this.store.db,batchId);const plain=JSON.stringify(output),json=JSON.stringify({output_hash:sha256(plain),private:JSON.stringify(output)}),now=new Date().toISOString();await this.store.db.run("INSERT INTO memory_phase_drafts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'memory_phase_output',$3,$4,$5,true,$6,$7)",['mpo:'+id,batchId,phase,inputHash,json,now,now]);},
   read:async ()=>{if(!await options.validate())throw new ExecutionFailure('stale','input_changed');return await this.read<T>(id,inputHash);},project:()=>{},classify:error=>error instanceof StoreError&&error.statusCode===507?new ExecutionFailure('blocked','storage_full'):new ExecutionFailure('permanent','memory_phase_failed')});
 }
 async retireWaiting(jobId:string,batchId:string,phase?:'extract'|'review',keepStepId?:string){
  const rows=await this.store.db.all<{id:string}>(`SELECT id FROM jobs WHERE operation_id=$1 AND active
     AND (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND state='waiting'
     AND input->>'batchId'=$2 AND ($3::text IS NULL OR input->>'phase'=$3)`,['memory:'+jobId,batchId,phase??null]);
  const ids=rows.map(r=>r.id).filter(id=>id!==keepStepId);
  if(ids.length)await this.engine.retireWaitingSteps(ids,'superseded');
 }
 async retireWaitingForJob(jobId:string){
  const rows=await this.store.db.all("SELECT id FROM jobs WHERE operation_id=$1 AND active AND (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND state='waiting'",['memory:'+jobId]) as {id:string}[];
  if(rows.length)await this.engine.retireWaitingSteps(rows.map(r=>r.id),'superseded');
 }
 /** Reconcile orphaned dynamic memory.phase.* steps left in state='waiting'
  * after their parent job or batch reached a terminal/non-runnable state. */
 async reconcileOrphans(){
  const db=this.store.db;
  const rows=await db.all("SELECT id,operation_id,input::text FROM jobs WHERE state='waiting' AND active AND (kind='memory.phase' OR kind LIKE 'memory.phase.%')") as {id:string;operation_id:string;input:string}[];
  if(!rows.length)return 0;
  const orphanIds:string[]=[];
  for(const row of rows){
   let jobId:string|undefined,batchId:string|undefined;
   try{
    const parsed=JSON.parse(row.input) as {jobId?:string;batchId?:string};
    jobId=parsed.jobId;batchId=parsed.batchId;
   }catch{orphanIds.push(row.id);continue;}
   if(!jobId||!batchId){orphanIds.push(row.id);continue;}
   const jobStatus=(await db.get("SELECT (json->>'status') status FROM memory_jobs WHERE id=$1",[jobId]))?.status;
   if(!jobStatus||['completed','failed','cancelled','superseded','waiting_for_input'].includes(String(jobStatus))){orphanIds.push(row.id);continue;}
   const batchStep=await db.get('SELECT state FROM jobs WHERE id=$1',[batchId]) as {state?:string}|undefined;
   if(!batchStep||['succeeded','failed','blocked','superseded','cancelled'].includes(String(batchStep.state))){orphanIds.push(row.id);continue;}
  }
  return await this.engine.retireWaitingSteps(orphanIds,'orphaned');
 }
 async latestPhaseFailure(batchId:string,phase:'extract'|'review',generation:string):Promise<ExecutionFailureReceipt|undefined>{
  let latest:ExecutionFailureReceipt|undefined;
  const rows=await this.store.db.all("SELECT id,active,(input->>'generation') generation FROM jobs WHERE (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND (input->>'batchId')=$1 AND (input->>'phase')=$2 AND state IN ('failed','blocked') ORDER BY updated_at DESC",[batchId,phase]) as {id:string;active:boolean;generation:string|null}[];
  for(const row of rows){
   if(!row.active||row.generation!==generation)continue;
   const failure=await this.engine.failure(row.id);
   if(failure?.state==='failed'&&(!latest||failure.at>latest.at))latest=failure;
  }
  return latest;
 }
 /** Repartition only the draft whose independent review overflowed. */
 async discardActiveExtraction<T>(jobId:string,batchId:string,review?:{generation:string;matches:(draftKey:string,draft:T)=>boolean}){
  const slot=await this.activeExtractionSlot(jobId,batchId);
  if(!slot)return false;
  if(review){
   const draft=await this.currentExtraction<T>(jobId,batchId,review.generation,slot.input_hash);
   if(draft===undefined||!review.matches(slot.input_hash,draft))return false;
  }
  return (await this.store.db.run("DELETE FROM memory_phase_drafts WHERE id=$1",[slot.id])).changes===1;
 }
 async discardExtraction(batchId:string){
  await this.store.db.run("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='extract'",[batchId]);
 }
 async retryFailed(batchId:string,ownerAction:boolean,generation:string,wakeWaiting=false){
  let extractionFailure:ExecutionFailureReceipt|undefined;
  const rows=await this.store.db.all("SELECT id,active,(input->>'generation') generation,(input->>'phase') phase,state FROM jobs WHERE (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND (input->>'batchId')=$1 AND state IN ('waiting','failed','blocked') ORDER BY updated_at DESC",[batchId]) as {id:string;active:boolean;generation:string|null;phase:string|null;state:string}[];
  const retireIds:string[]=[];
  for(const row of rows){
   if(row.state==='waiting'){
    if(!row.active||row.generation!==generation)retireIds.push(row.id);
    else if(wakeWaiting)await this.engine.retry(row.id,ownerAction);
    continue;
   }
   if(!row.active||row.generation!==generation)continue;
   const failure=await this.engine.failure(row.id);
   if((failure?.phase??row.phase)==='extract'&&failure?.state==='failed'&&(!extractionFailure||failure.at>extractionFailure.at))extractionFailure=failure;
   await this.engine.retry(row.id,ownerAction);
  }
  if(retireIds.length)await this.engine.retireWaitingSteps(retireIds,'superseded');
  return extractionFailure;
 }
 /** A successful model transport can explicitly report incomplete evaluation.
  * An owner retry must re-evaluate it rather than replaying the saved verdict
  * forever: in two-pass mode, re-review while preserving the valid extraction
  * draft; in direct single-pass mode (no review phase), discard the saved
  * extract output and retry extract. */
 async retryReview(batchId:string,ownerAction:boolean,generation?:string){
  const retryPhase=async (phase:'extract'|'review')=>{
   const rows=await this.store.db.all(`SELECT id,state,active,(input->>'generation') generation FROM jobs WHERE (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND (input->>'batchId')=$1 AND (input->>'phase')=$2 AND state IN ('waiting','succeeded','failed','blocked') ORDER BY updated_at DESC`,[batchId,phase]) as {id:string;state:string;active:boolean;generation:string|null}[];
   let retried=false;
   const retireIds:string[]=[];
   for(const row of rows){
    const matches=!generation||row.generation===generation;
    if(!retried&&row.active&&matches&&['succeeded','failed','blocked'].includes(row.state)){
     await this.store.db.run("DELETE FROM memory_phase_drafts WHERE id=$1 AND kind='memory_phase_output'",['mpo:'+row.id]);
     if(phase==='extract')await this.discardExtraction(batchId);
     await this.engine.retry(row.id,ownerAction);
     retried=true;
     continue;
    }
    if(row.state==='waiting')retireIds.push(row.id);
   }
   if(retireIds.length)await this.engine.retireWaitingSteps(retireIds,'superseded');
   return retried;
  };
  if(!await retryPhase('review'))await retryPhase('extract');
 }
}

export async function deleteMemoryBatchLinks(db:PgDatabase,batchIds:readonly string[]){
  await deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.memoryBatch,batchIds);
  await db.run("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=ANY($1::text[])",[batchIds]);
}

export async function onMemoryBatchChanged(db:PgDatabase,batchId:string,jobId:string,status:string,privateRetired=false,active:readonly string[]=[]){
  if(status==='superseded'||privateRetired){
    await db.run("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1",[batchId]);
  }else if(status==='completed'){
    await db.run(`DELETE FROM memory_phase_drafts d USING memory_batches b
      WHERE d.kind='memory_phase_output' AND d.item_id=b.id AND b.job_id=$3 AND
      ((d.item_id=$2 AND d.revision='review') OR
        (NOT EXISTS(SELECT 1 FROM memory_batches WHERE job_id=$3 AND status IN ('pending','running','failed'))
         AND NOT ${pendingPeer}))`,[active,batchId,jobId]);
  }
}

export async function onMemoryJobChanged(db:PgDatabase,jobId:string,status:string,active:readonly string[]=[]){
  if(['cancelled','completed','superseded','failed','paused','waiting_for_input','waiting_for_model'].includes(status))
    await pruneCompletedMemoryPhaseOutputs(db,active.filter(id=>id!==jobId));
}

export async function onExecutionJobsDeleted(db:PgDatabase,stepIds:readonly string[]){
  await db.run("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND id=ANY($1::text[])",[stepIds.map(id=>'mpo:'+id)]);
  if(stepIds.some(id=>id.startsWith('lifecycle:')))
    await db.run("DELETE FROM memory_control_state WHERE kind='mem_int_delivery' AND content_text=ANY($1::text[])",[stepIds]);
}
