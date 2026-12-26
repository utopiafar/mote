import {z} from 'zod';
import {evidenceRefId} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {MaterialRecord,MaterialStore} from './materials.js';
import {fileAttachmentParent} from './file-attachments.js';
import type {CodingCheckpointLookup} from './coding-conversation.js';

/** Original input identity, independent of later OCR/transcript versions. */
export const materialSourcePinSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('source-item'),sourceId:z.string().min(1).max(256),externalId:z.string().min(1).max(2048),captureId:z.string().uuid()}).strict(),
  z.object({kind:z.literal('archive-group'),sourceId:z.string().min(1).max(256),group:z.string().min(1).max(4096),checkpoint:z.string().min(1).max(256)}).strict(),
  z.object({kind:z.literal('material-revision'),ref:z.string().regex(/^material:mat_[a-f0-9]{64}@[a-f0-9]{64}$/)}).strict(),
]);
export type MaterialSourcePin=z.infer<typeof materialSourcePinSchema>;

export type MaterialSelection={sourcePin:MaterialSourcePin;materialId:string};

async function sourceHeads(store:Store,materials:MaterialStore,records:readonly MaterialRecord[]){
  const selected=new Map(records.map(m=>[m.ref,m])),heads=new Map<string,string>();
  if(!selected.size)return heads;
  const keys=[...selected.values()].map(({ref,origin})=>({ref,source:origin.sourceId,external:origin.externalId}));
  const rows=await store.db.all<{ref:string;capture_id:string}>(`SELECT w.ref,h.content_text AS capture_id
    FROM jsonb_to_recordset($1) w(ref text,source text,external text)
    JOIN connector_sync_state h ON h.kind='source_head' AND h.item_id=w.source AND h.revision=w.external AND h.current`,[JSON.stringify(keys)]);
  const current=await store.currentEvidenceIds(rows.map(r=>r.capture_id));
  for(const row of rows)if(current.has(row.capture_id))heads.set(row.ref,row.capture_id);
  const found=new Set<string>();
  for(let offset=0;heads.size;offset+=200){
    const pending=[...heads.keys()].map(ref=>selected.get(ref)!).filter(m=>m.memberCount>offset);
    if(!pending.length)break;
    const pages=await materials.memberPages(pending,offset,200);
    for(const material of pending){
      const {ref,memberCount}=material,head=heads.get(ref),members=pages.get(ref)??[];
      if(members.length!==Math.min(200,memberCount-offset)){heads.delete(ref);continue;}
      for(const member of members){
        const id=member.kind==='capture'?evidenceRefId(member.ref,'capture'):undefined;
        if(id&&id===head){found.add(ref);continue;}
        if(!id||(await fileAttachmentParent(store,id,true))?.record.id!==head){heads.delete(ref);break;}
      }
    }
  }
  for(const ref of heads.keys())if(!found.has(ref))heads.delete(ref);
  return heads;
}

export async function materialSourcePin(store:Store,materials:MaterialStore,material:MaterialRecord,checkpoints?:CodingCheckpointLookup):Promise<MaterialSourcePin> {
  const captureId=(await sourceHeads(store,materials,[material])).get(material.ref);
  if(captureId)return {kind:'source-item',sourceId:material.origin.sourceId,externalId:material.origin.externalId,captureId};
  if(checkpoints&&material.kind==='mote.coding-session'){
    const checkpoint=await checkpoints.groupCheckpoint(material.origin.sourceId,material.origin.externalId);
    if(checkpoint)return {kind:'archive-group',sourceId:material.origin.sourceId,group:material.origin.externalId,checkpoint};
  }
  // Unknown organizers must not silently widen a pending selection on revision changes.
  return {kind:'material-revision',ref:material.ref};
}
export async function materialSourceCurrent(store:Store,materials:MaterialStore,pin:MaterialSourcePin,materialId:string,checkpoints?:CodingCheckpointLookup):Promise<boolean> {
  return (await materialSourcesCurrent(store,materials,[{sourcePin:pin,materialId}],checkpoints))[0];
}

/** One read scope per decision. Rebuild the proof at the next boundary. */
export async function materialSourcesCurrent(store:Store,materials:MaterialStore,selections:readonly MaterialSelection[],checkpoints?:CodingCheckpointLookup){
  if(!selections.length)return [];
  const records=await materials.withReadMetadata(()=>materials.authorizationMetadataFor(selections.map(s=>s.materialId)),true);
  const sources=selections.flatMap(({sourcePin,materialId})=>{
    const record=records.get(materialId);
    return sourcePin.kind==='source-item'&&record?[record]:[];
  });
  const heads=await sourceHeads(store,materials,sources),results:boolean[]=[];
  for(const {sourcePin:pin,materialId} of selections){
    const material=records.get(materialId);
    if(!material)results.push(false);
    else if(pin.kind==='material-revision')results.push(material.ref===pin.ref);
    else if(material.origin.sourceId!==pin.sourceId)results.push(false);
    else if(pin.kind==='source-item')results.push(material.origin.externalId===pin.externalId&&heads.get(material.ref)===pin.captureId);
    else results.push(material.origin.externalId===pin.group&&await checkpoints?.groupCheckpoint(pin.sourceId,pin.group)===pin.checkpoint);
  }
  return results;
}
