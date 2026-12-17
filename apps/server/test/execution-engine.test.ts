import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionHandler} from '../src/execution-engine.js';
import {EXECUTION_POLICIES} from '../src/execution-policy.js';
import {Operations} from '../src/operations.js';
async function fixture(t:any,options:ConstructorParameters<typeof Store>[1]={}){
 const dir=mkdtempSync(join(tmpdir(),'mote-execution-engine-')),store=new Store(dir,options);let now=Date.now();
 const engine=new ExecutionEngine(store,()=>now);t.after(async()=>{await engine.close();store.close();rmSync(dir,{recursive:true,force:true});});
 return {dir,store,engine,advance:(ms:number)=>{now+=ms;}};
}
const base:ExecutionHandler={kind:'fixture',pool:'fixture',policy:EXECUTION_POLICIES.localProcessing,concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:()=>{}};

test('owner selection and failed receipts retain precedence over successful continuations and ordinary work',async t=>{
 const {engine}=await fixture(t),order:string[]=[];
 engine.register({...base,readyToSettle:()=>[{id:'published',childState:'succeeded'},{id:'rejected',childState:'failed'}],
  execute:async step=>{order.push(step.id);}});
 const ids=['ordinary','published','rejected','selected'];
 for(const id of ids)engine.enqueue(id,base.kind,{},{id});
 engine.preferOperationOnce(base.pool,'selected');
 await engine.drain(ids);
 assert.deepEqual(order,['selected','rejected','published','ordinary']);
});

test('a coordinator can yield a queued child while its pool is full and the scheduler is yielding between pools',async t=>{
 const {engine}=await fixture(t);
 let enter!:()=>void,release!:()=>void;
 const entered=new Promise<void>(done=>{enter=done;}),held=new Promise<void>(done=>{release=done;});
 engine.register({...base,execute:async step=>{if(step.id==='holder'){enter();await held;}}});
 const holder=engine.enqueue('holder',base.kind,{},{id:'holder'}),holding=engine.drain([holder]);await entered;
 const queued=engine.enqueue('queued',base.kind,{});
 // A long admission turn can yield between every pool. Simulate the elapsed
 // budgets without delaying the test or depending on the speed of this host.
 let elapsed=0,yielded=false;const clock=t.mock.method(performance,'now',()=>elapsed+=60);
 const draining=engine.drain([queued]).then(()=>{yielded=true;});
 try{
  for(let turn=0;turn<8&&!yielded;turn++)await new Promise<void>(done=>setImmediate(done));
  assert.ok(yielded,'another running operation owns the only slot');assert.equal(engine.get(queued)?.attempts,0);
 }finally{clock.mock.restore();release();await Promise.all([holding,draining]);}
 await engine.drain([queued]);assert.equal(engine.get(queued)?.state,'succeeded');
});

test('cancellation facts project an unexecuted obligation once without acquiring model authority',async t=>{
 const {engine,store}=await fixture(t,{}),operations=new Operations(store);let captures=0,executions=0;
 engine.bindModelAuthority({captureStep:()=>{captures++;},assertStep:()=>{},commitStep:(_step,task)=>task(),runStep:(_step,task,signal)=>task(signal)});
 const input={id:'generated-withdrawn-unit',operationId:'generated-parent',kind:'delegation.unit.generated',pool:'delegated-agents',input:{unitId:'generated-withdrawn-unit'}};
 const cancelled=engine.recordCancellation(input);assert.equal(cancelled.state,'cancelled');assert.equal(cancelled.attempts,0);assert.equal(captures,0);
 assert.deepEqual(engine.recordCancellation(input),cancelled);await engine.tick();assert.equal(captures,0);
 const progress=operations.detail(input.operationId);assert.equal(progress.operation.state,'cancelled');assert.equal(progress.operation.total,1);assert.equal(progress.operation.counts.cancelled,1);assert.equal(progress.steps[0].current,true);assert.equal(progress.steps[0].optional,undefined);
 assert.throws(()=>engine.recordCancellation({...input,input:{unitId:'another-unit'}}),/Execution identity conflict/);
 engine.register({...base,execute:async()=>{executions++;return null;}});const succeeded=engine.enqueue('generated-completed','fixture',{});await engine.drain([succeeded]);const completed=engine.get(succeeded)!;
 assert.throws(()=>engine.recordCancellation(completed),/Execution identity conflict/);assert.deepEqual(engine.get(succeeded),completed);assert.equal(completed.state,'succeeded');assert.equal(completed.attempts,1);assert.equal(captures,1);assert.equal(executions,1);
});

