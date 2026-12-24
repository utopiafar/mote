import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod,mkdtemp,rm,writeFile,readFile,readdir,utimes,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {contentFileExists,readContentFile} from '../src/private-storage.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {ImportUploads} from '../src/import-uploads.js';
import {ImportStore} from '../src/imports.js';
import {SourceStore} from '../src/sources.js';
import {buildApp} from '../src/app.js';
import {configurationFromFile} from '../src/config.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

// The resumable transport now owns private receipt files. PostgreSQL
// holds archived originals and the durable job that accepts the handoff.
const sessionFile=(dir:string,id:string)=>join(dir,'import-uploads',id+'.session.json');
async function session(dir:string,id:string){
 const file=sessionFile(dir,id);
 assert.equal((await stat(file)).mode&0o777,0o600);
 return JSON.parse(await readFile(file,'utf8'));
}
const ageSession=(dir:string,id:string)=>utimes(sessionFile(dir,id),1,1);

test('binary imports recover acknowledged parts, detect mismatched replay and import 480 archived originals',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-binary-imports-'));let store=await openTestStore(directory),files=new ArchivedFileStore(store),uploads=new ImportUploads(store,files);
 let imports:ImportStore|undefined;t.after(async()=>{await imports?.stop();await uploads.close();await store.close();await rm(directory,{recursive:true,force:true});});
 const id=randomUUID(),body=Buffer.alloc(4*1024*1024+9,65),manifest={id,name:'generated-large.bin',sizeBytes:body.length};
 const start=uploads.begin(manifest);uploads.part(id,0,body.subarray(0,start.partBytes));
 await assert.rejects(uploads.commit(id),/incomplete/);
 await store.close();store=await openTestStore(directory);files=new ArchivedFileStore(store);uploads=new ImportUploads(store,files);
 assert.equal(uploads.begin(manifest).parts.length,1);uploads.part(id,0,body.subarray(0,start.partBytes));
 assert.throws(()=>uploads.part(id,0,Buffer.alloc(start.partBytes,66)),/conflicts/);
 uploads.part(id,1,body.subarray(start.partBytes));const large=await uploads.commit(id);assert.deepEqual(await files.read(large.id),body);assert.equal((await uploads.commit(id)).id,large.id);
 assert.equal(uploads.begin(manifest).fileId,large.id);assert.throws(()=>uploads.begin({...manifest,name:'different.bin'}),/conflict/);
 const originals:string[]=[];
 for(let i=0;i<480;i++){
  const bytes=Buffer.from('Generated '+new Date(Date.UTC(2026,2,1)+i*12*3600000).toISOString()+' note '+i),upload=uploads.begin({name:i+'.txt',sizeBytes:bytes.length});
  uploads.part(upload.id,0,bytes);originals.push((await uploads.commit(upload.id)).id);
 }
 imports=new ImportStore(store,files,new SourceStore(store));const job=await imports.create({name:'Eight months of generated notes',archivedFileIds:originals,processing:'automatic'});
 assert.equal(job.files.length,480);assert.equal(job.archive.files,480);assert.equal(job.status,'queued');const receipts=await readdir(join(directory,'import-uploads'));
 assert.equal(receipts.length,481);
 for(const name of receipts){
  assert.match(name,/\.session\.json$/);
  assert.deepEqual((await session(directory,name.split('.')[0])).parts,{});
 }
 const completed=await imports.prepare(job.id);assert.equal(completed.status,'completed');assert.equal(completed.progress.imported,480);assert.equal((await store.list({limit:1})).totalCount,480);
 const jobAgain=await imports.get(job.id);assert.deepEqual(jobAgain.files.map(f=>f.id),originals);
});

