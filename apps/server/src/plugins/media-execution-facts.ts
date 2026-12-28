import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {requestLocalJson,isLoopback} from '../local-http.js';
import {sha256,StoreError} from '../evidence-store.js';
import type {ExecutionStep} from '../execution-engine.js';
import type {FileStore} from '../files.js';
type Store=FileStore['store'];

export const mediaExecutionFact=z.object({version:z.literal(1),requestId:z.string().uuid(),incarnation:z.string().uuid().optional(),stage:z.enum(['ocr','transcribe','diarize']).optional(),state:z.enum(['accepted','running','succeeded','failed','unknown']),acceptedAt:z.number().int().positive().optional(),startedAt:z.number().int().positive().optional(),finishedAt:z.number().int().positive().optional(),outcome:z.enum(['completed','processing_failed','worker_restarted','receipt_unavailable']).optional(),failureCode:z.enum(['processing_failed','processing_timeout','unsupported_input']).optional()}).strict();
export type MediaExecutionFact=z.infer<typeof mediaExecutionFact>;
export const isMediaInterruption=(fact:MediaExecutionFact)=>fact.state==='unknown'&&(fact.outcome==='worker_restarted'||fact.outcome==='receipt_unavailable');
export type MediaStage='ocr'|'transcribe'|'diarize';
type ProcessorOutcome='returned'|'timeout';
export type MediaExecutionCall={resourceKey?:string;requestId:string;scope:string;captureId:string;stepId:string;input:Record<string,unknown>;generation:string;configuration:string;stage:MediaStage;issuedAttempt:number;supported:number;processorOutcome?:ProcessorOutcome;fact?:MediaExecutionFact;state:'issued'|'settled'|'cleanup'};
type Row={resource_key?:string;request_id:string;scope:string;capture_id:string;step_id:string;input:string;generation:string;configuration:string;stage:MediaStage;issued_attempt:number;supported:number;processor_outcome?:ProcessorOutcome;fact:string|null;state:MediaExecutionCall['state']};
const view=(row:Row):MediaExecutionCall=>({resourceKey:row.resource_key,requestId:row.request_id,scope:row.scope,captureId:row.capture_id,stepId:row.step_id,input:JSON.parse(row.input),generation:row.generation,configuration:row.configuration,stage:row.stage,issuedAttempt:row.issued_attempt,supported:row.supported,
 ...(row.processor_outcome?{processorOutcome:row.processor_outcome}:{}),
 ...(row.fact?{fact:mediaExecutionFact.parse(JSON.parse(row.fact))}:{}),state:row.state});

/** Identities and fixed execution metadata only. This is not a result cache or
 * an execution authority; the current domain grant still decides all replay. */
