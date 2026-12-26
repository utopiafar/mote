import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';

test('filling available model slots lets callbacks cancel queued work before its first attempt',async t=>{
 const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {EvidenceStore: Store}=await import('../src/evidence-store.js'),{ExecutionEngine}=await import('../src/execution-engine.js');
 const directory=mkdtempSync(join(tmpdir(),'mote-slot-admission-turn-')),store=await openTestStore(directory),engine=new ExecutionEngine(store);
 const entered=Promise.withResolvers<void>();
 let release!:()=>void;const held=new Promise<void>(resolve=>release=resolve),started:string[]=[];
 t.after(async()=>{release();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 engine.register({kind:'generated',pool:'generated',concurrency:()=>32,validate:()=>true,
  execute:async step=>{started.push(step.id);entered.resolve();await held;},commit:()=>{}});
 const ids:string[]=[];for(let index=0;index<64;index++)ids.push(await engine.enqueue('generated-'+index,'generated',{index},{id:'slot-'+String(index).padStart(2,'0')}));
 const callback=(async()=>{
  await entered.promise;
  await new Promise<void>(resolve=>setImmediate(resolve));
  // A second slot may already be inside its asynchronous claim. Cancel
  // the next queued step before the first 32-slot wave has filled.
  const target=ids.findIndex(id=>!engine.isActiveStep(id));
  assert.ok(target>0&&target<32);
  const observed={started:started.length,transaction:store.db.inTransaction,cancelled:ids[target]};
  try{await engine.cancel(observed.cancelled);return observed;}finally{release();}
 })();
 const running=engine.tick(),observed=await callback;
 assert.ok(observed.started>0&&observed.started<32,`callback saw ${observed.started}/32 slots filled`);
 assert.equal(observed.transaction,false,'slot admission must commit before yielding to owner callbacks');
 await running;await engine.drain(ids);
 assert.equal((await engine.get(observed.cancelled))!.state,'cancelled');assert.equal((await engine.get(observed.cancelled))!.attempts,0);
 assert.equal(started.length,63);assert.equal(new Set(started).size,63);
 for(const id of ids.filter(id=>id!==observed.cancelled)){const step=(await engine.get(id))!;assert.equal(step.state,'succeeded');assert.equal(step.attempts,1);}
});

test('draining work in a full pool does not join an unrelated completion backlog',async t=>{
 const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {EvidenceStore: Store}=await import('../src/evidence-store.js'),{ExecutionEngine}=await import('../src/execution-engine.js');
 const directory=mkdtempSync(join(tmpdir(),'mote-independent-drain-')),store=await openTestStore(directory),engine=new ExecutionEngine(store);
 let release!:()=>void,enter!:()=>void,completed=0;const held=new Promise<void>(resolve=>release=resolve),entered=new Promise<void>(resolve=>enter=resolve),backlog:string[]=[];
 t.after(async()=>{release();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 engine.register({kind:'held',pool:'held',concurrency:()=>1,validate:()=>true,execute:async()=>{enter();await held;},commit:()=>{}});
 engine.register({kind:'unrelated',pool:'unrelated',concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:async ()=>{if(++completed<64)backlog.push(await engine.enqueue('unrelated-'+completed,'unrelated',{}));}});
 const first=await engine.enqueue('first','held',{}),waiting=await engine.enqueue('waiting','held',{});backlog.push(await engine.enqueue('unrelated-0','unrelated',{}));
 const running=engine.tick();await entered;await engine.drain([waiting]);
 assert.ok(completed<64,`drain joined ${completed}/64 unrelated completions despite its own pool being full`);
 assert.equal((await engine.get(waiting))!.state,'waiting');assert.equal((await engine.get(waiting))!.attempts,0);
 release();await running;await engine.drain([first,waiting]);await engine.drain(backlog);
 assert.equal((await engine.get(waiting))!.state,'succeeded');assert.equal((await engine.get(waiting))!.attempts,1);assert.equal(completed,64);
});

test('expensive admission in one pool gives owner callbacks a turn before the next pool',async t=>{
 const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {EvidenceStore:Store}=await import('../src/evidence-store.js'),{ExecutionEngine}=await import('../src/execution-engine.js');
 const directory=mkdtempSync(join(tmpdir(),'mote-cross-pool-admission-')),store=await openTestStore(directory),engine=new ExecutionEngine(store);
 t.after(async()=>{await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 let monotonic=0;
 t.mock.method(performance,'now',()=>monotonic);
 for(const kind of ['generated-first','generated-second'])engine.register({kind,pool:kind,concurrency:()=>1,
  validate:()=>{if(kind==='generated-first')monotonic+=80;return true;},execute:async()=>null,commit:()=>{}});
 const first=await engine.enqueue('generated-first','generated-first',{}),second=await engine.enqueue('generated-second','generated-second',{});
 // Open the owner's second backend before measuring an event-loop turn.
 // Starting a cold PG connection after the callback fires races the claim.
 const backends=await Promise.all([0,1].map(()=>store.db.transaction(async tx=>
  (await tx.get('SELECT pg_backend_pid() AS pid'))!.pid)));
 assert.notEqual(backends[0],backends[1]);
 const callback=(async()=>{
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(store.db.inTransaction,false);
  await engine.cancel(second);
 })();
 const running=engine.tick();await callback;await running;await engine.drain([first,second]);
 assert.equal((await engine.get(first))?.state,'succeeded');
 assert.equal((await engine.get(second))?.state,'cancelled');
 assert.equal((await engine.get(second))?.attempts,0);
});

for(const mode of ['background','drain','mixed-lanes'])test(`a large admission-wait backlog yields to provider callbacks and timers (${mode})`,async()=>{
 // Isolate the historical microtask starvation: its own timeout cannot run
 // when the child never returns to the event loop. No private inputs are used.
 const script=`
  import {mkdtempSync,rmSync} from 'node:fs';
  import {tmpdir} from 'node:os';
  import {join} from 'node:path';
  import {EvidenceStore as Store} from ${JSON.stringify(new URL('../src/evidence-store.ts',import.meta.url).href)};
  import {ExecutionEngine,ExecutionFailure} from ${JSON.stringify(new URL('../src/execution-engine.ts',import.meta.url).href)};
  const dir=mkdtempSync(join(tmpdir(),'mote-admission-yield-')),store=await Store.open(dir,{databaseUrl:''}),engine=new ExecutionEngine(store);
  ${mode==='mixed-lanes'?"engine.configurePool('waiting',{concurrency:{background:()=>1,interactive:()=>1},lane:step=>step.kind==='provider'?'interactive':'background'});":''}
  let ready=false,callbackRan=false;
  engine.register({kind:'waiting',pool:'waiting',concurrency:()=>1,validate:()=>true,
   admit:()=>{if(ready)return new ExecutionFailure('blocked','fixture_ready');
    // Simulate per-input admission work exceeding a short retry interval.
    const until=performance.now()+2;while(performance.now()<until){}
    return new ExecutionFailure('waiting','fixture_pending',1);},
   execute:async()=>{throw Error('Admission wait must not execute');},commit:()=>{}});
  engine.register({kind:'provider',pool:${JSON.stringify(mode==='mixed-lanes'?'waiting':'provider')},concurrency:()=>1,validate:()=>true,
   execute:async()=>{await new Promise(resolve=>setTimeout(resolve,20));callbackRan=true;return null;},commit:()=>{}});
  const ids=[];for(let n=0;n<64;n++)ids.push(await engine.enqueue('wait-'+n,'waiting',{n}));
  const provider=await engine.enqueue('provider','provider',{});
  setTimeout(()=>{ready=true;},10);
  try{${mode!=='drain'?'await engine.tick();await engine.drain([...ids,provider]);':'await engine.drain(ids);await engine.drain([provider]);'}
   console.log(JSON.stringify({ready,callbackRan,provider:(await engine.get(provider)).state,waiting:await Promise.all(ids.map(async id=>{const {state,attempts}=await engine.get(id);return {state,attempts};}))}));
  }finally{await engine.close();await store.close();rmSync(dir,{recursive:true,force:true});}
 `;
 const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',script],{stdio:['ignore','pipe','pipe']});
 let output='',errors='',timedOut=false;
 child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>errors+=chunk);
 const deadline=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},5000);
 const code=await new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);}).finally(()=>clearTimeout(deadline));
 assert.equal(timedOut,false,'admission waits starved the provider callback and readiness timer');
 assert.equal(code,0,errors);
 const result=JSON.parse(output.trim());
 assert.equal(result.ready,true);assert.equal(result.callbackRan,true);assert.equal(result.provider,'succeeded');
 assert.equal(result.waiting.length,64);assert.ok(result.waiting.every((step:{state:string;attempts:number})=>step.state==='blocked'&&step.attempts===0),JSON.stringify(result.waiting.filter((s:any)=>s.state!=='blocked'||s.attempts!==0)));
});