test('aged completed uploads keep durable archive receipts until import handoff, while explicit import deletion still releases originals',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-upload-expiry-')),store=await openTestStore(directory),files=new ArchivedFileStore(store),uploads=new ImportUploads(store,files),imports=new ImportStore(store,files,new SourceStore(store));t.after(async()=>{await imports.stop();await uploads.close();await store.close();await rm(directory,{recursive:true,force:true});});
 const add=async(name:string)=>{const bytes=Buffer.from(name),u=uploads.begin({name,sizeBytes:bytes.length});uploads.part(u.id,0,bytes);return {u,file:await uploads.commit(u.id)};};
 const abandoned=await add('abandoned.txt'),retained=await add('retained.txt'),shared=await add('shared.txt');
 const job=await imports.create({archivedFileIds:[retained.file.id],name:'Retained original',processing:'automatic'});
 await ageSession(directory,abandoned.u.id);await ageSession(directory,retained.u.id);
 const again=await add('shared.txt');assert.equal(again.file.id,shared.file.id);
 uploads.begin({name:'cleanup.txt',sizeBytes:0});
 assert.equal((await files.get(abandoned.file.id)).id,abandoned.file.id);assert.equal((await uploads.commit(abandoned.u.id)).id,abandoned.file.id);assert.equal((await files.get(retained.file.id)).id,retained.file.id);assert.equal((await files.get(again.file.id)).id,again.file.id);
 const handoff={requestId:randomUUID(),archivedFileIds:[abandoned.file.id],name:'Delayed handoff',processing:'automatic' as const},recover=await rejectPgWrites(store,'runtime_state');
 await assert.rejects(imports.create(handoff),/Generated PostgreSQL write failure/);await recover();uploads.begin({name:'after-handoff-failure.txt',sizeBytes:0});assert.deepEqual(await files.read(abandoned.file.id),Buffer.from('abandoned.txt'));assert.equal((await uploads.commit(abandoned.u.id)).id,abandoned.file.id);
 const handed=await imports.create(handoff);assert.equal(handed.files[0].id,abandoned.file.id);assert.equal((await imports.create(handoff)).id,handed.id);
 await imports.cancel(job.id);assert.deepEqual(await files.read(retained.file.id),Buffer.from('retained.txt'),'cancelling processing preserves its archived original');
 await imports.delete(job.id);await assert.rejects(async ()=>await files.get(retained.file.id),/not found/);assert.deepEqual(await files.read(handed.files[0].id),Buffer.from('abandoned.txt'));assert.deepEqual(await files.read(again.file.id),Buffer.from('shared.txt'));
});

test('owner HTTP manual import preserves aged acknowledged parts through restart, new uploads, resume and durable archive replay',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-import-upload-age-')),file=join(directory,'mote.yaml'),token='generated-import-upload-owner-12345678';
 await writeFile(file,JSON.stringify({version:1,revision:0,server:{profile:'test',token},storage:{dataDir:directory},models:{deployment:{model:''}},diagnostics:{level:'silent'}}),{mode:0o600});
 const boot=()=>buildApp(configurationFromFile(file),{backgroundWorker:false,agent:{configured:false,async query(){throw Error('No model in generated upload lifecycle');},async close(){}}});
 let node=await boot();t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+token},id=randomUUID(),manifest={id,name:'generated-pending.bin',sizeBytes:4*1024*1024+23},begin=()=>node.app.inject({method:'POST',url:'/api/import-uploads',headers,payload:manifest});
 assert.equal((await node.app.inject({method:'POST',url:'/api/import-uploads',payload:manifest})).statusCode,401);
 const started=await begin();assert.equal(started.statusCode,200,started.body);assert.equal(started.json().partBytes,4*1024*1024);
 const bytes=Buffer.alloc(started.json().partBytes,37),put=await node.app.inject({method:'PUT',url:`/api/import-uploads/${id}/parts/0`,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes});assert.equal(put.statusCode,200,put.body);assert.deepEqual(put.json(),{part:0,bytes:bytes.length,hash:sha256(bytes)});
 await ageSession(directory,id);await node.app.close();node=await boot();
 const originalPart=join(directory,'import-uploads',id,'0');assert.deepEqual(readContentFile(originalPart),bytes);
 const next=await node.app.inject({method:'POST',url:'/api/import-uploads',headers,payload:{name:'generated-other.bin',sizeBytes:1}});assert.equal(next.statusCode,200,next.body);
 assert.equal(Object.keys((await session(directory,id)).parts).length,1);assert.deepEqual(readContentFile(originalPart),bytes);assert.deepEqual((await begin()).json().parts,[{part:0,bytes:bytes.length,hash:sha256(bytes)}]);
 const incomplete=await node.app.inject({method:'POST',url:`/api/import-uploads/${id}/commit`,headers});assert.equal(incomplete.statusCode,409,incomplete.body);
 const replay=await node.app.inject({method:'PUT',url:`/api/import-uploads/${id}/parts/0`,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes});assert.equal(replay.statusCode,200,replay.body);
 const tail=Buffer.alloc(23,85),last=await node.app.inject({method:'PUT',url:`/api/import-uploads/${id}/parts/1`,headers:{...headers,'content-type':'application/octet-stream'},payload:tail});assert.equal(last.statusCode,200,last.body);
 const committed=await node.app.inject({method:'POST',url:`/api/import-uploads/${id}/commit`,headers});assert.equal(committed.statusCode,200,committed.body);const archived=committed.json();assert.equal(archived.sizeBytes,manifest.sizeBytes);
 assert.equal(Object.keys((await session(directory,id)).parts).length,0);assert.equal(contentFileExists(originalPart),false);assert.equal((await session(directory,id)).fileId,archived.id);
 await ageSession(directory,id);await node.app.close();node=await boot();
 assert.equal((await begin()).json().fileId,archived.id);assert.equal((await node.app.inject({method:'POST',url:`/api/import-uploads/${id}/commit`,headers})).json().id,archived.id);
 const content=await node.app.inject({url:`/api/archived-files/${archived.id}/content`,headers});assert.equal(content.statusCode,200,content.body);assert.deepEqual(content.rawPayload,Buffer.concat([bytes,tail]));
 assert.equal((await node.store.db.get("SELECT count(*) n FROM items WHERE kind='archived_file'"))!.n,1);
});

