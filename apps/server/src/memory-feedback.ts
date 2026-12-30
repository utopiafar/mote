import {sha256} from './evidence-store.js';
import {z} from 'zod';
import type {MemoryWorkMember,MemoryWorkCoverage,MemoryWorkInspection} from './memory-work-contract.js';
import type {ModelConfiguration} from './model-configuration.js';
export type MemoryFeedbackRequest={jobId:string;batchId:string;round:number;contextTime:string;configuration?:ModelConfiguration;targets:MemoryWorkMember[];authorized:MemoryWorkMember[];coverage:MemoryWorkCoverage;history?:MemoryWorkInspection[];requireNewContext?:boolean};
export const memoryFeedbackGroupSchema=z.object({memberKeys:z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1),contextKeys:z.array(z.string().regex(/^[a-f0-9]{64}$/)),instruction:z.string().min(1).max(4000)}).strict();
export type MemoryFeedbackGroup=z.infer<typeof memoryFeedbackGroupSchema>&{id:string;goal:string};
export type MemoryFeedbackPlan={workId:string;groups:MemoryFeedbackGroup[]};
const MAX_FEEDBACK_CHARS=12000;
const FEEDBACK_GOAL='Resolve unfinished target ranges with authorized background context';
const FEEDBACK_INSTRUCTION='Use the supplied authorized background context to evaluate each target range. Preserve every target provenance, coverage entry, and independent evidence requirement without emitting standalone memories for background-only ranges.';
export function hasNewMemoryContext(request:MemoryFeedbackRequest,targetKey:string,contextKey:string){return targetKey!==contextKey&&!(request.history??[]).some(inspection=>inspection.targets.some(target=>target.key===targetKey)&&[...inspection.targets,...inspection.contextMembers].some(member=>member.key===contextKey));}
export function hasUsefulMemoryFeedbackScope(request:MemoryFeedbackRequest){return !request.requireNewContext||request.targets.every(target=>request.authorized.some(context=>(request.coverage.find(row=>row.key===target.key)?.contextRefs??[]).some(ref=>ref===context.key||ref===context.id||ref===context.materialRef)&&hasNewMemoryContext(request,target.key,context.key)));}
/** Exact authorization and normal original packing govern feedback groups;
 * member counts never narrow the already authorized catalog. */
export function validMemoryFeedbackGroup(request:MemoryFeedbackRequest,input:unknown){
 const parsed=memoryFeedbackGroupSchema.safeParse(input);if(!parsed.success)return false;
 const {memberKeys,contextKeys}=parsed.data,keys=[...memberKeys,...contextKeys];
 const progress=!request.requireNewContext||memberKeys.every(key=>contextKeys.some(contextKey=>hasNewMemoryContext(request,key,contextKey)));
 return progress&&new Set(keys).size===keys.length&&memberKeys.every(key=>request.targets.some(member=>member.key===key))&&contextKeys.every(key=>request.authorized.some(member=>member.key===key))&&memberKeys.reduce((sum,key)=>sum+(request.authorized.find(member=>member.key===key)?.length??Infinity),0)<=MAX_FEEDBACK_CHARS&&contextKeys.reduce((sum,key)=>sum+(request.authorized.find(member=>member.key===key)?.length??Infinity),0)<=MAX_FEEDBACK_CHARS;
}
export function validMemoryFeedbackPlan(request:MemoryFeedbackRequest,groups:MemoryFeedbackGroup[]){const keys=groups.flatMap(group=>group.memberKeys);return groups.length>0&&groups.every(group=>validMemoryFeedbackGroup(request,{memberKeys:group.memberKeys,contextKeys:group.contextKeys,instruction:group.instruction}))&&new Set(keys).size===keys.length&&keys.length===request.targets.length&&request.targets.every(member=>keys.includes(member.key));}

/** Deterministically resolve explicit model-emitted `contextRefs` against the
 * job's already authorized sibling catalog within normal transport bounds. */
export function resolveMemoryFeedbackPlan(request:MemoryFeedbackRequest):MemoryFeedbackPlan|undefined {
 if(!request.targets.length||request.round<1||request.round>2)return;
 const lengthByKey=new Map(request.authorized.map(member=>[member.key,member.length]));
 const buckets:{memberKeys:string[];memberChars:number;contextKeys:string[];contextChars:number}[]=[];
 for(const target of request.targets){
  if(target.length>MAX_FEEDBACK_CHARS)return;
  const refs=request.coverage.find(row=>row.key===target.key)?.contextRefs??[];
  if(!refs.length||new Set(refs).size>8)return;
  const matched=request.authorized.filter(context=>
   context.key!==target.key&&
   refs.some(ref=>ref===context.key||ref===context.id||ref===context.materialRef)&&
   hasNewMemoryContext(request,target.key,context.key));
  // A subset would silently change the requested evaluation. Fall back
  // to unresolved planning when the entire vector cannot be honored.
  if(refs.some(ref=>!matched.some(context=>ref===context.key||ref===context.id||ref===context.materialRef)))return;
  const selectedKeys:string[]=[];let selectedChars=0;
  for(const context of matched){
   if(selectedKeys.includes(context.key))continue;
   if(selectedChars+context.length>MAX_FEEDBACK_CHARS)return;
   selectedKeys.push(context.key);selectedChars+=context.length;
  }
  if(!selectedKeys.length)return;
  const existing=buckets.find(bucket=>{
   if(bucket.memberChars+target.length>MAX_FEEDBACK_CHARS)return false;
   if(bucket.contextKeys.includes(target.key)||selectedKeys.some(key=>bucket.memberKeys.includes(key)))return false;
   const addedChars=selectedKeys.filter(key=>!bucket.contextKeys.includes(key)).reduce((sum,key)=>sum+(lengthByKey.get(key)??Infinity),0);
   return bucket.contextChars+addedChars<=MAX_FEEDBACK_CHARS;
  });
  if(existing){
   existing.memberKeys.push(target.key);existing.memberChars+=target.length;
   for(const key of selectedKeys)if(!existing.contextKeys.includes(key)){existing.contextKeys.push(key);existing.contextChars+=lengthByKey.get(key)??0;}
  }else buckets.push({memberKeys:[target.key],memberChars:target.length,contextKeys:selectedKeys,contextChars:selectedChars});
 }
 const groups:MemoryFeedbackGroup[]=buckets.map((bucket,index)=>({
  id:`direct-feedback:${request.jobId}:${request.batchId}:${request.round}:${index}`,
  goal:FEEDBACK_GOAL,
  memberKeys:bucket.memberKeys,
  contextKeys:bucket.contextKeys,
  instruction:FEEDBACK_INSTRUCTION,
 }));
 if(!validMemoryFeedbackPlan(request,groups))return;
 return {workId:'direct-feedback:'+sha256(JSON.stringify([request.jobId,request.batchId,request.round,groups])),groups};
}

export function memoryFeedbackBatchId(groupId:string){const hash=sha256(groupId);return hash.slice(0,8)+'-'+hash.slice(8,12)+'-4'+hash.slice(13,16)+'-8'+hash.slice(17,20)+'-'+hash.slice(20,32);}
