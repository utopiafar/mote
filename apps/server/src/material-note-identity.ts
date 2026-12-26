import {formatEvidenceRef,type CaptureRecord} from '@mote/shared';
import {createHash} from 'node:crypto';
import type {EvidenceStore as Store,Range} from './evidence-store.js';
import type {EvidenceReader} from './evidence-reader.js';
import {storedCaptureLibraryVersion} from './capture-library-version.js';
import {formatMaterialRef,materialId,type MaterialRecord,type MaterialStore} from './materials.js';

export type NoteReplacement={id:string;material_revision:string;ref:string;revision:string|null;anchor:string|null};
export type NoteOriginal={id:string;deviceId:string;libraryVersion:string};

export class NoteProjection {
 constructor(private store:Store,private materials:MaterialStore,private aliases?:Pick<MaterialNoteIdentity,'resolve'>){}
 /** Only a visible, versioned note can represent its capture. Catalog
  * candidates already require retained, complete singleton coverage.
  * A pinned projection grants no authority to delete the original. */
 async project(record:CaptureRecord,candidates:ReadonlyMap<string,NoteReplacement[]>){
  if(record.source!=='note')return;
  const libraryVersion=await storedCaptureLibraryVersion(this.store,record.id);
  if(!libraryVersion)return;
  const ref=formatEvidenceRef('capture',record.id);
  const replacements=[];
  for(const candidate of candidates.get(ref)??[]){
   const {id,material_revision,revision,anchor}=candidate;
   if(candidate.ref!==ref)continue;
   const exact=revision!==null?revision===libraryVersion||revision===record.provenance?.revision:
    anchor!==null&&(await this.aliases?.resolve(anchor))?.captureId===record.id;
   if(exact)replacements.push({id,ref:formatMaterialRef(id,material_revision)});
  }
  return {original:{id:record.id,deviceId:record.deviceId,libraryVersion},replacements};
 }

 /** A material may arrive before its capture, on a later page or by itself.
  * Key by the complete material ref so a new head cannot attest an old row. */
 async originals(items:readonly MaterialRecord[],reader:Pick<EvidenceReader,'archivedEvidence'>,scope:Range,known=new Map<string,NoteOriginal>()){
  const missing=items.filter(item=>item.kind==='mote.note'&&!known.has(item.ref));
  if(!missing.length)return known;
  const candidates=await this.materials.catalog.noteReplacements([],missing.map(item=>item.id));
  const records=await reader.archivedEvidence([...candidates.keys()],scope,'metadata');
  for(const record of records){
   const proof=await this.project(record,candidates);
   if(proof)for(const {ref} of proof.replacements)known.set(ref,proof.original);
  }
  return known;
 }

}

/** Only the host's complete authored-note body is another identity of the
 * existing original. A dependency, excerpt or Material title is not authority
 * to delete a whole record. The raw resolver result is internal. */
export class MaterialNoteIdentity {
 constructor(private store:Store,private materials:MaterialStore){}
 async resolve(id:string):Promise<{virtual:boolean;captureId?:string}>{
  const db=this.store.db,anchor=await db.get("SELECT item_id AS material_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[id]);
  if(!anchor)return {virtual:false};
  const denied={virtual:true};
  if(!await this.materials.isCurrentEvidence(id))return denied;
  const material=await this.materials.get(String(anchor.material_id));
  if(!material||material.kind!=='mote.note'||material.schemaVersion!==2||material.memberCount!==1)return denied;
  // Anchors may survive an unchanged block across context revisions. Validate
  // the current head's block, not only the revision that first minted the ID.
  const block=await db.get(`SELECT (b.metadata_json->>'block_id') AS block_id,(b.metadata_json->>'kind') AS kind,(b.metadata_json->>'format') AS format,(b.metadata_json->>'member_ids') AS member_ids,(b.metadata_json->>'locator') AS locator,COALESCE(sc.content_text,p.content_text,'') AS text FROM material_state b
   LEFT JOIN item_chunks sc ON sc.id=(b.metadata_json->>'source_chunk_id')
   LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload' WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$2 AND (b.metadata_json->>'anchor_id')=$3`,[material.id,material.revision,id]);
  if(!block||block.block_id!=='record'||block.kind!=='text'||block.format!=='plain'||block.locator!==null)return denied;
  const members=JSON.parse(String(block.member_ids)) as unknown;
  if(!Array.isArray(members)||members.length!==1||typeof members[0]!=='string')return denied;
  const captureId=members[0],record=(await this.store.evidence([captureId]))[0];
  if(!record||!await this.store.isCurrentEvidence(captureId)||record.source!=='note'||record.provenance||record.ocrText!==block.text)return denied;
  const member=await db.get("SELECT target_type AS kind,target_id AS ref,(metadata_json->>'source_revision') AS source_revision FROM evidence_links WHERE owner_type='material_rev' AND owner_id=$1||'@'||$2 AND role='member:'||$3",[material.id,material.revision,captureId]);
  if(!member||member.kind!=='capture'||member.ref!=='capture:'+captureId||member.source_revision!==null)return denied;
  const dependencies=await db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='material_anchor' AND owner_id=$1 AND target_type='item' AND role='evidence'",[id]);
  if(dependencies.length!==1||dependencies[0].evidence_id!==captureId)return denied;
  // The current authored producer pins native notes by immutable capture ID;
  // those members have no provider revision. Do not invent a version for them.
  const sourceId='authored:'+createHash('sha256').update(JSON.stringify(record.deviceId)).digest('hex');
  if(material.origin.sourceId!==sourceId||material.origin.externalId!==captureId||material.origin.deviceId!==record.deviceId||material.id!==materialId(sourceId,captureId))return denied;
  const groups=await db.all("SELECT (metadata_json->>'group_json') AS group_json FROM pipeline_work_queue WHERE kind='mo_group' AND item_id=$1 AND revision='mote.authored-record' AND (metadata_json->>'version')='4' AND current",[material.id]);
  if(groups.length!==1)return denied;
  const group=JSON.parse(String(groups[0].group_json)) as Record<string,unknown>;
  if(Object.keys(group).length!==2||group.captureId!==captureId||group.deviceId!==record.deviceId)return denied;
  const input=await db.get("SELECT (metadata_json->>'material_id') AS material_id FROM pipeline_work_queue WHERE id=$1 AND kind='mo_input' AND content_text=$2",[`mo_in:${captureId}:mote.authored-record`,groups[0].group_json]);
  if(input?.material_id!==material.id)return denied;
  const context=await db.get("SELECT metadata_json::text AS json FROM material_state WHERE id=$1 AND kind='material_evidence_ctx'",[`mat_ec:${id}`]);
  if(!context||JSON.parse(String(context.json)).document?.contentRole!=='authored')return denied;
  return {virtual:true,captureId};
 }
}
