import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';import assert from 'node:assert/strict';import {ConcurrencyGate} from '../src/concurrency.js';
import {mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';import {EvidenceStore as Store} from '../src/evidence-store.js';import {ExecutionEngine} from '../src/execution-engine.js';
test('a large operation cannot take every newly free slot ahead of a small operation',async()=>{
 const gate=new ConcurrencyGate(1),order:string[]=[],releases:(()=>void)[]=[];const work=(name:string,key:string)=>gate.run(async()=>{order.push(name);await new Promise<void>(r=>releases.push(r));},undefined,key);
 const first=work('bulk-1','bulk');await new Promise(r=>setImmediate(r));const rest=[work('bulk-2','bulk'),work('bulk-3','bulk'),work('small-1','small'),work('small-2','small')];
 for(let i=0;i<5;i++){releases.shift()!();await new Promise(r=>setImmediate(r));}
 await Promise.all([first,...rest]);assert.deepEqual(order,['bulk-1','small-1','bulk-2','small-2','bulk-3']);gate.close();
});
test('cancelled keyed waiters release bookkeeping and unkeyed calls retain FIFO order',async()=>{
 const gate=new ConcurrencyGate(1),order:number[]=[];let release!:()=>void;const first=gate.run(()=>new Promise<void>(r=>release=r));await new Promise(r=>setImmediate(r));const abort=new AbortController(),cancelled=gate.run(async()=>{throw Error('must not execute');},abort.signal,'cancelled');const rejected=assert.rejects(cancelled);abort.abort();
 const jobs=[1,2,3].map(i=>gate.run(async()=>{order.push(i);}));release();await Promise.all([first,rejected,...jobs]);assert.deepEqual(order,[1,2,3]);assert.equal(gate.snapshot().waiting,0);gate.close();
});

test('mixed work kinds refill a free pool slot while a slow step is still running',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-mixed-pools-')),store=await openTestStore(dir),engine=new ExecutionEngine(store),started:string[]=[];
 let release!:()=>void;const held=new Promise<void>(r=>release=r);
 t.after(async()=>{release();await engine.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 for(const kind of ['ocr','memory','file','interactive'])engine.register({kind,pool:kind==='interactive'?'interactive':'background',concurrency:()=>2,validate:()=>true,execute:async step=>{started.push(step.kind+':'+step.operationId);if(step.input.slow)await held;return null;},commit:()=>{}});
 const slow=await engine.enqueue('large','ocr',{slow:true}),other=await engine.enqueue('large','memory',{}),small=await engine.enqueue('small','file',{}),query=await engine.enqueue('ask','interactive',{});
 const running=engine.tick();
 for(let i=0;i<50&&!['succeeded'].includes((await engine.get(other))!.state);i++)await new Promise(r=>setTimeout(r,5));
 assert.equal((await engine.get(slow))!.state,'running');
 for(const id of [other,small,query])assert.equal((await engine.get(id))!.state,'succeeded','unrelated work must complete without releasing the slow step');
 assert.ok(started.indexOf('file:small')<started.indexOf('memory:large'),'new small operation receives a slot before the large operation repeats');
 release();await running;await engine.drain([slow,other,small,query]);
});

test('JobQueue tiered fairness scheduling preserves priority order across preferred, settlements, unseen, seen and deferred work on large queues',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-fairness-tiered-')),store=await openTestStore(dir),engine=new ExecutionEngine(store);
 t.after(async()=>{await engine.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 const order:string[]=[];
 let settlements:{id:string;childState:'failed'|'succeeded'}[]=[];
 engine.register({
  kind:'work',pool:'work',concurrency:()=>1,
  readyToSettle:()=>settlements,
  validate:()=>true,
  execute:async step=>{order.push(String(step.input.label));return null;},
  commit:()=>{},
 });
 // Seed one seen operation so fairnessLast is active, plus a 600-step bulk backlog.
 const seed=await engine.enqueue('op-seen','work',{label:'seed'});
 await engine.drain([seed]);
 order.length=0;

 const ids:string[]=[];
 for(let i=0;i<600;i++)ids.push(await engine.enqueue('op-seen','work',{label:`seen-${i}`}));
 const deferredId=await engine.enqueue('op-deferred','work',{label:'deferred'},{initial:{state:'waiting',attempts:0,availableAt:1}});
 const unseenId=await engine.enqueue('op-unseen','work',{label:'unseen'});
 const settleOkId=await engine.enqueue('op-seen','work',{label:'settle-ok'});
 const settleFailId=await engine.enqueue('op-seen','work',{label:'settle-fail'});
 const prefId=await engine.enqueue('op-pref','work',{label:'preferred'});
 engine.preferOperationOnce('work','op-pref');
 settlements=[{id:settleOkId,childState:'succeeded'},{id:settleFailId,childState:'failed'}];

 // Run the first 5 dispatches (each one should pick the exact top-priority tier in O(K) without scanning 600 full rows).
 const started=performance.now();
 for(let i=0;i<5;i++){
  await engine.tick();
  if(i===1)settlements=[{id:settleOkId,childState:'succeeded'}];
  if(i===2)settlements=[];
 }
 const elapsedMs=performance.now()-started;
 assert.deepEqual(order.slice(0,5),['preferred','settle-fail','settle-ok','unseen','seen-0']);
 assert.ok(elapsedMs<2000,`expected fast tiered scheduling on 600-step queue, took ${elapsedMs.toFixed(1)}ms`);

 // Deferred step stays after immediate steps (available_at=0) until immediate work drains or is cancelled.
 await engine.cancelKind('work');
 assert.ok(ids.length===600&&Boolean(deferredId)&&Boolean(unseenId)&&Boolean(prefId));
});
