import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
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
import {MaterialStore} from '../src/materials.js';
import {JobQueue} from '../src/job-queue.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {BatchProcessing} from '../src/batch-processing.js';
import {AssistantCommitments} from '../src/assistant-commitments.js';
import {AssistantFollowup} from '../src/assistant-followup.js';
import {readFollowupStatus} from '../src/assistant-followup-status.js';
function fixture(store:EvidenceStore){
  const reader=new EvidenceReader(store,new SourceStore(store)),materials=new MaterialStore(store);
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
    new AssistantMatters(store),batch,check,undefined,auth,()=>true);
  return {service,queue,materials,batch};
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
  assert.deepEqual(await readFollowupStatus(db,policy),{pendingCount:257,blockedCount:1,canRetry:true});
  assert.deepEqual(await readFollowupStatus(db,{...policy,autoOn:false}),{pendingCount:1,blockedCount:1,canRetry:false});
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
