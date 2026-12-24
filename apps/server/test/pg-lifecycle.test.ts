import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
import {MemoryLifecycle,defaultLifecycleSettings,storedMemoryLifecycleSettings} from '../src/memory-lifecycle.js';
import {MemoryAutomation} from '../src/memory-automation.js';
import {MemoryIntegrationSettings} from '../src/memory-integration-settings.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {recordMemoryLifecycleEvent,recordConversationLifecycleEvent} from '../src/memory-lifecycle-events.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-lifecycle-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}

test('memory stop and resume serialize competing commands and publish local cleanup only after commit',async t=>{
  const store=await setup(t),automation=new MemoryAutomation(store);
  await automation.initialize();
  const operationId=randomUUID(),input={operationId,expectedRevision:1};
  let cleanups=0;
  automation.onStop=async()=>{
    await store.db.run("INSERT INTO runtime_state(key,value) VALUES ('stop-receipt','yes')");
    return ()=>{cleanups++;};
  };
  await assert.rejects(store.db.transaction(async()=>{
    assert.equal((await automation.command('stop',input)).state,'paused');
    assert.equal(await automation.accepting(),false);
    assert.equal(cleanups,0);
    throw Error('abort stop');
  }),/abort stop/);
  assert.equal(cleanups,0);
  assert.equal(await automation.accepting(),true);
  await Promise.all([automation.command('stop',input),automation.command('stop',input)]);
  assert.equal(cleanups,1);
  assert.equal((await automation.view()).revision,2);
  await assert.rejects(automation.command('pause',input),/identity conflict/);
  const resumes=await Promise.allSettled([1,2].map(()=>automation.command('resume',{expectedRevision:2,operationId:randomUUID()})));
  assert.equal(resumes.filter(x=>x.status==='fulfilled').length,1);
  await automation.freeze(operationId);
  assert.equal(await automation.accepting(),false);
  await assert.rejects(automation.release(randomUUID()),/fence changed/);
  await automation.release(operationId);
  await automation.freeze(operationId);
  assert.equal(await automation.accepting(),true);
  assert.equal((await automation.view()).revision,5);
});

test('integration activation fences memory events independently of conversation increments',async t=>{
  const store=await setup(t),settings=new MemoryIntegrationSettings(store,new MemoryStrategies());
  await recordMemoryLifecycleEvent(store.db,'old','episode');
  await settings.initialize();
  const original=await settings.selection();
  assert.equal(original.afterSequence,1);
  assert.equal((await settings.view()).available,true);
  await recordConversationLifecycleEvent(store.db,'conversation');
  await recordMemoryLifecycleEvent(store.db,'new','episode');
  assert.deepEqual(await settings.eligible(['old','conversation','new'],1,3),['new']);
  settings.onApplied=async through=>{
    assert.equal(through,3);
    throw Error('revoke failed');
  };
  await assert.rejects(settings.configure({recipe:null}),/revoke failed/);
  assert.ok(await settings.current(original));
  settings.onApplied=undefined;
  const next=await settings.configure({recipe:null});
  assert.equal(next.afterSequence,3);
  assert.equal((await settings.configure({recipe:null})).activation,next.activation);
  assert.equal(await settings.current(original),false);
});

test('lifecycle freezes a journal window, resumes a persisted checkpoint and isolates later arrivals',async t=>{
  const store=await setup(t);
  const lifecycle=new MemoryLifecycle(store,()=>true);
  await lifecycle.configure({...defaultLifecycleSettings,working:{...defaultLifecycleSettings.working,enabled:true,minChanges:1}});
  assert.equal((await storedMemoryLifecycleSettings(store)).working.minChanges,1);
  await lifecycle.register({id:'working',stream:'conversation',version:'1',run:async(window,checkpoint)=>{
    assert.deepEqual(window.ids,['conversation']);
    await checkpoint('marker');
    await recordConversationLifecycleEvent(store.db,'later');
    throw Error('interrupt');
  }});
  await recordConversationLifecycleEvent(store.db,'conversation');
  await recordMemoryLifecycleEvent(store.db,'unrelated','episode');
  await lifecycle.tick();
  const pending=(await lifecycle.view()).extensions[0]!;
  assert.equal(pending.active?.checkpoint,'marker');
  assert.equal(pending.status,'failed');
  await lifecycle.close();
  const resumed=new MemoryLifecycle(store,()=>true);
  await resumed.register({id:'working',stream:'conversation',version:'1',run:async window=>{
    assert.equal(window.checkpoint,'marker');
    assert.deepEqual(window.ids,['conversation']);
  }});
  await resumed.retry('working',pending.active!.id);
  await resumed.tick();
  const result=(await resumed.view()).extensions[0]!;
  assert.equal(result.cursor,1);
  assert.equal(result.pendingChanges,1);
  assert.equal(result.active,undefined);
  await resumed.close();
});

test('cancellation from another lifecycle owner rejects a late checkpoint without clearing the window',async t=>{
  const store=await setup(t),a=new MemoryLifecycle(store,()=>true),b=new MemoryLifecycle(store,()=>true);
  let denied=false;
  await a.register({id:'working',stream:'conversation',version:'1',run:async(window,save)=>{
    await b.cancel('working',window.id);
    await assert.rejects(save('too late'),/authority changed/);
    denied=true;
  }});
  await b.register({id:'working',stream:'conversation',version:'1',run:async()=>{throw Error('unexpected');}});
  const id=await a.request('working',['manual'],'start');
  await a.tick();
  assert.ok(denied);
  const state=(await b.view()).extensions[0]!;
  assert.equal(state.status,'cancelled');
  assert.equal(state.active?.id,id);
  assert.equal(state.active?.checkpoint,'start');
  await Promise.all([a.close(),b.close()]);
});

