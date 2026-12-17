import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {requestLocalJson,isLoopback} from '../local-http.js';
import {installSchemaPlan} from '../schema-installation.js';
import {mediaExecutionCallsSchemaInstallation} from '../file-processing-schema.js';
import {sha256,StoreError} from '../evidence-store.js';
import type {ExecutionStep} from '../execution-engine.js';
import type {FileStore} from '../files.js';
type Store=FileStore['store'];

export const mediaExecutionFact=z.object({version:z.literal(1),requestId:z.string().uuid(),incarnation:z.string().uuid().optional(),stage:z.enum(['ocr','transcribe','diarize']).optional(),state:z.enum(['accepted','running','succeeded','failed','unknown']),acceptedAt:z.number().int().positive().optional(),startedAt:z.number().int().positive().optional(),finishedAt:z.number().int().positive().optional(),outcome:z.enum(['completed','processing_failed','worker_restarted','receipt_unavailable']).optional(),failureCode:z.enum(['processing_failed','processing_timeout','unsupported_input']).optional()}).strict();
export type MediaExecutionFact=z.infer<typeof mediaExecutionFact>;
export type MediaStage='ocr'|'transcribe'|'diarize';
export type MediaExecutionCall={requestId:string;scope:string;captureId:string;stepId:string;input:Record<string,unknown>;generation:string;configuration:string;stage:MediaStage;issuedAttempt:number;supported:number;fact?:MediaExecutionFact;state:'issued'|'settled'|'cleanup'};
type Row={request_id:string;scope:string;capture_id:string;step_id:string;input:string;generation:string;configuration:string;stage:MediaStage;issued_attempt:number;supported:number;fact:string|null;state:MediaExecutionCall['state']};
const view=(row:Row):MediaExecutionCall=>({requestId:row.request_id,scope:row.scope,captureId:row.capture_id,stepId:row.step_id,input:JSON.parse(row.input),generation:row.generation,configuration:row.configuration,stage:row.stage,issuedAttempt:row.issued_attempt,supported:row.supported,...(row.fact?{fact:mediaExecutionFact.parse(JSON.parse(row.fact))}:{}),state:row.state});

/** Identities and fixed execution metadata only. This is not a result cache or
 * an execution authority; the current domain grant still decides all replay. */
export class MediaExecutionCalls {
 private nonce:string;
 constructor(private store:Store){
  installSchemaPlan(store.db,[mediaExecutionCallsSchemaInstallation]);
  store.db.prepare("INSERT OR IGNORE INTO runtime_state(key,value) VALUES('media-execution-nonce',?)").run(randomUUID()+randomUUID());
  this.nonce=String(store.db.prepare("SELECT value FROM runtime_state WHERE key='media-execution-nonce'").get()!.value);
 }
 scope(stepId:string,generation:string,requestId:string){return sha256(JSON.stringify([this.nonce,stepId,generation,requestId]));}
 begin(input:{requestId:string;captureId:string;step:ExecutionStep;generation:string;configuration:string;stage:MediaStage}){
  const {requestId,captureId,step,generation,configuration,stage}=input;
  if(step.state!=='running'||!Number.isSafeInteger(step.attempts)||step.attempts<1)throw new StoreError('Media request needs a current execution attempt',409);
  const scope=this.scope(step.id,generation,requestId),canonical=JSON.stringify(step.input),db=this.store.db,nowIso=new Date().toISOString();
  const row:Row={request_id:requestId,scope,capture_id:captureId,step_id:step.id,input:canonical,generation,configuration,stage,issued_attempt:step.attempts,supported:-1,fact:null,state:'issued'};
  db.prepare("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'media_execution_call','issued','',?,1,?,?)").run(`mec:${requestId}`,captureId,JSON.stringify(row),nowIso,nowIso);
  return this.get(requestId)!;
 }
 get(id:string){const raw=this.store.db.prepare("SELECT metadata_json FROM file_control_state WHERE id=? AND kind='media_execution_call'").get(`mec:${id}`) as {metadata_json:string}|undefined;return raw?view(JSON.parse(raw.metadata_json) as Row):undefined;}
 pending(){return (this.store.db.prepare("SELECT metadata_json FROM file_control_state WHERE kind='media_execution_call' AND revision IN ('issued','cleanup') ORDER BY rowid").all() as {metadata_json:string}[]).map(r=>view(JSON.parse(r.metadata_json) as Row));}
 support(id:string,supported:boolean){this.store.db.prepare("UPDATE file_control_state SET metadata_json=json_set(metadata_json,'$.supported',?) WHERE id=? AND kind='media_execution_call' AND revision='issued'").run(Number(supported),`mec:${id}`);}
 observe(id:string,value:MediaExecutionFact){
  const call=this.get(id),fact=mediaExecutionFact.parse(value);
  // A new worker incarnation cannot report the old call's outcome, but its
  // explicit `worker_restarted`/`receipt_unavailable` unknown is the proof that
  // the old recognizer is gone and the input may be replayed.
  const restarted=fact.state==='unknown'&&['worker_restarted','receipt_unavailable'].includes(fact.outcome??'');
  const receiptUnavailable=fact.state==='unknown'&&fact.outcome==='receipt_unavailable';
  if(!call||call.state==='settled'||fact.requestId!==id||!receiptUnavailable&&(fact.stage!==call.stage||!fact.incarnation||!fact.acceptedAt)||call.fact?.incarnation&&call.fact.incarnation!==fact.incarnation&&!restarted)return false;
  if(['succeeded','failed'].includes(fact.state)&&(!fact.finishedAt||fact.state==='succeeded'&&!fact.startedAt||fact.state==='failed'&&!fact.failureCode))return false;
  // A terminal observation is monotonic, even when a subsequent read fails.
  if(call.fact&&['succeeded','failed'].includes(call.fact.state))return JSON.stringify(call.fact)===JSON.stringify(fact);
  const json=JSON.stringify(fact);
  this.store.db.prepare("UPDATE file_control_state SET metadata_json=json_set(metadata_json,'$.fact',?,'$.supported',1) WHERE id=? AND kind='media_execution_call'").run(json,`mec:${id}`);return true;
 }
 settle(id:string){this.store.db.prepare("UPDATE file_control_state SET revision='settled',metadata_json=json_set(metadata_json,'$.state','settled') WHERE id=? AND kind='media_execution_call' AND revision='issued'").run(`mec:${id}`);}
 cleanup(id:string){this.store.db.prepare("UPDATE file_control_state SET revision='cleanup',metadata_json=json_set(metadata_json,'$.state','cleanup') WHERE id=? AND kind='media_execution_call'").run(`mec:${id}`);}
 erased(id:string){this.store.db.prepare("DELETE FROM file_control_state WHERE id=? AND kind='media_execution_call' AND revision='cleanup'").run(`mec:${id}`);}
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
