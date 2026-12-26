import {writeConversation} from './conversations.js';
import {lockEvidence} from './pg-evidence.js';
import {asyncMap} from './async-collections.js';
import {createHash,randomUUID} from 'node:crypto';
import {AgentTimeoutError,type AgentAnswer,type AgentProgress,type QueryInput} from '@mote/agent';
import {executionEnvelope,ProviderFailure,sanitizeFailureDiagnostics,type QueryResult,type SourceContextDeclaration} from '@mote/shared';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {safeError} from './diagnostics.js';
import {moteText,requestLocale} from './i18n.js';
import type {QueryRun} from './query-run-types.js';
import type {RunDeadline} from './run-execution.js';
import {ExecutionFailure} from './execution-engine.js';
import {withExecutionCancellation} from './execution-cancellation.js';
import {combineSourceContextDependencies} from './source-context-lineage.js';
import {publishQueryChange} from './operation-projection.js';

type Receipt={conversationId:string;turnId:string};
type SavedInput=QueryInput&{hostRequest:unknown;executionTimeoutMs?:number;configurationFingerprint?:string;historyBeforeSeq?:number;steeringPreparedFor?:string[];continuationPrepared?:boolean;prepared?:QueryInput;queryCapabilitySnapshot?:QueryInput['contextCapabilitySnapshot']};

const capacityWaiting=(error:unknown)=>error instanceof ExecutionFailure&&error.category==='waiting'||error instanceof ProviderFailure&&(error.details.admissionWaiting===true||error.details.category==='transient'&&error.details.code==='rate_limited');
const waitingCode=(error:unknown)=>error instanceof ProviderFailure?error.details.code:error instanceof ExecutionFailure?error.code:'waiting';
const waitingDelayMs=(error:unknown)=>error instanceof ProviderFailure?error.details.retryAfterMs:error instanceof ExecutionFailure?error.retryAfterMs:undefined;

function abortableDelay(ms:number,signal:AbortSignal):Promise<void>{
  if(signal.aborted)return Promise.reject(signal.reason);
  return new Promise<void>((resolve,reject)=>{
    const onAbort=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(()=>{signal.removeEventListener('abort',onAbort);resolve();},Math.max(1,ms));
    timer.unref();
    signal.addEventListener('abort',onAbort,{once:true});
  });
}

export type QueryWork={
  id:string;
  operationId:string;
  goal:string;
  status:'waiting'|'running'|'succeeded'|'failed'|'cancelled'|'stale'|'blocked';
  createdAt:string;
  updatedAt:string;
  error?:string;
  scope:{contextTime?:string;after?:string;before?:string;deviceId?:string;timeZone?:string;evidenceIds?:string[];anchorEvidenceIds?:string[]};
};

type MaybePromise<T>=T|Promise<T>;
export type QueryRunCallbacks={
  contextTime?:()=>string;
  initialReceipt?:(id:string)=>MaybePromise<Receipt|undefined>;
  requestIdentity?:(id:string,input:unknown)=>unknown|undefined;
  resolveInput?:(input:unknown)=>unknown;
  prepare:(body:unknown,work:QueryWork,signal:AbortSignal,onProgress:QueryInput['onProgress'])=>Promise<QueryInput>;
  query:(input:QueryInput)=>Promise<QueryResult>;
  commit:(body:unknown,result:QueryResult,work:QueryWork,rememberCurrentMessage?:true)=>MaybePromise<Receipt>;
  failure?:(body:unknown,error:unknown,work:QueryWork)=>MaybePromise<Receipt>;
  operationUsage?:(operationId:string,createdAt:string,finishedAt:string)=>MaybePromise<import('./usage.js').OperationUsage>;
  assertModelWork?:(work:QueryWork)=>MaybePromise<void>;
  validateSourceContextDependencies?:(pins:SourceContextDeclaration[])=>MaybePromise<void>;
};

export type QueryRunOptions={
  interactiveConcurrency?:()=>number;
};

export type QueryRunStreamEvent=
  | {readonly type:'snapshot';readonly status:QueryRun['status'];readonly text:string;readonly events:QueryRun['events']}
  | {readonly type:'progress';readonly event:QueryRun['events'][number]}
  | {readonly type:'delta';readonly delta:string}
  | {readonly type:'reset'}
  | {readonly type:'done';readonly run:QueryRun};

type LiveRun={
  id:string;
  workId:string;
  operationId:string;
  token:string;
  controller:AbortController;
  payload:SavedInput;
  work:QueryWork;
  evidenceIds:Set<string>;
  sourceContextDependencies:SourceContextDeclaration[];
  streamText:string;
  attempts:number;
  waitingCode?:string;
  availableAt?:number;
  cancelled:boolean;
  invalidatedError?:string;
  task:Promise<void>;
  progress:Promise<void>;
};

