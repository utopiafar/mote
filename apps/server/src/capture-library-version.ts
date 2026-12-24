import type {CaptureInput} from '@mote/shared';
import {PgParams} from './pg-evidence.js';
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
export async function storedCaptureLibraryVersion(store:Store,id:string){
  const row=await store.db.get<{original:CaptureInput;marker:{libraryVersion:string;blobHash?:string};blob_hash:string|null;version:string}>(`
    SELECT i.payload_json original,i.payload_json#>'{metadata,rawUiTreeCold}' marker,i.asset_hash blob_hash,i.xmin::text AS version
    FROM items i WHERE i.id=$1 AND ${store.captureScope({},new PgParams()).where}`,[id]);
  if(!row)return;
  const {original,marker,blob_hash}=row;
  if(marker?.libraryVersion&&(marker.blobHash??null)===blob_hash)return marker.libraryVersion;
  const version=captureLibraryVersion(await hydrateRawUiTree(store.db,original),blob_hash);
  if(await store.db.get(`SELECT 1 FROM items i WHERE i.id=$1 AND i.xmin::text=$2
      AND ${store.captureScope({},new PgParams()).where}`,[id,row.version]))return version;
}

/** The owner reader also serves host Material blocks under evidence UUIDs.
 * Their existing immutable view pin is an opaque version, never an invented
 * original-capture hash. Confirm the returned pin and bytes against that exact
 * stored revision; looking up a newer head could pair old text with a new pin. */
export async function materialEvidenceLibraryVersion(store:Store,record:{id:string;ocrText:string;provenance?:{uri?:string}}) {
  const uri=record.provenance?.uri,match=uri?.match(/^material:(mat_[a-f0-9]{64})@([a-f0-9]{64})#(.+)$/);
  if(!match)return;
  const [,materialId,revision,blockId]=match;
  const blocks=await store.db.all<{text:string}>(`SELECT coalesce(sc.content_text,p.content_text,'') AS text
    FROM material_state b JOIN material_state e ON e.id='me:'||$4 AND e.kind='material_evidence' AND e.current AND e.item_id=b.item_id
    LEFT JOIN item_chunks sc ON sc.id=b.metadata_json->>'source_chunk_id'
    LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
    LEFT JOIN material_state r ON r.id='mr:'||b.item_id||'@'||$2 AND r.kind='material_revision'
    WHERE b.item_id=$1 AND b.metadata_json->>'block_id'=$3 AND b.metadata_json->>'anchor_id'=$4
    AND ((b.kind='material_block' AND b.revision=$2) OR (b.kind='material_block_version'
     AND (b.metadata_json->>'from_sequence')::int<=(r.metadata_json->>'sequence')::int
     AND (b.metadata_json->>'until_sequence' IS NULL OR (b.metadata_json->>'until_sequence')::int>(r.metadata_json->>'sequence')::int)))`,
     [materialId,revision,blockId,record.id]);
  return blocks.length===1&&blocks[0].text===record.ocrText?uri:undefined;
}
