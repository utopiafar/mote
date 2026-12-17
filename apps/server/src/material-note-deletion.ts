import {createHash} from 'node:crypto';
import type {EvidenceStore as Store} from './evidence-store.js';
import {materialId,type MaterialStore} from './materials.js';

/** Only the host's complete authored-note body is another identity of the
 * existing original. A dependency, excerpt or Material title is not authority
 * to delete a whole record. No target from this resolver is sent to clients. */
export class MaterialNoteDeletion {
 constructor(private store:Store,private materials:MaterialStore){}
 resolve(id:string):{virtual:boolean;captureId?:string}{
  const db=this.store.db,anchor=db.prepare("SELECT item_id AS material_id FROM material_state WHERE id='me:'||? AND kind='material_evidence'").get(id);
  if(!anchor)return {virtual:false};
  const denied={virtual:true};
  if(!this.materials.isCurrentEvidence(id))return denied;
  const material=this.materials.get(String(anchor.material_id));
  if(!material||material.kind!=='mote.note'||material.schemaVersion!==2||material.memberCount!==1)return denied;
  // Anchors may survive an unchanged block across context revisions. Validate
  // the current head's block, not only the revision that first minted the ID.
  const block=db.prepare(`SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,json_extract(b.metadata_json,'$.kind') AS kind,json_extract(b.metadata_json,'$.format') AS format,json_extract(b.metadata_json,'$.member_ids') AS member_ids,json_extract(b.metadata_json,'$.locator') AS locator,COALESCE(sc.text,p.content_text,'') AS text FROM material_state b
   LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
   LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload' WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND json_extract(b.metadata_json,'$.anchor_id')=?`).get(material.id,material.revision,id);
  if(!block||block.block_id!=='record'||block.kind!=='text'||block.format!=='plain'||block.locator!==null)return denied;
  const members=JSON.parse(String(block.member_ids)) as unknown;
  if(!Array.isArray(members)||members.length!==1||typeof members[0]!=='string')return denied;
  const captureId=members[0],record=this.store.evidence([captureId])[0];
  if(!record||!this.store.isCurrentEvidence(captureId)||record.source!=='note'||record.provenance||record.ocrText!==block.text)return denied;
  const member=db.prepare("SELECT target_type AS kind,target_id AS ref,json_extract(metadata_json,'$.source_revision') AS source_revision FROM evidence_links WHERE owner_type='material_rev' AND owner_id=?||'@'||? AND role='member:'||?").get(material.id,material.revision,captureId);
  if(!member||member.kind!=='capture'||member.ref!=='capture:'+captureId||member.source_revision!==null)return denied;
  const dependencies=db.prepare("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='material_anchor' AND owner_id=? AND target_type='item' AND role='evidence'").all(id);
  if(dependencies.length!==1||dependencies[0].evidence_id!==captureId)return denied;
  // The current authored producer pins native notes by immutable capture ID;
  // those members have no provider revision. Do not invent a version for them.
  const sourceId='authored:'+createHash('sha256').update(JSON.stringify(record.deviceId)).digest('hex');
  if(material.origin.sourceId!==sourceId||material.origin.externalId!==captureId||material.origin.deviceId!==record.deviceId||material.id!==materialId(sourceId,captureId))return denied;
  const groups=db.prepare("SELECT json_extract(metadata_json,'$.group_json') AS group_json FROM pipeline_work_queue WHERE kind='mo_group' AND item_id=? AND revision='mote.authored-record' AND json_extract(metadata_json,'$.version')='4' AND current=1").all(material.id);
  if(groups.length!==1)return denied;
  const group=JSON.parse(String(groups[0].group_json)) as Record<string,unknown>;
  if(Object.keys(group).length!==2||group.captureId!==captureId||group.deviceId!==record.deviceId)return denied;
  const input=db.prepare("SELECT json_extract(metadata_json,'$.material_id') AS material_id FROM pipeline_work_queue WHERE id=? AND kind='mo_input' AND content_text=?").get(`mo_in:${captureId}:mote.authored-record`,groups[0].group_json);
  if(input?.material_id!==material.id)return denied;
  const context=db.prepare("SELECT metadata_json AS json FROM material_state WHERE id=? AND kind='material_evidence_ctx'").get(`mat_ec:${id}`);
  if(!context||JSON.parse(String(context.json)).document?.contentRole!=='authored')return denied;
  return {virtual:true,captureId};
 }
}
