import {lockEvidence,writeChanges,PgParams} from './pg-evidence.js';
import type {PgTransaction} from './pg-database.js';
import {bumpProjectionRevision} from './projection-revisions.js';
import {randomUUID} from 'node:crypto';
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

export async function listArchivedFilesForCapture(store:Store,captureId:string){
  const rows=await store.db.all<{file:ArchivedFile}>(`SELECT f.metadata_json AS file FROM items f
    JOIN file_control_state a ON a.content_text=f.id AND a.kind='capture_file'
    JOIN items i ON i.id=a.item_id WHERE f.kind='archived_file' AND f.asset_hash IS NOT NULL
    AND i.id=$1 AND ${store.captureScope({},new PgParams()).where} ORDER BY f.id`,[captureId]);
  return rows.map(row=>row.file);
}

/** Archived binary files backed by unified `items` (kind='archived_file') + `file_control_state` (kind='capture_file') + `assets`. */
export class ArchivedFileStore {
  readonly directory:string;
  constructor(public store:Store){
    this.directory=join(store.directory,'files');
    privateDirectory(this.directory);
  }
  async put(input:{name:string;mimeType?:string;bytes:Buffer;relativePath?:string}):Promise<ArchivedFile> {
    return this.putParts(input,[input.bytes],input.bytes.length);
  }
  async putRecordingMedia(input:{name:string;mimeType:string;bytes:Buffer},authorize:()=>void):Promise<ArchivedFile> {
    if(!/^(audio|video)\/[a-z0-9.+-]+$/.test(input.mimeType)||!input.bytes.length||input.bytes.length>FILE_MAX_BYTES)throw new StoreError('Invalid recording media',413);
    await authorize();const relativePath=archiveRelativePath(input.name),asset=await this.store.assets.putParts([input.bytes],input.bytes.length,undefined,authorize);
    return this.savePrepared({relativePath,name:basename(relativePath),mimeType:input.mimeType},input.bytes.length,asset,authorize);
  }
  async putParts(input:{name:string;mimeType?:string;relativePath?:string},parts:Iterable<Buffer>,sizeBytes:number,authorize?:()=>void):Promise<ArchivedFile> {
    const relativePath=archiveRelativePath(input.relativePath??input.name),name=basename(relativePath),mimeType=input.mimeType?.trim()||'application/octet-stream';
    if(mimeType.length>200||/[\r\n\u0000]/.test(mimeType))throw new StoreError('Invalid file MIME type');
    const asset=await this.store.assets.putParts(parts,sizeBytes,undefined,authorize);
    return this.savePrepared({relativePath,name,mimeType},sizeBytes,asset,authorize);
  }
  async putUpload(input:{name:string;mimeType?:string},directory:string,parts:Iterable<{part:number;hash:string;bytes:number}>,sizeBytes:number,signal?:AbortSignal,validate?:()=>void):Promise<ArchivedFile>{
    const relativePath=archiveRelativePath(input.name),name=basename(relativePath),mimeType=input.mimeType?.trim()||'application/octet-stream';
    if(mimeType.length>200||/[\r\n\u0000]/.test(mimeType))throw new StoreError('Invalid file MIME type');
    const asset=await this.store.assets.putUpload(directory,parts,sizeBytes,undefined,signal);
    return this.savePrepared({relativePath,name,mimeType},sizeBytes,asset,async()=>{signal?.throwIfAborted();await validate?.();});
  }
  private async insert(tx:PgTransaction,file:ArchivedFile){
    await tx.run(`INSERT INTO items(id,kind,modality,title,asset_hash,mime,occurred_at,metadata_json,index_status,created_at,updated_at)
      VALUES($1,'archived_file','blob',$2,$3,$4,$5,$6,'text_ready',$5,$5)`,
      [file.id,file.name,file.hash,file.mimeType,file.createdAt,file]);
  }
  private async savePrepared({relativePath,name,mimeType}:{relativePath:string;name:string;mimeType:string},sizeBytes:number,
    asset:Asset & {release:()=>Promise<void>},authorize?:()=>unknown){
    const hash=asset.hash;
    try{
      return await this.store.db.transaction(async tx=>{
        await lockEvidence(tx,[hash]);
        await authorize?.();
        const duplicate=await tx.get<{file:ArchivedFile}>(`SELECT metadata_json AS file FROM items WHERE kind='archived_file'
          AND asset_hash=$1 AND metadata_json->>'relativePath'=$2 AND mime=$3 AND deleted_at IS NULL FOR SHARE`,[hash,relativePath,mimeType]);
        if(duplicate)return duplicate.file;
        const value={id:randomUUID(),hash,name,relativePath,mimeType,sizeBytes,createdAt:new Date().toISOString()};
        await this.insert(tx,value);
        await authorize?.();
        return value;
      });
    }finally{await asset.release();}
  }
  async get(id:string){
    const row=await this.store.db.get<{file:ArchivedFile}>(`SELECT metadata_json AS file FROM items WHERE id=$1
      AND kind='archived_file' AND asset_hash IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded`,[id]);
    if(!row)throw new StoreError('Archived file not found',404);
    return row.file;
  }
  async read(id:string){
    const file=await this.get(id),bytes=await this.store.assets.read(file.hash);
    if((await this.get(id)).hash!==file.hash)throw new StoreError('Archived file changed',409);
    return bytes;
  }
  bytes(id:string){return this.bytesAsync(id);}
  async *bytesAsync(id:string){
    const file=await this.get(id);
    for await(const part of this.store.assets.bytesAsync(file.hash)){
      if((await this.get(id)).hash!==file.hash)throw new StoreError('Archived file changed',409);
      yield part;
    }
  }
  stream(id:string){return Readable.from(this.bytesAsync(id));}

