import {checkOldEpochRefusal} from './helpers/pg-catalog.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionHandler} from '../src/execution-engine.js';
import {EXECUTION_POLICIES} from '../src/execution-policy.js';
import {Operations} from '../src/operations.js';
import {assertQueryAuthority,withQueryAuthority} from '../src/query-authority.js';
async function fixture(t:any,options:Parameters<typeof Store.open>[1]={}){
 const dir=mkdtempSync(join(tmpdir(),'mote-execution-engine-')),store=await openTestStore(dir,options);let now=Date.now();
 const engine=new ExecutionEngine(store,()=>now);t.after(async()=>{await engine.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 return {dir,store,engine,advance:(ms:number)=>{now+=ms;}};
}
const base:ExecutionHandler={kind:'fixture',pool:'fixture',policy:EXECUTION_POLICIES.localProcessing,concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:()=>{}};

test('a cancelled query waking the queue cannot lend its guard to the next durable job',async t=>{
 const {engine}=await fixture(t),checked:string[]=[];
 engine.register({...base,execute:async step=>withQueryAuthority(async()=>{
  checked.push(step.id);
  if(step.id==='revoked')throw new ExecutionFailure('stale','input_changed');
 },()=>assertQueryAuthority())});
 const ids=['replacement','revoked'];
 for(const id of ids)await engine.enqueue(id,base.kind,{},{id});
 const cancel=async()=>{throw new Error('unrelated cancelled message');};
 await withQueryAuthority(cancel,async()=>{
  await engine.drain(ids);
  await assert.rejects(assertQueryAuthority(),/unrelated cancelled message/);
 });
 assert.deepEqual(checked,ids);
 assert.equal((await engine.get(ids[0]!))?.state,'succeeded');
 assert.equal((await engine.get(ids[1]!))?.state,'superseded');
});

test('owner selection and failed receipts retain precedence over successful continuations and ordinary work',async t=>{
 const {engine}=await fixture(t),order:string[]=[];
 engine.register({...base,readyToSettle:()=>[{id:'published',childState:'succeeded'},{id:'rejected',childState:'failed'}],
  execute:async step=>{order.push(step.id);}});
 const ids=['ordinary','published','rejected','selected'];
 for(const id of ids)await engine.enqueue(id,base.kind,{},{id});
 engine.preferOperationOnce(base.pool,'selected');
 await engine.drain(ids);
 assert.deepEqual(order,['selected','rejected','published','ordinary']);
});

test('a coordinator can yield a queued child while its pool is full and the scheduler is yielding between pools',async t=>{
 const {engine}=await fixture(t);
 let enter!:()=>void,release!:()=>void;
 const entered=new Promise<void>(done=>{enter=done;}),held=new Promise<void>(done=>{release=done;});
 engine.register({...base,execute:async step=>{if(step.id==='holder'){enter();await held;}}});
 const holder=await engine.enqueue('holder',base.kind,{},{id:'holder'}),holding=engine.drain([holder]);await entered;
 const queued=await engine.enqueue('queued',base.kind,{});
 // A long admission turn can yield between every pool. Simulate the elapsed
 // budgets without delaying the test or depending on the speed of this host.
 let elapsed=0,yielded=false;const clock=t.mock.method(performance,'now',()=>elapsed+=60);
 const draining=engine.drain([queued]).then(()=>{yielded=true;});
 try{
  await t.waitFor(()=>assert.ok(yielded),{timeout:2000,interval:5});
  assert.ok(yielded,'another running operation owns the only slot');assert.equal((await engine.get(queued))?.attempts,0);
 }finally{clock.mock.restore();release();await Promise.all([holding,draining]);}
 await engine.drain([queued]);assert.equal((await engine.get(queued))?.state,'succeeded');
});

test('cancellation facts project an unexecuted obligation once without acquiring model authority',async t=>{
 const {engine,store}=await fixture(t,{}),operations=new Operations(store);let captures=0,executions=0;
 engine.bindModelAuthority({captureStep:()=>{captures++;},assertStep:()=>{},commitStep:async (_step,task)=>await task(),runStep:(_step,task,signal)=>task(signal)});
 const input={id:'generated-withdrawn-unit',operationId:'generated-parent',kind:'delegation.unit.generated',pool:'delegated-agents',input:{unitId:'generated-withdrawn-unit'}};
 const cancelled=await engine.recordCancellation(input);assert.equal(cancelled.state,'cancelled');assert.equal(cancelled.attempts,0);assert.equal(captures,0);
 assert.deepEqual(await engine.recordCancellation(input),cancelled);await engine.tick();assert.equal(captures,0);
 const progress=await operations.detail(input.operationId);assert.equal(progress.operation.state,'cancelled');assert.equal(progress.operation.total,1);assert.equal(progress.operation.counts.cancelled,1);assert.equal(progress.steps[0].current,true);assert.equal(progress.steps[0].optional,undefined);
 await assert.rejects(async ()=>await engine.recordCancellation({...input,input:{unitId:'another-unit'}}),/Execution identity conflict/);
 engine.register({...base,execute:async()=>{executions++;return null;}});const succeeded=await engine.enqueue('generated-completed','fixture',{});await engine.drain([succeeded]);const completed=(await engine.get(succeeded))!;
 await assert.rejects(async ()=>await engine.recordCancellation(completed),/Execution identity conflict/);assert.deepEqual(await engine.get(succeeded),completed);assert.equal(completed.state,'succeeded');assert.equal(completed.attempts,1);assert.equal(captures,1);assert.equal(executions,1);
});

test('cancellation facts propagate projection write errors and roll back their execution record',async t=>{
 const {engine,store}=await fixture(t,{}),input={id:'generated-cancellation-write',operationId:'generated-parent',kind:'delegation.unit.generated',pool:'delegated-agents',input:{unitId:'generated-cancellation-write'}};
 await store.db.exec("CREATE FUNCTION generated_cancellation_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'generated cancellation projection failure'; END $$; CREATE TRIGGER generated_cancellation_write BEFORE UPDATE OF slot ON jobs FOR EACH ROW EXECUTE FUNCTION generated_cancellation_write();");
 await assert.rejects(async ()=>await engine.recordCancellation(input),/generated cancellation projection failure/);assert.equal(store.db.inTransaction,false);assert.equal(await engine.get(input.id),undefined);assert.equal((await store.db.get('SELECT count(*) n FROM jobs WHERE operation_id=$1', [input.operationId]))!.n,0);
 await store.db.exec('DROP TRIGGER generated_cancellation_write ON jobs; DROP FUNCTION generated_cancellation_write()');await engine.recordCancellation(input);assert.equal((await new Operations(store).detail(input.operationId)).operation.state,'cancelled');
});

test('a storage-full claim write keeps its cause, blocks admission and resumes the same queued input',async t=>{
 const {store,engine}=await fixture(t),input={body:'Generated queued execution input'};let calls=0;
 engine.register({...base,execute:async step=>{calls++;assert.deepEqual(step.input,input);return null;}});const id=await engine.enqueue('generated-claim-full','fixture',input);
 // A failed claim must roll back the entire fenced write, even though
 // PostgreSQL aborts its transaction on SQLSTATE 53100 (disk_full).
 await store.db.exec(`CREATE FUNCTION generated_claim_full() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN RAISE EXCEPTION 'Generated claim full' USING ERRCODE='53100'; END $$;
   CREATE TRIGGER generated_claim_full BEFORE UPDATE OF state ON jobs FOR EACH ROW
   WHEN (NEW.state='running') EXECUTE FUNCTION generated_claim_full()`);
 await engine.drain([id]);const blocked=(await engine.get(id))!;assert.equal(blocked.state,'blocked');assert.equal(blocked.error,'storage_full');assert.equal(blocked.attempts,0);assert.deepEqual(blocked.input,input);assert.equal(calls,0);
 await store.db.exec('DROP TRIGGER generated_claim_full ON jobs;DROP FUNCTION generated_claim_full()');await engine.retry(id,true);await engine.drain([id]);assert.equal((await engine.get(id))!.state,'succeeded');assert.equal(calls,1);
});

test('complete validated inputs remain durable and idempotent beyond the former metadata cap',async t=>{
 const {engine,store}=await fixture(t),input={members:Array.from({length:180},(_,n)=>({id:n,text:'Generated complete evidence 🌱 '.repeat(12)+' exact-tail-'+n}))};
 assert.ok(JSON.stringify(input).length>32768);let calls=0,received:unknown;
 engine.register({...base,execute:async step=>{calls++;assert.deepEqual(step.input,input);return step.input;},commit:(_step,value)=>{received=value;}});
 const id=await engine.enqueue('generated-full-input','fixture',input);assert.equal(await engine.enqueue('generated-full-input','fixture',input),id);
 assert.deepEqual((await store.db.get('SELECT input FROM jobs WHERE id=$1',[id]))!.input,input);
 await engine.drain([id]);assert.equal(calls,1);assert.deepEqual(received,input);assert.equal((await engine.get(id))!.state,'succeeded');
});

test('completion-driven admissions yield a turn while preserving all queued work',async t=>{
 const {engine}=await fixture(t);let committed=0;
 const turn=Promise.withResolvers<number>();
 engine.register({...base,commit:()=>{if(++committed===1)setImmediate(()=>turn.resolve(committed));}});
 const ids=await Promise.all(Array.from({length:80},(_,n)=>engine.enqueue('generated-yield','fixture',{n})));
 await engine.tick();
 const beforeTurn=await turn.promise;
 assert.ok(beforeTurn>0&&beforeTurn<ids.length,'unrelated event-loop work runs before the completion backlog drains');
 await engine.drain(ids);assert.equal(committed,ids.length);assert.ok((await Promise.all(ids.map(async id=>(await engine.get(id))!.state==='succeeded'))).every(Boolean));
});

test('retiring stale queued inputs yields to the event loop without executing or losing work',async t=>{
 const {engine}=await fixture(t);let current=true,retired=0,executed=0,committed=0;
 const turn=Promise.withResolvers<number>();
 engine.register({...base,validate:()=>current,resourceKeys:()=>['generated-shared-resource'],
  execute:async()=>{executed++;},commit:()=>{committed++;},project:step=>{if(step.state==='superseded'&&++retired===1)setImmediate(()=>turn.resolve(retired));}});
 const ids=await Promise.all(Array.from({length:80},(_,n)=>engine.enqueue('generated-stale','fixture',{n})));
 current=false;
 await engine.tick();
 const retiredBeforeTurn=await turn.promise;
 assert.ok(retiredBeforeTurn>0&&retiredBeforeTurn<ids.length,'unrelated event-loop work runs before the stale backlog retires');
 await engine.drain(ids);
 assert.equal(retired,ids.length);assert.equal(executed,0);assert.equal(committed,0);
 for(const id of ids){const step=(await engine.get(id))!;assert.equal(step.state,'superseded');assert.equal(step.error,'input_changed');assert.equal(step.attempts,0);}
});

test('one engine fills slots, fairly interleaves operations and keeps one step per immutable input',async t=>{
 const {engine}=await fixture(t),started:string[]=[],committed:string[]=[];let release!:()=>void,enter!:()=>void;
 const held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>enter=r);
 engine.register({...base,execute:async step=>{started.push(step.operationId);if(started.length===1){enter();await held;}return step.id;},commit:(step,value)=>{assert.equal(value,step.id);committed.push(step.id);}});
 const ids:string[]=[];for(let i=0;i<400;i++)ids.push(await engine.enqueue(i<200?'bulk':'interactive','fixture',{n:i}));
 assert.equal(await engine.enqueue('bulk','fixture',{n:0}),ids[0]);const run=engine.drain(ids);await entered;
 assert.equal((await engine.get(ids[0]))!.state,'running');release();await run;
 assert.equal(committed.length,400);assert.equal(new Set(committed).size,400);
 assert.deepEqual(started.slice(0,6),['bulk','interactive','bulk','interactive','bulk','interactive']);
 let count=0,cursor:number|undefined;do{const page=await engine.list({limit:37,cursor});count+=page.items.length;cursor=page.nextCursor??undefined;}while(cursor);assert.equal(count,400);
});

test('operation step lookup stays bounded as unrelated history grows and preserves linked generations and paging',async t=>{
 const {engine,store}=await fixture(t);engine.register(base);engine.register({...base,kind:'other-kind'});
 const selected='file:selected';
 const older=await engine.enqueue(selected,'fixture',{generation:1},{generation:{slot:'pipeline',version:'1'}});
 const newer=await engine.enqueue(selected,'fixture',{generation:2},{generation:{slot:'pipeline',version:'2'}});
 const shared=await engine.enqueue('child:shared','fixture',{shared:true});await engine.enqueue(selected,'fixture',{shared:true},{id:shared});
 const blocked=await engine.enqueue(selected,'other-kind',{blocked:true},{initial:{state:'blocked',attempts:0,availableAt:0,error:'generated_wait'}});
 for(let i=0;i<100;i++)await engine.enqueue('file:unrelated-'+i,'fixture',{i});
 await store.db.exec(`INSERT INTO jobs(id,operation_id,kind,state)
    SELECT 'old:'||i,'unrelated:'||i,'fixture','succeeded' FROM generate_series(1,5000) i;
    ANALYZE jobs`);
 const spy=t.mock.method(store.db,'all');
 const first=await engine.list({operationId:selected,kind:'fixture',limit:2});spy.mock.restore();
 assert.deepEqual(first.items.map(step=>step.id),[shared,newer]);assert.ok(first.nextCursor);
 const second=await engine.list({operationId:selected,kind:'fixture',limit:2,cursor:first.nextCursor!});assert.deepEqual(second.items.map(step=>step.id),[older]);assert.equal(second.nextCursor,null);
 assert.deepEqual((await engine.list({operationId:selected,state:'blocked'})).items.map(step=>step.id),[blocked]);
 assert.deepEqual((await engine.list({operationId:'child:shared'})).items.map(step=>step.id),[shared]);
 assert.deepEqual((await engine.list({operationId:'file:missing'})).items,[]);
 const statement=spy.mock.calls.find(c=>c.arguments[0].includes('ORDER BY queue_seq'));
 assert.ok(statement,'the operation lookup must be inspectable');
 const [sql,bindings]=statement.arguments;
 const plan=(await store.db.all('EXPLAIN '+sql,bindings)).map(row=>String(row['QUERY PLAN'])).join('\n');
 assert.doesNotMatch(plan,/Seq Scan on jobs/);
 assert.match(plan,/Index (Only )?Scan .*jobs_/);

});

test('cancel, stale inputs and failed commit transactions cannot save late results',async t=>{
 const {engine,store}=await fixture(t);await store.db.exec('CREATE TABLE fixture_outputs(id TEXT PRIMARY KEY)');
 let release!:()=>void,enter!:()=>void,current=true;const held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>enter=r);
 engine.register({...base,validate:()=>current,execute:async()=>{enter();await held;return null;},commit:async step=>{await store.db.run('INSERT INTO fixture_outputs VALUES($1)', [step.id]);}});
 const id=await engine.enqueue('cancelled','fixture',{}),run=engine.drain([id]);await entered;await engine.cancel(id);await run;release();await new Promise(r=>setImmediate(r));
 assert.equal((await engine.get(id))!.state,'cancelled');assert.equal((await store.db.get('SELECT count(*) n FROM fixture_outputs'))!.n,0);
 current=false;const stale=await engine.enqueue('stale','fixture',{});await engine.drain([stale]);assert.equal((await engine.get(stale))!.state,'superseded');
 engine.register({...base,kind:'rollback',commit:async step=>{await store.db.run('INSERT INTO fixture_outputs VALUES($1)', [step.id]);throw new ExecutionFailure('permanent','bad_commit');}});
 const rollback=await engine.enqueue('rollback','rollback',{});await engine.drain([rollback]);assert.equal((await engine.get(rollback))!.state,'failed');assert.equal((await store.db.get('SELECT count(*) n FROM fixture_outputs'))!.n,0);
});

