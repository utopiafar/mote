import {isSerializationOrDeadlock,pgFailureCode,type PgTransaction} from './pg-database.js';
import {lockEvidence,PgParams} from './pg-evidence.js';
import {asyncFlatMap} from './async-collections.js';
import {ProviderFailure} from '@mote/shared';
import {randomUUID,createHash} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {type JobCandidate,blockedDependents,dependenciesSatisfied,jobCandidates,JOB_PAGE_SIZE} from './job-discovery.js';
import {DEFAULT_EVENT_LOOP_BUDGET_MS,scheduleNextTick,yieldTurn} from './event-loop-yield.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {withJobQueryScope} from './query-authority.js';
import {withExecutionCancellation} from './execution-cancellation.js';
import {failureContext,retainFailureContext,safeFailureContext,type FailureContext} from './execution-failures.js';
import {EXECUTION_POLICIES,type ExecutionPolicy} from './execution-policy.js';
import {linkOperation,publishStepOperationChanges,syncActionJobForStep,updateStepMembershipOptional,type OperationMembership} from './operation-projection.js';

export type ExecutionState='waiting'|'running'|'blocked'|'succeeded'|'failed'|'cancelled'|'superseded';
export type ExecutionLane='background'|'interactive';
export type ExecutionPoolAdmission={concurrency:Record<ExecutionLane,()=>number>;lane:(step:ExecutionStep)=>ExecutionLane};
export type ExecutionStep={id:string;operationId:string;kind:string;pool:string;input:Record<string,unknown>;state:ExecutionState;attempts:number;availableAt:number;subjectItemId?:string;error?:string};
export type ExecutionFailureReceipt=FailureContext&{stepId:string;operationId:string;kind:string;state:ExecutionState;category:ExecutionFailure['category'];code:string;attempt:number;at:string;executionStarted?:false;admissionWaiting?:true;availableAt?:number};

export interface ExecutionGrant {
 assert():Promise<void>;
 commit<T>(write:()=>T|Promise<T>):Promise<T>;
}

export class ExecutionFailure extends Error {
 constructor(readonly category:'transient'|'permanent'|'blocked'|'stale'|'waiting',readonly code:string,readonly retryAfterMs?:number){super(code);}
}

type MaybePromise<T>=T|Promise<T>;
export interface ExecutionHandler {
 /** The originating program or plugin can be cancelled while its SQL cancel
  * request is waiting for this worker's leased row. */
 signal?:AbortSignal;
 kind:string;pool:string;concurrency:()=>number;
 policy?:ExecutionPolicy;
 /** Domain commands may withdraw waiting or running jobs. Acquire their
  * locks before pinning the candidate or the publishing grant. */
 claimLocks?:()=>readonly string[];
 validate:(step:ExecutionStep)=>MaybePromise<boolean>;
 validateGrant?:(step:ExecutionStep)=>MaybePromise<boolean>;
 resourceKeys?:(step:ExecutionStep)=>MaybePromise<string[]>;
 readyToSettle?:(now:number)=>MaybePromise<readonly {id:string;childState:'failed'|'succeeded'}[]>;
 admit?:(step:ExecutionStep)=>MaybePromise<ExecutionFailure|undefined>;
 execute:(step:ExecutionStep,signal:AbortSignal,grant:ExecutionGrant)=>Promise<unknown>;
 commit:(step:ExecutionStep,result:unknown)=>MaybePromise<void>;
 project?:(step:ExecutionStep)=>MaybePromise<void>;
 classify?:(error:unknown)=>ExecutionFailure;
 timeoutMs?:number|null|((step:ExecutionStep)=>number|null);
 maxAttempts?:number;
 maxRecoveryWindowMs?:number|null;
 failureContext?:(step:ExecutionStep)=>MaybePromise<FailureContext>;
}

type ProgramStep<T>=OperationMembership&{
 // After membership is bound, the owning program can settle durable recovery
 // evidence under its parent grant. Failed steps have no default retry.
 onFailedReplay?:(step:ExecutionStep)=>Promise<void>;
 id:string;operationId:string;kind:string;pool:string;input:Record<string,unknown>;signal:AbortSignal;validate:()=>MaybePromise<boolean>;resourceKeys?:string[];admit?:()=>MaybePromise<ExecutionFailure|undefined>;execute:(signal:AbortSignal)=>Promise<unknown>;commit:(result:unknown)=>MaybePromise<void>;read:()=>MaybePromise<T|undefined>;project:(step:ExecutionStep)=>MaybePromise<void>;cached?:boolean;missingDurableResultCode?:string;initialAttempts?:number;policy?:ExecutionPolicy;timeoutMs?:number|null;maxAttempts?:number;maxRecoveryWindowMs?:number|null;classify?:(error:unknown)=>ExecutionFailure};
type Row=JobCandidate&{created_at:number;fence:string|null;lease_until:number;recovery_deadline?:number;
 depends_on?:string[];failure_json?:string|null;payload_json?:string|null;slot?:string;generation?:string;
 active:boolean;optional?:boolean;ancestors_json:{op:string;opt?:number}[]};
// Cap speculative row locks, not running work. A large lane must still
// yield to an owner cancellation before claiming its entire first wave.
const MAX_PENDING_CLAIMS=4;
type ActiveExecution={refill?:boolean;recoveredElsewhere?:boolean;controller:AbortController;task:Promise<void>;pool:string;kind:string;lane:ExecutionLane;fence:string;claimed:boolean;resources:string[]};

// Leases are renewed independently of the handler timeout (which may be null).
const LEASE_MS=30000;
const view=(row:JobCandidate):ExecutionStep=>({id:row.id,operationId:row.operation_id,kind:row.kind,pool:row.pool,input:row.input,state:row.state,attempts:row.attempts,availableAt:row.available_at,...(row.subject_item_id?{subjectItemId:row.subject_item_id}:{}),...(row.error?{error:row.error}:{})});
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>[key,canonical(v)])):value;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const interrupted=new Error('Execution interrupted');
const waitStepMeta=new WeakMap<object,{pool:string;resourceKeys:readonly string[]}>();

const vaultHeldResources=new Map<string,Map<string,string>>();
const vaultActiveSteps=new Map<string,Map<string,Set<ActiveExecution>>>();
const stepRevocationListeners=new Map<string,Set<(stepId:string)=>void>>();
function vaultKey(store:Store):string{
 return store.directory;
}

/** Subscribe to cross-engine step cancellation/failure notifications on the same vault. */
export function onExecutionStepRevoked(store:Store,listener:(stepId:string)=>void):()=>void{
 const key=vaultKey(store);
 let set=stepRevocationListeners.get(key);
 if(!set){set=new Set();stepRevocationListeners.set(key,set);}
 set.add(listener);
 return ()=>{set.delete(listener);if(!set.size)stepRevocationListeners.delete(key);};
}
function notifyStepRevoked(vaultId:string,stepId:string){
 const set=stepRevocationListeners.get(vaultId);
 if(!set)return;
 for(const listener of [...set])try{listener(stepId);}catch{/* Listeners never affect durable state. */}
}

/** Unified single-table durable job queue for Mote Central (Option B).
 * Replaces ExecutionEngine + ProcessingRuntime shadow tables + DelegationRuntime queues
 * with one PostgreSQL `jobs` table, per-pool concurrency, backoff retry, cancellation, and recovery. */
type AdmissionResult = {error:unknown} | {started:Map<string,Promise<void>>};

export class JobQueue {
 /** Stop this program without issuing durable owner cancellation. */
 static interrupt(controller:AbortController){controller.abort(interrupted);}
 private modelAuthority?:{wakeAfterDeferral?(step:ExecutionStep):Promise<boolean>;captureStep(step:ExecutionStep,replay?:boolean):MaybePromise<void>;assertStep(step:ExecutionStep):MaybePromise<void>;commitStep<T>(step:ExecutionStep,task:()=>MaybePromise<T>):MaybePromise<T>;runStep<T>(step:ExecutionStep,task:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal):Promise<T>};
 bindModelAuthority(authority:NonNullable<JobQueue['modelAuthority']>){if(this.modelAuthority)throw Error('Model authority is already installed');this.modelAuthority=authority;}
 private programs=new Map<string,Promise<unknown>>();
 private handlers=new Map<string,ExecutionHandler>();
 private admissions=new Map<string,ExecutionPoolAdmission>();
 private active=new Map<string,ActiveExecution>();
 private cancellationAliases=new Map<string,{stepId:string;cancelled:boolean}>();
 private readonly vaultId:string;
 private fairnessSeq=new Map<string,number>();
 private fairnessLast=new Map<string,Map<string,number>>();
 private stopping=false;
 private quiescing=false;
 private startup?:{tickRequested:boolean};

