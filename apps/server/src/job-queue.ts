import {ProviderFailure} from '@mote/shared';
import type {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {resolveDiskSqlitePath} from './background-worker-protocol.js';
import {BackgroundWorkerRunner} from './background-worker-runner.js';
import {DEFAULT_EVENT_LOOP_BUDGET_MS,scheduleNextTick,yieldTurn} from './event-loop-yield.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {withExecutionCancellation} from './execution-cancellation.js';
import {failureContext,retainFailureContext,safeFailureContext,type FailureContext} from './execution-failures.js';
import {EXECUTION_POLICIES,type ExecutionPolicy} from './execution-policy.js';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';
import {linkOperation,operationProjectionSchemaInstallation,publishOperationChangeDb,publishStepOperationChanges,syncActionJobForStep,updateStepMembershipOptional,type OperationMembership} from './operation-projection.js';

export type ExecutionState='waiting'|'running'|'blocked'|'succeeded'|'failed'|'cancelled'|'superseded';
export type ExecutionLane='background'|'interactive';
export type ExecutionPoolAdmission={concurrency:Record<ExecutionLane,()=>number>;lane:(step:ExecutionStep)=>ExecutionLane};
export type ExecutionStep={id:string;operationId:string;kind:string;pool:string;input:Record<string,unknown>;state:ExecutionState;attempts:number;availableAt:number;subjectItemId?:string;error?:string};
export type ExecutionFailureReceipt=FailureContext&{stepId:string;operationId:string;kind:string;state:ExecutionState;category:ExecutionFailure['category'];code:string;attempt:number;at:string;executionStarted?:false;admissionWaiting?:true;availableAt?:number};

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
 validateGrant?:(step:ExecutionStep)=>boolean;
 resourceKeys?:(step:ExecutionStep)=>string[];
 readyToSettle?:(now:number)=>readonly {id:string;childState:'failed'|'succeeded'}[];
 admit?:(step:ExecutionStep)=>ExecutionFailure|undefined;
 execute:(step:ExecutionStep,signal:AbortSignal,grant:ExecutionGrant)=>Promise<unknown>;
 commit:(step:ExecutionStep,result:unknown)=>void;
 project?:(step:ExecutionStep)=>void;
 classify?:(error:unknown)=>ExecutionFailure;
 timeoutMs?:number|null|((step:ExecutionStep)=>number|null);
 maxAttempts?:number;
 maxRecoveryWindowMs?:number|null;
 failureContext?:(step:ExecutionStep)=>FailureContext;
}

type ProgramStep<T>=OperationMembership&{id:string;operationId:string;kind:string;pool:string;input:Record<string,unknown>;signal:AbortSignal;validate:()=>boolean;resourceKeys?:string[];admit?:()=>ExecutionFailure|undefined;execute:(signal:AbortSignal)=>Promise<unknown>;commit:(result:unknown)=>void;read:()=>T|undefined;project:(step:ExecutionStep)=>void;cached?:boolean;missingDurableResultCode?:string;initialAttempts?:number;policy?:ExecutionPolicy;timeoutMs?:number|null;maxAttempts?:number;maxRecoveryWindowMs?:number|null;classify?:(error:unknown)=>ExecutionFailure};
type Row={id:string;operation_id:string;kind:string;pool:string;input:string;state:ExecutionState;attempts:number;available_at:number;created_at:number;error:string|null;fence:string|null;lease_until:number;recovery_deadline?:number;depends_on?:string;failure_json?:string|null;payload_json?:string|null;subject_item_id?:string|null;slot?:string;generation?:string;active?:number;optional?:number;ancestors_json?:string};
type ActiveExecution={controller:AbortController;task:Promise<void>;pool:string;kind:string;lane:ExecutionLane;fence:string;claimed:boolean;resources:string[]};

export const executionSchemaInstallation={
 owner:'execution',
 requires:[],
 install(db:DatabaseSync){
  db.exec(`CREATE TABLE IF NOT EXISTS jobs(
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    pool TEXT NOT NULL,
    input TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER NOT NULL DEFAULT 0,
    fence TEXT,
    error TEXT,
    failure_json TEXT,
    depends_on TEXT NOT NULL DEFAULT '[]',
    payload_json TEXT,
    subject_item_id TEXT,
    slot TEXT NOT NULL DEFAULT '',
    generation TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    optional INTEGER NOT NULL DEFAULT 0,
    ancestors_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    recovery_deadline INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(pool,state,available_at,created_at);
  CREATE INDEX IF NOT EXISTS jobs_ready_schedule ON jobs(pool,state,available_at,operation_id,created_at);
  CREATE INDEX IF NOT EXISTS jobs_operation ON jobs(operation_id,active,created_at);
  CREATE INDEX IF NOT EXISTS jobs_with_ancestors ON jobs(id) WHERE ancestors_json!='[]';
  CREATE INDEX IF NOT EXISTS jobs_ancestors_covering ON jobs(id,ancestors_json) WHERE ancestors_json!='[]';
  CREATE INDEX IF NOT EXISTS jobs_ancestors_active ON jobs(active,ancestors_json) WHERE ancestors_json!='[]';
  CREATE INDEX IF NOT EXISTS jobs_parent_grant_step ON jobs(json_extract(payload_json,'$.parentGrant.stepId'),state) WHERE payload_json IS NOT NULL AND json_extract(payload_json,'$.parentGrant.stepId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS jobs_waiting_deps ON jobs(state,id,depends_on) WHERE state='waiting' AND depends_on!='[]';
  CREATE INDEX IF NOT EXISTS jobs_recovery_deadline ON jobs(state,recovery_deadline);
  CREATE INDEX IF NOT EXISTS jobs_kind_state ON jobs(kind,state);
  CREATE INDEX IF NOT EXISTS jobs_batch_id ON jobs(json_extract(input,'$.batchId')) WHERE json_extract(input,'$.batchId') IS NOT NULL;
  DROP INDEX IF EXISTS execution_resources_step;
  DROP TABLE IF EXISTS execution_resources;`);
  const cols=(db.prepare('PRAGMA table_info(jobs)').all() as Array<{name:string}>).map(c=>c.name);
  if(!cols.includes('subject_item_id'))db.exec('ALTER TABLE jobs ADD COLUMN subject_item_id TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS jobs_subject_item ON jobs(subject_item_id) WHERE subject_item_id IS NOT NULL');
  // Migrate legacy 'stale' execution steps to canonical 'superseded'.
  db.exec("UPDATE jobs SET state='superseded' WHERE state='stale'");
 },
} as const satisfies SchemaInstallation;

export const executionSchemaInstallations=[executionSchemaInstallation,operationProjectionSchemaInstallation] as const;
export function installExecutionSchema(db:DatabaseSync){installSchemaPlan(db,executionSchemaInstallations);}

const view=(row:Row):ExecutionStep=>({id:row.id,operationId:row.operation_id,kind:row.kind,pool:row.pool,input:JSON.parse(row.input),state:row.state,attempts:row.attempts,availableAt:row.available_at,...(row.subject_item_id?{subjectItemId:row.subject_item_id}:{}),...(row.error?{error:row.error}:{})});
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>[key,canonical(v)])):value;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const interrupted=new Error('Execution interrupted');
const waitStepMeta=new WeakMap<object,{pool:string;resourceKeys:readonly string[]}>();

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

