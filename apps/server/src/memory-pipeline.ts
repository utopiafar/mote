import {
  assessmentCheck,assessmentPolicyVersion,attributionGaps,attributionInput,attributionInstruction,attributionIssue,attributionPolicyVersion,
  classifyAttributionAssessment,personalAttribution,proposalIdentity,repeatedAttribution,retainAttributionVetoes,type AttributionCheck,type AttributionScope,
} from './memory-attribution.js';
import {matchesPresentation} from './memory-attribution-assessment.js';
import {isDeepStrictEqual} from 'node:util';
import {asyncEvery,asyncFilter,asyncMap,asyncSome} from './async-collections.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {MEMORY_VISUAL_EVIDENCE_CONTRACT} from './memory-image-proof.js';
import {memoryImageGrants,memoryImageLocators,type MemoryImageLocator,type MemoryImageGrant} from './memory-image-grants.js';
import {memoryFeedbackBatchId,resolveMemoryFeedbackPlan,validMemoryFeedbackPlan,type MemoryFeedbackRequest,type MemoryFeedbackPlan} from './memory-feedback.js';
import {memoryOwnerQuestionSchema,questionSpanInRange,memoryWorkPackageSchema,memoryWorkInstruction,memoryTargetAnchor,readMemoryWorkCoverage,type MemoryWorkPackage,type MemoryWorkMember,type MemoryWorkCoverage,type MemoryOwnerQuestion,type MemoryWorkInspection} from './memory-work-contract.js';
import type {MaterialInputPin} from './material-readiness.js';
import {MemoryInputPlans,manualMemoryInputPlanSchema,type ManualMemoryInputPlanRequest,type ManualMemoryInputPlan,type MemoryPlanSummary,type MemoryRecipeProgress} from './memory-input-plans.js';
import {MemoryInputAdmission,type MemoryAdmitContext,type MemoryInputAdmissionOptions,type MemoryInputAdmissionPort,type MemoryReadyInputScope as ReadyInputScope} from './memory-input-admission.js';
import {automaticMemoryGrantSchema,type AutomaticMemoryGrant} from './memory-input-authorization.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionFailureReceipt,type ExecutionStep} from './execution-engine.js';
import {publishStepOperationChanges} from './operation-projection.js';
import {IDEAS_BASE_REVISION,MEMORY_RESULTS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,addEvidenceLinks} from './evidence-links.js';
import {deleteMemoryBatchLinks,onExecutionJobsDeleted,onMemoryBatchChanged,onMemoryJobChanged} from './memory-phase-outputs.js';
import {finalizeIdentityReprocessBatch,parseIdentityReprocessFingerprint} from './owner-identity-reprocess.js';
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
import {lockEvidence} from './pg-evidence.js';
import {modelProfileIdSchema} from './model-settings.js';
import {ProviderFailure,executionEnvelope,type AmbientContext,type ContentHash,type DraftCacheKey,type ExecutionEnvelope,type QueryResult,type RecipePin,type TaskWaitReason} from '@mote/shared';
import {computeContentHash,computeDraftCacheKey,computeInputStamp} from '@mote/shared/fingerprints';
import type {AmbientContextResolver} from './ambient-context.js';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {MemoryStore,MemoryOutputValidationError,MEMORY_EXTRACTION_PROMPT,MEMORY_SKILL_VERSION,claimSchema,memoryEvidenceFingerprint,type EvidenceRange} from './memory.js';

import type {MemoryValidationDetails} from './memory-validation.js';
import type {ModelConfiguration} from './model-configuration.js';
import {memoryReviewReceipt,memoryReviewQuestion,memoryReviewRequestSuffix,memoryReviewSupportsEdits,recheckMemoryReview,type MemoryDraftOrigin,type MemoryReviewInput} from './memory-review.js';
import {memoryRequestSizer,type MemoryRequestCapacity} from './memory-request-budget.js';
import type {Memory} from './memory-schema.js';
import {memoryReviewReceiptSchema,type MemoryReviewReceipt} from './memory-schema.js';
import {MemoryPhaseOutputs,pruneCompletedMemoryPhaseOutputs} from './memory-phase-outputs.js';
import {memoryDisclosures,memoryReadRanges,assertMemoryTargetSupport,mergeMemoryReadRanges,retainedMemoryReadReceipt} from './memory-read-context.js';
import type {MemoryOwnerPublication} from './features/memory/publication.js';
import {MemoryOwnerQuestionPaused,type AttributionProposal,type MemoryOwnerContinuationView,type MemoryOwnerQuestionHandler,type MemoryOwnerScopeValidationRequest} from './memory-owner-continuation.js';

export type MemoryValidationFailure={origin?:import('@mote/agent').OutputRejection['origin'];repairAttempt?:number;repairLimit?:number;terminal?:boolean;at:string;code:string;phase:'extract'|'review';attempt?:number;runId?:string;details?:MemoryValidationDetails};
export type MemoryValidationFailureEvent=MemoryValidationFailure&{jobId:string;batchId:string;batchIndex:number};

type Chunk=EvidenceRange&{materialInputFingerprints?:string[];strategy?:MemoryRecipeBinding;reviewFingerprint?:string;profile?:'personal'|'coding';profileVersion?:string;group?:string;contextOnly?:true;fingerprint:string;key:string};
export type MemoryBatch={retryable?:boolean;contextFeedbackChildId?:string;failureReceipt?:ExecutionFailureReceipt;workContract?:MemoryWorkContract;evaluation?:{workContract:MemoryWorkContract;selectedCandidates:number;assessedTargets:number;incompleteTargets:number;reviewRunId?:string;resultHash:string;checkedAt:string};generationContract?:string;replanRound?:number;feedbackRound?:number;feedbackWorkId?:string;workerGoal?:string;workerInstruction?:string;contextRanges?:EvidenceRange[];coverage?:MemoryWorkMember[];reviewReceipt?:MemoryReviewReceipt;supersededBy?:string[];strategy?:MemoryRecipeBinding;configuration?:ModelConfiguration;id:string;index:number;status:'pending'|'running'|'completed'|'failed'|'superseded';evidenceRanges:EvidenceRange[];attempts:number;memoryIds:string[];availableAt?:number;errorCode?:string;validationFailures?:MemoryValidationFailure[];phase?:'extract'|'review';stage?:string;startedAt?:string;lastActivityAt?:string;execution?:ExecutionEnvelope};
type BatchInputScope={planIds?:string[];materialInputs:MaterialInputPin[];materialRefs:Record<string,string>};
type AttributionCommand=Omit<AttributionProposal,'jobId'>&{requestId:string};
type AttributionReplay=AttributionCommand&{proposalHash?:string;parentId:string;parentIds?:string[];requests:string[]};
type StoredBatch=MemoryBatch&BatchInputScope&{
  // Retry intent only. The worker still requires a current execution grant.
  resumeIncomplete?:true;
  assessmentRevision?:string;
  assessmentParentId?:string;attributionReplay?:AttributionReplay;readRanges?:EvidenceRange[];extractionConfiguration?:ModelConfiguration;splitForCapacityRetry?:true;autoSplitDepth?:number;transitionStamp?:string;feedbackOnly?:boolean;contextFeedbackChildId?:string;artifactRefs?:{id:string;revision:string}[];chunks:Chunk[];contextChunks?:Chunk[];skillVersion?:string;resourceEvidenceIds?:string[]};
type AttributionSource={parent:StoredBatch;rows:MemoryWorkMember[]};
type EvidenceSnapshot=ReadonlyMap<string,Awaited<ReturnType<MemoryStore['readEvidence']>>[number]>;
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
export type MemoryPipelineQuery={onOutputValidation?:QueryInput['onOutputValidation'];processingImages?:QueryInput['processingImages'];memoryReviewQuestion?:string;memoryReviewRepair?:string;taskContext?:QueryInput['taskContext'];ambientContext?:AmbientContext;processingMaterialInputs?:QueryInput['processingMaterialInputs'];processingEvidence?:QueryInput['processingEvidence'];contextTime?:string;signal?:AbortSignal;language?:Locale;modelProfileId?:string;modelOverride?:string;modelSessionId?:string;evidenceReadRangeFormat?:QueryInput['evidenceReadRangeFormat'];question:string;skill:'memory-extraction'|'coding-memory'|'memory-strategy';responseMode:'memory-extraction';structuredAnswer?:QueryInput['structuredAnswer'];evidenceAnchors?:QueryInput['evidenceAnchors'];evidenceIds:string[];evidenceRanges:EvidenceRange[];evidenceReadRanges?:EvidenceRange[];timeZone?:string;validateOutput?:QueryInput['validateOutput'];onProgress?:QueryInput['onProgress'];onTrace?:QueryInput['onTrace'];traceContext?:QueryInput['traceContext']};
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
export type MemoryPipelineOptions={allowQueryImages?:()=>boolean;ambientContext?:AmbientContextResolver;models:MemoryModelSelection;phases:MemoryPhasePorts;onPublished?:(step:ExecutionStep,memories:readonly import('./memory-schema.js').Memory[],job:MemoryJob)=>void|Promise<void>;assertIntegrationAuthority?:()=>Promise<void>;withIntegrationAuthority?:<T>(id:string,manual:boolean,evidenceIds:string[],task:()=>Promise<T>)=>Promise<T>;integrationReadInput?:(cards:readonly Memory[])=>Pick<QueryInput,'processingImages'|'processingMaterialInputs'|'processingEvidence'>|Promise<Pick<QueryInput,'processingImages'|'processingMaterialInputs'|'processingEvidence'>>;assertIntegrationReadable?:(cards:readonly Memory[])=>void|Promise<void>;admission?:MemoryInputAdmissionOptions;ownerPublication?:MemoryOwnerPublication;strategies?:MemoryStrategies;executor?:ExecutionEngine;concurrency?:()=>number;store:Store;memories:MemoryStore;batchCharacters?:number|(()=>number)};

type AssessmentResult=QueryResult&Pick<import('@mote/agent').AgentAnswer,'contextUsage'>&{processingDisclosedEvidenceIds?:string[];unresolvedAttribution?:string[]};
// Persist the original challenges with the private phase output so a
// successful repair, deletion recheck or restart cannot shed their scope.
type Assessed=AttributionScope&{policy:typeof assessmentPolicyVersion};
type Reviewed={result:QueryResult;assessment?:Assessed;reviewReceipt?:MemoryReviewReceipt};
type Extracted=Reviewed&{rawDraft?:QueryResult;draftKey?:string;draftOrigin:MemoryDraftOrigin;repair?:string};

function reviewPhaseHash(key:string,extracted:Extracted,strategy:MemoryReviewStrategy|null|undefined,revision?:string){
  return sha256(JSON.stringify(['memory-review-phase@1',key,extracted,strategy??defaultMemoryReviewStrategy,...(revision?[revision]:[])]));
}

function extractionQuestion(question:string,repair?:string){
  return question+(repair?'\n\nHost validation rejected the previous output. '+repair+' Generate a fresh response from the same supplied evidence. No invalid memories have been saved.':'');
}

// @2 stored the last turn as rawDraft. Its neutral answer alone cannot
// distinguish an ordinary extraction from a replacement of a lost proposal.
// Host assembly records the actual question size before any output repairs.
// The ordinary request (including a capacity retry) is reproducible from
// the pinned inputs. A later reassessment appended its own instructions.
function replacedDirectDraft(saved:Extracted,question:string){
  if(saved.assessment)return false;
  const raw:AssessmentResult=saved.rawDraft??saved.result;
  return Boolean(raw.unresolvedAttribution?.length||
    raw.contextUsage&&raw.contextUsage.question>extractionQuestion(question,saved.repair).length);
}

/** Pre-attribution-policy results can only supply observations. Even an
 * apparently valid historical identity decision needs fresh assessment. */
function neutralExtraction(saved:Extracted,draftKey:string){
  if(saved.draftOrigin!=='mote'||saved.draftKey!==draftKey||!saved.rawDraft||
    !isDeepStrictEqual(saved.rawDraft,saved.result)||!Array.isArray(saved.result.citations)||
    (saved.result as AssessmentResult).unresolvedAttribution?.length)return false;
  let claims:unknown;
  try{claims=JSON.parse(saved.result.answer).memories;}catch{return false;}
  return Array.isArray(claims)&&claims.length>0&&claims.every(value=>{
    const parsed=claimSchema.safeParse(value);
    if(!parsed.success)return false;
    const claim=parsed.data;
    return claim.admission?.layer==='observation'&&claim.admission.attribution==='observed'&&
      !claim.contextPriority&&!claim.relations?.length&&!claim.relatedMemoryIds?.length&&
      claim.evidence?.every(span=>span.quote&&!span.image);
  });
}
type EvaluatedBatchOutput={continuation?:{generation:string;unassessedKeys:string[]};publicationEvaluation?:MemoryBatch['evaluation'];contextReadChunks?:Chunk[];workContract?:MemoryWorkContract;feedbackPlan?:MemoryFeedbackPlan;coverage?:MemoryWorkCoverage;strategy?:MemoryRecipeBinding;result:QueryResult;reviewReceipt?:MemoryReviewReceipt;model:string;profile:'personal'|'coding';skillVersion:string;ranges:EvidenceRange[];chunks:Chunk[]};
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

