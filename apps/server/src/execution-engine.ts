import {ProviderFailure} from '@mote/shared';
import {linkOperation,publishStepOperationChanges,updateStepMembershipOptional,type OperationMembership} from './operation-projection.js';
import {installExecutionSchema} from './execution-schema.js';
import {randomUUID,createHash} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {withExecutionCancellation} from './execution-cancellation.js';
import {failureContext,retainFailureContext,safeFailureContext,type FailureContext} from './execution-failures.js';
import {EXECUTION_POLICIES,type ExecutionPolicy} from './execution-policy.js';

export type ExecutionState='waiting'|'running'|'blocked'|'succeeded'|'failed'|'cancelled'|'stale';
export type ExecutionLane='background'|'interactive';
/** Trusted host configuration. Lane is derived from existing product identity,
 * never from model-authored input or a new persistent authority field. */
export type ExecutionPoolAdmission={concurrency:Record<ExecutionLane,()=>number>;lane:(step:ExecutionStep)=>ExecutionLane};
export type ExecutionStep={id:string;operationId:string;kind:string;pool:string;input:Record<string,unknown>;state:ExecutionState;attempts:number;availableAt:number;error?:string};
export type ExecutionFailureReceipt=FailureContext&{stepId:string;operationId:string;kind:string;state:ExecutionState;category:ExecutionFailure['category'];code:string;attempt:number;at:string;executionStarted?:false;admissionWaiting?:true;availableAt?:number};
/** A running handler can publish incremental progress only through its current attempt grant. */
export interface ExecutionGrant {
 assert():void;
 commit<T>(write:()=>T):T;
}
export class ExecutionFailure extends Error {
 constructor(readonly category:'transient'|'permanent'|'blocked'|'stale'|'waiting',readonly code:string,readonly retryAfterMs?:number){super(code);}
}
export interface ExecutionHandler {
 kind:string;pool:string;concurrency:()=>number;
 policy?:ExecutionPolicy;
 validate:(step:ExecutionStep)=>boolean;
 /** Extra authority check for a running parent's dependent publication. */
 validateGrant?:(step:ExecutionStep)=>boolean;
 resourceKeys?:(step:ExecutionStep)=>string[];
 /** Waiting coordinators that can collect an existing terminal child. Normal
  * admission, resource checks, and the owner's next-turn selection still apply. */
 readyToSettle?:(now:number)=>readonly {id:string;childState:'failed'|'succeeded'}[];
 admit?:(step:ExecutionStep)=>ExecutionFailure|undefined;
 execute:(step:ExecutionStep,signal:AbortSignal,grant:ExecutionGrant)=>Promise<unknown>;
 /** Host-only, synchronous commit runs in the engine's fenced transaction. */
 commit:(step:ExecutionStep,result:unknown)=>void;
 /** Compatibility views are projections, never used to claim a running step. */
 project?:(step:ExecutionStep)=>void;
 classify?:(error:unknown)=>ExecutionFailure;
 timeoutMs?:number|null|((step:ExecutionStep)=>number|null);
 maxAttempts?:number;
 maxRecoveryWindowMs?:number|null;
 /** Trusted identities/stage only; the engine never persists arbitrary errors. */
 failureContext?:(step:ExecutionStep)=>FailureContext;
}
type ProgramStep<T>=OperationMembership&{id:string;operationId:string;kind:string;pool:string;input:Record<string,unknown>;signal:AbortSignal;validate:()=>boolean;resourceKeys?:string[];admit?:()=>ExecutionFailure|undefined;execute:(signal:AbortSignal)=>Promise<unknown>;commit:(result:unknown)=>void;read:()=>T|undefined;project:(step:ExecutionStep)=>void;cached?:boolean;missingDurableResultCode?:string;initialAttempts?:number;policy?:ExecutionPolicy;timeoutMs?:number|null;maxAttempts?:number;maxRecoveryWindowMs?:number|null;classify?:(error:unknown)=>ExecutionFailure};
type Row={id:string;operation_id:string;kind:string;pool:string;input:string;state:ExecutionState;attempts:number;available_at:number;error:string|null;fence:string|null;lease_until:number;recovery_deadline?:number};
type ActiveExecution={controller:AbortController;task:Promise<void>;pool:string;kind:string;lane:ExecutionLane;fence:string;claimed:boolean;resources:string[]};
const view=(row:Row):ExecutionStep=>({id:row.id,operationId:row.operation_id,kind:row.kind,pool:row.pool,input:JSON.parse(row.input),state:row.state,attempts:row.attempts,availableAt:row.available_at,...(row.error?{error:row.error}:{})});
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>[key,canonical(v)])):value;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const interrupted=new Error('Execution interrupted');

