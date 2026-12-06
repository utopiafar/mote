import {codingNextStepSchema,sourceContentTime,type CaptureRecord,type FeedItem} from '@mote/shared';
import type {QueryInput} from '@mote/agent';
import {z} from 'zod';
import {StoreError} from './evidence-store.js';
import {codingMessageProof} from './coding-session-context.js';
import {validationLocation,validationProblem} from './memory-validation.js';

const uuid=z.string().uuid();
export const assistantOutputText=z.string().trim().min(1).max(8000);
export const assistantOriginalQuote=z.object({id:uuid,quote:z.string().min(1).max(2000),offset:z.number().int().nonnegative().safe()}).strict();
export const assistantWorkEvidenceRef=z.object({workEvidenceIndex:z.number().int().nonnegative().safe(),quote:z.string().min(1).max(2000).optional()}).strict();
export const assistantActivityEvidenceRef=z.object({evidenceIndex:z.number().int().nonnegative().safe(),quote:z.string().min(1).max(2000).optional()}).strict();
export const assistantCardProposal=z.object({
 action:z.enum(['new','update','resolve','confirm']),cardId:uuid.nullable(),relatedCardIds:z.array(uuid).max(100),
 title:z.string().trim().min(1).max(500),body:assistantOutputText,reason:assistantOutputText,
 evidence:z.array(assistantOriginalQuote).min(1).max(20),matterId:uuid.nullable().default(null),
 codingNextStep:codingNextStepSchema.extend({request:assistantOriginalQuote}).optional(),
}).strict();

export type AssistantValidationFailure={
 readonly runId?:string;
 readonly code:string;
 readonly fieldPath?:string;
 readonly problem?:string;
};
export type AssistantCheckIssue=string|{
 readonly code:string;
 readonly detail:string;
 readonly fieldPath?:string;
 readonly problem?:string;
};

/** Only static schema/protocol-owned keys may be named in feedback so private
 * model-authored keys can never be echoed into repair prompts or traces. */
const KNOWN_SCHEMA_KEYS=new Set('answer citationIds draft reason cards commitments recordingItems activities action cardId relatedCardIds title body reminderReason feed category subject gist matterId codingNextStep request evidence id offset length quote workEvidenceIndex evidenceIndex commitmentId kind occurredAt summary changes direction dueText progress update memories coverage capacity saturated sourceTime actor status basis uncertainty ref memoryCandidates workRecords events actionCues'.split(' '));

function pickClosestUnionBranch(unionErrors:readonly z.ZodError[]):z.ZodError|undefined {
 let best:z.ZodError|undefined;
 let bestScore=Infinity;
 for(const branch of unionErrors){
  if(!branch.issues.length)continue;
  // Missing required keys strongly indicate a non-matching branch, whereas
  // unrecognized_keys or refinement mismatches point to the intended branch.
  const score=branch.issues.reduce((sum,item)=>sum+(item.code==='invalid_type'&&item.received==='undefined'?3:1),0);
  if(score<bestScore){bestScore=score;best=branch;}
 }
 return best;
}

function describeLeafIssue(issue:z.ZodIssue):string {
 if(issue.code==='unrecognized_keys'){
  const keys=issue.keys.filter(key=>KNOWN_SCHEMA_KEYS.has(key)).slice(0,3);
  return keys.length?`unrecognized_keys: ${keys.join(', ')}`:'unrecognized_keys';
 }
 if(issue.code==='invalid_type'&&issue.received==='undefined')return 'missing_required_field';
 if(issue.code==='invalid_enum_value')return `invalid_enum_value; expected ${issue.options.join('|')}`;
 return issue.code;
}

export function describeAssistantSchemaIssue(issue:z.ZodIssue):{path:(string|number)[];problem:string;feedback:string} {
 if(issue.code==='invalid_union'&&issue.unionErrors.length){
  const closest=pickClosestUnionBranch(issue.unionErrors);
  const primary=closest?.issues[0];
  if(primary){
   const targetPath=primary.path.length?primary.path:issue.path;
   const loc=targetPath.join('.')||'the top-level object';
   const detail=closest!.issues.slice(0,2).map(item=>{
    const sub=item.path.slice(issue.path.length).join('.');
    return sub?`${sub}: ${describeLeafIssue(item)}`:describeLeafIssue(item);
   }).join('; ');
   return {path:targetPath,problem:validationProblem(primary),feedback:`Correct ${loc} (${detail}).`};
  }
 }
 const loc=issue.path.join('.')||'the top-level object';
 return {path:issue.path,problem:validationProblem(issue),feedback:`Correct ${loc} (${describeLeafIssue(issue)}).`};
}

export function readAssistantCardOutput<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,answer:string):T {
 try{return schema.parse(JSON.parse(answer));}
 catch{throw new StoreError('Assistant analysis output is invalid',409);}
}

/** Select the structured task mode and repair product-specific output inside the
 * existing model turn. Publication still checks the current evidence and scope. */
