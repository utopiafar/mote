import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {gunzipSync} from 'node:zlib';
import Fastify from 'fastify';
import {EvidenceStore} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {vaultStorageRoutes} from '../src/plugins/vault-storage-routes.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-portable-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  const sources=new SourceStore(store),materials=new MaterialStore(store),files=new FileStore(store,sources);
  const archivedFiles=new ArchivedFileStore(store);
  const diagnostics=new ServerDiagnostics({directory:dir,enabled:false});
  const app=Fastify();
  t.after(async()=>{await app.close();await diagnostics.close();await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  vaultStorageRoutes({archivedFiles,files,diagnostics,store,config:{dataDir:dir,maxExportBytes:2000000}}).mount(app);
  return {store,sources,materials,files,archivedFiles,app};
}
async function sample(t:import('node:test').TestContext){
  const f=await setup(t);
  const {sources,materials,archivedFiles,store,files}=f;
  const sourceId='generated',externalId='decision',text='Generated travel policy',capturedAt='2026-09-15T00:00:00Z';
  await sources.register({id:sourceId,kind:'upload',platform:'import',name:'Generated',deviceId:'generated',retention:'archive',enabled:true});
  const {id}=await sources.upsert(sourceId,{externalId,revision:'1',observedAt:capturedAt,title:'Generated decision',kind:'message',layer:'original',text});
  const file=await archivedFiles.put({name:'generated.txt',bytes:Buffer.from('Synthetic attachment')});
  await archivedFiles.attach(id,[file.id]);
  const material=await materials.publish({id:materialId(sourceId,externalId),kind:'mote.message',schemaVersion:1,title:'Decision',
    origin:{sourceId,externalId,firstAt:capturedAt,lastAt:capturedAt},
    members:[{id,kind:'capture',ref:'capture:'+id}],blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:[id]}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  const memories=new EvidenceReader(store,sources,files).memories;
  const claim={title:'Generated constraint',statement:text,uncertainty:'Project scoped',evidenceIds:[id],evidence:[{id,quote:text}],
    admission:{layer:'memory',reason:'Project constraint for future scheduling',scope:'Generated project',attribution:'user'}};
  const memory=(await memories.extract({answer:JSON.stringify({memories:[claim]}),citations:[{id,capturedAt,appName:'Generated',excerpt:text}],trace:[],runId:randomUUID()},'generated')).items[0];
  assert.ok(memory);
  return {...f,id,file,material,memory,text};
}

test('portable v2 HTTP transfer replays once, retains proof and bytes and keeps restored sources and model work inactive',async t=>{
  const source=await sample(t),target=await setup(t);
  const response=await source.app.inject({url:'/api/export'});
  assert.equal(response.statusCode,200,response.body);
  const payload=response.json();
  assert.equal(payload.version,2);
  assert.equal(payload.captures[0].id,source.id);
  assert.equal(payload.materials.heads.length,1);
  for(const imported of [1,0]){
    const result=await target.app.inject({method:'POST',url:'/api/import',payload});
    assert.equal(result.statusCode,200,result.body);
    assert.deepEqual(result.json(),{imported,duplicates:1-imported});
  }
  assert.equal((await target.sources.getSource('generated')).enabled,false);
  assert.equal((await target.materials.get(source.material.id))?.ref,source.material.ref);
  assert.deepEqual(await target.materials.evidenceIds(source.material.ref),await source.materials.evidenceIds(source.material.ref));
  assert.deepEqual(await target.store.evidence([source.id]),[]);
  await target.sources.update('generated',{enabled:true});
  assert.equal((await target.materials.read(source.material.ref)).text.trim(),source.text);
  assert.equal((await target.archivedFiles.read(source.file.id)).toString(),'Synthetic attachment');
  assert.equal((await target.store.db.get("SELECT json->>'staleReason' reason FROM memories WHERE id=$1",[source.memory.id]))?.reason,'restored_archive');
  assert.equal((await target.store.db.get('SELECT count(*) n FROM jobs'))?.n,0);
});

test('checksum, proof and late conflict failures leave no partially restored source, capture, attachment or memory',async t=>{
  const source=await sample(t),target=await setup(t);
  const archive=await source.store.exportArchive(2000000);
  await assert.rejects(source.store.exportArchive(20),{statusCode:413});
  assert.ok(archive.materials);
  await assert.rejects(target.store.importArchive({...archive,materials:{...archive.materials,checksum:'0'.repeat(64)}}),/checksum/);
  const bad=structuredClone(archive);
  bad.sourceVersions[0].hash='f'.repeat(64);
  await assert.rejects(target.store.importArchive(bad),/checksum/);
  await target.store.db.exec(`CREATE FUNCTION fail_memory() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'late conflict'; END $$;
    CREATE TRIGGER generated_conflict BEFORE INSERT ON memories FOR EACH ROW EXECUTE FUNCTION fail_memory()`);
  await assert.rejects(target.store.importArchive(archive),/late conflict/);
  for(const table of ['items','memories','material_state','sources','evidence_links','changes','assets']){
    assert.equal((await target.store.db.get('SELECT count(*) n FROM '+table))?.n,0,table);
  }
});

test('bundle modes separate metadata from bytes and omit private settings',async t=>{
  const {store,app}=await sample(t);
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES ('generated-config','private-setting-marker')");
  for(const mode of ['metadata','data']){
    const result=await app.inject({url:'/api/export-bundle?mode='+mode});
    assert.equal(result.statusCode,200,result.statusCode===200?'':result.body);
    const tar=gunzipSync(result.rawPayload).toString();
    assert.match(tar,/Generated travel policy/);
    assert.doesNotMatch(tar,/private-setting-marker/);
    assert.equal(tar.includes('Synthetic attachment'),mode==='data');
  }
});

test('a source pause during byte hydration fences a prepared bundle before delivery',async t=>{
  const {app,sources,archivedFiles}=await sample(t);
  const original=archivedFiles.read.bind(archivedFiles);
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  archivedFiles.read=async id=>{
    const bytes=await original(id);
    entered.resolve();
    await resume.promise;
    return bytes;
  };
  const request=app.inject({url:'/api/export-bundle?mode=data'}).then(result=>result);
  await Promise.race([entered.promise,request.then(result=>assert.fail('unexpected response '+result.statusCode))]);
  try{await sources.update('generated',{enabled:false});}finally{resume.resolve();}
  const result=await request;
  assert.equal(result.statusCode,409);
  assert.doesNotMatch(result.body,/Synthetic attachment|Generated travel policy/);
});

test('deleted memory lineage survives portable restore and a repeated import',async t=>{
  const source=await sample(t),target=await setup(t);
  const memories=new EvidenceReader(source.store,source.sources,source.files).memories;
  await memories.delete(source.memory.id);
  const transfer=await source.store.exportArchive(2000000);
  assert.equal(transfer.memoryDeletions.length,1);
  await target.store.importArchive(transfer);
  await target.store.importArchive(transfer);
  assert.equal((await target.store.db.get('SELECT count(*) n FROM memory_deletions'))?.n,1);
  assert.equal((await target.store.db.get("SELECT count(*) n FROM evidence_links WHERE owner_type='memory_deletion'"))?.n,1);
});

test('concurrent local task creation and edits preserve the single request receipt across transfer',async t=>{
  const {TodoStore}=await import('../src/todos.js');
  const source=await setup(t),target=await setup(t);
  const tasks=new TodoStore(source.store);
  const input={id:randomUUID(),title:'Generated reminder'};
  const [one,two]=await Promise.all([tasks.create(input),tasks.create(input)]);
  assert.deepEqual(one,two);
  await assert.rejects(tasks.create({...input,title:'Other'}),/conflict/);
  const edits=await Promise.allSettled(['First','Second'].map(title=>tasks.update(one.id,{version:1,title})));
  assert.equal(edits.filter(item=>item.status==='fulfilled').length,1);
  const latest=await tasks.get(one.id);
  assert.equal(latest.version,2);
  const archive=await source.store.exportArchive(2000000);
  await target.store.importArchive(archive);
  await target.store.importArchive(archive);
  const mirror=new TodoStore(target.store);
  assert.deepEqual((await mirror.page({limit:1})).items,[latest]);
  assert.deepEqual(await mirror.create(input),latest);
});
