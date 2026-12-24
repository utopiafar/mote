import {memoryEventWatermark} from './memory-lifecycle-events.js';
import {lockEvidence} from './pg-evidence.js';
import {asyncMap,asyncFlatMap} from './async-collections.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {ExecutionEngine,ExecutionFailure} from './execution-engine.js';
import {AgentTimeoutError} from '@mote/agent';
import {ProviderFailure} from '@mote/shared';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import type {ConfigService} from './config-service.js';
import {memoryConfigDomain} from './config.js';
import {lifecycleSettingsSchema,defaultLifecycleSettings,type LifecycleSettings} from './memory-configuration.js';
export {lifecycleSettingsSchema,defaultLifecycleSettings,type LifecycleSettings} from './memory-configuration.js';

/** Derived runtime projection for code that receives originals before the lifecycle runtime exists.
 * The YAML service owns settings; this table is never a saved configuration source. */
export async function projectMemoryLifecycleSettings(store:Store,settings:LifecycleSettings) {
  const value=lifecycleSettingsSchema.parse(settings);
  await store.db.run(`INSERT INTO runtime_state(key,value) VALUES('memory-lifecycle-effective',$1)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,[JSON.stringify(value)]);
}
export async function storedMemoryLifecycleSettings(store:Store):Promise<LifecycleSettings> {
  const row=await store.db.get<{value:string}>("SELECT value FROM runtime_state WHERE key='memory-lifecycle-effective'");
  return row?lifecycleSettingsSchema.parse(JSON.parse(row.value)):structuredClone(defaultLifecycleSettings);
}
/** Host-only semantic time. Execution, authorization and retention keep their real clocks. */
export function freezeSemanticContextTime(clock:()=>string=()=>new Date().toISOString()):string {
  return z.string().max(64).datetime({offset:true}).refine(value=>Number.isFinite(Date.parse(value)),'Invalid semantic context time').parse(clock());
}
export type LifecycleWindow={manual?:boolean;id:string;version:string;from:number;through:number;ids:string[];startedAt:number;contextTime:string;settings:LifecycleSettings;checkpoint?:string};
type State={cancelled?:boolean;cancellationCause?:'owner'|'authority';manualRetryRequired?:boolean;stream?:LifecycleExtension['stream'];drainThrough?:number;resumeAfter?:number;cursor:number;lastSuccess:number;retryAt?:number;failures:number;countedFailure?:string;active?:LifecycleWindow;lastRun?:{id:string;through:number;completedAt:number};error?:string};
export type LifecycleExecution={operationId:string;jobId:string;signal:AbortSignal;interrupted:()=>boolean;commit:<T>(write:()=>T|Promise<T>)=>Promise<T>;recovery?:'transient'};
export type LifecycleExtension={id:keyof Pick<LifecycleSettings,'extraction'|'consolidation'|'insights'|'working'>;version:string;stream:'evidence'|'artifact'|'memory'|'conversation';maxAttempts?:number;
  cancel?:(window:LifecycleWindow,cause:'owner'|'authority')=>void|Promise<void>;
  run:(window:LifecycleWindow,checkpoint:(id:string)=>Promise<void>,execution?:LifecycleExecution)=>Promise<void>};

/** The host owns persistence/admission; replaceable extensions own model procedures.
 * Each window is a contiguous journal prefix. Arrivals during a run stay pending.
 * No timers, semantic dispatch, or write tools are installed in query sessions. */
export class MemoryLifecycle {
  automaticAdmission?:(id:LifecycleExtension['id'])=>boolean|Promise<boolean>;
  private extensions=new Map<string,LifecycleExtension>();
  private running=new Map<string,Promise<void>>();
  private closed=false;private quiescing=false;private abort=new AbortController();
  private interrupting?:Promise<void>;private closing?:Promise<void>;
  private policy:LifecycleSettings;
  constructor(private store:Store,private configured:()=>boolean,private now:()=>number=Date.now,private executor?:ExecutionEngine,private semanticContextTime?:()=>string,private configService?:ConfigService){
    this.policy=configService?.current(memoryConfigDomain)??lifecycleSettingsSchema.parse(defaultLifecycleSettings);
    configService?.setHandler(memoryConfigDomain,next=>{
      const previous=this.settings(),candidate=structuredClone(next);
      return {
        // Persist the effective budget only after all pending resources have
        // settled. Publish this snapshot last, so a preceding publish failure
        // can still await rollback of the unpublished SQL projection.
        applyOrder:Number.MAX_SAFE_INTEGER,
        apply:()=>projectMemoryLifecycleSettings(store,candidate),
        publish:()=>{this.policy=candidate;},
        rollback:()=>{this.policy=previous;return projectMemoryLifecycleSettings(store,previous);},
      };
    });
  }
  private write<T>(fn:()=>Promise<T>){
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['memory:lifecycle']);
      return fn();
    });
  }
  async register(extension:LifecycleExtension){
    if(this.extensions.has(extension.id))throw new Error('Duplicate lifecycle extension: '+extension.id);
    await this.write(async()=>{
      const existing=await this.store.db.get("SELECT id FROM memory_control_state WHERE id=$1 AND kind='mem_lifecycle_state'",['mls:'+extension.id]);
      if(!existing){
        await this.saveState(extension.id,{stream:extension.stream,cursor:0,lastSuccess:this.now(),failures:0});
      }else{
        const state=await this.state(extension.id);
        if(state.stream!==extension.stream)throw new StoreError('Unsupported lifecycle stream structure',409);
        // Artifact and Memory events have independent PostgreSQL sequences.
        // Never let a frozen window acknowledge events of a replacement journal.
        if(extension.stream!=='evidence'){
          const high=await memoryEventWatermark(this.store.db,extension.stream==='artifact'?'memory_events':'memory_lifecycle_events');
          if(Math.max(state.cursor,state.drainThrough??0,state.resumeAfter??0,state.active?.through??0)>high){
            if(state.cursor>high)state.cursor=0;
            delete state.drainThrough;delete state.resumeAfter;
            if(state.active&&state.active.through>high)state.active.from=state.active.through=0;
            await this.saveState(extension.id,state);
          }
        }
        if(state.cancelled&&state.active)await extension.cancel?.(structuredClone(state.active),state.cancellationCause??(state.active.manual?'owner':'authority'));
      }
      this.store.db.afterCommit(()=>{this.extensions.set(extension.id,extension);});
    });
  }
  async replace(extension:LifecycleExtension){
    if(!this.extensions.has(extension.id))return this.register(extension);
    if(this.running.has(extension.id)||(await this.state(extension.id)).active)throw new StoreError('Finish the active window before replacing an extension',409);
    this.extensions.set(extension.id,extension);
  }
  settings():LifecycleSettings{return structuredClone(this.policy);}
  request(id:LifecycleExtension['id'],ids:string[],checkpoint:string){
    if(this.closed||this.quiescing)throw new StoreError('Memory lifecycle is not accepting new work',503);
    const extension=this.extensions.get(id);if(!extension)throw new StoreError('Lifecycle extension is unavailable',409);
    return this.write(async()=>{
    const settings=this.settings(),state=await this.state(id);
    if(this.running.has(id)||state.active&&!state.cancelled&&(await this.executor?.get('lifecycle:'+state.active.id))?.state!=='cancelled')throw new StoreError('Finish or cancel the active lifecycle task first',409);
    if(!ids.length||ids.length>settings[id].maxItems||new Set(ids).size!==ids.length||checkpoint.length>32000)throw new StoreError('Choose a smaller unique set of inputs',413);
    state.active={manual:true,id:randomUUID(),version:extension.version,from:state.cursor,through:state.cursor,ids,startedAt:this.now(),contextTime:freezeSemanticContextTime(this.semanticContextTime),settings,checkpoint};
    delete state.cancelled;delete state.cancellationCause;delete state.manualRetryRequired;delete state.retryAt;delete state.error;state.failures=0;delete state.countedFailure;await this.saveState(id,state);return state.active.id;
    });
  }
  cancel(id:LifecycleExtension['id'],windowId:string,options?:{cause:'authority'}){
    return this.write(async()=>{
      const state=await this.state(id);
      if(state.active?.id!==windowId)throw new StoreError('Active lifecycle task not found',404);
      const cause=options?.cause??'owner';state.cancelled=true;state.cancellationCause=cause;delete state.retryAt;
      await this.saveState(id,state);
      const cancel=async()=>{
        await this.extensions.get(id)?.cancel?.(structuredClone(state.active!),cause);
        await await this.executor?.cancel('lifecycle:'+windowId);
      };
      if(this.executor)this.store.db.afterCommit(await this.executor.deferLocalEffects(cancel));
      else await cancel();
      return this.view();
    });
  }
  retry(id:LifecycleExtension['id'],windowId:string,prepare?:(window:LifecycleWindow)=>void|Promise<void>){
    return this.write(async()=>{
      const state=await this.state(id);if(state.active?.id!==windowId)throw new StoreError('Active lifecycle task not found',404);
      if(this.running.has(id)||(await this.executor?.get('lifecycle:'+windowId))?.state==='running')throw new StoreError('Wait for the current task to stop before retrying',409);
      await prepare?.(structuredClone(state.active));
      if((await this.executor?.get('lifecycle:'+windowId)))await this.executor?.retry('lifecycle:'+windowId,true);
      delete state.cancelled;delete state.cancellationCause;delete state.manualRetryRequired;delete state.retryAt;delete state.error;state.failures=0;delete state.countedFailure;await this.saveState(id,state);
      return this.view();
    });
  }
  /** Owner strategy changes retire earlier pending work, never its products. */
  retirePending(id:LifecycleExtension['id'],through:number){
    return this.write(async()=>{
      if(!this.extensions.has(id))return;
      const state=await this.state(id);if(state.cursor>=through||state.active&&state.active.through>through)return;
      if(state.active?.manual)return;
      if(state.active)await this.executor?.cancel('lifecycle:'+state.active.id);
      state.cursor=through;delete state.active;delete state.cancelled;delete state.cancellationCause;delete state.manualRetryRequired;delete state.retryAt;delete state.error;delete state.drainThrough;delete state.resumeAfter;state.failures=0;delete state.countedFailure;await this.saveState(id,state);
    });
  }
  private async applySettings(settings:LifecycleSettings){
    const next=lifecycleSettingsSchema.parse(settings);
    await this.store.db.transaction(async tx=>{
      await projectMemoryLifecycleSettings(this.store,next);
      tx.afterCommit(()=>{this.policy=next;});
    });
  }
  /** Standalone tests can configure their in-memory runtime; the app always uses a revisioned transaction. */
  async configure(input:unknown){if(this.configService)throw new StoreError('Use the configuration transaction to save memory settings',409);await this.applySettings(lifecycleSettingsSchema.parse(input));return this.view();}
  async save(input:unknown){
    const parsed=z.object({revision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),settings:lifecycleSettingsSchema}).strict().parse(input);
    if(!this.configService)return this.configure(parsed.settings);
    await this.configService.update('memory',parsed.settings,parsed.revision);return this.view();
  }
  /** Binding activation retires pending rounds at today's watermark. Ordinary
   * resume preserves their prior authority through resumeAutomaticBacklog(). */
  skipAutomaticBacklog(){
    return this.write(async()=>{
      for(const id of ['extraction','consolidation'] as const){const extension=this.extensions.get(id);if(!extension)continue;const state=await this.state(id);
        const row=await this.high(extension);
        state.cursor=Math.max(state.cursor,Number(row?.n??0));delete state.drainThrough;delete state.resumeAfter;
        if(state.cancelled&&!state.active?.manual){delete state.active;delete state.cancelled;delete state.cancellationCause;delete state.manualRetryRequired;delete state.error;delete state.retryAt;state.failures=0;}
        await this.saveState(id,state);
      }
    });
  }
  /** Resume retains only admissions already persisted before the pause. The
   * unregistered gap is retired after that finite round, never mixed into it. */
  resumeAutomaticBacklog(){
    return this.write(async()=>{
      for(const id of ['extraction','consolidation'] as const){const extension=this.extensions.get(id);if(!extension)continue;const state=await this.state(id);
        const row=await this.high(extension);
        const current=Number(row?.n??0),approved=Math.max(state.cursor,state.drainThrough??0,state.active&&!state.active.manual?state.active.through:0);
        if(!state.cancelled&&approved>state.cursor)state.resumeAfter=Math.max(state.resumeAfter??0,current);
        else{
          state.cursor=Math.max(state.cursor,current);delete state.drainThrough;delete state.resumeAfter;
          if(state.cancelled&&!state.active?.manual){delete state.active;delete state.cancelled;delete state.cancellationCause;delete state.manualRetryRequired;delete state.error;delete state.retryAt;state.failures=0;}
        }
        await this.saveState(id,state);
      }
    });
  }
  /** Immediate stop revokes future windows in an admitted round as well as
   * active work. Keep active checkpoint identities for cancellation/restart. */
  revokeAutomaticRounds(){
    return this.write(async()=>{
      for(const id of ['extraction','consolidation'] as const){if(!this.extensions.has(id))continue;const state=await this.state(id);delete state.drainThrough;delete state.resumeAfter;await this.saveState(id,state);}
    });
  }
  private async state(id:string):Promise<State>{
    const row=await this.store.db.get<{metadata_json:State}>("SELECT metadata_json FROM memory_control_state WHERE id=$1 AND kind='mem_lifecycle_state'",['mls:'+id]);
    if(!row)throw new StoreError('Lifecycle extension is unavailable',409);
    const state=row.metadata_json;
    if(state.active&&(!Array.isArray(state.active.ids)||typeof state.active.contextTime!=='string'||!Number.isFinite(Date.parse(state.active.contextTime))))throw new StoreError('Unsupported lifecycle window structure',409);
    return state;
  }
  private async saveState(id:string,state:State){
    await this.store.db.run(`INSERT INTO memory_control_state(id,item_id,kind,metadata_json)
      VALUES($1,$2,'mem_lifecycle_state',$3) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=now()`,
      ['mls:'+id,id,JSON.stringify(state)]);
  }
  private journal({stream}:LifecycleExtension){
    switch(stream){
      case 'artifact':return "SELECT seq,item_id AS entity FROM memory_events WHERE kind='ctx_artifact_event'";
      case 'evidence':return 'SELECT seq,id AS entity FROM changes';
      case 'memory':return "SELECT seq,memory_id AS entity FROM memory_lifecycle_events WHERE kind='memory'";
      case 'conversation':return "SELECT seq,memory_id AS entity FROM memory_lifecycle_events WHERE kind='conversation'";
    }
  }
  private high(extension:LifecycleExtension){
    return this.store.db.get(`SELECT max(seq) n FROM (${this.journal(extension)}) events`);
  }
  private events(extension:LifecycleExtension,cursor:number,limit:number){
    return this.store.db.all<{seq:number;entity:string}>(`SELECT * FROM (${this.journal(extension)}) events WHERE seq>$1 ORDER BY seq LIMIT $2`,[cursor,limit]);
  }
  private async count(extension:LifecycleExtension,cursor:number){
    const row=await this.store.db.get(`SELECT count(*) AS n FROM (${this.journal(extension)}) events WHERE seq>$1`,[cursor]);
    return Number(row!.n);
  }
  private dueAt(id:LifecycleExtension['id'],p:LifecycleSettings['insights'],state:State){return state.lastSuccess+(id==='insights'?p.intervalHours:(p.maxWaitHours??Math.min(p.intervalHours,1)))*3600000;}
  private ready(id:LifecycleExtension['id'],p:LifecycleSettings['insights'],state:State,pending:number,now:number){return pending>0&&(id==='insights'?pending>=p.minChanges&&now>=this.dueAt(id,p,state):pending>=p.minChanges||now>=this.dueAt(id,p,state));}
  async view(){const settings=this.settings();return {...(this.configService?{revision:this.configService.revision}:{}),settings,trigger:'insights: interval AND increment threshold; memory: increment threshold OR maximum wait',storage:'text',extensions:await asyncMap([...this.extensions.values()],async e=>{
    const state=await this.state(e.id),p=settings[e.id],pendingChanges=await this.count(e,state.cursor),admitted=state.drainThrough!==undefined&&state.drainThrough>state.cursor,dueAt=admitted?this.now():this.dueAt(e.id,p,state);
    return {id:e.id,version:e.version,stream:e.stream,pendingChanges,dueAt,retryAt:state.retryAt,cursor:state.cursor,failures:state.failures,maxAttempts:e.maxAttempts,error:state.error,manualRetryRequired:state.manualRetryRequired??false,
      trigger:e.id==='insights'?'interval AND increment threshold':'increment threshold OR maximum wait',
      drainThrough:state.drainThrough,status:state.cancelled||state.active&&(await this.executor?.get('lifecycle:'+state.active.id))?.state==='cancelled'?'cancelled':!state.active&&!admitted&&(!p.enabled||(await this.automaticAdmission?.(e.id))===false)||state.active&&!state.active.manual&&!p.enabled&&!['extraction','consolidation'].includes(e.id)?'disabled':this.running.has(e.id)?'running':state.manualRetryRequired||e.maxAttempts&&state.failures>=e.maxAttempts?'failed':(state.retryAt??0)>this.now()?'retry_wait':state.active?'pending':!this.configured()?'waiting_for_model':pendingChanges===0?'waiting_for_increment':admitted||this.ready(e.id,p,state,pendingChanges,this.now())?'ready':e.id==='insights'&&pendingChanges<p.minChanges?'waiting_for_increment':'waiting_for_interval',
      active:state.active?{id:state.active.id,manual:state.active.manual===true,operationId:this.executor?'workflow:lifecycle:'+state.active.id:undefined,through:state.active.through,items:state.active.ids.length,startedAt:state.active.startedAt,checkpoint:state.active.checkpoint}:undefined,lastRun:state.lastRun};})};}
  tick(){
    if(this.closed||this.quiescing)return Promise.resolve();
    // Aggregation is independently scheduled by the maintenance worker.
    for(const extension of this.extensions.values()){
      if(this.running.has(extension.id)||!this.configured())continue;
      // Register ownership before invoking the handler, including synchronous re-entry.
      const task=Promise.resolve().then(()=>this.execute(extension)).finally(()=>this.running.delete(extension.id));
      this.running.set(extension.id,task);
    }
    return Promise.all([...this.running.values()]).then(()=>{});
  }
  private async invocationFailure(state:State){
    if(!state.active||!this.executor)return;
    const id='lifecycle:'+state.active.id,step=(await this.executor.get(id)),receipt=(await this.executor.failure(id));
    if(!step||!receipt||receipt.stepId!==id||receipt.category!=='transient'||receipt.code==='interrupted'||receipt.admissionWaiting||step.error!==receipt.code||step.attempts!==receipt.attempt)return;
    if(step.state!==receipt.state||!['waiting','failed'].includes(step.state)||step.state==='waiting'&&step.availableAt!==receipt.availableAt)return;
    return {receipt,key:sha256(JSON.stringify([id,receipt]))};
  }
  private async execute(extension:LifecycleExtension){
      if(this.closed||this.quiescing||!this.configured())return;
      const settings=this.settings(),p=settings[extension.id],now=this.now();
      const admittedState=await this.write(async()=>{
      const state=await this.state(extension.id);
      const admitted=state.drainThrough!==undefined&&state.drainThrough>state.cursor;
      if(!state.active&&!admitted&&(!p.enabled||(await this.automaticAdmission?.(extension.id))===false)||state.active&&!state.active.manual&&!p.enabled&&!['extraction','consolidation'].includes(extension.id)||state.cancelled||state.manualRetryRequired||extension.maxAttempts&&state.failures>=extension.maxAttempts||(state.retryAt??0)>now||state.active&&(await this.executor?.get('lifecycle:'+state.active.id))?.state==='cancelled')return;
      if(!state.active){
        if(!state.drainThrough){
          const pending=await this.count(extension,state.cursor);
          if(pending===0)return;
          if(!this.ready(extension.id,p,state,pending,now))return;
          // Freeze a bounded extraction round. Arrivals after this watermark wait
          // for the next round; one window per tick keeps other workflows fair.
          if(extension.id==='extraction'){
            const high=await this.store.db.get(`SELECT max(seq) AS seq FROM (
              SELECT seq FROM (${this.journal(extension)}) events WHERE seq>$1 ORDER BY seq LIMIT $2
            ) prefix`,[state.cursor,p.maxItems*settings.drainWindows]);
            state.drainThrough=Number(high?.seq)||undefined;
          }
        }
        const events=(await this.events(extension,state.cursor,p.maxItems)).filter(e=>!state.drainThrough||e.seq<=state.drainThrough);if(!events.length)return;
        state.active={id:randomUUID(),version:extension.version,from:state.cursor,through:events.at(-1)!.seq,ids:[...new Set(events.map(e=>e.entity))],startedAt:now,contextTime:freezeSemanticContextTime(this.semanticContextTime),settings};await this.saveState(extension.id,state);
      }
      return state;
      });
      if(!admittedState?.active)return;
      const state=admittedState,window=structuredClone(admittedState.active);
      try{
        // Engine failure and window state use separate commits. Consume an
        // exact outstanding failure before starting another invocation, even
        // after a crash between those commits.
        const pendingFailure=await this.invocationFailure(state);
        if(pendingFailure&&pendingFailure.key!==state.countedFailure)throw new ExecutionFailure('waiting',pendingFailure.receipt.code);
        if(window.version!==extension.version)throw new StoreError('Active window requires its original extension version',409);
        const checkpoint=(id:string)=>this.write(async()=>{
          const current=await this.state(extension.id);
          if(current.active?.id!==window.id||current.cancelled)throw new StoreError('Lifecycle checkpoint authority changed',409);
          current.active.checkpoint=id;
          await this.saveState(extension.id,current);
        });
        if(this.executor){
          const executor=this.executor,id='lifecycle:'+window.id,operationId='workflow:lifecycle:'+window.id;
          // Only this window's finite, typed recovery decision can reopen a
          // failed invocation. Observing a terminal child is never retry consent.
          // The scheduled finite recovery survives a yielded admission slot or
          // interruption. A child still has to establish its own replay safety.
          const recovery=state.retryAt!==undefined&&state.failures>0?'transient' as const:undefined;
          if(recovery&&['failed','waiting'].includes((await executor.get(id))?.state??'')&&(await executor.get(id))?.error===(await executor.failure(id))?.code&&(await executor.failure(id))?.category==='transient')await executor.retry(id,false);
          await executor.runStep({id,operationId,kind:'lifecycle-window',pool:'lifecycle.'+extension.id,input:{windowId:window.id,extensionId:extension.id,version:window.version},signal:this.abort.signal,policy:EXECUTION_POLICIES.orchestration,maxAttempts:extension.maxAttempts??EXECUTION_POLICIES.modelCall.maxAttempts,
            classify:error=>error instanceof AgentTimeoutError?new ExecutionFailure('transient','provider_timeout'):new ExecutionFailure('permanent',error instanceof StoreError?'workflow_'+error.statusCode:'step_failed'),
            validate:async()=>!this.closed&&!this.quiescing&&(await this.state(extension.id)).active?.id===window.id,
            execute:async signal=>{
              const fence=(await this.store.db.get<{fence:string}>('SELECT fence FROM jobs WHERE id=$1',[id]))?.fence;
              const commit=<T>(write:()=>T|Promise<T>):Promise<T>=>this.write(async()=>{
                signal.throwIfAborted();
                await this.store.db.get('SELECT id FROM jobs WHERE id=$1 FOR UPDATE',[id]);
                const current=await this.state(extension.id);
                if(!fence||!await executor.isCurrentGrant(id,fence)||current.cancelled||current.active?.id!==window.id)throw new StoreError('Lifecycle execution grant expired',409);
                const result=await write();
                signal.throwIfAborted();
                if(!await executor.isCurrentGrant(id,fence))throw new StoreError('Lifecycle execution grant expired',409);
                return result;
              });
              await extension.run(window,value=>commit(()=>checkpoint(value)),{operationId,jobId:window.id,signal,interrupted:()=>this.closed||this.quiescing||executor.closed,commit,...(recovery?{recovery}:{})});signal.throwIfAborted();return true;
            },commit:()=>{},read:async()=>(await executor.get(id))?.state==='succeeded'?true:undefined,project:()=>{},
          });
        }else await extension.run(window,checkpoint);
        await this.write(async()=>{
        const state=await this.state(extension.id);
        if(this.closed||state.active?.id!==window.id||state.cancelled)return;
        // An explicitly retired historical prefix can be ahead of a retained
        // authorized window. Completing that window never undoes the cutoff.
        state.cursor=Math.max(state.cursor,window.through);
        if(!state.drainThrough||state.cursor>=state.drainThrough){
          delete state.drainThrough;if(!window.manual)state.lastSuccess=this.now();
          if(state.resumeAfter!==undefined){state.cursor=Math.max(state.cursor,state.resumeAfter);delete state.resumeAfter;}
        }
        const finishedWindowId=window.id;
        state.lastRun={id:window.id,through:window.through,completedAt:this.now()};delete state.active;delete state.cancelled;delete state.cancellationCause;delete state.manualRetryRequired;delete state.error;delete state.retryAt;state.failures=0;delete state.countedFailure;
        await this.executor?.retireWaitingSteps(['lifecycle:'+finishedWindowId],'superseded');
        await this.saveState(extension.id,state);
        });
      }catch(error){
        if(this.closed||this.quiescing)return;
        await this.write(async()=>{
        const state=await this.state(extension.id);
        if(state.active?.id!==window.id||state.cancelled)return;
        if(state.active){
          if((await this.executor?.get('lifecycle:'+state.active.id))?.state==='running')return;
        }
        const receipt=state.active&&(await this.executor?.failure('lifecycle:'+state.active.id)),invocation=state.active&&(await this.executor?.get('lifecycle:'+state.active.id));
        const actualFailure=await this.invocationFailure(state),completedFailure=actualFailure&&actualFailure.key!==state.countedFailure;
        // The shared engine now retains a bounded retry as waiting. Preserve
        // this window's original failed-invocation count and domain backoff;
        // capacity waits and observing the same receipt cannot consume it.
        if(actualFailure&&!completedFailure)return;
        if(completedFailure)state.countedFailure=actualFailure.key;
        const waiting=(error instanceof ExecutionFailure&&error.category==='waiting'||error instanceof ProviderFailure&&error.details.admissionWaiting===true)&&!completedFailure;
        const retryable=error instanceof ProviderFailure&&error.details.category==='transient'||error instanceof ExecutionFailure&&error.category==='transient'||error instanceof AgentTimeoutError||receipt?.category==='transient';
        const maxAttempts=extension.maxAttempts??EXECUTION_POLICIES.modelCall.maxAttempts;
        const semanticTerminal=error instanceof ExecutionFailure&&error.category==='blocked'&&(extension.id==='extraction'&&['semantic_processing_failed','semantic_processing_blocked'].includes(error.code)||extension.id==='consolidation'&&['memory_integration_unreadable','memory_integration_no_delivery'].includes(error.code));
        if(!waiting&&(!semanticTerminal||error.code==='semantic_processing_failed'))state.failures++;
        if(semanticTerminal||!waiting&&(!retryable||state.failures>=maxAttempts||Boolean(invocation&&invocation.state==='failed'&&invocation.attempts>=maxAttempts))){state.manualRetryRequired=true;if(state.active)await this.executor?.retireWaitingSteps(['lifecycle:'+state.active.id],'superseded');}
        state.error=error instanceof ExecutionFailure?error.code:error instanceof ProviderFailure?error.details.code:error instanceof AgentTimeoutError?'provider_timeout':error instanceof StoreError?'workflow_'+error.statusCode:'workflow_failed';
        if(!state.cancelled&&!state.manualRetryRequired&&(waiting||state.failures<maxAttempts)){
          const requestedDelay=error instanceof ExecutionFailure?error.retryAfterMs:error instanceof ProviderFailure?error.details.retryAfterMs:undefined;
          const failedAt=completedFailure?Math.min(this.now(),Date.parse(actualFailure.receipt.at)):this.now();
          state.retryAt=Math.max(completedFailure?actualFailure.receipt.availableAt??0:0,failedAt+(waiting?Math.max(1,requestedDelay??60000):Math.max(requestedDelay??0,Math.min(6*3600000,60000*2**Math.min(state.failures,8)))));
        }else delete state.retryAt;
        await this.saveState(extension.id,state);
        });
      }
  }
  /** Stop admitting windows and interrupt in-flight invocations without
   * cancelling their durable checkpoints. A later start resumes them. */
  quiesce(){
    if(this.closed||this.quiescing)return this.interrupting??Promise.resolve();
    this.quiescing=true;
    this.interrupting=(async()=>{try{await this.interrupt();}finally{this.interrupting=undefined;}})();
    return this.interrupting;
  }
  /** Reopen admission on the same durable lifecycle after quiesce/stop. */
  start(){
    if(this.closed)throw new StoreError('Memory lifecycle is closed',503);
    if(this.running.size||this.interrupting)throw new StoreError('Wait for lifecycle work to stop before restarting',409);
    this.quiescing=false;this.abort=new AbortController();
  }
  private async interrupt(){
    // Shutdown/fencing interrupts replayable work; explicit owner cancellation stays terminal.
    const interrupted=await asyncFlatMap([...this.running.keys()],async key=>{
      const state=await this.state(key),window=state.active;
      const id=window?'lifecycle:'+window.id:undefined;
      return !state.cancelled&&window&&id&&(await this.executor?.get(id))?.state==='running'?[{key,id,windowId:window.id}]:[];
    });
    this.abort.abort();await Promise.allSettled([...this.running.values()]);
    for(const {key,id,windowId} of interrupted){
      const state=await this.state(key);
      if(!state.cancelled&&state.active?.id===windowId&&(await this.executor?.get(id))?.state==='cancelled')await this.executor?.retry(id,false);
    }
  }
  async close(){
    if(this.closing)return this.closing;
    this.closed=true;this.quiescing=true;
    this.closing=(async()=>{await this.interrupting?.catch(()=>{});await this.interrupt();})();
    return this.closing;
  }
}
