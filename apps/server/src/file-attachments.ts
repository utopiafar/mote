import {z} from 'zod';
import type {FileRevision} from '@mote/shared';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import type {FileStore} from './files.js';
import {ArchivedFileStore} from './archived-files.js';
import {linkOperationParent} from './operation-projection.js';
import {PgParams,writeChanges} from './pg-evidence.js';

export async function fileProcessingObjectHash(store:Store,captureId:string){
 const row=await store.db.get<{hash:string|null}>(`SELECT coalesce(f.asset_hash,s.content_text) AS hash FROM files f
   LEFT JOIN file_control_state s ON s.id='fsi:'||f.id AND s.kind='file_snapshot_input' WHERE f.id=$1`,[captureId]);
 return row?.hash&&/^[a-f0-9]{64}$/.test(row.hash)?row.hash:undefined;
}

/** A manifest alone cannot grant a read. captureScope verifies the link, source, hash and both heads. */
export async function fileAttachmentParent(store:Store,id:string,metadataOnly=false){
 const proof=()=>store.db.get<{parent:string;file_id:string}>(`SELECT f.manifest#>>'{item,document,attachmentOf,captureId}' parent,
   f.manifest#>>'{item,document,attachmentOf,fileId}' file_id FROM files f JOIN items i ON i.id=f.id
   WHERE f.id=$1 AND f.manifest#>'{item,document,attachmentOf}' IS NOT NULL AND ${store.captureScope({},new PgParams()).where}`,[id]);
 const row=await proof();
 if(!row)return;
 const record=(await (metadataOnly?store.evidenceMetadata([row.parent]):store.evidence([row.parent])))[0];
 if(record&&(await proof())?.parent===row.parent)return {record,fileId:row.file_id};
}
export async function fileAttachmentChildren(store:Store,parentId:string){
 const rows=await store.db.all<{id:string;file_id:string}>(`SELECT i.id,f.manifest#>>'{item,document,attachmentOf,fileId}' file_id
   FROM files f JOIN items i ON i.id=f.id WHERE f.manifest#>>'{item,document,attachmentOf,captureId}'=$1
   AND ${store.captureScope({},new PgParams()).where} ORDER BY i.id LIMIT 101`,[parentId]);
 const records=await store.evidence(rows.map(r=>r.id)),files=new Map(rows.map(r=>[r.id,r.file_id]));
 return records.map(record=>({record,fileId:files.get(record.id)!}));
}

export async function fileAttachmentAvailable(store:Store,id:string,metadataOnly=false){
 const version=(await fileAttachmentVersions(store,[id])).get(id);
 return !version||!!await fileAttachmentParent(store,version,metadataOnly);
}
export async function fileAttachmentVersions(store:Store,ids:readonly string[]){
 const rows=await store.db.all<{id:string;capture_id:string}>(`SELECT w.id,f.id AS capture_id FROM unnest($1::text[]) w(id)
   LEFT JOIN item_chunks c ON c.id=w.id AND c.artifact_id IS NOT NULL
   LEFT JOIN files direct ON direct.id=w.id JOIN files f ON f.id=coalesce(direct.id,c.item_id)
   WHERE f.manifest#>'{item,document,attachmentOf}' IS NOT NULL`,[ids]);
 return new Map(rows.map(row=>[row.id,row.capture_id]));
}

/** Explicit admission composes archive retention with the existing file pipeline.
 * No bytes are uploaded again, and merely installing this service scans nothing. */
export class FileAttachments {
 private readonly archived:ArchivedFileStore;
 constructor(private readonly files:FileStore){this.archived=new ArchivedFileStore(files.store);}
 async prepare(parentId:string,fileId:string,raw:unknown,authorize:(sourceId:string)=>void){
  z.string().uuid().parse(parentId);z.string().uuid().parse(fileId);
  const options=z.object({processingProfileId:z.string().regex(/^[a-z][a-z0-9.-]{0,99}$/).optional(),mimeType:z.string().regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/).max(200).optional()}).strict().parse(raw??{}),store=this.files.store;
  const parent=async()=>{
   if(store.db.inTransaction)await store.db.get('SELECT FROM items WHERE id=$1 FOR SHARE',[parentId]);
   const record=(await store.evidence([parentId]))[0],p=record?.provenance;
   if(!p)throw new StoreError('Attachment parent is unavailable',404);await authorize(p.sourceId);
   if(!await store.isCurrentEvidence(parentId)||p.deleted||p.document?.attachmentOf||!p.document?.attachments?.some(a=>a.id===fileId)||
    !await store.db.get("SELECT 1 FROM file_control_state WHERE item_id=$1 AND kind='capture_file' AND content_text=$2",[parentId,fileId]))throw new StoreError('Attachment relationship is unavailable',404);
   return record;
  };
  const record=await parent(),p=record.provenance!,original=await this.archived.get(fileId);
  const mime=options.mimeType??original.mimeType;
  if(mime==='application/octet-stream')throw new StoreError('Declare the attachment media type before processing',400);
  if(original.mimeType!=='application/octet-stream'&&mime!==original.mimeType)throw new StoreError('Attachment media type conflicts with its declaration',409);
  const externalId='attachment:'+sha256(JSON.stringify([parentId,fileId])),revision=sha256(JSON.stringify([original.hash,mime]));
  const existing=await this.files.sources.getItem(p.sourceId,externalId),document=p.document!;
  // The date is the authored record's attachment context, not a claim about when
  // the image was captured or its described event happened.
  const input:FileRevision={sourceId:p.sourceId,processingProfileId:options.processingProfileId,relativePath:original.relativePath,previousRevision:existing?.revision===revision?null:existing?.revision??null,
   item:{externalId,revision,kind:'file',layer:'original',title:original.name,observedAt:record.capturedAt,mimeType:mime,text:'',deleted:false,
    document:{attachmentOf:{captureId:parentId,fileId},contentRole:'other',recordedAt:document.recordedAt,timeBasis:document.recordedAt?'recorded':'unknown'}},
   sha256:original.hash,sizeBytes:original.sizeBytes};
  if(existing?.revision===revision)input.previousRevision=JSON.parse((await this.files.version(existing.captureId)).manifest).previousRevision;
  const release=await store.assets.hold(original.hash);
  try{
   if((await store.assets.get(original.hash)).bytes!==original.sizeBytes)throw new StoreError('Attachment byte size changed',409);
   const ack=await this.files.revision(input,parent,async captureId=>{
    await store.db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role)
      VALUES('file',$1,'item',$2,'file_evidence') ON CONFLICT DO NOTHING`,[parentId,captureId]);
    await linkOperationParent(store,'capture:'+parentId,'file:'+captureId);
    await store.db.transaction(tx=>writeChanges(tx,[parentId],'upsert'));
   });
   if(!await fileAttachmentParent(store,ack.id))throw new StoreError('Attachment processing relationship changed',409);
   return {captureId:ack.id,parentId,attachmentId:fileId,duplicate:ack.duplicate,processing:(await this.files.detail(ack.id,false)).job};
  }finally{await release();}
 }
}