test('admission waits do not spend attempts; retry is bounded and persisted',async t=>{
 const {engine,advance}=await fixture(t);let blocked=true,calls=0;
 engine.register({...base,admit:()=>blocked?new ExecutionFailure('blocked','provider_not_configured'):undefined,execute:async()=>{calls++;throw new ExecutionFailure('transient','provider_unavailable',5000);}});
 const id=await engine.enqueue('retry','fixture',{});await engine.drain([id]);assert.equal((await engine.get(id))!.state,'blocked');assert.equal((await engine.get(id))!.attempts,0);assert.equal(calls,0);
 blocked=false;await engine.retry(id);await engine.drain([id]);assert.equal(calls,1);assert.equal((await engine.get(id))!.state,'waiting');
 await engine.drain([id]);assert.equal(calls,1);
 for(let i=0;i<2;i++){advance(5001);await engine.drain([id]);}assert.equal(calls,3);assert.equal((await engine.get(id))!.state,'failed');
 advance(100000);await engine.drain([id]);assert.equal(calls,3);
});

test('FTS deletion receipts cannot break failure, retry, cancellation or commit fences',async t=>{
 const {engine,store}=await fixture(t),db=store.db;
 // FTS5 changed the connection's row count during maintenance. Exercise
 // real indexed deletes and require the PG command tag for each statement.
 await db.exec(`CREATE TABLE fixture_fts(id int PRIMARY KEY,body text);
   CREATE INDEX generated_search ON fixture_fts USING gin (body gin_trgm_ops);
   INSERT INTO fixture_fts SELECT i,'Generated execution index '||i FROM generate_series(1,3000)i`);
 const erase=async(id:number)=>assert.equal((await db.run('DELETE FROM fixture_fts WHERE id=$1',[id])).changes,1);
 let entered!:()=>void;const started=new Promise<void>(resolve=>entered=resolve);
 engine.register({...base,execute:async step=>{if(step.input.hold){entered();await new Promise(()=>{});}return null;},
  commit:async ()=>{await erase(3);}});
 const failed=await engine.enqueue('fts-failed','fixture',{});
 const cancelled=await engine.enqueue('fts-cancelled','fixture',{hold:true});
 await erase(1);await erase(2);
 await engine.fail(failed,'import_failed');assert.equal((await engine.get(failed))?.state,'failed');
 await engine.retry(failed);await engine.drain([failed]);assert.equal((await engine.get(failed))?.state,'succeeded');
 await started;await engine.cancel(cancelled);await engine.drain([cancelled]);assert.equal((await engine.get(cancelled))?.state,'cancelled');
 assert.equal(db.inTransaction,false);
 assert.equal((await db.get('SELECT count(*) n FROM fixture_fts'))!.n,2997);
});