 deferStartupDispatch(){
  if(this.startup)throw Error('Execution startup is already pending');
  const startup={tickRequested:false};this.startup=startup;
  return ()=>{
   if(this.startup!==startup)return;
   this.startup=undefined;
   if(startup.tickRequested)this.scheduleTick();
  };
 }

 private readonly continuation=new AsyncLocalStorage<()=>Promise<void>>();
 private readonly currentClaim=new AsyncLocalStorage<{id:string;fence:string}>();
 private readonly poolWaiters=new Map<string,Set<string>>();
 private readonly resourceWaiters=new Map<string,Set<string>>();
 private registerCapacityWaiter(stepId:string,meta:{pool:string;resourceKeys:readonly string[]}){
  const add=(map:Map<string,Set<string>>,key:string)=>{
   let set=map.get(key);
   if(!set){set=new Set();map.set(key,set);}
   if(set.size<1024)set.add(stepId);
  };
  add(this.poolWaiters,meta.pool);
  for(const key of meta.resourceKeys)add(this.resourceWaiters,key);
 }
 private wakeWaiterSet(map:Map<string,Set<string>>,key:string){
  const set=map.get(key);
  if(!set?.size)return;
  map.delete(key);
  for(const stepId of set)void this.wakeWaitingStep(stepId).catch(error=>process.emitWarning(error));
 }
 private hasPoolCapacityNow(pool:string,resourceKeys:readonly string[]){
  if(resourceKeys.length&&this.hasResourceConflict('',resourceKeys))return false;
  const active=this.activeCount(pool,'background');
  if(active===0)return true;
  const hasPoolHandler=[...this.handlers.values()].some(h=>h.pool===pool);
  if(!hasPoolHandler&&!this.admissions.has(pool))return false;
  return active<this.limit(pool,'background');
 }
 private async assertAdmission(){
  if(this.stopping)throw new StoreError('Execution engine is closed',503);
  if(this.quiescing){const assert=this.continuation.getStore();if(!assert)throw new StoreError('Execution engine is quiescing',503);await assert();}
 }

 private pumping?:Promise<AdmissionResult>;
 private pumpAgain=false;
 private scheduled:(()=>void)|undefined;
 private failureReceiptWriteFailures=0;

 constructor(readonly store:Store,private now=Date.now){
  this.vaultId=vaultKey(store);
 }

 clock(){return this.now();}
 get closed(){return this.stopping;}
 private policy(handler:ExecutionHandler,step:ExecutionStep){const base=handler.policy??EXECUTION_POLICIES.orchestration;return {timeoutMs:handler.timeoutMs===undefined?base.timeoutMs:typeof handler.timeoutMs==='function'?handler.timeoutMs(step):handler.timeoutMs,maxAttempts:handler.maxAttempts??base.maxAttempts,maxRecoveryWindowMs:handler.maxRecoveryWindowMs===undefined?base.maxRecoveryWindowMs:handler.maxRecoveryWindowMs};}
 configurePool(pool:string,admission:ExecutionPoolAdmission){this.admissions.set(pool,admission);}
 private lane(step:ExecutionStep):ExecutionLane{return this.admissions.get(step.pool)?.lane(step)==='interactive'?'interactive':'background';}
 private limit(pool:string,lane:ExecutionLane){
  const admission=this.admissions.get(pool),configured=admission?admission.concurrency[lane]():Math.min(...[...this.handlers.values()].filter(handler=>handler.pool===pool).map(handler=>handler.concurrency()));
  return Math.max(1,Math.min(lane==='background'?32:Number.MAX_SAFE_INTEGER,Math.floor(configured)));
 }
 private running(pool:string,lane:ExecutionLane){
  let count=0;
  const map=vaultActiveSteps.get(this.vaultId);
  if(map)for(const entries of map.values())for(const entry of entries)if(entry.claimed&&entry.pool===pool&&entry.lane===lane)count++;
  return count;
 }
 private activeCount(pool:string,lane:ExecutionLane){
  let count=0;
  const map=vaultActiveSteps.get(this.vaultId);
  if(map)for(const entries of map.values())for(const entry of entries)if(entry.pool===pool&&entry.lane===lane)count++;
  return count;
 }
 private recordFairnessStart(pool:string,operationId:string){
  const next=(this.fairnessSeq.get(pool)??0)+1;
  this.fairnessSeq.set(pool,next);
  let map=this.fairnessLast.get(pool);
  if(!map){map=new Map();this.fairnessLast.set(pool,map);}
  map.delete(operationId);map.set(operationId,next);
  if(map.size>2048){
   for(const [key,value] of map){
    if(value!==-1){map.delete(key);if(map.size<=1024)break;}
   }
  }
 }
 private markVaultActive(stepId:string,entry:ActiveExecution){
  let map=vaultActiveSteps.get(this.vaultId);
  if(!map){map=new Map();vaultActiveSteps.set(this.vaultId,map);}
  let entries=map.get(stepId);
  if(!entries){entries=new Set();map.set(stepId,entries);}
  entries.add(entry);
 }
 private unmarkVaultActive(stepId:string,entry:ActiveExecution){
  const map=vaultActiveSteps.get(this.vaultId);
  if(!map)return;
  const entries=map.get(stepId);
  if(!entries)return;
  entries.delete(entry);
  if(!entries.size){map.delete(stepId);if(!map.size)vaultActiveSteps.delete(this.vaultId);}
 }
 private isVaultActiveStep(stepId:string):boolean{
  return (vaultActiveSteps.get(this.vaultId)?.get(stepId)?.size??0)>0;
 }
 private heldResourceMap(create=false):Map<string,string>|undefined{
  let map=vaultHeldResources.get(this.vaultId);
  if(!map&&create){map=new Map();vaultHeldResources.set(this.vaultId,map);}
  return map;
 }
 private async resourceKeysFor(step:ExecutionStep,handler:ExecutionHandler){
  const keys=await handler.resourceKeys?.(step);
  return keys?.length?[...new Set(keys)]:[];
 }
 private hasResourceConflict(stepId:string,keys:readonly string[]):boolean{
  const held=this.heldResourceMap();
  if(!held||!held.size)return false;
  for(const key of keys){
   const owner=held.get(key);
   if(owner===undefined||owner===stepId)continue;
   return true;
  }
  return false;
 }
 private acquireResources(stepId:string,entry:ActiveExecution,keys:readonly string[]){
  if(!keys.length)return;
  const held=this.heldResourceMap(true)!;
  entry.resources=[...keys];
  for(const key of entry.resources)held.set(key,stepId);
 }
 private releaseResources(stepId:string,entry:ActiveExecution){
  if(!entry.resources.length)return;
  const released=entry.resources;
  const held=this.heldResourceMap();
  if(held){
   for(const key of released)if(held.get(key)===stepId)held.delete(key);
   if(!held.size)vaultHeldResources.delete(this.vaultId);
  }
  entry.resources=[];
  for(const key of released)this.wakeWaiterSet(this.resourceWaiters,key);
 }

 async poolSnapshot(pool:string){
  const lanes=this.admissions.has(pool)?['background','interactive'] as const:['background'] as const;
  const waiting=await this.store.db.all("SELECT * FROM jobs WHERE pool=$1 AND state='waiting'",[pool]) as Row[];
  return Object.fromEntries(lanes.map(lane=>[lane,{limit:this.limit(pool,lane),running:this.running(pool,lane),waiting:waiting.filter(row=>this.lane(view(row))===lane).length}]));
 }

 register(handler:ExecutionHandler){
  if(this.stopping||this.quiescing&&!this.continuation.getStore())throw new StoreError('Execution engine is closed',503);
  if(this.handlers.has(handler.kind))throw Error('Duplicate execution handler');
  this.handlers.set(handler.kind,handler);
  return async()=>{
   if(this.handlers.get(handler.kind)!==handler)return;
   this.handlers.delete(handler.kind);
   const running=[...this.active.values()].filter(value=>value.kind===handler.kind);
   for(const value of running)value.controller.abort(interrupted);
   await Promise.allSettled(running.map(value=>value.task));
  };
 }

