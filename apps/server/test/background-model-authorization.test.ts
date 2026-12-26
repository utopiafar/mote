import {openTestStore} from './helpers/pg-test-harness.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {BackgroundModelAuthorization,modelConnection,type ModelConnection} from '../src/background-model-authorization.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine,type ExecutionStep} from '../src/execution-engine.js';
import {bumpProjectionRevision,IDEAS_BASE_REVISION,readProjectionRevision} from '../src/projection-revisions.js';

async function fixture(t:import('node:test').TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-model-authority-')),store=await openTestStore(directory);
  let connections=[modelConnection('fixture',{provider:'generated',model:'small',apiKey:'fixture-only'})];
  let control=new BackgroundModelAuthorization(store,()=>connections);
  const received:string[]=[],seen=new Set<string>();
  t.after(async ()=>{control.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  const receive=async (id:string,sourceId='fixture',eligible=true)=>{
    await store.db.transaction(async()=>await control.receive(id,{sourceId},eligible));
    if(!seen.has(id)){seen.add(id);received.push(id);}
  };
  const command=async (action:'on'|'off'|'stop'|'exclude',excludedSourceIds?:string[])=>await control.command({action,operationId:randomUUID(),revision:(await control.view()).revision,...(action==='exclude'?{excludedSourceIds:excludedSourceIds??[]}:{})});
  /** Generated stand-in for a domain that already owns the received originals:
   * every fresh trigger becomes one durable automatic job. */
  const drain=async(sends:{count:number})=>{
    for(const identity of received){
      for(const root of await control.freshTriggers([identity],'working')){
        const id='drain:'+root;
        try{await control.automatic(id,[root],'working');}catch{continue;}
        await control.run(id,async signal=>{signal.throwIfAborted();sends.count++;});
      }
    }
  };
  return {store,get control(){return control;},get connection(){return connections[0];},receive,command,drain,
    replaceConnection(){connections=[modelConnection('fixture',{provider:'generated',model:'replacement',apiKey:'fixture-only'})];},
    restart(){control.close();control=new BackgroundModelAuthorization(store,()=>connections);}};
}

test('A1-08: work received while the switch is off runs once when it opens',async t=>{
  const f=await fixture(t),sends={count:0};
  await f.command('off');
  await f.receive('first');await f.receive('second');await f.receive('third');
  await f.drain(sends);assert.equal(sends.count,0,'closed switch admits no automatic work');
  await f.command('on');await f.drain(sends);assert.equal(sends.count,3,'every withheld original runs exactly once');
  await f.drain(sends);assert.equal(sends.count,3,'claimed triggers do not replay in process');
});

test('A1-09: duplicate delivery and derived publication trigger the root once',async t=>{
  const f=await fixture(t),sends={count:0};
  await f.receive('input');await f.receive('input');
  await f.store.db.transaction(async()=>await f.control.derive('derived-projection',['input']));
  await f.drain(sends);assert.equal(sends.count,1,'new vaults process eligible originals by default');
  await f.drain(sends);assert.equal(sends.count,1,'the derived identity cannot mint a second trigger');
});

test('A1-10: an ineligible receipt never triggers while off or on',async t=>{
  const f=await fixture(t),sends={count:0};
  await f.receive('historical','fixture',false);
  await f.command('on');await f.drain(sends);assert.equal(sends.count,0);
  await f.command('off');await f.command('on');await f.drain(sends);assert.equal(sends.count,0);
});

test('A1-11: two purposes claim one root once each and reopening does not rerun completed purposes',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('input');
  await f.control.automatic('personal',['input'],'memory:recipe/personal');await f.control.automatic('coding',['input'],'memory:recipe/coding');
  let runs=0;await f.control.run('personal',async()=>{runs++;});await f.control.run('coding',async()=>{runs++;});assert.equal(runs,2);
  await assert.rejects(async ()=>await f.control.automatic('coding-retry-new-id',['input'],'memory:recipe/coding'));
  await f.command('stop');await f.command('on');
  await assert.rejects(async ()=>await f.control.automatic('personal-retry-new-id',['input'],'memory:recipe/personal'));
  await assert.rejects(async ()=>await f.control.automatic('coding-retry-new-id',['input'],'memory:recipe/coding'));
});

test('A1-12: a 25-item backlog drains completely with no missed or duplicate trigger',async t=>{
  const f=await fixture(t),sends={count:0},roots:string[]=[];
  for(let n=0;n<25;n++){const id='backlog-'+n;roots.push(id);await f.receive(id,'fixture');}
  await f.command('on');await f.drain(sends);
  assert.equal(sends.count,25);assert.equal(new Set(roots).size,25);
  await f.drain(sends);assert.equal(sends.count,25);
});

test('A1-13: an automatic step waits 60 seconds while off and executes once after the switch opens',async t=>{
  const f=await fixture(t);await f.command('off');await f.receive('input');
  let now=10000,executions=0,sends=0,engine=new ExecutionEngine(f.store,()=>now);
  const register=()=>engine.register({kind:'generated-authorization-wait',pool:'generated',concurrency:()=>1,validate:()=>true,
    execute:async()=>{executions++;const id=await f.control.automatic('waiting-job',['input'],'working');await f.control.run(id,async()=>{await f.control.assertCurrent(f.connection);sends++;});},commit:()=>{}});
  t.after(()=>engine.close());register();const id=await engine.enqueue('generated:waiting','generated-authorization-wait',{});
  await engine.drain([id]);let step=(await engine.get(id))!;
  assert.equal(step.state,'waiting');assert.equal(step.error,'background_model_authorization_required');assert.equal(step.attempts,0);
  assert.equal(step.availableAt,now+60000);assert.equal(executions,1);assert.equal(sends,0);
  for(let n=0;n<59;n++){now+=1000;await engine.drain([id]);}assert.equal(executions,1,'closed work must not occupy a worker every second');
  await engine.close();f.restart();engine=new ExecutionEngine(f.store,()=>now);register();await engine.drain([id]);assert.equal(executions,1);
  now+=1000;await engine.drain([id]);step=(await engine.get(id))!;assert.equal(executions,2);assert.equal(sends,0);assert.equal(step.attempts,0);assert.equal(step.availableAt,now+60000);
  await f.command('on');now+=60000;await engine.drain([id]);assert.equal(executions,3);step=(await engine.get(id))!;assert.equal(step.state,'succeeded');assert.equal(sends,1);
});

test('A1-14: excluding a source withholds its new and previously received originals until it is re-included',async t=>{
  const f=await fixture(t),sends={count:0};
  await f.receive('s-old','S');await f.receive('t-old','T');
  await f.command('on');await f.command('exclude',['S']);await f.receive('s-new','S');
  await f.drain(sends);assert.equal(sends.count,1,'only the included source runs');
  await f.command('exclude',[]);await f.drain(sends);assert.equal(sends.count,3,'both withheld originals backfill once');
  await f.drain(sends);assert.equal(sends.count,3);
});

test('A1-15: excluding a source aborts only its in-flight automatic call and fences the late result',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('s-input','S');await f.receive('t-input','T');
  const writes:string[]=[],aborted:boolean[]=[];
  let now=10000,release!:()=>void,arrived=0,bothResolve!:()=>void;
  const held=new Promise<void>(resolve=>release=resolve),both=new Promise<void>(resolve=>bothResolve=resolve),arrivedOnce=()=>{if(++arrived===2)bothResolve();};
  const engine=new ExecutionEngine(f.store,()=>now);t.after(()=>engine.close());
  const register=()=>engine.register({kind:'generated-exclusion',pool:'generated-exclusion',concurrency:()=>2,validate:()=>true,
    execute:async step=>{const root=String(step.input.root),id='media:'+root;await f.control.automatic(id,[root],'image');await f.control.run(id,async signal=>{
      await f.control.assertCurrent(f.connection);arrivedOnce();await held;aborted.push(signal.aborted);signal.throwIfAborted();writes.push(root);
    });},commit:()=>{}});
  register();const s=await engine.enqueue('generated:s','generated-exclusion',{root:'s-input'}),u=await engine.enqueue('generated:t','generated-exclusion',{root:'t-input'});
  const running=engine.drain([s,u]);await both;await f.command('exclude',['S']);release();await running;
  assert.deepEqual(aborted.sort(),[false,true]);assert.deepEqual(writes,['t-input']);
  assert.equal((await engine.get(s))!.state,'waiting');assert.equal((await engine.get(u))!.state,'succeeded');
});

