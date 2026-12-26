import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import type {QueryResult} from '@mote/shared';
import {Conversations} from '../src/conversations.js';
import {EvidenceStore} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-dialogue-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return {store,chat:new Conversations(store),peer:new Conversations(store)};
}
const answer=(runId:string,ids:string[]=[]):QueryResult=>({
  runId,answer:'Generated answer',trace:[],citations:ids.map(id=>({id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:'Generated'})),
  evidenceDependencies:{version:1,complete:true,ids}
});

test('concurrent first contact, request replay, queue heads and exclusive sequence cursors survive reload',async t=>{
  const {chat,peer}=await setup(t);
  const [a,b]=await Promise.all([chat.main(),peer.main()]);
  assert.deepEqual(a,b);
  const input={conversationId:a.id,question:'Generated request',clientRequestId:'request',attachments:[{name:'generated',id:'absent',mimeType:'image/png'}]};
  const [one,replay]=await Promise.all([chat.receive(input),peer.receive(input)]);
  assert.deepEqual(one,replay);
  await assert.rejects(chat.receive({...input,question:'Different'}),/different message/);
  const more=await Promise.all([peer.receive({conversationId:a.id,question:'Second'}),chat.receive({conversationId:a.id,question:'Third'})]);
  assert.deepEqual(more.map(m=>m.seq).sort(),[1,2]);
  assert.deepEqual(await chat.pendingHeads(),[one]);
  assert.equal((await peer.pendingHeads({parallel:true})).length,3);
  const page=await chat.page(a.id,{limit:2});
  assert.equal(page.nextCursor,'1');
  assert.equal((await chat.page(a.id,{cursor:page.nextCursor})).turns[0]?.attachments?.length,0);
  assert.equal((await chat.get(a.id)).turnCount,0);
  const queued=await peer.attachRun(one.id,'generated',{expectedVersion:one.version});
  const running=await chat.running(one.id,{expectedVersion:queued.version});
  await assert.rejects(peer.complete(one.id,answer('generated'),{expectedVersion:queued.version}),/changed/);
  const done=await chat.complete(one.id,answer('generated'),{expectedVersion:running.version});
  assert.deepEqual(await peer.messageForRun('generated'),done);
  assert.deepEqual(await chat.messageByClientRequestId('request'),done);
  assert.equal((await peer.pendingHeads())[0]?.seq,1);
  assert.equal((await chat.list()).items[0]?.turnCount,3);
  assert.equal((await peer.get(a.id)).turnCount,1);
});

test('history receipts are bound to the delivered answer and invalidated by a forgotten original',async t=>{
  const {chat,peer,store}=await setup(t);
  const sources=new SourceStore(store);
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  const {id}=await sources.upsert('generated',{externalId:'record',revision:'1',observedAt:'2026-09-16T00:00:00Z',kind:'message',layer:'original',text:'Generated'});
  const {conversationId}=await chat.append(undefined,{question:'Generated question',evidenceIds:[id]},answer('run',[id]));
  const conversation=await peer.get(conversationId);
  const receipt=chat.historyContext(conversation);
  assert.deepEqual(receipt.evidenceDependencies,{version:1,complete:true,ids:[id]});
  assert.equal((await peer.assertHistoryContext(receipt)).size,0);
  assert.equal((await peer.referenceAvailability(conversationId,id)).available,true);
  await assert.rejects(chat.assertHistoryContext({...receipt,revision:receipt.revision+1}),/current/);
  await store.forget(id);
  await assert.rejects(chat.assertHistoryContext(receipt),/lineage|current/);
  assert.equal((await peer.referenceAvailability(conversationId,id)).available,false);
  assert.doesNotMatch(JSON.stringify(await chat.get(conversationId)),/Generated answer/);
});

test('failed authorization receipt rolls back completion and successful retries publish one terminal turn',async t=>{
  const {chat,peer,store}=await setup(t);
  const message=await chat.receive({question:'Generated question'});
  chat.onTurnReceived=async()=>{throw Error('generated rejection');};
  await assert.rejects(chat.complete(message.id,answer('result'),{expectedVersion:1}),/generated rejection/);
  assert.deepEqual(await peer.message(message.id),message);
  let count=0;
  chat.onTurnReceived=async id=>{await store.db.run("INSERT INTO runtime_state(key,value) VALUES ($1,'ok')",['receipt:'+id]);count++;};
  await chat.complete(message.id,answer('result'),{expectedVersion:1});
  await chat.complete(message.id,answer('result'),{expectedVersion:1});
  assert.equal(count,1);
  const previous=await chat.get(message.conversationId);
  await chat.appendFailure(previous,{question:'Failed'},{code:'generated',message:'failed'});
  await assert.rejects(peer.append(previous,{question:'Stale'},answer('late')),/changed/);
  assert.deepEqual(await chat.delete(message.conversationId),{deleted:1});
  assert.equal(await peer.hasMessage(message.id),false);
});

