import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {MaterialStore} from '../src/materials.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';
import {createProcessingServices,type ProcessingServicesDependencies} from '../src/plugins/processing-services.js';
import {fileProcessingSchema} from '@mote/shared';

const token='generated-prc01-owner',headers={authorization:`Bearer ${token}`};
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}});
const record=(text='Generated processing plugin evidence')=>({id:randomUUID(),deviceId:'generated-prc01-device',deviceName:'Generated fixture',platform:'import',capturedAt:'2026-11-01T00:00:00Z',durationMs:0,source:'note' as const,appName:'Fixture',ocrText:text,privacy:{excluded:false,redacted:false,mode:'none'}});
const fileRecipes=[{id:'mote.file-extraction',version:'1'},{id:'mote.audio-dialogue',version:'2'},{id:'mote.audio-dialogue',version:'4'}];
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])):value;
const fixtureFingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)??'null').digest('hex');

test('processing disables without admitting writes, drains accepted work and re-enables one durable runtime',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-prc01-lifecycle-'));
  let node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No model in generated fixture');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const source=record(),calls:{id:string}[]=[];
  await node.store.ingest(source);
  let release!:()=>void,entered!:()=>void;
  const held=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
  node.workflows.registry.register({id:'generated.prc01-lifecycle',version:'1',lane:'extract',async process(){calls.push({id:'accepted'});entered();await held;return [{kind:'text',text:'Generated accepted output',metadata:{}}];}});
  const accepted=await node.app.inject({method:'POST',url:'/api/processing/workflows',headers,payload:{steps:[{name:'one',processor:'generated.prc01-lifecycle',inputs:[source.id]}]}});
  assert.equal(accepted.statusCode,202,accepted.body);
  const id=(accepted.json() as {one:string}).one;
  const running=node.processingServices.tick();
  await started;
  node.processingServices.quiesce('disabled');
  assert.equal(node.processingServices.port.phase,'quiescing');
  const rejected=await node.app.inject({method:'POST',url:'/api/processing/workflows',headers,payload:{steps:[{name:'two',processor:'generated.prc01-lifecycle',inputs:[source.id]}]}});
  assert.equal(rejected.statusCode,503,rejected.body);
  await assert.rejects(async ()=>await node.workflows.enqueue([{name:'two',processor:'generated.prc01-lifecycle',inputs:[source.id]}]),{statusCode:503});
  assert.equal((await node.app.inject({url:'/api/processing',headers})).statusCode,200,'accepted receipts stay readable while quiescing');
  // Re-enabling must not install a second handler or poll: the stopped
  // activation reuses the same runtime, registry and durable job rows.
  let registrations=0;const register=node.executor.register.bind(node.executor);
  node.executor.register=((handler:Parameters<ExecutionEngine['register']>[0])=>{registrations++;return register(handler);}) as ExecutionEngine['register'];
  const stopping=node.processingServices.stop('disabled');
  let settled=false;void stopping.then(()=>settled=true);await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(settled,false,'stop drains the accepted poll before answering');
  release();await Promise.all([running,stopping]);
  assert.deepEqual(calls,[{id:'accepted'}]);
  assert.equal((await node.workflows.engine.get(id))?.state,'succeeded','accepted work commits during drain');
  assert.equal(node.processingServices.port.phase,'stopped');
  assert.equal((await node.app.inject({url:'/api/processing',headers})).statusCode,503);
  assert.deepEqual(node.processing.runtime.registry.list(),[],'stopping withdraws the file processor contributions');
  assert.deepEqual(node.processing.runtime.recipes.list(),{recipes:[],stages:[]},'stopping withdraws the file recipes');
  assert.throws(()=>node.processing.runtime.outputs.get({id:'mote.cleaned-dialogue',version:'1'}),{statusCode:409},'stopping withdraws the cleanup output');
  assert.equal(node.processing.runtime.imageRecipes.list().recipes.length,1,'image recipes belong to the still-active image plugin');
  assert.equal(node.processing.runtime.imageRecipes.list().stages.length,2,'stopping processing does not withdraw image stages');
  await node.processingServices.start();
  assert.equal(registrations,0,'re-enable reuses the one activation handler set');
  assert.equal(node.processingServices.port.phase,'active');
  assert.deepEqual(node.processing.runtime.registry.list().map(processor=>processor.id),['audio.http','audio.local-dialogue','text.utf8','document.generic','image.http','audio.diarize'],'re-enable installs exactly one current processor set');
  assert.deepEqual(node.processing.runtime.recipes.list().recipes.map(({id,version})=>({id,version})),fileRecipes,'re-enable installs each file recipe once');
  assert.deepEqual(node.processing.runtime.recipes.list().stages,[{id:'mote.extract',version:'1'},{id:'mote.diarize',version:'1'},{id:'mote.align',version:'2'},{id:'mote.turns',version:'1'},{id:'mote.funasr-align',version:'2'},{id:'mote.transcript-cleanup',version:'1'}],'re-enable installs each file stage once');
  assert.equal(node.processing.runtime.outputs.get({id:'mote.cleaned-dialogue',version:'1'}).kind,'dialogue','re-enable restores the cleanup output');
  assert.equal(node.processing.runtime.imageRecipes.list().recipes.length,1,'re-enable still has exactly one image recipe');
  assert.equal(node.processing.runtime.imageRecipes.list().stages.length,2,'re-enable still has exactly one copy of each image stage');
  await node.processingServices.start();
  assert.deepEqual(node.processing.runtime.recipes.list().recipes.map(({id,version})=>({id,version})),fileRecipes,'an active start is idempotent');
  const reopened=await node.app.inject({url:'/api/processing',headers});
  assert.equal(reopened.statusCode,200,reopened.body);
  assert.ok((reopened.json() as {jobs:{id:string;state:string}[]}).jobs.some(job=>job.id===id&&job.state==='succeeded'));
  const second=await node.app.inject({method:'POST',url:'/api/processing/workflows',headers,payload:{steps:[{name:'next',processor:'generated.prc01-lifecycle',inputs:[source.id],config:{attempt:2}}]}});
  assert.equal(second.statusCode,202,second.body);
  await node.processingServices.tick();
  assert.equal(calls.length,2,'the durable registry receives new work after re-enable');
  await node.app.close();
  node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No model in generated fixture');},close:async()=>{}}});
  const restarted=await node.app.inject({url:'/api/processing',headers});
  assert.equal(restarted.statusCode,200,restarted.body);
  assert.ok((restarted.json() as {jobs:{id:string;state:string}[]}).jobs.some(job=>job.id===id&&job.state==='succeeded'),'the same profile keeps the committed receipt');
  await node.app.close();
});