const MAX_RETAINED_PAYLOADS=128;
const MAX_STREAM_TEXT_CHARS=1_000_000;

/** Direct in-process interactive query runner backed only by `query_runs` and AbortController. */
export class QueryRuns {
  private active=new Map<string,LiveRun>();
  private payloads=new Map<string,SavedInput>();
  private results=new Map<string,QueryResult&Receipt>();
  private errors=new Map<string,unknown>();
  private foreground=new Set<string>();
  private waiters=new Map<string,Set<()=>void>>();
  private subscribers=new Map<string,Set<(event:QueryRunStreamEvent)=>void>>();
  private runningSlots=0;
  private slotQueue:Array<{signal:AbortSignal;resolve:()=>void;reject:(error:unknown)=>void}>=[];
  private stopped=false;
  private interrupted=false;
  private unsubscribeInvalidation?:()=>void;

  constructor(private store:Store,private callbacks:QueryRunCallbacks,private options:QueryRunOptions={}){
  }

  async initialize(){
    await this.store.db.transaction(async()=>{
      const now=new Date().toISOString();
      const rows=await this.store.db.all<{id:string;json:QueryRun}>("SELECT id,json FROM query_runs WHERE json->>'status'='running' FOR UPDATE");
      for(const row of rows){
        if(this.active.has(row.id))continue;
        const run=row.json;
        // Conversation-backed turns retain their durable input in conversation_turns
        // and are resumed by ConversationQueue on startup.
        if(run.turnId)continue;
        run.status='failed';
        run.updatedAt=now;
        run.error={code:'interrupted',message:moteText('中央重启中断了此次回答。')};
        run.execution=executionEnvelope({status:'failed',attempts:run.execution?.attempts??0,errorCode:'interrupted',updatedAt:now});
        await this.save(run);
      }
    });
    this.unsubscribeInvalidation??=this.store.onEvidenceInvalidated((evidenceIds,deleted)=>this.handleEvidenceInvalidated(evidenceIds,deleted));
  }

  private handleEvidenceInvalidated(evidenceIds:readonly string[]|undefined,deleted:boolean|'retired'|undefined){
    const destructive=deleted===true||evidenceIds===undefined;
    const removed=evidenceIds?new Set(evidenceIds):undefined;
    for(const live of this.active.values()){
      if(live.cancelled||live.invalidatedError)continue;
      if(removed&&![...live.evidenceIds].some(id=>removed.has(id)))continue;
      if(!destructive&&!removed)continue;
      live.invalidatedError='evidence_deleted';
      live.work.status='stale';
      live.work.error='evidence_deleted';
      live.work.updatedAt=new Date().toISOString();
      const error=Object.assign(new StoreError('Evidence used by this answer is no longer available',409),{code:'context_evidence_restricted',reason:'ask_evidence_changed'});
      live.controller.abort(error);
    }
    if(destructive){
      for(const [workId] of this.payloads){
        const id=workId.startsWith('query:')?workId.slice(6):workId;
        if(!this.active.has(id))this.payloads.delete(workId);
      }
    }
  }

  private async exists(id:string){return Boolean(await this.store.db.get('SELECT 1 FROM query_runs WHERE id=$1',[id]));}
  private async raw(id:string,forUpdate=false):Promise<QueryRun>{
    const row=await this.store.db.get<{json:QueryRun}>('SELECT json FROM query_runs WHERE id=$1'+(forUpdate?' FOR UPDATE':''),[id]);
    if(!row)throw new StoreError('Query run not found',404);
    return row.json;
  }
  private async save(run:QueryRun){
    await this.store.db.run('UPDATE query_runs SET json=$1::jsonb WHERE id=$2',[JSON.stringify(run),run.id]);
    if(run.status!=='running')await publishQueryChange(this.store,run.id);
  }
  private rawId(workOrRunId:string){return workOrRunId.startsWith('query:')?workOrRunId.slice(6):workOrRunId;}

  payload<T=SavedInput>(workId:string):T{
    const id=this.rawId(workId),live=this.active.get(id);
    const saved=live?.payload??this.payloads.get('query:'+id);
    if(!saved)throw new StoreError('Query payload is unavailable',409);
    return saved as unknown as T;
  }

  hasPayload(workId:string):boolean{
    const id=this.rawId(workId);
    return this.active.has(id)||this.payloads.has('query:'+id);
  }

