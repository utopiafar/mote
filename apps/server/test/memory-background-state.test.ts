import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {buildApp} from '../src/app.js';
import {FileProcessing} from '../src/file-processing.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import {seedSourceMemoryBacklog} from './fixtures/source-memory-backlog.js';

test('source-owned Memory drain and resumed claims observe state without repeatedly opening frozen job details',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-memory-background-state-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-memory-background-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>assert.fail('Queued metadata must not dispatch a model')}});
 t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
 await node.app.ready();await authorizeFixtureModels(node);
 const {ids}=await seedSourceMemoryBacklog(node,12),pipeline=node.memoryPipeline;
 const payload=(await node.store.db.get('SELECT sum(octet_length(json::text)) bytes FROM memory_jobs'))!.bytes;
 t.diagnostic(`12 source jobs retain ${Number(payload)} frozen job bytes plus their batches`);
 const detail=t.mock.method(pipeline,'get',pipeline.get.bind(pipeline));
 // Pause one durable request, let drain park it, then resume its existing claim.
 await node.store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('paused'::text)) WHERE id=$1", [ids[0]]);
 await node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{ready_at}','0') WHERE kind='material_memory_request' ");
 const run=t.mock.method(pipeline,'run',async()=>new Promise<never>(()=>{}));
 await node.sourcePipelines.drainMemory(pipeline,true);await yieldTurn();
 assert.equal((await node.store.db.get("SELECT metadata_json->>'error' AS error FROM pipeline_work_queue WHERE kind='material_memory_request' AND metadata_json->>'job_id'=$1", [ids[0]]))!.error,'memory_job_paused');
 await node.store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('queued'::text)) WHERE id=$1", [ids[0]]);
 for(let index=0;index<4;index++){await node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{ready_at}','0') WHERE kind='material_memory_request'  AND metadata_json->>'error' IS NULL");await node.sourcePipelines.drainMemory(pipeline,true);await yieldTurn();}
 assert.equal((await node.store.db.get("SELECT metadata_json->>'error' AS error FROM pipeline_work_queue WHERE kind='material_memory_request' AND metadata_json->>'job_id'=$1", [ids[0]]))!.error,null,'an explicitly resumed product rejoins its original request');
 assert.equal(new Set(run.mock.calls.map(call=>call.arguments[0])).size,12,'drain reaches every source-owned claim, including the resumed one');
 assert.equal(Number((await node.store.db.get('SELECT count(*) n FROM memory_jobs'))!.n),12,'resumption never creates a replacement job');
 assert.equal(detail.mock.callCount(),0,'periodic source drain/rejoin must not load frozen job details or queue positions');
});