test('cancellation facts propagate projection write errors and roll back their execution record',async t=>{
 const {engine,store}=await fixture(t,{}),input={id:'generated-cancellation-write',operationId:'generated-parent',kind:'delegation.unit.generated',pool:'delegated-agents',input:{unitId:'generated-cancellation-write'}};
 store.db.exec("CREATE TEMP TRIGGER generated_cancellation_write BEFORE UPDATE OF slot ON jobs BEGIN SELECT RAISE(ABORT,'generated cancellation projection failure'); END");
 assert.throws(()=>engine.recordCancellation(input),/generated cancellation projection failure/);assert.equal(store.db.isTransaction,false);assert.equal(engine.get(input.id),undefined);assert.equal(store.db.prepare('SELECT count(*) n FROM jobs WHERE operation_id=?').get(input.operationId)!.n,0);
 store.db.exec('DROP TRIGGER generated_cancellation_write');engine.recordCancellation(input);assert.equal(new Operations(store).detail(input.operationId).operation.state,'cancelled');
});

test('a storage-full claim write keeps its cause, blocks admission and resumes the same queued input',async t=>{
 const {store,engine}=await fixture(t),input={body:'Generated queued execution input'};let calls=0;
 engine.register({...base,execute:async step=>{calls++;assert.deepEqual(step.input,input);return null;}});const id=engine.enqueue('generated-claim-full','fixture',input);
 store.db.exec("CREATE TABLE generated_claim_pressure(body TEXT);CREATE TRIGGER generated_claim_full BEFORE UPDATE OF state ON jobs WHEN new.state='running' BEGIN INSERT INTO generated_claim_pressure VALUES(zeroblob(1000000)); END");store.logicalBytes();
 const pages=Number(store.db.prepare('PRAGMA page_count').get()!.page_count);store.db.exec(`PRAGMA max_page_count=${pages+8}`);
 await engine.tick();const blocked=engine.get(id)!;assert.equal(blocked.state,'blocked');assert.equal(blocked.error,'storage_full');assert.equal(blocked.attempts,0);assert.deepEqual(blocked.input,input);assert.equal(calls,0);
 store.db.exec('PRAGMA max_page_count=4294967294;DROP TRIGGER generated_claim_full');engine.retry(id,true);await engine.drain([id]);assert.equal(engine.get(id)!.state,'succeeded');assert.equal(calls,1);
});

test('complete validated inputs remain durable and idempotent beyond the former metadata cap',async t=>{
 const {engine,store}=await fixture(t),input={members:Array.from({length:180},(_,n)=>({id:n,text:'Generated complete evidence 🌱 '.repeat(12)+' exact-tail-'+n}))};
 assert.ok(JSON.stringify(input).length>32768);let calls=0,received:unknown;
 engine.register({...base,execute:async step=>{calls++;assert.deepEqual(step.input,input);return step.input;},commit:(_step,value)=>{received=value;}});
 const id=engine.enqueue('generated-full-input','fixture',input);assert.equal(engine.enqueue('generated-full-input','fixture',input),id);
 assert.deepEqual(JSON.parse(String(store.db.prepare('SELECT input FROM jobs WHERE id=?').get(id)!.input)),input);
 await engine.drain([id]);assert.equal(calls,1);assert.deepEqual(received,input);assert.equal(engine.get(id)!.state,'succeeded');
});

test('completion-driven admissions yield a turn while preserving all queued work',async t=>{
 const {engine}=await fixture(t);let committed=0;
 engine.register({...base,commit:()=>{committed++;}});
 const ids=Array.from({length:80},(_,n)=>engine.enqueue('generated-yield','fixture',{n}));
 const unrelatedTurn=new Promise<void>(resolve=>setImmediate(resolve));
 await engine.tick();await unrelatedTurn;
 assert.ok(committed>0&&committed<ids.length,'unrelated event-loop work runs before the completion backlog drains');
 await engine.drain(ids);assert.equal(committed,ids.length);assert.ok(ids.every(id=>engine.get(id)!.state==='succeeded'));
});

