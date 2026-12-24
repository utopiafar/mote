import {isDeepStrictEqual} from 'node:util';
import {transcriptSchema} from '@mote/shared';
import {fileAttachmentParent} from './file-attachments.js';
import type {FileStore} from './files.js';
import type {FileOutputRegistry,ComponentRef} from './file-recipes.js';
import {sha256} from './evidence-store.js';

/** The current format identifies privacy transformations by mode/redacted.
 * Redacted inputs have no pinned transformation revision, so conservatively
 * process them independently. A content hash never supplies read authority. */
export async function fileExtractionPrivacy(files:FileStore,id:string){
 const record=(await files.store.evidenceMetadata([id]))[0];if(!record)return;
 const attached=record.provenance?.document?.attachmentOf;
 const parent=attached?(await fileAttachmentParent(files.store,id,true))?.record:undefined;
 if(attached&&!parent)return;
 const privacy=[record.privacy,...(parent?[parent.privacy]:[])];
 if(privacy.some(p=>p.excluded))return;
 return {fingerprint:sha256(JSON.stringify([...new Set(privacy.map(p=>JSON.stringify({mode:p.mode,redacted:p.redacted})))].sort())),reusable:privacy.every(p=>!p.redacted)};
}
export async function fileExtractionInput(files:FileStore,id:string){
 if(await files.readableFile(id)!==id)return;
 const privacy=await fileExtractionPrivacy(files,id);if(!privacy)return;
 const file=JSON.parse((await files.version(id)).manifest);
 if(!file.sha256||file.item.layer==='reference'||(await files.sources.getSource(file.sourceId)).retention==='reference')return;
 return {sha256:file.sha256 as string,sizeBytes:file.sizeBytes as number,mime:file.item.mimeType as string,
  privacy:privacy.fingerprint,reusable:privacy.reusable};
}

/** Successful raw steps are the cache: their artifacts already have retention,
 * accounting, backup and deletion ownership. No in-progress row is a cache entry.
 * Rebinding copies only validated machine output; it creates no dependency on
 * the donor's logical origin and discloses none of its identifiers. */
export async function readFileExtractionCache(files:FileStore,id:string,fingerprint:string,processor:string,version:string,output:ComponentRef,outputs:FileOutputRegistry,native:boolean){
 const target=await fileExtractionInput(files,id);if(!target?.reusable)return;
 const candidates=await files.store.db.all(`SELECT s.item_id AS capture_id,a.metadata_json::text AS json FROM pipeline_work_queue s
  JOIN item_outputs a ON a.id=(s.metadata_json->>'artifact_id') AND a.item_id=s.item_id AND a.kind='file_artifact'
  WHERE s.kind='file_step' AND s.item_id!=$1 AND s.revision='extract' AND s.content_text='succeeded' AND (s.metadata_json->>'fingerprint')=$2
   AND (s.metadata_json->>'processor')=$3 AND (s.metadata_json->>'version')=$4 AND a.revision IN ('image-text','text','transcript')
  ORDER BY s.updated_at DESC`,[id,fingerprint,processor,version]);
 for(const row of candidates){
  const origin=await fileExtractionInput(files,String(row.capture_id));
  if(!origin?.reusable||!isDeepStrictEqual(origin,target))continue;
  try{
   const artifact=JSON.parse(String(row.json));
   if(artifact.uncorrected!==true||artifact.complete!==true||artifact.coverage!=='full'||!isDeepStrictEqual(artifact.output?.type,output))continue;
   const value=native?artifact.output.payload:artifact.transcript,decoded=outputs.decode(output,value);
   if(!isDeepStrictEqual(decoded.transcript,transcriptSchema.parse(artifact.transcript)))continue;
   if(decoded.transcript.extraction?decoded.transcript.extraction.status!=='ready':decoded.transcript.coverage&&decoded.transcript.coverage!=='full')continue;
   return {value:decoded.payload};
  }catch{
   // Missing/corrupt/incompatible cache entries never block normal extraction.
  }
 }
}