for(const outcome of ['blocked','exhausted','admission-error'] as const)test(`draining ${outcome} decisions lets event-loop callbacks run before the backlog settles`,async t=>{
 const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {EvidenceStore: Store}=await import('../src/evidence-store.js'),{ExecutionEngine,ExecutionFailure}=await import('../src/execution-engine.js');
 const directory=mkdtempSync(join(tmpdir(),'mote-terminal-admission-')),store=await openTestStore(directory),engine=new ExecutionEngine(store);
 t.after(async()=>{await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 let executions=0;
 engine.register({kind:'generated',pool:'generated',concurrency:()=>2,maxAttempts:1,validate:()=>true,
  admit:()=>{if(outcome==='admission-error')throw Error('Generated admission failure');if(outcome==='blocked')return new ExecutionFailure('blocked','processor_version_unavailable');},
  execute:async()=>{executions++;},commit:()=>{}});
 const ids:string[]=[];for(let n=0;n<64;n++)ids.push(await engine.enqueue('generated-'+n,'generated',{n},outcome==='exhausted'?{initial:{state:'waiting',attempts:1,availableAt:0}}:{}));
 // Observe the first committed decision from a separate event-loop turn.
 // A single SQL snapshot avoids sampling 64 different admission points.
 const callback=(async()=>{
  let settled=0;const deadline=Date.now()+5000;
  do{
   await new Promise<void>(resolve=>setImmediate(resolve));
   settled=(await store.db.get<{n:number}>("SELECT count(*) n FROM jobs WHERE id=ANY($1) AND state<>'waiting'",[ids]))!.n;
  }while(!settled&&Date.now()<deadline);
  return {settled,transaction:store.db.inTransaction};
 })();
 await engine.drain(ids);const observed=await callback;
 assert.ok(observed.settled>0&&observed.settled<ids.length,`callback saw ${observed.settled}/${ids.length} settled decisions`);
 assert.equal(observed.transaction,false);assert.equal(executions,0);
 for(const id of ids){const step=(await engine.get(id))!;
  assert.equal(step.state,outcome==='exhausted'?'failed':'blocked');
  assert.equal(step.error,outcome==='blocked'?'processor_version_unavailable':outcome==='exhausted'?'retry_budget_exhausted':'admission_failed');
  assert.equal(step.attempts,outcome==='exhausted'?1:0);
  const stored=(await store.db.get('SELECT fence,lease_until FROM jobs WHERE id=$1', [id]))!;assert.equal(stored.fence,null);assert.equal(stored.lease_until,0);
 }
});