test('retiring stale queued inputs yields to the event loop without executing or losing work',async t=>{
 const {engine}=await fixture(t);let current=true,retired=0,executed=0,committed=0;
 engine.register({...base,validate:()=>current,resourceKeys:()=>['generated-shared-resource'],
  execute:async()=>{executed++;},commit:()=>{committed++;},project:step=>{if(step.state==='superseded')retired++;}});
 const ids=Array.from({length:80},(_,n)=>engine.enqueue('generated-stale','fixture',{n}));
 current=false;
 let retiredBeforeTurn=-1;
 const unrelatedTurn=new Promise<void>(resolve=>setImmediate(()=>{retiredBeforeTurn=retired;resolve();}));
 await engine.tick();await unrelatedTurn;
 assert.ok(retiredBeforeTurn>0&&retiredBeforeTurn<ids.length,'unrelated event-loop work runs before the stale backlog retires');
 await engine.drain(ids);
 assert.equal(retired,ids.length);assert.equal(executed,0);assert.equal(committed,0);
 for(const id of ids){const step=engine.get(id)!;assert.equal(step.state,'superseded');assert.equal(step.error,'input_changed');assert.equal(step.attempts,0);}
});

test('one engine fills slots, fairly interleaves operations and keeps one step per immutable input',async t=>{
 const {engine}=await fixture(t),started:string[]=[],committed:string[]=[];let release!:()=>void,enter!:()=>void;
 const held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>enter=r);
 engine.register({...base,execute:async step=>{started.push(step.operationId);if(started.length===1){enter();await held;}return step.id;},commit:(step,value)=>{assert.equal(value,step.id);committed.push(step.id);}});
 const ids:string[]=[];for(let i=0;i<400;i++)ids.push(engine.enqueue(i<200?'bulk':'interactive','fixture',{n:i}));
 assert.equal(engine.enqueue('bulk','fixture',{n:0}),ids[0]);const run=engine.drain(ids);await entered;
 assert.equal(engine.get(ids[0])!.state,'running');release();await run;
 assert.equal(committed.length,400);assert.equal(new Set(committed).size,400);
 assert.deepEqual(started.slice(0,6),['bulk','interactive','bulk','interactive','bulk','interactive']);
 let count=0,cursor:number|undefined;do{const page=engine.list({limit:37,cursor});count+=page.items.length;cursor=page.nextCursor??undefined;}while(cursor);assert.equal(count,400);
});

test('operation step lookup stays bounded as unrelated history grows and preserves linked generations and paging',async t=>{
 const {engine,store}=await fixture(t);engine.register(base);engine.register({...base,kind:'other-kind'});
 const selected='file:selected';
 const older=engine.enqueue(selected,'fixture',{generation:1},{generation:{slot:'pipeline',version:'1'}});
 const newer=engine.enqueue(selected,'fixture',{generation:2},{generation:{slot:'pipeline',version:'2'}});
 const shared=engine.enqueue('child:shared','fixture',{shared:true});engine.enqueue(selected,'fixture',{shared:true},{id:shared});
 const blocked=engine.enqueue(selected,'other-kind',{blocked:true},{initial:{state:'blocked',attempts:0,availableAt:0,error:'generated_wait'}});
 for(let i=0;i<100;i++)engine.enqueue('file:unrelated-'+i,'fixture',{i});
 let sql='',bindings:unknown[]=[];const prepare=store.db.prepare.bind(store.db);
 const spy=t.mock.method(store.db,'prepare',(statement:string)=>{const prepared=prepare(statement);if(statement.includes('ORDER BY')&&statement.includes('FROM jobs')){const all=prepared.all.bind(prepared);prepared.all=((...args:unknown[])=>{sql=statement;bindings=args;return all(...args as Parameters<typeof all>);}) as typeof prepared.all;}return prepared;});
 const first=engine.list({operationId:selected,kind:'fixture',limit:2});spy.mock.restore();
 assert.deepEqual(first.items.map(step=>step.id),[shared,newer]);assert.ok(first.nextCursor);
 const second=engine.list({operationId:selected,kind:'fixture',limit:2,cursor:first.nextCursor!});assert.deepEqual(second.items.map(step=>step.id),[older]);assert.equal(second.nextCursor,null);
 assert.deepEqual(engine.list({operationId:selected,state:'blocked'}).items.map(step=>step.id),[blocked]);
 assert.deepEqual(engine.list({operationId:'child:shared'}).items.map(step=>step.id),[shared]);
 assert.deepEqual(engine.list({operationId:'file:missing'}).items,[]);
 assert.ok(sql,'the operation lookup must be inspectable');
 const plan=store.db.prepare('EXPLAIN QUERY PLAN '+sql).all(...bindings as Parameters<ReturnType<typeof prepare>['all']>).map(row=>String(row.detail));
 assert.ok(!plan.some(row=>/\bSCAN (?:e|jobs)(?:\s|$)/.test(row)),`operation lookup must not scan unrelated steps: ${plan.join('; ')}`);
});