test('a component epoch change during processing blocks the old output and a new definition retries',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-prc01-epoch-'));
  const node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No model in generated fixture');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const source=record(),outputs:string[]=[];
  await node.store.ingest(source);
  let release!:()=>void,entered!:()=>void;
  const held=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
  const revoke=node.workflows.registry.register({id:'generated.prc01-epoch',version:'1',lane:'extract',async process(){entered();await held;return [{kind:'text',text:'Generated obsolete output',metadata:{}}];}});
  const accepted=await node.app.inject({method:'POST',url:'/api/processing/workflows',headers,payload:{steps:[{name:'one',processor:'generated.prc01-epoch',inputs:[source.id]}]}});
  assert.equal(accepted.statusCode,202,accepted.body);
  const id=(accepted.json() as {one:string}).one,running=node.processingServices.tick();
  await started;
  revoke();
  node.workflows.registry.register({id:'generated.prc01-epoch',version:'1',lane:'extract',async process(){outputs.push('v2');return [{kind:'text',text:'Generated replacement output',metadata:{}}];}});
  release();await running;
  const blocked=(await node.workflows.engine.get(id))!;
  assert.equal(blocked.state,'blocked',blocked.error);
  const row=(await node.store.db.get('SELECT payload_json::text AS json FROM jobs WHERE id=$1', [id]))!;
  assert.deepEqual(JSON.parse(String(row.json)).outputs,[],'the retired component cannot commit');
  assert.equal((await node.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='ctx_artifact'"))!.n,0);
  await node.workflows.retry(id);await node.processingServices.tick();
  assert.equal((await node.workflows.engine.get(id))?.state,'succeeded');
  assert.deepEqual(outputs,['v2']);
  assert.equal((await node.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='ctx_artifact' AND metadata_json->>'processor'='generated.prc01-epoch'"))!.n,1);
});

test('a mid-prepare failure releases the borrowed engine handlers, vault transaction and timers',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-prc01-prepare-')),store=await openTestStore(directory),sources=new SourceStore(store),files=new FileStore(store,sources),engine=new ExecutionEngine(store),materials=new MaterialStore(store);
  const originalSetInterval=globalThis.setInterval,originalClearInterval=globalThis.clearInterval;
  let created=0,cleared=0;const timers=new Set<ReturnType<typeof setInterval>>();
  globalThis.setInterval=((handler:TimerHandler,timeout?:number,...args:unknown[])=>{const handle=originalSetInterval(handler,timeout,...args);timers.add(handle);created++;return handle;}) as typeof setInterval;
  globalThis.clearInterval=((handle:ReturnType<typeof setInterval>)=>{if(timers.delete(handle))cleared++;return originalClearInterval(handle);}) as typeof clearInterval;
  const dependencies={
    store,files,configService:undefined,diagnostics:undefined,executor:engine,backendContext:undefined,materials,
    sourcePipelines:{setProductConsumer(){},options:()=>({consumers:[]})},mediaAssets:undefined,
    plugins:[],modelAuthority:undefined,analyze:undefined,
    analysisSnapshot:()=>({settings:fileProcessingSchema.parse({}),identity:{kind:'profile',id:'generated'}}),analysisRevision:()=>0,
    semanticFingerprint:()=>'generated',
  } as unknown as ProcessingServicesDependencies;
  const platform=createProcessingServices(dependencies);
  // The schema is installed by the store. Fail the real prepare-time policy
  // publication to exercise cleanup after workflow registration.
  await store.db.exec(`CREATE FUNCTION fail_policy() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Generated policy publication failure'; END $$;
    CREATE TRIGGER fail_prepare BEFORE INSERT ON runtime_state FOR EACH ROW
      WHEN (NEW.key='image-file-policy-effective') EXECUTE FUNCTION fail_policy()`);
  try{
    await assert.rejects(platform.prepare(testScope(t)),/Generated policy publication failure/);
    assert.equal(store.db.inTransaction,false,'a failed prepare leaves no open transaction');
    assert.throws(()=>platform.workflows,{statusCode:503});
    assert.throws(()=>platform.processing,{statusCode:503});
    assert.equal(created,cleared,'no timer is left behind');
    await store.db.exec('DROP TRIGGER fail_prepare ON runtime_state; DROP FUNCTION fail_policy()');
    const reopened=new ProcessingRuntime(store,[],{},Date.now,engine,materials,testScope(t));
    await reopened.ready;
    await reopened.close();
  }finally{
    globalThis.setInterval=originalSetInterval;globalThis.clearInterval=originalClearInterval;
    await platform.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});
  }
});

