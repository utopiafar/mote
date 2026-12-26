import {z} from 'zod';
import {formatEvidenceRef} from '@mote/shared';
import type {CaptureRead} from './evidence-read-ports.js';
import {StoreError} from './evidence-store.js';
import type {FileStore} from './files.js';
import type {SourceStore} from './sources.js';

export type BrowseFilePreview={captureId:string;hasOriginal:boolean;mimeType?:string};

/** Batch-read minimal file thumbnail eligibility for a bounded owner browse page,
 * enforcing the exact readableHistoricalFile + reader visibility checks as GET /api/files/:id. */
export async function browseFilePreviewMetadata(
  files:Pick<FileStore,'store'|'readableHistoricalFile'|'readableFile'>,
  reader:Pick<CaptureRead,'archivedEvidence'>&Partial<Pick<CaptureRead,'evidence'>>,
  captureIds:readonly string[],
):Promise<Map<string,BrowseFilePreview>> {
  const result=new Map<string,BrowseFilePreview>();
  const unique=[...new Set(captureIds)];
  if(!unique.length)return result;
  const rows=await files.store.db.all("SELECT v.item_id AS capture_id,NULLIF(v.content_text,'') AS object_hash,v.metadata_json#>>'{manifest,item,mimeType}' mime_type FROM unnest($1::text[]) wanted(value) JOIN file_control_state v ON v.id='fv:'||wanted.value AND v.kind='file_version'",[unique]) as {capture_id:string;object_hash:string|null;mime_type:string|null}[];
  const eligible=new Map<string,{hasOriginal:boolean;mimeType?:string}>();
  const currentRefs:string[]=[];
  const historicalRefs:string[]=[];
  for(const row of rows){
    if(!await files.readableHistoricalFile(row.capture_id))continue;
    eligible.set(row.capture_id,{hasOriginal:Boolean(row.object_hash),...(row.mime_type?{mimeType:row.mime_type}:{})});
    const ref=formatEvidenceRef('capture',row.capture_id);
    if(await files.readableFile(row.capture_id)===row.capture_id&&reader.evidence)currentRefs.push(ref);
    else historicalRefs.push(ref);
  }
  const visible=new Set<string>();
  if(currentRefs.length&&reader.evidence){
    for(const record of await reader.evidence(currentRefs))visible.add(record.id);
  }
  if(historicalRefs.length){
    for(const record of await reader.archivedEvidence(historicalRefs))visible.add(record.id);
  }
  for(const id of visible){
    const meta=eligible.get(id);
    if(meta)result.set(id,{captureId:id,...meta});
  }
  return result;
}

// The existing tool contract uses bounded UTF-16 text ranges.
const rangeSchema=z.object({offset:z.number().int().min(0).max(10000000),length:z.number().int().min(1).max(16000)});
/** Read authorized ranges from text interpreted and retained by Central. */
export class FileEvidence {
 constructor(private sources:SourceStore){}
 private async current(captureId:string){
  const capture=(await this.sources.store.evidence([captureId]))[0];
  if(!capture){
   // A retained version can lose its grant while work is queued. Check
   // only its identity and never return the retained text on this path.
   const prior=(await this.sources.store.ownerArchiveEvidence([captureId],true))[0];
   if(prior?.provenance?.document?.fileIndex)throw new StoreError('File version or permission changed',409);
  }
  const p=capture?.provenance;
  if(!p||p.deleted||!p.document?.fileIndex)throw new StoreError('File index not found',404);
  const source=await this.sources.getSource(p.sourceId),head=await this.sources.getItem(p.sourceId,p.externalId);
  const retained=await this.sources.store.db.get("SELECT 1 FROM file_control_state h JOIN connector_sync_state s ON s.kind='source_head' AND s.item_id=h.revision AND s.revision=h.content_text JOIN file_control_state missing ON missing.id='fv:'||s.content_text AND missing.kind='file_version' AND missing.metadata_json->>'source_id'=h.revision AND missing.metadata_json->>'external_id'=h.content_text WHERE h.kind='file_head' AND h.item_id=$1 AND NOT h.current AND NOT s.current",[captureId]);
  if(!source.enabled||source.retention==='reference'||head?.revision!==p.revision&&!retained||!p.document.fileIndex.allowRead)throw new StoreError('File version or permission changed',409);
  return {capture,p,index:p.document.fileIndex};
 }
 async read(id:string,offset:number,length:number){
  rangeSchema.parse({offset,length});const {capture,p,index}=await this.current(id);
  if(index.mode==='catalog')return {status:'unavailable',reason:'catalog_only',location:p.uri};
  const retained=await this.sources.store.db.get("SELECT content_text AS object_hash FROM item_outputs WHERE id=$1 AND kind='file_snapshot_text'",[`fst:${id}`]);
  if(!retained)return {status:'unavailable',reason:'central_text_unavailable',location:p.uri};
  const text=(await this.sources.store.assets.read(String(retained.object_hash))).toString('utf8').slice(offset,offset+length);
  const item={externalId:p.externalId+':excerpt:'+index.contentVersion+':'+offset+':'+length,revision:index.contentVersion,observedAt:capture.capturedAt,modifiedAt:p.modifiedAt,title:capture.windowTitle,text,kind:'file',layer:'snapshot',mimeType:'text/plain',document:{...p.document,fileIndex:{...index,coverage:'excerpt',status:'ready',offset,length:text.length,allowRead:false}}};
  const saved=await this.sources.upsert(p.sourceId,item,async ()=>{await this.current(id);},async saved=>{
   await this.sources.store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('file',$1,'item',$2,'file_evidence','{}',$3) ON CONFLICT DO NOTHING",[id,saved.id,new Date().toISOString()]);
  });
  // A queued source write may yield; revoke access to a late excerpt as well.
  // Excerpts intentionally stay out of general search. The parent grant
  // authorizes exactly the saved revision while this read is still current.
  const record=(await this.sources.store.evidence([saved.id]))[0];
  await this.current(id);
  if(!record)throw new StoreError('File excerpt changed',409);
  return {status:'ready',record};
 }
}