  async attach(captureId:string,fileIds:string[]){
    return this.store.db.transaction(async tx=>{
      if(!await tx.get(`SELECT FROM items i WHERE i.id=$1 AND ${this.store.captureScope({},new PgParams()).where} FOR UPDATE OF i`,[captureId]))
        throw new StoreError('Attachment evidence is missing',409);
      let changed=false;
      for(const id of [...new Set(fileIds)].sort()){
        if(!await tx.get("SELECT FROM items WHERE id=$1 AND kind='archived_file' FOR SHARE",[id]))throw new StoreError('Archived file not found',404);
        const file=await this.get(id);
        const inserted=await tx.run(`INSERT INTO file_control_state(id,item_id,kind,content_text,metadata_json)
          VALUES($1,$2,'capture_file',$3,$4) ON CONFLICT DO NOTHING`,['capture-file:'+captureId+':'+id,captureId,id,
            {fileId:id,hash:file.hash,mimeType:file.mimeType}]);
        if(!inserted.changes)continue;
        changed=true;
        const image=file.mimeType.startsWith('image/')||file.mimeType==='application/octet-stream'&&await tx.get(`
          SELECT FROM items i,jsonb_array_elements(i.payload_json#>'{provenance,document,attachments}') d
          WHERE i.id=$1 AND d->>'id'=$2 AND d->>'mimeType' LIKE 'image/%'`,[captureId,id]);
        if(image)await tx.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json)
          VALUES($1,$2,'image_attachment_intent',$3,'waiting','{"error":null,"available_at":0}') ON CONFLICT DO NOTHING`,
          ['img_att:'+captureId+':'+id,captureId,id]);
      }
      if(changed){
        await writeChanges(tx,[captureId],'upsert');
        await bumpProjectionRevision(this.store.db,'library');
      }
    });
  }
  listForCapture(captureId:string){return listArchivedFilesForCapture(this.store,captureId);}
  async portableEstimate(){
    return (await this.store.db.get<{n:number}>(`SELECT coalesce(sum(octet_length(i.metadata_json::text)+4*((a.bytes+2)/3)+100),0)::bigint AS n
      FROM items i JOIN assets a ON a.hash=i.asset_hash WHERE i.kind='archived_file' AND i.deleted_at IS NULL AND NOT i.privacy_excluded`))!.n;
  }
  async exportPortable(){
    const rows=await this.store.db.all<{file:ArchivedFile}>(`SELECT metadata_json AS file FROM items WHERE kind='archived_file'
      AND deleted_at IS NULL AND NOT privacy_excluded AND asset_hash IS NOT NULL ORDER BY id`);
    const files=[];
    for(const {file} of rows){
      const parts:Buffer[]=[];
      for await(const part of this.bytes(file.id))parts.push(part);
      files.push({...file,dataBase64:Buffer.concat(parts).toString('base64')});
    }
    return files;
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
      return {file,bytes};
    });
  }
  async restorePortable(prepared:PreparedPortableFile[]){
    await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,prepared.flatMap(({file})=>[file.id,file.hash]));
      for(const {file,bytes} of prepared){
        const prior=await tx.get<{matches:boolean}>("SELECT kind='archived_file' AND metadata_json=$2::jsonb AND deleted_at IS NULL AS matches FROM items WHERE id=$1 FOR SHARE",[file.id,file]);
        if(prior&&!prior.matches)throw new StoreError('Portable file ID already has different metadata',409);
        if(prior)continue;
        const asset=await this.store.assets.putParts([bytes],file.sizeBytes,file.hash);
        try{await this.insert(tx,file);}finally{await asset.release();}
      }
    });
  }
  sweepOrphans(){return this.store.assets.sweep();}
  async removeUnreferenced(fileIds:string[],retained:Set<string>){
    return this.store.db.transaction(async tx=>{
      const ids=fileIds.filter(id=>!retained.has(id));
      await tx.query("SELECT id FROM items WHERE kind='archived_file' AND id=ANY($1) ORDER BY id FOR UPDATE",[ids]);
      const removed=await tx.all<{hash:string}>(`DELETE FROM items i WHERE kind='archived_file' AND id=ANY($1)
        AND NOT EXISTS(SELECT FROM file_control_state WHERE kind='capture_file' AND content_text=i.id)
        RETURNING asset_hash AS hash`,[ids]);
      const bytes=(await tx.get<{n:number}>(`SELECT coalesce(sum(bytes),0)::bigint n FROM assets a WHERE hash=ANY($1)
        AND NOT EXISTS(SELECT FROM items i WHERE i.asset_hash=a.hash) AND NOT EXISTS(SELECT FROM files f WHERE f.asset_hash=a.hash)`,
        [removed.map(r=>r.hash)]))!.n;
      tx.afterCommit(async()=>{await this.sweepOrphans();});
      return {files:removed.length,bytes};
    });
  }
}
