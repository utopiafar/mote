import {asyncFilter} from './async-collections.js';
import {modelPrompt} from './model-prompt.js';
import {randomUUID} from 'node:crypto';
import {InsightRuns} from './insight-runs.js';
import {hasOperationParent,linkOperationParent} from './operation-projection.js';
import type {QueryInput} from '@mote/agent';
import {ProviderFailure,type QueryResult} from '@mote/shared';
import {MemoryLifecycle} from './memory-lifecycle.js';
import {ExecutionFailure} from './execution-engine.js';
import {MemoryPipeline} from './memory-pipeline.js';
import {MemoryStore} from './memory.js';
import {FileStore} from './files.js';
import {EvidenceStore as Store,StoreError} from './evidence-store.js';
import {WorkingMemory} from './working-memory.js';
import {insightResult} from './insights.js';
import {registerMemoryIntegration} from './memory-integration.js';
import {MemoryIntegrationSettings} from './memory-integration-settings.js';

export async function registerMemoryExtensions({integrationSettings,lifecycle,store,files,memories,pipeline,working,query,model,semanticArtifacts,providerCooldownCheck,insights,defaultTimeZone}:{
  integrationSettings?:MemoryIntegrationSettings;
  semanticArtifacts?:(ids:string[],operationId?:string,mode?:'lifecycle')=>Promise<string[]>;
  providerCooldownCheck?:()=>void;
  insights?:InsightRuns|false;insightTimeout?:()=>number|null;
  defaultTimeZone?:()=>string|Promise<string>;
  lifecycle:MemoryLifecycle;store:Store;files:FileStore;memories:MemoryStore;pipeline:MemoryPipeline;working:WorkingMemory;
  query:(input:QueryInput,module:'memories'|'insights'|'conversations')=>Promise<QueryResult>;model:()=>string;
}){
  await lifecycle.register({id:'extraction',version:'3.3.0',stream:'artifact',maxAttempts:3,async cancel(window,cause){
    if(!window.checkpoint)return;
    let child;try{child=await pipeline.get(window.checkpoint);}catch(error){if(error instanceof StoreError&&error.statusCode===404)return;throw error;}
    // The checkpoint and exact persisted backlink are host identities. A raw
    // import label or similar source text never identifies an automatic child.
    if(child.importJobId!=='lifecycle:'+window.id)return;
    await pipeline.cancel(child.id,cause==='authority'?{cause:'authority'}:undefined);
  },async run(window,checkpoint,execution){
    let job=window.checkpoint?await pipeline.get(window.checkpoint):undefined;
    if(!job){
      if(!semanticArtifacts)return;
      const artifactIds=await semanticArtifacts(await pipeline.intakeArtifactIds(window.ids),execution?.operationId,'lifecycle');
      const admit=async ()=>{const created=await pipeline.createFromArtifacts(artifactIds,'lifecycle:'+window.id,window.settings.batchCharacters);if(created){if(execution)await linkOperationParent(store,execution.operationId,'memory:'+created.id);await checkpoint(created.id);}return created;};
      job=execution?await execution.commit(admit):await admit();if(!job)return;
    }
    // A saved terminal child is an observation, never authorization to reopen
    // its complete attempt budget. Only the owner's retry entry point does that.
    if(job.status==='failed')throw new ExecutionFailure('permanent',job.errorCode??'memory_extraction_failed');
    if(job.status!=='completed'&&job.status!=='superseded'&&providerCooldownCheck)try{providerCooldownCheck();}catch(error){if(error instanceof ProviderFailure)throw new ExecutionFailure('waiting',error.details.code,error.details.retryAfterMs);throw error;}
    const jobId=job.id;
    let cancellation:Promise<unknown>|undefined;
    const abort=()=>{
      if(execution?.interrupted())return;
      cancellation=pipeline.get(jobId).then(async current=>{if(current.status!=='cancelled')await pipeline.cancel(jobId);});
      void cancellation.catch(()=>{});
    };
    execution?.signal.addEventListener('abort',abort,{once:true});
    let result;
    try{execution?.signal.throwIfAborted();result=await pipeline.run(jobId);}
    finally{execution?.signal.removeEventListener('abort',abort);await cancellation;}
    if(result.status==='waiting_for_model'||result.status==='waiting_for_input'||result.status==='paused'||result.status==='pausing')throw new ExecutionFailure('waiting',result.errorCode??'extraction_input_pending',result.availableAt?Math.max(0,result.availableAt-Date.now()):undefined);
    // Deleted/superseded inputs are intentionally retired; their new revisions
    // are later journal entries. Other failures retain this window for retry.
    if(result.batches.some(b=>b.status!=='completed'&&b.status!=='superseded')){
      if(result.availableAt)throw new ExecutionFailure('waiting',result.errorCode??'provider_unavailable',Math.max(0,result.availableAt-Date.now()));
      throw new StoreError('Scheduled extraction is incomplete',503);
    }
  }});
  await registerMemoryIntegration({lifecycle,memories,pipeline,settings:integrationSettings??new MemoryIntegrationSettings(store,pipeline.strategies),query:input=>query(input,'memories')});
  await lifecycle.register({id:'working',version:'1.0.0',stream:'conversation',async run(window,_checkpoint,execution){
    for(const id of window.ids)await working.compact(id,window.settings,input=>query({...input,...(execution?{signal:execution.signal,traceContext:{operationId:execution.operationId,jobId:execution.jobId}}:{})},'conversations'),undefined,execution);
  }});
  if(insights!==false)await lifecycle.register({id:'insights',version:'2.0.0',stream:'artifact',async run(window,checkpoint,execution){
    if(await store.db.get('SELECT id FROM insights WHERE id=$1',[window.id]))return;
    const current=await asyncFilter(window.ids,async id=>(await store.archive.get(id))?.kind==='semantic');
    if(!current.length)return;
    const coverage=(await store.db.get<{pendingBatches:number;failedBatches:number}>(`SELECT
      count(*) FILTER (WHERE status IN ('pending','running')) AS "pendingBatches",
      count(*) FILTER (WHERE status='failed') AS "failedBatches" FROM memory_batches`))!;
    const lastSavedAt=(await store.db.get<{at:Date|null}>('SELECT max(created_at) at FROM memories'))?.at?.toISOString()??null;
    const runs=insights??new InsightRuns(store,{executor:pipeline.engine});
    try{
    if(window.checkpoint?.startsWith('insight:')){try{
      const prior=await runs.get(window.checkpoint.slice(8));if(prior.status==='completed')return;if(prior.status==='running')throw new ExecutionFailure('waiting','insight_running',1000);
      // Only the window's finite typed recovery decision can replace its own
      // failed observation. Keep that receipt terminal; startup/parent replay,
      // cancellation and unclassified outcomes cannot authorize a new call.
      const childId='insight:'+prior.id,replayable=prior.status==='failed'&&execution?.recovery==='transient'&&(await pipeline.engine.failure(childId))?.category==='transient'&&await hasOperationParent(store,execution.operationId,childId);
      if(!replayable)throw new ExecutionFailure('permanent',prior.error?.code??(prior.status==='cancelled'?'insight_cancelled':'insight_failed'));
    }catch(error){if(!(error instanceof StoreError&&error.statusCode===404))throw error;}}
    const id=randomUUID(),prompt=modelPrompt('scheduledInsight');
    execution?.signal.throwIfAborted();await checkpoint('insight:'+id);if(execution)await execution.commit(async ()=>await linkOperationParent(store,execution.operationId,'insight:'+id));
    let cancellation:Promise<void>|undefined;
    const abort=()=>{
      cancellation=runs.cancel(id).then(()=>{},error=>{if(!(error instanceof StoreError&&error.statusCode===404))throw error;});
      void cancellation.catch(()=>{}); // joined in finally
    };
    execution?.signal.addEventListener('abort',abort,{once:true});
    try{await runs.perform(id,{prompt,timeZone:await defaultTimeZone?.()??'UTC'},async(observe,signal,snapshot)=>{
      const result=insightResult(await query({...snapshot.scope,contextTime:snapshot.asOf,insightSnapshot:snapshot,signal,traceContext:{operationId:'insight:'+id,jobId:window.id},onProgress:observe,memoryCoverage:{scope:'archive',pendingBatches:coverage.pendingBatches??0,failedBatches:coverage.failedBatches??0,lastSavedAt},skill:'personal-insight',responseMode:'personal-insight',question:'Completed semantic artifact IDs (expand selectively using segments): '+JSON.stringify(current.slice(0,30))+'\n'+prompt},'insights'));
      signal.throwIfAborted();execution?.signal.throwIfAborted();return {...result,snapshot};
    },{beforeCommit:execution?async ()=>await execution.commit(()=>{}):undefined});}finally{execution?.signal.removeEventListener('abort',abort);await cancellation;}
    }finally{if(!insights)await runs.stop();}

  }});
}

/** Active windows own their retry schedule. Creation alone never activates a
 * manual task; only an explicitly started detached job may recover on startup. */
export async function recoverableMemoryJobs(store:Store,_lifecycle:MemoryLifecycle,now=Date.now()):Promise<string[]>{
  const rows=await store.db.all<{id:string}>(`SELECT id FROM memory_jobs
    WHERE json->>'activationRequired'='false'
      AND status IN ('queued','running','waiting_for_input')
      AND (status!='waiting_for_input' OR (
          json->>'inputPlanVersion'='1'
          AND coalesce(json->>'errorCode','') NOT IN ('memory_owner_input_required','memory_context_required','memory_owner_material_required','image_disclosure_disabled')
          AND coalesce((json->>'availableAt')::bigint,0)<=$1
        ))
      AND coalesce(origin_key,'') NOT LIKE 'material:%'
      AND coalesce(origin_key,'') NOT LIKE 'memory-package:%'
      AND coalesce(import_job_id,'') NOT LIKE 'lifecycle:%'
    ORDER BY created_at,id`,[now]);
  return rows.map(row=>row.id);
}
