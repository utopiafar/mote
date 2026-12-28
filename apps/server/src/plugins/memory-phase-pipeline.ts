import type {PluginLifecycle,StopReason} from '@mote/shared/plugin-contracts';
import type {FastifyInstance} from 'fastify';
import type {QueryInput} from '@mote/agent';
import {schedulePeriodicTask} from '../periodic-poller.js';
import type {QueryResult} from '@mote/shared';
import {MemoryPipeline,type MemoryPhasePorts,type MemoryPipelineOptions} from '../memory-pipeline.js';
import {reviewMemory,type MemoryDraftOrigin,type MemoryReviewInput,type PrepareMemoryReviewRequest} from '../memory-review.js';
import type {MemoryDeletions} from './memory-deletions.js';
import type {MemoryRecipeBinding,MemoryReviewStrategy} from '../memory-strategy-contract.js';
import type {MaterialStore} from '../materials.js';
import {installMemoryOwnerQuestions} from '../memory-owner-questions.js';
import type {MemoryOwnerContinuationPort,MemoryOwnerWorkView} from '../memory-owner-continuation.js';
import {registerMemoryRuntimeRoutes,type MemoryRuntimeRouteDependencies} from '../features/memory/runtime.js';
import {StoreError} from '../evidence-store.js';
import type {OwnerQuestionsPort} from './central-contracts.js';

export type MemoryPhasePipelineOptions=Omit<MemoryPipelineOptions,'phases'>&{readonly phases:Omit<MemoryPhasePorts,'review'>};
export interface MemoryPhaseReviewDependencies {
  readonly query:(input:QueryInput)=>Promise<QueryResult>;
  readonly prepareReviewRequest?:PrepareMemoryReviewRequest;
  readonly deletions?:MemoryDeletions;
  /** Exact current original/model snapshot for review freshness checks. */
  readonly snapshot?:(input:QueryInput,result:QueryResult)=>string|Promise<string>;
  readonly taskInstructions?:string;
}
export interface MemoryPhasePipelineDependencies {
  readonly pipeline:MemoryPhasePipelineOptions;
  readonly review:MemoryPhaseReviewDependencies;
  /** The shared owner-question ledger is read through its current port.
   * Declarations remain a Material concern. */
  readonly ownerQuestions?:OwnerQuestionsPort;
  readonly materials?:MaterialStore;
  /** Accepted source-input work enters the same pipeline; the owner runs the
   * admission poll and stops it on quiesce. */
  readonly scheduling?:{readonly automatic:boolean;readonly drain:()=>Promise<void>;readonly intervalMs?:number};
}
export type MemoryPhaseReview=(input:MemoryReviewInput,result:QueryResult,strategy?:MemoryReviewStrategy|null,draftOrigin?:MemoryDraftOrigin,recipe?:MemoryRecipeBinding)=>Promise<QueryResult>;
export interface MemoryPhasePipelinePort {
  readonly pipeline:MemoryPipeline;
  /** New independent reviews are admitted only while active. An accepted run
   * keeps its phase closure until quiesce/stop drains or fences it. */
  readonly review:MemoryPhaseReview;
}
export interface MemoryPhasePipelinePlatform extends PluginLifecycle {
  readonly port:MemoryPhasePipelinePort;
  readonly pipeline:MemoryPipeline;
  readonly ownerContinuations:MemoryOwnerContinuationPort;
  review:MemoryPhaseReview;
  /** Mount the Memory job/settings routes once; each request resolves this
   * activation instead of capturing a pipeline generation. */
  routes(app:FastifyInstance,dependencies:Omit<MemoryRuntimeRouteDependencies,'pipeline'|'readable'|'writable'>):void;
  close():Promise<void>;
}

const unavailable=()=>new StoreError('Memory phase pipeline is unavailable',503);

/** The owner-question provider's only continuation capability. It reads and
 * writes the phase pipeline's durable job/range state but cannot admit work,
 * retry, call a model or publish. */
export function createMemoryOwnerContinuations(pipeline:MemoryPipeline):MemoryOwnerContinuationPort {
  const view=async(id:string):Promise<MemoryOwnerWorkView>=>{
    const job=await pipeline.get(id);
    return {id:job.id,status:job.status,batches:job.batches.map(({id,evidenceRanges})=>({id,evidenceRanges}))};
  };
  const continuations:MemoryOwnerContinuationPort={
    read:view,
    scope:async(jobId,batchId,key,replay)=>{
      const {job,member,strategy}=await pipeline.ownerQuestionScope(jobId,batchId,key,replay),{id,modelProfileId,modelOverride,recipes,contextTime,timeZone,batchCharacters}=job;
      return {job:{id,modelProfileId,modelOverride,recipes,contextTime,timeZone,batchCharacters},member,strategy};
    },
    validateScopes:requests=>pipeline.validateOwnerQuestionScopes(requests),
    assertCurrent:(jobId,ref,ids)=>pipeline.assertOwnerContinuationCurrent(jobId,ref,ids),
    create:async input=>view((await pipeline.create(input)).id),
    link:(jobId,batchId,continuation,key)=>pipeline.continuedOwnerQuestion(jobId,batchId,continuation,key),
    closeGap:(jobId,batchId,key,reason)=>pipeline.closeOwnerQuestion(jobId,batchId,key,reason),
    wakeResolved:(jobId,continuationJobId)=>pipeline.wakeOwnerQuestion(jobId,continuationJobId),
    dependencies:ids=>pipeline.evidenceDependencies(ids),
    setQuestions:handler=>pipeline.setOwnerQuestionHandler(handler),
  };
  return Object.freeze(continuations);
}