test('startup recovery immediately reclaims orphaned running steps without a 30s lease wait',async t=>{
 const {dir,store,engine}=await fixture(t);let calls=0;
 engine.register({...base,execute:async()=>{calls++;return null;}});
 const a=await engine.enqueue('a','fixture',{});
 // Simulate a crashed previous process leaving a running step in PostgreSQL.
 await store.db.run("UPDATE jobs SET state='running',attempts=1,fence='crashed-process-fence' WHERE id=$1", [a]);
 const other=await openTestStore(dir),restarted=new ExecutionEngine(other);
 t.after(async()=>{await restarted.close();await other.close();});
 restarted.register({...base,execute:async()=>{calls++;return null;}});
 await restarted.drain([a]);
 assert.equal(calls,1);assert.equal((await restarted.get(a))!.state,'succeeded');assert.equal((await restarted.get(a))!.attempts,1);
});

test('resource claims serialize shared evidence without blocking independent work',async t=>{
 const {engine}=await fixture(t);let release!:()=>void,enter!:()=>void;
 const held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>enter=r),calls:string[]=[];
 const handler={...base,concurrency:()=>3,resourceKeys:(step:any)=>[step.input.evidence]};
 engine.register({...handler,execute:async step=>{calls.push(step.operationId);if(step.operationId==='held'){enter();await held;}return null;}});
 const a=await engine.enqueue('held','fixture',{evidence:'shared'}),run=engine.drain([a]);await entered;
 const b=await engine.enqueue('same','fixture',{evidence:'shared'}),c=await engine.enqueue('independent','fixture',{evidence:'other'});
 await engine.drain([c]);assert.deepEqual(calls,['held','independent']);assert.equal((await engine.get(b))!.attempts,0);
 release();await run;await engine.drain([b]);assert.equal((await engine.get(b))!.state,'succeeded');assert.equal(calls.filter(id=>id==='same').length,1);
});

