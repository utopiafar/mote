import {installSchemaPlan} from './schema-installation.js';
import {delegationSourceContextSchemaInstallation} from './delegation-schema.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {createHash} from 'node:crypto';
import {ContextToolError,AgentYieldError,HOST_DELEGATION_CONTROL_DEFINITIONS,HOST_DELEGATION_MAX_DEPTH,HostDelegationRegistrationError,HostDelegationScopeError,assertHostDelegationCapability,createHostDelegationChannel,narrowHostDelegationScope,type ContextRecord,type HostControlChannel,type HostControlResult,type HostDelegationScope,type QueryInput} from '@mote/agent';
import {ExecutionEngine,ExecutionFailure,type ExecutionFailureReceipt,type ExecutionGrant,type ExecutionLane,type ExecutionState,type ExecutionStep} from './execution-engine.js';
import type {FailureContext} from './execution-failures.js';
import {DelegationStore,type StoredDelegationEvent} from './delegation-store.js';
import {queryWorkspace,type QueryWorkspace} from './delegation-protocol.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {sourceContextDeclarationSchema,type SourceContextDeclaration} from '@mote/shared';
import {combineSourceContextDependencies} from './source-context-lineage.js';
export {originalEvidenceReceipt} from '@mote/agent';

export type DelegationScope=HostDelegationScope;
export type DelegationUnit={id:string;workId:string;capabilityId:string;capabilityVersion:string;title:string;goal:string;input:Record<string,unknown>;scope:DelegationScope;dependencies:string[];stepId:string;status:ExecutionState;attempts:number;artifactId?:string;error?:string};
export type DelegationEvent=StoredDelegationEvent;
export type DelegationWork={id:string;operationId:string;profileId:string;goal:string;status:ExecutionState;createdAt:string;updatedAt:string;revision:number;requestHash:string;scope:DelegationScope;allowedCapabilities:string[];evidenceRevision:number;wait?:{unitIds:string[];mode:'any'|'all'};error?:string;failureReceipt?:ExecutionFailureReceipt;units:DelegationUnit[];events:DelegationEvent[]};
export type DelegationProduct={value:unknown;summary?:string;coverage?:unknown;evidence?:readonly ContextRecord[];dependencies?:readonly ContextRecord[];dependencyIds?:readonly string[];sourceContextDependencies?:readonly SourceContextDeclaration[]};
export interface DelegationCapability {
 id:string;version:string;description:string;inputSchema?:Record<string,unknown>;maxInputCharacters?:number;
 /** Only one level is executable; a registered value other than one is refused. */
 maxDepth?:number;
 validate?:(unit:Readonly<DelegationUnit>,work:Readonly<DelegationWork>)=>boolean;
 execute:(unit:Readonly<DelegationUnit>,context:{signal:AbortSignal;scope:DelegationScope;grant:ExecutionGrant;work:DelegationWork;step:ExecutionStep})=>Promise<DelegationProduct>;
}
export type DelegationCoordinatorContext={work:DelegationWork;input:unknown;signal:AbortSignal;grant:ExecutionGrant;controls:HostControlChannel;step:ExecutionStep};
export interface DelegationCoordinator {
 id:string;execute:(context:DelegationCoordinatorContext)=>Promise<unknown>;
 /** Host product entry owns this declaration; submitted units inherit it. */
 lane?:ExecutionLane;
 /** Only this active fragment spends a caller's optional execution budget. */
 timeoutMs?:(work:DelegationWork,input:unknown)=>number|null;
 /** Pure input authority is checked on every resume and commit. */
 validate?:(work:DelegationWork,input:unknown)=>boolean;
 commit?:(work:DelegationWork,result:unknown)=>void;
 classify?:(error:unknown)=>ExecutionFailure;
 failureContext?:(work:DelegationWork,input:unknown)=>FailureContext;
}
export type DelegationStart={id:string;operationId?:string;profileId:string;goal:string;input:unknown;scope?:DelegationScope;allowedCapabilities:string[]};
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])):value;
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const terminal=(state:ExecutionState)=>['succeeded','failed','blocked','cancelled','stale'].includes(state);
const activeWork=(state:ExecutionState)=>['waiting','running','blocked'].includes(state);

/** One-level delegation built on the existing lease/fence scheduler. The model
 * chooses strategy; the host owns bounds, identity, state and durable wakeups. */
