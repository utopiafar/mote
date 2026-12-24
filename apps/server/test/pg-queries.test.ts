import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {EvidenceStore} from '../src/evidence-store.js';
import {QueryRuns,type QueryRunCallbacks} from '../src/query-runs.js';

const request={question:'Generated question'};
const result={runId:randomUUID(),answer:'Generated reply',trace:[],citations:[]};
const receipt={conversationId:randomUUID(),turnId:randomUUID()};
async function setup(t:import('node:test').TestContext,overrides:Partial<QueryRunCallbacks>={}){
  const dir=await mkdtemp('/tmp/mote-pg-query-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  let runs:QueryRuns|undefined;
  t.after(async()=>{try{await runs?.stop();}finally{await store.close();await rm(dir,{recursive:true,force:true});}});
  runs=new QueryRuns(store,{prepare:async()=>request,query:async()=>result,commit:async()=>receipt,...overrides});
  await runs.initialize();
  return {store,runs};
}

test('query admission is idempotent and durable progress precedes the committed answer',async t=>{
  const gate=Promise.withResolvers<void>(),id=randomUUID();
  let calls=0;
  const {runs,store}=await setup(t,{query:async input=>{
    calls++;await gate.promise;
    input.onProgress?.({stage:'model',step:1});
    input.onProgress?.({stage:'validating',step:2});
    return result;
  }});
  const [first,replay]=await Promise.all([runs.start(id,request),runs.start(id,request)]);
  assert.deepEqual(first.id,replay.id);
  await assert.rejects(runs.start(id,{question:'Changed'}),/different request/);
  const events:string[]=[];
  const off=await runs.subscribe(id,event=>events.push(event.type));
  gate.resolve();
  const settled=await runs.waitForSettlement(id);
  await runs.close();
  off();
  assert.equal(calls,1);
  assert.equal(settled.status,'completed');
  assert.equal(settled.turnId,receipt.turnId);
  assert.deepEqual(settled.events.map(event=>event.step),[1,2]);
  assert.deepEqual(events,['snapshot','progress','progress','done']);
  assert.equal((await runs.list())[0]?.status,'completed');
  const row=await store.db.get<{json:unknown}>('SELECT json FROM query_runs WHERE id=$1',[id]);
  assert.doesNotMatch(JSON.stringify(row),/Generated (reply|question)/);
});

test('late authority rejection rolls back a query participant and its publication',async t=>{
  const id=randomUUID();
  let allowed=true,published=false;
  const {runs,store}=await setup(t,{
    assertModelWork:async()=>{if(!allowed)throw Error('revoked');},
    commit:async()=>{
      await store.db.run('INSERT INTO synthetic_receipts VALUES ($1)',[id]);
      store.db.afterCommit(()=>{published=true;});
      allowed=false;
      return receipt;
    }
  });
  await store.db.exec('CREATE TABLE synthetic_receipts(id text primary key)');
  await assert.rejects(runs.perform(id,request),/revoked/);
  assert.equal((await runs.get(id)).status,'failed');
  assert.equal(published,false);
  assert.deepEqual(await store.db.all('SELECT * FROM synthetic_receipts'),[]);
});

test('cancellation wins over a delayed generated response and interrupted orphan runs recover',async t=>{
  const gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),id=randomUUID();
  let committed=false;
  const {runs,store}=await setup(t,{query:async()=>{started.resolve();await gate.promise;return result;},commit:async()=>{committed=true;return receipt;}});
  await runs.start(id,request);
  await started.promise;
  const settled=runs.waitForSettlement(id);
  assert.equal((await runs.cancel(id)).status,'cancelled');
  gate.resolve();
  assert.equal((await settled).status,'cancelled');
  await runs.close();
  assert.equal(committed,false);
  await store.db.run("UPDATE query_runs SET json=json || $1::jsonb WHERE id=$2",[JSON.stringify({status:'running'}),id]);
  const next=new QueryRuns(store,{prepare:async()=>request,query:async()=>result,commit:async()=>receipt});
  try{await next.initialize();assert.equal((await next.get(id)).error?.code,'interrupted');}
  finally{await next.stop();}
});
