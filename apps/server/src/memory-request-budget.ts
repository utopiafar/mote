import {assembleHostContext,estimateSerializedTokens,originalEvidenceReceipt,resolveTaskBudget,type AgentOptions,type ContextRecord,type QueryInput} from '@mote/agent';
import {ProviderFailure} from '@mote/shared';

export type MemoryRequestCapacity={contextWindow:number;maxOutputTokens:number;outputReserve?:number;draftTokens:number};

const framingReserve=(contextWindow:number)=>Math.ceil(contextWindow/10);

/** Unified Memory request capacity using resolveTaskBudget('memory') so large
 * maxTokens ceilings (e.g. 64k) do not starve the input context window. */
export function httpMemoryRequestCapacity(
 settings:Pick<AgentOptions,'protocol'|'contextWindow'|'maxTokens'>&{declaredContextWindow?:number;directOnly?:boolean},
):MemoryRequestCapacity {
 const resolved=resolveTaskBudget({
  protocol:settings.protocol,
  contextWindow:settings.contextWindow,
  maxTokens:settings.maxTokens,
  declaredContextWindow:settings.declaredContextWindow,
  taskKind:'memory',
 });
 const inputAllowance=Math.max(0,resolved.contextWindow-resolved.outputReserve-framingReserve(resolved.contextWindow));
 const draftTokens=settings.directOnly?0:Math.min(resolved.outputReserve,Math.floor(inputAllowance/2));
 return {contextWindow:resolved.contextWindow,maxOutputTokens:resolved.maxOutputTokens,outputReserve:resolved.outputReserve,draftTokens};
}

/** A planning estimate, not a tokenizer or permission to clip originals. Use
 * the actual shared envelope/projection, including JSON escaping, tools and
 * output schema. Leave 10% of the full window for native framing, tool replies,
 * repair and reasoning continuations; the physical send gate remains final. */
export function memoryRequestUsage(input:QueryInput,originals:readonly ContextRecord[],capacity:MemoryRequestCapacity,draftTokens=0){
 return memoryRequestSizer(originals,capacity)(input,draftTokens);
}

/** One planning pass can measure several exact requests over the same original
 * snapshot. Reuse only their range projections, including validated metadata
 * and display times; every envelope is still assembled and measured in full.
 * Actual dispatch creates a fresh pass after current-authority validation. */
export function memoryRequestSizer(originals:readonly ContextRecord[],capacity:MemoryRequestCapacity){
 const records=new Map(originals.map(record=>[record.id,record]));
 const receipts=new Map<string,ContextRecord>();
 const outputReserve=capacity.outputReserve??capacity.maxOutputTokens;
 return (input:QueryInput,draftTokens=0)=>{
  const seeds=(input.evidenceRanges??[]).flatMap(range=>{const record=records.get(range.id);if(!record)return [];const key=JSON.stringify([range.id,range.offset,range.length,input.timeZone]);let receipt=receipts.get(key);if(!receipt){receipt=originalEvidenceReceipt(record,range.offset,range.length,input.timeZone);receipts.set(key,receipt);}return [receipt];});
  const {system,tools,prompt,outputSchema}=assembleHostContext(input,seeds,capacity.draftTokens||capacity.maxOutputTokens);
  const inputTokens=estimateSerializedTokens({system,tools,prompt,outputSchema}).tokens,bufferTokens=framingReserve(capacity.contextWindow);
  const totalTokens=inputTokens+outputReserve+draftTokens+bufferTokens;
  return {inputTokens,outputTokens:outputReserve,draftTokens,bufferTokens,totalTokens,fits:totalTokens<=capacity.contextWindow};
 };
}

/** Guard the actual extraction/review request too: an unexpectedly large draft
 * or extra original pages must fail explicitly before provider dispatch. */
export function assertMemoryRequestFits(input:QueryInput,originals:readonly ContextRecord[],capacity:MemoryRequestCapacity){
 if(!memoryRequestUsage(input,originals,capacity).fits)throw new ProviderFailure({category:'permanent',code:'processing_limit',executionStarted:false});
}
