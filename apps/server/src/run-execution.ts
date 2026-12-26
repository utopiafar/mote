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
export type RunExecutionContext={signal:AbortSignal;operationId:string;jobId:string;commit:<T>(write:()=>T|Promise<T>)=>Promise<T>};
type Pending={work:(signal:AbortSignal,execution:RunExecutionContext)=>Promise<unknown>;beforeCommit?:()=>void|Promise<void>;done:Promise<void>;finish:()=>void};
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
 constructor(private store:Store,readonly kind:'insight',private callbacks:{exists:(id:string)=>Promise<boolean>;project:(id:string,step:ExecutionStep)=>Promise<void>;commit:(id:string,result:unknown)=>Promise<void>;failure:(id:string,error:unknown)=>Promise<void>},options:RunExecutionOptions={}){
  this.engine=options.executor??new ExecutionEngine(store);
  this.unregister=this.engine.register({kind:`${kind}.run.${this.ownerId}`,pool:'personal-insight',concurrency:options.concurrency??(()=>1),policy:EXECUTION_POLICIES.orchestration,maxAttempts:1,
   timeoutMs:step=>typeof step.input.timeoutMs==='number'?step.input.timeoutMs:null,
   validate:async step=>this.pending.has(String(step.input.runId))&&await this.callbacks.exists(String(step.input.runId)),
   execute:async(step,signal,grant)=>{
    const id=String(step.input.runId),pending=this.pending.get(id)!;
    try{return await withExecutionCancellation(signal,()=>pending.work(signal,{signal,operationId:step.operationId,jobId:id,commit:grant.commit}));}
    catch(error){
     if(!signal.aborted&&!capacityWaiting(error)){
      try{await grant.commit(()=>this.callbacks.failure(id,error));}catch(failure){
       if(!signal.aborted&&await this.callbacks.exists(id))throw failure;
      }
     }
     throw error;
    }
   },
   commit:async(step,result)=>{
    const id=String(step.input.runId);
    await this.pending.get(id)?.beforeCommit?.();
    await this.callbacks.commit(id,result);
   },
   classify:error=>error instanceof ExecutionFailure&&error.category==='waiting'?error:new ExecutionFailure('permanent',error instanceof ExecutionFailure?error.code:error instanceof DOMException&&error.name==='TimeoutError'?'timeout':'run_failed'),
   project:async step=>{
    const id=String(step.input.runId);
    if(this.engine.closed&&step.state==='waiting'){await this.engine.fail(step.id,'interrupted');return;}
    await this.callbacks.project(id,step);
    if(!['waiting','running'].includes(step.state))this.store.db.afterCommit(()=>this.finish(id));
   },
  });
 }
 id(id:string){return `${this.kind}:${id}`;}
 step(id:string){return this.engine.get(this.id(id));}
 /** Reconcile current durable receipts without replaying prompts. Single-process
  * Central marks any leftover running/waiting step not owned by this instance as interrupted. */
 async restore(id:string){
  await this.store.db.transaction(async tx=>{
   const stepId=this.id(id);
   await tx.get('SELECT id FROM jobs WHERE id=$1 FOR UPDATE',[stepId]);
   const prior=await this.engine.get(stepId);
   if(!prior)throw new StoreError('Run receipt has no canonical execution step',409);
   if(['waiting','running'].includes(prior.state)&&!this.pending.has(id)&&!this.engine.isActiveStep(stepId)){
    await this.engine.fail(stepId,'interrupted');
    await this.callbacks.project(id,(await this.engine.get(stepId))!);
   }else await this.callbacks.project(id,prior);
  });
 }
 private watchRevocations(){
  if(this.unwatchRevocation)return;
  const prefix=`${this.kind}:`;
  this.unwatchRevocation=onExecutionStepRevoked(this.store,stepId=>{
   if(!stepId.startsWith(prefix))return;
   const id=stepId.slice(prefix.length);
   if(this.pending.has(id))void this.sync(id).catch(error=>process.emitWarning(error));
  });
 }
 private unwatchIfIdle(){
  if(!this.pending.size&&this.unwatchRevocation){this.unwatchRevocation();this.unwatchRevocation=undefined;}
 }
 async start(id:string,work:Pending['work'],options:RunDeadline&Pick<Pending,'beforeCommit'>={}){
  if(this.stopped)throw new StoreError('Feature is closed',503);
  let finish!:()=>void;
  const done=new Promise<void>(resolve=>finish=resolve),pending:Pending={work,done,finish,beforeCommit:options.beforeCommit};
  await this.store.db.transaction(async tx=>{
   await this.engine.enqueue(this.id(id),`${this.kind}.run.${this.ownerId}`,
     {runId:id,ownerId:this.ownerId,...(options.timeoutMs!=null?{timeoutMs:Math.max(1,options.timeoutMs)}:{})},{id:this.id(id)});
   tx.afterCommit(()=>{
    this.started.add(this.id(id));
    this.pending.set(id,pending);
    this.watchRevocations();
    if(this.stopped)return this.engine.cancel(this.id(id));
    void this.engine.tick().catch(async error=>{
     await this.store.db.transaction(async()=>{
      if((await this.step(id))?.state!=='waiting')return;
      await this.callbacks.failure(id,error);
      await this.engine.fail(this.id(id),'run_failed');
     });
    }).catch(error=>process.emitWarning(error));
   });
  });
 }
 cancel(id:string){return this.engine.cancel(this.id(id));}
 /** Reconcile external cancellation/deletion without waiting for provider cooperation. */
 sync(id:string){
  return this.store.db.transaction(async tx=>{
   let step=await this.step(id);
   // Live handlers project waiting and running in the job transaction.
   // A reader locking a waiting row could make its only claim skip it.
   if(step&&['waiting','running'].includes(step.state)){
    if(!this.pending.has(id)||await this.callbacks.exists(id))return step;
    await this.engine.cancel(step.id);
   }
   await tx.get('SELECT id FROM jobs WHERE id=$1 FOR UPDATE',[this.id(id)]);
   step=await this.step(id);
   if(step)await this.callbacks.project(id,step);
   if(!step||!['waiting','running'].includes(step.state)){
    this.engine.abortLocal(this.id(id));tx.afterCommit(()=>this.finish(id));
   }
   return step;
  });
 }
 private finish(id:string){const pending=this.pending.get(id);if(!pending)return;this.pending.delete(id);this.unwatchIfIdle();pending.finish();queueMicrotask(()=>{void this.engine.drain([this.id(id)]).finally(()=>this.started.delete(this.id(id))).catch(()=>{});});}
 async wait(id:string){await this.sync(id);await this.pending.get(id)?.done;await this.engine.drain([this.id(id)]);}
 async close(){for(const id of [...this.pending.keys()])await this.sync(id);await Promise.all([...this.pending.values()].map(value=>value.done));await this.engine.drain([...this.started]);this.started.clear();this.unwatchIfIdle();}
 /** Revoke only this feature's work; other owners and shared pools remain live. */
 stop(){
  this.stopped=true;
  return this.stopping??=(async()=>{
   for(const id of [...this.pending.keys()]){
    const step=await this.step(id);
    if(step&&['waiting','running'].includes(step.state)){
     if(this.engine.closed)await this.engine.fail(step.id,'interrupted');else await this.engine.cancel(step.id);
    }
    await this.sync(id);
   }
   await this.close();this.unwatchRevocation?.();this.unwatchRevocation=undefined;await this.unregister();
  })();
 }
 /** Teardown only after close; shared engines retain the same lifetime as the app. */
 async dispose(){this.unwatchRevocation?.();this.unwatchRevocation=undefined;await this.unregister();}
}
export function runEnvelope(step:ExecutionStep):ExecutionEnvelope{
 const status=step.state==='waiting'?(step.error?'retry_wait':'queued'):step.state==='succeeded'?'completed':step.state==='superseded'?'superseded':step.state==='blocked'?'failed':step.state;
 return executionEnvelope({status,attempts:step.attempts,errorCode:step.error,availableAt:step.availableAt});
}
