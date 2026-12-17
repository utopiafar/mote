import {z} from 'zod';
import {formatEvidenceRef} from '@mote/shared';
import type {CaptureRead} from './evidence-read-ports.js';
import {StoreError} from './evidence-store.js';
import type {FileStore} from './files.js';
import type {SourceStore} from './sources.js';

export type BrowseFilePreview={captureId:string;hasOriginal:boolean;mimeType?:string};

/** Batch-read minimal file thumbnail eligibility for a bounded owner browse page,
 * enforcing the exact readableHistoricalFile + reader visibility checks as GET /api/files/:id. */
export function browseFilePreviewMetadata(
  files:Pick<FileStore,'store'|'readableHistoricalFile'|'readableFile'>,
  reader:Pick<CaptureRead,'archivedEvidence'>&Partial<Pick<CaptureRead,'evidence'>>,
  captureIds:readonly string[],
):Map<string,BrowseFilePreview> {
  const result=new Map<string,BrowseFilePreview>();
  const unique=[...new Set(captureIds)];
  if(!unique.length)return result;
  const rows=files.store.db.prepare("SELECT capture_id,object_hash,json_extract(manifest,'$.item.mimeType') mime_type FROM file_versions WHERE capture_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(unique)) as {capture_id:string;object_hash:string|null;mime_type:string|null}[];
  const eligible=new Map<string,{hasOriginal:boolean;mimeType?:string}>();
  const currentRefs:string[]=[];
  const historicalRefs:string[]=[];
  for(const row of rows){
    if(!files.readableHistoricalFile(row.capture_id))continue;
    eligible.set(row.capture_id,{hasOriginal:Boolean(row.object_hash),...(row.mime_type?{mimeType:row.mime_type}:{})});
    const ref=formatEvidenceRef('capture',row.capture_id);
    if(files.readableFile(row.capture_id)===row.capture_id&&reader.evidence)currentRefs.push(ref);
    else historicalRefs.push(ref);
  }
  const visible=new Set<string>();
  if(currentRefs.length&&reader.evidence){
    for(const record of reader.evidence(currentRefs))visible.add(record.id);
  }
  if(historicalRefs.length){
    for(const record of reader.archivedEvidence(historicalRefs))visible.add(record.id);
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
 private current(captureId:string){const capture=this.sources.store.evidence([captureId])[0];const p=capture?.provenance;
  if(!p||p.deleted||!p.document?.fileIndex)throw new StoreError('File index not found',404);
  const source=this.sources.getSource(p.sourceId),head=this.sources.getItem(p.sourceId,p.externalId);
  const retained=this.sources.store.db.prepare("SELECT 1 FROM file_heads h JOIN connector_sync_state s ON s.kind='source_head' AND s.item_id=h.source_id AND s.revision=h.external_id JOIN file_versions missing ON missing.capture_id=s.content_text AND missing.source_id=h.source_id AND missing.external_id=h.external_id WHERE h.capture_id=? AND h.origin_missing=1 AND s.current=0").get(captureId);
  if(!source.enabled||source.retention==='reference'||head?.revision!==p.revision&&!retained||!p.document.fileIndex.allowRead)throw new StoreError('File version or permission changed',409);
  return {capture,p,index:p.document.fileIndex};
 }
 async read(id:string,offset:number,length:number){
  rangeSchema.parse({offset,length});const {capture,p,index}=this.current(id);
  if(index.mode==='catalog')return {status:'unavailable',reason:'catalog_only',location:p.uri};
  const retained=this.sources.store.db.prepare("SELECT content_text AS object_hash FROM item_outputs WHERE id=? AND kind='file_snapshot_text'").get(`fst:${id}`);
  if(!retained)return {status:'unavailable',reason:'central_text_unavailable',location:p.uri};
  const text=this.sources.store.assets.read(String(retained.object_hash)).toString('utf8').slice(offset,offset+length);
  const item={externalId:p.externalId+':excerpt:'+index.contentVersion+':'+offset+':'+length,revision:index.contentVersion,observedAt:capture.capturedAt,modifiedAt:p.modifiedAt,title:capture.windowTitle,text,kind:'file',layer:'snapshot',mimeType:'text/plain',document:{...p.document,fileIndex:{...index,coverage:'excerpt',status:'ready',offset,length:text.length,allowRead:false}}};
  const saved=await this.sources.upsert(p.sourceId,item,()=>{this.current(id);},saved=>{
   this.sources.store.db.prepare('INSERT OR IGNORE INTO file_evidence_links(parent_id,capture_id) VALUES(?,?)').run(id,saved.id);
  });
  // A queued source write may yield; revoke access to a late excerpt as well.
  this.current(id);
  return {status:'ready',record:this.sources.store.evidence([saved.id])[0]};
 }
}
