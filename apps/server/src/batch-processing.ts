import {asyncMap} from './async-collections.js';
import {withQueryAuthority} from './query-authority.js';
import {lockEvidence} from './pg-evidence.js';
import type {QueryInput} from '@mote/agent';
import type {EvidenceDependencies,QueryResult} from '@mote/shared';
import {DEFAULT_EVENT_LOOP_BUDGET_MS,yieldTurn} from './event-loop-yield.js';
import {BackgroundModelAuthorization,type AutomaticModelPurpose,type ModelConnection} from './background-model-authorization.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {memoryEvidenceFingerprint,type MemoryStore} from './memory.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {TaskRecords,type AssertTaskCurrent,type TaskRecord} from './task-records.js';
import {combineSourceContextDependencies} from './source-context-lineage.js';
import {resolveDependencies} from './conversation-lineage.js';

// This is a server-local adapter for the existing read-only query, not another
// task DTO. The owner supplies the exact originals after applying its scope.
export type BatchQuery=Pick<QueryInput,'question'|'taskContext'|'contextSourceContextDependencies'> & {evidenceIds:string[]};
export type BatchRequest={operationId:string;requestId:string;items:BatchQuery[];reduce?:string};
export const BATCH_CONTEXT_MAX_BYTES=48000;
// A saved review retains the complete original selection and its fingerprints.
// Tens of thousands of grants can fit the paged model catalog and exceed the
// general task payload limit. This budget is for private persisted inputs.
export const BATCH_TASK_INPUT_MAX_BYTES=8_000_000;
export type BatchEvidence={evidenceIds:string[];processingEvidence:Record<string,string>};
type FrozenQuery=BatchQuery & BatchEvidence;
type Plan={items:string[];contextTime:string;reduce?:string};
type StepInput={batchId:string;itemId?:string;index?:number;revision:number};
export type BatchAdmission={kind:'automatic';purpose:AutomaticModelPurpose;roots:readonly string[]}|{kind:'manual';identities:readonly string[];connections:ModelConnection[]}|{kind:'continuation';parentStepId:string};
/** A product owner may project its own record in the existing step lifecycle.
 * These callbacks neither admit work nor create another execution mechanism. */
export type BatchProductProjection={
  /** A product may retain authorized historical context as invalidation lineage.
   * The query's read grants still have to be current in frozen() and pins().
   * A successful check covers those IDs for the same operation in that read snapshot. */
  assertDependencies?(taskId:string,ids:readonly string[]):boolean|Promise<boolean>;
  /** The owning product can freeze a previously authorized read selection at
   * execution time. Every retry and result fence reads the same saved pins. */
  prepareEvidence?(step:ExecutionStep,signal:AbortSignal,assertGrant:()=>Promise<void>):Promise<void>;
  frozenEvidence?(step:ExecutionStep):BatchEvidence|undefined|Promise<BatchEvidence|undefined>;
  valid(step:ExecutionStep):boolean|Promise<boolean>;
  project(step:ExecutionStep):void|Promise<void>;
  commit(step:ExecutionStep,result:QueryResult):void|Promise<void>;
};
const deps=(ids:readonly string[]):EvidenceDependencies=>({version:1,complete:true,ids:[...new Set(ids)].sort()});
const terminal=(state:string)=>['succeeded','cancelled','stale','superseded','skipped'].includes(state);
const itemStep=(id:string,index:number)=>`batch:${id}:item:${index}`;
const reduceStep=(id:string)=>`batch:${id}:reduce`;

/** Small task adapter: one existing executor step per query and at most one
 * reducer. Private inputs and outputs stay in K3; the queue holds only IDs. */