import {JobQueue} from '../src/job-queue.js';
import {createMemoryControl} from '../src/memory-control.js';

test('the lifecycle job grant commits a checkpoint and the automatic stop rolls back all participants on failure',async t=>{
  const store=await setup(t),executor=new JobQueue(store),lifecycle=new MemoryLifecycle(store,()=>true,Date.now,executor);
  const automation=new MemoryAutomation(store);
  try{
    await lifecycle.register({id:'extraction',stream:'artifact',version:'1',run:async(_window,checkpoint,execution)=>{
      assert.ok(execution);
      await execution.commit(async()=>{
        await store.db.run("INSERT INTO runtime_state(key,value) VALUES ('generated-checkpoint','ok')");
        await checkpoint('saved');
      });
    }});
    const window=await lifecycle.request('extraction',['generated'],'first');
    await lifecycle.tick();
    assert.equal((await executor.get('lifecycle:'+window))?.state,'succeeded');
    assert.equal((await lifecycle.view()).extensions[0]!.lastRun?.id,window);
    await automation.initialize();
    await store.db.run(`INSERT INTO memory_jobs(id,json) VALUES('generated','{"automatic":true,"status":"queued","completedBatches":0}')`);
    const control=createMemoryControl({store,executor,lifecycle,pipeline:{cancel:async()=>{
      await store.db.run("DELETE FROM memory_jobs WHERE id='generated'");
      throw Error('participant failed');
    }}});
    automation.counts=control.counts;
    automation.onStop=control.stop;
    assert.equal(await control.pendingTail(),1);
    assert.equal((await automation.view()).queued,1);
    await assert.rejects(automation.command('stop',{operationId:randomUUID(),expectedRevision:1}),/participant failed/);
    assert.equal((await automation.view()).queued,1);
    assert.equal(await automation.accepting(),true);
  }finally{await lifecycle.close();await executor.close();}
});

import {Conversations} from '../src/conversations.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {createMemoryLifecycleService} from '../src/plugins/memory-lifecycle-service.js';
import {recoverableMemoryJobs} from '../src/lifecycle-extensions.js';
import {reviewMemory,memoryReviewReceipt} from '../src/memory-review.js';

test('Cordis memory service awaits registration and recovers only activated detached jobs',async t=>{
  const store=await setup(t),sources=new SourceStore(store),files=new FileStore(store,sources);
  const {memories}=new EvidenceReader(store,sources,files),conversations=new Conversations(store);
  const query=async()=>{throw Error('no model call expected');};
  const pipeline=new MemoryPipeline({store,memories,models:{configured:()=>false,model:()=> 'generated'},phases:{query}});
  const integrationSettings=new MemoryIntegrationSettings(store,pipeline.strategies);
  await integrationSettings.initialize();
  const service=createMemoryLifecycleService({store,files,memories,conversations,pipeline,integrationSettings,
    configured:()=>false,automatic:false,whenReady:()=>{},query,model:()=> 'generated'});
  try{
    await service.prepare();
    service.start();
    const ids=(await service.lifecycle.view()).extensions.map(item=>item.id);
    assert.deepEqual(ids,['extraction','consolidation','working','insights']);
    for(const [id,extra] of Object.entries({detached:{},manual:{activationRequired:true},material:{originKey:'material:generated'},
      scheduled:{importJobId:'lifecycle:generated'},parked:{status:'waiting_for_input',inputPlanVersion:1,errorCode:'memory_owner_input_required'}})){
      await store.db.run('INSERT INTO memory_jobs(id,json) VALUES($1,$2)',[id,JSON.stringify({status:'queued',activationRequired:false,...extra})]);
    }
    assert.deepEqual(await recoverableMemoryJobs(store,service.lifecycle),['detached']);
    await service.stop();
    service.start();
    assert.deepEqual((await service.lifecycle.view()).extensions.map(item=>item.id),ids);
  }finally{await service.close();await pipeline.close();}
});

test('review rechecks the deletion ledger and original snapshot before issuing its receipt',async t=>{
  const store=await setup(t),{memories}=new EvidenceReader(store,new SourceStore(store));
  const draft={runId:randomUUID(),answer:JSON.stringify({memories:[]}),citations:[],trace:[]};
  const review=(check:()=>Promise<undefined>)=>reviewMemory({skill:'memory-extraction',question:'generated',validateOutput:check},
    draft,async()=>{throw Error('no review model expected');},{strategy:null,draftOrigin:'mote',deletions:memories.deletions,
      snapshot:async()=>String((await store.db.get("SELECT value FROM runtime_state WHERE key='review-version'"))?.value)});
  const reviewed=await review(async()=>undefined);
  assert.equal(memoryReviewReceipt(reviewed)?.deletionSnapshot,await memories.deletions.snapshot());
  await assert.rejects(review(async()=>{
    await store.db.run("INSERT INTO runtime_state(key,value) VALUES ('review-version','changed')");
    return undefined;
  }),/inputs changed/);
});