test('a failed upload checkpoint retains acknowledged bytes and replays the same durable archive after restart',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-import-upload-checkpoint-'));let store=await openTestStore(directory),files=new ArchivedFileStore(store),uploads=new ImportUploads(store,files);
 t.after(async()=>{await uploads.close();await store.close();await rm(directory,{recursive:true,force:true});});
 const bytes=Buffer.from('Generated acknowledged input before checkpoint failure'),manifest={id:randomUUID(),name:'generated-checkpoint.txt',sizeBytes:bytes.length},started=uploads.begin(manifest);uploads.part(started.id,0,bytes);
 // Deny the checkpoint write after the PostgreSQL archive has committed.
 const path=sessionFile(directory,started.id);
 await chmod(path,0o400);
 try{await assert.rejects(uploads.commit(started.id),{code:'EACCES'});}finally{await chmod(path,0o600);}
 const archived=String((await store.db.get("SELECT id FROM items WHERE kind='archived_file'"))!.id);assert.deepEqual(await files.read(archived),bytes);assert.equal(uploads.begin(manifest).fileId,undefined);assert.equal(uploads.begin(manifest).parts.length,1);assert.deepEqual(readContentFile(join(directory,'import-uploads',started.id,'0')),bytes);
 await ageSession(directory,started.id);await uploads.close();await store.close();store=await openTestStore(directory);files=new ArchivedFileStore(store);uploads=new ImportUploads(store,files);
 uploads.begin({name:'generated-next.txt',sizeBytes:0});assert.equal(uploads.begin(manifest).parts.length,1);const saved=await uploads.commit(started.id);assert.equal(saved.id,archived);assert.deepEqual(await files.read(saved.id),bytes);assert.equal((await store.db.get("SELECT count(*) n FROM items WHERE kind='archived_file'"))!.n,1);assert.equal(Object.keys((await session(directory,started.id)).parts).length,0);assert.equal(contentFileExists(join(directory,'import-uploads',started.id,'0')),false);assert.equal((await uploads.commit(started.id)).id,saved.id);
});