test('long-running single-process steps never expire a spurious lease and commit on attempt one',async t=>{
 const {engine,advance,store}=await fixture(t);let calls=0,committed=0;
 t.mock.timers.enable({apis:['setInterval']});
 engine.register({...base,
  execute:async(step,_signal,grant)=>{
   calls++;
   // The native grant has a 30s lease. Cross four complete lease periods
   // with the real renewal callback, observing each committed heartbeat.
   const lease=async()=>Number((await store.db.get('SELECT lease_until FROM jobs WHERE id=$1',[step.id]))!.lease_until);
   const start=await lease();
   for(let i=1;i<=12;i++){
    advance(10000);t.mock.timers.tick(10000);
    await t.waitFor(async()=>assert.equal(await lease(),start+i*10000));
   }
   await grant.assert();return 'done';
  },
  commit:()=>{committed++;}});
 const id=await engine.enqueue('generated-long-running','fixture',{});
 await engine.drain([id]);
 assert.equal(calls,1);assert.equal(committed,1);
 assert.equal((await engine.get(id))!.state,'succeeded');assert.equal((await engine.get(id))!.attempts,1);
});

test('shutdown interrupts parent and child work instead of cancelling the child so restart resumes once',async t=>{
 const {dir,engine}=await fixture(t);let entered!:()=>void,release!:()=>void,childRuns=0,committed:string|undefined;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 engine.register({...base,kind:'fixture-parent',pool:'fixture-parent',execute:async(_step,signal)=>engine.runStep({id:'generated-child',operationId:'generated-parent',kind:'fixture-child',pool:'fixture-child',input:{},signal,validate:()=>true,
   execute:async childSignal=>{if(++childRuns===1){entered();await new Promise<void>((_,reject)=>childSignal.addEventListener('abort',()=>reject(childSignal.reason),{once:true}));}return 'generated child';},commit:value=>{committed=String(value);},read:()=>committed,project:()=>{}}),commit:()=>{}});
 const parent=await engine.enqueue('generated-parent','fixture-parent',{}),running=engine.drain([parent]);await started;
 await engine.close();release();await running;
 assert.equal((await engine.get('generated-child'))!.state,'waiting','shutdown interrupts child instead of cancelling it');
 assert.equal((await engine.get(parent))!.state,'waiting');
 const reopened=await openTestStore(dir),next=new ExecutionEngine(reopened);
 t.after(async()=>{await next.close();await reopened.close();});
 next.register({...base,kind:'fixture-parent',pool:'fixture-parent',execute:async(_step,signal)=>next.runStep({id:'generated-child',operationId:'generated-parent',kind:'fixture-child',pool:'fixture-child',input:{},signal,validate:()=>true,
   execute:async()=>{childRuns++;return 'generated child';},commit:value=>{committed=String(value);},read:()=>committed,project:()=>{}}),commit:()=>{}});
 await next.drain([parent,'generated-child']);
 assert.equal((await next.get('generated-child'))!.state,'succeeded');assert.equal((await next.get(parent))!.state,'succeeded');assert.equal(committed,'generated child');assert.equal(childRuns,2);
});