export class DelegationRuntime {
 readonly journal:DelegationStore;
 private capabilities=new Map<string,DelegationCapability>();
 private coordinators=new Map<string,DelegationCoordinator>();
 private unregister:(()=>void|Promise<void>)[]=[];
 private workListeners=new Map<string,Set<()=>void>>();
 private pendingWorkNotifications=new Set<string>();
 private timer?:ReturnType<typeof setInterval>;
 private closed=false;
 private admitting=true;
 constructor(readonly store:Store,readonly engine:ExecutionEngine,private options:{concurrency?:()=>number;interactiveConcurrency?:()=>number;revalidateEvidence?:(records:readonly ContextRecord[],scope:DelegationScope)=>Promise<readonly ContextRecord[]>;validateDependencies?:(ids:readonly string[])=>void;validateSourceContextDependencies?:(pins:readonly SourceContextDeclaration[])=>void;autoPump?:boolean}={}){
  this.journal=new DelegationStore(store);
  installSchemaPlan(store.db,[delegationSourceContextSchemaInstallation]);
  engine.configurePool('delegated-agents',{concurrency:{background:options.concurrency??(()=>4),interactive:options.interactiveConcurrency??options.concurrency??(()=>2)},lane:step=>{
   // Existing work/profile identity is sufficient for restart. The model's
   // payload, capability arguments and captured content cannot elevate a lane.
   try{const workId=step.kind.startsWith('delegation.coordinator.')?String(step.input.workId):this.store.db.prepare('SELECT work_id FROM delegation_units WHERE id=?').get(String(step.input.unitId))?.work_id;
    const profileId=this.store.db.prepare("SELECT json_extract(json,'$.profileId') profile FROM delegation_works WHERE id=?").get(String(workId))?.profile;
    return this.coordinators.get(String(profileId))?.lane??'background';}
   catch{return 'background';}
  }});
  if(options.autoPump!==false&&this.hasPendingWork())this.ensurePump();
 }
 private hasPendingWork(){
  return Boolean(this.store.db.prepare(`SELECT 1 FROM delegation_works w WHERE json_extract(w.json,'$.status') IN ('waiting','running') OR EXISTS(SELECT 1 FROM execution_operation_steps o JOIN execution_steps e ON e.id=o.step_id WHERE o.operation_id=json_extract(w.json,'$.operationId') AND e.state IN ('waiting','running')) OR EXISTS(SELECT 1 FROM delegation_units u JOIN execution_steps e ON e.id=json_extract(u.json,'$.stepId') WHERE u.work_id=w.id AND e.state IN ('waiting','running')) LIMIT 1`).get());
 }
 private ensurePump(){
  if(this.options.autoPump===false||this.closed||this.timer)return;
  this.timer=setInterval(()=>{void this.tick().catch(()=>{});},500);
  this.timer.unref();
 }
 private stopPumpIfIdle(){
  if(this.timer&&!this.hasPendingWork()){clearInterval(this.timer);this.timer=undefined;}
 }
 /** True while the reconciliation timer is active (only when active work exists). */
 get pumping(){return this.timer!==undefined;}
 register(capability:DelegationCapability){
  assertHostDelegationCapability(capability);
  if(this.capabilities.has(capability.id))throw new HostDelegationRegistrationError('Duplicate delegation capability');
  const entry=Object.freeze({...capability});this.capabilities.set(entry.id,entry);
  this.unregister.push(this.engine.register({kind:`delegation.unit.${entry.id}`,pool:'delegated-agents',concurrency:this.options.concurrency??(()=>4),policy:EXECUTION_POLICIES.orchestration,
   validate:step=>this.currentUnit(step,entry),
   execute:(step,signal,grant)=>{const unit=this.unit(String(step.input.unitId));return entry.execute(unit,{signal,scope:unit.scope,grant,work:this.get(unit.workId),step});},
   commit:(step,result)=>this.commitUnit(step,result as DelegationProduct),project:step=>this.projectUnit(step),
  }));
  return entry;
 }
 registerCoordinator(profile:DelegationCoordinator){
  if(!/^[a-z][a-z0-9.-]{0,63}$/.test(profile.id)||this.coordinators.has(profile.id))throw Error('Invalid or duplicate delegation coordinator');
  profile=Object.freeze({...profile});
  this.coordinators.set(profile.id,profile);
  this.unregister.push(this.engine.register({kind:`delegation.coordinator.${profile.id}`,pool:'delegated-agents',concurrency:this.options.concurrency??(()=>4),policy:EXECUTION_POLICIES.orchestration,
   timeoutMs:step=>{const work=this.get(String(step.input.workId));return profile.timeoutMs?.(work,this.journal.payload(work.id))??null;},
   validate:step=>this.currentWork(String(step.input.workId),profile),
   execute:async(step,signal,grant)=>{const work=this.get(String(step.input.workId)),controls=this.controlChannel(work.id,grant),input=this.journal.payload(work.id);
    try{const result=await profile.execute({work,input,signal,grant,controls,step});return {yielded:false,result};}
    catch(error){if(error instanceof AgentYieldError)return {yielded:true};throw profile.classify?.(error)??error;}
   },
   commit:(step,value)=>{const work=this.raw(String(step.input.workId)),outcome=value as {yielded:boolean;result?:unknown};
    if(outcome.yielded){work.status='waiting';this.save(work);this.wake(work.id);return;}
    if(work.units.some(unit=>!terminal(unit.status)))throw new ExecutionFailure('permanent','unfinished_delegation');
    profile.commit?.(this.get(work.id),outcome.result);
    this.journal.saveResult(work.id,outcome.result??null);
    work.status='succeeded';delete work.wait;delete work.error;this.save(work);this.event(work.id,'completed');
    this.stopPumpIfIdle();
   },classify:error=>error instanceof DOMException&&error.name==='TimeoutError'?new ExecutionFailure('permanent','timeout'):profile.classify?.(error)??new ExecutionFailure('permanent','coordinator_failed'),failureContext:step=>{const work=this.get(String(step.input.workId));return {workId:work.id,...profile.failureContext?.(work,this.journal.payload(work.id))};},project:step=>this.projectCoordinator(step),
  }));
  return profile;
 }
 private currentWork(id:string,profile?:DelegationCoordinator){
  try{const work=this.get(id);return activeWork(work.status)&&!this.engine.cancellationAliasRevoked(work.id)&&(!profile?.validate||profile.validate(work,this.journal.payload(id)));}catch{return false;}
 }
 private currentUnit(step:ExecutionStep,capability:DelegationCapability){try{const unit=this.unit(String(step.input.unitId)),work=this.get(unit.workId);return this.currentWork(work.id,this.coordinators.get(work.profileId))&&unit.capabilityVersion===capability.version&&!['cancelled','stale'].includes(unit.status)&&(capability.validate?.(unit,work)??true);}catch{return false;}}
 private raw(id:string):DelegationWork {const row=this.store.db.prepare('SELECT json FROM delegation_works WHERE id=?').get(id);if(!row)throw new StoreError('Delegated work not found',404);const {private:encoded,...value}=JSON.parse(String(row.json));return {...value,...(encoded?this.journal.decodePrivate<{goal:string}>(encoded):{}),units:this.units(id),events:[]};}
 private units(workId:string):DelegationUnit[]{return this.store.db.prepare('SELECT json FROM delegation_units WHERE work_id=? ORDER BY rowid').all(workId).map(row=>this.currentSourceUnit(this.decodeUnit(String(row.json))));}
 unit(id:string):DelegationUnit {const row=this.store.db.prepare('SELECT json FROM delegation_units WHERE id=?').get(id);if(!row)throw new StoreError('Delegated branch not found',404);return this.currentSourceUnit(this.decodeUnit(String(row.json)));}
 private currentSourceUnit(unit:DelegationUnit):DelegationUnit{
  if(unit.status!=='cancelled'&&!['source_context_changed','evidence_deleted'].includes(unit.error??''))try{this.validateSourceContextDependencies(this.sourceContextDependencies(unit.workId,unit.id));}catch{unit.status='stale';unit.error='source_context_changed';this.saveUnit(unit);}
  return unit;
 }
 private decodeUnit(json:string):DelegationUnit {const {private:encoded,...value}=JSON.parse(json);return {...value,...(encoded?this.journal.decodePrivate<{title:string;goal:string;input:Record<string,unknown>}>(encoded):{})};}
 private serializeWork(work:DelegationWork){const {units:_units,events:_events,goal,...metadata}=work;return JSON.stringify({...metadata,goal:'',private:this.journal.encodePrivate({goal})});}
 private serializeUnit(unit:DelegationUnit){const {title,goal,input,...metadata}=unit;return JSON.stringify({...metadata,title:'',goal:'',input:{},private:this.journal.encodePrivate({title,goal,input})});}
 private save(work:DelegationWork){work.updatedAt=new Date().toISOString();this.store.db.prepare('UPDATE delegation_works SET json=? WHERE id=?').run(this.serializeWork(work),work.id);this.notifyWork(work.id);}
 private saveUnit(unit:DelegationUnit){this.store.db.prepare('UPDATE delegation_units SET json=? WHERE id=?').run(this.serializeUnit(unit),unit.id);}
 onWorkChange(id:string,listener:()=>void):()=>void {
  let set=this.workListeners.get(id);
  if(!set){set=new Set();this.workListeners.set(id,set);}
  set.add(listener);
  return ()=>{set.delete(listener);if(!set.size)this.workListeners.delete(id);};
 }
 private notifyWork(id:string){
  if(!this.workListeners.has(id)||this.pendingWorkNotifications.has(id))return;
  this.pendingWorkNotifications.add(id);
  queueMicrotask(()=>{
   this.pendingWorkNotifications.delete(id);
   const set=this.workListeners.get(id);
   if(!set)return;
   for(const listener of [...set])try{listener();}catch{/* Listeners never affect durable state. */}
  });
 }
 private notifyAllWorks(){for(const id of [...this.workListeners.keys()])this.notifyWork(id);}
 private event(workId:string,type:string,message?:string,unitId?:string){
  const types:Record<string,string>={started:'work.started',branch_started:'branch.started',branch_completed:'branch.completed',branch_attention:'branch.failed',waiting:'work.waiting',resumed:'work.resumed',completed:'work.completed',cancelled:'work.cancelled',branch_cancelled:'branch.cancelled',branch_retried:'branch.retried'};
  this.journal.appendEvent(workId,{type:types[type]??type,at:new Date().toISOString(),...(message!==undefined?{message}:{}),...(unitId?{unitId}:{})});
 }
 get(id:string):DelegationWork {
  const work=this.raw(id);
  if(activeWork(work.status)&&this.engine.cancellationAliasRevoked(id))work.status='cancelled';
  if(work.status!=='cancelled'&&!['source_context_changed','evidence_deleted'].includes(work.error??''))try{this.validateSourceContextDependencies(this.sourceContextDependencies(id));}catch{work.status='stale';work.error='source_context_changed';delete work.wait;this.save(work);}
  work.events=this.journal.events(id);
  return work;
 }
 page(args:{cursor?:number;limit?:number}={}){const limit=Math.max(1,Math.min(100,args.limit??100)),rows=this.store.db.prepare(`SELECT rowid sequence,id FROM delegation_works ${args.cursor===undefined?'':'WHERE rowid<?'} ORDER BY rowid DESC LIMIT ?`).all(...(args.cursor===undefined?[]:[args.cursor]),limit+1);return {items:rows.slice(0,limit).map(row=>this.get(String(row.id))),nextCursor:rows.length>limit?Number(rows[limit-1].sequence):null};}
 list():DelegationWork[]{return this.page().items;}
 /** Admission scans durable active identities independently from UI history. */
 private activeIds(){return this.store.db.prepare(`SELECT w.id FROM delegation_works w WHERE json_extract(w.json,'$.status') IN ('waiting','running','blocked') OR EXISTS(SELECT 1 FROM execution_operation_steps o JOIN execution_steps e ON e.id=o.step_id WHERE o.operation_id=json_extract(w.json,'$.operationId') AND e.state IN ('waiting','running','blocked')) OR EXISTS(SELECT 1 FROM delegation_units u JOIN execution_steps e ON e.id=json_extract(u.json,'$.stepId') WHERE u.work_id=w.id AND e.state IN ('waiting','running','blocked')) ORDER BY w.rowid`).all().map(row=>String(row.id));}
 result<T=unknown>(id:string):T|undefined {const work=this.get(id);if(work.status==='stale'||work.status==='cancelled')return;return this.journal.result<T>(id);}
 wait(id:string,signal?:AbortSignal):Promise<DelegationWork>{
  return new Promise<DelegationWork>((resolve,reject)=>{
   let settled=false,unsubscribe:(()=>void)|undefined,fallback:ReturnType<typeof setInterval>|undefined;
   const cleanup=()=>{settled=true;unsubscribe?.();if(fallback)clearInterval(fallback);signal?.removeEventListener('abort',onAbort);};
   const onAbort=()=>{if(settled)return;cleanup();reject(signal!.reason??new DOMException('The operation was aborted.','AbortError'));};
   const check=()=>{
    if(settled)return;
    if(signal?.aborted){onAbort();return;}
    if(this.closed||this.engine.closed){cleanup();reject(new StoreError('Delegation execution is stopping',503));return;}
    try{
     const work=this.get(id);
     if(terminal(work.status)){cleanup();resolve(work);}
    }catch(error){cleanup();reject(error);}
   };
   if(signal)signal.addEventListener('abort',onAbort,{once:true});
   unsubscribe=this.onWorkChange(id,check);
   check();
   if(!settled){fallback=setInterval(check,250);fallback.unref();}
  });
 }
 artifactMetadata(workId:string){return this.journal.artifactMetadata(workId);}
 start(request:DelegationStart){
  if(this.closed||!this.admitting)throw new StoreError('Delegation runtime is closed',503);
  if(!request.id||request.id.length>150||!request.goal.trim()||request.goal.length>20000||!this.coordinators.has(request.profileId)||request.allowedCapabilities.some(id=>!this.capabilities.has(id)))throw new StoreError('Invalid delegated work',400);
  const hash=digest(request),prior=this.store.db.prepare('SELECT 1 FROM delegation_works WHERE id=?').get(request.id);
  if(prior){const work=this.get(request.id);if(work.requestHash!==hash)throw new StoreError('Work ID belongs to another request',409);return work;}
  const at=new Date().toISOString(),work:DelegationWork={id:request.id,operationId:request.operationId??request.id,profileId:request.profileId,goal:request.goal,status:'waiting',createdAt:at,updatedAt:at,revision:0,requestHash:hash,scope:structuredClone(request.scope??{}),allowedCapabilities:[...new Set(request.allowedCapabilities)],evidenceRevision:this.store.deletionRevision(),units:[],events:[]};
  this.transaction(()=>{this.store.db.prepare('INSERT INTO delegation_works(id,json) VALUES(?,?)').run(work.id,this.serializeWork(work));this.journal.savePayload(work.id,request.input);const input=request.input as QueryInput;this.recordEvidence(work.id,[...(input.evidenceIds??[]),...(input.derivedContextEvidenceIds??[]),...(input.contextEvidenceDependencies?.ids??[]),...(input.conversation?.evidenceDependencies?.ids??[]),...(input.directImages?.map(image=>image.id)??[])]);this.recordSourceContextDependencies(work.id,combineSourceContextDependencies([input.contextSourceContextDependencies,input.conversation?.sourceContextDependencies]));this.event(work.id,'started');this.enqueueCoordinator(work);});
  this.ensurePump();
  // This transaction only added a fully enqueued work. Wake admission without
  // reconciling every older work; the pump reconciles while active work exists.
  queueMicrotask(()=>{if(!this.closed)void this.engine.tick().catch(()=>{});});return this.get(work.id);
 }
 private transaction<T>(write:()=>T):T {const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');try{const result=write();if(own)db.exec('COMMIT');return result;}catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}}
 private enqueueCoordinator(work:DelegationWork){work.revision++;work.status='waiting';this.save(work);const stepId=this.engine.enqueue(work.operationId,`delegation.coordinator.${work.profileId}`,{workId:work.id,revision:work.revision},{id:`${work.id}:coordinator:${work.revision}`,generation:{slot:'coordinator',version:String(work.revision)}});this.engine.bindCancellationAlias(work.id,stepId);}
 private narrower(parent:DelegationScope,requested:unknown):DelegationScope{
  try{return narrowHostDelegationScope(parent,requested);}
  catch(error){if(error instanceof HostDelegationScopeError)throw new StoreError(error.message,403);throw error;}
 }
 private submit(workId:string,args:Readonly<Record<string,unknown>>){
  const work=this.get(workId);if(!this.currentWork(workId,this.coordinators.get(work.profileId)))throw new StoreError('Work authority expired',409);
  if(!Array.isArray(args.units)||!args.units.length||args.units.length>8)throw new ContextToolError('invalid_delegation_arguments','Submit 1–8 bounded units; at most 128 per work','correct_arguments');
  const proposals=args.units as Record<string,unknown>[],ids=new Set<string>();
  if(proposals.some(proposal=>!proposal||typeof proposal!=='object'||Array.isArray(proposal)))throw new ContextToolError('invalid_delegation_arguments','Each unit must be an object with id, capabilityId, title, goal and input.','correct_arguments');
  const next=proposals.map(proposal=>{
   if(Object.keys(proposal).some(key=>!['id','capabilityId','title','goal','input','scope','dependencies'].includes(key))||typeof proposal.id!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(proposal.id)||ids.has(proposal.id))throw new ContextToolError('invalid_delegation_arguments','Invalid or duplicate unit identity','correct_arguments');ids.add(proposal.id);
   const capability=typeof proposal.capabilityId==='string'?this.capabilities.get(proposal.capabilityId):undefined;
   if(!capability||!work.allowedCapabilities.includes(capability.id)||typeof proposal.title!=='string'||!proposal.title.trim()||proposal.title.length>180||typeof proposal.goal!=='string'||!proposal.goal.trim()||proposal.goal.length>4000||!proposal.input||typeof proposal.input!=='object'||Array.isArray(proposal.input)||JSON.stringify(proposal.input).length>(capability.maxInputCharacters??16000))throw new ContextToolError('invalid_delegation_arguments','Each unit requires an allowed capabilityId, nonempty title (at most 180), goal (at most 4000), and input matching the discovered capability contract','correct_arguments');
   const id=`${workId}:unit:${proposal.id}`,dependencies=proposal.dependencies??[];
   if(!Array.isArray(dependencies)||dependencies.length>16||dependencies.some(dep=>typeof dep!=='string'))throw new ContextToolError('invalid_delegation_arguments','Invalid unit dependencies','correct_arguments');
   const unit:DelegationUnit={id,workId,capabilityId:capability.id,capabilityVersion:capability.version,title:proposal.title,goal:proposal.goal,input:structuredClone(proposal.input as Record<string,unknown>),scope:this.narrower(work.scope,proposal.scope),dependencies:dependencies.map(dep=>String(dep).startsWith(`${workId}:unit:`)?String(dep):`${workId}:unit:${dep}`),stepId:id,status:'waiting',attempts:0};
   if(capability.validate&&!capability.validate(unit,work))throw new ContextToolError('invalid_delegation_arguments','Unit input contract rejected','correct_arguments');return unit;
  });
  if(work.units.length+next.filter(unit=>!work.units.some(prior=>prior.id===unit.id)).length>128)throw new ContextToolError('invalid_delegation_arguments','At most 128 branches per work','correct_arguments');
  const graph=new Map([...work.units,...next].map(unit=>[unit.id,unit.dependencies])),visiting=new Set<string>(),visited=new Set<string>();
  const visit=(id:string)=>{if(visiting.has(id)||!graph.has(id))throw new ContextToolError('invalid_delegation_arguments','Dependencies must be an acyclic graph within this work','correct_arguments');if(visited.has(id))return;visiting.add(id);for(const dep of graph.get(id)!)visit(dep);visiting.delete(id);visited.add(id);};for(const id of graph.keys())visit(id);
  for(const unit of next){const prior=work.units.find(old=>old.id===unit.id);if(prior){const {status:_,attempts:__,artifactId:___,error:____,...a}=prior,{status:_s,attempts:_a,...b}=unit;if(digest(a)!==digest(b))throw new StoreError('Unit ID belongs to another package',409);continue;}const encoded=this.serializeUnit(unit);this.store.db.prepare('INSERT INTO delegation_units(id,work_id,json) VALUES(?,?,?)').run(unit.id,workId,encoded);this.event(workId,'branch_started',unit.title,unit.id);}
  // Every metadata row exists before dependencies are inserted (including forward refs).
  for(const unit of next)this.engine.enqueue(work.operationId,`delegation.unit.${unit.capabilityId}`,{unitId:unit.id},{id:unit.stepId});
  for(const unit of next)this.engine.enqueue(work.operationId,`delegation.unit.${unit.capabilityId}`,{unitId:unit.id},{id:unit.stepId,dependencies:unit.dependencies.map(id=>this.unit(id).stepId)});
  return next.map(unit=>({id:unit.id,title:unit.title,status:this.unit(unit.id).status}));
 }
 controlChannel(workId:string,grant?:ExecutionGrant):HostControlChannel {
  const authorize=()=>{grant?.assert();const work=this.get(workId);if(!this.currentWork(workId,this.coordinators.get(work.profileId)))throw new StoreError('Work authority expired',409);return work;};
  const write=<T>(callback:()=>T)=>grant?grant.commit(callback):this.transaction(callback);
  const owner=this.get(workId);
  return createHostDelegationChannel({phase:'execution',definitions:owner.profileId==='query'?HOST_DELEGATION_CONTROL_DEFINITIONS:HOST_DELEGATION_CONTROL_DEFINITIONS.filter(tool=>tool.name!=='delegation_workspace'),execute:async(name,args):Promise<HostControlResult>=>{
   let work=authorize();
   if(name==='delegation_capabilities')return {data:{capabilities:work.allowedCapabilities.map(id=>this.capabilities.get(id)!).filter(Boolean).map(({id,version,description,inputSchema})=>({id,version,description,inputSchema,maxDepth:HOST_DELEGATION_MAX_DEPTH}))}};
   if(name==='delegation_submit')return {data:{units:write(()=>{authorize();return this.submit(workId,args);})}};
   if(name==='delegation_results'){const after=args.after??0,cursor=args.cursor??0,limit=args.limit??20;if(!Number.isSafeInteger(after)||Number(after)<0||!Number.isSafeInteger(cursor)||Number(cursor)<0||!Number.isSafeInteger(limit)||Number(limit)<1||Number(limit)>30)throw new ContextToolError('invalid_delegation_arguments','after and cursor must be nonnegative integers; limit must be 1–30 (default 20)','correct_arguments');const units=work.units.slice(Number(cursor),Number(cursor)+Number(limit)),events=work.events.filter(event=>event.id>Number(after)).slice(0,Number(limit)),selected=new Set(units.map(unit=>unit.id));return {data:{units:units.map(({id,title,status,attempts,artifactId,error})=>({id,title,status,attempts,artifactId,error})),events,artifacts:this.artifactMetadata(workId).filter(artifact=>selected.has(artifact.unitId)).map(({id,workId,unitId})=>({id,workId,unitId})),next:events.at(-1)?.id??after,nextUnitCursor:Number(cursor)+units.length<work.units.length?Number(cursor)+units.length:null}};}
   if(name==='delegation_read'){if(typeof args.artifactId!=='string')throw new ContextToolError('invalid_delegation_arguments','Artifact handle required','correct_arguments');const unit=work.units.find(item=>item.artifactId===args.artifactId);if(!unit||unit.status!=='succeeded')throw new StoreError('Artifact is outside this work or no longer valid',403);const product=this.journal.artifact<DelegationProduct>(args.artifactId),offset=args.offset??0,length=args.length??4000;
    if(!Number.isSafeInteger(offset)||Number(offset)<0||!Number.isSafeInteger(length)||Number(length)<1||Number(length)>10000||args.evidenceIds!==undefined&&(!Array.isArray(args.evidenceIds)||args.evidenceIds.length>12||args.evidenceIds.some(id=>typeof id!=='string')))throw new ContextToolError('invalid_delegation_arguments','Invalid artifact page','correct_arguments');
    const text=JSON.stringify(product.value),selected=(product.evidence??[]).filter(record=>args.evidenceIds===undefined||(args.evidenceIds as string[]).includes(record.id)),dependencies=product.dependencies??product.evidence??[];
    this.options.validateDependencies?.(product.dependencyIds??dependencies.map(record=>record.id));
    this.validateSourceContextDependencies(product.sourceContextDependencies??[]);
    const authorizedOriginals=this.options.revalidateEvidence?await this.options.revalidateEvidence(dependencies,unit.scope):undefined;authorize();
    write(()=>{authorize();this.recordSourceContextDependencies(workId,product.sourceContextDependencies??[]);});
    return {data:{artifactId:args.artifactId,summary:product.summary,coverage:product.coverage,text:text.slice(Number(offset),Number(offset)+Number(length)),textRange:{offset,total:text.length,nextOffset:Number(offset)+Number(length)<text.length?Number(offset)+Number(length):null},evidenceIds:(product.evidence??[]).map(record=>record.id)},evidence:[...selected],dependencies,...(product.sourceContextDependencies?.length?{sourceContextDependencies:[...product.sourceContextDependencies]}:{}),...(authorizedOriginals?{authorizedOriginals}:{})};
   }
   if(name==='delegation_retry'||name==='delegation_cancel'){if(typeof args.unitId!=='string'||!work.units.some(unit=>unit.id===args.unitId))throw new StoreError('Branch handle is outside this work',403);write(()=>{authorize();if(name==='delegation_retry')this.retryUnit(String(args.unitId));else this.cancelUnit(String(args.unitId));});return {data:{unitId:args.unitId,status:this.unit(args.unitId).status}};}
   const saveWorkspace=()=>{
    if(work.profileId!=='query'||typeof args.workspaceJson!=='string'||args.workspaceJson.length>12000)throw new ContextToolError('invalid_delegation_arguments','Research workspaces belong only to queries and must be bounded JSON.','correct_arguments');
    const payload=this.journal.payload<Record<string,unknown>>(workId),prior=payload.queryWorkspace as QueryWorkspace|undefined;
    try{payload.queryWorkspace=queryWorkspace(JSON.parse(args.workspaceJson),{revision:prior?.revision??0,evidenceIds:this.dependencyIds(workId),workerIds:work.units.map(unit=>unit.id)});}catch{throw new ContextToolError('invalid_delegation_arguments','Workspace must match its declared schema and existing work identities.','correct_arguments');}
    this.journal.savePayload(workId,payload);
   };
   if(name==='delegation_workspace'){
    if(work.profileId!=='query')throw new ContextToolError('invalid_delegation_arguments','Research workspaces are available only to queries.','correct_arguments');
    if(args.workspaceJson!==undefined)write(()=>{authorize();saveWorkspace();});
    return {data:{workspace:this.journal.payload<{queryWorkspace?:QueryWorkspace}>(workId).queryWorkspace??null,citationAuthority:false}};
   }
   if(name==='delegation_yield'){
    const ids=args.unitIds??work.units.filter(unit=>!terminal(unit.status)).map(unit=>unit.id),mode=args.mode??'all';
    if(!Array.isArray(ids)||!ids.length||ids.some(id=>typeof id!=='string'||!work.units.some(unit=>unit.id===id))||!['any','all'].includes(String(mode))||args.message!==undefined&&(typeof args.message!=='string'||args.message.length>600))throw new ContextToolError('invalid_delegation_arguments','Invalid wait condition','correct_arguments');
    write(()=>{authorize();if(args.workspaceJson!==undefined)saveWorkspace();work=this.raw(workId);work.wait={unitIds:ids as string[],mode:mode as 'any'|'all'};this.save(work);this.event(workId,'waiting',typeof args.message==='string'?args.message:undefined);});return {data:{saved:true,waitingFor:ids,mode},yield:true};
   }
   throw new StoreError('Unknown host control tool',404);
  }});
 }
 private commitUnit(step:ExecutionStep,product:DelegationProduct){const unit=this.unit(String(step.input.unitId)),id=`${unit.id}:artifact`;if(!product||!('value' in product)||product.summary!==undefined&&(typeof product.summary!=='string'||product.summary.length>1000))throw new ExecutionFailure('permanent','invalid_artifact');
  this.recordSourceContextDependencies(unit.workId,product.sourceContextDependencies??[],unit.id);
  this.validateSourceContextDependencies(this.sourceContextDependencies(unit.workId,unit.id));
  const evidence=(product.evidence??[]).filter(record=>record.contentLayer!=='L2_model_interpretation');
  this.journal.saveArtifact(id,unit.workId,unit.id,{...product,evidence},{id,workId:unit.workId,unitId:unit.id,summary:product.summary,coverage:product.coverage});unit.artifactId=id;this.saveUnit(unit);
 }
 private projectUnit(step:ExecutionStep){let unit:DelegationUnit;try{unit=this.unit(String(step.input.unitId));}catch{return;}const before=unit.status;unit.status=step.state;unit.attempts=step.attempts;unit.error=step.error;this.saveUnit(unit);if(terminal(step.state)&&before!==step.state){this.event(unit.workId,step.state==='succeeded'?'branch_completed':'branch_attention',undefined,unit.id);this.wake(unit.workId);}}
 private projectCoordinator(step:ExecutionStep){let work:DelegationWork;try{work=this.raw(String(step.input.workId));}catch{return;}if(terminal(work.status)||Number(step.input.revision)!==work.revision)return;
  if(step.state==='running')work.status='running';else if(step.state==='waiting')work.status='waiting';else if(['failed','blocked','stale','cancelled'].includes(step.state)){work.status=step.state;work.error=step.error;}work.failureReceipt=this.engine.failure(step.id);this.save(work);
  if(work.status==='failed'||work.status==='blocked')this.failUnfinishedChildren(work);
  if(terminal(work.status))this.stopPumpIfIdle();
 }
 /** A terminal coordinator cannot leave normal worker models holding slots.
  * Preserve completed products and retryable branch identities; retired legacy
  * memory.feedback-stop rows retain their blocked record. */
 private failUnfinishedChildren(work:DelegationWork){for(const unit of work.units){if(unit.capabilityId==='memory.feedback-stop')continue;const step=this.engine.get(unit.stepId);if(step&&activeWork(step.state))this.engine.fail(unit.stepId,'parent_failed');}}
 private wake(workId:string){const work=this.raw(workId);if(work.status!=='waiting'||!work.wait||!this.currentWork(workId,this.coordinators.get(work.profileId)))return;const states=work.wait.unitIds.map(id=>this.unit(id).status),ready=work.wait.mode==='all'?states.every(terminal):states.some(terminal);if(ready){delete work.wait;this.enqueueCoordinator(work);this.event(workId,'resumed');}}
 cancelUnit(id:string){
  const unit=this.unit(id);if(unit.status==='succeeded'||unit.status==='cancelled')return;
  this.engine.cancel(unit.stepId);unit.status='cancelled';this.saveUnit(unit);this.event(unit.workId,'branch_cancelled',undefined,id);
 }
 retryUnit(id:string){const unit=this.unit(id);if(!['failed','blocked','stale'].includes(unit.status))throw new StoreError('Only a failed branch can be retried',409);if(unit.artifactId)this.journal.clearArtifact(unit.id);this.store.db.prepare('DELETE FROM delegation_source_context_dependencies WHERE work_id=? AND unit_id=?').run(unit.workId,unit.id);delete unit.artifactId;delete unit.error;unit.status='waiting';this.saveUnit(unit);this.engine.retry(unit.stepId);this.event(unit.workId,'branch_retried',undefined,id);}
 cancel(id:string){this.transaction(()=>{const work=this.raw(id);if(terminal(work.status))return;work.status='cancelled';delete work.wait;this.save(work);for(const unit of work.units)if(!terminal(unit.status))this.cancelUnit(unit.id);this.engine.cancel(work.id);for(const stepId of this.activeExecutionIds(work.operationId))this.engine.cancel(stepId);this.event(id,'cancelled');});this.stopPumpIfIdle();return this.get(id);}
 /** Stop recovered work whose pinned generation is unavailable; this is an
  * explicit block, not a user cancellation or a retryable failure. */
 block(id:string,error:string){this.transaction(()=>{
  const work=this.raw(id);if(!activeWork(work.status))return;
  work.status='blocked';work.error=error;delete work.wait;this.save(work);
  for(const stepId of this.activeExecutionIds(work.operationId))this.engine.fail(stepId,error);
  for(const unit of work.units){const step=this.engine.get(unit.stepId);if(step&&activeWork(step.state))this.engine.fail(unit.stepId,error);}
 });this.stopPumpIfIdle();return this.get(id);}
 retry(id:string){this.transaction(()=>{const work=this.raw(id);if(!['failed','blocked'].includes(work.status))throw new StoreError('Only failed work can be retried',409);delete work.error;this.enqueueCoordinator(work);});this.ensurePump();void this.tick().catch(()=>{});return this.get(id);}
 private activeExecutionIds(operationId:string){return this.store.db.prepare("SELECT e.id FROM execution_steps e WHERE e.operation_id=? AND e.state IN ('waiting','running','blocked')").all(operationId).map(row=>String(row.id));}
 dependencyIds(workId:string){return this.store.db.prepare('SELECT evidence_id FROM delegation_dependencies WHERE work_id=?').all(workId).map(row=>String(row.evidence_id));}
 sourceContextDependencies(workId:string,unitId=''):SourceContextDeclaration[]{return this.store.db.prepare('SELECT source_id sourceId,version,fingerprint,kind FROM delegation_source_context_dependencies WHERE work_id=? AND unit_id=? ORDER BY source_id,kind,version,fingerprint').all(workId,unitId).map(({kind,...row})=>sourceContextDeclarationSchema.parse({...row,...(kind==='metadata'?{kind}: {})}));}
 validateSourceContextDependencies(pins:readonly SourceContextDeclaration[]){this.options.validateSourceContextDependencies?.(pins);}
 recordSourceContextDependencies(workId:string,pins:readonly SourceContextDeclaration[],unitId=''){
  const values=combineSourceContextDependencies([pins]);this.validateSourceContextDependencies(values);
  for(const pin of values){if(this.store.db.prepare('SELECT 1 FROM delegation_source_context_dependencies WHERE work_id=? AND unit_id=? AND kind=? AND source_id=? AND version=? AND fingerprint=?').get(workId,unitId,pin.kind??'description',pin.sourceId,pin.version,pin.fingerprint))continue;
   this.store.db.prepare('INSERT INTO delegation_source_context_dependencies(work_id,unit_id,source_id,version,fingerprint,kind) VALUES(?,?,?,?,?,?)').run(workId,unitId,pin.sourceId,pin.version,pin.fingerprint,pin.kind??'description');}
 }
 recordEvidence(workId:string,ids:readonly string[]){for(const id of new Set(ids)){if(this.store.db.prepare('SELECT 1 FROM delegation_dependencies WHERE work_id=? AND evidence_id=?').get(workId,id))continue;this.store.db.prepare('INSERT INTO delegation_dependencies VALUES(?,?)').run(workId,id);}}
 async tick(){
  if(this.closed)return;
  const ids=this.activeIds();
  for(const id of ids){
   const work=this.get(id);
   if(this.engine.cancellationAliasRevoked(work.id)&&activeWork(this.raw(work.id).status))this.cancel(work.id);
   if(work.status==='stale'||work.status==='cancelled'){
    this.engine.cancel(work.id);
    for(const stepId of this.activeExecutionIds(work.operationId))this.engine.cancel(stepId);
    for(const unit of work.units)if(this.engine.get(unit.stepId)&&activeWork(this.engine.get(unit.stepId)!.state))this.engine.cancel(unit.stepId);
    continue;
   }
   if(work.status==='failed'||work.status==='blocked')this.failUnfinishedChildren(work);
   this.wake(work.id);
  }
  await this.engine.tick();
  this.stopPumpIfIdle();
 }
 /** Stop admitting new work while already accepted work may still drain. */
 quiesce(){this.admitting=false;}
 async close(){this.closed=true;this.admitting=false;if(this.timer){clearInterval(this.timer);this.timer=undefined;}this.notifyAllWorks();await Promise.all(this.unregister.map(unregister=>unregister()));}
}
