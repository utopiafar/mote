import type {ExecutionGrant} from './execution-engine.js';
import {historicalCaptureSql} from './file-access.js';
import {lockEvidence,writeChanges,PgParams} from './pg-evidence.js';
import type {PgExecutor,PgTransaction} from './pg-database.js';
import {bumpProjectionRevision} from './projection-revisions.js';
import {randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {basename,join} from 'node:path';
import {z} from 'zod';
import {FILE_MAX_BYTES,type ArchivedFile} from '@mote/shared';
import {privateDirectory} from './private-storage.js';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {durableAssetHashes,type Asset} from './assets.js';
import {validBase64} from './base64.js';
import {moteText} from './i18n.js';

export const MAX_FILE_BYTES=64*1024*1024;
const PORTABLE_FILE_BYTES=512*1024*1024;
const portableFileSchema=z.object({id:z.string().uuid(),hash:z.string().regex(/^[a-f0-9]{64}$/),name:z.string().min(1).max(1000),relativePath:z.string().min(1).max(1000),mimeType:z.string().min(1).max(200),sizeBytes:z.number().int().min(0).max(PORTABLE_FILE_BYTES),createdAt:z.string().datetime({offset:true}),dataBase64:z.string().max(Math.ceil(PORTABLE_FILE_BYTES/3)*4)}).strict();
export type PreparedPortableFile={file:ArchivedFile;bytes:Buffer};

export function archiveRelativePath(raw:string):string {
  if(!raw||raw.length>1000||/[\u0000-\u001f]/.test(raw)||raw.includes('\\')||raw.startsWith('/')||/^[a-zA-Z]:/.test(raw))throw new StoreError('Invalid archive path');
  const parts=raw.split('/');if(parts.some(p=>!p||p==='.'||p==='..'))throw new StoreError('Archive paths must be relative and cannot traverse directories');
  return parts.join('/');
}

// A standalone owner upload is itself durable. These additional owners
// must survive deletion of an import that reused the same archive ID.
const archiveOwners=`
  SELECT content_text id,metadata_json->>'hash' hash,metadata_json->>'fileId' file_id,true checked
    FROM file_control_state WHERE kind='capture_file'
  UNION ALL
  SELECT f->>'id',f->>'hash',f->>'id',true FROM
    (SELECT value FROM runtime_state WHERE starts_with(key,'import_job:')) jobs,
    LATERAL jsonb_array_elements(jobs.value::jsonb->'files') f
  UNION ALL
  SELECT CASE kind WHEN 'recording_media' THEN content_text ELSE metadata_json->>'file_id' END,NULL,NULL,false
    FROM connector_sync_state WHERE kind IN ('recording_media','recording_export')`;

// Only a validated archive can supply a digest to a reader, deduplication
// callback or portable export. The relational columns bind the JSON receipt.
const consistentArchive=`f.metadata_json->>'id'=f.id AND f.metadata_json->>'hash'=f.asset_hash
  AND EXISTS(SELECT FROM assets a WHERE a.hash=f.asset_hash AND f.metadata_json->'sizeBytes'=to_jsonb(a.bytes))`;

export async function verifyArchivedOriginals(db:PgExecutor){
  if(await db.get(`SELECT FROM items f WHERE f.kind='archived_file' AND (${consistentArchive}) IS NOT TRUE
    UNION ALL
    SELECT FROM (${archiveOwners}) r LEFT JOIN items f ON f.kind='archived_file' AND f.id=r.id
      WHERE f.id IS NULL OR f.deleted_at IS NOT NULL OR f.privacy_excluded
        OR (r.checked AND (r.file_id IS DISTINCT FROM f.id OR r.hash IS DISTINCT FROM f.asset_hash))
    LIMIT 1`))throw new StoreError('Missing or inconsistent archived original',409);
}

type ArchiveRow={file:ArchivedFile;valid:boolean};
function checkedArchive(row:ArchiveRow){
  if(!row.valid)throw new StoreError('Inconsistent archived original',409);
  return row.file;
}

export async function listArchivedFilesForCapture(store:Store,captureId:string){
  const rows=await store.db.all<ArchiveRow>(`SELECT f.metadata_json AS file,(${consistentArchive}) AS valid FROM items f
    JOIN file_control_state a ON a.content_text=f.id AND a.kind='capture_file'
    JOIN items i ON i.id=a.item_id WHERE f.kind='archived_file' AND f.deleted_at IS NULL AND NOT f.privacy_excluded
    AND i.id=$1 AND ${historicalCaptureSql(store.db)} ORDER BY f.id`,[captureId]);
  return rows.map(checkedArchive);
}

/** Archived binary files backed by unified `items` (kind='archived_file') + `file_control_state` (kind='capture_file') + `assets`. */
export class ArchivedFileStore {
  readonly directory:string;
  constructor(public store:Store){
    this.directory=join(store.directory,'files');
    privateDirectory(this.directory);
  }
  async put(input:{name:string;mimeType?:string;bytes:Buffer;relativePath?:string},register?:(file:ArchivedFile)=>Promise<void>):Promise<ArchivedFile> {
    return this.putParts(input,[input.bytes],input.bytes.length,undefined,register);
  }
  async putRecordingMedia(input:{name:string;mimeType:string;bytes:Buffer},authorize:()=>void,owner?:{register:(file:ArchivedFile)=>Promise<void>;grant:ExecutionGrant}):Promise<ArchivedFile> {
    if(!/^(audio|video)\/[a-z0-9.+-]+$/.test(input.mimeType)||!input.bytes.length||input.bytes.length>FILE_MAX_BYTES)throw new StoreError('Invalid recording media',413);
    await authorize();const relativePath=archiveRelativePath(input.name),asset=await this.store.assets.putParts([input.bytes],input.bytes.length,undefined,authorize);
    return this.savePrepared({relativePath,name:basename(relativePath),mimeType:input.mimeType},input.bytes.length,asset,authorize,owner?.register,owner);
  }
  async putParts(input:{name:string;mimeType?:string;relativePath?:string},parts:Iterable<Buffer>|AsyncIterable<Buffer>,sizeBytes:number,authorize?:()=>void,register?:(file:ArchivedFile)=>Promise<void>,options?:{grant?:ExecutionGrant;signal?:AbortSignal}):Promise<ArchivedFile> {
    const relativePath=archiveRelativePath(input.relativePath??input.name),name=basename(relativePath),mimeType=input.mimeType?.trim()||'application/octet-stream';
    if(mimeType.length>200||/[\r\n\u0000]/.test(mimeType))throw new StoreError('Invalid file MIME type');
    const asset=await this.store.assets.putParts(parts,sizeBytes,undefined,authorize);
    return this.savePrepared({relativePath,name,mimeType},sizeBytes,asset,authorize,register,options);
  }
  async putUpload(input:{name:string;mimeType?:string},directory:string,parts:Iterable<{part:number;hash:string;bytes:number}>,sizeBytes:number,signal?:AbortSignal,validate?:()=>void):Promise<ArchivedFile>{
    const relativePath=archiveRelativePath(input.name),name=basename(relativePath),mimeType=input.mimeType?.trim()||'application/octet-stream';
    if(mimeType.length>200||/[\r\n\u0000]/.test(mimeType))throw new StoreError('Invalid file MIME type');
    const asset=await this.store.assets.putUpload(directory,parts,sizeBytes,undefined,signal);
    return this.savePrepared({relativePath,name,mimeType},sizeBytes,asset,async()=>{signal?.throwIfAborted();await validate?.();},undefined,{signal});
  }
  private async insert(tx:PgTransaction,file:ArchivedFile){
    await tx.run(`INSERT INTO items(id,kind,modality,title,asset_hash,mime,occurred_at,metadata_json,index_status,created_at,updated_at)
      VALUES($1,'archived_file','blob',$2,$3,$4,$5,$6,'text_ready',$5,$5)`,
      [file.id,file.name,file.hash,file.mimeType,file.createdAt,file]);
  }
  private async savePrepared({relativePath,name,mimeType}:{relativePath:string;name:string;mimeType:string},sizeBytes:number,
    asset:Asset & {release:()=>Promise<void>},authorize?:()=>unknown,register?:(file:ArchivedFile)=>Promise<void>,options?:{grant?:ExecutionGrant;signal?:AbortSignal}){
    const {signal,grant}=options??{},hash=asset.hash;
    let saved=false;
    try{
      // Stage bytes before locking the job. The receipt and archive row are one publication.
      const publish=()=>this.store.db.transaction(async tx=>{
        if(signal)tx.assertAtCommit(()=>signal.throwIfAborted());
        await lockEvidence(tx,[hash]);
        await authorize?.();
        const duplicate=await tx.get<ArchiveRow>(`SELECT f.metadata_json AS file,(${consistentArchive}) AS valid FROM items f
          WHERE kind='archived_file' AND asset_hash=$1 AND metadata_json->>'relativePath'=$2 AND mime=$3
            AND deleted_at IS NULL AND NOT privacy_excluded FOR SHARE`,[hash,relativePath,mimeType]);
        const value=duplicate?checkedArchive(duplicate):{id:randomUUID(),hash,name,relativePath,mimeType,sizeBytes,createdAt:new Date().toISOString()};
        if(!duplicate)await this.insert(tx,value);
        await register?.(value);
        await authorize?.();
        return value;
      },register?{maxRetries:0}:undefined);
      const file=await (grant?grant.commit(publish):publish());
      saved=true;
      return file;
    }finally{
      await asset.release();
      if(!saved&&!this.store.db.inTransaction)await this.store.assets.sweep(Date.now(),hash);
    }
  }
  private async lookup(id:string,lock:boolean){
    const row=await this.store.db.get<ArchiveRow>(`SELECT f.metadata_json AS file,(${consistentArchive}) AS valid
      FROM items f WHERE f.id=$1 AND f.kind='archived_file' AND f.deleted_at IS NULL AND NOT f.privacy_excluded
      ${lock?'FOR SHARE':''}`,[id]);
    if(!row)throw new StoreError('Archived file not found',404);
    return checkedArchive(row);
  }
  get(id:string){return this.lookup(id,false);}
  // Acquire the same row lock as archive dedup before publishing a new owner.
  registerExisting(id:string,register:(file:ArchivedFile)=>Promise<void>){
    return this.store.db.transaction(async()=>register(await this.lookup(id,true)),{maxRetries:0});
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
        const file=await this.lookup(id,true);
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
  /** Read links and current authorization together. A lost link must not turn a
   * revoked attachment into an apparently independent file during export. */
  private async portableSnapshot(){
    await verifyArchivedOriginals(this.store.db);
    const result=await this.store.db.get<{
      images:boolean;versions:boolean;pipelines:boolean;denied:boolean;
      files:{file:ArchivedFile;version:string}[];links:[string,string,string][];
    }>(`WITH links AS (
        SELECT a.item_id,a.content_text,a.xmin::text AS version
        FROM file_control_state a WHERE a.kind='capture_file'
      ) SELECT
      EXISTS(SELECT FROM item_outputs WHERE kind='image_product') AS images,
      EXISTS(SELECT FROM file_control_state WHERE kind='file_version') AS versions,
      EXISTS(SELECT FROM connector_sync_state WHERE kind='source_pipeline_binding') AS pipelines,
      EXISTS(SELECT FROM links a WHERE NOT EXISTS(
        SELECT FROM items i WHERE i.id=a.item_id AND ${historicalCaptureSql(this.store.db)}
      )) AS denied,
      coalesce((SELECT jsonb_agg(jsonb_build_array(item_id,content_text,version) ORDER BY item_id,content_text)
        FROM links),'[]') AS links,
      coalesce((SELECT jsonb_agg(jsonb_build_object('file',metadata_json,'version',xmin::text) ORDER BY id)
        FROM items WHERE kind='archived_file' AND deleted_at IS NULL AND NOT privacy_excluded AND asset_hash IS NOT NULL),'[]') AS files`);
    if(!result||result.denied)throw new StoreError('Attachment evidence is unavailable',409);
    if(result.images)throw new StoreError(moteText('图片处理成果用 npm run backup 完整备份。JSON 导出不包含图片理解版本。'),409);
    if(result.versions)throw new StoreError(moteText('文件归档用 npm run backup 完整备份。JSON 导出不包含文件原件和转写。'),409);
    if(result.pipelines)throw new StoreError('Source archives require a complete backup',409);
    if(result.files.length>10000||result.files.reduce((sum,{file})=>sum+file.sizeBytes,0)>PORTABLE_FILE_BYTES)
      throw new StoreError('Attachments exceed the portable archive limit',413);
    const ids=new Set(result.files.map(({file})=>file.id));
    if(result.links.some(([,id])=>!ids.has(id)))throw new StoreError('Attachment bytes are unavailable',409);
    return result;
  }
  async exportPortable(){
    const snapshot=await this.portableSnapshot();
    const files=[];
    for(const {file} of snapshot.files){
      const parts:Buffer[]=[];
      for await(const part of this.bytes(file.id))parts.push(part);
      files.push({...file,dataBase64:Buffer.concat(parts).toString('base64')});
    }
    if(JSON.stringify(snapshot)!==JSON.stringify(await this.portableSnapshot()))throw new StoreError('Attachments changed during export',409);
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
      const bytes=Buffer.from(dataBase64,'base64');total+=bytes.length;if(total>PORTABLE_FILE_BYTES)throw new StoreError('Portable files exceed 512 MiB',413);
      if(bytes.length!==file.sizeBytes||sha256(bytes)!==file.hash)throw new StoreError('Portable file checksum or size mismatch');
      return {file,bytes};
    });
  }
  async restorePortable(prepared:PreparedPortableFile[]){
    await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,prepared.flatMap(({file})=>[file.id,file.hash]));
      for(const {file,bytes} of prepared){
        const prior=await tx.get<{matches:boolean}>(`SELECT kind='archived_file' AND metadata_json=$2::jsonb AND deleted_at IS NULL AND NOT privacy_excluded AND (${consistentArchive}) AS matches FROM items f WHERE id=$1 FOR SHARE`,[file.id,file]);
        if(prior&&!prior.matches)throw new StoreError('Portable file ID already has different metadata',409);
        if(prior)continue;
        const asset=await this.store.assets.putParts([bytes],file.sizeBytes,file.hash);
        // Both the pin and insert belong to this transaction. A rollback releases the pin.
        await this.insert(tx,file);
        await asset.release();
      }
    });
  }
  sweepOrphans(){return this.store.assets.sweep();}
  async removeUnreferenced(fileIds:string[],retained?:ReadonlySet<string>){
    return this.store.db.transaction(async tx=>{
      const ids=fileIds.filter(id=>!retained?.has(id));
      await tx.query("SELECT id FROM items WHERE kind='archived_file' AND id=ANY($1) ORDER BY id FOR UPDATE",[ids]);
      const removed=await tx.all<{hash:string}>(`DELETE FROM items i WHERE kind='archived_file' AND id=ANY($1)
        AND NOT EXISTS(SELECT FROM (${archiveOwners}) r WHERE r.id=i.id)
        RETURNING asset_hash AS hash`,[ids]);
      const bytes=(await tx.get<{n:number}>(`SELECT coalesce(sum(bytes),0)::bigint n FROM assets a WHERE hash=ANY($1)
        AND hash NOT IN (${durableAssetHashes})`,
        [removed.map(r=>r.hash)]))!.n;
      this.store.assets.scheduleSweep();
      return {files:removed.length,bytes};
    });
  }
}
