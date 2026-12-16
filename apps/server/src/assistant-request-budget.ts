import {assembleHostContext,estimateSerializedTokens,originalEvidenceReceipt,type ContextRecord,type QueryInput} from '@mote/agent';
import {StoreError} from './evidence-store.js';
import {canonicalRecipeJson} from './recipe-contract.js';

export type AssistantRequestCapacity={contextWindow:number;maxOutputTokens:number;outputReserve?:number;draftTokens:number;language?:QueryInput['language']};
type Original={id:string;offset:number;quote:string};

/** A native review can stage its original receipts from the saved Assistant
 * snapshot without copying the same quotes through the batch context. */
export function assistantBatchContext<T extends {originals:readonly Original[]}>(context:T,maxBytes:number,canSeed:()=>boolean){
 const bytes=Buffer.byteLength(JSON.stringify(context));
 if(bytes<=maxBytes||!context.originals.length||!canSeed())return {context,bytes};
 const {originals:_,...withoutQuoteCopies}=context;
 return {context:withoutQuoteCopies,bytes:Buffer.byteLength(JSON.stringify(withoutQuoteCopies))};
}

/** The follow-up snapshot already selects exact originals. Deliver those spans
 * as seeds, retaining every backing original as a complete, paged read grant.
 * The frozen batch keeps the full ID set for authority, citations and erasure.
 * This also applies when the owner retries an older saved batch. */
export function assistantQueryInput(input:QueryInput,originals:readonly Original[],records:readonly ContextRecord[]):QueryInput{
 const allowed=new Set(input.evidenceIds),byId=new Map(records.map(record=>[record.id,record]));
 if(byId.size!==allowed.size||records.some(record=>!allowed.has(record.id)))throw new StoreError('Assistant evidence is no longer permitted',409);
 const readRanges=records.filter(record=>record.ocrText.length).map(record=>({id:record.id,offset:0,length:record.ocrText.length}));
 if(!originals.length){
  if(!input.evidenceIds?.length)return input;
  // Never inline hundreds of background context records as full seeds when the
  // target review has zero quoted text spans (e.g. an empty/metadata-only file).
  // Retain one minimal seed ID to satisfy the restricted session contract and
  // expose all readable context through evidenceReadRanges.
  const seedId=input.evidenceIds.find(id=>!byId.get(id)?.ocrText.length)??input.evidenceIds[0]!;
  const seedRecord=byId.get(seedId)!;
  return {...input,evidenceIds:[seedId],
   ...(seedRecord.ocrText.length?{evidenceRanges:[{id:seedId,offset:0,length:Math.min(seedRecord.ocrText.length,1000)}]}:{evidenceRanges:undefined}),
   ...(readRanges.length?{evidenceReadRanges:readRanges}:{})};
 }
 const ranges=new Map<string,{id:string;offset:number;length:number}>();
 for(const original of originals){
  const record=byId.get(original.id);
  if(!record||!original.quote.length||record.ocrText.slice(original.offset,original.offset+original.quote.length)!==original.quote)
   throw new StoreError('Assistant quotation is no longer current',409);
  const range={id:original.id,offset:original.offset,length:original.quote.length};ranges.set(JSON.stringify(range),range);
 }
 return {...input,evidenceIds:[...new Set(originals.map(original=>original.id))],evidenceRanges:[...ranges.values()],
  evidenceReadRanges:readRanges};
}

/** The same envelope and original projection as dispatch, including escaping,
 * instructions, tools and output schema. This planning headroom is separate
 * from the native gate, which still checks every complete physical request. */
export function assistantRequestUsage(input:QueryInput,records:readonly ContextRecord[],capacity:AssistantRequestCapacity){
 const byId=new Map(records.map(record=>[record.id,record]));
 const ranges=input.evidenceRanges??input.evidenceIds?.map(id=>({id,offset:0,length:12000}))??[];
 const seeds=ranges.map(range=>{const record=byId.get(range.id);if(!record)throw new StoreError('Assistant evidence is no longer permitted',409);return originalEvidenceReceipt(record,range.offset,range.length,input.timeZone);});
 const {system,tools,prompt,outputSchema}=assembleHostContext({...input,language:input.language??capacity.language??'zh-CN'},seeds,capacity.draftTokens);
 const outputReserve=capacity.outputReserve??capacity.maxOutputTokens;
 const inputTokens=estimateSerializedTokens({system,tools,prompt,outputSchema}).tokens,bufferTokens=Math.ceil(capacity.contextWindow/10);
 const totalTokens=inputTokens+outputReserve+bufferTokens;
 return {inputTokens,outputTokens:outputReserve,bufferTokens,totalTokens,fits:totalTokens<=capacity.contextWindow};
}

/** Numeric-only diagnosis of an Assistant request that did not fit. Keys are
 * host-defined structure names; no original text, title or ID is included. */
