import {codingNextStepSchema,sourceContentTime,type CaptureRecord,type FeedItem} from '@mote/shared';
import type {QueryInput} from '@mote/agent';
import {z} from 'zod';
import {StoreError} from './evidence-store.js';
import {codingMessageProof} from './coding-session-context.js';

const uuid=z.string().uuid();
export const assistantOutputText=z.string().trim().min(1).max(8000);
export const assistantOriginalQuote=z.object({id:uuid,quote:z.string().min(1).max(2000),offset:z.number().int().nonnegative().safe()}).strict();
export const assistantWorkEvidenceRef=z.object({workEvidenceIndex:z.number().int().nonnegative().safe()}).strict();
export const assistantActivityEvidenceRef=z.object({evidenceIndex:z.number().int().nonnegative().safe(),quote:z.string().min(1).max(2000).optional()}).strict();
export const assistantCardProposal=z.object({
 action:z.enum(['new','update','resolve','confirm']),cardId:uuid.nullable(),relatedCardIds:z.array(uuid).max(100),
 title:z.string().trim().min(1).max(500),body:assistantOutputText,reason:assistantOutputText,
 evidence:z.array(assistantOriginalQuote).min(1).max(20),matterId:uuid.nullable().default(null),
 codingNextStep:codingNextStepSchema.extend({request:assistantOriginalQuote}).optional(),
}).strict();

export function readAssistantCardOutput<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,answer:string):T {
 try{return schema.parse(JSON.parse(answer));}
 catch{throw new StoreError('Assistant analysis output is invalid',409);}
}

/** Select the structured task mode and repair product-specific output inside the
 * existing model turn. Publication still checks the current evidence and scope. */
export function withAssistantCardOutput<T>(input:QueryInput,schema:z.ZodType<T,z.ZodTypeDef,unknown>,format:string,check?:(value:T)=>string|undefined):QueryInput {
 const reject=(detail:string)=>({code:'assistant_output_schema',feedback:`Return the review as a JSON object with no surrounding Markdown or explanation. ${format} Empty arrays are valid. ${detail}`});
 return {...input,responseMode:'other',structuredAnswer:{instructions:format,allowBare:true},validateOutput:async result=>{
  const previous=await input.validateOutput?.(result);if(previous)return previous;
  let decoded:unknown;
  try{decoded=JSON.parse(result.answer);}catch{return reject('The answer did not contain a JSON object.');}
  const parsed=schema.safeParse(decoded);
  if(!parsed.success)return reject(parsed.error.issues.slice(0,3).map(issue=>`Correct ${issue.path.join('.')||'the top-level object'} (${issue.code}).`).join(' '));
  const detail=check?.(parsed.data);if(detail)return reject(detail);
 }};
}

type Original=z.infer<typeof assistantOriginalQuote>;
export function activityUpdate(record:CaptureRecord,proof:Original,kind:NonNullable<FeedItem['activity']>['kind']){
 const at=codingMessageProof(record,proof)?.recordedAt??sourceContentTime(record);
 return {kind,at:new Date(at).toISOString()};
}
type WorkEvidenceRef=z.infer<typeof assistantWorkEvidenceRef>;
export function selectAssistantWorkEvidence<T extends {id:string;quote:string;offset?:number}>(refs:readonly (T|WorkEvidenceRef)[],workEvidence?:readonly Original[]):(Original|T)[]{
 return refs.flatMap(ref=>{
  const proof='workEvidenceIndex' in ref?workEvidence?.[ref.workEvidenceIndex]:ref;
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
