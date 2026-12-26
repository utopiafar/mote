import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {FileProcessing} from '../src/file-processing.js';
import type {ModelSettings} from '@mote/shared/models';
import type {TranscriptionProvider} from '../src/file-processors.js';

async function fixture(t:any,options:ConstructorParameters<typeof FileProcessing>[4]={},segmentCount=1,trackRequest=false){
 const dir=mkdtempSync(join(tmpdir(),'mote-file-config-')),store=await openTestStore(dir),sources=new SourceStore(store),files=new FileStore(store,sources);
 await sources.register({id:'audio',name:'Generated audio',kind:'local-files',deviceId:'generated',platform:'import',retention:'archive'});
 let begin!:()=>void,finish!:()=>void;const started=new Promise<void>(r=>begin=r),gate=new Promise<void>(r=>finish=r),calls:Parameters<TranscriptionProvider['transcribe']>[0][]=[];
 const provider:TranscriptionProvider={transcribe:async input=>{calls.push(input);
   if(trackRequest&&calls.length===1){assert.ok(input.request);await input.request.onRequest();await input.request.onExecutionFacts?.(false);}
   begin();await gate;return {durationMs:segmentCount*1000,segments:Array.from({length:segmentCount},(_,i)=>({startMs:i*1000,endMs:(i+1)*1000,text:'Generated immutable transcript '+i}))};}};let processing=new FileProcessing(testScope(t),files,provider,undefined,options);await processing.initializeConfiguration();
 t.after(async()=>{finish();await processing.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 // These snapshot tests exercise the current HTTP ASR processor; the product default now includes diarization.
 const settings={...processing.view().settings,enabled:true,audioProcessor:'audio.http',...(trackRequest?{apiKey:'generated-media-key',endpoint:'http://127.0.0.1:9009/transcribe'}:{})};
 await processing.update({revision:processing.view().revision,settings,policy:fixtureFilePolicy(settings,processing.runtime.registry)});
 const bytes=Buffer.from('generated audio fixture'),manifest={sourceId:'audio',previousRevision:null,item:{externalId:'generated.wav',revision:'1',observedAt:'2024-01-01T00:00:00.000Z',title:'Generated audio',kind:'file',layer:'original',text:'',mimeType:'audio/wav',deleted:false},relativePath:'generated.wav',sizeBytes:bytes.length,sha256:sha256(bytes)};
 const session=await files.begin(manifest,()=>{});await files.part(session.uploadId,0,bytes,()=>{});const id=(await files.commit(session.uploadId,()=>{})).id;
 return {dir,store,files,get processing(){return processing;},id,calls,started,finish,async restart(configuration=processing.configurationSnapshot()){await processing.close();processing=new FileProcessing(testScope(t),files,provider,undefined,{...options,configuration});await processing.initializeConfiguration();}};
}

test('unrelated image settings preserve an active audio grant and its immutable processing snapshot',async t=>{
 const f=await fixture(t),running=f.processing.tick();await f.started;
 const first=(await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items[0];assert.equal(first.state,'running');
 const old=f.processing.view();await f.processing.update({revision:old.revision,settings:{...old.settings,imageEndpoint:'http://127.0.0.1:9030/generated-ocr'},policy:fixtureFilePolicy({...old.settings,imageEndpoint:'http://127.0.0.1:9030/generated-ocr'},f.processing.runtime.registry)});
 assert.equal(f.calls[0].signal.aborted,false,'unrelated settings must not cancel audio');
 assert.equal((await f.processing.engine.get(first.id))!.state,'running');
 f.finish();await running;await f.processing.tick();
 assert.equal(f.calls.length,1);assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
 assert.equal((await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items.length,1);
 assert.equal(f.calls[0].settings.imageEndpoint,'','running work keeps its original settings snapshot');
 await assert.rejects(async ()=>await f.processing.update({revision:old.revision,settings:old.settings,policy:fixtureFilePolicy(old.settings,f.processing.runtime.registry)}),{statusCode:409});
});

test('relevant audio endpoint changes revoke the active grant and fence its late result',async t=>{
 const f=await fixture(t),running=f.processing.tick();await f.started;
 const first=(await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items[0],old=f.processing.view();
 await f.processing.update({revision:old.revision,settings:{...old.settings,endpoint:'http://127.0.0.1:9040/generated-transcribe'},policy:fixtureFilePolicy({...old.settings,endpoint:'http://127.0.0.1:9040/generated-transcribe'},f.processing.runtime.registry)});
 assert.equal(f.calls[0].signal.aborted,true);f.finish();await running;
 assert.notEqual((await f.processing.engine.get(first.id))!.state,'succeeded');assert.equal((await f.files.chunks(f.id)).length,0);
 for(const until=Date.now()+5000;Date.now()<until&&(await f.files.detail(f.id)).job.state!=='succeeded';){await f.processing.tick();if((await f.files.detail(f.id)).job.state!=='succeeded')await new Promise(r=>setTimeout(r,25));}assert.equal(f.calls.length,2,JSON.stringify({job:(await f.files.detail(f.id)).job,steps:(await f.processing.engine.list({operationId:'file:'+f.id})).items.map(({kind,state,error,input})=>({kind,state,error,input}))}));assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.equal(f.calls[1].settings.endpoint,'http://127.0.0.1:9040/generated-transcribe');
});

test('same-value saves preserve execution identity and receipts never retain credentials',async t=>{
 const f=await fixture(t),secret='generated-file-snapshot-secret';
 await f.processing.update({revision:f.processing.view().revision,settings:{...f.processing.view().settings,apiKey:secret},policy:fixtureFilePolicy({...f.processing.view().settings,apiKey:secret},f.processing.runtime.registry)});
 const firstSettings=f.processing.view().revision,running=f.processing.tick();await f.started;
 const first=(await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items[0];
 await f.processing.update({revision:firstSettings,settings:f.processing.view().settings,policy:fixtureFilePolicy(f.processing.view().settings,f.processing.runtime.registry)});
 assert.equal(f.calls[0].signal.aborted,false);f.finish();await running;await f.processing.tick();
 assert.equal(f.calls.length,1);assert.equal((await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items[0].id,first.id);
 const snapshots=(await f.processing.explain(f.id)).snapshots;assert.equal(snapshots.length,1);assert.equal(snapshots[0].settingsRevision,firstSettings);
 assert.ok(!JSON.stringify({view:f.processing.view(),explain:await f.processing.explain(f.id),steps:await f.processing.engine.list({operationId:'file:'+f.id})}).includes(secret));
 const persisted=await f.store.db.all("SELECT metadata_json::text AS receipt FROM file_control_state WHERE kind='file_config_snapshot'");assert.ok(!JSON.stringify(persisted).includes(secret));
});

test('current fingerprint work reuses an exact extraction after reconstruction',async t=>{
 const f=await fixture(t),running=f.processing.tick();await f.started;f.finish();await running;await f.processing.tick();
 const original=(await f.files.chunks(f.id))[0].id,revision=(await f.processing.configuration(f.id,'pipeline')).fingerprint;
 // The durable wrapper can be reconstructed, but its exact extraction dependencies remain pinned.
 await f.store.db.run("DELETE FROM jobs WHERE operation_id=$1", ['file:'+f.id]);
 await f.store.db.run("UPDATE pipeline_work_queue SET revision='waiting',content_text='waiting',metadata_json=metadata_json||jsonb_build_object('attempts',0,'available_at',0) WHERE kind='file_job' AND item_id=$1", [f.id]);
 const legacy=await f.processing.engine.enqueue('file:'+f.id,'files.pipeline',{captureId:f.id,revision});
 await f.restart();
 for(const until=Date.now()+5000;Date.now()<until&&(await f.files.detail(f.id)).job.state!=='succeeded';){await f.processing.tick();if((await f.files.detail(f.id)).job.state!=='succeeded')await new Promise(r=>setTimeout(r,25));}
 assert.equal((await f.processing.engine.get(legacy))!.state,'succeeded');assert.equal(f.calls.length,1);assert.equal((await f.files.chunks(f.id))[0].id,original);
 assert.equal((await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items.length,1,'reconstruction must not create a second runnable wrapper');
});

test('legacy fingerprints without declared dependencies require fresh extraction',async t=>{
 const f=await fixture(t),running=f.processing.tick();await f.started;f.finish();await running;await f.processing.tick();
 const settings=f.processing.currentSettings(),processor=f.processing.runtime.registry.get('audio.http');
 const legacyKey=[(await f.files.detail(f.id)).sha256,processor.id,processor.version,settings.endpoint,settings.imageEndpoint,{}];
 await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{fingerprint}',to_jsonb($1::text)) WHERE kind='file_step' AND item_id=$2 AND revision='extract'", [sha256(JSON.stringify(legacyKey)),f.id]);
 await f.store.db.run("DELETE FROM jobs WHERE operation_id=$1", ['file:'+f.id]);
 await f.store.db.run("UPDATE pipeline_work_queue SET revision='waiting',content_text='waiting',metadata_json=metadata_json||jsonb_build_object('attempts',0,'available_at',0) WHERE kind='file_job' AND item_id=$1", [f.id]);
 await f.restart();await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.equal(f.calls.length,2,'old keys do not prove the new dependency contract');
});

test('restart reconciles an injected current configuration change but requires acknowledgement of the interrupted request',async t=>{
 const f=await fixture(t,{},1,true),running=f.processing.tick();await f.started;
 const settings={...f.processing.currentSettings(),endpoint:'http://127.0.0.1:9050/transcribe'},saved={revision:randomUUID(),settings,policy:fixtureFilePolicy(settings,f.processing.runtime.registry)};
 await f.restart({settings:saved.settings,policy:saved.policy});f.finish();await running;
 await f.processing.tick();assert.equal((await f.processing.cancellation(f.id)).wait,'unknown');assert.equal(f.calls.length,1);
 await assert.rejects(async ()=>await f.processing.retry(f.id),{statusCode:409});await f.processing.retry(f.id,'transcribe',false,true);
 for(const until=Date.now()+5000;Date.now()<until&&(await f.files.detail(f.id)).job.state!=='succeeded';){await f.processing.tick();if((await f.files.detail(f.id)).job.state!=='succeeded')await new Promise(r=>setTimeout(r,25));}
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.equal(f.calls.length,2);assert.equal(f.calls[1].settings.endpoint,saved.settings.endpoint);
 assert.equal((await f.files.chunks(f.id)).length,1);
 await f.restart();assert.equal((await f.processing.cancellation(f.id)).wait,null);
});

const generatedModel=(model:string):ModelSettings=>({provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:9080',model,reasoningEffort:'auto',maxTokens:1000,modelRequestTimeoutMs:30000,agentTimeoutMs:60000,allowUnauthenticatedLocal:true,apiKey:'generated-model-secret',headers:{},extraBody:{}});
for(const changed of [false,true,'identity'] as const)test(`summary model snapshot ${changed==='identity'?'fences a changed profile identity':changed?'fences a changed model':'survives an unrelated profile save'} across multiple batches`,async t=>{
 let model=generatedModel('model-one'),profileId='generated-file-profile',revision=1,begin!:()=>void,finish!:()=>void;
 const started=new Promise<void>(r=>begin=r),gate=new Promise<void>(r=>finish=r),seen:string[]=[];
 const f=await fixture(t,{analysisSnapshot:()=>({settings:model,identity:{kind:'profile',id:profileId}}),analysisRevision:()=>revision,analyze:async(records,_prompt,settings)=>{
  assert.deepEqual(settings.modelIdentity,{kind:'profile',id:profileId});seen.push(settings.modelSnapshot!.model);if(seen.length===1){begin();await gate;}
  return {answer:'Generated bounded summary',citations:[{id:records[0].id}]};
 }},41);t.after(()=>finish());
 await f.processing.update({revision:f.processing.view().revision,settings:{...f.processing.view().settings,summarize:true},policy:fixtureFilePolicy({...f.processing.view().settings,summarize:true},f.processing.runtime.registry)});
 f.finish();const running=f.processing.tick();await started;
 revision++;if(changed==='identity')profileId='generated-other-profile';else if(changed)model=generatedModel('model-two');
 if(changed){await f.processing.tick();assert.equal(seen.length,1,'new summary waits until the old raw analysis returns');}
 finish();await running;
 for(const until=Date.now()+5000;Date.now()<until&&(await f.files.detail(f.id)).job.summary_state!=='succeeded';){await f.processing.tick();if((await f.files.detail(f.id)).job.summary_state!=='succeeded')await new Promise(r=>setTimeout(r,25));}
 assert.equal((await f.files.detail(f.id)).job.summary_state,'succeeded');assert.equal(f.calls.length,1,'model settings must not repeat ASR');
 assert.deepEqual(seen,changed==='identity'?['model-one','model-one','model-one','model-one']:changed?['model-one','model-two','model-two','model-two']:['model-one','model-one','model-one']);
 const summaries=(await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.summary'})).items;
 assert.equal(summaries.filter(s=>s.state==='succeeded').length,1);assert.equal(summaries.length,changed?2:1);
 assert.ok(!JSON.stringify(await f.processing.explain(f.id)).includes('generated-model-secret'));
});

test('snapshot accounting rolls back and forgetting removes configuration receipts',async t=>{
 const f=await fixture(t);f.finish();await f.processing.tick();
 const db=f.store.db,bytes=()=>f.store.tableBytes('file_control_state');
 // Configuration receipts share the control table with file versions. Measure
 // their actual PostgreSQL tuple sizes, including the transaction's own writes.
 const receipts=async()=>Number((await db.get("SELECT coalesce(sum(pg_column_size(t)),0) n FROM file_control_state t WHERE kind='file_config_snapshot'"))!.n);
 const before=await bytes(),published=await receipts();
 assert.ok(published>0);assert.ok(before>=published);
 const rollback=Error('roll back generated receipt');
 await assert.rejects(db.transaction(async()=>{
  await db.run(`INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES('fcs:generated-extra',$1,'file_config_snapshot','generated-extra','','{}',true,now(),now())`,[f.id]);
  const extra=await receipts()-published;assert.ok(extra>0);assert.equal(await bytes(),before+extra);
  throw rollback;
 }),error=>error===rollback);
 assert.equal(await bytes(),before);assert.equal(await receipts(),published);
 await f.files.forget(f.id);assert.equal(await receipts(),0);assert.equal((await db.get("SELECT count(*) AS n FROM file_control_state WHERE kind='file_config_snapshot'"))!.n,0);
});
