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
import {centralServices} from '../src/plugins/central-contracts.js';
import {
  createMemoryBindingControl,createMemoryBindingControlFactory,memoryBindingControlContribution,
  memoryBindingControlDeclaration,type MemoryBindingControlBindings,
} from '../src/plugins/memory-binding-control.js';
import {PluginHost} from '@mote/plugin-host';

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
  let store=new Store(path),executor=new ExecutionEngine(store),automation=new MemoryAutomation(store);
  new MemoryInputAuthorization(store,()=>true);
  const {lifecycle,resumeCalls,revokeCalls}=stubLifecycle();
  let current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  t.after(async()=>{await current.close();if(store.db.isOpen){await executor.close();store.close();}});

  assert.throws(()=>current.port.view(),{statusCode:503});
  current.prepare();
  current.start();
  const view=current.port.view();
  assert.equal(view.activePlan.id,'mote.builtin');
  assert.deepEqual(view.plans.map(plan=>plan.id),['mote.builtin']);
  assert.deepEqual(view.allowedActions,['pause','resume','stop']);
  assert.equal(current.accepting(),true);
  assert.equal(current.port.pendingTail(),0);
  assert.equal(lifecycle.automaticAdmission?.('extraction'),true);
  assert.equal(lifecycle.automaticAdmission?.('insights'),true);

  automation.command('pause',{operationId:randomUUID(),expectedRevision:automation.state().revision});
  assert.equal(current.accepting(),false);
  assert.equal(lifecycle.automaticAdmission?.('extraction'),false);
  assert.equal(lifecycle.automaticAdmission?.('insights'),true);

  automation.command('resume',{operationId:randomUUID(),expectedRevision:automation.state().revision});
  assert.equal(current.accepting(),true);
  assert.equal(resumeCalls(),1);

  automation.command('stop',{operationId:randomUUID(),expectedRevision:automation.state().revision});
  assert.equal(revokeCalls(),1);
  assert.equal(current.accepting(),false);

  automation.command('resume',{operationId:randomUUID(),expectedRevision:automation.state().revision});
  assert.equal(current.accepting(),true);

  current.quiesce('disabled');
  assert.equal(current.accepting(),false);
  assert.equal(current.port.view().activePlan.id,'mote.builtin','reads survive quiesce');
  await current.stop('disabled');
  assert.throws(()=>current.port.view(),{statusCode:503});
  assert.equal(automation.onResume,undefined);
  assert.equal(automation.onStop,undefined);

  // Re-enable on the same profile without a process restart.
  current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  current.prepare();current.start();
  assert.equal(current.port.view().activePlan.id,'mote.builtin');
  await current.close();

  // Restart with the same profile; built-in view and automation state remain intact.
  await executor.close();store.close();
  store=new Store(path);executor=new ExecutionEngine(store);automation=new MemoryAutomation(store);
  new MemoryInputAuthorization(store,()=>true);
  current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  current.prepare();current.start();
  assert.equal(current.port.view().activePlan.id,'mote.builtin');
  assert.equal(current.port.view().admission.state,'enabled');
  await current.close();
});

test('the host factory provides the built-in binding control port and fences access after close',async t=>{
  const path=directory(t),store=new Store(path),executor=new ExecutionEngine(store),automation=new MemoryAutomation(store);
  new MemoryInputAuthorization(store,()=>true);
  const {lifecycle}=stubLifecycle();
  const platform=createMemoryBindingControl({store,automation});
  platform.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  const host=new PluginHost({kind:'central',id:'generated-memory-binding-host'});
  t.after(async()=>{await host.close();await executor.close();store.close();});

  let bindings:MemoryBindingControlBindings|undefined;
  const handle=await host.install({
    identity:{host:host.identity,packageId:'generated.memory-binding-control',installationId:randomUUID(),instanceId:randomUUID(),activationId:randomUUID()},
    contributions:[memoryBindingControlDeclaration],
    factory:createMemoryBindingControlFactory(platform,value=>{bindings=value;}),
  });
  const lease=await host.acquire(centralServices.memoryBindingControl,bindings!.bindings);
  assert.equal(lease.value.view().activePlan.id,'mote.builtin');
  assert.equal(lease.value.accepting(),true);
  assert.equal(memoryBindingControlContribution.provides.map(service=>service.id)[0],centralServices.memoryBindingControl.id);

  await handle.quiesce('upgrade');
  assert.equal(lease.value.accepting(),false);
  assert.equal(lease.value.view().activePlan.id,'mote.builtin','reads remain available during quiesce');

  await handle.close('disabled');
  assert.throws(()=>lease.value.view(),{code:'dependency_unavailable'});
  await lease.release();
});

test('prepare idempotently retires a persisted legacy plan-switch barrier on upgraded vaults',async t=>{
  const path=directory(t);
  let store=new Store(path),executor=new ExecutionEngine(store),automation=new MemoryAutomation(store);
  new MemoryInputAuthorization(store,()=>true);
  const holder=randomUUID();
  automation.freeze(holder);
  // Even if a release fence record already exists, startup must still clear state.barrier.
  store.db.prepare('INSERT OR IGNORE INTO memory_automation_fences VALUES(?,?,?)').run(holder,'release',Date.now());
  assert.equal(automation.accepting(),false);
  assert.equal(automation.view().state,'blocked');
  assert.throws(()=>automation.command('pause',{operationId:randomUUID(),expectedRevision:automation.state().revision}),{statusCode:409});

  const {lifecycle}=stubLifecycle();
  let current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  t.after(async()=>{await current.close();if(store.db.isOpen){await executor.close();store.close();}});

  current.prepare();
  current.start();
  assert.equal(automation.state().barrier,undefined);
  assert.equal(current.accepting(),true);
  assert.equal(current.port.view().admission.state,'enabled');

  // Owner pause and resume work normally again.
  automation.command('pause',{operationId:randomUUID(),expectedRevision:automation.state().revision});
  assert.equal(current.accepting(),false);
  automation.command('resume',{operationId:randomUUID(),expectedRevision:automation.state().revision});
  assert.equal(current.accepting(),true);
  const revisionAfterRecovery=automation.state().revision;
  await current.close();

  // Subsequent restart is a no-op without bumping revision.
  await executor.close();store.close();
  store=new Store(path);executor=new ExecutionEngine(store);automation=new MemoryAutomation(store);
  current=createMemoryBindingControl({store,automation});
  current.attach({executor,pipeline:stubPipeline,lifecycle:()=>lifecycle});
  current.prepare();current.start();
  assert.equal(automation.state().revision,revisionAfterRecovery);
  assert.equal(current.accepting(),true);
  await current.close();
});