test('A1-16: re-including a source reruns only the interrupted step and writes once',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('s-input','S');
  const writes:string[]=[];let now=10000,release!:()=>void,entered!:()=>void,executeCount=0;
  const held=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
  const engine=new ExecutionEngine(f.store,()=>now);t.after(()=>engine.close());
  const register=()=>engine.register({kind:'generated-resume',pool:'generated-resume',concurrency:()=>1,validate:()=>true,
    execute:async()=>{executeCount++;const id='media:s-input';await f.control.automatic(id,['s-input'],'image');await f.control.run(id,async signal=>{
      await f.control.assertCurrent(f.connection);entered();await held;signal.throwIfAborted();writes.push('s-input');
    });},commit:()=>{}});
  register();const id=await engine.enqueue('generated:resume','generated-resume',{});
  const running=engine.drain([id]);await started;await f.command('exclude',['S']);release();await running;
  assert.deepEqual(writes,[]);assert.equal((await engine.get(id))!.state,'waiting');
  await f.command('exclude',[]);now+=60000;await engine.drain([id]);
  assert.equal(executeCount,2);assert.deepEqual(writes,['s-input']);assert.equal((await engine.get(id))!.state,'succeeded');
});

test('A1-17: automatic disclosure rejects only excluded sources while manual assertions stay unchanged',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('allowed','T');await f.receive('blocked','S');await f.command('exclude',['S']);
  await f.control.automatic('automatic-disclosure',['allowed'],'working');
  await f.control.run('automatic-disclosure',async()=>{
    await f.control.assertDisclosure([{sourceId:'T'}]);
    await assert.rejects(async ()=>await f.control.assertDisclosure([{sourceId:'S'}]));
  });
  f.control.manual('manual-disclosure','manual');
  await f.control.run('manual-disclosure',async()=>{await f.control.assertDisclosure([{sourceId:'S'}]);});
});