 async enqueue(operationId:string,kind:string,input:Record<string,unknown>,options:OperationMembership&{id?:string;dependencies?:string[];payloadJson?:string;subjectItemId?:string;initial?:{state:ExecutionState;attempts:number;availableAt:number;error?:string}}={}){
  await this.assertAdmission();
  const handler=this.handlers.get(kind);if(!handler)throw new StoreError('Execution handler unavailable',409);
  input=canonical(input) as Record<string,unknown>;
  const json=JSON.stringify(input);
  const rawSubject=options.subjectItemId??(typeof input.subjectItemId==='string'?input.subjectItemId:typeof input.itemId==='string'?input.itemId:typeof input.captureId==='string'?input.captureId:typeof input.materialId==='string'?input.materialId:undefined);
  const subjectItemId=rawSubject&&rawSubject.length<=256?rawSubject:null;
  const id=options.id??hash([operationId,kind,input]),now=this.now(),db=this.store.db;
  return db.transaction(async tx=>{
   await lockEvidence(tx,['job:'+id]);
   const existing=await tx.get<Row>('SELECT * FROM jobs WHERE id=$1 FOR UPDATE',[id]);
   if(existing&&(existing.kind!==kind||kind==='actions.extract'&&existing.operation_id!==operationId||JSON.stringify(canonical(existing.input))!==json))throw new StoreError('Execution identity conflict',409);
   const deps=[...new Set([...(existing?.depends_on??[]),...(options.dependencies??[])])];
   if(!existing){
    const inserted=await tx.get<Row>(`INSERT INTO jobs(id,operation_id,kind,pool,input,state,depends_on,payload_json,subject_item_id,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,'waiting',$6,$7,$8,$9,$9) RETURNING *`,
      [id,operationId,kind,handler.pool,json,JSON.stringify(deps),options.payloadJson??null,subjectItemId,now]);
    await this.modelAuthority?.captureStep(view(inserted!));
    if(options.initial){
     const seed=options.initial;
     await tx.run('UPDATE jobs SET state=$1,attempts=$2,available_at=$3,error=$4 WHERE id=$5',
       [seed.state==='running'?'waiting':seed.state,seed.attempts,seed.availableAt,seed.state==='running'?'interrupted':seed.error??null,id]);
    }
   }else{
    if(existing.operation_id===operationId)await this.modelAuthority?.captureStep(view(existing),true);
    await tx.run(`UPDATE jobs SET depends_on=$2,payload_json=coalesce($3,payload_json),
      subject_item_id=coalesce(subject_item_id,$4) WHERE id=$1`,[id,JSON.stringify(deps),options.payloadJson??null,subjectItemId]);
   }
   if(kind==='actions.extract')await syncActionJobForStep(db,id);
   await linkOperation(this.store,operationId,id,options,()=>this.project(id));
   return id;
  });
 }

 recordCancellation(input:Pick<ExecutionStep,'id'|'operationId'|'kind'|'pool'|'input'>){
  const json=JSON.stringify(canonical(input.input)),db=this.store.db,now=this.now();
  return db.transaction(async tx=>{
   await lockEvidence(tx,['job:'+input.id]);
   const prior=await this.get(input.id);
   if(prior&&(prior.operationId!==input.operationId||prior.kind!==input.kind||prior.pool!==input.pool||JSON.stringify(canonical(prior.input))!==json||prior.state!=='cancelled'))throw new StoreError('Execution identity conflict',409);
   if(!prior){
    await tx.run(`INSERT INTO jobs(id,operation_id,kind,pool,input,state,error,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,'cancelled','cancelled',$6,$6)`,[input.id,input.operationId,input.kind,input.pool,json,now]);
    if(input.kind==='actions.extract')await syncActionJobForStep(db,input.id);
   }
   await linkOperation(this.store,input.operationId,input.id);
   return (await this.get(input.id))!;
  });
 }

