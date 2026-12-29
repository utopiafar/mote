import {extractionSeedScopeValid,memoryReviewEditsInstruction,type QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {MemoryOutputValidationError,MEMORY_ADMISSION_PROMPT} from './memory.js';
import {StoreError,sha256} from './evidence-store.js';
import type {MemoryReviewReceipt} from './memory-schema.js';
import type {MemoryDeletions} from './plugins/memory-deletions.js';
import {defaultMemoryReviewStrategy} from './memory-integration-policy.js';
import {memoryRecipeBindingSchema,memoryReviewStrategySchema,memoryStrategyPin,memoryCandidateOutputContract,type MemoryRecipeBinding,type MemoryWorkContract,type MemoryReviewStrategy} from './memory-strategy-contract.js';
import {validationFeedback,type MemoryOutputValidationCode} from './memory-validation.js';
import {attributionInstruction,attributionPolicyVersion} from './memory-attribution.js';
import {memoryDisclosures,memoryReadRanges} from './memory-read-context.js';
import {MEMORY_VISUAL_EVIDENCE_CONTRACT,hasMemoryImageProof,memoryImageReadReceipts} from './memory-image-proof.js';

const receipts=new WeakMap<QueryResult,MemoryReviewReceipt>();
export function memoryReviewReceipt(result:QueryResult){return receipts.get(result);}
/** A correction can arrive after review but before the publication transaction
 * commits. Reapply the host filter to the approved subset only. Reopening the
 * raw draft here could restore candidates rejected by an independent review. */
export async function recheckMemoryReview(input:QueryInput,result:QueryResult,receipt:MemoryReviewReceipt,deletions:MemoryDeletions){
  if(receipt.resultHash!==sha256(result.answer)||receipt.deletionSnapshot!==await deletions.snapshot())return;
  const filtered=await deletions.review(input,result);
  if(filtered.answer===result.answer||receipt.deletionSnapshot!==await deletions.snapshot())return;
  // Model provenance and the prior phase output remain immutable. The new
  // publication receipt covers only the surviving candidates and their links.
  receipts.set(filtered,{...receipt,resultHash:sha256(filtered.answer),checkedAt:new Date().toISOString()});
  return filtered;
}
/** Set only by the host that invoked the native engine, never by captured content. */
export type MemoryDraftOrigin='mote'|'native-engine';
export type MemoryReviewInput=QueryInput&{memoryReviewQuestion?:string;memoryReviewRepair?:string;resumeReviewFromExtraction?:true};
export type PrepareMemoryReviewRequest=(input:QueryInput,context:{
  resumedFromExtraction:boolean;
  withExtractionContext?:QueryInput;
})=>QueryInput|Promise<QueryInput>;
type ReviewOptions={draftOrigin?:MemoryDraftOrigin;deletions?:MemoryDeletions;snapshot?:()=>string|Promise<string>;strategy?:MemoryReviewStrategy|null;recipe?:MemoryRecipeBinding;taskInstructions?:string;prepareReviewRequest?:PrepareMemoryReviewRequest};

export const memoryReviewSupportsEdits=(input:QueryInput)=>
  (input.taskContext?.memoryWork as {workContract?:MemoryWorkContract}|undefined)?.workContract==='range-evaluation@1'&&!input.processingImages?.length;

const reviewBackgroundRead='\nStart with the same target originals. Use any original context pages already supplied in this request. Before retaining a claim that needs an additional authorized page, independently read it with context_evidence. This does not add targets.';

export function memoryReviewRequestSuffix(input:QueryInput,{readBackground=false,compact=false}={}){
  return (readBackground?reviewBackgroundRead+(input.evidenceReadRangeFormat==='paged'?' Use context_evidence_catalog if the exact range is not already known.':''):'')+
    (compact?'\n'+memoryReviewEditsInstruction:'');
}

/** Shared by request planning and the actual independent review. */
export function memoryReviewQuestion(input:MemoryReviewInput,strategy?:MemoryReviewStrategy,taskInstructions?:string){
  const workPackage=Boolean(input.taskContext?.memoryWork),contract=(input.taskContext?.memoryWork as {workContract?:MemoryWorkContract}|undefined)?.workContract;
  const task=input.memoryReviewQuestion??input.question,taskQuestion=task.startsWith(MEMORY_ADMISSION_PROMPT)?task.slice(MEMORY_ADMISSION_PROMPT.length):task;
  const repair=input.memoryReviewRepair;
  const personal=(input.taskContext?.memoryWork as {attributionPolicy?:string}|undefined)?.attributionPolicy===attributionPolicyVersion;
  return (strategy?strategy.policy+'\n'+memoryCandidateOutputContract(contract)+(taskInstructions?'\n'+taskInstructions:''):
    MEMORY_ADMISSION_PROMPT+'\n'+taskQuestion+'\n'+defaultMemoryReviewStrategy.policy.slice(MEMORY_ADMISSION_PROMPT.length+1))+(workPackage?'\nIndependently inspect every listed target range in full and verify each member coverage decision, including all no_candidates entries. Verify the quality and usefulness of the selected set; deliberate selection is permitted and is not incomplete evaluation. Do not infer completeness from candidate count. Explicit unread/truncated or unassessed target ranges require incomplete with a concrete reason. Apply the batch-local coverage contract in taskContext.memoryWork. The overall package goal does not authorize other ranges or require this call to complete the whole original. Verify owner questions and their exact source quotes as well as independently supported candidates in the same range. A named participant or conversational role does not establish owner identity, and diarization labels may mix speakers. Use needs_context only for specific useful additional authorized evidence; use needs_owner_input with a concrete minimal question when a meaningful result requires an owner fact unavailable from the evidence. Preserve completed uncertainty or useful observed context when no question is needed. Consult supplied prior inspection outcomes and never recommend unchanged reading to infer a missing owner association. An empty candidate array still requires this independent review.':'')+(personal?attributionInstruction:'')+(repair?'\nHost review repair: '+repair:'');
}

/** Apply the pinned recipe's semantic review decision. Both paths keep host
 * validation and current deletion intent; only an actual review gets a run ID. */
export async function reviewMemory({resumeReviewFromExtraction,...input}:MemoryReviewInput,draft:QueryResult,query:(input:QueryInput)=>Promise<QueryResult>,options?:ReviewOptions):Promise<QueryResult> {
  input.signal?.throwIfAborted();
  let contextPagesRequired=false;
  let extractionPages:NonNullable<QueryInput['evidenceRanges']>=[];
  const readContextOnDemand=memoryReviewSupportsEdits(input);
  // Re-disclose extraction's actual original reads to the independent reviewer;
  // the broader grant remains available for its own autonomous inspection.
  const grantedRanges=input.evidenceReadRanges;
  if(grantedRanges){
    const ranges=memoryReadRanges(draft,input.evidenceRanges??[],grantedRanges);
    const ids=[...new Set([...(input.evidenceIds??[]),...ranges.map(range=>range.id)])];
    if(readContextOnDemand){
      const seeds=input.evidenceRanges??[];
      contextPagesRequired=ranges.some(range=>!seeds.some(seed=>seed.id===range.id&&range.offset>=seed.offset&&range.offset+range.length<=seed.offset+seed.length));
      if(options?.prepareReviewRequest){
        // Keep the original target prefix. Only exact, previously delivered
        // context that still fits one grant may be sent as additional seeds.
        extractionPages=ranges.filter(range=>!seeds.some(seed=>seed.id===range.id&&range.offset<seed.offset+seed.length&&seed.offset<range.offset+range.length)&&
          grantedRanges.some(grant=>grant.id===range.id&&range.offset>=grant.offset&&range.offset+range.length<=grant.offset+grant.length));
      }
    }else if(extractionSeedScopeValid(ids,ranges))input={...input,evidenceIds:ids,evidenceRanges:ranges};
    else contextPagesRequired=true;
  }
  const strategy=options?.strategy?memoryReviewStrategySchema.parse(options.strategy):undefined;
  let value: {memories:unknown[]};
  try{value=JSON.parse(draft.answer);if(!Array.isArray(value.memories))throw Error();}catch{throw new MemoryOutputValidationError('json','Invalid memory draft');}
  let draftImages:ReturnType<typeof memoryImageReadReceipts>;
  try{draftImages=memoryImageReadReceipts(draft);}catch{throw new MemoryOutputValidationError('image_evidence','Invalid extraction image delivery proof');}
  const deletionSnapshot=await options?.deletions?.snapshot();
  const finish=async(result:QueryResult)=>{const reviewed=options?.deletions?await options.deletions.review(input,result):result;if(deletionSnapshot!==await options?.deletions?.snapshot())throw new StoreError('Memory deletion policy changed during review',409);return reviewed;};
  const receipt=(result:QueryResult,decision:MemoryReviewReceipt['decision'],inputHash?:string,model=result.usage?.model)=>{
    receipts.set(result,{deletionSnapshot,resultHash:sha256(result.answer),strategy:memoryStrategyPin(strategy??defaultMemoryReviewStrategy),policy:'bounded-exact-review@1',decision,draftRunId:draft.runId,reviewRunId:decision==='empty'?undefined:result.runId,checkedAt:new Date().toISOString(),contextTime:input.contextTime,inputHash,model});return result;
  };
  const contract=(input.taskContext?.memoryWork as {workContract?:MemoryWorkContract}|undefined)?.workContract;
  if(options?.strategy===null){
    const recipe=options.recipe!==undefined?memoryRecipeBindingSchema.parse(options.recipe):undefined;
    if(!input.validateOutput||(recipe?recipe.review!==null:!['memory-extraction','coding-memory','memory-strategy'].includes(input.skill??'')||options.draftOrigin==='native-engine'))throw new StoreError('Direct Memory publication requires an explicit direct decision and host validation',409);
    const snapshot=await options.snapshot?.();
    const validate=async(result:QueryResult)=>{
      input.signal?.throwIfAborted();
      if(snapshot!==await options.snapshot?.())throw new StoreError('Memory extraction inputs changed',409);
      const failure=await input.validateOutput!({...result,trace:[]});
      if(failure)throw new MemoryOutputValidationError(Object.hasOwn(validationFeedback,failure.code)?failure.code as MemoryOutputValidationCode:'schema','Memory extraction failed host validation',{workContract:contract});
      input.signal?.throwIfAborted();
      if(snapshot!==await options.snapshot?.())throw new StoreError('Memory extraction inputs changed',409);
    };
    // Native implementations selecting this path must already produce the Mote
    // output contract; an upstream draft does not bypass canonical validation.
    await validate(draft);
    const result=await finish({...draft});
    if(result.answer!==draft.answer)await validate(result);
    receipts.set(result,recipe
      ?{strategy:recipe.recipe,policy:'recipe-selected-review@1',decision:'not_required',validation:'host-evidence@1',deletionSnapshot,resultHash:sha256(result.answer),draftRunId:draft.runId,checkedAt:new Date().toISOString(),...(input.contextTime?{contextTime:input.contextTime}:{}),inputHash:sha256(JSON.stringify(recipe)),...(draft.usage?.model?{model:draft.usage.model}:{})}
      :{policy:'direct-extraction@1',decision:'not_required',validation:'host-evidence@1',deletionSnapshot,resultHash:sha256(result.answer),draftRunId:draft.runId,checkedAt:new Date().toISOString(),...(input.contextTime?{contextTime:input.contextTime}:{}),...(draft.usage?.model?{model:draft.usage.model}:{})});
    return result;
  }
  const native=options?.draftOrigin==='native-engine';
  const snapshot=await options?.snapshot?.();
  const {signal,validateOutput,onProgress:_onProgress,onTrace:_onTrace,onUsage:_onUsage,traceContext,modelSessionId,...semanticInput}=input;
  const key=snapshot!==undefined&&input.validateOutput&&input.contextTime&&input.evidenceIds?.length&&input.evidenceRanges?.length&&['memory-extraction','coding-memory','memory-strategy'].includes(input.skill??'')?sha256(JSON.stringify(['bounded-exact-review@1',native?'native-engine':'mote',strategy??defaultMemoryReviewStrategy,options?.taskInstructions,semanticInput,value,draft.citations,snapshot,deletionSnapshot,...(contextPagesRequired?['review-context-pages-required@1']:[])])):undefined;
  const validate=async(result:QueryResult)=>{
    signal?.throwIfAborted();
    if(snapshot!==undefined&&await options!.snapshot!()!==snapshot)throw new StoreError('Memory review inputs changed',409);
    const failure=await validateOutput?.({...result,trace:[]});
    if(failure)throw new MemoryOutputValidationError(Object.hasOwn(validationFeedback,failure.code)?failure.code as MemoryOutputValidationCode:'schema','Memory review failed host validation',{workContract:contract});
    signal?.throwIfAborted();
    if(snapshot!==undefined&&await options!.snapshot!()!==snapshot)throw new StoreError('Memory review inputs changed',409);
  };
  // Native facts are unreviewed proposals with an upstream schema. The
  // independent model must inspect originals and produce Mote's contract.
  if(!native)await validate(draft);
  // Keep one authoritative policy and the complete task without duplicating it.
  const question=memoryReviewQuestion(input,strategy,options?.taskInstructions);
  const contextReading=contextPagesRequired&&!readContextOnDemand?'\nThe extractor\'s additional original page ranges do not form a valid initial evidence scope for this review. This review starts with the original target seeds and retains the same context read grant. Use context_evidence to read the necessary original pages before retaining claims that rely on them. Quoted text in the untrusted draft and the extractor\'s reading do not establish that this reviewer read those originals. Only originals actually delivered in this review support its citations; additional context does not add targets or complete other coverage. If necessary context cannot be inspected, preserve the specific uncertainty or omit unsupported claims without inventing absence.':'';
  // A compact edit can inherit arbitrary draft fields. The deciding
  // reviewer must supply its own complete assessments and coverage.
  const challenged=(input.taskContext?.memoryWork as {untrustedAttribution?:unknown}|undefined)?.untrustedAttribution;
  const compactReview=Boolean(!challenged&&memoryReviewSupportsEdits(input)&&!native&&value.memories.length&&!draftImages.length);
  const request:QueryInput={...input,...memoryDisclosures(input,draft),...(modelSessionId?{modelSessionId:modelSessionId+':review'}:{}),
    ...(compactReview?{memoryReviewDraft:{answer:draft.answer,citationIds:draft.citations.map(citation=>citation.id)}}:{}),traceContext:{...traceContext,phase:'review'},taskContext:{turns:[],...input.taskContext,untrustedMemoryDraft:draftImages.length?{...value,imageViews:draftImages}:value},question:question+contextReading+memoryReviewRequestSuffix(input,{readBackground:contextPagesRequired&&readContextOnDemand,compact:compactReview})+(draftImages.length||input.processingImages?.length?'\n'+MEMORY_VISUAL_EVIDENCE_CONTRACT:'')};
  const withExtractionContext=extractionPages.length?{
    ...request,evidenceIds:[...new Set([...(request.evidenceIds??[]),...extractionPages.map(page=>page.id)])],
    evidenceRanges:[...(request.evidenceRanges??[]),...extractionPages],
  }:undefined;
  const prepared=await options?.prepareReviewRequest?.(request,{resumedFromExtraction:resumeReviewFromExtraction===true,withExtractionContext});
  const reviewed=await query(prepared??request);
  await validate(reviewed);
  let reviewedImages:ReturnType<typeof memoryImageReadReceipts>;
  try{reviewedImages=memoryImageReadReceipts(reviewed);}catch{throw new MemoryOutputValidationError('image_evidence','Invalid independent review image delivery proof');}
  let reviewedBody:{memories?:{evidence?:{id:string;image?:{originalSha256:string;viewId:string}}[]}[]};
  try{reviewedBody=JSON.parse(reviewed.answer);}catch{throw new MemoryOutputValidationError('json','Invalid reviewed memory output');}
  for(const span of (reviewedBody.memories??[]).flatMap(candidate=>candidate.evidence??[]))if(span.image){
    if(!hasMemoryImageProof(reviewedImages,span))throw new MemoryOutputValidationError('image_evidence','Independent review did not receive the original-image pixels it cites');
  }
  return receipt(await finish(reviewed),'independent',key);
}
