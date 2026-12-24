import {codingNextStepSchema,sourceContentTime,type CaptureRecord,type FeedItem} from '@mote/shared';
import type {AgentAnswer,QueryInput} from '@mote/agent';
import {z} from 'zod';
import {StoreError} from './evidence-store.js';
import {mobileStatusOnly} from './assistant-mobile-feed.js';
import {codingMessageProof} from './coding-session-context.js';
import {HOST_AUTHORITY_KEYS,validationLocation,validationProblem} from './memory-validation.js';

const uuid=z.string().uuid();
export const assistantOutputText=z.string().trim().min(1).max(8000);
export const assistantExactOriginalQuote=z.object({id:uuid,quote:z.string().min(1).max(2000),offset:z.number().int().nonnegative().safe()});
export const assistantOriginalQuote=z.object({id:uuid,quote:z.string().min(1).max(2000),offset:z.preprocess(value=>value===null?undefined:value,z.number().int().nonnegative().safe().optional())});
export const assistantWorkEvidenceRef=z.object({workEvidenceIndex:z.number().int().nonnegative().safe(),quote:z.string().min(1).max(2000).optional()});
export const assistantActivityEvidenceRef=z.object({evidenceIndex:z.number().int().nonnegative().safe(),quote:z.string().min(1).max(2000).optional()});
export const assistantCardProposal=z.object({
 action:z.enum(['new','update','resolve','confirm']),cardId:uuid.nullable(),relatedCardIds:z.array(uuid).max(100),
 title:z.string().trim().min(1).max(500),body:assistantOutputText,reason:assistantOutputText,
 evidence:z.array(assistantOriginalQuote).min(1).max(20),matterId:uuid.nullable().default(null),
 codingNextStep:codingNextStepSchema.extend({request:assistantExactOriginalQuote}).optional(),
});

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
const KNOWN_SCHEMA_KEYS=new Set('answer citationIds draft reason cards commitments recordingItems activities action cardId relatedCardIds title body reminderReason feed category subject gist matterId codingNextStep request evidence id offset length quote workEvidenceIndex evidenceIndex commitmentId kind occurredAt summary changes direction dueText caveat progress update memories coverage capacity saturated sourceTime actor status basis uncertainty ref memoryCandidates workRecords events actionCues'.split(' '));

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
 if(issue.code==='invalid_type')return issue.received==='undefined'?'missing_required_field':`invalid_type; expected ${issue.expected}, received ${issue.received}`;
 if(issue.code==='invalid_enum_value')return `invalid_enum_value; expected ${issue.options.join('|')}`;
 if(issue.code==='invalid_literal'&&['string','number','boolean'].includes(typeof issue.expected))return `invalid_literal; expected ${JSON.stringify(issue.expected)}`;
 if(issue.code==='invalid_string'&&typeof issue.validation==='string')return `invalid_string; expected ${issue.validation}`;
 if(issue.code==='too_big')return `too_big; max ${issue.maximum}`;
 if(issue.code==='too_small')return `too_small; min ${issue.minimum}`;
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

function parseStructuredJsonObject(answer:string):unknown {
 const clean=answer.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,'');
 return JSON.parse(clean);
}

function findForbiddenAuthorityKey(value:unknown,path:(string|number)[]=[]):{path:(string|number)[];keys:string[]}|undefined {
 if(Array.isArray(value)){
  for(const [index,item] of value.entries()){
   const found=findForbiddenAuthorityKey(item,[...path,index]);
   if(found)return found;
  }
  return;
 }
 if(!value||typeof value!=='object')return;
 const bad=Object.keys(value).filter(key=>HOST_AUTHORITY_KEYS.has(key));
 if(bad.length)return {path,keys:bad};
 for(const [key,item] of Object.entries(value)){
  const found=findForbiddenAuthorityKey(item,[...path,key]);
  if(found)return found;
 }
}

export function readAssistantCardOutput<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,answer:string):T {
 try{
  const decoded=parseStructuredJsonObject(answer);
  if(findForbiddenAuthorityKey(decoded))throw new Error('Forbidden host-owned keys');
  return schema.parse(decoded);
 }
 catch{throw new StoreError('Assistant analysis output is invalid',409);}
}

/** Select the structured task mode and repair product-specific output inside the
 * existing model turn. Publication still checks the current evidence and scope. */
