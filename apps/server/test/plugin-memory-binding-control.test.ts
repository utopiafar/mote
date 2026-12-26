import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {MemoryAutomation} from '../src/memory-automation.js';
import {MemoryInputAuthorization} from '../src/memory-input-authorization.js';
import {createMemoryBindingControl} from '../src/plugins/memory-binding-control.js';

function directory(t:test.TestContext){
  const path=mkdtempSync(join(tmpdir(),'mote-memory-binding-control-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}

function stubLifecycle(){
  let resumeCalls=0,revokeCalls=0;
  const lifecycle={
    automaticAdmission:undefined as ((id:string)=>boolean)|undefined,
    view:()=>({extensions:[]}),
    cancel:()=>{},
    resumeAutomaticBacklog:()=>{resumeCalls++;},
    revokeAutomaticRounds:()=>{revokeCalls++;},
  };
  return {lifecycle,resumeCalls:()=>resumeCalls,revokeCalls:()=>revokeCalls};
}

const stubPipeline=()=>({cancel:()=>{}});

test('built-in memory binding control wires pause/resume/stop hooks, survives stop/restart, and fences quiesce',async t=>{
  const path=directory(t);
  let store=await openTestStore(path),executor=new ExecutionEngine(store),automation=new MemoryAutomation(store);
  await automation.initialize();
  new MemoryInputAuthorization(store,()=>true);
  const {lifecycle,resumeCalls,revokeCalls}=stubLifecycle();
  let current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  t.after(async()=>{await current.close();await executor.close();await store.close();});

  await assert.rejects(async ()=>await current.port.view(),{statusCode:503});
  await current.prepare();
  current.start();
  const view=await current.port.view();
  assert.equal(view.activePlan.id,'mote.builtin');
  assert.deepEqual(view.plans.map(plan=>plan.id),['mote.builtin']);
  assert.deepEqual(view.allowedActions,['pause','resume','stop']);
  assert.equal(await current.accepting(),true);
  assert.equal(await current.port.pendingTail(),0);
  assert.equal(await lifecycle.automaticAdmission?.('extraction'),true);
  assert.equal(await lifecycle.automaticAdmission?.('insights'),true);

  await automation.command('pause',{operationId:randomUUID(),expectedRevision:(await automation.state()).revision});
  assert.equal(await current.accepting(),false);
  assert.equal(await lifecycle.automaticAdmission?.('extraction'),false);
  assert.equal(await lifecycle.automaticAdmission?.('insights'),true);

  await automation.command('resume',{operationId:randomUUID(),expectedRevision:(await automation.state()).revision});
  assert.equal(await current.accepting(),true);
  assert.equal(resumeCalls(),1);

  await automation.command('stop',{operationId:randomUUID(),expectedRevision:(await automation.state()).revision});
  assert.equal(revokeCalls(),1);
  assert.equal(await current.accepting(),false);

  await automation.command('resume',{operationId:randomUUID(),expectedRevision:(await automation.state()).revision});
  assert.equal(await current.accepting(),true);

  current.quiesce('disabled');
  assert.equal(await current.accepting(),false);
  assert.equal((await current.port.view()).activePlan.id,'mote.builtin','reads survive quiesce');
  await current.stop('disabled');
  await assert.rejects(async ()=>await current.port.view(),{statusCode:503});
  assert.equal(automation.onResume,undefined);
  assert.equal(automation.onStop,undefined);

  // Re-enable on the same profile without a process restart.
  current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  await current.prepare();current.start();
  assert.equal((await current.port.view()).activePlan.id,'mote.builtin');
  await current.close();

  // Restart with the same profile; built-in view and automation state remain intact.
  await executor.close();await store.close();
  store=await openTestStore(path);executor=new ExecutionEngine(store);automation=new MemoryAutomation(store);
  await automation.initialize();
  new MemoryInputAuthorization(store,()=>true);
  current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  await current.prepare();current.start();
  assert.equal((await current.port.view()).activePlan.id,'mote.builtin');
  assert.equal((await current.port.view()).admission.state,'enabled');
  await current.close();
});

test('prepare idempotently retires a persisted legacy plan-switch barrier on upgraded vaults',async t=>{
  const path=directory(t);
  let store=await openTestStore(path),executor=new ExecutionEngine(store),automation=new MemoryAutomation(store);
  await automation.initialize();
  new MemoryInputAuthorization(store,()=>true);
  const holder=randomUUID();
  await automation.freeze(holder);
  // Even if a release fence record already exists, startup must still clear state.barrier.
  await store.db.run("INSERT INTO memory_control_state(id,item_id,kind,revision,created_at,updated_at) VALUES($1,$2,'mem_auto_fence','release',now(),now())", ['maf:'+holder+':release',holder]);
  assert.equal(await automation.accepting(),false);
  assert.equal((await automation.view()).state,'blocked');
  await assert.rejects(async ()=>await automation.command('pause',{operationId:randomUUID(),expectedRevision:(await automation.state()).revision}),{statusCode:409});

  const {lifecycle}=stubLifecycle();
  let current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  t.after(async()=>{await current.close();await executor.close();await store.close();});

  await current.prepare();
  current.start();
  assert.equal((await automation.state()).barrier,undefined);
  assert.equal(await current.accepting(),true);
  assert.equal((await current.port.view()).admission.state,'enabled');

  // Owner pause and resume work normally again.
  await automation.command('pause',{operationId:randomUUID(),expectedRevision:(await automation.state()).revision});
  assert.equal(await current.accepting(),false);
  await automation.command('resume',{operationId:randomUUID(),expectedRevision:(await automation.state()).revision});
  assert.equal(await current.accepting(),true);
  const revisionAfterRecovery=(await automation.state()).revision;
  await current.close();

  // Subsequent restart is a no-op without bumping revision.
  await executor.close();await store.close();
  store=await openTestStore(path);executor=new ExecutionEngine(store);automation=new MemoryAutomation(store);
  await automation.initialize();
  current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  await current.prepare();current.start();
  assert.equal((await automation.state()).revision,revisionAfterRecovery);
  assert.equal(await current.accepting(),true);
  await current.close();
});
