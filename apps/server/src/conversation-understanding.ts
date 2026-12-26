import type {ConversationPreparation} from './memory-pipeline.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {Temporal} from '@js-temporal/polyfill';
import {CODING_DIALOGUE_SCHEMA_VERSION,ProviderFailure,type CaptureRecord,type QueryResult} from '@mote/shared';
import {AgentResponseError,AgentTimeoutError,buildEvidenceAnchorsFromRanges,expandEvidenceAnchors,type MemoryRepairScope,type QueryInput} from '@mote/agent';
import {ProcessingFailure,type ContextProcessor} from './processing-runtime.js';
import type {MaterialReadPage} from './materials.js';
import {materialRequirementsSchema} from './material-readiness.js';
import type {ModelConfiguration} from './model-configuration.js';
import type {UsageLedger} from './usage.js';
import {ARTIFACT_OUTPUT_TEXT_MAX_CHARS} from './evidence-archive.js';
import {StoreError} from './evidence-store.js';
import {languagePreference} from '@mote/shared/i18n';
import {memoryRangeEvaluationCoverageSchema,readMemoryWorkCoverage,type MemoryWorkMember} from './memory-work-contract.js';
import {claimSchema,MemoryOutputValidationError,type MemoryStore,type EvidenceRange} from './memory.js';
import {memoryProfile} from './memory-profiles.js';
import type {MemoryWorkContract} from './memory-strategy-contract.js';
import {actionCueSchema,conversationClaimContext,MAX_EXPANDED_SEMANTIC_BYTES,MAX_RAW_SEMANTIC_BYTES,parseSemanticProducts,semanticEventObject,semanticProductsObject,semanticQuoteRepairTargets,workClaimFields,workRecordSchema} from './semantic-extraction.js';
import {failureContext,retainErrorIdentity,retainFailureContext,type FailureContext} from './execution-failures.js';
import {candidateSchemaRules,validationLocation,validationProblem,withAuthorityKeyGuard} from './memory-validation.js';

export type ConversationEvidenceScope={records:CaptureRecord[];ranges:EvidenceRange[]};
export type ConversationValidationFailureEvent={
 readonly jobId?:string;
 readonly runId?:string;
 readonly code:string;
 readonly fieldPath?:string;
 readonly problem?:string;
 readonly candidateIndex?:number;
 readonly spanIndex?:number;
 readonly quoteLength?:number;
 readonly sourceLength?:number;
 readonly authorizedMatches?:number;
};
export type ConversationUnderstandingOptions={
 query:(input:QueryInput)=>Promise<QueryResult>;
 selection:(config?:Record<string,unknown>)=>ModelConfiguration&{configured:boolean};
 resolveMemoryPreparation?:(generationContract:string)=>Promise<Pick<ConversationPreparation,'memoryWork'|'candidatePolicy'>>;
 usage:UsageLedger;
 memories:Pick<MemoryStore,'extract'>;
 /** Host-owned anchor lookup. It has no raw archive or derived-product read surface. */
 resolveEvidence:(page:MaterialReadPage)=>Promise<ConversationEvidenceScope>;
 onValidationFailure?:(event:ConversationValidationFailureEvent)=>void;
};

const nullToEmptyArray=<T extends z.ZodTypeAny>(schema:T)=>z.preprocess(value=>value===null?[]:value,schema);
const conversationProductsObject=semanticProductsObject.extend({
 evidence:semanticProductsObject.shape.evidence.min(1),
 workRecords:nullToEmptyArray(z.array(workRecordSchema).max(24).default([])),
 events:nullToEmptyArray(z.array(withAuthorityKeyGuard(semanticEventObject.extend(conversationClaimContext))).max(32).default([])),
 actionCues:nullToEmptyArray(z.array(actionCueSchema).length(0).default([])),
});
const materialInputsSchema=z.array(z.object({materialId:z.string().regex(/^mat_[a-f0-9]{64}$/),required:materialRequirementsSchema,
 fingerprint:z.string().regex(/^[a-f0-9]{64}$/),evidenceIds:z.array(z.string().uuid()).min(1).max(20000)}).strict()).min(1).max(32);
