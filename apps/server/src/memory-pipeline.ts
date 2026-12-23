import {EXECUTION_POLICIES} from './execution-policy.js';
import {MEMORY_VISUAL_EVIDENCE_CONTRACT} from './memory-image-proof.js';
import {memoryImageGrants,memoryImageLocators,type MemoryImageLocator,type MemoryImageGrant} from './memory-image-grants.js';
import {memoryFeedbackBatchId,resolveMemoryFeedbackPlan,validMemoryFeedbackPlan,type MemoryFeedbackRequest,type MemoryFeedbackPlan} from './memory-feedback.js';
import {memoryWorkPackageSchema,memoryWorkInstruction,memoryTargetAnchor,readMemoryWorkCoverage,type MemoryWorkPackage,type MemoryWorkMember,type MemoryWorkCoverage,type MemoryOwnerQuestion,type MemoryWorkInspection} from './memory-work-contract.js';
import type {MaterialInputPin} from './material-readiness.js';
import {MemoryInputPlans,manualMemoryInputPlanSchema,type ManualMemoryInputPlanRequest,type ManualMemoryInputPlan,type MemoryPlanSummary,type MemoryRecipeProgress} from './memory-input-plans.js';
import {MemoryInputAdmission,type MemoryAdmitContext,type MemoryInputAdmissionOptions,type MemoryInputAdmissionPort,type MemoryReadyInputScope as ReadyInputScope} from './memory-input-admission.js';
import {automaticMemoryGrantSchema,type AutomaticMemoryGrant} from './memory-input-authorization.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionFailureReceipt,type ExecutionStep} from './execution-engine.js';
import {publishStepOperationChanges} from './operation-projection.js';
import {IDEAS_BASE_REVISION,MEMORY_RESULTS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,addEvidenceLinks} from './evidence-links.js';
import {deleteMemoryBatchLinks,onExecutionJobsDeleted,onMemoryBatchChanged,onMemoryJobChanged} from './retirement-hooks.js';
import {finalizeIdentityReprocessBatch} from './owner-identity-reprocess.js';
import {failureContext,isProviderQuotaWait,recoverableProviderFailure,retainFailureContext} from './execution-failures.js';
import {withExecutionCancellation} from './execution-cancellation.js';
import {moteText,requestLocale} from './i18n.js';
import type {Locale} from '@mote/shared/i18n';
import {AgentProviderError,AgentResponseError,AgentTimeoutError,type QueryInput} from '@mote/agent';
import {memoryProfile,memoryRangeSelectionProfile} from './memory-profiles.js';
import {conversationMemoryInstruction} from './conversation-memory.js';
import {MemoryStrategies} from './memory-strategies.js';
import {defaultMemoryReviewStrategy} from './memory-integration-policy.js';
import {memoryStrategyRefSchema,memoryStrategyPin,memoryCandidateOutputContract,type MemoryWorkContract,type MemoryStrategyRef,type MemoryRecipeBinding,type MemoryReviewStrategy} from './memory-strategy-contract.js';
import {randomUUID} from 'node:crypto';
import {scheduleNextTick,yieldTurn} from './event-loop-yield.js';
import {z} from 'zod';
import type {DatabaseSync} from 'node:sqlite';
import {modelProfileIdSchema} from './model-settings.js';
import {ProviderFailure,executionEnvelope,type AmbientContext,type ContentHash,type DraftCacheKey,type ExecutionEnvelope,type QueryResult,type RecipePin,type TaskWaitReason} from '@mote/shared';
import {computeContentHash,computeDraftCacheKey,computeInputStamp} from '@mote/shared/fingerprints';
import type {AmbientContextResolver} from './ambient-context.js';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {installSchemaPlan} from './schema-installation.js';
import {MemoryStore,MemoryOutputValidationError,MEMORY_EXTRACTION_PROMPT,MEMORY_SKILL_VERSION,memoryEvidenceFingerprint,type EvidenceRange} from './memory.js';

import type {MemoryValidationDetails} from './memory-validation.js';
import type {ModelConfiguration} from './model-configuration.js';
import {memoryReviewReceipt,memoryReviewQuestion,memoryReviewRequestSuffix,memoryReviewSupportsEdits,type MemoryDraftOrigin,type MemoryReviewInput} from './memory-review.js';
import {memoryRequestSizer,type MemoryRequestCapacity} from './memory-request-budget.js';
import type {Memory} from './memory-schema.js';
import {memoryReviewReceiptSchema,type MemoryReviewReceipt} from './memory-schema.js';
import {MemoryPhaseOutputs} from './memory-phase-outputs.js';
import {memoryReadRanges,assertMemoryTargetSupport,mergeMemoryReadRanges,retainedMemoryReadReceipt} from './memory-read-context.js';
import type {MemoryOwnerPublication} from './features/memory/publication.js';
import type {MemoryOwnerContinuationView,MemoryOwnerQuestionHandler,MemoryOwnerScopeValidationRequest} from './memory-owner-continuation.js';

export type MemoryValidationFailure={at:string;code:string;phase:'extract'|'review';attempt?:number;runId?:string;details?:MemoryValidationDetails};
export type MemoryValidationFailureEvent=MemoryValidationFailure&{jobId:string;batchId:string;batchIndex:number};

type Chunk=EvidenceRange&{materialInputFingerprints?:string[];strategy?:MemoryRecipeBinding;reviewFingerprint?:string;profile?:'personal'|'coding';profileVersion?:string;group?:string;contextOnly?:true;fingerprint:string;key:string};
export type MemoryBatch={contextFeedbackChildId?:string;failureReceipt?:ExecutionFailureReceipt;workContract?:MemoryWorkContract;evaluation?:{workContract:MemoryWorkContract;selectedCandidates:number;assessedTargets:number;incompleteTargets:number;reviewRunId?:string;resultHash:string;checkedAt:string};generationContract?:string;replanRound?:number;feedbackRound?:number;feedbackWorkId?:string;workerGoal?:string;workerInstruction?:string;contextRanges?:EvidenceRange[];coverage?:MemoryWorkMember[];reviewReceipt?:MemoryReviewReceipt;supersededBy?:string[];strategy?:MemoryRecipeBinding;configuration?:ModelConfiguration;id:string;index:number;status:'pending'|'running'|'completed'|'failed'|'superseded';evidenceRanges:EvidenceRange[];attempts:number;memoryIds:string[];availableAt?:number;errorCode?:string;validationFailures?:MemoryValidationFailure[];phase?:'extract'|'review';stage?:string;startedAt?:string;lastActivityAt?:string;execution?:ExecutionEnvelope};
type BatchInputScope={planIds?:string[];materialInputs:MaterialInputPin[];materialRefs:Record<string,string>};
type StoredBatch=MemoryBatch&BatchInputScope&{readRanges?:EvidenceRange[];extractionConfiguration?:ModelConfiguration;splitForCapacityRetry?:true;autoSplitDepth?:number;transitionStamp?:string;feedbackOnly?:boolean;contextFeedbackChildId?:string;artifactRefs?:{id:string;revision:string}[];chunks:Chunk[];contextChunks?:Chunk[];skillVersion?:string;resourceEvidenceIds?:string[]};
type EvidenceSnapshot=ReadonlyMap<string,ReturnType<MemoryStore['readEvidence']>[number]>;
type MemorySizingSnapshot={images:ReadonlyMap<string,MemoryImageLocator>;grants:MemoryImageGrant[];batches:StoredBatch[];members:Map<string,MemoryWorkMember>};
export type MemoryJob={failureReceipt?:ExecutionFailureReceipt;priorValidationFailure?:(MemoryValidationFailure&{batchId:string;batchIndex:number});supersededBatches?:number;waitReason?:TaskWaitReason;workContract?:MemoryWorkContract;continuationOf?:string;cancellationCause?:'authority'|'owner';authorizedChunks:Chunk[];activationRequired:boolean;automatic?:true;inputPlanVersion:1;inputPlans:MemoryPlanSummary;recipeProgress:MemoryRecipeProgress[];materialInputs:MaterialInputPin[];batchCharacters:number;automaticGrant?:AutomaticMemoryGrant;automaticGrants?:AutomaticMemoryGrant[];workPackage?:MemoryWorkPackage;contextTime:string;recipes?:MemoryStrategyRef[];configuration?:ModelConfiguration;artifactRefs?:{id:string;revision:string}[];materialRefs:Record<string,string>;language:Locale;id:string;modelProfileId?:string;modelOverride?:string;importJobId?:string;originKey?:string;timeZone?:string;status:'queued'|'running'|'completed'|'failed'|'waiting_for_model'|'waiting_for_input'|'cancelled'|'paused'|'pausing'|'superseded';createdAt:string;updatedAt:string;evidenceIds:string[];skillVersion:string;totalBatches:number;completedBatches:number;failedBatches:number;skippedChunks:number;memoryIds:string[];memoryCount:number;availableAt?:number;errorCode?:string;queuePosition?:number;runningBatches?:number;pendingBatches?:number;lastSavedAt?:string;execution?:ExecutionEnvelope};
export type MemoryJobDetail=MemoryJob&{batches:MemoryBatch[]};
export type MemoryJobState=Pick<MemoryJob,'id'|'status'|'waitReason'|'errorCode'|'availableAt'>;
/** Structured wait reason derived from a job's waiting status and error code. */
export function memoryJobWaitReason(status:MemoryJob['status'],errorCode?:string):TaskWaitReason|undefined {
  if(status==='waiting_for_input')return errorCode==='memory_owner_input_required'?'owner_question':'dependency';
  if(status==='waiting_for_model')return 'model_config';
  if(status==='paused'||status==='pausing')return 'paused_auth';
  return undefined;
}
const schedulingFields=['status','waitReason','errorCode','availableAt','totalBatches','completedBatches','failedBatches','runningBatches','pendingBatches'] as const;
type MemorySchedulingState=Pick<MemoryJob,'id'|typeof schedulingFields[number]>;
export type MemoryPipelineQuery={processingImages?:QueryInput['processingImages'];memoryReviewQuestion?:string;memoryReviewRepair?:string;taskContext?:QueryInput['taskContext'];ambientContext?:AmbientContext;processingMaterialInputs?:QueryInput['processingMaterialInputs'];processingEvidence?:QueryInput['processingEvidence'];contextTime?:string;signal?:AbortSignal;language?:Locale;modelProfileId?:string;modelOverride?:string;modelSessionId?:string;evidenceReadRangeFormat?:QueryInput['evidenceReadRangeFormat'];question:string;skill:'memory-extraction'|'coding-memory'|'memory-strategy';responseMode:'memory-extraction';structuredAnswer?:QueryInput['structuredAnswer'];evidenceAnchors?:QueryInput['evidenceAnchors'];evidenceIds:string[];evidenceRanges:EvidenceRange[];evidenceReadRanges?:EvidenceRange[];timeZone?:string;validateOutput?:QueryInput['validateOutput'];onProgress?:QueryInput['onProgress'];onTrace?:QueryInput['onTrace'];traceContext?:QueryInput['traceContext']};
export type ConversationPreparation={generationContract:string;memoryWork?:{package:{goal:string;instruction:string};members:MemoryWorkMember[];contextMembers:MemoryWorkMember[];authorizedMembers:MemoryWorkMember[];history:MemoryWorkInspection[];workContract:MemoryWorkContract;instruction:string};candidatePolicy?:{prompt:string;profile:'personal'|'coding';fingerprint:string};job:MemoryJob;ranges:EvidenceRange[];materialRefs:Record<string,string>;materialInputs:MaterialInputPin[];signal:AbortSignal;parentGrant:{stepId:string;fence:string}};
export interface MemoryModelSelection {
  capacity?:(profileId?:string,modelOverride?:string)=>MemoryRequestCapacity|undefined;
  configuration?:(profileId?:string,modelOverride?:string)=>ModelConfiguration;
  model:(profileId?:string)=>string;
  configured:(profileId?:string)=>boolean;
}
export interface MemoryPhasePorts {
  /** Default non-recipe review policy when `review` is wired: 'direct' skips the
   * second LLM call and publishes Host-validated extraction via direct-extraction@1;
   * 'independent' runs a separate reviewer LLM pass. Explicit recipes override this. */
  defaultReviewMode?:'direct'|'independent';
  understand?:(input:ConversationPreparation)=>Promise<{id:string;revision:string}[]|undefined>;
  onValidationFailure?:(event:MemoryValidationFailureEvent)=>void;
  review?:(input:MemoryPipelineQuery&Pick<MemoryReviewInput,'resumeReviewFromExtraction'>,result:QueryResult,strategy?:MemoryReviewStrategy|null,draftOrigin?:MemoryDraftOrigin,recipe?:MemoryRecipeBinding)=>Promise<QueryResult>;
  query:(input:MemoryPipelineQuery)=>Promise<QueryResult>;
  skillVersion?:string;
}
export type MemoryPipelineOptions={allowQueryImages?:()=>boolean;ambientContext?:AmbientContextResolver;models:MemoryModelSelection;phases:MemoryPhasePorts;onPublished?:(step:ExecutionStep,memories:readonly import('./memory-schema.js').Memory[],job:MemoryJob)=>void;assertIntegrationAuthority?:()=>void;withIntegrationAuthority?:<T>(id:string,manual:boolean,evidenceIds:string[],task:()=>Promise<T>)=>Promise<T>;integrationReadInput?:(cards:readonly Memory[])=>Pick<QueryInput,'processingImages'|'processingMaterialInputs'|'processingEvidence'>;assertIntegrationReadable?:(cards:readonly Memory[])=>void;admission?:MemoryInputAdmissionOptions;ownerPublication?:MemoryOwnerPublication;strategies?:MemoryStrategies;executor?:ExecutionEngine;concurrency?:()=>number;store:Store;memories:MemoryStore;batchCharacters?:number|(()=>number)};

type EvaluatedBatchOutput={contextReadChunks?:Chunk[];workContract?:MemoryWorkContract;feedbackPlan?:MemoryFeedbackPlan;coverage?:MemoryWorkCoverage;strategy?:MemoryRecipeBinding;result:QueryResult;reviewReceipt?:MemoryReviewReceipt;model:string;profile:'personal'|'coding';skillVersion:string;ranges:EvidenceRange[];chunks:Chunk[]};
type BatchOutput={transportBatches:StoredBatch[];chunkSplits?:Map<string,Chunk[]>}|EvaluatedBatchOutput;
type BudgetPlan={batches:StoredBatch[];chunkSplits:Map<string,Chunk[]>};

function expandChunkSplits(chunks:Chunk[],splits:ReadonlyMap<string,Chunk[]>):Chunk[]{
  if(!splits.size)return chunks;
  const seen=new Set<string>();
  const out:Chunk[]=[];
  const expand=(chunk:Chunk):void=>{
    const parts=splits.get(chunk.key);
    if(parts){for(const part of parts)expand(part);return;}
    if(!seen.has(chunk.key)){seen.add(chunk.key);out.push(chunk);}
  };
  for(const chunk of chunks)expand(chunk);
  return out;
}

function memoryReadRangeKey({id,offset,length}:EvidenceRange){
  return JSON.stringify([id,offset,length]);
}

/** Jobs reference originals. Validated drafts have a separate private, dependency-bound stage store. */
export function decodeMemoryJob<T extends MemoryJob=MemoryJob>(json:string):T {
  const {private:_body,privateRetired:retired,...value}=JSON.parse(json);
  if(retired&&value.workPackage){value.workPackage.goal=moteText('整理所选资料的记忆');value.workPackage.instruction='Previously authorized input was retired; require current authorization before processing.';}
  return value as T;
}
export function encodeMemoryJob(job:Pick<MemoryJob,'workPackage'>,retired=false):string {
  const value:any=structuredClone(job);delete value.private;delete value.privateRetired;
  if(value.workPackage&&retired){const {goal:_g,instruction:_i,...metadata}=value.workPackage;value.workPackage=metadata;value.privateRetired=true;}
  return JSON.stringify(value);
}
export function decodeMemoryBatch<T extends MemoryBatch=MemoryBatch>(json:string):T {
  const {private:_body,privateRetired:retired,...value}=JSON.parse(json);
  if(retired){delete value.workerGoal;delete value.workerInstruction;value.coverage?.forEach((row:{reason?:unknown;contextRefs?:unknown;question?:unknown;attributionContext?:unknown})=>{delete row.reason;delete row.contextRefs;delete row.question;delete row.attributionContext;});}
  return value as T;
}
export function encodeMemoryBatch(batch:MemoryBatch,retired=false):string {
  const value:any=structuredClone(batch);delete value.private;delete value.privateRetired;
  if(retired){value.coverage?.forEach((row:{reason?:unknown;contextRefs?:unknown;question?:unknown;attributionContext?:unknown})=>{delete row.reason;delete row.contextRefs;delete row.question;delete row.attributionContext;});delete value.workerGoal;delete value.workerInstruction;value.privateRetired=true;}
  return JSON.stringify(value);
}