test('A1-18: replacing the model connection leaves in-flight and new automatic work running',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('in-flight');
  await f.control.automatic('reconfigured',['in-flight'],'working');
  let entered!:()=>void,release!:()=>void,published=false;
  const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  const running=f.control.run('reconfigured',async()=>{entered();await held;await f.control.assertCurrent(f.connection);published=true;});
  await started;f.replaceConnection();release();await running;assert.equal(published,true);
  const sends={count:0};await f.receive('after-replacement');await f.drain(sends);assert.equal(sends.count,1);
  assert.deepEqual(Object.keys(await f.control.view()).sort(),['excludedSourceIds','revision','state'],'no re-confirmation field survives');
});

test('A1-19: a confirmed manual task keeps the connection confirmed at its own boundary',async t=>{
  const f=await fixture(t);await f.command('on');const confirmed=f.connection;
  f.control.manual('explicit-ask','manual',[], [confirmed]);f.replaceConnection();
  let calls=0;await f.control.run('explicit-ask',async()=>{await f.control.assertCurrent(confirmed);calls++;});assert.equal(calls,1);
  await assert.rejects(f.control.run('explicit-ask',async()=>await f.control.assertCurrent(f.connection)));
  await f.command('stop');await f.control.run('explicit-ask',async()=>await f.control.assertCurrent(confirmed));
  assert.throws(()=>f.control.manual('explicit-ask','probe'));
});

test('A1-20: off drains an admitted call, admits nothing new and backfills after reopening',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('input');await f.control.automatic('in-flight',['input'],'working');
  let entered!:()=>void,release!:()=>void,published=false;
  const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  const running=f.control.run('in-flight',async()=>{entered();await held;await f.control.assertCurrent(f.connection);published=true;});
  await started;await f.command('off');release();await running;assert.equal(published,true,'closing drains admitted work');
  const sends={count:0};await f.receive('gap');await f.drain(sends);assert.equal(sends.count,0,'nothing admitted while off');
  await f.command('on');await f.drain(sends);assert.equal(sends.count,1,'the gap backfills once');
});

test('A1-21: stop aborts an in-flight automatic call, keeps the original and fences its late result',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('input');await f.control.automatic('stopped',['input'],'working');
  let entered!:()=>void,release!:()=>void,aborted=false,published=false;
  const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  const running=f.control.run('stopped',async signal=>{entered();await held;aborted=signal.aborted;signal.throwIfAborted();await f.control.assertCurrent(f.connection);published=true;});
  await started;await f.command('stop');assert.equal((await f.control.view()).state,'off');release();await assert.rejects(running);
  assert.equal(aborted,true);assert.equal(published,false);
  assert.equal(await f.control.workState('stopped'),'current');
});