test('handler disposal interrupts local work and preserves queued, blocked and terminal tasks',async t=>{
 const {engine}=await fixture(t);let entered!:()=>void,release!:()=>void,signal!:AbortSignal,commits=0;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 const unregister=engine.register({...base,execute:async(_step,current)=>{signal=current;entered();await held;},commit:()=>{commits++;}});
 const running=await engine.enqueue('running','fixture',{}),queued=await engine.enqueue('queued','fixture',{}),blocked=await engine.enqueue('blocked','fixture',{}, {initial:{state:'blocked',attempts:0,availableAt:0,error:'model_missing'}}),cancelled=await engine.enqueue('cancelled','fixture',{});
 await engine.cancel(cancelled);const run=engine.tick();await started;await unregister();await run;
 assert.equal(signal.aborted,true);assert.equal(engine.closed,false);
 assert.equal((await engine.get(running))!.state,'waiting');assert.equal((await engine.get(running))!.error,'interrupted');
 assert.equal((await engine.get(queued))!.state,'waiting');assert.equal((await engine.get(queued))!.attempts,0);
 assert.equal((await engine.get(blocked))!.state,'blocked');assert.equal((await engine.get(blocked))!.error,'model_missing');
 assert.equal((await engine.get(cancelled))!.state,'cancelled');release();await new Promise(resolve=>setImmediate(resolve));assert.equal(commits,0);
 engine.register({...base});await engine.drain([running,queued]);assert.equal((await engine.get(running))!.state,'succeeded');assert.equal((await engine.get(queued))!.state,'succeeded');
});