export function withAssistantCardOutput<T>(
 input:QueryInput,
 schema:z.ZodType<T,z.ZodTypeDef,unknown>,
 format:string,
 check?:(value:T,result:AgentAnswer)=>AssistantCheckIssue|undefined|Promise<AssistantCheckIssue|undefined>,
 onValidationFailure?:(failure:AssistantValidationFailure)=>void,
):QueryInput {
 const reject=(detail:string)=>({code:'assistant_output_schema',feedback:`Return the review as a JSON object with no surrounding Markdown or explanation. ${detail}`});
 return {...input,responseMode:'other',structuredAnswer:{instructions:format,allowBare:true},validateOutput:async result=>{
  const previous=await input.validateOutput?.(result);if(previous)return previous;
  let decoded:unknown;
  try{decoded=parseStructuredJsonObject(result.answer);}catch{
   onValidationFailure?.({runId:result.runId,code:'assistant_output_schema',problem:'invalid_json'});
   return reject('The answer did not contain a JSON object.');
  }
  const forbidden=findForbiddenAuthorityKey(decoded);
  if(forbidden){
   const issue=describeAssistantSchemaIssue({code:'unrecognized_keys',path:forbidden.path,keys:forbidden.keys,message:`Unrecognized key(s) in object: ${forbidden.keys.join(', ')}`});
   const fieldPath=issue.path.length?validationLocation(issue.path):undefined;
   onValidationFailure?.({
    runId:result.runId,
    code:'assistant_output_schema',
    ...(fieldPath&&fieldPath!=='unrecognized_field'?{fieldPath}:{}),
    problem:issue.problem,
   });
   return reject(issue.feedback);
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
  const issue=await check?.(parsed.data,result);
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

type Original={id:string;quote:string;offset:number};
export function activityUpdate(record:CaptureRecord,proof:Pick<Original,'quote'>&{offset?:number},kind:NonNullable<FeedItem['activity']>['kind']){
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

export function containsExactAssistantQuote(originals:readonly Original[],quote:Original){
 return originals.some(original=>original.id===quote.id&&original.offset<=quote.offset&&
  original.quote.slice(quote.offset-original.offset,quote.offset-original.offset+quote.quote.length)===quote.quote);
}

/** Resolve an exact verbatim quote against supplied spans. Matches the supplied
 * offset directly when valid; otherwise falls back only when the quote occurs
 * uniquely across the supplied spans for that evidence ID (never rebinding an
 * ambiguous repeated substring). */
export function resolveAssistantOriginalQuote(originals:readonly Original[],quote:{id:string;quote:string;offset?:number}):Original|undefined {
 if(quote.offset!==undefined&&containsExactAssistantQuote(originals,{id:quote.id,offset:quote.offset,quote:quote.quote})){
  return {id:quote.id,offset:quote.offset,quote:quote.quote};
 }
 const offsets=new Set<number>();
 for(const original of originals){
  if(original.id!==quote.id)continue;
  let from=0;
  while(from<=original.quote.length-quote.quote.length){
   const index=original.quote.indexOf(quote.quote,from);
   if(index<0)break;
   offsets.add(original.offset+index);
   if(offsets.size>1)return undefined;
   from=index+1;
  }
 }
 if(offsets.size===1){
  const [offset]=offsets;
  return {id:quote.id,offset,quote:quote.quote};
 }
}

export function containsAssistantQuote(originals:readonly Original[],quote:{id:string;quote:string;offset?:number}){
 return Boolean(resolveAssistantOriginalQuote(originals,quote));
}

type ProposedCard=z.infer<typeof assistantCardProposal>;
export function assistantCardQuoteIssue(cards:readonly ProposedCard[],originals:readonly Original[]){
 for(const [index,card] of cards.entries()){
  if(card.evidence.some(proof=>!containsAssistantQuote(originals,proof))||
   card.codingNextStep&&!containsExactAssistantQuote(originals,card.codingNextStep.request))
   return `Card ${index+1} contains a quote outside its supplied original. Copy its id, offset and quote exactly or omit the unsupported card.`;
 }
}

const RECAP_CATEGORY=/^回顾$/;
const RECAP_TITLE_PREFIX=/^(?:回顾|复盘|总结|今日回顾|事件回顾)[：:\s]/;
const ACTIONABLE_OFFER_HINT=/(?:我可以|我来|帮你|为您|为你|起草|整理|核对|对比|准备|生成|汇总|查一下|发一封|列一个|拆解|跟进|梳理|Draft|Prepare|Check|Compare|Summarize|Follow up)/i;

/** Enforce strict Feed vs Ideas type separation: reject non-actionable recap
 * suggestions (feed.category="回顾", feed.action="无"/"none", or recap-prefixed
 * titles with no concrete deliverable offer) and instruct moving them to activities[]. */
export function assistantCardActionabilityIssue(
 cards:readonly (Pick<ProposedCard,'action'|'title'|'body'>&{feed?:{category?:string;action?:string;gist?:string}})[],
){
 for(const [index,card] of cards.entries()){
  if(card.action!=='new')continue;
  const category=card.feed?.category?.trim()??'';
  const feedAction=card.feed?.action?.trim().toLocaleLowerCase()??'';
  if(mobileStatusOnly([card.title,feedAction,card.feed?.gist].join(' '),card.body)){
   return `Card ${index+1} describes an idle screen or empty comments. Omit it unless a concrete owner request and supporting content are available.`;
  }
  if(RECAP_CATEGORY.test(category)||feedAction==='无'||feedAction==='none'){
   return `Card ${index+1} is a non-actionable recap (feed.category="回顾" or feed.action="无"). Move event recaps to activities[] and emit action:"new" in cards[] only for a concrete task Mote can execute.`;
  }
  if(RECAP_TITLE_PREFIX.test(card.title.trim())&&!ACTIONABLE_OFFER_HINT.test(`${card.title}\n${card.body}`)){
   return `Card ${index+1} looks like a recap rather than an actionable offer. Move recaps to activities[] or rewrite title/body as a concrete offer Mote can perform.`;
  }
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