test('cancel, stale inputs and failed commit transactions cannot save late results',async t=>{
 const {engine,store}=await fixture(t);store.db.exec('CREATE TABLE fixture_outputs(id TEXT PRIMARY KEY)');
 let release!:()=>void,enter!:()=>void,current=true;const held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>enter=r);
 engine.register({...base,validate:()=>current,execute:async()=>{enter();await held;return null;},commit:step=>{store.db.prepare('INSERT INTO fixture_outputs VALUES(?)').run(step.id);}});
 const id=engine.enqueue('cancelled','fixture',{}),run=engine.drain([id]);await entered;engine.cancel(id);await run;release();await new Promise(r=>setImmediate(r));
 assert.equal(engine.get(id)!.state,'cancelled');assert.equal(store.db.prepare('SELECT count(*) n FROM fixture_outputs').get()!.n,0);
 current=false;const stale=engine.enqueue('stale','fixture',{});await engine.drain([stale]);assert.equal(engine.get(stale)!.state,'superseded');
 engine.register({...base,kind:'rollback',commit:step=>{store.db.prepare('INSERT INTO fixture_outputs VALUES(?)').run(step.id);throw new ExecutionFailure('permanent','bad_commit');}});
 const rollback=engine.enqueue('rollback','rollback',{});await engine.drain([rollback]);assert.equal(engine.get(rollback)!.state,'failed');assert.equal(store.db.prepare('SELECT count(*) n FROM fixture_outputs').get()!.n,0);
});

test('admission waits do not spend attempts; retry is bounded and persisted',async t=>{
 const {engine,advance}=await fixture(t);let blocked=true,calls=0;
 engine.register({...base,admit:()=>blocked?new ExecutionFailure('blocked','provider_not_configured'):undefined,execute:async()=>{calls++;throw new ExecutionFailure('transient','provider_unavailable',5000);}});
 const id=engine.enqueue('retry','fixture',{});await engine.drain([id]);assert.equal(engine.get(id)!.state,'blocked');assert.equal(engine.get(id)!.attempts,0);assert.equal(calls,0);
 blocked=false;engine.retry(id);await engine.drain([id]);assert.equal(calls,1);assert.equal(engine.get(id)!.state,'waiting');
 await engine.drain([id]);assert.equal(calls,1);
 for(let i=0;i<2;i++){advance(5001);await engine.drain([id]);}assert.equal(calls,3);assert.equal(engine.get(id)!.state,'failed');
 advance(100000);await engine.drain([id]);assert.equal(calls,3);
});

test('FTS deletion receipts cannot break failure, retry, cancellation or commit fences',async t=>{
 const {engine,store}=await fixture(t),db=store.db;
 db.exec("CREATE VIRTUAL TABLE fixture_fts USING fts5(text,content='',contentless_delete=1,tokenize='trigram')");
 const insert=db.prepare('INSERT INTO fixture_fts(rowid,text) VALUES(?,?)');
 for(let i=1;i<=3000;i++)insert.run(i,'Generated execution index '+i);
 let entered!:()=>void;const started=new Promise<void>(resolve=>entered=resolve);
 engine.register({...base,execute:async step=>{if(step.input.hold){entered();await new Promise(()=>{});}return null;},
  commit:()=>{db.prepare('DELETE FROM fixture_fts WHERE rowid=3').run();}});
 const failed=engine.enqueue('fts-failed','fixture',{});
 const cancelled=engine.enqueue('fts-cancelled','fixture',{hold:true});
 db.prepare('DELETE FROM fixture_fts WHERE rowid=1').run();db.prepare('DELETE FROM fixture_fts WHERE rowid=2').run();
 engine.fail(failed,'import_failed');assert.equal(engine.get(failed)?.state,'failed');
 engine.retry(failed);await engine.drain([failed]);assert.equal(engine.get(failed)?.state,'succeeded');
 await started;engine.cancel(cancelled);await engine.drain([cancelled]);assert.equal(engine.get(cancelled)?.state,'cancelled');
 assert.equal(db.isTransaction,false);
});

