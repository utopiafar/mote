import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setImmediate as flushImmediate} from 'node:timers/promises';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {Conversations} from '../src/conversations.js';
import {MemoryStore} from '../src/memory.js';
import type {MemoryPipeline} from '../src/memory-pipeline.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {MemoryIntegrationSettings} from '../src/memory-integration-settings.js';
import type {FileStore} from '../src/files.js';
import {createMemoryLifecycleService} from '../src/plugins/memory-lifecycle-service.js';

const flush=()=>flushImmediate();
// A database round trip can span several turns. Observe exactly the first
// dispatch before the next scheduled recovery turn.
async function dispatched(runs:string[],count:number){
  const deadline=Date.now()+3000;
  while(runs.length<count&&Date.now()<deadline)await flush();
  assert.equal(runs.length,count);
}

async function fixture(t:test.TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-lifecycle-plugin-')),store=await openTestStore(directory);
  const engine=new ExecutionEngine(store);
  const conversations=new Conversations(store),memories=new MemoryStore(store),runs:string[]=[];
  const pending=new Map<string,(value:unknown)=>void>();
  const integrationSettings=new MemoryIntegrationSettings(store,new MemoryStrategies());
  const pipeline={
    run(id:string){runs.push(id);return new Promise(resolve=>pending.set(id,resolve));},
  } as unknown as MemoryPipeline;
  const platform=createMemoryLifecycleService({
    store,executor:engine,configured:()=>true,conversations,files:{} as FileStore,memories,pipeline,integrationSettings,
    query:async()=>({answer:'Generated fixture',citations:[],trace:[],runId:randomUUID()}),
    model:()=> 'generated-model',pollIntervalMs:60000,recoveryIntervalMs:5000,
  });
  t.after(async()=>{
    for(const resolve of pending.values())resolve(undefined);
    await platform.close();
    await engine.close();
    await store.close();
    rmSync(directory,{recursive:true,force:true});
  });
  return {directory,store,engine,platform,runs,integrationSettings,resolve:(id:string)=>{pending.get(id)?.(undefined);pending.delete(id);}};
}

async function recoverableJob(store:Store,id:string,status='queued'){
  await store.db.run('INSERT INTO memory_jobs(id,created_at,json) VALUES($1,clock_timestamp(),$2)', [id,JSON.stringify({id,status,activationRequired:false})]);
  return id;
}

test('repeated start/quiesce keeps one extension set and one owned poll',async t=>{
  const f=await fixture(t);
  t.mock.timers.enable({apis:['setInterval']});
  let ticks=0;
  await f.platform.prepare();
  f.platform.lifecycle.tick=async()=>{ticks++;};
  assert.deepEqual((await f.platform.lifecycle.view()).extensions.map(extension=>extension.id),['extraction','consolidation','working','insights']);
  f.platform.start();f.platform.start();await flush();
  t.mock.timers.tick(60000);await flush();
  assert.equal(ticks,1,'a second start must not install a second poll');
  f.platform.quiesce('disabled');t.mock.timers.tick(180000);await flush();
  assert.equal(ticks,1,'quiesce stops the activation poll');
  await f.platform.stop('disabled');
  f.platform.start();t.mock.timers.tick(60000);await flush();
  assert.equal(ticks,2,'re-enable resumes the same single extension set');
  assert.equal((await f.platform.lifecycle.view()).extensions.length,4);
  await f.platform.stop('disabled');
  assert.equal((await f.platform.lifecycle.view()).extensions.length,4,'stop keeps exactly the registered defaults');
});

test('stop fences an executing extension and its late commit never advances the window',async t=>{
  const f=await fixture(t);
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  await f.platform.prepare();
  await f.platform.lifecycle.replace({id:'extraction',version:'generated',stream:'evidence',async run(_window,checkpoint,execution){
    await checkpoint('generated-child');entered();await held;
    await execution!.commit(async ()=>await f.store.db.run("INSERT INTO runtime_state(key,value) VALUES('generated-late-result','1')"));
  }});
  f.platform.start();
  await f.platform.lifecycle.request('extraction',[randomUUID()],'generated-window');
  const running=f.platform.tick();await started;
  const stopping=f.platform.stop('disabled');release();
  await Promise.all([running,stopping]);
  const state=(await f.platform.lifecycle.view()).extensions.find(extension=>extension.id==='extraction')!;
  assert.equal(state.cursor,0);assert.equal(state.active?.checkpoint,'generated-child');
  assert.equal(await f.store.db.get("SELECT 1 FROM runtime_state WHERE key='generated-late-result'"),undefined);
});