  savePayload(workId:string,value:unknown){
    const id=this.rawId(workId),key='query:'+id,next=value as SavedInput;
    const live=this.active.get(id);
    if(live)live.payload=next;
    this.payloads.delete(key);
    this.payloads.set(key,next);
    while(this.payloads.size>MAX_RETAINED_PAYLOADS){
      const oldest=this.payloads.keys().next().value;
      if(!oldest)break;
      this.payloads.delete(oldest);
    }
  }

  isActive(workOrRunId:string):boolean{
    return this.active.has(this.rawId(workOrRunId));
  }

  currentToken(workOrRunId:string):string|undefined{
    const live=this.active.get(this.rawId(workOrRunId));
    return live&&!live.cancelled&&!live.invalidatedError?live.token:undefined;
  }

  async isCurrentRun(workOrRunId:string,token:string):Promise<boolean>{
    const live=this.active.get(this.rawId(workOrRunId));
    return Boolean(live&&live.token===token&&!live.cancelled&&!live.invalidatedError&&!live.controller.signal.aborted
      &&await this.store.db.get("SELECT 1 FROM query_runs WHERE id=$1 AND json->>'status'='running'",[live.id]));
  }

  async getWork(workOrRunId:string):Promise<QueryWork>{
    const id=this.rawId(workOrRunId),live=this.active.get(id);
    if(live)return live.work;
    const run=await this.raw(id);
    return {
      id:'query:'+id,operationId:run.operationId??'query:'+id,goal:'',
      status:run.status==='completed'?'succeeded':run.status==='cancelled'?'cancelled':run.status==='running'?'running':'failed',
      createdAt:run.createdAt,updatedAt:run.updatedAt,
      ...(run.error?.code?{error:run.error.code}:{}),
      scope:{},
    };
  }

  /** The queue needs only durable admission and settlement, without progress
   * projections or a wait for unrelated usage callbacks. */
  async status(id:string){
    return (await this.store.db.get<{status:QueryRun['status']}>("SELECT json->>'status' AS status FROM query_runs WHERE id=$1",[id]))?.status;
  }

  async messageReceipt(workId:string){
    return this.store.db.get<{turnId:string;requestHash:string}>(`SELECT request_hash AS "requestHash",json->>'turnId' AS "turnId"
      FROM query_runs WHERE id=$1 AND json->>'turnId' IS NOT NULL`,[this.rawId(workId)]);
  }

  async commitPreparation<T>(workId:string,token:string,signal:AbortSignal,write:()=>Promise<T>,publish?:()=>void){
    const check=async()=>{
      signal.throwIfAborted();
      if(!token||!await this.isCurrentRun(workId,token)||this.currentToken(workId)!==token)
        throw new StoreError('Query preparation grant expired',409);
    };
    return this.store.db.transaction(async tx=>{
      await check();
      const result=await write();
      await check();
      if(publish)tx.afterCommit(()=>{if(!signal.aborted&&this.currentToken(workId)===token)publish();});
      return result;
    });
  }

  recordEvidence(workOrRunId:string,ids:readonly string[]){
    const live=this.active.get(this.rawId(workOrRunId));
    if(!live)return;
    for(const id of ids)if(id)live.evidenceIds.add(id);
  }

  recordSourceContextDependencies(workOrRunId:string,pins:readonly SourceContextDeclaration[]){
    const live=this.active.get(this.rawId(workOrRunId));
    if(!live||!pins.length)return;
    const next=combineSourceContextDependencies([live.sourceContextDependencies,pins]);
    this.enqueue(live,async()=>{await this.callbacks.validateSourceContextDependencies?.(next);});
    live.sourceContextDependencies=next;
  }

  async sourceContextDependencies(workOrRunId:string):Promise<SourceContextDeclaration[]>{
    const id=this.rawId(workOrRunId),live=this.active.get(id);
    if(live)return live.sourceContextDependencies;
    return await this.exists(id)?(await this.raw(id)).sourceContextDependencies??[]:[];
  }

  private maxConcurrency(){return Math.max(1,this.options.interactiveConcurrency?.()??4);}

  private acquireSlot(signal:AbortSignal):Promise<void>{
    if(signal.aborted)return Promise.reject(signal.reason);
    if(this.runningSlots<this.maxConcurrency()){this.runningSlots++;return Promise.resolve();}
    return new Promise<void>((resolve,reject)=>{
      const entry={signal,resolve:()=>{signal.removeEventListener('abort',onAbort);resolve();},reject:(error:unknown)=>{signal.removeEventListener('abort',onAbort);reject(error);}};
      const onAbort=()=>{
        const index=this.slotQueue.indexOf(entry);
        if(index>=0)this.slotQueue.splice(index,1);
        reject(signal.reason);
      };
      signal.addEventListener('abort',onAbort,{once:true});
      this.slotQueue.push(entry);
    });
  }

