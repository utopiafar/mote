import type {PgDatabase,PgExecutor,PgTransaction} from './pg-database.js';
import {lockEvidence} from './pg-evidence.js';
import {StoreError} from './store-error.js';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,renameSync,rmSync,readdirSync,statSync,openSync,closeSync,fsyncSync,unlinkSync} from 'node:fs';
import {open,opendir,rm} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {FILE_PART_BYTES,FILE_MAX_BYTES} from '@mote/shared';
import {contentFileExists,privateDirectory,privateFile,readContentFile,readContentFileAsync,statPrivateFileAsync,writeContentFile,writeContentFileAsync} from './private-storage.js';
import {prepareAsset} from './asset-work.js';
import {readAssetParts,writeAssetPart,assetPartLine,type AssetPart} from './asset-part-metadata.js';
import {purgeThumbnailCache} from './thumbnail-cache-purge.js';

export type Asset={hash:string;bytes:number;parts:number;format:'chunks';mime?:string;metadata_json?:string};
const hashOf=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const syncDirectory=(path:string)=>{const fd=openSync(path,'r');try{fsyncSync(fd);}finally{closeSync(fd);}};
export const ASSET_BUFFER_MAX_BYTES=512*1024*1024;
// A small object is exactly one canonical part (or no parts for an empty file).
export const SMALL_BLOB_FAST_PATH_BYTES=FILE_PART_BYTES;
const SYNC_UPLOAD_GRACE_MS=20*60_000;
export class UnsupportedAssetFormat extends StoreError {
 constructor(){super('Invalid asset metadata',500);}
}
export function validateChunkMetadata(row:Pick<Asset,'hash'|'bytes'|'parts'>&{format:string}){
  if(row.format!=='chunks')throw new UnsupportedAssetFormat();
  if(!/^[a-f0-9]{64}$/.test(row.hash))throw new StoreError('Invalid asset metadata',500);
  if(!Number.isSafeInteger(row.bytes)||Number(row.bytes)<0||Number(row.bytes)>FILE_MAX_BYTES||!Number.isSafeInteger(row.parts)||Number(row.parts)!==Math.ceil(Number(row.bytes)/FILE_PART_BYTES))throw new StoreError('Invalid asset metadata',500);
}
// Physical retention shared by garbage collection and the offline snapshot.
// A standalone owner upload is itself durable. These additional owners
// must survive deletion of an import that reused the same archive ID.
export const archiveOwners=`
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
export const consistentArchive=`f.metadata_json->>'id'=f.id AND f.metadata_json->>'hash'=f.asset_hash
  AND EXISTS(SELECT FROM assets a WHERE a.hash=f.asset_hash AND f.metadata_json->'sizeBytes'=to_jsonb(a.bytes))`;

export async function verifyArchivedOriginals(db:PgExecutor){
  if(await db.get(`SELECT FROM items f WHERE f.kind='archived_file' AND (${consistentArchive}) IS NOT TRUE
    UNION ALL
    SELECT FROM (${archiveOwners}) r LEFT JOIN items f ON f.kind='archived_file' AND f.id=r.id
      WHERE f.id IS NULL OR f.deleted_at IS NOT NULL OR f.privacy_excluded
        OR (r.checked AND (r.file_id IS DISTINCT FROM f.id OR r.hash IS DISTINCT FROM f.asset_hash))
    LIMIT 1`))throw new StoreError('Missing or inconsistent archived original',409);
}

export async function verifyDurableOriginals(db:PgExecutor){
  await verifyArchivedOriginals(db);
  // Snapshot input can expire. An explicit release removes object_hash.
  // Every retained file version must agree with both durable readers.
  if(await db.get(`SELECT FROM files f FULL JOIN (
      SELECT item_id,nullif(content_text,'') digest,metadata_json meta FROM file_control_state WHERE kind='file_version'
    ) v ON v.item_id=f.id
    WHERE f.id IS NULL OR v.item_id IS NULL OR f.asset_hash IS DISTINCT FROM v.digest
      OR v.meta->>'object_hash' IS DISTINCT FROM v.digest OR f.manifest IS DISTINCT FROM v.meta->'manifest'
      OR (v.digest IS NOT NULL AND f.manifest->>'sha256' IS DISTINCT FROM v.digest)
      OR (v.digest IS NULL AND v.meta ? 'object_hash' AND f.manifest#>>'{item,layer}'='original'
        AND f.manifest#>>'{item,deleted}'='false' AND f.manifest ? 'sha256')
    LIMIT 1`))throw new StoreError('Missing or inconsistent file original',409);
}

// Upload pins belong to the live host only.
export const durableAssetHashes=`
     SELECT h FROM (
      SELECT asset_hash h FROM items UNION ALL SELECT asset_hash FROM files
      UNION ALL SELECT asset_hash FROM asset_references UNION ALL SELECT coalesce(metadata_json->>'objectHash','') FROM file_control_state WHERE kind='file_asset'
      UNION ALL SELECT nullif(content_text,'') FROM file_control_state WHERE kind='file_version'
      UNION ALL SELECT content_text FROM file_control_state WHERE kind='file_snapshot_input'
      UNION ALL SELECT content_text FROM item_outputs WHERE kind='file_snapshot_text'
      UNION ALL SELECT metadata_json->>'asset_hash' FROM material_state WHERE kind IN ('material_block','material_block_version')
     ) live WHERE h IS NOT NULL`;

const retainedAssets=`${durableAssetHashes} UNION ALL SELECT asset_hash FROM asset_pins`;

// Publication takes the same digest lock. Wait for prior writers and pins,
// skip active readers, then use a fresh statement snapshot for the last check.
export async function collectUnownedAssets(tx:PgTransaction,hashes:readonly (string|null)[]){
  const candidates=[...new Set(hashes.filter((h):h is string=>!!h))];
  if(!candidates.length)return [];
  await lockEvidence(tx,candidates);
  const locked=await tx.all<{hash:string}>(`SELECT hash FROM assets
    WHERE hash=ANY($1) AND format='chunks'
      AND pg_try_advisory_xact_lock(hashtextextended('asset:'||hash,9))
    ORDER BY hash FOR UPDATE`,[candidates]);
  if(!locked.length)return [];
  const removed=await tx.all<{hash:string}>(`DELETE FROM assets WHERE hash=ANY($1)
    AND hash NOT IN (${retainedAssets}) RETURNING hash`,[locked.map(row=>row.hash)]);
  // Some durable receipts store only an archive ID. If it no longer
  // resolves, we cannot prove which digest is free. Roll back the deletion.
  if(removed.length)await verifyDurableOriginals(tx);
  return removed.map(row=>row.hash);
}
export function assetPartChecksums(asset:Pick<Asset,'parts'|'metadata_json'>):readonly string[]|undefined{
  if(!asset.metadata_json)return;
  const checksums=JSON.parse(asset.metadata_json)?.partChecksums;
  if(checksums===undefined)return;
  if(!Array.isArray(checksums)||checksums.length!==asset.parts||checksums.some(value=>typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value)))
    throw new StoreError('Invalid asset part checksums',500);
  return checksums;
}

export class AssetStore {
 readonly directory:string;
 private uploads=new Map<string,Promise<unknown>>();
 constructor(private store:{directory:string;db:PgDatabase}){
  const root=join(store.directory,'files');privateDirectory(root);this.directory=join(root,'objects');privateDirectory(this.directory);
 }
 private directories(){privateDirectory(this.store.directory);privateDirectory(join(this.store.directory,'files'));privateDirectory(this.directory);}
 async get(hash:string):Promise<Asset>{
  if(!/^[a-f0-9]{64}$/.test(hash))throw new StoreError('Invalid asset hash');
  const row=await this.store.db.get<Asset>('SELECT hash,bytes,parts,format,mime,metadata_json::text FROM assets WHERE hash=$1',[hash]);
  if(!row)throw new StoreError('Asset unavailable',404);
  validateChunkMetadata(row);
  return row;
 }
 async retained(hash:string){
  const asset=await this.get(hash);
  for(let part=0;part<asset.parts;part++)if(!contentFileExists(join(this.directory,hash,String(part))))return false;
  return true;
 }
 async hold(hash:string){
  const id='apin:'+randomUUID();
  const pin=await this.store.db.run(`INSERT INTO asset_pins(id,asset_hash,expires_at)
    SELECT $1,hash,now()+interval '1 day' FROM assets WHERE hash=$2 FOR KEY SHARE`,[id,hash]);
  if(!pin.changes)throw new StoreError('Asset unavailable',404);
  return async()=>{await this.store.db.run('DELETE FROM asset_pins WHERE id=$1',[id]);};
 }
 async protectSyncUpload(hash:string){
  await this.store.db.run(`INSERT INTO asset_pins(id,asset_hash,expires_at) VALUES($1,$2,$3)
    ON CONFLICT(id) DO UPDATE SET expires_at=excluded.expires_at`,['sync-upload:'+hash,hash,new Date(Date.now()+SYNC_UPLOAD_GRACE_MS)]);
 }
 put(bytes:Buffer){return this.putParts([bytes],bytes.length);}
 /** Verify the caller's original once. The returned handle owns a GC pin
  * until its caller commits a reference or hands off to a sync lease. */
 putSmall(bytes:Buffer,expectedHash?:string,mime='application/octet-stream',signal?:AbortSignal){
  return this.prepareSmall(bytes,expectedHash,mime).install(signal);
 }
 /** Inline captures own the decoded buffer. Delay installation until after
  * validation and deduplication without ever accepting an unchecked hash. */
 prepareSmall(bytes:Buffer,expectedHash?:string,mime='application/octet-stream'){
  if(bytes.length>SMALL_BLOB_FAST_PATH_BYTES)throw new StoreError('Asset exceeds one part',413);
  // Keep a private snapshot across async fsyncs: the caller may reuse its buffer.
  const original=Buffer.from(bytes),hash=hashOf(original);
  if(expectedHash!==undefined&&hash!==expectedHash)throw new StoreError('Blob checksum does not match the URL digest',400);
  return {hash,install:(signal?:AbortSignal)=>this.serialize(hash,()=>this.installSmall(hash,original,mime,signal))};
 }
 private async installSmall(hash:string,bytes:Buffer,mime:string,signal?:AbortSignal){
  signal?.throwIfAborted();
  const db=this.store.db;
  try{return await db.transaction(async tx=>{
   await lockEvidence(tx,[hash]);
   const size=bytes.length,parts=size?1:0;
   const old=await db.get<Asset>('SELECT hash,bytes,parts,format,mime,metadata_json::text FROM assets WHERE hash=$1',[hash]);
   const directory=join(this.directory,hash),path=join(directory,'0');
   if(old){
    validateChunkMetadata(old);
    if(old.bytes!==size||old.parts!==parts)throw new StoreError('Asset metadata conflict',409);
    const checksums=assetPartChecksums(old);
    if(!Array.isArray(checksums)||checksums.length!==parts||parts&&checksums[0]!==hash)throw new StoreError('Asset checksum mismatch',500);
   }
   if(parts&&contentFileExists(path)){
    // Equality with the verified input also verifies the on-disk digest.
    if(statSync(path+'.plain').size!==size||!readContentFile(path).equals(bytes))throw new StoreError('Asset checksum mismatch',500);
   }else if(old&&parts)throw new StoreError('Asset content unavailable',500);
   else if(!old){
    privateDirectory(directory);
    // Private temp file, fsync, atomic rename and parent fsync. Also
    // persist the new hash directory entry before publishing the asset.
    if(parts)await writeContentFileAsync(path,bytes);
    const root=await open(this.directory,'r');
    try{await root.sync();}finally{await root.close();}
   }
   signal?.throwIfAborted();
   if(!old)await db.run(`INSERT INTO assets(hash,bytes,parts,format,mime,metadata_json)
     VALUES($1,$2,$3,'chunks',$4,$5)`,[hash,size,parts,mime,{partChecksums:parts?[hash]:[]}]);
   return {hash,bytes:size,duplicate:Boolean(old),release:await this.hold(hash)};
  });}catch(error){
   if(['ENOSPC','EDQUOT'].includes((error as NodeJS.ErrnoException).code??''))throw new StoreError('Asset storage is full',507,{cause:error});
   throw error;
  }
 }
 /** Serialize by digest across both admission paths, including concurrent PUTs. */
 private async serialize<T>(key:string,work:()=>Promise<T>):Promise<T>{
  const prior=this.uploads.get(key)??Promise.resolve(),next=prior.catch(()=>{}).then(work);
  this.uploads.set(key,next);
  try{return await next;}finally{if(this.uploads.get(key)===next)this.uploads.delete(key);}
 }
 async putUpload(directory:string,parts:Iterable<AssetPart>,expectedBytes:number,expectedHash:string|undefined,signal?:AbortSignal,options?:{preserveExisting:boolean}):Promise<Asset & {release:()=>Promise<void>}>{
  return this.serialize(expectedHash??directory,()=>this.prepareUpload(directory,parts,expectedBytes,expectedHash,signal,options?.preserveExisting));
 }
 private async prepareUpload(directory:string,parts:Iterable<AssetPart>,expectedBytes:number,expectedHash:string|undefined,signal?:AbortSignal,preserveExisting=false):Promise<Asset & {release:()=>Promise<void>}>{
  if(!Number.isSafeInteger(expectedBytes)||expectedBytes<0||expectedBytes>FILE_MAX_BYTES||expectedHash!==undefined&&!/^[a-f0-9]{64}$/.test(expectedHash))throw new StoreError('Invalid asset size or hash',413);
  this.directories();signal?.throwIfAborted();
  const initialHash=expectedHash??'0'.repeat(64),staging=join(this.directory,initialHash+'.'+randomUUID()+'.tmp');
  const owner=await this.store.db.holdReadLock('staging:'+basename(staging));
  try{
   privateDirectory(staging);
   const input=openSync(join(staging,'input-parts'),'wx',0o600);let count=0;
   try{for(const part of parts){signal?.throwIfAborted();if(part.part!==count||!Number.isSafeInteger(part.part)||!Number.isSafeInteger(part.bytes)||part.bytes!==Math.min(FILE_PART_BYTES,expectedBytes-count*FILE_PART_BYTES)||!/^[a-f0-9]{64}$/.test(part.hash))throw new StoreError('Invalid asset part',409);writeAssetPart(input,part);count++;}fsyncSync(input);}finally{closeSync(input);}
   if(count!==Math.ceil(expectedBytes/FILE_PART_BYTES))throw new StoreError('Invalid asset part count',409);
   const result=await prepareAsset({directory,staging,destinationRoot:this.directory,hash:expectedHash,bytes:expectedBytes,partBytes:FILE_PART_BYTES},signal);
   signal?.throwIfAborted();
   const actualHash=result.hash;if(!/^[a-f0-9]{64}$/.test(actualHash)||expectedHash&&actualHash!==expectedHash||result.parts!==count)throw new StoreError('Asset checksum mismatch',409);
   const db=this.store.db;
   return await db.transaction(async tx=>{
   await lockEvidence(tx,[actualHash]);
   const destination=join(this.directory,actualHash);
   if(existsSync(destination)){
    const current=statSync(destination),verified=result.destination;
    if(!verified||current.dev!==verified.dev||current.ino!==verified.ino||current.mtimeMs!==verified.mtimeMs)throw new StoreError('Asset changed during preparation; retry commit',503);
   }else if(result.destination)throw new StoreError('Asset changed during preparation; retry commit',503);
    let existing:Asset|undefined;
    const old=await db.get<Asset>('SELECT hash,bytes,parts,format FROM assets WHERE hash=$1',[actualHash]);
    if(old)validateChunkMetadata(old);
    if(old&&old.bytes!==expectedBytes)throw new StoreError('Asset size conflict',409);
    const partChecksums:string[]=[];
    const metadata=createHash('sha256');let verified=0;
    for(const part of readAssetParts(join(staging,'verified-parts'))){if(part.bytes!==Math.min(FILE_PART_BYTES,expectedBytes-part.part*FILE_PART_BYTES))throw new StoreError('Invalid prepared part',409);metadata.update(assetPartLine(part));partChecksums[part.part]=part.hash;verified++;}
    if(verified!==count||metadata.digest('hex')!==result.metadataHash)throw new StoreError('Prepared part metadata changed',409);
    // A collector has proved possession of these bytes, but cannot replace
    // an existing object's format, MIME type or private metadata.
    if(old&&preserveExisting)existing=await this.get(actualHash);
    else{
     const metaJson=JSON.stringify({partChecksums});
     await db.run(`INSERT INTO assets(hash,bytes,parts,format,mime,metadata_json)
      VALUES($1,$2,$3,'chunks','application/octet-stream',$4) ON CONFLICT(hash) DO UPDATE SET
      parts=excluded.parts,format='chunks',metadata_json=excluded.metadata_json`,[actualHash,expectedBytes,count,metaJson]);
    }
    owner.assertHeld();
    unlinkSync(join(staging,'input-parts'));unlinkSync(join(staging,'verified-parts'));
    if(!result.destination){renameSync(staging,destination);syncDirectory(this.directory);}
    const release=await this.hold(actualHash);
    return existing?{...existing,release}:{hash:actualHash,bytes:expectedBytes,parts:count,format:'chunks' as const,release};
   },{maxRetries:0});
  }finally{try{await rm(staging,{recursive:true,force:true});}finally{await owner.release();}}
 }
 async putParts(chunks:Iterable<Buffer>|AsyncIterable<Buffer>,expectedBytes:number,expectedHash?:string,authorize?:()=>void):Promise<Asset & {release:()=>Promise<void>}> {
  if(!Number.isSafeInteger(expectedBytes)||expectedBytes<0||expectedBytes>FILE_MAX_BYTES||expectedHash!==undefined&&!/^[a-f0-9]{64}$/.test(expectedHash))throw new StoreError('Invalid asset size or hash',413);
  await authorize?.();
  this.directories();
  const staging=join(this.directory,(expectedHash??'0'.repeat(64))+'.'+randomUUID()+'.tmp');
  const owner=await this.store.db.holdReadLock('staging:'+basename(staging));
  let metadataFd:number|undefined;
  try{
   privateDirectory(staging);
   const digest=createHash('sha256');let size=0,part=0,pending=Buffer.alloc(0);const metadataPath=join(staging,'verified-parts');metadataFd=openSync(metadataPath,'wx',0o600);
   const singlePart=expectedBytes>0&&expectedBytes<=FILE_PART_BYTES;
   const write=(bytes:Buffer)=>{if(!singlePart)writeAssetPart(metadataFd!,{part,hash:hashOf(bytes),bytes:bytes.length});writeContentFile(join(staging,String(part++)),bytes);};
   for await(const chunk of chunks){
    if(!Buffer.isBuffer(chunk)||size+chunk.length>expectedBytes)throw new StoreError('Asset exceeds declared size',409);
    size+=chunk.length;digest.update(chunk);let offset=0;
    if(pending.length){const take=Math.min(FILE_PART_BYTES-pending.length,chunk.length);pending=Buffer.concat([pending,chunk.subarray(0,take)]);offset=take;if(pending.length===FILE_PART_BYTES){write(pending);pending=Buffer.alloc(0);}}
    while(chunk.length-offset>=FILE_PART_BYTES){write(chunk.subarray(offset,offset+FILE_PART_BYTES));offset+=FILE_PART_BYTES;}
    if(offset<chunk.length)pending=Buffer.from(chunk.subarray(offset));
   }
   if(pending.length)write(pending);const hash=digest.digest('hex');
   if(size!==expectedBytes||expectedHash&&hash!==expectedHash)throw new StoreError('Asset checksum mismatch',409);
   if(singlePart)writeAssetPart(metadataFd!,{part:0,hash,bytes:size});fsyncSync(metadataFd!);closeSync(metadataFd!);metadataFd=undefined;
   const db=this.store.db;
   return await db.transaction(async tx=>{
    await lockEvidence(tx,[hash]);
    await authorize?.();
    const destination=join(this.directory,hash),old=await db.get<Asset>('SELECT hash,bytes,parts,format FROM assets WHERE hash=$1',[hash]);
    if(old)validateChunkMetadata(old);
    if(old&&old.bytes!==size)throw new StoreError('Asset size conflict',409);
    const partChecksums:string[]=[];
    for(const value of readAssetParts(metadataPath))partChecksums[value.part]=value.hash;
    const metaJson=JSON.stringify({partChecksums});
    if(existsSync(destination))this.verify({hash,bytes:size,parts:part,format:'chunks',metadata_json:metaJson});
    await authorize?.();
    await db.run(`INSERT INTO assets(hash,bytes,parts,format,mime,metadata_json)
      VALUES($1,$2,$3,'chunks','application/octet-stream',$4) ON CONFLICT(hash) DO UPDATE SET
      parts=excluded.parts,format='chunks',metadata_json=excluded.metadata_json`,[hash,size,part,metaJson]);
    // The write can outlive its grant. Roll back before installing bytes or acquiring a pin.
    await authorize?.();
    owner.assertHeld();
    unlinkSync(metadataPath);
    if(!existsSync(destination)){syncDirectory(staging);renameSync(staging,destination);syncDirectory(this.directory);}
    const release=await this.hold(hash);
    await authorize?.();
    return {hash,bytes:size,parts:part,format:'chunks' as const,release};
   },{maxRetries:0});
  }finally{
   try{if(metadataFd!==undefined)closeSync(metadataFd);rmSync(staging,{recursive:true,force:true});}
   finally{await owner.release();}
  }
 }
 private part(asset:Asset,index:number,partChecksums?:readonly string[]){
  const parent=join(this.directory,asset.hash);
  const path=join(parent,String(index)),plain=path+'.plain';
  if(existsSync(plain)){privateFile(plain);if(statSync(plain).size>FILE_PART_BYTES)throw new StoreError('Asset part exceeds request resources',500);}
  const bytes=readContentFile(path);
  const expected=(partChecksums??assetPartChecksums(asset))?.[index];
  if(expected&&hashOf(bytes)!==expected)throw new StoreError('Asset checksum mismatch',500);
  return bytes;
 }
 private async partAsync(asset:Asset,index:number,partChecksums?:readonly string[]){
  const parent=join(this.directory,asset.hash);
  const path=join(parent,String(index)),plain=path+'.plain';
  const info=await statPrivateFileAsync(plain);
  if(info&&info.size>FILE_PART_BYTES)throw new StoreError('Asset part exceeds request resources',500);
  const bytes=await readContentFileAsync(path);
  const expected=(partChecksums??assetPartChecksums(asset))?.[index];
  if(expected&&hashOf(bytes)!==expected)throw new StoreError('Asset checksum mismatch',500);
  return bytes;
 }
 verify(asset:Asset){const digest=createHash('sha256');let total=0;for(const bytes of this.parts(asset)){total+=bytes.length;digest.update(bytes);}if(total!==asset.bytes||digest.digest('hex')!==asset.hash)throw new StoreError('Asset checksum mismatch',500);}
 private *parts(asset:Asset){const checksums=assetPartChecksums(asset);for(let index=0;index<asset.parts;index++){const bytes=this.part(asset,index,checksums);if(bytes.length!==Math.min(FILE_PART_BYTES,asset.bytes-index*FILE_PART_BYTES))throw new StoreError('Asset part size mismatch',500);yield bytes;}}
 bytes(hash:string,start=0,end?:number){return this.bytesAsync(hash,start,end);}
 async *bytesAsync(hash:string,start=0,end?:number):AsyncGenerator<Buffer>{
  const pin=await this.store.db.holdReadLock('asset:'+hash);
  try{
   const asset=await this.get(hash);end??=asset.bytes-1;
   if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end>=asset.bytes||start>end){if(asset.bytes===0&&start===0)return;throw new StoreError('Invalid asset range',416);}
   const checksums=assetPartChecksums(asset);
   for(let part=Math.floor(start/FILE_PART_BYTES);part<=Math.floor(end/FILE_PART_BYTES);part++){
    const bytes=await this.partAsync(asset,part,checksums);
    pin.assertHeld();
    yield bytes.subarray(Math.max(0,start-part*FILE_PART_BYTES),Math.min(bytes.length,end-part*FILE_PART_BYTES+1));
   }
  }finally{await pin.release();}
 }
 async read(hash:string){
  const asset=await this.get(hash);
  if(asset.bytes>ASSET_BUFFER_MAX_BYTES)throw new StoreError('Asset exceeds the in-memory read budget; use the original stream',413);
  if(asset.parts===1){
   const checksum=assetPartChecksums(asset)?.[0];
   if(checksum!==undefined&&checksum!==hash)throw new StoreError('Asset checksum mismatch',500);
   const bytes=this.part(asset,0,[hash]);
   if(bytes.length!==asset.bytes)throw new StoreError('Asset part size mismatch',500);
   return bytes;
  }
  const chunks:Buffer[]=[];
  for await(const chunk of this.bytesAsync(hash))chunks.push(chunk);
  const bytes=Buffer.concat(chunks);
  if(hashOf(bytes)!==hash)throw new StoreError('Asset checksum mismatch',500);
  return bytes;
 }
 // A failed transaction can leave installed bytes behind. Recheck under
 // the same lock as publication, including when another pool retried first.
 async discardUnregistered(hashes:Iterable<string>){
  const candidates=[...new Set(hashes)].filter(hash=>/^[a-f0-9]{64}$/.test(hash));
  for(let i=0;i<candidates.length;i+=64){
   const page=candidates.slice(i,i+64);
   await this.store.db.transaction(async tx=>{
    await lockEvidence(tx,page);
    const locked=await tx.all<{hash:string}>(`SELECT hash FROM unnest($1::text[]) w(hash)
      WHERE pg_try_advisory_xact_lock(hashtextextended('asset:'||hash,9))`,[page]);
    if(!locked.length)return;
    const stale=await tx.all<{hash:string}>(`SELECT hash FROM unnest($1::text[]) w(hash)
      WHERE NOT EXISTS(SELECT FROM assets a WHERE a.hash=w.hash) AND hash NOT IN (${retainedAssets})`,[locked.map(row=>row.hash)]);
    if(!stale.length)return;
    await verifyDurableOriginals(tx);
    for(const {hash} of stale)await rm(join(this.directory,hash),{recursive:true,force:true});
   });
  }
 }
 private readonly scheduled=new Map<string,boolean>();
 scheduleSweep(){
  const db=this.store.db;
  if(db.cached(this.scheduled,'sweep'))return;
  db.stage(this.scheduled,'sweep',true);
  db.afterCommit(async()=>{await this.sweep();});
 }
 private async discardStaging(name:string,now:number){
  if(!/^[a-f0-9]{64}\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/.test(name))return;
  const path=join(this.directory,name);
  const expired=()=>{
   const entry=lstatSync(path,{throwIfNoEntry:false});
   return entry?.isDirectory()&&entry.mtimeMs<now-24*60*60*1000;
  };
  if(!expired())return;
  await this.store.db.transaction(async tx=>{
   if(await tx.get('SELECT 1 WHERE pg_try_advisory_xact_lock(hashtextextended($1,9))',['staging:'+name])&&expired())
    await rm(path,{recursive:true,force:true});
  });
 }
 async hasSweepCandidates(){
  if(await this.store.db.get('SELECT 1 FROM assets LIMIT 1'))return true;
  if(existsSync(join(this.store.directory,'cache','thumbnails')))return true;
  const entries=await opendir(this.directory);
  try{return await entries.read()!==null;}finally{await entries.close();}
 }
 async sweep(now=Date.now(),only?:string){
  const db=this.store.db;
  return db.transaction(async tx=>{
   if(!only)await tx.run('DELETE FROM asset_pins WHERE expires_at<=$1',[new Date(now)]);
   const candidates=only?[only]:(await tx.all<{hash:string}>(`SELECT hash FROM assets
     WHERE hash NOT IN (${retainedAssets})`)).map(row=>row.hash);
   const removed=await collectUnownedAssets(tx,candidates);
   // A rollback must leave bytes intact. Serialize the final check and unlink
   // with reinstallation by another pool or process.
   tx.afterCommit(async()=>{
    if(only)return this.discardUnregistered([only]);
    const live=new Set((await db.all<{hash:string}>('SELECT hash FROM assets')).map(row=>row.hash));
    const unknown=readdirSync(this.directory).filter(name=>!live.has(name));
    await this.discardUnregistered(unknown);
    for(const name of unknown)await this.discardStaging(name,now);
    const thumbnails=join(this.store.directory,'cache','thumbnails');
    purgeThumbnailCache(thumbnails,'a',live);
    // A file and a captured image can share bytes. Retained file assets
    // must not keep an erased capture's thumbnail in either cache.
    const blobs=await db.all<{hash:string}>(`SELECT DISTINCT asset_hash AS hash FROM items
      WHERE asset_hash IS NOT NULL AND fingerprint IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded`);
    purgeThumbnailCache(thumbnails,'b',new Set(blobs.map(row=>row.hash)));
   });
   return removed.length;
  });
 }
}
