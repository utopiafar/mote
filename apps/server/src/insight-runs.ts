import type {MaterialRead} from './evidence-read-ports.js';
import {ProviderFailure,sanitizeFailureDiagnostics} from '@mote/shared';
import { moteText } from './i18n.js';
import {createHash} from 'node:crypto';
import type {AgentProgress} from '@mote/agent';
import {createInsightSnapshot,insightSeriesId} from './insight-snapshots.js';
import type {InsightSnapshot,QueryResult} from '@mote/shared';
import {EvidenceStore as Store,StoreError} from './evidence-store.js';
import {safeError} from './diagnostics.js';
import type {ExecutionEnvelope} from '@mote/shared/execution';
import {RunExecution,runEnvelope,type RunExecutionOptions,type RunDeadline} from './run-execution.js';
import {readBackgroundModelAuthorized} from './fact-stream.js';
import type {ExecutionEngine,ExecutionStep} from './execution-engine.js';
import {lockEvidence} from './pg-evidence.js';

type RunWork=(observe:(event:AgentProgress)=>void,signal:AbortSignal,snapshot:InsightSnapshot)=>Promise<QueryResult>;
type Deadline=RunDeadline&{beforeCommit?:()=>void|Promise<void>};
type Scope={after?:string;before?:string;deviceId?:string;timeZone?:string};
export interface InsightRun {
  id:string;operationId?:string;status:'running'|'completed'|'failed'|'cancelled';createdAt:string;updatedAt:string;
  scope:Scope;snapshot?:InsightSnapshot;events:(AgentProgress&{at:string})[];resultRunId?:string;
  error?:{code:string;message:string;reason?:string;diagnostic?:import('@mote/shared').FailureDiagnostics};availableAt?:number;
  execution?:ExecutionEnvelope;
}
/** Durable progress contains fixed stages and tool counts, never prompts or model reasoning. */
export class InsightRuns {
  private execution:RunExecution;
  private paused=false;
  private closed=false;
  constructor(private readonly store:Store,private readonly options:RunExecutionOptions&{evidenceReader?:Pick<MaterialRead,'materialCatalog'>}={}){
    this.execution=new RunExecution(store,'insight',{
      exists:async id=>Boolean(await store.db.get('SELECT FROM insight_runs WHERE id=$1',[id])),
      project:(id,step)=>this.project(id,step),
      commit:async(id,result)=>{
        const run=await this.raw(id),output=result as QueryResult;
        await this.store.saveInsight({...output,...(run.snapshot?{snapshot:run.snapshot}:{})},output.runId);
        run.resultRunId=output.runId;
        await this.save(run);
      },
      failure:async(id,error)=>{const run=await this.raw(id),safe=safeError(error);run.error={code:error instanceof ProviderFailure?safe.reason??safe.category:safe.category,message:safe.message,reason:error instanceof ProviderFailure?error.details.code:safe.reason,diagnostic:sanitizeFailureDiagnostics({...safe.diagnostic!,lastTool:[...run.events].reverse().find(e=>e.stage==='tool'&&e.phase==='completed')?.tool,stage:safe.diagnostic?.stage??(run.events.at(-1)?.stage==='validating'?'validation':run.events.at(-1)?.stage==='tool'?'tool':'model')})};run.availableAt=error instanceof ProviderFailure&&error.details.retryAfterMs!==undefined?Date.now()+error.details.retryAfterMs:undefined;await this.save(run);},
    },options);
  }
  async initialize(){
    const rows=await this.store.db.all<{id:string}>("SELECT id FROM insight_runs WHERE json->>'status'='running' ORDER BY id");
    for(const {id} of rows)await this.execution.restore(id);
  }
  private async save(run:InsightRun){
    if(!(await this.store.db.run('UPDATE insight_runs SET json=$1 WHERE id=$2',[run,run.id])).changes)
      throw new StoreError('Insight run not found',404);
  }
  private async raw(id:string){
    const row=await this.store.db.get<{json:InsightRun}>('SELECT json FROM insight_runs WHERE id=$1',[id]);
    if(!row)throw new StoreError('Insight run not found',404);
    return row.json;
  }
  private async project(id:string,step:ExecutionStep){
    const row=await this.store.db.get<{json:InsightRun;updated_at:number}>(`SELECT r.json,j.updated_at FROM insight_runs r
      JOIN jobs j ON j.id=$2 WHERE r.id=$1 FOR UPDATE OF r`,[id,step.id]);
    if(!row)return;
    const run=row.json,before=JSON.stringify(run);
    run.operationId=`insight:${id}`;run.status=step.state==='succeeded'?'completed':step.state==='cancelled'?'cancelled':['waiting','running'].includes(step.state)?'running':'failed';
    if(step.error==='interrupted')run.error={code:'interrupted',message:moteText('中央重启中断了此次回顾。')};
    else if(step.error==='timeout')run.error={code:'timeout',message:moteText('模型执行超时，重试。')};
    run.execution=runEnvelope({...step,error:run.error?.code??step.error,availableAt:run.availableAt??step.availableAt});run.updatedAt=new Date(Math.max(Date.parse(run.updatedAt),row.updated_at)).toISOString();
    if(JSON.stringify(run)!==before)await this.save(run);
  }
  async list(){
    const rows=await this.store.db.all<{id:string}>("SELECT id FROM insight_runs ORDER BY json->>'createdAt' DESC,id LIMIT 20");
    const result:InsightRun[]=[];
    for(const {id} of rows)result.push(await this.get(id));
    return result;
  }
  async get(id:string){
    const step=await this.execution.sync(id),run=await this.raw(id);
    if(!step)throw new StoreError('Run receipt has no canonical execution step',409);
    return run;
  }
  async cancel(id:string){
    const run=await this.get(id);
    if(run.status==='running')await this.execution.cancel(id);
    return this.get(id);
  }
  async detail(id:string){
    const run=await this.get(id),row=run.resultRunId?await this.store.db.get<{json:QueryResult}>('SELECT json FROM insights WHERE id=$1',[run.resultRunId]):undefined;
    return {...run,...(row?{result:row.json}:{})};
  }
  async start(id:string,input:Scope&{prompt?:string},work:RunWork,deadline:Deadline={}){
    if(this.paused)throw new StoreError('Feature is closed',503);
    const hash=createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['insight:run:'+id,'insight:series:'+insightSeriesId(input)]);
      const existing=await tx.get('SELECT request_hash FROM insight_runs WHERE id=$1',[id]);
      if(existing){
        if(existing.request_hash!==hash)throw new StoreError('Run ID already belongs to another request',409);
        return this.get(id);
      }
      const {prompt:_,...scope}=input,at=new Date().toISOString();
      const snapshot=await createInsightSnapshot(this.store,id,input,this.options.evidenceReader);
      const run:InsightRun={id,operationId:`insight:${id}`,status:'running',createdAt:at,updatedAt:at,scope,snapshot,events:[{stage:'starting',at}]};
      if(this.paused)throw new StoreError('Feature is closed',503);
      await tx.run('INSERT INTO insight_runs(id,request_hash,json) VALUES($1,$2,$3)',[id,hash,run]);
      await this.execution.start(id,async(signal,grant)=>{
        // Agent progress is synchronous. Keep updates ordered, bounded and
        // fenced by this lease, then join them before returning the report.
        let writes=Promise.resolve(),accepted=1,finished=false;
        const observe=(event:AgentProgress)=>{
          if(finished||signal.aborted||accepted>=80||!['starting','model','tool','validating'].includes(event.stage))return;
          accepted++;
          const next={stage:event.stage,...(event.phase?{phase:event.phase}:{}),...(event.tool?{tool:event.tool.slice(0,80)}:{}),...(Number.isSafeInteger(event.count)&&event.count!>=0?{count:event.count}:{}),at:new Date().toISOString()};
          writes=writes.then(()=>grant.commit(async()=>{
            const current=await this.raw(id);
            if(current.status!=='running'||current.events.length>=80)return;
            current.events.push(next);current.updatedAt=next.at;
            await this.save(current);
          }));
          void writes.catch(()=>{}); // The finally block propagates write errors.
        };
        try{return await work(observe,signal,structuredClone(snapshot));}
        finally{finished=true;await writes;}
      },deadline);
      return this.raw(id);
    });
  }
  async perform(id:string,input:Scope&{prompt?:string},work:RunWork,deadline:Deadline={}):Promise<QueryResult>{
    if(this.store.db.inTransaction)throw new StoreError('Insight execution requires a committed admission',409);
    let result:QueryResult|undefined,error:unknown;
    await this.start(id,input,async(observe,signal,snapshot)=>{
      try{result=await work(observe,signal,snapshot);return result;}catch(value){error=value;throw value;}
    },deadline);
    await this.execution.wait(id);
    const current=await this.get(id);
    if(current.status==='completed'&&result)return result;
    throw error??new StoreError(current.error?.message??'Review did not complete',current.error?.code==='timeout'?504:409);
  }
  /** A disabled activation stops admitting reviews without discarding the
   * durable manager; re-enabling resumes the same receipts and fences. */
  pause(){this.paused=true;}
  resume(){if(this.closed||this.execution.engine.closed)throw new StoreError('Feature is closed',503);this.paused=false;}
  async close(){this.closed=true;this.paused=true;await this.execution.close();}
  async stop(){this.closed=true;this.paused=true;await this.execution.stop();}
}