test('startup recovery immediately reclaims orphaned running steps without a 30s lease wait',async t=>{
 const {dir,store,engine}=await fixture(t);let calls=0;
 engine.register({...base,execute:async()=>{calls++;return null;}});
 const a=engine.enqueue('a','fixture',{});
 // Simulate a crashed previous process leaving a running step in SQLite.
 store.db.prepare("UPDATE jobs SET state='running',attempts=1,fence='crashed-process-fence' WHERE id=?").run(a);
 const other=new Store(dir),restarted=new ExecutionEngine(other);
 t.after(async()=>{await restarted.close();other.close();});
 restarted.register({...base,execute:async()=>{calls++;return null;}});
 await restarted.drain([a]);
 assert.equal(calls,1);assert.equal(restarted.get(a)!.state,'succeeded');assert.equal(restarted.get(a)!.attempts,1);
});

test('resource claims serialize shared evidence without blocking independent work',async t=>{
 const {engine}=await fixture(t);let release!:()=>void,enter!:()=>void;
 const held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>enter=r),calls:string[]=[];
 const handler={...base,concurrency:()=>3,resourceKeys:(step:any)=>[step.input.evidence]};
 engine.register({...handler,execute:async step=>{calls.push(step.operationId);if(step.operationId==='held'){enter();await held;}return null;}});
 const a=engine.enqueue('held','fixture',{evidence:'shared'}),run=engine.drain([a]);await entered;
 const b=engine.enqueue('same','fixture',{evidence:'shared'}),c=engine.enqueue('independent','fixture',{evidence:'other'});
 await engine.drain([c]);assert.deepEqual(calls,['held','independent']);assert.equal(engine.get(b)!.attempts,0);
 release();await run;await engine.drain([b]);assert.equal(engine.get(b)!.state,'succeeded');assert.equal(calls.filter(id=>id==='same').length,1);
});

test('long-running single-process steps never expire a spurious lease and commit on attempt one',async t=>{
 const {engine,advance}=await fixture(t);let calls=0,committed=0;
 engine.register({...base,
  execute:async(_step,_signal,grant)=>{calls++;advance(120_000);grant.assert();return 'done';},
  commit:()=>{committed++;}});
 const id=engine.enqueue('generated-long-running','fixture',{});
 await engine.drain([id]);
 assert.equal(calls,1);assert.equal(committed,1);
 assert.equal(engine.get(id)!.state,'succeeded');assert.equal(engine.get(id)!.attempts,1);
});

test('shutdown interrupts parent and child work instead of cancelling the child so restart resumes once',async t=>{
 const {dir,engine}=await fixture(t);let entered!:()=>void,release!:()=>void,childRuns=0,committed:string|undefined;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 engine.register({...base,kind:'fixture-parent',pool:'fixture-parent',execute:async(_step,signal)=>engine.runStep({id:'generated-child',operationId:'generated-parent',kind:'fixture-child',pool:'fixture-child',input:{},signal,validate:()=>true,
   execute:async childSignal=>{if(++childRuns===1){entered();await new Promise<void>((_,reject)=>childSignal.addEventListener('abort',()=>reject(childSignal.reason),{once:true}));}return 'generated child';},commit:value=>{committed=String(value);},read:()=>committed,project:()=>{}}),commit:()=>{}});
 const parent=engine.enqueue('generated-parent','fixture-parent',{}),running=engine.drain([parent]);await started;
 await engine.close();release();await running;
 assert.equal(engine.get('generated-child')!.state,'waiting','shutdown interrupts child instead of cancelling it');
 assert.equal(engine.get(parent)!.state,'waiting');
 const reopened=new Store(dir),next=new ExecutionEngine(reopened);
 t.after(async()=>{await next.close();reopened.close();});
 next.register({...base,kind:'fixture-parent',pool:'fixture-parent',execute:async(_step,signal)=>next.runStep({id:'generated-child',operationId:'generated-parent',kind:'fixture-child',pool:'fixture-child',input:{},signal,validate:()=>true,
   execute:async()=>{childRuns++;return 'generated child';},commit:value=>{committed=String(value);},read:()=>committed,project:()=>{}}),commit:()=>{}});
 await next.drain([parent,'generated-child']);
 assert.equal(next.get('generated-child')!.state,'succeeded');assert.equal(next.get(parent)!.state,'succeeded');assert.equal(committed,'generated child');assert.equal(childRuns,2);
});

