import {isQueryOnly,installSchemaPlan} from './schema-installation.js';
import {unifiedStorageSchemaInstallation} from './unified-storage.js';
import {archivedFilesSchemaInstallation} from './asset-evidence-schema.js';
import {randomUUID} from 'node:crypto';
import {readdirSync,unlinkSync} from 'node:fs';
import {Readable} from 'node:stream';
import {basename,join} from 'node:path';
import {z} from 'zod';
import {FILE_MAX_BYTES,type ArchivedFile} from '@mote/shared';
import {privateDirectory} from './private-storage.js';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import type {Asset} from './assets.js';
import {validBase64} from './base64.js';

export const MAX_FILE_BYTES=64*1024*1024;
const PORTABLE_FILE_BYTES=512*1024*1024;
const portableFileSchema=z.object({id:z.string().uuid(),hash:z.string().regex(/^[a-f0-9]{64}$/),name:z.string().min(1).max(1000),relativePath:z.string().min(1).max(1000),mimeType:z.string().min(1).max(200),sizeBytes:z.number().int().min(0).max(PORTABLE_FILE_BYTES),createdAt:z.string().datetime({offset:true}),dataBase64:z.string().max(Math.ceil(PORTABLE_FILE_BYTES/3)*4)}).strict();
export type PreparedPortableFile={file:ArchivedFile;bytes:Buffer};

export function archiveRelativePath(raw:string):string {
  if(!raw||raw.length>1000||/[\u0000-\u001f]/.test(raw)||raw.includes('\\')||raw.startsWith('/')||/^[a-zA-Z]:/.test(raw))throw new StoreError('Invalid archive path');
  const parts=raw.split('/');if(parts.some(p=>!p||p==='.'||p==='..'))throw new StoreError('Archive paths must be relative and cannot traverse directories');
  return parts.join('/');
}

export function listArchivedFilesForCapture(store:Store,captureId:string):ArchivedFile[]{
  const rows=store.db.prepare("SELECT i.metadata_json AS json FROM items i JOIN file_control_state a ON a.content_text=i.id WHERE i.kind='archived_file' AND a.kind='capture_file' AND a.item_id=? ORDER BY i.id").all(captureId) as {json:string}[];
  return rows.map(row=>JSON.parse(row.json));
}

/** Archived binary files backed by unified `items` (kind='archived_file') + `file_control_state` (kind='capture_file') + `assets`. */
export class ArchivedFileStore {
  readonly directory:string;
  constructor(public store:Store){
    this.directory=join(store.directory,'files');
    if(isQueryOnly(store.db))return;
    privateDirectory(this.directory);
    installSchemaPlan(store.db,[unifiedStorageSchemaInstallation,archivedFilesSchemaInstallation]);
  }
  put(input:{name:string;mimeType?:string;bytes:Buffer;relativePath?:string}):ArchivedFile {
    return this.putParts(input,[input.bytes],input.bytes.length);
  }
  putRecordingMedia(input:{name:string;mimeType:string;bytes:Buffer},authorize:()=>void):ArchivedFile {
    if(!/^(audio|video)\/[a-z0-9.+-]+$/.test(input.mimeType)||!input.bytes.length||input.bytes.length>FILE_MAX_BYTES)throw new StoreError('Invalid recording media',413);
    authorize();const relativePath=archiveRelativePath(input.name),asset=this.store.assets.putParts([input.bytes],input.bytes.length,undefined,authorize);
    return this.savePrepared({relativePath,name:basename(relativePath),mimeType:input.mimeType},input.bytes.length,asset,authorize);
  }
  putParts(input:{name:string;mimeType?:string;relativePath?:string},parts:Iterable<Buffer>,sizeBytes:number,authorize?:()=>void):ArchivedFile {
    const relativePath=archiveRelativePath(input.relativePath??input.name),name=basename(relativePath),mimeType=input.mimeType?.trim()||'application/octet-stream';
    if(mimeType.length>200||/[\r\n\u0000]/.test(mimeType))throw new StoreError('Invalid file MIME type');
    const asset=this.store.assets.putParts(parts,sizeBytes,undefined,authorize);
    return this.savePrepared({relativePath,name,mimeType},sizeBytes,asset,authorize);
  }
  async putUpload(input:{name:string;mimeType?:string},directory:string,parts:Iterable<{part:number;hash:string;bytes:number}>,sizeBytes:number,signal?:AbortSignal,validate?:()=>void):Promise<ArchivedFile>{
    const relativePath=archiveRelativePath(input.name),name=basename(relativePath),mimeType=input.mimeType?.trim()||'application/octet-stream';
    if(mimeType.length>200||/[\r\n\u0000]/.test(mimeType))throw new StoreError('Invalid file MIME type');
    const asset=await this.store.assets.putUpload(directory,parts,sizeBytes,undefined,signal);
    try{signal?.throwIfAborted();validate?.();}catch(error){asset.release();throw error;}
    return this.savePrepared({relativePath,name,mimeType},sizeBytes,asset);
  }
  private savePrepared({relativePath,name,mimeType}:{relativePath:string;name:string;mimeType:string},sizeBytes:number,asset:Asset & {release:()=>void},authorize?:()=>void):ArchivedFile{
    const hash=asset.hash;
    try{
    authorize?.();
    const duplicate=this.store.db.prepare("SELECT metadata_json AS json FROM items WHERE kind='archived_file' AND asset_hash=? AND json_extract(metadata_json,'$.relativePath')=? AND mime=?").get(hash,relativePath,mimeType) as {json:string}|undefined;
    if(duplicate)return JSON.parse(duplicate.json);
    const now=new Date().toISOString();
    const value:ArchivedFile={id:randomUUID(),hash,name,relativePath,mimeType,sizeBytes,createdAt:now};
    const own=!this.store.db.isTransaction;if(own)this.store.db.exec('BEGIN IMMEDIATE');
    try{
      authorize?.();
      this.store.db.prepare("INSERT INTO items(id,kind,title,body_text,asset_hash,mime,occurred_at,metadata_json,index_status,created_at,updated_at) VALUES(?,'archived_file',?,'',?,?,?,?,'text_ready',?,?)")
        .run(value.id,name,hash,mimeType,now,JSON.stringify(value),now,now);
      authorize?.();if(own)this.store.db.exec('COMMIT');
    }catch(error){if(own){if(this.store.db.isTransaction){this.store.db.exec('ROLLBACK');}this.sweepOrphans();}throw error;}
    return value;
    }finally{asset.release();}
  }
  private writeBytes(hash:string,original:Buffer){this.store.assets.putParts([original],original.length,hash).release();}

