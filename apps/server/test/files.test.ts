import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {scanVectors} from '../src/vector-work.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {FILE_PART_BYTES,fileViewSchema,type FileRevision} from '@mote/shared';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {FileProcessing,type TranscriptionProvider} from '../src/file-processing.js';
import {buildApp} from '../src/app.js';
import {configurationFromFile} from '../src/config.js';
import {serializeConfigDocument} from '@mote/shared/config-file';

async function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'mote-files-'));const options={};const store=await openTestStore(dir);const sources=new SourceStore(store),files=new FileStore(store,sources);await sources.register({id:'phone',name:'Synthetic phone',kind:'local-files',deviceId:'phone',platform:'android',retention:'archive'});t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});return {dir,store,sources,files,options};}
const owner=()=>{};
function manifest(bytes:Buffer,revision='v1',previousRevision:string|null=null):FileRevision{return {sourceId:'phone',previousRevision,item:{externalId:'content://generated/recording',revision,observedAt:new Date().toISOString(),title:'合成录音.wav',kind:'file',layer:'original',text:'',mimeType:'audio/wav',deleted:false},relativePath:'calls/合成录音.wav',sizeBytes:bytes.length,sha256:sha256(bytes)};}
async function upload(files:FileStore,input:FileRevision,bytes:Buffer){const session=await files.begin(input,owner);for(let n=0;n<Math.ceil(bytes.length/FILE_PART_BYTES);n++)await files.part(session.uploadId,n,bytes.subarray(n*FILE_PART_BYTES,(n+1)*FILE_PART_BYTES),owner);return files.commit(session.uploadId,owner);}

test('original bytes resume after reconstruction, ACK loss and ranged reads',async t=>{
 const {store,sources,files}=await fixture(t),bytes=Buffer.alloc(FILE_PART_BYTES+100123,7),m=manifest(bytes);
 const begun=await files.begin(m,owner);await files.part(begun.uploadId,0,bytes.subarray(0,FILE_PART_BYTES),owner);
 await assert.rejects(files.commit(begun.uploadId,owner),{statusCode:409});
 const resumed=new FileStore(store,sources);assert.equal((await resumed.begin(m,owner)).uploadId,begun.uploadId);assert.equal((await resumed.upload(begun.uploadId,owner)).parts.length,1);
 await assert.rejects(async ()=>await resumed.part(begun.uploadId,0,Buffer.alloc(FILE_PART_BYTES,8),owner),{statusCode:409});
 await resumed.part(begun.uploadId,1,bytes.subarray(FILE_PART_BYTES),owner);const ack=await resumed.commit(begun.uploadId,owner);
 assert.equal(ack.sha256,sha256(bytes));assert.deepEqual(await resumed.commit(begun.uploadId,owner),ack);
 assert.deepEqual(Buffer.concat(await Array.fromAsync(resumed.bytes(ack.id))),bytes);assert.deepEqual(Buffer.concat(await Array.fromAsync(resumed.bytes(ack.id,FILE_PART_BYTES-20,FILE_PART_BYTES+20))),bytes.subarray(FILE_PART_BYTES-20,FILE_PART_BYTES+21));
 assert.deepEqual(readFileSync(join(resumed.objects,ack.sha256,'0.plain')),bytes.subarray(0,FILE_PART_BYTES));
 assert.equal((await store.list()).items.length,1);assert.equal((await resumed.list()).items.length,1);assert.equal(await store.prune('2099-01-01T00:00:00Z'),0);
 await assert.rejects(async ()=>await store.exportArchive(10000000),{statusCode:409});
 await resumed.sweep();await assert.rejects(async ()=>await resumed.upload(begun.uploadId,owner),{statusCode:404});
 const receipt=await resumed.begin(m,owner);assert.equal(receipt.ack?.id,ack.id);assert.equal(receipt.ack?.duplicate,true);
 assert.equal((await store.db.get('SELECT COUNT(*) n FROM file_uploads'))!.n,0);
});

