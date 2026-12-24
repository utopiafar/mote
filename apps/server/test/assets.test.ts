import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {FILE_PART_BYTES} from '@mote/shared';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {ImportUploads} from '../src/import-uploads.js';
import {legacyAsset} from './fixtures/legacy-asset.js';
import {writeContentFile} from '../src/private-storage.js';
async function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'mote-assets-')),store=await openTestStore(dir);t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});return store;}

test('asset checksums preserve empty, single-part and multi-part originals',async t=>{
 const store=await fixture(t),archived=new ArchivedFileStore(store);
 for(const size of [0,1,FILE_PART_BYTES,FILE_PART_BYTES+1]){
  const bytes=Buffer.alloc(size,37),hash=sha256(bytes),asset=await store.assets.putParts([bytes.subarray(0,13),bytes.subarray(13)],size,hash);
  const meta=JSON.parse(String((await store.db.get('SELECT metadata_json::text AS metadata_json FROM assets WHERE hash=$1', [hash]))!.metadata_json)) as {partChecksums:string[]};
  assert.equal(asset.hash,hash);assert.equal(asset.parts,Math.ceil(size/FILE_PART_BYTES));
  assert.deepEqual(meta.partChecksums,Array.from({length:asset.parts},(_,part)=>sha256(bytes.subarray(part*FILE_PART_BYTES,(part+1)*FILE_PART_BYTES))));
  assert.deepEqual(await store.assets.read(hash),bytes);
  const duplicate=await store.assets.put(bytes);assert.equal(duplicate.hash,hash);assert.equal(duplicate.parts,asset.parts);await duplicate.release();
  const file=await archived.put({name:`generated-${size}.bin`,bytes});assert.deepEqual(await archived.read(file.id),bytes);await asset.release();
  if(size){writeContentFile(join(store.assets.directory,hash,'0'),Buffer.alloc(Math.min(size,FILE_PART_BYTES),38));await assert.rejects(async ()=>await archived.read(file.id),/checksum mismatch/);}
 }
 await assert.rejects(async ()=>await store.assets.putParts([Buffer.from('Generated mismatch')],18,'0'.repeat(64)),/checksum mismatch/);
 await assert.rejects(async ()=>await store.assets.putParts([Buffer.from('Generated mismatch')],19),/checksum mismatch/);
});

test('hundreds of long-period observations, import and directory original share one asset without sharing identity or deletion',async t=>{
 const store=await fixture(t),archived=new ArchivedFileStore(store),sources=new SourceStore(store),files=new FileStore(store,sources);
 const bytes=await sharp({create:{width:24,height:24,channels:3,background:'#225588'}}).png().toBuffer(),hash=sha256(bytes);
 const inputs=Array.from({length:400},(_,i)=>({id:randomUUID(),deviceId:`fixture-${i%2}`,deviceName:'Generated',platform:'import',capturedAt:new Date(Date.UTC(2024,0,i+1)).toISOString(),source:'screen',imageBase64:bytes.toString('base64'),imageMime:'image/png',ocrText:'Generated observation '+i,durationMs:0}));
 await store.ingestBatch(inputs.slice(0,200));for(const item of inputs.slice(200))await store.ingest(item);
 const imported=await archived.put({name:'generated.png',bytes});await sources.register({id:'fixture-files',name:'Generated files',kind:'local-files',deviceId:'fixture-files',platform:'macos',retention:'archive'});
 const session=await files.begin({sourceId:'fixture-files',previousRevision:null,item:{externalId:'generated.png',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'file',layer:'original',mimeType:'image/png'},relativePath:'generated.png',sizeBytes:bytes.length,sha256:hash},()=>{});
 await files.part(session.uploadId,0,bytes,()=>{});const ack=await files.commit(session.uploadId,()=>{});
 assert.equal((await store.db.get('SELECT count(*) n FROM assets'))!.n,1);
 assert.equal(Number((await store.db.get('SELECT count(*) n FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND asset_hash=$1', [hash]))!.n)+Number((await store.db.get("SELECT count(*) n FROM items WHERE kind='archived_file' AND asset_hash=$1", [hash]))!.n)+Number((await store.db.get("SELECT count(*) n FROM file_control_state WHERE kind='file_version' AND content_text=$1", [hash]))!.n),402);
 for(const item of inputs)await store.delete(item.id);
 assert.deepEqual(await archived.read(imported.id),bytes);assert.deepEqual(Buffer.concat(await Array.fromAsync(files.bytes(ack.id))),bytes);
 await archived.removeUnreferenced([imported.id],new Set());assert.deepEqual(Buffer.concat(await Array.fromAsync(files.bytes(ack.id))),bytes);
 await files.forget(ack.id);assert.equal((await store.db.get('SELECT count(*) n FROM assets'))!.n,0);
});