  get(id:string):ArchivedFile {
    const row=this.store.db.prepare("SELECT metadata_json AS json FROM items WHERE id=? AND kind='archived_file'").get(id) as {json:string}|undefined;
    if(!row)throw new StoreError('Archived file not found',404);
    return JSON.parse(row.json);
  }
  read(id:string):Buffer {return this.store.assets.read(this.get(id).hash);}
  *bytes(id:string){const file=this.get(id);for(const part of this.store.assets.bytes(file.hash)){this.get(id);yield part;}}
  async *bytesAsync(id:string){const file=this.get(id);for await(const part of this.store.assets.bytesAsync(file.hash)){this.get(id);yield part;}}
  stream(id:string){return Readable.from(this.bytesAsync(id));}

  attach(captureId:string,fileIds:string[]):void {
    if(!this.store.evidence([captureId]).length)throw new StoreError('Attachment evidence is missing',409);
    const now=new Date().toISOString();
    for(const id of new Set(fileIds)){
      const file=this.get(id);
      const linkId=`capture-file:${captureId}:${id}`;
      const inserted=this.store.db.prepare("INSERT OR IGNORE INTO file_control_state(id,item_id,kind,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'capture_file',?,?,1,?,?)")
        .run(linkId,captureId,id,JSON.stringify({fileId:id,hash:file.hash,mimeType:file.mimeType}),now,now).changes;
      if(inserted){
        this.store.db.prepare("INSERT INTO changes(id,operation,changed_at) VALUES(?,'upsert',?)").run(captureId,now);
        // Schedule image attachment intake if applicable.
        const isImage=file.mimeType.startsWith('image/')||(file.mimeType==='application/octet-stream'&&Boolean(this.store.db.prepare("SELECT 1 FROM items c,json_each(c.payload_json,'$.provenance.document.attachments') d WHERE c.id=? AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND json_extract(d.value,'$.id')=? AND json_extract(d.value,'$.mimeType') LIKE 'image/%'").get(captureId,id)));
        if(isImage)this.store.db.prepare("INSERT OR IGNORE INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'image_attachment_intent',?,'waiting','{\"error\":null,\"available_at\":0}',1,?,?)").run(`img_att:${captureId}:${id}`,captureId,id,now,now);
      }
    }
  }
  listForCapture(captureId:string):ArchivedFile[]{return listArchivedFilesForCapture(this.store,captureId);}
  portableEstimate():number{
    return Number(this.store.db.prepare("SELECT COALESCE(SUM(length(CAST(i.metadata_json AS BLOB))+4*((a.bytes+2)/3)+100),0) AS n FROM items i JOIN assets a ON a.hash=i.asset_hash WHERE i.kind='archived_file'").get()!.n);
  }
  exportPortable(){
    return (this.store.db.prepare("SELECT metadata_json AS json FROM items WHERE kind='archived_file' ORDER BY id").all() as {json:string}[]).map(row=>{const file=JSON.parse(row.json) as ArchivedFile;return {...file,dataBase64:this.read(file.id).toString('base64')};});
  }
  preparePortable(raw:unknown):PreparedPortableFile[]{
    if(!Array.isArray(raw)||raw.length>10000)throw new StoreError('Expected at most 10000 portable files');
    const seen=new Set<string>();let total=0;
    return raw.map(value=>{
      const parsed=portableFileSchema.parse(value),{dataBase64,...file}=parsed;
      archiveRelativePath(file.relativePath);
      if(file.name!==basename(file.relativePath)||/[\r\n\u0000]/.test(file.mimeType))throw new StoreError('Invalid portable file metadata');
      if(seen.has(file.id))throw new StoreError('Duplicate portable file ID');seen.add(file.id);
      if(!validBase64(dataBase64))throw new StoreError('Invalid portable file base64');
      const bytes=Buffer.from(dataBase64,'base64');total+=bytes.length;if(total>512*1024*1024)throw new StoreError('Portable files exceed 512 MiB',413);
      if(bytes.length!==file.sizeBytes||sha256(bytes)!==file.hash)throw new StoreError('Portable file checksum or size mismatch');
      const existing=this.store.db.prepare("SELECT metadata_json AS json FROM items WHERE id=? AND kind='archived_file'").get(file.id) as {json:string}|undefined;
      if(existing){const prior=JSON.parse(existing.json) as ArchivedFile;if((Object.keys(file) as (keyof ArchivedFile)[]).some(key=>file[key]!==prior[key]))throw new StoreError('Portable file ID already has different metadata',409);}
      return {file,bytes};
    });
  }
  restorePortable(prepared:PreparedPortableFile[]){
    for(const {file,bytes} of prepared){
      if(this.store.db.prepare("SELECT id FROM items WHERE id=? AND kind='archived_file'").get(file.id))continue;
      this.writeBytes(file.hash,bytes);
      this.store.db.prepare("INSERT INTO items(id,kind,title,body_text,asset_hash,mime,occurred_at,metadata_json,index_status,created_at,updated_at) VALUES(?,'archived_file',?,'',?,?,?,?,'text_ready',?,?)")
        .run(file.id,file.name,file.hash,file.mimeType,file.createdAt,JSON.stringify(file),file.createdAt,file.createdAt);
    }
  }
  sweepOrphans(){
    this.store.assets.sweep();
    const known=new Set((this.store.db.prepare('SELECT hash FROM assets').all() as {hash:string}[]).map(row=>row.hash));
    for(const name of readdirSync(this.directory))if((/^[a-f0-9]{64}(?:\.plain)?$/.test(name)&&!known.has(name.split('.')[0]))||/^[a-f0-9]{64}(?:\.plain)?\.[a-f0-9-]+\.tmp$/.test(name))unlinkSync(join(this.directory,name));
  }
  removeUnreferenced(fileIds:string[],retained:Set<string>):{files:number;bytes:number}{
    let files=0,bytes=0;
    for(const id of new Set(fileIds)){
      if(retained.has(id)||this.store.db.prepare("SELECT 1 FROM file_control_state WHERE kind='capture_file' AND content_text=? LIMIT 1").get(id))continue;
      const row=this.store.db.prepare("SELECT asset_hash AS hash FROM items WHERE id=? AND kind='archived_file'").get(id) as {hash:string}|undefined;if(!row)continue;
      const asset=this.store.db.prepare('SELECT bytes FROM assets WHERE hash=?').get(row.hash) as {bytes:number}|undefined;
      this.store.db.prepare("DELETE FROM items WHERE id=? AND kind='archived_file'").run(id);files++;
      if(!this.store.db.prepare("SELECT 1 FROM items WHERE kind='archived_file' AND asset_hash=? LIMIT 1").get(row.hash)){
        bytes+=asset?.bytes??0;
      }
    }
    this.store.assets.sweep();return {files,bytes};
  }
}