const vaultHeldResources=new Map<string,Map<string,string>>();
const vaultActiveSteps=new Map<string,Map<string,Set<ActiveExecution>>>();
const stepRevocationListeners=new Map<string,Set<(stepId:string)=>void>>();
function vaultKey(store:Store):string{
 try{return realpathSync(store.directory);}catch{return resolve(store.directory);}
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

/** Single-process Central executor: owns durable steps, admission, retry,
 * cancellation, in-memory fairness, and per-attempt commit fences. */
export class ExecutionEngine {
 private modelAuthority?:{captureStep(step:ExecutionStep):void;assertStep(step:ExecutionStep):void;commitStep<T>(step:ExecutionStep,task:()=>T):T;runStep<T>(step:ExecutionStep,task:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal):Promise<T>};
 bindModelAuthority(authority:NonNullable<ExecutionEngine['modelAuthority']>){if(this.modelAuthority)throw Error('Model authority is already installed');this.modelAuthority=authority;}
 private programs=new Map<string,Promise<unknown>>();
 private handlers=new Map<string,ExecutionHandler>();
 private admissions=new Map<string,ExecutionPoolAdmission>();
 private active=new Map<string,ActiveExecution>();
 private readonly vaultId:string;
 private fairnessSeq=new Map<string,number>();
 private fairnessLast=new Map<string,Map<string,number>>();
 private stopping=false;
 private quiescing=false;
 private startupRecovered=false;
 private startup?:{tickRequested:boolean};

 /** Persist submissions during Central assembly. A poll can only validate
  * dependent work after its owning handlers and configuration are available. */
 deferStartupDispatch(){
  if(this.startup)throw Error('Execution startup is already pending');
  const startup={tickRequested:false};this.startup=startup;
  return ()=>{
   if(this.startup!==startup)return;
   this.startup=undefined;
   if(startup.tickRequested)this.scheduleTick();
  };
 }
 /** Private accepted-attempt provenance. Context carries a verifier, never authority by itself. */
 private readonly continuation=new AsyncLocalStorage<()=>void>();
 private assertAdmission(){
  if(this.stopping)throw new StoreError('Execution engine is closed',503);
  if(this.quiescing){const assert=this.continuation.getStore();if(!assert)throw new StoreError('Execution engine is quiescing',503);assert();}
 }
 private pumping=false;
 private pumpAgain=false;
 private scheduled:ReturnType<typeof setImmediate>|undefined;
 private failureReceiptWriteFailures=0;
 constructor(readonly store:Store,private now=Date.now){
  this.vaultId=vaultKey(store);
  installExecutionSchema(store.db);
 }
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
 private resourceKeysFor(step:ExecutionStep,handler:ExecutionHandler):string[]{
  const keys=handler.resourceKeys?.(step);
  return keys?.length?[...new Set(keys)]:[];
 }
 private hasResourceConflict(stepId:string,keys:readonly string[]):boolean{
  const held=this.heldResourceMap();
  if(!held||!held.size)return false;
  for(const key of keys){
   const owner=held.get(key);
   if(owner===undefined||owner===stepId)continue;
   if(this.store.db.prepare("SELECT 1 FROM execution_steps WHERE id=? AND state='running'").get(owner))return true;
   held.delete(key);
  }
  if(!held.size)vaultHeldResources.delete(this.vaultId);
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
  const held=this.heldResourceMap();
  if(held){
   for(const key of entry.resources)if(held.get(key)===stepId)held.delete(key);
   if(!held.size)vaultHeldResources.delete(this.vaultId);
  }
  entry.resources=[];
 }
 /** Safe resource projection: no goals, evidence, provider credentials or prose. */
 poolSnapshot(pool:string){
  const lanes=this.admissions.has(pool)?['background','interactive'] as const:['background'] as const;
  const waiting=this.store.db.prepare("SELECT * FROM execution_steps WHERE pool=? AND state='waiting'").all(pool) as Row[];
  return Object.fromEntries(lanes.map(lane=>[lane,{limit:this.limit(pool,lane),running:this.running(pool,lane),waiting:waiting.filter(row=>this.lane(view(row))===lane).length}]));
 }
 register(handler:ExecutionHandler){this.assertAdmission();if(this.handlers.has(handler.kind))throw Error('Duplicate execution handler');this.handlers.set(handler.kind,handler);return async()=>{if(this.handlers.get(handler.kind)!==handler)return;this.handlers.delete(handler.kind);const running=[...this.active.values()].filter(value=>value.kind===handler.kind);for(const value of running)value.controller.abort(interrupted);await Promise.allSettled(running.map(value=>value.task));};}
 enqueue(operationId:string,kind:string,input:Record<string,unknown>,options:OperationMembership&{id?:string;dependencies?:string[];initial?:{state:ExecutionState;attempts:number;availableAt:number;error?:string}}={}){
  this.assertAdmission();
  const handler=this.handlers.get(kind);if(!handler)throw new StoreError('Execution handler unavailable',409);
  input=canonical(input) as Record<string,unknown>;
  const json=JSON.stringify(input);
  const id=options.id??hash([operationId,kind,input]),now=this.now(),db=this.store.db;
  const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
  try{
   const existing=db.prepare('SELECT 1 FROM execution_steps WHERE id=?').get(id);
   if(!existing){db.prepare("INSERT INTO execution_steps(id,operation_id,kind,pool,input,state,created_at,updated_at) VALUES(?,?,?,?,?,'waiting',?,?)").run(id,operationId,kind,handler.pool,json,now,now);}
   const step=this.get(id)!;if(step.kind!==kind||JSON.stringify(step.input)!==json)throw new StoreError('Execution identity conflict',409);
   if(!existing)this.modelAuthority?.captureStep(step);
   if(options.initial&&!existing){const seed=options.initial;db.prepare('UPDATE execution_steps SET state=?,attempts=?,available_at=?,error=? WHERE id=?').run(seed.state==='running'?'waiting':seed.state,seed.attempts,seed.availableAt,seed.state==='running'?'interrupted':seed.error??null,id);}
   for(const dep of options.dependencies??[])db.prepare('INSERT OR IGNORE INTO execution_dependencies VALUES(?,?)').run(id,dep);
   linkOperation(this.store,operationId,id,options);handler.project?.(this.get(id)!);if(own)db.exec('COMMIT');return id;
  }catch(error){if(own){if(db.isTransaction){db.exec('ROLLBACK');}}throw error;}
 }
 /** Record an admitted obligation withdrawn before it acquired an executable
  * step. This terminal fact never admits work or captures model authority. */
 recordCancellation(input:Pick<ExecutionStep,'id'|'operationId'|'kind'|'pool'|'input'>){
  const json=JSON.stringify(canonical(input.input)),db=this.store.db,own=!db.isTransaction,now=this.now();
  if(own)db.exec('BEGIN IMMEDIATE');
  try{
   const prior=this.get(input.id);
   if(prior&&(prior.operationId!==input.operationId||prior.kind!==input.kind||prior.pool!==input.pool||JSON.stringify(prior.input)!==json||prior.state!=='cancelled'))throw new StoreError('Execution identity conflict',409);
   if(!prior)db.prepare("INSERT INTO execution_steps(id,operation_id,kind,pool,input,state,error,created_at,updated_at) VALUES(?,?,?,?,?,'cancelled','cancelled',?,?)").run(input.id,input.operationId,input.kind,input.pool,json,now,now);
   linkOperation(this.store,input.operationId,input.id);
   if(own)db.exec('COMMIT');return this.get(input.id)!;
  }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
 }
 get(id:string){const row=this.store.db.prepare('SELECT * FROM execution_steps WHERE id=?').get(id) as Row|undefined;return row?view(row):undefined;}
 failure(id:string):ExecutionFailureReceipt|undefined {const row=this.store.db.prepare('SELECT json FROM execution_failures WHERE step_id=?').get(id);return row?JSON.parse(String(row.json)):undefined;}
 failureDiagnostics(){return {writeFailures:this.failureReceiptWriteFailures};}
 private retainFailure(step:ExecutionStep,state:ExecutionState,failure:ExecutionFailure,error?:unknown){
  // One bounded receipt per retained step follows that step's existing deletion
  // lifecycle. A full disk must not turn failure reporting into another run.
  let hostContext:FailureContext={};try{hostContext=this.handlers.get(step.kind)?.failureContext?.(step)??{};}catch{/* Retired inputs cannot remove the fixed execution receipt. */}
  try{const context={...hostContext,...failureContext(error)},receipt:ExecutionFailureReceipt={...safeFailureContext(context),stepId:step.id,operationId:step.operationId,kind:step.kind,state,category:failure.category,code:/^[a-z][a-z0-9_.:-]{0,99}$/.test(failure.code)?failure.code:'execution_failed',attempt:step.attempts,at:new Date(this.now()).toISOString(),...(error instanceof ProviderFailure&&error.details.executionStarted===false?{executionStarted:false as const}:{}),...(error instanceof ProviderFailure&&error.details.admissionWaiting===true?{admissionWaiting:true as const}:{}),...(state==='waiting'&&step.availableAt>0?{availableAt:step.availableAt}:{})},json=JSON.stringify(receipt);this.store.db.prepare('INSERT INTO execution_failures VALUES(?,?) ON CONFLICT(step_id) DO UPDATE SET json=excluded.json').run(step.id,json);}catch{this.failureReceiptWriteFailures++;}
 }
 list(args:{operationId?:string;kind?:string;state?:ExecutionState;cursor?:number;limit?:number}={}){
  const clauses:string[]=[],values:(string|number)[]=[];
  const from=args.operationId?'execution_operation_steps o JOIN execution_steps e ON e.id=o.step_id':'execution_steps e';
  if(args.operationId){clauses.push('o.operation_id=?');values.push(args.operationId);}
  for(const [key,column] of [['kind','kind'],['state','state']] as const)if(args[key]){clauses.push('e.'+column+'=?');values.push(args[key]!);}
  if(args.cursor!==undefined){clauses.push('e.rowid<?');values.push(args.cursor);}
  const limit=Math.max(1,Math.min(args.limit??50,100)),rows=this.store.db.prepare(`SELECT e.rowid AS rowid,e.* FROM ${from} ${clauses.length?'WHERE '+clauses.join(' AND '):''} ORDER BY e.rowid DESC LIMIT ?`).all(...values,limit+1) as (Row&{rowid:number})[];
  return {items:rows.slice(0,limit).map(view),nextCursor:rows.length>limit?rows[limit-1].rowid:null};
 }
 /** A domain may reclassify an existing receipt as optional without
  * recreating the step, updating attempts or scheduling another execution. */
 reconcileActiveMembership(kinds:readonly string[],optional:(step:ExecutionStep)=>boolean|undefined){
  const db=this.store.db;
  const rows=db.prepare('SELECT o.operation_id AS membership_id,o.optional,e.* FROM execution_operation_steps o JOIN execution_steps e ON e.id=o.step_id WHERE o.active=1 AND e.kind IN (SELECT value FROM json_each(?))').all(JSON.stringify(kinds)) as (Row&{membership_id:string;optional:number})[];
  for(const row of rows){
   const desired=optional(view(row));
   if(desired!==undefined&&Number(desired)!==row.optional)updateStepMembershipOptional(this.store,row.membership_id,row.id,desired);
  }
 }
 project(id:string){const step=this.get(id);if(step)this.handlers.get(step.kind)?.project?.(step);}
 private deferredLocalEffects?:Array<()=>void>;
 /** Collect synchronous cancellation effects while the caller writes its
  * transaction. Discard the returned callback on rollback; call it after commit.
  * Nested participants contribute to the outer transaction's collection. */
 deferLocalEffects(write:()=>void):()=>void {
  const parent=this.deferredLocalEffects,effects:Array<()=>void>=[];
  this.deferredLocalEffects=effects;
  try{write();}finally{this.deferredLocalEffects=parent;}
  if(parent){parent.push(...effects);return ()=>{};}
  let applied=false;
  return ()=>{if(applied)return;applied=true;const errors:unknown[]=[];for(const effect of effects)try{effect();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Execution local cleanup failed');};
 }
 /** A participant's local notification follows its transaction owner's scope. */
 localEffect(effect:()=>void){if(this.deferredLocalEffects)this.deferredLocalEffects.push(effect);else effect();}
 /** Transactional callers may defer local abort; commit checks observe revoked state. */
 cancel(id:string,abortLocal=true,reason='cancelled'){
  if(!/^[a-z][a-z0-9_]{0,80}$/.test(reason))throw new StoreError('Invalid cancellation reason',400);
  const alias=this.store.db.prepare('SELECT step_id FROM execution_cancellation_aliases WHERE alias_id=?').get(id);
  if(alias){this.store.db.prepare('UPDATE execution_cancellation_aliases SET cancelled=1 WHERE alias_id=?').run(id);id=String(alias.step_id);}
  const db=this.store.db;
  const changed=db.prepare("UPDATE execution_steps SET state='cancelled',fence=NULL,lease_until=0,error=?,updated_at=? WHERE id=? AND state!='succeeded'").run(reason,this.now(),id).changes;
  if(changed){publishStepOperationChanges(db,id);this.localEffect(()=>queueMicrotask(()=>notifyStepRevoked(this.vaultId,id)));}
  if(abortLocal)this.abortLocal(id);this.project(id);
 }
 /** Stable operation identities can revoke the currently active resumable
  * fragment without depending on its revision number. */
 bindCancellationAlias(aliasId:string,stepId:string){
  if(this.cancellationAliasRevoked(aliasId))throw new ExecutionFailure('stale','cancelled');
  this.store.db.prepare('INSERT INTO execution_cancellation_aliases(alias_id,step_id) VALUES(?,?) ON CONFLICT(alias_id) DO UPDATE SET step_id=excluded.step_id').run(aliasId,stepId);
 }
 cancellationAliasRevoked(aliasId:string){return Boolean(this.store.db.prepare('SELECT 1 FROM execution_cancellation_aliases WHERE alias_id=? AND cancelled=1').get(aliasId));}
 /** Revoke an unfinished run after a host deadline without pretending the user cancelled. */
 fail(id:string,code:string,context?:FailureContext){
  if(!/^[a-z][a-z0-9_]{0,80}$/.test(code))throw new StoreError('Invalid execution failure code',400);
  const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
  let changed=false;
  try{if(db.prepare("UPDATE execution_steps SET state='failed',fence=NULL,lease_until=0,error=?,updated_at=? WHERE id=? AND state NOT IN ('succeeded','failed','cancelled','stale')").run(code,this.now(),id).changes){changed=true;const step=this.get(id)!;this.retainFailure(step,'failed',new ExecutionFailure('permanent',code),context?retainFailureContext(new Error(),context):undefined);publishStepOperationChanges(db,id);}this.project(id);if(own)db.exec('COMMIT');}
  catch(error){if(own){if(db.isTransaction){db.exec('ROLLBACK');}}throw error;}
  if(changed)this.localEffect(()=>queueMicrotask(()=>notifyStepRevoked(this.vaultId,id)));
  this.active.get(id)?.controller.abort();
 }
 cancelKind(kind:string){for(;;){const rows=this.store.db.prepare("SELECT id FROM execution_steps WHERE kind=? AND state NOT IN ('succeeded','cancelled','stale') LIMIT 500").all(kind);if(!rows.length)return;for(const row of rows)this.cancel(String(row.id));}}
 retry(id:string,resetAttempts=false){
  if(this.get(id)?.state==='running')throw new StoreError('Cancel the active step before retrying',409);
  this.active.get(id)?.controller.abort();
  const changed=this.store.db.prepare("UPDATE execution_steps SET state='waiting',attempts=CASE WHEN ? THEN 0 ELSE attempts END,available_at=0,lease_until=0,fence=NULL,error=NULL,recovery_deadline=CASE WHEN ? THEN 0 ELSE recovery_deadline END,updated_at=? WHERE id=? AND state!='running'").run(Number(resetAttempts),Number(resetAttempts),this.now(),id).changes;
  if(changed)publishStepOperationChanges(this.store.db,id);
  this.project(id);
 }
 /** An explicit owner-selected retry can take the next available turn. The
  * ordinary claim restores its position in the in-memory fairness order. */
 preferOperationOnce(pool:string,operationId:string){
  let map=this.fairnessLast.get(pool);
  if(!map){map=new Map();this.fairnessLast.set(pool,map);}
  map.set(operationId,-1);
 }
 /** Restore an issued attempt refunded by shutdown, without granting execution.
  * The domain settles its exact authenticated receipt in this same transaction. */
 recoverAttemptCount(id:string,expectedInput:Record<string,unknown>,issuedAttempt:number){
  if(!Number.isSafeInteger(issuedAttempt)||issuedAttempt<1)throw new StoreError('Invalid recovered execution attempt',400);
  if(!this.store.db.isTransaction)throw new StoreError('Recovered execution settlement needs a transaction',409);
  if(this.active.has(id))return false;
  return Boolean(this.store.db.prepare("UPDATE execution_steps SET attempts=max(attempts,?),updated_at=? WHERE id=? AND input=? AND state IN ('waiting','blocked')").run(issuedAttempt,this.now(),id,JSON.stringify(expectedInput)).changes);
 }
 /** Stop only this host's work after its durable grant was revoked. */
 abortLocal(id:string){const controller=this.active.get(id)?.controller;if(controller)this.localEffect(()=>controller.abort());}
 isCurrentGrant(id:string,fence:string){
  const active=this.active.get(id);
  if(!active||!active.claimed||active.fence!==fence||active.controller.signal.aborted)return false;
  return Boolean(this.store.db.prepare("SELECT 1 FROM execution_steps WHERE id=? AND fence=? AND state='running'").get(id,fence));
 }
 /** A child publication must retain both its parent's current attempt and input authority. */
 isCurrentInputGrant(id:string,fence:string){const step=this.get(id),handler=step&&this.handlers.get(step.kind);return Boolean(step&&handler&&this.isCurrentGrant(id,fence)&&handler.validate(step)&&(handler.validateGrant?.(step)??true));}
 /** A queued child retains durable input authority while its parent yields a
  * worker slot. Cancellation, paused admission and changed inputs still revoke it. */
 isCurrentInputAuthority(id:string){const step=this.get(id),handler=step&&this.handlers.get(step.kind);return Boolean(step&&handler&&['running','waiting'].includes(step.state)&&handler.validate(step)&&(handler.validateGrant?.(step)??true));}
 hasActive(kind:string){return [...this.active.keys()].some(id=>this.get(id)?.kind===kind);}
 /** Cancellation revokes the durable grant before local transport cleanup ends. */
 isActiveStep(id:string){return this.active.has(id)||this.isVaultActiveStep(id);}
 /** Several completions in one turn need only one admission pass. */
 private scheduleTick(){
  if(this.stopping||this.quiescing||this.scheduled)return;
  this.scheduled=setImmediate(()=>{this.scheduled=undefined;if(!this.stopping)void this.tick().catch(()=>{});});
 }
 async drain(ids:string[]){
  for(;;){void this.tick().catch(()=>{});const tasks=ids.flatMap(id=>{const task=this.active.get(id)?.task;return task?[task]:[];});
   if(!tasks.length){
    // A yielding admission pass can still start a requested step. If other
    // work holds every slot in its lane, the coordinator must release its slot.
    if((this.pumping||this.scheduled)&&ids.some(id=>{
     const step=this.get(id);
     if(step?.state!=='waiting'||step.availableAt>this.now()||!this.handlers.has(step.kind))return false;
     const lane=this.lane(step);return this.activeCount(step.pool,lane)<this.limit(step.pool,lane);
    })){await yieldTurn();continue;}
    return;
   }
   await Promise.all(tasks);
  }
 }
 private recover(){
  const db=this.store.db,now=this.now();
  for(const row of db.prepare("SELECT * FROM execution_steps WHERE state='waiting' AND recovery_deadline>0 AND recovery_deadline<=?").all(now) as Row[]){
   const handler=this.handlers.get(row.kind);
   // A retired dynamic definition cannot invent a recovery policy. Current
   // tasks with no elapsed recovery budget also retire old generic deadlines.
   if(!handler)continue;
   if(this.policy(handler,view(row)).maxRecoveryWindowMs===null){db.prepare('UPDATE execution_steps SET recovery_deadline=0 WHERE id=?').run(row.id);continue;}
   if(!handler.validate(view(row))){
    if(db.prepare("UPDATE execution_steps SET state='stale',fence=NULL,error='input_changed',updated_at=? WHERE id=? AND state='waiting'").run(now,row.id).changes)publishStepOperationChanges(db,row.id);
    this.project(row.id);
   }else this.fail(row.id,'recovery_window_exhausted');
  }
  if(!this.startupRecovered){
   this.startupRecovered=true;
   for(const row of db.prepare("SELECT * FROM execution_steps WHERE state='running'").all() as Row[]){
    // Single-process Central: any running row present at startup not owned by
    // this live process is an interrupted step from a previous run.
    if(this.isActiveStep(row.id))continue;
    const recovered=db.prepare("UPDATE execution_steps SET state='waiting',attempts=max(0,attempts-1),fence=NULL,lease_until=0,error='interrupted',available_at=0,updated_at=? WHERE id=? AND state='running'").run(now,row.id).changes;
    if(recovered){publishStepOperationChanges(db,row.id);this.project(row.id);}
   }
  }
 }
 /** Start available slots. Return only work admitted by this call; slow older work is independent. */
 async tick(){
  if(this.stopping||this.quiescing)return;
  if(this.startup){this.startup.tickRequested=true;return;}
  if(this.pumping){this.pumpAgain=true;return;}
  this.pumping=true;const started:Promise<void>[]=[];
  let turnStarted=performance.now();
  try{
   this.recover();
   const blocked=this.store.db.prepare("WITH RECURSIVE blocked(id) AS (SELECT id FROM execution_steps WHERE state IN ('failed','blocked','cancelled','stale') UNION SELECT d.step_id FROM execution_dependencies d JOIN blocked b ON b.id=d.dependency_id) SELECT e.id FROM execution_steps e JOIN blocked b ON b.id=e.id WHERE e.state='waiting'").all();
   for(const row of blocked){
    const id=String(row.id);
    if(this.store.db.prepare("UPDATE execution_steps SET state='blocked',error='dependency_failed',updated_at=? WHERE id=? AND state='waiting'").run(this.now(),id).changes)publishStepOperationChanges(this.store.db,id);
    this.project(id);
   }
   const pools=[...new Set([...this.handlers.values()].map(h=>h.pool))];
   admission:for(const pool of pools){
    const lanes:ExecutionLane[]=this.admissions.has(pool)?['background','interactive']:['background'];
    for(const lane of lanes){
     // Synchronous checks in several different pools can compound into one
     // long turn. Yield only outside a caller's write transaction.
     if(performance.now()-turnStarted>=50&&!this.store.db.isTransaction){
      await yieldTurn();
      if(this.stopping||this.quiescing)break admission;
      turnStarted=performance.now();
     }
     const handlers=[...this.handlers.values()].filter(h=>h.pool===pool);
     if(!handlers.length)continue;
     const limit=this.limit(pool,lane);
     // Fill a lane across event-loop turns. Each admission can synchronously
     // validate a complete recording and prepare its model input; filling every
     // slot in one pass compounds those guards before HTTP can run.
     if(this.activeCount(pool,lane)>=limit)continue;
     const now=this.now(),settlements=handlers.flatMap(handler=>(handler.readyToSettle?.(now)??[]).map(entry=>({...entry,kind:handler.kind})));
     const poolFairness=this.fairnessLast.get(pool),hasFairness=Boolean(poolFairness&&poolFairness.size);
     const parameters:(string|number)[]=[];
     const fairnessJoin=hasFairness?"LEFT JOIN (SELECT json_extract(value,'$[0]') operation_id,CAST(json_extract(value,'$[1]') AS INTEGER) last_started FROM json_each(?)) f ON f.operation_id=e.operation_id":'';
     if(hasFairness)parameters.push(JSON.stringify([...poolFairness!.entries()]));
     parameters.push(pool,now,JSON.stringify(handlers.map(h=>h.kind)));
     let settlementOrder='';
     if(settlements.length){
      // Failure receipts take a short turn. A successful preparation can start a full review.
      const listed=`(e.kind,e.id) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))`;
      settlementOrder=hasFairness?`CASE WHEN f.last_started=-1 THEN 0 WHEN ${listed} THEN 1 WHEN ${listed} THEN 2 ELSE 3 END,`:`CASE WHEN ${listed} THEN 1 WHEN ${listed} THEN 2 ELSE 3 END,`;
      for(const state of ['failed','succeeded'])parameters.push(JSON.stringify(settlements.filter(entry=>entry.childState===state).map(entry=>[entry.kind,entry.id])));
     }
     const fairnessOrder=hasFairness?'coalesce(f.last_started,0),':'';
     const candidates=this.store.db.prepare(`SELECT e.* FROM execution_steps e
       ${fairnessJoin}
       WHERE e.pool=? AND e.state='waiting' AND e.available_at<=? AND e.kind IN (SELECT value FROM json_each(?))
         AND NOT EXISTS(SELECT 1 FROM execution_dependencies d JOIN execution_steps parent ON parent.id=d.dependency_id
                        WHERE d.step_id=e.id AND parent.state!='succeeded')
       ORDER BY ${settlementOrder}${fairnessOrder}e.created_at,e.rowid`).iterate(...parameters);
     let row:Row|undefined;
     const held=this.heldResourceMap();
     for(const candidate of candidates){
      const id=String(candidate.id);
      if(this.active.has(id)||this.isVaultActiveStep(id))continue;
      const step=view(candidate as Row);
      if(this.lane(step)!==lane)continue;
      const candidateHandler=this.handlers.get(step.kind);
      if(!candidateHandler)continue;
      if(held?.size){
       let keys:string[];
       try{keys=this.resourceKeysFor(step,candidateHandler);}
       catch{keys=[];}
       if(this.hasResourceConflict(id,keys))continue;
      }
      row=candidate as Row;break;
     }
     if(!row)continue;
     const handler=this.handlers.get(row.kind)!;
     const controller=new AbortController();let completed=true;
     const entry:ActiveExecution={controller,task:Promise.resolve(),pool,kind:row.kind,lane,fence:'',claimed:false,resources:[]};
     this.markVaultActive(row.id,entry);
     const task=this.execute(row,handler,entry).catch(error=>{completed=false;throw error;}).finally(()=>{if(this.active.get(row.id)===entry)this.active.delete(row.id);this.unmarkVaultActive(row.id,entry);if(completed)this.scheduleTick();});
     entry.task=task;
     // The caller still gets the rejection from the joined admission tasks.
     void task.catch(()=>{});
     this.active.set(row.id,entry);started.push(task);
     this.scheduleTick();
    }
   }
  }finally{this.pumping=false;if(this.pumpAgain){this.pumpAgain=false;this.scheduleTick();}}
  await Promise.all(started);
 }
 private async execute(row:Row,handler:ExecutionHandler,entry:ActiveExecution){
  try{await this.executeWithinTurn(row,handler,entry);}
  finally{
   entry.claimed=false;
   this.releaseResources(row.id,entry);
   // Every admission outcome keeps its local slot until the next event-loop
   // turn. In particular, blocked inputs and exhausted retries do not reach
   // the running-handler cleanup below, but can have expensive validation.
   // Their durable decision has committed before HTTP/timers resume.
   await yieldTurn();
  }
 }
 private async executeWithinTurn(row:Row,handler:ExecutionHandler,entry:ActiveExecution){
  const controller=entry.controller;
  if(!handler.validate(view(row))){
   if(this.store.db.prepare("UPDATE execution_steps SET state='stale',error='input_changed',updated_at=? WHERE id=? AND state='waiting'").run(this.now(),row.id).changes)publishStepOperationChanges(this.store.db,row.id);
   this.project(row.id);
   return;
  }
  const db=this.store.db,now=this.now(),fence=randomUUID(),policy=this.policy(handler,view(row)),timeout=policy.timeoutMs;
  let priorRecoveryDeadline=0;
  db.exec('BEGIN IMMEDIATE');
  try{
   const lane=this.lane(view(row)),limit=this.limit(row.pool,lane);
   const waiting=db.prepare("SELECT state,recovery_deadline FROM execution_steps WHERE id=?").get(row.id);
   if(waiting?.state!=='waiting'){db.exec('COMMIT');return;}
   priorRecoveryDeadline=Number(waiting.recovery_deadline)||0;
   if(this.running(row.pool,lane)>=limit){db.exec('COMMIT');return;}
   if(!handler.validate(view(row))){
    if(db.prepare("UPDATE execution_steps SET state='stale',error='input_changed',updated_at=? WHERE id=? AND state='waiting'").run(now,row.id).changes)publishStepOperationChanges(db,row.id);
    this.project(row.id);db.exec('COMMIT');return;
   }
   const resourceKeys=this.resourceKeysFor(view(row),handler);
   if(this.hasResourceConflict(row.id,resourceKeys)){db.exec('COMMIT');return;}
   const admission=handler.admit?.(view(row));
   const claimedAt=this.now();
   // A retry may requeue an expired step after the sweep. Check the persisted
   // deadline before a capacity wait can clear it or a claim can start.
   if(policy.maxRecoveryWindowMs!==null&&priorRecoveryDeadline>0&&priorRecoveryDeadline<=claimedAt){
    this.fail(row.id,'recovery_window_exhausted');db.exec('COMMIT');return;
   }
   if(admission){
    if(db.prepare("UPDATE execution_steps SET state=?,available_at=?,error=?,recovery_deadline=CASE WHEN ? THEN 0 ELSE recovery_deadline END,updated_at=? WHERE id=? AND state='waiting'").run(admission.category==='waiting'?'waiting':'blocked',admission.category==='waiting'?this.now()+Math.max(1,admission.retryAfterMs??1000):0,admission.code,Number(admission.category==='waiting'),now,row.id).changes)publishStepOperationChanges(db,row.id);
    this.project(row.id);db.exec('COMMIT');
    return;
   }
   if(this.get(row.id)!.attempts>=policy.maxAttempts){
    // Reconstructing a child after restart must not replace the last actual
    // failure with an opaque budget error. Optional diagnostics cannot decide
    // whether another execution is allowed, including when no receipt remains.
    let causeCode='retry_cause_unavailable';
    try{const previous=this.failure(row.id);causeCode=(previous?.code==='retry_budget_exhausted'?previous.causeCode:previous?.code)??causeCode;}catch{/* Keep the fixed unavailable cause. */}
    if(db.prepare("UPDATE execution_steps SET state='failed',error='retry_budget_exhausted',updated_at=? WHERE id=? AND state='waiting'").run(now,row.id).changes)publishStepOperationChanges(db,row.id);
    const failure=retainFailureContext(new ExecutionFailure('permanent','retry_budget_exhausted'),{causeCode});
    this.retainFailure(this.get(row.id)!,'failed',failure,failure);this.project(row.id);db.exec('COMMIT');return;
   }
   const claimed=db.prepare("UPDATE execution_steps SET state='running',attempts=attempts+1,fence=?,lease_until=0,error=NULL,updated_at=? WHERE id=? AND state='waiting'").run(fence,claimedAt,row.id).changes;
   if(!claimed){db.exec('COMMIT');return;}
   entry.fence=fence;entry.claimed=true;
   this.acquireResources(row.id,entry,resourceKeys);
   publishStepOperationChanges(db,row.id);
   this.project(row.id);
   db.exec('COMMIT');
   this.recordFairnessStart(row.pool,row.operation_id);
  }catch(error){
   entry.claimed=false;entry.fence='';
   this.releaseResources(row.id,entry);
   if(db.isTransaction)db.exec('ROLLBACK');
   if(db.prepare("UPDATE execution_steps SET state='blocked',error=?,updated_at=? WHERE id=? AND state='waiting'").run(error instanceof StoreError&&error.statusCode===507?'storage_full':'admission_failed',this.now(),row.id).changes)publishStepOperationChanges(db,row.id);
   this.project(row.id);return;
  }
  // Dispose deadlines when work settles. Composed AbortSignal.timeout sources
  // can remain strongly retained by Node until a long deadline actually fires.
  const step=this.get(row.id)!,signal=controller.signal;
  const deadline=timeout===null?undefined:setTimeout(()=>controller.abort(new DOMException('The operation was aborted due to timeout','TimeoutError')),timeout);deadline?.unref();
  let accepted=true,terminalProjection=false;
  try{
   const assertGrant=()=>{
    if(signal.aborted)throw new ExecutionFailure('stale','grant_revoked');
    if(!this.isCurrentGrant(row.id,fence))throw new ExecutionFailure('stale','grant_revoked');
    if(!handler.validate(step))throw new ExecutionFailure('stale','input_changed');
    this.modelAuthority?.assertStep(step);
   };
   const assertContinuation=()=>{
    if(!accepted)throw new ExecutionFailure('stale','grant_revoked');
    if(!terminalProjection){assertGrant();return;}
    // The engine clears the fence before its synchronous terminal projection.
    // Only that private commit phase may persist children after success; detached
    // callbacks cannot retain this permission past the original transaction.
    if(signal.aborted||!db.isTransaction||this.get(row.id)?.state!=='succeeded')throw new ExecutionFailure('stale','grant_revoked');
    if(!handler.validate(step))throw new ExecutionFailure('stale','input_changed');
    this.modelAuthority?.assertStep(step);
   };
   const grant:ExecutionGrant=Object.freeze({assert:assertGrant,commit:<T>(write:()=>T):T=>{
    if(db.isTransaction)throw new Error('Execution grant commit requires its own transaction');
    db.exec('BEGIN IMMEDIATE');
    try{assertGrant();const result=write();assertGrant();db.exec('COMMIT');return result;}
    catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
   }});
   const result=await withExecutionCancellation(signal,()=>this.continuation.run(assertContinuation,()=>this.modelAuthority?this.modelAuthority.runStep(step,authorizedSignal=>handler.execute(step,authorizedSignal,grant),signal):handler.execute(step,signal,grant)));
   signal.throwIfAborted();
   db.exec('BEGIN IMMEDIATE');
   try{
    if(!this.isCurrentGrant(row.id,fence)){db.exec('ROLLBACK');return;}
    if(!handler.validate(step))throw new ExecutionFailure('stale','input_changed');
    this.modelAuthority?.assertStep(step);
    const commit=()=>this.continuation.run(assertContinuation,()=>{
     handler.commit(step,result);
     const at=this.now();
     if(!db.prepare("UPDATE execution_steps SET state='succeeded',fence=NULL,lease_until=0,error=NULL,updated_at=? WHERE id=? AND fence=? AND state='running'").run(at,row.id,fence).changes)return false;
     publishStepOperationChanges(db,row.id);
     // Terminal projection may enqueue a dependent continuation. It must retain
     // this step's admission, independent of whichever caller woke the executor.
     terminalProjection=true;try{this.project(row.id);}finally{terminalProjection=false;}return true;
    });
    if(!(this.modelAuthority?this.modelAuthority.commitStep(step,commit):commit())){db.exec('ROLLBACK');return;}
    db.exec('COMMIT');
    entry.claimed=false;
    this.releaseResources(row.id,entry);
   }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }catch(error){
   const classified=error instanceof ExecutionFailure?error:error instanceof ProviderFailure?new ExecutionFailure(error.details.category,error.details.code,error.details.retryAfterMs):handler.classify?.(error)??new ExecutionFailure('permanent','processor_failed');
   // A fixed transport/admission fact is a capacity wait, never evidence that
   // the input failed processing. Domain issued-call guards still decide if a
   // physical request may be sent; this does not clear an unknown outcome.
   const admissionWait=error instanceof ProviderFailure&&error.details.admissionWaiting===true;
   const failure=admissionWait||classified.code==='rate_limited'&&classified.category==='transient'?new ExecutionFailure('waiting',classified.code,classified.retryAfterMs):classified;
   const stopping=this.stopping||signal.reason===interrupted;
   // Prerequisite checks and coordinators observing a blocked child spend no
   // failure budget. Keep that block and refund only this claim; genuine prior
   // transport failures and unstarted permanent rejections retain their cost.
   const cause=failureContext(error),blockedChild=failure.category==='blocked'&&cause.causeState==='blocked'&&cause.causeStepId&&this.get(cause.causeStepId)?.state==='blocked';
   const unstartedBlock=(failure.category==='blocked'&&error instanceof ProviderFailure&&error.details.executionStarted===false)||Boolean(blockedChild);
   const capacityWait=failure.category==='waiting',attempts=Math.max(0,step.attempts-Number(capacityWait||unstartedBlock||stopping));
   let state:ExecutionState=stopping?'waiting':failure.category==='blocked'?'blocked':failure.category==='stale'?'stale':capacityWait?'waiting':failure.category==='permanent'||attempts>=policy.maxAttempts?'failed':'waiting';
   const at=this.now(),availableAt=stopping?0:at+Math.max(capacityWait?1:0,failure.retryAfterMs??(capacityWait?1000:Math.min(3600000,1000*2**(attempts-1))));
   const recoveryDeadline=capacityWait||policy.maxRecoveryWindowMs===null?0:failure.category==='transient'&&!stopping?(priorRecoveryDeadline||at+Math.max(1,policy.maxRecoveryWindowMs)):priorRecoveryDeadline;
   let code=stopping?'interrupted':failure.code;
   if(!stopping&&state==='waiting'&&failure.category==='transient'&&recoveryDeadline&&availableAt>=recoveryDeadline){state='failed';code='recovery_window_exhausted';}
   const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');let changed=false;
   try{changed=Boolean(db.prepare("UPDATE execution_steps SET state=?,attempts=?,error=?,available_at=?,recovery_deadline=?,fence=NULL,lease_until=0,updated_at=? WHERE id=? AND fence=? AND state='running'").run(state,attempts,code,availableAt,recoveryDeadline,at,row.id,fence).changes);if(changed){this.retainFailure(this.get(row.id)!,state,new ExecutionFailure(failure.category,code),error);publishStepOperationChanges(db,row.id);}if(own)db.exec('COMMIT');}catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
   entry.claimed=false;
   this.releaseResources(row.id,entry);
   if(changed)handler.project?.(this.get(row.id)!);
  }finally{accepted=false;clearTimeout(deadline);}
 }
 /** Replayable host programs define a substep when reached. State and its artifact
  * commit still belong to this engine; a restart reconstructs the definition. */
 async runStep<T>(options:ProgramStep<T>):Promise<T>{
  const prior=this.programs.get(options.id);
  const task=(async()=>{if(prior)await withExecutionCancellation(options.signal,()=>prior.catch(()=>{}));return this.replayStep(options);})();
  this.programs.set(options.id,task);
  try{return await task;}finally{if(this.programs.get(options.id)===task)this.programs.delete(options.id);}
 }
 private async replayStep<T>(options:ProgramStep<T>):Promise<T>{
  options.signal.throwIfAborted();
  const kind=options.kind+'.'+options.id;let failure:unknown;
  const unregister=this.register({kind,pool:options.pool,concurrency:()=>1,validate:()=>options.validate(),resourceKeys:()=>options.resourceKeys??[],admit:options.admit,policy:options.policy,timeoutMs:options.timeoutMs,maxAttempts:options.maxAttempts,maxRecoveryWindowMs:options.maxRecoveryWindowMs,
   execute:async(_step,signal)=>{try{return await options.execute(AbortSignal.any([signal,options.signal]));}catch(error){failure=error;throw error;}},
   commit:(_step,result)=>{try{options.commit(result);}catch(error){failure=error;throw error;}},project:options.project,
   // The child owns retries; a replayed parent only observes durable progress.
   classify:options.classify??(()=>new ExecutionFailure('permanent','step_failed')),
  });
  let disposal:Promise<void>|undefined;
  const dispose=()=>disposal??=unregister();
  const abort=()=>{
   // Shutdown or handler disposal interrupts the child without permanently
   // cancelling it so the next parent run can resume.
   if(this.stopping||options.signal.reason===interrupted)void dispose();
   else this.cancel(options.id);
  };
  options.signal.addEventListener('abort',abort,{once:true});
  try{
   this.enqueue(options.operationId,kind,options.input,{id:options.id,generation:options.generation,optional:options.optional,initial:{state:options.cached?'succeeded':'waiting',attempts:options.initialAttempts??0,availableAt:0}});
   const current=this.get(options.id)!;
   // Reaching a blocked prerequisite again rechecks the current handler's
   // admission (including an issued-call guard). It never reopens cancelled,
   // stale or failed work, whose explicit retry belongs to the domain owner.
   if(current.state==='succeeded'&&options.missingDurableResultCode&&options.read()===undefined)throw new ExecutionFailure('permanent',options.missingDurableResultCode);
   if(current.state==='blocked'||current.state==='succeeded'&&options.read()===undefined)this.retry(options.id,false);
   await this.drain([options.id]);options.signal.throwIfAborted();
   const step=this.get(options.id)!,value=step.state==='succeeded'?options.read():undefined;
   if(value!==undefined)return value;
   if(step.state==='succeeded'&&options.missingDurableResultCode)throw new ExecutionFailure('permanent',options.missingDurableResultCode);
   // The child owns its real retry budget. A replayable parent yields its slot
   // and budget while that child waits, including across host restarts.
   if(step.state==='waiting')throw retainFailureContext(new ExecutionFailure('waiting',step.error??'step_pending',Math.max(1,step.availableAt-this.now())),{causeStepId:step.id,causeCode:step.error??'step_pending',causeState:step.state});
   if(step.state==='stale')throw new ExecutionFailure('stale','input_changed');
   if(step.state==='cancelled')throw new ExecutionFailure('permanent','cancelled');
   if(step.state==='blocked')throw retainFailureContext(new ExecutionFailure('blocked',step.error??'step_blocked'),{causeStepId:step.id,causeCode:step.error??'step_blocked',causeState:step.state});
   if(step.state==='failed')throw retainFailureContext(new ExecutionFailure('permanent',step.error??'step_failed',options.missingDurableResultCode?Math.max(0,step.availableAt-this.now()):undefined),{...failureContext(failure),causeStepId:step.id,causeCode:step.error??'step_failed',causeState:step.state});
   if(failure)throw failure;
   throw new ExecutionFailure('waiting','step_pending',Math.max(1000,step.availableAt-this.now()));
  }finally{options.signal.removeEventListener('abort',abort);await dispose();}
 }
 /** Fence new admission while already accepted attempts may finish. */
 quiesce(){this.quiescing=true;if(this.scheduled){clearImmediate(this.scheduled);this.scheduled=undefined;}}
 async close(){this.stopping=true;this.quiesce();for(const active of this.active.values())active.controller.abort(interrupted);await Promise.allSettled([...this.active.values()].map(a=>a.task));await Promise.allSettled([...this.programs.values()]);}
}