  private releaseSlot(){
    this.runningSlots=Math.max(0,this.runningSlots-1);
    while(this.runningSlots<this.maxConcurrency()&&this.slotQueue.length){
      const next=this.slotQueue.shift()!;
      if(next.signal.aborted)continue;
      this.runningSlots++;
      next.resolve();
      return;
    }
  }

  private emitStream(id:string,event:QueryRunStreamEvent){
    const listeners=this.subscribers.get(id);
    if(!listeners?.size)return;
    for(const listener of [...listeners]){
      try{listener(event);}catch{/* Subscriber errors never break runs. */}
    }
    if(event.type==='done')this.subscribers.delete(id);
  }

  private emitTextDelta(id:string,delta:string){
    const live=this.active.get(id);
    if(!live||live.cancelled||!delta)return;
    if(live.streamText.length<MAX_STREAM_TEXT_CHARS){
      live.streamText+=delta.slice(0,MAX_STREAM_TEXT_CHARS-live.streamText.length);
    }
    this.emitStream(id,{type:'delta',delta});
  }

  private emitTextReset(id:string){
    const live=this.active.get(id);
    if(!live||live.cancelled)return;
    live.streamText='';
    this.emitStream(id,{type:'reset'});
  }

  async subscribe(id:string,listener:(event:QueryRunStreamEvent)=>void):Promise<()=>void>{
    const current=await this.get(id);
    if(current.status!=='running'){
      try{listener({type:'done',run:current});}catch{/* ignore */}
      return()=>{};
    }
    let listeners=this.subscribers.get(id);
    if(!listeners){listeners=new Set();this.subscribers.set(id,listeners);}
    listeners.add(listener);
    const live=this.active.get(id);
    try{listener({type:'snapshot',status:current.status,text:live?.streamText??'',events:current.events});}catch{/* ignore */}
    return()=>{
      const group=this.subscribers.get(id);
      if(!group)return;
      group.delete(listener);
      if(!group.size)this.subscribers.delete(id);
    };
  }

  // The agent reports progress synchronously. Serialize its writes and join
  // the queue before settlement, including any source validation failures.
  private enqueue(live:LiveRun,write:()=>Promise<void>){
    live.progress=live.progress.then(write);
    void live.progress.catch(error=>live.controller.abort(error));
  }

  private observe(id:string,event:AgentProgress){
    const live=this.active.get(id);
    if(!live||live.controller.signal.aborted)return;
    const next:AgentProgress&{at:string}={stage:event.stage,at:new Date().toISOString(),...(event.tool?{tool:event.tool.slice(0,80)}:{}),...(event.phase?{phase:event.phase}:{}),...(Number.isSafeInteger(event.step)?{step:event.step}:{}),...(Number.isSafeInteger(event.count)?{count:event.count}:{})};
    this.enqueue(live,()=>this.store.db.transaction(async tx=>{
      if(live.controller.signal.aborted||!await this.exists(id))return;
      const run=await this.raw(id,true);
      if(run.status!=='running'||run.evidenceRevision!==await this.store.deletionRevision())return;
      run.events.push(next);run.events=run.events.slice(-120);run.updatedAt=next.at;
      await this.save(run);
      tx.afterCommit(()=>this.emitStream(id,{type:'progress',event:next}));
    }));
  }

  private async notify(id:string){
    try{
      if(this.subscribers.has(id)&&await this.exists(id)){
        const run=await this.get(id);
        if(run.status!=='running')this.emitStream(id,{type:'done',run});
      }
    }finally{this.wake(id);}
  }
  private wake(id:string){
    const listeners=this.waiters.get(id);
    if(!listeners)return;
    this.waiters.delete(id);
    for(const resolve of listeners)resolve();
  }

  async get(id:string):Promise<QueryRun>{
    const run=await this.raw(id);
    const live=this.active.get(id);
    if(live&&run.status==='running'&&!live.cancelled){
      if(live.sourceContextDependencies.length)run.sourceContextDependencies=live.sourceContextDependencies;
      if(this.callbacks.operationUsage)run.operationUsage=await this.callbacks.operationUsage(live.operationId,run.createdAt,new Date().toISOString());
      const waiting=Boolean(live.waitingCode&&live.availableAt&&live.availableAt>Date.now());
      const executionStatus=waiting?'retry_wait':live.work.status==='waiting'?'queued':'running';
      run.execution=executionEnvelope({status:executionStatus,attempts:live.attempts,errorCode:waiting?live.waitingCode:undefined,availableAt:waiting?live.availableAt:undefined,updatedAt:run.updatedAt});
      return run;
    }
    return run;
  }

