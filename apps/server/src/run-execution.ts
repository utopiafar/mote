import {EXECUTION_POLICIES} from './execution-policy.js';
import {ExecutionEngine,ExecutionFailure,onExecutionStepRevoked,type ExecutionStep} from './execution-engine.js';
import {withExecutionCancellation} from './execution-cancellation.js';
import {executionEnvelope,type ExecutionEnvelope} from '@mote/shared/execution';
import {randomUUID} from 'node:crypto';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {ProviderFailure} from '@mote/shared';

const capacityWaiting=(error:unknown)=>error instanceof ExecutionFailure&&error.category==='waiting'||error instanceof ProviderFailure&&(error.details.admissionWaiting===true||error.details.category==='transient'&&error.details.code==='rate_limited');

export type RunExecutionOptions={executor?:ExecutionEngine;concurrency?:()=>number};
export type RunDeadline={timeoutMs?:number|null};
export type RunExecutionContext={signal:AbortSignal;operationId:string;jobId:string;commit:<T>(write:()=>T)=>T};
type Pending={work:(signal:AbortSignal,execution:RunExecutionContext)=>Promise<unknown>;done:Promise<void>;finish:()=>void};
/** Non-replayable interactive work uses the same claims and commit fences as
 * background work. Only identifiers enter durable inputs; prompts stay in their
 * existing vault. A restart records interruption, never resubmits a model call. */