test('A1-22: restart during stop keeps the switch off and drains nothing',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('input');
  let now=10000,executions=0,sends=0,stop!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>stop=resolve);
  const engine=new ExecutionEngine(f.store,()=>now);t.after(()=>engine.close());
  const register=()=>engine.register({kind:'generated-stop-restart',pool:'generated-stop-restart',concurrency:()=>1,validate:()=>true,
    execute:async()=>{executions++;const id=await f.control.automatic('stopped-work',['input'],'working');await f.control.run(id,async signal=>{entered();await held;signal.throwIfAborted();sends++;});},commit:()=>{}});
  register();const id=await engine.enqueue('generated:stopped','generated-stop-restart',{});
  const running=engine.drain([id]);await gate;await f.command('stop');stop();await running;
  assert.equal((await engine.get(id))!.state,'waiting');await engine.close();f.restart();assert.equal((await f.control.view()).state,'off');
  now+=60000;const restarted=new ExecutionEngine(f.store,()=>now);t.after(()=>restarted.close());
  restarted.register({kind:'generated-stop-restart',pool:'generated-stop-restart',concurrency:()=>1,validate:()=>true,
    execute:async()=>{executions++;const work=await f.control.automatic('stopped-work',['input'],'working');await f.control.run(work,async()=>{sends++;});},commit:()=>{}});
  await restarted.drain([id]);assert.equal(sends,0,'a restarted closed switch still admits nothing');
});

test('A1-23: reopening resumes the interrupted step once and backfills work received while off',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('input');
  let now=10000,executions=0,sends=0,release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  const engine=new ExecutionEngine(f.store,()=>now);t.after(()=>engine.close());
  engine.register({kind:'generated-resume-stop',pool:'generated-resume-stop',concurrency:()=>1,validate:()=>true,
    execute:async()=>{executions++;const id=await f.control.automatic('interrupted',['input'],'working');await f.control.run(id,async signal=>{
      entered();await held;signal.throwIfAborted();sends++;
    });},commit:()=>{}});
  const id=await engine.enqueue('generated:interrupted','generated-resume-stop',{});
  const running=engine.drain([id]);await gate;await f.command('stop');release();await running;
  assert.equal(sends,0);assert.equal((await engine.get(id))!.state,'waiting');
  await engine.close();await f.receive('while-off-a','fixture');await f.receive('while-off-b','fixture');f.restart();
  await f.command('on');now+=60000;const reopened=new ExecutionEngine(f.store,()=>now);t.after(()=>reopened.close());
  reopened.register({kind:'generated-resume-stop',pool:'generated-resume-stop',concurrency:()=>1,validate:()=>true,
    execute:async()=>{executions++;const work=await f.control.automatic('interrupted',['input'],'working');await f.control.run(work,async()=>{sends++;});},commit:()=>{}});
  await reopened.drain([id]);assert.equal(executions,2);assert.equal(sends,1,'the interrupted claim resumes exactly once');
  const backfill={count:0};for(const key of ['while-off-a','while-off-b']){for(const root of await f.control.freshTriggers([key],'working')){await f.control.automatic('drain:'+root,[root],'working');await f.control.run('drain:'+root,async()=>{backfill.count++;});}}
  assert.equal(backfill.count,2,'each withheld original runs once');
});

test('A1-24: replaying stop with the same operation id does not advance the revision twice',async t=>{
  const f=await fixture(t);await f.command('on');
  const stop={action:'stop',operationId:randomUUID(),revision:(await f.control.view()).revision};
  await f.control.command(stop);const revision=(await f.control.view()).revision;
  await f.control.command(stop);assert.equal((await f.control.view()).revision,revision);assert.equal((await f.control.view()).state,'off');
  await assert.rejects(async ()=>await f.control.command({...stop,action:'off'}),{statusCode:409});
  await assert.rejects(async ()=>await f.control.command({action:'on',operationId:randomUUID(),revision:0}),{statusCode:409});
});

test('one durable step cannot combine a broad manual authority and a narrow automatic authority',async t=>{
  const f=await fixture(t);await f.command('on');await f.receive('input');await f.control.automatic('background',['input']);f.control.manual('manual','manual');
  const step:ExecutionStep={id:'generated-step',operationId:'generated-operation',kind:'generated',pool:'generated',input:{},state:'waiting',attempts:0,availableAt:0};
  await f.control.run('manual',async()=>await f.control.captureStep(step));
  await f.control.runStep(step,async()=>{
    assert.equal(f.control.currentId,'manual');
    await assert.rejects(f.control.run('background',async()=>{throw Error('must never enter mixed authority');}),/different model authority/);
    assert.equal(f.control.currentId,'manual');
  },new AbortController().signal);
});