test('nested stop effects follow the outer commit once, discard rollback wakes and finish cleanup after one effect fails',async t=>{
 const {engine,store}=await fixture(t);let entered!:()=>void,release!:()=>void,signal!:AbortSignal,commits=0,wakes=0;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 t.after(()=>release());
 engine.register({...base,execute:async(_step,current)=>{signal=current;entered();await held;return null;},commit:()=>{commits++;}});
 const id=await engine.enqueue('generated-stop-effects','fixture',{}),running=engine.drain([id]);await started;
 const db=store.db,before=await engine.get(id);
 await assert.rejects(db.transaction(()=>engine.deferLocalEffects(async ()=>{
  engine.localEffect(()=>wakes++);
  const inner=await engine.deferLocalEffects(async ()=>await engine.cancel(id));inner();
  assert.equal(signal.aborted,false);throw Error('Generated transaction tail failure');
 })),/Generated transaction tail failure/);
 await new Promise<void>(resolve=>queueMicrotask(resolve));
 assert.equal(signal.aborted,false);assert.equal(wakes,0);assert.deepEqual(await engine.get(id),before);
 // A caught nested error must discard its notifications even when its parent
 // later succeeds. Here the nested participant has no durable write to undo.
 const afterCommit=await db.transaction(async()=>{
 const cleanup=await engine.deferLocalEffects(async ()=>{
  await assert.rejects(async ()=>await engine.deferLocalEffects(()=>{engine.localEffect(()=>wakes+=100);throw Error('Generated rejected participant');}),/Generated rejected participant/);
  engine.localEffect(()=>{throw Error('Generated local failure');});
  const inner=await engine.deferLocalEffects(async ()=>{await engine.cancel(id);engine.localEffect(()=>{assert.equal(db.inTransaction,false);wakes++;});});
  inner();assert.equal(signal.aborted,false);
 });
 assert.equal((await engine.get(id))!.state,'cancelled');assert.equal(wakes,0);return cleanup;
 });
 assert.throws(afterCommit,error=>error instanceof AggregateError&&error.errors.length===1);
 assert.equal(signal.aborted,true);assert.equal(wakes,1,'one failing cleanup cannot skip later cleanup');
 afterCommit();assert.equal(wakes,1,'the returned cleanup is consumed once');
 release();await running;assert.equal(commits,0);assert.equal((await engine.get(id))!.state,'cancelled');
});

test('in-memory resource locks serialize cross-pool steps and old resource tables are refused before reopening',async t=>{
 const {store,engine}=await fixture(t);
 // Simulate an older epoch-7 DB that still has execution_resources + index.
 await checkOldEpochRefusal(store.db,'CREATE TABLE IF NOT EXISTS execution_resources(step_id TEXT NOT NULL,resource_key TEXT NOT NULL,PRIMARY KEY(step_id,resource_key)); CREATE INDEX IF NOT EXISTS execution_resource_owners ON execution_resources(resource_key,step_id);');
 await engine.close();
 const reopened=new ExecutionEngine(store);t.after(()=>reopened.close());
 assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname IN ('execution_resources','execution_resource_owners')"),undefined,'legacy execution_resources table and index are dropped on open');
 let releaseA!:()=>void,enterA!:()=>void;const heldA=new Promise<void>(r=>releaseA=r),enteredA=new Promise<void>(r=>enterA=r);
 const started:string[]=[];
 reopened.register({kind:'pool.a',pool:'pool-a',concurrency:()=>2,validate:()=>true,resourceKeys:()=>['shared-key'],execute:async()=>{started.push('a');enterA();await heldA;return null;},commit:()=>{}});
 reopened.register({kind:'pool.b',pool:'pool-b',concurrency:()=>2,validate:()=>true,resourceKeys:()=>['shared-key'],execute:async()=>{started.push('b');return null;},commit:()=>{}});
 const a=await reopened.enqueue('op-a','pool.a',{}),b=await reopened.enqueue('op-b','pool.b',{});
 const runA=reopened.drain([a]);await enteredA;
 await reopened.tick();
 assert.deepEqual(started,['a'],'second pool cannot claim shared resource while first pool holds it');
 releaseA();await runA;await reopened.drain([b]);
 assert.deepEqual(started,['a','b']);assert.equal((await reopened.get(b))!.state,'succeeded');

 // Cross-engine exclusion on the same vault + throwing resourceKeys on stale step never crashes tick().
 const second=new ExecutionEngine(store);t.after(()=>second.close());
 let releaseCross!:()=>void,enterCross!:()=>void;const heldCross=new Promise<void>(r=>releaseCross=r),enteredCross=new Promise<void>(r=>enterCross=r);
 const crossStarted:string[]=[];
 reopened.register({kind:'cross.a',pool:'cross-a',concurrency:()=>2,validate:()=>true,resourceKeys:()=>['vault-shared'],execute:async()=>{crossStarted.push('engine1');enterCross();await heldCross;return null;},commit:()=>{}});
 second.register({kind:'cross.b',pool:'cross-b',concurrency:()=>2,validate:()=>true,resourceKeys:()=>['vault-shared'],execute:async()=>{crossStarted.push('engine2');return null;},commit:()=>{}});
 let staleRecipeRemoved=false;
 reopened.register({kind:'stale.resource',pool:'stale-pool',concurrency:()=>1,validate:()=>!staleRecipeRemoved,resourceKeys:()=>{if(staleRecipeRemoved)throw new Error('Removed recipe plugin');return ['unrelated'];},execute:async()=>null,commit:()=>{}});
 const c1=await reopened.enqueue('op-c1','cross.a',{}),c2=await second.enqueue('op-c2','cross.b',{}),staleId=await reopened.enqueue('op-stale','stale.resource',{});
 const runC1=reopened.drain([c1]);await enteredCross;
 staleRecipeRemoved=true;
 await second.tick();
 assert.deepEqual(crossStarted,['engine1'],'a second ExecutionEngine on the same vault respects held resource exclusion');
 await reopened.drain([staleId]);
 assert.equal((await reopened.get(staleId))!.state,'superseded','throwing resourceKeys on a stale candidate retires it cleanly instead of aborting tick()');
 releaseCross();await runC1;await second.drain([c2]);
 assert.deepEqual(crossStarted,['engine1','engine2']);assert.equal((await second.get(c2))!.state,'succeeded');
});

