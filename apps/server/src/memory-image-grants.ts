import type {QueryInput} from '@mote/agent';
import type {MaterialInputPin} from './material-readiness.js';
import {fileAttachmentAvailable} from './file-attachments.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import type {MaterialStore} from './materials.js';
import type {MemoryEvidence} from './memory-schema.js';

export type MemoryImageGrant=NonNullable<QueryInput['processingImages']>[number];
/** Host locator identity, never text inspection, distinguishes a fallible image
 * interpretation from OCR or an original-image locator. */
export async function memoryImageInterpretation(store:Store,id:string):Promise<boolean> {
 const row=await store.db.get(`SELECT (b.metadata_json->>'locator') AS locator FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
  JOIN material_state b ON b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision AND (b.metadata_json->>'anchor_id')=e.content_text WHERE e.id='me:'||$1 AND e.kind='material_evidence' AND e.current AND h.current`,[id]);
 const locator=row?.locator&&JSON.parse(String(row.locator));return Boolean(locator&&locator.imageEvidence&&typeof locator.productVersion==='string');
}
export type MemoryImageLocator={captureId:string;sha256:string};
/** Resolve anchors, their current head and the host member link in one
 * statement. This snapshot is local to the call and never authorizes bytes. */
async function imageMembers(store:Store,ids:readonly string[]) {
 const members=new Map<string,{materialId:string;locator:MemoryImageLocator}>();
 if(!ids.length)return members;
 const rows=await store.db.all<{id:string;material_id:string;original:MemoryImageLocator}>(`
   SELECT w.id,b.item_id AS material_id,b.metadata_json#>'{locator,memoryImageOriginal}' AS original
   FROM unnest($1::text[]) WITH ORDINALITY w(id,position)
   JOIN material_state e ON e.id='me:'||w.id AND e.kind='material_evidence' AND e.current
   JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' AND h.current
   JOIN material_state b ON b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision
     AND b.metadata_json->>'anchor_id'=e.content_text
   WHERE jsonb_typeof(b.metadata_json->'member_ids')='array'
     AND b.metadata_json->'member_ids' ? (b.metadata_json#>>'{locator,memoryImageOriginal,captureId}')
     AND EXISTS (SELECT 1 FROM evidence_links l WHERE l.owner_type='material_rev'
      AND l.owner_id=b.item_id||'@'||b.revision AND l.target_type='capture'
      AND l.role='member:'||(b.metadata_json#>>'{locator,memoryImageOriginal,captureId}')
      AND l.target_id='capture:'||(b.metadata_json#>>'{locator,memoryImageOriginal,captureId}'))
   ORDER BY w.position`,[[...new Set(ids)]]);
 for(const {id,material_id,original} of rows){
  if(typeof original?.captureId==='string'&&typeof original.sha256==='string'&&/^[a-f0-9]{64}$/.test(original.sha256))
   members.set(id,{materialId:material_id,locator:{captureId:original.captureId,sha256:original.sha256}});
 }
 return members;
}
export async function memoryImageLocators(store:Store,ids:readonly string[]):Promise<Map<string,MemoryImageLocator>> {
 return new Map(Array.from(await imageMembers(store,ids),([id,member])=>[id,member.locator]));
}
export async function memoryImageLocator(store:Store,id:string):Promise<MemoryImageLocator|undefined> {
 return (await imageMembers(store,[id])).get(id)?.locator;
}
export async function memoryImageGrants(store:Store,pins:readonly MaterialInputPin[]):Promise<MemoryImageGrant[]>{
 const result:MemoryImageGrant[]=[],members=await imageMembers(store,pins.flatMap(pin=>pin.evidenceIds));
 for(const pin of pins)for(const id of pin.evidenceIds){
  const member=members.get(id);if(!member||member.materialId!==pin.materialId)continue;
  result.push({id,materialId:pin.materialId,required:[...pin.required],fingerprint:pin.fingerprint,originalSha256:member.locator.sha256});
 }
 return [...new Map(result.map(grant=>[JSON.stringify(grant),grant])).values()];
}
/** Resolve the original from the immutable host block, then check its current
 * physical identity. This function never reads or discloses capture text. */
export async function memoryImageOriginal(store:Store,grant:MemoryImageGrant):Promise<string|undefined> {
 const member=(await imageMembers(store,[grant.id])).get(grant.id);
 if(!member||member.materialId!==grant.materialId||member.locator.sha256!==grant.originalSha256)return;
 const {captureId}=member.locator;
 if(!await store.isCurrentEvidence(captureId)||!await fileAttachmentAvailable(store,captureId))return;
 const capture=await store.db.get("SELECT asset_hash AS blob_hash FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL",[captureId]),file=await store.db.get("SELECT NULLIF(content_text,'') AS object_hash,metadata_json->>'manifest' AS manifest FROM file_control_state WHERE id='fv:'||$1 AND kind='file_version'",[captureId]);
 const identity=file?.object_hash??(file?JSON.parse(String(file.manifest)).sha256:undefined)??capture?.blob_hash;
 if(identity!==grant.originalSha256)return;
 const current=(await imageMembers(store,[grant.id])).get(grant.id);
 if(current?.materialId===member.materialId&&current.locator.captureId===captureId&&current.locator.sha256===identity)return captureId;
}

/** Consolidation derives this optional read capability only from its exact
 * selected cards' persisted visual proofs, never arbitrary catalog rows. */
export async function memoryIntegrationImageInputs(store:Store,materials:MaterialStore,evidence:readonly MemoryEvidence[]):Promise<Pick<QueryInput,'processingImages'|'processingMaterialInputs'|'processingEvidence'>>{
 const visual=evidence.filter(span=>span.image);if(!visual.length)return {};
 const pins:MaterialInputPin[]=[],fingerprints:Record<string,string>={};
 const members=await imageMembers(store,visual.map(span=>span.id));
 for(const span of visual){
  const member=members.get(span.id),locator=member?.locator,material=member&&await materials.get(member.materialId);
  if(!locator||!material||locator.sha256!==span.image!.original.sha256)throw new StoreError('Selected Memory original-image proof changed',409);
  const required=await materials.requirementsForEvidence(material.ref,[span.id]),pin=await materials.input(material.ref,required);
  if(!pin?.ready||!pin.evidenceIds.includes(span.id))throw new StoreError('Selected Memory original-image output is unavailable',409);
  pins.push({...pin,evidenceIds:[span.id]});fingerprints[span.id]=span.contentHash;
 }
 const inputs=[...new Map(pins.map(pin=>[JSON.stringify(pin),pin])).values()],images=await memoryImageGrants(store,inputs);
 if(images.length!==new Set(visual.map(span=>span.id)).size)throw new StoreError('Selected Memory original-image grant is unavailable',409);
 return {processingMaterialInputs:inputs,processingImages:images,processingEvidence:fingerprints};
}