test('a shared executor restores only its step authority and prevents stopped late publication',async t=>{
  const f=await fixture(t),engine=new ExecutionEngine(f.store);engine.bindModelAuthority(f.control);t.after(()=>engine.close());
  await f.command('on');await f.receive('input');await f.control.automatic('background',['input']);f.control.manual('unrelated-owner-request','manual');
  let entered!:()=>void,release!:()=>void,published=false,receivedAbort=false;
  const started=new Promise<void>(resolve=>entered=resolve),provider=new Promise<void>(resolve=>release=resolve);
  engine.register({kind:'generated-model',pool:'generated-model',concurrency:()=>1,validate:()=>true,
    execute:async(_step,signal)=>{assert.equal(f.control.currentId,'background');await f.control.assertCurrent(f.connection);entered();await provider;receivedAbort=signal.aborted;return 'generated';},
    commit:()=>{published=true;}});
  await f.control.run('background',async()=>{await engine.enqueue('operation','generated-model',{}, {id:'step'});});
  const running=f.control.run('unrelated-owner-request',async()=>engine.drain(['step']));await started;
  await f.command('stop');release();await running;
  assert.equal(receivedAbort,true);assert.equal(published,false);assert.notEqual((await engine.get('step'))!.state,'succeeded');
});

for(const probe of ['lock','restart'] as const)test('automatic step ownership follows its job across '+probe,async t=>{
 const f=await fixture(t),db=f.store.db,engine=new ExecutionEngine(f.store);
 engine.bindModelAuthority(f.control);t.after(()=>engine.close());
 await f.command('on');await f.receive('input','source-a');await f.control.automatic('parent',['input'],'working');
 engine.register({kind:'derived',pool:'fixture',concurrency:()=>1,validate:()=>true,execute:async()=>({}),commit:()=>{}});
 const outside=AsyncLocalStorage.snapshot();
 await f.control.run('parent',async()=>db.transaction(async()=>{
  await engine.enqueue('workflow:generated','derived',{},{id:'child'});
  assert.equal(await f.control.stepAuthority('child'),'parent');
  if(probe==='lock'){
   // Publishing another operation takes the tree lock before checking the
   // switch. Registration cannot take the opposite order, even in a savepoint.
   await outside(async()=>assert.ok(await db.get("SELECT value FROM runtime_state WHERE key='background-model-authorization' FOR UPDATE NOWAIT")));
  }
  await assert.rejects(db.transaction(async()=>{
   await engine.enqueue('workflow:generated','derived',{},{id:'rolled-back'});
   throw Error('abort child');
  }),/abort child/);
 },{maxRetries:0}));
 assert.equal(await f.control.stepAuthority('rolled-back'),undefined);
 const child=(await engine.get('child'))!;
 f.restart();
 assert.equal(await f.control.stepAuthority('child'),'automatic-step:child');
 await f.command('exclude',['unrelated']);await f.control.assertStep(child);
 await f.command('exclude',['source-a']);
 await assert.rejects(f.control.assertStep(child),{statusCode:502});
 await assert.rejects(f.control.commitStep(child,()=>assert.fail('excluded source reached publication')),{statusCode:502});
 await assert.rejects(f.control.runStep(child,()=>f.control.commitStep(child,()=>assert.fail('excluded source entered continuation')),new AbortController().signal),{statusCode:502});
});

test('committed dependent steps retain the parent admission while unrelated executor callers cannot supply it',async t=>{
 const f=await fixture(t),engine=new ExecutionEngine(f.store);engine.bindModelAuthority(f.control);t.after(()=>engine.close());
 await f.command('on');await f.receive('input');await f.control.automatic('parent',['input']);f.control.manual('unrelated','manual');
 engine.register({kind:'parent',pool:'fixture',concurrency:()=>1,validate:()=>true,execute:async()=>({}),commit:async ()=>{await engine.enqueue('operation','child',{}, {id:'child'});}});
 let observed:string|undefined;
 engine.register({kind:'child',pool:'fixture',concurrency:()=>1,validate:()=>true,execute:async()=>{observed=f.control.currentId;return {};},commit:()=>{}});
 await f.control.run('parent',async()=>{await engine.enqueue('operation','parent',{}, {id:'parent-step'});});
 await f.control.run('unrelated',()=>engine.drain(['parent-step']));
 assert.equal(await f.control.stepAuthority('child'),'parent');
 await f.command('off');await f.command('on');await engine.drain(['child']);assert.equal(observed,'parent');assert.equal((await engine.get('child'))!.state,'succeeded');
});