test('an old incomplete upload survives sweep and a fresh Store before its completed transport is reclaimed',async t=>{
 const {dir,store,sources,files}=await fixture(t),bytes=Buffer.alloc(FILE_PART_BYTES+100123,13),input=manifest(bytes),begun=await files.begin(input,owner);
 await files.part(begun.uploadId,0,bytes.subarray(0,FILE_PART_BYTES),owner);
 await store.db.run("UPDATE file_uploads SET created_at=$1 WHERE id=$2", ['2000-01-01T00:00:00Z',begun.uploadId]);
 await files.sweep();assert.equal((await files.upload(begun.uploadId,owner)).parts.length,1);
 await store.close();const reopened=await openTestStore(dir),resumed=new FileStore(reopened,new SourceStore(reopened));
 try{
  await resumed.sweep();assert.equal((await resumed.begin(input,owner)).uploadId,begun.uploadId);
  assert.equal((await resumed.upload(begun.uploadId,owner)).parts.length,1);
  await resumed.part(begun.uploadId,1,bytes.subarray(FILE_PART_BYTES),owner);const ack=await resumed.commit(begun.uploadId,owner);
  await resumed.sweep();await assert.rejects(async ()=>await resumed.upload(begun.uploadId,owner),{statusCode:404});
  assert.deepEqual(Buffer.concat(await Array.fromAsync(resumed.bytes(ack.id))),bytes);
  assert.equal((await resumed.begin(input,owner)).ack?.id,ack.id);
 }finally{await reopened.close();}
});