test('handler disposal interrupts local work and preserves queued, blocked and terminal tasks',async t=>{
 const {engine}=await fixture(t);let entered!:()=>void,release!:()=>void,signal!:AbortSignal,commits=0;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 const unregister=engine.register({...base,execute:async(_step,current)=>{signal=current;entered();await held;},commit:()=>{commits++;}});
 const running=engine.enqueue('running','fixture',{}),queued=engine.enqueue('queued','fixture',{}),blocked=engine.enqueue('blocked','fixture',{}, {initial:{state:'blocked',attempts:0,availableAt:0,error:'model_missing'}}),cancelled=engine.enqueue('cancelled','fixture',{});
 engine.cancel(cancelled);const run=engine.tick();await started;await unregister();await run;
 assert.equal(signal.aborted,true);assert.equal(engine.closed,false);
 assert.equal(engine.get(running)!.state,'waiting');assert.equal(engine.get(running)!.error,'interrupted');
 assert.equal(engine.get(queued)!.state,'waiting');assert.equal(engine.get(queued)!.attempts,0);
 assert.equal(engine.get(blocked)!.state,'blocked');assert.equal(engine.get(blocked)!.error,'model_missing');
 assert.equal(engine.get(cancelled)!.state,'cancelled');release();await new Promise(resolve=>setImmediate(resolve));assert.equal(commits,0);
 engine.register({...base});await engine.drain([running,queued]);assert.equal(engine.get(running)!.state,'succeeded');assert.equal(engine.get(queued)!.state,'succeeded');
});




test('nested stop effects follow the outer commit once, discard rollback wakes and finish cleanup after one effect fails',async t=>{
 const {engine,store}=await fixture(t);let entered!:()=>void,release!:()=>void,signal!:AbortSignal,commits=0,wakes=0;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 t.after(()=>release());
 engine.register({...base,execute:async(_step,current)=>{signal=current;entered();await held;return null;},commit:()=>{commits++;}});
 const id=engine.enqueue('generated-stop-effects','fixture',{}),running=engine.drain([id]);await started;
 const db=store.db,before=engine.get(id);
 db.exec('BEGIN IMMEDIATE');
 assert.throws(()=>engine.deferLocalEffects(()=>{
  engine.localEffect(()=>wakes++);
  const inner=engine.deferLocalEffects(()=>engine.cancel(id));inner();
  assert.equal(signal.aborted,false);throw Error('Generated transaction tail failure');
 }),/Generated transaction tail failure/);
 db.exec('ROLLBACK');
 await new Promise<void>(resolve=>queueMicrotask(resolve));
 assert.equal(signal.aborted,false);assert.equal(wakes,0);assert.deepEqual(engine.get(id),before);
 // A caught nested error must discard its notifications even when its parent
 // later succeeds. Here the nested participant has no durable write to undo.
 db.exec('BEGIN IMMEDIATE');
 const afterCommit=engine.deferLocalEffects(()=>{
  assert.throws(()=>engine.deferLocalEffects(()=>{engine.localEffect(()=>wakes+=100);throw Error('Generated rejected participant');}),/Generated rejected participant/);
  engine.localEffect(()=>{throw Error('Generated local failure');});
  const inner=engine.deferLocalEffects(()=>{engine.cancel(id);engine.localEffect(()=>{assert.equal(db.isTransaction,false);wakes++;});});
  inner();assert.equal(signal.aborted,false);
 });
 assert.equal(engine.get(id)!.state,'cancelled');assert.equal(wakes,0);db.exec('COMMIT');
 assert.throws(afterCommit,error=>error instanceof AggregateError&&error.errors.length===1);
 assert.equal(signal.aborted,true);assert.equal(wakes,1,'one failing cleanup cannot skip later cleanup');
 afterCommit();assert.equal(wakes,1,'the returned cleanup is consumed once');
 release();await running;assert.equal(commits,0);assert.equal(engine.get(id)!.state,'cancelled');
});