test('successful step projection cannot lose its admission or inherit the executor wake caller',async t=>{
 const f=await fixture(t),engine=new ExecutionEngine(f.store);engine.bindModelAuthority(f.control);t.after(()=>engine.close());
 await f.command('on');await f.receive('input');await f.control.automatic('parent',['input']);f.control.manual('unrelated','manual');
 engine.register({kind:'project-parent',pool:'fixture',concurrency:()=>1,validate:()=>true,execute:async()=>({}),commit:()=>{},project:async step=>{if(step.state==='succeeded')await engine.enqueue('operation','project-child',{}, {id:'project-child'});}});
 let observed:string|undefined;
 engine.register({kind:'project-child',pool:'fixture',concurrency:()=>1,validate:()=>true,execute:async()=>{observed=f.control.currentId;return {};},commit:()=>{}});
 await f.control.run('parent',async()=>{await engine.enqueue('operation','project-parent',{}, {id:'project-parent'});});
 await f.control.run('unrelated',()=>engine.drain(['project-parent']));
 assert.equal(await f.control.stepAuthority('project-child'),'parent');
 await engine.drain(['project-child']);assert.equal(observed,'parent');
});

test('automatic conversation Memory stays automatic after restart and respects off and source exclusion',async t=>{
 const f=await fixture(t);
 await f.store.db.exec('CREATE TABLE IF NOT EXISTS memory_jobs(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL)');
 const jobId='conv-job-1';
 await f.store.db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [jobId,new Date().toISOString(),JSON.stringify({id:jobId,automatic:true,originKey:'mote-chat:msg-1',evidenceIds:[]})]);
 const engine=new ExecutionEngine(f.store);engine.bindModelAuthority(f.control);t.after(()=>engine.close());
 let runs=0;
 engine.register({kind:'memory.batch',pool:'memory',concurrency:()=>1,validate:()=>true,execute:async()=>{runs++;return {};},commit:()=>{}});
 await engine.enqueue('memory:'+jobId,'memory.batch',{jobId},{id:'conv-batch-1'});
 // Switch off: reconstructed automatic conversation memory must stay blocked after restart.
 await f.command('off');
 f.restart();
 const restarted1=new ExecutionEngine(f.store);restarted1.bindModelAuthority(f.control);t.after(()=>restarted1.close());
 restarted1.register({kind:'memory.batch',pool:'memory',concurrency:()=>1,validate:()=>true,execute:async()=>{runs++;return {};},commit:()=>{}});
 assert.equal(await f.control.stepAuthority('conv-batch-1'),'automatic-memory:'+jobId);
 await restarted1.drain(['conv-batch-1']);
 assert.equal(runs,0);
 // Switch on, but mote.conversations excluded: still blocked after restart.
 await f.command('on');
 await f.command('exclude',['mote.conversations']);
 await f.store.db.run("UPDATE jobs SET available_at=0 WHERE id='conv-batch-1'");
 f.restart();
 const restarted2=new ExecutionEngine(f.store);restarted2.bindModelAuthority(f.control);t.after(()=>restarted2.close());
 restarted2.register({kind:'memory.batch',pool:'memory',concurrency:()=>1,validate:()=>true,execute:async()=>{runs++;return {};},commit:()=>{}});
 await restarted2.drain(['conv-batch-1']);
 assert.equal(runs,0);
 // Re-include mote.conversations: now succeeds.
 await f.command('exclude',[]);
 await f.store.db.run("UPDATE jobs SET available_at=0 WHERE id='conv-batch-1'");
 await restarted2.drain(['conv-batch-1']);
 assert.equal(runs,1);assert.equal((await restarted2.get('conv-batch-1'))!.state,'succeeded');
});

test('explicit Memory owner-retry renewal survives restart even while source stays excluded and switch is off',async t=>{
 const f=await fixture(t);
 await f.store.db.exec('CREATE TABLE IF NOT EXISTS memory_jobs(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL)');
 const jobId='grant-job-1';
 await f.store.db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [jobId,new Date().toISOString(),JSON.stringify({id:jobId,automaticGrant:{sourceId:'excluded-src'},evidenceIds:[]})]);
 const engine=new ExecutionEngine(f.store);engine.bindModelAuthority(f.control);t.after(()=>engine.close());
 let runs=0;
 engine.register({kind:'memory.batch',pool:'memory',concurrency:()=>1,validate:()=>true,execute:async()=>{runs++;return {};},commit:()=>{}});
 await engine.enqueue('memory:'+jobId,'memory.batch',{jobId},{id:'grant-batch-1'});
 await f.command('exclude',['excluded-src']);
 await f.command('off');
 await f.control.manualCommand('owner-retry-1',['memory:'+jobId],[f.connection],async ()=>{
  await f.control.renewOwnerRetryAuthority((await engine.get('grant-batch-1'))!);
 });
 f.restart();
 const restarted=new ExecutionEngine(f.store);restarted.bindModelAuthority(f.control);t.after(()=>restarted.close());
 restarted.register({kind:'memory.batch',pool:'memory',concurrency:()=>1,validate:()=>true,execute:async()=>{runs++;return {};},commit:()=>{}});
 assert.equal(await f.control.stepAuthority('grant-batch-1'),'owner-memory:'+jobId);
 await restarted.drain(['grant-batch-1']);
 assert.equal(runs,1);assert.equal((await restarted.get('grant-batch-1'))!.state,'succeeded');
});