const candidatePolicySchema=z.object({prompt:z.string().min(1).max(32000),profile:z.enum(['personal','coding']),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict();

/** Memory validators consume an internal projection of the unified response.
 * Translate only host-owned instructions back to the producer's candidate field;
 * their standalone Memory envelope is never a valid conversation response. */
function conversationMemoryInstruction(instruction:string){return instruction.replace(/\bmemories\b/g,'memoryCandidates');}

function conversationSchemaCorrection(error:z.ZodError):{feedback:string;memoryRepair?:MemoryRepairScope}{
 const [first]=error.issues;
 if(error.issues.length===1&&first.code==='too_big'&&first.type==='array'&&first.inclusive&&
    typeof first.maximum==='number'&&first.path.length===1&&first.path[0]==='evidence'){
  const feedback=`Select 1–${first.maximum} representative original quotes for the top-level summary evidence. Work records, events and memory candidates keep their own supporting quotes independently.`;
  return {feedback,memoryRepair:{section:'evidence',maxItems:first.maximum,feedback}};
 }
 const details=error.issues.slice(0,3).map(issue=>validationLocation(issue.path)+': '+
  (issue.code==='unrecognized_keys'?'Unexpected fields in this object':issue.message));
 const missingRefField=error.issues.find(issue=>validationProblem(issue)==='missing_required_field'&&
  issue.path[0]==='workRecords'&&issue.path[2]==='artifactRefs'&&issue.path.length===5);
 if(missingRefField)details.push(validationLocation(missingRefField.path.slice(0,-1))+
  ' requires a complete claim with statement, actor, status, basis, uncertainty, evidence and ref (sourceTime may be omitted for host derivation or set to null). Use a ref appearing in its own exact supporting quote.');
 const workClaimIssue=error.issues.find(issue=>issue.path[0]==='workRecords'&&typeof issue.path[2]==='string'&&
  (workClaimFields as readonly string[]).includes(issue.path[2])&&issue.path.length>=4&&
  (issue.code==='invalid_type'||validationProblem(issue)==='missing_required_field')&&issue!==missingRefField);
 if(workClaimIssue){
  const itemPath=validationLocation(workClaimIssue.path.slice(0,4));
  const isRef=workClaimIssue.path[2]==='artifactRefs';
  details.push(itemPath+' must be a claim object {statement, actor, status, basis, uncertainty, evidence:[{id, quote}]'+(isRef?', ref':'')+'}, never a plain string or null.');
 }
 if(error.issues.some(issue=>validationProblem(issue)==='invalid_datetime')){
  details.push(candidateSchemaRules.invalid_datetime);
 }
 return {feedback:details.join('; ')};
}

/** Keep schema-owned coordinates and measurements, never rejected values or
 * provider feedback. StoreError prose is retained only at its constant host
 * construction site, not by inspecting arbitrary exception messages here. */
function conversationValidationContext(error:unknown,result:QueryResult):FailureContext{
 const context:FailureContext={...failureContext(error),runId:result.runId};
 let detail=context.errorDetail;
 if(error instanceof MemoryOutputValidationError){
  context.causeCode=error.code;context.errorName='MemoryOutputValidationError';
  const d=error.details;
  detail=[d.fieldPath&&'fieldPath='+conversationMemoryInstruction(d.fieldPath),d.problem&&'problem='+d.problem,
   ...(['candidateIndex','spanIndex','declaredOffset','declaredLength','quoteLength','sourceLength','authorizedMatches'] as const).flatMap(key=>typeof d[key]==='number'&&Number.isFinite(d[key])?[key+'='+d[key]]:[])].filter(Boolean).join('; ');
 }else if(error instanceof z.ZodError){
  context.causeCode='schema';context.errorName='ZodError';const issue=error.issues[0];
  detail=issue?'fieldPath='+validationLocation(issue.path)+'; problem='+validationProblem(issue):undefined;
 }else if(error instanceof SyntaxError){context.causeCode='json';context.errorName='SyntaxError';}
 else if(error instanceof StoreError){context.causeCode??='conversation_products';context.errorName='StoreError';}
 context.errorDetail=[detail,'responseBytes='+Buffer.byteLength(result.answer),'responseCharacters='+result.answer.length].filter(Boolean).join('; ');
 return context;
}

function conversationValidationFailureEvent(error:unknown,result:QueryResult,jobId?:string):ConversationValidationFailureEvent {
 if(error instanceof MemoryOutputValidationError){
  const d=error.details;
  const fieldPath=d.fieldPath?conversationMemoryInstruction(d.fieldPath):undefined;
  return {
   ...(jobId?{jobId}:{}),runId:result.runId,code:error.code,
   ...(fieldPath?{fieldPath}:{}),...(d.problem?{problem:d.problem}:{}),
   ...(d.candidateIndex!==undefined?{candidateIndex:d.candidateIndex}:{}),
   ...(d.spanIndex!==undefined?{spanIndex:d.spanIndex}:{}),
   ...(d.quoteLength!==undefined?{quoteLength:d.quoteLength}:{}),
   ...(d.sourceLength!==undefined?{sourceLength:d.sourceLength}:{}),
   ...(d.authorizedMatches!==undefined?{authorizedMatches:d.authorizedMatches}:{}),
  };
 }
 if(error instanceof z.ZodError){
  const issue=error.issues[0];
  const fieldPath=issue?validationLocation(issue.path):undefined;
  return {
   ...(jobId?{jobId}:{}),runId:result.runId,code:'schema',
   ...(fieldPath&&fieldPath!=='unrecognized_field'?{fieldPath}:{}),
   ...(issue?{problem:validationProblem(issue)}:{}),
  };
 }
 if(error instanceof SyntaxError){
  return {...(jobId?{jobId}:{}),runId:result.runId,code:'json',problem:'invalid_json'};
 }
 const ctx=failureContext(error);
 const detail=ctx?.errorDetail??'';
 const fieldMatch=/(?:^|;\s*)fieldPath=([^;]+)/.exec(detail);
 const problemMatch=/(?:^|;\s*)problem=([^;]+)/.exec(detail);
 return {
  ...(jobId?{jobId}:{}),runId:result.runId,code:ctx?.causeCode??'conversation_products',
  ...(fieldMatch?{fieldPath:fieldMatch[1]}:{}),
  ...(problemMatch?{problem:problemMatch[1]}:{}),
 };
}

/** The caller supplies complete bounded pages, never an arbitrary slice of raw tool logs. */
async function originalScope(pages:MaterialReadPage[],resolve:ConversationUnderstandingOptions['resolveEvidence']){
 if(!pages.length||new Set(pages.map(page=>page.material.ref)).size!==1)throw new StoreError('One pinned Coding conversation is required',409);
 const records=new Map<string,CaptureRecord>(),ranges:EvidenceRange[]=[];
 let characters=0;
 for(const page of pages){
  if(page.material.kind!=='mote.coding-session'||page.material.schemaVersion<CODING_DIALOGUE_SCHEMA_VERSION||
   !page.material.artifacts?.some(artifact=>artifact.key==='conversation'&&artifact.state==='ready'))throw new StoreError('A current rule-cleaned Coding dialogue is required',409);
  if(!page.text.length||page.textRange.offset<0||page.textRange.offset+page.text.length>page.textRange.total)throw new StoreError('Coding conversation page is unavailable',409);
  characters+=page.text.length;if(characters>12000)throw new StoreError('Conversation understanding input exceeds the bounded 12000-character budget',413);
  const resolved=await resolve(page),byId=new Map(resolved.records.map(record=>[record.id,record]));
  const expected:EvidenceRange[]=[];
  let cursor=0;
  for(const rawSpan of page.spans){
   const span=rawSpan as typeof rawSpan&{evidenceId?:string;evidenceOffset?:number};
   if(span.kind!=='text'||span.pageRange.start!==cursor||span.pageRange.end<=cursor||span.pageRange.end>page.text.length||
    !span.evidenceId||!Number.isSafeInteger(span.evidenceOffset)||span.evidenceOffset!<0)throw new StoreError('Coding page needs exact original anchor ranges',409);
   const record=byId.get(span.evidenceId),length=span.pageRange.end-span.pageRange.start;
   if(!record||record.appId!=='mote.material'||record.provenance?.externalId!==page.material.id||
    record.provenance?.document?.coding?.role!=='transcript'||
    !record.provenance?.uri?.endsWith('#'+span.blockId)||
    record.ocrText.slice(span.evidenceOffset,span.evidenceOffset!+length)!==page.text.slice(cursor,span.pageRange.end))throw new StoreError('Coding page does not match its original anchor',409);
   expected.push({id:record.id,offset:span.evidenceOffset!,length});records.set(record.id,record);cursor=span.pageRange.end;
  }
  if(cursor!==page.text.length||JSON.stringify(resolved.ranges)!==JSON.stringify(expected)||new Set(resolved.ranges.map(range=>range.id)).size!==byId.size)throw new StoreError('Coding evidence resolver expanded the supplied page scope',409);
  ranges.push(...expected);
 }
 // Coalesce only adjacent/overlapping ranges, preserving exact source addressing.
 const union:EvidenceRange[]=[];
 for(const range of ranges.sort((a,b)=>a.id.localeCompare(b.id)||a.offset-b.offset)){
  const prior=union.at(-1);
  if(prior?.id===range.id&&range.offset<=prior.offset+prior.length)prior.length=Math.max(prior.length,range.offset+range.length-prior.offset);
  else union.push({...range});
 }
 return {records:[...records.values()],ranges:union,characters};
}

const MAX_CONVERSATION_RENDERED_CHARS=64000;

function parseConversationProducts(answer:string,scope:ConversationEvidenceScope,citationIds:string[],workContract?:MemoryWorkContract,maxBytes=MAX_RAW_SEMANTIC_BYTES){
 if(Buffer.byteLength(answer)>maxBytes)throw retainFailureContext(retainErrorIdentity(new StoreError('Semantic output exceeds the response size budget',502)),{causeCode:'size_exceeded',errorName:'StoreError',errorDetail:'problem=size_exceeded'});
 withAuthorityKeyGuard(conversationProductsObject.extend({memoryCandidates:workContract?z.array(claimSchema):conversationProductsObject.shape.memoryCandidates}),['memories']).parse(JSON.parse(answer));
 const output=parseSemanticProducts(answer,scope.records,citationIds,scope.ranges,workContract,maxBytes);
 validateConversationClaims(output,scope.records);
 if(conversationProductText(output).length>MAX_CONVERSATION_RENDERED_CHARS)throw retainFailureContext(retainErrorIdentity(new StoreError(`Readable conversation products exceed ${MAX_CONVERSATION_RENDERED_CHARS} characters; shorten the summary and claims while preserving their evidence`,502)),{causeCode:'rendered_text_exceeded',errorName:'StoreError',errorDetail:'problem=rendered_text_exceeded'});
 return output;
}

const sourceTimestampSchema=z.string().datetime({offset:true});
function sourceInstantParts(value:string|undefined):{epochNs:bigint;fraction:string;fractionOmitted:boolean}|undefined{
 if(!value||!sourceTimestampSchema.safeParse(value).success)return;
 const parts=/^(.*?)(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/.exec(value);if(!parts)return;
 // Compare the whole second in UTC and the complete fraction separately.
 // Neither JS Date's milliseconds nor Temporal's nanoseconds may round a
 // higher-precision timestamp accepted by the existing ISO schema.
 try{return {epochNs:Temporal.Instant.from(parts[1]+parts[3]).epochNanoseconds,fraction:(parts[2]??'').replace(/0+$/,''),fractionOmitted:parts[2]===undefined};}catch{return;}
}
function matchesSourceInstant(expected:{epochNs:bigint;fraction:string;fractionOmitted:boolean},candidate:string|undefined):string|undefined{
 const parsed=sourceInstantParts(candidate);if(!parsed)return;
 if(parsed.epochNs!==expected.epochNs)return;
 // Accept exact instant match, or whole-second match ONLY when the model
 // genuinely omitted fractional digits (explicit .000 still requires exact match).
 if(parsed.fraction===expected.fraction||expected.fractionOmitted)return candidate;
}
function unambiguousCodingMessageTime(record:CaptureRecord|undefined,span:{offset?:number;quote:string}):string|undefined{
 if(span.offset===undefined||!record?.provenance?.document?.coding)return;
 const messages=record.provenance.document.codingMessages;if(!messages?.length)return;
 const start=span.offset,end=start+span.quote.length;
 const covering=messages.filter(message=>message.start<=start&&end<=message.end);
 return covering.length===1?covering[0].recordedAt:undefined;
}
const QUOTED_ISO_TIMESTAMP=/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})(?![\w:+-]|\.\d)/g;
/** Deterministically derive sourceTime when the model omits it, using only the
 * claim's own verified evidence spans (unambiguous covering codingMessage,
 * cited record's explicit recordedAt, or an ISO timestamp inside the quote).
 * Returns null if absent or if spans disagree on the instant. */
function deriveClaimSourceTime(evidence:{id:string;quote:string;offset?:number}[],records:CaptureRecord[]):string|null{
 const candidates=new Map<string,string>();
 const add=(raw:string|undefined)=>{
  const parts=sourceInstantParts(raw);if(!parts||!raw)return;
  const key=`${parts.epochNs}:${parts.fraction}`;
  if(!candidates.has(key))candidates.set(key,raw);
 };
 for(const span of evidence){
  const record=records.find(item=>item.id===span.id);
  const messageTime=unambiguousCodingMessageTime(record,span);
  if(messageTime){add(messageTime);continue;}
  const recordTime=record?.provenance?.document?.recordedAt;
  if(recordTime){add(recordTime);continue;}
  for(const time of span.quote.match(QUOTED_ISO_TIMESTAMP)??[])add(time);
 }
 return candidates.size===1?[...candidates.values()][0]:null;
}
/** ISO spelling may vary; the supporting instant may not. Read only the
 * claim's already validated quotes, its unambiguous covering codingMessage
 * recordedAt, and each cited record's explicit recordedAt. Never borrow a
 * block's other message headers, observation or occurrence time. */
function supportedSourceTime(value:string,evidence:{id:string;quote:string;offset?:number}[],records:CaptureRecord[]):string|undefined{
 const expected=sourceInstantParts(value);if(expected===undefined)return;
 for(const span of evidence){
  const record=records.find(item=>item.id===span.id);
  const messageTime=matchesSourceInstant(expected,unambiguousCodingMessageTime(record,span));
  if(messageTime)return messageTime;
  const recordTime=matchesSourceInstant(expected,record?.provenance?.document?.recordedAt);
  if(recordTime)return recordTime;
  const quoted=span.quote.match(QUOTED_ISO_TIMESTAMP)??[];
  for(const time of quoted){
   const matched=matchesSourceInstant(expected,time);
   if(matched)return matched;
  }
 }
}

const claimRepairTargets=new WeakMap<object,readonly string[]>();

/** Check declared attribution, never infer meaning from captured words. Both
 * publication and assistant disclosure enforce the same Coding contract.
 * Collects all claim issues across events and workRecords in a single pass so
 * one repair turn can fix every affected claim together. */
export function validateConversationClaims(output:Pick<ReturnType<typeof parseSemanticProducts>,'events'|'workRecords'>,records:CaptureRecord[]){
 // Drop any single ungrounded artifactRef (where `ref` does not appear verbatim
 // in its own verified quote) instead of failing the entire conversation batch.
 for(const record of output.workRecords??[]){
  if(record.artifactRefs.length){
   record.artifactRefs=record.artifactRefs.filter(claim=>typeof claim.ref==='string'&&claim.evidence.some(evidence=>evidence.quote.includes(claim.ref)));
  }
 }
 const groups=[{path:'events',claims:output.events},...(output.workRecords??[]).flatMap((record,index)=>
  workClaimFields.map(field=>({path:`workRecords[${index}].${field}`,claims:record[field]})))];
 const unsupportedTimes:Record<string,number[]>={};
 const missingContext:string[]=[];
 const assistantConfirmations:string[]=[];
 const repairTargets=new Set<string>();
 for(const {path,claims} of groups){
  const indices:number[]=[];
  for(const [index,claim] of claims.entries()){
   const loc=`${path}[${index}]`;
   if(!claim.actor||!claim.status||!claim.basis){
    missingContext.push(loc);repairTargets.add(loc);continue;
   }
   if(claim.sourceTime===undefined)claim.sourceTime=deriveClaimSourceTime(claim.evidence,records);
   if((claim.actor==='assistant'||claim.basis==='assistant_reported')&&(claim.status==='confirmed_outcome'||claim.basis==='user_confirmed')){
    assistantConfirmations.push(loc);repairTargets.add(loc);
   }
   if(claim.sourceTime){
    const canonicalTime=supportedSourceTime(claim.sourceTime,claim.evidence,records);
    if(canonicalTime){
     // When the model genuinely omitted fractional seconds, persist the exact host-owned instant.
     if(sourceInstantParts(claim.sourceTime)?.fractionOmitted&&sourceInstantParts(canonicalTime)?.fraction)claim.sourceTime=canonicalTime;
    }else{
     indices.push(index);repairTargets.add(loc);
    }
   }
  }
  if(indices.length)unsupportedTimes[path]=indices;
 }
 const feedbackParts:string[]=[];
 let primary:{causeCode:string;fieldPath:string;problem:string}|undefined;
 if(missingContext.length){
  primary??={causeCode:'claim_context',fieldPath:missingContext[0],problem:'missing_claim_context'};
  feedbackParts.push(`${missingContext.slice(0,8).join(', ')}: Coding claims require attribution, status and basis`);
 }
 if(assistantConfirmations.length){
  primary??={causeCode:'assistant_confirmation',fieldPath:assistantConfirmations[0],problem:'assistant_confirmation'};
  feedbackParts.push(`${assistantConfirmations.slice(0,8).join(', ')}: Assistant reports cannot be independent confirmation or owner confirmation; preserve assistant_reported attribution and reported_outcome or the applicable non-confirmed status`);
 }
 const [firstTime]=Object.entries(unsupportedTimes);
 if(firstTime){
  const [path,indices]=firstTime;
  primary??={causeCode:'unsupported_source_time',fieldPath:`${path}[${indices[0]}].sourceTime`,problem:'unsupported_source_time'};
  feedbackParts.push('The zero-based claim indices in '+JSON.stringify(unsupportedTimes)+' have unsupported sourceTime values. For each listed claim omit sourceTime (for host derivation) or set sourceTime to JSON null, or add to its own evidence an exact quote of the matching message header from the supplied range. A cited record with matching document.recordedAt is also sufficient. Preserve supported times, claims and citations.');
 }
 if(primary){
  const err=retainFailureContext(retainErrorIdentity(new StoreError(feedbackParts.join('\n'),502)),{causeCode:primary.causeCode,errorName:'StoreError',errorDetail:`fieldPath=${primary.fieldPath}; problem=${primary.problem}`});
  if(repairTargets.size>=1&&repairTargets.size<=8)claimRepairTargets.set(err,[...repairTargets]);
  throw err;
 }
}

function truncateUtf16(text:string,maxChars:number){
 if(text.length<=maxChars)return text;
 if(maxChars<=1)return '…'.slice(0,maxChars);
 let cut=maxChars-1;
 // Never split a UTF-16 surrogate pair.
 const code=text.charCodeAt(cut-1);
 if(code>=0xd800&&code<=0xdbff)cut--;
 return text.slice(0,cut)+'…';
}

/** Derived prose is searchable navigation. UUIDs still point to original messages.
 * Bounded to the archive artifact text limit; complete structured products remain in metadata. */
export function conversationProductText(output:Pick<ReturnType<typeof parseSemanticProducts>,'summary'|'workRecords'|'events'>,maxChars=ARTIFACT_OUTPUT_TEXT_MAX_CHARS){
 const describe=(claim:{statement:string;actor?:string;status?:string;basis?:string;sourceTime?:string|null;uncertainty:string;evidence:{id:string}[]},ref?:string)=>
  `- ${claim.statement}${ref?' · '+ref:''} (${claim.actor}; ${claim.status}; ${claim.basis}; ${claim.sourceTime??'source time unknown'})${claim.uncertainty?' · '+claim.uncertainty:''} ${[...new Set(claim.evidence.map(evidence=>'['+evidence.id+']'))].join(' ')}`;
 const lines=[output.summary];
 for(const record of output.workRecords??[]){
  lines.push('\n## '+record.title);
  for(const field of workClaimFields){
   if(record[field].length)lines.push(field+':',...record[field].map(claim=>describe(claim,'ref' in claim?String(claim.ref):undefined)));
  }
 }
 if(output.events.length)lines.push('\n## Events',...output.events.map(event=>describe(event)+(event.occurredAt?' · occurredAt: '+event.occurredAt:'')));
 const raw=lines.join('\n');
 if(raw.length<=maxChars)return raw;
 const budget=maxChars-2;
 const lastNewline=budget>0?raw.lastIndexOf('\n',budget):-1;
 if(lastNewline>=Math.floor(budget*0.6))return raw.slice(0,lastNewline)+'\n…';
 return truncateUtf16(raw,maxChars);
}

/** One model interpretation feeds work/event consumers and independently reviewed Memory. */
export function conversationUnderstandingProcessor(options:ConversationUnderstandingOptions):ContextProcessor{
 return {id:'mote.coding-conversation-understanding',version:'5',lane:'semantic',async process(input){
  input.signal.throwIfAborted();
  const selected=options.selection(input.config);
  if(!selected.configured)throw new StoreError('Model not configured',409);
  if(input.config.modelFingerprint!==selected.fingerprint)throw new StoreError('Model settings changed; enqueue a new workflow',409);
  const scope=await originalScope(input.materials,options.resolveEvidence),material=input.materials[0].material;
  const materialInputs=materialInputsSchema.parse(input.config.processingMaterialInputs);
  if(materialInputs.some(pin=>pin.materialId!==material.id)||scope.records.some(record=>!materialInputs.some(pin=>pin.evidenceIds.includes(record.id))))throw new StoreError('Conversation understanding needs the parent Memory material authorization',409);
  const profile=memoryProfile(scope.records[0]);
  const generationContract=typeof input.config.generationContract==='string'?input.config.generationContract:undefined;
  const preparation=input.config.memoryPreparation===true?await options.resolveMemoryPreparation?.(generationContract??''):undefined;
  if(input.config.memoryPreparation===true&&!preparation)throw new StoreError('Conversation preparation provider unavailable',409);
  const candidatePolicy=candidatePolicySchema.optional().parse(preparation?.candidatePolicy??input.config.candidatePolicy),candidateProfile=candidatePolicy?.profile??profile.id;
  const work=(preparation?.memoryWork??input.config.memoryWork) as {members:MemoryWorkMember[];workContract:MemoryWorkContract;instruction:string}|undefined;
  if(work&&!generationContract)throw new StoreError('Conversation candidate reuse requires the complete generation contract',409);
  const coverageInstruction=work?' Optional coverage uses target anchors (T01, ...) or listed member keys for incomplete/needs_context/needs_owner_input exceptions (omitted completed targets are derived automatically from verified quotes).':'';
  const responsePrompt=(work?CONVERSATION_UNDERSTANDING_PROMPT.replace('memoryCandidates (0–8 matching the supplied memory admission contract)','memoryCandidates (a variable selected set matching the memory guidance above), optional coverage'):CONVERSATION_UNDERSTANDING_PROMPT);
  const anchors=buildEvidenceAnchorsFromRanges(scope.records,scope.ranges).anchors;
  const targetTimeZone=typeof input.config.timeZone==='string'?input.config.timeZone:undefined;
  let lastParsed:{key:string;value:{output:ReturnType<typeof parseConversationProducts>;coverage:unknown}}|undefined;
  const parse=async(result:QueryResult)=>{
   const cacheKey=JSON.stringify([result.runId,result.answer,result.rawAnswerBytes,result.citations.map(citation=>citation.id)]);
   if(lastParsed?.key===cacheKey)return lastParsed.value;
   try{
   const hostExpanded=result.rawAnswerBytes!==undefined;
   const rawBytes=result.rawAnswerBytes??Buffer.byteLength(result.answer);
   if(rawBytes>MAX_RAW_SEMANTIC_BYTES)throw retainFailureContext(retainErrorIdentity(new StoreError('Semantic output exceeds the 64 KB raw response budget',502)),{causeCode:'size_exceeded',errorName:'StoreError',errorDetail:`problem=size_exceeded; rawBytes=${rawBytes}`});
   let expandedText=result.answer;
   let usedAnchorExpansion=hostExpanded;
   if(!hostExpanded&&anchors.length){
    const expanded=expandEvidenceAnchors(result.answer,anchors);
    if(!expanded.ok)throw retainFailureContext(new StoreError(expanded.feedback,502),{causeCode:'invalid_anchor',errorName:'StoreError',errorDetail:'problem=invalid_anchor'});
    expandedText=expanded.text;
    usedAnchorExpansion=expanded.changed;
   }
   const value=JSON.parse(expandedText),{coverage,capacity:_capacity,...products}=value;
   const output=parseConversationProducts(JSON.stringify(products),scope,result.citations.map(citation=>citation.id),work?.workContract,usedAnchorExpansion?MAX_EXPANDED_SEMANTIC_BYTES:MAX_RAW_SEMANTIC_BYTES);
   let normalizedCoverage=coverage;
   if(work){const accounting=readMemoryWorkCoverage({...result,answer:JSON.stringify({memories:output.memoryCandidates,...(coverage===undefined?{}:{coverage})})},work.members,id=>scope.records.find(record=>record.id===id)?.ocrText);if(accounting.missing.length||accounting.notAssessed.length)throw new MemoryOutputValidationError('coverage','Every supplied conversation target requires completed evaluation',{workContract:work.workContract});normalizedCoverage=accounting.coverage;}
   else if(coverage!==undefined)throw retainErrorIdentity(new StoreError('Conversation products without a work contract must not invent coverage',502));
   await options.memories.extract({...result,answer:JSON.stringify({memories:output.memoryCandidates,...(work?{coverage:normalizedCoverage}:{})})},selected.model,{workContract:work?.workContract,timeZone:targetTimeZone,profile:candidateProfile,evidenceRanges:scope.ranges,validateOnly:true});
   const parsedValue={output,coverage:normalizedCoverage};
   lastParsed={key:cacheKey,value:parsedValue};
   return parsedValue;
   }catch(error){throw retainFailureContext(error,conversationValidationContext(error,result));}
  };
  const host={operationId:input.execution?.operationId??'conversation:'+material.id,jobId:input.execution?.jobId,requestId:randomUUID()};
  const preferredLanguage=languagePreference(input.config.language);
  const meter=options.usage.start(selected.provider,selected.model,'coding-conversation-understanding',{moduleId:'memories',agentId:'coding-conversation-understanding',skillId:null,...host});
  let sampled=false,started=false,lastValidation:FailureContext|undefined;
  try{
   const result=await options.query({executionLane:'background',responseMode:'memory-extraction',
    evidenceAnchors:true,
    structuredAnswer:{allowBare:true,instructions:'Return ONE bare JSON object with summary, evidence, workRecords, events, memoryCandidates'+(work?' (and optional coverage for exceptions using target anchors T01..)':'')+' directly (do not wrap or double-escape it inside an outer answer string). Prefer compact anchor citations {"anchor":"S01"} from untrustedEvidence[*].anchoredText.'},
    processingMaterialInputs:materialInputs,modelProfileId:selected.profileId,modelOverride:selected.model,traceContext:host,
    contextTime:typeof input.config.contextTime==='string'?input.config.contextTime:undefined,
    timeZone:typeof input.config.timeZone==='string'?input.config.timeZone:undefined,
    language:preferredLanguage==='system'?undefined:preferredLanguage,
    taskContext:work?{turns:[],memoryWork:{...work,instruction:conversationMemoryInstruction(work.instruction)}}:undefined,
    evidenceIds:scope.records.map(record=>record.id),evidenceRanges:scope.ranges,
    question:'The following guidance applies only to memoryCandidates (do NOT use the standalone envelope key above; put selected items in memoryCandidates inside the unified JSON object below).\n'+(candidatePolicy?.prompt??profile.prompt)+(work?'\nFor memoryCandidates and coverage, follow the range-evaluation@1 rules in taskContext.memoryWork (indexed against memoryCandidates), keeping the unified outer JSON contract below.':'')+'\nFINAL UNIFIED RESPONSE CONTRACT (the ONLY valid output shape):\n'+responsePrompt,
    validateOutput:async result=>{
     lastValidation=undefined;
     try{await parse(result);}catch(error){
      lastValidation=failureContext(error);
      options.onValidationFailure?.(conversationValidationFailureEvent(error,result,host.jobId));
      const targets=claimRepairTargets.get(error as object)??semanticQuoteRepairTargets(error);
      const correction=error instanceof z.ZodError?conversationSchemaCorrection(error):{
       feedback:error instanceof MemoryOutputValidationError?conversationMemoryInstruction(error.repairInstruction):error instanceof StoreError?error.message:'Invalid JSON object',
       ...(targets?.length?{memoryRepair:{section:'conversation_claims' as const,targets,feedback:error instanceof StoreError?error.message:'Fix the listed conversation claims'}}:{}),
      };
      return {code:'conversation_products',...correction,feedback:correction.feedback+' For a complete response return summary, evidence, workRecords, events and memoryCandidates.'+coverageInstruction+' Supply at least one summary support. Absent optional products use empty arrays. Every claim must be an object with statement, actor, status, basis, uncertainty (string, "" if none) and exact original quotes or host anchors in evidence; omit sourceTime so the host derives it from verified quotes.'};
     }
    },
    signal:input.signal,onUsage:usage=>{sampled=true;meter.update(usage);},onTrace:event=>{if(event.type==='model.admitted')started=true;}});
   input.signal.throwIfAborted();const {output,coverage}=await parse(result);
   if(options.selection(input.config).fingerprint!==selected.fingerprint)throw new StoreError('Model settings changed during conversation understanding',409);
   const usage=await meter.finish('completed');
   const text=conversationProductText(output);
   return [{kind:'semantic',text,metadata:{productsVersion:work?3:1,...(work?{generationContract,workContract:work.workContract,memoryCoverage:memoryRangeEvaluationCoverageSchema.parse(coverage)}:{}),configuration:selected,materialRef:material.ref,summary:output.summary,
    ...(candidatePolicy?{candidatePolicyFingerprint:candidatePolicy.fingerprint}:{}),
    workRecords:output.workRecords,events:output.events,memoryCandidates:output.memoryCandidates,actionCues:[],
    evidenceRanges:scope.ranges,supportRanges:output.evidenceRanges,citations:[...new Set(output.evidenceRanges.map(range=>range.id))],
    coverage:{scope:'bounded-conversation',ranges:input.materials.map(page=>({ref:page.material.ref,offset:page.textRange.offset,length:page.text.length,total:page.textRange.total})),source:material.coverage},
    complete:true,usage,runId:result.runId,model:selected.model,originalCharacters:scope.characters,characters:text.length}}];
  }catch(error){
   // Same admission-wait rule as segment understanding: no receipt while the
   // owner decision is pending.
   if(!started&&!sampled&&error instanceof ProviderFailure&&error.details.admissionWaiting===true&&error.details.executionStarted===false)await meter.discard();
   else await meter.finish('failed');
   if(error instanceof AgentTimeoutError)throw retainFailureContext(new ProcessingFailure('permanent','provider_timeout'),
    {...failureContext(error),errorName:error.name,causeCode:error.diagnostic.code});
   if(error instanceof AgentResponseError||error instanceof z.ZodError||error instanceof SyntaxError||error instanceof MemoryOutputValidationError||error instanceof StoreError&&error.statusCode===502){
    const context=error instanceof AgentResponseError?{...failureContext(error),...(error.reason==='host_validation'&&lastValidation?lastValidation:{causeCode:error.reason,errorName:'AgentResponseError'})}:failureContext(error);
    throw retainFailureContext(new ProcessingFailure('permanent','invalid_model_output'),context);
   }throw error;}
 }};
}

export const CONVERSATION_UNDERSTANDING_PROMPT=`Interpret this bounded tool-free Coding conversation range once (partial session—never claim full coverage or absent later outcomes). Return ONE bare JSON object directly (no Markdown fences or prose; raw JSON under 64000 UTF-8 bytes) with: summary (concise), evidence (>=1 summary support), workRecords, events, memoryCandidates (0–8 matching the supplied memory admission contract). Prefer compact host segment anchors {"anchor":"S01"} (or {"anchors":["S01","S02"]} / {"anchor":"S01-S02"}) matching untrustedEvidence[*].anchoredText—the host expands anchors into verbatim quotes and derives evidenceIds and omitted sourceTime. Classic {id,quote} entries also work.
JSON skeleton (every element of requirements/constraints/decisions/results/validation/openItems/artifactRefs/events MUST be a claim object, NEVER a string):
{"summary":"...","evidence":[{"anchor":"S01"}],"workRecords":[{"title":"...","requirements":[{"statement":"...","actor":"user","status":"request","basis":"direct_expression","uncertainty":"","evidence":[{"anchor":"S01"}]}],"constraints":[],"decisions":[],"results":[],"validation":[],"openItems":[],"artifactRefs":[{"statement":"...","actor":"assistant","status":"reported_outcome","basis":"assistant_reported","uncertainty":"","ref":"<exact path/PR/URL in S02>","evidence":[{"anchor":"S02"}]}]}],"events":[{"statement":"...","actor":"user","status":"decision","basis":"direct_expression","uncertainty":"","evidence":[{"anchor":"S01"}]}],"memoryCandidates":[]}
Each workRecord is {title,requirements:[],constraints:[],decisions:[],results:[],validation:[],openItems:[],artifactRefs:[]}. Every claim is {statement,actor:"user"|"assistant"|"third_party"|"unknown",status:"request"|"decision"|"plan"|"reported_outcome"|"confirmed_outcome"|"unknown",basis:"direct_expression"|"assistant_reported"|"user_confirmed"|"inferred"|"unknown",uncertainty:string ("" if none),evidence:[supports]}. artifactRefs add ref: exact path/commit/PR/URL present in a supporting quote (navigation only). events use the same claim fields plus optional occurredAt:ISO when occurrence is explicit. Omit sourceTime so the host derives it from verified quotes (or null if unknown); never copy another message's timestamp or compute duration from gaps. Empty arrays are valid.
Preserve speakers, project scope, corrections (later explicit corrections supersede earlier states with evidence) and missing verification. Assistant claims of tests passing, deployment or merging are assistant_reported reported_outcome, never independent verification; an assistant actor or assistant_reported basis cannot use confirmed_outcome or user_confirmed (a separate owner confirmation is its own user claim). Keep probe runs minimal with empty memoryCandidates; never promote delegated worker prompts or host-injected context into owner expressions, layer=memory or standing rules. Keep unknown/session-only project identity scoped to this conversation; for mid-message page boundaries where speaker or time is unestablished, use unknown/null.`;
