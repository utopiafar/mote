import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import Fastify from 'fastify';
import {EvidenceStore} from '../src/evidence-store.js';
import {MaterialStore} from '../src/materials.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';
import {SourceStore} from '../src/sources.js';
import {readCodingSessionEvents,mountCodingRoutes} from '../src/coding-conversation.js';
import {createTestScope} from './fixtures/plugin-scope.js';

const group=JSON.stringify(['codex','generated','session']);
function event(index:number,text:string,role='user'){
  return {externalId:'generated-'+index,revision:'1',observedAt:new Date(Date.parse('2026-09-23T10:00:00Z')+index*1000).toISOString(),
    kind:'message',layer:'original',text,document:{contentRole:'transcript',coding:{version:1,provider:'codex',
      projectKey:'generated',sessionId:'session',eventId:'generated-'+index,role,...(role==='assistant'?{channel:'final'}:{}),attribution:role==='user'?'human':'agent',part:0,parts:1}}};
}
async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-coding-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''}),materials=new MaterialStore(store),owner=createTestScope();
  let runtime:SourcePipelineRuntime|undefined;
  t.after(async()=>{try{await runtime?.close();await owner.close();}finally{await store.close();await rm(dir,{recursive:true,force:true});}});
  runtime=new SourcePipelineRuntime(store,materials,[],owner.scope);
  await runtime.ready;
  const sources=new SourceStore(store,runtime);
  await sources.register({id:'coding',name:'Generated',kind:'coding-agent',deviceId:'fixture',platform:'macos'});
  return {runtime,sources,materials,store};
}

test('Coding retries share an exact receipt, append visible dialogue and never expose private tool traffic',async t=>{
  const {runtime,sources,materials,store}=await setup(t);
  const request=event(1,'Generated request');
  const [one,two]=await Promise.all([sources.upsert('coding',request),sources.upsert('coding',request)]);
  assert.equal(one.id,two.id);
  assert.notEqual(one.duplicate,two.duplicate);
  await assert.rejects(sources.upsert('coding',{...request,text:'different'}),/different|conflict/i);
  const before=(await materials.list()).items[0]!,checkpoint=await runtime.groupCheckpoint('coding',group);
  await sources.upsert('coding',event(2,'PRIVATE_TOOL_RESULT_FIXTURE','tool_result'));
  assert.notEqual(await runtime.groupCheckpoint('coding',group),checkpoint);
  assert.equal((await materials.list()).items[0]!.revision,before.revision);
  const rows=await readCodingSessionEvents(store.db,'coding',group);
  assert.equal(rows.length,2);
  assert.equal(rows[1]!.item,undefined);
  await sources.upsert('coding',event(3,'Generated response','assistant'));
  const current=(await materials.list()).items[0]!,body=(await materials.read(current.ref,{length:10000})).text;
  assert.match(body,/Generated request/);
  assert.match(body,/Generated response/);
  assert.doesNotMatch(body,/PRIVATE_TOOL_RESULT_FIXTURE/);
  assert.notEqual(current.revision,before.revision);
  const app=Fastify();
  try{
    mountCodingRoutes(app,{store,sources,runtime});
    const response=await app.inject('/api/coding/uploads');
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().items[0].received.events,3);
    assert.equal(response.json().items[0].pipeline,'mote.coding');
    assert.doesNotMatch(response.body,/PRIVATE_TOOL_RESULT_FIXTURE/);
  }finally{await app.close();}
});