test('live source exclusion aborts in-flight automatic work even after more than 64 disclosure checks',async t=>{
 const f=await fixture(t);await f.command('on');await f.receive('primary');
 await f.control.automatic('many-disclosures',['primary'],'working');
 let aborted=false,entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 t.after(()=>release());
 const running=f.control.run('many-disclosures',async signal=>{
  for(let i=0;i<75;i++)await f.control.assertDisclosure(()=>[{sourceId:`ctx-src-${i}`}]);
  entered();
  await new Promise<void>(resolve=>{if(signal.aborted){aborted=true;resolve();return;}signal.addEventListener('abort',()=>{aborted=true;resolve();},{once:true});held.then(resolve);});
  signal.throwIfAborted();
 });
 const rejected=assert.rejects(running,{statusCode:502});
 await started;
 await f.command('exclude',['ctx-src-70']);
 await rejected;
 assert.equal(aborted,true);
});

for(const action of ['exclude','stop','off'] as const)test('automatic step publication during '+action+' after staged writes follows the owner policy',async t=>{
 const f=await fixture(t),db=f.store.db;
 await f.receive('input');await f.control.automatic('background',['input']);
 const before=await readProjectionRevision(db,IDEAS_BASE_REVISION);
 const step:ExecutionStep={id:'generated-step',operationId:'generated-operation',kind:'generated',pool:'generated',input:{},state:'waiting',attempts:0,availableAt:0};
 await f.control.run('background',async()=>f.control.captureStep(step));
 const written=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 const publishing=f.control.runStep(step,()=>db.transaction(async()=>f.control.commitStep(step,async()=>{
   await db.run("INSERT INTO runtime_state(key,value) VALUES('generated-output','yes')");
   await db.transaction(async()=>bumpProjectionRevision(db,IDEAS_BASE_REVISION));
   db.beforeCommit(async()=>{written.resolve();await release.promise;});
 }),{maxRetries:0}),new AbortController().signal);
 try{
   await Promise.race([written.promise,publishing.then(()=>assert.fail('publication missed the barrier'))]);
   // Commands lock the switch before publishing this projection. A nested
   // writer must not already hold the projection while waiting on that switch.
   assert.ok(await db.get('SELECT name FROM projection_revisions WHERE name=$1 FOR UPDATE NOWAIT',[IDEAS_BASE_REVISION]));
   await f.command(action,['fixture']);
 }finally{release.resolve();}
 if(action==='off')await publishing;
 else await assert.rejects(publishing);
 assert.equal(Boolean(await db.get("SELECT FROM runtime_state WHERE key='generated-output'")),action==='off');
 assert.equal(await readProjectionRevision(db,IDEAS_BASE_REVISION),before+(action==='off'?2:1));
});

for(const action of ['stop','stop-on','exclude','off'] as const)test('owner '+action+' between provider return and final publication retains the execution grant',async t=>{
  const f=await fixture(t),engine=new ExecutionEngine(f.store),db=f.store.db;
  engine.bindModelAuthority(f.control);t.after(()=>engine.close());
  await f.receive('input','source-a');await f.control.automatic('background',['input']);
  const validating=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let returned=false;
  engine.register({kind:'generated-model',pool:'generated-model',concurrency:()=>1,
    validate:async()=>{if(returned){validating.resolve();await release.promise;}return true;},
    execute:async()=>{await f.control.assertDisclosure(()=>[{sourceId:'source-b'}]);returned=true;return 'result';},
    commit:async()=>{await db.run("INSERT INTO runtime_state(key,value) VALUES('provider-result','yes')");}});
  await f.control.run('background',async()=>engine.enqueue('operation','generated-model',{},{id:'step'}));
  const running=engine.drain(['step']);
  try{
    await Promise.race([validating.promise,running.then(()=>assert.fail('missed final validation'))]);
    // A second controller also exercises the durable revision without an in-process notification.
    const owner=new BackgroundModelAuthorization(f.store,()=>[f.connection]);
    try{
      const change=async(action:string)=>owner.command({action,operationId:randomUUID(),revision:(await owner.view()).revision,
        ...(action==='exclude'?{excludedSourceIds:['source-b']}:{})});
      await change(action==='stop-on'?'stop':action);
      if(action==='stop-on')await change('on');
    }finally{owner.close();}
  }finally{release.resolve();}
  await running;
  assert.equal(Boolean(await db.get("SELECT FROM runtime_state WHERE key='provider-result'")),action==='off');
  assert.equal((await engine.get('step'))?.state==='succeeded',action==='off');
  if(action==='stop'){
    const deadline=(await engine.get('step'))!.availableAt;
    assert.ok(deadline>Date.now());
    await f.command('on');
    assert.equal((await engine.get('step'))!.availableAt,deadline,'reopening must preserve the deadline after dispatch');
  }
});