test('in-memory resource locks serialize cross-pool steps and legacy execution_resources is dropped on reopen',async t=>{
 const {dir,store,engine}=await fixture(t);
 // Simulate an older epoch-7 DB that still has execution_resources + index.
 store.db.exec('CREATE TABLE IF NOT EXISTS execution_resources(step_id TEXT NOT NULL,resource_key TEXT NOT NULL,PRIMARY KEY(step_id,resource_key)); CREATE INDEX IF NOT EXISTS execution_resource_owners ON execution_resources(resource_key,step_id);');
 await engine.close();
 const reopened=new ExecutionEngine(store);t.after(()=>reopened.close());
 assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('execution_resources','execution_resource_owners')").get(),undefined,'legacy execution_resources table and index are dropped on open');
 let releaseA!:()=>void,enterA!:()=>void;const heldA=new Promise<void>(r=>releaseA=r),enteredA=new Promise<void>(r=>enterA=r);
 const started:string[]=[];
 reopened.register({kind:'pool.a',pool:'pool-a',concurrency:()=>2,validate:()=>true,resourceKeys:()=>['shared-key'],execute:async()=>{started.push('a');enterA();await heldA;return null;},commit:()=>{}});
 reopened.register({kind:'pool.b',pool:'pool-b',concurrency:()=>2,validate:()=>true,resourceKeys:()=>['shared-key'],execute:async()=>{started.push('b');return null;},commit:()=>{}});
 const a=reopened.enqueue('op-a','pool.a',{}),b=reopened.enqueue('op-b','pool.b',{});
 const runA=reopened.drain([a]);await enteredA;
 await reopened.tick();
 assert.deepEqual(started,['a'],'second pool cannot claim shared resource while first pool holds it');
 releaseA();await runA;await reopened.drain([b]);
 assert.deepEqual(started,['a','b']);assert.equal(reopened.get(b)!.state,'succeeded');

 // Cross-engine exclusion on the same vault + throwing resourceKeys on stale step never crashes tick().
 const second=new ExecutionEngine(store);t.after(()=>second.close());
 let releaseCross!:()=>void,enterCross!:()=>void;const heldCross=new Promise<void>(r=>releaseCross=r),enteredCross=new Promise<void>(r=>enterCross=r);
 const crossStarted:string[]=[];
 reopened.register({kind:'cross.a',pool:'cross-a',concurrency:()=>2,validate:()=>true,resourceKeys:()=>['vault-shared'],execute:async()=>{crossStarted.push('engine1');enterCross();await heldCross;return null;},commit:()=>{}});
 second.register({kind:'cross.b',pool:'cross-b',concurrency:()=>2,validate:()=>true,resourceKeys:()=>['vault-shared'],execute:async()=>{crossStarted.push('engine2');return null;},commit:()=>{}});
 let staleRecipeRemoved=false;
 reopened.register({kind:'stale.resource',pool:'stale-pool',concurrency:()=>1,validate:()=>!staleRecipeRemoved,resourceKeys:()=>{if(staleRecipeRemoved)throw new Error('Removed recipe plugin');return ['unrelated'];},execute:async()=>null,commit:()=>{}});
 const c1=reopened.enqueue('op-c1','cross.a',{}),c2=second.enqueue('op-c2','cross.b',{}),staleId=reopened.enqueue('op-stale','stale.resource',{});
 const runC1=reopened.drain([c1]);await enteredCross;
 staleRecipeRemoved=true;
 await second.tick();
 assert.deepEqual(crossStarted,['engine1'],'a second ExecutionEngine on the same vault respects held resource exclusion');
 await reopened.drain([staleId]);
 assert.equal(reopened.get(staleId)!.state,'superseded','throwing resourceKeys on a stale candidate retires it cleanly instead of aborting tick()');
 releaseCross();await runC1;await second.drain([c2]);
 assert.deepEqual(crossStarted,['engine1','engine2']);assert.equal(second.get(c2)!.state,'succeeded');
 void dir;
});

