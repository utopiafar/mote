import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {writeChanges} from '../src/pg-evidence.js';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
import {JobQueue,ExecutionFailure,onExecutionStepRevoked,type ExecutionHandler} from '../src/job-queue.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-jobs-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  let clock=100000;
  const queues:JobQueue[]=[];
  t.after(async()=>{await Promise.all(queues.map(q=>q.close()));await store.close();await rm(dir,{recursive:true,force:true});});
  const start=(overrides:Partial<ExecutionHandler>={})=>{
    const q=new JobQueue(store,()=>clock);
    queues.push(q);
    q.register({kind:'work',pool:'generated',concurrency:()=>8,validate:()=>true,execute:async step=>step.id,commit:()=>{},...overrides});
    return q;
  };
  return {db:store.db,store,start,advance:(n:number)=>clock+=n};
}

test('job transitions project evidence before locking the operation journal, like file completion',async t=>{
  const {db,start}=await setup(t);
  const outside=AsyncLocalStorage.snapshot();
  const states:string[]=[];
  const queue=start({project:async step=>{
    if(step.id==='seed')return;
    await db.transaction(tx=>writeChanges(tx,[step.id],'upsert'));
    // A second worker must still be able to finish publishing its operation.
    // Taking this lock before changes would deadlock against a file commit.
    await outside(async()=>assert.ok(await db.get(
      "SELECT name FROM change_sequences WHERE name='operation_changes' FOR UPDATE NOWAIT")));
    states.push(step.state);
  }});
  await queue.enqueue('seed','work',{},{id:'seed'});
  const id=await queue.enqueue('file','work',{},{id:'projected'});
  await queue.fail(id,'generated_failure');
  await queue.retry(id);
  await queue.cancel(id);
  assert.deepEqual(states,['waiting','failed','waiting','cancelled']);
  assert.equal((await db.get("SELECT count(*) AS n FROM changes WHERE id=$1",[id]))?.n,4);
  assert.equal((await db.get("SELECT count(*) AS n FROM operation_changes WHERE operation_id='file'"))?.n,4);
});

test('concurrent idempotent enqueue, conflicting identity, distinct SKIP LOCKED claims and stable pagination',async t=>{
  const {db,start}=await setup(t);
  const executed:string[]=[];
  const handler:Partial<ExecutionHandler>={execute:async step=>{executed.push(step.id);return step.id;}};
  const a=start(handler),b=start(handler);
  const concurrent=await Promise.all(Array.from({length:8},(_,i)=>(i%2?a:b).enqueue('op','work',{longKey:2,k:1},{id:'first'})));
  assert.deepEqual(new Set(concurrent),new Set(['first']));
  await assert.rejects(a.enqueue('op','work',{k:2},{id:'first'}),{statusCode:409});
  for(const id of ['second','third','fourth'])await a.enqueue('op','work',{id},{id});
  await db.run("UPDATE jobs SET priority=100 WHERE id='first'");
  const locked=Promise.withResolvers<void>(),unlock=Promise.withResolvers<void>();
  const blocker=db.transaction(async tx=>{
    await tx.get("SELECT id FROM jobs WHERE id='first' FOR UPDATE");
    locked.resolve();
    await unlock.promise;
  });
  await locked.promise;
  try{
    await Promise.all([a.tick(),b.tick()]);
    assert.ok(executed.length>=1);
    assert.ok(!executed.includes('first'));
  }finally{unlock.resolve();await blocker;}
  await a.drain(['first','second','third','fourth']);
  await b.drain(['first','second','third','fourth']);
  assert.deepEqual(executed.sort(),['first','fourth','second','third']);
  const page=await a.list({operationId:'op',limit:2});
  assert.equal(page.items.length,2);
  assert.ok(page.nextCursor);
  const next=await a.list({operationId:'op',limit:2,cursor:page.nextCursor});
  assert.equal(new Set([...page.items,...next.items].map(step=>step.id)).size,4);
  assert.equal(next.nextCursor,null);
  assert.equal((await db.get("SELECT count(*) n FROM jobs WHERE state='succeeded' AND attempts=1 AND fence IS NULL AND lease_until=0"))?.n,4);
});