export class RunExecution {
 readonly engine:ExecutionEngine;
 private pending=new Map<string,Pending>();
 private started=new Set<string>();
 private unregister:()=>void|Promise<void>;
 private stopped=false;
 private stopping?:Promise<void>;
 private ownerId=randomUUID();
 private unwatchRevocation?:()=>void;
 constructor(private store:Store,readonly kind:'insight',private callbacks:{exists?:(id:string)=>boolean;project:(id:string,step:ExecutionStep)=>void;commit:(id:string,result:unknown)=>void;failure:(id:string,error:unknown)=>void},options:RunExecutionOptions={}){
  this.engine=options.executor??new ExecutionEngine(store);
  this.unregister=this.engine.register({kind:`${kind}.run.${this.ownerId}`,pool:'personal-insight',concurrency:options.concurrency??(()=>1),policy:EXECUTION_POLICIES.orchestration,maxAttempts:1,
   timeoutMs:step=>typeof step.input.timeoutMs==='number'?step.input.timeoutMs:null,
   validate:step=>this.pending.has(String(step.input.runId))&&(this.callbacks.exists?.(String(step.input.runId))??true),
   execute:async(step,signal)=>{const id=String(step.input.runId),pending=this.pending.get(id)!;
    const fence=String(store.db.prepare('SELECT fence FROM jobs WHERE id=?').get(step.id)?.fence??'');
    const commit=<T>(write:()=>T):T=>{signal.throwIfAborted();const db=store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');try{if(!fence||!this.engine.isCurrentGrant(step.id,fence))throw new StoreError('Run execution grant expired',409);const result=write();if(own)db.exec('COMMIT');return result;}catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}};
    try{return await withExecutionCancellation(signal,()=>pending.work(signal,{signal,operationId:step.operationId,jobId:id,commit}));}
    catch(error){if(!signal.aborted&&!capacityWaiting(error)){try{commit(()=>this.callbacks.failure(id,error));}catch{/* A revoked/deleted run cannot write failure history. */}}throw error;}
   },
   commit:(step,result)=>this.callbacks.commit(String(step.input.runId),result),
   classify:error=>error instanceof ExecutionFailure&&error.category==='waiting'?error:new ExecutionFailure('permanent',error instanceof ExecutionFailure?error.code:error instanceof DOMException&&error.name==='TimeoutError'?'timeout':'run_failed'),
   project:step=>{const id=String(step.input.runId);if(this.engine.closed&&step.state==='waiting'){this.engine.fail(step.id,'interrupted');return;}this.callbacks.project(id,step);if(!['waiting','running'].includes(step.state))this.finish(id);},
  });
 }
 id(id:string){return `${this.kind}:${id}`;}
 step(id:string){return this.engine.get(this.id(id));}
 /** Reconcile current durable receipts without replaying prompts. Single-process
  * Central marks any leftover running/waiting step not owned by this instance as interrupted. */
 restore(id:string,input:{state:ExecutionStep['state'];attempts?:number;createdAt:string;updatedAt:string;error?:string;availableAt?:number}){
  void input;
  const stepId=this.id(id),prior=this.engine.get(stepId);
  if(prior){
   if(['waiting','running'].includes(prior.state)&&!this.pending.has(id)&&!this.engine.isActiveStep(stepId)){
    this.engine.fail(stepId,'interrupted');
    this.callbacks.project(id,this.engine.get(stepId)!);
   }else this.callbacks.project(id,prior);
   return;
  }
  throw new StoreError('Run receipt has no canonical execution step',409);
 }
 private watchRevocations(){
  if(this.unwatchRevocation)return;
  const prefix=`${this.kind}:`;
  this.unwatchRevocation=onExecutionStepRevoked(this.store,stepId=>{
   if(!stepId.startsWith(prefix))return;
   const id=stepId.slice(prefix.length);
   if(this.pending.has(id))this.sync(id);
  });
 }
 private unwatchIfIdle(){
  if(!this.pending.size&&this.unwatchRevocation){this.unwatchRevocation();this.unwatchRevocation=undefined;}
 }
 start(id:string,work:Pending['work'],options:RunDeadline={},journal?:()=>void){
  if(this.stopped)throw new StoreError('Feature is closed',503);
  this.started.add(this.id(id));let finish!:()=>void;const done=new Promise<void>(resolve=>finish=resolve),pending:Pending={work,done,finish};this.pending.set(id,pending);this.watchRevocations();
  const own=!this.store.db.isTransaction;if(own)this.store.db.exec('BEGIN IMMEDIATE');
  try{journal?.();
   this.engine.enqueue(this.id(id),`${this.kind}.run.${this.ownerId}`,{runId:id,ownerId:this.ownerId,...(options.timeoutMs!==undefined&&options.timeoutMs!==null?{timeoutMs:Math.max(1,options.timeoutMs)}:{})},{id:this.id(id)});
   if(own)this.store.db.exec('COMMIT');
   void this.engine.tick().catch(error=>{this.callbacks.failure(id,error);this.engine.fail(this.id(id),'run_failed');});
  }catch(error){if(own&&this.store.db.isTransaction)this.store.db.exec('ROLLBACK');this.pending.delete(id);this.started.delete(this.id(id));this.unwatchIfIdle();finish();throw error;}
 }
 cancel(id:string){this.engine.cancel(this.id(id));}
 /** Reconcile external cancellation/deletion without waiting for provider cooperation. */
 sync(id:string){
  let step=this.step(id);
  if(this.pending.has(id)&&this.callbacks.exists?.(id)===false&&step&&['waiting','running'].includes(step.state)){this.engine.cancel(step.id);step=this.step(id);}
  if(step)this.callbacks.project(id,step);
  if(!step||!['waiting','running'].includes(step.state)){this.engine.abortLocal(this.id(id));this.finish(id);}
  return step;
 }
 private finish(id:string){const pending=this.pending.get(id);if(!pending)return;this.pending.delete(id);this.unwatchIfIdle();pending.finish();queueMicrotask(()=>{void this.engine.drain([this.id(id)]).finally(()=>this.started.delete(this.id(id))).catch(()=>{});});}
 async wait(id:string){this.sync(id);await this.pending.get(id)?.done;await this.engine.drain([this.id(id)]);}
 async close(){for(const id of [...this.pending.keys()])this.sync(id);await Promise.all([...this.pending.values()].map(value=>value.done));await this.engine.drain([...this.started]);this.started.clear();this.unwatchIfIdle();}
 /** Revoke only this feature's work; other owners and shared pools remain live. */
 stop(){if(this.stopping)return this.stopping;this.stopped=true;for(const id of [...this.pending.keys()]){const step=this.step(id);if(step&&['waiting','running'].includes(step.state)){if(this.engine.closed)this.engine.fail(step.id,'interrupted');else this.engine.cancel(step.id);}this.sync(id);}this.stopping=(async()=>{await this.close();this.unwatchRevocation?.();this.unwatchRevocation=undefined;await this.unregister();})();return this.stopping;}
 /** Teardown only after close; shared engines retain the same lifetime as the app. */
 dispose(){this.unwatchRevocation?.();this.unwatchRevocation=undefined;this.unregister();}
}
export function runEnvelope(step:ExecutionStep):ExecutionEnvelope{
 const status=step.state==='waiting'?(step.error?'retry_wait':'queued'):step.state==='succeeded'?'completed':step.state==='superseded'?'superseded':step.state==='blocked'?'failed':step.state;
 return executionEnvelope({status,attempts:step.attempts,errorCode:step.error,availableAt:step.availableAt});
}