test('dependency blocking propagates transitively via jobs_waiting_deps partial index and handles cycles without scanning failed jobs',async t=>{
 const {store,engine}=await fixture(t);
 const plan=(store.db.prepare("EXPLAIN QUERY PLAN SELECT id,depends_on FROM jobs WHERE state='waiting' AND depends_on!='[]'").all() as Array<{detail:string}>).map(r=>r.detail);
 assert.ok(plan.some(d=>d.includes('jobs_waiting_deps')),plan.join('; '));

 const ran:string[]=[];
 engine.register({kind:'dep.step',pool:'dep-pool',concurrency:()=>1,validate:()=>true,execute:async step=>{ran.push(step.id);return null;},commit:()=>{}});

 const failedParent=engine.enqueue('op-fail','dep.step',{},{id:'dep-failed-parent'});
 store.db.prepare("UPDATE jobs SET state='failed',error='boom' WHERE id=?").run(failedParent);
 const mid=engine.enqueue('op-fail','dep.step',{},{id:'dep-mid',dependencies:[failedParent]});
 const leaf=engine.enqueue('op-fail','dep.step',{},{id:'dep-leaf',dependencies:[mid]});
 const cycA=engine.enqueue('op-cyc','dep.step',{},{id:'dep-cyc-a',dependencies:['dep-cyc-b']});
 const cycB=engine.enqueue('op-cyc','dep.step',{},{id:'dep-cyc-b',dependencies:[cycA]});
 const okStep=engine.enqueue('op-ok','dep.step',{},{id:'dep-ok'});

 await engine.drain([okStep]);
 assert.equal(engine.get(mid)!.state,'blocked');
 assert.equal(engine.get(mid)!.error,'dependency_failed');
 assert.equal(engine.get(leaf)!.state,'blocked');
 assert.equal(engine.get(leaf)!.error,'dependency_failed');
 assert.equal(engine.get(cycA)!.state,'waiting','isolated waiting cycle without failed parent stays waiting');
 assert.equal(engine.get(cycB)!.state,'waiting');
 assert.equal(engine.get(okStep)!.state,'succeeded');
 assert.deepEqual(ran,[okStep]);

 store.db.prepare("UPDATE jobs SET depends_on=? WHERE id=?").run(JSON.stringify([cycB,failedParent]),cycA);
 await engine.tick();
 assert.equal(engine.get(cycA)!.state,'blocked');
 assert.equal(engine.get(cycB)!.state,'blocked');
});

test('older deferred waiting steps never starve fresh ready work and rotate fairly across admission waits',async t=>{
 const {store,engine,advance}=await fixture(t);
 const deferredIds:string[]=[];
 const executed:string[]=[];
 const admitChecks:string[]=[];
 let releaseDeferred=false;
 engine.register({
  ...base,
  kind:'prep.parent',
  pool:'prep.parent',
  concurrency:()=>2,
  admit:step=>{
   admitChecks.push(step.id);
   if(deferredIds.includes(step.id)&&!releaseDeferred){
    return new ExecutionFailure('waiting','semantic_processing_pending',60000);
   }
  },
  execute:async step=>{executed.push(step.id);return null;},
 });
 // Seed 20 older steps that defer on admission with a 60s wait.
 for(let i=0;i<20;i++){
  const id=engine.enqueue(`old-op-${i}`,'prep.parent',{i},{id:`old-${i}`});
  deferredIds.push(id);
 }
 // Defer every old step once so each gets available_at = now + 60000.
 for(let turn=0;turn<25&&deferredIds.some(id=>engine.get(id)!.availableAt===0);turn++){
  await engine.tick();
 }
 assert.ok(deferredIds.every(id=>engine.get(id)!.state==='waiting'&&engine.get(id)!.availableAt>0&&engine.get(id)!.error==='semantic_processing_pending'));
 // Advance clock past their 60s wait so all 20 older deferred rows are due again,
 // then enqueue 4 newer fresh (available_at=0) steps.
 advance(65000);
 const freshIds:string[]=[];
 for(let i=0;i<4;i++){
  freshIds.push(engine.enqueue(`fresh-op-${i}`,'prep.parent',{fresh:i},{id:`fresh-${i}`}));
 }
 await engine.drain(freshIds);
 assert.deepEqual(executed.slice(0,4).sort(),[...freshIds].sort(),'fresh ready steps must run ahead of older due deferred steps');
 assert.ok(freshIds.every(id=>engine.get(id)!.state==='succeeded'));

 // Once released, wakeWaitingStep resumes a future-deferred step immediately without resetting attempts.
 const target=deferredIds[0]!;
 store.db.prepare("UPDATE jobs SET available_at=? WHERE id=?").run(Date.now()+600000,target);
 releaseDeferred=true;
 engine.wakeWaitingStep(target,['semantic_processing_pending']);
 assert.equal(engine.get(target)!.availableAt,0,'wakeWaitingStep resets available_at immediately for matching error');
 await engine.drain([target]);
 assert.equal(engine.get(target)!.state,'succeeded');
 assert.equal(engine.get(target)!.attempts,1);
 assert.equal(new Set(admitChecks.slice(0,20)).size,20,'initial admission pass visits every deferred operation fairly');
});
