import {createHash} from 'node:crypto';
import type {EvidenceStore as Store} from './evidence-store.js';
import {hydrateRawUiTree} from './cold-payloads.js';

/** Original facts only: derived OCR and local presentation never identify an original version. */
export function captureLibraryVersion(original:Record<string,any>,blobHash:string|null=null):string {
  const fields=['id','deviceId','deviceName','platform','capturedAt','durationMs','appId','appName','windowTitle','ocrText','source','stateSeries','ocr','mood','provenance','metadata','privacy'];
  const value:Record<string,any>={};
  for(const key of fields){
    if(original[key]===undefined)continue;
    if(key==='metadata'&&original.metadata){
      // Normalizing timestamps never modifies the tree. Keep it out of the
      // deep copy and include it even when supplied by a lazy evidence read.
      const {rawUiTree,...metadata}=original.metadata;
      value.metadata=structuredClone(metadata);
      if(rawUiTree)value.metadata.rawUiTree=rawUiTree;
    }else value[key]=structuredClone(original[key]);
  }
  for(const key of ['appId','appName','windowTitle','ocrText'])value[key]??='';value.source??='screen';
  value.privacy={excluded:false,redacted:false,mode:'local',...value.privacy};
  if(value.provenance)value.provenance.deleted??=false;
  value.capturedAt=new Date(value.capturedAt).toISOString();
  for(const sample of value.stateSeries?.samples??[])sample.at=new Date(sample.at).toISOString();
  if(value.metadata?.uiPage?.version===3){value.metadata.observedAt=new Date(value.metadata.observedAt).toISOString();value.metadata.uiPage.observations.firstAt=new Date(value.metadata.uiPage.observations.firstAt).toISOString();value.metadata.uiPage.observations.lastAt=value.capturedAt;}
  value.blobHash=blobHash;
  const canonical=(entry:any):string=>Array.isArray(entry)?'['+entry.map(canonical).join(',')+']':entry&&typeof entry==='object'?'{'+Object.keys(entry).sort().map(key=>JSON.stringify(key)+':'+canonical(entry[key])).join(',')+'}':JSON.stringify(entry);
  return createHash('sha256').update(canonical(value)).digest('hex');
}
export function storedCaptureLibraryVersion(store:Store,id:string):string|undefined {
  const row=store.db.prepare('SELECT payload_json AS json,asset_hash AS blob_hash FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL AND privacy_excluded=0').get(id);
  if(!row)return;
  const original=JSON.parse(String(row.json)),marker=original.metadata?.rawUiTreeCold;
  const blobHash=row.blob_hash===null?null:String(row.blob_hash);
  // Releasing the image changes the version without rewriting payload_json.
  if(marker?.libraryVersion&&(marker.blobHash??null)===blobHash)return marker.libraryVersion;
  return captureLibraryVersion(hydrateRawUiTree(store.db,original),blobHash);
}

/** The owner reader also serves host Material blocks under evidence UUIDs.
 * Their existing immutable view pin is an opaque version, never an invented
 * original-capture hash. Confirm the returned pin and bytes against that exact
 * stored revision; looking up a newer head could pair old text with a new pin. */
export function materialEvidenceLibraryVersion(store:Store,record:{id:string;ocrText:string;provenance?:{uri?:string}}):string|undefined {
  const uri=record.provenance?.uri,match=uri?.match(/^material:(mat_[a-f0-9]{64})@([a-f0-9]{64})#(.+)$/);
  if(!match)return;
  const [,materialId,revision,blockId]=match;
  const anchor=store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id=? AND kind='material_evidence'").get('me:'+record.id);
  if(anchor?.material_id!==materialId)return;
  const blocks=store.db.prepare(`SELECT COALESCE(sc.text,p.content_text,'') AS text
    FROM material_state b
    LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
    LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
    WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND json_extract(b.metadata_json,'$.block_id')=? AND json_extract(b.metadata_json,'$.anchor_id')=?
    UNION ALL SELECT COALESCE(sc.text,p.content_text,'') AS text
    FROM material_state b
    LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
    LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
    JOIN material_state r ON r.id='mr:'||b.item_id||'@'||? AND r.kind='material_revision'
    WHERE b.kind='material_block_version' AND b.item_id=? AND json_extract(b.metadata_json,'$.block_id')=? AND json_extract(b.metadata_json,'$.anchor_id')=?
      AND CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=CAST(json_extract(r.metadata_json,'$.sequence') AS INTEGER)
      AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>CAST(json_extract(r.metadata_json,'$.sequence') AS INTEGER))`)
    .all(materialId,revision,blockId,record.id,revision,materialId,blockId,record.id);
  return blocks.length===1&&blocks[0].text===record.ocrText?uri:undefined;
}