test('a duplicate processor contribution fails prepare and leaves no partial capability behind',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-prc02-duplicate-')),store=await openTestStore(directory),sources=new SourceStore(store),files=new FileStore(store,sources),engine=new ExecutionEngine(store),materials=new MaterialStore(store);
  const duplicate={id:'text.utf8',version:'99',name:'Generated duplicate',stage:'extract' as const,mediaTypes:['text/'],process:async()=>({durationMs:0,segments:[]})};
  const dependencies={
    store,files,configService:undefined,diagnostics:undefined,executor:engine,backendContext:undefined,materials,
    sourcePipelines:{setProductConsumer(){},options:()=>({consumers:[]})},mediaAssets:undefined,
    plugins:[],contributions:[{id:'generated.duplicate-processor',processors:[duplicate]}],modelAuthority:undefined,analyze:undefined,
    analysisSnapshot:()=>({settings:fileProcessingSchema.parse({}),identity:{kind:'profile',id:'generated'}}),analysisRevision:()=>0,
    semanticFingerprint:()=>'generated',
  } as unknown as ProcessingServicesDependencies;
  const failed=createProcessingServices(dependencies);
  try{
    await assert.rejects(failed.prepare(testScope(t)),/duplicate file processor/i);
    assert.equal(failed.port.phase,'disposed');
    assert.throws(()=>failed.processing,{statusCode:503});
    const clean=createProcessingServices({...dependencies,contributions:[]});
    await clean.prepare(testScope(t));
    assert.equal(clean.processing.runtime.registry.get('text.utf8').version,'3','the built-in definition was never replaced');
    assert.deepEqual(clean.processing.runtime.recipes.list().recipes.map(({id,version})=>({id,version})),fileRecipes,'the failed contribution left no recipe behind');
    await clean.close();
  }finally{
    await failed.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});
  }
});