test('Memory waiting for its existing semantic preparation keeps frozen batches and pending Coding steps through polls and restart',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-memory-preparation-state-'));
 // Fit all 261 ranges in one parent per receipt. This test measures rejoin, not capacity splitting.
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-memory-preparation-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{contextWindow:262144,model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let calls=0;
 const start=()=>buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{
  calls++;assert.ok(input.signal);input.signal.throwIfAborted();
  return new Promise((_resolve,reject)=>input.signal!.addEventListener('abort',()=>reject(input.signal!.reason),{once:true}));
 }}});
 let node=await start();
 t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
 await node.app.ready();await authorizeFixtureModels(node);await seedSourceMemoryBacklog(node,12);
 await node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{ready_at}','0') WHERE kind='material_memory_request' ");
 // Recovery validates eight frozen jobs per pass. Drive both pages before
 // measuring the two held slots and ten waiting parents.
 for(let page=0;page<2;page++)await node.sourcePipelines.drainMemory(node.memoryPipeline,true);
 const waiting=async ()=>(await node.store.db.all("SELECT id FROM jobs WHERE kind='memory.batch' AND state='waiting' AND error='semantic_processing_pending'")).map(row=>String(row.id));
 const deadline=Date.now()+10000;
 while((await waiting()).length<10&&Date.now()<deadline)await yieldTurn();
 assert.equal((await waiting()).length,10,'two admitted parents hold their generated model work while ten await already queued preparation');assert.ok(calls>0);
 const ids=await waiting();
 // PostgreSQL replaces a tuple even on a same-value UPDATE. Observe all
 // frozen rows, including writes through transaction-bound connections.
 const snapshot=()=>node.store.db.all('SELECT id,xmin::text AS xid,ctid::text AS tid,json FROM memory_batches WHERE id=ANY($1) ORDER BY id',[ids]);
 const before=await snapshot();assert.equal(before.length,ids.length);
 for(let poll=0;poll<3;poll++){
  for(const id of ids)await node.store.db.run('UPDATE jobs SET available_at=0,error=$1 WHERE id=$2', [poll===0?'interrupted':'semantic_processing_pending',id]);
  void node.executor.tick();
  const end=Date.now()+10000;
  while(Date.now()<end&&(await Promise.all(ids.map(async id=>Number((await node.executor.get(id))?.availableAt)===0))).some(Boolean))await yieldTurn();
  assert.ok((await Promise.all(ids.map(async id=>(await node.executor.get(id))?.state==='waiting'&&Number((await node.executor.get(id))?.availableAt)>Date.now()))).every(Boolean),'every due parent is observed and deferred against its existing child');
 }
 assert.deepEqual(await snapshot(),before,'waiting for queued/running preparation must not rewrite frozen batches');
 assert.equal(Number((await node.store.db.get("SELECT count(*) n FROM jobs WHERE payload_json IS NOT NULL"))!.n),12,'polling never creates replacement preparation');
 // The queued child's execution fence is intentionally from an older parent
 // attempt: durable input authority, rather than that lease, permits the wait.
 const batchId=ids[0],parent=await node.store.db.get(
  'SELECT b.job_id,j.state,j.fence,j.lease_until FROM memory_batches b JOIN jobs j ON j.id=b.id WHERE b.id=$1',[batchId]);
 assert.ok(parent);assert.equal(parent.state,'waiting');assert.equal(parent.fence,null);assert.equal(parent.lease_until,0);
 const child=(await node.store.db.get("SELECT id,(payload_json#>>'{parentGrant,fence}') fence FROM jobs WHERE (payload_json#>>'{parentGrant,stepId}')=$1", [batchId]))!;
 assert.ok(child.fence);assert.notEqual(child.fence,parent.fence);
 // A different input generation sharing the same parent ID must take the real
 // preparation/rejoin path instead of waiting forever behind an old child.
 await node.store.db.run("UPDATE jobs SET payload_json=jsonb_set(payload_json,'{config,generationContract}',to_jsonb($1::text)) WHERE id=$2", ['0'.repeat(64),child.id]);
 await node.store.db.run('UPDATE jobs SET available_at=0 WHERE id=$1', [batchId]);void node.executor.tick();
 const repaired=async ()=>await node.store.db.get("SELECT 1 FROM jobs p JOIN memory_batches b ON b.id=$1 WHERE p.id=$2 AND (p.payload_json#>>'{config,generationContract}')=(b.json#>>'{generationContract}')", [batchId,child.id]);
 const repairUntil=Date.now()+10000;while(!await repaired()&&Date.now()<repairUntil)await yieldTurn();
 assert.ok(await repaired(),'a previous-generation queued child cannot permanently park its current parent');
 assert.equal(Number((await node.store.db.get("SELECT count(*) n FROM jobs WHERE payload_json IS NOT NULL"))!.n),12,'rejoin retains the exact original preparation identity');
 // Child repair commits before its parent's lease is released. Exercise
 // revocation of a waiting parent once the scheduler has projected it.
 await t.waitFor(async()=>{
  const step=await node.executor.get(batchId);
  assert.equal(step?.state,'waiting');
  assert.equal(step.error,'semantic_processing_pending');
 },{timeout:10000});
 // Force a real retry after the job state has been written and before
 // its steps are withdrawn. Sequences survive the aborted transaction.
 await node.store.db.exec(`CREATE SEQUENCE cancel_attempt;
   CREATE FUNCTION retry_cancellation() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
    IF nextval('cancel_attempt')=1 THEN RAISE serialization_failure; END IF;
    RETURN NEW;
   END $$;
   CREATE TRIGGER interrupt_first_cancel BEFORE UPDATE ON jobs FOR EACH ROW
   WHEN (NEW.kind='memory.batch' AND NEW.state='cancelled' AND OLD.state='waiting')
   EXECUTE FUNCTION retry_cancellation()`);
 await node.memoryPipeline.cancel(String(parent.job_id),{cause:'authority'});
 assert.ok(Number((await node.store.db.get('SELECT last_value FROM cancel_attempt'))!.last_value)>=2);
 await node.store.db.exec('DROP TRIGGER interrupt_first_cancel ON jobs; DROP FUNCTION retry_cancellation(); DROP SEQUENCE cancel_attempt');
 assert.equal((await node.memoryPipeline.state(String(parent.job_id))).status,'cancelled');assert.equal(await node.executor.isCurrentInputAuthority(batchId),false,'withdrawal revokes a waiting child even when its old execution fence remains persisted');
 const pendingChild=String((await node.store.db.get("SELECT id FROM jobs WHERE (payload_json#>>'{parentGrant,stepId}')=$1", [ids[1]]))!.id);
 assert.equal((await node.executor.get(pendingChild))?.state,'waiting');
 await node.app.close();

 // File processing is mounted before the Memory batch handler. A scheduler
 // poll in this window must not retire a child whose owner is still starting.
 const initialize=FileProcessing.prototype.initializeConfiguration;
 const startupPoll=t.mock.method(FileProcessing.prototype,'initializeConfiguration',async function(this:FileProcessing){
  await initialize.call(this);
  const pending=(await this.engine.get(pendingChild))!;
  assert.equal(await this.engine.isCurrentInputAuthority(ids[1]),false,'the Memory handler has not registered yet');
  await this.engine.store.db.run("UPDATE jobs SET available_at=0 WHERE id=$1 AND state='waiting'", [pendingChild]);
  this.engine.preferOperationOnce(pending.pool,pending.operationId);
  await this.engine.drain([pendingChild]);
  assert.equal((await this.engine.get(pendingChild))?.state,'waiting','a startup poll preserves the pending Coding step');
  assert.equal((await this.engine.get(pendingChild))?.attempts,pending.attempts);
 });
 node=await start();await node.app.ready();
 assert.ok(startupPoll.mock.callCount()>0);
 assert.ok(await node.executor.isCurrentInputAuthority(ids[1]),'the original waiting parent resumes its input authority');
 assert.equal(await node.executor.isCurrentInputAuthority(batchId),false,'restart preserves the revoked parent');
 const resumeUntil=Date.now()+10000;
 while((await node.executor.get(pendingChild))?.state==='waiting'&&Date.now()<resumeUntil)await yieldTurn();
 assert.equal((await node.executor.get(pendingChild))?.state,'running','the deferred poll runs after startup without another wake-up');
});