export function assistantRequestBreakdown(input:QueryInput,originals:readonly Original[],records:readonly ContextRecord[],capacity:AssistantRequestCapacity):Record<string,number> {
 const out:Record<string,number>={contextWindow:capacity.contextWindow,maxOutputTokens:capacity.maxOutputTokens,
  outputReserveTokens:capacity.outputReserve??capacity.maxOutputTokens,bufferTokens:Math.ceil(capacity.contextWindow/10),draftTokens:capacity.draftTokens||0,
  evidenceCount:input.evidenceIds?.length??0,recordCount:records.length,recordChars:records.reduce((sum,record)=>sum+record.ocrText.length,0),
  originalCount:originals.length,originalChars:originals.reduce((sum,original)=>sum+original.quote.length,0)};
 const context=input.taskContext as Record<string,unknown>|undefined;
 if(context&&typeof context==='object'){
  out.taskContextBytes=Buffer.byteLength(JSON.stringify(context));
  for(const [key,value] of Object.entries(context).slice(0,32)){
   if(!/^[a-zA-Z][a-zA-Z0-9]{0,39}$/.test(key)||value===undefined)continue;
   out[`ctx_${key}_bytes`]=Buffer.byteLength(JSON.stringify(value)??'');
   if(Array.isArray(value))out[`ctx_${key}_count`]=value.length;
  }
 }
 const measure=(prefix:string,request:QueryInput)=>{
  try{
   const byId=new Map(records.map(record=>[record.id,record]));
   const ranges=request.evidenceRanges??request.evidenceIds?.map(id=>({id,offset:0,length:12000}))??[];
   const seeds=ranges.flatMap(range=>{const record=byId.get(range.id);return record?[originalEvidenceReceipt(record,range.offset,range.length,request.timeZone)]:[];});
   const {system,tools,prompt,outputSchema}=assembleHostContext({...request,assertContextAuthority:undefined,language:request.language??capacity.language??'zh-CN'},seeds,capacity.draftTokens);
   const usage=assistantRequestUsage({...request,assertContextAuthority:undefined},records,capacity);
   out[`${prefix}_rangeCount`]=ranges.length;out[`${prefix}_readRangeCount`]=request.evidenceReadRanges?.length??0;
   out[`${prefix}_systemTokens`]=estimateSerializedTokens(system).tokens;out[`${prefix}_toolsTokens`]=estimateSerializedTokens(tools).tokens;
   out[`${prefix}_promptTokens`]=estimateSerializedTokens(prompt).tokens;out[`${prefix}_schemaTokens`]=estimateSerializedTokens(outputSchema).tokens;
   out[`${prefix}_inputTokens`]=usage.inputTokens;out[`${prefix}_totalTokens`]=usage.totalTokens;
  }catch{out[`${prefix}_failed`]=1;}
 };
 let prepared:QueryInput|undefined;
 try{prepared=assistantQueryInput(input,originals,records);}catch{out.prepareFailed=1;}
 if(prepared){
  out.hasEvidenceRanges=prepared.evidenceRanges?.length?1:0;
  measure('full',prepared);
  // The smallest candidate the planner can try: paged catalog and at most one seed.
  const {originals:_,...withoutOriginals}=(prepared.taskContext??{}) as Record<string,unknown>;
  if(prepared.evidenceRanges?.length)measure('minimal',{...prepared,taskContext:{...withoutOriginals,originals} as unknown as QueryInput['taskContext'],evidenceReadRangeFormat:'paged',
   evidenceIds:[prepared.evidenceRanges[0]!.id],evidenceRanges:prepared.evidenceRanges.slice(0,1)});
  else if(prepared.evidenceReadRanges?.length)measure('minimal',{...prepared,taskContext:withoutOriginals as unknown as QueryInput['taskContext'],evidenceReadRangeFormat:'paged'});
 }
 return out;
}

export function assistantQueryWithinCapacity(input:QueryInput,originals:readonly Original[],records:readonly ContextRecord[],capacity:AssistantRequestCapacity,allowCatalogPaging=false):QueryInput|undefined {
 // Every candidate here uses the same admitted originals and is measured
 // synchronously. Keep the live authority callback on the returned request.
 input.signal?.throwIfAborted();input.assertContextAuthority?.();
 const fits=(request:QueryInput)=>assistantRequestUsage({...request,assertContextAuthority:undefined},records,capacity).fits;
 const prepared=assistantQueryInput(input,originals,records);
 if(fits(prepared))return prepared;
 const context=prepared.taskContext,ranges=prepared.evidenceRanges;
 if(!context||(!ranges?.length&&!prepared.evidenceReadRanges?.length))return;
 const {originals:duplicate,...taskContext}=context as typeof context&{originals?:readonly Original[]};
 if(duplicate!==undefined&&canonicalRecipeJson(duplicate)!==canonicalRecipeJson(originals))return;
 // The host seed already carries each exact span, ID, offset and provenance.
 // Keep its disclosure grants and remove only the second copy of those spans.
 const compact={...prepared,taskContext};
 if(duplicate!==undefined&&fits(compact))return compact;
 // Keep the exact catalog inline when it fits, and expose the same grants
 // through bounded pages when the catalog itself exceeds capacity.
 const catalogFormats=allowCatalogPaging?['tuple','paged'] as const:['tuple'] as const;
 for(const evidenceReadRangeFormat of catalogFormats){
  const packed:QueryInput={...compact,evidenceReadRangeFormat};
  if(fits(packed))return packed;
  if(!ranges||ranges.length<=1)continue;
  // Preserve every quote and retain the longest affordable prefix of its rich
  // original receipts. Other original text can still be read using its grant.
  let low=1,high=ranges.length-1,best:QueryInput|undefined;
  while(low<=high){
   const count=Math.floor((low+high)/2),evidenceRanges=ranges.slice(0,count);
   const candidate={...packed,taskContext:{...taskContext,originals},evidenceIds:[...new Set(evidenceRanges.map(range=>range.id))],evidenceRanges};
   if(fits(candidate)){best=candidate;low=count+1;}
   else high=count-1;
  }
  if(best)return best;
 }
}
