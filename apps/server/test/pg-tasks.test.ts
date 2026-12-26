import {TaskRecords} from '../src/task-records.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-tasks-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}
import {captureSchema} from '@mote/shared';
import {AssistantTasks} from '../src/assistant-tasks.js';
import {AssistantDrafts} from '../src/assistant-drafts.js';
import {AssistantCards} from '../src/assistant-cards.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {OwnerQuestions} from '../src/owner-questions.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore} from '../src/materials.js';
import {Conversations} from '../src/conversations.js';
import {SourceContextStore} from '../src/source-context.js';
import {JobQueue} from '../src/job-queue.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {BatchProcessing} from '../src/batch-processing.js';

for(const steering of [false,true])test('the owner starts a saved draft once and the conversation tracks the admitted task and batch, steering '+steering,async t=>{
  const store=await setup(t),id=randomUUID(),capturedAt='2026-09-24T01:03:00Z';
  await store.ingest(captureSchema.parse({id,capturedAt,platform:'import',source:'note',deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Generated note'}));
  const queue=new JobQueue(store),auth=new BackgroundModelAuthorization(store,()=>[]),reader=new EvidenceReader(store,new SourceStore(store));
  queue.bindModelAuthority(auth);
  const chat=new Conversations(store),drafts=new AssistantDrafts(chat),questions=new OwnerQuestions(store);
  const cards=new AssistantCards(store,reader),matters=new AssistantMatters(store);
  let batches:BatchProcessing,calls=0;
  const tasks=new AssistantTasks(store,cards,matters,reader,new MaterialStore(store),chat,new SourceContextStore(store),()=>batches,()=>[],questions,undefined,steering?{workState:id=>auth.workState(id),isCurrentGrant:(id,fence)=>queue.isCurrentGrant(id,fence),abortLocal:id=>queue.abortLocal(id)}:undefined);
  const check=async(ids:readonly string[])=>assert.equal((await store.currentEvidenceIds(ids)).size,ids.length);
  const evidenceDependencies={version:1 as const,complete:true,ids:[id]},citations=[{id,capturedAt,appName:'Generated',excerpt:'Generated note'}];
  batches=new BatchProcessing(store,queue,auth,async input=>{
    const prepared=await tasks.prepareQuery(await tasks.withTaskContext(input));
    return tasks.execute(prepared,async value=>{
      assert.deepEqual(value.evidenceIds,[id]);calls++;
      return {answer:JSON.stringify({answer:'Verified summary',actions:steering?[{kind:'todo.create',todo:{title:'Generated reminder'},evidence:[{id,quote:'Generated note'}]}]:[]}),trace:[],citations,runId:randomUUID(),evidenceDependencies};
    },()=>({modelProfileId:"generated",modelOverride:"generated",configurationFingerprint:"generated",assertCurrent:async()=>{await store.db.get("SELECT 1");}}));
  },check,check,async result=>check(result.evidenceDependencies?.ids??[]),()=>undefined,()=>1,true,reader.memories,tasks);
  try{
    await tasks.initialize();
    await batches.start();
    drafts.setVersionValidator(context=>tasks.validateDraftVersion(context));
    drafts.register('assistant.task.start',context=>tasks.start(context));
    const scope={kind:'all' as const,evidenceIds:[id]},draft=drafts.issue({goal:'Summarize the note',scope});
    const {conversationId}=await chat.append(undefined,{question:'Generated question',evidenceIds:[id]},
      {answer:'Draft',draft,citations,runId:randomUUID(),trace:[],evidenceDependencies});
    const turnId=(await chat.get(conversationId)).turns[0].id;
    const command={conversationId,turnId,scope,goal:draft.goal,expectedRevision:1,requestId:draft.requestId,capability:'assistant.task.start'};
    await assert.rejects(store.db.transaction(async()=>{await drafts.command(command);throw Error('rollback');}),/rollback/);
    for(const table of ['jobs','task_records','assistant_control_state'])assert.equal((await store.db.all('SELECT id FROM '+table)).length,0);
    const [a,b]=await Promise.all([drafts.command(command),drafts.command(command)]);
    assert.deepEqual(a,b);
    const rows=await store.db.all<{id:string}>("SELECT id FROM jobs WHERE kind='batch.item'");
    assert.equal(rows.length,1);
    await queue.drain([rows[0].id]);
    const {items}=await tasks.byTurn(conversationId,turnId,scope);
    assert.equal(items.length,1);
    assert.equal(items[0].task.state,'completed');
    assert.equal(calls,1);
    assert.deepEqual(await drafts.command(command),a);
    const status=await tasks.byConversation(conversationId);
    assert.equal(status.items.length,1);
    assert.deepEqual((await tasks.byTurn(conversationId,turnId,{kind:'selection',sourceIds:[]})).items,[]);
    await assert.rejects(drafts.command({...command,goal:'Changed'}),/changed/);
    if(steering){
      const {FileStore}=await import('../src/files.js');
      const {Connections}=await import('../src/connections.js');
      const {createActionsServiceInputs}=await import('../src/action-service-inputs.js');
      const {createActionsServices}=await import('../src/plugins/actions-services.js');
      const sources=new SourceStore(store),files=new FileStore(store,sources),connections=new Connections(store,sources);
      await connections.init();
      const deps=createActionsServiceInputs({store,files,sources,connections,executor:queue,assistantTasks:tasks,
        query:async()=>{throw Error('unexpected model request');},configured:()=>false,actionProviders:()=>[],
        authorization:{credential:()=>undefined,connectionIdentity:()=>undefined}});
      const service=createActionsServices(deps.inputs),app=(await import('fastify')).default();
      try{
        await service.prepare();await service.start();service.routes(app);
        const request={taskId:items[0].task.id,expectedRevision:items[0].task.revision,index:0,scope};
        const create=()=>app.inject({method:'POST',url:'/api/assistant/action-commands',payload:request});
        const responses=await Promise.all([create(),create()]);
        for(const response of responses)assert.equal(response.statusCode,200,response.body);
        const linked=responses[0].json().drafts[0].linked;
        assert.equal(linked.kind,'todo.create');assert.deepEqual(responses[1].json().drafts[0].linked,linked);
        assert.equal((await store.db.all('SELECT id FROM todos')).length,1);
        assert.equal((await store.db.all("SELECT id FROM assistant_control_state WHERE kind='assistant_action_link'")).length,1);
      }finally{await app.close();await service.close();await connections.close();await files.close();}
    }
  }finally{await batches.close();await tasks.close();await queue.close();auth.close();}
});

import {AssistantChangeFeed} from '../src/assistant-change-feed.js';
test('the durable change cursor and its task commit once across concurrent polls and respect withdrawal',async t=>{
  const store=await setup(t),auth=new BackgroundModelAuthorization(store,()=>[]);
  t.after(()=>auth.close());
  const id=randomUUID(),sourceId='device:generated';
  const feed=new AssistantChangeFeed(store,new MaterialStore(store),auth,async ids=>{
    assert.equal((await store.currentEvidenceIds(ids)).size,ids.length);
  },Date.now,0);
  await feed.initialize();
  await store.ingest(captureSchema.parse({id,capturedAt:new Date().toISOString(),platform:'import',source:'note',deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Generated note'}));
  await assert.rejects(store.db.transaction(async()=>{
    await auth.receive('capture:'+id,{sourceId});
    throw Error('abort receive');
  }),/abort receive/);
  assert.equal(await feed.tick(),0);
  await store.db.transaction(async()=>{await auth.receive('capture:'+id,{sourceId});});
  const [a,b]=await Promise.all([feed.tick(),feed.tick()]);
  assert.equal(a+b,1);
  assert.equal((await feed.coverage()).cursor,1);
  const ready=await feed.selectReady(1,()=>true);
  assert.deepEqual(ready.map(r=>r.input.evidenceIds),[[id]]);
  const taskId=ready[0].task.id;
  assert.equal((await feed.ready([taskId])).length,1);
  await feed.defer(taskId);
  const records=new TaskRecords(store),before=await records.get(taskId);
  assert.equal(before.state,'blocked');
  assert.deepEqual(await feed.requeueBlockedWork([taskId],async()=>new Set()),[]);
  assert.deepEqual(await records.get(taskId),before);
  let published=false;
  await assert.rejects(feed.requeueBlockedWork([taskId],async()=>{
    store.db.beforeCommit(async()=>{throw Error('generated retry commit failure');});
    store.db.afterCommit(()=>{published=true;});
    return new Set([taskId]);
  }),/generated retry commit failure/);
  assert.equal(published,false);
  assert.deepEqual(await records.get(taskId),before);
  assert.deepEqual(await feed.requeueBlockedWork([taskId]),[taskId]);
  await auth.command({action:'exclude',revision:0,operationId:randomUUID(),excludedSourceIds:[sourceId]});
  assert.deepEqual(await feed.selectReady(1,()=>true),[]);
  assert.deepEqual(await feed.ready(),[]);
});