/** Prepare constructs the phase pipeline and the owner-continuation port.
 * Start admits jobs, new reviews and the shared owner-question provider;
 * quiesce withdraws that provider before refusing new work while accepted runs
 * drain; stop drains/cancels the owned pipeline and leaves durable phase
 * checkpoints recoverable. */
export function createMemoryPhasePipeline(dependencies:MemoryPhasePipelineDependencies):MemoryPhasePipelinePlatform {
  let phase:'created'|'preparing'|'prepared'|'active'|'quiescing'|'stopped'='created';
  let pipeline:MemoryPipeline|undefined,continuations:MemoryOwnerContinuationPort|undefined,closing:Promise<void>|undefined;
  let disposeQuestions:(()=>Promise<void>)|undefined;
  let stopTimer:(()=>void)|undefined,draining=false;
  const mounted=new WeakSet<FastifyInstance>();
  const clearPoll=()=>{stopTimer?.();stopTimer=undefined;};
  const startPoll=()=>{
    const scheduling=dependencies.scheduling;
    if(!scheduling?.automatic||!scheduling.drain||stopTimer)return;
    stopTimer=schedulePeriodicTask(scheduling.intervalMs??5000,()=>{
      if(phase!=='active'||draining)return;
      draining=true;
      return scheduling.drain().catch(()=>{}).finally(()=>{draining=false;});
    });
  };
  const readable=()=>{
    if(!pipeline||!continuations||phase==='created'||phase==='stopped')throw unavailable();
    return {pipeline,continuations};
  };
  const active=()=>{
    if(phase!=='active')throw unavailable();
    return readable();
  };
  const runReview:MemoryPhaseReview=(input,result,strategy,draftOrigin,recipe)=>{
    readable();
    return reviewMemory(input,result,dependencies.review.query,{
      draftOrigin,strategy,recipe,deletions:dependencies.review.deletions,
      prepareReviewRequest:dependencies.review.prepareReviewRequest,
      snapshot:dependencies.review.snapshot?()=>dependencies.review.snapshot!(input,result):undefined,
      taskInstructions:dependencies.review.taskInstructions,
    });
  };
  const review:MemoryPhasePipelinePort['review']=async(input,result,strategy,draftOrigin,recipe)=>{
    active();
    return runReview(input,result,strategy,draftOrigin,recipe);
  };
  const close=()=>closing??=(async()=>{
    const owned=pipeline,withdrawQuestions=disposeQuestions;
    const errors:unknown[]=[];
    phase='stopped';clearPoll();
    pipeline=undefined;continuations=undefined;disposeQuestions=undefined;
    try{await withdrawQuestions?.();}catch(error){errors.push(error);}
    if(owned)try{await owned.close();}catch(error){errors.push(error);}
    if(errors.length)throw new AggregateError(errors,'Memory phase pipeline disposal failed');
  })().finally(()=>{closing=undefined;});
  const port:MemoryPhasePipelinePort=Object.freeze({get pipeline(){return readable().pipeline;},review});
  const platform:MemoryPhasePipelinePlatform=Object.freeze({
    port,
    get pipeline(){return readable().pipeline;},
    get ownerContinuations(){return readable().continuations;},
    review,
    routes(app:FastifyInstance,routes:Omit<MemoryRuntimeRouteDependencies,'pipeline'|'readable'|'writable'>){
      if(mounted.has(app))throw new StoreError('Memory runtime routes are already installed',409);
      if(phase==='created'||phase==='stopped')throw unavailable();
      mounted.add(app);
      registerMemoryRuntimeRoutes(app,{
        ...routes,pipeline:()=>readable().pipeline,
        readable:()=>phase==='prepared'||phase==='active'||phase==='quiescing',
        writable:()=>phase==='active',
      });
    },
    async prepare(){
      if(phase!=='created'&&phase!=='stopped')throw unavailable();
      phase='preparing';
      try{
        const owned=new MemoryPipeline({...dependencies.pipeline,phases:{...dependencies.pipeline.phases,review:runReview}});
        try{await owned.initialize();}catch(error){await owned.close();throw error;}
        pipeline=owned;continuations=createMemoryOwnerContinuations(owned);
        phase='prepared';
      }catch(error){
        pipeline=undefined;continuations=undefined;phase='stopped';
        throw error;
      }
    },
    async start(){
      if(phase!=='prepared'&&phase!=='quiescing')throw unavailable();
      const owned=readable().pipeline,current=readable().continuations;
      owned.start();
      try{
        if(dependencies.ownerQuestions&&dependencies.materials)disposeQuestions=await installMemoryOwnerQuestions({
          questions:dependencies.ownerQuestions,continuations:current,
          materials:dependencies.materials,store:dependencies.pipeline.store,query:dependencies.review.query,
        });
        phase='active';
        startPoll();
      }catch(error){
        phase='quiescing';
        await disposeQuestions?.();disposeQuestions=undefined;
        owned.quiesce();
        throw error;
      }
    },
    async quiesce(_reason?:StopReason){
      if(phase!=='active')return;
      phase='quiescing';clearPoll();
      // A withdrawn provider rejects a late reply before it can create a
      // continuation; the accepted pipeline work keeps draining.
      await disposeQuestions?.();disposeQuestions=undefined;
      pipeline?.quiesce();
    },
    async stop(_reason?:StopReason){await close();},
    dispose:close,close,
  });
  return platform;
}
export type MemoryPhasePipeline=ReturnType<typeof createMemoryPhasePipeline>;
