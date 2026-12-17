import type {QueryInput} from '@mote/agent';
import type {MaterialInputPin} from './material-readiness.js';
import {fileAttachmentAvailable} from './file-attachments.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import type {MaterialStore} from './materials.js';
import type {MemoryEvidence} from './memory-schema.js';

export type MemoryImageGrant=NonNullable<QueryInput['processingImages']>[number];
const hasImageAnchors=(store:Store)=>Number(store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('material_state','evidence_links')").get()?.n)===2;
/** Host locator identity, never text inspection, distinguishes a fallible image
 * interpretation from OCR or an original-image locator. */
export function memoryImageInterpretation(store:Store,id:string):boolean {
 if(!hasImageAnchors(store))return false;
 const row=store.db.prepare(`SELECT json_extract(b.metadata_json,'$.locator') AS locator FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
  JOIN material_state b ON b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text WHERE e.id='me:'||? AND e.kind='material_evidence' AND e.current=1 AND h.current=1`).get(id);
 const locator=row?.locator&&JSON.parse(String(row.locator));return Boolean(locator&&locator.imageEvidence&&typeof locator.productVersion==='string');
}
export type MemoryImageLocator={captureId:string;sha256:string};
/** Resolve each distinct original once per read. Every call reads current
 * state; returned identities are a planning snapshot, not an authority grant. */
export function memoryImageLocators(store:Store,ids:readonly string[]):Map<string,MemoryImageLocator> {
 const result=new Map<string,MemoryImageLocator>();if(!ids.length||!hasImageAnchors(store))return result;
 const read=store.db.prepare(`SELECT json_extract(b.metadata_json,'$.locator') AS locator,json_extract(b.metadata_json,'$.member_ids') AS member_ids,b.item_id AS material_id,b.revision FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
  JOIN material_state b ON b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text WHERE e.id='me:'||? AND e.kind='material_evidence' AND e.current=1 AND h.current=1`);
 const member=store.db.prepare("SELECT 1 FROM evidence_links WHERE owner_type='material_rev' AND owner_id=?||'@'||? AND role='member:'||? AND target_type='capture' AND target_id=?");
 for(const id of new Set(ids)){
  const row=read.get(id),locator=row?.locator&&JSON.parse(String(row.locator)).memoryImageOriginal;
  if(!locator||typeof locator.captureId!=='string'||typeof locator.sha256!=='string'||!/^[a-f0-9]{64}$/.test(locator.sha256)||!JSON.parse(String(row!.member_ids)).includes(locator.captureId))continue;
  if(member.get(row!.material_id,row!.revision,locator.captureId,'capture:'+locator.captureId))result.set(id,{captureId:locator.captureId,sha256:locator.sha256});
 }
 return result;
}
export function memoryImageLocator(store:Store,id:string):MemoryImageLocator|undefined {
 return memoryImageLocators(store,[id]).get(id);
}
export function memoryImageGrants(store:Store,pins:readonly MaterialInputPin[]):MemoryImageGrant[]{
 if(!hasImageAnchors(store))return [];
 const result:MemoryImageGrant[]=[],locators=memoryImageLocators(store,pins.flatMap(pin=>pin.evidenceIds));
 const read=store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id='me:'||? AND kind='material_evidence'");
 for(const pin of pins)for(const id of pin.evidenceIds){
  const locator=locators.get(id);if(!locator||read.get(id)?.material_id!==pin.materialId)continue;
  result.push({id,materialId:pin.materialId,required:[...pin.required],fingerprint:pin.fingerprint,originalSha256:locator.sha256});
 }
 return [...new Map(result.map(grant=>[JSON.stringify(grant),grant])).values()];
}
/** Resolve the original from the immutable host block, then check its current
 * physical identity. This function never reads or discloses capture text. */
export function memoryImageOriginal(store:Store,grant:MemoryImageGrant):string|undefined {
 if(!hasImageAnchors(store))return;
 const row=store.db.prepare(`SELECT json_extract(b.metadata_json,'$.locator') AS locator FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
  JOIN material_state b ON b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text WHERE b.item_id=? AND e.id='me:'||? AND e.kind='material_evidence' AND e.current=1 AND h.current=1`).get(grant.materialId,grant.id);
 const locator=row&&memoryImageLocator(store,grant.id);
 if(!locator||locator.sha256!==grant.originalSha256||typeof locator.captureId!=='string'||!store.isCurrentEvidence(locator.captureId)||!fileAttachmentAvailable(store,locator.captureId))return;
 const capture=store.db.prepare('SELECT asset_hash AS blob_hash FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL').get(locator.captureId),file=store.db.prepare("SELECT NULLIF(content_text,'') AS object_hash,json_extract(metadata_json,'$.manifest') AS manifest FROM file_control_state WHERE id='fv:'||? AND kind='file_version'").get(locator.captureId);
 const identity=file?.object_hash??(file?JSON.parse(String(file.manifest)).sha256:undefined)??capture?.blob_hash;
 if(identity!==grant.originalSha256)return;
 return locator.captureId;
}

/** Consolidation derives this optional read capability only from its exact
 * selected cards' persisted visual proofs, never arbitrary catalog rows. */
export function memoryIntegrationImageInputs(store:Store,materials:MaterialStore,evidence:readonly MemoryEvidence[]):Pick<QueryInput,'processingImages'|'processingMaterialInputs'|'processingEvidence'>{
 const visual=evidence.filter(span=>span.image);if(!visual.length)return {};
 const pins:MaterialInputPin[]=[],fingerprints:Record<string,string>={};
 for(const span of visual){
  const locator=memoryImageLocator(store,span.id),row=store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id='me:'||? AND kind='material_evidence'").get(span.id),material=row&&materials.get(String(row.material_id));
  if(!locator||!material||locator.sha256!==span.image!.original.sha256)throw new StoreError('Selected Memory original-image proof changed',409);
  const required=materials.requirementsForEvidence(material.ref,[span.id]),pin=materials.input(material.ref,required);
  if(!pin?.ready||!pin.evidenceIds.includes(span.id))throw new StoreError('Selected Memory original-image output is unavailable',409);
  pins.push({...pin,evidenceIds:[span.id]});fingerprints[span.id]=span.contentHash;
 }
 const inputs=[...new Map(pins.map(pin=>[JSON.stringify(pin),pin])).values()],images=memoryImageGrants(store,inputs);
 if(images.length!==new Set(visual.map(span=>span.id)).size)throw new StoreError('Selected Memory original-image grant is unavailable',409);
 return {processingMaterialInputs:inputs,processingImages:images,processingEvidence:fingerprints};
}
