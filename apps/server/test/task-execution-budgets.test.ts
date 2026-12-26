import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {RunExecution} from '../src/run-execution.js';

const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
const deferred=<T=void>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>resolve=done);return {promise,resolve};};

test('interactive execution starts an explicit processing budget after pool admission',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-task-budget-')),store=await openTestStore(directory),engine=new ExecutionEngine(store),held=deferred(),entered=deferred(),outputs:string[]=[];
 const runs=new RunExecution(store,'insight',{exists:async id=>['first','second'].includes(id),project:async()=>{},commit:async(_id,value)=>{outputs.push(String(value));},failure:async()=>{}},{executor:engine,concurrency:()=>1});
 t.after(async()=>{held.resolve();await runs.stop();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 t.mock.timers.enable({apis:['setTimeout']});
 await runs.start('first',async()=>{entered.resolve();await held.promise;return 'first';});await entered.promise;
 await runs.start('second',async()=> 'second',{timeoutMs:50});
 assert.equal((await runs.step('second'))!.state,'waiting');
 t.mock.timers.tick(1000);await turn();
 assert.equal((await runs.step('second'))!.state,'waiting','waiting for another task is not expired processing');
 assert.equal((await runs.step('second'))!.attempts,0);
 held.resolve();await runs.wait('first');await runs.wait('second');
 assert.equal((await runs.step('second'))!.state,'succeeded');assert.deepEqual(outputs,['first','second']);
});

test('a task-specific active execution timeout still fences an uncooperative late result',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-active-budget-')),store=await openTestStore(directory),engine=new ExecutionEngine(store),entered=deferred(),late=deferred<string>(),outputs:string[]=[];
 const runs=new RunExecution(store,'insight',{exists:async id=>id==='bounded',project:async()=>{},commit:async(_id,value)=>{outputs.push(String(value));},failure:async()=>{}},{executor:engine});
 t.after(async()=>{late.resolve('late');await runs.stop();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 t.mock.timers.enable({apis:['setTimeout']});
 await runs.start('bounded',async()=>{entered.resolve();return late.promise;},{timeoutMs:50});await entered.promise;
 t.mock.timers.tick(51);await t.waitFor(async()=>assert.equal((await runs.step('bounded'))!.state,'failed'));
 assert.equal((await runs.step('bounded'))!.state,'failed');assert.equal((await runs.step('bounded'))!.error,'timeout');
 late.resolve('late');await runs.wait('bounded');await turn();assert.deepEqual(outputs,[]);
});

test('external cancellation through another engine on the same vault aborts and settles RunExecution.wait without polling',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-run-external-cancel-')),store=await openTestStore(directory),engine=new ExecutionEngine(store),external=new ExecutionEngine(store),entered=deferred();
 const runs=new RunExecution(store,'insight',{exists:async id=>id==='ext-cancel',project:async()=>{},commit:async()=>{},failure:async()=>{}},{executor:engine});
 t.after(async()=>{await runs.stop();await external.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 let aborted=false;
 await runs.start('ext-cancel',signal=>new Promise((_,reject)=>{
  entered.resolve();
  signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason??new Error('aborted'));},{once:true});
 }));
 await entered.promise;
 const waiting=runs.wait('ext-cancel');
 await external.cancel('insight:ext-cancel');
 await waiting;
 assert.equal(aborted,true);
 assert.equal((await runs.step('ext-cancel'))!.state,'cancelled');
});