export class BatchProcessing {
  private readonly tasks:TaskRecords;
  private readonly unregister:Array<()=>Promise<void>>=[];
  private unbindStop?:()=>void;
  private closed=false;
  private started=false;
  private initializing?:Promise<void>;
  constructor(private readonly store:Store,private readonly engine:ExecutionEngine,private readonly control:BackgroundModelAuthorization,
    private readonly query:(input:QueryInput)=>Promise<QueryResult>,private readonly assertCurrent:AssertTaskCurrent,
    private readonly assertDisclosure:(ids:readonly string[])=>void|Promise<void>,private readonly assertResultCurrent:(result:QueryResult)=>void|Promise<void>,
    private readonly modelAdmission:()=>ExecutionFailure|undefined,private readonly concurrency:()=>number=()=>1,deferStart=false,
    private readonly evidence:Pick<MemoryStore,'readCurrentEvidence'>={readCurrentEvidence:async ids=>{
      const records=await store.evidence([...new Set(ids)]),current=await store.currentEvidenceIds(ids);
      return records.filter(record=>current.has(record.id));
    }},
    private readonly product?:BatchProductProjection){
    this.tasks=new TaskRecords(store);
    // submit/start join the same initialization and propagate its failure.
    if(!deferStart)void this.start().catch(()=>{});
  }
  start():Promise<void>{
    if(this.closed)return Promise.reject(new StoreError('Batch processing is unavailable',503));
    if(this.initializing)return this.initializing;
    this.started=true;
    for(const kind of ['batch.item','batch.reduce'] as const)this.unregister.push(this.engine.register({
      kind,pool:'batch',concurrency:this.concurrency,policy:EXECUTION_POLICIES.modelCall,
      validate:async step=>await this.valid(step),admit:()=>this.modelAdmission(),
      execute:async (step,signal,grant)=>await this.execute(step,signal,async ()=>await grant.assert()),
      commit:async (step,result)=>await this.commit(step,result as QueryResult),
      project:async step=>await this.project(step),
    }));
    this.unbindStop=this.control.bindBatchStop(async ()=>await this.stopAutomatic());
    // Reconcile persisted steps too: an invalidated admission may never have
    // entered execute(), including across a process restart.
    return this.initializing=this.transaction(async()=>{
      for(const row of await this.store.db.all("SELECT id FROM jobs WHERE kind IN ('batch.item','batch.reduce') AND state IN ('failed','blocked','cancelled','superseded')"))await this.project((await this.engine.get(String(row.id)))!);
    });
  }
  private async transaction<T>(write:()=>Promise<T>):Promise<T>{
    return await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['batch:records']);
      return await write();
    });
  }
  private current(taskId:string):AssertTaskCurrent{return async ids=>{
    if(!await this.product?.assertDependencies?.(taskId,ids))await this.assertCurrent(ids);
  };}
  /** Use only inside a single read transaction. The product's proof covers an
   * item's subset only when it belongs to the same operation. */
  private readAuthority(parent:TaskRecord){
    let checked:ReadonlySet<string>|undefined;
    let verifiedCurrent:ReadonlySet<string>|undefined;
    return {
      parent:async (ids:readonly string[])=>{
        if(await this.product?.assertDependencies?.(parent.id,ids))checked=new Set(ids);
        else{await this.assertCurrent(ids);checked=new Set(ids);verifiedCurrent=checked;}
      },
      item:(item:TaskRecord):AssertTaskCurrent=>async ids=>{
        const scope=checked;
        if(item.operationId!==parent.operationId||!scope||ids.some(id=>!scope.has(id))){
          if(!await this.product?.assertDependencies?.(item.id,ids)){
            await this.assertCurrent(ids);
            verifiedCurrent=verifiedCurrent?new Set([...verifiedCurrent,...ids]):new Set(ids);
          }
        }
      },
      verifiedCurrent:()=>verifiedCurrent,
    };
  }
  private async frozen(input:BatchQuery):Promise<FrozenQuery>{
    if(!input||typeof input.question!=='string'||!input.question.trim()||input.question.length>16000||!Array.isArray(input.evidenceIds)||
       input.evidenceIds.some(id=>typeof id!=='string'||!id)||new Set(input.evidenceIds).size!==input.evidenceIds.length)
      throw new StoreError('Invalid batch query',400);
    const ids=[...input.evidenceIds],records=await this.evidence.readCurrentEvidence(ids);
    if(records.length!==ids.length)throw new StoreError('Batch evidence is unavailable',409);
    await this.assertCurrent(ids);
    let context:string;try{context=JSON.stringify(input.taskContext??null);}catch{throw new StoreError('Invalid batch context',400);}
    if(Buffer.byteLength(context)>BATCH_CONTEXT_MAX_BYTES)throw new StoreError('Batch context exceeds the bounded model input',413);
    const sourceContexts=combineSourceContextDependencies([input.contextSourceContextDependencies]);
    return {question:input.question,evidenceIds:ids,processingEvidence:Object.fromEntries(records.map(record=>[record.id,memoryEvidenceFingerprint(record)])),
      ...(input.taskContext?{taskContext:JSON.parse(context)}:{}),...(sourceContexts.length?{contextSourceContextDependencies:sourceContexts}:{})};
  }
  private async pins(input:FrozenQuery,verifiedCurrent?:ReadonlySet<string>){
    // Check currentness and fingerprints against one fresh canonical batch.
    // Per-ID currentness rereads the shared Material/recording context for every
    // segment, making one admission block HTTP even when the model is disabled.
    const records=await this.evidence.readCurrentEvidence(input.evidenceIds);
    if(records.length!==input.evidenceIds.length||records.some(record=>input.processingEvidence[record.id]!==memoryEvidenceFingerprint(record)))
      throw new StoreError('Batch evidence changed',409);
    if(!verifiedCurrent||input.evidenceIds.some(id=>!verifiedCurrent.has(id)))await this.assertCurrent(input.evidenceIds);
  }
  private async itemInput(step:ExecutionStep,item:TaskRecord,assertCurrent:AssertTaskCurrent):Promise<FrozenQuery>{
    const input=await this.tasks.input<FrozenQuery>(item.id,item.revision,assertCurrent);
    const evidence=await this.product?.frozenEvidence?.(step);
    return evidence?{...input,...evidence}:input;
  }
  private async batch(id:string){const task=await this.tasks.get(id);if(task.kind!=='batch')throw new StoreError('Batch not found',404);return task;}
  private async parent(step:ExecutionStep){
    const input=step.input as StepInput,task=await this.batch(input.batchId);
    // Batch inputs are immutable. State projections and explicit retries move
    // the task revision; withdrawal/cancellation still retire the whole input.
    if(!['waiting','running','blocked','failed'].includes(task.state)||task.revision<input.revision)
      throw new ExecutionFailure('stale','batch_changed');
    return task;
  }
  private async valid(step:ExecutionStep){
    if(this.closed)return false;
    try{return await this.transaction(async()=>{
      const parent=await this.parent(step),input=step.input as StepInput;
      const authority=this.readAuthority(parent);
      await this.tasks.evidenceDependencies(parent.id,parent.revision,authority.parent);
      if(input.itemId){
        const item=await this.tasks.get(input.itemId);if(item.state!=='waiting'&&item.state!=='running')return false;
        await this.pins(await this.itemInput(step,item,authority.item(item)),authority.verifiedCurrent());
      }
      return await this.product?.valid(step)??true;
    });}catch{return false;}
  }
  private async project(step:ExecutionStep){
    const input=step.input as StepInput;
    const update=async (id:string,state:'waiting'|'running'|'blocked'|'failed'|'stale'|'cancelled')=>{
      const task=await this.tasks.get(id);if(!terminal(task.state)&&task.state!==state)await this.tasks.setState(id,task.revision,state);
    };
    if(input.itemId&&step.state!=='succeeded')await update(input.itemId,step.state==='superseded'?'stale':step.state);
    const steps=await this.steps(input.batchId);
    const state=steps.some(value=>value.state==='superseded')?'stale':steps.some(value=>value.state==='cancelled')?'cancelled':
      steps.some(value=>value.state==='failed')?'failed':steps.some(value=>value.state==='blocked')?'blocked':steps.some(value=>value.state==='running')?'running':'waiting';
    await update(input.batchId,state);
    await this.product?.project(step);
  }
  private async execute(step:ExecutionStep,signal:AbortSignal,assertGrant:()=>Promise<void>):Promise<QueryResult>{
    // A queued analysis can share a turn with several Memory jobs. Service
    // HTTP after admission, before revalidating and opening its saved context.
    await yieldTurn();signal.throwIfAborted();
    const started=performance.now(),input=step.input as StepInput;
    if(input.itemId)await this.product?.prepareEvidence?.(step,signal,assertGrant);
    const {parent,plan,itemInput}=await this.transaction(async()=>{
      const parent=await this.parent(step),authority=this.readAuthority(parent);
      const plan=await this.tasks.input<Plan>(parent.id,parent.revision,authority.parent),item=input.itemId?await this.tasks.get(input.itemId):undefined;
      return {parent,plan,itemInput:item&&await this.itemInput(step,item,authority.item(item))};
    });
    let frozen:FrozenQuery,taskContext:QueryInput['taskContext'],sourceContexts:QueryInput['contextSourceContextDependencies'];
    let inputs:QueryResult[]=[];
    if(itemInput){
      frozen=itemInput;
      taskContext=frozen.taskContext;sourceContexts=frozen.contextSourceContextDependencies;
    }else{
      if(plan.reduce===undefined)throw new ExecutionFailure('stale','batch_reduce_missing');
      const values=await asyncMap(plan.items,async id=>{const item=await this.tasks.get(id);if(item.state!=='succeeded')throw new ExecutionFailure('blocked','batch_item_incomplete');
        const frozen=await this.tasks.input<FrozenQuery>(id,item.revision,this.current(id));await this.pins(frozen);
        const result=await this.tasks.result<QueryResult>(id,item.revision,this.current(id));if(!result)throw new ExecutionFailure('blocked','batch_item_incomplete');await this.assertResultCurrent(result);
        return {frozen,result};});
      frozen={question:plan.reduce,evidenceIds:[...new Set(values.flatMap(value=>value.frozen.evidenceIds))],processingEvidence:Object.assign({},...values.map(value=>value.frozen.processingEvidence))};
      inputs=values.map(value=>value.result);sourceContexts=combineSourceContextDependencies(inputs.map(result=>result.sourceContextDependencies));
      const summaries=JSON.stringify(values.map(({result})=>({answer:result.answer,citations:result.citations})));
      if(Buffer.byteLength(summaries)>48000)throw new ExecutionFailure('blocked','batch_reduce_input_too_large');
      taskContext={turns:[],untrustedInterpretations:summaries};
    }
    // Context-only originals remain in the authority fence even when they are
    // unread catalog entries. Exclusion is an authorization wait, before the
    // generic current-input check can classify that same revocation as stale.
    const assert=async ()=>{
      signal.throwIfAborted();await this.assertDisclosure(frozen.evidenceIds);await assertGrant();
      // The current execution grant runs valid(), including the parent's
      // dependencies and the current item's frozen evidence. A reducer's
      // combined selection and prior results are constructed here.
      if(!input.itemId){await this.pins(frozen);for(const result of inputs)await this.assertResultCurrent(result);}
    };
    // A large saved request can spend a full turn validating before the Agent
    // starts. The grant below is checked after servicing pending HTTP and timers.
    if(performance.now()-started>=DEFAULT_EVENT_LOOP_BUDGET_MS)await yieldTurn();
    await assert();
    const result=await withQueryAuthority(assert,async ()=>await this.query({...frozen,executionLane:'background',...(frozen.evidenceIds.length?{}:{hostRetrieval:'none' as const}),
      contextTime:plan.contextTime,contextEvidenceDependencies:deps(frozen.evidenceIds),...(sourceContexts?.length?{contextSourceContextDependencies:sourceContexts}:{}),assertContextAuthority:()=>signal.throwIfAborted(),signal,...(taskContext?{taskContext}:{}),
      traceContext:{operationId:step.operationId,jobId:parent.id,batchId:step.id,...(input.index===undefined?{}:{batchIndex:input.index}),attempt:step.attempts}}));
    await yieldTurn();
    await assert();
    const allowed=new Set(frozen.evidenceIds);
    const lineage=new Set((await resolveDependencies(this.store,deps(frozen.evidenceIds)))!.ids);
    if(result.evidenceDependencies?.complete!==true||result.evidenceDependencies.ids.some(id=>!lineage.has(id))||result.citations.some(citation=>!allowed.has(citation.id)))
      throw new ExecutionFailure('stale','batch_evidence_outside_scope');
    return result;
  }
  private async commit(step:ExecutionStep,result:QueryResult){
    const input=step.input as StepInput,parent=await this.parent(step),authority=this.readAuthority(parent);
    const plan=await this.tasks.input<Plan>(parent.id,parent.revision,authority.parent);
    await this.assertResultCurrent(result);const dependencies=deps(result.evidenceDependencies!.ids);
    if(input.itemId){
      const item=await this.tasks.get(input.itemId),frozen=await this.itemInput(step,item,authority.item(item));await this.pins(frozen);await this.assertDisclosure(frozen.evidenceIds);
      await this.tasks.saveResult(item.id,item.revision,result,dependencies,this.current(item.id));
      if(plan.reduce===undefined)await this.tasks.saveResult(parent.id,parent.revision,result,dependencies,this.current(parent.id));
    }else{
      for(const id of plan.items){const item=await this.tasks.get(id),frozen=await this.tasks.input<FrozenQuery>(id,item.revision,this.current(id));await this.pins(frozen);await this.assertDisclosure(frozen.evidenceIds);
        const itemResult=await this.tasks.result<QueryResult>(id,item.revision,this.current(id));if(!itemResult)throw new ExecutionFailure('stale','batch_item_incomplete');await this.assertResultCurrent(itemResult);}
      await this.tasks.saveResult(parent.id,parent.revision,result,dependencies,this.current(parent.id));
    }
    if(!input.itemId||plan.reduce===undefined)await this.product?.commit(step,result);
  }
  /** The whole admission, K3 records and step authority either commit together
   * or roll back. Replaying a request never mints another automatic trigger. */
  async submit(request:BatchRequest,admission:BatchAdmission){
    if(this.closed||!this.started)throw new StoreError('Batch processing is unavailable',503);
    await this.initializing;
    if(!request.items.length||request.items.length>1000||admission.kind==='automatic'&&request.items.some(item=>!item.evidenceIds.length)||request.items.length>1&&request.reduce===undefined||
      request.reduce!==undefined&&(typeof request.reduce!=='string'||!request.reduce.trim()||request.reduce.length>8000))throw new StoreError('Invalid batch',400);
    const batch=await this.transaction(async()=>{
      const items=await asyncMap(request.items,async (input,index)=>{
        const frozen=await this.frozen(input);
        return await this.tasks.create({operationId:request.operationId,kind:'batch.item',requestId:'batch-item:'+sha256(JSON.stringify([request.requestId,index])),input:frozen,evidenceDependencies:deps(frozen.evidenceIds)},this.assertCurrent,{maxInputBytes:BATCH_TASK_INPUT_MAX_BYTES});
      });
      const allIds=[...new Set(request.items.flatMap(item=>item.evidenceIds))];
      const parent=await this.tasks.create({operationId:request.operationId,kind:'batch',requestId:'batch:'+sha256(request.requestId),
        input:{items:items.map(item=>item.id),contextTime:items[0].createdAt,...(request.reduce===undefined?{}:{reduce:request.reduce})} satisfies Plan,evidenceDependencies:deps(allIds)},this.assertCurrent);
      if(await this.engine.get(itemStep(parent.id,0)))return parent;
      const prior=admission.kind==='continuation'?await this.engine.get(admission.parentStepId):undefined;
      const automatic=admission.kind==='automatic'?true:admission.kind==='manual'?false:Boolean(prior?.input.automatic);
      const enqueue=async ()=>{
        for(const [index,item] of items.entries())await this.engine.enqueue(request.operationId,'batch.item',{batchId:parent.id,itemId:item.id,index,revision:parent.revision,automatic},{id:itemStep(parent.id,index)});
        if(request.reduce!==undefined)await this.engine.enqueue(request.operationId,'batch.reduce',{batchId:parent.id,revision:parent.revision,automatic},{id:reduceStep(parent.id),dependencies:items.map((_,index)=>itemStep(parent.id,index))});
      };
      if(admission.kind==='automatic')await this.control.automaticCommand('batch:'+parent.id,admission.roots,admission.purpose,enqueue);
      else if(admission.kind==='manual')await this.control.manualCommand('batch:'+parent.id,admission.identities,admission.connections,enqueue);
      else{
        if(!prior||prior.kind!=='batch.item'||prior.operationId!==request.operationId||!await this.control.stepAuthority(prior.id))throw new StoreError('Batch continuation authority is unavailable',409);
        await this.control.commitStep(prior,async ()=>{await enqueue();for(const [index] of items.entries())await this.control.inheritStep(prior.id,itemStep(parent.id,index));if(request.reduce!==undefined)await this.control.inheritStep(prior.id,reduceStep(parent.id));});
      }
      return parent;
    });
    this.engine.localEffect(()=>queueMicrotask(()=>{if(!this.closed)void this.engine.tick().catch(()=>{});}));
    return batch;
  }
  async progress(id:string){
    const parent=await this.batch(id),steps=await this.steps(id),items=steps.filter(step=>step.kind==='batch.item');
    return {task:parent,completed:items.filter(step=>step.state==='succeeded').length,total:items.length,items,reduce:steps.find(step=>step.kind==='batch.reduce')};
  }
  async state(id:string){return (await this.batch(id)).state;}
  private async steps(id:string){return await asyncMap((await this.store.db.all("SELECT id FROM jobs WHERE kind IN ('batch.item','batch.reduce') AND (input->>'batchId')=$1 ORDER BY queue_seq",[id])),async row=>(await this.engine.get(String(row.id)))!);}
  async result(id:string){const task=await this.batch(id),result=await this.tasks.result<QueryResult>(id,task.revision,this.current(id));if(result)await this.assertResultCurrent(result);return result;}
  async cancel(id:string){
    // A caller-owned transaction cannot safely abort local work before it
    // commits. The stop command uses the private transactional path below.
    if(this.store.db.inTransaction)throw new StoreError('Batch cancellation requires its own transaction',409);
    await this.cancelBatch(id,true);
  }
  /** A product owner has already installed its replacement in this write.
   * Abort only committed retired steps; a failed surrounding write must leave
   * the original local work alive as well as retaining its durable records. */
  async supersede(id:string){
    if(!this.store.db.inTransaction)throw new StoreError('Batch replacement requires its owner transaction',409);
    const steps=await this.steps(id);await this.cancelBatch(id,false);
    this.engine.localEffect(()=>{if(!this.closed)for(const step of steps)this.engine.abortLocal(step.id);});
  }
  private async cancelBatch(id:string,abortLocal:boolean){
    const steps=await this.steps(id);
    await this.transaction(async()=>{
      const parent=await this.batch(id);if(terminal(parent.state))return;
      await this.tasks.setState(id,parent.revision,'cancelled');
      for(const step of steps){await this.engine.cancel(step.id,false);const itemId=(step.input as StepInput).itemId;if(itemId){const item=await this.tasks.get(itemId);if(!terminal(item.state))await this.tasks.setState(item.id,item.revision,'cancelled');}}
    });
    if(abortLocal)for(const step of steps)this.engine.abortLocal(step.id);
  }
  private async stopAutomatic(){
    const rows=await this.store.db.all(`SELECT DISTINCT (input->>'batchId') AS id FROM jobs
      WHERE kind IN ('batch.item','batch.reduce') AND state NOT IN ('succeeded','cancelled','superseded') AND input->'automatic'='true'::jsonb`);
    for(const row of rows)await this.cancelBatch(String(row.id),false);
  }
  async retry(id:string){
    const task=await this.batch(id);if(terminal(task.state))throw new StoreError('Batch is already finished',409);
    for(const step of await this.steps(id))if(step.state==='failed'||step.state==='blocked')await this.engine.retry(step.id,true);
    this.engine.localEffect(()=>queueMicrotask(()=>{if(!this.closed)void this.engine.tick().catch(()=>{});}));
  }
  async close(){if(this.closed)return;this.closed=true;await this.initializing?.catch(()=>{});this.unbindStop?.();await Promise.all(this.unregister.map(async dispose=>await dispose()));}
}
