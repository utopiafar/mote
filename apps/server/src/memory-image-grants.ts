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
/** Resolve each distinct original once per read. Every call reads current
 * state; returned identities are a planning snapshot, not an authority grant. */
export async function memoryImageLocators(store:Store,ids:readonly string[]):Promise<Map<string,MemoryImageLocator>> {
 const result=new Map<string,MemoryImageLocator>();if(!ids.length)return result;
 // Read the locator and membership from one statement snapshot. A separate
 // member check could authorize a locator from a superseded head.
 const rows=await store.db.all<{id:string;locator:MemoryImageLocator}>(`SELECT wanted.id,
   b.metadata_json#>'{locator,memoryImageOriginal}' AS locator
  FROM unnest($1::text[]) WITH ORDINALITY wanted(id,n)
  JOIN material_state e ON e.id='me:'||wanted.id AND e.kind='material_evidence' AND e.current
  JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' AND h.current
  JOIN material_state b ON b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision
   AND b.metadata_json->>'anchor_id'=e.content_text
  WHERE (b.metadata_json->'member_ids') ? (b.metadata_json#>>'{locator,memoryImageOriginal,captureId}')
   AND EXISTS(SELECT FROM evidence_links m WHERE m.owner_type='material_rev' AND m.owner_id=b.item_id||'@'||b.revision
    AND m.role='member:'||(b.metadata_json#>>'{locator,memoryImageOriginal,captureId}')
    AND m.target_type='capture' AND m.target_id='capture:'||(b.metadata_json#>>'{locator,memoryImageOriginal,captureId}'))
  ORDER BY wanted.n`,[[...new Set(ids)]]);
 for(const {id,locator} of rows){
  if(typeof locator?.captureId!=='string'||typeof locator.sha256!=='string'||!/^[a-f0-9]{64}$/.test(locator.sha256))continue;
  result.set(id,{captureId:locator.captureId,sha256:locator.sha256});
 }
 return result;
}
export async function memoryImageLocator(store:Store,id:string):Promise<MemoryImageLocator|undefined> {
 return (await memoryImageLocators(store,[id])).get(id);
}
export async function memoryImageGrants(store:Store,pins:readonly MaterialInputPin[]):Promise<MemoryImageGrant[]>{
 const result:MemoryImageGrant[]=[],locators=await memoryImageLocators(store,pins.flatMap(pin=>pin.evidenceIds));
 const read=async (id:string)=>await store.db.get("SELECT item_id AS material_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[id]);
 for(const pin of pins)for(const id of pin.evidenceIds){
  const locator=locators.get(id);if(!locator||(await read(id))?.material_id!==pin.materialId)continue;
  result.push({id,materialId:pin.materialId,required:[...pin.required],fingerprint:pin.fingerprint,originalSha256:locator.sha256});
 }
 return [...new Map(result.map(grant=>[JSON.stringify(grant),grant])).values()];
}
/** Resolve the original from the immutable host block, then check its current
 * physical identity. This function never reads or discloses capture text. */
export async function memoryImageOriginal(store:Store,grant:MemoryImageGrant):Promise<string|undefined> {
 const row=await store.db.get(`SELECT (b.metadata_json->>'locator') AS locator FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
  JOIN material_state b ON b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision AND (b.metadata_json->>'anchor_id')=e.content_text WHERE b.item_id=$1 AND e.id='me:'||$2 AND e.kind='material_evidence' AND e.current AND h.current`,[grant.materialId,grant.id]);
 const locator=row&&await memoryImageLocator(store,grant.id);
 if(!locator||locator.sha256!==grant.originalSha256||typeof locator.captureId!=='string'||!await store.isCurrentEvidence(locator.captureId)||!await fileAttachmentAvailable(store,locator.captureId))return;
 const capture=await store.db.get('SELECT asset_hash AS blob_hash FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL',[locator.captureId]),file=await store.db.get("SELECT NULLIF(content_text,'') AS object_hash,metadata_json->>'manifest' AS manifest FROM file_control_state WHERE id='fv:'||$1 AND kind='file_version'",[locator.captureId]);
 const identity=file?.object_hash??(file?JSON.parse(String(file.manifest)).sha256:undefined)??capture?.blob_hash;
 if(identity!==grant.originalSha256)return;
 return locator.captureId;
}

/** Consolidation derives this optional read capability only from its exact
 * selected cards' persisted visual proofs, never arbitrary catalog rows. */
export async function memoryIntegrationImageInputs(store:Store,materials:MaterialStore,evidence:readonly MemoryEvidence[]):Promise<Pick<QueryInput,'processingImages'|'processingMaterialInputs'|'processingEvidence'>>{
 const visual=evidence.filter(span=>span.image);if(!visual.length)return {};
 const pins:MaterialInputPin[]=[],fingerprints:Record<string,string>={};
 for(const span of visual){
  const locator=await memoryImageLocator(store,span.id),row=await store.db.get("SELECT item_id AS material_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[span.id]),material=row&&await materials.get(String(row.material_id));
  if(!locator||!material||locator.sha256!==span.image!.original.sha256)throw new StoreError('Selected Memory original-image proof changed',409);
  const required=await materials.requirementsForEvidence(material.ref,[span.id]),pin=await materials.input(material.ref,required);
  if(!pin?.ready||!pin.evidenceIds.includes(span.id))throw new StoreError('Selected Memory original-image output is unavailable',409);
  pins.push({...pin,evidenceIds:[span.id]});fingerprints[span.id]=span.contentHash;
 }
 const inputs=[...new Map(pins.map(pin=>[JSON.stringify(pin),pin])).values()],images=await memoryImageGrants(store,inputs);
 if(images.length!==new Set(visual.map(span=>span.id)).size)throw new StoreError('Selected Memory original-image grant is unavailable',409);
 return {processingMaterialInputs:inputs,processingImages:images,processingEvidence:fingerprints};
}
