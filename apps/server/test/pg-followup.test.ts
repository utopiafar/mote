import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {captureSchema} from '@mote/shared';
import {allocateSequence,PgTransaction} from '../src/pg-database.js';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-followup-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}
import {AssistantCards} from '../src/assistant-cards.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {JobQueue} from '../src/job-queue.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {BatchProcessing} from '../src/batch-processing.js';
import {AssistantCommitments} from '../src/assistant-commitments.js';
import {AssistantFollowup} from '../src/assistant-followup.js';
import {AssistantFollowupStorage} from '../src/assistant-followup-storage.js';
function fixture(store:EvidenceStore){
  const materials=new MaterialStore(store),sources=new SourceStore(store);
  const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials);
  const queue=new JobQueue(store),auth=new BackgroundModelAuthorization(store,()=>[]);
  queue.bindModelAuthority(auth);
  const check=async(ids:readonly string[])=>assert.equal((await reader.memories.readCurrentEvidence(ids)).length,ids.length);
  const batch=new BatchProcessing(store,queue,auth,async input=>{
    const prepared=await service.prepareQuery(input);
    const ids=prepared.evidenceIds??[];
    return {answer:JSON.stringify({reason:'Generated review',cards:[],commitments:[]}),trace:[],citations:[],runId:randomUUID(),
      evidenceDependencies:{version:1,complete:true,ids:[...ids]}};
  },check,check,async result=>check(result.evidenceDependencies?.ids??[]),()=>undefined,()=>1,true,reader.memories);
  const service:AssistantFollowup=new AssistantFollowup(store,materials,reader,new AssistantCards(store,reader),new AssistantCommitments(store,reader),
    new AssistantMatters(store),batch,check,undefined,auth,async()=>true);
  return {service,queue,materials,batch,sources,reader,auth,check};
}
test('follow-up status pages past filtered changes and counts eligible blocked tasks once',async t=>{
  const {db}=await setup(t);
  await db.run(`INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash)
    SELECT 't'||i,'op'||i,'assistant.change',CASE WHEN i=257 THEN 'blocked' WHEN i=258 THEN 'running' ELSE 'waiting' END,1,'r'||i,'h'
    FROM generate_series(1,260) i`);
  await db.run(`INSERT INTO material_state(id,item_id,kind,metadata_json,created_at)
    SELECT 'mh:'||i,i::text,'material_head',jsonb_build_object('last_at',CASE WHEN i=260 THEN '2024-01-01' ELSE '2026-01-01' END,'sequence',1),'2026-01-02'
    FROM generate_series(1,260) i`);
  await db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,content_text,revision,metadata_json)
    SELECT 'w'||i,'t'||i,'assistant_change_work',CASE WHEN i=259 THEN 'excluded' ELSE 'test' END,'',jsonb_build_object('material_id',i::text)
    FROM generate_series(1,260) i`);
  const policy={autoOn:true,excludedSourceIds:['excluded'],maxAgeMs:7*86_400_000};
  const storage=new AssistantFollowupStorage({db});
  assert.deepEqual(await storage.status(policy),{pendingCount:257,blockedCount:1,canRetry:true});
  assert.deepEqual(await storage.status({...policy,autoOn:false}),{pendingCount:1,blockedCount:1,canRetry:false});
});
test('activation atomically compacts only settled automatic reviews and clears batch payloads',async t=>{
  const store=await setup(t),db=store.db;
  await db.run(`INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash,input_json,result_json)
    SELECT k||i,'assistant-followup:'||i,k,CASE WHEN i=3 THEN 'waiting' ELSE 'succeeded' END,1,'r'||k||i,'h',
    jsonb_build_object('sensitive','private','admission',jsonb_build_object('kind',CASE WHEN i=2 THEN 'manual' ELSE 'automatic' END),'input','{}'::jsonb,'batchId','batch'||i),'{}'
    FROM generate_series(1,3) i CROSS JOIN unnest(ARRAY['assistant.followup','batch']) k`);
  const {service,queue}=fixture(store);
  try{
    await Promise.all([service.initialize(),service.initialize()]);
    assert.deepEqual((await db.all("SELECT id FROM task_records WHERE input_json ? 'sensitive' ORDER BY id")).map(r=>r.id),
      ['assistant.followup2','assistant.followup3','batch2','batch3']);
    assert.equal((await db.get("SELECT input_json->>'settled' settled FROM task_records WHERE id='assistant.followup1'"))?.settled,'true');
    assert.equal((await db.get("SELECT result_json FROM task_records WHERE id='batch1'"))?.result_json,null);
  }finally{await service.close();await queue.close();}
});
function draft(text:string,externalId='generated'):MaterialDraft{
  const sourceId='fixture-source';
  return {id:materialId(sourceId,externalId),kind:'coding.session',schemaVersion:1,title:'Generated session',
    origin:{sourceId,externalId,firstAt:'2026-09-24T01:00:00.000Z',lastAt:'2026-09-24T01:05:00.000Z'},
    members:[{id:'member',kind:'source-item',ref:'source-item:generated:1',revision:'v1',locator:{message:1}}],
    blocks:[{id:'message',kind:'text',format:'plain',text,memberIds:['member'],locator:{message:1}}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
}
test('manual follow-up joins the admission receipt, replays once and validates the stored review at settlement',async t=>{
  const store=await setup(t);
  const {service,queue,materials,batch,sources}=fixture(store);
  try{
    await service.initialize();await batch.start();
    const first=await publishedSource(sources);
    const material=await materials.publish(first);
    const input={operationId:'generated:'+randomUUID(),requestId:randomUUID(),mode:{kind:'change' as const},materialRefs:[material.ref],scope:{kind:'all' as const}};
    const admission={identities:[],connections:[]};
    await assert.rejects(service.start(input,admission,()=>{},async()=>{await store.db.get('SELECT 1');throw Error('withdrawn');}),/withdrawn/);
    assert.equal((await store.db.all('SELECT id FROM jobs')).length,0);
    const [a,b]=await Promise.all([service.start(input,admission),service.start(input,admission)]);
    assert.equal(a.id,b.id);
    const plan=(await service.progress(a.id)).batch!;
    await queue.drain(plan.items.map(item=>item.id));
    const progress=await batch.progress(plan.task.id);
    assert.equal(progress.task.state,'succeeded',JSON.stringify(progress));
    const result=await service.finish(a.id);
    assert.equal((await service.progress(a.id)).task.state,'succeeded');
    assert.deepEqual(await service.finish(a.id),result);
  }finally{await service.close();await queue.close();}
});
import {ContextRecallService} from '../src/context-recall.js';
async function publishedSource(sources:SourceStore,kind:'custom'|'upload'='upload'){
  const text='Generated follow-up source.';
  await sources.register({id:'fixture-source',name:'Generated',deviceId:'generated',kind,platform:'import',retention:'archive',enabled:true});
  const origin=await sources.upsert('fixture-source',{externalId:'generated',revision:'1',observedAt:'2026-09-24T01:03:00Z',kind:'message',layer:'original',text});
  return {...draft(text),kind:'mote.note',members:[{id:'member',kind:'capture' as const,ref:'capture:'+origin.id}]};
}
test('related material recall awaits the disclosure policy and rechecks it before returning titles',async t=>{
  const store=await setup(t);
  const {service,queue,materials,sources,reader}=fixture(store);
  try{
    const material=await materials.publish(await publishedSource(sources));
    const recall=new ContextRecallService(store,reader);
    const input={titles:['Generated'],excerpts:['Generated'],asOf:'2026-09-25T01:00:00Z'};
    const allowed=await recall.recall(input,async()=>true);
    assert.deepEqual(allowed.relatedMaterials.map(m=>m.ref),[material.ref]);
    let checks=0;
    const withdrawn=await recall.recall(input,async()=>{await store.db.get('SELECT 1');return ++checks===1;});
    assert.deepEqual(withdrawn.relatedMaterials,[]);
    assert.deepEqual(withdrawn.evidenceIds,[]);
  }finally{await service.close();await queue.close();}
});
import {AssistantChangeFeed} from '../src/assistant-change-feed.js';
test('concurrent change polls drive one automatic batch and compact only after settlement',async t=>{
  const store=await setup(t);
  const {service,queue,materials,sources,auth,check,batch}=fixture(store);
  const feed=new AssistantChangeFeed(store,materials,auth,check,Date.now,0);
  try{
    await feed.initialize();await service.initialize();await batch.start();
    const material=await publishedSource(sources,'custom');
    const original=material.members[0].ref;
    await materials.publish(material);
    await store.db.transaction(async()=>{await auth.receive(original,{sourceId:'fixture-source'});});
    await feed.tick();
    const changes=await feed.ready();
    assert.equal(changes.length,1);
    assert.deepEqual(await feed.selectReady(1,()=>true,()=>{},async()=>false),[]);
    await Promise.all([service.tick(feed),service.tick(feed)]);
    const ids=await store.db.all<{id:string}>("SELECT id FROM jobs WHERE kind='batch.item'");
    assert.equal(ids.length,1);
    await queue.drain(ids.map(row=>row.id));
    await service.tick(feed);
    assert.equal((await store.db.get("SELECT state FROM task_records WHERE id=$1",[changes[0].task.id]))?.state,'succeeded');
    assert.equal((await store.db.get("SELECT input_json->>'settled' settled FROM task_records WHERE kind='assistant.followup'"))?.settled,'true');
    assert.deepEqual(await service.feedStatus(),{pendingCount:0,blockedCount:0,canRetry:false});
  }finally{await service.close();await queue.close();auth.close();}
});
import {AssistantOnboarding} from '../src/assistant-onboarding.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
test('onboarding selects once, rolls back receipts and hides a withdrawn source before returning progress',async t=>{
  const store=await setup(t);
  const {service,queue,materials,sources,auth,check,batch,reader}=fixture(store);
  const pipeline=new MemoryPipeline({store,memories:reader.memories,models:{configured:()=>false,model:()=> 'generated'},phases:{query:async()=>{throw Error('Unexpected query');}}});
  const run=new AssistantOnboarding(store,materials,reader,auth,pipeline,()=>[],check);
  try{
    await pipeline.initialize();run.bindOutputs(batch,new AssistantCards(store,reader));
    const now=new Date(Date.now()-60_000).toISOString(),body='Generated intake';
    await sources.register({id:'fixture-source',name:'Generated',deviceId:'generated',kind:'custom',platform:'import',retention:'archive',enabled:true});
    const origin=await sources.upsert('fixture-source',{externalId:'generated',revision:'1',observedAt:now,kind:'message',layer:'original',text:body});
    const material=draft(body);
    await materials.publish({...material,kind:'mote.note',origin:{...material.origin,firstAt:now,lastAt:now},
      coverage:{state:'pending'},members:[{id:'member',kind:'capture',ref:'capture:'+origin.id}]});
    const command=randomUUID(),input={sources:['fixture-source'],window:{days:30}};
    await assert.rejects(store.db.transaction(async()=>{await run.start(input,command);throw Error('receipt');}),/receipt/);
    assert.equal((await store.db.all("SELECT id FROM task_records WHERE kind='assistant.onboarding'")).length,0);
    const [a,b]=await Promise.all([run.start(input,command),run.start(input,command)]);
    assert.equal(a.id,b.id);
    await run.tick();
    const selected=await run.get(a.id);
    assert.equal(selected.items.length,1);
    assert.equal((await run.get(a.id,{kind:'selection',evidenceIds:[]})).items.length,0);
    await assert.rejects(run.start({...input,window:{days:7}},command),{statusCode:409});
    await assert.rejects(store.db.transaction(async()=>{await sources.update('fixture-source',{enabled:false});throw Error('restore');}),/restore/);
    assert.equal((await run.get(a.id)).items.length,1);
    await sources.update('fixture-source',{enabled:false});
    assert.equal((await run.get(a.id)).items.length,0);
    assert.equal((await store.db.get("SELECT metadata_json->>'error_code' withdrawn FROM assistant_control_state WHERE kind='assistant_onboarding_item'"))?.withdrawn,'onboarding_source_unavailable');
  }finally{await run.close();await service.close();await pipeline.close();await queue.close();auth.close();}
});

test('follow-up history reads correction identities in one pass without returning private bodies',async t=>{
  const store=await setup(t),storage=new AssistantFollowupStorage(store);
  const ids=[randomUUID(),randomUUID(),randomUUID()],noteId=randomUUID();
  for(const [i,id] of ids.entries()){
    const row={id,status:'published',fingerprint:String(i).repeat(64),statement:'generated private note',
      supersededBy:ids[i+1],correction:i?{memoryId:ids[i-1],fingerprint:String(i-1).repeat(64),noteId}:undefined};
    await store.db.run('INSERT INTO memories(id,json) VALUES($1,$2)',[id,JSON.stringify(row)]);
  }
  const links=await storage.correctionLinks([ids[0],ids[0]]);
  assert.equal(links.size,3);
  assert.equal(links.get(ids[0])?.supersededBy,ids[1]);
  assert.equal(links.get(ids[1])?.supersededBy,ids[2]);
  assert.deepEqual(links.get(ids[2])?.correction,{memoryId:ids[1],fingerprint:'1'.repeat(64),noteId});
  for(const link of links.values())assert.equal('statement' in link,false);
  await store.db.run("UPDATE memories SET json=jsonb_set(json,'{supersededBy}',to_jsonb($1::text)) WHERE id=$2",[ids[0],ids[2]]);
  const cycle=await storage.correctionLinks([ids[0]]);
  assert.equal(cycle.size,3);
  assert.equal(cycle.get(ids[2])?.supersededBy,ids[0]);
});

test('original intake writes its change in the member savepoint and rolls back device admission with the member',async t=>{
  const store=await setup(t),db=store.db;
  const auth=new BackgroundModelAuthorization(store,()=>[]),materials=new MaterialStore(store);
  t.after(async()=>{auth.close();await materials.index?.close();});
  const feed=new AssistantChangeFeed(store,materials,auth,async()=>{});
  await feed.initialize();
  await assert.rejects(allocateSequence(db,'assistant_change_log'),/requires an active transaction/);
  const transactions=t.mock.method(db,'transaction');
  const writes=t.mock.method(PgTransaction.prototype,'run');
  let nested=0;
  store.captureInputReceived=async input=>{
    const start=transactions.mock.callCount();
    await auth.receive('capture:'+input.id,{sourceId:input.deviceId});
    nested+=transactions.mock.callCount()-start;
  };
  const items=['denied','accepted','another','other'].map((deviceName,i)=>captureSchema.parse({
    id:randomUUID(),deviceId:i===3?'second':'first',deviceName,platform:'android',source:'memory',
    capturedAt:'2026-09-20T20:00:00Z',durationMs:0,ocrText:'Generated change admission',
  }));
  const outcomes=await store.ingestSettled(items,undefined,(_,i)=>{if(i===0)throw Error('denied');});
  assert.deepEqual(outcomes.map(item=>!!item.result),[false,true,true,true]);
  assert.deepEqual((await store.devices()).map(device=>device.deviceName),['accepted','other']);
  assert.deepEqual(await db.all("SELECT seq,identity FROM assistant_change_log WHERE kind='original' ORDER BY seq"),
    items.slice(1).map((item,i)=>({seq:i+1,identity:'capture:'+item.id})));
  assert.equal(await store.changeCursor(),3);
  assert.deepEqual({nested,attempts:writes.mock.calls.filter(call=>call.arguments[0].startsWith('INSERT INTO devices')).length},
    {nested:0,attempts:3},'each device needs only its first successful registration per chunk');
});