test('recovery observes each durable job once while in flight and never replays a completed one',async t=>{
  const f=await fixture(t);
  const job=await recoverableJob(f.store,randomUUID());
  await f.platform.prepare();f.platform.start();await dispatched(f.runs,1);
  assert.deepEqual(f.runs,[job]);
  f.platform.start();await flush();
  assert.deepEqual(f.runs,[job],'an active activation does not recover the same job twice');
  await f.platform.stop('disabled');f.platform.start();await flush();
  assert.deepEqual(f.runs,[job],'re-enable coalesces an already accepted recovery run');
  await f.store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('completed'::text)) WHERE id=$1", [job]);
  f.resolve(job);
  await flush();await f.platform.stop('disabled');f.platform.start();await f.platform.stop('disabled');
  assert.deepEqual(f.runs,[job],'a completed job is not replayed after restart');
  assert.equal((await f.platform.lifecycle.view()).extensions.length,4);
});

test('startup recovery yields between durable jobs and quiesce fences the remainder',async t=>{
  const f=await fixture(t),first=await recoverableJob(f.store,randomUUID()),second=await recoverableJob(f.store,randomUUID());
  await f.platform.prepare();f.platform.start();
  assert.deepEqual(f.runs,[],'ready does not open the first job in the current turn');
  await dispatched(f.runs,1);assert.deepEqual(f.runs,[first]);
  await f.platform.stop('disabled');assert.deepEqual(f.runs,[first]);
  f.platform.start();await dispatched(f.runs,2);
  assert.deepEqual(f.runs,[first,second]);
});

test('mid-prepare failure releases the partial lifecycle and a retry installs one clean registration set',async t=>{
  const f=await fixture(t);
  const failed=t.mock.method(f.integrationSettings,'selection',async()=>{throw Error('Generated lifecycle registration failure');});
  await assert.rejects(async ()=>await f.platform.prepare(),/Generated lifecycle registration failure/);
  assert.throws(()=>f.platform.start(),{statusCode:503});
  failed.mock.restore();
  await f.platform.prepare();
  assert.equal((await f.platform.lifecycle.view()).extensions.length,4);
  assert.doesNotThrow(()=>f.platform.start());
});

test('periodic recovery skips jobs already active in the pipeline',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-lifecycle-active-')),store=await openTestStore(directory);
  const engine=new ExecutionEngine(store),conversations=new Conversations(store),memories=new MemoryStore(store);
  const activeId=await recoverableJob(store,randomUUID()),inactiveId=await recoverableJob(store,randomUUID());
  const runs:string[]=[],active=new Set([activeId]);
  const pipeline={
    isActive:(id:string)=>active.has(id),
    run:(id:string)=>{runs.push(id);active.add(id);return Promise.resolve();},
  } as unknown as MemoryPipeline;
  const integrationSettings=new MemoryIntegrationSettings(store,new MemoryStrategies());
  const platform=createMemoryLifecycleService({
    store,executor:engine,configured:()=>true,conversations,files:{} as FileStore,memories,pipeline,integrationSettings,
    query:async()=>({answer:'Generated fixture',citations:[],trace:[],runId:randomUUID()}),
    model:()=>'generated-model',pollIntervalMs:60000,recoveryIntervalMs:5000,
  });
  t.after(async()=>{await platform.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  await platform.prepare();platform.start();
  await dispatched(runs,1);
  assert.deepEqual(runs,[inactiveId],'already-active queued job is not re-entered by recovery');
  await platform.tick();await flush();await flush();
  assert.deepEqual(runs,[inactiveId],'subsequent recovery ticks do not re-enter jobs now tracked active');
});
