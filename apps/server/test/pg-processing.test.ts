import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {transcriptSchema} from '@mote/shared';
import {EvidenceStore,sha256} from '../src/evidence-store.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {FileObservationReader} from '../src/file-observations.js';
import {browseFilePreviewMetadata} from '../src/file-evidence.js';
import {ImageInputRegistry,installImageInputs} from '../src/image-inputs.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-processing-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  const sources=new SourceStore(store),files=new FileStore(store,sources);
  t.after(async()=>{await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  return {store,sources,files};
}

test('file observations, extracted bodies and browse previews stop disclosing a paused source',async t=>{
  const {files,sources,store}=await setup(t);
  const item={externalId:'generated-read',title:'Generated',kind:'file' as const,observedAt:'2026-02-01T00:00:00.000Z',deleted:false};
  const transcript=transcriptSchema.parse({durationMs:1000,coverage:'full',segments:[{startMs:0,endMs:1000,text:'Generated file'}]});
  const {id}=await files.transcriptRevision('generated',item,'raw',transcript,()=>{});
  const reader=new EvidenceReader(store,sources,files),observations=new FileObservationReader(reader);
  const input={captureId:id,scope:{kind:'all' as const}};
  assert.equal((await observations.read(input)).current.captureId,id);
  assert.equal((await observations.readBody(input)).items[0]?.text,'Generated file');
  assert.equal((await browseFilePreviewMetadata(files,reader,[id])).get(id)?.captureId,id);
  await sources.update('generated',{enabled:false});
  await assert.rejects(observations.readBody(input),{statusCode:404});
  assert.equal((await browseFilePreviewMetadata(files,reader,[id])).size,0);
});

test('capture image input adapters recheck the original when deferred bytes are opened',async t=>{
  const {store,files}=await setup(t);
  const registry=new ImageInputRegistry(),dispose=installImageInputs(store,files,registry);
  t.after(dispose);
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  const {id}=await store.ingest({id:randomUUID(),deviceId:'generated',deviceName:'Generated',capturedAt:'2026-09-20T12:00:00Z',
    ocrText:'',platform:'android',source:'screen',appId:'generated.app',appName:'Generated',
    durationMs:1000,ocr:{status:'pending'},imageBase64:png,imageMime:'image/png'});
  const row={capture_id:id,adapter:'mote.capture-image',source_id:'generated',hash:sha256(Buffer.from(png,'base64')),mime:'image/png',revision:'1',
    override_id:null,app_id:'generated.app',platform:'android',screen_mode:null,auto_eligible:1,generation:1,policy_json:null,created_at:0,understanding_enabled:0,reuse_allowed:0,semantic_withdrawn:0};
  const adapter=registry.get(row.adapter)!;
  const original=await adapter.resolve(row);
  assert.ok(original);
  const bytes=async()=>{const chunks:Buffer[]=[];for await(const chunk of original.read())chunks.push(chunk);return Buffer.concat(chunks);};
  assert.equal((await bytes()).toString('base64'),png);
  await store.forget(id);
  await assert.rejects(bytes());
  assert.equal(await adapter.resolve(row),undefined);
});

import {ProcessingRuntime} from '../src/processing-runtime.js';
import {MaterialStore} from '../src/materials.js';
import {createTestScope} from './fixtures/plugin-scope.js';
import {captureSchema} from '@mote/shared';

async function workflow(t:import('node:test').TestContext){
  const {store}=await setup(t);
  const root=createTestScope();
  const runtime=new ProcessingRuntime(store,[],{},Date.now,undefined,new MaterialStore(store),root.scope);
  t.after(async()=>{await runtime.close();await root.close();});
  await runtime.ready;
  const id=randomUUID();
  await store.ingest(captureSchema.parse({id,capturedAt:'2026-09-24T01:03:00Z',platform:'import',source:'note',deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Generated input'}));
  return {id,store,runtime};
}

test('Cordis processors receive hydrated evidence and parent outputs and publish once per DAG',async t=>{
  const {id,store,runtime}=await workflow(t);
  const calls:string[]=[];
  runtime.context.moteContextProcessors.register({id:'fixture.extract',lane:'extract',version:'1',process:async ({observations})=>{
    calls.push(observations[0].ocrText);
    return [{text:'Generated parent',kind:'generated',metadata:{}}];
  }});
  runtime.registry.register({id:'fixture.aggregate',lane:'aggregate',version:'1',process:async ({artifacts})=>{
    calls.push(artifacts[0].outputs[0].text);
    return [{text:'Generated child',kind:'generated',metadata:{}}];
  }});
  const steps=[{name:'parent',processor:'fixture.extract',inputs:[id]},{name:'child',processor:'fixture.aggregate',dependsOn:['parent']}];
  const ids=await runtime.enqueue(steps);
  await runtime.tick();
  assert.deepEqual(await runtime.enqueue(steps),ids);
  await runtime.tick();
  assert.deepEqual(calls,['Generated input','Generated parent']);
  const page=await runtime.view({limit:1});
  assert.equal(page.jobs[0].id,ids.child);
  assert.equal(page.jobs[0].state,'succeeded');
  const output=page.jobs[0].outputs![0];
  assert.equal((await store.archive.get(output))?.text,'Generated child');
  assert.deepEqual(await runtime.completedOutputs(ids.child),[{id:output,revision:ids.child}]);
  assert.equal((await runtime.view({cursor:page.nextCursor!})).jobs[0].id,ids.parent);
  await store.forget(id);
  assert.equal(await store.archive.get(output),undefined);
  await assert.rejects(runtime.completedOutputs(ids.child));
});

test('processor uninstalled during execution cannot publish a late artifact',async t=>{
  const {id,store,runtime}=await workflow(t);
  const revoke=runtime.registry.register({id:'fixture.revoked',lane:'extract',version:'1',process:async ()=>{
    revoke();
    return [{text:'must not commit',kind:'generated',metadata:{}}];
  }});
  await runtime.enqueue([{name:'job',processor:'fixture.revoked',inputs:[id]}]);
  await runtime.tick();
  const {jobs}=await runtime.view();
  assert.equal(jobs[0].state,'blocked');
  assert.equal(jobs[0].reason,'processor_instance_unavailable');
  assert.deepEqual(jobs[0].outputs,[]);
  assert.deepEqual(await store.db.all("SELECT id FROM item_outputs WHERE kind='ctx_artifact'"),[]);
});

test('concurrent DAG replay and workflow reactivation retain one durable result',async t=>{
  const {id,runtime}=await workflow(t);
  let count=0;
  runtime.registry.register({id:'fixture.policy',lane:'extract',version:'1',process:async ()=>{
    ++count;
    return [{text:'generated',kind:'generated',metadata:{}}];
  }});
  await runtime.configure({extract:{enabled:false}});
  const admit=()=>runtime.enqueue([{name:'job',processor:'fixture.policy',inputs:[id]}]);
  const [a,b]=await Promise.all([admit(),admit()]);
  assert.deepEqual(a,b);
  await runtime.tick();
  assert.equal((await runtime.view()).jobs[0].reason,'processing_disabled');
  assert.equal(count,0);
  await runtime.configure({extract:{enabled:true}});
  await runtime.tick();
  await Promise.all([admit(),admit()]);
  const {jobs}=await runtime.view();
  assert.equal(count,1);
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].outputs?.length,1);
});

import {MediaExecutionCalls} from '../src/plugins/media-execution-facts.js';
test('competing media receipts preserve one terminal observation and a stable replay scope',async t=>{
  const {store}=await setup(t);
  const calls=new MediaExecutionCalls(store),other=new MediaExecutionCalls(store);
  const requestId=randomUUID(),captureId=randomUUID(),generation='generated';
  const step={id:randomUUID(),operationId:randomUUID(),input:{captureId},attempts:1,state:'running' as const,availableAt:0,pool:'files.pipeline',kind:'files.pipeline'};
  const [a,b]=await Promise.all([calls.scope(step.id,generation,requestId),other.scope(step.id,generation,requestId)]);
  assert.equal(a,b);
  const resourceKey='generated-ocr-worker';
  const call=await calls.begin({resourceKey,requestId,captureId,generation,step,configuration:'generated',stage:'ocr'});
  assert.equal(call.scope,a);
  assert.equal((await other.get(requestId))?.resourceKey,resourceKey);
  const base={version:1 as const,stage:'ocr' as const,requestId,incarnation:randomUUID(),acceptedAt:1,startedAt:2,finishedAt:3};
  const success={...base,state:'succeeded' as const},failure={...base,state:'failed' as const,failureCode:'processing_failed' as const};
  const observed=await Promise.all([calls.observe(requestId,success),other.observe(requestId,failure)]);
  assert.equal(observed.filter(Boolean).length,1);
  assert.deepEqual((await calls.pending())[0].fact,observed[0]?success:failure);
  await calls.settle(requestId);
  assert.equal(await calls.observe(requestId,success),false);
  await calls.cleanup(requestId);
  await calls.erased(requestId);
  assert.equal(await other.get(requestId),undefined);
});

import {FileProcessing} from '../src/file-processing.js';
import {ProcessorRegistry} from '../src/file-processors.js';
import {defaultProcessingConfiguration} from '../src/processing-configuration.js';
test('the file pipeline publishes generated text, chunks and a durable receipt once across replay',async t=>{
  const {store,files}=await setup(t),root=createTestScope();
  const configuration=defaultProcessingConfiguration();
  configuration.settings.enabled=true;
  configuration.settings.summarize=false;
  for(const profile of configuration.policy.profiles)profile.summarize=false;
  try{
    const worker=new FileProcessing(root.scope,files,undefined,undefined,{configuration});
    try{
      await worker.initializeConfiguration();
      const bytes=Buffer.from('Generated reading for the file pipeline.');
      const manifest={sourceId:'generated',previousRevision:null,item:{externalId:'fixture.txt',revision:'1',observedAt:new Date().toISOString(),
        title:'Generated',text:'',kind:'file',layer:'original',mimeType:'text/plain',deleted:false},
        sizeBytes:bytes.length,sha256:sha256(bytes),relativePath:'fixture.txt'};
      const upload=await files.begin(manifest,()=>{});
      await files.part(upload.uploadId,0,bytes,()=>{});
      const {id}=await files.commit(upload.uploadId,()=>{});
      await worker.tick();
      const first=await files.chunks(id);
      assert.ok(first.some(c=>c.ocrText.includes(bytes.toString())));
      await worker.tick();
      assert.deepEqual(await files.chunks(id),first);
      const receipts=await store.db.all("SELECT revision FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1",[id]);
      assert.deepEqual(receipts,[{revision:'succeeded'}]);
      assert.equal((await store.db.all("SELECT id FROM item_outputs WHERE kind='file_artifact' AND current AND item_id=$1",[id])).length,1);
    }finally{await worker.settle();}
  }finally{await root.close();}
});

test('the file pipeline discards a processor response after the owner suspends its source',async t=>{
  const {store,files,sources}=await setup(t),root=createTestScope();
  const configuration=defaultProcessingConfiguration();
  configuration.settings.enabled=true;
  let calls=0;
  const plugin:import('@deepseek-ai/cordis').Plugin={name:'generated-processor',inject:['moteFileProcessors'],apply(ctx){
    if(!('moteFileProcessors' in ctx)||!(ctx.moteFileProcessors instanceof ProcessorRegistry))throw Error('Missing file processor service');
    const processors=ctx.moteFileProcessors;
    const text=processors.get('text.utf8');
    ctx.effect(()=>processors.register({...text,id:'generated.text',version:'1',async process(input){
      const result=await text.process(input);
      await sources.update('generated',{enabled:false});
      calls++;
      return result;
    }}));
  }};
  const profile=configuration.policy.profiles.find(p=>p.processorId==='text.utf8')!;
  profile.processorId='generated.text';
  profile.summarize=false;
  try{
    const worker=new FileProcessing(root.scope,files,undefined,undefined,{configuration,plugins:[plugin]});
    try{
      await worker.initializeConfiguration();
      const bytes=Buffer.from('Generated private data.');
      const upload=await files.begin({sourceId:'generated',previousRevision:null,item:{externalId:'withdrawn.txt',revision:'1',observedAt:new Date().toISOString(),
        title:'Generated',text:'',kind:'file',layer:'original',mimeType:'text/plain',deleted:false},
        sizeBytes:bytes.length,sha256:sha256(bytes),relativePath:'withdrawn.txt'},()=>{});
      await files.part(upload.uploadId,0,bytes,()=>{});
      const {id}=await files.commit(upload.uploadId,()=>{});
      await worker.tick();
      assert.equal(calls,1);
      assert.equal(await store.db.get("SELECT id FROM item_outputs WHERE kind='file_artifact' AND item_id=$1",[id]),undefined);
      assert.equal(await store.db.get('SELECT id FROM item_chunks WHERE item_id=$1',[id]),undefined);
    }finally{await worker.settle();}
  }finally{await root.close();}
});

import {ImageProcessing} from '../src/image-processing.js';
import {defaultCapturePolicy} from '@mote/shared';
test('image processing commits generated OCR once and fences historical replay and deleted reads',async t=>{
  const {store,files}=await setup(t),root=createTestScope();
  const worker=new FileProcessing(root.scope,files);
  try{
    await worker.initializeConfiguration();
    let calls=0;
    worker.runtime.registry.get('image.http').process=async input=>{
      const chunks:Buffer[]=[];
      for await(const chunk of input.readOriginal())chunks.push(chunk);
      assert.ok(Buffer.concat(chunks).length>0);
      calls++;
      return {durationMs:0,segments:[{startMs:0,endMs:0,text:'Generated OCR content'}]};
    };
    const images=new ImageProcessing(store,worker,worker.engine,{capturePolicy:{...defaultCapturePolicy(),defaultScreenProcessing:'ocr'},probeOcr:async()=>true});
    try{
      await images.initialize();
      const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
      const {id}=await store.ingest({id:randomUUID(),deviceId:'generated',deviceName:'Generated',capturedAt:'2026-09-20T12:00:00Z',
        ocrText:'',platform:'android',source:'screen',appId:'generated.app',appName:'Generated',
        durationMs:1000,ocr:{status:'pending'},imageBase64:png,imageMime:'image/png'});
      assert.equal(await images.owns(id),true);
      const preview=await images.previewHistoricalOcr({after:'2026-01-01T00:00:00Z'});
      assert.equal(preview.count,1);
      const confirmation={token:preview.token};
      assert.deepEqual(await images.historicalOcrTargets(confirmation),[id]);
      await assert.rejects(store.db.transaction(async()=>{
        await images.processHistoricalOcr(confirmation);
        throw Error('abort backfill');
      }),/abort backfill/);
      const attempts=await Promise.allSettled([images.processHistoricalOcr(confirmation),images.processHistoricalOcr(confirmation)]);
      assert.equal(attempts.filter(a=>a.status==='fulfilled').length,1);
      assert.equal((await images.view()).backfills.length,1);
      await assert.rejects(images.processHistoricalOcr(confirmation),{statusCode:409});
      await images.tick();
      const result=await images.detail(id);
      assert.equal(result.products[0]?.text,'Generated OCR content');
      assert.equal((await store.evidence([id]))[0].ocrText,'Generated OCR content');
      await images.tick();
      assert.equal(calls,1);
      assert.equal((await images.view()).backfills[0].state,'succeeded');
      await store.forget(id);
      await assert.rejects(images.detail(id),{statusCode:404});
    }finally{await images.close();}
  }finally{await worker.settle();await root.close();}
});

test('semantic processors await original hydration and memory validation before accepting generated output',async t=>{
  const {id,store}=await workflow(t);
  const {semanticProcessor}=await import('../src/semantic-extraction.js');
  const {UsageLedger}=await import('../src/usage.js');
  const {MemoryStore}=await import('../src/memory.js');
  const memories=new MemoryStore(store),usage=new UsageLedger(store);
  const key='d'.repeat(64),fingerprint='e'.repeat(64);
  await store.archive.save(key,key,key,{kind:'segment',text:'Generated input',metadata:{complete:true}},
    [{id,fingerprint:(await store.archive.fingerprint(id))!}],'generated','1',fingerprint);
  const artifact=await store.archive.get(key);
  assert.ok(artifact);
  const input={observations:[],materials:[],artifacts:[{id:key,outputs:[artifact]}],config:{artifactId:key,modelFingerprint:fingerprint},signal:new AbortController().signal};
  let validations=0;
  const extract=memories.extract.bind(memories);
  memories.extract=async(...args)=>{
    const value=await extract(...args);
    validations++;
    return value;
  };
  const processor=semanticProcessor({store,memories,usage,records:ids=>store.evidence(ids),
    selection:()=>({owner:'models',fingerprint,revision:1,profileId:'generated',provider:'openai',model:'generated',configured:true}),
    query:async request=>{
      const result={answer:JSON.stringify({summary:'Generated',evidence:[{id,quote:'Generated input'}],events:[],memoryCandidates:[],actionCues:[]}),
        citations:[{id,capturedAt:'2026-09-24T01:03:00Z',appName:'Generated',excerpt:'Generated input'}],trace:[],runId:randomUUID()};
      assert.equal(await request.validateOutput?.(result),undefined);
      assert.equal(validations,1);
      return result;
    }});
  const [product]=await processor.process(input);
  assert.equal(product.kind,'semantic');
  assert.equal(product.text,'Generated');
  assert.equal(validations,1);
  assert.equal(await memories.count(),0);
});
