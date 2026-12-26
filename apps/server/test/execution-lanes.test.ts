import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine,type ExecutionHandler} from '../src/execution-engine.js';

const handler:ExecutionHandler={kind:'generated.background',pool:'generated.lanes',concurrency:()=>64,validate:()=>true,execute:async()=>null,commit:()=>{}};
function lanes(engine:ExecutionEngine,background=2,interactive=1){engine.configurePool(handler.pool,{concurrency:{background:()=>background,interactive:()=>interactive},lane:step=>step.kind==='generated.interactive'?'interactive':'background'});}
async function fixture(t:any){const directory=mkdtempSync(join(tmpdir(),'mote-execution-lanes-')),store=await openTestStore(directory),engine=new ExecutionEngine(store);t.after(async()=>{await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});return {directory,store,engine};}
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));

test('hard lane isolation preserves both capacities across database connections without idle borrowing',async t=>{
 const {directory,engine}=await fixture(t),store2=await openTestStore(directory),second=new ExecutionEngine(store2);lanes(engine);lanes(second);
 let release!:()=>void;const held=new Promise<void>(resolve=>release=resolve),started:string[]=[];
 const startedCount=async (count:number)=>{
  const deadline=Date.now()+5000;
  while(started.length<count&&Date.now()<deadline)await turn();
 };
 const execute:ExecutionHandler['execute']=async step=>{started.push(step.operationId);await held;return null;};
 for(const host of [engine,second]){host.register({...handler,execute});host.register({...handler,kind:'generated.interactive',execute});}
 t.after(async()=>{release();await second.close();await store2.close();});
 const background:string[]=[];for(let n=0;n<4;n++)background.push(await engine.enqueue('background-'+n,handler.kind,{lane:'interactive'}));
 const first=engine.tick();await startedCount(2);assert.equal(started.length,2,'background cannot borrow an idle interactive reservation');
 await second.tick();assert.equal(started.length,2);
 const interactive:string[]=[];for(let n=0;n<2;n++)interactive.push(await second.enqueue('interactive-'+n,'generated.interactive',{}));
 const next=second.tick();await startedCount(3);assert.deepEqual(started,['background-0','background-1','interactive-0']);
 assert.deepEqual(await second.poolSnapshot(handler.pool),{background:{limit:2,running:2,waiting:2},interactive:{limit:1,running:1,waiting:1}});
 assert.equal((await second.get(interactive[1]))!.attempts,0);assert.equal((await engine.get(background[2]))!.attempts,0);
 release();await Promise.all([first,next]);await engine.drain([...background,...interactive]);await second.drain([...background,...interactive]);
 assert.ok((await Promise.all([...background,...interactive].map(async id=>(await engine.get(id))!.state==='succeeded'))).every(Boolean));assert.equal(new Set(started).size,6);
});

test('continuous interactive arrivals cannot starve background work or consume its slots',async t=>{
 const {engine}=await fixture(t);lanes(engine,1,1);let background=0,interactive=0,activeBackground=0,activeInteractive=0;const ids:string[]=[];
 engine.register({...handler,execute:async()=>{assert.equal(++activeBackground,1);await turn();background++;activeBackground--;return null;}});
 engine.register({...handler,kind:'generated.interactive',execute:async()=>{assert.equal(++activeInteractive,1);await turn();interactive++;activeInteractive--;if(interactive<120)ids.push(await engine.enqueue('ask-'+interactive,'generated.interactive',{}));return null;}});
 for(let n=0;n<120;n++)ids.push(await engine.enqueue('source-'+n,handler.kind,{}));ids.push(await engine.enqueue('ask-0','generated.interactive',{}));
 await engine.drain(ids);
 assert.equal(background,120);assert.equal(interactive,120);assert.ok((await Promise.all(ids.map(async id=>(await engine.get(id))!.state==='succeeded'))).every(Boolean));
});

test('same-format shutdown and recovery retain lane identity and reject an uncooperative late result',async t=>{
 const {engine,store}=await fixture(t);lanes(engine,1,1);let release!:()=>void,started!:()=>void,commits=0;
 const held=new Promise<void>(resolve=>release=resolve),entered=new Promise<void>(resolve=>started=resolve);
 engine.register({...handler,execute:async()=>{started();await held;return null;},commit:()=>{commits++;}});
 const id=await engine.enqueue('generated-recovery',handler.kind,{lane:'interactive'}),run=engine.tick();await entered;await engine.close();await run;
 assert.equal((await engine.get(id))!.state,'waiting');assert.equal((await engine.get(id))!.error,'interrupted');
 const replacement=new ExecutionEngine(store);lanes(replacement,1,1);t.after(()=>replacement.close());replacement.register({...handler,commit:()=>{commits++;}});replacement.register({...handler,kind:'generated.interactive'});
 const ask=await replacement.enqueue('generated-ask','generated.interactive',{});await replacement.drain([id,ask]);release();await turn();
 assert.equal(commits,1);assert.equal((await replacement.get(id))!.attempts,1);assert.equal((await replacement.get(ask))!.state,'succeeded');
 assert.ok(!String((await store.db.get('SELECT input FROM jobs WHERE id=$1', [id]))!.input).includes('background'),'lane is derived rather than added to durable input');
});

test('background retains its effective 32 limit while interactive has an independent reservation',async t=>{
 const {engine}=await fixture(t);lanes(engine,64,2);let release!:()=>void,filled!:()=>void,started=0;
 const held=new Promise<void>(resolve=>release=resolve),capacity=new Promise<void>(resolve=>filled=resolve);
 const execute=async()=>{if(++started===34)filled();await held;};
 engine.register({...handler,execute});engine.register({...handler,kind:'generated.interactive',execute});
 t.after(()=>release());
 const ids:string[]=[];
 for(let n=0;n<33;n++)ids.push(await engine.enqueue('background-'+n,handler.kind,{}));
 for(let n=0;n<3;n++)ids.push(await engine.enqueue('ask-'+n,'generated.interactive',{}));
 const running=engine.tick();await capacity;assert.deepEqual(await engine.poolSnapshot(handler.pool),{background:{limit:32,running:32,waiting:1},interactive:{limit:2,running:2,waiting:1}});
 release();await running;await engine.drain(ids);
});
