import {openTestStore} from './helpers/pg-test-harness.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FILE_PART_BYTES} from '@mote/shared';
import {EvidenceStore as Store,StoreError,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
async function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'mote-commit-worker-')),options={},store=await openTestStore(dir,options),sources=new SourceStore(store),files=new FileStore(store,sources);await sources.register({id:'generated',name:'Generated files',kind:'local-files',deviceId:'generated',platform:'android',retention:'archive'});t.after(async()=>{await files.close();await store.close();rmSync(dir,{recursive:true,force:true});});return {store,sources,files,options};}
async function upload(files:FileStore,bytes:Buffer,externalId='generated',previousRevision:string|null=null){const input={sourceId:'generated',previousRevision,item:{externalId,revision:previousRevision?'v2':'v1',observedAt:'2026-09-01T08:00:00Z',title:'Generated binary',kind:'file',layer:'original',text:'',mimeType:'application/octet-stream',deleted:false},relativePath:externalId+'.bin',sizeBytes:bytes.length,sha256:sha256(bytes)},session=await files.begin(input,()=>{});for(let offset=0;offset<bytes.length;offset+=FILE_PART_BYTES)await files.part(session.uploadId,offset/FILE_PART_BYTES,bytes.subarray(offset,offset+FILE_PART_BYTES),()=>{});return session.uploadId;}
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
const clean=async (store:Store)=>{assert.equal((await store.db.get('SELECT count(*) n FROM asset_pins'))!.n,0);assert.equal(readdirSync(store.assets.directory).filter(name=>name.endsWith('.tmp')).length,0);};
// Forgetting withdraws admitted sessions, parts and scope pins together.
const withdrawn=async (store:Store,id:string)=>{
 // The admission scope is stored in the session, so row removal also erases the grant.
 assert.equal(await store.db.get("SELECT metadata_json->'scope' FROM file_uploads WHERE id=$1",[id]),undefined);
 assert.equal((await store.db.get('SELECT count(*) n FROM file_parts WHERE upload_id=$1',[id]))!.n,0);
 assert.equal((await store.db.get("SELECT to_regclass('file_upload_scopes') AS legacy"))!.legacy,null);
};
/** Hold only delivery of a real worker's result; hashing and cleanup still run. */
function holdPreparation(t:TestContext,store:Store){
 type Asset=Awaited<ReturnType<typeof store.assets.putUpload>>;
 type Outcome={asset:Asset}|{error:unknown};
 const prepare=store.assets.putUpload.bind(store.assets),settled=Promise.withResolvers<Outcome>(),resume=Promise.withResolvers<void>();let releases=0;
 t.mock.method(store.assets,'putUpload',async(...args:Parameters<typeof prepare>)=>{
  let outcome:Outcome;
  try{const asset=await prepare(...args),release=asset.release;asset.release=async ()=>{releases++;await release();};outcome={asset};}
  catch(error){outcome={error};}
  settled.resolve(outcome);await resume.promise;
  if('error' in outcome)throw outcome.error;
  return outcome.asset;
 });
 return {settled:settled.promise,resume:()=>resume.resolve(),get releases(){return releases;}};
}

test('commit preparation yields, cancellation preserves parts for retry and never leaves a pin or ACK',async t=>{
 const {store,files}=await fixture(t),bytes=Buffer.alloc(12*1024*1024,41),id=await upload(files,bytes),controller=new AbortController();
 const pending=files.commit(id,()=>{},controller.signal);await turn();assert.equal(store.db.inTransaction,false);controller.abort();await assert.rejects(pending,{name:'AbortError'});assert.equal((await files.upload(id,()=>{})).ack,null);assert.equal((await files.upload(id,()=>{})).parts.length,3);await clean(store);
 const ack=await files.commit(id,()=>{});assert.equal(ack.sha256,sha256(bytes));assert.deepEqual(Buffer.concat(await Array.fromAsync(files.bytes(ack.id))),bytes);await clean(store);
});

test('commit rechecks authorization and forgotten identity after worker preparation',async t=>{
 const {store,files}=await fixture(t),bytes=Buffer.alloc(8*1024*1024,43),id=await upload(files,bytes);let revoked=false;
 const pending=files.commit(id,()=>{if(revoked)throw new StoreError('Generated revoked',403);});await turn();revoked=true;await assert.rejects(pending,{statusCode:403});assert.equal((await files.upload(id,()=>{})).ack,null);assert.equal((await files.list()).items.length,0);await clean(store);
 const first=await files.commit(id,()=>{}),second=await upload(files,Buffer.alloc(8*1024*1024,44),'generated','v1');
 const updating=files.commit(second,()=>{});await turn();await files.forget(first.id);await assert.rejects(updating,{statusCode:410});assert.equal((await files.list()).items.length,0);await withdrawn(store,second);await clean(store);
});