 // A batch and its task projections share the queue's commit. Never take
 // the projection lock before claiming existing jobs. A worker already owns
 // its job when it validates or publishes the parent.
 async publishBatch<T>(write:()=>Promise<T>){
  return this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['batch:records']);
   return write();
  });
 }
 async readBatch<T>(id:string,read:()=>Promise<T>){
  const db=this.store.db;
  if(!db.inTransaction)return db.transaction(read,{isolation:'repeatable read'});
  // A claim already owns its job. A savepoint cannot upgrade the parent's
  // snapshot. Hold the batch task while validating and projecting this
  // transition so a sibling's progress cannot appear to revoke its inputs.
  await db.get("SELECT id FROM task_records WHERE kind='batch' AND id=$1 FOR UPDATE",[id]);
  return read();
 }
 async batchSteps(id:string){
  return (await this.store.db.all<Row>(`SELECT * FROM jobs WHERE kind IN ('batch.item','batch.reduce')
    AND input->>'batchId'=$1 ORDER BY queue_seq`,[id])).map(view);
 }
 async interruptedBatchSteps(){
  return (await this.store.db.all<Row>(`SELECT * FROM jobs WHERE kind IN ('batch.item','batch.reduce')
    AND state IN ('failed','blocked','cancelled','superseded') ORDER BY queue_seq`)).map(view);
 }
 async pendingAutomaticBatches(){
  const rows=await this.store.db.all<{id:string}>(`SELECT DISTINCT input->>'batchId' AS id FROM jobs
    WHERE kind IN ('batch.item','batch.reduce') AND state NOT IN ('succeeded','cancelled','superseded')
      AND input->'automatic'='true'::jsonb ORDER BY id`);
  return rows.map(row=>row.id);
 }
 async cancelBatch(id:string,reason:'cancel'|'replace'|'stop',project:()=>Promise<boolean>){
  const db=this.store.db;
  if(reason==='cancel'&&db.inTransaction)throw new StoreError('Batch cancellation requires its own transaction',409);
  if(reason==='replace'&&!db.inTransaction)throw new StoreError('Batch replacement requires its owner transaction',409);
  await db.transaction(async tx=>{
   const steps=await tx.all<{id:string}>(`SELECT id FROM jobs WHERE kind IN ('batch.item','batch.reduce')
     AND input->>'batchId'=$1 ORDER BY queue_seq FOR UPDATE`,[id]);
   if(!await project())return;
   // cancel() projects the item and registers aborts only after the outer
   // commit. The owner stop command aborts all granted work together.
   for(const step of steps)await this.cancel(step.id,reason!=='stop');
  });
 }
 async stepStates(ids:readonly string[]){
  const rows=await this.store.db.all<{id:string;state:ExecutionState}>('SELECT id,state FROM jobs WHERE id=ANY($1)',[ids]);
  return new Map(rows.map(row=>[row.id,row.state]));
 }

 async get(id:string){const row=await this.store.db.get<Row>('SELECT * FROM jobs WHERE id=$1',[id]);return row?view(row):undefined;}
 async failure(id:string):Promise<ExecutionFailureReceipt|undefined> {
  return (await this.store.db.get<{failure_json:ExecutionFailureReceipt|null}>('SELECT failure_json FROM jobs WHERE id=$1',[id]))?.failure_json??undefined;
 }
 failureDiagnostics(){return {writeFailures:this.failureReceiptWriteFailures};}

 private async retainFailure(step:ExecutionStep,state:ExecutionState,failure:ExecutionFailure,error?:unknown){
  let hostContext:FailureContext={};try{hostContext=await this.handlers.get(step.kind)?.failureContext?.(step)??{};}catch{/* ignore */}
  try{
   const sqlState=pgFailureCode(error);
   if(sqlState)hostContext={causeCode:sqlState,...hostContext};
   const context={...hostContext,...failureContext(error)},receipt:ExecutionFailureReceipt={...safeFailureContext(context),stepId:step.id,operationId:step.operationId,kind:step.kind,state,category:failure.category,code:/^[a-z][a-z0-9_.:-]{0,99}$/.test(failure.code)?failure.code:'execution_failed',attempt:step.attempts,at:new Date(this.now()).toISOString(),...(error instanceof ProviderFailure&&error.details.executionStarted===false?{executionStarted:false as const}:{}),...(error instanceof ProviderFailure&&error.details.admissionWaiting===true?{admissionWaiting:true as const}:{}),...(state==='waiting'&&step.availableAt>0?{availableAt:step.availableAt}:{})};
   // Optional diagnostics must not abort the fenced state transition or
   // dispatch the failed operation again. Isolate the write in a savepoint.
   await this.store.db.transaction(tx=>tx.run('UPDATE jobs SET failure_json=$1 WHERE id=$2',[receipt,step.id]));
  }catch(error){
   if(isSerializationOrDeadlock(error))throw error;
   this.store.db.afterCommit(()=>{this.failureReceiptWriteFailures++;});
  }
 }

 async failedSemanticWork(operationId:string){
  type Work={processor?:string;config?:{artifactId?:string;modelFingerprint?:string};artifactInputs?:{id:string;revision:string}[]};
  return this.store.db.all<{id:string;job:Work}>(`SELECT id,payload_json AS job FROM jobs
    WHERE kind='context-dag.semantic' AND payload_json IS NOT NULL AND state IN ('failed','blocked')
      AND (operation_id=$1 OR ancestors_json @> jsonb_build_array(jsonb_build_object('op',$1::text)))`,[operationId]);
 }

 /** Retry, automatic recovery and draining have different eligibility.
  * The caller still invokes retry/drain to revalidate the current step. */
 async actionSteps(purpose:'retry'|'resume'|'drain'){
  const query={
   retry:"state IN ('failed','blocked','stale','cancelled')",
   resume:"state='blocked' AND error IN ('actions_disabled','actions_closed','model_not_configured')",
   drain:"state IN ('waiting','running') ORDER BY queue_seq LIMIT 200",
  }[purpose];
  const rows=await this.store.db.all<{id:string}>("SELECT id FROM jobs WHERE kind='actions.extract' AND "+query);
  return rows.map(row=>row.id);
 }

 async retryableMemorySteps(operationId:string){
  const rows=await this.store.db.all<Row>(`SELECT * FROM jobs WHERE operation_id=$1 AND
    (kind='memory.batch' OR kind='memory.phase' OR kind LIKE 'memory.phase.%' OR kind='memory.input')
    AND state IN ('waiting','blocked','failed')`,[operationId]);
  return rows.map(view);
 }

 async list(args:{operationId?:string;kind?:string;state?:ExecutionState;cursor?:number;limit?:number}={}){
  const limit=Math.max(1,Math.min(args.limit??50,100));
  const p=new PgParams(),where:string[]=[];
  if(args.operationId)where.push(`(operation_id=${p.bind(args.operationId)} OR ancestors_json @> ${p.bind(JSON.stringify([{op:args.operationId}]))}::jsonb)`);
  if(args.kind)where.push('kind='+p.bind(args.kind));
  if(args.state)where.push('state='+p.bind(args.state));
  if(args.cursor!==undefined)where.push('queue_seq<'+p.bind(args.cursor));
  const rows=await this.store.db.all<Row&{queue_seq:number}>(`SELECT * FROM jobs
    ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY queue_seq DESC LIMIT ${p.bind(limit+1)}`,p.values);
  return {items:rows.slice(0,limit).map(view),nextCursor:rows.length>limit?rows[limit-1].queue_seq:null};
 }

 async reconcileActiveMembership(kinds:readonly string[],optional:(step:ExecutionStep)=>MaybePromise<boolean|undefined>){
  const db=this.store.db;
  const rows=await db.all('SELECT e.* FROM jobs e WHERE e.active AND e.kind IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))',[JSON.stringify(kinds)]) as Row[];
  for(const row of rows){
   const desired=await optional(view(row));
   if(desired!==undefined&&desired!==row.optional)await updateStepMembershipOptional(this.store,row.operation_id,row.id,desired);
  }
 }

 async project(id:string){
  const step=await this.get(id);
  if(step)await this.handlers.get(step.kind)?.project?.(step);
 }

 private deferredLocalEffects=new AsyncLocalStorage<Array<()=>void>>();
 async deferLocalEffects(write:()=>MaybePromise<void>){
  const parent=this.deferredLocalEffects.getStore(),effects:Array<()=>void>=[];
  await this.deferredLocalEffects.run(effects,write);
  // Nested cancellations populate their effect list on commit. Forward it
  // after those hooks run, before the outer owner invokes its cleanup.
  if(parent){this.store.db.afterCommit(()=>{parent.push(...effects);});return ()=>{};}
  let applied=false;
  return ()=>{if(applied)return;applied=true;const errors:unknown[]=[];for(const effect of effects)try{effect();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Execution local cleanup failed');};
 }
 localEffect(effect:()=>void){
  const effects=this.deferredLocalEffects.getStore();
  this.store.db.afterCommit(()=>{if(effects)effects.push(effect);else effect();});
 }

 cancel(id:string,abortLocal=true,reason='cancelled'){
  if(!/^[a-z][a-z0-9_]{0,80}$/.test(reason))throw new StoreError('Invalid cancellation reason',400);
  const alias=this.cancellationAliases.get(id);
  const db=this.store.db;
  return db.transaction(async tx=>{
   if(alias){this.localEffect(()=>{alias.cancelled=true;});id=alias.stepId;}
   const changed=await tx.run(`UPDATE jobs SET state='cancelled',fence=NULL,lease_until=0,error=$1,updated_at=$2
     WHERE id=$3 AND state NOT IN ('succeeded','superseded','cancelled')`,[reason,this.now(),id]);
   await this.project(id);
   if(changed.changes){await publishStepOperationChanges(db,id);this.localEffect(()=>notifyStepRevoked(this.vaultId,id));}
   if(abortLocal)this.abortLocal(id);
  });
 }

 /** Deactivate and mark superseded any unclaimed waiting dynamic steps that are no
  * longer needed by their parent operation. Preserves durable phase artifacts. */
 retireWaitingSteps(ids:readonly string[],reason='superseded'){
  const db=this.store.db,now=this.now();
  return db.transaction(async tx=>{
   let retired=0;
   for(const id of ids){
    if(this.isActiveStep(id))continue;
    const row=await tx.get("SELECT active FROM jobs WHERE id=$1 AND state='waiting' FOR UPDATE",[id]);
    if(!row)continue;
    if(row.active)await publishStepOperationChanges(db,id);
    await tx.run(`UPDATE jobs SET state='superseded',active=false,recovery_deadline=0,fence=NULL,lease_until=0,error=$1,updated_at=$2 WHERE id=$3`,[reason,now,id]);
    await syncActionJobForStep(db,id);
    retired++;
   }
   return retired;
  });
 }

 bindCancellationAlias(aliasId:string,stepId:string){
  if(this.cancellationAliasRevoked(aliasId))throw new ExecutionFailure('stale','cancelled');
  this.cancellationAliases.set(aliasId,{stepId,cancelled:false});
 }
 cancellationAliasRevoked(aliasId:string){return this.cancellationAliases.get(aliasId)?.cancelled===true;}

 fail(id:string,code:string,context?:FailureContext){
  if(!/^[a-z][a-z0-9_]{0,80}$/.test(code))throw new StoreError('Invalid execution failure code',400);
  const db=this.store.db;
  return db.transaction(async tx=>{
   const changed=await tx.run(`UPDATE jobs SET state='failed',fence=NULL,lease_until=0,error=$1,updated_at=$2
     WHERE id=$3 AND state NOT IN ('succeeded','failed','cancelled','superseded')`,[code,this.now(),id]);
   if(changed.changes){
    await this.retainFailure((await this.get(id))!,'failed',new ExecutionFailure('permanent',code),context?retainFailureContext(new Error(),context):undefined);
   }
   await this.project(id);
   if(changed.changes){
    await publishStepOperationChanges(db,id);
    this.localEffect(()=>notifyStepRevoked(this.vaultId,id));
   }
   this.abortLocal(id);
  });
 }

 async cancelKind(kind:string){
  for(;;){
   const rows=await this.store.db.all("SELECT id FROM jobs WHERE kind=$1 AND state NOT IN ('succeeded','cancelled','superseded') LIMIT 500",[kind]);
   if(!rows.length)return;
   for(const row of rows)await this.cancel(String(row.id));
  }
 }

 retry(id:string,resetAttempts=false,options?:{project?:boolean}){
  const db=this.store.db;
  return db.transaction(async tx=>{
   if((await tx.get('SELECT state FROM jobs WHERE id=$1 FOR UPDATE',[id]))?.state==='running')throw new StoreError('Cancel the active step before retrying',409);
   this.abortLocal(id);
   const changed=await tx.run(`UPDATE jobs SET state='waiting',attempts=CASE WHEN $1 THEN 0 ELSE attempts END,available_at=0,
     lease_until=0,fence=NULL,error=NULL,recovery_deadline=CASE WHEN $1 THEN 0 ELSE recovery_deadline END,updated_at=$2 WHERE id=$3`,
     [resetAttempts,this.now(),id]);
   if(options?.project!==false)await this.project(id);
   if(changed.changes)await publishStepOperationChanges(db,id);
  });
 }

 preferOperationOnce(pool:string,operationId:string){
  let map=this.fairnessLast.get(pool);
  if(!map){map=new Map();this.fairnessLast.set(pool,map);}
  map.set(operationId,-1);
 }

 /** Block all other waiting sibling steps of the same operation/kind inside
  * the current transaction when a job-wide admission blocker applies to all
  * pending work of that operation, avoiding O(N) one-by-one tick churn. */
 blockWaitingOperationSteps(operationId:string,kind:string,error:string,excludeStepId?:string){
  const db=this.store.db,now=this.now();
  return db.transaction(async tx=>{
   const rows=await tx.all<{id:string}>(`UPDATE jobs SET state='blocked',available_at=0,error=$1,recovery_deadline=0,updated_at=$2
    WHERE operation_id=$3 AND kind=$4 AND id IS DISTINCT FROM $5 AND (state='waiting' OR
      (state='blocked' AND error IN ('paused','cancelled','awaiting_activation','model_unconfigured','configuration_changed') AND error!=$1)) RETURNING id`,
      [error,now,operationId,kind,excludeStepId??null]);
   for(const row of rows)await publishStepOperationChanges(db,row.id);
   return rows.map(row=>row.id);
  });
 }

 /** Wake a deferred waiting step immediately (for example when a preparation
  * child reaches a terminal state) without altering attempts or other states. */
 async wakeWaitingStep(id:string,expectedErrors?:readonly string[]){
  const db=this.store.db;
  const changed=expectedErrors?.length
   ?(await db.run("UPDATE jobs SET available_at=0 WHERE id=$1 AND state='waiting' AND available_at>0 AND error IN (SELECT value FROM jsonb_array_elements_text($2::jsonb))",[id,JSON.stringify(expectedErrors)])).changes
   :(await db.run("UPDATE jobs SET available_at=0 WHERE id=$1 AND state='waiting' AND available_at>0",[id])).changes;
  if(changed)this.localEffect(()=>this.scheduleTick());
 }

 async recoverAttemptCount(id:string,expectedInput:Record<string,unknown>,issuedAttempt:number){
  if(!Number.isSafeInteger(issuedAttempt)||issuedAttempt<1)throw new StoreError('Invalid recovered execution attempt',400);
  if(!this.store.db.inTransaction)throw new StoreError('Recovered execution settlement needs a transaction',409);
  if(this.active.has(id))return false;
  const changed=Boolean((await this.store.db.run("UPDATE jobs SET attempts=greatest(attempts,$1),updated_at=$2 WHERE id=$3 AND input=$4 AND state IN ('waiting','blocked')",[issuedAttempt,this.now(),id,JSON.stringify(expectedInput)])).changes);
  if(changed)await syncActionJobForStep(this.store.db,id);
  return changed;
 }

 abortLocal(id:string){const controller=this.active.get(id)?.controller;if(controller)this.localEffect(()=>controller.abort());}
 /** Never rediscover a worker's fence by looking up the latest row. A
  * previous attempt may still be unwinding when a successor owns that ID. */
 executionFence(id:string){
  const claim=this.currentClaim.getStore();
  if(!claim||claim.id!==id)throw new ExecutionFailure('stale','grant_revoked');
  return claim.fence;
 }
 async isCurrentGrant(id:string,fence:string,lock=false){
  const active=this.active.get(id),db=this.store.db;
  const current=()=>active?.claimed&&active.fence===fence&&!active.controller.signal.aborted;
  if(!current())return false;
  if(lock&&!db.inTransaction)throw new Error('Locking an execution grant requires a transaction');
  const row=await db.get<{lease_until:number}>("SELECT lease_until FROM jobs WHERE id=$1 AND fence=$2 AND state='running' AND active AND lease_until>$3"+(lock?" FOR UPDATE":""),[id,fence,this.now()]);
  if(!row||!current()||this.now()>=row.lease_until)return false;
  // A heartbeat cannot extend a row held by this transaction. Cover the
  // projection flush for progress writes as well as completed work.
  if(lock)db.assertAtCommit(()=>{
    if(!current()||this.now()>=row.lease_until)throw new ExecutionFailure('stale','grant_revoked');
  });
  return true;
 }
 async isCurrentInputGrant(id:string,fence:string){const step=await this.get(id),handler=step&&this.handlers.get(step.kind);return Boolean(step&&handler&&await this.isCurrentGrant(id,fence)&&await handler.validate(step)&&(await handler.validateGrant?.(step)??true));}
 async isCurrentInputAuthority(id:string){const step=await this.get(id),handler=step&&this.handlers.get(step.kind);return Boolean(step&&handler&&['running','waiting'].includes(step.state)&&await handler.validate(step)&&(await handler.validateGrant?.(step)??true));}
 hasActive(kind:string){return [...this.active.values()].some(entry=>entry.kind===kind);}
 // Revoking a grant stops scheduling immediately. A transport that ignores
 // AbortSignal can still be settling when Memory reports stop progress.
 private readonly executing=new Map<string,number>();
 isActiveStep(id:string,includeSettling=false){return this.active.has(id)||this.isVaultActiveStep(id)||includeSettling&&this.executing.has(id);}

 private scheduleTick(){
  if(this.stopping||this.quiescing||this.scheduled)return;
  this.scheduled=scheduleNextTick(()=>{this.scheduled=undefined;if(!this.stopping)void this.tick().catch(()=>{});});
 }

 async drain(ids:string[]){
  if(!ids.length)return;
  for(;;){
   // Existing pumps may have selected candidates before a child was
   // enqueued. Join only these IDs so a parent can drain its own children.
   const tasks=new Set<Promise<void>>(),existing=this.pumping;
   for(const id of ids){
    const active=this.active.get(id);
    if(active)tasks.add(active.task);
   }
   if(!existing)void this.tick().catch(()=>{});
   const admission=existing??this.pumping;
   if(admission){
    const outcome=await admission;
    if('error' in outcome)throw outcome.error;
    // Fast steps can finish during the PostgreSQL scan of another pool.
    // They still require another pass to fill the newly available slots.
    for(const id of ids){
     const task=outcome.started.get(id);
     if(task)tasks.add(task);
    }
   }
   if(!tasks.size){
    if(existing)continue;
    return;
   }
   await Promise.all(tasks);
  }
 }

 private async recover(){
  const db=this.store.db,now=this.now();
  await db.transaction(async tx=>{
   const stale=await tx.all<Row>(`SELECT * FROM jobs WHERE state='running' AND lease_until<=$1
     ORDER BY lease_until,id LIMIT 128 FOR UPDATE SKIP LOCKED`,[now]);
   if(stale.length===128)this.pumpAgain=true;
   for(const row of stale){
    const cancel=row.kind.startsWith('embedding.query.');
    if(cancel)await publishStepOperationChanges(db,row.id);
    await tx.run(`UPDATE jobs SET state=$2,active=active AND NOT $3,attempts=greatest(0,attempts-1),
      fence=NULL,lease_until=0,error='interrupted',available_at=0,updated_at=$4 WHERE id=$1`,
      [row.id,cancel?'cancelled':'waiting',cancel,now]);
    if(!cancel){await this.project(row.id);await publishStepOperationChanges(db,row.id);}
    tx.afterCommit(()=>{
     for(const entry of vaultActiveSteps.get(this.vaultId)?.get(row.id)??[]){
      if(entry.fence!==row.fence)continue;
      // A different worker already owns the recovery pass. The interrupted
      // worker must not race it with an extra wake from its stale attempt.
      entry.recoveredElsewhere=this.active.get(row.id)!==entry;
      entry.controller.abort(interrupted);entry.claimed=false;
      this.unmarkVaultActive(row.id,entry);this.releaseResources(row.id,entry);
     }
    });
   }
  // Query text lives only in the submitting process. Give a live owner one
  // lease interval to claim it, then use the existing waiting recovery pass.
  const expiredRows=await tx.all<Row>(`SELECT * FROM jobs WHERE state='waiting' AND (
    (recovery_deadline>0 AND recovery_deadline<=$1 AND (NOT active OR kind LIKE 'embedding.query.%' OR kind=ANY($2::text[])))
    OR (active AND kind LIKE 'embedding.query.%' AND created_at<=$3 AND NOT (kind=ANY($2::text[]))))
    LIMIT 128 FOR UPDATE SKIP LOCKED`,[now,[...this.handlers.keys()],now-LEASE_MS]);
  if(expiredRows.length===128)this.pumpAgain=true;
  for(const row of expiredRows){
   if(row.kind.startsWith('embedding.query.')){
    await publishStepOperationChanges(db,row.id);
    await db.run("UPDATE jobs SET state='cancelled',active=false,recovery_deadline=0,fence=NULL,lease_until=0,error='interrupted',updated_at=$1 WHERE id=$2 AND state='waiting'",[now,row.id]);
    continue;
   }
   const handler=this.handlers.get(row.kind);
   if(!handler){
    if(!row.active)await db.run('UPDATE jobs SET recovery_deadline=0 WHERE id=$1',[row.id]);
    continue;
   }
   if(this.policy(handler,view(row)).maxRecoveryWindowMs===null){await db.run('UPDATE jobs SET recovery_deadline=0 WHERE id=$1',[row.id]);continue;}
   if(!await handler.validate(view(row))){
    const changed=await db.run("UPDATE jobs SET state='superseded',fence=NULL,error='input_changed',updated_at=$1 WHERE id=$2 AND state='waiting'",[now,row.id]);
    await this.project(row.id);
    if(changed.changes)await publishStepOperationChanges(db,row.id);
   }else await this.fail(row.id,'recovery_window_exhausted');
  }
  });
 }

 async tick(){
  if(this.stopping||this.quiescing)return;
  if(this.store.db.inTransaction){this.store.db.afterCommit(()=>this.scheduleTick());return;}
  if(this.startup){this.startup.tickRequested=true;return;}
  if(this.pumping){this.pumpAgain=true;return;}
  // This pass covers every request issued before its first read. A pending
  // callback would otherwise interrupt this same scan and queue a second one.
  // A wake received during the scan still requests another pass above.
  if(this.scheduled){this.scheduled();this.scheduled=undefined;}
  let finishAdmission!:(result:AdmissionResult)=>void;
  this.pumping=new Promise(resolve=>{finishAdmission=resolve;});
  const started=new Map<string,Promise<void>>();
  let turnStarted=performance.now();
  try{
   const db=this.store.db;
   await this.recover();
   const blocked=await blockedDependents(db);
   if(this.stopping||this.quiescing)return;
   for(const id of blocked){
    if(performance.now()-turnStarted>=DEFAULT_EVENT_LOOP_BUDGET_MS&&!this.store.db.inTransaction){
     await yieldTurn();
     if(this.stopping||this.quiescing)return;
     turnStarted=performance.now();
    }
    // An owner may have retried the failed parent during discovery. Process
    // the graph in parent-first order and recheck each edge on the writer.
    await db.transaction(async tx=>{
     if((await tx.run(`UPDATE jobs SET state='blocked',error='dependency_failed',updated_at=$1 WHERE id=$2 AND state='waiting' AND active
       AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(jobs.depends_on) d JOIN jobs p ON p.id=d.value
         WHERE p.state IN ('failed','blocked','cancelled','superseded'))`,[this.now(),id])).changes){
      await this.project(id);
      await publishStepOperationChanges(db,id);
     }
    });
   }
   if(performance.now()-turnStarted>=DEFAULT_EVENT_LOOP_BUDGET_MS&&!db.inTransaction){
    await yieldTurn();
    if(this.stopping||this.quiescing)return;
    turnStarted=performance.now();
   }
   // Discover the eligible pools once per admission pass. Claim still checks
   // the candidate and dependencies under its writer lock.
   const ready=new Set((await db.all<{pool:string}>("SELECT DISTINCT pool FROM jobs WHERE state='waiting' AND active AND available_at<=$1",[this.now()])).map(row=>row.pool));
   if(!ready.size)return;
   const pools=[...new Set([...this.handlers.values()].map(h=>h.pool))];
   admission:for(const pool of pools){
    if(!ready.has(pool))continue;
    const lanes:ExecutionLane[]=this.admissions.has(pool)?['background','interactive']:['background'];
    for(const lane of lanes){
     if(performance.now()-turnStarted>=DEFAULT_EVENT_LOOP_BUDGET_MS&&!this.store.db.inTransaction){
      await yieldTurn();
      if(this.stopping||this.quiescing)break admission;
      turnStarted=performance.now();
     }
     const handlers=[...this.handlers.values()].filter(h=>h.pool===pool);
     if(!handlers.length)continue;
     const limit=this.limit(pool,lane);
     const active=this.activeCount(pool,lane),pending=active-this.running(pool,lane);
     const slots=Math.min(MAX_PENDING_CLAIMS-pending,limit-active);
     if(slots<=0)continue;
     const now=this.now(),settlements=await asyncFlatMap(handlers,async handler=>(await handler.readyToSettle?.(now)??[]).map(entry=>({...entry,kind:handler.kind})));
     const query={pool,now,kinds:handlers.map(handler=>handler.kind),fairness:[...this.fairnessLast.get(pool)??[]],settlements,offset:0};
     const isEligible=async (candidate:JobCandidate)=>{
      const id=String(candidate.id);
      if(this.active.has(id)||this.isVaultActiveStep(id))return undefined;
      const step=view(candidate);
      if(this.lane(step)!==lane)return undefined;
      const candidateHandler=this.handlers.get(step.kind);
      if(!candidateHandler)return undefined;
      if(this.heldResourceMap()?.size){
       let keys:string[];
       try{keys=await this.resourceKeysFor(step,candidateHandler);}
       catch{keys=[];}
       if(this.hasResourceConflict(id,keys))return undefined;
      }
      return candidate;
     };
     // Bound a pass by the slots free at discovery. Give each operation
     // a turn before revisiting its backlog with updated fairness ranks.
     const selected=new Set<string>();
     let lastClaim:ActiveExecution|undefined;
     for(;;){
      const page=await jobCandidates(db,query);
      for(const row of page){
       if(this.stopping||this.quiescing)break admission;
       if(selected.size>=slots||this.activeCount(pool,lane)>=this.limit(pool,lane))break;
       // A retry can be deferred again by its admission hook. Revisit
       // freshness after that decision before occupying another slot.
       if(row.available_at>0&&(selected.size||pending))break;
       if(selected.has(row.operation_id)||!await isEligible(row)||this.isActiveStep(row.id))continue;
       if(this.stopping||this.quiescing)break admission;
       const handler=this.handlers.get(row.kind)!;
       const controller=new AbortController();let completed=true;
       const entry:ActiveExecution={controller,task:Promise.resolve(),pool,kind:row.kind,lane,fence:'',claimed:false,resources:[]};
       lastClaim=entry;selected.add(row.operation_id);
       this.markVaultActive(row.id,entry);
       const task=withJobQueryScope(()=>this.execute(row,handler,entry)).catch(error=>{completed=false;throw error;}).finally(()=>{if(this.active.get(row.id)===entry)this.active.delete(row.id);this.unmarkVaultActive(row.id,entry);this.wakeWaiterSet(this.poolWaiters,pool);if(completed&&!entry.recoveredElsewhere)this.scheduleTick();});
       entry.task=task;
       void task.catch(()=>{});
       this.active.set(row.id,entry);started.set(row.id,task);
      }
      // Only a backlog warrants a refill before completion. Otherwise an
      // empty pump can race the next dependency check by an explicit tick.
      if(lastClaim&&page.length>selected.size)lastClaim.refill=true;
      // Once claims are in flight the next page offset can shift.
      if(selected.size||page.length<JOB_PAGE_SIZE||this.activeCount(pool,lane)>=limit)break;
      query.offset+=page.length;
     }
    }
   }
  }catch(error){
   finishAdmission({error});
   throw error;
  }finally{
   finishAdmission({started});
   this.pumping=undefined;
   if(this.pumpAgain){this.pumpAgain=false;this.scheduleTick();}
  }
  await Promise.all(started.values());
 }

 private async execute(row:JobCandidate,handler:ExecutionHandler,entry:ActiveExecution){
  try{await this.executeWithinTurn(row,handler,entry);}
  finally{
   entry.claimed=false;
   this.releaseResources(row.id,entry);
   await yieldTurn();
  }
 }

 private async executeWithinTurn(row:JobCandidate,handler:ExecutionHandler,entry:ActiveExecution){
  const {controller}=entry,signal=controller.signal,db=this.store.db,fence=randomUUID();
  const claim=await db.transaction(async tx=>{
   if(handler.claimLocks)await lockEvidence(tx,handler.claimLocks());
   const current=await tx.get<Row>(`SELECT e.* FROM jobs e WHERE e.id=$1 AND e.pool=$2 AND e.kind=$3
     AND e.state='waiting' AND e.active AND e.available_at<=$4 AND ${dependenciesSatisfied}
     FOR UPDATE OF e SKIP LOCKED`,[row.id,row.pool,row.kind,this.now()]);
   if(!current||signal.aborted||this.stopping||this.quiescing)return;
   const step=view(current),lane=this.lane(step),policy=this.policy(handler,step);
   const keys=await this.resourceKeysFor(step,handler);
   // Serialize capacity decisions across processes. Row locks alone do not
   // prevent two different jobs from reserving the last slot or the same file.
   await lockEvidence(tx,['pool:'+step.pool+':'+lane,...keys.map(key=>'resource:'+key)]);
   const now=this.now();
   if(lane!==entry.lane||keys.length>0&&await tx.get(`SELECT 1 FROM jobs WHERE state='running' AND lease_until>$1
     AND resource_keys && $2::text[] LIMIT 1`,[now,keys]))return;
   const running=await tx.get<{n:number}>(`SELECT count(*) n FROM jobs WHERE pool=$1 AND lane=$2 AND state='running'
     AND lease_until>$3`,[row.pool,lane,now]);
   if(running!.n>=this.limit(step.pool,lane))return;
   // Handlers may already hold domain revision rows during admission or
   // commit. Take the operation journal lock last on every exit, including
   // failure, to avoid reversing that lock order across concurrent steps.
   const reject=async(state:ExecutionState,error:string,availableAt=0)=>{
    await tx.run(`UPDATE jobs SET state=$2,error=$3,updated_at=$4,available_at=$5,
       recovery_deadline=CASE WHEN $2='waiting' THEN 0 ELSE recovery_deadline END WHERE id=$1`,
       [row.id,state,error,now,availableAt]);
    await this.project(row.id);
    await publishStepOperationChanges(db,row.id);
   };
   if(!await handler.validate(step))return reject('superseded','input_changed');
   let admission:ExecutionFailure|undefined;
   if(handler.admit){
    try{
     // Admission may read and write prerequisites. Roll back a failed hook
     // before recording the blocked decision without claiming an attempt.
     admission=await db.transaction(async()=>handler.admit!(step));
    }catch(error){
     if(error instanceof StoreError&&error.statusCode===507)return reject('blocked','storage_full');
     if(error instanceof Error&&!('code' in error))return reject('blocked','admission_failed');
     throw error;
    }
   }
   const claimedAt=this.now(),priorRecoveryDeadline=current.recovery_deadline??0;
   if(policy.maxRecoveryWindowMs!==null&&priorRecoveryDeadline>0&&priorRecoveryDeadline<=claimedAt){
    await this.fail(row.id,'recovery_window_exhausted');return;
   }
   if(admission){
    const waiting=admission.category==='waiting';
    await reject(waiting?'waiting':'blocked',admission.code,waiting?claimedAt+Math.max(1,admission.retryAfterMs??1000):0);
    if(waiting)tx.afterCommit(()=>this.recordFairnessStart(row.pool,row.operation_id));
    return;
   }
   if(current.attempts>=policy.maxAttempts){
    const previous=await this.failure(row.id);
    const causeCode=(previous?.code==='retry_budget_exhausted'?previous.causeCode:previous?.code)??'retry_cause_unavailable';
    const failure=retainFailureContext(new ExecutionFailure('permanent','retry_budget_exhausted'),{causeCode});
    await this.retainFailure(step,'failed',failure,failure);
    return reject('failed','retry_budget_exhausted');
   }
   if(signal.aborted||this.stopping||this.quiescing)return;
   // Keep the candidate locked while undoing a failed claim and projection.
   // A disk-full error aborts the savepoint before we can publish a block.
   try{
    return await db.transaction(async grantTx=>{
     const claimed=await grantTx.get<Row>(`UPDATE jobs e SET state='running',attempts=attempts+1,fence=$2,
       lease_until=$3,error=NULL,model_admission_wait=false,updated_at=$4,lane=$5,resource_keys=$6 WHERE id=$1 AND active AND state='waiting'
       AND available_at<=$4 AND ${dependenciesSatisfied} RETURNING *`,[row.id,fence,claimedAt+LEASE_MS,claimedAt,lane,keys]);
     if(!claimed)return;
     await handler.project?.(view(claimed));
     // A projection hook can itself change membership.
     await publishStepOperationChanges(db,row.id,handler.project?undefined:claimed);
     return {step:view(claimed),policy,priorRecoveryDeadline,keys};
    });
   }catch(error){
    if(error instanceof StoreError&&error.statusCode===507)return reject('blocked','storage_full');
    throw error;
   }
  });
  if(!claim)return;
  const {step,policy,priorRecoveryDeadline,keys}=claim,timeout=policy.timeoutMs;
  entry.fence=fence;entry.claimed=true;
  this.acquireResources(row.id,entry,keys);
  this.recordFairnessStart(row.pool,row.operation_id);
  const deadline=timeout===null?undefined:setTimeout(()=>controller.abort(new DOMException('The operation was aborted due to timeout','TimeoutError')),timeout);deadline?.unref();
  let accepted=true,terminalProjection=false,dispatched=false;
  const revoked=()=>new ExecutionFailure('stale','grant_revoked');
  const checkLocal=()=>{if(!accepted||signal.aborted||handler.signal?.aborted)throw revoked();};
  const renew=async()=>{
   checkLocal();
   await db.transaction(async tx=>{
    // The row may be pinned by a concurrent publication. Check the fence
    // and the old deadline after acquiring it and again just before COMMIT.
    if(!await this.isCurrentGrant(row.id,fence,true))throw revoked();
    tx.assertAtCommit(checkLocal);
    const now=this.now();
    const result=await tx.run(`UPDATE jobs SET lease_until=$4 WHERE id=$1 AND fence=$2 AND state='running'
      AND active AND lease_until>$3`,[row.id,fence,now,now+LEASE_MS]);
    if(!result.changes)throw revoked();
   },{maxRetries:0});
  };
  let renewing=false;
  const heartbeat=setInterval(()=>{
   if(renewing)return;
   renewing=true;
   void renew().catch(error=>{if(accepted)controller.abort(error);}).finally(()=>{renewing=false;});
  },LEASE_MS/3);
  heartbeat.unref();
  try{
   const assertGrant=async(tx?:PgTransaction)=>{
    if(tx&&handler.claimLocks)await lockEvidence(tx,handler.claimLocks());
    if(!accepted||signal.aborted||!await this.isCurrentGrant(row.id,fence,Boolean(tx)))throw revoked();
    if(tx)tx.assertAtCommit(checkLocal);
    if(!await handler.validate(step)||!((await handler.validateGrant?.(step))??true))throw new ExecutionFailure('stale','input_changed');
    await this.modelAuthority?.assertStep(step);
   };
   const assertContinuation=async()=>{
    if(!terminalProjection)return assertGrant();
    if(!accepted||signal.aborted||!db.inTransaction||(await this.get(row.id))?.state!=='succeeded')throw revoked();
    if(!await handler.validate(step))throw new ExecutionFailure('stale','input_changed');
    await this.modelAuthority?.assertStep(step);
   };
   const grant:ExecutionGrant=Object.freeze({assert:()=>assertGrant(),commit:async<T>(write:()=>MaybePromise<T>)=>{
    if(db.inTransaction)throw new Error('Execution grant commit requires its own transaction');
    // Make the full window visible to other workers before pinning the row.
    // Publication retains its own locked grant and final synchronous check.
    await renew();
    return db.transaction(async tx=>{
     await assertGrant(tx);
     const value=this.modelAuthority?await this.modelAuthority.commitStep(step,write):await write();
     await assertGrant();
     return value;
    },{maxRetries:0});
   }});
   await assertGrant();
   const execute=async (authorizedSignal:AbortSignal)=>{
    dispatched=true;
    if(entry.refill&&this.activeCount(row.pool,entry.lane)<this.limit(row.pool,entry.lane))this.scheduleTick();
    this.executing.set(row.id,(this.executing.get(row.id)??0)+1);
    // The queue controller owns retry classification (including a
    // recoverable shutdown). A caller's signal also fences publication.
    try{return await handler.execute(step,handler.signal?AbortSignal.any([authorizedSignal,handler.signal]):authorizedSignal,grant);}
    finally{
     const remaining=this.executing.get(row.id)!-1;
     if(remaining)this.executing.set(row.id,remaining);else this.executing.delete(row.id);
    }
   };
   const runAndPublish=async(authorized:AbortSignal)=>{
    const result=await withExecutionCancellation(signal,()=>this.currentClaim.run({id:row.id,fence},()=>
     this.continuation.run(assertContinuation,()=>execute(authorized))));
    signal.throwIfAborted();
    await renew();
    await db.transaction(async tx=>{
     await assertGrant(tx);
     const commit=()=>this.continuation.run(assertContinuation,async()=>{
      await handler.commit(step,result);
      signal.throwIfAborted();
      const at=this.now();
      const published=await tx.get<Row>(`UPDATE jobs SET state='succeeded',fence=NULL,lease_until=0,error=NULL,updated_at=$1
        WHERE id=$2 AND fence=$3 AND state='running' AND active AND lease_until>$1 RETURNING *`,[at,row.id,fence]);
      if(!published)throw revoked();
      terminalProjection=true;
      try{await handler.project?.(view(published));}finally{terminalProjection=false;}
      await publishStepOperationChanges(db,row.id,handler.project?undefined:published);
     });
     if(this.modelAuthority)await this.modelAuthority.commitStep(step,commit);
     else await commit();
    },{maxRetries:0});
   };
   // Keep the same admission, abort signal and deferred disclosures alive
   // across the handler return and the outermost publication transaction.
   if(this.modelAuthority)await this.modelAuthority.runStep(step,runAndPublish,signal);
   else await runAndPublish(signal);
  }catch(error){
   const classified=error instanceof ExecutionFailure?error:error instanceof ProviderFailure?new ExecutionFailure(error.details.category,error.details.code,error.details.retryAfterMs):handler.classify?.(error)??new ExecutionFailure('permanent','processor_failed');
   const admissionWait=error instanceof ProviderFailure&&error.details.admissionWaiting===true;
   const failure=admissionWait||classified.code==='rate_limited'&&classified.category==='transient'?new ExecutionFailure('waiting',classified.code,classified.retryAfterMs):classified;
   const stopping=this.stopping||signal.reason===interrupted;
   const cause=failureContext(error),blockedChild=failure.category==='blocked'&&cause.causeState==='blocked'&&cause.causeStepId&&(await this.get(cause.causeStepId))?.state==='blocked';
   const unstartedBlock=(failure.category==='blocked'&&error instanceof ProviderFailure&&error.details.executionStarted===false)||Boolean(blockedChild);
   const capacityWait=failure.category==='waiting',attempts=Math.max(0,step.attempts-Number(capacityWait||unstartedBlock||stopping));
   let state:ExecutionState=stopping?'waiting':failure.category==='blocked'?'blocked':failure.category==='stale'?'superseded':capacityWait?'waiting':failure.category==='permanent'||attempts>=policy.maxAttempts?'failed':'waiting';
   const at=this.now(),availableAt=stopping?0:at+Math.max(capacityWait?1:0,failure.retryAfterMs??(capacityWait?1000:Math.min(3600000,1000*2**(attempts-1))));
   const recoveryDeadline=capacityWait||policy.maxRecoveryWindowMs===null?0:failure.category==='transient'&&!stopping?(priorRecoveryDeadline||at+Math.max(1,policy.maxRecoveryWindowMs)):priorRecoveryDeadline;
   let code=stopping?'interrupted':failure.code;
   if(!stopping&&state==='waiting'&&failure.category==='transient'&&recoveryDeadline&&availableAt>=recoveryDeadline){state='failed';code='recovery_window_exhausted';}
   const changed=await db.transaction(async tx=>{
    const result=await tx.run(`UPDATE jobs SET state=$1,attempts=$2,error=$3,available_at=$4,recovery_deadline=$5,
      model_admission_wait=$9,fence=NULL,lease_until=0,updated_at=$6 WHERE id=$7 AND fence=$8 AND state='running' AND lease_until>$6`,
      [state,attempts,code,availableAt,recoveryDeadline,at,row.id,fence,admissionWait&&!dispatched&&!stopping]);
    if(!result.changes)return false;
    await this.retainFailure((await this.get(row.id))!,state,new ExecutionFailure(failure.category,code),error);
    await this.project(row.id);
    await publishStepOperationChanges(db,row.id);
    return true;
   });
   entry.claimed=false;
   this.releaseResources(row.id,entry);
   // Reopening may have committed while this job was still running.
   // Only recheck an unstarted admission, never replay a dispatched call.
   if(changed&&admissionWait&&!dispatched&&state==='waiting'&&await this.modelAuthority?.wakeAfterDeferral?.(step))
    this.scheduleTick();
   const waitMeta=changed&&state==='waiting'&&error&&typeof error==='object'?waitStepMeta.get(error):undefined;
   if(waitMeta){
    if(this.hasPoolCapacityNow(waitMeta.pool,waitMeta.resourceKeys))await this.wakeWaitingStep(row.id);
    else this.registerCapacityWaiter(row.id,waitMeta);
   }
  }finally{accepted=false;clearInterval(heartbeat);clearTimeout(deadline);}
 }

 async runStep<T>(options:ProgramStep<T>):Promise<T>{
  const prior=this.programs.get(options.id);
  const task=(async()=>{if(prior)await withExecutionCancellation(options.signal,()=>prior.catch(()=>{}));return this.replayStep(options);})();
  this.programs.set(options.id,task);
  try{return await task;}finally{if(this.programs.get(options.id)===task)this.programs.delete(options.id);}
 }

 private async replayStep<T>(options:ProgramStep<T>):Promise<T>{
  options.signal.throwIfAborted();
  const kind=options.kind+'.'+options.id;let failure:unknown;
  const unregister=this.register({kind,pool:options.pool,signal:options.signal,concurrency:()=>1,validate:()=>options.validate(),resourceKeys:()=>options.resourceKeys??[],admit:options.admit,policy:options.policy,timeoutMs:options.timeoutMs,maxAttempts:options.maxAttempts,maxRecoveryWindowMs:options.maxRecoveryWindowMs,
   execute:async(_step,signal)=>{try{return await options.execute(signal);}catch(error){failure=error;throw error;}},
   commit:async(_step,result)=>{try{await options.commit(result);}catch(error){failure=error;throw error;}},project:options.project,
   classify:options.classify??(()=>new ExecutionFailure('permanent','step_failed')),
  });
  let disposal:Promise<void>|undefined;
  const dispose=()=>disposal??=unregister();
  const abort=()=>{
   if(this.stopping||options.signal.reason===interrupted)void dispose();
   else void this.cancel(options.id).catch(error=>process.emitWarning(error));
  };
  options.signal.addEventListener('abort',abort,{once:true});
  try{
   await this.enqueue(options.operationId,kind,options.input,{id:options.id,generation:options.generation,optional:options.optional,initial:{state:options.cached?'succeeded':'waiting',attempts:options.initialAttempts??0,availableAt:0}});
   // Cancellation can arrive before the enqueue transaction becomes visible.
   if(options.signal.aborted){
    if(!this.stopping&&options.signal.reason!==interrupted)await this.cancel(options.id);
    options.signal.throwIfAborted();
   }
   const current=(await this.get(options.id))!;
   if(current.state==='failed'&&options.onFailedReplay){
    await options.onFailedReplay(current);
    options.signal.throwIfAborted();
   }
   if(current.state==='succeeded'&&options.missingDurableResultCode&&await options.read()===undefined)throw new ExecutionFailure('permanent',options.missingDurableResultCode);
   if(current.state==='blocked'||current.state==='succeeded'&&await options.read()===undefined||current.state==='superseded'&&(current.error==='superseded'||current.error==='orphaned'))await this.retry(options.id,false);
   await this.drain([options.id]);options.signal.throwIfAborted();
   const step=(await this.get(options.id))!,value=step.state==='succeeded'?await options.read():undefined;
   if(value!==undefined)return value;
   if(step.state==='succeeded'&&options.missingDurableResultCode)throw new ExecutionFailure('permanent',options.missingDurableResultCode);
   if(step.state==='waiting'){
    const remaining=step.availableAt-this.now();
    const waitError=retainFailureContext(new ExecutionFailure('waiting',step.error??'step_pending',remaining>0?Math.max(1,remaining):this.currentClaim.getStore()?15000:1000),{causeStepId:step.id,causeCode:step.error??'step_pending',causeState:step.state});
    if(remaining<=0&&this.currentClaim.getStore())waitStepMeta.set(waitError,{pool:options.pool,resourceKeys:options.resourceKeys??[]});
    throw waitError;
   }
   if(step.state==='superseded')throw new ExecutionFailure('stale','input_changed');
   if(step.state==='cancelled')throw new ExecutionFailure('permanent','cancelled');
   if(step.state==='blocked')throw retainFailureContext(new ExecutionFailure('blocked',step.error??'step_blocked'),{causeStepId:step.id,causeCode:step.error??'step_blocked',causeState:step.state});
   if(step.state==='failed'){
    // The public step code groups distinct parser and domain rejections.
    // Reuse the child's typed cause even when replaying a durable failure.
    const context=failureContext(failure);
    const prior=step.error==='invalid_model_output'&&!context.causeCode?await this.failure(step.id):undefined;
    const cause=step.error==='invalid_model_output'?context.causeCode??prior?.causeCode:undefined;
    throw retainFailureContext(new ExecutionFailure('permanent',step.error??'step_failed',options.missingDurableResultCode?Math.max(0,step.availableAt-this.now()):undefined),
      {...context,runId:context.runId??prior?.runId,causeStepId:step.id,causeCode:cause??step.error??'step_failed',causeState:step.state});
   }
   if(failure)throw failure;
   throw new ExecutionFailure('waiting','step_pending',Math.max(1000,step.availableAt-this.now()));
  }finally{options.signal.removeEventListener('abort',abort);await dispose();}
 }

 quiesce(){this.quiescing=true;if(this.scheduled){this.scheduled();this.scheduled=undefined;}}
 async close(){this.stopping=true;this.quiesce();await this.pumping;for(const active of this.active.values())active.controller.abort(interrupted);await Promise.allSettled([...this.active.values()].map(a=>a.task));await Promise.allSettled([...this.programs.values()]);}
}

export {JobQueue as ExecutionEngine};