test('a real file recipe output and processor declaration bind one product name, kind, revision and config fingerprint',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-prc01-contract-'));
  const node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No model in generated fixture');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.sources.register({id:'generated-prc01-source',name:'Generated source',kind:'local-files',deviceId:'generated-prc01-device',platform:'android',retention:'archive'});
  const bytes=Buffer.from('Generated recipe text with a real transcript.'),manifest={sourceId:'generated-prc01-source',item:{externalId:'generated-recipe.txt',revision:'1',observedAt:'2026-11-01T00:00:00Z',title:'Generated recipe.txt',kind:'file' as const,layer:'original' as const,text:'',mimeType:'text/plain',deleted:false},relativePath:'generated-recipe.txt',sizeBytes:bytes.length,sha256:sha256(bytes)};
  const session=await node.files.begin(manifest,()=>{});await node.files.part(session.uploadId,0,bytes,()=>{});const ack=await node.files.commit(session.uploadId,()=>{});
  let detail=await node.files.detail(ack.id);
  for(let attempt=0;attempt<20&&detail.job?.state!=='succeeded';attempt++){await node.processingServices.tick();detail=await node.files.detail(ack.id);}
  assert.equal(detail.job?.state,'succeeded',JSON.stringify(detail.job));
  const transcript=detail.artifacts.find(artifact=>artifact.kind==='text');
  assert.ok(transcript);
  const recipe=node.processing.runtime.recipes.resolve({id:'mote.file-extraction',version:'1'},{semanticTurns:false});
  assert.equal(recipe.recipe.output,'extract');
  const decoded=node.processing.runtime.outputs.decode({id:'mote.transcript',version:'2'},(await node.processing.artifact(transcript!.id)).transcript);
  assert.equal(decoded.kind,'text');
  assert.deepEqual(decoded.type,{id:'mote.transcript',version:'2'});
  assert.match(decoded.transcript.segments.map(segment=>segment.text).join(''),/Generated recipe text/);
  const note=record('Generated archived segment from the real recipe source'),noteId=note.id;
  await node.store.ingest(note);
  await node.store.archive.aggregate(32);
  const segment=await node.store.db.get("SELECT id FROM item_outputs WHERE kind='ctx_artifact' AND metadata_json->>'kind'='segment' AND metadata_json#>>'{metadata,entries,0,ids,0}'=$1", [noteId]) as {id:string}|undefined;
  assert.ok(segment,'the archived evidence became a real segment');
  const revision=(await node.store.archive.revision(segment!.id))!;
  node.workflows.registry.register({id:'generated.prc01-contract',version:'1',lane:'aggregate',produces:[{key:'generated.product',kind:'text'}],async process(input){
    assert.equal(input.artifacts[0]?.outputs[0]?.id,segment!.id,'the declared recipe output is the exact input revision');
    return [{kind:'text',text:'Generated consumer output',metadata:{productKey:'generated.product',schemaVersion:1}}];
  }});
  const configValue={fixture:'generated-prc01'};
  const accepted=await node.app.inject({method:'POST',url:'/api/processing/workflows',headers,payload:{steps:[{name:'one',processor:'generated.prc01-contract',artifactInputs:[{id:segment!.id,revision}],config:configValue}]}});
  assert.equal(accepted.statusCode,202,accepted.body);
  const id=(accepted.json() as {one:string}).one;
  await node.processingServices.tick();
  await node.workflows.engine.drain([id]);
  const view=(await node.workflows.view()).jobs.find(job=>job.id===id)!;
  assert.equal(view.state,'succeeded');
  assert.equal(view.outputs.length,1);
  const outputId=view.outputs[0]!;
  const artifact=(await node.store.archive.get(outputId))!;
  assert.equal(artifact.kind,'text');
  assert.equal(artifact.metadata.productKey,'generated.product');
  assert.equal(artifact.revision,await node.store.archive.revision(outputId));
  assert.equal(artifact.configFingerprint,fixtureFingerprint(canonical(configValue)));
  assert.equal(view.products?.['generated.product'],outputId,'the declared product name maps to the committed revision');

  node.workflows.registry.register({id:'generated.prc01-mismatch',version:'1',lane:'aggregate',produces:[{key:'generated.product',kind:'text'}],async process(){return [{kind:'image-text',text:'Generated mismatched output',metadata:{productKey:'generated.product'}}];}});
  const mismatched=await node.app.inject({method:'POST',url:'/api/processing/workflows',headers,payload:{steps:[{name:'bad',processor:'generated.prc01-mismatch',inputs:[],artifactInputs:[{id:segment!.id,revision}]}]}});
  assert.equal(mismatched.statusCode,202,mismatched.body);
  const badId=(mismatched.json() as {bad:string}).bad;
  await node.processingServices.tick();
  await node.workflows.engine.drain([badId]);
  const failed=(await node.workflows.engine.get(badId))!;
  assert.equal(failed.state,'failed');assert.equal(failed.error,'product_contract_mismatch');
  assert.equal((await node.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='ctx_artifact' AND metadata_json->>'processor'='generated.prc01-mismatch'"))!.n,0);
});