test('live leases survive worker startup, expired leases are reclaimed and stale commits are rejected',async t=>{
  const {db,start,advance}=await setup(t);
  const held=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const checked=Promise.withResolvers<void>();
  const a=start({execute:async(_step,_signal,grant)=>{
    held.resolve();await resume.promise;
    // Cancellation may settle tick() before a non-cooperative handler returns.
    checked.resolve(assert.rejects(grant.commit(()=>db.run("INSERT INTO runtime_state(key,value) VALUES ('stale','yes')")),ExecutionFailure));
  }});
  await a.enqueue('op','work',{},{id:'lease'});
  const running=a.tick();
  await held.promise;
  try{
    const b=start();
    const row=await db.get<{lease_until:number;fence:string}>("SELECT lease_until,fence FROM jobs WHERE id='lease'");
    assert.ok(row&&row.lease_until>a.clock()&&row.fence);
    await b.tick();
    assert.equal((await b.get('lease'))?.state,'running');
    advance(row.lease_until-a.clock()+1);
    // Let the interrupted attempt finish while the new worker still owns
    // recovery. Its cleanup must not race to reclaim the same waiting row.
    const oldWorker=t.mock.method(a,'tick'),all=db.all.bind(db);
    let recovering=true;
    t.mock.method(db,'all',async (...args:Parameters<typeof all>)=>{
      if(recovering&&args[0].includes('SELECT DISTINCT pool')){
        recovering=false;
        await running;
        await new Promise<void>(resolve=>setImmediate(resolve));
      }
      return all(...args);
    });
    await b.tick();
    assert.equal(recovering,false);
    assert.equal(oldWorker.mock.callCount(),0);
    assert.equal((await b.get('lease'))?.state,'succeeded');
  }finally{resume.resolve();await running;}
  await checked.promise;
  assert.equal(await db.get("SELECT 1 FROM runtime_state WHERE key='stale'"),undefined);
  assert.equal((await a.get('lease'))?.state,'succeeded');
});

test('commit, projection and cancellation receipts roll back together and revocation publishes after commit',async t=>{
  const {db,store,start}=await setup(t);
  const queue=start({commit:async()=>{
    await db.run("INSERT INTO runtime_state(key,value) VALUES ('partial','yes')");
    throw new ExecutionFailure('permanent','rejected');
  }});
  const id=await queue.enqueue('op','work',{});
  const events:string[]=[];
  t.after(onExecutionStepRevoked(store,id=>events.push(id)));
  await assert.rejects(db.transaction(async()=>{
    await queue.cancel(id);
    assert.equal((await queue.get(id))?.state,'cancelled');
    assert.deepEqual(events,[]);
    throw Error('undo');
  }),/undo/);
  assert.deepEqual(events,[]);
  assert.equal((await queue.get(id))?.state,'waiting');
  const child=await queue.enqueue('child','work',{},{dependencies:[id]});
  await queue.tick();
  await queue.tick();
  assert.equal((await queue.get(id))?.state,'failed');
  assert.equal((await queue.failure(id))?.code,'rejected');
  assert.equal(await db.get("SELECT 1 FROM runtime_state WHERE key='partial'"),undefined);
  assert.equal((await queue.get(child))?.state,'blocked');
  await queue.cancel(child);
  assert.deepEqual(events,[child]);
});

test('renewable work validates input before commit and only admits ready active jobs',async t=>{
  const {db,start}=await setup(t);
  const calls:string[]=[];
  let valid=true;
  const q=start({
    validate:async step=>{await db.get('SELECT 1');return step.id!=='stale'||valid;},
    execute:async step=>{calls.push(step.id);if(step.id==='stale')valid=false;},
    commit:async step=>{await db.run('INSERT INTO runtime_state(key,value) VALUES ($1,$2)',[step.id,'done']);},
  });
  const first=await q.enqueue('op','work',{},{id:'stale'});
  await q.enqueue('op','work',{},{id:'inactive'});
  await db.run("UPDATE jobs SET active=false WHERE id='inactive'");
  await q.enqueue('op','work',{},{id:'missing-parent',dependencies:['absent']});
  await q.tick();
  assert.deepEqual(calls,[first]);
  assert.equal((await q.get(first))?.state,'superseded');
  assert.equal(await db.get('SELECT 1 FROM runtime_state WHERE key=$1',[first]),undefined);
  await q.tick();
  assert.deepEqual(calls,[first]);
});

test('drain waits for admission and the admitted child before returning',async t=>{
  const {start}=await setup(t);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const queue=start({execute:async()=>{entered.resolve();await release.promise;}});
  await queue.enqueue('operation','work',{},{id:'child'});
  let finished=false;
  const draining=queue.drain(['child']).then(()=>{finished=true;});
  try{
    await entered.promise;
    assert.equal((await queue.get('child'))?.state,'running');
    assert.equal(finished,false);
  }finally{release.resolve();}
  await draining;
  assert.equal((await queue.get('child'))?.state,'succeeded');
});

test('a foreground admission consumes the wake already scheduled before it started',async t=>{
  const {start}=await setup(t);
  const queue=start();
  const ready=queue.deferStartupDispatch();
  await queue.tick();
  ready();
  // The explicit drain arrives before the startup callback can run. Yield
  // during admission, just as a real connection wait does.
  const calls=t.mock.method(queue,'tick');
  const draining=queue.drain(['absent']);
  await new Promise<void>(resolve=>setImmediate(resolve));
  await draining;
  assert.equal(calls.mock.callCount(),1);
});