test('forgetting after successful preparation returns 410 and releases the prepared asset exactly once',async t=>{
 const {store,files}=await fixture(t),first=await files.commit(await upload(files,Buffer.alloc(8*1024*1024,53)),()=>{}),bytes=Buffer.alloc(8*1024*1024,54),second=await upload(files,bytes,'generated','v1'),held=holdPreparation(t,store);
 const pending=files.commit(second,()=>{});
 try{const outcome=await held.settled;assert.ok('asset' in outcome);assert.equal(outcome.asset.hash,sha256(bytes));assert.equal((await store.db.get('SELECT count(*) n FROM asset_pins'))!.n,1);await files.forget(first.id);await withdrawn(store,second);}
 finally{held.resume();}
 await assert.rejects(pending,{statusCode:410});assert.equal(held.releases,1);assert.equal((await files.list()).items.length,0);await withdrawn(store,second);await clean(store);
});

test('failed preparation rechecks current authorization before revealing forgotten identity',async t=>{
 const {store,files}=await fixture(t),first=await files.commit(await upload(files,Buffer.alloc(8*1024*1024,55)),()=>{}),second=await upload(files,Buffer.alloc(8*1024*1024,56),'generated','v1'),held=holdPreparation(t,store),denied=new StoreError('Generated revoked',403);let revoked=false;
 writeFileSync(join(files.uploads,second,'0.plain'),Buffer.alloc(FILE_PART_BYTES,57));
 const pending=files.commit(second,()=>{if(revoked)throw denied;});
 try{const outcome=await held.settled;assert.ok('error' in outcome);assert.ok(outcome.error instanceof StoreError);assert.equal(outcome.error.statusCode,409);await clean(store);await files.forget(first.id);revoked=true;}
 finally{held.resume();}
 await assert.rejects(pending,error=>error===denied);assert.equal(held.releases,0);assert.equal((await files.list()).items.length,0);await withdrawn(store,second);await clean(store);
});

test('unchanged authorization preserves the exact checksum failure and allows a normal retry',async t=>{
 const {store,files}=await fixture(t),bytes=Buffer.alloc(8*1024*1024,58),id=await upload(files,bytes),held=holdPreparation(t,store);let workerError:unknown;
 writeFileSync(join(files.uploads,id,'0.plain'),Buffer.alloc(FILE_PART_BYTES,59));
 const pending=files.commit(id,()=>{});
 try{const outcome=await held.settled;assert.ok('error' in outcome);assert.ok(outcome.error instanceof StoreError);assert.equal(outcome.error.statusCode,409);assert.equal(outcome.error.message,'File part or checksum verification failed');workerError=outcome.error;}
 finally{held.resume();}
 await assert.rejects(pending,error=>error===workerError);assert.equal(held.releases,0);assert.equal((await files.upload(id,()=>{})).ack,null);assert.equal((await files.upload(id,()=>{})).parts.length,2);assert.equal((await files.list()).items.length,0);await clean(store);
 writeFileSync(join(files.uploads,id,'0.plain'),bytes.subarray(0,FILE_PART_BYTES));const ack=await files.commit(id,()=>{});assert.equal(held.releases,1);assert.equal(ack.sha256,sha256(bytes));assert.deepEqual(Buffer.concat(await Array.fromAsync(files.bytes(ack.id))),bytes);assert.deepEqual(await files.commit(id,()=>{}),ack);await clean(store);
});

test('corrupt upload parts and failed PostgreSQL commit cannot publish an original',async t=>{
 const {store,files}=await fixture(t),bytes=Buffer.alloc(FILE_PART_BYTES,47),id=await upload(files,bytes);
 writeFileSync(join(files.uploads,id,'0.plain'),Buffer.alloc(FILE_PART_BYTES,48));await assert.rejects(files.commit(id,()=>{}),{statusCode:409});await clean(store);assert.equal((await files.upload(id,()=>{})).ack,null);
 writeFileSync(join(files.uploads,id,'0.plain'),bytes);const recover=await rejectPgWrites(store,'file_control_state','INSERT','file_version');
 await assert.rejects(files.commit(id,()=>{}),/Generated PostgreSQL write failure/);assert.equal((await files.list()).items.length,0);await clean(store);
 await recover();
 const ack=await files.commit(id,()=>{});assert.deepEqual(Buffer.concat(await Array.fromAsync(files.bytes(ack.id))),bytes);await clean(store);
});

test('closing the file subsystem drains cancellable workers without publishing late results',async t=>{
 const {store,files}=await fixture(t),id=await upload(files,Buffer.alloc(8*1024*1024,49));const pending=files.commit(id,()=>{});await turn();const rejected=assert.rejects(pending,{name:'AbortError'});await files.close();await rejected;assert.equal((await files.list()).items.length,0);await clean(store);
});

test('simultaneous originals with one hash serialize publication and keep independent identities',async t=>{
 const {store,files}=await fixture(t),bytes=Buffer.alloc(FILE_PART_BYTES,51),a=await upload(files,bytes,'generated-a'),b=await upload(files,bytes,'generated-b');
 const [first,second]=await Promise.all([files.commit(a,()=>{}),files.commit(b,()=>{})]);assert.notEqual(first.id,second.id);assert.equal(first.sha256,second.sha256);assert.equal((await store.db.get('SELECT count(*) n FROM assets'))!.n,1);await clean(store);
});