test('64 MiB import commit and streaming read are bounded by parts, resume and verify every part',async t=>{
 const store=await fixture(t),archived=new ArchivedFileStore(store),uploads=new ImportUploads(store,archived),id=randomUUID();
 const manifest={id,name:'generated-long.bin',sizeBytes:16*FILE_PART_BYTES},expected=createHash('sha256');
 uploads.begin(manifest);for(let part=0;part<16;part++){const bytes=Buffer.alloc(FILE_PART_BYTES,part);expected.update(bytes);uploads.part(id,part,bytes);}
 assert.equal(new ImportUploads(store,archived).begin(manifest).parts.length,16);
 const originalConcat=Buffer.concat;let largest=0;
 Buffer.concat=((list:readonly Uint8Array[],totalLength?:number)=>{largest=Math.max(largest,totalLength??list.reduce((n,b)=>n+b.length,0));return originalConcat(list,totalLength);}) as typeof Buffer.concat;
 let file:Awaited<ReturnType<ArchivedFileStore['get']>>;
 try{file=await uploads.commit(id);}finally{Buffer.concat=originalConcat;}
 assert.ok(largest<=FILE_PART_BYTES+128,`whole-file allocation: ${largest}`);assert.equal(file!.hash,expected.digest('hex'));assert.equal((await uploads.commit(id)).id,file!.id);
 const actual=createHash('sha256');let total=0;for await(const part of archived.bytes(file!.id)){assert.ok(part.length<=FILE_PART_BYTES);actual.update(part);total+=part.length;}
 assert.equal(total,manifest.sizeBytes);assert.equal(actual.digest('hex'),file!.hash);
 writeContentFile(join(store.assets.directory,file!.hash,'15'),Buffer.alloc(FILE_PART_BYTES,66));
 await assert.rejects(()=>Array.fromAsync(store.assets.bytes(file!.hash,15*FILE_PART_BYTES)),/checksum mismatch/);
});

test('durable pins protect uncommitted and streaming assets from another store sweep; released assets can be collected',async t=>{
 const store=await fixture(t),asset=await store.assets.put(Buffer.from('Generated in-flight asset'));
 const peer=await openTestStore(store.directory);t.after(async ()=>await peer.close());
 await peer.assets.sweep();assert.deepEqual(await peer.assets.read(asset.hash),Buffer.from('Generated in-flight asset'));
 const reader=store.assets.bytes(asset.hash);assert.equal((await reader.next()).done,false);await asset.release();await peer.assets.sweep();assert.equal((await peer.assets.get(asset.hash)).hash,asset.hash);
 await reader.return(undefined);await peer.assets.sweep();await assert.rejects(async ()=>await store.assets.get(asset.hash),{statusCode:404});
});

test('unsupported asset formats are refused while current chunks reopen with stable references',async t=>{
 const store=await fixture(t),archived=new ArchivedFileStore(store),file=await archived.put({name:'generated.txt',bytes:Buffer.from('Generated current original')});
 const before=await archived.get(file.id);assert.equal((await store.assets.get(file.hash)).format,'chunks');
 const reopened=await openTestStore(store.directory);t.after(async ()=>await reopened.close());assert.deepEqual(await new ArchivedFileStore(reopened).get(file.id),before);assert.equal((await new ArchivedFileStore(reopened).read(file.id)).toString(),'Generated current original');
 assert.equal((await reopened.db.get("SELECT count(*) n FROM items WHERE kind='archived_file' AND asset_hash=$1", [file.hash]))!.n,1);
 await legacyAsset(store,file.hash,'archive-legacy');await assert.rejects(async ()=>await store.assets.get(file.hash),/Invalid asset metadata/);
});

test('a previous blob cannot be read, reused or converted by a current upload or sweep',async t=>{
 const store=await fixture(t),bytes=Buffer.from('generated legacy original'),hash=sha256(bytes);
 const path=join(store.directory,'blobs',hash);
 mkdirSync(join(store.directory,'blobs'),{recursive:true});
 writeContentFile(path,bytes);
 await store.db.run("INSERT INTO assets(hash,bytes,parts,format) VALUES($1,$2,1,'blob')",[hash,bytes.length]);
 await assert.rejects(store.assets.read(hash),/Invalid asset metadata/);
 await assert.rejects(store.assets.putSmall(bytes),/Invalid asset metadata/);
 await assert.rejects(store.assets.put(bytes),/Invalid asset metadata/);
 await store.assets.sweep();
 assert.equal((await store.db.get('SELECT format FROM assets WHERE hash=$1',[hash]))?.format,'blob');
 assert.deepEqual(readFileSync(path+'.plain'),bytes);
});