export function withAssistantCardOutput<T>(
 input:QueryInput,
 schema:z.ZodType<T,z.ZodTypeDef,unknown>,
 format:string,
 check?:(value:T)=>AssistantCheckIssue|undefined,
 onValidationFailure?:(failure:AssistantValidationFailure)=>void,
):QueryInput {
 const reject=(detail:string)=>({code:'assistant_output_schema',feedback:`Return the review as a JSON object with no surrounding Markdown or explanation. ${format} Empty arrays are valid. ${detail}`});
 return {...input,responseMode:'other',structuredAnswer:{instructions:format,allowBare:true},validateOutput:async result=>{
  const previous=await input.validateOutput?.(result);if(previous)return previous;
  let decoded:unknown;
  try{decoded=JSON.parse(result.answer);}catch{
   onValidationFailure?.({runId:result.runId,code:'assistant_output_schema',problem:'invalid_json'});
   return reject('The answer did not contain a JSON object.');
  }
  const parsed=schema.safeParse(decoded);
  if(!parsed.success){
   const described=parsed.error.issues.slice(0,3).map(describeAssistantSchemaIssue);
   const first=described[0];
   const fieldPath=first&&first.path.length?validationLocation(first.path):undefined;
   onValidationFailure?.({
    runId:result.runId,
    code:'assistant_output_schema',
    ...(fieldPath&&fieldPath!=='unrecognized_field'?{fieldPath}:{}),
    ...(first?{problem:first.problem}:{}),
   });
   return reject(described.map(item=>item.feedback).join(' '));
  }
  const issue=check?.(parsed.data);
  if(issue){
   if(typeof issue==='string'){
    onValidationFailure?.({runId:result.runId,code:'assistant_output_schema'});
    return reject(issue);
   }
   onValidationFailure?.({
    runId:result.runId,
    code:issue.code,
    ...(issue.fieldPath?{fieldPath:issue.fieldPath}:{}),
    ...(issue.problem?{problem:issue.problem}:{}),
   });
   return reject(issue.detail);
  }
 }};
}

type Original=z.infer<typeof assistantOriginalQuote>;
export function activityUpdate(record:CaptureRecord,proof:Original,kind:NonNullable<FeedItem['activity']>['kind']){
 const at=codingMessageProof(record,proof)?.recordedAt??sourceContentTime(record);
 return {kind,at:new Date(at).toISOString()};
}
type WorkEvidenceRef=z.infer<typeof assistantWorkEvidenceRef>;
export function resolveAssistantWorkEvidence(ref:WorkEvidenceRef,workEvidence?:readonly Original[]):Original|undefined {
 const entry=workEvidence?.[ref.workEvidenceIndex];
 if(!entry)return;
 if(ref.quote===undefined)return entry;
 const offset=entry.quote.indexOf(ref.quote);
 return offset>=0?{id:entry.id,offset:entry.offset+offset,quote:ref.quote}:undefined;
}
export function selectAssistantWorkEvidence<T extends {id:string;quote:string;offset?:number}>(refs:readonly (T|WorkEvidenceRef)[],workEvidence?:readonly Original[]):(Original|T)[]{
 return refs.flatMap(ref=>{
  const proof='workEvidenceIndex' in ref?resolveAssistantWorkEvidence(ref,workEvidence):ref;
  return proof?[proof]:[];
 });
}
export function indexedAssistantWorkEvidence(proofs:readonly Original[]){
 return proofs.map((proof,index)=>({...proof,index}));
}

export function containsAssistantQuote(originals:readonly Original[],quote:Original){
 return originals.some(original=>original.id===quote.id&&original.offset<=quote.offset&&
  original.quote.slice(quote.offset-original.offset,quote.offset-original.offset+quote.quote.length)===quote.quote);
}

type ProposedCard=z.infer<typeof assistantCardProposal>;
export function assistantCardQuoteIssue(cards:readonly ProposedCard[],originals:readonly Original[]){
 for(const [index,card] of cards.entries()){
  const proofs=[...card.evidence,...(card.codingNextStep?[card.codingNextStep.request]:[])];
  if(proofs.some(proof=>!containsAssistantQuote(originals,proof)))
   return `Card ${index+1} contains a quote outside its supplied original. Copy its id, offset and quote exactly or omit the unsupported card.`;
 }
}

/** Shared owner-request verification for Coding next-step ideas across follow-up and onboarding. */
export function isVerifiedCodingNextStepRequest(
 request:CaptureRecord|undefined,
 coding:NonNullable<ProposedCard['codingNextStep']>,
 action:ProposedCard['action'],
):boolean {
 return Boolean(
  request&&
  (coding.kind==='decision')===(action==='confirm')&&
  codingMessageProof(request,coding.request)?.speaker==='user'&&
  !['third_party','mixed'].includes(request.attributionContext?.ownerRelation??'unknown'),
 );
}

export function withCodingRequestEvidence(evidence:readonly Original[],coding:ProposedCard['codingNextStep']){
 if(!coding)return {evidence:[...evidence],codingNextStep:undefined};
 const {request,...step}=coding;
 const nextEvidence=evidence.some(proof=>proof.id===request.id&&proof.offset===request.offset&&proof.quote===request.quote)
  ?[...evidence]:[...evidence,request];
 return {evidence:nextEvidence,codingNextStep:codingNextStepSchema.parse(step)};
}
