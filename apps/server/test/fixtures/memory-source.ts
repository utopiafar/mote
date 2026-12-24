import {EvidenceReader} from '../../src/evidence-reader.js';
import {MaterialStore,materialId} from '../../src/materials.js';
import {openEvidenceMemoryRecords} from '../../src/memory.js';
import type {MemoryPipelineOptions} from '../../src/memory-pipeline.js';
import type {SourceStore} from '../../src/sources.js';

// The complete PG schema requires a published Material even in isolated
// pipeline tests. Keep the original ID for delete/revision tests and use
// the selected block's evidence ID for claims, quotes and review.
export function memorySource(sources:SourceStore){
 const {store}=sources,materials=new MaterialStore(store);
 const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials);
 const admission:MemoryPipelineOptions['admission']={
  materialInput:(ref,required)=>materials.input(ref,required),
  materialAllowedForMemory:(ref,_profile,required,ready)=>reader.materialAllowedForMemory(ref,undefined,required,ready),
  materialRequirements:async ref=>(await materials.get(ref))?.kind==='mote.coding-session'?['material']:['source-body'],
 };
 return {memories:openEvidenceMemoryRecords(store,materials),admission};
}

export async function publishMemorySource(sources:SourceStore,sourceId:string,item:{externalId:string;observedAt:string;text:string;[key:string]:unknown}){
 const original=await sources.upsert(sourceId,item);
 const materials=new MaterialStore(sources.store),{externalId,observedAt,text}=item;
 const id=materialId(sourceId,externalId);
 const material=await materials.publish({
  id,kind:'mote.note',schemaVersion:1,title:'Generated note',
  origin:{sourceId,externalId,firstAt:observedAt,lastAt:observedAt},
  members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],
  blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:[original.id]}],
  artifacts:[{key:'source-body',state:'ready',blockIds:['body']}],
  coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
 },{expectedRevision:await materials.revisionForWrite(id)});
 const selection=await materials.input(material.ref,['source-body']);
 if(!selection?.ready||selection.evidenceIds.length!==1)throw new Error('Expected one published Memory input');
 return {id:selection.evidenceIds[0],originalId:original.id};
}