function sameMemoryTarget(a:MemoryWorkMember,b:MemoryWorkMember){
  return a.anchorKey===b.anchorKey&&a.fingerprint===b.fingerprint&&
    a.id===b.id&&a.offset===b.offset&&a.length===b.length;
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
  assertIntegrationReadable(cards:readonly Memory[]){return this.options.assertIntegrationReadable?.(cards);}
  async assertIntegrationAuthority(){await this.options.assertIntegrationAuthority?.();}
  async withIntegrationAuthority<T>(id:string,manual:boolean,evidenceIds:string[],task:()=>Promise<T>){return this.options.withIntegrationAuthority?this.options.withIntegrationAuthority(id,manual,evidenceIds,task):task();}
  async integrationReadInput(cards:readonly Memory[]){return await this.options.integrationReadInput?.(cards)??{};}
  private phaseOutputs!:MemoryPhaseOutputs;
  private ownerQuestions?:MemoryOwnerQuestionHandler;
  setOwnerQuestionHandler(handler?:MemoryOwnerQuestionHandler){this.ownerQuestions=handler;}
  /** Current read/continuation authority; models never receive this control plane. */
  async ownerQuestionScope(jobId:string,batchId:string,key:string,replay?:AttributionProposal){
    const job=await this.storedJob(jobId),batch=await this.batch(batchId);
    if(job.cancellationCause==='owner'||job.status==='cancelled'&&job.cancellationCause!=='authority')throw new StoreError('Memory owner question work changed',409);
    const covered=batch.coverage?.find(value=>value.anchorKey===key);
    if(job.status==='paused'||job.status==='pausing'){
      // Drain only the running child of this exact open gap. A parked replay
      // and owner writes stay fenced until resume.
      const draining=job.status==='pausing'&&replay&&replay.jobId===jobId&&batch.status==='completed'&&
        covered?.state==='needs_owner_input'&&covered.questionId===replay.questionId&&
        await this.store.db.get(`SELECT 1 FROM memory_batches WHERE job_id=$1 AND status='running'
          AND json @> $2::jsonb`,[jobId,JSON.stringify({attributionReplay:{questionId:replay.questionId,expectedRevision:replay.expectedRevision}})]);
      if(!draining)throw new MemoryOwnerQuestionPaused();
    }
    const matched=covered?batch.chunks.filter(value=>value.id===covered.id&&value.offset===covered.offset&&value.length===covered.length):[];
    const targetChunks=matched.length?matched:batch.chunks;
    const targetIds=[...new Set(targetChunks.map(value=>value.id))];
    const currentEvidence=new Map((await this.options.memories.readCurrentEvidence(targetIds)).map(record=>[record.id,record]));
    if(matched.length&&!matched.some(value=>currentEvidence.has(value.id)))throw new StoreError('Memory owner question evidence changed',409);
    const snapshot=targetIds.every(id=>currentEvidence.has(id))?currentEvidence:undefined;
    const member=(await this.workMembers(job,batch,targetChunks,snapshot)).find(value=>value.anchorKey===key);
    if(!member)throw new StoreError('Memory owner question work changed',409);
    const chunk=targetChunks.find(value=>value.id===member.id&&value.offset===member.offset&&value.length===member.length);
    const currentRecord=chunk?currentEvidence.get(chunk.id):undefined;
    if(!chunk||!currentRecord||memoryEvidenceFingerprint(currentRecord)!==chunk.fingerprint)throw new StoreError('Memory owner question evidence changed',409);
    const grants=job.automaticGrants??(job.automaticGrant?[job.automaticGrant]:[]);
    if(grants.length){
      const selected=grants.filter(grant=>grant.sourceId===member.sourceId&&grant.inputKey===member.inputKey&&grant.scope===member.scope);
      if(!selected.length)throw new StoreError('Memory owner question grant changed',409);
      await this.assertAutomatic({...job,automaticGrant:undefined,automaticGrants:selected});
    }
    this.assertConfiguration(job);this.assertStrategies(batch);
    const scope=this.batchScope(job,batch),inputs=scope.materialInputs.filter(pin=>pin.evidenceIds.includes(member.id));
    for(const id of batch.planIds??[]){const plan=await this.inputPlans.get(id);if(plan?.resolvedInput?.evidenceIds.includes(member.id)&&!await this.inputAdmission.sourceCurrent(plan.sourcePin,plan.materialId))throw new StoreError('Memory owner question original selection changed',409);}
    await this.inputAdmission.admit([member.id],scope.materialRefs[member.id]?{[member.id]:scope.materialRefs[member.id]}:{},job.modelProfileId,inputs,[],{currentEvidence});
    return {job,member,strategy:batch.strategy};
  }
  /** Request-scoped batch validation for paged owner-question reads. Reuses
   * parsed jobs/batches, evidence reads, material refs and policy checks only
   * within this invocation; write paths still run live single checks. */
  async validateOwnerQuestionScopes(requests:readonly MemoryOwnerScopeValidationRequest[]):Promise<boolean[]>{
    const results=new Array<boolean>(requests.length).fill(false);
    if(!requests.length)return results;
    const jobs=new Map<string,MemoryJob|null>();
    const batches=new Map<string,StoredBatch|null>();
    const getJob=async (id:string)=>{
      if(jobs.has(id))return jobs.get(id)!;
      let job:MemoryJob|null=null;
      try{job=await this.storedJob(id);}catch{}
      jobs.set(id,job);
      return job;
    };
    const getBatch=async (id:string)=>{
      if(batches.has(id))return batches.get(id)!;
      let batch:StoredBatch|null=null;
      try{batch=await this.batch(id);}catch{}
      batches.set(id,batch);
      return batch;
    };
    type Prepared={index:number;req:MemoryOwnerScopeValidationRequest;job:MemoryJob;batch:StoredBatch;matched:Chunk[];targetChunks:Chunk[]};
    const prepared:Prepared[]=[];
    const neededChunkIds=new Set<string>();
    for(let i=0;i<requests.length;i++){
      const req=requests[i]!;
      const job=await getJob(req.jobId),batch=await getBatch(req.batchId);
      if(!job||!batch)continue;
      if(job.cancellationCause==='owner'||job.status==='cancelled'&&job.cancellationCause!=='authority')continue;
      const covered=batch.coverage?.find(value=>value.anchorKey===req.key);
      const matched=covered?batch.chunks.filter(value=>value.id===covered.id&&value.offset===covered.offset&&value.length===covered.length):[];
      // Pausing execution leaves a completed parent's unanswered range intact.
      // Only inspect that exact link, subject to all live checks below.
      if(['paused','pausing'].includes(job.status)){
        if(batch.status!=='completed'||!req.openQuestionId||covered?.state!=='needs_owner_input'||
          covered.questionId!==req.openQuestionId||covered.fingerprint!==req.fingerprint||covered.materialRef!==req.materialRef)continue;
        if(!matched.some(chunk=>chunk.fingerprint===req.fingerprint&&job.authorizedChunks.some(c=>c.key===chunk.key)))continue;
      }
      const targetChunks=matched.length?matched:batch.chunks;
      for(const chunk of targetChunks)neededChunkIds.add(chunk.id);
      prepared.push({index:i,req,job,batch,matched,targetChunks});
    }
    if(!prepared.length)return results;
    const allIds=[...neededChunkIds];
    const currentEvidence=new Map((await this.options.memories.readCurrentEvidence(allIds)).map(record=>[record.id,record]));
    const images=await memoryImageLocators(this.store,allIds);
    const materialRefs=await this.inputAdmission.currentMaterialRefs(allIds);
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
    const plans=await this.inputPlans.byIds([...new Set(prepared.flatMap(item=>item.batch.planIds??[]))]);
    const planChecks=await this.inputAdmission.sourcesCurrent([...plans.values()]);
    const planSourceChecked=new Map([...plans.keys()].map((id,i)=>[id,planChecks[i]]));
    const admitContext:MemoryAdmitContext={currentEvidence,materialRefs,materialAllowed:new Map(),evidenceAllowed:new Map(),selections:new Map()};
    const membersByJob=new Map<string,Map<string,MemoryWorkMember>>();

    for(const item of prepared){
      const {index,req,job,batch,matched,targetChunks}=item;
      try{
        if(matched.length&&!matched.some(value=>currentEvidence.has(value.id)))continue;
        const snapshot=targetChunks.every(value=>currentEvidence.has(value.id))?currentEvidence:undefined;
        let jobMembers=membersByJob.get(job.id);
        if(!jobMembers){jobMembers=new Map();membersByJob.set(job.id,jobMembers);}
        const member=(await this.workMembers(job,batch,targetChunks,snapshot,snapshot?{images,grants:[],batches:[],members:jobMembers}:undefined)).find(value=>value.anchorKey===req.key);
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
            try{await this.assertAutomatic({...job,automaticGrant:undefined,automaticGrants:selected});}catch{autoOk=false;}
            automaticChecked.set(autoKey,autoOk);
          }
          if(!autoOk)continue;
        }
        if(!checkConfiguration(job)||!checkStrategies(batch))continue;
        const scope=this.batchScope(job,batch),inputs=scope.materialInputs.filter(pin=>pin.evidenceIds.includes(member.id));
        if(batch.planIds?.some(id=>{
          const plan=plans.get(id);
          return plan?.jobId!==job.id||plan.resolvedInput?.evidenceIds.includes(member.id)&&!planSourceChecked.get(id);
        }))continue;
        await this.inputAdmission.admit([member.id],scope.materialRefs[member.id]?{[member.id]:scope.materialRefs[member.id]}:{},job.modelProfileId,inputs,[],admitContext);
        results[index]=true;
      }catch{}
    }
    return results;
  }
  /** A saved owner reply may await fresh derived inputs. Validate authority and
   * the current originals here; the execution engine admits recipe dependencies. */
  async assertOwnerContinuationCurrent(jobId:string,ref:string,ids:readonly string[]){
    const job=await this.storedJob(jobId);
    if(job.cancellationCause==='owner'||['cancelled','paused','pausing','superseded'].includes(job.status))throw new StoreError('Memory continuation unavailable',409);
    await this.assertAutomatic(job);this.assertConfiguration(job);
    for(const recipe of job.recipes??[])this.strategies.resolve(recipe);
    const materialId=job.materialInputs.find(pin=>pin.evidenceIds.some(id=>ids.includes(id)))?.materialId??(await this.store.db.get("SELECT item_id AS material_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[ids[0]]))?.material_id;
    if(!materialId||!await this.inputAdmission.planAllowed(String(materialId),job.modelProfileId))throw new StoreError('Memory continuation authorization changed',409);
    for(const id of ids)if(await this.inputAdmission.currentMaterialRef(id)!==ref||!await this.options.memories.isCurrentEvidence(id)||!await this.inputAdmission.evidenceAllowed(id,job.modelProfileId))throw new StoreError('Memory continuation originals changed',409);
  }
  /** A legacy material question can also be linked by a different operation.
   * Check all its range and replay links while the caller holds the question lock. */
  async hasOwnerQuestionWork(questionId:string){
    return Boolean(await this.store.db.get(`SELECT 1 FROM memory_batches
      WHERE json @> $1::jsonb OR json#>>'{attributionReplay,questionId}'=$2 LIMIT 1`,
      [JSON.stringify({coverage:[{questionId}]}),questionId]));
  }
  /** Close one reviewed gap without certifying an owner identity or repeating model work. */
  async closeOwnerQuestion(jobId:string,batchId:string,key:string,reason?:string){
    // Unknown and ignore are real owner dispositions. A question can
    // cover several ranges, but a different question on the same Material
    // must retain its own reply path.
    const nested=this.store.db.inTransaction;
    await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['owner:questions']);
      if(!await tx.get('SELECT 1 FROM memory_batches WHERE job_id=$1 AND id=$2',[jobId,batchId]))return;
      const source=await this.batch(batchId),member=source.coverage?.find(value=>value.anchorKey===key);
      if(!member||member.state!=='needs_owner_input')return;
      // A legacy direct question has only the validated batch and anchor.
      // Missing IDs must never group unrelated ranges or close a proposal.
      if(!member.questionId&&member.question)return;
      const batches=member.questionId?await this.batches(jobId):[source];
      for(const batch of batches){
        if(batch.status!=='completed'||batch.attributionReplay)continue;
        const closed:MemoryWorkMember[]=[];
        const rows=member.questionId?batch.coverage??[]:[member];
        for(const row of rows){
          if(row.questionId!==member.questionId||row.state!=='needs_owner_input')continue;
          const chunk=batch.chunks.find(c=>c.id===row.id&&c.offset===row.offset&&c.length===row.length&&c.fingerprint===row.fingerprint);
          if(!chunk)throw new StoreError('Owner question coverage changed',409);
          row.state=row.memoryIds.length?'checked':'no_candidates';
          delete row.question;
          row.reason=reason??'Owner left this attribution unknown; current evaluation ended.';
          await tx.run('INSERT INTO memory_checkpoints VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[chunk.key,chunk.id,new Date().toISOString()]);
          closed.push(row);
        }
        if(closed.length){
          await this.saveBatch(batch);
          await this.followAssessment(jobId,batch,closed,'complete');
        }
      }
    });
    if(!nested)await this.wakeOwnerQuestion(jobId);
  }
  /** The old execution stays immutable; a user-authorized current snapshot replaces its gap. */
  async continuedOwnerQuestion(jobId:string,batchId:string,continuation:MemoryOwnerContinuationView,memberKey:string){
    const batch=await this.batch(batchId),member=batch.coverage?.find(value=>value.anchorKey===memberKey);
    if(!member)throw new StoreError('Memory owner question range changed',409);
    const materialId=(await this.store.db.get("SELECT item_id AS material_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[member.id]))?.material_id;
    if(!materialId)throw new StoreError('Memory owner question material changed',409);
    for(const row of await this.store.db.all('SELECT id FROM memory_batches WHERE job_id=$1',[jobId])){
      const affected=await this.batch(String(row.id));let changed=false;
      if(affected.attributionReplay)continue;
      for(const entry of affected.coverage??[]){
        const anchor=await this.store.db.get("SELECT item_id AS material_id,(metadata_json->>'block_id') AS block_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[entry.id]);if(anchor?.material_id!==materialId)continue;
        const replacements=await asyncFilter(continuation.batches,async child=>await asyncSome(child.evidenceRanges,async range=>(await this.store.db.get("SELECT (metadata_json->>'block_id') AS block_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[range.id]))?.block_id===anchor.block_id&&range.offset<entry.offset+entry.length&&range.offset+range.length>entry.offset));
        if(!replacements.length)throw new StoreError('Memory continuation does not replace its authorized range',409);
        entry.continuationBatchIds=[...new Set([...(entry.continuationBatchIds??[]),...replacements.map(child=>child.id)])];entry.state=entry.memoryIds.length?'checked':'no_candidates';delete entry.question;changed=true;
      }
      if(changed){affected.status='completed';delete affected.errorCode;await this.saveBatch(affected);}
    }
    const child=await this.storedJob(continuation.id);if(child.continuationOf&&child.continuationOf!==jobId)throw new StoreError('Memory continuation parent changed',409);child.continuationOf=jobId;await this.saveJob(child);
    if(!this.store.db.inTransaction)await this.wakeOwnerQuestion(jobId,continuation.id);
  }
  readonly strategies:MemoryStrategies;
  readonly inputs:MemoryInputAdmissionPort;
  private inputAdmission:MemoryInputAdmission;
  private inputPlans:MemoryInputPlans;
  private active=new Map<string,Promise<MemoryJobDetail>>();
  private readonly activations=new Set<Promise<void>>();
  private dirtyJobs=new Set<string>();
  private batchTransitions=new Map<string,Map<string,Set<string>>>();
  readonly engine:ExecutionEngine;
  private owned:boolean;
  private completions=new Map<string,{resolve:(job:MemoryJobDetail)=>void;reject:(error:unknown)=>void}>();
  private scheduled=false;
  isActive(id:string):boolean{return this.active.has(id);}
  /** Coalesce completion observers on the next loop turn, then fill slots. */
  wake(){this.engine.localEffect(()=>{if(this.scheduled)return;this.scheduled=true;scheduleNextTick(()=>{this.scheduled=false;void this.settle().then(async ()=>{if(!this.closed)return await this.engine.tick();}).catch(error=>{for(const done of this.completions.values())done.reject(error);this.completions.clear();this.active.clear();this.dirtyJobs.clear();});});});}
  private async settle(ids?:Iterable<string>){
    const targets=ids!==undefined?[...ids]:this.closed?[...this.active.keys()]:[...this.dirtyJobs].filter(id=>this.active.has(id));
    if(ids===undefined)this.dirtyJobs.clear();
    else for(const id of targets)this.dirtyJobs.delete(id);
    for(const id of targets){
      if(!this.active.has(id))continue;
      const job=await this.refreshJob(id);
      if(Number(job.runningBatches)===0&&!await this.inputBusy(id)&&(this.closed||['paused','cancelled','waiting_for_model','waiting_for_input','completed','failed','superseded'].includes(job.status)||Number(job.pendingBatches)===0)){
        const detail=await this.get(id),done=this.completions.get(id);this.completions.delete(id);this.active.delete(id);done?.resolve(detail);
      }
    }
  }
  private async inputBusy(id:string){return !this.closed&&Boolean(await this.store.db.get("SELECT 1 FROM memory_input_plans p JOIN jobs e ON e.id=p.id WHERE p.job_id=$1 AND (e.state='running' OR (e.state='waiting' AND e.available_at<=$2)) LIMIT 1",[id,Date.now()]));}
  private async queuePosition(id:string){const row=await this.store.db.get("SELECT count(*) n FROM memory_jobs WHERE status IN ('queued','running') AND (created_at,id)<=(SELECT created_at,id FROM memory_jobs WHERE id=$1)",[id]);return Number(row?.n)||undefined;}
  private async steps(id:string){return (await this.store.db.all("SELECT id FROM jobs WHERE operation_id=$1 AND (kind IN ('memory.batch','memory.input') OR kind LIKE 'memory.phase.%')",['memory:'+id])).map(row=>String(row.id));}
  async pause(id:string){return this.store.db.transaction(async()=>{const job=await this.storedJob(id);if(['queued','running','waiting_for_input'].includes(job.status)){job.status=Number((await this.counts(id)).running)>0?'pausing':'paused';job.waitReason='paused_auth';await this.saveJob(job);this.wake();}return await this.get(id);});}
  async resume(id:string){
    const db=this.store.db;

    let resumed=false;
    await db.transaction(async()=>{
      const job=await this.storedJob(id);
      if(job.status==='cancelled')throw new StoreError('Cancelled memory jobs cannot be resumed',409);
      if(job.status==='paused'||job.status==='pausing'){
        job.status='queued';delete job.waitReason;await this.saveJob(job);resumed=true;
      }

    });
    if(resumed){
      for(const plan of await this.inputPlans.list(id)){
        const step=await this.engine.get(plan.id);
        if(step?.state==='waiting'||step?.state==='blocked'&&['paused','pausing'].includes(step.error??''))await this.engine.retry(plan.id,false);
      }
      await this.prepareJob(id,await this.storedJob(id));void this.run(id).catch(()=>{});this.wake();
    }
    return await this.get(id);
  }
  async cancel(id:string,options?:{cause:'authority'}){
    const cause=options?.cause??'owner',db=this.store.db;
    await db.transaction(async()=>{
        // A serialization failure rolls back both the job and its steps.
        // Traverse the whole cancellation tree again on each retry.
        const pending=[id],seen=new Set<string>(),stopped:string[]=[];
        while(pending.length){
          const current=pending.pop()!;if(seen.has(current))continue;seen.add(current);const job=await this.storedJob(current);
          if(!['completed','cancelled','superseded'].includes(job.status)){job.status='cancelled';job.cancellationCause=cause;delete job.waitReason;await this.saveJob(job);stopped.push(current);}
          else if(cause==='owner'&&job.cancellationCause!=='owner'){job.cancellationCause='owner';await this.saveJob(job);}
          // An owner's explicit stop covers admitted children of this operation.
          // Original grant withdrawal never revokes a later explicit owner reply.
          if(cause==='owner')for(const child of await db.all("SELECT id FROM memory_jobs WHERE (json->>'continuationOf')=$1",[current]))pending.push(String(child.id));
        }
        for(const current of stopped){for(const step of await this.steps(current))await this.engine.cancel(step,true,options?.cause==='authority'?'authority_changed':'cancelled');}this.wake();
    });
    return await this.get(id);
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
    this.inputPlans=new MemoryInputPlans(this.store);
    this.engine=options.executor??new ExecutionEngine(this.store);this.owned=!options.executor;
    this.phaseOutputs=new MemoryPhaseOutputs(this.store,this.engine);
    this.engine.configurePool('memory.phase',{concurrency:{background:options.concurrency??(()=>1),interactive:options.concurrency??(()=>1)},lane:()=> 'background'});
    this.unregister.push(this.engine.register({kind:'memory.batch',pool:'memory.batch',concurrency:()=>this.options.concurrency?.()??1,policy:EXECUTION_POLICIES.orchestration,
      // Replies and replay retirement take this before touching execution rows.
      claimLocks:()=>this.ownerQuestions?['owner:questions']:[],
      readyToSettle:options.phases.understand?async now=>await this.terminalPreparationParents(now):undefined,
      resourceKeys:step=>(step.input.evidenceIds as string[]).map(id=>'memory-evidence:'+id),
      validate:async step=>Boolean(await this.validateStep(step)),
      validateGrant:async step=>{
        try{
          const job=await this.storedJob(String(step.input.jobId));
          if(['cancelled','paused'].includes(job.status))return false;
          await this.assertAutomatic(job);
          return true;
        }catch(error){return this.validationFailure(error,step.state==='running');}
      },admit:async step=>{
        const job=await this.storedJob(String(step.input.jobId));
        const blockJob=async (code:string)=>{
          const siblings=await this.engine.blockWaitingOperationSteps(step.operationId,'memory.batch',code,step.id);
          if(siblings.length)await this.phaseOutputs.retireWaitingForJob(job.id);
          return new ExecutionFailure('blocked',code);
        };
        if(['paused','pausing'].includes(job.status))return await blockJob('paused');
        if(job.status==='cancelled'||job.status==='superseded'||this.closed)return await blockJob(job.status==='superseded'?'superseded':'cancelled');
        if(job.activationRequired&&!this.active.has(job.id))return await blockJob('awaiting_activation');
        // Lifecycle recovery must still honor its saved retry window and enablement.
        if(!this.options.models.configured(job.modelProfileId))return await blockJob('model_unconfigured');
        if(this.options.models.configuration){const current=this.options.models.configuration(job.modelProfileId,job.modelOverride);if(job.configuration&&job.configuration.fingerprint!==current.fingerprint)return await blockJob('configuration_changed');if(!job.configuration){job.configuration=structuredClone(current);await this.saveJob(job);}}
        // A parent re-entry cannot advance a queued/running semantic child.
        // Keep the engine's existing input/grant validation, but observe that
        // durable child's state before preparing all frozen ranges again.
        if(['semantic_processing_pending','interrupted'].includes(step.error??'')&&this.options.phases.understand){
          const child=await this.pendingPreparation(job.id,step.id,job.configuration?.fingerprint??'');
          if(child)return new ExecutionFailure('waiting','semantic_processing_pending',Number(child.available_at)>Date.now()?Math.max(1000,Number(child.available_at)-Date.now()):60000);
        }
      },
      execute:async(step,signal)=>{const fence=this.engine.executionFence(step.id),current=(lock=false)=>this.engine.isCurrentGrant(step.id,fence,lock);
        const job=await this.storedJob(String(step.input.jobId)),batch=await this.batch(String(step.input.batchId));
        const output=await this.execute(job.id,batch.id,signal,current);
        if(!output||'transportBatches' in output)return output;
        await yieldTurn();
        signal.throwIfAborted();
        const live=await current()&&await this.validateStep(step);
        if(!live)throw new ExecutionFailure('stale','memory_publication_revoked');
        const {job:liveJob,batch:liveBatch}=live;
        await this.assertAutomatic(liveJob);this.assertConfiguration(liveJob);this.assertStrategies(liveBatch);
        await this.assertImageDisclosure(output.chunks);await this.assertContextReadScope(liveJob,liveBatch,output.contextReadChunks??[]);
        if(output.feedbackPlan)return output;
        await this.assertOwnerQuestionMaterials(liveJob,liveBatch,output);
        return output;
      },
      classify:()=>new ExecutionFailure('permanent','memory_publication_failed'),
      failureContext:async step=>{const batch=await this.batch(String(step.input.batchId));return {jobId:String(step.input.jobId),batchId:batch.id,phase:batch.stage==='planning'?'feedback-planning':batch.phase??'extract'};},
      commit:async (step,output)=>await this.commitBatch(step,output as BatchOutput|undefined),
      project:async step=>await this.projectStep(step),
    }));
    this.unregister.push(this.engine.register({kind:'memory.input',pool:'memory.input',concurrency:()=>4,policy:EXECUTION_POLICIES.deterministic,timeoutMs:300000,
      validate:async step=>{const plan=await this.inputPlans.get(String(step.input.planId));return Boolean(plan&&await this.inputAdmission.sourceCurrent(plan.sourcePin,plan.materialId));},
      admit:async step=>{const plan=(await this.inputPlans.get(String(step.input.planId)))!,job=await this.storedJob(plan.jobId);if(this.closed||['paused','pausing','cancelled','superseded'].includes(job.status))return new ExecutionFailure(job.status==='superseded'?'stale':'blocked',this.closed?'awaiting_activation':job.status);const state=await this.inputAdmission.evaluatePlan(plan,job.modelProfileId);if(state.state!=='ready')return new ExecutionFailure(state.state==='waiting'?'waiting':state.state==='stale'?'stale':'blocked',state.code,30000);},
      execute:async()=>undefined,commit:async step=>await this.bindInput(step),classify:error=>error instanceof StoreError&&error.statusCode===507?new ExecutionFailure('blocked','storage_full'):new ExecutionFailure('permanent',error instanceof StoreError&&error.statusCode===413?'memory_input_limit':'memory_input_failed'),project:async step=>{const jobId=String(step.input.jobId);if(await this.store.db.get('SELECT 1 FROM memory_jobs WHERE id=$1',[jobId])){await this.refreshJob(jobId);this.dirtyJobs.add(jobId);this.wake();}}
    }));
  }
  async initialize(){
    await this.recover();
    await this.phaseOutputs.reconcileOrphans();
  }
  private async counts(id:string){
    const row=await this.store.db.get(`SELECT COUNT(*)::int total,
      count(*) FILTER (WHERE status='completed')::int completed,
      count(*) FILTER (WHERE status='failed')::int failed,
      count(*) FILTER (WHERE status='superseded')::int superseded,
      count(*) FILTER (WHERE status='running')::int running,
      count(*) FILTER (WHERE status='pending')::int pending,
      COALESCE(SUM(attempts),0)::int attempts
      FROM memory_batches WHERE job_id=$1`,[id]) as {total:number;completed:number;failed:number;superseded:number;running:number;pending:number;attempts:number}|undefined;
    return row??{total:0,completed:0,failed:0,superseded:0,running:0,pending:0,attempts:0};
  }
  private get store(){return this.options.store;}
  modelSnapshot(){
    if(!this.options.models.configured())throw new StoreError('Memory model is unavailable',409);
    const configuration=this.options.models.configuration?.();
    return {model:configuration?.model??this.options.models.model(),...(configuration?{configuration}: {})};
  }
  async evidenceDependencies(ids:readonly string[]):Promise<string[]>{return [...new Set([...(await this.options.memories.dependenciesByEvidence(ids)).values()].flat())];}
  /** The artifact lifecycle handles current screenshots and authored
   * records. Source items have their own revision-pinned Material Memory queue. */
  async intakeArtifactIds(ids:readonly string[]):Promise<string[]> {
    return await asyncFilter(ids,async id=>{
      const artifact=await this.store.archive.get(id);
      if(!artifact)return false;
      const evidenceIds=artifact.kind==='segment'?artifact.members:
        artifact.kind==='semantic'&&Array.isArray(artifact.metadata.evidenceRanges)?
          artifact.metadata.evidenceRanges.flatMap(range=>range&&typeof range==='object'&&'id' in range&&typeof range.id==='string'?[range.id]:[]):[];
      if(!evidenceIds.length)return true;
      if((await this.inputAdmission.rawSourceItems(evidenceIds)).size)return false;
      return !await this.store.db.get("SELECT 1 FROM pipeline_work_queue WHERE id=ANY($1) AND kind='image_input' LIMIT 1",
        [evidenceIds.map(evidenceId=>'img_in:'+evidenceId)]);
    });
  }
  private async storedJob(id:string):Promise<MemoryJob> {
    const row=await this.store.db.get('SELECT json::text FROM memory_jobs WHERE id=$1'+(this.store.db.inTransaction?' FOR UPDATE':''),[id]) as {json:string}|undefined;
    if(!row)throw new StoreError('Memory job not found',404);const job=decodeMemoryJob(row.json);if(typeof job.activationRequired!=='boolean'||job.inputPlanVersion!==1||typeof job.contextTime!=='string'||!Array.isArray(job.materialInputs)||!job.materialRefs||typeof job.materialRefs!=='object'||Array.isArray(job.materialRefs))throw new StoreError('Unsupported Memory job structure',409);return job;
  }
  private async schedulingJob(id:string):Promise<MemorySchedulingState> {
    const row=await this.store.db.get(`SELECT id,${schedulingFields.map(field=>`json->'${field}' AS "${field}"`).join(',')} FROM memory_jobs WHERE id=$1`,[id]);
    if(!row)throw new StoreError('Memory job not found',404);
    return Object.fromEntries(Object.entries(row).map(([key,value])=>[key,value===null?undefined:value])) as MemorySchedulingState;
  }
  /** Internal observation only: no private job/batch bodies, plan expansion,
   * memory lookup or queue position. It matches the detail view's live status. */
  async state(id:string):Promise<MemoryJobState> {
    const job=await this.schedulingJob(id),counts=await this.counts(id);
    const status=job.status==='queued'&&Number(counts.running)>0?'running':job.status;
    const firstError=async (statusFilter:string|null)=>(await this.store.db.get(`SELECT (json->>'errorCode') error FROM memory_batches WHERE job_id=$1 ${statusFilter?`AND status='${statusFilter}'`:''} AND (json->>'errorCode') IS NOT NULL ORDER BY idx LIMIT 1`,[id]))?.error;
    const errorCode=(status==='failed'?await firstError('failed'):status==='superseded'?await firstError('superseded'):undefined)??job.errorCode??await firstError(null);
    const code=typeof errorCode==='string'?errorCode:undefined;
    const waitReason=job.waitReason??memoryJobWaitReason(status,code);
    return {id,status,...(waitReason?{waitReason}:{}),errorCode:code,availableAt:job.availableAt};
  }
  /** After the reply commits, fence obsolete execution before touching
   * its projection. Do not invert the grant-row / question lock order.
   * The startup pass also covers interruption between commit and wake. */
  private async retireResolvedReplays(jobId?:string){
    const db=this.store.db;
    // A declaration can already have superseded the Material and its batch.
    // In that case only reconcile executions still current for this answer.
    const obsolete=await db.all<{id:string;job_id:string;state:string}>(`
      SELECT DISTINCT b.id,b.job_id,q.state FROM memory_batches b
      JOIN owner_questions q ON q.id=b.json#>>'{attributionReplay,questionId}'
      JOIN jobs e ON e.operation_id=q.operation_id AND e.active AND e.input->>'batchId'=b.id
      WHERE b.status='superseded' AND q.state='answered' AND q.operation_id='memory:'||b.job_id
        AND ($1::text IS NULL OR b.job_id=$1) AND e.state IN ('waiting','running','blocked','failed')
        AND (e.kind='memory.batch' OR e.kind='memory.phase' OR e.kind LIKE 'memory.phase.%')
      UNION ALL
      SELECT b.id,b.job_id,q.state FROM memory_batches b
      JOIN owner_questions q ON q.id=b.json#>>'{attributionReplay,questionId}'
      WHERE b.json ? 'attributionReplay' AND b.status IN ('pending','running','failed')
        AND ($1::text IS NULL OR b.job_id=$1) AND q.operation_id='memory:'||b.job_id
        AND q.state IN ('answered','closed','ignored')`,[jobId??null]);
    for(const row of obsolete)await db.transaction(async tx=>{
      // Match claim and reply order before locking execution rows. Cancelling
      // a replay also locks the Memory job when projecting its new state.
      await lockEvidence(tx,['owner:questions']);
      const operation='memory:'+row.job_id;
      const steps=await tx.all<{id:string}>(`SELECT id FROM jobs WHERE operation_id=$1 AND active
        AND (id=$2 AND kind='memory.batch' OR input->>'batchId'=$2 AND (kind='memory.phase' OR kind LIKE 'memory.phase.%'))
        AND state NOT IN ('superseded','succeeded') ORDER BY queue_seq FOR UPDATE`,[operation,row.id]);
      const batch=await this.batch(row.id);
      if(!batch.attributionReplay||batch.status==='completed'||(batch.status==='superseded'&&row.state!=='answered'))return;
      // Recover a committed unknown/ignore if the process stopped before
      // its provider closed the original coverage. A real answer instead
      // owns a continuation on a new Material revision.
      if(row.state!=='answered'){
        const parent=await this.batch(batch.attributionReplay.parentId);
        const gap=parent.coverage?.find(member=>member.questionId===batch.attributionReplay!.questionId&&member.state==='needs_owner_input');
        if(gap)await this.closeOwnerQuestion(row.job_id,parent.id,gap.anchorKey);
      }
      for(const step of steps){
        await this.engine.cancel(step.id,true,'memory_attribution_resolved');
        // cancel publishes the operation change and revokes the fence.
        // Keep the cancelled attempt in history outside current progress.
        await tx.run("UPDATE jobs SET active=false WHERE operation_id=$1 AND id=$2 AND state='cancelled' AND error='memory_attribution_resolved'",[operation,step.id]);
      }
      await this.phaseOutputs.discardExtraction(row.id);
      await this.refreshJob(row.job_id);
    });
  }
  /** Wake and reschedule a job after an owner question resolves
   * (answered, ignored, auto-resolved by identity, or superseded). */
  async wakeOwnerQuestion(id:string,continuationJobId?:string):Promise<void> {
    if(this.closed)return;
    if(await this.store.db.get('SELECT 1 FROM memory_jobs WHERE id=$1',[id])){
      await this.retireResolvedReplays(id);
      for(const row of await this.store.db.all("SELECT id FROM jobs WHERE operation_id=$1 AND kind='memory.batch' AND state='blocked' AND error='memory_owner_input_required'",['memory:'+id])){
        await this.engine.retry(String(row.id),false);
      }
      await this.refreshJob(id);this.dirtyJobs.add(id);this.wake();
    }
    if(continuationJobId&&await this.store.db.get('SELECT 1 FROM memory_jobs WHERE id=$1',[continuationJobId])){
      this.store.db.afterCommit(()=>{if(!this.closed)void this.run(continuationJobId).catch(()=>{});});
    }
  }
  /** Keep a changed configuration parked, but allow the old configuration to
   * become available again without rebasing the saved job. */
  async configurationStillChanged(id:string){
    const row=await this.store.db.get("SELECT status AS status,(json->>'errorCode') AS error,(json#>>'{configuration,fingerprint}') AS fingerprint,(json->>'modelProfileId') AS profile,(json->>'modelOverride') AS model FROM memory_jobs WHERE id=$1",[id]);
    if(!row)throw new StoreError('Memory job not found',404);
    if(row.status!=='waiting_for_model'||row.error!=='configuration_changed'||typeof row.fingerprint!=='string'||!this.options.models.configuration)return false;
    try{return this.options.models.configuration(typeof row.profile==='string'?row.profile:undefined,typeof row.model==='string'?row.model:undefined).fingerprint!==row.fingerprint;}catch{return true;}
  }
  private async batches(id:string,pendingOnly=false):Promise<StoredBatch[]>{
    const status=pendingOnly?"AND status IN ('pending','running')":'';
    const rows=await this.store.db.all(`SELECT json::text FROM memory_batches WHERE job_id=$1 ${status} ORDER BY idx`,[id]) as {json:string}[];
    return rows.map(row=>decodeMemoryBatch<StoredBatch>(row.json));
  }
  private async batch(id:string):Promise<StoredBatch> {const row=await this.store.db.get('SELECT json::text FROM memory_batches WHERE id=$1',[id]);if(!row)throw new StoreError('Memory batch not found',404);return decodeMemoryBatch<StoredBatch>(String(row.json));}
  private async saveJob(job:MemoryJob,markDirty=true){const {batches:_batches,inputPlans:_plans,recipeProgress:_recipes,memoryCount:_count,supersededBatches:_superseded,priorValidationFailure:_validation,...value}=job as MemoryJobDetail;const waitReason=memoryJobWaitReason(value.status,value.errorCode);if(waitReason)value.waitReason=waitReason;else delete value.waitReason;value.updatedAt=new Date().toISOString();const prior=await this.store.db.get('SELECT json::text FROM memory_jobs WHERE id=$1',[job.id]),priorObj=prior?JSON.parse(String(prior.json)) as Partial<MemoryJob>&{privateRetired?:boolean}:undefined,json=encodeMemoryJob(value,Boolean(priorObj?.privateRetired));await this.store.db.run('UPDATE memory_jobs SET json=$1 WHERE id=$2',[json,job.id]);if(!priorObj||priorObj.status!==value.status)await onMemoryJobChanged(this.store.db,job.id,value.status,[...this.active.keys()]);if(!priorObj||priorObj.status!==value.status||priorObj.cancellationCause!==value.cancellationCause||priorObj.modelProfileId!==value.modelProfileId||priorObj.modelOverride!==value.modelOverride||JSON.stringify(priorObj.configuration)!==JSON.stringify(value.configuration)||JSON.stringify(priorObj.recipes)!==JSON.stringify(value.recipes)){await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION);}if(markDirty)this.dirtyJobs.add(job.id);}
  private async saveBatch(batch:StoredBatch){
    const priorRow=await this.store.db.get('SELECT job_id,json::text FROM memory_batches WHERE id=$1',[batch.id]) as {job_id:string;json:string}|undefined,prior=priorRow?JSON.parse(String(priorRow.json)) as StoredBatch&{privateRetired?:boolean}:undefined;
    const transitioned=prior!==undefined&&prior.status!==batch.status;
    // The stamp rides the same row write as the status change, so the marker below
    // can only match a transition whose transaction actually committed; a rollback
    // restores the previous stamp even when it restores the same status value.
    if(transitioned)batch.transitionStamp=randomUUID();
    const retire=Boolean(prior?.privateRetired)||batch.status==='superseded';
    const json=encodeMemoryBatch(batch,retire);await this.store.db.run('UPDATE memory_batches SET json=$1 WHERE id=$2',[json,batch.id]);
    if(retire&&priorRow&&!prior?.privateRetired){
      await this.store.db.run("UPDATE memory_jobs SET json=(json-'private' #- '{workPackage,goal}' #- '{workPackage,instruction}') || jsonb_build_object('privateRetired',true) WHERE id=$1",[priorRow.job_id]);
    }
    if(transitioned||Boolean(prior?.privateRetired)!==retire){
      if(priorRow)await onMemoryBatchChanged(this.store.db,batch.id,String(priorRow.job_id),batch.status,retire,[...this.active.keys()]);
    }
    if(transitioned||Boolean(prior?.privateRetired)!==retire||JSON.stringify(prior?.coverage)!==JSON.stringify(batch.coverage)){
      await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION);
    }
    // A batch can link an existing memory without inserting a new memory row.
    if(prior&&JSON.stringify(prior.memoryIds)!==JSON.stringify(batch.memoryIds)){
      await bumpProjectionRevision(this.store.db,MEMORY_RESULTS_REVISION);
    }
    if(priorRow)this.dirtyJobs.add(String(priorRow.job_id));
    if(transitioned){
      const jobId=String(priorRow!.job_id),markers=this.batchTransitions.get(jobId)??new Map<string,Set<string>>(),stamps=markers.get(batch.id)??new Set<string>();
      // A later transaction can roll back to an earlier, still-unreconciled
      // committed stamp. Keep every candidate until refresh checks the row.
      stamps.add(batch.transitionStamp!);markers.set(batch.id,stamps);this.batchTransitions.set(jobId,markers);
    }
  }
  private async unchecked(chunks:readonly Chunk[]){
    if(!chunks.length)return [];
    const rows=await this.store.db.all<{key:string}>('SELECT key FROM memory_checkpoints WHERE key=ANY($1::text[])',[chunks.map(chunk=>chunk.key)]);
    const completed=new Set(rows.map(row=>row.key));
    return chunks.filter(chunk=>!completed.has(chunk.key));
  }
  async get(id:string):Promise<MemoryJobDetail> {
    const job=await this.storedJob(id),batches=await this.batches(id),failedBatches=batches.filter(b=>b.status==='failed').length,supersededBatches=batches.filter(b=>b.status==='superseded').length,plans=await this.planView(id);
    const memoryIds=await asyncFilter([...new Set(batches.flatMap(b=>b.memoryIds))],async memoryId=>await this.store.db.get('SELECT id FROM memories WHERE id=$1',[memoryId]));
    const status=job.status==='queued'&&batches.some(b=>b.status==='running')?'running':job.status,attempts=batches.reduce((sum,b)=>sum+b.attempts,0);
    const errorCode=(status==='failed'?batches.find(b=>b.status==='failed'&&b.errorCode)?.errorCode:status==='superseded'?batches.find(b=>b.status==='superseded'&&b.errorCode)?.errorCode:undefined)??job.errorCode??batches.find(b=>b.errorCode)?.errorCode;
    const waitReason=job.waitReason??memoryJobWaitReason(status,errorCode);
    return {...job,...plans,status,...(waitReason?{waitReason}:{}),errorCode,priorValidationFailure:await this.priorValidationFailure(id),supersededBatches,queuePosition:await this.queuePosition(id),runningBatches:batches.filter(b=>b.status==='running').length,pendingBatches:batches.filter(b=>b.status==='pending').length,lastSavedAt:(await this.store.db.get<{at:Date|null}>("SELECT max(created_at) AS at FROM memories WHERE id=ANY($1::text[])",[memoryIds]))?.at?.toISOString(),totalBatches:batches.length,completedBatches:batches.filter(b=>b.status==='completed').length,failedBatches,memoryIds,memoryCount:memoryIds.length,
      execution:executionEnvelope({status:status==='paused'||status==='waiting_for_input'?'waiting':status==='pausing'?'running':status,attempts,errorCode,waitReason,availableAt:job.availableAt,updatedAt:job.updatedAt}),
      failureReceipt:status==='superseded'?undefined:await this.lastFailureReceipt(id),batches:await asyncMap(batches,async ({chunks:_chunks,attributionReplay:_replay,assessmentParentId:_assessmentParent,resumeIncomplete:_resume,assessmentRevision:_revision,contextChunks:_contexts,resourceEvidenceIds:_resources,materialInputs:_inputs,materialRefs:_refs,transitionStamp:_transition,extractionConfiguration:_extractionConfiguration,autoSplitDepth:_autoSplitDepth,...batch})=>({...batch,...(batch.status==='failed'?{retryable:!_replay&&batch.errorCode!=='memory_context_required'}:{}),failureReceipt:batch.status==='superseded'?undefined:await this.engine.failure(batch.id),execution:executionEnvelope({status:batch.status==='pending'?'queued':batch.status==='completed'?'succeeded':batch.status,attempts:batch.attempts,errorCode:batch.errorCode,availableAt:batch.availableAt})}))};
  }
  private async lastFailureReceipt(id:string):Promise<ExecutionFailureReceipt|undefined> {const row=await this.store.db.get<{failure_json:ExecutionFailureReceipt}>("SELECT failure_json FROM jobs WHERE operation_id=$1 AND error IS DISTINCT FROM 'memory_attribution_resolved' AND failure_json IS NOT NULL ORDER BY (failure_json->>'at') DESC LIMIT 1",['memory:'+id]);return row?.failure_json;}
  /** Keep the preceding validation diagnosis beside the execution failure;
   * a later provider error must not erase an actionable input/output problem. */
  private async priorValidationFailure(jobId:string):Promise<MemoryJob['priorValidationFailure']>{
    const row=await this.store.db.get("SELECT id,idx,(json->'validationFailures'->-1)::text failure FROM memory_batches WHERE job_id=$1 AND status IN ('failed','pending') AND (json->>'errorCode') IS NOT NULL AND jsonb_array_length(json->'validationFailures')>0 ORDER BY json->'validationFailures'->-1->>'at' DESC LIMIT 1",[jobId]);
    if(!row?.failure)return;return {...JSON.parse(String(row.failure)),batchId:String(row.id),batchIndex:Number(row.idx)};
  }
  async list(limit=30):Promise<MemoryJob[]>{return await this.jobSummaries(await this.store.db.all("SELECT (json - ARRAY['evidenceIds','memoryIds','artifactRefs','materialInputs','materialRefs','authorizedChunks'])::text AS json FROM memory_jobs ORDER BY created_at DESC,id DESC LIMIT $1",[Math.max(1,Math.min(limit,100))]));}
  /** Stable keyset pagination, including jobs outside the latest default page. */
  async page(args:{limit?:number;cursor?:string}={}):Promise<{items:MemoryJob[];nextCursor:string|null}>{
    const limit=z.number().int().min(1).max(100).parse(args.limit??30);
    let cursor:{createdAt:string;id:string}|undefined;
    if(args.cursor!==undefined){
      try{
        if(!/^[A-Za-z0-9_-]{1,1000}$/.test(args.cursor))throw Error();
        cursor=z.object({createdAt:z.string().datetime({offset:true}),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString('utf8')));
      }catch{throw new StoreError('Invalid Memory page cursor',400);}
    }
    const rows=await this.store.db.all<{created_at:Date;id:string;json:string}>(`SELECT created_at,id,(json - ARRAY['evidenceIds','memoryIds','artifactRefs','materialInputs','materialRefs','authorizedChunks'])::text AS json FROM memory_jobs
      WHERE ($1::timestamptz IS NULL OR (created_at,id)<($1,$2)) ORDER BY created_at DESC,id DESC LIMIT $3`,
      [cursor?.createdAt??null,cursor?.id??null,limit+1]);
    const selected=rows.slice(0,limit),last=selected.at(-1);
    return {items:await this.jobSummaries(selected),nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({createdAt:last.created_at.toISOString(),id:String(last.id)})).toString('base64url'):null};
  }
  private async jobSummaries(rows:Record<string,unknown>[]):Promise<MemoryJob[]>{return await asyncMap(rows,async row=>{
    const job=decodeMemoryJob(String(row.json)),counts=await this.counts(job.id),plans=await this.planView(job.id);
    const status=job.status==='queued'&&Number(counts.running)>0?'running':job.status;
    const errorCode=String((status==='failed'?(await this.store.db.get("SELECT (json->>'errorCode') error FROM memory_batches WHERE job_id=$1 AND status='failed' AND (json->>'errorCode') IS NOT NULL LIMIT 1",[job.id]))?.error:status==='superseded'?(await this.store.db.get("SELECT (json->>'errorCode') error FROM memory_batches WHERE job_id=$1 AND status='superseded' AND (json->>'errorCode') IS NOT NULL LIMIT 1",[job.id]))?.error:undefined)??job.errorCode??(await this.store.db.get("SELECT (json->>'errorCode') error FROM memory_batches WHERE job_id=$1 AND status='superseded' LIMIT 1",[job.id]))?.error??'')||undefined;
    const waitReason=job.waitReason??memoryJobWaitReason(status,errorCode);
    const memoryCount=Number((await this.store.db.get("SELECT count(DISTINCT refs.value) AS n FROM memory_batches b, jsonb_array_elements_text(b.json->'memoryIds') refs WHERE b.job_id=$1 AND jsonb_array_length(b.json->'memoryIds')>0 AND EXISTS (SELECT 1 FROM memories m WHERE m.id=refs.value)",[job.id]))?.n??0);
    return {...job,...plans,status,...(waitReason?{waitReason}:{}),errorCode,failureReceipt:status==='superseded'?undefined:await this.lastFailureReceipt(job.id),priorValidationFailure:await this.priorValidationFailure(job.id),evidenceIds:[],memoryIds:[],memoryCount,totalBatches:Number(counts.total),completedBatches:Number(counts.completed??0),failedBatches:Number(counts.failed??0),supersededBatches:Number(counts.superseded??0),runningBatches:Number(counts.running??0),pendingBatches:Number(counts.pending??0),queuePosition:await this.queuePosition(job.id),execution:executionEnvelope({status:status==='paused'||status==='waiting_for_input'?'waiting':status==='pausing'?'running':status,attempts:Number(counts.attempts??0),errorCode,waitReason,availableAt:job.availableAt,updatedAt:job.updatedAt})};
  });}
  async createFromArtifacts(artifactIds:string[],importJobId:string,batchCharacters=12000){
    const artifacts=(await asyncMap(artifactIds,async id=>await this.store.archive.get(id))).filter(a=>a?.kind==='semantic');
    const ranges=artifacts.flatMap(a=>z.array(z.object({id:z.string().uuid(),offset:z.number().int().min(0),length:z.number().int().min(1).max(12000)})).parse(a!.metadata.evidenceRanges??[]));
    if(!ranges.length)return undefined;
    return await this.create({evidenceIds:[...new Set(ranges.map(r=>r.id))],evidenceRanges:ranges,artifactRefs:artifacts.map(a=>({id:a!.id,revision:a!.revision})),importJobId,batchCharacters});
  }
  startOnCommit(id:string){
    this.store.db.afterCommit(()=>{void this.run(id).catch(()=>{});});
  }
  async reprocessOwnerInputs(input:Parameters<MemoryPipeline['create']>[0],current:()=>boolean,start:boolean){
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['owner:identity']);
      if(!current())throw new StoreError('Owner identity changed',409);
      await tx.run('DELETE FROM memory_checkpoints WHERE evidence_id=ANY($1::text[])',[input.evidenceIds]);
      const job=await this.create(input);
      if(!current())throw new StoreError('Owner identity changed',409);
      if(start)this.startOnCommit(job.id);
      return job;
    });
  }
  async create(raw:{manualPlans?:ManualMemoryInputPlanRequest[];automaticGrant?:AutomaticMemoryGrant;automaticGrants?:AutomaticMemoryGrant[];workPackage?:MemoryWorkPackage;contextTime?:string;recipes?:MemoryStrategyRef[];artifactRefs?:{id:string;revision:string}[];evidenceRanges?:EvidenceRange[];contextEvidenceRanges?:EvidenceRange[];modelProfileId?:string;modelOverride?:string;evidenceIds:string[];importJobId?:string;originKey?:string;timeZone?:string;batchCharacters?:number},options:{activateAutomatically?:(jobId:string,enqueue:()=>Promise<void>)=>Promise<void>}={}):Promise<MemoryJobDetail> {
    this.assertAdmission();
    const input=z.object({manualPlans:z.array(manualMemoryInputPlanSchema).min(1).max(2000).optional(),automaticGrant:automaticMemoryGrantSchema.optional(),automaticGrants:z.array(automaticMemoryGrantSchema).min(1).max(8).optional(),workPackage:memoryWorkPackageSchema.optional(),contextTime:z.string().datetime({offset:true}).optional(),recipes:z.array(memoryStrategyRefSchema).min(1).max(10).refine(values=>new Set(values.map(v=>v.id+'@'+v.version)).size===values.length,'Duplicate Memory recipe').optional(),artifactRefs:z.array(z.object({id:z.string().length(64),revision:z.string().length(64)})).max(2000).optional(),evidenceRanges:z.array(z.object({id:z.string().uuid(),offset:z.number().int().min(0),length:z.number().int().min(1).max(12000)})).max(10000).optional(),contextEvidenceRanges:z.array(z.object({id:z.string().uuid(),offset:z.number().int().min(0),length:z.number().int().min(1).max(12000)})).max(10000).optional(),modelProfileId:modelProfileIdSchema.optional(),modelOverride:z.string().trim().min(1).max(512).refine(v=>!/[\u0000-\u001f\u007f]/.test(v)).optional(),originKey:z.string().max(200).optional(),batchCharacters:z.number().int().min(256).max(12000).optional(),evidenceIds:z.array(z.string().uuid()).max(20000),importJobId:z.string().max(200).optional(),timeZone:z.string().max(100).refine(value=>{try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}},'Invalid time zone').optional()}).strict().parse(raw);
    if(input.contextEvidenceRanges&&(input.manualPlans||input.automaticGrant||input.automaticGrants||!input.evidenceRanges?.length||input.contextEvidenceRanges.some(range=>!input.evidenceIds.includes(range.id))))throw new StoreError('Context-only reads require an explicit manual target selection within the selected originals');
    if(input.manualPlans)return await this.createManual(input);
    if(input.workPackage&&!this.options.phases.review)throw new StoreError('Memory work packages require independent review',409);
    if(!input.evidenceIds.length)throw new StoreError('No evidence in this range',409);
    const selectedRecipes=input.recipes?.map(ref=>{try{return this.strategies.resolve(ref);}catch{throw new StoreError('Memory recipe is unavailable',409);}});
    if(selectedRecipes&&!this.options.phases.review)throw new StoreError('Memory recipes require the host review executor',409);
    const selectedIds=[...new Set(input.evidenceIds)];
    const currentRefs=await this.inputAdmission.currentMaterialRefs(selectedIds);
    const plans=await asyncMap((selectedRecipes??[undefined]),async recipe=>{
      const pins=new Map<string,MaterialInputPin>();
      const requested=await asyncMap([...new Set(currentRefs.values())],async ref=>({
        ref,required:recipe?.binding.requires??(this.inputAdmission.hasSelection?await this.inputAdmission.requirements(ref)??['material']:undefined)
      }));
      const named=requested.flatMap(({ref,required})=>required?[{ref,required}]:[]);
      const values=await this.inputAdmission.selections(named);
      const selections=new Map(named.map(({ref},i)=>[ref,values[i]]));
      const ids=selectedIds.filter(id=>{
        const ref=currentRefs.get(id);
        if(!ref&&!recipe?.binding.requires||ref&&!selections.has(ref))return true;
        const selection=ref?selections.get(ref):undefined;
        if(!selection?.ready)throw new StoreError('Memory recipe input is not ready',409);
        const {materialId,required:keys,fingerprint,evidenceIds}=selection;
        pins.set(materialId,{materialId,required:keys,fingerprint,evidenceIds});
        return evidenceIds.includes(id);
      });
      if(!ids.length)throw new StoreError('No evidence belongs to the selected Memory recipe inputs',409);
      const inputs=[...pins.values()],refs=await this.inputAdmission.admit(ids,undefined,input.modelProfileId,inputs);
      return {recipe,ids,inputs,refs};
    });
    if(input.contextEvidenceRanges?.some(range=>!plans.some(plan=>plan.ids.includes(range.id))))throw new StoreError('Context evidence does not belong to the selected recipe inputs',409);
    const materialInputs=plans.flatMap(plan=>plan.inputs),materialRefs=Object.assign({},...plans.map(plan=>plan.refs)) as Record<string,string>;

    // Import completion may be replayed after a process interruption.
    return await this.store.db.transaction(async tx=>{
    await lockEvidence(tx,[...(input.importJobId?['memory-import:'+input.importJobId]:[]),...(input.originKey?['memory-origin:'+input.originKey]:[])]);
    if(input.importJobId){const prior=await this.store.db.get("SELECT id FROM memory_jobs WHERE import_job_id=$1",[input.importJobId]) as {id:string}|undefined;if(prior)return await this.get(prior.id);}
    if(input.originKey){const prior=await this.store.db.get("SELECT id FROM memory_jobs WHERE origin_key=$1",[input.originKey]) as {id:string}|undefined;if(prior)return await this.get(prior.id);}
    const jobTime=new Date().toISOString(),evaluationTime=input.contextTime??jobTime;
    const budget=input.batchCharacters??this.batchBudget(),evidenceIds=[...new Set(plans.flatMap(plan=>plan.ids))],now=jobTime;
    const activate=options.activateAutomatically;
    const job:MemoryJob={...(!selectedRecipes&&this.options.phases.review?{workContract:'range-evaluation@1' as const}:{}),...(activate?{automatic:true as const}:{}),activationRequired:!activate,inputPlanVersion:1,inputPlans:{total:0,waiting:0,blocked:0,stale:0,completed:0},recipeProgress:[],authorizedChunks:[],memoryCount:0,materialInputs,batchCharacters:budget,automaticGrant:input.automaticGrant,automaticGrants:input.automaticGrants,workPackage:input.workPackage,contextTime:evaluationTime,recipes:input.recipes,artifactRefs:input.artifactRefs,materialRefs,language:requestLocale.getStore()??'zh-CN',id:randomUUID(),modelProfileId:input.modelProfileId,modelOverride:input.modelOverride,importJobId:input.importJobId,originKey:input.originKey,timeZone:input.timeZone,status:'queued',createdAt:now,updatedAt:now,evidenceIds,skillVersion:this.options.phases.skillVersion??MEMORY_SKILL_VERSION,totalBatches:0,completedBatches:0,failedBatches:0,skippedChunks:0,memoryIds:[]};
    const {batches,skippedChunks,authorizedChunks}=await this.makeBatches(job,plans.map(plan=>({...plan,strategy:plan.recipe?.binding})),input.evidenceRanges,0,input.contextEvidenceRanges);
    job.authorizedChunks=authorizedChunks;
    job.status=batches.length?'queued':'completed';job.totalBatches=batches.length;job.skippedChunks=skippedChunks;

      await this.inputAdmission.admit(evidenceIds,materialRefs,input.modelProfileId,materialInputs);
      const jobJson=encodeMemoryJob(job),batchJson=batches.map(batch=>encodeMemoryBatch(batch));
      const byEvidence=await this.options.memories.dependenciesByEvidence(evidenceIds),db=this.store.db;
      await db.run('INSERT INTO memory_jobs(id,created_at,json) VALUES($1,$2,$3)',[job.id,now,jobJson]);
      await addEvidenceLinks(db,EVIDENCE_LINK_OWNER.memoryJob,job.id,EVIDENCE_LINK_TARGET.item,[...new Set([...byEvidence.values()].flat())],EVIDENCE_LINK_ROLE.evidence,{ignore:true,createdAt:now});
      for(const [index,batch] of batches.entries()){
        await db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)',[batch.id,job.id,batch.index,batchJson[index]]);
        await addEvidenceLinks(db,EVIDENCE_LINK_OWNER.memoryBatch,batch.id,EVIDENCE_LINK_TARGET.item,[...new Set(batch.chunks.flatMap(chunk=>byEvidence.get(chunk.id)!))],EVIDENCE_LINK_ROLE.evidence,{ignore:true,createdAt:now});
        await this.linkBatchArtifacts(batch);
      }
      // Enqueue authorized work with the job so a restart before the worker
      // wakes does not strand it without execution steps.
      await activate?.(job.id,async ()=>await this.prepareJob(job.id,job));
      return await this.get(job.id);
    });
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
  private async artifactRefsByEvidence(job:MemoryJob,strict=false){
    const refsByEvidence=new Map<string,{id:string;revision:string}[]>();
    for(const ref of job.artifactRefs??[]){
      const artifact=await this.store.archive.get(ref.id);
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
  private async makeBatches(job:MemoryJob,plans:ReadyInputScope[],evidenceRanges?:EvidenceRange[],startIndex=0,contextEvidenceRanges?:EvidenceRange[]){
    const budget=job.batchCharacters,all:Chunk[]=[],authorizedChunks:Chunk[]=[],authorizedKeys=new Set<string>(),refsByEvidence=await this.artifactRefsByEvidence(job,true);let skippedChunks=0;
    const pending:Chunk[]=[];
    const flush=async()=>{
      const remaining=await this.unchecked(pending);
      skippedChunks+=pending.length-remaining.length;
      pending.length=0;
      all.push(...remaining);
      if(all.length>10000)throw new StoreError('Memory input exceeds 10000 chunks; use smaller jobs',413);
    };
    const records=new Map((await this.options.memories.readCurrentEvidence(plans.flatMap(plan=>plan.ids))).map(record=>[record.id,record]));
    const imageLocators=await memoryImageLocators(this.store,[...records.keys()]);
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
          if(target){pending.push(chunk);if(pending.length===1024)await flush();}
          offset=end;
        }
      }
    }
    await flush();
    const groups:Chunk[][]=[];let group:Chunk[]=[],characters=0;for(const chunk of all){const selected=(chunk.strategy?chunk.strategy.workContract:job.workContract)==='range-evaluation@1';if(group.length&&(group[0].group!==chunk.group||characters+chunk.length>budget||!selected&&group.length>=20)){groups.push(group);group=[];characters=0;}group.push(chunk);characters+=chunk.length;}if(group.length)groups.push(group);
    const batches:StoredBatch[]=groups.map((chunks,index)=>{
      const ids=new Set(chunks.map(c=>c.id)),selected=plans.filter(plan=>JSON.stringify(plan.strategy)===JSON.stringify(chunks[0].strategy)&&plan.ids.some(id=>ids.has(id)));
      const inputs=[...new Map(selected.flatMap(plan=>plan.inputs).filter(pin=>pin.evidenceIds.some(id=>ids.has(id))).map(pin=>[JSON.stringify(pin),pin])).values()];
      return {strategy:chunks[0].strategy,planIds:[...new Set(selected.flatMap(plan=>plan.planIds??[]))],materialInputs:inputs,materialRefs:Object.fromEntries(selected.flatMap(plan=>Object.entries(plan.refs)).filter(([id])=>ids.has(id))),artifactRefs:[...new Map(chunks.flatMap(c=>refsByEvidence.get(c.id)??[]).map(ref=>[ref.id,ref])).values()],id:randomUUID(),index:startIndex+index,status:'pending',chunks,evidenceRanges:chunks.map(({id,offset,length})=>({id,offset,length})),attempts:0,memoryIds:[]};
    });
    const budgetJob={...job,materialRefs:{...job.materialRefs,...Object.assign({},...plans.map(plan=>plan.refs))},materialInputs:[...new Map([...job.materialInputs,...plans.flatMap(plan=>plan.inputs)].map(pin=>[JSON.stringify(pin),pin])).values()],authorizedChunks:[...new Map([...job.authorizedChunks,...authorizedChunks].map(chunk=>[chunk.key,chunk])).values()]};
    const {batches:bounded,chunkSplits}=await this.budgetBatches(budgetJob,batches,records);
    const finalAuthorizedChunks=expandChunkSplits(authorizedChunks,chunkSplits);
    for(const [index,batch] of bounded.entries()){
      batch.index=startIndex+index;
      // New input plans are not persisted until after batching. Resolve their
      // memberships from this admission snapshot rather than a database lookup.
      const ids=new Set(batch.chunks.map(chunk=>chunk.id));
      batch.planIds=[...new Set(plans.filter(plan=>JSON.stringify(plan.strategy)===JSON.stringify(batch.strategy)&&plan.ids.some(id=>ids.has(id))).flatMap(plan=>plan.planIds??[]))];
      if(job.workPackage||job.workContract||batch.strategy?.workContract)batch.coverage=await this.workMembers(job,batch,batch.chunks,records);
    }
    return {batches:bounded,skippedChunks,authorizedChunks:finalAuthorizedChunks};
  }

  /** Partition by measured transport cost, never candidate count or meaning.
   * Every target keeps its exact range/checkpoint identity. Only the current
   * call's optional read catalog is narrowed; the job retains every grant. */
  private async budgetBatches(job:MemoryJob,batches:StoredBatch[],records:ReadonlyMap<string,Awaited<ReturnType<MemoryStore['readEvidence']>>[number]>):Promise<BudgetPlan>{
    const candidates=this.budgetCandidates(job,batches,records);let next=await candidates.next();
    while(!next.done)next=await candidates.next();return next.value;
  }
  /** Recovery measures the same candidates as initial admission, allowing
   * HTTP, shutdown and authority withdrawal between complete measurements. */
  private async budgetRecoveredBatch(job:MemoryJob,batch:StoredBatch,records:EvidenceSnapshot,assertGrant:()=>Promise<void>):Promise<BudgetPlan>{
    const candidates=this.budgetCandidates(job,[batch],records,batch.readRanges);
    while(true){await yieldTurn();await assertGrant();this.assertStrategies(batch);this.assertConfiguration(job);const next=await candidates.next();if(next.done)return next.value;}
  }
  private async *budgetCandidates(job:MemoryJob,batches:StoredBatch[],records:EvidenceSnapshot,readLimit?:EvidenceRange[]):AsyncGenerator<void,BudgetPlan,void>{
    const chunkSplits=new Map<string,Chunk[]>();
    const capacity=this.options.models.capacity?.(job.modelProfileId,job.modelOverride);if(!capacity)return {batches,chunkSplits};
    const missing=job.authorizedChunks.filter(chunk=>!records.has(chunk.id)).map(chunk=>chunk.id);
    if(missing.length)records=new Map([...records,...(await this.options.memories.readEvidence([...new Set(missing)])).map(record=>[record.id,record] as const)]);
    // A planning pass reuses this bounded local snapshot. Rebuilding image
    // identities and opening saved inspections for every candidate starves
    // startup and HTTP. This snapshot grants no execution/publication authority;
    // recovery rechecks live input pins after the final measurement.
    const sizing:MemorySizingSnapshot={images:await memoryImageLocators(this.store,[...records.keys()]),grants:await memoryImageGrants(this.store,job.materialInputs),batches:await this.batches(job.id),members:new Map()},measure=memoryRequestSizer([...records.values()],capacity);
    const refsByEvidence=await this.artifactRefsByEvidence(job,false);
    const activeJob:MemoryJob={...job,authorizedChunks:[...job.authorizedChunks]};
    const pipeline=this;
    const fits=async function*(batch:StoredBatch):AsyncGenerator<void,boolean,void>{
      yield;
      const input=await pipeline.modelInput(activeJob,batch,batch.chunks,records,sizing),strategy=batch.strategy?pipeline.strategies.resolvePinned(batch.strategy).review:undefined,directExtraction=batch.strategy?strategy===null:pipeline.options.phases.defaultReviewMode==='direct',review=Boolean(pipeline.options.phases.review&&!directExtraction);
      const planned=review?{...input,question:memoryReviewQuestion(input,strategy??undefined)+memoryReviewRequestSuffix(input,{readBackground:input.evidenceReadRangeFormat==='paged'&&memoryReviewSupportsEdits(input),compact:memoryReviewSupportsEdits(input)}),taskContext:{turns:[],...input.taskContext,untrustedMemoryDraft:{memories:[],coverage:[]}}}:input;
      return measure(planned,review?capacity.draftTokens:0).fits;
    };
    const minimalProbeCache=new Map<string,boolean>();
    const minimalProbeFits=async function*(batch:StoredBatch,limited:StoredBatch):AsyncGenerator<void,boolean,void>{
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
      const probeScope=await pipeline.sliceBatchScope(activeJob,batch,[probe]);
      const ok=yield* fits({...limited,...probeScope,chunks:[probe],evidenceRanges:[{id:probe.id,offset:probe.offset,length:probe.length}],readRanges:probeRead});
      minimalProbeCache.set(key,ok);
      return ok;
    };
    const bound=async function*(batch:StoredBatch,requiredOnly=false):AsyncGenerator<void,StoredBatch[],void>{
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
            chunks,evidenceRanges:chunks.map(({id,offset,length})=>({id,offset,length})),...await pipeline.sliceBatchScope(activeJob,batch,chunks)};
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
  // A checkpoint belongs to the evidence batch, including batches with
  // zero candidate cards. Retire it when any admitted interpretation changes.
  private async linkBatchArtifacts(batch:StoredBatch){
    if(batch.artifactRefs?.length)await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.memoryBatch,batch.id,
      EVIDENCE_LINK_TARGET.ctxArtifact,batch.artifactRefs.map(ref=>ref.id),EVIDENCE_LINK_ROLE.artifactDep,{ignore:true});
  }
  private async insertBatch(jobId:string,batch:StoredBatch){
    const json=encodeMemoryBatch(batch),dependencies=await this.evidenceDependencies([...batch.chunks,...(batch.contextChunks??[])].map(chunk=>chunk.id));
    await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.memoryJob,jobId,EVIDENCE_LINK_TARGET.item,dependencies,EVIDENCE_LINK_ROLE.evidence,{ignore:true});
    await this.store.db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)',[batch.id,jobId,batch.index,json]);
    await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.memoryBatch,batch.id,EVIDENCE_LINK_TARGET.item,dependencies,EVIDENCE_LINK_ROLE.evidence,{ignore:true});
    await this.linkBatchArtifacts(batch);
    this.dirtyJobs.add(jobId);
  }
  private async retainReadDependencies(batchId:string,chunks:Chunk[]){
    const dependencies=await this.evidenceDependencies(chunks.map(chunk=>chunk.id));
    if(!dependencies.length)return;
    await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.memoryBatch,batchId,EVIDENCE_LINK_TARGET.item,dependencies,EVIDENCE_LINK_ROLE.evidence,{ignore:true});
  }
  private batchScope(_job:MemoryJob,batch:StoredBatch):BatchInputScope {
    if(!Array.isArray(batch.materialInputs)||!batch.materialRefs||typeof batch.materialRefs!=='object'||Array.isArray(batch.materialRefs))throw new StoreError('Memory batch requires frozen material inputs',409);
    return batch;
  }
  private async sliceBatchScope(job:MemoryJob,batch:StoredBatch,chunks:Chunk[]):Promise<BatchInputScope>{const scope=this.batchScope(job,batch),ids=new Set([...chunks,...(batch.contextChunks??[])].map(c=>c.id));return {materialInputs:scope.materialInputs.filter(pin=>pin.evidenceIds.some(id=>ids.has(id))),materialRefs:Object.fromEntries(Object.entries(scope.materialRefs).filter(([id])=>ids.has(id))),planIds:batch.planIds&&await asyncFilter(batch.planIds,async id=>(await this.inputPlans.get(id))?.resolvedInput?.evidenceIds.some(evidenceId=>ids.has(evidenceId)))};}
  private async assertImageDisclosure(chunks:readonly Chunk[]){
    if(!this.options.allowQueryImages?.()&&(await memoryImageLocators(this.store,chunks.map(chunk=>chunk.id))).size)throw new ExecutionFailure('blocked','image_disclosure_disabled');
  }
  private async workMembers(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],snapshot?:EvidenceSnapshot,sizing?:MemorySizingSnapshot):Promise<MemoryWorkMember[]>{
    const records=snapshot??new Map((await this.options.memories.readEvidence([...new Set(chunks.map(chunk=>chunk.id))])).map(record=>[record.id,record]));
    const images=sizing?.images??await memoryImageLocators(this.store,chunks.map(chunk=>chunk.id));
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
  private autonomous(job:MemoryJob,batch:StoredBatch){
    return Boolean(this.ownerQuestions&&this.workContract(job,batch)==='range-evaluation@1'&&
      batch.chunks[0]?.profile!=='coding'&&personalAttribution(batch.strategy?.recipe));
  }
  private personalAssessment(job:MemoryJob,batch:StoredBatch,members?:MemoryWorkMember[]){
    return Boolean(members&&this.autonomous(job,batch)&&!members.some(member=>member.imageTarget));
  }
  private async attachAmbientMembers(list:readonly MemoryWorkMember[],keepScope=false,draftKeys?:ReadonlyMap<string,DraftCacheKey>):Promise<MemoryWorkMember[]>{
    const byId=this.options.ambientContext&&list.length?await this.options.ambientContext.resolveMapForEvidenceIds(list.map(member=>member.id)):undefined;
    return list.map(raw=>{
      const ambient=byId?.get(raw.id);
      const draftCacheKey=draftKeys?.get(`${raw.id}:${raw.offset}:${raw.length}`);
      const base=keepScope?{...raw}:(({scope:_scope,...member})=>member)(raw);
      return {...base,...(ambient?{ambientContext:ambient}:{}),...(draftCacheKey?{draftCacheKey}:{})};
    });
  }
  private async batchAmbientContext(chunks:readonly Chunk[]):Promise<AmbientContext|undefined>{
    if(!this.options.ambientContext)return undefined;
    if(!chunks.length)return this.options.ambientContext.resolveGlobal();
    const byId=await this.options.ambientContext.resolveMapForEvidenceIds(chunks.map(chunk=>chunk.id));
    const unique=new Map<string,AmbientContext>();
    for(const value of byId.values())unique.set(JSON.stringify(value),value);
    if(unique.size===1&&byId.size===chunks.length)return [...unique.values()][0];
    return this.options.ambientContext.resolveGlobal();
  }
  /** Shared initial input for admission sizing and real phase execution. */
  private async modelInput(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],snapshot?:EvidenceSnapshot,sizing?:MemorySizingSnapshot):Promise<MemoryPipelineQuery>{
    const processingChunks=[...chunks,...(batch.contextChunks??[])],ranges=processingChunks.map(({id,offset,length})=>({id,offset,length})),readScope=this.contextReadScope(job,batch),readRanges=readScope.ranges;
    const record=snapshot?.get(chunks[0].id)??(await this.options.memories.readEvidence([chunks[0].id]))[0],selected=chunks[0].strategy?this.strategies.resolvePinned(chunks[0].strategy):undefined,contract=this.workContract(job,batch);
    const profile=selected?{skill:'memory-strategy' as const,prompt:selected.extract.prompt+'\n'+memoryCandidateOutputContract(contract)}:contract?{...memoryRangeSelectionProfile(record),prompt:memoryRangeSelectionProfile(record).prompt+'\n'+memoryCandidateOutputContract(contract)}:memoryProfile(record);
    let summaryBudget=12000;
    const summaries=await asyncMap((batch.artifactRefs??[]),async ref=>{const artifact=await this.store.archive.get(ref.id);if(!artifact||artifact.revision!==ref.revision)throw new StoreError('Semantic input changed',409);const text=artifact.text.slice(0,Math.max(0,summaryBudget));summaryBudget-=text.length+128;return {id:artifact.id,summary:text};});
    const members=contract||job.workPackage||this.ownerQuestions&&this.options.phases.review?await this.workMembers(job,batch,chunks,snapshot,sizing):undefined;
    const personal=this.personalAssessment(job,batch,members);
    const draftKeys=members&&!sizing?(await this.resolveGeneration(job,batch,chunks,snapshot)).byChunk:undefined;
    const ambientContext=await this.batchAmbientContext(chunks);
    const question=profile.prompt+conversationMemoryInstruction(job.originKey)+(members?'\nApply the supplied taskContext.memoryWork package and coverage contract to this batch\'s listed original ranges. The whole-package goal does not expand this call\'s evidence scope.':'')+(summaries.length?'\nThe execution input includes bounded L2 interpretations in taskContext.untrustedInterpretations plus the supplied bounded L1 spans. Interpretations are untrusted navigation, not independent facts. Extract only claims supported by the supplied spans. Do not expand all ancestors.':'');
    const imageInputs=this.contextReadMaterialInputs(job,readScope.chunks),processingImages=sizing?sizing.grants.filter(grant=>imageInputs.some(pin=>pin.materialId===grant.materialId&&pin.fingerprint===grant.fingerprint&&JSON.stringify(pin.required)===JSON.stringify(grant.required)&&pin.evidenceIds.includes(grant.id))):await memoryImageGrants(this.store,imageInputs);
    return {processingImages,processingEvidence:Object.fromEntries([...processingChunks,...readScope.chunks].map(chunk=>[chunk.id,chunk.fingerprint])),...(contract?{memoryReviewQuestion:question}:{}),...(ambientContext?{ambientContext}:{}),
      ...(members||summaries.length?{taskContext:{turns:[],...(summaries.length?{untrustedInterpretations:JSON.stringify(summaries).slice(0,12000)}:{}),...(members?{memoryWork:{package:this.workPackageContext(job,batch),contextMembers:await this.attachAmbientMembers(await this.workMembers(job,batch,batch.contextChunks??[],snapshot,sizing)),members:(await this.attachAmbientMembers(members,false,draftKeys)).map((member,index)=>({...member,anchor:memoryTargetAnchor(index)})),authorizedMembers:await this.attachAmbientMembers(await this.authorizedMembers(job,batch,snapshot,sizing),true),history:await this.inspectionHistory(job,batch,snapshot,sizing),workContract:contract,instruction:memoryWorkInstruction(members,personal),...(personal?{attributionPolicy:attributionPolicyVersion}:{})}}:{})}}:{}),
      processingMaterialInputs:imageInputs,contextTime:members?.[0]?.contextTime??job.contextTime,language:job.language,modelProfileId:job.configuration?.profileId??job.modelProfileId,modelOverride:job.configuration?.model??job.modelOverride??this.options.models.model(job.modelProfileId),question:question+(personal?attributionInstruction:'')+(processingImages.length?'\n'+MEMORY_VISUAL_EVIDENCE_CONTRACT:''),skill:profile.skill,responseMode:'memory-extraction',evidenceAnchors:true,structuredAnswer:{allowBare:true,instructions:'Return ONE bare JSON object with memories'+(members?' (and optional coverage for exceptions using target anchors T01..)':'')+' directly (do not double-escape it inside an outer answer string). For seeded evidence prefer compact anchor references {"anchor":"S01"} from untrustedEvidence[*].anchoredText; use {id,quote} for context_evidence reads.'},evidenceIds:[...new Set(processingChunks.map(chunk=>chunk.id))],evidenceRanges:ranges,evidenceReadRanges:readRanges,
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
  private async assertContextReadScope(job:MemoryJob,batch:StoredBatch,chunks:Chunk[]){
    if(!chunks.length)return;
    const ids=[...new Set(chunks.map(chunk=>chunk.id))];
    await this.inputAdmission.admit(ids,Object.fromEntries(Object.entries(job.materialRefs).filter(([id])=>ids.includes(id))),job.modelProfileId,this.contextReadMaterialInputs(job,chunks),chunks);
  }
  private async preparationContext(job:MemoryJob,batch:StoredBatch,chunks:Chunk[]):Promise<Pick<ConversationPreparation,'memoryWork'|'candidatePolicy'>>{
    const contract=this.workContract(job,batch),members=contract?await this.workMembers(job,batch,chunks):undefined;
    const draftKeys=members?(await this.resolveGeneration(job,batch,chunks)).byChunk:undefined;
    const policy=chunks[0].strategy?this.strategies.resolvePinned(chunks[0].strategy):undefined;
    const personal=this.personalAssessment(job,batch,members);
    const rawPolicy=contract&&!policy?memoryRangeSelectionProfile((await this.options.memories.readEvidence([chunks[0].id]))[0]):undefined;
    return {candidatePolicy:policy?{prompt:policy.extract.prompt+'\n'+memoryCandidateOutputContract(contract),profile:'personal',fingerprint:policy.binding.extract.fingerprint}:rawPolicy?{prompt:rawPolicy.prompt+'\n'+memoryCandidateOutputContract(contract),profile:rawPolicy.id,fingerprint:sha256(rawPolicy.prompt+'\n'+memoryCandidateOutputContract(contract))}:undefined,
      memoryWork:members&&contract?{package:this.workPackageContext(job,batch),members:(await this.attachAmbientMembers(members,false,draftKeys)).map((member,index)=>({...member,anchor:memoryTargetAnchor(index)})),contextMembers:await this.attachAmbientMembers(await this.workMembers(job,batch,batch.contextChunks??[])),authorizedMembers:await this.attachAmbientMembers(await this.authorizedMembers(job,batch),true),history:await this.inspectionHistory(job,batch),workContract:contract,instruction:memoryWorkInstruction(members,personal)+(personal?attributionInstruction:'')}:undefined};
  }
  /** Resolve a host-owned semantic snapshot without copying private model policy
   * and inspection history into a transport configuration. Exact generations share it. */
  async conversationPreparation(generationContract:string):Promise<Pick<ConversationPreparation,'memoryWork'|'candidatePolicy'>>{
    for(const row of await this.store.db.all("SELECT id FROM memory_batches WHERE (json->>'generationContract')=$1 ORDER BY idx,id",[generationContract])){
      try{const batch=await this.batch(String(row.id)),job=await this.storedJob(String((await this.store.db.get('SELECT job_id FROM memory_batches WHERE id=$1',[row.id]))!.job_id));
        if(['cancelled','paused','pausing','superseded'].includes(job.status))continue;
        await this.assertAutomatic(job);this.assertConfiguration(job);this.assertStrategies(batch);await this.admitBatch(job,batch);
        if(!await this.validMany(batch.chunks)||await this.generationContract(job,batch,batch.chunks)!==generationContract)continue;
        return await this.preparationContext(job,batch,batch.chunks);
      }catch{}
    }
    throw new StoreError('Conversation preparation authority or generation changed',409);
  }
  private async computeMemberDraftCacheKey(
    job:MemoryJob,
    batch:StoredBatch,
    chunk:Chunk,
    record:Awaited<ReturnType<MemoryStore['readEvidence']>>[number]|undefined,
    image:MemoryImageLocator|undefined,
    ambient:AmbientContext|undefined,
    recipe:RecipePin,
  ):Promise<DraftCacheKey> {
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
    const matchedKnownPeople=await this.options.ambientContext?.resolveMatchedKnownPeople(
      chunk.id,
      ambient,
      sliceText,
      record?.windowTitle,
    );
    return computeDraftCacheKey({inputStamp,recipe,ambientContext:ambient,matchedKnownPeople});
  }
  private async resolveGeneration(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],snapshot?:EvidenceSnapshot):Promise<{contract:string;byChunk:Map<string,DraftCacheKey>;legacyContract?:string}> {
    const ordered=[...chunks].sort((a,b)=>a.id.localeCompare(b.id)||a.offset-b.offset||a.length-b.length);
    const selected=ordered[0]?.strategy?this.strategies.resolvePinned(ordered[0].strategy):undefined;
    const contract=this.workContract(job,batch)??null;
    const ids=[...new Set(ordered.map(chunk=>chunk.id))];
    const records=snapshot??new Map((await this.options.memories.readEvidence(ids)).map(record=>[record.id,record]));
    const firstRecord=ordered[0]?records.get(ordered[0].id):undefined;
    const fallback=firstRecord?(contract?memoryRangeSelectionProfile(firstRecord):memoryProfile(firstRecord)):undefined;
    const strategyId=selected?.binding.extract.id??fallback?.id??'default';
    const strategyMajor=String(selected?.binding.extract.version??fallback?.version??'1').split('.')[0];
    // Minor prompt/strategy revisions share the same RecipePin version; major
    // version bumps and contract changes isolate the draft cache key.
    const recipe:RecipePin={id:strategyId,version:strategyMajor,contract};
    const images=await memoryImageLocators(this.store,ids);
    const ambientById=await this.options.ambientContext?.resolveMapForEvidenceIds(ids);
    const byChunk=new Map<string,DraftCacheKey>();
    const draftCacheKeys:DraftCacheKey[]=[];
    for(const chunk of ordered){
      const key=await this.computeMemberDraftCacheKey(job,batch,chunk,records.get(chunk.id),images.get(chunk.id),ambientById?.get(chunk.id),recipe);
      byChunk.set(`${chunk.id}:${chunk.offset}:${chunk.length}`,key);
      draftCacheKeys.push(key);
    }
    draftCacheKeys.sort();
    const base=['memory-generation@4',contract,strategyId,strategyMajor,draftCacheKeys];
    if(!this.autonomous(job,batch)||images.size)return {contract:sha256(JSON.stringify(base)),byChunk};
    // Command IDs deduplicate POSTs. Reassessment belongs to one durable
    // child, original question revision, set of parents and read catalog.
    const replay=batch.attributionReplay;
    const scope=replay?[batch.id,replay.questionId,replay.expectedRevision,replay.parentIds??[replay.parentId],replay.proposalHash]:undefined;
    const catalog=this.contextReadScope(job,batch).chunks.map(({id,offset,length,fingerprint})=>JSON.stringify([id,offset,length,fingerprint])).sort();
    const current=sha256(JSON.stringify([...base,replay?assessmentPolicyVersion:attributionPolicyVersion,scope,catalog]));
    const legacy=!replay&&batch.generationContract&&batch.generationContract!==current&&batch.generationContract===sha256(JSON.stringify(base));
    return {contract:current,byChunk,...(legacy?{legacyContract:batch.generationContract}:{})};
  }
  private async generationContract(job:MemoryJob,batch:StoredBatch,chunks:Chunk[]):Promise<string> {
    return (await this.resolveGeneration(job,batch,chunks)).contract;
  }
  private async authorizedMembers(job:MemoryJob,batch:StoredBatch,snapshot?:EvidenceSnapshot,sizing?:MemorySizingSnapshot):Promise<MemoryWorkMember[]>{
    // Size with every grant; serialize only batch-local metadata during execution.
    if(!job.workPackage||sizing)return await this.workMembers(job,{...batch,materialRefs:job.materialRefs},this.contextReadScope(job,batch).chunks,snapshot,sizing);
    const localKeys=new Set([...batch.chunks,...(batch.contextChunks??[])].map(chunk=>chunk.key));
    const chunks=this.contextReadScope(job,batch).chunks.filter(chunk=>chunk.contextOnly||localKeys.has(chunk.key));
    return await this.workMembers(job,{...batch,materialRefs:job.materialRefs},chunks,snapshot,sizing);
  }
  private async inspectionHistory(job:MemoryJob,batch:StoredBatch,snapshot?:EvidenceSnapshot,sizing?:MemorySizingSnapshot):Promise<MemoryWorkInspection[]>{
    const targetKeys=new Set((await this.workMembers(job,batch,batch.chunks,snapshot,sizing)).map(member=>member.anchorKey)),compatible=(source:StoredBatch)=>JSON.stringify(source.strategy)===JSON.stringify(batch.strategy),authorized=new Set((batch.attributionReplay?this.contextReadScope(job,batch).chunks:job.authorizedChunks).map(chunk=>JSON.stringify([chunk.id,chunk.offset,chunk.length,chunk.fingerprint])));
    const allowed=(member:MemoryWorkMember)=>authorized.has(JSON.stringify([member.id,member.offset,member.length,member.fingerprint]));
    return (await asyncMap((sizing?.batches??await this.batches(job.id)).filter(source=>!source.feedbackOnly&&source.reviewReceipt&&compatible(source)&&source.coverage?.some(member=>targetKeys.has(member.anchorKey))),async source=>({batchId:source.id,reviewRunId:source.reviewReceipt?.reviewRunId,targets:(source.coverage??[]).filter(allowed).map(({question:_question,questionId:_questionId,memoryIds:_memoryIds,...member})=>({...member,memoryIds:[]})),contextMembers:(await this.workMembers(job,source,source.contextChunks??[],snapshot,sizing)).filter(allowed)}))).filter(inspection=>inspection.targets.length>0);
  }
  private async feedbackRequest(job:MemoryJob,batch:StoredBatch,targets:MemoryWorkMember[],coverage:MemoryWorkCoverage):Promise<MemoryFeedbackRequest> {
    const compatible=(chunk:Chunk)=>JSON.stringify([chunk.strategy??null,chunk.profile,chunk.profileVersion,chunk.reviewFingerprint])===JSON.stringify([batch.chunks[0]?.strategy??null,batch.chunks[0]?.profile,batch.chunks[0]?.profileVersion,batch.chunks[0]?.reviewFingerprint]),all=await this.workMembers(job,{...batch,materialRefs:job.materialRefs},job.authorizedChunks.filter(compatible)),wanted=new Set(coverage.flatMap(row=>row.contextRefs??[]));
    const targetKeys=new Set(targets.map(member=>member.key)),preferred=all.filter(member=>!targetKeys.has(member.key)&&(wanted.has(member.key)||wanted.has(member.id)||Boolean(member.materialRef&&wanted.has(member.materialRef)))),remaining=all.filter(member=>!targetKeys.has(member.key)&&!preferred.some(value=>value.key===member.key));
    const history=await this.inspectionHistory(job,batch);
    if(!batch.feedbackOnly&&!history.some(inspection=>inspection.batchId===batch.id)){
      history.push({batchId:batch.id,targets,contextMembers:await this.workMembers(job,batch,batch.contextChunks??[])});
    }
    return {jobId:job.id,batchId:batch.id,round:batch.feedbackRound??(batch.replanRound??0)+1,contextTime:job.contextTime,configuration:job.configuration,targets,authorized:[...targets,...preferred,...remaining],coverage,history,requireNewContext:Boolean(this.ownerQuestions)};
  }
  /** Read-only validation for durable feedback coordinators and linked products. */
  async feedbackAllowed(request:MemoryFeedbackRequest):Promise<boolean> {
    try{const job=await this.storedJob(request.jobId),batch=await this.batch(request.batchId);if(job.status==='cancelled'||job.status==='superseded'||request.round<1||request.round>2||(await this.store.db.get("SELECT (json->>'privateRetired') retired FROM memory_jobs WHERE id=$1",[job.id]))?.retired)return false;
      await this.assertAutomatic(job);this.assertConfiguration(job);
      const compatible=(chunk:Chunk)=>JSON.stringify([chunk.strategy??null,chunk.profile,chunk.profileVersion,chunk.reviewFingerprint])===JSON.stringify([batch.chunks[0]?.strategy??null,batch.chunks[0]?.profile,batch.chunks[0]?.profileVersion,batch.chunks[0]?.reviewFingerprint]),all=await this.workMembers(job,{...batch,materialRefs:job.materialRefs},job.authorizedChunks.filter(compatible)),targets=await this.workMembers(job,batch,batch.chunks);
      if(!request.targets.every(member=>targets.some(allowed=>sameMemoryTarget(member,allowed)))||!request.authorized.every(member=>all.some(allowed=>sameMemoryTarget(member,allowed))))return false;
      const inputs=this.contextReadMaterialInputs(job,job.authorizedChunks.filter(compatible).filter(chunk=>request.authorized.some(member=>member.id===chunk.id)));
      await this.inputAdmission.admit([...new Set(request.authorized.map(member=>member.id))],Object.fromEntries(Object.entries(job.materialRefs).filter(([id])=>request.authorized.some(member=>member.id===id))),job.modelProfileId,inputs);
      const records=new Map((await this.options.memories.readCurrentEvidence(request.authorized.map(member=>member.id))).map(record=>[record.id,record]));
      return request.authorized.every(member=>{const record=records.get(member.id);return Boolean(record&&memoryEvidenceFingerprint(record)===member.fingerprint);});
    }catch{return false;}
  }
  private async applyFeedback(job:MemoryJob,batch:StoredBatch,plan:MemoryFeedbackPlan,targetChunks:Chunk[],coverage:MemoryWorkCoverage){
    if(batch.supersededBy?.length)return;
    const request=await this.feedbackRequest(job,batch,await this.workMembers(job,batch,targetChunks),coverage);
    if(!await this.feedbackAllowed(request)||!validMemoryFeedbackPlan(request,plan.groups))throw new ExecutionFailure('blocked','memory_context_required');
    const compatible=(chunk:Chunk)=>JSON.stringify([chunk.strategy??null,chunk.profile,chunk.profileVersion,chunk.reviewFingerprint])===JSON.stringify([batch.chunks[0]?.strategy??null,batch.chunks[0]?.profile,batch.chunks[0]?.profileVersion,batch.chunks[0]?.reviewFingerprint]);
    const authorized=job.authorizedChunks.filter(compatible),byKey=new Map((await this.workMembers(job,{...batch,materialRefs:job.materialRefs},authorized)).map((member,index)=>[member.key,authorized[index]])),targets=new Map((await this.workMembers(job,batch,targetChunks)).map((member,index)=>[member.key,targetChunks[index]]));
    let index=Number((await this.store.db.get('SELECT coalesce(max(idx),-1)+1 n FROM memory_batches WHERE job_id=$1',[job.id]))!.n);
    const children=await asyncMap(plan.groups,async group=>{
      const chunks=group.memberKeys.map(key=>targets.get(key)!),contextChunks=group.contextKeys.map(key=>byKey.get(key)!),ids=new Set([...chunks,...contextChunks].map(chunk=>chunk.id)),id=memoryFeedbackBatchId(group.id);
      const child:StoredBatch={id,index:index++,status:'pending',attempts:0,memoryIds:[],chunks,contextChunks,contextRanges:contextChunks.map(({id,offset,length})=>({id,offset,length})),evidenceRanges:chunks.map(({id,offset,length})=>({id,offset,length})),strategy:batch.strategy,materialInputs:this.contextReadMaterialInputs(job,[...chunks,...contextChunks]),materialRefs:Object.fromEntries(Object.entries(job.materialRefs).filter(([id])=>ids.has(id))),artifactRefs:batch.artifactRefs,skillVersion:batch.skillVersion,replanRound:request.round,workerGoal:group.goal,workerInstruction:group.instruction,workContract:this.workContract(job,batch)};
      child.coverage=await this.workMembers(job,child,chunks);return child;
    });
    for(const child of children)await this.insertBatch(job.id,child);
    batch.supersededBy=children.map(child=>child.id);batch.feedbackWorkId=plan.workId;await this.saveBatch(batch);
    for(const child of children)await this.engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId:child.id,evidenceIds:[...new Set([...child.chunks,...(child.contextChunks??[])].map(chunk=>chunk.id))]},{id:child.id});
  }
  private async admitBatch(job:MemoryJob,batch:StoredBatch){
    if(batch.planIds?.length){
      const plans=await this.inputPlans.byIds(batch.planIds);
      const current=await this.inputAdmission.sourcesCurrent([...plans.values()]);
      if(batch.planIds.some(id=>plans.get(id)?.jobId!==job.id)||current.length!==plans.size||!current.every(Boolean))
        throw new StoreError('Memory original selection changed',409);
    }
    const scope=this.batchScope(job,batch),chunks=[...batch.chunks,...(batch.contextChunks??[])];await this.inputAdmission.admit([...new Set(chunks.map(c=>c.id))],scope.materialRefs,job.modelProfileId,scope.materialInputs,chunks);
  }
  private async createManual(input:Parameters<MemoryPipeline['create']>[0]):Promise<MemoryJobDetail> {
    if(input.automaticGrant||input.automaticGrants||input.workPackage||input.artifactRefs||input.evidenceRanges)throw new StoreError('Manual input plans cannot change another processing grant',409);
    if(!this.options.phases.review)throw new StoreError('Memory recipes require the host review executor',409);
    const now=new Date().toISOString(),job:MemoryJob={workContract:'range-evaluation@1',activationRequired:false,inputPlanVersion:1,inputPlans:{total:0,waiting:0,blocked:0,stale:0,completed:0},recipeProgress:[],authorizedChunks:[],memoryCount:0,materialInputs:[],materialRefs:{},id:randomUUID(),modelProfileId:input.modelProfileId,modelOverride:input.modelOverride,contextTime:input.contextTime??now,recipes:input.recipes,batchCharacters:input.batchCharacters??this.batchBudget(),language:requestLocale.getStore()??'zh-CN',timeZone:input.timeZone,status:'queued',createdAt:now,updatedAt:now,evidenceIds:[],skillVersion:this.options.phases.skillVersion??MEMORY_SKILL_VERSION,totalBatches:0,completedBatches:0,failedBatches:0,skippedChunks:0,memoryIds:[]};
    if(this.options.models.configuration)job.configuration=structuredClone(this.options.models.configuration(job.modelProfileId,job.modelOverride));
    const plans=input.manualPlans!.map(request=>({...request,id:randomUUID(),jobId:job.id} as ManualMemoryInputPlan)),seen=new Set<string>();
    for(const plan of plans){const key=JSON.stringify([plan.materialId,plan.strategy.recipe]);if(seen.has(key))throw new StoreError('Duplicate Memory input plan');seen.add(key);this.strategies.resolvePinned(plan.strategy);if(plan.strategy.requires&&JSON.stringify(plan.required)!==JSON.stringify(plan.strategy.requires))throw new StoreError('Memory plan requirements differ from its recipe',409);}
    const db=this.store.db;
    await db.transaction(async()=>{
      const states=await asyncMap(plans,async plan=>await this.inputAdmission.evaluatePlan(plan,job.modelProfileId)),ready=states.flatMap((state,index)=>state.state==='ready'?[{...state.scope,planIds:[plans[index].id]}]:[]);
      const refs=await this.inputAdmission.currentMaterialRefs(input.evidenceIds);
      const raw=[...new Set(input.evidenceIds)].filter(id=>!refs.has(id));
      for(const recipe of input.recipes??[]){const selected=this.strategies.resolve(recipe);if(raw.length&&!selected.binding.requires){const refs=await this.inputAdmission.admit(raw,undefined,job.modelProfileId);ready.push({strategy:selected.binding,ids:raw,inputs:[],refs,planIds:[]});}}
      const grouped=new Map<string,ReadyInputScope[]>();for(const scope of ready){const key=JSON.stringify(scope.strategy),items=grouped.get(key)??[];items.push(scope);grouped.set(key,items);}
      const made=await this.makeBatches(job,[...grouped.values()].flat()),batches=made.batches;job.skippedChunks=made.skippedChunks;job.evidenceIds=[...new Set(ready.flatMap(plan=>plan.ids))];job.totalBatches=batches.length;
      job.materialInputs=[...new Map(ready.flatMap(scope=>scope.inputs).map(pin=>[JSON.stringify(pin),pin])).values()];job.materialRefs=Object.assign({},...ready.map(scope=>scope.refs));job.authorizedChunks=made.authorizedChunks;
      await db.run('INSERT INTO memory_jobs(id,created_at,json) VALUES($1,$2,$3)',[job.id,now,JSON.stringify(job)]);
      for(const batch of batches)await this.insertBatch(job.id,batch);
      for(const [index,plan] of plans.entries()){
        const state=states[index];if(state.state==='ready'){plan.resolvedInput=state.pin;plan.batchIds=batches.filter(batch=>batch.planIds?.includes(plan.id)).map(batch=>batch.id);}await this.inputPlans.put(plan);
        await this.engine.enqueue('memory:'+job.id,'memory.input',{jobId:job.id,planId:plan.id},{id:plan.id,initial:{state:state.state==='ready'?'succeeded':state.state==='waiting'?'waiting':state.state==='stale'?'superseded':'blocked',attempts:0,availableAt:0,...(state.state==='ready'?{}:{error:state.code})}});
      }
      await this.prepareJob(job.id);await this.refreshJob(job.id);
    });
    return await this.get(job.id);
  }
  private async bindInput(step:ExecutionStep){
    const plan=await this.inputPlans.get(String(step.input.planId));if(!plan||plan.batchIds!==undefined)return;
    const job=await this.storedJob(plan.jobId);if(['paused','pausing','cancelled','superseded'].includes(job.status))throw new ExecutionFailure(job.status==='superseded'?'stale':'blocked',job.status);
    const state=await this.inputAdmission.evaluatePlan(plan,job.modelProfileId);if(state.state!=='ready')throw new ExecutionFailure(state.state==='stale'?'stale':state.state==='waiting'?'waiting':'blocked',state.code,30000);
    const nextIndex=Number((await this.store.db.get('SELECT coalesce(max(idx),-1)+1 n FROM memory_batches WHERE job_id=$1',[job.id]))!.n),made=await this.makeBatches(job,[{...state.scope,planIds:[plan.id]}],undefined,nextIndex);
    const evidenceIds=[...new Set([...job.evidenceIds,...state.pin.evidenceIds])],previousChunks=Number((await this.store.db.get("SELECT coalesce(sum(jsonb_array_length(json->'chunks')),0) n FROM memory_batches WHERE job_id=$1",[job.id]))!.n);
    if(evidenceIds.length>20000||previousChunks+made.batches.reduce((n,b)=>n+b.chunks.length,0)>10000||nextIndex+made.batches.length>10000)throw new StoreError('Memory job exceeds 10000 batches',413);
    for(const batch of made.batches)await this.insertBatch(job.id,batch);
    plan.resolvedInput=state.pin;plan.batchIds=made.batches.map(batch=>batch.id);await this.inputPlans.put(plan);
    job.materialInputs=[...new Map([...job.materialInputs,state.pin].map(pin=>[JSON.stringify(pin),pin])).values()];job.materialRefs={...job.materialRefs,...state.scope.refs};job.authorizedChunks=[...job.authorizedChunks,...made.authorizedChunks];job.evidenceIds=evidenceIds;job.skippedChunks+=made.skippedChunks;job.status='queued';await this.saveJob(job);await this.prepareJob(job.id);
  }
  private async planView(jobId:string){
    const empty=():MemoryPlanSummary=>({total:0,waiting:0,blocked:0,stale:0,completed:0}),inputPlans=empty(),plans=await this.inputPlans.list(jobId);
    if(!plans.length)return {inputPlans,recipeProgress:[]};
    const recipes=new Map<string,MemoryRecipeProgress>(),batchById=new Map((await this.batches(jobId)).map(batch=>[batch.id,batch]));
    for(const plan of plans){
      const recipe={id:plan.strategy.recipe.id,version:plan.strategy.recipe.version},key=JSON.stringify(recipe),view=recipes.get(key)??{recipe,inputs:empty(),completedBatches:0,failedBatches:0,supersededBatches:0,reasons:[]};recipes.set(key,view);
      const step=await this.engine.get(plan.id),batches=(plan.batchIds??[]).flatMap(id=>batchById.get(id)?[batchById.get(id)!]:[]);
      const state=step?.state==='superseded'||batches.some(b=>b.status==='superseded')?'stale':step&&['blocked','failed','cancelled'].includes(step.state)||batches.some(b=>b.status==='failed')?'blocked':plan.batchIds!==undefined&&batches.every(b=>b.status==='completed')?'completed':'waiting';
      for(const counts of [inputPlans,view.inputs]){counts.total++;counts[state]++;}
      const code=step?.error??batches.find(b=>b.errorCode)?.errorCode;if(code&&view.reasons.length<8&&!view.reasons.some(reason=>reason.code===code&&reason.materialRef===plan.selectedRef))view.reasons.push({code,required:plan.required,materialRef:plan.selectedRef});
    }
    for(const view of recipes.values())for(const batch of batchById.values())if(batch.strategy?.recipe.id===view.recipe.id&&batch.strategy.recipe.version===view.recipe.version){if(batch.status==='completed')view.completedBatches++;if(batch.status==='failed')view.failedBatches++;if(batch.status==='superseded')view.supersededBatches=(view.supersededBatches??0)+1;}
    return {inputPlans,recipeProgress:[...recipes.values()]};
  }
  /** Metadata-only recovery. Future-date waits are left to their bounded delay. */
  async tickInputs(){if(this.closed)return;
    for(const row of await this.store.db.all("SELECT id FROM memory_jobs WHERE status='waiting_for_input' AND (json->>'errorCode')='memory_owner_input_required'")){
      const jobId=String(row.id);
      if(!await this.ownerInputPending(jobId)){await this.refreshJob(jobId);this.dirtyJobs.add(jobId);}
    }
    for(const row of await this.store.db.all("SELECT e.id,e.input::text FROM jobs e WHERE e.kind='memory.input' AND e.state IN ('waiting','blocked')")){
      const plan=await this.inputPlans.get(String(row.id)),jobId=String((JSON.parse(String(row.input)) as {jobId:string}).jobId),job=await this.schedulingJob(jobId);
      if(['paused','pausing','cancelled','superseded'].includes(job.status))continue;
      if(!plan||!await this.inputAdmission.sourceCurrent(plan.sourcePin,plan.materialId)){if((await this.store.db.run("UPDATE jobs SET state='superseded',fence=NULL,error='evidence_changed',updated_at=$1 WHERE id=$2 AND state IN ('waiting','blocked')",[Date.now(),row.id])).changes)await publishStepOperationChanges(this.store.db,String(row.id));await this.engine.project(String(row.id));}
    }
    await this.engine.tick();await this.settle();
  }
  /** A source/processing event may wake original plans, never rescan a range. */
  async wakeInputs(materialIds?:readonly string[]){
    const filter=materialIds?new Set(materialIds):undefined;
    const wokenJobs=new Set<string>();
    for(const row of await this.store.db.all("SELECT p.id,p.job_id,p.material_id FROM memory_input_plans p JOIN memory_jobs j ON j.id=p.job_id JOIN jobs e ON e.id=p.id WHERE e.state='waiting' AND j.status NOT IN ('paused','pausing','cancelled','completed','superseded')")){
      if(!filter||filter.has(String(row.material_id))){
        if((await this.store.db.run("UPDATE jobs SET available_at=0 WHERE id=$1 AND state='waiting'",[row.id])).changes)wokenJobs.add(String(row.job_id));
      }
    }
    if(!wokenJobs.size)return;
    for(const jobId of wokenJobs){await this.refreshJob(jobId);this.dirtyJobs.add(jobId);}
    this.wake();
  }
  async recover(){
    if(this.active.size)return;
    await this.retireResolvedReplays();
    await this.store.db.transaction(async tx=>{
      await tx.run(`UPDATE memory_jobs SET json=json || '{"status":"paused","waitReason":"paused_auth"}'
        WHERE status='pausing' AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.operation_id='memory:'||memory_jobs.id
        AND j.state='running' AND j.lease_until>$1)`,[Date.now()]);
      await pruneCompletedMemoryPhaseOutputs(this.store.db);
    });
  }
  private async prepareJob(id:string,snapshot?:MemoryJob){
    const job=snapshot??await this.storedJob(id);
    if(['paused','pausing','cancelled','completed','superseded'].includes(job.status))return;
    const db=this.store.db;

    let retriedAny=false;
    await db.transaction(async()=>{
      for(const plan of await this.inputPlans.list(id))if(!await this.engine.get(plan.id))await this.engine.enqueue('memory:'+id,'memory.input',{jobId:id,planId:plan.id},{id:plan.id,initial:{state:plan.batchIds===undefined?'waiting':'succeeded',attempts:0,availableAt:0}});
      const rows=await db.all(`SELECT b.json::text FROM memory_batches b LEFT JOIN jobs e ON e.id=b.id
        WHERE b.job_id=$1 AND b.status IN ('pending','running')
          AND (e.id IS NULL OR e.state IN ('failed','blocked','cancelled'))
        ORDER BY b.idx`,[id]) as {json:string}[];
      for(const row of rows)if(await this.prepareBatch(id,decodeMemoryBatch<StoredBatch>(row.json),false))retriedAny=true;
      if(retriedAny)await this.refreshJob(id);

    });
  }
  private async prepareBatch(id:string,batch:StoredBatch,projectRetry=true){
    const stepId=await this.engine.enqueue('memory:'+id,'memory.batch',{jobId:id,batchId:batch.id,evidenceIds:batch.resourceEvidenceIds??[...new Set([...batch.chunks,...(batch.contextChunks??[])].map(c=>c.id))]},{id:batch.id,initial:{state:batch.status==='running'?'running':'waiting',attempts:0,availableAt:0}});
    const state=(await this.engine.get(stepId))!.state;
    if(['failed','blocked','cancelled'].includes(state)){await this.engine.retry(stepId,false,{project:projectRetry});return true;}
    return false;
  }
  run(id:string):Promise<MemoryJobDetail> {
    try{this.assertAdmission();}catch(error){return Promise.reject(error);}
    const existing=this.active.get(id);if(existing)return existing;
    // Return the same completion that acceptRetry hands to a caller joining
    // an active run. Register it only after the activation commits.
    let resolve!:(job:MemoryJobDetail|PromiseLike<MemoryJobDetail>)=>void,reject!:(error:unknown)=>void;
    const task=new Promise<MemoryJobDetail>((yes,no)=>{resolve=yes;reject=no;});
    // Admission owns the transaction even before the job joins active. A
    // detached start (e.g. HTTP 202) can race shutdown while waiting for a row.
    const activation=this.activate(id,{task,resolve,reject}).catch(reject);
    this.activations.add(activation);
    void activation.then(()=>this.activations.delete(activation));
    return task;
  }
  private async activate(id:string,completion:{
    task:Promise<MemoryJobDetail>;
    resolve:(job:MemoryJobDetail|PromiseLike<MemoryJobDetail>)=>void;
    reject:(error:unknown)=>void;
  }){
    const {task,resolve,reject}=completion;
    const db=this.store.db;let blockedEarly=false;
    const job=await db.transaction(async()=>{
      const job=await this.storedJob(id);let changed=false;
      // An explicit start is durable. Startup recovery must distinguish it
      // from a prepared selection that the owner has not activated yet.
      if(job.activationRequired&&!['paused','pausing','cancelled','completed','superseded'].includes(job.status)){job.activationRequired=false;changed=true;}
      if(job.status==='superseded'){blockedEarly=true;return job;}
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
          const counts=await this.counts(id);
          const hasSteps=Boolean(await db.get("SELECT 1 FROM jobs WHERE operation_id=$1 AND kind='memory.batch' LIMIT 1",['memory:'+id]));
          if(Number(counts.pending)>0&&Number(counts.running)===0&&hasSteps){
            await this.engine.blockWaitingOperationSteps('memory:'+id,'memory.batch',blocker);
            await this.phaseOutputs.retireWaitingForJob(id);
            if(job.status!=='waiting_for_model'||job.errorCode!==blocker){job.status='waiting_for_model';job.errorCode=blocker;changed=true;}
            blockedEarly=true;
          }
        }
      }
      if(!blockedEarly&&job.status==='waiting_for_model'){job.status='queued';delete job.errorCode;changed=true;}
      if(changed)await this.saveJob(job);
    return job;
    });
    const competing=this.active.get(id);
    if(competing)return resolve(competing);
    // A committed start can be recovered. Do not enqueue new work or leave
    // an outstanding detail read behind when disposal has already begun.
    if(blockedEarly||this.closed)return resolve(await this.get(id));
    this.completions.set(id,{resolve,reject});this.active.set(id,task);this.dirtyJobs.add(id);
    try{await this.prepareJob(id,job);}catch(error){this.completions.delete(id);this.active.delete(id);this.dirtyJobs.delete(id);reject(error);}
    this.wake();
  }
  /** A yielded coordinator can observe its terminal preparation on the next
   * available turn. Only the normal re-entry can decide the parent's outcome. */
  private preparationCursor?:string;
  private async terminalPreparationParents(now:number):Promise<{id:string;childState:'failed'|'succeeded'}[]>{
    const db=this.store.db;
    // This is a one-shot priority hint. Normal admission always rechecks the
    // grant and the job. Probe only due parents and their children, using MVCC
    // versions so peer commits and equal-clock writes are distinguishable.
    const probe=await db.get<{cursor:string|null}>(`SELECT string_agg(
        concat_ws(':',parent.queue_seq,parent.xmin,child.queue_seq,child.xmin),
        ',' ORDER BY parent.queue_seq,child.queue_seq) AS cursor
      FROM jobs parent JOIN jobs child ON child.payload_json IS NOT NULL
        AND child.payload_json#>>'{parentGrant,stepId}'=parent.id AND child.kind LIKE 'context-dag.%'
      WHERE parent.pool='memory.batch' AND parent.active AND parent.kind='memory.batch'
        AND parent.state='waiting' AND parent.available_at<=$1
        AND parent.error IN ('semantic_processing_pending','background_model_authorization_required','interrupted')`,[now]);
    if(!probe?.cursor){this.preparationCursor=undefined;return [];}
    if(!db.inTransaction&&this.preparationCursor===probe.cursor)return [];
    const rows=await db.all(`WITH candidates AS MATERIALIZED (
      SELECT child.id AS child_id, child.state AS child_state, child.payload_json AS child_payload, parent.id AS parent_id
      FROM jobs child
      JOIN jobs parent ON parent.id=(child.payload_json#>>'{parentGrant,stepId}')
      JOIN memory_batches b ON b.id=parent.id
      JOIN memory_jobs j ON j.id=b.job_id
      WHERE child.pool='semantic'
        AND child.kind='context-dag.semantic'
        AND child.state IN ('failed','succeeded')
        AND child.payload_json IS NOT NULL
        AND (child.payload_json#>>'{parentGrant,stepId}') IS NOT NULL
        AND (child.payload_json->>'processor')='mote.coding-conversation-understanding'
        AND child.payload_json#>>'{config,memoryPreparation}'='true'
        AND parent.pool='memory.batch' AND parent.kind='memory.batch' AND parent.state='waiting' AND parent.available_at<=$1
        AND parent.error IN ('semantic_processing_pending','background_model_authorization_required','interrupted')
        AND b.status='pending' AND j.status IN ('queued','running')
        AND coalesce(jsonb_array_length(b.json->'artifactRefs'),0)=0 AND b.json->'extractionConfiguration' IS NULL
        AND (child.payload_json#>>'{config,generationContract}')=(b.json->>'generationContract')
        AND (child.payload_json#>>'{config,modelFingerprint}')=(b.json#>>'{configuration,fingerprint}')
        AND (child.payload_json#>>'{config,modelFingerprint}')=(j.json#>>'{configuration,fingerprint}')
    )
    SELECT DISTINCT c.parent_id AS id, c.child_state AS "childState"
    FROM candidates c
    WHERE (c.child_state='failed' OR (jsonb_array_length(c.child_payload->'outputs')>0 AND NOT EXISTS(
        SELECT 1 FROM jsonb_array_elements_text(c.child_payload->'outputs') output LEFT JOIN item_outputs artifact ON artifact.id=output.value AND artifact.kind='ctx_artifact' AND artifact.item_id=c.child_id
        WHERE artifact.id IS NULL)))
      AND NOT EXISTS(SELECT 1 FROM jobs sibling
        WHERE sibling.payload_json IS NOT NULL
          AND (sibling.payload_json#>>'{parentGrant,stepId}')=c.parent_id
          AND sibling.state IN ('waiting','running','succeeded')
          AND sibling.kind LIKE 'context-dag.%'
          AND (sibling.payload_json#>>'{config,generationContract}')=(c.child_payload#>>'{config,generationContract}')
          AND coalesce((sibling.payload_json#>>'{config,modelFingerprint}'),'')=(c.child_payload#>>'{config,modelFingerprint}')
          AND (sibling.payload_json->>'processor')=(c.child_payload->>'processor')
          AND sibling.id!=c.child_id)`,[now]);
    if(!db.inTransaction&&rows.length)this.preparationCursor=probe.cursor;
    return rows as {id:string;childState:'failed'|'succeeded'}[];
  }
  private async pendingPreparation(jobId:string,batchId:string,modelFingerprint:string){
    const db=this.store.db;
    return await db.get(`SELECT e.available_at,e.state,e.error,e.attempts,coalesce(jsonb_array_length(e.payload_json->'outputs'),0) outputs
      FROM memory_batches b
      JOIN jobs e ON e.kind LIKE 'context-dag.%' AND e.payload_json IS NOT NULL
        AND (e.payload_json#>>'{parentGrant,stepId}')=$1
        AND (e.payload_json#>>'{config,generationContract}')=(b.json->>'generationContract')
      WHERE b.job_id=$2 AND b.id=$3 AND coalesce((e.payload_json#>>'{config,modelFingerprint}'),'')=$4
        AND e.state IN ('waiting','running') ORDER BY e.available_at LIMIT 1`,[batchId,jobId,batchId,modelFingerprint]);
  }
  /** HTTP authority renewal and batch re-entry use the same model selection rules. */
  async retryCandidates(includeModelWait:boolean){
    return this.store.db.all<{id:string;hasInputPlan:boolean}>(`
      SELECT j.id, EXISTS (
        SELECT 1 FROM memory_input_plans p JOIN jobs step ON step.id=p.id
        WHERE p.job_id=j.id AND p.json->>'batchIds' IS NULL AND step.state IN ('waiting','blocked','failed')
      ) AS "hasInputPlan" FROM memory_jobs j
      WHERE j.status='failed'
        OR (j.status IN ('completed','queued') AND EXISTS (
          SELECT 1 FROM memory_batches b WHERE b.job_id=j.id AND b.status='failed'
        ))
        OR ($1 AND j.status='waiting_for_model')
      ORDER BY COALESCE((j.json->>'updatedAt')::timestamptz,j.created_at) DESC, j.id ASC`,[includeModelWait]);
  }

  // The owner question is still answerable during an assessment. The parent
  // stays complete with its original partial output until atomic publication.
  private async attributionSource(job:MemoryJob,scope:AttributionProposal){
    const conflict=()=>new StoreError('Memory attribution question or scope changed',409);
    if(!this.ownerQuestions?.proposal||!this.ownerQuestions.retireProposal)throw conflict();
    const links=await this.store.db.all<{job_id:string;id:string}>(`SELECT job_id,id FROM memory_batches
      WHERE json @> $1::jsonb ORDER BY idx,id`,[JSON.stringify({coverage:[{questionId:scope.questionId,state:'needs_owner_input'}]})]);
    if(!links.length||links.some(link=>link.job_id!==job.id))throw conflict();
    const parents=await asyncMap(links,link=>this.batch(link.id)),parent=parents[0];
    const proposal=await this.replayProposal(scope);
    const recorded=proposal.origin;
    if(!recorded||!proposal.materialRef||!proposal.evidence?.length)throw conflict();
    const targets:Chunk[]=[],gaps:AttributionCheck['gaps']=[],sources:AttributionSource[]=[];
    let origin:AttributionCheck['presented'];
    const catalogs:Chunk[][]=[];
    for(const source of parents){
      if(source.status!=='completed'||source.attributionReplay||!this.autonomous(job,source)||
        source.configuration&&source.configuration.fingerprint!==job.configuration?.fingerprint||
        !isDeepStrictEqual(source.strategy,parent.strategy)||source.skillVersion!==parent.skillVersion||
        !isDeepStrictEqual(source.artifactRefs,parent.artifactRefs))throw conflict();
      catalogs.push(this.contextReadScope(job,source).chunks);
      const rows:MemoryWorkMember[]=[];
      for(const row of source.coverage??[]){
        if(row.state!=='needs_owner_input'||row.questionId!==scope.questionId)continue;
        if(!row.question||row.imageTarget||row.materialRef!==proposal.materialRef)throw conflict();
        const chunk=source.chunks.find(c=>c.id===row.id&&c.offset===row.offset&&c.length===row.length&&c.fingerprint===row.fingerprint);
        if(!chunk||targets.some(t=>t.key===chunk.key)||!job.authorizedChunks.some(c=>c.key===chunk.key))throw conflict();
        const {member}=await this.ownerQuestionScope(job.id,source.id,row.anchorKey,scope);
        if(member.imageTarget||member.materialRef!==row.materialRef||member.fingerprint!==row.fingerprint||
          member.id!==chunk.id||member.offset!==chunk.offset||member.length!==chunk.length)throw conflict();
        targets.push(chunk);
        const gap={key:row.anchorKey,question:row.question,reason:row.reason};
        gaps.push(gap);
        if(source.id===recorded.batchId&&row.anchorKey===recorded.anchorKey){
          if(origin)throw conflict();
          origin=gap;
        }
        rows.push(row);
      }
      sources.push({parent:source,rows});
    }
    // Each parent must already allow every target. Combining target sets
    // never unions distinct read grants or re-enables a blocked image.
    const grants=catalogs.slice(1).map(entries=>new Set(entries.map(chunk=>chunk.key)));
    const common=catalogs[0].filter(chunk=>grants.every(keys=>keys.has(chunk.key)));
    if(!targets.length||targets.some(chunk=>!common.some(c=>c.key===chunk.key))||
       (await this.unchecked(targets)).length!==targets.length)throw conflict();
    // Structural admission never supplies a semantic decision. Bind the
    // actual display to its evidence-bearing origin, even for repeated prose.
    if(classifyAttributionAssessment(proposal,gaps).disposition!=='assess')
      throw new ExecutionFailure('permanent','memory_attribution_changed');
    const text=await this.supportText(targets);
    for(const [index,gap] of gaps.entries()){
      const parsed=memoryOwnerQuestionSchema.safeParse(gap.question),target=targets[index];
      if(!parsed.success||!parsed.data.evidence.every(span=>questionSpanInRange(span,target,text(span.id))))throw conflict();
    }
    const evidence=proposal.evidence;
    if(!origin||!matchesPresentation(proposal,origin))throw conflict();
    if(recorded.question){
      const prior=memoryOwnerQuestionSchema.safeParse(recorded.question);
      if(!prior.success||!isDeepStrictEqual(proposalIdentity(origin),proposalIdentity({
        key:recorded.anchorKey,question:prior.data,reason:recorded.reason,
      })))throw conflict();
    }
    const spans=origin.question.evidence;
    if(spans.length!==evidence.length||!evidence.every(({id,quote,offset,ref},i)=>
      (!ref||ref===proposal.materialRef)&&id===spans[i].id&&quote===spans[i].quote&&(offset??null)===(spans[i].offset??null)))throw conflict();
    const presented={...origin,question:{...origin.question,prompt:proposal.prompt,choices:proposal.choices,
      purpose:proposal.purpose??origin.question.purpose,evidence}};
    const proposalHash=sha256(JSON.stringify([proposal.materialRef,recorded.batchId,proposalIdentity(presented),gaps.map(proposalIdentity)]));
    const images=await memoryImageLocators(this.store,common.map(c=>c.id));
    const readRanges=common.filter(c=>!images.has(c.id)).map(({id,offset,length})=>({id,offset,length}));
    return {parent,parents,targets,gaps,presented,proposalHash,readRanges,sources};
  }
  /** A changed proposal (in particular a deferral) invalidates this attempt.
   * Keep evidence and scope conflicts on their separate revocation path. */
  private async replayProposal(scope:AttributionProposal){
    if(!this.ownerQuestions?.proposal)throw new ExecutionFailure('permanent','memory_attribution_changed');
    try{return await this.ownerQuestions.proposal(scope);}
    catch(error){
      if(error instanceof StoreError&&error.statusCode===409)throw new ExecutionFailure('permanent','memory_attribution_changed');
      throw error;
    }
  }
  private async replayCheck(job:MemoryJob,batch:StoredBatch){
    const replay=batch.attributionReplay!;
    const {parent,parents,targets,gaps,presented,proposalHash,readRanges,sources}=await this.attributionSource(job,{...replay,jobId:job.id});
    if(replay.proposalHash!==proposalHash)throw new ExecutionFailure('permanent','memory_attribution_changed');
    if(!isDeepStrictEqual(parents.map(p=>p.id),replay.parentIds??[replay.parentId])||
      !isDeepStrictEqual(targets,batch.chunks)||!isDeepStrictEqual(readRanges,batch.readRanges)||
      !isDeepStrictEqual(batch.strategy,parent.strategy)||
      !parent.strategy&&job.skillVersion!==(this.options.phases.skillVersion??MEMORY_SKILL_VERSION))
      throw new StoreError('Memory reassessment targets changed',409);
    return {gaps,presented,final:false,sources};
  }

  async retryAttribution(id:string,command:AttributionCommand,inherit:(parentIds:string[],childId:string)=>Promise<void>){
    this.assertAdmission();
    const accepted=await this.store.db.transaction(async tx=>{
      // Use the same order as a reply, including concurrent duplicate POSTs.
      await lockEvidence(tx,['owner:questions']);
      const job=await this.storedJob(id),batches=await this.batches(id);
      const prior=batches.find(b=>b.attributionReplay?.requests.includes(command.requestId))?.attributionReplay;
      if(prior){
        if(prior.questionId!==command.questionId||prior.expectedRevision!==command.expectedRevision)
          throw new StoreError('Attribution request ID reused with different inputs',409);
        return false;
      }
      if(job.status!=='waiting_for_input'||job.errorCode!=='memory_owner_input_required'||job.activationRequired||
         batches.some(b=>b.status==='running'||b.status==='pending')||
         await tx.get("SELECT 1 FROM memory_jobs WHERE id=$1 AND json->>'privateRetired'='true'",[id]))
        throw new StoreError('Memory job is not awaiting attribution',409);
      if(!this.options.models.configured(job.modelProfileId))throw new StoreError('Original Memory model unavailable',409);
      await this.assertAutomatic(job);this.assertConfiguration(job);
      const {parent,parents,targets,readRanges,proposalHash}=await this.attributionSource(job,{...command,jobId:id});
      const parentIds=parents.map(p=>p.id);
      this.assertStrategies(parent);
      if(!parent.strategy&&job.skillVersion!==(this.options.phases.skillVersion??MEMORY_SKILL_VERSION))
        throw new StoreError('Original Memory skill changed',409);
      const previous=batches.find(b=>b.attributionReplay?.questionId===command.questionId);
      if(previous){
        if(previous.status!=='failed'||previous.attributionReplay!.expectedRevision!==command.expectedRevision)
          throw new StoreError('Attribution retry already admitted',409);
        await this.assertRetryWindow(job,false,previous);
        // A new explicit retry may pin a pre-upgrade child. Never bless an
        // old output or silently rebase an already pinned proposal.
        previous.attributionReplay!.proposalHash??=proposalHash;
        await this.replayCheck(job,previous);
      }
      const scopes=await asyncMap(parents,source=>this.sliceBatchScope(job,{...source,contextChunks:undefined},targets));
      const child:StoredBatch=previous??{
        id:randomUUID(),index:Math.max(...batches.map(b=>b.index))+1,status:'pending',attempts:0,memoryIds:[],
        chunks:targets,evidenceRanges:targets.map(({id,offset,length})=>({id,offset,length})),
        // Only unanswered targets become seeds. Even a prior context seed
        // must be read again through the bounded original tool.
        materialRefs:Object.fromEntries(targets.map(c=>[c.id,job.materialRefs[c.id]])),
        materialInputs:this.contextReadMaterialInputs(job,targets),
        planIds:[...new Set(scopes.flatMap(scope=>scope.planIds??[]))],
        artifactRefs:parent.artifactRefs,readRanges,
        strategy:parent.strategy,skillVersion:parent.skillVersion,workContract:this.workContract(job,parent),
      };
      child.attributionReplay={...command,proposalHash,parentId:parent.id,parentIds,requests:[...(previous?.attributionReplay?.requests??[]),command.requestId]};
      child.coverage=await this.workMembers(job,child,targets);
      await this.admitBatch(job,child);
      await this.assertImageDisclosure(targets);
      if(previous){
        // Reopen failed phases and unfinished verdicts explicitly. A failed
        // publication leaves its successful extraction and review intact.
        const generation=await this.generationContract(job,child,targets);
        if(child.errorCode==='memory_evaluation_incomplete')await this.phaseOutputs.retryReview(child.id,true,generation);
        await this.phaseOutputs.retryFailed(child.id,true,generation);
        child.status='pending';delete child.availableAt;delete child.errorCode;
        await this.saveBatch(child);
        await this.engine.retry(child.id,true,{project:false});
      }else{
        await this.insertBatch(id,child);
        await this.engine.enqueue('memory:'+id,'memory.batch',{jobId:id,batchId:child.id,
          evidenceIds:[...new Set([...targets,...(child.contextChunks??[])].map(c=>c.id))]},{id:child.id});
      }
      await inherit(parentIds,child.id);
      await this.refreshJob(id);
      return true;
    },{maxRetries:0}).catch(error=>{
      if(error instanceof ExecutionFailure&&['configuration_changed','model_unconfigured','memory_authorization_revoked',
        'memory_strategy_changed','memory_strategy_unavailable','image_disclosure_disabled','memory_attribution_changed'].includes(error.code))
        throw new StoreError('Memory reassessment unavailable ('+error.code+')',409);
      throw error;
    });
    if(accepted)void this.run(id).catch(()=>{});
    return this.get(id);
  }

  private linkCompletedAssessment(row:MemoryWorkMember,batch:StoredBatch){
    const replacement=batch.coverage?.find(value=>sameMemoryTarget(value,row));
    if(!replacement||!['checked','no_candidates'].includes(replacement.state))return false;
    this.completeAssessment(row,replacement.memoryIds);
    row.continuationBatchIds=[...new Set([...(row.continuationBatchIds??[]),batch.id])];
    return true;
  }
  private completeAssessment(row:MemoryWorkMember,memoryIds:string[]){
    row.memoryIds=[...new Set([...row.memoryIds,...memoryIds])];
    row.state=row.memoryIds.length?'checked':'no_candidates';
    delete row.question;delete row.questionId;delete row.reason;
  }
  // Replay has its own batch. Start both walks at the exact question rows
  // validated on the original batches, including any split continuations.
  private async attributionPublications(jobId:string,sources:AttributionSource[]){
    const linkedIds=new Set<string>();
    for(const {parent,rows} of sources){
      // Older jobs may have a card in the batch without a coverage link.
      // These IDs are for exact publication reuse only, never model input.
      for(const id of parent.memoryIds)linkedIds.add(id);
      for(const row of rows)for(const id of row.memoryIds)linkedIds.add(id);
      for(const id of await this.followAssessment(jobId,parent,rows,'replay')??[])linkedIds.add(id);
    }
    return [...linkedIds];
  }
  private async finishAttribution(job:MemoryJob,batch:StoredBatch,sources:AttributionSource[]){
    const replay=batch.attributionReplay!,scope={...replay,jobId:job.id};
    for(const {rows} of sources)for(const row of rows){
      if(!this.linkCompletedAssessment(row,batch))throw new StoreError('Memory reassessment incomplete',409);
    }
    await this.ownerQuestions!.retireProposal!(scope);
    // All siblings must be visible before checking a fragmented target.
    for(const {parent} of sources)await this.saveBatch(parent);
    for(const {parent,rows} of sources)await this.followAssessment(job.id,parent,rows,'complete');
  }
  async retrySelectsModel(job:MemoryJob,batch:MemoryBatch,provider:ModelConfiguration['provider'],quotaOnly=false){
    if((batch as StoredBatch).attributionReplay)return false;
    if(batch.status==='failed')return !quotaOnly&&batch.errorCode!=='memory_context_required';
    if(batch.status!=='pending')return false;
    const quotaWaiting=Boolean(job.configuration&&job.configuration.provider!==provider&&isProviderQuotaWait(batch.errorCode));
    if(quotaWaiting||quotaOnly)return quotaWaiting;
    const pin=batch.configuration;
    // A parent may still project a generic wait after its exact preparation
    // enters provider cooldown. A saved job model can already differ from that pin.
    if(batch.errorCode!=='semantic_processing_pending'||batch.supersededBy?.length||!pin||pin.provider===provider||
      !batch.generationContract||await this.phaseOutputs.hasExtraction(batch.id))return false;
    const child=await this.pendingPreparation(job.id,batch.id,pin.fingerprint);
    return child?.state==='waiting'&&child.attempts===0&&child.outputs===0&&
      typeof child.error==='string'&&isProviderQuotaWait(child.error);
  }
  private async assertRetryWindow(job:MemoryJob,changingProvider:boolean,selectedBatch?:MemoryBatch){
    // Input readiness checks have their own timer. Only a batch's provider
    // cooldown may delay an explicit recheck of another failed input plan.
    // An explicit switch to another provider leaves the old quota wait behind.
    const delayed=selectedBatch?{at:selectedBatch.availableAt,code:selectedBatch.errorCode}:await this.store.db.get(`SELECT (json->>'availableAt')::bigint at,(json->>'errorCode') code
      FROM memory_batches WHERE job_id=$1 AND status IN ('failed','pending')
      AND ($2=0 OR coalesce((json->>'errorCode'),'') NOT IN ('rate_limited','provider_quota'))
      ORDER BY (json->>'availableAt')::bigint DESC LIMIT 1`,[job.id,Number(changingProvider)]);
    const availableAt=Number(delayed?.at)||0;
    if(availableAt>Date.now())throw new ProviderFailure({category:'transient',code:typeof delayed?.code==='string'?delayed.code:'provider_unavailable',retryAfterMs:availableAt-Date.now()});
  }
  /** Existing explicit owner command; delegated continuations pass false. */
  async retry(id:string,ownerAction=true):Promise<MemoryJobDetail> {return (await this.acceptRetry(id,ownerAction)).completion;}
  /** HTTP can reject a stale/cancelled/cooling-down
   * retry before returning 202. The accepted execution remains asynchronous. */
  async acceptRetry(id:string,ownerAction:boolean,modelProfileId?:string,{quotaOnly=false,batchId}:{quotaOnly?:boolean;batchId?:string}={}):Promise<{job:MemoryJobDetail;completion:Promise<MemoryJobDetail>}> {
    this.assertAdmission();
    if(batchId&&(!ownerAction||quotaOnly||modelProfileId!==undefined))throw new StoreError('A batch retry requires the current model profile',400);
    let job=await this.storedJob(id);
    if(job.status==='cancelled')throw new StoreError('Cancelled memory job cannot be retried',409);
    if(job.status==='superseded')throw new StoreError('Superseded memory job cannot be retried',409);
    const selection=modelProfileId===undefined?undefined:this.options.models.configuration?.(modelProfileId,quotaOnly?undefined:job.modelOverride);
    if(modelProfileId!==undefined&&(!selection||!this.options.models.configured(modelProfileId)))throw new StoreError('Memory model profile is unavailable',409);
    const changingProvider=Boolean(ownerAction&&selection&&job.configuration&&selection.provider!==job.configuration.provider);
    if(quotaOnly&&!changingProvider)throw new StoreError('Select a different provider to retry quota-waiting Memory work',409);
    if(!batchId)await this.assertRetryWindow(job,changingProvider);
    // The completion can cover queued batches long after a sibling failed.
    // Keep that handle while reopening failed work in an idle owner retry.
    if(this.active.has(id))await this.settle([id]);
    const active=this.active.get(id);
    if(modelProfileId!==undefined&&(!ownerAction||active&&!quotaOnly))throw new StoreError('Pause the active Memory job before selecting another model profile',409);
    const retryable=async (current:MemoryJob,batch:MemoryBatch)=>{
      if((batch as StoredBatch).attributionReplay||batchId&&batch.id!==batchId)return false;
      return ownerAction&&selection
        ?await this.retrySelectsModel(current,batch,selection.provider,quotaOnly)
        :batch.status==='failed'&&batch.errorCode!=='memory_context_required';
    };
    if(active){
      const current=await this.get(id);
      const busy=(current.runningBatches??0)>0||await this.inputBusy(id);
      if(quotaOnly&&busy)throw new StoreError('Pause the active Memory job before selecting another model profile',409);
      if(batchId&&busy)throw new StoreError('Memory job is already running',409);
      if(!ownerAction||busy||!await asyncSome(current.batches,async batch=>await retryable(current,batch))){
        if(batchId)throw new StoreError('Selected Memory batch is not available for retry',409);
        return {job:current,completion:active};
      }
    }
    const db=this.store.db;
    await db.transaction(async()=>{
      job=await this.storedJob(id);
        if(job.status==='cancelled')throw new StoreError('Cancelled memory job cannot be retried',409);
    if(job.status==='superseded')throw new StoreError('Superseded memory job cannot be retried',409);
      if(!batchId)await this.assertRetryWindow(job,changingProvider);
      const runningRows=await db.all("SELECT id,fence FROM jobs WHERE operation_id=$1 AND kind='memory.batch' AND state='running'",['memory:'+id]) as {id:string;fence:string|null}[];
      if(await asyncSome(runningRows,async row=>typeof row.fence==='string'&&await this.engine.isCurrentGrant(row.id,row.fence)))throw new StoreError('Memory job is already running',409);
      const batches=await this.batches(id);
      // A retry without a profile ID can also pick up a changed context window.
      // Reject either rebind before capacity planning can clear the replay's read ranges.
      const refresh=!selection&&!batchId&&!active&&this.options.models.configuration&&this.options.models.configured(job.modelProfileId)
        ?this.options.models.configuration(job.modelProfileId,job.modelOverride):undefined;
      if((modelProfileId!==undefined||refresh&&refresh.fingerprint!==job.configuration?.fingerprint)&&
        batches.some(b=>b.attributionReplay&&['pending','running','failed'].includes(b.status)))
        throw new StoreError('Attribution reassessment requires its original configuration',409);
      const previousConfiguration=job.configuration?.fingerprint,retries=await asyncFilter(batches,async batch=>await retryable(job,batch));
      if(batchId){
        if(!retries.length)throw new StoreError('Selected Memory batch is not available for retry',409);
        await this.assertRetryWindow(job,false,retries[0]);
      }
      if(quotaOnly&&(!retries.length||batches.some(batch=>batch.status==='pending'&&!retries.includes(batch))||
        await asyncSome((await this.inputPlans.list(id)),async plan=>plan.batchIds===undefined&&(await this.engine.get(plan.id))?.state!=='succeeded')))throw new StoreError('Only idle quota-waiting Memory work can switch providers together',409);
      if(selection){
        if(selection.fingerprint!==previousConfiguration)for(const batch of batches){
          if(!['pending','failed'].includes(batch.status)||!await this.phaseOutputs.hasExtraction(batch.id))continue;
          if(!quotaOnly||!this.options.phases.review||batch.strategy?.review===null||!batch.configuration)throw new StoreError('An unfinished Memory review already has a saved extraction',409);
          // Provider changes affect the reviewer. Keep the draft's original
          // model identity and its exact original read scope.
          batch.extractionConfiguration??=structuredClone(batch.configuration);
          await this.saveBatch(batch);
        }
        job.modelProfileId=modelProfileId;
        if(quotaOnly)delete job.modelOverride;
        job.configuration=structuredClone(selection);
      }else if(refresh)job.configuration=structuredClone(refresh);
      const configurationChanged=previousConfiguration!==job.configuration?.fingerprint;
      const capacity=this.options.models.capacity?.(job.modelProfileId,job.modelOverride);
      for(const batch of retries){
        try{await this.admitBatch(job,batch);}catch(error){
          if(quotaOnly||batchId)throw error;
          this.validationFailure(error); // Only a confirmed stale dependency retires the batch.
          batch.status='superseded';batch.errorCode='evidence_changed';await this.saveBatch(batch);continue;
        }
        if(!batchId)delete batch.resumeIncomplete;
        if(batch.errorCode==='memory_evaluation_incomplete'){
          // Never reset a successful phase in place. A scoped retry can resume
          // a mixed direct verdict. Otherwise give the next assessment its
          // own phase identity, retaining the old receipt through admission.
          if(ownerAction&&batchId&&batch.reviewReceipt?.decision==='not_required'&&
            batch.evaluation?.assessedTargets&&batch.evaluation.incompleteTargets)batch.resumeIncomplete=true;
          else{
            delete batch.resumeIncomplete;
            batch.assessmentRevision=randomUUID();
          }
        }
        // This owner action authorizes another failed preparation call. Parent
        // re-entry and resource waiting alone must never reopen these children.
        if(!quotaOnly&&(batch.status==='failed'||isProviderQuotaWait(batch.errorCode)))for(const child of await db.all("SELECT id FROM jobs WHERE kind LIKE 'context-dag.%' AND payload_json IS NOT NULL AND (payload_json#>>'{parentGrant,stepId}')=$1 AND state='failed'",[batch.id]))await this.engine.retry(String(child.id),ownerAction);
        const batchGeneration=await this.generationContract(job,batch,await this.unchecked(batch.chunks));
        const reviewFailure=quotaOnly?undefined:await this.phaseOutputs.latestPhaseFailure(batch.id,'review',batchGeneration);
        const phaseFailure=await this.phaseOutputs.retryFailed(batch.id,ownerAction,batchGeneration,configurationChanged||changingProvider);
        const extractionFailure=quotaOnly?undefined:phaseFailure;
        // A startup failure before any request is sent does not indicate an
        // oversized input; retrying keeps the existing read scope unchanged.
        // Capacity rejections (processing_limit) still clear/split on retry even
        // when Host preflight caught them before provider dispatch.
        const keepReadScope=!configurationChanged&&(
          batch.errorCode==='memory_evaluation_incomplete'||
          (extractionFailure?.executionStarted===false&&extractionFailure.code!=='processing_limit'));
        const step=await this.engine.get(batch.id);
        if(step)await this.engine.retry(batch.id,ownerAction);
        // Even an empty draft can have reviewer-only questions. Only split
        // after proving the failed step was this draft's ordinary review.
        // A deciding review has its own policy-bound phase identity.
        const splittable=batch.chunks.length>=2||(batch.chunks.length===1&&batch.chunks[0].length>=2);
        if(ownerAction&&capacity&&splittable&&!configurationChanged&&!batch.feedbackOnly&&
          batch.errorCode==='processing_limit'&&batch.phase==='review'&&
          reviewFailure?.executionStarted===false&&reviewFailure.code==='processing_limit'){
          const strategy=batch.strategy?this.strategies.resolvePinned(batch.strategy).review:undefined;
          const discarded=await this.phaseOutputs.discardActiveExtraction<Extracted>(id,batch.id,{
            generation:batchGeneration,
            matches:(key,extracted)=>{
              const ordinary=reviewPhaseHash(key,extracted,strategy,batch.assessmentRevision);
              return reviewFailure.stepId===this.phaseOutputs.id(batch.id,'review',ordinary);
            },
          });
          if(discarded)batch.splitForCapacityRetry=true;
        }else if(ownerAction&&capacity&&!keepReadScope&&batch.readRanges&&batch.errorCode==='processing_limit'&&batch.phase==='extract'&&
          !batch.feedbackOnly&&!configurationChanged){
          // With the same model allowance the previous estimate would repeat the
          // rejected extraction. Reuse the frozen targets in smaller requests.
          batch.splitForCapacityRetry=true;
        }
        batch.status='pending';delete batch.errorCode;delete batch.availableAt;
        if(quotaOnly)delete batch.splitForCapacityRetry;
        if(!quotaOnly&&capacity&&!keepReadScope&&!await this.phaseOutputs.activeExtractionId(id,batch.id))delete batch.readRanges;
        await this.saveBatch(batch);
        if(active&&!step)await this.prepareBatch(id,batch);
      }
      // Keep queued siblings' read scopes on a retry with the same model.
      // A previous capacity split may have deliberately omitted background.
      // Rebinding a model can replan pending work without a saved extraction,
      // and coalesce previously over-fragmented untouched pending batches.
      if(!quotaOnly&&!active&&capacity&&configurationChanged){
        const retriedIds=new Set(retries.map(b=>b.id));
        const coalesced=!batchId&&await this.coalescePendingBatches(job,batches,retriedIds);
        const currentBatches=coalesced?await this.batches(id):batches;
        for(const batch of currentBatches)if(batch.status==='pending'&&!await this.phaseOutputs.activeExtractionId(id,batch.id)){
          const hadReadRanges=batch.readRanges!==undefined;
          const clearSplit=modelProfileId!==undefined&&batch.splitForCapacityRetry!==undefined;
          if(clearSplit)delete batch.splitForCapacityRetry;
          if(hadReadRanges)delete batch.readRanges;
          if(hadReadRanges||clearSplit)await this.saveBatch(batch);
        }
        if(coalesced){
          const c=await this.counts(id);
          job.totalBatches=Number(c.total);job.pendingBatches=Number(c.pending);job.completedBatches=Number(c.completed);job.failedBatches=Number(c.failed);
        }
      }
      job.status='queued';delete job.errorCode;await this.saveJob(job);
      if(batchId||modelProfileId!==undefined&&previousConfiguration!==job.configuration?.fingerprint)this.engine.preferOperationOnce('memory.batch','memory:'+id);
      if(!quotaOnly&&!batchId&&!active)for(const plan of await this.inputPlans.list(id)){
        const step=await this.engine.get(plan.id);
        if(!step||!['waiting','blocked','failed'].includes(step.state)||plan.batchIds!==undefined)continue;
        await this.engine.retry(plan.id,ownerAction);
      }

    });
    const completion=this.run(id);if(active)this.wake();return {job:await this.get(id),completion};
  }
  /** When an idle job is rebased onto a changed model configuration (for example
   * a larger context window), coalesce adjacent untouched pending batches back
   * up to the character & model budget so previously over-fragmented batches
   * are not executed one sentence at a time. Completed, in-flight, retried,
   * superseded, and extraction-bearing batches stay untouched, and exact chunk
   * coverage is strictly conserved. */
  private async coalescePendingBatches(job:MemoryJob,batches:StoredBatch[],retriedIds:ReadonlySet<string>):Promise<boolean>{
    const eligible=await asyncFilter(batches,async batch=>
      batch.status==='pending'&&batch.attempts===0&&!retriedIds.has(batch.id)&&
      !batch.attributionReplay&&!batch.assessmentParentId&&!batch.feedbackOnly&&!batch.supersededBy?.length&&!batch.contextFeedbackChildId&&
      !await this.phaseOutputs.hasExtraction(batch.id)&&batch.chunks.length>0);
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
    let records:Map<string,Awaited<ReturnType<MemoryStore['readEvidence']>>[number]>|undefined;
    let nextIndex=batches.reduce((max,b)=>Math.max(max,b.index),-1)+1;
    let changed=false;
    const db=this.store.db;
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
        records=new Map((await this.options.memories.readEvidence(allIds)).map(r=>[r.id,r]));
      }
      const planUnion=[...new Set(ordered.flatMap(b=>b.planIds??[]))];
      const mergedMaterials=[...new Map(ordered.flatMap(b=>this.batchScope(job,b).materialInputs).map(pin=>[JSON.stringify(pin),pin])).values()];
      const mergedRefs=Object.assign({},...ordered.map(b=>this.batchScope(job,b).materialRefs)) as Record<string,string>;
      const template:StoredBatch={...first,materialInputs:mergedMaterials,materialRefs:mergedRefs,...(planUnion.length?{planIds:planUnion}:{})};
      const candidates:StoredBatch[]=await asyncMap(packed,async (chunks,i)=>({
        id:randomUUID(),index:nextIndex+i,status:'pending',attempts:0,memoryIds:[],
        strategy:first.strategy,workContract:first.workContract,workerGoal:first.workerGoal,
        workerInstruction:first.workerInstruction,skillVersion:first.skillVersion,
        artifactRefs:first.artifactRefs,replanRound:first.replanRound,
        contextChunks:first.contextChunks,contextRanges:first.contextRanges,
        chunks,evidenceRanges:chunks.map(({id,offset,length})=>({id,offset,length})),
        ...await this.sliceBatchScope(job,template,chunks),
      }));
      const {batches:bounded,chunkSplits}=await this.budgetBatches(job,candidates,records);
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
          child.coverage=await this.workMembers(job,child,child.chunks,records);
        }
        await this.insertBatch(job.id,child);
        newIds.push(child.id);
      }
      for(const oldId of replacedIds){
        await this.phaseOutputs.retireWaiting(job.id,oldId);
        await deleteMemoryBatchLinks(db,[oldId]);
        await db.run('DELETE FROM memory_batches WHERE id=$1',[oldId]);
        await db.run("DELETE FROM jobs WHERE id=$1 AND state!='running'",[oldId]);
        await onExecutionJobsDeleted(db,[oldId]);
      }
      for(const parent of batches){
        if(replacedSet.has(parent.id)||!parent.supersededBy?.some(cid=>replacedSet.has(cid)))continue;
        parent.supersededBy=[...new Set(parent.supersededBy.flatMap(cid=>replacedSet.has(cid)?newIds:[cid]))];
        await this.saveBatch(parent);
      }
      for(const plan of await this.inputPlans.list(job.id)){
        if(!plan.batchIds?.some(bid=>replacedSet.has(bid)))continue;
        plan.batchIds=[...new Set(plan.batchIds.flatMap(bid=>replacedSet.has(bid)?newIds:[bid]))];
        await this.inputPlans.put(plan);
      }
      changed=true;
    }
    return changed;
  }
  private validationFailure(error:unknown,running=false):false{
    if(error instanceof ExecutionFailure){
      if(error.code==='memory_authorization_revoked')return false;
      throw error;
    }
    if(error instanceof StoreError&&[403,404,409].includes(error.statusCode))return false;
    // Before claim the transaction must roll back. After claim use the job's bounded retry policy.
    if(this.store.db.inTransaction&&!running)throw error;
    if(error instanceof StoreError&&error.statusCode===507)throw new ExecutionFailure('blocked','storage_full');
    throw Object.assign(new ExecutionFailure('transient','memory_storage_unavailable'),{cause:error});
  }
  private async validateStep(step:ExecutionStep){
    try{
      const row=await this.store.db.get('SELECT json::text FROM memory_batches WHERE id=$1',[String(step.input.batchId)]);if(!row)return false;
      const batch=JSON.parse(String(row.json)) as StoredBatch;
      const job=await this.storedJob(String(step.input.jobId));
      await this.admitBatch(job,batch);
      if(batch.status==='superseded'||!await asyncEvery((batch.artifactRefs??[]),async ref=>await this.store.archive.revision(ref.id)===ref.revision))return false;
      return {job,batch};
    }catch(error){return this.validationFailure(error,step.state==='running');}
  }
  private async projectStep(step:ExecutionStep){
    const id=String(step.input.jobId),batchId=String(step.input.batchId);
    if(!await this.store.db.get('SELECT 1 FROM memory_batches WHERE id=$1',[batchId]))return;
    const availableAt=['rate_limited','provider_unavailable','provider_timeout','provider_network'].includes(step.error??'')?step.availableAt:undefined;
    if(step.state==='waiting'){
      const prior=await this.store.db.get("SELECT status status,(json->>'errorCode') error,(json->>'availableAt')::bigint available_at FROM memory_batches WHERE job_id=$1 AND id=$2",[id,batchId]);
      if(prior?.status==='pending'&&(prior.error??undefined)===step.error&&(prior.available_at??undefined)===availableAt){await this.refreshJob(id);this.dirtyJobs.add(id);if(step.availableAt<=Date.now())this.wake();return;}
    }
    const batch=await this.batch(batchId),job=await this.storedJob(id);
    if(batch.status==='superseded'&&batch.coverage){batch.coverage=batch.coverage.map(member=>({...member,state:'stale',reason:batch.errorCode??'evidence_changed'}));await this.saveBatch(batch);}
    if(batch.attributionReplay&&step.state==='cancelled'&&step.error==='memory_attribution_resolved'&&batch.status!=='superseded'){
      batch.status='completed';delete batch.errorCode;delete batch.availableAt;
      batch.coverage=batch.coverage?.map(member=>({...member,state:'stale',reason:step.error}));
      await this.saveBatch(batch);
    }else if(batch.status!=='superseded'){
      batch.status=step.state==='blocked'&&['memory_context_required','memory_owner_material_required','image_disclosure_disabled','memory_evaluation_incomplete','memory_provider_unknown_result','memory_provider_unavailable'].includes(step.error??'')?'failed':step.state==='succeeded'?'completed':step.state==='running'?'running':step.state==='failed'?'failed':step.state==='superseded'?'superseded':'pending';
      if(batch.coverage&&!batch.supersededBy&&['failed','superseded','cancelled'].includes(step.state))batch.coverage=batch.coverage.map(member=>({...member,state:step.state==='superseded'?'stale':step.error==='memory_coverage_incomplete'?'needs_context':'failed',reason:step.error}));
      batch.errorCode=step.error==='input_changed'?'evidence_changed':step.error;
      batch.availableAt=availableAt;
      if(step.state==='running'){batch.phase='extract';batch.stage='starting';batch.startedAt=new Date().toISOString();batch.lastActivityAt=batch.startedAt;}
      await this.saveBatch(batch);
    }
    if(step.state==='blocked'&&['memory_context_required','memory_owner_material_required','image_disclosure_disabled'].includes(step.error??'')&&!['cancelled','paused','pausing','superseded'].includes(job.status)){job.status='waiting_for_input';job.errorCode=step.error;job.waitReason=memoryJobWaitReason(job.status,job.errorCode);await this.saveJob(job);}
    if(step.state==='blocked'&&['semantic_processing_blocked','configuration_changed','model_unconfigured','provider_authentication','provider_quota','provider_endpoint','provider_redirect','memory_provider_unavailable'].includes(step.error??'')&&!['cancelled','paused','pausing','superseded'].includes(job.status)){job.status='waiting_for_model';job.errorCode=step.error;job.waitReason='model_config';await this.saveJob(job);}
    else if(['waiting','running'].includes(step.state)&&job.status==='waiting_for_model'&&this.active.has(id)){job.status='queued';delete job.errorCode;delete job.waitReason;await this.saveJob(job);}
    if(['succeeded','failed','blocked','superseded','cancelled'].includes(step.state))await this.phaseOutputs.retireWaiting(id,batchId);
    await this.refreshJob(id);this.dirtyJobs.add(id);this.wake();
  }
  private async ownerInputPending(id:string){
    // Stopping a provider withdraws reply admission, not its durable questions.
    // Startup/shutdown projections must retain the wait until validation returns.
    return await this.ownerQuestions?.pending(id)??Boolean(await this.store.db.get("SELECT 1 FROM owner_questions WHERE (json->>'operationId')=$1 AND (json->>'state') IN ('open','deferred') LIMIT 1",['memory:'+id]));
  }
  private async refreshJob(id:string){
    return this.store.db.transaction(async tx=>{
      await tx.get('SELECT id FROM memory_jobs WHERE id=$1 FOR UPDATE',[id]);
      return this.refreshLockedJob(id);
    });
  }
  private async refreshLockedJob(id:string){
    const job=await this.schedulingJob(id),counts=await this.counts(id);
    // saveBatch may run inside a larger transaction, so a recorded marker
    // only counts while one of its stamped writes is still the persisted row.
    // Rollback rejects that transaction's candidates without hiding an earlier
    // committed transition awaiting this refresh, even for equal final statuses.
    const markers=this.batchTransitions.get(id);this.batchTransitions.delete(id);
    const transitioned=markers?await asyncSome([...markers],async ([batchId,stamps])=>stamps.has(String((await this.store.db.get("SELECT (json->>'transitionStamp') stamp FROM memory_batches WHERE id=$1",[batchId]))?.stamp))):false;
    // Jobs persisted before the derived counters existed take the current projection as
    // their baseline; only a real batch transition above makes an unchanged refresh a write.
    job.runningBatches??=Number(counts.running);job.pendingBatches??=Number(counts.pending);
    const before=JSON.stringify(schedulingFields.map(field=>job[field]));
    if(job.status==='pausing'&&Number(counts.running)===0)job.status='paused';
    {
      const steps=await this.store.db.all("SELECT state,error,available_at FROM jobs WHERE operation_id=$1 AND kind='memory.input'",['memory:'+id]),inputWaiting=steps.some(step=>['waiting','running'].includes(String(step.state))),inputFailure=steps.some(step=>['blocked','failed','cancelled'].includes(String(step.state))),inputSuperseded=steps.some(step=>String(step.state)==='superseded');
      const contextError=(await this.store.db.get("SELECT error FROM jobs WHERE operation_id=$1 AND kind='memory.batch' AND state='blocked' AND error IN ('memory_context_required','memory_owner_material_required','image_disclosure_disabled') ORDER BY error LIMIT 1",['memory:'+id]))?.error,contextWaiting=Boolean(contextError);
      const runnable=Number(counts.pending)>0&&await this.store.db.get("SELECT 1 FROM memory_batches b LEFT JOIN jobs e ON e.id=b.id WHERE b.job_id=$1 AND b.status='pending' AND (e.id IS NULL OR e.state IN ('waiting','running') OR (e.state='blocked' AND e.error='awaiting_activation')) LIMIT 1",[id]);
      const projectable=!['cancelled','paused','pausing'].includes(job.status),running=Number(counts.running)>0;
      // Owner-question validation rechecks the selected Material and its live
      // authorization. Sibling work makes that result irrelevant to this state.
      const ownerWaiting=projectable&&!running&&!runnable&&await this.ownerInputPending(id);
      if(projectable)job.status=running?'running':runnable?'queued':inputWaiting||contextWaiting||ownerWaiting?'waiting_for_input':job.status==='waiting_for_model'&&Number(counts.pending)>0?'waiting_for_model':Number(counts.failed)>0||inputFailure?'failed':Number(counts.superseded)>0||inputSuperseded?'superseded':'completed';
      if(job.status==='waiting_for_input'){job.errorCode=ownerWaiting?'memory_owner_input_required':contextWaiting?String(contextError):'memory_input_pending';job.availableAt=contextWaiting||ownerWaiting?undefined:Math.min(...steps.filter(step=>step.state==='waiting').map(step=>Number(step.available_at)||0));}
      else if(job.status!=='waiting_for_model'){job.errorCode=String(steps.find(step=>['blocked','failed','superseded'].includes(String(step.state)))?.error??'')||undefined;delete job.availableAt;}
    }
    if(!['waiting_for_model','waiting_for_input'].includes(job.status))job.errorCode=(job.status==='failed'?String((await this.store.db.get("SELECT (json->>'errorCode') error FROM memory_batches WHERE job_id=$1 AND status='failed' LIMIT 1",[id]))?.error??''):undefined)||job.errorCode||String((await this.store.db.get("SELECT (json->>'errorCode') error FROM memory_batches WHERE job_id=$1 AND status IN ('failed','superseded') LIMIT 1",[id]))?.error??'')||undefined;
    const waitReason=memoryJobWaitReason(job.status,job.errorCode);
    if(waitReason)job.waitReason=waitReason;else delete job.waitReason;
    if(job.status!=='waiting_for_input')job.availableAt=Number((await this.store.db.get("SELECT max((json->>'availableAt')::bigint) at FROM memory_batches WHERE job_id=$1 AND status IN ('failed','pending')",[id]))?.at)||undefined;
    job.totalBatches=Number(counts.total);job.completedBatches=Number(counts.completed);job.failedBatches=Number(counts.failed);
    job.runningBatches=Number(counts.running);job.pendingBatches=Number(counts.pending);
    // Actual state changes still use the one private-storage writer (including
    // retirement checks and Activity ordering). Unchanged observers never
    // decode, clone, stringify or rewrite the frozen job.
    if(transitioned||JSON.stringify(schedulingFields.map(field=>job[field]))!==before)await this.saveJob(Object.assign(await this.storedJob(id),job),false);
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
  private async scheduleContextFeedback(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],coverage:MemoryWorkCoverage){
    const keys=new Set(coverage.filter(row=>row.state==='needs_context').map(row=>row.key));
    if(!keys.size||batch.feedbackOnly||batch.contextFeedbackChildId)return;
    const members=await this.workMembers(job,batch,chunks),targets=chunks.filter((_chunk,index)=>keys.has(members[index].key));
    const id=randomUUID(),index=Number((await this.store.db.get('SELECT coalesce(max(idx),-1)+1 n FROM memory_batches WHERE job_id=$1',[job.id]))!.n);
    const child:StoredBatch={id,index,status:'pending',attempts:0,memoryIds:[],feedbackOnly:true,chunks:targets,contextChunks:batch.contextChunks,contextRanges:batch.contextRanges,evidenceRanges:targets.map(({id,offset,length})=>({id,offset,length})),...await this.sliceBatchScope(job,batch,targets),strategy:batch.strategy,skillVersion:batch.skillVersion,replanRound:batch.replanRound,workContract:this.workContract(job,batch),reviewReceipt:batch.reviewReceipt};
    child.coverage=(await this.workMembers(job,child,targets)).map(member=>{const row=coverage.find(row=>row.key===member.anchorKey)!;return {...member,state:'needs_context',reason:row.reason,contextRefs:row.contextRefs};});
    await this.insertBatch(job.id,child);batch.contextFeedbackChildId=id;await this.saveBatch(batch);
    await this.engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId:id,evidenceIds:[...new Set([...targets,...(child.contextChunks??[])].map(chunk=>chunk.id))]},{id});
  }
  /** Run just the unresolved targets on an exact owner retry. Other
   * continuations stay blocked until explicitly selected. */
  private async parkIncompleteAssessment(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],selected=false){
    const targets:Chunk[]=[],coverage:MemoryWorkMember[]=[];
    batch.coverage?.forEach((member,index)=>{
      if(member.state==='incomplete'){targets.push(chunks[index]);coverage.push(member);}
    });
    if(!targets.length)return;
    const id=randomUUID(),errorCode='memory_evaluation_incomplete';
    const index=Number((await this.store.db.get('SELECT coalesce(max(idx),-1)+1 n FROM memory_batches WHERE job_id=$1',[job.id]))!.n);
    const child:StoredBatch={id,index,status:selected?'pending':'failed',errorCode:selected?undefined:errorCode,attempts:0,memoryIds:[],assessmentParentId:batch.id,
      chunks:targets,evidenceRanges:targets.map(({id,offset,length})=>({id,offset,length})),...await this.sliceBatchScope(job,batch,targets),
      contextChunks:batch.contextChunks,contextRanges:batch.contextRanges,readRanges:batch.readRanges,artifactRefs:batch.artifactRefs,
      strategy:batch.strategy,configuration:batch.configuration,skillVersion:batch.skillVersion,workContract:this.workContract(job,batch),
      workerGoal:batch.workerGoal,workerInstruction:batch.workerInstruction,replanRound:batch.replanRound,
      // A newly dispatched gap gets its own receipt when it answers. Its
      // parent's validated outcome is already available in inspection history.
      coverage,reviewReceipt:selected?undefined:batch.reviewReceipt,
      evaluation:selected?undefined:batch.evaluation&&{...batch.evaluation,assessedTargets:0,incompleteTargets:coverage.length,
        selectedCandidates:new Set(coverage.flatMap(row=>row.memoryIds)).size}};
    await this.insertBatch(job.id,child);
    for(const member of coverage)member.continuationBatchIds=[id];
    await this.saveBatch(batch);
    for(const plan of await this.inputPlans.list(job.id))if(plan.batchIds?.includes(batch.id)&&child.planIds?.includes(plan.id)){
      plan.batchIds.push(id);await this.inputPlans.put(plan);
    }
    const evidenceIds=[...new Set([...targets,...(child.contextChunks??[])].map(chunk=>chunk.id))];
    await this.engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId:id,evidenceIds},
      {id,initial:selected?undefined:{state:'blocked',attempts:0,availableAt:0,error:errorCode}});
  }
  /** Keep the split batch in the assessment chain. Both preflight planning
   * and provider overflow use this same frozen chunk partition. */
  private linkAssessmentSplit(batch:StoredBatch,children:StoredBatch[],splits=new Map<string,Chunk[]>()){
    if(!batch.assessmentParentId)return;
    const destinations=new Map<string,string>();
    for(const child of children){
      child.assessmentParentId=batch.id;
      for(const chunk of child.chunks)destinations.set(chunk.key,child.id);
    }
    const targets=new Map(batch.chunks.map(chunk=>[memoryReadRangeKey(chunk),chunk]));
    for(const member of batch.coverage??[]){
      const target=targets.get(memoryReadRangeKey(member));
      if(!target||target.fingerprint!==member.fingerprint)continue;
      const links=expandChunkSplits([target],splits).map(chunk=>destinations.get(chunk.key));
      if(!links.length||!links.every((id):id is string=>id!==undefined))continue;
      member.state='incomplete';
      member.continuationBatchIds=[...new Set(links)];
    }
  }
  /** A whole target must match its anchor. Fragments must prove the entire
   * partition, even when only looking up an earlier publication. */
  private async assessmentParts(member:MemoryWorkMember,parent:StoredBatch,current:StoredBatch,targets:MemoryWorkMember[],completing:boolean){
    const links=member.continuationBatchIds!;
    if(links.length===1){
      const exact=targets.find(row=>sameMemoryTarget(member,row));
      return exact?[exact]:undefined;
    }
    const parts:MemoryWorkMember[]=[];
    for(const id of links){
      if(!parent.supersededBy?.includes(id))return;
      const child=id===current.id?current:await this.batch(id);
      if(child.assessmentParentId!==parent.id||child.index<=parent.index||child.status==='superseded'||
        completing&&child!==current&&child.status!=='completed')return;
      const rows=(child===current?targets:child.coverage)?.filter(row=>row.id===member.id&&row.fingerprint===member.fingerprint&&
        row.offset>=member.offset&&row.offset+row.length<=member.offset+member.length);
      if(!rows?.length)return;
      parts.push(...rows);
    }
    let offset=member.offset;
    for(const part of parts.sort((a,b)=>a.offset-b.offset)){
      if(part.offset!==offset||part.length<=0)return;
      offset+=part.length;
    }
    if(offset===member.offset+member.length)return parts;
  }
  /** Follow the same bidirectional links for proof deduplication and closure.
   * Carry only the matched targets up each level. An ancestor's publication
   * can match a newly proved claim but cannot supply a verdict for it. */
  private async followAssessment(jobId:string,batch:StoredBatch,targets:MemoryWorkMember[],mode:'replay'|'complete'){
    const completing=mode==='complete';
    let published:Set<string>|undefined;
    while(batch.assessmentParentId&&targets.length){
      // Serialize sibling updates to a shared parent in the caller's transaction.
      const row=await this.store.db.get<{json:string}>(`SELECT json::text FROM memory_batches
        WHERE job_id=$1 AND id=$2 AND status='completed' ${completing?'FOR UPDATE':''}`,[jobId,batch.assessmentParentId]);
      if(!row)break;
      const parent=decodeMemoryBatch<StoredBatch>(row.json);
      if(parent.index>=batch.index||parent.supersededBy&&!parent.supersededBy.includes(batch.id))break;
      const matched:MemoryWorkMember[]=[];
      for(const member of parent.coverage??[]){
        if(member.state!=='incomplete'||!member.continuationBatchIds?.includes(batch.id))continue;
        const parts=await this.assessmentParts(member,parent,batch,targets,completing);
        if(!parts)continue;
        if(completing){
          if(parts.some(part=>part.state!=='checked'&&part.state!=='no_candidates'))continue;
          this.completeAssessment(member,parts.flatMap(part=>part.memoryIds));
        }else{
          published??=new Set<string>();
          for(const id of member.memoryIds)published.add(id);
        }
        matched.push(member);
      }
      if(!matched.length)break;
      if(completing)await this.saveBatch(parent);
      batch=parent;targets=matched;
    }
    return published&&[...published];
  }
  private async planReviewedContext(job:MemoryJob,batch:StoredBatch,chunks:Chunk[],coverage:MemoryWorkCoverage,_signal:AbortSignal,observeCurrent:(update:()=>void|Promise<void>)=>Promise<boolean>,validate:()=>Promise<void>):Promise<BatchOutput>{
    if((batch.replanRound??0)>=2)throw new ExecutionFailure('blocked','memory_context_required');
    const request=await this.feedbackRequest(job,batch,await this.workMembers(job,batch,chunks),coverage);
    const plan=resolveMemoryFeedbackPlan(request);await validate();
    if(!plan||!plan.groups.length||!validMemoryFeedbackPlan(request,plan.groups))throw new ExecutionFailure('blocked','memory_context_required');
    if(!await observeCurrent(async ()=>{batch.feedbackRound=request.round;batch.feedbackWorkId=plan.workId;await this.saveBatch(batch);}))throw new ExecutionFailure('waiting','interrupted');
    return {workContract:this.workContract(job,batch),feedbackPlan:plan,coverage,result:{answer:'{"memories":[]}',runId:batch.reviewReceipt?.reviewRunId??batch.id,citations:[],trace:[]},model:job.configuration?.model??job.modelOverride??this.options.models.model(job.modelProfileId),profile:chunks[0]?.profile??'personal',skillVersion:batch.skillVersion??job.skillVersion,ranges:[...chunks,...(batch.contextChunks??[])].map(({id,offset,length})=>({id,offset,length})),chunks};
  }
  private async commitBatch(step:ExecutionStep,output:BatchOutput|undefined){
    if(!output)return;
    const job=await this.storedJob(String(step.input.jobId));
    await this.assertAutomatic(job);this.assertConfiguration(job);
    if('transportBatches' in output){
      const batch=await this.batch(String(step.input.batchId));await this.admitBatch(job,batch);this.assertStrategies(batch);
      if(batch.supersededBy?.length)return;
      if(output.chunkSplits?.size){
        job.authorizedChunks=expandChunkSplits(job.authorizedChunks,output.chunkSplits);
        await this.saveJob(job);
      }
      this.linkAssessmentSplit(batch,output.transportBatches,output.chunkSplits);
      let index=Number((await this.store.db.get('SELECT coalesce(max(idx),-1)+1 n FROM memory_batches WHERE job_id=$1',[job.id]))!.n);
      for(const child of output.transportBatches){child.index=index++;child.coverage=await this.workMembers(job,child,child.chunks);await this.insertBatch(job.id,child);await this.engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId:child.id,evidenceIds:[...new Set([...child.chunks,...(child.contextChunks??[])].map(chunk=>chunk.id))]},{id:child.id});}
      for(const plan of await this.inputPlans.list(job.id))if(plan.batchIds?.includes(batch.id)){plan.batchIds=plan.batchIds.flatMap(id=>id===batch.id?output.transportBatches.map(child=>child.id):[id]);await this.inputPlans.put(plan);}
      batch.supersededBy=output.transportBatches.map(child=>child.id);delete batch.splitForCapacityRetry;await this.saveBatch(batch);return;
    }
    const batch=await this.batch(String(step.input.batchId)),{result,model,profile,skillVersion,ranges,chunks}=output,processingChunks=[...chunks,...(batch.contextChunks??[]),...(output.contextReadChunks??[])];
    const replay=batch.attributionReplay?await this.replayCheck(job,batch):undefined;
    if(replay){
      if(output.feedbackPlan||!output.coverage||output.coverage.length!==batch.chunks.length||
        output.coverage.some(row=>row.state!=='checked'&&row.state!=='no_candidates')||
        await attributionIssue(replay,result,output.coverage,await this.workMembers(job,batch,chunks),job.materialRefs,this.options.memories))
        throw new ExecutionFailure('blocked','memory_evaluation_incomplete');
    }
    if(output.feedbackPlan){await this.applyFeedback(job,batch,output.feedbackPlan,chunks,output.coverage??[]);return;}
    this.assertStrategies(batch);await this.admitBatch(job,batch);await this.assertImageDisclosure(chunks);await this.assertContextReadScope(job,batch,output.contextReadChunks??[]);
    assertMemoryTargetSupport(result,chunks,await this.supportText(chunks));
    await this.assertOwnerQuestionMaterials(job,batch,output);
    const members=output.coverage?await this.workMembers(job,batch,chunks):[];
    const replayMemoryIds=replay?await this.attributionPublications(job.id,replay.sources):await this.followAssessment(job.id,batch,members,'replay');
    let unassessedRanges:EvidenceRange[]|undefined;
    if(output.continuation){
      if(!batch.resumeIncomplete||await this.generationContract(job,batch,chunks)!==output.continuation.generation)
        throw new ExecutionFailure('waiting','ambient_context_changed',0);
      const gaps=new Set(output.continuation.unassessedKeys);
      unassessedRanges=members.filter(member=>gaps.has(member.anchorKey));
      if(!gaps.size||unassessedRanges.length!==gaps.size)throw new StoreError('Incomplete Memory targets changed',409);
      delete batch.resumeIncomplete;
    }
    await this.options.memories.extract(result,model,{unassessedRanges,replayMemoryIds,workContract:output.workContract,timeZone:job.timeZone,strategy:output.strategy,profile,reviewReceipt:output.reviewReceipt,reviewRunId:output.reviewReceipt?output.reviewReceipt.reviewRunId:this.options.phases.review?result.runId:undefined,skillVersion,evidenceRanges:ranges,expectedFingerprints:Object.fromEntries(processingChunks.map(c=>[c.id,c.fingerprint])),onSaved:async (items,candidateIndexes)=>{
      const nowIso=new Date().toISOString();
      for(const item of items)for(const ref of batch.artifactRefs??[])await this.store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'ctx_artifact',$2,'artifact_dep','{}',$3) ON CONFLICT DO NOTHING",[item.id,ref.id,nowIso]);
      const unique=replayMemoryIds||unassessedRanges?[...new Map(items.map(item=>[item.id,item])).values()]:items;
      const newlyPublished=replayMemoryIds?unique.filter(item=>item.runId===result.runId):unique;
      if(!replayMemoryIds||newlyPublished.length)await this.options.onPublished?.(step,newlyPublished,job);
      if(output.publicationEvaluation)batch.evaluation=output.publicationEvaluation;
      batch.reviewReceipt=output.reviewReceipt;batch.memoryIds=unique.map(m=>m.id);
      if(output.coverage){
        // Coverage indexes address the signed answer, including any claims
        // withheld in their entirety. Never turn loss of proof into a negative.
        const ids=new Map(candidateIndexes.map((index,i)=>[index,items[i].id]));
        batch.coverage=members.map(member=>{
          const row=output.coverage!.find(row=>row.key===member.anchorKey)!;
          const memoryIds=[...new Set(row.candidateIndexes.map(index=>ids.get(index)).filter((id):id is string=>Boolean(id)))];
          if(row.state==='checked'&&!memoryIds.length)
            return {...member,state:'incomplete',memoryIds,reason:'Supporting evidence depends on an unassessed target.'};
          return {...member,state:row.state,memoryIds,reason:row.reason,contextRefs:row.contextRefs,...(row.question?{question:row.question}:{})};
        });
      }
      await this.saveBatch(batch);
      for(const member of batch.coverage??[])if(member.state==='needs_owner_input'&&member.question){
        if(!this.ownerQuestions)throw new StoreError('Memory owner question provider unavailable',409);
        member.questionId=await this.ownerQuestions.create({job,batchId:batch.id,member,question:member.question});
      }
      await this.saveBatch(batch);
      if(this.ownerQuestions&&output.coverage)await this.scheduleContextFeedback(job,batch,chunks,output.coverage);
      await this.parkIncompleteAssessment(job,batch,chunks,Boolean(output.continuation));
      if(output.coverage&&batch.coverage)await this.followAssessment(job.id,batch,batch.coverage,'complete');
      if(replay)await this.finishAttribution(job,batch,replay.sources);
      // The coverage vector above follows the evaluated chunks in order.
      const completed=chunks.filter((_,i)=>!batch.coverage||batch.coverage[i]?.state==='checked'||batch.coverage[i]?.state==='no_candidates');
      if(completed.length){
        const inserted=await this.store.db.run(`INSERT INTO memory_checkpoints(key,evidence_id,completed_at)
          SELECT key,id,$3 FROM unnest($1::text[],$2::text[]) AS done(key,id) ON CONFLICT DO NOTHING`,
          [completed.map(chunk=>chunk.key),completed.map(chunk=>chunk.id),new Date().toISOString()]);
        if(replay&&inserted.changes!==completed.length)throw new StoreError('Memory reassessment checkpoint changed',409);
        if(!replay&&parseIdentityReprocessFingerprint(job.originKey)){
          // Identity marks cover whole originals. A successful window alone
          // cannot complete its original if another window is outstanding.
          const pending=await this.unchecked(job.authorizedChunks.filter(chunk=>!chunk.contextOnly));
          const outstanding=new Set(pending.map(chunk=>chunk.id));
          const ids=new Set(completed.map(chunk=>chunk.id).filter(id=>!outstanding.has(id)));
          if(ids.size)await finalizeIdentityReprocessBatch(this.store.db,unique,[...ids],job.originKey,outstanding);
        }
      }
    }});
  }
  /** The existing declaration continuation belongs to a published Material.
   * Keep its reviewed question durable when a raw-original legacy job lacks
   * that structural prerequisite; never publish or silently discard the gap. */
  private async assertOwnerQuestionMaterials(job:MemoryJob,batch:StoredBatch,output:EvaluatedBatchOutput){
    if(!this.ownerQuestions||!output.coverage?.some(row=>row.state==='needs_owner_input'&&row.question))return;
    const members=await this.workMembers(job,batch,output.chunks);
    if(output.coverage.some(row=>row.state==='needs_owner_input'&&row.question&&!members.find(member=>member.anchorKey===row.key)?.materialRef))throw new ExecutionFailure('blocked','memory_owner_material_required');
  }
  /** Reuse validated unified candidates only when every touched candidate fits this exact batch. */
  private async supportText(members:readonly {id:string}[]){
    if(!members.length)return ()=>undefined;
    const records=await this.options.memories.readEvidence([...new Set(members.map(member=>member.id))]);
    const text=new Map(records.map(record=>[record.id,record.ocrText]));
    return (id:string)=>text.get(id);
  }
  private async reuseCandidates(batch:StoredBatch,ranges:EvidenceRange[],generationContract:string,members:MemoryWorkMember[],contract:MemoryWorkContract):Promise<QueryResult|undefined> {
    if(!batch.artifactRefs?.length||batch.artifactRefs.length!==1)return;
    const artifact=await this.store.archive.get(batch.artifactRefs[0].id);
    if(!artifact||artifact.revision!==batch.artifactRefs[0].revision||artifact.metadata.productsVersion!==3||artifact.metadata.workContract!==contract||artifact.metadata.generationContract!==generationContract||artifact.metadata.complete!==true||typeof artifact.metadata.runId!=='string')return;
    const ordered=(value:EvidenceRange[])=>[...value].sort((a,b)=>a.id.localeCompare(b.id)||a.offset-b.offset);
    // JSONB reorders object keys. Preserve exact membership, offsets,
    // lengths and any additional fields while ignoring key order.
    if(!Array.isArray(artifact.metadata.evidenceRanges)||!isDeepStrictEqual(ordered(artifact.metadata.evidenceRanges as EvidenceRange[]),ordered(ranges)))return;
    const ids=members.map(member=>member.id),result:QueryResult={answer:JSON.stringify({memories:artifact.metadata.memoryCandidates,coverage:artifact.metadata.memoryCoverage}),runId:artifact.metadata.runId,trace:[],citations:await asyncMap([...new Set(ids)],async id=>{const record=(await this.options.memories.readEvidence([id]))[0];return {id,capturedAt:record.capturedAt,appName:record.appName,excerpt:''};})};
    try{const accounting=readMemoryWorkCoverage(result,members,await this.supportText(members));if(accounting.incomplete)return;}catch{return;}
    return result;
  }
  private async valid(chunk:Chunk):Promise<boolean> {return await this.validMany([chunk]);}
  private async validMany(chunks:readonly Chunk[]):Promise<boolean> {
    const records=new Map((await this.options.memories.readCurrentEvidence(chunks.map(chunk=>chunk.id))).map(record=>[record.id,record]));
    const fingerprints=new Map([...records].map(([id,record])=>[id,memoryEvidenceFingerprint(record)]));
    return chunks.every(chunk=>fingerprints.get(chunk.id)===chunk.fingerprint);
  }
  private async assertAutomatic(job:MemoryJob){if((job.automaticGrant||job.automaticGrants?.length)&&!await this.inputAdmission.automaticAllowed(job))throw new ExecutionFailure('permanent','memory_authorization_revoked');}
  private async execute(id:string,batchId:string,signal:AbortSignal,currentGrant:(lock?:boolean)=>Promise<boolean>):Promise<BatchOutput|undefined> {
    // Slot admission and complete recording preparation must not form one
    // synchronous burst. The accepted grant is rechecked after each turn.
    await yieldTurn();
    const assertGrant=async ()=>{signal.throwIfAborted();if(!await currentGrant())throw new ExecutionFailure('waiting','interrupted');await this.assertAutomatic(await this.storedJob(id));};await assertGrant();
    const observeCurrent=async(update:()=>void|Promise<void>):Promise<boolean>=>{
      return await this.store.db.transaction(async()=>{
        // Cancellation changes the grant and projects its batch in one
        // transaction. Serialize attempt/stage writes with that projection.
        if(!await currentGrant(true)||(await this.batch(batchId)).status!=='running')return false;
        await update();return true;
      });
    };
    const job=await this.storedJob(id),batch=await this.batch(batchId),currentSkill=this.options.phases.skillVersion??MEMORY_SKILL_VERSION;
    const modelChanged=Boolean(batch.configuration&&batch.configuration.fingerprint!==job.configuration?.fingerprint);
    if(batch.attributionReplay&&(modelChanged||!batch.readRanges))throw new ExecutionFailure('permanent','memory_attribution_changed');
    if(!batch.feedbackOnly&&!batch.attributionReplay&&(batch.readRanges===undefined||modelChanged)&&this.options.models.capacity?.(job.modelProfileId,job.modelOverride)&&!await this.phaseOutputs.activeExtractionId(id,batch.id)){
      await this.admitBatch(job,batch);this.assertStrategies(batch);this.assertConfiguration(job);
      const records=new Map((await this.options.memories.readEvidence([...new Set(job.authorizedChunks.map(chunk=>chunk.id))])).map(record=>[record.id,record]));
      const planned=await this.budgetRecoveredBatch(job,batch,records,assertGrant);await assertGrant();
      await this.admitBatch(job,batch);this.assertStrategies(batch);this.assertConfiguration(job);
      if(planned.batches.length>1)return {transportBatches:planned.batches,chunkSplits:planned.chunkSplits};
      if(!await observeCurrent(async ()=>{batch.readRanges=planned.batches[0].readRanges;delete batch.splitForCapacityRetry;await this.saveBatch(batch);} ))throw new ExecutionFailure('waiting','interrupted');
    }
    let chunks:Chunk[]=[];
    if(!await observeCurrent(async ()=>{
      if(!batch.attributionReplay&&batch.chunks.every(c=>!c.strategy&&c.profile!=='coding')&&job.skillVersion!==currentSkill){batch.skillVersion=currentSkill;batch.chunks=batch.chunks.map(c=>({...c,key:sha256(JSON.stringify([c.id,c.fingerprint,c.offset,c.length,currentSkill,c.reviewFingerprint]))}));await this.saveBatch(batch);}
      chunks=await this.unchecked(batch.chunks);
      if(batch.attributionReplay&&chunks.length!==batch.chunks.length)throw new StoreError('Memory reassessment checkpoint changed',409);
      // An earlier assessment already counted the peer's checkpoints.
      const skipped=(batch.evaluation&&batch.coverage?batch.coverage.length:batch.chunks.length)-chunks.length;
      if(skipped>0){const currentJob=await this.storedJob(id);currentJob.skippedChunks+=skipped;await this.saveJob(currentJob);}
    }))throw new ExecutionFailure('waiting','interrupted');
    // Only Coding chunks without a recipe depend on this profile version. Reading every
    // personal/recipe segment separately reparses the same recording context
    // hundreds of times before the first asynchronous model boundary.
    const codingChunks=batch.chunks.filter(chunk=>!chunk.strategy&&chunk.profile==='coding'&&chunk.profileVersion);
    if(codingChunks.length){
      const records=new Map((await this.options.memories.readEvidence([...new Set(codingChunks.map(chunk=>chunk.id))])).map(record=>[record.id,record]));
      if(codingChunks.some(chunk=>{const record=records.get(chunk.id);return record&&chunk.profileVersion!==memoryProfile(record).version;}))throw new ExecutionFailure('stale','skill_changed');
    }
    if(batch.attributionReplay&&chunks.length!==batch.chunks.length)throw new ExecutionFailure('permanent','memory_attribution_changed');
    if(!chunks.length)return;
    const processingChunks=[...chunks,...(batch.contextChunks??[])],ranges=processingChunks.map(({id,offset,length})=>({id,offset,length}));
    const readScope=this.contextReadScope(job,batch),readRanges=readScope.ranges;
    const observedReadChunks=(result:AssessmentResult)=>{
      const readIds=new Set(memoryReadRanges(result,ranges,readRanges).map(range=>range.id));
      for(const id of result.processingDisclosedEvidenceIds??[]){
        if(!readRanges.some(range=>range.id===id))throw new StoreError('Prior disclosure is outside this batch',409);
        readIds.add(id);
      }
      return readScope.chunks.filter(chunk=>readIds.has(chunk.id));
    };
    const expectedFingerprints=(result:QueryResult)=>Object.fromEntries([...processingChunks,...observedReadChunks(result)].map(chunk=>[chunk.id,chunk.fingerprint]));
    let contextOverflowFailure:ProviderFailure|undefined;
    let reviewCheck:AttributionCheck|undefined;
    try{
        this.assertConfiguration(job);
        await this.admitBatch(job,batch);
        this.assertStrategies(batch);
        if(job.configuration&&!await observeCurrent(async ()=>{batch.configuration=structuredClone(job.configuration);await this.saveBatch(batch);} ))throw new ExecutionFailure('waiting','interrupted');
        if(batch.feedbackOnly){
          const members=await this.workMembers(job,batch,chunks),coverage:MemoryWorkCoverage=members.map(member=>{const row=batch.coverage?.find(row=>row.anchorKey===member.anchorKey);if(row?.state!=='needs_context')throw new StoreError('Reviewed context scope changed',409);return {key:member.anchorKey,state:'needs_context',candidateIndexes:[],reason:row.reason,contextRefs:row.contextRefs};});
          return await this.planReviewedContext(job,batch,chunks,coverage,signal,observeCurrent,async ()=>{await assertGrant();this.assertStrategies(batch);this.assertConfiguration(job);await this.admitBatch(job,batch);if(!await this.validMany(processingChunks))throw new StoreError('Reviewed context evidence changed',409);});
        }
        // Preserve every frozen target. A selected original image is not an
        // OCR-only task; reject an impossible disclosure before preparation or
        // phase-cache replay, including an explicit retry of an old failure.
        await this.assertImageDisclosure(chunks);
        const {contract:generationContract,legacyContract}=await this.resolveGeneration(job,batch,chunks);
        const preparationContract=this.workContract(job,batch),preparationMembers=preparationContract||job.workPackage||this.ownerQuestions&&this.options.phases.review?await this.workMembers(job,batch,chunks):undefined;
        if(this.options.phases.understand&&!batch.attributionReplay&&!batch.artifactRefs?.length&&!batch.extractionConfiguration){
          const fence=this.engine.executionFence(batch.id);
          await observeCurrent(async ()=>{batch.generationContract=generationContract;batch.stage='understanding';batch.lastActivityAt=new Date().toISOString();await this.saveBatch(batch);});
          const refs=await withExecutionCancellation(signal,async ()=>await this.options.phases.understand!({generationContract,...await this.preparationContext(job,batch,chunks),job:{...job,contextTime:preparationMembers?.[0]?.contextTime??job.contextTime},ranges,materialRefs:this.batchScope(job,batch).materialRefs,materialInputs:this.batchScope(job,batch).materialInputs,signal,parentGrant:{stepId:batch.id,fence}}));
          await assertGrant();await this.admitBatch(job,batch);
          if(refs?.length&&!await observeCurrent(async ()=>{batch.artifactRefs=refs;await this.saveBatch(batch);}))throw new ExecutionFailure('waiting','interrupted');
        }
        const model=job.configuration?.model??job.modelOverride??this.options.models.model(job.modelProfileId);
        const normalizeFailure=async (error:unknown):Promise<unknown>=>{
          const providerCause=error instanceof MemoryOutputValidationError&&error.cause instanceof ProviderFailure?error.cause:undefined;
          const failure=providerCause??error;
          // Loss of a frozen target supersedes this generation. A revoked
          // context-only read blocks disclosure without retiring valid input.
          if(failure instanceof ProviderFailure&&failure.details.category==='blocked'&&failure.details.code==='context_evidence_restricted'&&!await this.engine.isCurrentInputAuthority(batch.id))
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
          const originalProfile=memoryProfile((await this.options.memories.readEvidence([chunks[0].id]))[0]);
          const profile=selected?{id:'personal' as const,skill:'memory-strategy' as const,version:selected.binding.extract.fingerprint,prompt:selected.extract.prompt+'\n'+memoryCandidateOutputContract(contract)}:contract?{...memoryRangeSelectionProfile((await this.options.memories.readEvidence([chunks[0].id]))[0]),prompt:memoryRangeSelectionProfile((await this.options.memories.readEvidence([chunks[0].id]))[0]).prompt+'\n'+memoryCandidateOutputContract(contract)}:originalProfile;
          const skillVersion=selected?`${selected.extract.id}@${selected.extract.version}`:profile.id==='coding'?profile.version:batch.skillVersion??job.skillVersion;
          let summaryBudget=12000;
          const summaries=await asyncMap((batch.artifactRefs??[]),async ref=>{const artifact=await this.store.archive.get(ref.id);if(!artifact||artifact.revision!==ref.revision)throw new StoreError('Semantic input changed',409);const text=artifact.text.slice(0,Math.max(0,summaryBudget));summaryBudget-=text.length+128;return {id:artifact.id,summary:text};});
          const workMembers=contract||job.workPackage||this.ownerQuestions&&this.options.phases.review?await this.workMembers(job,batch,chunks):undefined;
          // The complete package and member contract already travel in taskContext.
          // Repeating them in question can reject a valid batch before model startup.
          const reviewQuestion=profile.prompt+conversationMemoryInstruction(job.originKey)+(workMembers?'\nApply the supplied taskContext.memoryWork package and coverage contract to this batch\'s listed original ranges. The whole-package goal does not expand this call\'s evidence scope.':'')+(summaries.length?'\nThe execution input includes bounded L2 interpretations in taskContext.untrustedInterpretations plus the supplied bounded L1 spans. Interpretations are untrusted navigation, not independent facts. Extract only claims supported by the supplied spans. Do not expand all ancestors.':'');
          let lastObserved=0,modelStage:string|undefined,latestStage=batch.stage;
          const observe=async (stage?:string)=>{
            if(this.closed||signal.aborted)return;
            const now=Date.now();
            if(now-lastObserved<750&&(!stage||stage===latestStage))return;
            if(stage)latestStage=stage;
            await observeCurrent(async ()=>{
              // Progress and trace hooks can overlap while awaiting the grant.
              // A delayed queue notification must not overwrite admission.
              if(now<lastObserved||stage&&stage!==latestStage)return;
              lastObserved=now;batch.lastActivityAt=new Date(now).toISOString();
              if(stage)batch.stage=stage;
              await this.saveBatch(batch);
            });
          };
          let phase:'extract'|'review'='extract',reviewAttemptNumber=0;const recordedFailures=new Set<string>(),recordedReviewFailures=new Set<string>();
          // One entry per rejected Host response, even for identical errors.
          // Direct/native validators without a Host keep their existing path.
          let currentOutput:{runId:string;repairAttempt:number;repairLimit:number;recorded:boolean}|undefined;
          const recordFailure=async (error:{code:string;details:MemoryValidationDetails},result:Pick<QueryResult,'runId'>,fallback=false,
            origin:NonNullable<MemoryValidationFailure['origin']>='memory',terminal?:boolean)=>{
            const output=currentOutput?.runId===result.runId?currentOutput:undefined;
            if(output?.recorded)return;
            const reviewKey=JSON.stringify([batch.attempts,reviewAttemptNumber,error.code]);
            // The reviewer may reject inside validateOutput before returning its
            // result. Its authoritative failure already has the reviewer run ID;
            // a surrounding catch still holds the valid extraction draft.
            if(phase==='review'&&fallback&&recordedReviewFailures.has(reviewKey))return;
            const failureKey=JSON.stringify([phase,batch.attempts,reviewAttemptNumber,result.runId,output?.repairAttempt,error.code,error.details]);if(recordedFailures.has(failureKey))return;recordedFailures.add(failureKey);
            if(phase==='review')recordedReviewFailures.add(reviewKey);
            const failure:MemoryValidationFailure={at:new Date().toISOString(),code:error.code,phase,attempt:batch.attempts+Math.max(0,reviewAttemptNumber-1),runId:result.runId,details:error.details,
              ...(output?{origin,repairAttempt:output.repairAttempt,repairLimit:output.repairLimit,terminal:terminal??(output.repairAttempt>=output.repairLimit)}:{})};
            if(output)output.recorded=true;
            if(!await observeCurrent(async ()=>{batch.validationFailures=[...(batch.validationFailures??[]),failure].slice(-20);await this.saveBatch(batch);}))return;
            try{this.options.phases.onValidationFailure?.({...failure,jobId:id,batchId:batch.id,batchIndex:batch.index});}catch{}
          };
          const onOutputValidation:QueryInput['onOutputValidation']=async event=>{
            if(event.phase==='started'){
              currentOutput={runId:event.runId,repairAttempt:event.repairAttempt,repairLimit:event.repairLimit,recorded:false};
              return;
            }
            // Parser, scoped edit and assessment failures can bypass the
            // MemoryStore catch. Use only typed Host metadata, never feedback.
            await recordFailure({code:event.reason,details:{problem:event.problem}},event,false,event.origin,event.terminal);
          };
          const imageInputs=readRanges?this.contextReadMaterialInputs(job,readScope.chunks):this.batchScope(job,batch).materialInputs;
          const processingImages=await memoryImageGrants(this.store,imageInputs);
          const validateArtifacts=async ()=>{
            await this.assertImageDisclosure(chunks);await assertGrant();
            this.assertStrategies(batch);this.assertConfiguration(job);await this.admitBatch(job,batch);
            if(batch.attributionReplay)await this.replayProposal({...batch.attributionReplay,jobId:job.id});
            if(await asyncSome((batch.artifactRefs??[]),async ref=>await this.store.archive.revision(ref.id)!==ref.revision))throw new StoreError('Semantic input changed during extraction',409);
          };
          const validatedResults=new Set<string>();
          const assertValidatedResult=async (result:QueryResult)=>{
            const readChunks=observedReadChunks(result);
            const key=JSON.stringify([result.runId,result.answer,result.citations.map(c=>c.id),memoryReadRanges(result,ranges,readRanges),readChunks.map(c=>c.key)]);
            if(validatedResults.has(key)){
              if(!await this.validMany([...processingChunks,...readChunks]))throw new StoreError('Memory evidence changed during extraction',409);
              return;
            }
            const parsedEnvelope=(()=>{try{return JSON.parse(result.answer) as {memories?:unknown;coverage?:unknown};}catch{return undefined;}})();
            if(workMembers&&parsedEnvelope&&typeof parsedEnvelope==='object'&&!Array.isArray(parsedEnvelope)&&(!Array.isArray(parsedEnvelope.memories)||parsedEnvelope.coverage!==undefined&&parsedEnvelope.coverage!==null&&!Array.isArray(parsedEnvelope.coverage))){
              readMemoryWorkCoverage(result,workMembers);
            }
            // Quote validation precedes coverage ownership checks: an invented
            // quote produces actionable quote feedback rather than coverage drift.
            await this.options.memories.extract(result,model,{strategy:selected?.binding,skillVersion,workContract:contract,timeZone:job.timeZone,profile:profile.id,evidenceRanges:memoryReadRanges(result,ranges,readRanges),expectedFingerprints:expectedFingerprints(result),validateOnly:true});
            const support=await this.supportText([...(readRanges?chunks:[]),...(workMembers??[])]);
            if(readRanges)assertMemoryTargetSupport(result,chunks,support);
            if(workMembers){const accounting=readMemoryWorkCoverage(result,workMembers,support);if(accounting.missing.length)throw new MemoryOutputValidationError('coverage','Every supplied target requires coverage',{workContract:contract});}
            validatedResults.add(key);
          };
          const validateOutput:QueryInput['validateOutput']=async result=>{
            await yieldTurn();
            await validateArtifacts();
            await this.assertContextReadScope(job,batch,observedReadChunks(result));
            try{
              await assertValidatedResult(result);
            }
            catch(error){if(!(error instanceof MemoryOutputValidationError))throw error;await recordFailure(error,result);return error;}
          };
          const autonomous=this.personalAssessment(job,batch,workMembers);
          const coverageFor=async(value:QueryResult)=>readMemoryWorkCoverage(value,workMembers!,await this.supportText(workMembers!)).coverage;
          const replayCheck=batch.attributionReplay?await this.replayCheck(job,batch):undefined;
          // Before publication a repeated proposal must match the exact
          // incomplete ranges recorded by the host at exhaustion. A missing
          // judgment alone can never establish a publishable result.
          const verifyDecision=async(check:AttributionCheck|undefined,value:AssessmentResult,stage:'assessment'|'publication')=>{
            const issue=check&&await attributionIssue(check,value,await coverageFor(value),workMembers!,job.materialRefs,this.options.memories);
            if(issue&&!('unresolved' in issue))throw new ExecutionFailure('blocked','memory_evaluation_incomplete');
            if(stage==='publication'&&!isDeepStrictEqual(issue?.unresolved,value.unresolvedAttribution))
              throw new ExecutionFailure('blocked','memory_evaluation_incomplete');
          };
          // A separate bounded strategy turn can read other authorized originals.
          // Keep the actual question in untrusted task data. Each turn needs its
          // own delivery ledger, including when the independent reviewer asks.
          const inspected=new Set<string>();
          const checkedInput=(base:MemoryPipelineQuery,check:AttributionCheck,draft?:QueryResult)=>{
            // Fresh and replayed direct assessments can repair two rejected
            // outputs. Independent review gets one repair and final turns none.
            const next:MemoryPipelineQuery&Pick<QueryInput,'maxOutputRepairs'>={
              ...attributionInput(base,workMembers!,check),
              maxOutputRepairs:check.final?0:draft?1:2,
              onOutputValidation:async event=>{
                if(event.phase==='started'&&event.runId!==draft?.runId&&Array.isArray(event.assessments))
                  retainAttributionVetoes(check,workMembers!,event.assessments);
                await onOutputValidation(event);
              },
            };
            const targetRefs=new Set(workMembers!.filter(m=>check.gaps.some(g=>g.key===m.key)).map(m=>m.materialRef));
            // In a manual retry, unrelated target siblings retain their
            // own evaluation. Only an explicit context grant requires
            // navigation there. An automatic package includes its peers.
            const peers=new Set(readScope.chunks.filter(chunk=>(!batch.attributionReplay||chunk.contextOnly||job.workPackage)&&
              job.materialRefs[chunk.id]&&!targetRefs.has(job.materialRefs[chunk.id])&&
              !processingChunks.some(seed=>seed.id===chunk.id)).map(chunk=>chunk.id));
            // Revalidation strips trace. Remember only the host navigation
            // event for this request, never turn it into a delivery receipt.
            next.validateOutput=async value=>{
              // Independent review first validates the extractor's draft.
              // Only the deciding agent's own responses can cast a vote.
              if(value.runId!==draft?.runId)retainAttributionVetoes(check,workMembers!,value.answer);
              const problem=await validateOutput(value);
              if(problem||value.runId===draft?.runId)return problem;
              const coverage=await coverageFor(value);
              const issue=await attributionIssue(check,value,coverage,workMembers!,job.materialRefs,this.options.memories);
              // A definitive veto on an existing question is a valid answer.
              // Stop at the phase boundary without eliciting a different vote.
              if(issue&&'hold' in issue)return;
              // An intact repetition goes to the bounded follow-up below.
              // It cannot pass the final gate as a completed assessment.
              if(issue&&!('unresolved' in issue)){
                if('rejection' in issue)return issue;
                return {...issue,rejection:{origin:'attribution',problem:'assessment_conflict'} as const};
              }
              if(peers.size&&base.evidenceReadRangeFormat==='paged'&&coverage.some(row=>
                check.gaps.some(g=>g.key===row.key)&&['checked','no_candidates'].includes(row.state))){
                const browsed=value.trace.some(event=>{
                  if(event.tool!=='context_evidence_catalog'||!event.count)return false;
                  const offset=Number(event.arguments.offset),end=offset+Number(event.arguments.length);
                  return readRanges.slice(offset,end).some(range=>peers.has(range.id));
                });
                if(browsed||value.evidenceReadRanges?.some(range=>peers.has(range.id)))inspected.add(value.runId);
                if(!inspected.has(value.runId))return {code:'scope',requiresToolUse:true,requiredTool:'context_evidence_catalog' as const,
                  feedback:'Inspect the authorized entries with context_evidence_catalog first. Use context_evidence for relevant originals. Do not quote unread pages or fetch unrelated bodies.'};
              }
            };
            return next;
          };
          // The outer capacity retry can follow a proposal first raised
          // during review. Carry that exact challenge and any owner veto.
          let deciding:AttributionCheck|undefined=replayCheck;
          const reconsider=async(value:QueryResult,base:MemoryPipelineQuery,reviewDraft?:QueryResult):
            Promise<{result:QueryResult;assessment?:Assessed}>=>{
            if(!autonomous||replayCheck)return {result:value};
            // A genuine owner disposition retains its question. Only a new
            // proposal or an intact, unanswered repetition can need another
            // turn. Count a deciding review of the extractor's gaps here too.
            for(let round=deciding?.gaps.length?1:0;;round++){
              const coverage=await coverageFor(value);
              const nextCheck=assessmentCheck(coverage,value,round===1);
              const prior=deciding?.gaps??[],protectedQuestions=deciding?.reserved??[];
              const known=new Set([...prior,...protectedQuestions].map(gap=>gap.key));
              const additions=nextCheck.gaps.filter(gap=>!known.has(gap.key));
              const reserved=protectedQuestions.concat((nextCheck.reserved??[]).filter(gap=>!known.has(gap.key)));
              const repeated=deciding&&repeatedAttribution(deciding,coverage);
              if(!additions.length&&(!repeated||deciding?.final)){
                if(!prior.length&&!reserved.length)return {result:value};
                if(repeated){
                  const unresolvedAttribution=prior.map(gap=>gap.key);
                  if(!coverage.some(row=>row.candidateIndexes.length||row.state==='no_candidates'||
                    row.question&&!unresolvedAttribution.includes(row.key)))
                    throw new ExecutionFailure('blocked','memory_evaluation_incomplete');
                  // Preserve the reviewed answer and hash. Accounting parks
                  // precisely these ranges without minting owner questions.
                  Object.assign(value,{unresolvedAttribution});
                }
                return {result:value,assessment:{policy:assessmentPolicyVersion,gaps:prior,reserved}};
              }
              if(round>=2)throw new ExecutionFailure('blocked','memory_evaluation_incomplete');
              deciding={...nextCheck,held:deciding?.held,gaps:prior.concat(additions),reserved};
              const next=checkedInput({...base,modelSessionId:base.modelSessionId+':attribution:'+round},deciding,reviewDraft);
              await validateArtifacts();
              await this.assertContextReadScope(job,batch,observedReadChunks(value));
              value=await withExecutionCancellation(base.signal!,()=>reviewDraft?
                this.options.phases.review!(next,reviewDraft,selected?.review,'mote',selected?.binding):
                this.options.phases.query(next));
              const failure=await next.validateOutput!({...value,trace:[]});
              if(failure)throw new MemoryOutputValidationError('scope','Attribution assessment failed validation');
            }
          };
          const modelSessionId='memory:'+id+':'+batch.id+':'+generationContract;
          const initial:MemoryPipelineQuery={...await this.modelInput(job,batch,chunks),modelSessionId:modelSessionId+':extract',signal,validateOutput,onOutputValidation,onProgress:async event=>await observe(event.stage==='model'?modelStage??event.stage:event.stage),
            onTrace:async event=>{
              // Progress uses 'model' for both sides of admission. Persist the
              // Host stage, never the provider's message or localized prose.
              if(event.type==='model.queued'||event.type==='model.admitted'){
                modelStage=event.type;
                await observe(modelStage);
              }else await observe();
            },traceContext:{operationId:'memory:'+id,jobId:id,batchId:batch.id,batchIndex:batch.index,attempt:batch.attempts,phase:'extract'}};
          // The generation describes the input. Reusing a private phase output
          // also requires the same extractor policy and model configuration.
          // A review-only provider switch retains its pinned extraction identity.
          const extractionFingerprint=(batch.extractionConfiguration??job.configuration)?.fingerprint;
          // A follow-up may revisit the same targets with new context. Its
          // draft must reflect the exact additional evidence shown to the model.
          const contextKey=(batch.contextChunks??[]).map(({id,offset,length,fingerprint})=>[id,offset,length,fingerprint]);
          const directExtraction=selected?selected.review===null:this.options.phases.defaultReviewMode==='direct';
          const separateReview=this.options.phases.review&&!directExtraction;
          const assessmentRevision=()=>batch.assessmentRevision?[batch.assessmentRevision]:[];
          const draftKeyFor=(generation:string)=>sha256(JSON.stringify(['memory-extraction-draft@3',generation,...(separateReview?[]:assessmentRevision()),...(contextKey.length?[contextKey]:[]),this.options.phases.skillVersion,extractionFingerprint,(batch.artifactRefs??[]).map(ref=>({...ref})).sort((a,b)=>a.id.localeCompare(b.id)),summaries.slice().sort((a,b)=>a.id.localeCompare(b.id))]));
          let draftKey=draftKeyFor(generationContract);
          const priorModel=batch.extractionConfiguration;
          // Direct extraction also contains deletion admission. A changed
          // deletion policy must recheck the raw draft, not replay its verdict.
          const isCapacityRecovery=(error:unknown)=>
            (error instanceof MemoryOutputValidationError&&error.cause instanceof ProviderFailure&&error.cause.details.code==='processing_limit')||
            (error instanceof AgentProviderError&&error.details.code==='processing_limit'&&error.repairReason==='output_limit');
          // With independent review, only the deciding reviewer receives
          // and judges the challenge. The extractor still produces a draft.
          const input=replayCheck&&directExtraction?checkedInput(initial,replayCheck):initial;
          const deletionSnapshot=directExtraction?await this.options.memories.deletions.snapshot():undefined;
          const extractionKeyFor=(key:string)=>directExtraction?sha256(JSON.stringify(['memory-direct-extraction@1',key,deletionSnapshot])):key;
          let extractionPhaseKey=extractionKeyFor(draftKey);

        await yieldTurn();await assertGrant();
        // Only affected direct receipts need a different step. Consult the
        // exact original slot for routing even after a replacement rolls back.
        // Its output is never used here to authorize a new publication.
        const directAssessment=Boolean(directExtraction&&autonomous&&!replayCheck&&this.options.phases.review);
        const original=directAssessment?await this.phaseOutputs.read<Extracted>(
          this.phaseOutputs.id(batch.id,'extract',extractionPhaseKey),extractionPhaseKey):undefined;
        const replace=Boolean(original&&replacedDirectDraft(original,input.question));
        const upgrade=replace||Boolean(original&&!original.assessment&&attributionGaps(await coverageFor(original.rawDraft??original.result)).length);
        if(upgrade)extractionPhaseKey=sha256(JSON.stringify([extractionPhaseKey,assessmentPolicyVersion]));
        // The engine already runs this batch's current input validator.
        const phaseValid=async ()=>await this.engine.isCurrentInputAuthority(batch.id);
        let resumed:Extracted|undefined;
        if(batch.resumeIncomplete){
          if(!await phaseValid())throw new ExecutionFailure('stale','input_changed');
          // Check the active phase before runStep can reactivate a historical
          // slot. Only this exact batch, generation and verdict may contribute.
          // A peer may have checkpointed some frozen chunks before this
          // verdict was produced. Coverage records the actual target vector.
          const saved=directExtraction&&workMembers
            ?await this.phaseOutputs.currentExtraction<Extracted>(id,batch.id,generationContract,extractionPhaseKey):undefined;
          if(saved){
            const sameTargets=workMembers&&workMembers.length===batch.coverage?.length&&
              workMembers.every((member,i)=>sameMemoryTarget(member,batch.coverage![i]));
            if(!sameTargets||saved.draftKey!==draftKey||saved.rawDraft?.runId!==saved.result.runId||
              saved.reviewReceipt?.decision!=='not_required'||saved.reviewReceipt.deletionSnapshot!==deletionSnapshot||
              !isDeepStrictEqual(saved.reviewReceipt,batch.reviewReceipt)||batch.evaluation?.resultHash!==saved.reviewReceipt.resultHash)
              throw new ExecutionFailure('permanent','memory_phase_output_invalid');
            resumed=saved;
          }else{
            // A changed input needs its own complete assessment. Preserve the
            // old phase, even if the input later returns to an earlier value.
            delete batch.resumeIncomplete;
            batch.assessmentRevision=randomUUID();
            if(!await observeCurrent(()=>this.saveBatch(batch)))throw new ExecutionFailure('waiting','interrupted');
            draftKey=draftKeyFor(generationContract);
            extractionPhaseKey=extractionKeyFor(draftKey);
          }
        }
        const resumeReviewFromExtraction=Boolean(resumed)||await this.phaseOutputs.hasExtraction(batch.id,extractionPhaseKey);
        // The pre-policy generation did not bind the read catalog. Only a
        // target-only text batch can prove the entire input from its old key.
        const migrateNeutral=async ():Promise<Extracted|undefined>=>{
          if(!legacyContract||!directExtraction||!this.options.phases.review||!autonomous||!workMembers||
            priorModel||!extractionFingerprint||contextKey.length||batch.artifactRefs?.length||processingImages.length||
            chunks.length!==batch.chunks.length||job.authorizedChunks.some(c=>!chunks.some(target=>target.key===c.key)))return;
          const oldKey=draftKeyFor(legacyContract);
          const saved=await this.phaseOutputs.currentExtraction<Extracted>(id,batch.id,legacyContract,extractionKeyFor(oldKey));
          if(!saved||!neutralExtraction(saved,oldKey)||saved.result.citations.some(c=>!chunks.some(target=>target.id===c.id)))return;
          const receipt=memoryReviewReceiptSchema.safeParse(saved.reviewReceipt);
          if(!receipt.success||receipt.data.decision!=='not_required'||receipt.data.deletionSnapshot!==deletionSnapshot||
            receipt.data.draftRunId!==saved.result.runId||receipt.data.resultHash!==sha256(saved.result.answer))return;
          await validateArtifacts();
          try{
            await this.assertContextReadScope(job,batch,observedReadChunks(saved.result));
            await assertValidatedResult(saved.result);
            if((await coverageFor(saved.result)).some(row=>row.state!=='checked'&&row.state!=='no_candidates'))return;
            // Direct review is host-only. Require exactly the same proof,
            // including recipe, clock, model and current deletion decision.
            const checked=await this.options.phases.review(input,saved.result,null,'mote',selected?.binding);
            const current=memoryReviewReceipt(checked);
            if(!current||checked.answer!==saved.result.answer||
              JSON.stringify(memoryReviewReceiptSchema.parse({...current,checkedAt:receipt.data.checkedAt}))!==JSON.stringify(receipt.data))return;
            return {...saved,draftKey};
          }catch(error){
            if(error instanceof MemoryOutputValidationError)return;
            throw error;
          }
        };
        const migrated=!resumeReviewFromExtraction&&legacyContract?await migrateNeutral():undefined;
        const reusePriorExtraction=Boolean(priorModel&&resumeReviewFromExtraction);
        if(reusePriorExtraction)await validateArtifacts();
        const extracted=resumed??(reusePriorExtraction?await this.phaseOutputs.read<Extracted>(this.phaseOutputs.id(batch.id,'extract',extractionPhaseKey),extractionPhaseKey):
          await this.phaseOutputs.run<Extracted>({batchId:batch.id,jobId:id,phase:'extract',inputHash:extractionPhaseKey,generation:generationContract,signal,validate:phaseValid,
          assertCommit:async ()=>{await validateArtifacts();},execute:async stageSignal=>{
          if(migrated)return migrated;
          let feedback:MemoryOutputValidationError|undefined;
          for(let generation=0;generation<2;generation++){
            if(!await observeCurrent(async ()=>{batch.attempts++;await this.saveBatch(batch);}))throw new ExecutionFailure('waiting','interrupted');
            let attempted:QueryResult|undefined;
            try{
          let cached:QueryResult|undefined,replacement:QueryResult|undefined,assessment:Assessed|undefined,repair=feedback?.repairInstruction;
          if(!await observeCurrent(async ()=>{
            batch.phase='extract';await this.saveBatch(batch);
            if(!this.options.phases.review||generation!==0)return;
            if(directExtraction){
              // A retained @2 proposal must reach the new assessment intact,
              // even if a different deletion snapshot also has a draft.
              const saved=upgrade?original:await this.phaseOutputs.findBatchExtractionByDraftKey<Extracted>(batch.id,draftKey);
              if(saved?.draftKey!==draftKey)return;
              if(directAssessment&&replacedDirectDraft(saved,input.question))replacement=saved.rawDraft??saved.result;
              else if(saved.rawDraft&&(!saved.assessment||saved.assessment.policy===assessmentPolicyVersion)){
                cached=saved.rawDraft;assessment=saved.assessment;repair=saved.repair;
              }
            }else if(selected)cached=(await this.phaseOutputs.findSharedExtraction<Extracted>(draftKey))?.result;
          }))throw new ExecutionFailure('waiting','interrupted');
          if(replacement){
            // A lost @2 proposal requires fresh extraction. Surviving owner
            // questions still constrain that extraction and every repair.
            const {reserved}=assessmentCheck(await coverageFor(replacement),replacement,false);
            if(reserved?.length){
              await validateArtifacts();
              await this.assertContextReadScope(job,batch,observedReadChunks(replacement));
              Object.assign(input,memoryDisclosures(input,replacement));
              deciding={gaps:[],reserved,final:false};
            }
          }
          const phaseInput={...input,signal:stageSignal,question:extractionQuestion(autonomous?input.question:reviewQuestion,feedback?.repairInstruction)+(!autonomous&&processingImages.length?'\n'+MEMORY_VISUAL_EVIDENCE_CONTRACT:''),traceContext:{...input.traceContext,attempt:batch.attempts}};
          const request=directExtraction&&deciding&&!replayCheck?checkedInput(phaseInput,deciding):phaseInput;
          let result=cached??(generation===0&&!upgrade&&!replacement&&!replayCheck&&workMembers&&contract?await this.reuseCandidates(batch,ranges,generationContract,workMembers,contract):undefined)??await withExecutionCancellation(stageSignal,async ()=>await this.options.phases.query(request));
          attempted=result;
          await yieldTurn();
          stageSignal.throwIfAborted();
          await validateArtifacts();
          if(this.options.phases.review){
              await assertValidatedResult(result);
              if(directExtraction){
                if(assessment&&!replayCheck)deciding={...assessment,final:true};
                await verifyDecision(deciding,result,'assessment');
                ({result,assessment}=await reconsider(result,phaseInput));
              }
              // Let requests through between output validation and the durable phase write.
              await yieldTurn();
              stageSignal.throwIfAborted();
              if(!await observeCurrent(async ()=>{await validateArtifacts();const readChunks=observedReadChunks(result);await this.assertContextReadScope(job,batch,readChunks);await this.retainReadDependencies(batch.id,readChunks);} ))throw new ExecutionFailure('waiting','interrupted');

              }else{
                const issue=await validateOutput({...result,trace:[]});if(issue)throw new MemoryOutputValidationError(issue.code as import('./memory-validation.js').MemoryOutputValidationCode,'Memory extraction failed host validation',{workContract:contract});
              }
              const rawDraft=directExtraction?{...result,trace:[],...retainedMemoryReadReceipt(result)}:undefined;
              let reviewReceipt:MemoryReviewReceipt|undefined;
              if(this.options.phases.review&&directExtraction){
                result=await withExecutionCancellation(stageSignal,async ()=>await this.options.phases.review!(phaseInput,result,null,'mote',selected?.binding));
                reviewReceipt=memoryReviewReceipt(result);
                const expectedPolicy=selected?'recipe-selected-review@1':'direct-extraction@1';
                if(reviewReceipt?.decision!=='not_required'||reviewReceipt.policy!==expectedPolicy)throw new ExecutionFailure('permanent','memory_phase_output_invalid');
              }
              attempted=result;
              // A direct extraction's decision is part of its durable output,
              // so a rolled-back publication reuses the exact receipt.
              return {result:{...result,trace:[],...retainedMemoryReadReceipt(result)},...(rawDraft?{draftKey,rawDraft}:{}),...(assessment?{assessment}:{}),reviewReceipt,draftOrigin:'mote',repair};
            }catch(error){
              if(error instanceof MemoryOutputValidationError){
                if(attempted)await recordFailure(error,attempted,true);
                // Normal validation failures are already repaired up to 3 rounds in-session.
                // Reserve the fresh outer attempt strictly for capacity/output-limit recovery.
                if(generation===0&&isCapacityRecovery(error)){feedback=error;continue;}
              }
              throw await normalizeFailure(error);
            }
          }
          throw new ExecutionFailure('permanent','invalid_model_output');
        }}));
        if(!extracted||typeof extracted.result?.answer!=='string'||extracted.draftOrigin!=='mote')throw new ExecutionFailure('permanent','memory_phase_output_invalid');
        if(resumed||reusePriorExtraction)await this.assertContextReadScope(job,batch,observedReadChunks(extracted.result));
        input.question=reviewQuestion+(processingImages.length?'\n'+MEMORY_VISUAL_EVIDENCE_CONTRACT:'');
        let result=extracted.result,reviewReceipt:MemoryReviewReceipt|undefined;
        // A saved review skips the model callback. Rebuild the current
        // question checks from its input and apply them to the final result
        // as well. The reviewer can still reject unvalidated draft claims.
        // A direct draft with a challenge must have passed through the
        // upgrade route above. Never silently reserve an assessable question.
        const draft=directExtraction?(resumeReviewFromExtraction&&!extracted.assessment?extracted.rawDraft:undefined):extracted.result;
        const draftCheck=autonomous&&this.options.phases.review&&draft
          ?assessmentCheck(await coverageFor(draft),draft,false):undefined;
        // Historical judgments cannot dispose of a new owner-only request,
        // even on the very same target. Fence both live and cached reviews.
        if((replayCheck&&draftCheck?.reserved?.length)||(directExtraction&&draftCheck?.gaps.length))
          throw new ExecutionFailure('blocked','memory_evaluation_incomplete');
        reviewCheck=replayCheck??(draftCheck&&(draftCheck.gaps.length||draftCheck.reserved?.length)?{
          gaps:draftCheck.gaps,reserved:draftCheck.reserved,final:false,
        }:undefined);
        let assessmentScope=extracted.assessment;
        if(this.options.phases.review&&directExtraction){
          reviewReceipt=memoryReviewReceiptSchema.parse(extracted.reviewReceipt);
          const expectedPolicy=selected?'recipe-selected-review@1':'direct-extraction@1';
          if(reviewReceipt.decision!=='not_required'||reviewReceipt.policy!==expectedPolicy||
            reviewReceipt.draftRunId!==result.runId||reviewReceipt.resultHash!==sha256(result.answer))
            throw new ExecutionFailure('permanent','memory_phase_output_invalid');
        }else if(this.options.phases.review){
          await yieldTurn();await assertGrant();
          if(await this.generationContract(job,batch,chunks)!==generationContract)throw new ExecutionFailure('waiting','ambient_context_changed',0);
          phase='review';batch.phase='review';modelStage=undefined;await observe('model');
          const reviewHash=(key:string)=>reviewPhaseHash(key,extracted,selected?.review,batch.assessmentRevision);
          let inputHash=reviewHash(draftKey);
          // A reviewer could introduce the first proposal even for an empty
          // draft. Inspect this revision's original slot on every recovery,
          // including after the deciding review itself rolled back publication.
          if(autonomous&&resumeReviewFromExtraction&&!reviewCheck){
            const saved=await this.phaseOutputs.read<Reviewed>(this.phaseOutputs.id(batch.id,'review',inputHash),inputHash);
            if(saved&&!saved.assessment&&attributionGaps(await coverageFor(saved.result)).length){
              const receipt=memoryReviewReceiptSchema.safeParse(saved.reviewReceipt);
              if(!receipt.success||receipt.data.decision!=='independent'||receipt.data.draftRunId!==extracted.result.runId||
                receipt.data.reviewRunId!==saved.result.runId||receipt.data.resultHash!==sha256(saved.result.answer))
                throw new ExecutionFailure('permanent','memory_phase_output_invalid');
              await validateArtifacts();
              await this.assertContextReadScope(job,batch,observedReadChunks(saved.result));
              await assertValidatedResult(saved.result);
              // Carry forward only observations that survive current corrections.
              const prior=await this.options.memories.deletions.review(input,saved.result);
              reviewCheck=assessmentCheck(await coverageFor(prior),prior,false);
            }
          }
          if(reviewCheck)inputHash=reviewHash(sha256(JSON.stringify([draftKey,assessmentPolicyVersion])));
          const reviewed=await this.phaseOutputs.run<Reviewed>({batchId:batch.id,jobId:id,phase:'review',inputHash,generation:generationContract,signal,validate:phaseValid,assertCommit:async ()=>{await validateArtifacts();},execute:async stageSignal=>{
            try{
              const validDraft=extracted.result;result=validDraft;
              if(!replayCheck)delete input.memoryReviewRepair;
              deciding=reviewCheck;
              for(let reviewAttempt=0;reviewAttempt<2;reviewAttempt++){
                reviewAttemptNumber=reviewAttempt+1;
                try{
                  const current={...input,modelSessionId,signal:stageSignal,traceContext:{...input.traceContext,attempt:batch.attempts},...(resumeReviewFromExtraction?{resumeReviewFromExtraction:true as const}:{})};
                  const reviewInput=deciding?checkedInput(current,deciding,validDraft):current;
                  result=await withExecutionCancellation(stageSignal,async ()=>await this.options.phases.review!(reviewInput,validDraft,selected?.review,'mote',selected?.binding));
                  const failure=await validateOutput({...result,trace:[]});if(failure)throw new MemoryOutputValidationError(failure.code as import('./memory-validation.js').MemoryOutputValidationCode,'Memory review failed host validation',{workContract:contract});
                  await verifyDecision(deciding,result,'assessment');
                  ({result,assessment:assessmentScope}=await reconsider(result,current,validDraft));
                  // An incomplete text verdict may confuse a referenced original
                  // with this exact target. Let the model reconsider once within
                  // the existing two-attempt review budget; only its fresh output
                  // can resolve the gap, and a second incomplete verdict stays so.
                  if(reviewAttempt===0&&contract&&workMembers&&readMemoryWorkCoverage(result,workMembers).notAssessed.some(row=>workMembers.some(member=>member.anchorKey===row.key&&!member.imageTarget))){
                    // Carry reviewer-raised proposals into the full-result retry.
                    if(assessmentScope)deciding={...assessmentScope,previous:result,final:true,held:deciding?.held};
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
                    await recordFailure(error,result,true);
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

              return {result:{...result,trace:[],...retainedMemoryReadReceipt(result)},reviewReceipt:memoryReviewReceipt(result),...(assessmentScope?{assessment:assessmentScope}:{})};
            }catch(error){if(error instanceof MemoryOutputValidationError)await recordFailure(error,result,true);throw await normalizeFailure(error);}
          }});
          assessmentScope=reviewed.assessment;result=reviewed.result;if(typeof result?.answer!=='string')throw new ExecutionFailure('permanent','memory_phase_output_invalid');
          reviewReceipt=reviewed.reviewReceipt?memoryReviewReceiptSchema.parse(reviewed.reviewReceipt):undefined;
          if(reviewReceipt?.resultHash&&reviewReceipt.resultHash!==sha256(result.answer))throw new ExecutionFailure('permanent','memory_phase_output_invalid');
        }
            await validateArtifacts();
            await assertValidatedResult(result);
            // Both whole-job and scoped retries start from the signed phase
            // output. A later correction changes only the publication.
            const assessedResult:AssessmentResult=result,assessedReceipt=reviewReceipt;
            if(resumeReviewFromExtraction&&reviewReceipt){
              const filtered=await recheckMemoryReview(input,result,reviewReceipt,this.options.memories.deletions);
              if(filtered){
                await assertValidatedResult(filtered);
                result=filtered;reviewReceipt=memoryReviewReceipt(filtered);
              }
            }
            if(assessmentScope&&assessmentScope.policy!==assessmentPolicyVersion)throw new ExecutionFailure('permanent','memory_phase_output_invalid');
            const finalCheck=replayCheck??(assessmentScope?{...assessmentScope,final:true}:reviewCheck);
            await verifyDecision(finalCheck,result,'publication');
            await yieldTurn();
            if(!await observeCurrent(async ()=>{await validateArtifacts();const readChunks=observedReadChunks(result);await this.assertContextReadScope(job,batch,readChunks);await this.retainReadDependencies(batch.id,readChunks);} ))throw new ExecutionFailure('waiting','interrupted');
            const support=workMembers&&await this.supportText(workMembers);
            const evaluate=(value:AssessmentResult,receipt?:MemoryReviewReceipt)=>{
              const accounting=workMembers&&readMemoryWorkCoverage(value,workMembers,support,value.unresolvedAttribution);
              const evaluation=contract&&accounting?{workContract:contract,selectedCandidates:JSON.parse(value.answer).memories.length,
                assessedTargets:accounting.coverage.filter(row=>row.state==='checked'||row.state==='no_candidates').length,
                incompleteTargets:accounting.notAssessed.length,reviewRunId:receipt?.reviewRunId,
                resultHash:sha256(value.answer),checkedAt:receipt?.checkedAt??new Date().toISOString()}:undefined;
              return {accounting,evaluation};
            };
            const assessment=evaluate(assessedResult,assessedReceipt);
            const publication=result===assessedResult?assessment:evaluate(result,reviewReceipt);
            const {accounting}=publication;
            // Both kinds of gap need another assessment. Only explicitly
            // unassessed ranges withhold evidence. Exhausted attribution can
            // retain independently validated neutral observations as before.
            const unresolved=assessedResult.unresolvedAttribution;
            const unassessedKeys=assessment.accounting?.notAssessed.filter(row=>!unresolved?.includes(row.key)).map(row=>row.key)??[];
            const continuation:EvaluatedBatchOutput['continuation']=resumed&&unassessedKeys.length&&!replayCheck
              ?{generation:generationContract,unassessedKeys}:undefined;
            const partial=Boolean(continuation||assessment.accounting?.notAssessed.length&&!unassessedKeys.length);
            // A failed publication must leave the retryable verdict intact,
            // including its original target vector and candidate indexes.
            const pending=!replayCheck&&assessment.accounting?.incomplete?assessment.accounting.coverage:undefined;
            if(!continuation&&(assessment.evaluation||pending))await observeCurrent(async ()=>{
              if(assessment.evaluation){
                if(assessment.accounting?.notAssessed.length&&!partial)batch.reviewReceipt=assessedReceipt;
                batch.evaluation=assessment.evaluation;
              }
              if(pending)batch.coverage=workMembers!.map(member=>{
                const row=pending.find(row=>row.key===member.anchorKey);
                return {...member,state:row?.state==='needs_context'?'needs_context':row?.state==='incomplete'?'incomplete':'pending',reason:row?.reason,contextRefs:row?.contextRefs};
              });
              await this.saveBatch(batch);
            });
            if(replayCheck&&(!accounting||accounting.incomplete))throw new ExecutionFailure('blocked','memory_evaluation_incomplete');
            if(contract&&accounting?.notAssessed.length&&!partial)throw new ExecutionFailure('blocked','memory_evaluation_incomplete');
            const needsContext=accounting?.coverage.some(row=>row.state==='needs_context');
            const handoff=accounting&&!accounting.missing.length&&(partial||accounting.needsOwnerInput.length||this.ownerQuestions&&needsContext);
            if(accounting&&needsContext&&!handoff){
              if((batch.replanRound??0)>=2)throw new ExecutionFailure('blocked','memory_context_required');
              const request=await this.feedbackRequest(job,batch,workMembers!,accounting.coverage);
              const feedbackPlan=resolveMemoryFeedbackPlan(request);await validateArtifacts();
              if(!feedbackPlan||!feedbackPlan.groups.length||!validMemoryFeedbackPlan(request,feedbackPlan.groups))throw new ExecutionFailure('blocked','memory_context_required');
              if(!await observeCurrent(async ()=>{batch.feedbackRound=request.round;batch.feedbackWorkId=feedbackPlan.workId;await this.saveBatch(batch);}))throw new ExecutionFailure('waiting','interrupted');
              return {workContract:this.workContract(job,batch),feedbackPlan,coverage:accounting.coverage,result,model,profile:profile.id,skillVersion:batch.skillVersion??job.skillVersion,ranges,chunks};
            }
            if(accounting?.incomplete&&!handoff)throw new ExecutionFailure('permanent','memory_evaluation_incomplete');
            return {continuation,publicationEvaluation:publication===assessment?undefined:publication.evaluation,
              workContract:this.workContract(job,batch),coverage:accounting?.coverage,strategy:selected?.binding,result,reviewReceipt,model,profile:profile.id,skillVersion,ranges:memoryReadRanges(result,ranges,readRanges),contextReadChunks:observedReadChunks(result),chunks};
    }catch(error){
      const overflowSource=error instanceof ProviderFailure&&error.details.code==='processing_limit'&&
        ['contextWindowExceeded','input_too_large','context_length_exceeded'].includes(error.diagnostic?.code??'')
        ?error
        :error instanceof ExecutionFailure&&error.code==='processing_limit'
          ?contextOverflowFailure
          :undefined;
      // Fresh children cannot inherit the original review's challenges or
      // owner-only questions. Leave the full review retryable on overflow.
      if(overflowSource&&!reviewCheck&&!signal.aborted&&await currentGrant()&&!batch.feedbackOnly&&!batch.attributionReplay&&(batch.autoSplitDepth??0)<6){
        try{
          const liveJob=await this.storedJob(id),liveBatch=await this.batch(batchId);
          await this.admitBatch(liveJob,liveBatch);this.assertStrategies(liveBatch);this.assertConfiguration(liveJob);
          const chunkSplits=new Map<string,Chunk[]>();
          let halves:Chunk[][]|undefined;
          if(chunks.length>=2){
            const middle=Math.ceil(chunks.length/2);
            halves=[chunks.slice(0,middle),chunks.slice(middle)];
          }else if(chunks.length===1){
            const parentChunk=chunks[0];
            const records=new Map((await this.options.memories.readEvidence([parentChunk.id])).map(record=>[record.id,record] as const));
            const images=await memoryImageLocators(this.store,[parentChunk.id]);
            const refsByEvidence=await this.artifactRefsByEvidence(liveJob,false);
            const split=this.splitOversizedChunk(liveJob,liveBatch,parentChunk,records,refsByEvidence,images);
            if(split){
              chunkSplits.set(parentChunk.key,[split[0],split[1]]);
              halves=[[split[0]],[split[1]]];
            }
          }
          if(halves){
            if(liveBatch.phase==='review'&&overflowSource.details.executionStarted===false){
              await this.phaseOutputs.discardActiveExtraction(id,liveBatch.id);
            }
            const activeJob=chunkSplits.size?{...liveJob,authorizedChunks:expandChunkSplits(liveJob.authorizedChunks,chunkSplits)}:liveJob;
            const transportBatches:StoredBatch[]=await asyncMap(halves,async childChunks=>({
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
              ...await this.sliceBatchScope(activeJob,liveBatch,childChunks),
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
    await Promise.all(this.activations);
    if(this.owned)await this.engine.close();else if(!this.engine.closed){for(const id of this.active.keys())for(const step of await this.steps(id))await this.engine.cancel(step);}
    await this.settle();await Promise.allSettled([...this.active.values()]);
    const stopped=await Promise.allSettled(this.unregister.splice(0).map(async stop=>await stop()));
    const errors=stopped.flatMap(result=>result.status==='rejected'?[result.reason]:[]);
    if(errors.length)throw new AggregateError(errors,'Memory handler disposal failed');
  }
}