test('Coding batch authorization, projection and product receipts roll back together and forget pauses intake',async t=>{
  const {runtime,sources,materials,store}=await setup(t);
  await runtime.configure('coding',{pipelineId:'mote.coding',consumers:['generated']});
  let denied=false;
  runtime.setProductConsumer({observeProducts:async ref=>{
    await store.db.run("INSERT INTO runtime_state(key,value) VALUES('fixture-product:'||$1,'generated')",[ref]);
    denied=true;
  }});
  const input=[event(1,'Visible'),event(2,'Next')];
  await assert.rejects(sources.upsertBatch('coding',input,async()=>{
    await store.db.get('SELECT 1');
    if(denied)throw Error('permission withdrawn');
  }),/withdrawn/);
  assert.equal((await readCodingSessionEvents(store.db,'coding',group)).length,0);
  assert.equal((await materials.list()).items.length,0);
  assert.equal(await store.db.get("SELECT FROM runtime_state WHERE key LIKE 'fixture-product:%'"),undefined);
  await sources.upsertBatch('coding',input);
  assert.equal((await store.db.get("SELECT count(*) n FROM runtime_state WHERE key LIKE 'fixture-product:%'"))?.n,1);
  const [record]=(await materials.list()).items;
  assert.ok(record);
  await sources.upsert('coding',{...event(1,'Corrected'),revision:'2',observedAt:'2026-09-23T10:01:00Z'});
  const corrected=await materials.get(record.id);
  assert.ok(corrected);
  const text=(await materials.read(corrected.ref,{length:10000})).text;
  assert.match(text,/Corrected/);
  assert.doesNotMatch(text,/Visible/);
  await runtime.forget('coding');
  assert.equal((await sources.getSource('coding')).enabled,false);
  assert.equal(await materials.get(record.id),undefined);
  assert.deepEqual(await readCodingSessionEvents(store.db,'coding',group),[]);
  await assert.rejects(sources.upsert('coding',event(4,'Late')),/paused/);
});

test('an in-flight source cannot reuse the grant of a stopped and restarted pipeline',async t=>{
  const {runtime,sources,materials,store}=await setup(t);
  await runtime.configure('coding',{consumers:['generated']});
  runtime.setProductConsumer({observeProducts:async()=>{
    await store.db.get('SELECT 1');
    runtime.registry.quiesce('mote.coding');
    runtime.registry.start('mote.coding');
  }});
  await assert.rejects(sources.upsert('coding',event(1,'stale')),/pipeline changed/);
  assert.equal((await materials.list()).items.length,0);
  assert.deepEqual(await readCodingSessionEvents(store.db,'coding',group),[]);
});

test('conversation understanding resolves the archived dialogue and generation policy before any model request',async t=>{
  const {store,materials,sources}=await setup(t);
  const {conversationUnderstandingProcessor}=await import('../src/conversation-understanding.js');
  const {UsageLedger}=await import('../src/usage.js');
  const {MemoryStore}=await import('../src/memory.js');
  await sources.upsert('coding',event(1,'Generated request'));
  const [material]=(await materials.list()).items;
  const page=await materials.read(material.ref,{length:10000});
  const pin=await materials.input(material.ref,['conversation']);
  assert.ok(pin?.ready);
  const fingerprint='c'.repeat(64);
  let prepared=false,called=false;
  const processor=conversationUnderstandingProcessor({
    memories:new MemoryStore(store),usage:new UsageLedger(store),
    selection:()=>({owner:'models',fingerprint,revision:1,profileId:'generated',provider:'openai',model:'generated',configured:true}),
    resolveEvidence:async page=>({records:await materials.evidence(pin.evidenceIds),ranges:page.spans.map(span=>({
      id:span.evidenceId!,offset:span.evidenceOffset!,length:span.pageRange.end-span.pageRange.start}))}),
    resolveMemoryPreparation:async()=>{
      await store.db.get('SELECT 1');
      prepared=true;
      throw Error('withdrawn generation policy');
    },
    query:async()=>{called=true;throw Error('unexpected query');},
  });
  await assert.rejects(processor.process({observations:[],artifacts:[],materials:[page],signal:new AbortController().signal,
    config:{modelFingerprint:fingerprint,memoryPreparation:true,generationContract:fingerprint,
      processingMaterialInputs:[{materialId:pin.materialId,required:pin.required,fingerprint:pin.fingerprint,evidenceIds:pin.evidenceIds}]}}),/withdrawn generation policy/);
  assert.equal(prepared,true);
  assert.equal(called,false);
});
