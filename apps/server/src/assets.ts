import {installSchemaPlan} from './schema-installation.js';
import {unifiedStorageSchemaInstallation} from './unified-storage.js';
import {assetSchemaInstallation} from './asset-evidence-schema.js';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,renameSync,rmSync,readdirSync,statSync,openSync,closeSync,fsyncSync,unlinkSync} from 'node:fs';
import {open,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {FILE_PART_BYTES,FILE_MAX_BYTES} from '@mote/shared';
import {LEGACY_ENCRYPTION_ERROR,contentFileExists,privateDirectory,privateFile,readContentFile,readContentFileAsync,statPrivateFileAsync,writeContentFile,writeContentFileAsync} from './private-storage.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {commitOriginals} from './sqlite-database.js';
import {prepareAsset} from './asset-work.js';
import {readAssetParts,writeAssetPart,assetPartLine,type AssetPart} from './asset-part-metadata.js';
import {purgeThumbnailCache} from './thumbnail-cache-purge.js';

export type Asset={hash:string;bytes:number;parts:number;format:'chunks'|'blob';mime?:string;metadata_json?:string};
const hashOf=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const syncDirectory=(path:string)=>{const fd=openSync(path,'r');try{fsyncSync(fd);}finally{closeSync(fd);}};
export const ASSET_BUFFER_MAX_BYTES=512*1024*1024;
// A small object is exactly one canonical part (or no parts for an empty file).
export const SMALL_BLOB_FAST_PATH_BYTES=FILE_PART_BYTES;
const SYNC_UPLOAD_GRACE_MS=20*60_000;
/** Process-local read-pin refcounts keyed by resolved vault directory and asset hash.
 * Protects in-flight read generators/streams from concurrent sweeps (including peer
 * Store instances on the same vault) without issuing SQLite INSERT/DELETE writes or
 * incrementing total_changes() on every read. */
const activeReadPins=new Map<string,Map<string,number>>();

/** Single unified content-addressed binary store backed by the unified `assets` table
 * and durable `file_control_state` GC pins (no asset_parts / asset_pins / asset_references shadow tables). */
export class AssetStore {
 readonly directory:string;
 private readonly pinScope:string;
 private uploads=new Map<string,Promise<unknown>>();
 constructor(private store:Store){
  this.pinScope=resolve(store.directory);
  const root=join(store.directory,'files');privateDirectory(root);this.directory=join(root,'objects');privateDirectory(this.directory);
  installSchemaPlan(store.db,[unifiedStorageSchemaInstallation,assetSchemaInstallation]);
 }
 /** Retained as no-op for caller compatibility (GC computes live references directly on sweep). */
 connect(){}
 private directories(){privateDirectory(this.store.directory);privateDirectory(join(this.store.directory,'files'));privateDirectory(this.directory);}
 get(hash:string):Asset{
  if(!/^[a-f0-9]{64}$/.test(hash))throw new StoreError('Invalid asset hash');
  const row=this.store.db.prepare('SELECT hash,bytes,parts,format,mime,metadata_json FROM assets WHERE hash=?').get(hash) as Asset|undefined;
  if(!row)throw new StoreError('Asset unavailable',404);
  if(row.format==='blob')return row;
  if(row.format!=='chunks'||!Number.isSafeInteger(row.bytes)||Number(row.bytes)<0||Number(row.bytes)>FILE_MAX_BYTES||!Number.isSafeInteger(row.parts)||Number(row.parts)!==Math.ceil(Number(row.bytes)/FILE_PART_BYTES))throw new StoreError('Invalid asset metadata',500);
  return row;
 }
 retained(hash:string){
  const asset=this.get(hash);
  if(asset.format==='blob')return contentFileExists(join(this.store.directory,'blobs',hash));
  if(asset.parts!==Math.ceil(asset.bytes/FILE_PART_BYTES))return false;
  for(let part=0;part<asset.parts;part++)if(!contentFileExists(join(this.directory,hash,String(part))))return false;
  return true;
 }
 hold(hash:string){
  const id='apin:'+randomUUID(),now=new Date().toISOString(),expires=String(Date.now()+86400000);
  this.store.db.prepare("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'asset_pin',?,'','{}',1,?,?)").run(id,hash,expires,now,now);
  return ()=>{try{if(this.store.db.isOpen)this.store.db.prepare("DELETE FROM file_control_state WHERE id=? AND kind='asset_pin'").run(id);}catch{}};
 }
 /** A PUT has no item owner yet. One renewable lease per digest survives
  * restart, peer sweeps and repeated uploads without touching object mtimes. */
 protectSyncUpload(hash:string){
  const now=new Date().toISOString();
  commitOriginals(this.store.db,()=>{
   this.store.db.prepare(`INSERT INTO file_control_state(id,item_id,kind,revision,created_at,updated_at)
     VALUES(?,?,'asset_pin',?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at`)
    .run('sync-upload:'+hash,hash,String(Date.now()+SYNC_UPLOAD_GRACE_MS),now,now);
  });
 }
 private holdRead(hash:string){
  let scoped=activeReadPins.get(this.pinScope);
  if(!scoped){scoped=new Map();activeReadPins.set(this.pinScope,scoped);}
  scoped.set(hash,(scoped.get(hash)??0)+1);
  let released=false;
  return ()=>{
   if(released)return;
   released=true;
   const current=activeReadPins.get(this.pinScope);
   if(!current)return;
   const next=(current.get(hash)??1)-1;
   if(next<=0)current.delete(hash);
   else current.set(hash,next);
   if(current.size===0)activeReadPins.delete(this.pinScope);
  };
 }
 private isPinned(hash:string,now=Date.now()):boolean{
  if((activeReadPins.get(this.pinScope)?.get(hash)??0)>0)return true;
  return Boolean(this.store.db.prepare("SELECT 1 FROM file_control_state WHERE kind='asset_pin' AND item_id=? AND CAST(revision AS INTEGER)>? LIMIT 1").get(hash,now));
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
  if(db.isTransaction)throw new StoreError('Asset preparation cannot run inside a transaction',409);
  const release=this.hold(hash);
  try{
   const size=bytes.length,parts=size?1:0;
   const old=db.prepare('SELECT hash,bytes,parts,format,mime,metadata_json FROM assets WHERE hash=?').get(hash) as Asset|undefined;
   const directory=join(this.directory,hash),path=old?.format==='blob'?join(this.store.directory,'blobs',hash):join(directory,'0');
   if(old){
    if(old.bytes!==size||old.parts!==parts||!['chunks','blob'].includes(old.format))throw new StoreError('Asset metadata conflict',409);
    if(old.format==='chunks'){
     const checksums=this.parsePartChecksums(old);
     if(!Array.isArray(checksums)||checksums.length!==parts||parts&&checksums[0]!==hash)throw new StoreError('Asset checksum mismatch',500);
    }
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
   if(!old)db.prepare(`INSERT INTO assets(hash,bytes,parts,format,mime,metadata_json,created_at)
     VALUES(?,?,?,'chunks',?,?,?) ON CONFLICT(hash) DO NOTHING`)
    .run(hash,size,parts,mime,JSON.stringify({partChecksums:parts?[hash]:[]}),new Date().toISOString());
   return {hash,bytes:size,duplicate:Boolean(old),release};
  }catch(error){
   release();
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
 async putUpload(directory:string,parts:Iterable<AssetPart>,expectedBytes:number,expectedHash:string|undefined,signal?:AbortSignal,options?:{preserveExisting:boolean}):Promise<Asset & {release:()=>void}>{
  return this.serialize(expectedHash??directory,()=>this.prepareUpload(directory,parts,expectedBytes,expectedHash,signal,options?.preserveExisting));
 }
 private async prepareUpload(directory:string,parts:Iterable<AssetPart>,expectedBytes:number,expectedHash:string|undefined,signal?:AbortSignal,preserveExisting=false):Promise<Asset & {release:()=>void}>{
  if(!Number.isSafeInteger(expectedBytes)||expectedBytes<0||expectedBytes>FILE_MAX_BYTES||expectedHash!==undefined&&!/^[a-f0-9]{64}$/.test(expectedHash))throw new StoreError('Invalid asset size or hash',413);
  if(this.store.db.isTransaction)throw new StoreError('Asset preparation cannot run inside a transaction',409);
  this.directories();signal?.throwIfAborted();
  const initialHash=expectedHash??'0'.repeat(64),staging=join(this.directory,initialHash+'.'+randomUUID()+'.tmp');let release=this.hold(initialHash);
  let retained=false;
  try{
   privateDirectory(staging);
   const input=openSync(join(staging,'input-parts'),'wx',0o600);let count=0;
   try{for(const part of parts){signal?.throwIfAborted();if(part.part!==count||!Number.isSafeInteger(part.part)||!Number.isSafeInteger(part.bytes)||part.bytes!==Math.min(FILE_PART_BYTES,expectedBytes-count*FILE_PART_BYTES)||!/^[a-f0-9]{64}$/.test(part.hash))throw new StoreError('Invalid asset part',409);writeAssetPart(input,part);count++;}fsyncSync(input);}finally{closeSync(input);}
   if(count!==Math.ceil(expectedBytes/FILE_PART_BYTES))throw new StoreError('Invalid asset part count',409);
   const result=await prepareAsset({directory,staging,destinationRoot:this.directory,hash:expectedHash,bytes:expectedBytes,partBytes:FILE_PART_BYTES},signal);
   signal?.throwIfAborted();
   const actualHash=result.hash;if(!/^[a-f0-9]{64}$/.test(actualHash)||expectedHash&&actualHash!==expectedHash||result.parts!==count)throw new StoreError('Asset checksum mismatch',409);
   if(actualHash!==initialHash){const releaseInitial=release;release=this.hold(actualHash);releaseInitial();}
   const destination=join(this.directory,actualHash);
   if(existsSync(destination)){
    const current=statSync(destination),verified=result.destination;
    if(!verified||current.dev!==verified.dev||current.ino!==verified.ino||current.mtimeMs!==verified.mtimeMs)throw new StoreError('Asset changed during preparation; retry commit',503);
   }else if(result.destination)throw new StoreError('Asset changed during preparation; retry commit',503);
   const db=this.store.db;db.exec('BEGIN IMMEDIATE');
   let existing:Asset|undefined;
   try{
    const old=db.prepare('SELECT bytes FROM assets WHERE hash=?').get(actualHash);
    if(old&&old.bytes!==expectedBytes)throw new StoreError('Asset size conflict',409);
    const partChecksums:string[]=[];
    const metadata=createHash('sha256');let verified=0;
    for(const part of readAssetParts(join(staging,'verified-parts'))){if(part.bytes!==Math.min(FILE_PART_BYTES,expectedBytes-part.part*FILE_PART_BYTES))throw new StoreError('Invalid prepared part',409);metadata.update(assetPartLine(part));partChecksums[part.part]=part.hash;verified++;}
    if(verified!==count||metadata.digest('hex')!==result.metadataHash)throw new StoreError('Prepared part metadata changed',409);
    // A collector has proved possession of these bytes, but cannot replace
    // an existing object's format, MIME type or private metadata.
    if(old&&preserveExisting)existing=this.get(actualHash);
    else{
     const metaJson=JSON.stringify({partChecksums});
     db.prepare("INSERT INTO assets(hash,bytes,parts,format,mime,metadata_json,created_at) VALUES(?,?,?,'chunks','application/octet-stream',?,?) ON CONFLICT(hash) DO UPDATE SET parts=excluded.parts,format='chunks',metadata_json=excluded.metadata_json").run(actualHash,expectedBytes,count,metaJson,new Date().toISOString());
    }
    unlinkSync(join(staging,'input-parts'));unlinkSync(join(staging,'verified-parts'));
    if(!result.destination&&existing?.format!=='blob'){renameSync(staging,destination);syncDirectory(this.directory);}
    db.exec('COMMIT');
   }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
   retained=true;return existing?{...existing,release}:{hash:actualHash,bytes:expectedBytes,parts:count,format:'chunks',release};
  }finally{if(!retained)release();await rm(staging,{recursive:true,force:true});}
 }
 putParts(chunks:Iterable<Buffer>,expectedBytes:number,expectedHash?:string,authorize?:()=>void):Asset & {release:()=>void} {
  if(!Number.isSafeInteger(expectedBytes)||expectedBytes<0||expectedBytes>FILE_MAX_BYTES||expectedHash!==undefined&&!/^[a-f0-9]{64}$/.test(expectedHash))throw new StoreError('Invalid asset size or hash',413);
  authorize?.();
  this.directories();
  const staging=join(this.directory,(expectedHash??'0'.repeat(64))+'.'+randomUUID()+'.tmp');privateDirectory(staging);
  const digest=createHash('sha256');let size=0,part=0,pending=Buffer.alloc(0);const metadataPath=join(staging,'verified-parts');let metadataFd:number|undefined=openSync(metadataPath,'wx',0o600);
  const singlePart=expectedBytes>0&&expectedBytes<=FILE_PART_BYTES;
  const write=(bytes:Buffer)=>{if(!singlePart)writeAssetPart(metadataFd!,{part,hash:hashOf(bytes),bytes:bytes.length});writeContentFile(join(staging,String(part++)),bytes);};
  try{
   for(const chunk of chunks){
    if(!Buffer.isBuffer(chunk)||size+chunk.length>expectedBytes)throw new StoreError('Asset exceeds declared size',409);
    size+=chunk.length;digest.update(chunk);let offset=0;
    if(pending.length){const take=Math.min(FILE_PART_BYTES-pending.length,chunk.length);pending=Buffer.concat([pending,chunk.subarray(0,take)]);offset=take;if(pending.length===FILE_PART_BYTES){write(pending);pending=Buffer.alloc(0);}}
    while(chunk.length-offset>=FILE_PART_BYTES){write(chunk.subarray(offset,offset+FILE_PART_BYTES));offset+=FILE_PART_BYTES;}
    if(offset<chunk.length)pending=Buffer.from(chunk.subarray(offset));
   }
   if(pending.length)write(pending);const hash=digest.digest('hex');
   if(size!==expectedBytes||expectedHash&&hash!==expectedHash)throw new StoreError('Asset checksum mismatch',409);
   if(singlePart)writeAssetPart(metadataFd!,{part:0,hash,bytes:size});fsyncSync(metadataFd!);closeSync(metadataFd!);metadataFd=undefined;
   authorize?.();const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');let release:(()=>void)|undefined,installed=false;
   try{
    authorize?.();
    const destination=join(this.directory,hash),old=db.prepare('SELECT hash,bytes,parts,format,metadata_json FROM assets WHERE hash=?').get(hash) as Asset|undefined;
    if(old&&old.bytes!==size)throw new StoreError('Asset size conflict',409);
    const partChecksums:string[]=[];
    for(const value of readAssetParts(metadataPath))partChecksums[value.part]=value.hash;
    const metaJson=JSON.stringify({partChecksums});
    if(existsSync(destination))this.verify({hash,bytes:size,parts:part,format:'chunks',metadata_json:metaJson});
    db.prepare("INSERT INTO assets(hash,bytes,parts,format,mime,metadata_json,created_at) VALUES(?,?,?,'chunks','application/octet-stream',?,?) ON CONFLICT(hash) DO UPDATE SET parts=excluded.parts,format='chunks',metadata_json=excluded.metadata_json").run(hash,size,part,metaJson,new Date().toISOString());
    unlinkSync(metadataPath);
    if(!existsSync(destination)){syncDirectory(staging);renameSync(staging,destination);installed=true;syncDirectory(this.directory);}
    release=this.hold(hash);authorize?.();if(own)db.exec('COMMIT');
   }catch(error){if(own){if(db.isTransaction){db.exec('ROLLBACK');}}release?.();if(installed)rmSync(join(this.directory,hash),{recursive:true,force:true});throw error;}
   return {hash,bytes:size,parts:part,format:'chunks',release:release!};
  }finally{if(metadataFd!==undefined)closeSync(metadataFd);rmSync(staging,{recursive:true,force:true});}
 }
 private part(asset:Asset,index:number,partChecksums?:readonly string[]){
  const parent=join(this.directory,asset.hash);
  const path=join(parent,String(index)),plain=path+'.plain';
  if(existsSync(plain)){privateFile(plain);if(statSync(plain).size>FILE_PART_BYTES)throw new StoreError('Asset part exceeds request resources',500);}
  const bytes=readContentFile(path);
  let expected=partChecksums?.[index];
  if(expected===undefined&&!partChecksums&&asset.metadata_json){try{const parsed=JSON.parse(asset.metadata_json) as {partChecksums?:string[]};expected=parsed.partChecksums?.[index];}catch{}}
  if(expected&&hashOf(bytes)!==expected)throw new StoreError('Asset checksum mismatch',500);
  return bytes;
 }
 private async partAsync(asset:Asset,index:number,partChecksums?:readonly string[]){
  const parent=join(this.directory,asset.hash);
  const path=join(parent,String(index)),plain=path+'.plain';
  const info=await statPrivateFileAsync(plain);
  if(info&&info.size>FILE_PART_BYTES)throw new StoreError('Asset part exceeds request resources',500);
  const bytes=await readContentFileAsync(path);
  let expected=partChecksums?.[index];
  if(expected===undefined&&!partChecksums&&asset.metadata_json){try{const parsed=JSON.parse(asset.metadata_json) as {partChecksums?:string[]};expected=parsed.partChecksums?.[index];}catch{}}
  if(expected&&hashOf(bytes)!==expected)throw new StoreError('Asset checksum mismatch',500);
  return bytes;
 }
 private parsePartChecksums(asset:Asset):readonly string[]|undefined{
  if(!asset.metadata_json)return undefined;
  try{return (JSON.parse(asset.metadata_json) as {partChecksums?:string[]}).partChecksums;}catch{return undefined;}
 }
 verify(asset:Asset){const digest=createHash('sha256');let total=0;for(const bytes of this.parts(asset)){total+=bytes.length;digest.update(bytes);}if(total!==asset.bytes||digest.digest('hex')!==asset.hash)throw new StoreError('Asset checksum mismatch',500);}
 private *parts(asset:Asset){const checksums=this.parsePartChecksums(asset);for(let index=0;index<asset.parts;index++){const bytes=this.part(asset,index,checksums);if(bytes.length!==Math.min(FILE_PART_BYTES,asset.bytes-index*FILE_PART_BYTES))throw new StoreError('Asset part size mismatch',500);yield bytes;}}
 *bytes(hash:string,start=0,end?:number):Generator<Buffer>{
  const asset=this.get(hash);end??=asset.bytes-1;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end>=asset.bytes||start>end){if(asset.bytes===0&&start===0)return;throw new StoreError('Invalid asset range',416);}
  const release=this.holdRead(hash);
  try{
   if(asset.format==='blob'){
    const raw=readContentFile(join(this.store.directory,'blobs',hash));
    yield raw.subarray(start,end+1);
    return;
   }
   const checksums=this.parsePartChecksums(asset);
   for(let part=Math.floor(start/FILE_PART_BYTES);part<=Math.floor(end/FILE_PART_BYTES);part++){const bytes=this.part(asset,part,checksums);yield bytes.subarray(Math.max(0,start-part*FILE_PART_BYTES),Math.min(bytes.length,end-part*FILE_PART_BYTES+1));}
  }finally{release();}
 }
 async *bytesAsync(hash:string,start=0,end?:number):AsyncGenerator<Buffer>{
  const asset=this.get(hash);end??=asset.bytes-1;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end>=asset.bytes||start>end){if(asset.bytes===0&&start===0)return;throw new StoreError('Invalid asset range',416);}
  const release=this.holdRead(hash);
  try{
   if(asset.format==='blob'){
    const raw=await readContentFileAsync(join(this.store.directory,'blobs',hash));
    yield raw.subarray(start,end+1);
    return;
   }
   const checksums=this.parsePartChecksums(asset);
   for(let part=Math.floor(start/FILE_PART_BYTES);part<=Math.floor(end/FILE_PART_BYTES);part++){const bytes=await this.partAsync(asset,part,checksums);yield bytes.subarray(Math.max(0,start-part*FILE_PART_BYTES),Math.min(bytes.length,end-part*FILE_PART_BYTES+1));}
  }finally{release();}
 }
 read(hash:string){
  const asset=this.get(hash);
  if(asset.bytes>ASSET_BUFFER_MAX_BYTES)throw new StoreError('Asset exceeds the in-memory read budget; use the original stream',413);
  if(asset.format==='chunks'&&asset.parts===1){
   const checksum=this.parsePartChecksums(asset)?.[0];
   if(checksum!==undefined&&checksum!==hash)throw new StoreError('Asset checksum mismatch',500);
   const bytes=this.part(asset,0,[hash]);
   if(bytes.length!==asset.bytes)throw new StoreError('Asset part size mismatch',500);
   return bytes;
  }
  const bytes=Buffer.concat([...this.bytes(hash)],asset.bytes);
  if(hashOf(bytes)!==hash)throw new StoreError('Asset checksum mismatch',500);
  return bytes;
 }
 private liveReferencedHashes():Set<string>{
  const db=this.store.db,tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(r=>r.name));
  const queries:string[]=[];
  if(tables.has('items'))queries.push('SELECT asset_hash AS h FROM items WHERE asset_hash IS NOT NULL');
  if(tables.has('file_control_state'))queries.push("SELECT json_extract(metadata_json,'$.objectHash') AS h FROM file_control_state WHERE kind='file_asset' AND json_extract(metadata_json,'$.objectHash') IS NOT NULL");
  if(tables.has('file_control_state'))queries.push("SELECT content_text AS h FROM file_control_state WHERE kind='file_version' AND content_text!=''");
  if(tables.has('file_control_state'))queries.push("SELECT content_text AS h FROM file_control_state WHERE kind='file_snapshot_input' AND content_text!=''");
  if(tables.has('item_outputs'))queries.push("SELECT content_text AS h FROM item_outputs WHERE kind='file_snapshot_text' AND content_text!=''");
  if(tables.has('material_state'))queries.push("SELECT json_extract(metadata_json,'$.asset_hash') AS h FROM material_state WHERE kind IN ('material_block','material_block_version') AND json_extract(metadata_json,'$.asset_hash') IS NOT NULL");
  const live=new Set<string>();
  if(!queries.length)return live;
  for(const row of db.prepare(queries.join(' UNION ')).all() as {h:string|null}[])if(row.h)live.add(row.h);
  return live;
 }
 sweep(now=Date.now()){
  this.directories();
  const db=this.store.db,own=!db.isTransaction;
  const assertNoAesDir=(dir:string)=>{
   if(!existsSync(dir))return;
   if(readdirSync(dir).some(entry=>entry.endsWith('.aes')))throw new StoreError(LEGACY_ENCRYPTION_ERROR,409);
  };
  const removedDirs:string[]=[];
  let removed=0;
  if(own)db.exec('BEGIN IMMEDIATE');
  try{
   db.prepare("DELETE FROM file_control_state WHERE kind='asset_pin' AND CAST(revision AS INTEGER)<=?").run(now);
   const referenced=this.liveReferencedHashes();
   for(const row of this.store.db.prepare('SELECT hash,bytes,parts,format,metadata_json FROM assets').all() as Asset[]){
    if(referenced.has(row.hash)||this.isPinned(row.hash,now))continue;
    if(row.format==='chunks'){
     const assetDir=join(this.directory,row.hash);assertNoAesDir(assetDir);
     removedDirs.push(assetDir);
    }
    this.store.db.prepare('DELETE FROM assets WHERE hash=?').run(row.hash);removed++;
   }
   if(own)db.exec('COMMIT');
  }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  // Run recursive disk cleanup and orphan scans outside the SQLite write lock.
  for(const dir of removedDirs)rmSync(dir,{recursive:true,force:true});
  for(const name of readdirSync(this.directory)){
   if(!/^[a-f0-9]{64}(?:\.[a-f0-9-]+\.tmp)?$/.test(name))continue;
   const hash=name.split('.')[0];
   if(this.store.db.prepare('SELECT 1 FROM assets WHERE hash=?').get(name)||this.isPinned(hash,now))continue;
   const path=join(this.directory,name);
   if(/^[a-f0-9]{64}$/.test(name)||now-statSync(path).mtimeMs>3600000){
    assertNoAesDir(path);
    if(!this.store.db.prepare('SELECT 1 FROM assets WHERE hash=?').get(name)&&!this.isPinned(hash,now))rmSync(path,{recursive:true,force:true});
   }
  }
  const liveAssets=new Set((this.store.db.prepare('SELECT hash FROM assets').all() as {hash:string}[]).map(row=>row.hash));
  purgeThumbnailCache(join(this.store.directory,'cache','thumbnails'),'a',liveAssets);
  return removed;
 }
}