test('dependency blocking propagates transitively via jobs_waiting_deps partial index and handles cycles without scanning failed jobs',async t=>{
 const {store,engine}=await fixture(t);
 // Match blockedDependents' keyset query with a real failed-job backlog.
 await store.db.exec(`INSERT INTO jobs(id,operation_id,kind,state)
   SELECT 'failed:'||i,'generated','dep.step','failed' FROM generate_series(1,5000)i;
   INSERT INTO jobs(id,operation_id,kind,state)
   SELECT 'unrelated:'||i,'unrelated','other','waiting' FROM generate_series(1,5000)i;
   INSERT INTO jobs(id,operation_id,kind,state,depends_on)
   SELECT 'dependent:'||i,'unrelated','other','waiting','["pending-parent"]' FROM generate_series(1,100)i;
   ANALYZE jobs`);
 const plan=(await store.db.all("EXPLAIN SELECT id,depends_on FROM jobs WHERE active AND state='waiting' AND depends_on!='[]' AND id>$1 ORDER BY id LIMIT 256",[''])).map(r=>String(r['QUERY PLAN'])).join('\n');
 assert.match(plan,/jobs_waiting_deps/);
 assert.doesNotMatch(plan,/Seq Scan on jobs/);

 const ran:string[]=[];
 engine.register({kind:'dep.step',pool:'dep-pool',concurrency:()=>1,validate:()=>true,execute:async step=>{ran.push(step.id);return null;},commit:()=>{}});

 const failedParent=await engine.enqueue('op-fail','dep.step',{},{id:'dep-failed-parent'});
 await store.db.run("UPDATE jobs SET state='failed',error='boom' WHERE id=$1", [failedParent]);
 const mid=await engine.enqueue('op-fail','dep.step',{},{id:'dep-mid',dependencies:[failedParent]});
 const leaf=await engine.enqueue('op-fail','dep.step',{},{id:'dep-leaf',dependencies:[mid]});
 const cycA=await engine.enqueue('op-cyc','dep.step',{},{id:'dep-cyc-a',dependencies:['dep-cyc-b']});
 const cycB=await engine.enqueue('op-cyc','dep.step',{},{id:'dep-cyc-b',dependencies:[cycA]});
 const okStep=await engine.enqueue('op-ok','dep.step',{},{id:'dep-ok'});

 await engine.drain([okStep]);
 assert.equal((await engine.get(mid))!.state,'blocked');
 assert.equal((await engine.get(mid))!.error,'dependency_failed');
 assert.equal((await engine.get(leaf))!.state,'blocked');
 assert.equal((await engine.get(leaf))!.error,'dependency_failed');
 assert.equal((await engine.get(cycA))!.state,'waiting','isolated waiting cycle without failed parent stays waiting');
 assert.equal((await engine.get(cycB))!.state,'waiting');
 assert.equal((await engine.get(okStep))!.state,'succeeded');
 assert.deepEqual(ran,[okStep]);

 await store.db.run("UPDATE jobs SET depends_on=$1 WHERE id=$2", [JSON.stringify([cycB,failedParent]),cycA]);
 await engine.drain([cycA,cycB]);
 assert.equal((await engine.get(cycA))!.state,'blocked');
 assert.equal((await engine.get(cycB))!.state,'blocked');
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
  const id=await engine.enqueue(`old-op-${i}`,'prep.parent',{i},{id:`old-${i}`});
  deferredIds.push(id);
 }
 // Defer every old step once so each gets available_at = now + 60000.
 for(let turn=0;turn<25&&(await Promise.all(deferredIds.map(async id=>(await engine.get(id))!.availableAt===0))).some(Boolean);turn++){
  await engine.drain(deferredIds);
 }
 assert.ok((await Promise.all(deferredIds.map(async id=>(await engine.get(id))!.state==='waiting'&&(await engine.get(id))!.availableAt>0&&(await engine.get(id))!.error==='semantic_processing_pending'))).every(Boolean));
 // Advance clock past their 60s wait so all 20 older deferred rows are due again,
 // then enqueue 4 newer fresh (available_at=0) steps.
 advance(65000);
 const freshIds:string[]=[];
 for(let i=0;i<4;i++){
  freshIds.push(await engine.enqueue(`fresh-op-${i}`,'prep.parent',{fresh:i},{id:`fresh-${i}`}));
 }
 await engine.drain(freshIds);
 assert.deepEqual(executed.slice(0,4).sort(),[...freshIds].sort(),'fresh ready steps must run ahead of older due deferred steps');
 assert.ok((await Promise.all(freshIds.map(async id=>(await engine.get(id))!.state==='succeeded'))).every(Boolean));

 // Once released, wakeWaitingStep resumes a future-deferred step immediately without resetting attempts.
 const target=deferredIds[0]!;
 await store.db.run("UPDATE jobs SET available_at=$1 WHERE id=$2", [Date.now()+600000,target]);
 releaseDeferred=true;
 await engine.wakeWaitingStep(target,['semantic_processing_pending']);
 assert.equal((await engine.get(target))!.availableAt,0,'wakeWaitingStep resets available_at immediately for matching error');
 await engine.drain([target]);
 assert.equal((await engine.get(target))!.state,'succeeded');
 assert.equal((await engine.get(target))!.attempts,1);
 assert.equal(new Set(admitChecks.slice(0,20)).size,20,'initial admission pass visits every deferred operation fairly');
});