for(const failure of ['receipt','filesystem'] as const)test(`owner HTTP retries ${failure} part cleanup through the real Web receipt consumer without another original upload`,async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-import-cleanup-')),config=join(directory,'mote.yaml'),token='generated-cleanup-retry-owner-12345678';
 await writeFile(config,JSON.stringify({version:1,revision:0,server:{profile:'test',token},storage:{dataDir:directory},models:{deployment:{model:''}},diagnostics:{level:'silent'}}),{mode:0o600});
 const boot=()=>buildApp(configurationFromFile(config),{backgroundWorker:false,agent:{configured:false,async query(){throw Error('No model in generated cleanup lifecycle');},async close(){}}});
 let node=await boot(),partDirectory='';t.after(async()=>{if(partDirectory)await chmod(partDirectory,0o700).catch(error=>{if(error.code!=='ENOENT')throw error;});await node.app.close();await rm(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+token},bytes=Buffer.from('Generated retained archive after '+failure+' cleanup failure'),name='generated-cleanup.bin';
 const started=await node.app.inject({method:'POST',url:'/api/import-uploads',headers,payload:{name,sizeBytes:bytes.length}});assert.equal(started.statusCode,200,started.body);const id=started.json().id;partDirectory=join(directory,'import-uploads',id);
 const put=await node.app.inject({method:'PUT',url:`/api/import-uploads/${id}/parts/0`,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes});assert.equal(put.statusCode,200,put.body);
 const acknowledged=await session(directory,id);
 await chmod(partDirectory,0o500);
 const failed=await node.app.inject({method:'POST',url:`/api/import-uploads/${id}/commit`,headers});assert.equal(failed.statusCode,500,failed.body);
 const receipt=(await session(directory,id));assert.ok(receipt.fileId);assert.deepEqual(receipt.parts,{});assert.equal(contentFileExists(join(partDirectory,'0')),true);
 const archived=await node.app.inject({url:`/api/archived-files/${receipt.fileId}/content`,headers});assert.equal(archived.statusCode,200,archived.body);assert.deepEqual(archived.rawPayload,bytes);
 await chmod(partDirectory,0o700);
 await node.app.close();
 if(failure==='receipt'){
  // An interrupted receipt cleanup used to leave a SQL part row next
  // to the committed ID. Reopen with that same durable transport state.
  assert.equal(Object.keys(acknowledged.parts).length,1);
  await writeFile(sessionFile(directory,id),JSON.stringify({...receipt,parts:acknowledged.parts}));
 }
 node=await boot();
 const {uploadImportFiles}=await import('../../web/src/plugins/intake/import-upload-scheduler.js'),original=new File([bytes],name),identities=new WeakMap<File,string>([[original,id]]),completed=new WeakMap<File,string>(),requests:string[]=[];
 t.mock.method(original,'slice',()=>assert.fail('a durable archive receipt must not reread or resend the original'));
 const api={request:async(path:string,init:RequestInit)=>{requests.push(path);assert.equal(init.method,'POST');const response=await node.app.inject({method:'POST',url:path,headers,...(init.body===undefined?{}:{payload:JSON.parse(String(init.body))})});assert.equal(response.statusCode,200,response.body);return response.json();}} as unknown as import('../../web/src/api.js').Api;
 assert.deepEqual(await uploadImportFiles(api,[original],identities,()=>{},undefined,completed),[receipt.fileId]);assert.equal(completed.get(original),receipt.fileId);assert.deepEqual(requests,['/api/import-uploads',`/api/import-uploads/${id}/commit`]);
 assert.equal(Object.keys((await session(directory,id)).parts).length,0);assert.equal(contentFileExists(join(partDirectory,'0')),false);assert.equal(contentFileExists(partDirectory),false);assert.equal((await node.store.db.get("SELECT count(*) n FROM items WHERE kind='archived_file'"))!.n,1);
 const replay=await node.app.inject({method:'POST',url:`/api/import-uploads/${id}/commit`,headers});assert.equal(replay.statusCode,200,replay.body);assert.equal(replay.json().id,receipt.fileId);assert.deepEqual((await node.app.inject({url:`/api/archived-files/${receipt.fileId}/content`,headers})).rawPayload,bytes);
 assert.deepEqual(await uploadImportFiles(api,[original],identities,()=>{},undefined,completed),[receipt.fileId]);assert.equal(requests.length,2,'only a successfully completed commit enters the local completed cache');
});

test('large browser commit cancellation keeps resumable parts and duplicate replays reuse the original',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-import-cancel-')),store=await openTestStore(directory),files=new ArchivedFileStore(store),uploads=new ImportUploads(store,files);t.after(async()=>{await uploads.close();await store.close();await rm(directory,{recursive:true,force:true});});
 const body=Buffer.alloc(8*1024*1024,83),start=uploads.begin({name:'generated-large.bin',sizeBytes:body.length});
 for(let part=0;part<2;part++)uploads.part(start.id,part,body.subarray(part*start.partBytes,(part+1)*start.partBytes));
 const controller=new AbortController(),pending=uploads.commit(start.id,controller.signal);await new Promise<void>(resolve=>setImmediate(resolve));controller.abort();await assert.rejects(pending,{name:'AbortError'});
 assert.equal(uploads.begin({id:start.id,name:'generated-large.bin',sizeBytes:body.length}).parts.length,2);assert.equal((await store.db.get("SELECT count(*) n FROM items WHERE kind='archived_file'"))!.n,0);assert.equal((await store.db.get('SELECT count(*) n FROM asset_pins'))!.n,0);
 const [first,second]=await Promise.all([uploads.commit(start.id),uploads.commit(start.id)]);assert.equal(first.id,second.id);assert.deepEqual(await files.read(first.id),body);
});

test('retained import jobs do not impose a lifetime admission quota',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-import-admission-')),store=await openTestStore(directory),files=new ArchivedFileStore(store),imports=new ImportStore(store,files,new SourceStore(store));
 t.after(async()=>{await imports.stop();await store.close();await rm(directory,{recursive:true,force:true});});
 const original=await files.put({name:'generated.txt',bytes:Buffer.from('Generated reusable original')});
 let latest:string|undefined;
 for(let i=0;i<1001;i++)latest=(await imports.create({name:`Generated import ${i}`,archivedFileIds:[original.id],processing:'automatic'})).id;
 assert.equal((await store.db.get("SELECT count(*) n FROM runtime_state WHERE starts_with(key,'import_job:')"))!.n,1001);
 assert.equal((await imports.get(latest!)).status,'queued');assert.deepEqual(await files.read(original.id),Buffer.from('Generated reusable original'));
});
