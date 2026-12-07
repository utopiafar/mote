import {AsyncLocalStorage} from 'node:async_hooks';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ConcurrencyGate,LaneConcurrencyGate} from '../src/concurrency.js';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('capacity updates admit FIFO waiters, cancellation releases queue and lowering never interrupts active work',async()=>{
 const gate=new ConcurrencyGate(1),started:number[]=[],release:(()=>void)[]=[];
 const work=(i:number,signal?:AbortSignal)=>gate.run(async()=>{started.push(i);await new Promise<void>(r=>release[i]=r);return i;},signal);
 const a=work(0),controller=new AbortController(),b=work(1,controller.signal),c=work(2);
 await tick();assert.deepEqual(gate.snapshot(),{active:1,waiting:2,limit:1});
 controller.abort();await assert.rejects(b,{name:'AbortError'});gate.configure(2);await tick();assert.deepEqual(started,[0,2]);
 gate.configure(1);const d=work(3);release[0]();await a;await tick();assert.deepEqual(started,[0,2]);
 release[2]();await c;await tick();assert.deepEqual(started,[0,2,3]);release[3]();await d;await tick();assert.equal(gate.snapshot().active,0);gate.close();await assert.rejects(gate.run(async()=>1));
});
test('rejected work releases a slot for the next task',async()=>{const gate=new ConcurrencyGate(1);const a=gate.run(async()=>{throw Error('fixture');}),b=gate.run(async()=>42);await assert.rejects(a);assert.equal(await b,42);gate.close();});

test('queued tasks retain their own authority when another operation releases capacity',async()=>{
 const gate=new ConcurrencyGate(1),context=new AsyncLocalStorage<string>();let release!:()=>void;
 const first=context.run('first-owner',()=>gate.run(async()=>{await new Promise<void>(r=>release=r);return context.getStore();}));
 await tick();
 const second=context.run('second-owner',()=>gate.run(async()=>{await tick();return context.getStore();}));
 assert.equal(gate.snapshot().waiting,1);release();
 assert.equal(await first,'first-owner');assert.equal(await second,'second-owner');gate.close();
});

test('LaneConcurrencyGate reserves one interactive slot when limit >= 2 and pauses new background dispatches while interactive runs',async()=>{
 const gate=new LaneConcurrencyGate(2),started:string[]=[],release:Record<string,()=>void>={};
 const work=(name:string,lane:'interactive'|'background',signal?:AbortSignal)=>gate.run(async()=>{
   started.push(name);await new Promise<void>(r=>{release[name]=r;});return name;
 },signal,name,lane);

 // Two background jobs arrive with limit=2: only bg1 runs, reserving slot #2 for interactive.
 const bg1=work('bg1','background'),bg2=work('bg2','background');
 await tick();
 assert.deepEqual(started,['bg1']);
 assert.equal(gate.snapshot().activeBackground,1);
 assert.equal(gate.snapshot().waitingBackground,1);

 // Interactive starts immediately alongside bg1 without waiting for bg1 or bg2.
 const ask=work('ask','interactive');
 await tick();
 assert.deepEqual(started,['bg1','ask']);
 assert.equal(gate.snapshot().activeInteractive,1);

 // While interactive is still running, bg1 finishing must NOT admit bg2.
 release.bg1();await bg1;await tick();
 assert.deepEqual(started,['bg1','ask']);
 assert.equal(gate.snapshot().waitingBackground,1);

 // Once interactive completes, bg2 resumes immediately.
 release.ask();await ask;await tick();
 assert.deepEqual(started,['bg1','ask','bg2']);
 release.bg2();await bg2;await tick();
 assert.equal(gate.snapshot().active,0);
 gate.close();
});

test('LaneConcurrencyGate preempts background waiters at limit=1 and wakes background when an interactive waiter aborts',async()=>{
 const gate=new LaneConcurrencyGate(1),started:string[]=[],release:Record<string,()=>void>={};
 const work=(name:string,lane:'interactive'|'background',signal?:AbortSignal)=>gate.run(async()=>{
   started.push(name);await new Promise<void>(r=>{release[name]=r;});return name;
 },signal,name,lane);

 const bg1=work('bg1','background');
 const bg2=work('bg2','background');
 const ask1=work('ask1','interactive');
 await tick();
 assert.deepEqual(started,['bg1']);

 // When bg1 finishes, ask1 preempts bg2 even though bg2 arrived earlier.
 release.bg1();await bg1;await tick();
 assert.deepEqual(started,['bg1','ask1']);

 // A second interactive waiter aborts while waiting; once ask1 finishes, bg2 runs.
 const cancel=new AbortController();
 const ask2=work('ask2','interactive',cancel.signal);
 cancel.abort();
 await assert.rejects(ask2,{name:'AbortError'});
 release.ask1();await ask1;await tick();
 assert.deepEqual(started,['bg1','ask1','bg2']);
 release.bg2();await bg2;
 gate.close();
});