test('real configuration and owner file intake default to archive, preserve source choices and retain old content across restart',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-central-retention-')),configFile=join(dir,'mote.yaml');
 writeFileSync(configFile,serializeConfigDocument({version:1,revision:0,server:{profile:'test',token:'generated-central-retention-owner'},storage:{dataDir:dir},models:{deployment:{model:''}},diagnostics:{level:'silent'}}),{mode:0o600});
 const start=()=>buildApp(configurationFromFile(configFile),{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No generated-fixture model calls');},close:async()=>{}}});
 let node=await start();t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
 const headers={authorization:'Bearer generated-central-retention-owner'},source={id:'phone',name:'Generated default source',kind:'local-files',deviceId:'phone',platform:'android'};
 const created=await node.app.inject({method:'POST',url:'/api/sources',headers,payload:source});assert.equal(created.statusCode,200,created.body);assert.equal(created.json().retention,'archive');
 for(const retention of ['snapshot','reference']){
  const selected={...source,id:'selected-'+retention,retention};
  assert.equal((await node.app.inject({method:'POST',url:'/api/sources',headers,payload:selected})).json().retention,retention);
  assert.equal((await node.app.inject({method:'POST',url:'/api/sources',headers,payload:{...source,id:selected.id}})).json().retention,retention,'default registration preserves an existing explicit choice');
 }
 const bytes=Buffer.from('Generated original retained without a Central age limit'),input=manifest(bytes);input.item.observedAt='2000-01-01T00:00:00Z';
 const begun=await node.app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers,payload:input});assert.equal(begun.statusCode,200,begun.body);
 const uploadId=begun.json().uploadId;
 assert.equal((await node.app.inject({method:'PUT',url:`/api/file-sync/v1/uploads/${uploadId}/parts/0`,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes})).statusCode,200);
 const committed=await node.app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${uploadId}/commit`,headers,payload:{}});assert.equal(committed.statusCode,200,committed.body);const id=committed.json().id;
 const noteId=randomUUID(),note=await node.app.inject({method:'POST',url:'/api/captures',headers,payload:{id:noteId,deviceId:'phone',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2000-01-01T00:00:00Z',durationMs:0,ocrText:'Generated old original note'}});assert.equal(note.statusCode,201,note.body);
 await node.store.measurePhysicalStorage();const status=(await node.app.inject({url:'/api/status',headers})).json();
 assert.equal('retentionDays' in status,false);assert.equal('maxBytes' in status.storage,false);assert.ok(status.storage.logicalBytes>bytes.length);assert.ok(status.storage.bytes>0);assert.ok(status.storage.asOf);assert.equal(status.storage.physicalPending,false);
 const configuration=(await node.app.inject({url:'/api/configuration',headers})).json(),keys=Object.keys(configuration.domains.find((domain:any)=>domain.id==='storage').effective);assert.ok(!keys.includes('maxStorageBytes'));assert.ok(!keys.includes('retentionDays'));assert.ok(keys.includes('maxExportBytes'));
 await node.app.close();node=await start();await node.files.sweep();
 assert.equal((await node.app.inject({url:`/api/files/${id}/content`,headers})).body,bytes.toString());
 assert.equal((await node.app.inject({url:`/api/captures/${noteId}`,headers})).json().ocrText,'Generated old original note');
 assert.equal((await node.sources.getSource('phone')).retention,'archive');assert.equal((await node.sources.getSource('selected-snapshot')).retention,'snapshot');assert.equal((await node.sources.getSource('selected-reference')).retention,'reference');
});

test('two source locations share bytes, source deletion retains archive and restoring content gets a new revision',async t=>{
 const {store,sources,files}=await fixture(t),bytes=Buffer.from('generated bytes');const first=await upload(files,manifest(bytes),bytes);
 await sources.register({id:'nas',name:'Synthetic NAS',kind:'local-files',deviceId:'nas',platform:'linux',retention:'archive'});
 await upload(files,{...manifest(bytes),sourceId:'nas'},bytes);assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM assets'))!.n,1);
 const deleted=manifest(bytes,'removed','v1');delete deleted.sha256;deleted.item.deleted=true;
 await files.revision(deleted,owner);assert.equal((await files.detail(first.id)).originMissing,true);assert.equal((await files.list()).items.length,2);assert.ok((await store.search({query:'合成录音'})).some(r=>r.id===first.id));
 const restored=await upload(files,manifest(bytes,'restored','removed'),bytes);assert.notEqual(restored.id,first.id);assert.equal((await files.detail(restored.id)).originMissing,false);
 assert.equal((await files.list()).items.length,2);assert.equal((await sources.history('phone',deleted.item.externalId)).length,3);
});

test('reference handles a huge external file without bytes or processing; version conflicts are rejected',async t=>{
 const {store,files}=await fixture(t);const m=manifest(Buffer.alloc(0));m.item.layer='reference';m.sizeBytes=10**12;delete m.sha256;
 const ack=await files.revision(m,owner);assert.equal((await files.detail(ack.id)).hasOriginal,false);assert.equal((await store.db.get("SELECT COUNT(*) AS n FROM pipeline_work_queue WHERE kind='file_job'"))!.n,0);
 assert.equal(readdirSync(files.objects).length,0);await assert.rejects(async ()=>await files.begin(m,owner));
 await assert.rejects(files.revision({...m,item:{...m.item,title:'conflict'}},owner),{statusCode:409});
 await assert.rejects(files.revision({...m,item:{...m.item,revision:'out-of-order'},previousRevision:'missing'},owner),{statusCode:409});
 await assert.rejects(files.revision({...m,item:{...m.item,text:'hidden body'}},owner));
});

test('processor builds timestamped layers and tail search, source removal retains them, forget blocks resurrection',async t=>{
 const {files,store,sources}=await fixture(t),bytes=Buffer.from('synthetic audio placeholder'),ack=await upload(files,manifest(bytes),bytes);let calls=0;
 const provider:TranscriptionProvider={transcribe:async()=>{calls++;return {durationMs:90000,segments:[{startMs:0,endMs:1000,text:'计划下周联系对方，并未完成。'},{startMs:89000,endMs:90000,text:'尾部校验：项目代号青杉，金额三百元。'}]};}};
 const processing=new FileProcessing(testScope(t),files,provider,async records=>({answer:`合成摘要 [${records[0].id}]`,citations:[{id:records[0].id}]}));t.after(()=>processing.close());await processing.runtime.ready;
 await processing.update({revision:processing.view().revision,settings:{...processing.view().settings,enabled:false,audioProcessor:'audio.http'},policy:fixtureFilePolicy({...processing.view().settings,enabled:false,audioProcessor:'audio.http'},processing.runtime.registry)});
 await processing.tick();assert.equal((await files.detail(ack.id)).job.state,'blocked');
 await processing.update({revision:processing.view().revision,settings:{...processing.view().settings,enabled:true,summarize:true},policy:fixtureFilePolicy({...processing.view().settings,enabled:true,summarize:true},processing.runtime.registry)});await processing.tick();
 assert.equal(calls,1);assert.equal((await files.detail(ack.id)).job.state,'succeeded');assert.equal((await files.detail(ack.id)).job.summary_state,'succeeded');
 const tail=await files.search({query:'青杉'});assert.equal(tail.length,1);assert.deepEqual((await files.search({query:'青杉 金额'})).map(r=>r.id),tail.map(r=>r.id));assert.deepEqual((await files.search({query:'青杉 三百元'})).map(r=>r.id),tail.map(r=>r.id));assert.equal((tail[0].fileEvidence as any).startMs,89000);assert.equal((await files.search({query:'青杉',deviceId:'other'})).length,0);
 const reader=new EvidenceReader(store,sources,files),typed=`CAPTURE:${ack.id.toUpperCase()}`;
 assert.deepEqual((await reader.chunks({id:typed})).map(r=>r.id),(await files.chunks(ack.id)).map(r=>r.id));
 assert.equal((await reader.chunks({id:typed,deviceId:'other'})).length,0);
 assert.equal((await reader.chunks({id:`memory:${ack.id}`})).length,0);
 assert.equal((await reader.sourceHistory({id:typed}))[0].id,ack.id);
 const deletion=manifest(bytes,'removed','v1');delete deletion.sha256;deletion.item.deleted=true;await files.revision(deletion,owner);assert.equal((await files.search({query:'青杉'})).length,1);
 await files.forget(ack.id);assert.equal((await files.evidence(tail.map(r=>r.id))).length,0);assert.equal((await files.search({query:'青杉'})).length,0);assert.equal((await store.db.get('SELECT count(*) AS n FROM item_chunks WHERE id=$1', [tail[0].id]))!.n,0);
 await assert.rejects(upload(files,manifest(bytes,'v3','removed'),bytes),{statusCode:410});
 assert.equal((await store.db.get("SELECT COUNT(*) AS n FROM item_outputs WHERE kind='file_artifact'"))!.n,0);
});

test('deleting a file while ASR is in flight cannot recreate derived content',async t=>{
 const {files,store}=await fixture(t),bytes=Buffer.from('race fixture'),ack=await upload(files,manifest(bytes),bytes);
 let release!:(v:any)=>void,started!:()=>void;const begun=new Promise<void>(r=>{started=r;});
 const processing=new FileProcessing(testScope(t),files,{transcribe:async()=>{started();return new Promise(r=>{release=r;});}});t.after(()=>processing.close());await processing.runtime.ready;
 await processing.update({revision:processing.view().revision,settings:{...processing.view().settings,enabled:true,audioProcessor:'audio.http'},policy:fixtureFilePolicy({...processing.view().settings,enabled:true,audioProcessor:'audio.http'},processing.runtime.registry)});
 const running=processing.tick();await begun;await files.forget(ack.id);release({durationMs:1000,segments:[{startMs:0,endMs:1000,text:'must disappear'}]});await running;
 assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM item_chunks WHERE artifact_id IS NOT NULL'))!.n,0);
});

test('processing settings never expose credentials or silently reuse them at another endpoint',async t=>{
 const {files}=await fixture(t),processing=new FileProcessing(testScope(t),files);t.after(()=>processing.close());await processing.runtime.ready;
 const initial=processing.view();await processing.update({revision:initial.revision,settings:{...initial.settings,apiKey:'synthetic-secret'},policy:fixtureFilePolicy({...initial.settings,apiKey:'synthetic-secret'},processing.runtime.registry)});
 assert.ok(!JSON.stringify(processing.view()).includes('synthetic-secret'));
 await assert.rejects(async ()=>await processing.update({revision:processing.view().revision,settings:{...processing.view().settings,endpoint:'https://example.test/transcribe',allowRemote:true},policy:fixtureFilePolicy({...processing.view().settings,endpoint:'https://example.test/transcribe',allowRemote:true},processing.runtime.registry)}),{statusCode:409});
 await assert.rejects(async ()=>await processing.update({revision:processing.view().revision,settings:{...processing.view().settings,endpoint:'http://example.test/transcribe',apiKey:null},policy:fixtureFilePolicy({...processing.view().settings,endpoint:'http://example.test/transcribe',apiKey:null},processing.runtime.registry)}));
});

test('HTTP binary ingest, authenticated playback cookie, range, unauthenticated denial and full client access and explicit source filters',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-file-http-')),configFile=join(dir,'mote.yaml');
 const token='generated-files-owner-token-1234567890';
 writeFileSync(configFile,serializeConfigDocument({version:1,revision:0,server:{profile:'test',token},storage:{dataDir:dir},models:{deployment:{model:''}},diagnostics:{level:'silent'}}),{mode:0o600});
 const config=configurationFromFile(configFile);
 const {app,connections}=await buildApp(config,{agent:{configured:false,query:async()=>{throw Error();},close:async()=>{}}});t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
 const headers={authorization:`Bearer ${token}`};
 const source=await app.inject({method:'POST',url:'/api/sources',headers,payload:{id:'phone',name:'Generated',kind:'local-files',deviceId:'phone',platform:'android',retention:'archive'}});
 assert.equal(source.statusCode,200,source.body);
 const bytes=Buffer.from('0123456789'),m=manifest(bytes);
 const started=await app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers,payload:m});assert.equal(started.statusCode,200,started.body);const session=started.json();
 assert.equal((await app.inject({method:'PUT',url:`/api/file-sync/v1/uploads/${session.uploadId}/parts/0`,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes})).statusCode,200);
 const committed=await app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${session.uploadId}/commit`,headers,payload:{}});assert.equal(committed.statusCode,200,committed.body);const ack=committed.json();
 const typedRef=ack.id;
 for(const suffix of ['', '/view','/chunks','/content']){
  assert.equal((await app.inject({url:`/api/files/${typedRef}${suffix}`,headers})).statusCode,200);
  assert.equal((await app.inject({url:`/api/files/${typedRef}${suffix}?deviceId=other`,headers})).statusCode,404);
 }
 const projected=await app.inject({url:`/api/files/${ack.id}/view`,headers});assert.equal(projected.statusCode,200);assert.equal(fileViewSchema.parse(projected.json()).captureId,ack.id);
 for(const scope of ['sourceId=other','before=2000-01-01T00%3A00%3A00Z'])assert.equal((await app.inject({url:`/api/files/${ack.id}/view?${scope}`,headers})).statusCode,404);
 assert.equal((await app.inject({url:`/api/files/${ack.id}/view?scope=selection`,headers})).statusCode,400,'an unrecognized selection cannot silently become an unscoped read');
 assert.equal((await app.inject({url:`/api/files/${encodeURIComponent('memory:'+ack.id)}`,headers})).statusCode,400);
 assert.equal((await app.inject(`/api/files/${ack.id}/content`)).statusCode,401);
 const playback=await app.inject({method:'POST',url:`/api/files/${ack.id}/playback`,headers,payload:{}});assert.equal(playback.statusCode,200);const cookie=String(playback.headers['set-cookie']).split(';')[0];
 const content=await app.inject({url:`/api/files/${ack.id}/content`,headers:{cookie,range:'bytes=2-5'}});assert.equal(content.statusCode,206);assert.equal(content.body,'2345');
 assert.equal((await app.inject({url:'/api/files',headers:{cookie}})).statusCode,401);
 const issue=async(deviceId:string)=>{const {invitation}=connections.invite({label:'Generated file scope',serverUrl:'http://127.0.0.1:57569',deviceId});return connections.redeem({code:invitation.code,deviceId,deviceName:'Generated',platform:'android'});};
 const phone=await issue('phone'),other=await issue('other');const phoneHeaders={authorization:`Bearer ${phone.token}`},otherHeaders={authorization:`Bearer ${other.token}`};
 const meetingSource={id:'phone-meeting',name:'Generated local meetings',kind:'local-meeting-recording',deviceId:'phone',platform:'android',retention:'archive',enabled:true};
 assert.equal((await app.inject({method:'POST',url:'/api/sources',headers:phoneHeaders,payload:meetingSource})).statusCode,200);
 // Meeting control is local owner UI only. A collector token cannot start,
 // stop or change policy through any Central route.
 assert.equal((await app.inject({method:'POST',url:'/api/meeting-recordings',headers:phoneHeaders,payload:{action:'start'}})).statusCode,404);
 const headUrl='/api/file-sync/v1/head?'+new URLSearchParams({sourceId:'phone',externalId:m.item.externalId});
 assert.deepEqual((await app.inject({url:headUrl,headers:phoneHeaders})).json(),{revision:'v1',forgotten:false});
 assert.equal((await app.inject({url:headUrl,headers:otherHeaders})).statusCode,200);
 assert.equal((await app.inject({url:`/api/files/${ack.id}`,headers:otherHeaders})).statusCode,200);
 assert.equal((await app.inject({url:`/api/file-sync/v1/uploads/${session.uploadId}`,headers:otherHeaders})).statusCode,200);
 assert.equal((await app.inject({url:'/api/files',headers:otherHeaders})).json().items.length,1);
 assert.equal((await app.inject({method:'PUT',url:'/api/file-processing',headers:phoneHeaders,payload:{}})).statusCode,400);
 const grant=await app.inject({method:'POST',url:`/api/files/${ack.id}/playback`,headers:phoneHeaders,payload:{}});assert.equal(grant.statusCode,200);
 await connections.revoke(phone.credentialId);
 assert.equal((await app.inject({url:`/api/files/${ack.id}/content`,headers:{cookie:String(grant.headers['set-cookie']).split(';')[0]}})).statusCode,401);
 const removed=await app.inject({method:'DELETE',url:`/api/files/${ack.id}`,headers});
 assert.equal(removed.statusCode,200,removed.body);
 assert.equal((await app.inject({url:`/api/files/${ack.id}/content`,headers:{cookie}})).statusCode,401);
 assert.equal((await app.inject({url:`/api/files/${ack.id}/content`,headers})).statusCode,404);assert.equal((await app.inject({url:`/api/files/${ack.id}/view`,headers})).statusCode,404);
 assert.deepEqual((await app.inject({url:headUrl,headers})).json(),{revision:'v1',forgotten:false});
 assert.equal((await app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers,payload:m})).statusCode,410,'history deletion rejects old retries without suppressing every future revision');
});

