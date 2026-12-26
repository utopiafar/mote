import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {EXECUTION_POLICIES} from '../src/execution-policy.js';
import {Operations} from '../src/operations.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPhaseOutputs} from '../src/memory-phase-outputs.js';
import {DiagnosticLogStore} from '../src/diagnostic-log-store.mjs';
import {DEFAULT_LOG_RETENTION,type LogRetention} from '../src/log-retention-config.mjs';

async function engineFixture(t:import('node:test').TestContext){
  const dir=mkdtempSync(join(tmpdir(),'mote-pr1-engine-'));
  const store=await openTestStore(dir);
  let now=1_700_000_000_000;
  const engine=new ExecutionEngine(store,()=>now);
  t.after(async()=>{await engine.close();await store.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,store,engine,now:()=>now,advance:(ms:number)=>{now+=ms;}};
}

test('shared dynamic runStep pool contention backs off without 1ms spin and wakes immediately on release',async t=>{
  const {engine,now}=await engineFixture(t);
  let releaseHolder!:()=>void;
  let holderEntered!:()=>void;
  const holderDone=new Promise<void>(resolve=>{releaseHolder=resolve;});
  const entered=new Promise<void>(resolve=>{holderEntered=resolve;});
  let summaryStarts=0;
  let summaryInnerRuns=0;

  engine.register({
    kind:'parent.pipeline',pool:'parent.pipeline',policy:EXECUTION_POLICIES.orchestration,concurrency:()=>1,
    validate:()=>true,
    execute:async(_step,signal)=>engine.runStep({
      id:'shared-work-a',operationId:'op:a',kind:'file-step',pool:'file-work',input:{item:'a'},signal,
      validate:()=>true,
      execute:async()=>{holderEntered();await holderDone;return 'a-ok';},
      commit:()=>{},read:()=>'a-ok',project:()=>{},
    }),
    commit:()=>{},
  });

  engine.register({
    kind:'parent.summary',pool:'parent.summary',policy:EXECUTION_POLICIES.orchestration,concurrency:()=>1,
    validate:()=>true,
    execute:async(_step,signal)=>{
      summaryStarts++;
      return engine.runStep({
        id:'shared-work-b',operationId:'op:b',kind:'file-step',pool:'file-work',input:{item:'b'},signal,
        validate:()=>true,
        execute:async()=>{summaryInnerRuns++;return 'b-ok';},
        commit:()=>{},read:()=>summaryInnerRuns>0?'b-ok':undefined,project:()=>{},
      });
    },
    commit:()=>{},
  });

  const a=await engine.enqueue('op:a','parent.pipeline',{},{id:'parent-a'});
  const b=await engine.enqueue('op:b','parent.summary',{},{id:'parent-b'});
  const drainingA=engine.drain([a]);
  await entered;

  // Trigger parent-b while file-work (limit 1) is held by parent-a.
  await engine.tick();
  await t.waitFor(async()=>{
    assert.equal(summaryStarts,1);
    assert.equal((await engine.get(b))?.state,'waiting');
  });
  const waitingB=(await engine.get(b))!;
  assert.equal(waitingB.state,'waiting');
  assert.equal(waitingB.attempts,0,'capacity wait must not consume execution attempts');
  assert.ok(waitingB.availableAt>=now()+10_000,'must use conservative fallback delay, never 1ms spin');
  assert.equal(summaryStarts,1,'parent-b must not spin while file-work is busy');

  // Release holder WITHOUT advancing the clock; pool-release wakeup must dispatch parent-b immediately.
  releaseHolder();
  await drainingA;
  await engine.drain([b]);
  assert.equal((await engine.get(a))?.state,'succeeded');
  assert.equal((await engine.get(b))?.state,'succeeded');
  assert.equal(summaryInnerRuns,1);
});

test('startup recovery cancels ephemeral embedding.query.* steps and clears expired inactive deadlines',async t=>{
  const {store,engine,now}=await engineFixture(t);
  const ops=new Operations(store);
  const ts=now();
  await store.db.run(`INSERT INTO jobs(id,operation_id,kind,pool,input,state,active,optional,recovery_deadline,created_at,updated_at)
    VALUES('emb-1','query:q1','embedding.query.emb-1','embedding.query','{}','running',true,true,0,$1,$2)`, [ts,ts]);
  await store.db.run(`INSERT INTO jobs(id,operation_id,kind,pool,input,state,active,optional,recovery_deadline,created_at,updated_at)
    VALUES('q-main','query:q1','query.main','query','{}','succeeded',true,false,0,$1,$2)`, [ts,ts]);
  await store.db.run(`INSERT INTO jobs(id,operation_id,kind,pool,input,state,active,optional,recovery_deadline,created_at,updated_at)
    VALUES('inactive-1','op:old','unregistered.kind','old','{}','waiting',false,false,$1,$2,$3)`, [ts-1000,ts-2000,ts-2000]);

  await engine.tick();
  const emb=await store.db.get('SELECT state,active FROM jobs WHERE id=$1', ['emb-1']) as {state:string;active:boolean};
  assert.equal(emb.state,'cancelled');
  assert.equal(emb.active,false);
  assert.equal((await ops.detail('query:q1')).operation.state,'succeeded','ephemeral embedding.query must not pin parent operation to waiting');
  const inactive=await store.db.get('SELECT recovery_deadline FROM jobs WHERE id=$1', ['inactive-1']) as {recovery_deadline:number};
  assert.equal(inactive.recovery_deadline,0,'expired inactive unregistered row must clear recovery_deadline');
});

test('MemoryPhaseOutputs.reconcileOrphans deactivates orphaned waiting memory.phase.* steps and preserves checkpoints',async t=>{
  const {store,engine,now}=await engineFixture(t);
  new MemoryStore(store);
  const phaseOutputs=new MemoryPhaseOutputs(store,engine);
  const ops=new Operations(store);
  const ts=now(),iso=new Date(ts).toISOString();

  // Seed a completed memory_job with an orphaned waiting memory.phase.* row (matching live vault failure mode).
  await store.db.run("INSERT INTO memory_jobs(id,created_at,json) VALUES($1,$2,$3)", ['job-done',iso,JSON.stringify({id:'job-done',status:'completed'})]);
  await store.db.run("INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)", ['batch-done','job-done',0,JSON.stringify({id:'batch-done',status:'completed'})]);
  await store.db.run(`INSERT INTO jobs(id,operation_id,kind,pool,input,state,active,error,created_at,updated_at)
    VALUES('batch-done','memory:job-done','memory.batch','memory.batch','{"jobId":"job-done","batchId":"batch-done"}','succeeded',true,NULL,$1,$2)`, [ts,ts]);
  await store.db.run(`INSERT INTO jobs(id,operation_id,kind,pool,input,state,active,error,created_at,updated_at)
    VALUES('memory-phase:orphan','memory:job-done','memory.phase.memory-phase:orphan','memory.phase',$1,'waiting',true,'interrupted',$2,$3)`, [JSON.stringify({jobId:'job-done',batchId:'batch-done',phase:'extract',inputHash:'h1',generation:'g1'}),ts,ts]);

  assert.equal((await ops.detail('memory:job-done')).operation.state,'waiting','before reconcile orphan pins operation to waiting');
  const retired=await phaseOutputs.reconcileOrphans();
  assert.equal(retired,1);
  assert.equal((await ops.detail('memory:job-done')).operation.state,'succeeded','after reconcile operation reflects completed state');
  const row=await store.db.get('SELECT state,active FROM jobs WHERE id=$1', ['memory-phase:orphan']) as {state:string;active:boolean};
  assert.equal(row.state,'superseded');
  assert.equal(row.active,false);
});

test('DiagnosticLogStore coalesces same-segment appends and avoids rewriting retention-state.json when no file is deleted',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mote-pr1-diag-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  let at=new Date('2026-10-01T12:00:00Z');
  const retention=Object.fromEntries(Object.entries(DEFAULT_LOG_RETENTION).map(([k,v])=>[k,{...v,maxBytes:4096}])) as LogRetention;
  const store=new DiagnosticLogStore(directory,{maxBytes:2048,maxTotalBytes:32768,retention,minFreeBytes:0,now:()=>at});
  await store.init();
  const rec=(channel:'info'|'trace',body:string)=>({channel,at:at.toISOString(),line:JSON.stringify({at:at.toISOString(),body})+'\n'});

  // Trigger one cleanup so deletedFiles becomes > 0 and retention-state.json is written once.
  for(let i=0;i<10;i++)await store.append([rec('trace','pad-'+i+'-'+'x'.repeat(500))]);
  assert.ok(store.deletedFiles>0);
  const statePath=join(directory,'retention-state.json');
  const mtimeBefore=(await stat(statePath)).mtimeMs;

  // Wait briefly, then append a 20-record info batch that triggers zero deletions.
  await new Promise(r=>setTimeout(r,20));
  const batch=Array.from({length:20},(_,i)=>rec('info','line-'+i));
  const written=await store.append(batch);
  assert.equal(written.length,20);
  assert.equal(new Set(written).size,1,'all 20 same-channel records must coalesce into one segment');
  const mtimeAfter=(await stat(statePath)).mtimeMs;
  assert.equal(mtimeAfter,mtimeBefore,'retention-state.json must not be rewritten when no files were deleted');
});