test('ownerless query embeddings settle both before claim and after lease expiry',async t=>{
 const {engine,advance,store}=await fixture(t);
 for(const state of ['waiting','running']){
   await store.db.run("INSERT INTO jobs(id,kind,operation_id,state,created_at,lease_until) VALUES($1,'embedding.query.'||$1,'generated',$1,$2,$3)",[state,engine.clock(),engine.clock()+30000]);
 }
 await engine.tick();
 assert.equal((await store.db.get("SELECT count(*) n FROM jobs WHERE active AND state IN ('waiting','running')"))?.n,2,
   'a second scheduler must give the submitting owner time to claim its own request');
 const {Client}=await import('pg');
 const queries=t.mock.method(Client.prototype,'query');
 advance(31000);await engine.tick();
 const scans=queries.mock.calls.filter(c=>String(c.arguments[0]).includes("kind LIKE 'embedding.query.%'"));
 assert.equal(scans.length,1,'waiting recovery needs only one scan for orphaned and expired work');
 queries.mock.restore();
 for(const id of ['waiting','running']){
   const row=await store.db.get('SELECT state,active,error FROM jobs WHERE id=$1',[id]);
   assert.deepEqual(row,{state:'cancelled',active:false,error:'interrupted'});
 }
});

test('one advisory scan fills spare slots without per-ID reads or empty resource probes',async t=>{
 const {engine,store}=await fixture(t);
 const {PgTransaction}=await import('../src/pg-database.js');
 const entered=new Set<string>();
 let release!:()=>void;
 const held=new Promise<void>(r=>release=r);
 engine.register({...base,concurrency:()=>3,execute:async step=>{entered.add(step.id);await held;}});
 for(const id of ['a','b','c'])await engine.enqueue(id,base.kind,{},{id});
 const reads=t.mock.method(store.db,'query'),writes=t.mock.method(PgTransaction.prototype,'query');
 const turn=engine.tick();
 try{
  await t.waitFor(()=>assert.equal(entered.size,3));
  const sql=[...reads.mock.calls,...writes.mock.calls].map(c=>String(c.arguments[0]).replace(/\s+/g,' '));
  const scans=sql.filter(q=>q.includes('WITH fairness AS'));
  assert.equal(scans.length,1);
  assert.doesNotMatch(scans[0],/FOR UPDATE/);
  assert.equal(sql.filter(q=>/^SELECT \* FROM jobs WHERE id=\$1$|resource_keys &&|^SELECT (?:id,)?operation_id,active,kind,ancestors_json FROM jobs/.test(q)).length,0);
  assert.equal(sql.filter(q=>q.includes('FOR UPDATE OF e SKIP LOCKED')).length,3);
 }finally{release();await turn;}
});
