import {formatEvidenceRef,queryScopeSchema,type QueryScope} from '@mote/shared';
import {z} from 'zod';
import type {MemoryRead} from './evidence-read-ports.js';
import type {MemoryPageOptions} from './memory.js';

/** Read-only entry for chat and assistant consumers. Current pages use the
 * shared reader's retirement filter, source scope and disclosure checks. */
export async function readCurrentMemoryPage(reader:Pick<MemoryRead,'memoryPageAsync'>,rawScope:QueryScope,options:Pick<MemoryPageOptions,'id'|'query'|'contextPriority'|'excludeCodingScoped'|'excludeStanding'|'tier'|'kind'|'layer'|'order'|'sourceId'|'asOf'|'cursor'|'limit'|'level'>={}){
 const scope=queryScopeSchema.parse(rawScope);
 const limit=z.number().int().min(1).max(100).default(20).parse(options.limit);
 const {kind,...bounds}=scope;
 if(scope.evidenceIds?.length===0||kind==='selection'&&scope.sourceIds?.length===0)return {items:[],nextCursor:null};
 return reader.memoryPageAsync({
  ...bounds,...options,limit,status:'published',layer:options.layer??'memory',includeHistory:false,includeStale:false,
  ...(options.id?{id:formatEvidenceRef('memory',z.string().uuid().parse(options.id))}:{}),
  ...(kind==='selection'&&scope.sourceIds!==undefined?{sourceIds:scope.sourceIds}:{}),
 },false);
}

/** A detail consumer must never silently use an overview as a pinned memory. */
export async function readCurrentMemoryDetails(reader:Pick<MemoryRead,'memoryPageAsync'>,scope:QueryScope,options:Parameters<typeof readCurrentMemoryPage>[2]){
 const page=await readCurrentMemoryPage(reader,scope,{...options,level:'detail'});
 return {...page,items:page.items.map(item=>{
  if(!('evidence' in item))throw Error('Memory detail unavailable');
  return item;
 })};
}