export class MemoryPipeline {
  /** Owner publication remains on the pipeline bridge until its routes move to
   * a domain contribution. */
  get ownerPublication(){return this.options.ownerPublication;}
  assertIntegrationReadable(cards:readonly Memory[]){this.options.assertIntegrationReadable?.(cards);}
  assertIntegrationAuthority(){this.options.assertIntegrationAuthority?.();}
  withIntegrationAuthority<T>(id:string,manual:boolean,evidenceIds:string[],task:()=>Promise<T>){return this.options.withIntegrationAuthority?.(id,manual,evidenceIds,task)??task();}
  integrationReadInput(cards:readonly Memory[]){return this.options.integrationReadInput?.(cards)??{};}
  private phaseOutputs!:MemoryPhaseOutputs;
  private ownerQuestions?:MemoryOwnerQuestionHandler;
  setOwnerQuestionHandler(handler?:MemoryOwnerQuestionHandler){this.ownerQuestions=handler;}
  /** Current read/continuation authority; models never receive this control plane. */
  ownerQuestionScope(jobId:string,batchId:string,key:string){
    const job=this.storedJob(jobId),batch=this.batch(batchId);
    if(job.cancellationCause==='owner'||['paused','pausing'].includes(job.status)||job.status==='cancelled'&&job.cancellationCause!=='authority')throw new StoreError('Memory owner question work changed',409);
    const covered=batch.coverage?.find(value=>value.anchorKey===key);
    const matched=covered?batch.chunks.filter(value=>value.id===covered.id&&value.offset===covered.offset&&value.length===covered.length):[];
    const targetChunks=matched.length?matched:batch.chunks;
    const targetIds=[...new Set(targetChunks.map(value=>value.id))];
    const currentEvidence=new Map(this.options.memories.readCurrentEvidence(targetIds).map(record=>[record.id,record]));
    if(matched.length&&!matched.some(value=>currentEvidence.has(value.id)))throw new StoreError('Memory owner question evidence changed',409);
    const snapshot=targetIds.every(id=>currentEvidence.has(id))?currentEvidence:undefined;
    const member=this.workMembers(job,batch,targetChunks,snapshot).find(value=>value.anchorKey===key);
    if(!member)throw new StoreError('Memory owner question work changed',409);
    const chunk=targetChunks.find(value=>value.id===member.id&&value.offset===member.offset&&value.length===member.length);
    const currentRecord=chunk?currentEvidence.get(chunk.id):undefined;
    if(!chunk||!currentRecord||memoryEvidenceFingerprint(currentRecord)!==chunk.fingerprint)throw new StoreError('Memory owner question evidence changed',409);
    const grants=job.automaticGrants??(job.automaticGrant?[job.automaticGrant]:[]);
    if(grants.length){
      const selected=grants.filter(grant=>grant.sourceId===member.sourceId&&grant.inputKey===member.inputKey&&grant.scope===member.scope);
      if(!selected.length)throw new StoreError('Memory owner question grant changed',409);
      this.assertAutomatic({...job,automaticGrant:undefined,automaticGrants:selected});
    }
    this.assertConfiguration(job);this.assertStrategies(batch);
    const scope=this.batchScope(job,batch),inputs=scope.materialInputs.filter(pin=>pin.evidenceIds.includes(member.id));
    for(const id of batch.planIds??[]){const plan=this.inputPlans.get(id);if(plan?.resolvedInput?.evidenceIds.includes(member.id)&&!this.inputAdmission.sourceCurrent(plan.sourcePin,plan.materialId))throw new StoreError('Memory owner question original selection changed',409);}
    this.inputAdmission.admit([member.id],scope.materialRefs[member.id]?{[member.id]:scope.materialRefs[member.id]}:{},job.modelProfileId,inputs,[],{currentEvidence});
    return {job,member,strategy:batch.strategy};
  }
  /** Request-scoped batch validation for paged owner-question reads. Reuses
   * parsed jobs/batches, evidence reads, material refs and policy checks only
   * within this synchronous call; write paths still run live single checks. */
  validateOwnerQuestionScopes(requests:readonly MemoryOwnerScopeValidationRequest[]):boolean[]{
    const results=new Array<boolean>(requests.length).fill(false);
    if(!requests.length)return results;
    const jobs=new Map<string,MemoryJob|null>();
    const batches=new Map<string,StoredBatch|null>();
    const getJob=(id:string)=>{
      if(jobs.has(id))return jobs.get(id)!;
      let job:MemoryJob|null=null;
      try{job=this.storedJob(id);}catch{}
      jobs.set(id,job);
      return job;
    };
    const getBatch=(id:string)=>{
      if(batches.has(id))return batches.get(id)!;
      let batch:StoredBatch|null=null;
      try{batch=this.batch(id);}catch{}
      batches.set(id,batch);
      return batch;
    };
    type Prepared={index:number;req:MemoryOwnerScopeValidationRequest;job:MemoryJob;batch:StoredBatch;matched:Chunk[];targetChunks:Chunk[]};
    const prepared:Prepared[]=[];
    const neededChunkIds=new Set<string>();
    for(let i=0;i<requests.length;i++){
      const req=requests[i]!;
      const job=getJob(req.jobId),batch=getBatch(req.batchId);
      if(!job||!batch)continue;
      if(job.cancellationCause==='owner'||['paused','pausing'].includes(job.status)||job.status==='cancelled'&&job.cancellationCause!=='authority')continue;
      const covered=batch.coverage?.find(value=>value.anchorKey===req.key);
      const matched=covered?batch.chunks.filter(value=>value.id===covered.id&&value.offset===covered.offset&&value.length===covered.length):[];
      const targetChunks=matched.length?matched:batch.chunks;
      for(const chunk of targetChunks)neededChunkIds.add(chunk.id);
      prepared.push({index:i,req,job,batch,matched,targetChunks});
    }
    if(!prepared.length)return results;
    const allIds=[...neededChunkIds];
    const currentEvidence=new Map(this.options.memories.readCurrentEvidence(allIds).map(record=>[record.id,record]));
    const images=memoryImageLocators(this.store,allIds);
    const materialRefs=this.inputAdmission.currentMaterialRefs(allIds);
    const fingerprints=new Map<string,string>();
    const fingerprintOf=(id:string)=>{
      let fp=fingerprints.get(id);
      if(fp===undefined){
        const rec=currentEvidence.get(id);
        if(!rec)return;
        fp=memoryEvidenceFingerprint(rec);
        fingerprints.set(id,fp);
      }
      return fp;
    };
    const configChecked=new Map<string,boolean>();
    const resolvedStrategies=new Set<string>();
    const batchStrategiesChecked=new Map<string,boolean>();
    let defaultReviewChecked=false;
    let defaultReviewFingerprint:string|undefined;
    const checkStrategies=(batch:StoredBatch)=>{
      const cached=batchStrategiesChecked.get(batch.id);
      if(cached!==undefined)return cached;
      let ok=true;
      try{
        for(const chunk of batch.chunks){
          if(chunk.strategy){
            const key=JSON.stringify(chunk.strategy);
            if(resolvedStrategies.has(key))continue;
            try{this.strategies.resolvePinned(chunk.strategy);resolvedStrategies.add(key);}
            catch{throw new ExecutionFailure('permanent','memory_strategy_unavailable');}
          }else if(chunk.reviewFingerprint!==undefined){
            if(!defaultReviewChecked){
              defaultReviewChecked=true;
              defaultReviewFingerprint=this.options.phases.review&&this.options.phases.defaultReviewMode!=='direct'?memoryStrategyPin(defaultMemoryReviewStrategy).fingerprint:undefined;
            }
            if(chunk.reviewFingerprint!==defaultReviewFingerprint)throw new ExecutionFailure('stale','memory_strategy_changed');
          }
        }
      }catch{ok=false;}
      batchStrategiesChecked.set(batch.id,ok);
      return ok;
    };
    const checkConfiguration=(job:MemoryJob)=>{
      if(!job.configuration||!this.options.models.configuration)return true;
      const key=JSON.stringify([job.modelProfileId??null,job.modelOverride??null,job.configuration.fingerprint]);
      const cached=configChecked.get(key);
      if(cached!==undefined)return cached;
      let ok=true;
      try{this.assertConfiguration(job);}catch{ok=false;}
      configChecked.set(key,ok);
      return ok;
    };
    const automaticChecked=new Map<string,boolean>();
    const planSourceChecked=new Map<string,boolean>();
    const admitContext:MemoryAdmitContext={currentEvidence,materialRefs,materialAllowed:new Map(),evidenceAllowed:new Map(),selections:new Map()};
    const membersByJob=new Map<string,Map<string,MemoryWorkMember>>();

    for(const item of prepared){
      const {index,req,job,batch,matched,targetChunks}=item;
      try{
        if(matched.length&&!matched.some(value=>currentEvidence.has(value.id)))continue;
        const snapshot=targetChunks.every(value=>currentEvidence.has(value.id))?currentEvidence:undefined;
        let jobMembers=membersByJob.get(job.id);
        if(!jobMembers){jobMembers=new Map();membersByJob.set(job.id,jobMembers);}
        const member=this.workMembers(job,batch,targetChunks,snapshot,snapshot?{images,grants:[],batches:[],members:jobMembers}:undefined).find(value=>value.anchorKey===req.key);
        if(!member||member.fingerprint!==req.fingerprint||member.materialRef!==req.materialRef)continue;
        const chunk=targetChunks.find(value=>value.id===member.id&&value.offset===member.offset&&value.length===member.length);
        if(!chunk||fingerprintOf(chunk.id)!==chunk.fingerprint)continue;
        const grants=job.automaticGrants??(job.automaticGrant?[job.automaticGrant]:[]);
        if(grants.length){
          const selected=grants.filter(grant=>grant.sourceId===member.sourceId&&grant.inputKey===member.inputKey&&grant.scope===member.scope);
          if(!selected.length)continue;
          const autoKey=JSON.stringify([job.id,selected]);
          let autoOk=automaticChecked.get(autoKey);
          if(autoOk===undefined){
            autoOk=true;
            try{this.assertAutomatic({...job,automaticGrant:undefined,automaticGrants:selected});}catch{autoOk=false;}
            automaticChecked.set(autoKey,autoOk);
          }
          if(!autoOk)continue;
        }
        if(!checkConfiguration(job)||!checkStrategies(batch))continue;
        const scope=this.batchScope(job,batch),inputs=scope.materialInputs.filter(pin=>pin.evidenceIds.includes(member.id));
        let plansOk=true;
        for(const id of batch.planIds??[]){
          const plan=this.inputPlans.get(id);
          if(plan?.resolvedInput?.evidenceIds.includes(member.id)){
            let current=planSourceChecked.get(id);
            if(current===undefined){current=this.inputAdmission.sourceCurrent(plan.sourcePin,plan.materialId);planSourceChecked.set(id,current);}
            if(!current){plansOk=false;break;}
          }
        }
        if(!plansOk)continue;
        this.inputAdmission.admit([member.id],scope.materialRefs[member.id]?{[member.id]:scope.materialRefs[member.id]}:{},job.modelProfileId,inputs,[],admitContext);
        results[index]=true;
      }catch{}
    }
    return results;
  }
  /** A saved owner reply may await fresh derived inputs. Validate authority and
   * the current originals here; the execution engine admits recipe dependencies. */
  assertOwnerContinuationCurrent(jobId:string,ref:string,ids:readonly string[]){
    const job=this.storedJob(jobId);
    if(job.cancellationCause==='owner'||['cancelled','paused','pausing','superseded'].includes(job.status))throw new StoreError('Memory continuation unavailable',409);
    this.assertAutomatic(job);this.assertConfiguration(job);
    for(const recipe of job.recipes??[])this.strategies.resolve(recipe);
    const materialId=job.materialInputs.find(pin=>pin.evidenceIds.some(id=>ids.includes(id)))?.materialId??this.store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id='me:'||? AND kind='material_evidence'").get(ids[0])?.material_id;
    if(!materialId||!this.inputAdmission.planAllowed(String(materialId),job.modelProfileId))throw new StoreError('Memory continuation authorization changed',409);
    for(const id of ids)if(this.inputAdmission.currentMaterialRef(id)!==ref||!this.options.memories.isCurrentEvidence(id)||!this.inputAdmission.evidenceAllowed(id,job.modelProfileId))throw new StoreError('Memory continuation originals changed',409);
  }
  /** Close one reviewed gap without certifying an owner identity or repeating model work. */
  closeOwnerQuestion(jobId:string,batchId:string,key:string,reason?:string){
    if(!this.store.db.prepare('SELECT 1 FROM memory_batches WHERE id=?').get(batchId))return;
    const batch=this.batch(batchId),member=batch.coverage?.find(value=>value.anchorKey===key);
    if(member&&member.state==='needs_owner_input'){
      member.state=member.memoryIds.length?'checked':'no_candidates';
      delete member.question;
      member.reason=reason??'Owner left this attribution unknown; current evaluation ended.';
      this.saveBatch(batch);
      const chunk=batch.chunks.find(value=>value.id===member.id&&value.offset===member.offset&&value.length===member.length);
      if(chunk)this.store.db.prepare('INSERT OR IGNORE INTO memory_checkpoints VALUES(?,?,?)').run(chunk.key,chunk.id,new Date().toISOString());
    }
    if(!this.store.db.isTransaction)this.wakeOwnerQuestion(jobId);
  }
  /** The old execution stays immutable; a user-authorized current snapshot replaces its gap. */
  continuedOwnerQuestion(jobId:string,batchId:string,continuation:MemoryOwnerContinuationView,memberKey:string){
    const batch=this.batch(batchId),member=batch.coverage?.find(value=>value.anchorKey===memberKey);
    if(!member)throw new StoreError('Memory owner question range changed',409);
    const materialId=this.store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id='me:'||? AND kind='material_evidence'").get(member.id)?.material_id;
    if(!materialId)throw new StoreError('Memory owner question material changed',409);
    for(const row of this.store.db.prepare('SELECT id FROM memory_batches WHERE job_id=?').all(jobId)){
      const affected=this.batch(String(row.id));let changed=false;
      for(const entry of affected.coverage??[]){
        const anchor=this.store.db.prepare("SELECT item_id AS material_id,json_extract(metadata_json,'$.block_id') AS block_id FROM material_state WHERE id='me:'||? AND kind='material_evidence'").get(entry.id);if(anchor?.material_id!==materialId)continue;
        const replacements=continuation.batches.filter(child=>child.evidenceRanges.some(range=>this.store.db.prepare("SELECT json_extract(metadata_json,'$.block_id') AS block_id FROM material_state WHERE id='me:'||? AND kind='material_evidence'").get(range.id)?.block_id===anchor.block_id&&range.offset<entry.offset+entry.length&&range.offset+range.length>entry.offset));
        if(!replacements.length)throw new StoreError('Memory continuation does not replace its authorized range',409);
        entry.continuationBatchIds=[...new Set([...(entry.continuationBatchIds??[]),...replacements.map(child=>child.id)])];entry.state=entry.memoryIds.length?'checked':'no_candidates';delete entry.question;changed=true;
      }
      if(changed){affected.status='completed';delete affected.errorCode;this.saveBatch(affected);}
    }
    const child=this.storedJob(continuation.id);if(child.continuationOf&&child.continuationOf!==jobId)throw new StoreError('Memory continuation parent changed',409);child.continuationOf=jobId;this.saveJob(child);
    if(!this.store.db.isTransaction)this.wakeOwnerQuestion(jobId,continuation.id);
  }
  readonly strategies:MemoryStrategies;
  readonly inputs:MemoryInputAdmissionPort;
  private inputAdmission:MemoryInputAdmission;
  private inputPlans:MemoryInputPlans;
  private active=new Map<string,Promise<MemoryJobDetail>>();
  private dirtyJobs=new Set<string>();
  private batchTransitions=new Map<string,Map<string,Set<string>>>();
  readonly engine:ExecutionEngine;
  private owned:boolean;
  private completions=new Map<string,{resolve:(job:MemoryJobDetail)=>void;reject:(error:unknown)=>void}>();
  private scheduled=false;
  private terminalPreparationCursor='';
  private terminalPreparationCursorReady=false;
  private terminalPreparationChanges=-1;
  isActive(id:string):boolean{return this.active.has(id);}
  /** Coalesce completion observers on the next loop turn, then fill slots. */
  wake(){this.engine.localEffect(()=>{if(this.scheduled)return;this.scheduled=true;scheduleNextTick(()=>{this.scheduled=false;this.settle();if(!this.closed)void this.engine.tick().catch(error=>{for(const done of this.completions.values())done.reject(error);this.completions.clear();this.active.clear();this.dirtyJobs.clear();});});});}
  private settle(ids?:Iterable<string>){
    const targets=ids!==undefined?[...ids]:this.closed?[...this.active.keys()]:[...this.dirtyJobs].filter(id=>this.active.has(id));
    if(ids===undefined)this.dirtyJobs.clear();
    else for(const id of targets)this.dirtyJobs.delete(id);
    for(const id of targets){
      if(!this.active.has(id))continue;
      const job=this.refreshJob(id);
      if(Number(job.runningBatches)===0&&!this.inputBusy(id)&&(this.closed||['paused','cancelled','waiting_for_model','waiting_for_input','completed','failed','superseded'].includes(job.status)||Number(job.pendingBatches)===0)){
        const done=this.completions.get(id);this.completions.delete(id);this.active.delete(id);done?.resolve(this.get(id));
      }
    }
  }
  private inputBusy(id:string){return !this.closed&&Boolean(this.store.db.prepare("SELECT 1 FROM memory_input_plans p JOIN jobs e ON e.id=p.id WHERE p.job_id=? AND (e.state='running' OR (e.state='waiting' AND e.available_at<=?)) LIMIT 1").get(id,Date.now()));}
  private queuePosition(id:string){const row=this.store.db.prepare("SELECT count(*) n FROM memory_jobs INDEXED BY memory_jobs_queue_status WHERE json_extract(json,'$.status') IN ('queued','running') AND rowid<=(SELECT rowid FROM memory_jobs WHERE id=?)").get(id);return Number(row?.n)||undefined;}
  private steps(id:string){return this.store.db.prepare("SELECT id FROM jobs WHERE operation_id=? AND (kind IN ('memory.batch','memory.input') OR kind LIKE 'memory.phase.%')").all('memory:'+id).map(row=>String(row.id));}
  pause(id:string){const job=this.storedJob(id);if(['queued','running','waiting_for_input'].includes(job.status)){job.status=Number(this.counts(id).running)>0?'pausing':'paused';job.waitReason='paused_auth';this.saveJob(job);this.wake();}return this.get(id);}
  resume(id:string){
    const db=this.store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    let resumed=false;
    try{
      const job=this.storedJob(id);
      if(job.status==='cancelled')throw new StoreError('Cancelled memory jobs cannot be resumed',409);
      if(job.status==='paused'||job.status==='pausing'){
        job.status='queued';delete job.waitReason;this.saveJob(job);resumed=true;
      }
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
    if(resumed){
      for(const plan of this.inputPlans.list(id)){
        const step=this.engine.get(plan.id);
        if(step?.state==='waiting'||step?.state==='blocked'&&['paused','pausing'].includes(step.error??''))this.engine.retry(plan.id,false);
      }
      this.prepareJob(id,this.storedJob(id));void this.run(id).catch(()=>{});this.wake();
    }
    return this.get(id);
  }
  cancel(id:string,options?:{cause:'authority'}){
    const cause=options?.cause??'owner',pending=[id],seen=new Set<string>(),stopped:string[]=[],db=this.store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    let afterCommit:()=>void;
    try{
      afterCommit=this.engine.deferLocalEffects(()=>{
        while(pending.length){
          const current=pending.pop()!;if(seen.has(current))continue;seen.add(current);const job=this.storedJob(current);
          if(!['completed','cancelled','superseded'].includes(job.status)){job.status='cancelled';job.cancellationCause=cause;delete job.waitReason;this.saveJob(job);stopped.push(current);}
          else if(cause==='owner'&&job.cancellationCause!=='owner'){job.cancellationCause='owner';this.saveJob(job);}
          // An owner's explicit stop covers admitted children of this operation.
          // Original grant withdrawal never revokes a later explicit owner reply.
          if(cause==='owner')for(const child of db.prepare("SELECT id FROM memory_jobs WHERE json_extract(json,'$.continuationOf')=?").all(current))pending.push(String(child.id));
        }
        for(const current of stopped){for(const step of this.steps(current))this.engine.cancel(step,true,options?.cause==='authority'?'authority_changed':'cancelled');}this.wake();
      });
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
    afterCommit();return this.get(id);
  }

  private closed=false;
  private quiescing=false;
  private closing?:Promise<void>;
  /** Stop admitting new jobs while accepted runs keep their fixed pins. */
  quiesce(){if(!this.closed)this.quiescing=true;}
  /** Re-open admission on the same durable pipeline after a quiesce. */
  start(){if(this.closed)throw new StoreError('Memory pipeline is closed',503);this.quiescing=false;}
  private assertAdmission(){if(this.closed)throw new StoreError('Memory pipeline is closed',503);if(this.quiescing)throw new StoreError('Memory pipeline is not accepting new work',503);}
  private batchBudget(){
    const value=typeof this.options.batchCharacters==='function'?this.options.batchCharacters():this.options.batchCharacters??12000;
    if(!Number.isSafeInteger(value)||value<256||value>12000)throw new StoreError('Memory batch budget must be 256–12000 characters');
    return value;
  }
  private unregister:Array<()=>Promise<void>>=[];
  constructor(private options:MemoryPipelineOptions){
    this.strategies=options.strategies??new MemoryStrategies();
    this.inputAdmission=new MemoryInputAdmission(this.store,options.memories,options.admission,strategy=>this.strategies.resolvePinned(strategy));this.inputs=this.inputAdmission;
    this.batchBudget();
    const installMemoryPipelineIndexes=(db:DatabaseSync)=>{
      db.exec("CREATE INDEX IF NOT EXISTS memory_generation_context ON memory_batches(json_extract(json,'$.generationContract'))");
      db.exec("CREATE INDEX IF NOT EXISTS memory_continuation_parent ON memory_jobs(json_extract(json,'$.continuationOf')) WHERE json_extract(json,'$.continuationOf') IS NOT NULL");
    };
    installSchemaPlan(this.store.db,[{owner:'memory',requires:[],install:installMemoryPipelineIndexes}]);
    this.initializeCounts();
    this.initializeJobDependencies();
    this.retireLegacyPipelineState();
    this.inputPlans=new MemoryInputPlans(this.store);
    this.engine=options.executor??new ExecutionEngine(this.store);this.owned=!options.executor;
    this.store.db.exec("CREATE INDEX IF NOT EXISTS jobs_context_dag_cursor ON jobs(updated_at DESC,id DESC,kind,state) WHERE kind LIKE 'context-dag.%'");
    this.phaseOutputs=new MemoryPhaseOutputs(this.store,this.engine);
    this.phaseOutputs.reconcileOrphans();
    this.engine.configurePool('memory.phase',{concurrency:{background:options.concurrency??(()=>1),interactive:options.concurrency??(()=>1)},lane:()=> 'background'});
    this.recover();
    this.unregister.push(this.engine.register({kind:'memory.batch',pool:'memory.batch',concurrency:()=>this.options.concurrency?.()??1,policy:EXECUTION_POLICIES.orchestration,
      readyToSettle:options.phases.understand?now=>this.terminalPreparationParents(now):undefined,
      resourceKeys:step=>(step.input.evidenceIds as string[]).map(id=>'memory-evidence:'+id),
      validate:step=>this.validateStep(step),validateGrant:step=>{try{const job=this.storedJob(String(step.input.jobId));if(['cancelled','paused'].includes(job.status))return false;this.assertAutomatic(job);return true;}catch{return false;}},admit:step=>{
        const job=this.storedJob(String(step.input.jobId));
        const blockJob=(code:string)=>{
          const siblings=this.engine.blockWaitingOperationSteps(step.operationId,'memory.batch',code,step.id);
          if(siblings.length)this.phaseOutputs.retireWaitingForJob(job.id);
          return new ExecutionFailure('blocked',code);
        };
        if(['paused','pausing'].includes(job.status))return blockJob('paused');
        if(job.status==='cancelled'||job.status==='superseded'||this.closed)return blockJob(job.status==='superseded'?'superseded':'cancelled');
        if(job.activationRequired&&!this.active.has(job.id))return blockJob('awaiting_activation');
        // Lifecycle recovery must still honor its saved retry window and enablement.
        if(!this.options.models.configured(job.modelProfileId))return blockJob('model_unconfigured');
        if(this.options.models.configuration){const current=this.options.models.configuration(job.modelProfileId,job.modelOverride);if(job.configuration&&job.configuration.fingerprint!==current.fingerprint)return blockJob('configuration_changed');if(!job.configuration){job.configuration=structuredClone(current);this.saveJob(job);}}
        // A parent re-entry cannot advance a queued/running semantic child.
        // Keep the engine's existing input/grant validation, but observe that
        // durable child's state before preparing all frozen ranges again.
        if(['semantic_processing_pending','interrupted'].includes(step.error??'')&&this.options.phases.understand){
          const child=this.pendingPreparation(job.id,step.id,job.configuration?.fingerprint??'');
          if(child)return new ExecutionFailure('waiting','semantic_processing_pending',Number(child.available_at)>Date.now()?Math.max(1000,Number(child.available_at)-Date.now()):60000);
        }
      },
      execute:async(step,signal)=>{const fence=this.store.db.prepare('SELECT fence FROM jobs WHERE id=?').get(step.id)?.fence,current=()=>typeof fence==='string'&&this.engine.isCurrentGrant(step.id,fence);
        const job=this.storedJob(String(step.input.jobId)),batch=this.batch(String(step.input.batchId));
        const output=await this.execute(job.id,batch.id,signal,current);
        if(!output||'transportBatches' in output)return output;
        await yieldTurn();
        signal.throwIfAborted();
        if(!current()||!this.validateStep(step))throw new ExecutionFailure('stale','memory_publication_revoked');
        const liveJob=this.storedJob(String(step.input.jobId)),liveBatch=this.batch(String(step.input.batchId));
        this.assertAutomatic(liveJob);this.assertConfiguration(liveJob);this.assertStrategies(liveBatch);this.admitBatch(liveJob,liveBatch);this.assertImageDisclosure(output.chunks);this.assertContextReadScope(liveJob,liveBatch,output.contextReadChunks??[]);
        if(output.feedbackPlan)return output;
        this.assertOwnerQuestionMaterials(liveJob,liveBatch,output);
        return output;
      },
      classify:()=>new ExecutionFailure('permanent','memory_publication_failed'),
      failureContext:step=>{const batch=this.batch(String(step.input.batchId));return {jobId:String(step.input.jobId),batchId:batch.id,phase:batch.stage==='planning'?'feedback-planning':batch.phase??'extract'};},
      commit:(step,output)=>this.commitBatch(step,output as BatchOutput|undefined),
      project:step=>this.projectStep(step),
    }));
    this.unregister.push(this.engine.register({kind:'memory.input',pool:'memory.input',concurrency:()=>4,policy:EXECUTION_POLICIES.deterministic,timeoutMs:300000,
      validate:step=>{const plan=this.inputPlans.get(String(step.input.planId));return Boolean(plan&&this.inputAdmission.sourceCurrent(plan.sourcePin,plan.materialId));},
      admit:step=>{const plan=this.inputPlans.get(String(step.input.planId))!,job=this.storedJob(plan.jobId);if(this.closed||['paused','pausing','cancelled','superseded'].includes(job.status))return new ExecutionFailure(job.status==='superseded'?'stale':'blocked',this.closed?'awaiting_activation':job.status);const state=this.inputAdmission.evaluatePlan(plan,job.modelProfileId);if(state.state!=='ready')return new ExecutionFailure(state.state==='waiting'?'waiting':state.state==='stale'?'stale':'blocked',state.code,30000);},
      execute:async()=>undefined,commit:step=>this.bindInput(step),classify:error=>error instanceof StoreError&&error.statusCode===507?new ExecutionFailure('blocked','storage_full'):new ExecutionFailure('permanent',error instanceof StoreError&&error.statusCode===413?'memory_input_limit':'memory_input_failed'),project:step=>{const jobId=String(step.input.jobId);if(this.store.db.prepare('SELECT 1 FROM memory_jobs WHERE id=?').get(jobId)){this.refreshJob(jobId);this.dirtyJobs.add(jobId);this.wake();}}
    }));
  }
  private initializeJobDependencies(){
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      db.exec(`DROP TRIGGER IF EXISTS memory_private_batch_retired;
        DROP TRIGGER IF EXISTS memory_private_original_deleted;
        DROP TRIGGER IF EXISTS memory_private_material_retired;
        DROP TABLE IF EXISTS memory_job_dependencies;
        DROP TABLE IF EXISTS memory_batch_dependencies;`);
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  /** Idempotently drop retired staging tables/triggers (with secure_delete so
   * private draft prose cannot linger in free SQLite pages) and retire any
   * active/blocked legacy memory delegation works without breaking surviving
   * real Memory jobs or their operation progress. */
  private retireLegacyPipelineState(){
    const db=this.store.db,own=!db.isTransaction;
    const hasLegacyTables=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('memory_extraction_drafts','memory_feedback_plans','memory_drafts_shared','memory_feedback_jobs','memory_draft_batch_terminal','memory_draft_dependency_removed','memory_draft_job_cancelled') LIMIT 1").get());
    const previousSecureDelete=hasLegacyTables?Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}|undefined)?.secure_delete??0):1;
    try{
      if(hasLegacyTables&&!previousSecureDelete)db.exec('PRAGMA secure_delete=ON');
      if(own)db.exec('BEGIN IMMEDIATE');
      if(hasLegacyTables){
        if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_extraction_drafts'").get()){
          db.exec('DELETE FROM memory_extraction_drafts');
        }
        db.exec(`DROP TRIGGER IF EXISTS memory_draft_batch_terminal;
          DROP TRIGGER IF EXISTS memory_draft_dependency_removed;
          DROP TRIGGER IF EXISTS memory_draft_job_cancelled;
          DROP INDEX IF EXISTS memory_drafts_shared;
          DROP TABLE IF EXISTS memory_extraction_drafts;
          DROP INDEX IF EXISTS memory_feedback_jobs;
          DROP TABLE IF EXISTS memory_feedback_plans;`);
      }
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_ledger_meters'").get()){
        db.prepare("DELETE FROM storage_ledger_meters WHERE name IN ('memory_extraction_drafts','memory_feedback_plans')").run();
      }
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get()){
        const retired=db.prepare("SELECT id,kind FROM jobs WHERE (kind IN ('memory.package-status','memory.feedback-status','delegation.coordinator.memory.plan','delegation.coordinator.memory.feedback','delegation.unit.memory.package','delegation.unit.memory.inspect','delegation.unit.memory.feedback-group') AND state IN ('waiting','running','blocked')) OR (kind='delegation.unit.memory.feedback-stop' AND state IN ('waiting','running'))").all() as {id:string;kind:string}[];
        if(retired.length){
          const now=Date.now();
          for(const row of retired){
            db.prepare("UPDATE jobs SET state='cancelled',error='retired_memory_delegation',fence=NULL,active=CASE WHEN kind IN ('memory.package-status','memory.feedback-status') AND operation_id LIKE 'memory:%' THEN 0 ELSE active END,updated_at=? WHERE id=?").run(now,row.id);
            publishStepOperationChanges(db,row.id);
          }
        }
      }
      if(own)db.exec('COMMIT');
    }catch(error){
      if(own&&db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }finally{
      if(hasLegacyTables&&!previousSecureDelete)db.exec('PRAGMA secure_delete=OFF');
    }
  }
  private counts(id:string){
    const row=this.store.db.prepare(`SELECT COUNT(*) total,
      COALESCE(SUM(json_extract(json,'$.status')='completed'),0) completed,
      COALESCE(SUM(json_extract(json,'$.status')='failed'),0) failed,
      COALESCE(SUM(json_extract(json,'$.status')='superseded'),0) superseded,
      COALESCE(SUM(json_extract(json,'$.status')='running'),0) running,
      COALESCE(SUM(json_extract(json,'$.status')='pending'),0) pending,
      COALESCE(SUM(coalesce(json_extract(json,'$.attempts'),0)),0) attempts
      FROM memory_batches WHERE job_id=?`).get(id) as {total:number;completed:number;failed:number;superseded:number;running:number;pending:number;attempts:number}|undefined;
    return row??{total:0,completed:0,failed:0,superseded:0,running:0,pending:0,attempts:0};
  }
  private initializeCounts(){
    const db=this.store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const installMemoryPipelineCounts=(db:DatabaseSync)=>{
      db.exec(`CREATE INDEX IF NOT EXISTS memory_batches_ready ON memory_batches(job_id,json_extract(json,'$.status'),idx);
        CREATE INDEX IF NOT EXISTS memory_batches_counts ON memory_batches(job_id,json_extract(json,'$.status'),json_extract(json,'$.attempts'));
        CREATE INDEX IF NOT EXISTS memory_batches_with_memories ON memory_batches(job_id) WHERE json_array_length(json,'$.memoryIds')>0;
        DROP TRIGGER IF EXISTS batch_count_insert;
        DROP TRIGGER IF EXISTS batch_count_delete;
        DROP TRIGGER IF EXISTS batch_count_update;
        DROP TABLE IF EXISTS memory_job_counts;`);
        const schedIdx=db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='memory_jobs_scheduling'").get() as {sql?:string}|undefined;
        if(schedIdx?.sql&&!schedIdx.sql.includes('waitReason'))db.exec('DROP INDEX IF EXISTS memory_jobs_scheduling;');
        db.exec(`CREATE INDEX IF NOT EXISTS memory_jobs_scheduling ON memory_jobs(id,${schedulingFields.map(field=>`json_extract(json,'$.${field}')`).join(',')});
        CREATE INDEX IF NOT EXISTS memory_jobs_queue_status ON memory_jobs(json_extract(json,'$.status'));
        CREATE INDEX IF NOT EXISTS memory_batches_scheduling ON memory_batches(job_id,json_extract(json,'$.status'),idx,json_extract(json,'$.errorCode'),json_extract(json,'$.availableAt'),id,json_extract(json,'$.generationContract'));`);
      };
      installSchemaPlan(db,[{owner:'memory',requires:[],install:installMemoryPipelineCounts}]);

      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  private get store(){return this.options.store;}
  /** Manual extraction and consolidation use the same source-item boundary. */
  modelSnapshot(){
    if(!this.options.models.configured())throw new StoreError('Memory model is unavailable',409);
    const configuration=this.options.models.configuration?.();
    return {model:configuration?.model??this.options.models.model(),...(configuration?{configuration}: {})};
  }
  evidenceDependencies(ids:readonly string[]):string[]{return [...new Set([...this.options.memories.dependenciesByEvidence(ids).values()].flat())];}
  /** The artifact lifecycle handles current screenshots and authored
   * records. Source items have their own revision-pinned Material Memory queue. */
  intakeArtifactIds(ids:readonly string[]):string[] {
    return ids.filter(id=>{
      const artifact=this.store.archive.get(id);
      if(!artifact)return false;
      const evidenceIds=artifact.kind==='segment'?artifact.members:
        artifact.kind==='semantic'&&Array.isArray(artifact.metadata.evidenceRanges)?
          artifact.metadata.evidenceRanges.flatMap(range=>range&&typeof range==='object'&&'id' in range&&typeof range.id==='string'?[range.id]:[]):[];
      return !evidenceIds.some(evidenceId=>this.inputAdmission.rawSourceItem(evidenceId)||Boolean(this.store.db.prepare("SELECT 1 FROM pipeline_work_queue WHERE id=? AND kind='image_input'").get(`img_in:${evidenceId}`)));
    });
  }
  private storedJob(id:string):MemoryJob {
    const row=this.store.db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(id) as {json:string}|undefined;
    if(!row)throw new StoreError('Memory job not found',404);const job=decodeMemoryJob(row.json);if(typeof job.activationRequired!=='boolean'||job.inputPlanVersion!==1||typeof job.contextTime!=='string'||!Array.isArray(job.materialInputs)||!job.materialRefs||typeof job.materialRefs!=='object'||Array.isArray(job.materialRefs))throw new StoreError('Unsupported Memory job structure',409);return job;
  }
  private schedulingJob(id:string):MemorySchedulingState {
    const row=this.store.db.prepare(`SELECT id,${schedulingFields.map(field=>`json_extract(json,'$.${field}') AS ${field}`).join(',')} FROM memory_jobs INDEXED BY memory_jobs_scheduling WHERE id=?`).get(id);
    if(!row)throw new StoreError('Memory job not found',404);
    return Object.fromEntries(Object.entries(row).map(([key,value])=>[key,value===null?undefined:value])) as MemorySchedulingState;
  }
  /** Internal observation only: no private job/batch bodies, plan expansion,
   * memory lookup or queue position. It matches the detail view's live status. */
  state(id:string):MemoryJobState {
    const job=this.schedulingJob(id),counts=this.counts(id);
    const status=job.status==='queued'&&Number(counts.running)>0?'running':job.status;
    const firstError=(statusFilter:string|null)=>this.store.db.prepare(`SELECT json_extract(json,'$.errorCode') error FROM memory_batches INDEXED BY memory_batches_scheduling WHERE job_id=? ${statusFilter?`AND json_extract(json,'$.status')='${statusFilter}'`:''} AND json_extract(json,'$.errorCode') IS NOT NULL ORDER BY idx LIMIT 1`).get(id)?.error;
    const errorCode=(status==='failed'?firstError('failed'):status==='superseded'?firstError('superseded'):undefined)??job.errorCode??firstError(null);
    const code=typeof errorCode==='string'?errorCode:undefined;
    const waitReason=job.waitReason??memoryJobWaitReason(status,code);
    return {id,status,...(waitReason?{waitReason}:{}),errorCode:code,availableAt:job.availableAt};
  }
  /** Synchronously wake and reschedule a job after an owner question resolves
   * (answered, ignored, auto-resolved by identity, or superseded). */
  wakeOwnerQuestion(id:string,continuationJobId?:string):void {
    if(this.closed)return;
    if(this.store.db.prepare('SELECT 1 FROM memory_jobs WHERE id=?').get(id)){
      for(const row of this.store.db.prepare("SELECT id FROM jobs WHERE operation_id=? AND kind='memory.batch' AND state='blocked' AND error='memory_owner_input_required'").all('memory:'+id)){
        this.engine.retry(String(row.id),false);
      }
      this.refreshJob(id);this.dirtyJobs.add(id);this.wake();
    }
    if(continuationJobId&&this.store.db.prepare('SELECT 1 FROM memory_jobs WHERE id=?').get(continuationJobId)){
      if(!this.store.db.isTransaction){
        void this.run(continuationJobId).catch(()=>{});
      }else{
        queueMicrotask(()=>{if(!this.closed&&this.store.db.prepare('SELECT 1 FROM memory_jobs WHERE id=?').get(continuationJobId))void this.run(continuationJobId).catch(()=>{});});
      }
    }
  }
  /** Keep a changed configuration parked, but allow the old configuration to
   * become available again without rebasing the saved job. */
  configurationStillChanged(id:string){
    const row=this.store.db.prepare("SELECT json_extract(json,'$.status') AS status,json_extract(json,'$.errorCode') AS error,json_extract(json,'$.configuration.fingerprint') AS fingerprint,json_extract(json,'$.modelProfileId') AS profile,json_extract(json,'$.modelOverride') AS model FROM memory_jobs WHERE id=?").get(id);
    if(!row)throw new StoreError('Memory job not found',404);
    if(row.status!=='waiting_for_model'||row.error!=='configuration_changed'||typeof row.fingerprint!=='string'||!this.options.models.configuration)return false;
    try{return this.options.models.configuration(typeof row.profile==='string'?row.profile:undefined,typeof row.model==='string'?row.model:undefined).fingerprint!==row.fingerprint;}catch{return true;}
  }
  private batches(id:string,pendingOnly=false):StoredBatch[]{
    const status=pendingOnly?"AND json_extract(json,'$.status') IN ('pending','running')":'';
    const rows=this.store.db.prepare(`SELECT json FROM memory_batches WHERE job_id=? ${status} ORDER BY idx`).all(id) as {json:string}[];
    return rows.map(row=>decodeMemoryBatch<StoredBatch>(row.json));
  }
  private batch(id:string):StoredBatch {const row=this.store.db.prepare('SELECT json FROM memory_batches WHERE id=?').get(id);if(!row)throw new StoreError('Memory batch not found',404);return decodeMemoryBatch<StoredBatch>(String(row.json));}
  private saveJob(job:MemoryJob,markDirty=true){const {batches:_batches,inputPlans:_plans,recipeProgress:_recipes,memoryCount:_count,supersededBatches:_superseded,priorValidationFailure:_validation,...value}=job as MemoryJobDetail;const waitReason=memoryJobWaitReason(value.status,value.errorCode);if(waitReason)value.waitReason=waitReason;else delete value.waitReason;value.updatedAt=new Date().toISOString();const prior=this.store.db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(job.id),priorObj=prior?JSON.parse(String(prior.json)) as Partial<MemoryJob>&{privateRetired?:boolean}:undefined,json=encodeMemoryJob(value,Boolean(priorObj?.privateRetired));this.store.db.prepare('UPDATE memory_jobs SET json=? WHERE id=?').run(json,job.id);if(!priorObj||priorObj.status!==value.status)onMemoryJobChanged(this.store.db,job.id,value.status);if(!priorObj||priorObj.status!==value.status||priorObj.cancellationCause!==value.cancellationCause||priorObj.modelProfileId!==value.modelProfileId||priorObj.modelOverride!==value.modelOverride||JSON.stringify(priorObj.configuration)!==JSON.stringify(value.configuration)||JSON.stringify(priorObj.recipes)!==JSON.stringify(value.recipes)){bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION);}if(markDirty)this.dirtyJobs.add(job.id);}
  private saveBatch(batch:StoredBatch){
    const priorRow=this.store.db.prepare('SELECT job_id,json FROM memory_batches WHERE id=?').get(batch.id) as {job_id:string;json:string}|undefined,prior=priorRow?JSON.parse(String(priorRow.json)) as StoredBatch&{privateRetired?:boolean}:undefined;
    const transitioned=prior!==undefined&&prior.status!==batch.status;
    // The stamp rides the same row write as the status change, so the marker below
    // can only match a transition whose transaction actually committed; a rollback
    // restores the previous stamp even when it restores the same status value.
    if(transitioned)batch.transitionStamp=randomUUID();
    const retire=Boolean(prior?.privateRetired)||batch.status==='superseded';
    const json=encodeMemoryBatch(batch,retire);this.store.db.prepare('UPDATE memory_batches SET json=? WHERE id=?').run(json,batch.id);
    if(retire&&priorRow&&!prior?.privateRetired){
      this.store.db.prepare("UPDATE memory_jobs SET json=json_set(json_remove(json,'$.private','$.workPackage.goal','$.workPackage.instruction'),'$.privateRetired',json('true')) WHERE id=?").run(priorRow.job_id);
    }
    if(transitioned||Boolean(prior?.privateRetired)!==retire){
      if(priorRow)onMemoryBatchChanged(this.store.db,batch.id,String(priorRow.job_id),batch.status,retire);
    }
    if(transitioned||Boolean(prior?.privateRetired)!==retire||JSON.stringify(prior?.coverage)!==JSON.stringify(batch.coverage)){
      bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION);
    }
    // A batch can link an existing memory without inserting a new memory row.
    if(prior&&JSON.stringify(prior.memoryIds)!==JSON.stringify(batch.memoryIds)){
      bumpProjectionRevision(this.store.db,MEMORY_RESULTS_REVISION);
    }
    if(priorRow)this.dirtyJobs.add(String(priorRow.job_id));
    if(transitioned){
      const jobId=String(priorRow!.job_id),markers=this.batchTransitions.get(jobId)??new Map<string,Set<string>>(),stamps=markers.get(batch.id)??new Set<string>();
      // A later transaction can roll back to an earlier, still-unreconciled
      // committed stamp. Keep every candidate until refresh checks the row.
      stamps.add(batch.transitionStamp!);markers.set(batch.id,stamps);this.batchTransitions.set(jobId,markers);
    }
  }
  private checkpoint(chunk:Chunk){return Boolean(this.store.db.prepare('SELECT key FROM memory_checkpoints WHERE key=?').get(chunk.key));}
  get(id:string):MemoryJobDetail {
    const job=this.storedJob(id),batches=this.batches(id),failedBatches=batches.filter(b=>b.status==='failed').length,supersededBatches=batches.filter(b=>b.status==='superseded').length,plans=this.planView(id);
    const memoryIds=[...new Set(batches.flatMap(b=>b.memoryIds))].filter(memoryId=>this.store.db.prepare('SELECT id FROM memories WHERE id=?').get(memoryId));
    const status=job.status==='queued'&&batches.some(b=>b.status==='running')?'running':job.status,attempts=batches.reduce((sum,b)=>sum+b.attempts,0);
    const errorCode=(status==='failed'?batches.find(b=>b.status==='failed'&&b.errorCode)?.errorCode:status==='superseded'?batches.find(b=>b.status==='superseded'&&b.errorCode)?.errorCode:undefined)??job.errorCode??batches.find(b=>b.errorCode)?.errorCode;
    const waitReason=job.waitReason??memoryJobWaitReason(status,errorCode);
    return {...job,...plans,status,...(waitReason?{waitReason}:{}),errorCode,priorValidationFailure:this.priorValidationFailure(id),supersededBatches,queuePosition:this.queuePosition(id),runningBatches:batches.filter(b=>b.status==='running').length,pendingBatches:batches.filter(b=>b.status==='pending').length,lastSavedAt:(this.store.db.prepare("SELECT max(created_at) AS at FROM memories WHERE id IN (SELECT value FROM json_each(?))").get(JSON.stringify(memoryIds)) as {at?:string})?.at??undefined,totalBatches:batches.length,completedBatches:batches.filter(b=>b.status==='completed').length,failedBatches,memoryIds,memoryCount:memoryIds.length,
      execution:executionEnvelope({status:status==='paused'||status==='waiting_for_input'?'waiting':status==='pausing'?'running':status,attempts,errorCode,waitReason,availableAt:job.availableAt,updatedAt:job.updatedAt}),
      failureReceipt:status==='superseded'?undefined:this.lastFailureReceipt(id),batches:batches.map(({chunks:_chunks,contextChunks:_contexts,resourceEvidenceIds:_resources,materialInputs:_inputs,materialRefs:_refs,transitionStamp:_transition,extractionConfiguration:_extractionConfiguration,autoSplitDepth:_autoSplitDepth,...batch})=>({...batch,failureReceipt:batch.status==='superseded'?undefined:this.engine.failure(batch.id),execution:executionEnvelope({status:batch.status==='pending'?'queued':batch.status==='completed'?'succeeded':batch.status,attempts:batch.attempts,errorCode:batch.errorCode,availableAt:batch.availableAt})}))};
  }
  private lastFailureReceipt(id:string):ExecutionFailureReceipt|undefined {const row=this.store.db.prepare("SELECT failure_json FROM jobs WHERE operation_id=? AND failure_json IS NOT NULL ORDER BY json_extract(failure_json,'$.at') DESC LIMIT 1").get('memory:'+id);return row?JSON.parse(String(row.failure_json)):undefined;}
  /** Keep the preceding validation diagnosis beside the execution failure;
   * a later provider error must not erase an actionable input/output problem. */
  private priorValidationFailure(jobId:string):MemoryJob['priorValidationFailure']{
    const row=this.store.db.prepare("SELECT id,idx,json_extract(json,'$.validationFailures[#-1]') failure FROM memory_batches WHERE job_id=? AND json_extract(json,'$.status') IN ('failed','pending') AND json_extract(json,'$.errorCode') IS NOT NULL AND json_array_length(json,'$.validationFailures')>0 ORDER BY json_extract(json,'$.validationFailures[#-1].at') DESC LIMIT 1").get(jobId);
    if(!row?.failure)return;return {...JSON.parse(String(row.failure)),batchId:String(row.id),batchIndex:Number(row.idx)};
  }
  list(limit=30):MemoryJob[]{return this.jobSummaries(this.store.db.prepare("SELECT json_remove(json,'$.evidenceIds','$.memoryIds','$.artifactRefs','$.materialInputs','$.materialRefs','$.authorizedChunks') json FROM memory_jobs ORDER BY created_at DESC,id DESC LIMIT ?").all(Math.max(1,Math.min(limit,100))));}
  /** Stable keyset pagination, including jobs outside the latest default page. */
  page(args:{limit?:number;cursor?:string}={}):{items:MemoryJob[];nextCursor:string|null}{
    const limit=z.number().int().min(1).max(100).parse(args.limit??30);
    let cursor:{createdAt:string;id:string}|undefined;
    if(args.cursor!==undefined){
      try{
        if(!/^[A-Za-z0-9_-]{1,1000}$/.test(args.cursor))throw Error();
        cursor=z.object({createdAt:z.string().datetime({offset:true}),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString('utf8')));
      }catch{throw new StoreError('Invalid Memory page cursor',400);}
    }
    const rows=this.store.db.prepare(`SELECT created_at,id,json_remove(json,'$.evidenceIds','$.memoryIds','$.artifactRefs','$.materialInputs','$.materialRefs','$.authorizedChunks') json FROM memory_jobs
      ${cursor?'WHERE created_at<? OR (created_at=? AND id<?)':''} ORDER BY created_at DESC,id DESC LIMIT ?`)
      .all(...(cursor?[cursor.createdAt,cursor.createdAt,cursor.id]:[]),limit+1);
    const selected=rows.slice(0,limit),last=selected.at(-1);
    return {items:this.jobSummaries(selected),nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({createdAt:String(last.created_at),id:String(last.id)})).toString('base64url'):null};
  }
  private jobSummaries(rows:Record<string,unknown>[]):MemoryJob[]{return rows.map(row=>{
    const job=decodeMemoryJob(String(row.json)),counts=this.counts(job.id),plans=this.planView(job.id);
    const status=job.status==='queued'&&Number(counts.running)>0?'running':job.status;
    const errorCode=String((status==='failed'?this.store.db.prepare("SELECT json_extract(json,'$.errorCode') error FROM memory_batches WHERE job_id=? AND json_extract(json,'$.status')='failed' AND json_extract(json,'$.errorCode') IS NOT NULL LIMIT 1").get(job.id)?.error:status==='superseded'?this.store.db.prepare("SELECT json_extract(json,'$.errorCode') error FROM memory_batches WHERE job_id=? AND json_extract(json,'$.status')='superseded' AND json_extract(json,'$.errorCode') IS NOT NULL LIMIT 1").get(job.id)?.error:undefined)??job.errorCode??this.store.db.prepare("SELECT json_extract(json,'$.errorCode') error FROM memory_batches WHERE job_id=? AND json_extract(json,'$.status')='superseded' LIMIT 1").get(job.id)?.error??'')||undefined;
    const waitReason=job.waitReason??memoryJobWaitReason(status,errorCode);
    const memoryCount=Number(this.store.db.prepare("SELECT count(DISTINCT refs.value) AS n FROM memory_batches b, json_each(b.json,'$.memoryIds') refs WHERE b.job_id=? AND json_array_length(b.json,'$.memoryIds')>0 AND EXISTS (SELECT 1 FROM memories m WHERE m.id=refs.value)").get(job.id)?.n??0);
    return {...job,...plans,status,...(waitReason?{waitReason}:{}),errorCode,failureReceipt:status==='superseded'?undefined:this.lastFailureReceipt(job.id),priorValidationFailure:this.priorValidationFailure(job.id),evidenceIds:[],memoryIds:[],memoryCount,totalBatches:Number(counts.total),completedBatches:Number(counts.completed??0),failedBatches:Number(counts.failed??0),supersededBatches:Number(counts.superseded??0),runningBatches:Number(counts.running??0),pendingBatches:Number(counts.pending??0),queuePosition:this.queuePosition(job.id),execution:executionEnvelope({status:status==='paused'||status==='waiting_for_input'?'waiting':status==='pausing'?'running':status,attempts:Number(counts.attempts??0),errorCode,waitReason,availableAt:job.availableAt,updatedAt:job.updatedAt})};
  });}
  createFromArtifacts(artifactIds:string[],importJobId:string,batchCharacters=12000){
    const artifacts=artifactIds.map(id=>this.store.archive.get(id)).filter(a=>a?.kind==='semantic');
    const ranges=artifacts.flatMap(a=>z.array(z.object({id:z.string().uuid(),offset:z.number().int().min(0),length:z.number().int().min(1).max(12000)})).parse(a!.metadata.evidenceRanges??[]));
    if(!ranges.length)return undefined;
    return this.create({evidenceIds:[...new Set(ranges.map(r=>r.id))],evidenceRanges:ranges,artifactRefs:artifacts.map(a=>({id:a!.id,revision:a!.revision})),importJobId,batchCharacters});
  }
  create(raw:{manualPlans?:ManualMemoryInputPlanRequest[];automaticGrant?:AutomaticMemoryGrant;automaticGrants?:AutomaticMemoryGrant[];workPackage?:MemoryWorkPackage;contextTime?:string;recipes?:MemoryStrategyRef[];artifactRefs?:{id:string;revision:string}[];evidenceRanges?:EvidenceRange[];contextEvidenceRanges?:EvidenceRange[];modelProfileId?:string;modelOverride?:string;evidenceIds:string[];importJobId?:string;originKey?:string;timeZone?:string;batchCharacters?:number},options:{activateAutomatically?:(jobId:string,enqueue:()=>void)=>void}={}):MemoryJobDetail {
    this.assertAdmission();
    const input=z.object({manualPlans:z.array(manualMemoryInputPlanSchema).min(1).max(2000).optional(),automaticGrant:automaticMemoryGrantSchema.optional(),automaticGrants:z.array(automaticMemoryGrantSchema).min(1).max(8).optional(),workPackage:memoryWorkPackageSchema.optional(),contextTime:z.string().datetime({offset:true}).optional(),recipes:z.array(memoryStrategyRefSchema).min(1).max(10).refine(values=>new Set(values.map(v=>v.id+'@'+v.version)).size===values.length,'Duplicate Memory recipe').optional(),artifactRefs:z.array(z.object({id:z.string().length(64),revision:z.string().length(64)})).max(2000).optional(),evidenceRanges:z.array(z.object({id:z.string().uuid(),offset:z.number().int().min(0),length:z.number().int().min(1).max(12000)})).max(10000).optional(),contextEvidenceRanges:z.array(z.object({id:z.string().uuid(),offset:z.number().int().min(0),length:z.number().int().min(1).max(12000)})).max(10000).optional(),modelProfileId:modelProfileIdSchema.optional(),modelOverride:z.string().trim().min(1).max(512).refine(v=>!/[\u0000-\u001f\u007f]/.test(v)).optional(),originKey:z.string().max(200).optional(),batchCharacters:z.number().int().min(256).max(12000).optional(),evidenceIds:z.array(z.string().uuid()).max(20000),importJobId:z.string().max(200).optional(),timeZone:z.string().max(100).refine(value=>{try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}},'Invalid time zone').optional()}).strict().parse(raw);
    if(input.contextEvidenceRanges&&(input.manualPlans||input.automaticGrant||input.automaticGrants||!input.evidenceRanges?.length||input.contextEvidenceRanges.some(range=>!input.evidenceIds.includes(range.id))))throw new StoreError('Context-only reads require an explicit manual target selection within the selected originals');
    if(input.manualPlans)return this.createManual(input);
    if(input.workPackage&&!this.options.phases.review)throw new StoreError('Memory work packages require independent review',409);
    if(!input.evidenceIds.length)throw new StoreError('No evidence in this range',409);
    const selectedRecipes=input.recipes?.map(ref=>{try{return this.strategies.resolve(ref);}catch{throw new StoreError('Memory recipe is unavailable',409);}});
    if(selectedRecipes&&!this.options.phases.review)throw new StoreError('Memory recipes require the host review executor',409);
    const plans=(selectedRecipes??[undefined]).map(recipe=>{
      const pins=new Map<string,MaterialInputPin>();
      const selections=new Map<string,MaterialInputPin&{ready:boolean}>();
      const ids=[...new Set(input.evidenceIds)].filter(id=>{
        const ref=this.inputAdmission.currentMaterialRef(id);let selection=ref?selections.get(ref):undefined;
        if(!selection){
          const required=recipe?.binding.requires??(ref&&this.inputAdmission.hasSelection?this.inputAdmission.requirements(ref)??['material']:undefined);
          if(!required)return true;
          selection=ref?this.inputAdmission.selection(ref,required):undefined;
          if(!ref||!selection?.ready)throw new StoreError('Memory recipe input is not ready',409);
          selections.set(ref,selection);
        }
        const {materialId,required:keys,fingerprint,evidenceIds}=selection;
        pins.set(materialId,{materialId,required:keys,fingerprint,evidenceIds});
        return evidenceIds.includes(id);
      });
      if(!ids.length)throw new StoreError('No evidence belongs to the selected Memory recipe inputs',409);
      const inputs=[...pins.values()],refs=this.inputAdmission.admit(ids,undefined,input.modelProfileId,inputs);
      return {recipe,ids,inputs,refs};
    });
    if(input.contextEvidenceRanges?.some(range=>!plans.some(plan=>plan.ids.includes(range.id))))throw new StoreError('Context evidence does not belong to the selected recipe inputs',409);
    const materialInputs=plans.flatMap(plan=>plan.inputs),materialRefs=Object.assign({},...plans.map(plan=>plan.refs)) as Record<string,string>;

    // Import completion may be replayed after a process interruption.
    if(input.importJobId){const prior=this.store.db.prepare("SELECT id FROM memory_jobs WHERE json_extract(json,'$.importJobId')=?").get(input.importJobId) as {id:string}|undefined;if(prior)return this.get(prior.id);}
    if(input.originKey){const prior=this.store.db.prepare("SELECT id FROM memory_jobs WHERE json_extract(json,'$.originKey')=?").get(input.originKey) as {id:string}|undefined;if(prior)return this.get(prior.id);}
    const jobTime=new Date().toISOString(),evaluationTime=input.contextTime??jobTime;
    const budget=input.batchCharacters??this.batchBudget(),evidenceIds=[...new Set(plans.flatMap(plan=>plan.ids))],now=jobTime;
    const activate=options.activateAutomatically;
    const job:MemoryJob={...(!selectedRecipes&&this.options.phases.review?{workContract:'range-evaluation@1' as const}:{}),...(activate?{automatic:true as const}:{}),activationRequired:!activate,inputPlanVersion:1,inputPlans:{total:0,waiting:0,blocked:0,stale:0,completed:0},recipeProgress:[],authorizedChunks:[],memoryCount:0,materialInputs,batchCharacters:budget,automaticGrant:input.automaticGrant,automaticGrants:input.automaticGrants,workPackage:input.workPackage,contextTime:evaluationTime,recipes:input.recipes,artifactRefs:input.artifactRefs,materialRefs,language:requestLocale.getStore()??'zh-CN',id:randomUUID(),modelProfileId:input.modelProfileId,modelOverride:input.modelOverride,importJobId:input.importJobId,originKey:input.originKey,timeZone:input.timeZone,status:'queued',createdAt:now,updatedAt:now,evidenceIds,skillVersion:this.options.phases.skillVersion??MEMORY_SKILL_VERSION,totalBatches:0,completedBatches:0,failedBatches:0,skippedChunks:0,memoryIds:[]};
    const {batches,skippedChunks,authorizedChunks}=this.makeBatches(job,plans.map(plan=>({...plan,strategy:plan.recipe?.binding})),input.evidenceRanges,0,input.contextEvidenceRanges);
    job.authorizedChunks=authorizedChunks;
    job.status=batches.length?'queued':'completed';job.totalBatches=batches.length;job.skippedChunks=skippedChunks;
    const own=!this.store.db.isTransaction;if(own)this.store.db.exec('BEGIN IMMEDIATE');
    try{
      this.inputAdmission.admit(evidenceIds,materialRefs,input.modelProfileId,materialInputs);
      const jobJson=encodeMemoryJob(job),batchJson=batches.map(batch=>encodeMemoryBatch(batch));
      const byEvidence=this.options.memories.dependenciesByEvidence(evidenceIds),db=this.store.db;
      const addBatch=db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)');
      db.prepare('INSERT INTO memory_jobs(id,created_at,json) VALUES(?,?,?)').run(job.id,now,jobJson);
      addEvidenceLinks(db,EVIDENCE_LINK_OWNER.memoryJob,job.id,EVIDENCE_LINK_TARGET.item,[...new Set([...byEvidence.values()].flat())],EVIDENCE_LINK_ROLE.evidence,{ignore:true,createdAt:now});
      for(const [index,batch] of batches.entries()){
        addBatch.run(batch.id,job.id,batch.index,batchJson[index]);
        addEvidenceLinks(db,EVIDENCE_LINK_OWNER.memoryBatch,batch.id,EVIDENCE_LINK_TARGET.item,[...new Set(batch.chunks.flatMap(chunk=>byEvidence.get(chunk.id)!))],EVIDENCE_LINK_ROLE.evidence,{ignore:true,createdAt:now});
      }
      // Enqueue authorized work with the job so a restart before the worker
      // wakes does not strand it without execution steps.
      activate?.(job.id,()=>this.prepareJob(job.id,job));
      if(own)this.store.db.exec('COMMIT');
    }catch(error){if(own){if(this.store.db.isTransaction){this.store.db.exec('ROLLBACK');}}throw error;}
    return this.get(job.id);
  }
  private chunkKey(job:MemoryJob,chunk:Pick<Chunk,'id'|'fingerprint'|'offset'|'length'|'strategy'|'profile'|'profileVersion'|'reviewFingerprint'>,refsByEvidence:Map<string,{id:string;revision:string}[]>,image?:MemoryImageLocator,skillVersion=job.skillVersion){
    let key=sha256(JSON.stringify([chunk.id,chunk.fingerprint,chunk.offset,chunk.length,chunk.strategy??(chunk.profile==='coding'?chunk.profileVersion:skillVersion),chunk.strategy?[job.contextTime,job.timeZone??'UTC',job.language]:chunk.reviewFingerprint]));
    if(!chunk.strategy&&job.workContract)key=sha256(JSON.stringify([key,job.workContract]));
    if(job.workPackage)key=sha256(JSON.stringify([key,'memory-work@1']));
    if(job.artifactRefs?.length)key=sha256(JSON.stringify([key,refsByEvidence.get(chunk.id)??[]]));
    // A prior text-only locator assessment cannot certify this image target.
    if(image)key=sha256(JSON.stringify([key,{imageTarget:{originalSha256:image.sha256}}]));
    return key;
  }
  private artifactRefsByEvidence(job:MemoryJob,strict=false){
    const refsByEvidence=new Map<string,{id:string;revision:string}[]>();
    for(const ref of job.artifactRefs??[]){
      const artifact=this.store.archive.get(ref.id);
      if(!artifact||artifact.revision!==ref.revision){if(strict)throw new StoreError('Semantic input changed',409);continue;}
      for(const range of (artifact.metadata.evidenceRanges??[]) as EvidenceRange[]){
        const refs=refsByEvidence.get(range.id)??[];
        if(!refs.some(r=>r.id===ref.id))refs.push(ref);
        refsByEvidence.set(range.id,refs);
      }
    }
    return refsByEvidence;
  }
  private minimalChunkProbe(job:MemoryJob,batch:StoredBatch,chunk:Chunk,records:EvidenceSnapshot,refsByEvidence:Map<string,{id:string;revision:string}[]>,images:ReadonlyMap<string,MemoryImageLocator>):Chunk|undefined{
    const record=records.get(chunk.id);
    if(!record||chunk.offset>=record.ocrText.length||chunk.length<1)return;
    const text=record.ocrText;
    const minLen=chunk.offset+1<chunk.offset+chunk.length&&/[\uD800-\uDBFF]/.test(text[chunk.offset])&&/[\uDC00-\uDFFF]/.test(text[chunk.offset+1])?2:1;
    const probe:Chunk={...chunk,length:minLen,key:''};
    probe.key=this.chunkKey(job,probe,refsByEvidence,images.get(chunk.id),batch.skillVersion??job.skillVersion);
    return probe;
  }
  private splitOversizedChunk(job:MemoryJob,batch:StoredBatch,chunk:Chunk,records:EvidenceSnapshot,refsByEvidence:Map<string,{id:string;revision:string}[]>,images:ReadonlyMap<string,MemoryImageLocator>):[Chunk,Chunk]|undefined{
    const record=records.get(chunk.id);
    if(!record||chunk.length<2)return;
    const text=record.ocrText,start=chunk.offset,end=chunk.offset+chunk.length;
    if(end>text.length)return;
    const mid=start+Math.floor(chunk.length/2),quarter=Math.floor(chunk.length/4),lo=start+quarter,hi=end-quarter;
    const prevNl=text.lastIndexOf('\n',mid-1),prevCut=prevNl>=lo?prevNl+1:-1;
    const nextNl=text.indexOf('\n',mid),nextCut=nextNl>=0&&nextNl+1<=hi?nextNl+1:-1;
    let split=mid;
    if(prevCut>start&&nextCut>start&&nextCut<end)split=Math.abs(prevCut-mid)<=Math.abs(nextCut-mid)?prevCut:nextCut;
    else if(prevCut>start&&prevCut<end)split=prevCut;
    else if(nextCut>start&&nextCut<end)split=nextCut;
    if(split>start&&split<end&&/[\uD800-\uDBFF]/.test(text[split-1])&&/[\uDC00-\uDFFF]/.test(text[split])){
      split=split-1>start?split-1:split+1;
    }
    if(split<=start||split>=end)return;
    const skillVersion=batch.skillVersion??job.skillVersion,image=images.get(chunk.id);
    const left:Chunk={...chunk,offset:start,length:split-start,key:''};
    left.key=this.chunkKey(job,left,refsByEvidence,image,skillVersion);
    const right:Chunk={...chunk,offset:split,length:end-split,key:''};
    right.key=this.chunkKey(job,right,refsByEvidence,image,skillVersion);
    return [left,right];
  }
  private makeBatches(job:MemoryJob,plans:ReadyInputScope[],evidenceRanges?:EvidenceRange[],startIndex=0,contextEvidenceRanges?:EvidenceRange[]){
    const budget=job.batchCharacters,all:Chunk[]=[],authorizedChunks:Chunk[]=[],authorizedKeys=new Set<string>(),refsByEvidence=this.artifactRefsByEvidence(job,true);let skippedChunks=0;
    const records=new Map(this.options.memories.readCurrentEvidence(plans.flatMap(plan=>plan.ids)).map(record=>[record.id,record]));
    const imageLocators=memoryImageLocators(this.store,[...records.keys()]);
    for(const plan of plans)for(const id of plan.ids){
      const record=records.get(id);if(!record)throw new StoreError('Memory input evidence is missing or superseded',409);
      if(!record.ocrText.length||record.provenance?.layer==='reference'||record.provenance?.document?.fileIndex?.coverage==='lightweight'){skippedChunks++;continue;}
      const fingerprint=memoryEvidenceFingerprint(record),profile=memoryProfile(record),image=imageLocators.get(id),selected=evidenceRanges?evidenceRanges.filter(r=>r.id===id):[{id,offset:0,length:record.ocrText.length}];
      // The host can retain already assessed originals as interpretation
      // context without scheduling them as extraction targets again.
      const ranges=[...selected.map(range=>({range,target:true})),...(contextEvidenceRanges??[]).filter(range=>range.id===id).map(range=>({range,target:false}))];
      for(const {range,target} of ranges){if(range.offset+range.length>record.ocrText.length)throw new StoreError('Semantic evidence range changed',409);
        if([range.offset,range.offset+range.length].some(at=>at>0&&at<record.ocrText.length&&/[\uD800-\uDBFF]/.test(record.ocrText[at-1])&&/[\uDC00-\uDFFF]/.test(record.ocrText[at])))throw new StoreError('Memory evidence range splits a UTF-16 pair');
        for(let offset=range.offset;offset<range.offset+range.length;){let end=Math.min(offset+budget,range.offset+range.length);
          if((plan.strategy?plan.strategy.workContract:job.workContract)&&end<range.offset+range.length){const boundary=record.ocrText.lastIndexOf('\n',end-1);if(boundary>=offset)end=boundary+1;}
          if(end<record.ocrText.length&&/[\uD800-\uDBFF]/.test(record.ocrText[end-1])&&/[\uDC00-\uDFFF]/.test(record.ocrText[end]))end--;
          const reviewFingerprint=this.options.phases.review&&this.options.phases.defaultReviewMode!=='direct'?memoryStrategyPin(defaultMemoryReviewStrategy).fingerprint:undefined,strategy=plan.strategy;
          const materialInputFingerprints=plan.inputs.filter(pin=>pin.evidenceIds.includes(id)).map(pin=>pin.fingerprint);
          const chunk:Chunk={...(materialInputFingerprints.length?{materialInputFingerprints}:{}),...(target?{}:{contextOnly:true as const}),id,profile:profile.id,profileVersion:profile.version,strategy,reviewFingerprint:strategy?undefined:reviewFingerprint,group:JSON.stringify([strategy??null,profile.group]),offset,length:end-offset,fingerprint,key:''};
          chunk.key=this.chunkKey(job,chunk,refsByEvidence,image);
          if(!authorizedKeys.has(chunk.key)){authorizedKeys.add(chunk.key);authorizedChunks.push({...chunk});}
          if(target){if(this.checkpoint(chunk))skippedChunks++;else all.push(chunk);}
          if(all.length>10000)throw new StoreError('Memory input exceeds 10000 chunks; use smaller jobs',413);offset=end;
        }
      }
    }
    const groups:Chunk[][]=[];let group:Chunk[]=[],characters=0;for(const chunk of all){const selected=(chunk.strategy?chunk.strategy.workContract:job.workContract)==='range-evaluation@1';if(group.length&&(group[0].group!==chunk.group||characters+chunk.length>budget||!selected&&group.length>=20)){groups.push(group);group=[];characters=0;}group.push(chunk);characters+=chunk.length;}if(group.length)groups.push(group);
    const batches:StoredBatch[]=groups.map((chunks,index)=>{
      const ids=new Set(chunks.map(c=>c.id)),selected=plans.filter(plan=>JSON.stringify(plan.strategy)===JSON.stringify(chunks[0].strategy)&&plan.ids.some(id=>ids.has(id)));
      const inputs=[...new Map(selected.flatMap(plan=>plan.inputs).filter(pin=>pin.evidenceIds.some(id=>ids.has(id))).map(pin=>[JSON.stringify(pin),pin])).values()];
      return {strategy:chunks[0].strategy,planIds:[...new Set(selected.flatMap(plan=>plan.planIds??[]))],materialInputs:inputs,materialRefs:Object.fromEntries(selected.flatMap(plan=>Object.entries(plan.refs)).filter(([id])=>ids.has(id))),artifactRefs:[...new Map(chunks.flatMap(c=>refsByEvidence.get(c.id)??[]).map(ref=>[ref.id,ref])).values()],id:randomUUID(),index:startIndex+index,status:'pending',chunks,evidenceRanges:chunks.map(({id,offset,length})=>({id,offset,length})),attempts:0,memoryIds:[]};
    });
    const budgetJob={...job,materialRefs:{...job.materialRefs,...Object.assign({},...plans.map(plan=>plan.refs))},materialInputs:[...new Map([...job.materialInputs,...plans.flatMap(plan=>plan.inputs)].map(pin=>[JSON.stringify(pin),pin])).values()],authorizedChunks:[...new Map([...job.authorizedChunks,...authorizedChunks].map(chunk=>[chunk.key,chunk])).values()]};
    const {batches:bounded,chunkSplits}=this.budgetBatches(budgetJob,batches,records);
    const finalAuthorizedChunks=expandChunkSplits(authorizedChunks,chunkSplits);
    for(const [index,batch] of bounded.entries()){
      batch.index=startIndex+index;
      // New input plans are not persisted until after batching. Resolve their
      // memberships from this admission snapshot rather than a database lookup.
      const ids=new Set(batch.chunks.map(chunk=>chunk.id));
      batch.planIds=[...new Set(plans.filter(plan=>JSON.stringify(plan.strategy)===JSON.stringify(batch.strategy)&&plan.ids.some(id=>ids.has(id))).flatMap(plan=>plan.planIds??[]))];
      if(job.workPackage||job.workContract||batch.strategy?.workContract)batch.coverage=this.workMembers(job,batch,batch.chunks,records);
    }
    return {batches:bounded,skippedChunks,authorizedChunks:finalAuthorizedChunks};
  }

  /** Partition by measured transport cost, never candidate count or meaning.
   * Every target keeps its exact range/checkpoint identity. Only the current
   * call's optional read catalog is narrowed; the job retains every grant. */
  private budgetBatches(job:MemoryJob,batches:StoredBatch[],records:ReadonlyMap<string,ReturnType<MemoryStore['readEvidence']>[number]>):BudgetPlan{
    const candidates=this.budgetCandidates(job,batches,records);let next=candidates.next();
    while(!next.done)next=candidates.next();return next.value;
  }
  /** Recovery measures the same candidates as synchronous admission, allowing
   * HTTP, shutdown and authority withdrawal between complete measurements. */
  private async budgetRecoveredBatch(job:MemoryJob,batch:StoredBatch,records:EvidenceSnapshot,assertGrant:()=>void):Promise<BudgetPlan>{
    const candidates=this.budgetCandidates(job,[batch],records,batch.readRanges);
    while(true){await yieldTurn();assertGrant();this.assertStrategies(batch);this.assertConfiguration(job);const next=candidates.next();if(next.done)return next.value;}
  }
  private *budgetCandidates(job:MemoryJob,batches:StoredBatch[],records:EvidenceSnapshot,readLimit?:EvidenceRange[]):Generator<void,BudgetPlan,void>{
    const chunkSplits=new Map<string,Chunk[]>();
    const capacity=this.options.models.capacity?.(job.modelProfileId,job.modelOverride);if(!capacity)return {batches,chunkSplits};
    const missing=job.authorizedChunks.filter(chunk=>!records.has(chunk.id)).map(chunk=>chunk.id);
    if(missing.length)records=new Map([...records,...this.options.memories.readEvidence([...new Set(missing)]).map(record=>[record.id,record] as const)]);
    // A planning pass reuses this bounded local snapshot. Rebuilding image
    // identities and opening saved inspections for every candidate starves
    // startup and HTTP. This snapshot grants no execution/publication authority;
    // recovery rechecks live input pins after the final measurement.
    const sizing:MemorySizingSnapshot={images:memoryImageLocators(this.store,[...records.keys()]),grants:memoryImageGrants(this.store,job.materialInputs),batches:this.batches(job.id),members:new Map()},measure=memoryRequestSizer([...records.values()],capacity);
    const refsByEvidence=this.artifactRefsByEvidence(job,false);
    const activeJob:MemoryJob={...job,authorizedChunks:[...job.authorizedChunks]};
    const pipeline=this;
    const fits=function*(batch:StoredBatch):Generator<void,boolean,void>{
      yield;
      const input=pipeline.modelInput(activeJob,batch,batch.chunks,records,sizing),strategy=batch.strategy?pipeline.strategies.resolvePinned(batch.strategy).review:undefined,directExtraction=batch.strategy?strategy===null:pipeline.options.phases.defaultReviewMode==='direct',review=Boolean(pipeline.options.phases.review&&!directExtraction);
      const planned=review?{...input,question:memoryReviewQuestion(input,strategy??undefined)+memoryReviewRequestSuffix(input,{readBackground:input.evidenceReadRangeFormat==='paged'&&memoryReviewSupportsEdits(input),compact:memoryReviewSupportsEdits(input)}),taskContext:{turns:[],...input.taskContext,untrustedMemoryDraft:{memories:[],coverage:[]}}}:input;
      return measure(planned,review?capacity.draftTokens:0).fits;
    };
    const minimalProbeCache=new Map<string,boolean>();
    const minimalProbeFits=function*(batch:StoredBatch,limited:StoredBatch):Generator<void,boolean,void>{
      if(!batch.chunks.length)return false;
      const singleChunkId=batch.chunks.length===1?batch.chunks[0].id:'';
      const key=JSON.stringify([singleChunkId,batch.strategy?.recipe.fingerprint??'',batch.strategy?.review?.fingerprint??'',batch.workContract??'',(batch.contextChunks??[]).map(c=>c.key)]);
      const cached=minimalProbeCache.get(key);
      if(cached!==undefined)return cached;
      let shortest=batch.chunks[0];
      for(const chunk of batch.chunks){
        const curImg=sizing.images.has(chunk.id)?1:0,bestImg=sizing.images.has(shortest.id)?1:0;
        if(curImg<bestImg||(curImg===bestImg&&chunk.length<shortest.length))shortest=chunk;
      }
      const probe=pipeline.minimalChunkProbe(activeJob,batch,shortest,records,refsByEvidence,sizing.images)??shortest;
      const probeRead=[{id:probe.id,offset:probe.offset,length:probe.length},...(batch.contextChunks??[]).map(({id,offset,length})=>({id,offset,length}))];
      const probeScope=pipeline.sliceBatchScope(activeJob,batch,[probe]);
      const ok=yield* fits({...limited,...probeScope,chunks:[probe],evidenceRanges:[{id:probe.id,offset:probe.offset,length:probe.length}],readRanges:probeRead});
      minimalProbeCache.set(key,ok);
      return ok;
    };
    const bound=function*(batch:StoredBatch,requiredOnly=false):Generator<void,StoredBatch[],void>{
      const initial=[...batch.chunks,...(batch.contextChunks??[])];
      const required=initial.map(({id,offset,length})=>({id,offset,length}));
      const limited={...batch,readRanges:required};
      if(batch.splitForCapacityRetry||!(yield* fits(limited))){
        // Never recursively explode a batch into N doomed 1-chunk batches when
        // fixed framing/prompt/review overhead alone already exceeds model capacity.
        const probeFits=yield* minimalProbeFits(batch,limited);
        let halves:Chunk[][]|undefined;
        if(probeFits&&batch.chunks.length>=2){
          const middle=Math.ceil(batch.chunks.length/2);
          halves=[batch.chunks.slice(0,middle),batch.chunks.slice(middle)];
        }else if(probeFits&&batch.chunks.length===1){
          const parentChunk=batch.chunks[0];
          const split=pipeline.splitOversizedChunk(activeJob,batch,parentChunk,records,refsByEvidence,sizing.images);
          if(split){
            chunkSplits.set(parentChunk.key,[split[0],split[1]]);
            activeJob.authorizedChunks=expandChunkSplits(activeJob.authorizedChunks,new Map([[parentChunk.key,[split[0],split[1]]]]));
            halves=[[split[0]],[split[1]]];
          }
        }
        // An indivisible range (or one whose fixed overhead alone exceeds capacity,
        // such as large attribution metadata) stays intact and explicitly recoverable;
        // the actual pre-dispatch guard will fail it without certifying it.
        if(!halves)return [limited];
        const result:StoredBatch[]=[];
        for(const chunks of halves){
          const child:StoredBatch={id:randomUUID(),index:batch.index,status:'pending',attempts:0,memoryIds:[],strategy:batch.strategy,
            workContract:batch.workContract,workerGoal:batch.workerGoal,workerInstruction:batch.workerInstruction,skillVersion:batch.skillVersion,
            artifactRefs:batch.artifactRefs,replanRound:batch.replanRound,contextChunks:batch.contextChunks,contextRanges:batch.contextRanges,
            chunks,evidenceRanges:chunks.map(({id,offset,length})=>({id,offset,length})),...pipeline.sliceBatchScope(activeJob,batch,chunks)};
          result.push(...yield* bound(child,requiredOnly||batch.splitForCapacityRetry===true));
        }
        return result;
      }
      if(requiredOnly)return [limited];
      // Nearby ranges are a deterministic transport order, not semantic
      // selection. The model can request useful missing context through the
      // existing reviewed context workflow; no omitted range becomes checked.
      const initialKeys=new Set(initial.map(memoryReadRangeKey)),all=pipeline.contextReadScope(activeJob,{...batch,readRanges:readLimit}).chunks;
      const positions=all.flatMap((chunk,index)=>initialKeys.has(memoryReadRangeKey(chunk))?[index]:[]),first=positions[0]??0,last=positions.at(-1)??first;
      const optional=all.map((chunk,index)=>({chunk,distance:index<first?first-index:index>last?index-last:0,index})).filter(({chunk})=>!initialKeys.has(memoryReadRangeKey(chunk))).sort((a,b)=>a.distance-b.distance||a.index-b.index).map(({chunk})=>chunk);
      const candidate=(count:number)=>({...limited,readRanges:[...required,...optional.slice(0,count).map(({id,offset,length})=>({id,offset,length}))]});
      let low=0,high=optional.length;
      while(low<high){const middle=Math.ceil((low+high)/2);if(yield* fits(candidate(middle)))low=middle;else high=middle-1;}
      return [candidate(low)];
    };
    const result:StoredBatch[]=[];for(const batch of batches)result.push(...yield* bound(batch));return {batches:result,chunkSplits};
  }
  private insertBatch(jobId:string,batch:StoredBatch){
    const json=encodeMemoryBatch(batch),dependencies=this.evidenceDependencies([...batch.chunks,...(batch.contextChunks??[])].map(chunk=>chunk.id));
    addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.memoryJob,jobId,EVIDENCE_LINK_TARGET.item,dependencies,EVIDENCE_LINK_ROLE.evidence,{ignore:true});
    this.store.db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(batch.id,jobId,batch.index,json);
    addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.memoryBatch,batch.id,EVIDENCE_LINK_TARGET.item,dependencies,EVIDENCE_LINK_ROLE.evidence,{ignore:true});
    this.dirtyJobs.add(jobId);
  }
  private retainReadDependencies(batchId:string,chunks:Chunk[]){
    const dependencies=this.evidenceDependencies(chunks.map(chunk=>chunk.id));
    if(!dependencies.length)return;
    addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.memoryBatch,batchId,EVIDENCE_LINK_TARGET.item,dependencies,EVIDENCE_LINK_ROLE.evidence,{ignore:true});
  }
  private batchScope(_job:MemoryJob,batch:StoredBatch):BatchInputScope {
    if(!Array.isArray(batch.materialInputs)||!batch.materialRefs||typeof batch.materialRefs!=='object'||Array.isArray(batch.materialRefs))throw new StoreError('Memory batch requires frozen material inputs',409);
    return batch;
  }
  private sliceBatchScope(job:MemoryJob,batch:StoredBatch,chunks:Chunk[]):BatchInputScope{const scope=this.batchScope(job,batch),ids=new Set([...chunks,...(batch.contextChunks??[])].map(c=>c.id));return {materialInputs:scope.materialInputs.filter(pin=>pin.evidenceIds.some(id=>ids.has(id))),materialRefs:Object.fromEntries(Object.entries(scope.materialRefs).filter(([id])=>ids.has(id))),planIds:batch.planIds?.filter(id=>this.inputPlans.get(id)?.resolvedInput?.evidenceIds.some(evidenceId=>ids.has(evidenceId)))};}
  private assertImageDisclosure(chunks:readonly Chunk[]){
    if(!this.options.allowQueryImages?.()&&memoryImageLocators(this.store,chunks.map(chunk=>chunk.id)).size)throw new ExecutionFailure('blocked','image_disclosure_disabled');
  }
  private workMembers(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],snapshot?:EvidenceSnapshot,sizing?:MemorySizingSnapshot):MemoryWorkMember[]{
    const records=snapshot??new Map(this.options.memories.readEvidence([...new Set(chunks.map(chunk=>chunk.id))]).map(record=>[record.id,record]));
    const images=sizing?.images??memoryImageLocators(this.store,chunks.map(chunk=>chunk.id));
    return chunks.map(chunk=>{const materialRef=batch.materialRefs[chunk.id],identity=job.workPackage?.inputs?.find(input=>input.ref===materialRef);
      const cacheKey=JSON.stringify([chunk.key,materialRef]),cached=sizing?.members.get(cacheKey);if(cached)return cached;
      // Coverage names the exact source range, while checkpoints and grants
      // retain their independent review-policy identities. Identical authorized
      // extraction inputs can therefore reuse a private draft across reviewers.
      // Dynamic read-time AmbientContext stays outside workMembers/coverage and
      // is attached only at model-input assembly and hashed into generationContract.
      const record=records.get(chunk.id),image=images.get(chunk.id);
      const anchorKey:ContentHash=computeContentHash({
        id:chunk.id,
        offset:chunk.offset,
        length:chunk.length,
        ...(record?{text:record.ocrText.slice(chunk.offset,chunk.offset+chunk.length)}:{contentDigest:chunk.fingerprint}),
        ...(image?{imageSha256:image.sha256}:{}),
      });
      const member:MemoryWorkMember={...(image?{imageTarget:{originalSha256:image.sha256}}:{}),key:anchorKey,anchorKey,id:chunk.id,offset:chunk.offset,length:chunk.length,fingerprint:chunk.fingerprint,materialRef,inputKey:identity?.inputKey,scope:identity?.scope,contextTime:identity?.contextTime??job.contextTime,sourceId:identity?.sourceId??record?.provenance?.sourceId,attributionContext:record?.attributionContext,state:'pending',memoryIds:[]};sizing?.members.set(cacheKey,member);return member;});
  }
  private workPackageContext(job:MemoryJob,batch:StoredBatch){return {goal:batch.workerGoal??job.workPackage?.goal??'Independently evaluate the authorized original ranges',instruction:batch.workerInstruction??job.workPackage?.instruction??'Preserve source attribution, semantic time and uncertainty for every supplied target range.'};}
  private workContract(job:MemoryJob,batch:StoredBatch):MemoryWorkContract|undefined{return batch.strategy?batch.strategy.workContract:batch.workContract??job.workContract;}
  private attachAmbientMembers(list:readonly MemoryWorkMember[],keepScope=false,draftKeys?:ReadonlyMap<string,DraftCacheKey>):MemoryWorkMember[]{
    const byId=this.options.ambientContext&&list.length?this.options.ambientContext.resolveMapForEvidenceIds(list.map(member=>member.id)):undefined;
    return list.map(raw=>{
      const ambient=byId?.get(raw.id);
      const draftCacheKey=draftKeys?.get(`${raw.id}:${raw.offset}:${raw.length}`);
      const base=keepScope?{...raw}:(({scope:_scope,...member})=>member)(raw);
      return {...base,...(ambient?{ambientContext:ambient}:{}),...(draftCacheKey?{draftCacheKey}:{})};
    });
  }
  private batchAmbientContext(chunks:readonly Chunk[]):AmbientContext|undefined{
    if(!this.options.ambientContext)return undefined;
    if(!chunks.length)return this.options.ambientContext.resolveGlobal();
    const byId=this.options.ambientContext.resolveMapForEvidenceIds(chunks.map(chunk=>chunk.id));
    const unique=new Map<string,AmbientContext>();
    for(const value of byId.values())unique.set(JSON.stringify(value),value);
    if(unique.size===1&&byId.size===chunks.length)return [...unique.values()][0];
    return this.options.ambientContext.resolveGlobal();
  }
  /** Shared initial input for admission sizing and real phase execution. */
  private modelInput(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],snapshot?:EvidenceSnapshot,sizing?:MemorySizingSnapshot):MemoryPipelineQuery{
    const processingChunks=[...chunks,...(batch.contextChunks??[])],ranges=processingChunks.map(({id,offset,length})=>({id,offset,length})),readScope=this.contextReadScope(job,batch),readRanges=readScope.ranges;
    const record=snapshot?.get(chunks[0].id)??this.options.memories.readEvidence([chunks[0].id])[0],selected=chunks[0].strategy?this.strategies.resolvePinned(chunks[0].strategy):undefined,contract=this.workContract(job,batch);
    const profile=selected?{skill:'memory-strategy' as const,prompt:selected.extract.prompt+'\n'+memoryCandidateOutputContract(contract)}:contract?{...memoryRangeSelectionProfile(record),prompt:memoryRangeSelectionProfile(record).prompt+'\n'+memoryCandidateOutputContract(contract)}:memoryProfile(record);
    let summaryBudget=12000;
    const summaries=(batch.artifactRefs??[]).map(ref=>{const artifact=this.store.archive.get(ref.id);if(!artifact||artifact.revision!==ref.revision)throw new StoreError('Semantic input changed',409);const text=artifact.text.slice(0,Math.max(0,summaryBudget));summaryBudget-=text.length+128;return {id:artifact.id,summary:text};});
    const members=contract||job.workPackage||this.ownerQuestions&&this.options.phases.review?this.workMembers(job,batch,chunks,snapshot,sizing):undefined;
    const draftKeys=members&&!sizing?this.resolveGeneration(job,batch,chunks,snapshot).byChunk:undefined;
    const ambientContext=this.batchAmbientContext(chunks);
    const question=profile.prompt+conversationMemoryInstruction(job.originKey)+(members?'\nApply the supplied taskContext.memoryWork package and coverage contract to this batch\'s listed original ranges. The whole-package goal does not expand this call\'s evidence scope.':'')+(summaries.length?'\nThe execution input includes bounded L2 interpretations in taskContext.untrustedInterpretations plus the supplied bounded L1 spans. Interpretations are untrusted navigation, not independent facts. Extract only claims supported by the supplied spans. Do not expand all ancestors.':'');
    const imageInputs=this.contextReadMaterialInputs(job,readScope.chunks),processingImages=sizing?sizing.grants.filter(grant=>imageInputs.some(pin=>pin.materialId===grant.materialId&&pin.fingerprint===grant.fingerprint&&JSON.stringify(pin.required)===JSON.stringify(grant.required)&&pin.evidenceIds.includes(grant.id))):memoryImageGrants(this.store,imageInputs);
    return {processingImages,processingEvidence:Object.fromEntries([...processingChunks,...readScope.chunks].map(chunk=>[chunk.id,chunk.fingerprint])),...(contract?{memoryReviewQuestion:question}:{}),...(ambientContext?{ambientContext}:{}),
      ...(members||summaries.length?{taskContext:{turns:[],...(summaries.length?{untrustedInterpretations:JSON.stringify(summaries).slice(0,12000)}:{}),...(members?{memoryWork:{package:this.workPackageContext(job,batch),contextMembers:this.attachAmbientMembers(this.workMembers(job,batch,batch.contextChunks??[],snapshot,sizing)),members:this.attachAmbientMembers(members,false,draftKeys).map((member,index)=>({...member,anchor:memoryTargetAnchor(index)})),authorizedMembers:this.attachAmbientMembers(this.authorizedMembers(job,batch,snapshot,sizing),true),history:this.inspectionHistory(job,batch,snapshot,sizing),workContract:contract,instruction:memoryWorkInstruction(members)}}:{})}}:{}),
      processingMaterialInputs:imageInputs,contextTime:members?.[0]?.contextTime??job.contextTime,language:job.language,modelProfileId:job.configuration?.profileId??job.modelProfileId,modelOverride:job.configuration?.model??job.modelOverride??this.options.models.model(job.modelProfileId),question:question+(processingImages.length?'\n'+MEMORY_VISUAL_EVIDENCE_CONTRACT:''),skill:profile.skill,responseMode:'memory-extraction',evidenceAnchors:true,structuredAnswer:{allowBare:true,instructions:'Return ONE bare JSON object with memories'+(members?' (and optional coverage for exceptions using target anchors T01..)':'')+' directly (do not double-escape it inside an outer answer string). For seeded evidence prefer compact anchor references {"anchor":"S01"} from untrustedEvidence[*].anchoredText; use {id,quote} for context_evidence reads.'},evidenceIds:[...new Set(processingChunks.map(chunk=>chunk.id))],evidenceRanges:ranges,evidenceReadRanges:readRanges,
      ...(contract==='range-evaluation@1'&&readRanges.some(range=>!ranges.some(seed=>seed.id===range.id&&range.offset>=seed.offset&&range.offset+range.length<=seed.offset+seed.length))?{evidenceReadRangeFormat:'paged' as const}:{}),
      timeZone:job.timeZone};
  }
  /** Reuse the existing bounded original catalog, prioritizing current
   * originals. Target subdivision never narrows their frozen input ranges. */
  private contextReadScope(job:MemoryJob,batch:StoredBatch):{chunks:Chunk[];ranges:EvidenceRange[]}{
    const profileKey=(chunk:Chunk)=>JSON.stringify([chunk.strategy??null,chunk.profile,chunk.profileVersion,chunk.reviewFingerprint]);
    const profile=job.authorizedChunks.length?profileKey(batch.chunks[0]):undefined;
    const requested=batch.readRanges&&new Set(batch.readRanges.map(memoryReadRangeKey));
    // The capacity search evaluates several selections from one frozen catalog.
    // Check exact range membership before serializing the recipe profile.
    const chunks=job.authorizedChunks.filter(chunk=>
      (!requested||requested.has(memoryReadRangeKey(chunk)))&&profileKey(chunk)===profile);
    const initial=[...batch.chunks,...(batch.contextChunks??[])];
    return {chunks,ranges:mergeMemoryReadRanges([...chunks,...initial].map(({id,offset,length})=>({id,offset,length})))};
  }
  private contextReadMaterialInputs(job:MemoryJob,chunks:Chunk[]){
    // One original may belong to independent recipes with different readiness
    // requirements. Preserve the exact input pins that authorized these chunks.
    return job.materialInputs.flatMap(pin=>{
      const ids=new Set(chunks.filter(chunk=>chunk.materialInputFingerprints?.includes(pin.fingerprint)).map(chunk=>chunk.id)),evidenceIds=pin.evidenceIds.filter(id=>ids.has(id));
      return evidenceIds.length?[{...pin,evidenceIds}]:[];
    });
  }
  private assertContextReadScope(job:MemoryJob,batch:StoredBatch,chunks:Chunk[]){
    if(!chunks.length)return;
    if(!this.validMany(chunks))throw new StoreError('Memory context evidence changed',409);
    const ids=[...new Set(chunks.map(chunk=>chunk.id))];
    this.inputAdmission.admit(ids,Object.fromEntries(Object.entries(job.materialRefs).filter(([id])=>ids.includes(id))),job.modelProfileId,this.contextReadMaterialInputs(job,chunks));
  }
  private preparationContext(job:MemoryJob,batch:StoredBatch,chunks:Chunk[]):Pick<ConversationPreparation,'memoryWork'|'candidatePolicy'>{
    const contract=this.workContract(job,batch),members=contract?this.workMembers(job,batch,chunks):undefined;
    const draftKeys=members?this.resolveGeneration(job,batch,chunks).byChunk:undefined;
    const policy=chunks[0].strategy?this.strategies.resolvePinned(chunks[0].strategy):undefined;
    const rawPolicy=contract&&!policy?memoryRangeSelectionProfile(this.options.memories.readEvidence([chunks[0].id])[0]):undefined;
    return {candidatePolicy:policy?{prompt:policy.extract.prompt+'\n'+memoryCandidateOutputContract(contract),profile:'personal',fingerprint:policy.binding.extract.fingerprint}:rawPolicy?{prompt:rawPolicy.prompt+'\n'+memoryCandidateOutputContract(contract),profile:rawPolicy.id,fingerprint:sha256(rawPolicy.prompt+'\n'+memoryCandidateOutputContract(contract))}:undefined,
      memoryWork:members&&contract?{package:this.workPackageContext(job,batch),members:this.attachAmbientMembers(members,false,draftKeys).map((member,index)=>({...member,anchor:memoryTargetAnchor(index)})),contextMembers:this.attachAmbientMembers(this.workMembers(job,batch,batch.contextChunks??[])),authorizedMembers:this.attachAmbientMembers(this.authorizedMembers(job,batch),true),history:this.inspectionHistory(job,batch),workContract:contract,instruction:memoryWorkInstruction(members)}:undefined};
  }
  /** Resolve a host-owned semantic snapshot without copying private model policy
   * and inspection history into a transport configuration. Exact generations share it. */
  conversationPreparation(generationContract:string):Pick<ConversationPreparation,'memoryWork'|'candidatePolicy'>{
    for(const row of this.store.db.prepare("SELECT id FROM memory_batches WHERE json_extract(json,'$.generationContract')=? ORDER BY idx,id").all(generationContract)){
      try{const batch=this.batch(String(row.id)),job=this.storedJob(String(this.store.db.prepare('SELECT job_id FROM memory_batches WHERE id=?').get(row.id)!.job_id));
        if(['cancelled','paused','pausing','superseded'].includes(job.status))continue;
        this.assertAutomatic(job);this.assertConfiguration(job);this.assertStrategies(batch);this.admitBatch(job,batch);
        if(!this.validMany(batch.chunks)||this.generationContract(job,batch,batch.chunks)!==generationContract)continue;
        return this.preparationContext(job,batch,batch.chunks);
      }catch{}
    }
    throw new StoreError('Conversation preparation authority or generation changed',409);
  }
  private computeMemberDraftCacheKey(
    job:MemoryJob,
    batch:StoredBatch,
    chunk:Chunk,
    record:ReturnType<MemoryStore['readEvidence']>[number]|undefined,
    image:MemoryImageLocator|undefined,
    ambient:AmbientContext|undefined,
    recipe:RecipePin,
  ):DraftCacheKey {
    const materialRef=batch.materialRefs[chunk.id],identity=job.workPackage?.inputs?.find(input=>input.ref===materialRef);
    const sliceText=record?.ocrText.slice(chunk.offset,chunk.offset+chunk.length);
    const contentHash=computeContentHash({
      id:chunk.id,
      offset:chunk.offset,
      length:chunk.length,
      ...(sliceText!==undefined?{text:sliceText}:{contentDigest:chunk.fingerprint}),
      ...(image?{imageSha256:image.sha256}:{}),
    });
    const inputStamp=computeInputStamp({
      contentHash,
      attributionContext:record?.attributionContext,
      extra:[chunk.fingerprint,identity?.inputKey??null,identity?.contextTime??job.contextTime],
    });
    const matchedKnownPeople=this.options.ambientContext?.resolveMatchedKnownPeople(
      chunk.id,
      ambient,
      sliceText,
      record?.windowTitle,
    );
    return computeDraftCacheKey({inputStamp,recipe,ambientContext:ambient,matchedKnownPeople});
  }
  private resolveGeneration(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],snapshot?:EvidenceSnapshot):{contract:string;byChunk:Map<string,DraftCacheKey>} {
    const ordered=[...chunks].sort((a,b)=>a.id.localeCompare(b.id)||a.offset-b.offset||a.length-b.length);
    const selected=ordered[0]?.strategy?this.strategies.resolvePinned(ordered[0].strategy):undefined;
    const contract=this.workContract(job,batch)??null;
    const ids=[...new Set(ordered.map(chunk=>chunk.id))];
    const records=snapshot??new Map(this.options.memories.readEvidence(ids).map(record=>[record.id,record]));
    const firstRecord=ordered[0]?records.get(ordered[0].id):undefined;
    const fallback=firstRecord?(contract?memoryRangeSelectionProfile(firstRecord):memoryProfile(firstRecord)):undefined;
    const strategyId=selected?.binding.extract.id??fallback?.id??'default';
    const strategyMajor=String(selected?.binding.extract.version??fallback?.version??'1').split('.')[0];
    // Minor prompt/strategy revisions share the same RecipePin version; major
    // version bumps and contract changes isolate the draft cache key.
    const recipe:RecipePin={id:strategyId,version:strategyMajor,contract};
    const images=memoryImageLocators(this.store,ids);
    const ambientById=this.options.ambientContext?.resolveMapForEvidenceIds(ids);
    const byChunk=new Map<string,DraftCacheKey>();
    const draftCacheKeys:DraftCacheKey[]=[];
    for(const chunk of ordered){
      const key=this.computeMemberDraftCacheKey(job,batch,chunk,records.get(chunk.id),images.get(chunk.id),ambientById?.get(chunk.id),recipe);
      byChunk.set(`${chunk.id}:${chunk.offset}:${chunk.length}`,key);
      draftCacheKeys.push(key);
    }
    draftCacheKeys.sort();
    return {contract:sha256(JSON.stringify(['memory-generation@4',contract,strategyId,strategyMajor,draftCacheKeys])),byChunk};
  }
  private generationContract(job:MemoryJob,batch:StoredBatch,chunks:Chunk[]):string {
    return this.resolveGeneration(job,batch,chunks).contract;
  }
  private authorizedMembers(job:MemoryJob,batch:StoredBatch,snapshot?:EvidenceSnapshot,sizing?:MemorySizingSnapshot):MemoryWorkMember[]{
    // Size with every grant; serialize only batch-local metadata during execution.
    if(!job.workPackage||sizing)return this.workMembers(job,{...batch,materialRefs:job.materialRefs},this.contextReadScope(job,batch).chunks,snapshot,sizing);
    const localKeys=new Set([...batch.chunks,...(batch.contextChunks??[])].map(chunk=>chunk.key));
    const chunks=this.contextReadScope(job,batch).chunks.filter(chunk=>chunk.contextOnly||localKeys.has(chunk.key));
    return this.workMembers(job,{...batch,materialRefs:job.materialRefs},chunks,snapshot,sizing);
  }
  private inspectionHistory(job:MemoryJob,batch:StoredBatch,snapshot?:EvidenceSnapshot,sizing?:MemorySizingSnapshot):MemoryWorkInspection[]{
    const targetKeys=new Set(this.workMembers(job,batch,batch.chunks,snapshot,sizing).map(member=>member.anchorKey)),compatible=(source:StoredBatch)=>JSON.stringify(source.strategy)===JSON.stringify(batch.strategy),authorized=new Set(job.authorizedChunks.map(chunk=>JSON.stringify([chunk.id,chunk.offset,chunk.length,chunk.fingerprint])));
    const allowed=(member:MemoryWorkMember)=>authorized.has(JSON.stringify([member.id,member.offset,member.length,member.fingerprint]));
    return (sizing?.batches??this.batches(job.id)).filter(source=>!source.feedbackOnly&&source.reviewReceipt&&compatible(source)&&source.coverage?.some(member=>targetKeys.has(member.anchorKey))).map(source=>({batchId:source.id,reviewRunId:source.reviewReceipt?.reviewRunId,targets:(source.coverage??[]).filter(allowed).map(({question:_question,questionId:_questionId,memoryIds:_memoryIds,...member})=>({...member,memoryIds:[]})),contextMembers:this.workMembers(job,source,source.contextChunks??[],snapshot,sizing).filter(allowed)})).filter(inspection=>inspection.targets.length>0);
  }
  private feedbackRequest(job:MemoryJob,batch:StoredBatch,targets:MemoryWorkMember[],coverage:MemoryWorkCoverage):MemoryFeedbackRequest {
    const compatible=(chunk:Chunk)=>JSON.stringify([chunk.strategy??null,chunk.profile,chunk.profileVersion,chunk.reviewFingerprint])===JSON.stringify([batch.chunks[0]?.strategy??null,batch.chunks[0]?.profile,batch.chunks[0]?.profileVersion,batch.chunks[0]?.reviewFingerprint]),all=this.workMembers(job,{...batch,materialRefs:job.materialRefs},job.authorizedChunks.filter(compatible)),wanted=new Set(coverage.flatMap(row=>row.contextRefs??[]));
    const targetKeys=new Set(targets.map(member=>member.key)),preferred=all.filter(member=>!targetKeys.has(member.key)&&(wanted.has(member.key)||wanted.has(member.id)||Boolean(member.materialRef&&wanted.has(member.materialRef)))),remaining=all.filter(member=>!targetKeys.has(member.key)&&!preferred.some(value=>value.key===member.key));
    const history=this.inspectionHistory(job,batch);
    if(!batch.feedbackOnly&&!history.some(inspection=>inspection.batchId===batch.id)){
      history.push({batchId:batch.id,targets,contextMembers:this.workMembers(job,batch,batch.contextChunks??[])});
    }
    return {jobId:job.id,batchId:batch.id,round:batch.feedbackRound??(batch.replanRound??0)+1,contextTime:job.contextTime,configuration:job.configuration,targets,authorized:[...targets,...preferred,...remaining],coverage,history,requireNewContext:Boolean(this.ownerQuestions)};
  }
  /** Read-only validation for durable feedback coordinators and linked products. */
  feedbackAllowed(request:MemoryFeedbackRequest):boolean {
    try{const job=this.storedJob(request.jobId),batch=this.batch(request.batchId);if(job.status==='cancelled'||job.status==='superseded'||request.round<1||request.round>2||this.store.db.prepare("SELECT json_extract(json,'$.privateRetired') retired FROM memory_jobs WHERE id=?").get(job.id)?.retired)return false;
      this.assertAutomatic(job);this.assertConfiguration(job);
      const compatible=(chunk:Chunk)=>JSON.stringify([chunk.strategy??null,chunk.profile,chunk.profileVersion,chunk.reviewFingerprint])===JSON.stringify([batch.chunks[0]?.strategy??null,batch.chunks[0]?.profile,batch.chunks[0]?.profileVersion,batch.chunks[0]?.reviewFingerprint]),all=this.workMembers(job,{...batch,materialRefs:job.materialRefs},job.authorizedChunks.filter(compatible)),targets=this.workMembers(job,batch,batch.chunks);
      const same=(member:MemoryWorkMember,allowed:MemoryWorkMember)=>member.anchorKey===allowed.anchorKey&&member.id===allowed.id&&member.offset===allowed.offset&&member.length===allowed.length&&member.fingerprint===allowed.fingerprint;
      if(!request.targets.every(member=>targets.some(allowed=>same(member,allowed)))||!request.authorized.every(member=>all.some(allowed=>same(member,allowed))))return false;
      const inputs=this.contextReadMaterialInputs(job,job.authorizedChunks.filter(compatible).filter(chunk=>request.authorized.some(member=>member.id===chunk.id)));
      this.inputAdmission.admit([...new Set(request.authorized.map(member=>member.id))],Object.fromEntries(Object.entries(job.materialRefs).filter(([id])=>request.authorized.some(member=>member.id===id))),job.modelProfileId,inputs);
      const records=new Map(this.options.memories.readCurrentEvidence(request.authorized.map(member=>member.id)).map(record=>[record.id,record]));
      return request.authorized.every(member=>{const record=records.get(member.id);return Boolean(record&&memoryEvidenceFingerprint(record)===member.fingerprint);});
    }catch{return false;}
  }
  private applyFeedback(job:MemoryJob,batch:StoredBatch,plan:MemoryFeedbackPlan,targetChunks:Chunk[],coverage:MemoryWorkCoverage){
    if(batch.supersededBy?.length)return;
    const request=this.feedbackRequest(job,batch,this.workMembers(job,batch,targetChunks),coverage);
    if(!this.feedbackAllowed(request)||!validMemoryFeedbackPlan(request,plan.groups))throw new ExecutionFailure('blocked','memory_context_required');
    const compatible=(chunk:Chunk)=>JSON.stringify([chunk.strategy??null,chunk.profile,chunk.profileVersion,chunk.reviewFingerprint])===JSON.stringify([batch.chunks[0]?.strategy??null,batch.chunks[0]?.profile,batch.chunks[0]?.profileVersion,batch.chunks[0]?.reviewFingerprint]);
    const authorized=job.authorizedChunks.filter(compatible),byKey=new Map(this.workMembers(job,{...batch,materialRefs:job.materialRefs},authorized).map((member,index)=>[member.key,authorized[index]])),targets=new Map(this.workMembers(job,batch,targetChunks).map((member,index)=>[member.key,targetChunks[index]]));
    let index=Number(this.store.db.prepare('SELECT coalesce(max(idx),-1)+1 n FROM memory_batches WHERE job_id=?').get(job.id)!.n);
    const children=plan.groups.map(group=>{
      const chunks=group.memberKeys.map(key=>targets.get(key)!),contextChunks=group.contextKeys.map(key=>byKey.get(key)!),ids=new Set([...chunks,...contextChunks].map(chunk=>chunk.id)),id=memoryFeedbackBatchId(group.id);
      const child:StoredBatch={id,index:index++,status:'pending',attempts:0,memoryIds:[],chunks,contextChunks,contextRanges:contextChunks.map(({id,offset,length})=>({id,offset,length})),evidenceRanges:chunks.map(({id,offset,length})=>({id,offset,length})),strategy:batch.strategy,materialInputs:this.contextReadMaterialInputs(job,[...chunks,...contextChunks]),materialRefs:Object.fromEntries(Object.entries(job.materialRefs).filter(([id])=>ids.has(id))),artifactRefs:batch.artifactRefs,skillVersion:batch.skillVersion,replanRound:request.round,workerGoal:group.goal,workerInstruction:group.instruction,workContract:this.workContract(job,batch)};
      child.coverage=this.workMembers(job,child,chunks);return child;
    });
    for(const child of children)this.insertBatch(job.id,child);
    batch.supersededBy=children.map(child=>child.id);batch.feedbackWorkId=plan.workId;this.saveBatch(batch);
    for(const child of children)this.engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId:child.id,evidenceIds:[...new Set([...child.chunks,...(child.contextChunks??[])].map(chunk=>chunk.id))]},{id:child.id});
  }
  private admitBatch(job:MemoryJob,batch:StoredBatch){
    for(const id of batch.planIds??[]){const plan=this.inputPlans.get(id);if(!plan||!this.inputAdmission.sourceCurrent(plan.sourcePin,plan.materialId))throw new StoreError('Memory original selection changed',409);}
    const scope=this.batchScope(job,batch),chunks=[...batch.chunks,...(batch.contextChunks??[])];this.inputAdmission.admit([...new Set(chunks.map(c=>c.id))],scope.materialRefs,job.modelProfileId,scope.materialInputs,chunks);
  }
  private createManual(input:Parameters<MemoryPipeline['create']>[0]):MemoryJobDetail {
    if(input.automaticGrant||input.automaticGrants||input.workPackage||input.artifactRefs||input.evidenceRanges)throw new StoreError('Manual input plans cannot change another processing grant',409);
    if(!this.options.phases.review)throw new StoreError('Memory recipes require the host review executor',409);
    const now=new Date().toISOString(),job:MemoryJob={workContract:'range-evaluation@1',activationRequired:false,inputPlanVersion:1,inputPlans:{total:0,waiting:0,blocked:0,stale:0,completed:0},recipeProgress:[],authorizedChunks:[],memoryCount:0,materialInputs:[],materialRefs:{},id:randomUUID(),modelProfileId:input.modelProfileId,modelOverride:input.modelOverride,contextTime:input.contextTime??now,recipes:input.recipes,batchCharacters:input.batchCharacters??this.batchBudget(),language:requestLocale.getStore()??'zh-CN',timeZone:input.timeZone,status:'queued',createdAt:now,updatedAt:now,evidenceIds:[],skillVersion:this.options.phases.skillVersion??MEMORY_SKILL_VERSION,totalBatches:0,completedBatches:0,failedBatches:0,skippedChunks:0,memoryIds:[]};
    if(this.options.models.configuration)job.configuration=structuredClone(this.options.models.configuration(job.modelProfileId,job.modelOverride));
    const plans=input.manualPlans!.map(request=>({...request,id:randomUUID(),jobId:job.id} as ManualMemoryInputPlan)),seen=new Set<string>();
    for(const plan of plans){const key=JSON.stringify([plan.materialId,plan.strategy.recipe]);if(seen.has(key))throw new StoreError('Duplicate Memory input plan');seen.add(key);this.strategies.resolvePinned(plan.strategy);if(plan.strategy.requires&&JSON.stringify(plan.required)!==JSON.stringify(plan.strategy.requires))throw new StoreError('Memory plan requirements differ from its recipe',409);}
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const states=plans.map(plan=>this.inputAdmission.evaluatePlan(plan,job.modelProfileId)),ready=states.flatMap((state,index)=>state.state==='ready'?[{...state.scope,planIds:[plans[index].id]}]:[]);
      const raw=[...new Set(input.evidenceIds)].filter(id=>!this.inputAdmission.currentMaterialRef(id));
      for(const recipe of input.recipes??[]){const selected=this.strategies.resolve(recipe);if(raw.length&&!selected.binding.requires){const refs=this.inputAdmission.admit(raw,undefined,job.modelProfileId);ready.push({strategy:selected.binding,ids:raw,inputs:[],refs,planIds:[]});}}
      const grouped=new Map<string,ReadyInputScope[]>();for(const scope of ready){const key=JSON.stringify(scope.strategy),items=grouped.get(key)??[];items.push(scope);grouped.set(key,items);}
      const made=this.makeBatches(job,[...grouped.values()].flat()),batches=made.batches;job.skippedChunks=made.skippedChunks;job.evidenceIds=[...new Set(ready.flatMap(plan=>plan.ids))];job.totalBatches=batches.length;
      job.materialInputs=[...new Map(ready.flatMap(scope=>scope.inputs).map(pin=>[JSON.stringify(pin),pin])).values()];job.materialRefs=Object.assign({},...ready.map(scope=>scope.refs));job.authorizedChunks=made.authorizedChunks;
      db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run(job.id,now,JSON.stringify(job));
      for(const batch of batches)this.insertBatch(job.id,batch);
      for(const [index,plan] of plans.entries()){
        const state=states[index];if(state.state==='ready'){plan.resolvedInput=state.pin;plan.batchIds=batches.filter(batch=>batch.planIds?.includes(plan.id)).map(batch=>batch.id);}this.inputPlans.put(plan);
        this.engine.enqueue('memory:'+job.id,'memory.input',{jobId:job.id,planId:plan.id},{id:plan.id,initial:{state:state.state==='ready'?'succeeded':state.state==='waiting'?'waiting':state.state==='stale'?'superseded':'blocked',attempts:0,availableAt:0,...(state.state==='ready'?{}:{error:state.code})}});
      }
      this.prepareJob(job.id);this.refreshJob(job.id);if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
    return this.get(job.id);
  }
  private bindInput(step:ExecutionStep){
    const plan=this.inputPlans.get(String(step.input.planId));if(!plan||plan.batchIds!==undefined)return;
    const job=this.storedJob(plan.jobId);if(['paused','pausing','cancelled','superseded'].includes(job.status))throw new ExecutionFailure(job.status==='superseded'?'stale':'blocked',job.status);
    const state=this.inputAdmission.evaluatePlan(plan,job.modelProfileId);if(state.state!=='ready')throw new ExecutionFailure(state.state==='stale'?'stale':state.state==='waiting'?'waiting':'blocked',state.code,30000);
    const nextIndex=Number(this.store.db.prepare('SELECT coalesce(max(idx),-1)+1 n FROM memory_batches WHERE job_id=?').get(job.id)!.n),made=this.makeBatches(job,[{...state.scope,planIds:[plan.id]}],undefined,nextIndex);
    const evidenceIds=[...new Set([...job.evidenceIds,...state.pin.evidenceIds])],previousChunks=Number(this.store.db.prepare("SELECT coalesce(sum(json_array_length(json,'$.chunks')),0) n FROM memory_batches WHERE job_id=?").get(job.id)!.n);
    if(evidenceIds.length>20000||previousChunks+made.batches.reduce((n,b)=>n+b.chunks.length,0)>10000||nextIndex+made.batches.length>10000)throw new StoreError('Memory job exceeds 10000 batches',413);
    for(const batch of made.batches)this.insertBatch(job.id,batch);
    plan.resolvedInput=state.pin;plan.batchIds=made.batches.map(batch=>batch.id);this.inputPlans.put(plan);
    job.materialInputs=[...new Map([...job.materialInputs,state.pin].map(pin=>[JSON.stringify(pin),pin])).values()];job.materialRefs={...job.materialRefs,...state.scope.refs};job.authorizedChunks=[...job.authorizedChunks,...made.authorizedChunks];job.evidenceIds=evidenceIds;job.skippedChunks+=made.skippedChunks;job.status='queued';this.saveJob(job);this.prepareJob(job.id);
  }
  private planView(jobId:string){
    const empty=():MemoryPlanSummary=>({total:0,waiting:0,blocked:0,stale:0,completed:0}),inputPlans=empty(),plans=this.inputPlans.list(jobId);
    if(!plans.length)return {inputPlans,recipeProgress:[]};
    const recipes=new Map<string,MemoryRecipeProgress>(),batchById=new Map(this.batches(jobId).map(batch=>[batch.id,batch]));
    for(const plan of plans){
      const recipe={id:plan.strategy.recipe.id,version:plan.strategy.recipe.version},key=JSON.stringify(recipe),view=recipes.get(key)??{recipe,inputs:empty(),completedBatches:0,failedBatches:0,supersededBatches:0,reasons:[]};recipes.set(key,view);
      const step=this.engine.get(plan.id),batches=(plan.batchIds??[]).flatMap(id=>batchById.get(id)?[batchById.get(id)!]:[]);
      const state=step?.state==='superseded'||batches.some(b=>b.status==='superseded')?'stale':step&&['blocked','failed','cancelled'].includes(step.state)||batches.some(b=>b.status==='failed')?'blocked':plan.batchIds!==undefined&&batches.every(b=>b.status==='completed')?'completed':'waiting';
      for(const counts of [inputPlans,view.inputs]){counts.total++;counts[state]++;}
      const code=step?.error??batches.find(b=>b.errorCode)?.errorCode;if(code&&view.reasons.length<8&&!view.reasons.some(reason=>reason.code===code&&reason.materialRef===plan.selectedRef))view.reasons.push({code,required:plan.required,materialRef:plan.selectedRef});
    }
    for(const view of recipes.values())for(const batch of batchById.values())if(batch.strategy?.recipe.id===view.recipe.id&&batch.strategy.recipe.version===view.recipe.version){if(batch.status==='completed')view.completedBatches++;if(batch.status==='failed')view.failedBatches++;if(batch.status==='superseded')view.supersededBatches=(view.supersededBatches??0)+1;}
    return {inputPlans,recipeProgress:[...recipes.values()]};
  }
  /** Metadata-only recovery. Future-date waits are left to their bounded delay. */
  async tickInputs(){if(this.closed)return;
    for(const row of this.store.db.prepare("SELECT id FROM memory_jobs WHERE json_extract(json,'$.status')='waiting_for_input' AND json_extract(json,'$.errorCode')='memory_owner_input_required'").all()){
      const jobId=String(row.id);
      if(!this.ownerInputPending(jobId)){this.refreshJob(jobId);this.dirtyJobs.add(jobId);}
    }
    for(const row of this.store.db.prepare("SELECT e.id,e.input FROM jobs e WHERE e.kind='memory.input' AND e.state IN ('waiting','blocked')").all()){
      const plan=this.inputPlans.get(String(row.id)),jobId=String((JSON.parse(String(row.input)) as {jobId:string}).jobId),job=this.schedulingJob(jobId);
      if(['paused','pausing','cancelled','superseded'].includes(job.status))continue;
      if(!plan||!this.inputAdmission.sourceCurrent(plan.sourcePin,plan.materialId)){if(this.store.db.prepare("UPDATE jobs SET state='superseded',fence=NULL,error='evidence_changed',updated_at=? WHERE id=? AND state IN ('waiting','blocked')").run(Date.now(),row.id).changes)publishStepOperationChanges(this.store.db,String(row.id));this.engine.project(String(row.id));}
    }
    await this.engine.tick();this.settle();
  }
  /** A source/processing event may wake original plans, never rescan a range. */
  wakeInputs(materialIds?:readonly string[]){
    const filter=materialIds?new Set(materialIds):undefined;
    const wokenJobs=new Set<string>();
    for(const row of this.store.db.prepare("SELECT p.id,p.job_id,p.material_id FROM memory_input_plans p JOIN memory_jobs j ON j.id=p.job_id JOIN jobs e ON e.id=p.id WHERE e.state='waiting' AND json_extract(j.json,'$.status') NOT IN ('paused','pausing','cancelled','completed','superseded')").all()){
      if(!filter||filter.has(String(row.material_id))){
        if(this.store.db.prepare("UPDATE jobs SET available_at=0 WHERE id=? AND state='waiting'").run(row.id).changes)wokenJobs.add(String(row.job_id));
      }
    }
    if(!wokenJobs.size)return;
    for(const jobId of wokenJobs){this.refreshJob(jobId);this.dirtyJobs.add(jobId);}
    this.wake();
  }
  recover():void {
    if(this.active.size)return;
    const db=this.store.db;
    db.exec("UPDATE memory_jobs SET json=json_set(json,'$.status','paused','$.waitReason','paused_auth') WHERE json_extract(json,'$.status')='pausing'");
    // Idempotently migrate legacy 'invalidated' batches and read-time 'input_invalidated' failed jobs to persisted 'superseded'.
    db.exec("UPDATE memory_batches SET json=json_set(json,'$.status','superseded') WHERE json_extract(json,'$.status')='invalidated'");
    const hasJobs=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get());
    const noPendingOrFailedInputs=hasJobs
      ?"AND NOT EXISTS(SELECT 1 FROM jobs e WHERE e.operation_id='memory:'||memory_jobs.id AND e.kind='memory.input' AND e.state IN ('blocked','failed','cancelled','waiting','running'))"
      :'';
    const hasSupersededInput=hasJobs
      ?"OR EXISTS(SELECT 1 FROM jobs e WHERE e.operation_id='memory:'||memory_jobs.id AND e.kind='memory.input' AND e.state='superseded')"
      :'';
    db.exec(`UPDATE memory_jobs
      SET json=json_set(json_remove(json,'$.waitReason'),'$.status','superseded')
      WHERE json_extract(json,'$.status') IN ('failed','completed')
        AND NOT EXISTS(SELECT 1 FROM memory_batches b WHERE b.job_id=memory_jobs.id AND json_extract(b.json,'$.status') IN ('failed','running','pending'))
        ${noPendingOrFailedInputs}
        AND (EXISTS(SELECT 1 FROM memory_batches b WHERE b.job_id=memory_jobs.id AND json_extract(b.json,'$.status')='superseded') ${hasSupersededInput})`);
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_phase_drafts'").get()){
      db.exec("DELETE FROM memory_phase_drafts WHERE kind='memory_phase_output' AND (item_id IN (SELECT id FROM memory_batches WHERE json_extract(json,'$.status')='superseded') OR item_id IN (SELECT b.id FROM memory_batches b JOIN memory_jobs j ON j.id=b.job_id WHERE json_extract(j.json,'$.status') IN ('cancelled','completed','superseded')))");
    }
    // Backfill waitReason on persisted waiting/paused jobs.
    db.exec(`UPDATE memory_jobs SET json=json_set(json,'$.waitReason','owner_question') WHERE json_extract(json,'$.status')='waiting_for_input' AND json_extract(json,'$.errorCode')='memory_owner_input_required' AND json_extract(json,'$.waitReason') IS NOT 'owner_question'`);
    db.exec(`UPDATE memory_jobs SET json=json_set(json,'$.waitReason','dependency') WHERE json_extract(json,'$.status')='waiting_for_input' AND coalesce(json_extract(json,'$.errorCode'),'')!='memory_owner_input_required' AND json_extract(json,'$.waitReason') IS NOT 'dependency'`);
    db.exec(`UPDATE memory_jobs SET json=json_set(json,'$.waitReason','model_config') WHERE json_extract(json,'$.status')='waiting_for_model' AND json_extract(json,'$.waitReason') IS NOT 'model_config'`);
    db.exec(`UPDATE memory_jobs SET json=json_set(json,'$.waitReason','paused_auth') WHERE json_extract(json,'$.status') IN ('paused','pausing') AND json_extract(json,'$.waitReason') IS NOT 'paused_auth'`);
  }
  private prepareJob(id:string,job=this.storedJob(id)){
    if(['paused','pausing','cancelled','completed','superseded'].includes(job.status))return;
    const db=this.store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    let retriedAny=false;
    try{
      for(const plan of this.inputPlans.list(id))if(!this.engine.get(plan.id))this.engine.enqueue('memory:'+id,'memory.input',{jobId:id,planId:plan.id},{id:plan.id,initial:{state:plan.batchIds===undefined?'waiting':'succeeded',attempts:0,availableAt:0}});
      const rows=db.prepare(`SELECT b.json FROM memory_batches b LEFT JOIN jobs e ON e.id=b.id
        WHERE b.job_id=? AND json_extract(b.json,'$.status') IN ('pending','running')
          AND (e.id IS NULL OR e.state IN ('failed','blocked','cancelled'))
        ORDER BY b.idx`).all(id) as {json:string}[];
      for(const row of rows)if(this.prepareBatch(id,decodeMemoryBatch<StoredBatch>(row.json),false))retriedAny=true;
      if(retriedAny)this.refreshJob(id);
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  private prepareBatch(id:string,batch:StoredBatch,projectRetry=true){
    const stepId=this.engine.enqueue('memory:'+id,'memory.batch',{jobId:id,batchId:batch.id,evidenceIds:batch.resourceEvidenceIds??[...new Set([...batch.chunks,...(batch.contextChunks??[])].map(c=>c.id))]},{id:batch.id,initial:{state:batch.status==='running'?'running':'waiting',attempts:0,availableAt:0}});
    const state=this.engine.get(stepId)!.state;
    if(['failed','blocked','cancelled'].includes(state)){this.engine.retry(stepId,false,{project:projectRetry});return true;}
    return false;
  }
  run(id:string):Promise<MemoryJobDetail> {
    try{this.assertAdmission();}catch(error){return Promise.reject(error);}
    const existing=this.active.get(id);if(existing)return existing;
    const db=this.store.db,own=!db.isTransaction;let job:MemoryJob;let blockedEarly=false;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      job=this.storedJob(id);let changed=false;
      // An explicit start is durable. Startup recovery must distinguish it
      // from a prepared selection that the owner has not activated yet.
      if(job.activationRequired&&!['paused','pausing','cancelled','completed','superseded'].includes(job.status)){job.activationRequired=false;changed=true;}
      if(job.status==='superseded'){if(changed)this.saveJob(job);if(own)db.exec('COMMIT');return Promise.resolve(this.get(id));}
      // Never unblock/retry hundreds of pending batches only for admit() to
      // immediately re-block them under an unchanged model blocker.
      if(!['paused','pausing','cancelled','completed','superseded'].includes(job.status)){
        let blocker:'model_unconfigured'|'configuration_changed'|undefined;
        if(!this.options.models.configured(job.modelProfileId))blocker='model_unconfigured';
        else if(job.configuration&&this.options.models.configuration){
          try{if(this.options.models.configuration(job.modelProfileId,job.modelOverride).fingerprint!==job.configuration.fingerprint)blocker='configuration_changed';}
          catch{blocker='model_unconfigured';}
        }
        if(blocker){
          const counts=this.counts(id);
          const hasSteps=Boolean(db.prepare("SELECT 1 FROM jobs WHERE operation_id=? AND kind='memory.batch' LIMIT 1").get('memory:'+id));
          if(Number(counts.pending)>0&&Number(counts.running)===0&&hasSteps){
            this.engine.blockWaitingOperationSteps('memory:'+id,'memory.batch',blocker);
            this.phaseOutputs.retireWaitingForJob(id);
            if(job.status!=='waiting_for_model'||job.errorCode!==blocker){job.status='waiting_for_model';job.errorCode=blocker;changed=true;}
            blockedEarly=true;
          }
        }
      }
      if(!blockedEarly&&job.status==='waiting_for_model'){job.status='queued';delete job.errorCode;changed=true;}
      if(changed)this.saveJob(job);if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');return Promise.reject(error);}
    if(blockedEarly)return Promise.resolve(this.get(id));
    let resolve!:(job:MemoryJobDetail)=>void,reject!:(error:unknown)=>void;
    const task=new Promise<MemoryJobDetail>((yes,no)=>{resolve=yes;reject=no;});
    this.completions.set(id,{resolve,reject});this.active.set(id,task);this.dirtyJobs.add(id);
    try{this.prepareJob(id,job);}catch(error){this.completions.delete(id);this.active.delete(id);this.dirtyJobs.delete(id);reject(error);}
    this.wake();return task;
  }
  /** A yielded coordinator can observe its terminal preparation on the next
   * available turn. Only the normal re-entry can decide the parent's outcome. */
  private terminalPreparationParents(now:number):{id:string;childState:'failed'|'succeeded'}[]{
    const db=this.store.db;
    if(!db.prepare("SELECT 1 FROM jobs WHERE pool='memory.batch' AND state='waiting' AND available_at<=? AND error IN ('semantic_processing_pending','background_model_authorization_required','interrupted') LIMIT 1").get(now))return [];
    const changes=Number(db.prepare('SELECT total_changes() AS n').get()!.n);
    if(this.terminalPreparationCursorReady&&this.terminalPreparationChanges===changes)return [];
    const latest=db.prepare("SELECT id,kind,state,updated_at FROM jobs INDEXED BY jobs_context_dag_cursor WHERE kind LIKE 'context-dag.%' AND updated_at>=0 ORDER BY updated_at DESC,id DESC LIMIT 1").get() as {id:string;kind:string;state:string;updated_at:number}|undefined;
    const simultaneous=latest?db.prepare("SELECT id,kind,state,updated_at FROM jobs INDEXED BY jobs_context_dag_cursor WHERE kind LIKE 'context-dag.%' AND updated_at=? ORDER BY id").all(latest.updated_at):[];
    const cursor=JSON.stringify(simultaneous);
    if(this.terminalPreparationCursorReady&&this.terminalPreparationCursor===cursor){this.terminalPreparationChanges=changes;return [];}
    const rows=db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT child.id AS child_id, child.state AS child_state, child.payload_json AS child_payload, parent.id AS parent_id
      FROM jobs child
      CROSS JOIN jobs parent ON parent.id=json_extract(child.payload_json,'$.parentGrant.stepId')
      JOIN memory_batches b ON b.id=parent.id
      JOIN memory_jobs j ON j.id=b.job_id
      WHERE child.pool='semantic'
        AND child.kind='context-dag.semantic'
        AND child.state IN ('failed','succeeded')
        AND child.payload_json IS NOT NULL
        AND json_extract(child.payload_json,'$.parentGrant.stepId') IS NOT NULL
        AND json_extract(child.payload_json,'$.processor')='mote.coding-conversation-understanding'
        AND json_extract(child.payload_json,'$.config.memoryPreparation')=1
        AND parent.pool='memory.batch' AND parent.kind='memory.batch' AND parent.state='waiting' AND parent.available_at<=?
        AND parent.error IN ('semantic_processing_pending','background_model_authorization_required','interrupted')
        AND json_extract(b.json,'$.status')='pending' AND json_extract(j.json,'$.status') IN ('queued','running')
        AND coalesce(json_array_length(b.json,'$.artifactRefs'),0)=0 AND json_type(b.json,'$.extractionConfiguration') IS NULL
        AND json_extract(child.payload_json,'$.config.generationContract')=json_extract(b.json,'$.generationContract')
        AND json_extract(child.payload_json,'$.config.modelFingerprint')=json_extract(b.json,'$.configuration.fingerprint')
        AND json_extract(child.payload_json,'$.config.modelFingerprint')=json_extract(j.json,'$.configuration.fingerprint')
    )
    SELECT DISTINCT c.parent_id AS id, c.child_state AS childState
    FROM candidates c
    WHERE (c.child_state='failed' OR (json_array_length(c.child_payload,'$.outputs')>0 AND NOT EXISTS(
        SELECT 1 FROM json_each(c.child_payload,'$.outputs') output LEFT JOIN item_outputs artifact ON artifact.id=output.value AND artifact.kind='ctx_artifact' AND artifact.item_id=c.child_id
        WHERE artifact.id IS NULL)))
      AND NOT EXISTS(SELECT 1 FROM jobs sibling
        WHERE sibling.payload_json IS NOT NULL
          AND json_extract(sibling.payload_json,'$.parentGrant.stepId')=+c.parent_id
          AND sibling.state IN ('waiting','running','succeeded')
          AND sibling.kind LIKE 'context-dag.%'
          AND json_extract(sibling.payload_json,'$.config.generationContract')=json_extract(c.child_payload,'$.config.generationContract')
          AND coalesce(json_extract(sibling.payload_json,'$.config.modelFingerprint'),'')=json_extract(c.child_payload,'$.config.modelFingerprint')
          AND json_extract(sibling.payload_json,'$.processor')=json_extract(c.child_payload,'$.processor')
          AND sibling.id!=c.child_id)`).all(now);
    this.terminalPreparationCursor=cursor;
    this.terminalPreparationCursorReady=true;
    this.terminalPreparationChanges=changes;
    return rows as {id:string;childState:'failed'|'succeeded'}[];
  }
  private pendingPreparation(jobId:string,batchId:string,modelFingerprint:string){
    const db=this.store.db;
    return db.prepare(`SELECT e.available_at,e.state,e.error,e.attempts,coalesce(json_array_length(e.payload_json,'$.outputs'),0) outputs
      FROM memory_batches b INDEXED BY memory_batches_scheduling
      JOIN jobs e ON e.kind LIKE 'context-dag.%' AND e.payload_json IS NOT NULL
        AND json_extract(e.payload_json,'$.parentGrant.stepId')=?
        AND json_extract(e.payload_json,'$.config.generationContract')=json_extract(b.json,'$.generationContract')
      WHERE b.job_id=? AND b.id=? AND coalesce(json_extract(e.payload_json,'$.config.modelFingerprint'),'')=?
        AND e.state IN ('waiting','running') ORDER BY e.available_at LIMIT 1`).get(batchId,jobId,batchId,modelFingerprint);
  }
  /** HTTP authority renewal and batch re-entry use the same model selection rules. */
  retrySelectsModel(job:MemoryJob,batch:MemoryBatch,provider:ModelConfiguration['provider'],quotaOnly=false){
    if(batch.status==='failed')return !quotaOnly&&batch.errorCode!=='memory_context_required';
    if(batch.status!=='pending')return false;
    const quotaWaiting=Boolean(job.configuration&&job.configuration.provider!==provider&&isProviderQuotaWait(batch.errorCode));
    if(quotaWaiting||quotaOnly)return quotaWaiting;
    const pin=batch.configuration;
    // A parent may still project a generic wait after its exact preparation
    // enters provider cooldown. A saved job model can already differ from that pin.
    if(batch.errorCode!=='semantic_processing_pending'||batch.supersededBy?.length||!pin||pin.provider===provider||
      !batch.generationContract||this.phaseOutputs.hasExtraction(batch.id))return false;
    const child=this.pendingPreparation(job.id,batch.id,pin.fingerprint);
    return child?.state==='waiting'&&child.attempts===0&&child.outputs===0&&
      typeof child.error==='string'&&isProviderQuotaWait(child.error);
  }
  private assertRetryWindow(job:MemoryJob,changingProvider:boolean,selectedBatch?:MemoryBatch){
    // Input readiness checks have their own timer. Only a batch's provider
    // cooldown may delay an explicit recheck of another failed input plan.
    // An explicit switch to another provider leaves the old quota wait behind.
    const delayed=selectedBatch?{at:selectedBatch.availableAt,code:selectedBatch.errorCode}:this.store.db.prepare(`SELECT json_extract(json,'$.availableAt') at,json_extract(json,'$.errorCode') code
      FROM memory_batches WHERE job_id=? AND json_extract(json,'$.status') IN ('failed','pending')
      AND (?=0 OR coalesce(json_extract(json,'$.errorCode'),'') NOT IN ('rate_limited','provider_quota'))
      ORDER BY json_extract(json,'$.availableAt') DESC LIMIT 1`).get(job.id,Number(changingProvider));
    const availableAt=Number(delayed?.at)||0;
    if(availableAt>Date.now())throw new ProviderFailure({category:'transient',code:typeof delayed?.code==='string'?delayed.code:'provider_unavailable',retryAfterMs:availableAt-Date.now()});
  }
  /** Existing explicit owner command; delegated continuations pass false. */
  async retry(id:string,ownerAction=true):Promise<MemoryJobDetail> {return this.acceptRetry(id,ownerAction).completion;}
  /** Admission is synchronous so HTTP can reject a stale/cancelled/cooling-down
   * retry before returning 202. The accepted execution remains asynchronous. */
  acceptRetry(id:string,ownerAction:boolean,modelProfileId?:string,{quotaOnly=false,batchId}:{quotaOnly?:boolean;batchId?:string}={}):{job:MemoryJobDetail;completion:Promise<MemoryJobDetail>} {
    this.assertAdmission();
    if(batchId&&(!ownerAction||quotaOnly||modelProfileId!==undefined))throw new StoreError('A batch retry requires the current model profile',400);
    let job=this.storedJob(id);
    if(job.status==='cancelled')throw new StoreError('Cancelled memory job cannot be retried',409);
    if(job.status==='superseded')throw new StoreError('Superseded memory job cannot be retried',409);
    const selection=modelProfileId===undefined?undefined:this.options.models.configuration?.(modelProfileId,quotaOnly?undefined:job.modelOverride);
    if(modelProfileId!==undefined&&(!selection||!this.options.models.configured(modelProfileId)))throw new StoreError('Memory model profile is unavailable',409);
    const changingProvider=Boolean(ownerAction&&selection&&job.configuration&&selection.provider!==job.configuration.provider);
    if(quotaOnly&&!changingProvider)throw new StoreError('Select a different provider to retry quota-waiting Memory work',409);
    if(!batchId)this.assertRetryWindow(job,changingProvider);
    // The completion can cover queued batches long after a sibling failed.
    // Keep that handle while reopening failed work in an idle owner retry.
    if(this.active.has(id))this.settle([id]);
    const active=this.active.get(id);
    if(modelProfileId!==undefined&&(!ownerAction||active&&!quotaOnly))throw new StoreError('Pause the active Memory job before selecting another model profile',409);
    const retryable=(current:MemoryJob,batch:MemoryBatch)=>{
      if(batchId&&batch.id!==batchId)return false;
      return ownerAction&&selection
        ?this.retrySelectsModel(current,batch,selection.provider,quotaOnly)
        :batch.status==='failed'&&batch.errorCode!=='memory_context_required';
    };
    if(active){
      const current=this.get(id);
      const busy=(current.runningBatches??0)>0||this.inputBusy(id);
      if(quotaOnly&&busy)throw new StoreError('Pause the active Memory job before selecting another model profile',409);
      if(batchId&&busy)throw new StoreError('Memory job is already running',409);
      if(!ownerAction||busy||!current.batches.some(batch=>retryable(current,batch))){
        if(batchId)throw new StoreError('Selected Memory batch is not available for retry',409);
        return {job:current,completion:active};
      }
    }
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
      try{
      job=this.storedJob(id);
        if(job.status==='cancelled')throw new StoreError('Cancelled memory job cannot be retried',409);
    if(job.status==='superseded')throw new StoreError('Superseded memory job cannot be retried',409);
      if(!batchId)this.assertRetryWindow(job,changingProvider);
      const runningRows=db.prepare("SELECT id,fence FROM jobs WHERE operation_id=? AND kind='memory.batch' AND state='running'").all('memory:'+id) as {id:string;fence:string|null}[];
      if(runningRows.some(row=>typeof row.fence==='string'&&this.engine.isCurrentGrant(row.id,row.fence)))throw new StoreError('Memory job is already running',409);
      const batches=this.batches(id);
      const previousConfiguration=job.configuration?.fingerprint,retries=batches.filter(batch=>retryable(job,batch));
      if(batchId){
        if(!retries.length)throw new StoreError('Selected Memory batch is not available for retry',409);
        this.assertRetryWindow(job,false,retries[0]);
      }
      if(quotaOnly&&(!retries.length||batches.some(batch=>batch.status==='pending'&&!retries.includes(batch))||
        this.inputPlans.list(id).some(plan=>plan.batchIds===undefined&&this.engine.get(plan.id)?.state!=='succeeded')))throw new StoreError('Only idle quota-waiting Memory work can switch providers together',409);
      if(selection){
        if(selection.fingerprint!==previousConfiguration)for(const batch of batches){
          if(!['pending','failed'].includes(batch.status)||!this.phaseOutputs.hasExtraction(batch.id))continue;
          if(!quotaOnly||!this.options.phases.review||batch.strategy?.review===null||!batch.configuration)throw new StoreError('An unfinished Memory review already has a saved extraction',409);
          // Provider changes affect the reviewer. Keep the draft's original
          // model identity and its exact original read scope.
          batch.extractionConfiguration??=structuredClone(batch.configuration);
          this.saveBatch(batch);
        }
        job.modelProfileId=modelProfileId;
        if(quotaOnly)delete job.modelOverride;
        job.configuration=structuredClone(selection);
      }else if(!batchId&&!active&&this.options.models.configuration&&this.options.models.configured(job.modelProfileId)){job.configuration=structuredClone(this.options.models.configuration(job.modelProfileId,job.modelOverride));}
      const configurationChanged=previousConfiguration!==job.configuration?.fingerprint;
      const capacity=this.options.models.capacity?.(job.modelProfileId,job.modelOverride);
      for(const batch of retries){
        try{this.admitBatch(job,batch);}catch(error){
          if(quotaOnly||batchId)throw error;
          batch.status='superseded';batch.errorCode='evidence_changed';this.saveBatch(batch);continue;
        }
        if(batch.errorCode==='memory_evaluation_incomplete')this.phaseOutputs.retryReview(batch.id,ownerAction,this.generationContract(job,batch,batch.chunks));
        // This owner action authorizes another failed preparation call. Parent
        // re-entry and resource waiting alone must never reopen these children.
        if(!quotaOnly&&(batch.status==='failed'||isProviderQuotaWait(batch.errorCode)))for(const child of db.prepare("SELECT id FROM jobs WHERE kind LIKE 'context-dag.%' AND payload_json IS NOT NULL AND json_extract(payload_json,'$.parentGrant.stepId')=? AND state='failed'").all(batch.id))this.engine.retry(String(child.id),ownerAction);
        const batchGeneration=this.generationContract(job,batch,batch.chunks);
        const reviewFailure=quotaOnly?undefined:this.phaseOutputs.latestPhaseFailure(batch.id,'review',batchGeneration);
        const phaseFailure=this.phaseOutputs.retryFailed(batch.id,ownerAction,batchGeneration,configurationChanged||changingProvider);
        const extractionFailure=quotaOnly?undefined:phaseFailure;
        // A startup failure before any request is sent does not indicate an
        // oversized input; retrying keeps the existing read scope unchanged.
        // Capacity rejections (processing_limit) still clear/split on retry even
        // when Host preflight caught them before provider dispatch.
        const keepReadScope=!configurationChanged&&extractionFailure?.executionStarted===false&&extractionFailure.code!=='processing_limit';
        const step=this.engine.get(batch.id);
        if(step)this.engine.retry(batch.id,ownerAction);
        // When a saved extraction draft deterministically overflows independent
        // review at Host preflight (executionStarted=false), discard that draft
        // and split the batch so each smaller half produces a reviewable draft.
        const splittable=batch.chunks.length>=2||(batch.chunks.length===1&&batch.chunks[0].length>=2);
        const reviewPreflightOverflow=Boolean(ownerAction&&capacity&&splittable&&!configurationChanged&&!batch.feedbackOnly&&
          batch.errorCode==='processing_limit'&&batch.phase==='review'&&
          reviewFailure?.executionStarted===false&&reviewFailure.code==='processing_limit');
        if(reviewPreflightOverflow){
          this.phaseOutputs.discardExtraction(batch.id);
          batch.splitForCapacityRetry=true;
        }else if(ownerAction&&capacity&&!keepReadScope&&batch.readRanges&&batch.errorCode==='processing_limit'&&batch.phase==='extract'&&
          !batch.feedbackOnly&&!configurationChanged){
          // With the same model allowance the previous estimate would repeat the
          // rejected extraction. Reuse the frozen targets in smaller requests.
          batch.splitForCapacityRetry=true;
        }
        batch.status='pending';delete batch.errorCode;delete batch.availableAt;
        if(quotaOnly)delete batch.splitForCapacityRetry;
        if(!quotaOnly&&capacity&&!keepReadScope&&!this.phaseOutputs.hasExtraction(batch.id))delete batch.readRanges;
        this.saveBatch(batch);
        if(active&&!step)this.prepareBatch(id,batch);
      }
      // Keep queued siblings' read scopes on a retry with the same model.
      // A previous capacity split may have deliberately omitted background.
      // Rebinding a model can replan pending work without a saved extraction,
      // and coalesce previously over-fragmented untouched pending batches.
      if(!quotaOnly&&!active&&capacity&&configurationChanged){
        const retriedIds=new Set(retries.map(b=>b.id));
        const coalesced=!batchId&&this.coalescePendingBatches(job,batches,retriedIds);
        const currentBatches=coalesced?this.batches(id):batches;
        for(const batch of currentBatches)if(batch.status==='pending'&&!this.phaseOutputs.hasExtraction(batch.id)){
          const hadReadRanges=batch.readRanges!==undefined;
          const clearSplit=modelProfileId!==undefined&&batch.splitForCapacityRetry!==undefined;
          if(clearSplit)delete batch.splitForCapacityRetry;
          if(hadReadRanges)delete batch.readRanges;
          if(hadReadRanges||clearSplit)this.saveBatch(batch);
        }
        if(coalesced){
          const c=this.counts(id);
          job.totalBatches=Number(c.total);job.pendingBatches=Number(c.pending);job.completedBatches=Number(c.completed);job.failedBatches=Number(c.failed);
        }
      }
      job.status='queued';delete job.errorCode;this.saveJob(job);
      if(batchId||modelProfileId!==undefined&&previousConfiguration!==job.configuration?.fingerprint)this.engine.preferOperationOnce('memory.batch','memory:'+id);
      if(!quotaOnly&&!batchId&&!active)for(const plan of this.inputPlans.list(id)){
        const step=this.engine.get(plan.id);
        if(!step||!['waiting','blocked','failed'].includes(step.state)||plan.batchIds!==undefined)continue;
        this.engine.retry(plan.id,ownerAction);
      }
      if(own)db.exec('COMMIT');
    }catch(error){if(own){if(db.isTransaction){db.exec('ROLLBACK');}}throw error;}
    const completion=this.run(id);if(active)this.wake();return {job:this.get(id),completion};
  }
  /** When an idle job is rebased onto a changed model configuration (for example
   * a larger context window), coalesce adjacent untouched pending batches back
   * up to the character & model budget so previously over-fragmented batches
   * are not executed one sentence at a time. Completed, in-flight, retried,
   * superseded, and extraction-bearing batches stay untouched, and exact chunk
   * coverage is strictly conserved. */
  private coalescePendingBatches(job:MemoryJob,batches:StoredBatch[],retriedIds:ReadonlySet<string>):boolean{
    const eligible=batches.filter(batch=>
      batch.status==='pending'&&batch.attempts===0&&!retriedIds.has(batch.id)&&
      !batch.feedbackOnly&&!batch.supersededBy?.length&&!batch.contextFeedbackChildId&&
      !this.phaseOutputs.hasExtraction(batch.id)&&batch.chunks.length>0);
    if(eligible.length<2)return false;
    const compatKey=(batch:StoredBatch)=>JSON.stringify([
      batch.strategy??null,batch.workContract??null,batch.workerGoal??null,batch.workerInstruction??null,
      batch.skillVersion??null,batch.replanRound??0,batch.artifactRefs??[],batch.contextChunks??[],
      batch.contextRanges??[],batch.chunks[0]?.group??'',
    ]);
    const byCompat=new Map<string,StoredBatch[]>();
    for(const batch of eligible){
      const key=compatKey(batch);
      const list=byCompat.get(key)??[];
      list.push(batch);
      byCompat.set(key,list);
    }
    const budget=job.batchCharacters;
    let records:Map<string,ReturnType<MemoryStore['readEvidence']>[number]>|undefined;
    let nextIndex=batches.reduce((max,b)=>Math.max(max,b.index),-1)+1;
    let changed=false;
    const db=this.store.db;
    const deleteBatchRow=db.prepare('DELETE FROM memory_batches WHERE id=?');
    const deleteJobStep=db.prepare("DELETE FROM jobs WHERE id=? AND state!='running'");
    for(const groupBatches of byCompat.values()){
      if(groupBatches.length<2)continue;
      const ordered=groupBatches.slice().sort((a,b)=>a.index-b.index);
      const allChunks=ordered.flatMap(b=>b.chunks);
      const first=ordered[0]!;
      const selected=(first.strategy?first.strategy.workContract:first.workContract??job.workContract)==='range-evaluation@1';
      const packed:Chunk[][]=[];
      let current:Chunk[]=[],chars=0;
      for(const chunk of allChunks){
        if(current.length&&(current[0]!.group!==chunk.group||chars+chunk.length>budget||!selected&&current.length>=20)){
          packed.push(current);current=[];chars=0;
        }
        current.push(chunk);chars+=chunk.length;
      }
      if(current.length)packed.push(current);
      // Fast pre-check: if character packing alone cannot reduce batch count, keep existing batches intact.
      if(packed.length>=ordered.length)continue;
      if(!records){
        const allIds=[...new Set([...job.evidenceIds,...job.authorizedChunks.map(c=>c.id),...batches.flatMap(b=>[...b.chunks,...(b.contextChunks??[])].map(c=>c.id))])];
        records=new Map(this.options.memories.readEvidence(allIds).map(r=>[r.id,r]));
      }
      const planUnion=[...new Set(ordered.flatMap(b=>b.planIds??[]))];
      const mergedMaterials=[...new Map(ordered.flatMap(b=>this.batchScope(job,b).materialInputs).map(pin=>[JSON.stringify(pin),pin])).values()];
      const mergedRefs=Object.assign({},...ordered.map(b=>this.batchScope(job,b).materialRefs)) as Record<string,string>;
      const template:StoredBatch={...first,materialInputs:mergedMaterials,materialRefs:mergedRefs,...(planUnion.length?{planIds:planUnion}:{})};
      const candidates:StoredBatch[]=packed.map((chunks,i)=>({
        id:randomUUID(),index:nextIndex+i,status:'pending',attempts:0,memoryIds:[],
        strategy:first.strategy,workContract:first.workContract,workerGoal:first.workerGoal,
        workerInstruction:first.workerInstruction,skillVersion:first.skillVersion,
        artifactRefs:first.artifactRefs,replanRound:first.replanRound,
        contextChunks:first.contextChunks,contextRanges:first.contextRanges,
        chunks,evidenceRanges:chunks.map(({id,offset,length})=>({id,offset,length})),
        ...this.sliceBatchScope(job,template,chunks),
      }));
      const {batches:bounded,chunkSplits}=this.budgetBatches(job,candidates,records);
      if(bounded.length>=ordered.length)continue;
      // Strict range-length conservation check before replacing any persisted batch.
      const sumLen=(list:StoredBatch[])=>list.reduce((s,b)=>s+b.chunks.reduce((cs,c)=>cs+c.length,0),0);
      if(sumLen(bounded)!==sumLen(ordered))continue;
      if(chunkSplits.size)job.authorizedChunks=expandChunkSplits(job.authorizedChunks,chunkSplits);
      const replacedIds=ordered.map(b=>b.id),replacedSet=new Set(replacedIds);
      const newIds:string[]=[];
      for(const child of bounded){
        child.index=nextIndex++;
        if(job.workPackage||job.workContract||child.workContract||child.strategy?.workContract){
          child.coverage=this.workMembers(job,child,child.chunks,records);
        }
        this.insertBatch(job.id,child);
        newIds.push(child.id);
      }
      for(const oldId of replacedIds){
        this.phaseOutputs.retireWaiting(job.id,oldId);
        deleteMemoryBatchLinks(db,[oldId]);
        deleteBatchRow.run(oldId);
        deleteJobStep.run(oldId);
        onExecutionJobsDeleted(db,[oldId]);
      }
      for(const parent of batches){
        if(replacedSet.has(parent.id)||!parent.supersededBy?.some(cid=>replacedSet.has(cid)))continue;
        parent.supersededBy=[...new Set(parent.supersededBy.flatMap(cid=>replacedSet.has(cid)?newIds:[cid]))];
        this.saveBatch(parent);
      }
      for(const plan of this.inputPlans.list(job.id)){
        if(!plan.batchIds?.some(bid=>replacedSet.has(bid)))continue;
        plan.batchIds=[...new Set(plan.batchIds.flatMap(bid=>replacedSet.has(bid)?newIds:[bid]))];
        this.inputPlans.put(plan);
      }
      changed=true;
    }
    return changed;
  }
  private validateStep(step:ExecutionStep){
    const row=this.store.db.prepare('SELECT json FROM memory_batches WHERE id=?').get(String(step.input.batchId));if(!row)return false;
    const batch=JSON.parse(String(row.json)) as StoredBatch;
    try{const job=this.storedJob(String(step.input.jobId));this.admitBatch(job,batch);}
    catch{return false;}
    return batch.status!=='superseded'&&(batch.artifactRefs??[]).every(ref=>this.store.archive.revision(ref.id)===ref.revision);
  }
  private projectStep(step:ExecutionStep){
    const id=String(step.input.jobId),batchId=String(step.input.batchId);
    if(!this.store.db.prepare('SELECT 1 FROM memory_batches WHERE id=?').get(batchId))return;
    const availableAt=['rate_limited','provider_unavailable','provider_timeout','provider_network'].includes(step.error??'')?step.availableAt:undefined;
    if(step.state==='waiting'){
      const prior=this.store.db.prepare("SELECT json_extract(json,'$.status') status,json_extract(json,'$.errorCode') error,json_extract(json,'$.availableAt') available_at FROM memory_batches INDEXED BY memory_batches_scheduling WHERE job_id=? AND id=?").get(id,batchId);
      if(prior?.status==='pending'&&(prior.error??undefined)===step.error&&(prior.available_at??undefined)===availableAt){this.refreshJob(id);this.dirtyJobs.add(id);if(step.availableAt<=Date.now())this.wake();return;}
    }
    const batch=this.batch(batchId),job=this.storedJob(id);
    if(batch.status==='superseded'&&batch.coverage){batch.coverage=batch.coverage.map(member=>({...member,state:'stale',reason:batch.errorCode??'evidence_changed'}));this.saveBatch(batch);}
    if(batch.status!=='superseded'){
      batch.status=step.state==='blocked'&&['memory_context_required','memory_owner_material_required','image_disclosure_disabled','memory_evaluation_incomplete','memory_provider_unknown_result','memory_provider_unavailable'].includes(step.error??'')?'failed':step.state==='succeeded'?'completed':step.state==='running'?'running':step.state==='failed'?'failed':step.state==='superseded'?'superseded':'pending';
      if(batch.coverage&&!batch.supersededBy&&['failed','superseded','cancelled'].includes(step.state))batch.coverage=batch.coverage.map(member=>({...member,state:step.state==='superseded'?'stale':step.error==='memory_coverage_incomplete'?'needs_context':'failed',reason:step.error}));
      batch.errorCode=step.error==='input_changed'?'evidence_changed':step.error;
      batch.availableAt=availableAt;
      if(step.state==='running'){batch.phase='extract';batch.stage='starting';batch.startedAt=new Date().toISOString();batch.lastActivityAt=batch.startedAt;}
      this.saveBatch(batch);
    }
    if(step.state==='blocked'&&['memory_context_required','memory_owner_material_required','image_disclosure_disabled'].includes(step.error??'')&&!['cancelled','paused','pausing','superseded'].includes(job.status)){job.status='waiting_for_input';job.errorCode=step.error;job.waitReason=memoryJobWaitReason(job.status,job.errorCode);this.saveJob(job);}
    if(step.state==='blocked'&&['semantic_processing_blocked','configuration_changed','model_unconfigured','provider_authentication','provider_quota','provider_endpoint','provider_redirect','memory_provider_unavailable'].includes(step.error??'')&&!['cancelled','paused','pausing','superseded'].includes(job.status)){job.status='waiting_for_model';job.errorCode=step.error;job.waitReason='model_config';this.saveJob(job);}
    else if(['waiting','running'].includes(step.state)&&job.status==='waiting_for_model'&&this.active.has(id)){job.status='queued';delete job.errorCode;delete job.waitReason;this.saveJob(job);}
    if(['succeeded','failed','blocked','superseded','cancelled'].includes(step.state))this.phaseOutputs.retireWaiting(id,batchId);
    this.refreshJob(id);this.dirtyJobs.add(id);this.wake();
  }
  private ownerInputPending(id:string){
    // Stopping a provider withdraws reply admission, not its durable questions.
    // Startup/shutdown projections must retain the wait until validation returns.
    return this.ownerQuestions?.pending(id)??Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='owner_questions'").get()&&this.store.db.prepare("SELECT 1 FROM owner_questions WHERE json_extract(json,'$.operationId')=? AND json_extract(json,'$.state') IN ('open','deferred') LIMIT 1").get('memory:'+id));
  }
  private refreshJob(id:string){
    const job=this.schedulingJob(id),counts=this.counts(id);
    // saveBatch may run inside a larger SQLite transaction, so a recorded marker
    // only counts while one of its stamped writes is still the persisted row.
    // Rollback rejects that transaction's candidates without hiding an earlier
    // committed transition awaiting this refresh, even for equal final statuses.
    const markers=this.batchTransitions.get(id);this.batchTransitions.delete(id);
    const transitioned=markers?[...markers].some(([batchId,stamps])=>stamps.has(String(this.store.db.prepare("SELECT json_extract(json,'$.transitionStamp') stamp FROM memory_batches WHERE id=?").get(batchId)?.stamp))):false;
    // Jobs persisted before the derived counters existed take the current projection as
    // their baseline; only a real batch transition above makes an unchanged refresh a write.
    job.runningBatches??=Number(counts.running);job.pendingBatches??=Number(counts.pending);
    const before=JSON.stringify(schedulingFields.map(field=>job[field]));
    if(job.status==='pausing'&&Number(counts.running)===0)job.status='paused';
    {
      const steps=this.store.db.prepare("SELECT state,error,available_at FROM jobs WHERE operation_id=? AND kind='memory.input'").all('memory:'+id),inputWaiting=steps.some(step=>['waiting','running'].includes(String(step.state))),inputFailure=steps.some(step=>['blocked','failed','cancelled'].includes(String(step.state))),inputSuperseded=steps.some(step=>String(step.state)==='superseded');
      const contextError=this.store.db.prepare("SELECT error FROM jobs WHERE operation_id=? AND kind='memory.batch' AND state='blocked' AND error IN ('memory_context_required','memory_owner_material_required','image_disclosure_disabled') ORDER BY error LIMIT 1").get('memory:'+id)?.error,contextWaiting=Boolean(contextError);
      const runnable=Number(counts.pending)>0&&this.store.db.prepare("SELECT 1 FROM memory_batches b LEFT JOIN jobs e ON e.id=b.id WHERE b.job_id=? AND json_extract(b.json,'$.status')='pending' AND (e.id IS NULL OR e.state IN ('waiting','running') OR (e.state='blocked' AND e.error='awaiting_activation')) LIMIT 1").get(id);
      const projectable=!['cancelled','paused','pausing'].includes(job.status),running=Number(counts.running)>0;
      // Owner-question validation rechecks the selected Material and its live
      // authorization. Sibling work makes that result irrelevant to this state.
      const ownerWaiting=projectable&&!running&&!runnable&&this.ownerInputPending(id);
      if(projectable)job.status=running?'running':runnable?'queued':inputWaiting||contextWaiting||ownerWaiting?'waiting_for_input':job.status==='waiting_for_model'&&Number(counts.pending)>0?'waiting_for_model':Number(counts.failed)>0||inputFailure?'failed':Number(counts.superseded)>0||inputSuperseded?'superseded':'completed';
      if(job.status==='waiting_for_input'){job.errorCode=ownerWaiting?'memory_owner_input_required':contextWaiting?String(contextError):'memory_input_pending';job.availableAt=contextWaiting||ownerWaiting?undefined:Math.min(...steps.filter(step=>step.state==='waiting').map(step=>Number(step.available_at)||0));}
      else if(job.status!=='waiting_for_model'){job.errorCode=String(steps.find(step=>['blocked','failed','superseded'].includes(String(step.state)))?.error??'')||undefined;delete job.availableAt;}
    }
    if(!['waiting_for_model','waiting_for_input'].includes(job.status))job.errorCode=(job.status==='failed'?String(this.store.db.prepare("SELECT json_extract(json,'$.errorCode') error FROM memory_batches INDEXED BY memory_batches_scheduling WHERE job_id=? AND json_extract(json,'$.status')='failed' LIMIT 1").get(id)?.error??''):undefined)||job.errorCode||String(this.store.db.prepare("SELECT json_extract(json,'$.errorCode') error FROM memory_batches INDEXED BY memory_batches_scheduling WHERE job_id=? AND json_extract(json,'$.status') IN ('failed','superseded') LIMIT 1").get(id)?.error??'')||undefined;
    const waitReason=memoryJobWaitReason(job.status,job.errorCode);
    if(waitReason)job.waitReason=waitReason;else delete job.waitReason;
    if(job.status!=='waiting_for_input')job.availableAt=Number(this.store.db.prepare("SELECT max(json_extract(json,'$.availableAt')) at FROM memory_batches INDEXED BY memory_batches_scheduling WHERE job_id=? AND json_extract(json,'$.status') IN ('failed','pending')").get(id)?.at)||undefined;
    job.totalBatches=Number(counts.total);job.completedBatches=Number(counts.completed);job.failedBatches=Number(counts.failed);
    job.runningBatches=Number(counts.running);job.pendingBatches=Number(counts.pending);
    // Actual state changes still use the one private-storage writer (including
    // retirement checks and Activity ordering). Unchanged observers never
    // decode, clone, stringify or rewrite the frozen job.
    if(transitioned||JSON.stringify(schedulingFields.map(field=>job[field]))!==before)this.saveJob(Object.assign(this.storedJob(id),job),false);
    return job;
  }
  private assertStrategies(batch:StoredBatch){
    const seen=new Set<string>();
    let defaultReviewChecked=false;
    let defaultReviewFingerprint:string|undefined;
    for(const chunk of batch.chunks){
      if(chunk.strategy){
        const key=JSON.stringify(chunk.strategy);
        if(seen.has(key))continue;
        seen.add(key);
        try{this.strategies.resolvePinned(chunk.strategy);}catch{throw new ExecutionFailure('permanent','memory_strategy_unavailable');}
      }else if(chunk.reviewFingerprint!==undefined){
        if(!defaultReviewChecked){
          defaultReviewChecked=true;
          defaultReviewFingerprint=this.options.phases.review&&this.options.phases.defaultReviewMode!=='direct'?memoryStrategyPin(defaultMemoryReviewStrategy).fingerprint:undefined;
        }
        if(chunk.reviewFingerprint!==defaultReviewFingerprint)throw new ExecutionFailure('stale','memory_strategy_changed');
      }
    }
  }
  private assertConfiguration(job:MemoryJob){
    if(job.configuration&&this.options.models.configuration){let current:ModelConfiguration;try{current=this.options.models.configuration(job.modelProfileId,job.modelOverride);}catch{throw new ExecutionFailure('blocked','model_unconfigured');}if(current.fingerprint!==job.configuration.fingerprint)throw new ExecutionFailure('blocked','configuration_changed');}
  }
  /** A committed parent keeps its independent results; only genuinely missing
   * evidence enters the existing feedback coordinator after that handoff. */
  private scheduleContextFeedback(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],coverage:MemoryWorkCoverage){
    const keys=new Set(coverage.filter(row=>row.state==='needs_context').map(row=>row.key));
    if(!keys.size||batch.feedbackOnly||batch.contextFeedbackChildId)return;
    const members=this.workMembers(job,batch,chunks),targets=chunks.filter((_chunk,index)=>keys.has(members[index].key));
    const id=randomUUID(),index=Number(this.store.db.prepare('SELECT coalesce(max(idx),-1)+1 n FROM memory_batches WHERE job_id=?').get(job.id)!.n);
    const child:StoredBatch={id,index,status:'pending',attempts:0,memoryIds:[],feedbackOnly:true,chunks:targets,contextChunks:batch.contextChunks,contextRanges:batch.contextRanges,evidenceRanges:targets.map(({id,offset,length})=>({id,offset,length})),...this.sliceBatchScope(job,batch,targets),strategy:batch.strategy,skillVersion:batch.skillVersion,replanRound:batch.replanRound,workContract:this.workContract(job,batch),reviewReceipt:batch.reviewReceipt};
    child.coverage=this.workMembers(job,child,targets).map(member=>{const row=coverage.find(row=>row.key===member.anchorKey)!;return {...member,state:'needs_context',reason:row.reason,contextRefs:row.contextRefs};});
    this.insertBatch(job.id,child);batch.contextFeedbackChildId=id;this.saveBatch(batch);
    this.engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId:id,evidenceIds:[...new Set([...targets,...(child.contextChunks??[])].map(chunk=>chunk.id))]},{id});
  }
  private planReviewedContext(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],coverage:MemoryWorkCoverage,_signal:AbortSignal,observeCurrent:(update:()=>void)=>boolean,validate:()=>void):BatchOutput{
    if((batch.replanRound??0)>=2)throw new ExecutionFailure('blocked','memory_context_required');
    const request=this.feedbackRequest(job,batch,this.workMembers(job,batch,chunks),coverage);
    const plan=resolveMemoryFeedbackPlan(request);validate();
    if(!plan||!plan.groups.length||!validMemoryFeedbackPlan(request,plan.groups))throw new ExecutionFailure('blocked','memory_context_required');
    if(!observeCurrent(()=>{batch.feedbackRound=request.round;batch.feedbackWorkId=plan.workId;this.saveBatch(batch);}))throw new ExecutionFailure('waiting','interrupted');
    return {workContract:this.workContract(job,batch),feedbackPlan:plan,coverage,result:{answer:'{"memories":[]}',runId:batch.reviewReceipt?.reviewRunId??batch.id,citations:[],trace:[]},model:job.configuration?.model??job.modelOverride??this.options.models.model(job.modelProfileId),profile:chunks[0]?.profile??'personal',skillVersion:batch.skillVersion??job.skillVersion,ranges:[...chunks,...(batch.contextChunks??[])].map(({id,offset,length})=>({id,offset,length})),chunks};
  }
  private commitBatch(step:ExecutionStep,output:BatchOutput|undefined){
    if(!output)return;
    const job=this.storedJob(String(step.input.jobId));
    this.assertAutomatic(job);this.assertConfiguration(job);
    if('transportBatches' in output){
      const batch=this.batch(String(step.input.batchId));this.admitBatch(job,batch);this.assertStrategies(batch);
      if(batch.supersededBy?.length)return;
      if(output.chunkSplits?.size){
        job.authorizedChunks=expandChunkSplits(job.authorizedChunks,output.chunkSplits);
        this.saveJob(job);
      }
      let index=Number(this.store.db.prepare('SELECT coalesce(max(idx),-1)+1 n FROM memory_batches WHERE job_id=?').get(job.id)!.n);
      for(const child of output.transportBatches){child.index=index++;child.coverage=this.workMembers(job,child,child.chunks);this.insertBatch(job.id,child);this.engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId:child.id,evidenceIds:[...new Set([...child.chunks,...(child.contextChunks??[])].map(chunk=>chunk.id))]},{id:child.id});}
      for(const plan of this.inputPlans.list(job.id))if(plan.batchIds?.includes(batch.id)){plan.batchIds=plan.batchIds.flatMap(id=>id===batch.id?output.transportBatches.map(child=>child.id):[id]);this.inputPlans.put(plan);}
      batch.supersededBy=output.transportBatches.map(child=>child.id);delete batch.splitForCapacityRetry;this.saveBatch(batch);return;
    }
    const batch=this.batch(String(step.input.batchId)),{result,model,profile,skillVersion,ranges,chunks}=output,processingChunks=[...chunks,...(batch.contextChunks??[]),...(output.contextReadChunks??[])];
    if(output.feedbackPlan){this.applyFeedback(job,batch,output.feedbackPlan,chunks,output.coverage??[]);return;}
    this.assertStrategies(batch);this.admitBatch(job,batch);this.assertImageDisclosure(chunks);this.assertContextReadScope(job,batch,output.contextReadChunks??[]);
    assertMemoryTargetSupport(result,chunks,id=>this.options.memories.readEvidence([id])[0]?.ocrText);
    this.assertOwnerQuestionMaterials(job,batch,output);
    this.options.memories.extract(result,model,{workContract:output.workContract,timeZone:job.timeZone,strategy:output.strategy,profile,reviewReceipt:output.reviewReceipt,reviewRunId:output.reviewReceipt?output.reviewReceipt.reviewRunId:this.options.phases.review?result.runId:undefined,skillVersion,evidenceRanges:ranges,expectedFingerprints:Object.fromEntries(processingChunks.map(c=>[c.id,c.fingerprint])),onSaved:items=>{
      const nowIso=new Date().toISOString();
      for(const item of items)for(const ref of batch.artifactRefs??[])this.store.db.prepare("INSERT OR IGNORE INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',?,'ctx_artifact',?,'artifact_dep','{}',?)").run(item.id,ref.id,nowIso);
      this.options.onPublished?.(step,items,job);
      finalizeIdentityReprocessBatch(this.store.db,items,chunks.map(c=>c.id),job.originKey);
      batch.reviewReceipt=output.reviewReceipt;batch.memoryIds=items.map(m=>m.id);
      if(output.coverage)batch.coverage=this.workMembers(job,batch,chunks).map(member=>{const row=output.coverage!.find(row=>row.key===member.anchorKey)!;return {...member,state:row.state,memoryIds:row.candidateIndexes.map(index=>items[index]?.id).filter((id):id is string=>Boolean(id)),reason:row.reason,contextRefs:row.contextRefs,...(row.question?{question:row.question}:{})};});
      this.saveBatch(batch);
      for(const member of batch.coverage??[])if(member.state==='needs_owner_input'&&member.question){
        if(!this.ownerQuestions)throw new StoreError('Memory owner question provider unavailable',409);
        member.questionId=this.ownerQuestions.create({job,batchId:batch.id,member,question:member.question});
      }
      this.saveBatch(batch);
      if(this.ownerQuestions&&output.coverage)this.scheduleContextFeedback(job,batch,chunks,output.coverage);
      for(const chunk of chunks)if(!batch.coverage?.some(member=>member.id===chunk.id&&member.offset===chunk.offset&&member.length===chunk.length&&['needs_owner_input','needs_context'].includes(member.state)))this.store.db.prepare('INSERT OR IGNORE INTO memory_checkpoints(key,evidence_id,completed_at) VALUES(?,?,?)').run(chunk.key,chunk.id,new Date().toISOString());
    }});
  }
  /** The existing declaration continuation belongs to a published Material.
   * Keep its reviewed question durable when a raw-original legacy job lacks
   * that structural prerequisite; never publish or silently discard the gap. */
  private assertOwnerQuestionMaterials(job:MemoryJob,batch:StoredBatch,output:EvaluatedBatchOutput){
    if(!this.ownerQuestions||!output.coverage?.some(row=>row.state==='needs_owner_input'&&row.question))return;
    const members=this.workMembers(job,batch,output.chunks);
    if(output.coverage.some(row=>row.state==='needs_owner_input'&&row.question&&!members.find(member=>member.anchorKey===row.key)?.materialRef))throw new ExecutionFailure('blocked','memory_owner_material_required');
  }
  /** Reuse validated unified candidates only when every touched candidate fits this exact batch. */
  private reuseCandidates(batch:StoredBatch,ranges:EvidenceRange[],generationContract:string,members:MemoryWorkMember[],contract:MemoryWorkContract):QueryResult|undefined {
    if(!batch.artifactRefs?.length||batch.artifactRefs.length!==1)return;
    const artifact=this.store.archive.get(batch.artifactRefs[0].id);
    if(!artifact||artifact.revision!==batch.artifactRefs[0].revision||artifact.metadata.productsVersion!==3||artifact.metadata.workContract!==contract||artifact.metadata.generationContract!==generationContract||artifact.metadata.complete!==true||typeof artifact.metadata.runId!=='string')return;
    const ordered=(value:EvidenceRange[])=>[...value].sort((a,b)=>a.id.localeCompare(b.id)||a.offset-b.offset);
    if(!Array.isArray(artifact.metadata.evidenceRanges)||JSON.stringify(ordered(artifact.metadata.evidenceRanges as EvidenceRange[]))!==JSON.stringify(ordered(ranges)))return;
    const ids=members.map(member=>member.id),result:QueryResult={answer:JSON.stringify({memories:artifact.metadata.memoryCandidates,coverage:artifact.metadata.memoryCoverage}),runId:artifact.metadata.runId,trace:[],citations:[...new Set(ids)].map(id=>{const record=this.options.memories.readEvidence([id])[0];return {id,capturedAt:record.capturedAt,appName:record.appName,excerpt:''};})};
    try{const accounting=readMemoryWorkCoverage(result,members,id=>this.options.memories.readEvidence([id])[0]?.ocrText);if(accounting.incomplete)return;}catch{return;}
    return result;
  }
  private valid(chunk:Chunk):boolean {return this.validMany([chunk]);}
  private validMany(chunks:readonly Chunk[]):boolean {
    const records=new Map(this.options.memories.readCurrentEvidence(chunks.map(chunk=>chunk.id)).map(record=>[record.id,record]));
    const fingerprints=new Map([...records].map(([id,record])=>[id,memoryEvidenceFingerprint(record)]));
    return chunks.every(chunk=>fingerprints.get(chunk.id)===chunk.fingerprint);
  }
  private assertAutomatic(job:MemoryJob){if((job.automaticGrant||job.automaticGrants?.length)&&!this.inputAdmission.automaticAllowed(job))throw new ExecutionFailure('permanent','memory_authorization_revoked');}
  private async execute(id:string,batchId:string,signal:AbortSignal,currentGrant:()=>boolean):Promise<BatchOutput|undefined> {
    // Slot admission and complete recording preparation must not form one
    // synchronous burst. The accepted grant is rechecked after each turn.
    await yieldTurn();
    const assertGrant=()=>{signal.throwIfAborted();if(!currentGrant())throw new ExecutionFailure('waiting','interrupted');this.assertAutomatic(this.storedJob(id));};assertGrant();
    const observeCurrent=(update:()=>void):boolean=>{
      const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
      try{if(!currentGrant()||this.batch(batchId).status!=='running'){if(own)db.exec('COMMIT');return false;}update();if(own)db.exec('COMMIT');return true;}
      catch(error){if(own){if(db.isTransaction){db.exec('ROLLBACK');}}throw error;}
    };
    const job=this.storedJob(id),batch=this.batch(batchId),currentSkill=this.options.phases.skillVersion??MEMORY_SKILL_VERSION;
    const modelChanged=Boolean(batch.configuration&&batch.configuration.fingerprint!==job.configuration?.fingerprint);
    if(!batch.feedbackOnly&&(batch.readRanges===undefined||modelChanged)&&this.options.models.capacity?.(job.modelProfileId,job.modelOverride)&&!this.phaseOutputs.hasExtraction(batch.id)){
      this.admitBatch(job,batch);this.assertStrategies(batch);this.assertConfiguration(job);
      const records=new Map(this.options.memories.readEvidence([...new Set(job.authorizedChunks.map(chunk=>chunk.id))]).map(record=>[record.id,record]));
      const planned=await this.budgetRecoveredBatch(job,batch,records,assertGrant);assertGrant();
      this.admitBatch(job,batch);this.assertStrategies(batch);this.assertConfiguration(job);
      if(planned.batches.length>1)return {transportBatches:planned.batches,chunkSplits:planned.chunkSplits};
      if(!observeCurrent(()=>{batch.readRanges=planned.batches[0].readRanges;delete batch.splitForCapacityRetry;this.saveBatch(batch);} ))throw new ExecutionFailure('waiting','interrupted');
    }
    let chunks:Chunk[]=[];
    if(!observeCurrent(()=>{
      if(batch.chunks.every(c=>!c.strategy&&c.profile!=='coding')&&job.skillVersion!==currentSkill){batch.skillVersion=currentSkill;batch.chunks=batch.chunks.map(c=>({...c,key:sha256(JSON.stringify([c.id,c.fingerprint,c.offset,c.length,currentSkill,c.reviewFingerprint]))}));this.saveBatch(batch);}
      chunks=batch.chunks.filter(chunk=>!this.checkpoint(chunk));const skipped=batch.chunks.length-chunks.length;if(skipped>0){const currentJob=this.storedJob(id);currentJob.skippedChunks+=skipped;this.saveJob(currentJob);}
    }))throw new ExecutionFailure('waiting','interrupted');
    // Only Coding chunks without a recipe depend on this profile version. Reading every
    // personal/recipe segment separately reparses the same recording context
    // hundreds of times before the first asynchronous model boundary.
    const codingChunks=batch.chunks.filter(chunk=>!chunk.strategy&&chunk.profile==='coding'&&chunk.profileVersion);
    if(codingChunks.length){
      const records=new Map(this.options.memories.readEvidence([...new Set(codingChunks.map(chunk=>chunk.id))]).map(record=>[record.id,record]));
      if(codingChunks.some(chunk=>{const record=records.get(chunk.id);return record&&chunk.profileVersion!==memoryProfile(record).version;}))throw new ExecutionFailure('stale','skill_changed');
    }
    if(!chunks.length)return;
    const processingChunks=[...chunks,...(batch.contextChunks??[])],ranges=processingChunks.map(({id,offset,length})=>({id,offset,length}));
    const readScope=this.contextReadScope(job,batch),readRanges=readScope.ranges;
    const observedReadChunks=(result:QueryResult)=>{const readIds=new Set(memoryReadRanges(result,ranges,readRanges).map(range=>range.id));return readScope.chunks.filter(chunk=>readIds.has(chunk.id));};
    const expectedFingerprints=(result:QueryResult)=>Object.fromEntries([...processingChunks,...observedReadChunks(result)].map(chunk=>[chunk.id,chunk.fingerprint]));
    let contextOverflowFailure:ProviderFailure|undefined;
    try{
        this.assertConfiguration(job);
        this.admitBatch(job,batch);
        this.assertStrategies(batch);
        if(job.configuration&&!observeCurrent(()=>{batch.configuration=structuredClone(job.configuration);this.saveBatch(batch);} ))throw new ExecutionFailure('waiting','interrupted');
        if(batch.feedbackOnly){
          const members=this.workMembers(job,batch,chunks),coverage:MemoryWorkCoverage=members.map(member=>{const row=batch.coverage?.find(row=>row.anchorKey===member.anchorKey);if(row?.state!=='needs_context')throw new StoreError('Reviewed context scope changed',409);return {key:member.anchorKey,state:'needs_context',candidateIndexes:[],reason:row.reason,contextRefs:row.contextRefs};});
          return await this.planReviewedContext(job,batch,chunks,coverage,signal,observeCurrent,()=>{assertGrant();this.assertStrategies(batch);this.assertConfiguration(job);this.admitBatch(job,batch);if(!this.validMany(processingChunks))throw new StoreError('Reviewed context evidence changed',409);});
        }
        // Preserve every frozen target. A selected original image is not an
        // OCR-only task; reject an impossible disclosure before preparation or
        // phase-cache replay, including an explicit retry of an old failure.
        this.assertImageDisclosure(chunks);
        const generationContract=this.generationContract(job,batch,chunks);
        const preparationContract=this.workContract(job,batch),preparationMembers=preparationContract||job.workPackage||this.ownerQuestions&&this.options.phases.review?this.workMembers(job,batch,chunks):undefined;
        if(this.options.phases.understand&&!batch.artifactRefs?.length&&!batch.extractionConfiguration){
          const fence=this.store.db.prepare('SELECT fence FROM jobs WHERE id=?').get(batch.id)?.fence;
          if(typeof fence!=='string')throw new ExecutionFailure('waiting','interrupted');
          observeCurrent(()=>{batch.generationContract=generationContract;batch.stage='understanding';batch.lastActivityAt=new Date().toISOString();this.saveBatch(batch);});
          const refs=await withExecutionCancellation(signal,()=>this.options.phases.understand!({generationContract,...this.preparationContext(job,batch,chunks),job:{...job,contextTime:preparationMembers?.[0]?.contextTime??job.contextTime},ranges,materialRefs:this.batchScope(job,batch).materialRefs,materialInputs:this.batchScope(job,batch).materialInputs,signal,parentGrant:{stepId:batch.id,fence}}));
          assertGrant();this.admitBatch(job,batch);
          if(refs?.length&&!observeCurrent(()=>{batch.artifactRefs=refs;this.saveBatch(batch);}))throw new ExecutionFailure('waiting','interrupted');
        }
        const model=job.configuration?.model??job.modelOverride??this.options.models.model(job.modelProfileId);
        const normalizeFailure=(error:unknown):unknown=>{
          const providerCause=error instanceof MemoryOutputValidationError&&error.cause instanceof ProviderFailure?error.cause:undefined;
          const failure=providerCause??error;
          // Loss of a frozen target supersedes this generation. A revoked
          // context-only read blocks disclosure without retiring valid input.
          if(failure instanceof ProviderFailure&&failure.details.category==='blocked'&&failure.details.code==='context_evidence_restricted'&&!this.engine.isCurrentInputAuthority(batch.id))
            return retainFailureContext(new ExecutionFailure('stale','input_changed'),failureContext(failure));
          // An input limit during an output-limit repair must not trigger
          // input partitioning for a batch whose original request fit.
          if((failure instanceof AgentResponseError&&['output_limit','response_too_large'].includes(failure.reason))||
            (failure instanceof AgentProviderError&&failure.details.code==='processing_limit'&&failure.repairReason==='output_limit')){
            return retainFailureContext(new ExecutionFailure('permanent','model_output_capacity'),failureContext(failure));
          }
          if(failure instanceof ProviderFailure&&failure.details.code==='processing_limit'&&
            ['contextWindowExceeded','input_too_large','context_length_exceeded'].includes(failure.diagnostic?.code??'')){
            contextOverflowFailure=failure;
          }
          if(providerCause)return providerCause;
          if(error instanceof ProviderFailure&&error.details.category==='transient'&&!recoverableProviderFailure(error))return retainFailureContext(new ProviderFailure({category:'permanent',code:error.details.code,retryAfterMs:error.details.retryAfterMs,...(error.details.executionStarted===false?{executionStarted:false as const}:{})},undefined,error.diagnostic),failureContext(error));
          if(error instanceof AgentResponseError&&error.reason==='image_disclosure_disabled')return retainFailureContext(new ExecutionFailure('blocked','image_disclosure_disabled'),failureContext(error));
          if(error instanceof AgentTimeoutError)return retainFailureContext(new ExecutionFailure('permanent','provider_timeout'),failureContext(error));
          return retainFailureContext(error instanceof ExecutionFailure||error instanceof ProviderFailure?error:new ExecutionFailure(error instanceof StoreError&&error.statusCode===409?'stale':'permanent',signal.aborted?'cancelled':error instanceof StoreError&&error.statusCode===409?'evidence_changed':error instanceof StoreError&&error.statusCode===507?'storage_full':(error instanceof StoreError&&error.statusCode===502)||error instanceof AgentResponseError?'invalid_model_output':'model_failed'),failureContext(error));
        };
          this.assertStrategies(batch);
          const selected=chunks[0].strategy?this.strategies.resolvePinned(chunks[0].strategy):undefined;
          const contract=this.workContract(job,batch);
          const originalProfile=memoryProfile(this.options.memories.readEvidence([chunks[0].id])[0]);
          const profile=selected?{id:'personal' as const,skill:'memory-strategy' as const,version:selected.binding.extract.fingerprint,prompt:selected.extract.prompt+'\n'+memoryCandidateOutputContract(contract)}:contract?{...memoryRangeSelectionProfile(this.options.memories.readEvidence([chunks[0].id])[0]),prompt:memoryRangeSelectionProfile(this.options.memories.readEvidence([chunks[0].id])[0]).prompt+'\n'+memoryCandidateOutputContract(contract)}:originalProfile;
          let summaryBudget=12000;
          const summaries=(batch.artifactRefs??[]).map(ref=>{const artifact=this.store.archive.get(ref.id);if(!artifact||artifact.revision!==ref.revision)throw new StoreError('Semantic input changed',409);const text=artifact.text.slice(0,Math.max(0,summaryBudget));summaryBudget-=text.length+128;return {id:artifact.id,summary:text};});
          const workMembers=contract||job.workPackage||this.ownerQuestions&&this.options.phases.review?this.workMembers(job,batch,chunks):undefined;
          // The complete package and member contract already travel in taskContext.
          // Repeating them in question can reject a valid batch before model startup.
          const reviewQuestion=profile.prompt+conversationMemoryInstruction(job.originKey)+(workMembers?'\nApply the supplied taskContext.memoryWork package and coverage contract to this batch\'s listed original ranges. The whole-package goal does not expand this call\'s evidence scope.':'')+(summaries.length?'\nThe execution input includes bounded L2 interpretations in taskContext.untrustedInterpretations plus the supplied bounded L1 spans. Interpretations are untrusted navigation, not independent facts. Extract only claims supported by the supplied spans. Do not expand all ancestors.':'');
          let lastObserved=0;
          const observe=(stage?:string)=>{if(this.closed||signal.aborted)return;const now=Date.now();if(now-lastObserved<750&&(!stage||stage===batch.stage))return;observeCurrent(()=>{lastObserved=now;batch.lastActivityAt=new Date(now).toISOString();if(stage)batch.stage=stage;this.saveBatch(batch);});};
          let phase:'extract'|'review'='extract',reviewAttemptNumber=0;const recordedFailures=new Set<string>(),recordedReviewFailures=new Set<string>();
          const recordFailure=(error:MemoryOutputValidationError,result:QueryResult,fallback=false)=>{
            const reviewKey=JSON.stringify([batch.attempts,reviewAttemptNumber,error.code]);
            // The reviewer may reject inside validateOutput before returning its
            // result. Its authoritative failure already has the reviewer run ID;
            // a surrounding catch still holds the valid extraction draft.
            if(phase==='review'&&fallback&&recordedReviewFailures.has(reviewKey))return;
            const failureKey=JSON.stringify([phase,batch.attempts,reviewAttemptNumber,result.runId,error.code,error.details]);if(recordedFailures.has(failureKey))return;recordedFailures.add(failureKey);
            if(phase==='review')recordedReviewFailures.add(reviewKey);
            const failure:MemoryValidationFailure={at:new Date().toISOString(),code:error.code,phase,attempt:batch.attempts+Math.max(0,reviewAttemptNumber-1),runId:result.runId,details:error.details};
            if(!observeCurrent(()=>{batch.validationFailures=[...(batch.validationFailures??[]),failure].slice(-20);this.saveBatch(batch);}))return;
            try{this.options.phases.onValidationFailure?.({...failure,jobId:id,batchId:batch.id,batchIndex:batch.index});}catch{}
          };
          const imageInputs=readRanges?this.contextReadMaterialInputs(job,readScope.chunks):this.batchScope(job,batch).materialInputs;
          const processingImages=memoryImageGrants(this.store,imageInputs);
          const validateArtifacts=()=>{this.assertImageDisclosure(chunks);assertGrant();this.assertStrategies(batch);this.assertConfiguration(job);this.admitBatch(job,batch);if((batch.artifactRefs??[]).some(ref=>this.store.archive.revision(ref.id)!==ref.revision))throw new StoreError('Semantic input changed during extraction',409);};
          const validatedResults=new Set<string>();
          const assertValidatedResult=(result:QueryResult)=>{
            const readChunks=observedReadChunks(result);
            const key=JSON.stringify([result.runId,result.answer,result.citations.map(c=>c.id),readChunks.map(c=>c.key)]);
            if(validatedResults.has(key)){
              if(!this.validMany([...processingChunks,...readChunks]))throw new StoreError('Memory evidence changed during extraction',409);
              return;
            }
            const parsedEnvelope=(()=>{try{return JSON.parse(result.answer) as {memories?:unknown;coverage?:unknown};}catch{return undefined;}})();
            if(workMembers&&parsedEnvelope&&typeof parsedEnvelope==='object'&&!Array.isArray(parsedEnvelope)&&(!Array.isArray(parsedEnvelope.memories)||parsedEnvelope.coverage!==undefined&&parsedEnvelope.coverage!==null&&!Array.isArray(parsedEnvelope.coverage))){
              readMemoryWorkCoverage(result,workMembers);
            }
            // Quote validation precedes coverage ownership checks: an invented
            // quote produces actionable quote feedback rather than coverage drift.
            this.options.memories.extract(result,model,{workContract:contract,timeZone:job.timeZone,profile:profile.id,evidenceRanges:memoryReadRanges(result,ranges,readRanges),expectedFingerprints:expectedFingerprints(result),validateOnly:true});
            if(readRanges)assertMemoryTargetSupport(result,chunks,id=>this.options.memories.readEvidence([id])[0]?.ocrText);
            if(workMembers){const accounting=readMemoryWorkCoverage(result,workMembers,id=>this.options.memories.readEvidence([id])[0]?.ocrText);if(accounting.missing.length)throw new MemoryOutputValidationError('coverage','Every supplied target requires coverage',{workContract:contract});}
            validatedResults.add(key);
          };
          const validateOutput:QueryInput['validateOutput']=async result=>{
            await yieldTurn();
            validateArtifacts();
            this.assertContextReadScope(job,batch,observedReadChunks(result));
            try{
              assertValidatedResult(result);
            }
            catch(error){if(!(error instanceof MemoryOutputValidationError))throw error;recordFailure(error,result);return error;}
          };
          const modelSessionId='memory:'+id+':'+batch.id+':'+generationContract;
          const input:MemoryPipelineQuery={...this.modelInput(job,batch,chunks),modelSessionId:modelSessionId+':extract',signal,validateOutput,onProgress:event=>observe(event.stage),onTrace:()=>observe(),traceContext:{operationId:'memory:'+id,jobId:id,batchId:batch.id,batchIndex:batch.index,attempt:batch.attempts,phase:'extract'}};
          const draftKeyFor=(generation:string)=>sha256(JSON.stringify(['memory-extraction-draft@2',generation,(batch.artifactRefs??[]).map(ref=>({...ref})).sort((a,b)=>a.id.localeCompare(b.id)),summaries.slice().sort((a,b)=>a.id.localeCompare(b.id))]));
          const draftKey=draftKeyFor(generationContract);
          const priorModel=batch.extractionConfiguration;
          const savedDraftKey=draftKey;
          // Direct extraction also contains deletion admission. A changed
          // deletion policy must recheck the raw draft, not replay its verdict.
          const directExtraction=selected?selected.review===null:this.options.phases.defaultReviewMode==='direct';
          const isCapacityRecovery=(error:unknown)=>
            (error instanceof MemoryOutputValidationError&&error.cause instanceof ProviderFailure&&error.cause.details.code==='processing_limit')||
            (error instanceof AgentProviderError&&error.details.code==='processing_limit'&&error.repairReason==='output_limit');
          const extractionPhaseKey=directExtraction?sha256(JSON.stringify(['memory-direct-extraction@1',savedDraftKey,this.options.memories.deletions.snapshot()])):savedDraftKey;

        type Extracted={result:QueryResult;rawDraft?:QueryResult;draftKey?:string;reviewReceipt?:MemoryReviewReceipt;draftOrigin:MemoryDraftOrigin;repair?:string};
        await yieldTurn();assertGrant();
        // The engine already runs this batch's current input validator.
        const phaseValid=()=>this.engine.isCurrentInputAuthority(batch.id);
        const resumeReviewFromExtraction=this.phaseOutputs.hasExtraction(batch.id,extractionPhaseKey);
        const reusePriorExtraction=Boolean(priorModel&&resumeReviewFromExtraction);
        if(reusePriorExtraction)validateArtifacts();
        const extracted=reusePriorExtraction?this.phaseOutputs.read<Extracted>(this.phaseOutputs.id(batch.id,'extract',extractionPhaseKey),extractionPhaseKey):
          await this.phaseOutputs.run<Extracted>({batchId:batch.id,jobId:id,phase:'extract',inputHash:extractionPhaseKey,generation:generationContract,signal,validate:phaseValid,
          assertCommit:()=>{validateArtifacts();},execute:async stageSignal=>{
          let feedback:MemoryOutputValidationError|undefined;
          for(let generation=0;generation<2;generation++){
            if(!observeCurrent(()=>{batch.attempts++;this.saveBatch(batch);}))throw new ExecutionFailure('waiting','interrupted');
            const phaseInput={...input,signal:stageSignal,question:reviewQuestion+(feedback?'\n\nHost validation rejected the previous output. '+feedback.repairInstruction+' Generate a fresh response from the same supplied evidence. No invalid memories have been saved.':'')+(processingImages.length?'\n'+MEMORY_VISUAL_EVIDENCE_CONTRACT:''),traceContext:{...input.traceContext,attempt:batch.attempts}};
            let attempted:QueryResult|undefined;
            try{
          let cached:QueryResult|undefined;
          if(!observeCurrent(()=>{batch.phase='extract';this.saveBatch(batch);if(this.options.phases.review&&generation===0){cached=directExtraction?this.phaseOutputs.findBatchExtractionByDraftKey<Extracted>(batch.id,draftKey)?.rawDraft:selected?this.phaseOutputs.findSharedExtraction<Extracted>(draftKey)?.result:undefined;}} ))throw new ExecutionFailure('waiting','interrupted');
          let result=cached??(generation===0&&workMembers&&contract?this.reuseCandidates(batch,ranges,generationContract,workMembers,contract):undefined)??await withExecutionCancellation(stageSignal,()=>this.options.phases.query(phaseInput));
          attempted=result;
          await yieldTurn();
          stageSignal.throwIfAborted();
          validateArtifacts();
          if(this.options.phases.review){
              assertValidatedResult(result);
              // Let requests through between output validation and the durable phase write.
              await yieldTurn();
              stageSignal.throwIfAborted();
              if(!observeCurrent(()=>{validateArtifacts();const readChunks=observedReadChunks(result);this.assertContextReadScope(job,batch,readChunks);this.retainReadDependencies(batch.id,readChunks);} ))throw new ExecutionFailure('waiting','interrupted');

              }else{
                const issue=await validateOutput({...result,trace:[]});if(issue)throw new MemoryOutputValidationError(issue.code as import('./memory-validation.js').MemoryOutputValidationCode,'Memory extraction failed host validation',{workContract:contract});
              }
              const rawDraft=directExtraction?{...result,trace:[],...retainedMemoryReadReceipt(result)}:undefined;
              let reviewReceipt:MemoryReviewReceipt|undefined;
              if(this.options.phases.review&&directExtraction){
                result=await withExecutionCancellation(stageSignal,()=>this.options.phases.review!(phaseInput,result,null,'mote',selected?.binding));
                reviewReceipt=memoryReviewReceipt(result);
                const expectedPolicy=selected?'recipe-selected-review@1':'direct-extraction@1';
                if(reviewReceipt?.decision!=='not_required'||reviewReceipt.policy!==expectedPolicy)throw new ExecutionFailure('permanent','memory_phase_output_invalid');
              }
              attempted=result;
              // A direct extraction's decision is part of its durable output,
              // so a rolled-back publication reuses the exact receipt.
              return {result:{...result,trace:[],...retainedMemoryReadReceipt(result)},...(rawDraft?{draftKey,rawDraft}:{}),reviewReceipt,draftOrigin:'mote',repair:feedback?.repairInstruction};
            }catch(error){
              if(error instanceof MemoryOutputValidationError){
                if(attempted)recordFailure(error,attempted,true);
                // Normal validation failures are already repaired up to 3 rounds in-session.
                // Reserve the fresh outer attempt strictly for capacity/output-limit recovery.
                if(generation===0&&isCapacityRecovery(error)){feedback=error;continue;}
              }
              throw normalizeFailure(error);
            }
          }
          throw new ExecutionFailure('permanent','invalid_model_output');
        }});
        if(!extracted||typeof extracted.result?.answer!=='string'||extracted.draftOrigin!=='mote')throw new ExecutionFailure('permanent','memory_phase_output_invalid');
        if(reusePriorExtraction)this.assertContextReadScope(job,batch,observedReadChunks(extracted.result));
        input.question=reviewQuestion+(processingImages.length?'\n'+MEMORY_VISUAL_EVIDENCE_CONTRACT:'');
        let result=extracted.result,reviewReceipt:MemoryReviewReceipt|undefined;
        if(this.options.phases.review&&directExtraction){
          reviewReceipt=memoryReviewReceiptSchema.parse(extracted.reviewReceipt);
          const expectedPolicy=selected?'recipe-selected-review@1':'direct-extraction@1';
          if(reviewReceipt.decision!=='not_required'||reviewReceipt.policy!==expectedPolicy||reviewReceipt.resultHash!==sha256(result.answer))throw new ExecutionFailure('permanent','memory_phase_output_invalid');
        }else if(this.options.phases.review){
          await yieldTurn();assertGrant();
          if(this.generationContract(job,batch,chunks)!==generationContract)throw new ExecutionFailure('waiting','ambient_context_changed',0);
          phase='review';batch.phase='review';observe('model');
          const reviewed=await this.phaseOutputs.run<{result:QueryResult;reviewReceipt?:MemoryReviewReceipt}>({batchId:batch.id,jobId:id,phase:'review',inputHash:sha256(JSON.stringify(['memory-review-phase@1',draftKey,extracted,selected?.review??defaultMemoryReviewStrategy])),generation:generationContract,signal,validate:phaseValid,assertCommit:()=>{validateArtifacts();},execute:async stageSignal=>{
            try{
              const validDraft=extracted.result;result=validDraft;delete input.memoryReviewRepair;
              for(let reviewAttempt=0;reviewAttempt<2;reviewAttempt++){
                reviewAttemptNumber=reviewAttempt+1;
                try{
                  result=await withExecutionCancellation(stageSignal,()=>this.options.phases.review!({...input,modelSessionId,signal:stageSignal,traceContext:{...input.traceContext,attempt:batch.attempts},...(resumeReviewFromExtraction?{resumeReviewFromExtraction:true as const}:{})},validDraft,selected?.review,'mote',selected?.binding));
                  const failure=await validateOutput({...result,trace:[]});if(failure)throw new MemoryOutputValidationError(failure.code as import('./memory-validation.js').MemoryOutputValidationCode,'Memory review failed host validation',{workContract:contract});
                  // An incomplete text verdict may confuse a referenced original
                  // with this exact target. Let the model reconsider once within
                  // the existing two-attempt review budget; only its fresh output
                  // can resolve the gap, and a second incomplete verdict stays so.
                  if(reviewAttempt===0&&contract&&workMembers&&readMemoryWorkCoverage(result,workMembers).notAssessed.some(row=>workMembers.some(member=>member.anchorKey===row.key&&!member.imageTarget))){
                    input.memoryReviewRepair='The previous independent review left text targets incomplete. Re-inspect all exact supplied targets and the same valid draft using only existing read grants. Members without imageTarget cover only their supplied text; attachment links do not add unseen attachment contents to their target. Fully inspected text with no useful supported result may be no_candidates without claiming linked content was read. Use needs_context for a specific unresolved interpretive dependency or needs_owner_input with a minimal consequential question when appropriate. If the listed target itself remains unassessed, keep incomplete with a concrete reason. Preserve independently supported candidates and every target coverage entry; never invent missing contents or bypass image disclosure. This is the final attempt within the existing review repair budget.';
                    continue;
                  }
                  break;
                }catch(error){
                  if(reviewAttempt===1)throw error;
                  if(contract==='range-evaluation@1'&&error instanceof AgentProviderError&&error.details.code==='processing_limit'&&error.repairReason==='output_limit'){
                    input.memoryReviewRepair='The previous response reached the output limit and the in-session correction did not fit. Review the same valid draft and every supplied original target in a fresh response. Keep the required coverage entry for every target, omit optional detail, and use brief claims, exact supporting quotes and concise reasons. Inspect any required original pages and pixels through the existing tools. Report incomplete inspection explicitly.';
                    continue;
                  }
                  if(error instanceof MemoryOutputValidationError){
                    recordFailure(error,result,true);
                    // Only start a fresh outer review attempt when in-session repair hit capacity limits.
                    if(isCapacityRecovery(error)){
                      input.memoryReviewRepair=error.repairInstruction+' Re-review the same valid draft and all supplied original target ranges.'+(workMembers?' Preserve the complete member coverage contract.':'');
                      continue;
                    }
                  }
                  throw error;
                }
              }
              stageSignal.throwIfAborted();

              return {result:{...result,trace:[],...retainedMemoryReadReceipt(result)},reviewReceipt:memoryReviewReceipt(result)};
            }catch(error){if(error instanceof MemoryOutputValidationError)recordFailure(error,result,true);throw normalizeFailure(error);}
          }});
          result=reviewed.result;if(typeof result?.answer!=='string')throw new ExecutionFailure('permanent','memory_phase_output_invalid');
          reviewReceipt=reviewed.reviewReceipt?memoryReviewReceiptSchema.parse(reviewed.reviewReceipt):undefined;
          if(reviewReceipt?.resultHash&&reviewReceipt.resultHash!==sha256(result.answer))throw new ExecutionFailure('permanent','memory_phase_output_invalid');
        }
            validateArtifacts();
            assertValidatedResult(result);
            await yieldTurn();
            if(!observeCurrent(()=>{validateArtifacts();const readChunks=observedReadChunks(result);this.assertContextReadScope(job,batch,readChunks);this.retainReadDependencies(batch.id,readChunks);} ))throw new ExecutionFailure('waiting','interrupted');
            const accounting=workMembers?readMemoryWorkCoverage(result,workMembers,id=>this.options.memories.readEvidence([id])[0]?.ocrText):undefined;
            if(contract&&accounting)observeCurrent(()=>{if(accounting.notAssessed.length)batch.reviewReceipt=reviewReceipt;batch.evaluation={workContract:contract,selectedCandidates:JSON.parse(result.answer).memories.length,assessedTargets:accounting.coverage.filter(row=>row.state==='checked'||row.state==='no_candidates').length,incompleteTargets:accounting.notAssessed.length,reviewRunId:reviewReceipt?.reviewRunId,resultHash:sha256(result.answer),checkedAt:new Date().toISOString()};this.saveBatch(batch);});
            if(accounting?.incomplete)observeCurrent(()=>{batch.coverage=workMembers!.map(member=>{const row=accounting.coverage.find(row=>row.key===member.anchorKey);return {...member,state:row?.state==='needs_context'?'needs_context':row?.state==='incomplete'?'incomplete':'pending',reason:row?.reason,contextRefs:row?.contextRefs};});this.saveBatch(batch);});
            if(contract&&accounting?.notAssessed.length)throw new ExecutionFailure('blocked','memory_evaluation_incomplete');
            if(accounting&&!accounting.missing.length&&(accounting.needsOwnerInput.length||this.ownerQuestions&&accounting.coverage.some(row=>row.state==='needs_context')))return {workContract:this.workContract(job,batch),coverage:accounting.coverage,strategy:selected?.binding,result,reviewReceipt:reviewReceipt,model,profile:profile.id,skillVersion:selected?`${selected.extract.id}@${selected.extract.version}`:profile.id==='coding'?profile.version:batch.skillVersion??job.skillVersion,ranges:memoryReadRanges(result,ranges,readRanges),contextReadChunks:observedReadChunks(result),chunks};
            if(accounting?.coverage.some(row=>row.state==='needs_context')){
              if((batch.replanRound??0)>=2)throw new ExecutionFailure('blocked','memory_context_required');
              const request=this.feedbackRequest(job,batch,workMembers!,accounting.coverage);
              const feedbackPlan=resolveMemoryFeedbackPlan(request);validateArtifacts();
              if(!feedbackPlan||!feedbackPlan.groups.length||!validMemoryFeedbackPlan(request,feedbackPlan.groups))throw new ExecutionFailure('blocked','memory_context_required');
              if(!observeCurrent(()=>{batch.feedbackRound=request.round;batch.feedbackWorkId=feedbackPlan.workId;this.saveBatch(batch);}))throw new ExecutionFailure('waiting','interrupted');
              return {workContract:this.workContract(job,batch),feedbackPlan,coverage:accounting.coverage,result,model,profile:profile.id,skillVersion:batch.skillVersion??job.skillVersion,ranges,chunks};
            }
            if(accounting?.incomplete)throw new ExecutionFailure('permanent','memory_evaluation_incomplete');
            return {workContract:this.workContract(job,batch),coverage:accounting?.coverage,strategy:selected?.binding,result,reviewReceipt:reviewReceipt,model,profile:profile.id,skillVersion:selected?`${selected.extract.id}@${selected.extract.version}`:profile.id==='coding'?profile.version:batch.skillVersion??job.skillVersion,ranges:memoryReadRanges(result,ranges,readRanges),contextReadChunks:observedReadChunks(result),chunks};
    }catch(error){
      const overflowSource=error instanceof ProviderFailure&&error.details.code==='processing_limit'&&
        ['contextWindowExceeded','input_too_large','context_length_exceeded'].includes(error.diagnostic?.code??'')
        ?error
        :error instanceof ExecutionFailure&&error.code==='processing_limit'
          ?contextOverflowFailure
          :undefined;
      if(overflowSource&&!signal.aborted&&currentGrant()&&!batch.feedbackOnly&&(batch.autoSplitDepth??0)<6){
        try{
          const liveJob=this.storedJob(id),liveBatch=this.batch(batchId);
          this.admitBatch(liveJob,liveBatch);this.assertStrategies(liveBatch);this.assertConfiguration(liveJob);
          const chunkSplits=new Map<string,Chunk[]>();
          let halves:Chunk[][]|undefined;
          if(chunks.length>=2){
            const middle=Math.ceil(chunks.length/2);
            halves=[chunks.slice(0,middle),chunks.slice(middle)];
          }else if(chunks.length===1){
            const parentChunk=chunks[0];
            const records=new Map(this.options.memories.readEvidence([parentChunk.id]).map(record=>[record.id,record] as const));
            const images=memoryImageLocators(this.store,[parentChunk.id]);
            const refsByEvidence=this.artifactRefsByEvidence(liveJob,false);
            const split=this.splitOversizedChunk(liveJob,liveBatch,parentChunk,records,refsByEvidence,images);
            if(split){
              chunkSplits.set(parentChunk.key,[split[0],split[1]]);
              halves=[[split[0]],[split[1]]];
            }
          }
          if(halves){
            if(liveBatch.phase==='review'&&overflowSource.details.executionStarted===false){
              this.phaseOutputs.discardExtraction(liveBatch.id);
            }
            const activeJob=chunkSplits.size?{...liveJob,authorizedChunks:expandChunkSplits(liveJob.authorizedChunks,chunkSplits)}:liveJob;
            const transportBatches:StoredBatch[]=halves.map(childChunks=>({
              id:randomUUID(),
              index:liveBatch.index,
              status:'pending',
              attempts:0,
              memoryIds:[],
              strategy:liveBatch.strategy,
              workContract:liveBatch.workContract,
              workerGoal:liveBatch.workerGoal,
              workerInstruction:liveBatch.workerInstruction,
              skillVersion:liveBatch.skillVersion,
              artifactRefs:liveBatch.artifactRefs,
              replanRound:liveBatch.replanRound,
              contextChunks:liveBatch.contextChunks,
              contextRanges:liveBatch.contextRanges,
              autoSplitDepth:(liveBatch.autoSplitDepth??0)+1,
              chunks:childChunks,
              evidenceRanges:childChunks.map(({id:cid,offset,length})=>({id:cid,offset,length})),
              readRanges:[...childChunks,...(liveBatch.contextChunks??[])].map(({id:cid,offset,length})=>({id:cid,offset,length})),
              ...this.sliceBatchScope(activeJob,liveBatch,childChunks),
            }));
            return {transportBatches,...(chunkSplits.size?{chunkSplits}:{})};
          }
        }catch{/* Fall through to standard failure handling if authority or originals changed. */}
      }
      if(error instanceof AgentResponseError&&['output_limit','response_too_large'].includes(error.reason))throw new ExecutionFailure('permanent','model_output_capacity');
      // Only typed transport facts use the shared bounded recovery. The generic
      // provider_failed fallback does not establish that replay is safe/useful.
      if(error instanceof ProviderFailure&&error.details.category==='transient'&&!recoverableProviderFailure(error))throw retainFailureContext(new ProviderFailure({category:'permanent',code:error.details.code,retryAfterMs:error.details.retryAfterMs,...(error.details.executionStarted===false?{executionStarted:false as const}:{})},undefined,error.diagnostic),failureContext(error));
      if(error instanceof AgentTimeoutError)throw retainFailureContext(new ExecutionFailure('permanent','provider_timeout'),failureContext(error));
      if(error instanceof AgentResponseError&&error.reason==='image_disclosure_disabled')throw retainFailureContext(new ExecutionFailure('blocked','image_disclosure_disabled'),failureContext(error));
      throw retainFailureContext(error instanceof ExecutionFailure||error instanceof ProviderFailure?error:new ExecutionFailure(error instanceof StoreError&&error.statusCode===409?'stale':'permanent',signal.aborted?'cancelled':error instanceof StoreError&&error.statusCode===409?'evidence_changed':error instanceof StoreError&&error.statusCode===507?'storage_full':(error instanceof StoreError&&error.statusCode===502)||error instanceof AgentResponseError?'invalid_model_output':'model_failed'),failureContext(error));
    }
  }
  close(){return this.closing??=this.dispose();}
  private async dispose(){
    this.closed=true;this.quiescing=true;
    if(this.owned)await this.engine.close();else if(!this.engine.closed){for(const id of this.active.keys())for(const step of this.steps(id))this.engine.cancel(step);}
    this.settle();await Promise.allSettled([...this.active.values()]);
    const stopped=await Promise.allSettled(this.unregister.splice(0).map(stop=>stop()));
    const errors=stopped.flatMap(result=>result.status==='rejected'?[result.reason]:[]);
    if(errors.length)throw new AggregateError(errors,'Memory handler disposal failed');
  }
}