/** Unified single-table durable job queue for Mote Central (Option B).
 * Replaces ExecutionEngine + ProcessingRuntime shadow tables + DelegationRuntime queues
 * with one `jobs` SQLite table, per-pool concurrency, backoff retry, cancellation, and recovery. */
export class JobQueue {
 private modelAuthority?:{captureStep(step:ExecutionStep):void;assertStep(step:ExecutionStep):void;commitStep<T>(step:ExecutionStep,task:()=>T):T;runStep<T>(step:ExecutionStep,task:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal):Promise<T>};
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
 private startupRecovered=false;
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

 private readonly continuation=new AsyncLocalStorage<()=>void>();
 private readonly currentStepId=new AsyncLocalStorage<string>();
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
  for(const stepId of set)this.wakeWaitingStep(stepId);
 }
 private hasPoolCapacityNow(pool:string,resourceKeys:readonly string[]){
  if(resourceKeys.length&&this.hasResourceConflict('',resourceKeys))return false;
  const active=this.activeCount(pool,'background');
  if(active===0)return true;
  const hasPoolHandler=[...this.handlers.values()].some(h=>h.pool===pool);
  if(!hasPoolHandler&&!this.admissions.has(pool))return false;
  return active<this.limit(pool,'background');
 }
 private assertAdmission(){
  if(this.stopping)throw new StoreError('Execution engine is closed',503);
  if(this.quiescing){const assert=this.continuation.getStore();if(!assert)throw new StoreError('Execution engine is quiescing',503);assert();}
 }

 private pumping=false;
 private pumpAgain=false;
 private scheduled:(()=>void)|undefined;
 private failureReceiptWriteFailures=0;
 private backgroundWorker:BackgroundWorkerRunner|undefined;

 constructor(readonly store:Store,private now=Date.now){
  this.vaultId=vaultKey(store);
  installExecutionSchema(store.db);
 }

 /** Attach the shared background worker so dependency-failure graph scans run
  * off the HTTP main thread on disk SQLite vaults. */
 attachBackgroundWorker(worker:BackgroundWorkerRunner|undefined){this.backgroundWorker=worker;}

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
   if(this.store.db.prepare("SELECT 1 FROM jobs WHERE id=? AND state='running'").get(owner))return true;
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
  const released=entry.resources;
  const held=this.heldResourceMap();
  if(held){
   for(const key of released)if(held.get(key)===stepId)held.delete(key);
   if(!held.size)vaultHeldResources.delete(this.vaultId);
  }
  entry.resources=[];
  for(const key of released)this.wakeWaiterSet(this.resourceWaiters,key);
 }

 poolSnapshot(pool:string){
  const lanes=this.admissions.has(pool)?['background','interactive'] as const:['background'] as const;
  const waiting=this.store.db.prepare("SELECT * FROM jobs WHERE pool=? AND state='waiting'").all(pool) as Row[];
  return Object.fromEntries(lanes.map(lane=>[lane,{limit:this.limit(pool,lane),running:this.running(pool,lane),waiting:waiting.filter(row=>this.lane(view(row))===lane).length}]));
 }

 register(handler:ExecutionHandler){
  this.assertAdmission();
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

 enqueue(operationId:string,kind:string,input:Record<string,unknown>,options:OperationMembership&{id?:string;dependencies?:string[];payloadJson?:string;subjectItemId?:string;initial?:{state:ExecutionState;attempts:number;availableAt:number;error?:string}}={}){
  this.assertAdmission();
  const handler=this.handlers.get(kind);if(!handler)throw new StoreError('Execution handler unavailable',409);
  input=canonical(input) as Record<string,unknown>;
  const json=JSON.stringify(input);
  const rawSubject=options.subjectItemId??(typeof input.subjectItemId==='string'?input.subjectItemId:typeof input.itemId==='string'?input.itemId:typeof input.captureId==='string'?input.captureId:typeof input.materialId==='string'?input.materialId:undefined);
  const subjectItemId=rawSubject&&rawSubject.length<=256?rawSubject:null;
  const id=options.id??hash([operationId,kind,input]),now=this.now(),db=this.store.db;
  const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
  try{
   const existing=db.prepare('SELECT depends_on FROM jobs WHERE id=?').get(id) as {depends_on?:string}|undefined;
   const deps=[...new Set([...(existing?.depends_on?JSON.parse(existing.depends_on) as string[]:[]),...(options.dependencies??[])])];
   if(!existing){
    db.prepare("INSERT INTO jobs(id,operation_id,kind,pool,input,state,depends_on,payload_json,subject_item_id,created_at,updated_at) VALUES(?,?,?,?,?,'waiting',?,?,?,?,?)")
      .run(id,operationId,kind,handler.pool,json,JSON.stringify(deps),options.payloadJson??null,subjectItemId,now,now);
   }else{
    if(options.dependencies?.length)db.prepare('UPDATE jobs SET depends_on=? WHERE id=?').run(JSON.stringify(deps),id);
    if(options.payloadJson!==undefined)db.prepare('UPDATE jobs SET payload_json=? WHERE id=?').run(options.payloadJson,id);
    if(subjectItemId)db.prepare('UPDATE jobs SET subject_item_id=? WHERE id=? AND subject_item_id IS NULL').run(subjectItemId,id);
   }
   const step=this.get(id)!;if(step.kind!==kind||JSON.stringify(step.input)!==json)throw new StoreError('Execution identity conflict',409);
   if(!existing)this.modelAuthority?.captureStep(step);
   if(options.initial&&!existing){
    const seed=options.initial;
    db.prepare('UPDATE jobs SET state=?,attempts=?,available_at=?,error=? WHERE id=?')
      .run(seed.state==='running'?'waiting':seed.state,seed.attempts,seed.availableAt,seed.state==='running'?'interrupted':seed.error??null,id);
   }
   if(!existing&&kind==='actions.extract')syncActionJobForStep(db,id);
   linkOperation(this.store,operationId,id,options);
   handler.project?.(this.get(id)!);
   if(own)db.exec('COMMIT');
   return id;
  }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
 }

 recordCancellation(input:Pick<ExecutionStep,'id'|'operationId'|'kind'|'pool'|'input'>){
  const json=JSON.stringify(canonical(input.input)),db=this.store.db,own=!db.isTransaction,now=this.now();
  if(own)db.exec('BEGIN IMMEDIATE');
  try{
   const prior=this.get(input.id);
   if(prior&&(prior.operationId!==input.operationId||prior.kind!==input.kind||prior.pool!==input.pool||JSON.stringify(prior.input)!==json||prior.state!=='cancelled'))throw new StoreError('Execution identity conflict',409);
   if(!prior){db.prepare("INSERT INTO jobs(id,operation_id,kind,pool,input,state,error,created_at,updated_at) VALUES(?,?,?,?,?,'cancelled','cancelled',?,?)").run(input.id,input.operationId,input.kind,input.pool,json,now,now);if(input.kind==='actions.extract')syncActionJobForStep(db,input.id);}
   linkOperation(this.store,input.operationId,input.id);
   if(own)db.exec('COMMIT');return this.get(input.id)!;
  }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
 }

 get(id:string){const row=this.store.db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as Row|undefined;return row?view(row):undefined;}
 failure(id:string):ExecutionFailureReceipt|undefined {const row=this.store.db.prepare('SELECT failure_json FROM jobs WHERE id=?').get(id);return row?.failure_json?JSON.parse(String(row.failure_json)):undefined;}
 failureDiagnostics(){return {writeFailures:this.failureReceiptWriteFailures};}

 private retainFailure(step:ExecutionStep,state:ExecutionState,failure:ExecutionFailure,error?:unknown){
  let hostContext:FailureContext={};try{hostContext=this.handlers.get(step.kind)?.failureContext?.(step)??{};}catch{/* ignore */}
  try{
   const context={...hostContext,...failureContext(error)},receipt:ExecutionFailureReceipt={...safeFailureContext(context),stepId:step.id,operationId:step.operationId,kind:step.kind,state,category:failure.category,code:/^[a-z][a-z0-9_.:-]{0,99}$/.test(failure.code)?failure.code:'execution_failed',attempt:step.attempts,at:new Date(this.now()).toISOString(),...(error instanceof ProviderFailure&&error.details.executionStarted===false?{executionStarted:false as const}:{}),...(error instanceof ProviderFailure&&error.details.admissionWaiting===true?{admissionWaiting:true as const}:{}),...(state==='waiting'&&step.availableAt>0?{availableAt:step.availableAt}:{})};
   this.store.db.prepare('UPDATE jobs SET failure_json=? WHERE id=?').run(JSON.stringify(receipt),step.id);
  }catch{this.failureReceiptWriteFailures++;}
 }

 list(args:{operationId?:string;kind?:string;state?:ExecutionState;cursor?:number;limit?:number}={}){
  const limit=Math.max(1,Math.min(args.limit??50,100));
  if(args.operationId){
   const filters:string[]=[],filterValues:(string|number)[]=[];
   for(const [key,column] of [['kind','kind'],['state','state']] as const)if(args[key]){filters.push('e.'+column+'=?');filterValues.push(args[key]!);}
   if(args.cursor!==undefined){filters.push('e.rowid<?');filterValues.push(args.cursor);}
   const extra=filters.length?' AND '+filters.join(' AND '):'';
   const rows=this.store.db.prepare(`SELECT * FROM (
     SELECT e.rowid AS rowid,e.* FROM jobs e WHERE e.operation_id=?${extra}
     UNION
     SELECT e.rowid AS rowid,e.* FROM jobs e WHERE e.ancestors_json!='[]' AND EXISTS(SELECT 1 FROM json_each(e.ancestors_json) a WHERE json_extract(a.value,'$.op')=?)${extra}
   ) ORDER BY rowid DESC LIMIT ?`).all(args.operationId,...filterValues,args.operationId,...filterValues,limit+1) as (Row&{rowid:number})[];
   return {items:rows.slice(0,limit).map(view),nextCursor:rows.length>limit?rows[limit-1].rowid:null};
  }
  const clauses:string[]=[],values:(string|number)[]=[];
  for(const [key,column] of [['kind','kind'],['state','state']] as const)if(args[key]){clauses.push('e.'+column+'=?');values.push(args[key]!);}
  if(args.cursor!==undefined){clauses.push('e.rowid<?');values.push(args.cursor);}
  const rows=this.store.db.prepare(`SELECT e.rowid AS rowid,e.* FROM jobs e ${clauses.length?'WHERE '+clauses.join(' AND '):''} ORDER BY e.rowid DESC LIMIT ?`).all(...values,limit+1) as (Row&{rowid:number})[];
  return {items:rows.slice(0,limit).map(view),nextCursor:rows.length>limit?rows[limit-1].rowid:null};
 }

 reconcileActiveMembership(kinds:readonly string[],optional:(step:ExecutionStep)=>boolean|undefined){
  const db=this.store.db;
  const rows=db.prepare('SELECT e.* FROM jobs e WHERE e.active=1 AND e.kind IN (SELECT value FROM json_each(?))').all(JSON.stringify(kinds)) as Row[];
  for(const row of rows){
   const desired=optional(view(row));
   if(desired!==undefined&&Number(desired)!==(row.optional??0))updateStepMembershipOptional(this.store,row.operation_id,row.id,desired);
  }
 }

 project(id:string){const step=this.get(id);if(step)this.handlers.get(step.kind)?.project?.(step);}

 private deferredLocalEffects?:Array<()=>void>;
 deferLocalEffects(write:()=>void):()=>void {
  const parent=this.deferredLocalEffects,effects:Array<()=>void>=[];
  this.deferredLocalEffects=effects;
  try{write();}finally{this.deferredLocalEffects=parent;}
  if(parent){parent.push(...effects);return ()=>{};}
  let applied=false;
  return ()=>{if(applied)return;applied=true;const errors:unknown[]=[];for(const effect of effects)try{effect();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Execution local cleanup failed');};
 }
 localEffect(effect:()=>void){if(this.deferredLocalEffects)this.deferredLocalEffects.push(effect);else effect();}

 cancel(id:string,abortLocal=true,reason='cancelled'){
  if(!/^[a-z][a-z0-9_]{0,80}$/.test(reason))throw new StoreError('Invalid cancellation reason',400);
  const alias=this.cancellationAliases.get(id);
  if(alias){alias.cancelled=true;id=alias.stepId;}
  const db=this.store.db;
  const changed=db.prepare("UPDATE jobs SET state='cancelled',fence=NULL,lease_until=0,error=?,updated_at=? WHERE id=? AND state NOT IN ('succeeded','superseded')").run(reason,this.now(),id).changes;
  if(changed){publishStepOperationChanges(db,id);this.localEffect(()=>queueMicrotask(()=>notifyStepRevoked(this.vaultId,id)));}
  if(abortLocal)this.abortLocal(id);this.project(id);
 }

 /** Deactivate and mark superseded any unclaimed waiting dynamic steps that are no
  * longer needed by their parent operation. Preserves durable phase artifacts. */
 retireWaitingSteps(ids:readonly string[],reason='superseded'){
  if(!ids.length)return 0;
  const db=this.store.db,now=this.now();
  let retired=0;
  for(const id of ids){
   if(this.isActiveStep(id))continue;
   const row=db.prepare('SELECT state,active FROM jobs WHERE id=?').get(id) as {state?:string;active?:number}|undefined;
   if(!row||row.state!=='waiting')continue;
   if(row.active)publishStepOperationChanges(db,id);
   const changed=db.prepare("UPDATE jobs SET state='superseded',active=0,recovery_deadline=0,fence=NULL,lease_until=0,error=?,updated_at=? WHERE id=? AND state='waiting'").run(reason,now,id).changes;
   if(changed){syncActionJobForStep(db,id);retired++;}
  }
  return retired;
 }

 bindCancellationAlias(aliasId:string,stepId:string){
  if(this.cancellationAliasRevoked(aliasId))throw new ExecutionFailure('stale','cancelled');
  this.cancellationAliases.set(aliasId,{stepId,cancelled:false});
 }
 cancellationAliasRevoked(aliasId:string){return this.cancellationAliases.get(aliasId)?.cancelled===true;}

 fail(id:string,code:string,context?:FailureContext){
  if(!/^[a-z][a-z0-9_]{0,80}$/.test(code))throw new StoreError('Invalid execution failure code',400);
  const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
  let changed=false;
  try{
   if(db.prepare("UPDATE jobs SET state='failed',fence=NULL,lease_until=0,error=?,updated_at=? WHERE id=? AND state NOT IN ('succeeded','failed','cancelled','superseded')").run(code,this.now(),id).changes){
    changed=true;const step=this.get(id)!;
    this.retainFailure(step,'failed',new ExecutionFailure('permanent',code),context?retainFailureContext(new Error(),context):undefined);
    publishStepOperationChanges(db,id);
   }
   this.project(id);if(own)db.exec('COMMIT');
  }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  if(changed)this.localEffect(()=>queueMicrotask(()=>notifyStepRevoked(this.vaultId,id)));
  this.active.get(id)?.controller.abort();
 }

 cancelKind(kind:string){
  for(;;){
   const rows=this.store.db.prepare("SELECT id FROM jobs WHERE kind=? AND state NOT IN ('succeeded','cancelled','superseded') LIMIT 500").all(kind);
   if(!rows.length)return;
   for(const row of rows)this.cancel(String(row.id));
  }
 }

 retry(id:string,resetAttempts=false,options?:{project?:boolean}){
  if(this.get(id)?.state==='running')throw new StoreError('Cancel the active step before retrying',409);
  this.active.get(id)?.controller.abort();
  const changed=this.store.db.prepare("UPDATE jobs SET state='waiting',attempts=CASE WHEN ? THEN 0 ELSE attempts END,available_at=0,lease_until=0,fence=NULL,error=NULL,recovery_deadline=CASE WHEN ? THEN 0 ELSE recovery_deadline END,updated_at=? WHERE id=? AND state!='running'").run(Number(resetAttempts),Number(resetAttempts),this.now(),id).changes;
  if(changed)publishStepOperationChanges(this.store.db,id);
  if(options?.project!==false)this.project(id);
 }

 preferOperationOnce(pool:string,operationId:string){
  let map=this.fairnessLast.get(pool);
  if(!map){map=new Map();this.fairnessLast.set(pool,map);}
  map.set(operationId,-1);
 }

 /** Block all other waiting sibling steps of the same operation/kind inside
  * the current transaction when a job-wide admission blocker applies to all
  * pending work of that operation, avoiding O(N) one-by-one tick churn. */
 blockWaitingOperationSteps(operationId:string,kind:string,error:string,excludeStepId?:string):string[]{
  const db=this.store.db,now=this.now();
  const stateCond="(state='waiting' OR (state='blocked' AND error IN ('paused','cancelled','awaiting_activation','model_unconfigured','configuration_changed') AND error!=?))";
  const rows=(excludeStepId
   ?db.prepare(`UPDATE jobs SET state='blocked',available_at=0,error=?,recovery_deadline=0,updated_at=? WHERE operation_id=? AND kind=? AND ${stateCond} AND id!=? RETURNING id`).all(error,now,operationId,kind,error,excludeStepId)
   :db.prepare(`UPDATE jobs SET state='blocked',available_at=0,error=?,recovery_deadline=0,updated_at=? WHERE operation_id=? AND kind=? AND ${stateCond} RETURNING id`).all(error,now,operationId,kind,error)) as {id:string}[];
  if(rows.length){
   if(kind==='actions.extract')for(const row of rows)syncActionJobForStep(db,row.id);
   publishOperationChangeDb(db,operationId);
   for(const row of db.prepare("SELECT DISTINCT ancestors_json FROM jobs WHERE operation_id=? AND kind=? AND ancestors_json!='[]'").all(operationId,kind) as {ancestors_json:string}[]){
    try{for(const anc of JSON.parse(row.ancestors_json) as {op?:string}[])if(typeof anc?.op==='string')publishOperationChangeDb(db,anc.op);}catch{}
   }
  }
  return rows.map(row=>row.id);
 }

 /** Wake a deferred waiting step immediately (for example when a preparation
  * child reaches a terminal state) without altering attempts or other states. */
 wakeWaitingStep(id:string,expectedErrors?:readonly string[]){
  const db=this.store.db;
  const changed=expectedErrors?.length
   ?db.prepare("UPDATE jobs SET available_at=0 WHERE id=? AND state='waiting' AND available_at>0 AND error IN (SELECT value FROM json_each(?))").run(id,JSON.stringify(expectedErrors)).changes
   :db.prepare("UPDATE jobs SET available_at=0 WHERE id=? AND state='waiting' AND available_at>0").run(id).changes;
  if(changed)this.localEffect(()=>this.scheduleTick());
 }

 recoverAttemptCount(id:string,expectedInput:Record<string,unknown>,issuedAttempt:number){
  if(!Number.isSafeInteger(issuedAttempt)||issuedAttempt<1)throw new StoreError('Invalid recovered execution attempt',400);
  if(!this.store.db.isTransaction)throw new StoreError('Recovered execution settlement needs a transaction',409);
  if(this.active.has(id))return false;
  const changed=Boolean(this.store.db.prepare("UPDATE jobs SET attempts=max(attempts,?),updated_at=? WHERE id=? AND input=? AND state IN ('waiting','blocked')").run(issuedAttempt,this.now(),id,JSON.stringify(expectedInput)).changes);
  if(changed)syncActionJobForStep(this.store.db,id);
  return changed;
 }

 abortLocal(id:string){const controller=this.active.get(id)?.controller;if(controller)this.localEffect(()=>controller.abort());}
 isCurrentGrant(id:string,fence:string){
  const active=this.active.get(id);
  if(!active||!active.claimed||active.fence!==fence||active.controller.signal.aborted)return false;
  return Boolean(this.store.db.prepare("SELECT 1 FROM jobs WHERE id=? AND fence=? AND state='running'").get(id,fence));
 }
 isCurrentInputGrant(id:string,fence:string){const step=this.get(id),handler=step&&this.handlers.get(step.kind);return Boolean(step&&handler&&this.isCurrentGrant(id,fence)&&handler.validate(step)&&(handler.validateGrant?.(step)??true));}
 isCurrentInputAuthority(id:string){const step=this.get(id),handler=step&&this.handlers.get(step.kind);return Boolean(step&&handler&&['running','waiting'].includes(step.state)&&handler.validate(step)&&(handler.validateGrant?.(step)??true));}
 hasActive(kind:string){return [...this.active.keys()].some(id=>this.get(id)?.kind===kind);}
 isActiveStep(id:string){return this.active.has(id)||this.isVaultActiveStep(id);}

 private scheduleTick(){
  if(this.stopping||this.quiescing||this.scheduled)return;
  this.scheduled=scheduleNextTick(()=>{this.scheduled=undefined;if(!this.stopping)void this.tick().catch(()=>{});});
 }

 async drain(ids:string[]){
  if(!ids.length)return;
  for(;;){
   void this.tick().catch(()=>{});
   const tasks=ids.flatMap(id=>{const task=this.active.get(id)?.task;return task?[task]:[];});
   if(!tasks.length){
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
  if(!this.startupRecovered){
   this.startupRecovered=true;
   for(const row of db.prepare("SELECT * FROM jobs WHERE state='running'").all() as Row[]){
    if(this.isActiveStep(row.id))continue;
    if(row.kind.startsWith('embedding.query.')){
     publishStepOperationChanges(db,row.id);
     db.prepare("UPDATE jobs SET state='cancelled',active=0,recovery_deadline=0,fence=NULL,lease_until=0,error='interrupted',available_at=0,updated_at=? WHERE id=? AND state='running'").run(now,row.id);
     continue;
    }
    const recovered=db.prepare("UPDATE jobs SET state='waiting',attempts=max(0,attempts-1),fence=NULL,lease_until=0,error='interrupted',available_at=0,updated_at=? WHERE id=? AND state='running'").run(now,row.id).changes;
    if(recovered){publishStepOperationChanges(db,row.id);this.project(row.id);}
   }
  }
  const registeredKinds=[...this.handlers.keys()];
  const expiredRows=(registeredKinds.length
   ?db.prepare("SELECT * FROM jobs WHERE state='waiting' AND recovery_deadline>0 AND recovery_deadline<=? AND (active=0 OR kind LIKE 'embedding.query.%' OR kind IN (SELECT value FROM json_each(?)))").all(now,JSON.stringify(registeredKinds))
   :db.prepare("SELECT * FROM jobs WHERE state='waiting' AND recovery_deadline>0 AND recovery_deadline<=? AND (active=0 OR kind LIKE 'embedding.query.%')").all(now)) as Row[];
  for(const row of expiredRows){
   if(row.kind.startsWith('embedding.query.')){
    publishStepOperationChanges(db,row.id);
    db.prepare("UPDATE jobs SET state='cancelled',active=0,recovery_deadline=0,fence=NULL,lease_until=0,error='interrupted',updated_at=? WHERE id=? AND state='waiting'").run(now,row.id);
    continue;
   }
   const handler=this.handlers.get(row.kind);
   if(!handler){
    if(!row.active)db.prepare('UPDATE jobs SET recovery_deadline=0 WHERE id=?').run(row.id);
    continue;
   }
   if(this.policy(handler,view(row)).maxRecoveryWindowMs===null){db.prepare('UPDATE jobs SET recovery_deadline=0 WHERE id=?').run(row.id);continue;}
   if(!handler.validate(view(row))){
    if(db.prepare("UPDATE jobs SET state='superseded',fence=NULL,error='input_changed',updated_at=? WHERE id=? AND state='waiting'").run(now,row.id).changes)publishStepOperationChanges(db,row.id);
    this.project(row.id);
   }else this.fail(row.id,'recovery_window_exhausted');
  }
 }

 private findBlockedDependentJobs():string[]{
  const waiting=this.store.db.prepare("SELECT id,depends_on FROM jobs WHERE state='waiting' AND depends_on!='[]'").all() as {id:string;depends_on:string}[];
  if(!waiting.length)return [];
  const waitingIds=new Set<string>();
  const dependents=new Map<string,string[]>();
  const externalParents=new Set<string>();
  for(const row of waiting)waitingIds.add(row.id);
  for(const row of waiting){
   let deps:unknown;
   try{deps=JSON.parse(row.depends_on);}catch{continue;}
   if(!Array.isArray(deps))continue;
   for(const raw of deps){
    if(typeof raw!=='string')continue;
    let list=dependents.get(raw);
    if(!list){list=[];dependents.set(raw,list);}
    list.push(row.id);
    if(!waitingIds.has(raw))externalParents.add(raw);
   }
  }
  if(!externalParents.size)return [];
  const blockedParents=this.store.db.prepare("SELECT id FROM jobs WHERE state IN ('failed','blocked','cancelled','superseded') AND id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...externalParents])) as {id:string}[];
  if(!blockedParents.length)return [];
  const queue=blockedParents.map(row=>row.id);
  const blockedWaiting=new Set<string>();
  for(let i=0;i<queue.length;i++){
   const children=dependents.get(queue[i]!);
   if(!children)continue;
   for(const childId of children){
    if(blockedWaiting.has(childId))continue;
    blockedWaiting.add(childId);
    queue.push(childId);
   }
  }
  return [...blockedWaiting];
 }

 private async findBlockedDependentJobsAsync():Promise<string[]>{
  const worker=this.backgroundWorker;
  const dbPath=worker&&!worker.isClosed?resolveDiskSqlitePath(this.store.db):undefined;
  if(worker&&dbPath){
   try{
    const res=await worker.run({type:'jobs.findBlockedDependents',dbPath});
    return res.blockedIds;
   }catch{
    // Fall back cleanly to inline scan when the worker is restarting or closing.
   }
  }
  return this.findBlockedDependentJobs();
 }

 async tick(){
  if(this.stopping||this.quiescing)return;
  if(this.startup){this.startup.tickRequested=true;return;}
  if(this.pumping){this.pumpAgain=true;return;}
  this.pumping=true;const started:Promise<void>[]=[];
  let turnStarted=performance.now();
  try{
   this.recover();
   const blocked=this.backgroundWorker&&!this.backgroundWorker.isClosed
    ?await this.findBlockedDependentJobsAsync()
    :this.findBlockedDependentJobs();
   if(this.stopping||this.quiescing)return;
   for(const id of blocked){
    if(performance.now()-turnStarted>=DEFAULT_EVENT_LOOP_BUDGET_MS&&!this.store.db.isTransaction){
     await yieldTurn();
     if(this.stopping||this.quiescing)return;
     turnStarted=performance.now();
    }
    if(this.store.db.prepare("UPDATE jobs SET state='blocked',error='dependency_failed',updated_at=? WHERE id=? AND state='waiting'").run(this.now(),id).changes)publishStepOperationChanges(this.store.db,id);
    this.project(id);
   }
   const pools=[...new Set([...this.handlers.values()].map(h=>h.pool))];
   admission:for(const pool of pools){
    const lanes:ExecutionLane[]=this.admissions.has(pool)?['background','interactive']:['background'];
    for(const lane of lanes){
     if(performance.now()-turnStarted>=DEFAULT_EVENT_LOOP_BUDGET_MS&&!this.store.db.isTransaction){
      await yieldTurn();
      if(this.stopping||this.quiescing)break admission;
      turnStarted=performance.now();
     }
     const handlers=[...this.handlers.values()].filter(h=>h.pool===pool);
     if(!handlers.length)continue;
     const limit=this.limit(pool,lane);
     if(this.activeCount(pool,lane)>=limit)continue;
     const now=this.now(),settlements=handlers.flatMap(handler=>(handler.readyToSettle?.(now)??[]).map(entry=>({...entry,kind:handler.kind})));
     const poolFairness=this.fairnessLast.get(pool),hasFairness=Boolean(poolFairness&&poolFairness.size);
     const hasSettlements=settlements.length>0;
     const kindFilter=handlers.length===1?'e.kind=?':'e.kind IN (SELECT value FROM json_each(?))';
     const kindParam=handlers.length===1?handlers[0]!.kind:JSON.stringify(handlers.map(h=>h.kind));
     const depsSatisfied=`(e.depends_on='[]' OR NOT EXISTS(SELECT 1 FROM json_each(e.depends_on) d JOIN jobs parent ON parent.id=d.value WHERE parent.state!='succeeded'))`;
     const held=this.heldResourceMap();
     const isEligible=(candidate:Row):Row|undefined=>{
      const id=String(candidate.id);
      if(this.active.has(id)||this.isVaultActiveStep(id))return undefined;
      const step=view(candidate);
      if(this.lane(step)!==lane)return undefined;
      const candidateHandler=this.handlers.get(step.kind);
      if(!candidateHandler)return undefined;
      if(held?.size){
       let keys:string[];
       try{keys=this.resourceKeysFor(step,candidateHandler);}
       catch{keys=[];}
       if(this.hasResourceConflict(id,keys))return undefined;
      }
      return candidate;
     };
     const firstEligible=(rows:Iterable<Row>,skip?:(r:Row)=>boolean):Row|undefined=>{
      for(const candidate of rows){
       if(skip?.(candidate))continue;
       const ok=isEligible(candidate);
       if(ok)return ok;
      }
      return undefined;
     };
     let row:Row|undefined;
     if(!hasFairness&&!hasSettlements){
      const baseSql=`SELECT e.* FROM jobs e
        WHERE e.pool=? AND e.state='waiting' AND e.available_at<=? AND ${kindFilter}
          AND ${depsSatisfied}
        ORDER BY e.available_at,e.created_at,e.rowid`;
      row=firstEligible(this.store.db.prepare(baseSql).iterate(pool,now,kindParam) as Iterable<Row>);
     }else{
      const db=this.store.db;
      const preferredOps:string[]=[];
      if(hasFairness)for(const [opId,last] of poolFairness!)if(last===-1)preferredOps.push(opId);
      const preferredSet=preferredOps.length?new Set(preferredOps):undefined;
      // Rank 0: explicitly preferred operations (fairnessLast === -1).
      if(preferredOps.length){
       row=firstEligible(db.prepare(`SELECT e.* FROM jobs e
         WHERE e.pool=? AND e.state='waiting' AND e.available_at<=? AND e.operation_id IN (SELECT value FROM json_each(?)) AND ${kindFilter}
           AND ${depsSatisfied}
         ORDER BY e.available_at,e.created_at,e.rowid`).iterate(pool,now,JSON.stringify(preferredOps),kindParam) as Iterable<Row>);
      }
      // Rank 1 & 2: ready settlement parents (failed child first, then succeeded).
      const settlementRankByKey=hasSettlements?new Map<string,number>():undefined;
      if(settlementRankByKey){
       for(const entry of settlements){
        const key=`${entry.kind}\0${entry.id}`;
        const rank=entry.childState==='failed'?1:2;
        const prev=settlementRankByKey.get(key);
        if(prev===undefined||rank<prev)settlementRankByKey.set(key,rank);
       }
      }
      if(!row&&settlementRankByKey&&settlementRankByKey.size){
       const settlementIds=[...new Set(settlements.map(entry=>entry.id))];
       const settlementRows=(db.prepare(`SELECT e.* FROM jobs e
         WHERE e.id IN (SELECT value FROM json_each(?)) AND e.pool=? AND e.state='waiting' AND e.available_at<=? AND ${kindFilter}
           AND ${depsSatisfied}
         ORDER BY e.available_at,e.created_at,e.rowid`).all(JSON.stringify(settlementIds),pool,now,kindParam) as Row[])
         .filter(r=>!preferredSet?.has(r.operation_id)&&settlementRankByKey.has(`${r.kind}\0${r.id}`));
       if(settlementRows.length>1){
        settlementRows.sort((a,b)=>{
         const ra=settlementRankByKey.get(`${a.kind}\0${a.id}`)!,rb=settlementRankByKey.get(`${b.kind}\0${b.id}`)!;
         if(ra!==rb)return ra-rb;
         const la=hasFairness?(poolFairness!.get(a.operation_id)??0):0,lb=hasFairness?(poolFairness!.get(b.operation_id)??0):0;
         return la-lb;
        });
       }
       row=firstEligible(settlementRows);
      }
      // Rank 3 (available_at=0) then Rank 4 (0<available_at<=now), ordered by
      // fairnessLast ascending (unseen ops=0 first, then seen ops by unique last),
      // avoiding full-table SELECT e.* scans on large queues.
      const alreadyChecked=(r:Row)=>Boolean(preferredSet?.has(r.operation_id)||settlementRankByKey?.has(`${r.kind}\0${r.id}`));
      for(const deferred of [false,true]){
       if(row)break;
       const ops=deferred
        ?(db.prepare(`SELECT operation_id, MIN(available_at) AS min_avail, MIN(created_at) AS min_created FROM jobs
            WHERE pool=? AND state='waiting' AND available_at>0 AND available_at<=?
            GROUP BY operation_id`).all(pool,now) as {operation_id:string;min_avail:number;min_created:number}[])
        :(db.prepare(`SELECT operation_id, 0 AS min_avail, MIN(created_at) AS min_created FROM jobs
            WHERE pool=? AND state='waiting' AND available_at=0
            GROUP BY operation_id`).all(pool) as {operation_id:string;min_avail:number;min_created:number}[]);
       if(!ops.length)continue;
       const unseen:{operation_id:string;min_avail:number;min_created:number}[]=[];
       const seen:{operation_id:string;last:number}[]=[];
       for(const op of ops){
        if(preferredSet?.has(op.operation_id))continue;
        const last=hasFairness?(poolFairness!.get(op.operation_id)??0):0;
        if(last===0)unseen.push(op);
        else if(last>0)seen.push({operation_id:op.operation_id,last});
       }
       const opStmt=deferred
        ?db.prepare(`SELECT e.* FROM jobs e
           WHERE e.pool=? AND e.state='waiting' AND e.available_at>0 AND e.available_at<=? AND e.operation_id=? AND ${kindFilter}
             AND ${depsSatisfied}
           ORDER BY e.available_at,e.created_at,e.rowid`)
        :db.prepare(`SELECT e.* FROM jobs e
           WHERE e.pool=? AND e.state='waiting' AND e.available_at=0 AND e.operation_id=? AND ${kindFilter}
             AND ${depsSatisfied}
           ORDER BY e.created_at,e.rowid`);
       const iterOp=(opId:string)=>deferred
        ?(opStmt.iterate(pool,now,opId,kindParam) as Iterable<Row>)
        :(opStmt.iterate(pool,opId,kindParam) as Iterable<Row>);
       if(unseen.length){
        unseen.sort((a,b)=>(a.min_avail-b.min_avail)||(a.min_created-b.min_created));
        if(unseen.length===1){
         row=firstEligible(iterOp(unseen[0]!.operation_id),alreadyChecked);
        }else{
         // Fast path: check earliest unseen operation's first row; if strictly
         // earlier than the second unseen operation, it is guaranteed global #1.
         const second=unseen[1]!;
         let fastResolved=false;
         for(const candidate of iterOp(unseen[0]!.operation_id)){
          const strictlyEarlier=candidate.available_at<second.min_avail||(candidate.available_at===second.min_avail&&candidate.created_at<second.min_created);
          if(!strictlyEarlier)break;
          if(alreadyChecked(candidate))continue;
          const ok=isEligible(candidate);
          if(ok){row=ok;fastResolved=true;break;}
         }
         if(!fastResolved){
          const unseenSet=new Set(unseen.map(u=>u.operation_id));
          const tierIter=deferred
           ?(db.prepare(`SELECT e.* FROM jobs e
              WHERE e.pool=? AND e.state='waiting' AND e.available_at>0 AND e.available_at<=? AND ${kindFilter}
                AND ${depsSatisfied}
              ORDER BY e.available_at,e.created_at,e.rowid`).iterate(pool,now,kindParam) as Iterable<Row>)
           :(db.prepare(`SELECT e.* FROM jobs e
              WHERE e.pool=? AND e.state='waiting' AND e.available_at=0 AND ${kindFilter}
                AND ${depsSatisfied}
              ORDER BY e.created_at,e.rowid`).iterate(pool,kindParam) as Iterable<Row>);
          row=firstEligible(tierIter,r=>!unseenSet.has(r.operation_id)||alreadyChecked(r));
         }
        }
       }
       if(!row&&seen.length){
        seen.sort((a,b)=>a.last-b.last);
        for(const op of seen){
         row=firstEligible(iterOp(op.operation_id),alreadyChecked);
         if(row)break;
        }
       }
      }
     }
     if(!row)continue;
     const handler=this.handlers.get(row.kind)!;
     const controller=new AbortController();let completed=true;
     const entry:ActiveExecution={controller,task:Promise.resolve(),pool,kind:row.kind,lane,fence:'',claimed:false,resources:[]};
     this.markVaultActive(row.id,entry);
     const task=this.execute(row,handler,entry).catch(error=>{completed=false;throw error;}).finally(()=>{if(this.active.get(row.id)===entry)this.active.delete(row.id);this.unmarkVaultActive(row.id,entry);this.wakeWaiterSet(this.poolWaiters,pool);if(completed)this.scheduleTick();});
     entry.task=task;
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
   await yieldTurn();
  }
 }

 private async executeWithinTurn(row:Row,handler:ExecutionHandler,entry:ActiveExecution){
  const controller=entry.controller;
  if(!handler.validate(view(row))){
   if(this.store.db.prepare("UPDATE jobs SET state='superseded',error='input_changed',updated_at=? WHERE id=? AND state='waiting'").run(this.now(),row.id).changes)publishStepOperationChanges(this.store.db,row.id);
   this.project(row.id);
   return;
  }
  const db=this.store.db,now=this.now(),fence=randomUUID(),policy=this.policy(handler,view(row)),timeout=policy.timeoutMs;
  let priorRecoveryDeadline=0;
  db.exec('BEGIN IMMEDIATE');
  try{
   const lane=this.lane(view(row)),limit=this.limit(row.pool,lane);
   const waiting=db.prepare("SELECT state,recovery_deadline FROM jobs WHERE id=?").get(row.id);
   if(waiting?.state!=='waiting'){db.exec('COMMIT');return;}
   priorRecoveryDeadline=Number(waiting.recovery_deadline)||0;
   if(this.running(row.pool,lane)>=limit){db.exec('COMMIT');return;}
   if(!handler.validate(view(row))){
    if(db.prepare("UPDATE jobs SET state='superseded',error='input_changed',updated_at=? WHERE id=? AND state='waiting'").run(now,row.id).changes)publishStepOperationChanges(db,row.id);
    this.project(row.id);db.exec('COMMIT');return;
   }
   const resourceKeys=this.resourceKeysFor(view(row),handler);
   if(this.hasResourceConflict(row.id,resourceKeys)){db.exec('COMMIT');return;}
   const admission=handler.admit?.(view(row));
   const claimedAt=this.now();
   if(policy.maxRecoveryWindowMs!==null&&priorRecoveryDeadline>0&&priorRecoveryDeadline<=claimedAt){
    this.fail(row.id,'recovery_window_exhausted');db.exec('COMMIT');return;
   }
   if(admission){
    if(db.prepare("UPDATE jobs SET state=?,available_at=?,error=?,recovery_deadline=CASE WHEN ? THEN 0 ELSE recovery_deadline END,updated_at=? WHERE id=? AND state='waiting'").run(admission.category==='waiting'?'waiting':'blocked',admission.category==='waiting'?this.now()+Math.max(1,admission.retryAfterMs??1000):0,admission.code,Number(admission.category==='waiting'),now,row.id).changes)publishStepOperationChanges(db,row.id);
    this.project(row.id);db.exec('COMMIT');
    if(admission.category==='waiting')this.recordFairnessStart(row.pool,row.operation_id);
    return;
   }
   if(this.get(row.id)!.attempts>=policy.maxAttempts){
    let causeCode='retry_cause_unavailable';
    try{const previous=this.failure(row.id);causeCode=(previous?.code==='retry_budget_exhausted'?previous.causeCode:previous?.code)??causeCode;}catch{/* ignore */}
    if(db.prepare("UPDATE jobs SET state='failed',error='retry_budget_exhausted',updated_at=? WHERE id=? AND state='waiting'").run(now,row.id).changes)publishStepOperationChanges(db,row.id);
    const failure=retainFailureContext(new ExecutionFailure('permanent','retry_budget_exhausted'),{causeCode});
    this.retainFailure(this.get(row.id)!,'failed',failure,failure);this.project(row.id);db.exec('COMMIT');return;
   }
   const claimed=db.prepare("UPDATE jobs SET state='running',attempts=attempts+1,fence=?,lease_until=0,error=NULL,updated_at=? WHERE id=? AND state='waiting'").run(fence,claimedAt,row.id).changes;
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
   if(db.prepare("UPDATE jobs SET state='blocked',error=?,updated_at=? WHERE id=? AND state='waiting'").run(error instanceof StoreError&&error.statusCode===507?'storage_full':'admission_failed',this.now(),row.id).changes)publishStepOperationChanges(db,row.id);
   this.project(row.id);return;
  }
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
   const result=await withExecutionCancellation(signal,()=>this.currentStepId.run(row.id,()=>this.continuation.run(assertContinuation,()=>this.modelAuthority?this.modelAuthority.runStep(step,authorizedSignal=>handler.execute(step,authorizedSignal,grant),signal):handler.execute(step,signal,grant))));
   signal.throwIfAborted();
   db.exec('BEGIN IMMEDIATE');
   try{
    if(!this.isCurrentGrant(row.id,fence)){db.exec('ROLLBACK');return;}
    if(!handler.validate(step))throw new ExecutionFailure('stale','input_changed');
    this.modelAuthority?.assertStep(step);
    const commit=()=>this.continuation.run(assertContinuation,()=>{
     handler.commit(step,result);
     const at=this.now();
     if(!db.prepare("UPDATE jobs SET state='succeeded',fence=NULL,lease_until=0,error=NULL,updated_at=? WHERE id=? AND fence=? AND state='running'").run(at,row.id,fence).changes)return false;
     publishStepOperationChanges(db,row.id);
     terminalProjection=true;try{this.project(row.id);}finally{terminalProjection=false;}return true;
    });
    if(!(this.modelAuthority?this.modelAuthority.commitStep(step,commit):commit())){db.exec('ROLLBACK');return;}
    db.exec('COMMIT');
    entry.claimed=false;
    this.releaseResources(row.id,entry);
   }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }catch(error){
   const classified=error instanceof ExecutionFailure?error:error instanceof ProviderFailure?new ExecutionFailure(error.details.category,error.details.code,error.details.retryAfterMs):handler.classify?.(error)??new ExecutionFailure('permanent','processor_failed');
   const admissionWait=error instanceof ProviderFailure&&error.details.admissionWaiting===true;
   const failure=admissionWait||classified.code==='rate_limited'&&classified.category==='transient'?new ExecutionFailure('waiting',classified.code,classified.retryAfterMs):classified;
   const stopping=this.stopping||signal.reason===interrupted;
   const cause=failureContext(error),blockedChild=failure.category==='blocked'&&cause.causeState==='blocked'&&cause.causeStepId&&this.get(cause.causeStepId)?.state==='blocked';
   const unstartedBlock=(failure.category==='blocked'&&error instanceof ProviderFailure&&error.details.executionStarted===false)||Boolean(blockedChild);
   const capacityWait=failure.category==='waiting',attempts=Math.max(0,step.attempts-Number(capacityWait||unstartedBlock||stopping));
   let state:ExecutionState=stopping?'waiting':failure.category==='blocked'?'blocked':failure.category==='stale'?'superseded':capacityWait?'waiting':failure.category==='permanent'||attempts>=policy.maxAttempts?'failed':'waiting';
   const at=this.now(),availableAt=stopping?0:at+Math.max(capacityWait?1:0,failure.retryAfterMs??(capacityWait?1000:Math.min(3600000,1000*2**(attempts-1))));
   const recoveryDeadline=capacityWait||policy.maxRecoveryWindowMs===null?0:failure.category==='transient'&&!stopping?(priorRecoveryDeadline||at+Math.max(1,policy.maxRecoveryWindowMs)):priorRecoveryDeadline;
   let code=stopping?'interrupted':failure.code;
   if(!stopping&&state==='waiting'&&failure.category==='transient'&&recoveryDeadline&&availableAt>=recoveryDeadline){state='failed';code='recovery_window_exhausted';}
   const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');let changed=false;
   try{
    changed=Boolean(db.prepare("UPDATE jobs SET state=?,attempts=?,error=?,available_at=?,recovery_deadline=?,fence=NULL,lease_until=0,updated_at=? WHERE id=? AND fence=? AND state='running'").run(state,attempts,code,availableAt,recoveryDeadline,at,row.id,fence).changes);
    if(changed){this.retainFailure(this.get(row.id)!,state,new ExecutionFailure(failure.category,code),error);publishStepOperationChanges(db,row.id);}
    if(own)db.exec('COMMIT');
   }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
   entry.claimed=false;
   this.releaseResources(row.id,entry);
   const waitMeta=changed&&state==='waiting'&&error&&typeof error==='object'?waitStepMeta.get(error):undefined;
   if(waitMeta){
    if(this.hasPoolCapacityNow(waitMeta.pool,waitMeta.resourceKeys))this.wakeWaitingStep(row.id);
    else this.registerCapacityWaiter(row.id,waitMeta);
   }
   if(changed)handler.project?.(this.get(row.id)!);
  }finally{accepted=false;clearTimeout(deadline);}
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
  const unregister=this.register({kind,pool:options.pool,concurrency:()=>1,validate:()=>options.validate(),resourceKeys:()=>options.resourceKeys??[],admit:options.admit,policy:options.policy,timeoutMs:options.timeoutMs,maxAttempts:options.maxAttempts,maxRecoveryWindowMs:options.maxRecoveryWindowMs,
   execute:async(_step,signal)=>{try{return await options.execute(AbortSignal.any([signal,options.signal]));}catch(error){failure=error;throw error;}},
   commit:(_step,result)=>{try{options.commit(result);}catch(error){failure=error;throw error;}},project:options.project,
   classify:options.classify??(()=>new ExecutionFailure('permanent','step_failed')),
  });
  let disposal:Promise<void>|undefined;
  const dispose=()=>disposal??=unregister();
  const abort=()=>{
   if(this.stopping||options.signal.reason===interrupted)void dispose();
   else this.cancel(options.id);
  };
  options.signal.addEventListener('abort',abort,{once:true});
  try{
   this.enqueue(options.operationId,kind,options.input,{id:options.id,generation:options.generation,optional:options.optional,initial:{state:options.cached?'succeeded':'waiting',attempts:options.initialAttempts??0,availableAt:0}});
   const current=this.get(options.id)!;
   if(current.state==='succeeded'&&options.missingDurableResultCode&&options.read()===undefined)throw new ExecutionFailure('permanent',options.missingDurableResultCode);
   if(current.state==='blocked'||current.state==='succeeded'&&options.read()===undefined||current.state==='superseded'&&(current.error==='superseded'||current.error==='orphaned'))this.retry(options.id,false);
   await this.drain([options.id]);options.signal.throwIfAborted();
   const step=this.get(options.id)!,value=step.state==='succeeded'?options.read():undefined;
   if(value!==undefined)return value;
   if(step.state==='succeeded'&&options.missingDurableResultCode)throw new ExecutionFailure('permanent',options.missingDurableResultCode);
   if(step.state==='waiting'){
    const remaining=step.availableAt-this.now();
    const waitError=retainFailureContext(new ExecutionFailure('waiting',step.error??'step_pending',remaining>0?Math.max(1,remaining):this.currentStepId.getStore()?15000:1000),{causeStepId:step.id,causeCode:step.error??'step_pending',causeState:step.state});
    if(remaining<=0&&this.currentStepId.getStore())waitStepMeta.set(waitError,{pool:options.pool,resourceKeys:options.resourceKeys??[]});
    throw waitError;
   }
   if(step.state==='superseded')throw new ExecutionFailure('stale','input_changed');
   if(step.state==='cancelled')throw new ExecutionFailure('permanent','cancelled');
   if(step.state==='blocked')throw retainFailureContext(new ExecutionFailure('blocked',step.error??'step_blocked'),{causeStepId:step.id,causeCode:step.error??'step_blocked',causeState:step.state});
   if(step.state==='failed')throw retainFailureContext(new ExecutionFailure('permanent',step.error??'step_failed',options.missingDurableResultCode?Math.max(0,step.availableAt-this.now()):undefined),{...failureContext(failure),causeStepId:step.id,causeCode:step.error??'step_failed',causeState:step.state});
   if(failure)throw failure;
   throw new ExecutionFailure('waiting','step_pending',Math.max(1000,step.availableAt-this.now()));
  }finally{options.signal.removeEventListener('abort',abort);await dispose();}
 }

 quiesce(){this.quiescing=true;if(this.scheduled){this.scheduled();this.scheduled=undefined;}}
 async close(){this.stopping=true;this.quiesce();for(const active of this.active.values())active.controller.abort(interrupted);await Promise.allSettled([...this.active.values()].map(a=>a.task));await Promise.allSettled([...this.programs.values()]);}
}

export {JobQueue as ExecutionEngine};