type InsightRetry = { now:number; backoff:number; schedule:(stepId:string,at:number)=>void };
type InsightDay = { pluginId:string; date:string; timeZone:string; inputHash:string };

/** The day receipt, execution identity and retry budget belong to the same
 * durable run. A losing scan observes the winner before deciding to enqueue. */
export class InsightSchedule {
  readonly kind='plugin.insight.analyze';
  readonly retryLimit=3;
  readonly #db:Store['db'];
  constructor(store:Store,readonly executor:ExecutionEngine){this.#db=store.db;}

  authorized(){return readBackgroundModelAuthorized(this.#db);}

  async analyzed(pluginId:string,date:string,hash:string){
    return Boolean(await this.#db.get(`SELECT FROM plugin_insight_auto_state
      WHERE plugin_id=$1 AND date=$2 AND input_hash=$3`,[pluginId,date,hash]));
  }

  async markAnalyzed(pluginId:string,date:string,inputHash:string,now:number){
    await this.#db.run(`INSERT INTO plugin_insight_auto_state(plugin_id,date,input_hash,analyzed_at)
      VALUES($1,$2,$3,$4) ON CONFLICT(plugin_id,date) DO UPDATE SET
      input_hash=excluded.input_hash,analyzed_at=excluded.analyzed_at`,[pluginId,date,inputHash,new Date(now).toISOString()]);
  }

  async lastScan(pluginId:string){
    return (await this.#db.get<{last_scan_at:number}>(
      'SELECT last_scan_at FROM plugin_insight_auto_runs WHERE plugin_id=$1',[pluginId]))?.last_scan_at;
  }

  async recordScan(pluginId:string,at:number){
    await this.#db.run(`INSERT INTO plugin_insight_auto_runs(plugin_id,last_scan_at)
      VALUES($1,$2) ON CONFLICT(plugin_id) DO UPDATE SET
      last_scan_at=greatest(plugin_insight_auto_runs.last_scan_at,excluded.last_scan_at)`,[pluginId,at]);
  }

  async reserve(day:InsightDay,today:string,active:()=>boolean,retry:InsightRetry):Promise<'skipped'|'analyzed'|'queued'|'pending'>{
    const {pluginId,date,inputHash}=day;
    const digest=createHash('sha256').update(`${pluginId}:${date}:${inputHash}`).digest('hex').slice(0,24);
    const id='insight-auto:'+digest;
    return this.#db.transaction(async tx=>{
      await lockEvidence(tx,['insight:auto:'+id]);
      if(await this.analyzed(pluginId,date,inputHash))return 'analyzed';
      const step=await this.executor.get(id);
      if(!active())return 'skipped';
      if(step?.state==='waiting'||step?.state==='running')return 'pending';
      if(!step)await this.executor.enqueue(`insight-auto:${pluginId}:${today}`,this.kind,day,{id});
      else if(step.state==='superseded'||step.state==='cancelled')await this.executor.retry(id,false);
      else if(step.state==='failed'){
        if(!await this.retry(id,retry,true))return 'skipped';
        await this.executor.retry(id,true);
      }else return 'skipped';
      return 'queued';
    });
  }

  async defer(id:string,retry:InsightRetry){
    await this.#db.transaction(async tx=>{
      await lockEvidence(tx,['insight:auto:'+id]);
      await this.retry(id,retry,false);
    });
  }

  private async retry(id:string,{now,backoff,schedule}:InsightRetry,claim:boolean){
    const row=await this.#db.get<{retry_count:number;next_retry_at:number}>(
      'SELECT retry_count,next_retry_at FROM plugin_insight_auto_retries WHERE step_id=$1',[id]);
    const count=Number(row?.retry_count??0);
    if(count>=this.retryLimit)return false;
    if(claim&&row?.next_retry_at&&now>=row.next_retry_at){
      await this.#db.run('UPDATE plugin_insight_auto_retries SET retry_count=retry_count+1,next_retry_at=0 WHERE step_id=$1',[id]);
      return true;
    }
    const at=row?.next_retry_at||now+backoff*2**count;
    if(!row?.next_retry_at)await this.#db.run(`INSERT INTO plugin_insight_auto_retries(step_id,retry_count,next_retry_at)
      VALUES($1,$2,$3) ON CONFLICT(step_id) DO UPDATE SET next_retry_at=excluded.next_retry_at`,[id,count,at]);
    this.#db.afterCommit(()=>schedule(id,at));
    return false;
  }

  async dateStates(pluginId:string,dates:readonly string[]){
    const states=new Map<string,'pending'|'failed'>();
    if(!dates.length)return states;
    const rows=await this.#db.all<{date:string;state:string;exhausted:boolean}>(`
      SELECT DISTINCT ON (j.input->>'date') j.input->>'date' AS date, j.state,
        COALESCE(r.retry_count >= $3,false) AS exhausted
      FROM jobs j LEFT JOIN plugin_insight_auto_retries r ON r.step_id=j.id
      WHERE j.kind=$4 AND j.input->>'pluginId'=$1 AND j.input->>'date'=ANY($2::text[])
      ORDER BY j.input->>'date',j.queue_seq DESC`,[pluginId,dates,this.retryLimit,this.kind]);
    for(const row of rows){
      if(row.state==='waiting'||row.state==='running')states.set(row.date,'pending');
      if(row.state==='failed'&&row.exhausted)states.set(row.date,'failed');
    }
    return states;
  }
}