  async list(){
    const rows=await this.store.db.all<{id:string}>("SELECT id FROM query_runs ORDER BY json->>'createdAt' DESC,id DESC LIMIT 100");
    return asyncMap(rows,row=>this.get(row.id));
  }

  start(id:string,input:unknown,deadline:RunDeadline={}){
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['query:admission']);
      return this.admit(id,input,deadline);
    });
  }
  private async admit(id:string,input:unknown,deadline:RunDeadline){
    if(this.stopped)throw new StoreError('Feature is closed',503);
    if(typeof (input as {question?:unknown})?.question!=='string')throw new StoreError('Query requires a question',400);
    const identity=await this.callbacks.requestIdentity?.(id,input);
    const requestHash=createHash('sha256').update(JSON.stringify(identity??input)).digest('hex');
    const existing=await this.store.db.get<{request_hash:string;json:QueryRun}>('SELECT request_hash,json FROM query_runs WHERE id=$1 FOR UPDATE',[id]);
    let resuming=false,savedRun:QueryRun|undefined;
    if(existing){
      if(existing.request_hash!==requestHash)throw new StoreError('Run ID belongs to a different request',409);
      if(identity&&this.hasPayload('query:'+id)){
        const saved=this.payload<SavedInput>('query:'+id),resolved=await this.callbacks.resolveInput?.(input)??input;
        if(JSON.stringify(saved.hostRequest)!==JSON.stringify(resolved))throw new StoreError('Run ID belongs to a different request',409);
      }
      savedRun=existing.json;
      if(savedRun.status==='running'&&savedRun.turnId&&!this.active.has(id)){
        resuming=true;
      }else{
        return this.get(id);
      }
    }
    input=await this.callbacks.resolveInput?.(input)??input;
    const request=input as {anchorEvidenceIds?:string[]|null;evidenceIds?:string[]|null;question:string;conversationId?:string;after?:string;before?:string;deviceId?:string;timeZone?:string;modelProfileId?:string;modelOverride?:string};
    if(!resuming&&request.conversationId&&!identity&&await this.store.db.get("SELECT 1 FROM query_runs WHERE json->>'conversationId'=$1 AND json->>'status'='running'",[request.conversationId]))throw new StoreError('An answer is already running in this conversation',409);
    const at=resuming&&savedRun?savedRun.createdAt:new Date().toISOString(),contextTime=resuming&&savedRun?((savedRun as QueryRun&{contextTime?:string}).contextTime??savedRun.createdAt):(this.callbacks.contextTime?.()??at);
    const saved:SavedInput={question:request.question,hostRequest:structuredClone(input),language:requestLocale.getStore()??'zh-CN',...(deadline.timeoutMs!==undefined&&deadline.timeoutMs!==null?{executionTimeoutMs:Math.max(1,deadline.timeoutMs)}:{})};
    const work:QueryWork={
      id:'query:'+id,operationId:'query:'+id,goal:request.question,status:'waiting',createdAt:at,updatedAt:at,
      scope:{...(request.anchorEvidenceIds?{anchorEvidenceIds:request.anchorEvidenceIds}:{}),...(request.evidenceIds?{evidenceIds:request.evidenceIds}:{}),...(request.after?{after:request.after}:{}),...(request.before?{before:request.before}:{}),...(request.deviceId?{deviceId:request.deviceId}:{}),...(request.timeZone?{timeZone:request.timeZone}:{}),contextTime},
    };
    if(!resuming){
      const run:QueryRun&{contextTime?:string}={id,operationId:'query:'+id,status:'running',createdAt:at,updatedAt:at,contextTime,events:[],evidenceRevision:await this.store.deletionRevision(),...(request.conversationId?{conversationId:request.conversationId}:{}),...await this.callbacks.initialReceipt?.(id)};
      await this.store.db.run('INSERT INTO query_runs(id,request_hash,json) VALUES($1,$2,$3::jsonb)',[id,requestHash,JSON.stringify(run)]);
      await publishQueryChange(this.store,id);
    }
    const controller=new AbortController();
    const live:LiveRun={
      id,workId:'query:'+id,operationId:'query:'+id,token:randomUUID(),controller,payload:saved,work,
      evidenceIds:new Set([...(request.evidenceIds??[]),...(request.anchorEvidenceIds??[])]),
      sourceContextDependencies:[],streamText:'',attempts:0,cancelled:false,progress:Promise.resolve(),task:Promise.resolve(),
    };
    this.store.db.afterCommit(()=>{
      this.active.set(id,live);
      this.savePayload(live.workId,saved);
      live.task=this.executeRun(live);
      void live.task.catch(error=>{if(this.foreground.has(id))this.errors.set(id,error);this.wake(id);});
    });
    return this.get(id);
  }

  private async executeRun(live:LiveRun){
    const {id}=live;
    let slotHeld=false;
    let timeoutTimer:ReturnType<typeof setTimeout>|undefined;
    let timedOut=false;
    const timeoutMs=live.payload.executionTimeoutMs;
    const deadlineController=new AbortController();
    const onCancel=()=>deadlineController.abort(live.controller.signal.reason);
    if(live.controller.signal.aborted)deadlineController.abort(live.controller.signal.reason);
    else live.controller.signal.addEventListener('abort',onCancel,{once:true});
    const signal=deadlineController.signal;

    try{
      await this.acquireSlot(signal);
      slotHeld=true;
      if(timeoutMs!==undefined){
        timeoutTimer=setTimeout(()=>{timedOut=true;deadlineController.abort(new AgentTimeoutError());},timeoutMs);
        timeoutTimer.unref();
      }
      if(!await this.exists(id)||live.cancelled)return;
      live.work.status='running';live.work.updatedAt=new Date().toISOString();
      for(;;){
        signal.throwIfAborted();
        if(!await this.exists(id)||live.cancelled)return;
        live.attempts++;
        live.waitingCode=undefined;live.availableAt=undefined;
        try{
          const prepared=await withExecutionCancellation(signal,()=>this.callbacks.prepare(live.payload.hostRequest,live.work,signal,event=>this.observe(id,event)));
          if(prepared.contextEvidenceDependencies?.ids?.length)this.recordEvidence(live.workId,prepared.contextEvidenceDependencies.ids);
          signal.throwIfAborted();
          const result=await withExecutionCancellation(signal,()=>this.callbacks.query({
            ...prepared,signal,
            onProgress:event=>this.observe(id,event),
            onTextDelta:delta=>{this.emitTextDelta(id,delta);prepared.onTextDelta?.(delta);},
            onTextReset:()=>{this.emitTextReset(id);prepared.onTextReset?.();},
            onEvidence:records=>{this.recordEvidence(live.workId,records.map(record=>record.id));prepared.onEvidence?.(records);},
            onSourceContextDependencies:pins=>{this.recordSourceContextDependencies(live.workId,pins);prepared.onSourceContextDependencies?.(pins);},
          }));
          signal.throwIfAborted();
          if(live.cancelled||!await this.exists(id))return;
          if(live.invalidatedError)throw live.controller.signal.reason??Object.assign(new StoreError('Evidence used by this answer is no longer available',409),{code:'context_evidence_restricted',reason:'ask_evidence_changed'});
          await live.progress;
          signal.throwIfAborted();
          await this.commitSuccess(live,result,signal);
          return;
        }catch(error){
          if(signal.aborted||live.cancelled||live.invalidatedError||this.interrupted||!await this.exists(id))throw error;
          if(capacityWaiting(error)){
            if(error instanceof ExecutionFailure||error instanceof ProviderFailure&&
              (error.details.executionStarted===false||error.details.admissionWaiting))live.attempts--;
            const delay=Math.max(50,waitingDelayMs(error)??250);
            live.waitingCode=waitingCode(error);
            live.availableAt=Date.now()+delay;
            live.work.status='waiting';
            live.work.updatedAt=new Date().toISOString();
            // Release slot while waiting for rate limit or sibling turn settlement.
            this.releaseSlot();slotHeld=false;
            try{await abortableDelay(delay,signal);}
            finally{/* reacquire below if not aborted */}
            await this.acquireSlot(signal);slotHeld=true;
            live.work.status='running';live.work.updatedAt=new Date().toISOString();
            continue;
          }
          throw error;
        }
      }
    }catch(error){
      try{await live.progress;}catch(progressError){error=progressError;}
      if(!await this.exists(id))return;
      if(live.cancelled){
        await this.store.db.transaction(async()=>this.markCancelled(live));
        return;
      }
      if(this.interrupted){
        await this.store.db.transaction(async()=>this.markInterrupted(live));
        return;
      }
      const isTimeout=timedOut||error instanceof AgentTimeoutError||(error instanceof DOMException&&error.name==='TimeoutError');
      await this.commitFailure(live,isTimeout?new AgentTimeoutError():error,isTimeout);
    }finally{
      if(timeoutTimer!==undefined)clearTimeout(timeoutTimer);
      live.controller.signal.removeEventListener('abort',onCancel);
      if(slotHeld)this.releaseSlot();
      await this.notify(id).finally(()=>this.active.delete(id));
    }
  }

  private commitSuccess(live:LiveRun,answer:QueryResult,signal:AbortSignal){
    const {id}=live;
    return writeConversation(this.store,async tx=>{
      if(live.cancelled||live.invalidatedError||!await this.exists(id))throw new StoreError('Query run is no longer active',409);
      await this.callbacks.assertModelWork?.(live.work);
      const run=await this.raw(id,true);
      if(run.status!=='running')throw new StoreError('Query run already settled',409);
      const {rememberCurrentMessage,...result}=answer as QueryResult&Pick<AgentAnswer,'rememberCurrentMessage'>;
      const receipt=await this.callbacks.commit(live.payload.hostRequest,result,live.work,rememberCurrentMessage);
      const now=new Date().toISOString();
      const sourcePins=result.sourceContextDependencies??(live.sourceContextDependencies.length?live.sourceContextDependencies:undefined);
      const operationUsage=await this.callbacks.operationUsage?.(live.operationId,run.createdAt,now);
      Object.assign(run,receipt,{
        status:'completed',updatedAt:now,
        ...(result.evidenceDependencies?{evidenceDependencies:result.evidenceDependencies}:{}),
        ...(sourcePins?{sourceContextDependencies:sourcePins}:{}),
        ...(operationUsage?{operationUsage}:{}),
        execution:executionEnvelope({status:'completed',attempts:live.attempts,updatedAt:now}),
      });
      delete run.error;
      await this.save(run);
      await this.callbacks.assertModelWork?.(live.work);
      if(sourcePins)await this.callbacks.validateSourceContextDependencies?.(sourcePins);
      signal.throwIfAborted();
      tx.afterCommit(()=>{
        live.work.status='succeeded';live.work.updatedAt=now;
        if(this.foreground.has(id))this.results.set(id,{...result,...receipt,...(operationUsage?{operationUsage}:{})});
      });
    },{maxRetries:0});
  }

  private commitFailure(live:LiveRun,error:unknown,timedOut:boolean){
    const {id}=live,failure=safeError(error);
    return writeConversation(this.store,async tx=>{
      if(!await this.exists(id))return;
      const run=await this.raw(id,true);
      if(run.status!=='running')return;
      const now=new Date().toISOString();
      const diagnostic=sanitizeFailureDiagnostics({...failure.diagnostic,lastTool:[...run.events].reverse().find(e=>e.stage==='tool'&&e.phase==='completed')?.tool});
      let conversation:Receipt|undefined;
      const evidenceInvalidated=Boolean(live.invalidatedError)||failure.reason==='ask_evidence_changed'||(error&&typeof error==='object'&&['context_evidence_restricted','source_context_changed'].includes(String((error as {code?:unknown}).code)));
      const shouldRecordTurnFailure=!timedOut&&(!evidenceInvalidated||this.foreground.has(id)||Boolean(run.turnId));
      if(shouldRecordTurnFailure){try{conversation=await this.store.db.transaction(async()=>this.callbacks.failure?.(live.payload.hostRequest,error,live.work));}catch{/* Conversation message may have been deleted or altered externally. */}}
      if(evidenceInvalidated)this.payloads.delete(live.workId);
      const code=timedOut?'timeout':live.invalidatedError==='evidence_deleted'?(failure.category):error&&typeof error==='object'&&(error as {code?:unknown}).code==='source_context_changed'?'source_context_changed':failure.reason??failure.category;
      const message=timedOut?moteText('模型执行超时，重试。'):failure.message;
      const operationUsage=await this.callbacks.operationUsage?.(live.operationId,run.createdAt,now);
      const finished:QueryRun={
        ...run,...conversation,status:'failed',updatedAt:now,
        ...(operationUsage?{operationUsage}:{}),
        error:{code,message,...(failure.reason?{reason:failure.reason}:{}),diagnostic},
        execution:executionEnvelope({status:'failed',attempts:live.attempts,errorCode:code,updatedAt:now}),
      };
      await this.save(finished);
      tx.afterCommit(()=>{
        live.work.status=live.invalidatedError?'stale':'failed';live.work.error=code;live.work.updatedAt=now;
        if(conversation&&error&&typeof error==='object')Object.assign(error,{conversation});
        if(this.foreground.has(id))this.errors.set(id,error);
      });
    });
  }

  private async markCancelled(live:LiveRun){
    if(!await this.exists(live.id))return;
    const run=await this.raw(live.id,true);
    if(run.status!=='running')return;
    const now=new Date().toISOString();
    run.status='cancelled';run.updatedAt=now;
    run.execution=executionEnvelope({status:'cancelled',attempts:live.attempts,errorCode:'cancelled',updatedAt:now});
    await this.save(run);
    live.work.status='cancelled';live.work.error='cancelled';live.work.updatedAt=now;
  }

  private async markInterrupted(live:LiveRun){
    if(!await this.exists(live.id))return;
    const run=await this.raw(live.id,true);
    if(run.status!=='running')return;
    // Leave conversation-backed runs recoverable for restart resume.
    if(run.turnId)return;
    const now=new Date().toISOString();
    run.status='failed';run.updatedAt=now;
    run.error={code:'interrupted',message:moteText('中央重启中断了此次回答。')};
    run.execution=executionEnvelope({status:'failed',attempts:live.attempts,errorCode:'interrupted',updatedAt:now});
    await this.save(run);
    live.work.status='failed';live.work.error='interrupted';live.work.updatedAt=now;
  }

  cancel(id:string):Promise<QueryRun>{
    return this.store.db.transaction(async tx=>{
      const run=await this.raw(id,true);
      if(run.status!=='running')return run;
      const live=this.active.get(id);
      const now=new Date().toISOString();
      run.status='cancelled';run.updatedAt=now;
      run.execution=executionEnvelope({status:'cancelled',attempts:live?.attempts??run.execution?.attempts??0,errorCode:'cancelled',updatedAt:now});
      await this.save(run);
      tx.afterCommit(async()=>{
        if(live){
          live.cancelled=true;
          live.work.status='cancelled';live.work.error='cancelled';live.work.updatedAt=now;
          live.controller.abort(new StoreError('Query cancelled',409));
        }
        await this.notify(id);
      });
      return run;
    });
  }

  private async waitForTurn(id:string){
    // Register first, then reread. A completion during the SELECT must wake us.
    let resolve!:()=>void;
    const promise=new Promise<void>(done=>{resolve=done;});
    let listeners=this.waiters.get(id);
    if(!listeners){listeners=new Set();this.waiters.set(id,listeners);}
    listeners.add(resolve);
    try{
      if(!this.interrupted&&(await this.get(id)).status==='running'){
        if(this.errors.has(id))throw this.errors.get(id);
        await promise;
      }
    }finally{
      listeners.delete(resolve);
      if(!listeners.size&&this.waiters.get(id)===listeners)this.waiters.delete(id);
    }
  }

  async waitForSettlement(id:string):Promise<QueryRun>{
    for(;;){
      if(this.interrupted)throw new StoreError('Central node is shutting down; the saved work will resume',503);
      const run=await this.get(id);
      if(run.status!=='running')return run;
      await this.waitForTurn(id);
    }
  }

  async perform<T extends Receipt>(id:string,input:unknown,deadline:RunDeadline={}):Promise<T>{
    this.foreground.add(id);
    try{
      await this.start(id,input,deadline);
      for(;;){
        if(!await this.exists(id))throw new StoreError('Query was deleted while running',409);
        const current=await this.get(id);
        if(current.status!=='running')break;
        if(this.interrupted)throw new StoreError('Central node is shutting down; the saved work will resume',503);
        await this.waitForTurn(id);
      }
      const run=await this.get(id),result=this.results.get(id);
      this.results.delete(id);
      if(run.status==='completed'&&result)return {...result,...(run.operationUsage?{operationUsage:run.operationUsage}:{})} as unknown as T;
      if(run.error?.code==='timeout')throw new AgentTimeoutError();
      const failed=this.errors.get(id);this.errors.delete(id);
      if(failed!==undefined)throw failed;
      const error=new StoreError(run.error?.message??'Query did not complete',409),code=run.error?.code;
      if(code==='source_context_changed'||code==='context_evidence_restricted')Object.assign(error,{code,reason:run.error?.reason});
      if(run.conversationId&&run.turnId)Object.assign(error,{conversation:{conversationId:run.conversationId,turnId:run.turnId}});
      throw error;
    }finally{
      this.foreground.delete(id);
      this.results.delete(id);
      this.errors.delete(id);
    }
  }

  quiesce(){this.stopped=true;}

  interrupt(){
    this.interrupted=true;
    for(const live of this.active.values())live.controller.abort(new StoreError('Central node is shutting down',503));
    for(const id of [...this.waiters.keys()])this.wake(id);
  }

  async close(){
    this.unsubscribeInvalidation?.();this.unsubscribeInvalidation=undefined;
    for(const live of this.active.values())live.controller.abort(new StoreError('Query runs closed',503));
    await Promise.allSettled([...this.active.values()].map(live=>live.task));
    for(const id of [...this.subscribers.keys()]){
      if(await this.exists(id))this.emitStream(id,{type:'done',run:await this.get(id)});
    }
    this.subscribers.clear();
    for(const id of [...this.waiters.keys()])this.wake(id);
  }

  async stop(){
    this.stopped=true;
    for(const live of [...this.active.values()])await this.cancel(live.id);
    await this.close();
  }
}