test('reference manifests are metered and a PostgreSQL write failure does not publish a revision',async t=>{
 const {store,files,options}=await fixture(t);const m=manifest(Buffer.alloc(0));m.item.layer='reference';delete m.sha256;
 const ack=await files.revision(m,owner),before=await store.logicalBytes();
 const recover=await rejectPgWrites(store,'file_control_state','INSERT','file_version');
 await assert.rejects(files.revision({...m,previousRevision:'v1',item:{...m.item,revision:'v2'}},owner),/Generated PostgreSQL write failure/);
 assert.equal((await files.list()).items[0].captureId,ack.id);assert.equal(await store.logicalBytes(),before);
 assert.ok(Number((await store.db.get("SELECT length((metadata_json->'manifest')::text) n FROM file_control_state WHERE kind='file_version'"))!.n)>0);await recover();await files.revision({...m,previousRevision:'v1',item:{...m.item,revision:'v2'}},owner);assert.equal((await files.list()).items[0].item.revision,'v2');
});

test('changing a processing provider during a job requeues it and rejects the old derived output; silence is valid',async t=>{
 const {files,store}=await fixture(t),bytes=Buffer.from('provider change'),ack=await upload(files,manifest(bytes),bytes);
 let release!:(v:any)=>void,started!:()=>void;const begun=new Promise<void>(r=>{started=r;});let first=true;
 const processing=new FileProcessing(testScope(t),files,{transcribe:async()=>{if(first){first=false;started();return new Promise(r=>{release=r;});}return {durationMs:1000,segments:[]};}});t.after(()=>processing.close());await processing.runtime.ready;
 const update=async (endpoint=processing.view().settings.endpoint)=>await processing.update({revision:processing.view().revision,settings:{...processing.view().settings,enabled:true,audioProcessor:'audio.http',endpoint},policy:fixtureFilePolicy({...processing.view().settings,enabled:true,audioProcessor:'audio.http',endpoint},processing.runtime.registry)});await update();
 const running=processing.tick();await begun;await update('http://127.0.0.1:9010/transcribe');release({durationMs:1000,segments:[{startMs:0,endMs:1000,text:'superseded output'}]});await running;
 assert.ok(['waiting','running','succeeded'].includes((await files.detail(ack.id)).job.state),'the new definition is queued or has already advanced through the shared engine');assert.equal((await files.chunks(ack.id)).length,0);for(const until=Date.now()+5000;Date.now()<until&&(await files.detail(ack.id)).job.state!=='succeeded';){await processing.tick();if((await files.detail(ack.id)).job.state!=='succeeded')await new Promise(r=>setTimeout(r,25));}
 assert.equal((await files.detail(ack.id)).job.state,'succeeded',JSON.stringify({job:(await files.detail(ack.id)).job,steps:await store.db.all('SELECT kind,state,attempts,error FROM jobs')}));assert.equal((await files.chunks(ack.id)).length,0);
});