for(const elapsed of [0,9000])test(`a 22s grant publication succeeds when started ${elapsed}ms into the lease`,async t=>{
  const {db,start,advance}=await setup(t);
  let calls=0;
  const queue=start({execute:async(_step,_signal,grant)=>{
    calls++;
    advance(elapsed);
    // The publication locks its own lease row. A heartbeat on another
    // connection cannot advance the lease until this transaction ends.
    await grant.commit(async()=>{
      await db.run("INSERT INTO runtime_state(key,value) VALUES ('generated-topic','published')");
      advance(22000);
    });
  }});
  const id=await queue.enqueue('op','work',{});
  await queue.tick();
  queue.quiesce();
  assert.equal((await queue.get(id))?.state,'succeeded');
  assert.equal((await db.get("SELECT value FROM runtime_state WHERE key='generated-topic'"))?.value,'published');
  assert.equal(calls,1);
});

test('a code on an ordinary exception cannot impersonate a PostgreSQL failure',async t=>{
  const {start}=await setup(t);
  const queue=start({commit:()=>{throw Object.assign(new Error('generated SQL canary'),{code:'40P01'});}});
  const id=await queue.enqueue('op','work',{});
  await queue.tick();
  const receipt=await queue.failure(id);
  assert.ok(receipt);assert.equal(receipt.state,'failed');assert.equal(receipt.causeCode,undefined);
  assert.doesNotMatch(JSON.stringify(receipt),/generated SQL canary/);
});

test('a heartbeat queued behind a row lock cannot revive an expired grant',async t=>{
  const {db,start,advance}=await setup(t);
  t.mock.timers.enable({apis:['setInterval']});
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const queue=start({
    execute:async()=>{entered.resolve();await resume.promise;},
    commit:async()=>{await db.run("INSERT INTO runtime_state(key,value) VALUES ('expired-topic','published')");},
  });
  const id=await queue.enqueue('op','work',{}),running=queue.tick();
  const outside=AsyncLocalStorage.snapshot();
  try{
    await entered.promise;
    await db.transaction(async tx=>{
      await tx.get('SELECT id FROM jobs WHERE id=$1 FOR UPDATE',[id]);
      advance(10000);
      outside(()=>t.mock.timers.tick(10000));
      await t.waitFor(async()=>assert.ok(await tx.get(`SELECT 1 FROM pg_locks
        WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)),{timeout:5000});
      advance(21000);
    });
    // Serialize behind the queued renewal before the original worker returns.
    await db.get('SELECT id FROM jobs WHERE id=$1 FOR UPDATE',[id]);
  }finally{resume.resolve();await running;queue.quiesce();}
  assert.equal(await db.get("SELECT value FROM runtime_state WHERE key='expired-topic'"),undefined);
  assert.notEqual((await queue.get(id))?.state,'succeeded');
});

for(const stage of ['intermediate','terminal'])for(const loss of ['abort','expire']){
 test(stage+' publication rejects '+loss+' during staged writes',async t=>{
  const {db,start,advance}=await setup(t);
  const reached=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>(),settled=Promise.withResolvers<void>();
  const publish=async()=>{
    await db.run("INSERT INTO runtime_state(key,value) VALUES ('generated-publication','yes')");
    db.beforeCommit(async()=>{reached.resolve();await resume.promise;});
  };
  const queue=start({
    execute:async(_step,_signal,grant)=>{
      if(stage==='intermediate')try{await grant.commit(publish);}finally{settled.resolve();}
    },
    commit:async()=>{if(stage==='terminal')await publish();},
  });
  const id=await queue.enqueue('op','work',{},{id:'generated-job'});
  const running=queue.tick();
  try{
    await reached.promise;
    if(loss==='abort')queue.abortLocal(id);
    else advance(86400000);
  }finally{resume.resolve();await running;}
  if(stage==='intermediate')await settled.promise;
  assert.equal(await db.get("SELECT FROM runtime_state WHERE key='generated-publication'"),undefined);
  assert.notEqual((await queue.get(id))!.state,'succeeded');
 });
}

test('the final synchronous lease hook cannot silently drop an async validation',async t=>{
 const {db}=await setup(t);
 await assert.rejects(db.transaction(async tx=>{
   await tx.run("INSERT INTO runtime_state(key,value) VALUES ('async-check','yes')");
   tx.assertAtCommit(async()=>{});
 }),/synchronous/i);
 assert.equal(await db.get("SELECT FROM runtime_state WHERE key='async-check'"),undefined);
});

test('program cancellation during projection prevents a terminal receipt while cancel waits for the leased row',async t=>{
 const {db,start}=await setup(t),queue=start(),owner=new AbortController();
 const staged=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
 const task=queue.runStep({id:'generated-program',operationId:'op',kind:'program',pool:'work',input:{},signal:owner.signal,
   validate:()=>true,execute:async()=>true,read:async()=>true,project:()=>{},
   commit:async()=>{
     await db.run("INSERT INTO runtime_state(key,value) VALUES ('program-result','yes')");
     db.beforeCommit(async()=>{staged.resolve();await resume.promise;});
   }});
 const failed=assert.rejects(task,{name:'AbortError'});
 try{await staged.promise;owner.abort();}finally{resume.resolve();}
 await failed;
 assert.equal(await db.get("SELECT FROM runtime_state WHERE key='program-result'"),undefined);
 assert.notEqual((await queue.get('generated-program'))?.state,'succeeded');
});
