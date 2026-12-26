import {StoreError} from './evidence-store.js';
import type {ContextReader,ContextRange} from '@mote/agent';
import {EvidenceExposurePolicy} from './evidence-exposure.js';
import type {QueryScope} from './query-scope.js';

/** Server-owned source-list reader grant. Undefined is unrestricted; [] never
 * grants archive access. Source IDs are predicates, never an original list. */
export function querySourcePolicy(scope:QueryScope|undefined,sourceAllowed?:(id:string)=>boolean){
  const ids=scope?.sourceIds;
  return new EvidenceExposurePolicy([],ids===undefined?undefined:context=>Boolean(context.sourceId&&ids.includes(context.sourceId)&&(!sourceAllowed||sourceAllowed(context.sourceId))));
}

/** Apply the live grant before pagination, retrieval and aggregation. The
 * existing reader still checks current source, original and exposure authority.
 * No model-supplied argument can widen the host's list. */
export function sourceScopedReader(reader:ContextReader,current:()=>readonly string[]|undefined|Promise<readonly string[]|undefined>):ContextReader {
  const scoped=<A extends object,T>(operation:(args:A)=>Promise<T>,image=false)=>async(args:A)=>{
    const sourceIds=await current();
    // Image arguments have their own strict wire schema. Their exposure
    // policy checks the same live source grant without a range field.
    const result=await operation(sourceIds===undefined||image?args:{...args,sourceIds:[...sourceIds]});
    const latest=await current();
    if(latest!==undefined&&(sourceIds===undefined||sourceIds.some(id=>!latest.includes(id))))
      throw new StoreError('Query source scope changed',409);
    return result;
  };
  const devices:(args:ContextRange)=>Promise<unknown>=reader.devices;
  return {
    contextTools:reader.contextTools,
    devices:()=>scoped(devices)({}),
    search:scoped(reader.search),
    timeline:scoped(reader.timeline),
    evidence:scoped(reader.evidence),
    activity:scoped(reader.activity),
    catalog:reader.catalog&&scoped(reader.catalog),
    materialCatalog:reader.materialCatalog&&scoped(reader.materialCatalog),
    materialRead:reader.materialRead&&scoped(reader.materialRead),
    segments:reader.segments&&scoped(reader.segments),
    readImage:reader.readImage&&scoped(reader.readImage,true),
    facts:reader.facts&&scoped(reader.facts),
    mediaActivity:reader.mediaActivity&&scoped(reader.mediaActivity),
    readFileEvidence:reader.readFileEvidence&&scoped(reader.readFileEvidence),
    fileChunks:reader.fileChunks&&scoped(reader.fileChunks),
    sourceHistory:reader.sourceHistory&&scoped(reader.sourceHistory),
    sources:reader.sources&&scoped(reader.sources),
    sourceContext:reader.sourceContext&&scoped(reader.sourceContext),
    sourceItems:reader.sourceItems&&scoped(reader.sourceItems),
    memories:reader.memories&&scoped(reader.memories),
  };
}