export class MediaExecutionCalls {
 constructor(private store:Store){}
 async scope(stepId:string,generation:string,requestId:string){
  const db=this.store.db;
  await db.run("INSERT INTO runtime_state(key,value) VALUES('media-execution-nonce',$1) ON CONFLICT DO NOTHING",[randomUUID()+randomUUID()]);
  const row=await db.get<{value:string}>("SELECT value FROM runtime_state WHERE key='media-execution-nonce'");
  if(!row)throw new StoreError('Media execution scope unavailable',409);
  return sha256(JSON.stringify([row.value,stepId,generation,requestId]));
 }
 async begin(input:{resourceKey:string;requestId:string;captureId:string;step:ExecutionStep;generation:string;configuration:string;stage:MediaStage}){
  const {requestId,captureId,step,generation,configuration,stage}=input;
  if(step.state!=='running'||!Number.isSafeInteger(step.attempts)||step.attempts<1)throw new StoreError('Media request needs a current execution attempt',409);
  const scope=await this.scope(step.id,generation,requestId),canonical=JSON.stringify(step.input),db=this.store.db,nowIso=new Date().toISOString();
  const row:Row={resource_key:input.resourceKey,request_id:requestId,scope,capture_id:captureId,step_id:step.id,input:canonical,generation,configuration,stage,issued_attempt:step.attempts,supported:-1,fact:null,state:'issued'};
  // A different extraction may have been selected. A new physical issuance
  // supersedes any unused eligibility for this stage, never an issued wait.
  await db.run(`WITH retired AS (
    DELETE FROM file_control_state WHERE item_id=$2 AND kind='media_execution_call' AND revision='settled'
      AND metadata_json->>'stage'=$5 AND metadata_json ? 'retry_failed_at'
   ) INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
     VALUES($1,$2,'media_execution_call','issued','',$3,true,$4,$4)`,[`mec:${requestId}`,captureId,JSON.stringify(row),nowIso,stage]);
  return view(row);
 }
 async get(id:string){
  const raw=await this.store.db.get<{metadata_json:Row}>("SELECT metadata_json FROM file_control_state WHERE id=$1 AND kind='media_execution_call'",['mec:'+id]);
  return raw?view(raw.metadata_json):undefined;
 }
 // A legacy transport_timed_out flag alone could include post-response
 // authorization. Only a deadline observed inside the processor proves timeout.
 async recordProcessorOutcome(id:string,outcome:ProcessorOutcome){
  await this.store.db.run(`UPDATE file_control_state SET metadata_json=metadata_json||$2::jsonb
   WHERE id=$1 AND kind='media_execution_call' AND revision='issued' AND metadata_json->'processor_outcome' IS NULL`,
   ['mec:'+id,JSON.stringify({processor_outcome:outcome,transport_timed_out:outcome==='timeout'?true:undefined})]);
 }
 async lockIssued(id:string){
  const raw=await this.store.db.get<{metadata_json:Row}>(`SELECT metadata_json FROM file_control_state
   WHERE id=$1 AND kind='media_execution_call' AND revision='issued' FOR UPDATE SKIP LOCKED`,['mec:'+id]);
  return raw&&view(raw.metadata_json);
 }
 async pending(){
  const rows=await this.store.db.all<{metadata_json:Row}>("SELECT metadata_json FROM file_control_state WHERE kind='media_execution_call' AND revision IN ('issued','cleanup') ORDER BY created_at,id");
  return rows.map(r=>view(r.metadata_json));
 }
 async support(id:string,supported:boolean){
  await this.store.db.run(`UPDATE file_control_state SET metadata_json=metadata_json||jsonb_build_object('supported',$1::int)
   WHERE id=$2 AND kind='media_execution_call' AND revision='issued' AND metadata_json->>'fact' IS NULL`,[Number(supported),'mec:'+id]);
 }
 async observe(id:string,value:MediaExecutionFact){
  return await this.store.db.transaction(async tx=>{
   const raw=await tx.get<{metadata_json:Row}>("SELECT metadata_json FROM file_control_state WHERE id=$1 AND kind='media_execution_call' FOR UPDATE",['mec:'+id]);
   const call=raw&&view(raw.metadata_json),fact=mediaExecutionFact.parse(value);
   // A new worker incarnation cannot report the old call's outcome, but its
   // explicit `worker_restarted`/`receipt_unavailable` unknown is the proof that
   // the old recognizer is gone and the input may be replayed.
   const restarted=isMediaInterruption(fact);
   const receiptUnavailable=fact.state==='unknown'&&fact.outcome==='receipt_unavailable';
   if(!call||call.state==='settled'||fact.requestId!==id||!receiptUnavailable&&(fact.stage!==call.stage||!fact.incarnation||!fact.acceptedAt)||call.fact?.incarnation&&call.fact.incarnation!==fact.incarnation&&!restarted)return false;
   if(['succeeded','failed'].includes(fact.state)&&(!fact.finishedAt||fact.state==='succeeded'&&!fact.startedAt||fact.state==='failed'&&!fact.failureCode))return false;
   // A terminal observation is monotonic, even when a subsequent read fails.
   if(call.fact&&['succeeded','failed'].includes(call.fact.state))return JSON.stringify(call.fact)===JSON.stringify(fact);
   await tx.run(`UPDATE file_control_state SET metadata_json=metadata_json||jsonb_build_object('fact',$1::text,'supported',1)
    WHERE id=$2 AND kind='media_execution_call'`,[JSON.stringify(fact),'mec:'+id]);
   return true;
  });
 }
 async settle(id:string,retryFailedAt?:string){
  await this.store.db.run(`UPDATE file_control_state SET revision='settled',metadata_json=metadata_json||$2::jsonb
   WHERE id=$1 AND kind='media_execution_call' AND revision='issued'`,['mec:'+id,JSON.stringify({state:'settled',retry_failed_at:retryFailedAt})]);
 }
 // Settled rows cannot receive new facts. Consume only the locked failure
 // selected by the current program, in the same transaction as its retry.
 async consumeTimeout(step:ExecutionStep,stage:MediaStage,failedAt:string){
  const db=this.store.db;
  if(!db.inTransaction)throw Error('Media recovery requires a retry transaction');
  const result=await db.run(`DELETE FROM file_control_state
    WHERE item_id=$1 AND kind='media_execution_call' AND revision='settled'
      AND metadata_json @> $2::jsonb AND (metadata_json->>'input')::jsonb=$3::jsonb`,
    [step.input.captureId,JSON.stringify({state:'settled',stage,step_id:step.id,issued_attempt:step.attempts,
      processor_outcome:'timeout',retry_failed_at:failedAt}),JSON.stringify(step.input)]);
  return result.changes===1;
 }
 async cleanup(id:string){
  await this.store.db.run(`UPDATE file_control_state SET revision='cleanup',metadata_json=metadata_json||'{"state":"cleanup"}'
   WHERE id=$1 AND kind='media_execution_call'`,['mec:'+id]);
 }
 async erased(id:string){
  await this.store.db.run("DELETE FROM file_control_state WHERE id=$1 AND kind='media_execution_call' AND revision='cleanup'",['mec:'+id]);
 }
}

type Address={endpoint:string;apiKey:string;scope:string;requestId:string;signal:AbortSignal};
const address=(input:Address)=>{
 if(!isLoopback(input.endpoint)||!input.apiKey)return;
 const url=new URL(input.endpoint);url.pathname='/executions/'+input.requestId;url.search='';url.hash='';return url;
};
export async function readMediaExecutionFact(input:Address){
 const url=address(input);if(!url)return;
 try{const fact=mediaExecutionFact.parse(await requestLocalJson(url,{headers:{Authorization:'Bearer '+input.apiKey,'X-Mote-Request-Scope':input.scope},signal:AbortSignal.any([input.signal,AbortSignal.timeout(10000)]),limit:4096}));return fact.requestId===input.requestId?fact:undefined;}
 catch{input.signal.throwIfAborted();return;}
}
export async function eraseMediaExecutionFact(input:Address){
 const url=address(input);if(!url)return false;
 try{const value=z.object({version:z.literal(1),requestId:z.string().uuid(),deleted:z.literal(true)}).strict().parse(await requestLocalJson(url,{method:'DELETE',headers:{Authorization:'Bearer '+input.apiKey,'X-Mote-Request-Scope':input.scope},signal:AbortSignal.any([input.signal,AbortSignal.timeout(10000)]),limit:4096}));return value.requestId===input.requestId;}
 catch{input.signal.throwIfAborted();return false;}
}