test('one source lookup per trigger set, including mixed raw and capture IDs, and a fresh check after exclusion',async t=>{
  const f=await fixture(t),roots:string[]=[];
  for(let n=0;n<12;n++){
    const id=randomUUID();
    await f.store.ingest({id,deviceId:'device-'+n%2,deviceName:'Fixture',platform:'import',source:'note',
      capturedAt:new Date(1760000000000+n).toISOString(),durationMs:0,ocrText:'generated '+n});
    roots.push(n%2?'capture:'+id:id);
  }
  await f.command('on');await f.command('exclude',['device:device-0']);
  const reads=t.mock.method(f.store.db,'query');
  assert.deepEqual(await f.control.freshTriggers(roots,'working'),roots.filter((_,i)=>i%2===1).sort());
  assert.equal(reads.mock.calls.filter(c=>String(c.arguments[0]).includes("'device:'||device_id")).length,1);
  await f.command('exclude',['device:device-1']);
  assert.deepEqual(await f.control.freshTriggers(roots,'working'),roots.filter((_,i)=>i%2===0).sort());
  await assert.rejects(f.control.automatic('unavailable',roots,'working'));
});

for(const reopen of ['before','after'] as const)test('reopening '+reopen+' the deferred admission is persisted wakes the inherited grant exactly once',async t=>{
 const f=await fixture(t),engine=new ExecutionEngine(f.store);
 engine.bindModelAuthority(f.control);t.after(()=>engine.close());
 await f.command('on');await f.receive('input');await f.control.automatic('parent',['input']);
 const seen:string[]=[];
 engine.register({kind:'child',pool:'fixture',concurrency:()=>1,validate:()=>true,
  execute:async()=>{seen.push(f.control.currentId!);},commit:()=>{}});
 await f.control.run('parent',async()=>{await engine.enqueue('operation','child',{}, {id:'child'});});
 await f.command('off');
 const run=f.control.runStep.bind(f.control);
 let rejected=false;
 t.mock.method(f.control,'runStep',async(...args:Parameters<typeof run>)=>{
   try{return await run(...args);}
   catch(error){
    rejected=true;
    if(reopen==='before')await f.command('on');
    throw error;
   }
 });
 await engine.drain(['child']);
 assert.ok(rejected);
 if(reopen==='after'){
   assert.deepEqual(seen,[]);
   const waiting=await engine.get('child');
   assert.equal(waiting?.state,'waiting');assert.equal(waiting?.attempts,0);
   await f.command('on');
 }
 await engine.drain(['child']);
 assert.deepEqual(seen,['parent']);assert.equal((await engine.get('child'))?.state,'succeeded');
});

test('publication cannot mint another admission outside a finished execution or its detached callback',async t=>{
 const f=await fixture(t),engine=new ExecutionEngine(f.store);engine.bindModelAuthority(f.control);t.after(()=>engine.close());
 await f.command('on');await f.receive('input');await f.control.automatic('parent',['input']);
 engine.register({kind:'fixture',pool:'fixture',concurrency:()=>1,validate:()=>true,execute:async()=>{},commit:()=>{}});
 await f.control.run('parent',async()=>{await engine.enqueue('operation','fixture',{}, {id:'detached'});});
 const step=(await engine.get('detached'))!,release=Promise.withResolvers<void>();
 let published=0,detached!:Promise<void>;
 const publish=()=>f.control.commitStep(step,()=>{published++;});
 await f.control.runStep(step,async()=>{detached=release.promise.then(publish);},new AbortController().signal);
 const results=Promise.allSettled([publish(),detached]);release.resolve();
 assert.deepEqual((await results).map(r=>r.status),['rejected','rejected']);assert.equal(published,0);
});