test('file digest mismatch never creates an archive or ACK',async t=>{
 const {files}=await fixture(t),bytes=Buffer.from('expected bytes'),input=manifest(bytes),session=await files.begin(input,owner);
 await files.part(session.uploadId,0,Buffer.alloc(bytes.length,42),owner);
 await assert.rejects(files.commit(session.uploadId,owner),{statusCode:409});assert.equal((await files.upload(session.uploadId,owner)).ack,null);assert.equal((await files.list()).items.length,0);
});

test('derived semantic index respects device/app bounds and disappears with its file',async t=>{
 const {files,store}=await fixture(t),bytes=Buffer.from('generated vector input'),ack=await upload(files,manifest(bytes),bytes);
 const processing=new FileProcessing(testScope(t),files,{transcribe:async()=>({durationMs:1000,segments:[{startMs:0,endMs:1000,text:'A planned visit; attendance unknown.'}]})});t.after(()=>processing.close());await processing.runtime.ready;
 await processing.update({revision:processing.view().revision,settings:{...processing.view().settings,enabled:true,audioProcessor:'audio.http'},policy:fixtureFilePolicy({...processing.view().settings,enabled:true,audioProcessor:'audio.http'},processing.runtime.registry)});await processing.tick();const chunk=(await files.chunks(ack.id))[0];
 assert.equal((await files.pendingIndex('fixture-vector')).length,1);await files.indexed(chunk.id,[1,0,0],'fixture-vector');assert.equal((await files.pendingIndex('fixture-vector')).length,0);
 const search=async(args:Parameters<FileStore['vectorQuery']>[1])=>{const query=files.vectorQuery('fixture-vector',args);if(!query)return [];return (await scanVectors({db:store.db,queries:[query],vector:[1,0,0],limit:30},AbortSignal.timeout(10000)))[0].candidates;};
 assert.equal((await search({deviceId:'phone'}))[0].id,chunk.id);assert.equal((await search({deviceId:'other'})).length,0);
 assert.equal((await search({appId:'other'})).length,0);assert.equal((await files.search({query:'planned',appId:'other'})).length,0);
 await files.forget(ack.id);assert.equal((await search({})).length,0);
});