test('task requests race once and deletion removes private inputs and results of the linked task and batch',async t=>{
  const {chat,store}=await setup(t);
  const {TaskRecords}=await import('../src/task-records.js');
  const tasks=new TaskRecords(store);
  const message=await chat.receive({question:'Generated question'});
  const evidenceDependencies={version:1 as const,complete:true,ids:[]};
  const payload={kind:'assistant.task',operationId:'op',requestId:'request',input:{private:'generated'},evidenceDependencies};
  const approve=async()=>{await store.db.get('SELECT 1');};
  const [task,replay]=await Promise.all([tasks.create(payload,approve),tasks.create(payload,approve)]);
  assert.deepEqual(task,replay);
  await assert.rejects(tasks.input(task.id,task.revision,async()=>{throw Error('withdrawn');}),/withdrawn/);
  assert.deepEqual(await tasks.input(task.id,task.revision,approve),payload.input);
  const child=await tasks.create({...payload,kind:'batch',requestId:'child'},approve);
  const result=await tasks.saveResult(task.id,task.revision,{private:'result'},evidenceDependencies,approve);
  assert.deepEqual(await tasks.result(task.id,result.revision,approve),{private:'result'});
  await store.db.run(`INSERT INTO assistant_control_state(id,item_id,kind,metadata_json) VALUES('generated',$1,'assistant_task_turn',$2)`,
    [task.id,{conversation_id:message.conversationId,turn_id:message.id,draft_revision:1}]);
  await chat.delete(message.conversationId);
  for(const id of [task.id,child.id]){
    assert.equal((await tasks.get(id)).state,'stale');
    assert.deepEqual(await store.db.get('SELECT input_json,result_json FROM task_records WHERE id=$1',[id]),{input_json:null,result_json:null});
  }
  await assert.rejects(tasks.result(task.id,result.revision,approve),/changed/);
});

test('a live page discards its in-flight rows when a peer completes a pending turn',async t=>{
  const {chat,peer,store}=await setup(t);
  const {conversationId}=await chat.append(undefined,{question:'First'},answer('first'));
  const pending=await chat.receive({conversationId,question:'Second'});
  const original=store.evidenceMetadata.bind(store);
  let completed=false;
  store.evidenceMetadata=async(...args)=>{
    const records=await original(...args);
    if(!completed){
      completed=true;
      await peer.complete(pending.id,answer('second'),{expectedVersion:pending.version});
    }
    return records;
  };
  const page=await chat.page(conversationId,{anchor:pending.id,limit:1});
  assert.ok(completed);
  assert.equal(page.nextCursor,'1');
  assert.equal(page.turnCount,2);
  assert.equal(page.status,'completed');
  assert.deepEqual(page.turns.map(turn=>[turn.id,turn.status,turn.result?.runId]),[[pending.id,'completed','second']]);
  assert.deepEqual(page,await peer.page(conversationId,{anchor:pending.id,limit:1}));
});

test('a second revision change while reloading a live page still fails closed',async t=>{
  const {chat,peer,store}=await setup(t);
  const {conversationId}=await chat.append(undefined,{question:'First'},answer('first'));
  const pending=[await chat.receive({conversationId,question:'Second'}),await chat.receive({conversationId,question:'Third'})];
  const original=store.evidenceMetadata.bind(store);
  store.evidenceMetadata=async(...args)=>{
    const records=await original(...args);
    const next=pending.shift();
    if(next)await peer.cancel(next.id);
    return records;
  };
  // Only the first answer is in this window. Each hydration races a new
  // terminal turn past the cursor, changing the conversation revision.
  await assert.rejects(chat.page(conversationId,{cursor:'1'}),{statusCode:409});
  assert.equal(pending.length,0);
});

