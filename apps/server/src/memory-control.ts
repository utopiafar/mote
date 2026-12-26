import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import type {MemoryPipeline,MemoryJob} from './memory-pipeline.js';
import type {MemoryLifecycle} from './memory-lifecycle.js';
import type {ExecutionEngine} from './execution-engine.js';
import type {MemoryAutomaticWorkCounts} from './memory-automation.js';

export interface MemoryControl {
 pendingTail():Promise<number>;
 resume():Promise<void>;
 /** Durable participant writes return local effects for the command's commit. */
 stop():Promise<()=>void>;
 counts():Promise<MemoryAutomaticWorkCounts>;
}
export interface MemoryControlDependencies {
 store:Pick<Store,'db'>;
 pipeline:Pick<MemoryPipeline,'cancel'>;
 lifecycle:Pick<MemoryLifecycle,'view'|'cancel'|'resumeAutomaticBacklog'|'revokeAutomaticRounds'>;
 executor:Pick<ExecutionEngine,'isActiveStep'|'deferLocalEffects'>;
 now?:()=>number;
}

function hostAutomaticJobs(db:MemoryControlDependencies['store']['db']){
 return db.all(`SELECT id,json->>'completedBatches' completed,
   CASE WHEN status='queued' AND (json->>'runningBatches')::int>0 THEN 'running' ELSE status END status
   FROM memory_jobs WHERE json->>'automatic'='true' AND status NOT IN ('completed','cancelled','superseded')`);
}

/** Memory owns its control projections and stop participants. MemoryAutomation
 * remains the command/transaction owner; ExecutionEngine owns local aborts. */
export function createMemoryControl({store,pipeline,lifecycle,executor,now=Date.now}:MemoryControlDependencies):MemoryControl {
 const {db}=store;
 const cancelledWork=async(automaticOnly=false)=>{
  let active=0;
  const automaticParents=new Set((await lifecycle.view()).extensions.filter(extension=>['extraction','consolidation'].includes(extension.id)&&extension.active&&!extension.active.manual).map(extension=>'lifecycle:'+extension.active!.id));
  for(const row of await db.all<{id:string;json:MemoryJob}>("SELECT b.id,j.json FROM memory_batches b JOIN memory_jobs j ON j.id=b.job_id WHERE j.status='cancelled'")){
   const job=row.json;
   if(executor.isActiveStep(String(row.id),true)&&(!automaticOnly||job.automatic||job.automaticGrant||job.automaticGrants?.length||automaticParents.has(job.importJobId!)))active++;
  }
  for(const extension of (await lifecycle.view()).extensions)if(['extraction','consolidation'].includes(extension.id)&&extension.active&&extension.status==='cancelled'&&(!automaticOnly||!extension.active.manual)&&executor.isActiveStep('lifecycle:'+extension.active.id,true))active++;
  return active;
 };
 return {
  pendingTail:async()=>{
   const jobs=Number((await db.get("SELECT count(*) n FROM memory_jobs WHERE status NOT IN ('completed','cancelled','superseded')"))!.n);
   const windows=(await lifecycle.view()).extensions.filter(extension=>['extraction','consolidation'].includes(extension.id)&&(extension.active||(extension.drainThrough??0)>extension.cursor)&&extension.status!=='cancelled').length;
   return jobs+windows+await cancelledWork();
  },
  resume:()=>lifecycle.resumeAutomaticBacklog(),
  stop:()=>executor.deferLocalEffects(async()=>{
   await db.run('UPDATE memory_input_authorizations SET revoked_at=$1 WHERE authorized AND revoked_at IS NULL',[new Date(now())]);
   await lifecycle.revokeAutomaticRounds();
   const sourceJobs=await db.all(`SELECT id FROM memory_jobs WHERE (json->>'automaticGrant' IS NOT NULL OR
      jsonb_array_length(json->'automaticGrants')>0) AND status NOT IN ('completed','cancelled','superseded')`);
   const ids=new Set([...sourceJobs,...await hostAutomaticJobs(db)].map(row=>String(row.id)));
   for(const id of ids)await pipeline.cancel(id,{cause:'authority'});
   for(const extension of (await lifecycle.view()).extensions)if(['extraction','consolidation'].includes(extension.id)&&extension.active&&!extension.active.manual)await lifecycle.cancel(extension.id,extension.active.id,{cause:'authority'});
  }),
  counts:async()=>{
   const authorizations=(await db.get("SELECT count(*) total,count(nullif(job_id,'')) claimed FROM memory_input_authorizations WHERE authorized AND revoked_at IS NULL"))!;
   const counts:MemoryAutomaticWorkCounts={queued:Number(authorizations.total)-Number(authorizations.claimed),running:0,checkpointed:0,resultUnknown:0};
   // This projection is also read while admitting model work during startup.
   // Full job details decrypt every batch and compute each queue position by
   // scanning all jobs. The transaction-maintained counters retain the same
   // effective status without opening private bodies or rebuilding that queue.
   const jobs=Number(authorizations.claimed)===0?[]:await db.all(`SELECT j.id,
     count(*) FILTER (WHERE b.status='completed') completed,
     CASE WHEN j.status='completed' AND bool_or(b.status='failed') THEN 'failed'
       WHEN j.status='completed' AND bool_or(b.status='superseded') THEN 'superseded'
       WHEN j.status='queued' AND bool_or(b.status='running') THEN 'running'
       ELSE j.status END status
     FROM (SELECT DISTINCT job_id FROM memory_input_authorizations WHERE authorized AND revoked_at IS NULL AND job_id!='') a
     LEFT JOIN memory_jobs j ON j.id=a.job_id LEFT JOIN memory_batches b ON b.job_id=j.id GROUP BY j.id`);
   for(const job of [...jobs,...await hostAutomaticJobs(db)]){
    if(!job.id)throw new StoreError('Memory job not found',404);
    if(['completed','cancelled','superseded'].includes(String(job.status)))continue;
    if(job.status==='running')counts.running++;else if(Number(job.completed)>0)counts.checkpointed++;else counts.queued++;
   }
   for(const extension of (await lifecycle.view()).extensions)if(['extraction','consolidation'].includes(extension.id)){
    const admitted=(extension.drainThrough??0)>extension.cursor;
    if(extension.active?.manual){if(admitted)counts.queued++;continue;}
    if(extension.status==='cancelled'||!extension.active&&!admitted)continue;
    if(extension.status==='running')counts.running++;else if(extension.active?.checkpoint)counts.checkpointed++;else counts.queued++;
   }
   counts.running+=await cancelledWork(true);return counts;
  },
 };
}