for(const read of ['history','page'] as const)test(read==='page'
  ?'a live page discards an answer forgotten during hydration'
  :'a concurrent forget during history hydration cannot return the erased body or validate the old receipt',async t=>{
  const {chat,store}=await setup(t);
  const sources=new SourceStore(store);
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  const {id}=await sources.upsert('generated',{externalId:'record',revision:'1',observedAt:'2026-09-16T00:00:00Z',kind:'message',layer:'original',text:'Generated'});
  const {conversationId}=await chat.append(undefined,{question:'Generated question'},answer('run',[id]));
  const receipt=chat.historyContext(await chat.get(conversationId));
  const original=store.evidenceMetadata.bind(store);
  let forgotten=false;
  store.evidenceMetadata=async(...args)=>{
    const records=await original(...args);
    if(!forgotten){forgotten=true;await store.forget(id);}
    return records;
  };
  if(read==='history')await assert.rejects(chat.get(conversationId),/changed/);
  else{
    const page=await chat.page(conversationId);
    assert.equal(page.turns[0]?.evidenceDeleted,true);
    assert.doesNotMatch(JSON.stringify(page),/Generated answer/);
  }
  assert.ok(forgotten);
  await assert.rejects(chat.assertHistoryContext(receipt),/lineage|current/);
  assert.doesNotMatch(JSON.stringify(await chat.get(conversationId)),/Generated answer/);
});

import {WorkingMemory} from '../src/working-memory.js';
import {defaultLifecycleSettings} from '../src/memory-lifecycle.js';

test('working summary compare and swap rejects a reset during generation and keeps the original history',async t=>{
  const {chat,peer,store}=await setup(t);
  const {conversationId:id}=await chat.append(undefined,{question:'First'},answer('a'));
  const a=new WorkingMemory(store,chat),b=new WorkingMemory(store,peer);
  const original=await chat.get(id);
  await assert.rejects(a.compact(id,defaultLifecycleSettings,async()=>{
    assert.equal((await b.reset(id)).version,1);
    return answer('late');
  },original.turns[0]!.seq),/changed while compacting/);
  assert.equal(await a.get(await chat.get(id)),undefined);
  await chat.append(await chat.get(id),{question:'Second'},answer('b'));
  const current=await chat.get(id),through=current.turns.at(-1)!.seq;
  await b.compact(id,defaultLifecycleSettings,async()=>answer('fresh'),through);
  assert.equal((await a.get(current))?.coveredThroughSeq,through);
  assert.equal((await a.get(original)),undefined);
  assert.equal((await b.get(current))?.text,'Generated answer');
  const [one,two]=await Promise.all([a.reset(id),b.reset(id)]);
  assert.deepEqual([one.version,two.version].sort(),[2,3]);
  assert.equal((await chat.get(id)).turns.length,2);
  assert.equal(await a.get(current),undefined);
});

import {conversationHistoryReader} from '../src/conversation-history.js';
import type {QueryInput} from '@mote/agent';
test('catalog history awaits authorization and pins only disclosed turns below the exclusive query boundary',async t=>{
  const {store,chat}=await setup(t);
  const {conversationId}=await chat.append(undefined,{question:'Generated prior'},answer('prior'));
  await chat.append(await chat.get(conversationId),{question:'Generated excluded'},answer('excluded'));
  await chat.append(await chat.get(conversationId),{question:'Later message'},answer('later'));
  const saved=await chat.get(conversationId);
  await store.db.run("INSERT INTO query_runs(id,request_hash,json) VALUES('generated','request',$1)",[{conversationId}]);
  const input:QueryInput={question:'Generated lookup',executionLane:'interactive',traceContext:{operationId:'query:generated'},
    conversation:{turns:[],omittedTurns:0,historyContext:chat.historyContext(saved,[]),evidenceDependencies:{version:1,complete:true,ids:[]}}};
  let revoked=false;
  const history=conversationHistoryReader({store,conversations:chat,current:()=>input,historyBeforeSeq:()=>2,assert:async value=>{
    await store.db.get('SELECT 1');
    if(value.conversation?.turns.some(turn=>turn.question==='Generated excluded'))throw Error('excluded');
    if(revoked&&value.question==='Generated lookup')throw Error('revoked');
  }});
  const page=await history({path:'/_conversation/history'});
  assert.deepEqual(page?.items.map(turn=>turn.id),[saved.turns[0].id]);
  assert.deepEqual(input.conversation!.historyContext!.turns.map(turn=>turn.id),[saved.turns[0].id]);
  revoked=true;
  await assert.rejects(history({path:'/_conversation/history'}),/revoked/);
});
