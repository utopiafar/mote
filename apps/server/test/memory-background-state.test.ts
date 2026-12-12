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
 const payload=node.store.db.prepare('SELECT sum(length(json)) bytes FROM memory_jobs').get()!.bytes;
 t.diagnostic(`12 source jobs retain ${Number(payload)} frozen job bytes plus their batches`);
 const detail=t.mock.method(pipeline,'get',pipeline.get.bind(pipeline));
 // Pause one durable request, let drain park it, then resume its existing claim.
 node.store.db.prepare("UPDATE memory_jobs SET json=json_set(json,'$.status','paused') WHERE id=?").run(ids[0]);
 node.store.db.prepare('UPDATE material_memory_requests SET ready_at=0').run();
 const run=t.mock.method(pipeline,'run',async()=>new Promise<never>(()=>{}));
 await node.sourcePipelines.drainMemory(pipeline,true);await yieldTurn();
 assert.equal(node.store.db.prepare('SELECT error FROM material_memory_requests WHERE job_id=?').get(ids[0])!.error,'memory_job_paused');
 node.store.db.prepare("UPDATE memory_jobs SET json=json_set(json,'$.status','queued') WHERE id=?").run(ids[0]);
 for(let index=0;index<4;index++){node.store.db.prepare('UPDATE material_memory_requests SET ready_at=0 WHERE error IS NULL').run();await node.sourcePipelines.drainMemory(pipeline,true);await yieldTurn();}
 assert.equal(node.store.db.prepare('SELECT error FROM material_memory_requests WHERE job_id=?').get(ids[0])!.error,null,'an explicitly resumed product rejoins its original request');
 assert.equal(new Set(run.mock.calls.map(call=>call.arguments[0])).size,12,'drain reaches every source-owned claim, including the resumed one');
 assert.equal(Number(node.store.db.prepare('SELECT count(*) n FROM memory_jobs').get()!.n),12,'resumption never creates a replacement job');
 assert.equal(detail.mock.callCount(),0,'periodic source drain/rejoin must not load frozen job details or queue positions');
});

test('Memory waiting for its existing semantic preparation keeps frozen batches and pending Coding steps through polls and restart',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-memory-preparation-state-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-memory-preparation-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let calls=0;
 const start=()=>buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{
  calls++;assert.ok(input.signal);input.signal.throwIfAborted();
  return new Promise((_resolve,reject)=>input.signal!.addEventListener('abort',()=>reject(input.signal!.reason),{once:true}));
 }}});
 let node=await start();
 t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
 await node.app.ready();await authorizeFixtureModels(node);await seedSourceMemoryBacklog(node,12);
 node.store.db.prepare('UPDATE material_memory_requests SET ready_at=0').run();
 await node.sourcePipelines.drainMemory(node.memoryPipeline,true);
 const waiting=()=>node.store.db.prepare("SELECT id FROM jobs WHERE kind='memory.batch' AND state='waiting' AND error='semantic_processing_pending'").all().map(row=>String(row.id));
 const deadline=Date.now()+10000;
 while(waiting().length<10&&Date.now()<deadline)await yieldTurn();
 assert.equal(waiting().length,10,'two admitted parents hold their generated model work while ten await already queued preparation');assert.ok(calls>0);
 const ids=waiting(),selected=new Set(ids),snapshot=()=>ids.map(id=>String(node.store.db.prepare('SELECT json FROM memory_batches WHERE id=?').get(id)!.json)),before=snapshot();
 const prepare=node.store.db.prepare.bind(node.store.db);let rewrites=0;
 const spy=t.mock.method(node.store.db,'prepare',(sql:string)=>{
  const statement=prepare(sql);
  if(sql==='UPDATE memory_batches SET json=? WHERE id=?'){
   const run=statement.run.bind(statement);statement.run=((...args:Parameters<typeof run>)=>{if(selected.has(String(args[1])))rewrites++;return run(...args);}) as typeof statement.run;
  }
  return statement;
 });
 for(let poll=0;poll<3;poll++){
  for(const id of ids)node.store.db.prepare('UPDATE jobs SET available_at=0,error=? WHERE id=?').run(poll===0?'interrupted':'semantic_processing_pending',id);
  void node.executor.tick();
  const end=Date.now()+10000;
  while(Date.now()<end&&ids.some(id=>Number(node.executor.get(id)?.availableAt)===0))await yieldTurn();
  assert.ok(ids.every(id=>node.executor.get(id)?.state==='waiting'&&Number(node.executor.get(id)?.availableAt)>Date.now()),'every due parent is observed and deferred against its existing child');
 }
 assert.equal(rewrites,0,'waiting for queued/running preparation must not repeatedly rewrite every frozen batch');assert.deepEqual(snapshot(),before);
 assert.equal(Number(node.store.db.prepare("SELECT count(*) n FROM jobs WHERE payload_json IS NOT NULL").get()!.n),12,'polling never creates replacement preparation');
 spy.mock.restore();
 // The queued child's execution fence is intentionally from an older parent
 // attempt: durable input authority, rather than that lease, permits the wait.
 const batchId=ids[0],parent=node.store.db.prepare('SELECT job_id FROM memory_batches WHERE id=?').get(batchId)!;
 const child=node.store.db.prepare("SELECT id,json_extract(payload_json,'$.parentGrant.fence') fence FROM jobs WHERE json_extract(payload_json,'$.parentGrant.stepId')=?").get(batchId)!;
 assert.ok(child.fence);assert.notEqual(child.fence,node.executor.get(batchId)?.fence);
 // A different input generation sharing the same parent ID must take the real
 // preparation/rejoin path instead of waiting forever behind an old child.
 node.store.db.prepare("UPDATE jobs SET payload_json=json_set(payload_json,'$.config.generationContract',?) WHERE id=?").run('0'.repeat(64),child.id);
 node.store.db.prepare('UPDATE jobs SET available_at=0 WHERE id=?').run(batchId);void node.executor.tick();
 const repaired=()=>node.store.db.prepare("SELECT 1 FROM jobs p JOIN memory_batches b ON b.id=? WHERE p.id=? AND json_extract(p.payload_json,'$.config.generationContract')=json_extract(b.json,'$.generationContract')").get(batchId,child.id);
 const repairUntil=Date.now()+10000;while(!repaired()&&Date.now()<repairUntil)await yieldTurn();
 assert.ok(repaired(),'a previous-generation queued child cannot permanently park its current parent');
 assert.equal(Number(node.store.db.prepare("SELECT count(*) n FROM jobs WHERE payload_json IS NOT NULL").get()!.n),12,'rejoin retains the exact original preparation identity');
 node.memoryPipeline.cancel(String(parent.job_id),{cause:'authority'});
 assert.equal(node.memoryPipeline.state(String(parent.job_id)).status,'cancelled');assert.equal(node.executor.isCurrentInputAuthority(batchId),false,'withdrawal revokes a waiting child even when its old execution fence remains persisted');
 const pendingChild=String(node.store.db.prepare("SELECT id FROM jobs WHERE json_extract(payload_json,'$.parentGrant.stepId')=?").get(ids[1])!.id);
 assert.equal(node.executor.get(pendingChild)?.state,'waiting');
 await node.app.close();

 // File processing is mounted before the Memory batch handler. A scheduler
 // poll in this window must not retire a child whose owner is still starting.
 const initialize=FileProcessing.prototype.initializeConfiguration;
 const startupPoll=t.mock.method(FileProcessing.prototype,'initializeConfiguration',async function(this:FileProcessing){
  await initialize.call(this);
  const pending=this.engine.get(pendingChild)!;
  assert.equal(this.engine.isCurrentInputAuthority(ids[1]),false,'the Memory handler has not registered yet');
  this.engine.store.db.prepare("UPDATE jobs SET available_at=0 WHERE id=? AND state='waiting'").run(pendingChild);
  this.engine.preferOperationOnce(pending.pool,pending.operationId);
  await this.engine.drain([pendingChild]);
  assert.equal(this.engine.get(pendingChild)?.state,'waiting','a startup poll preserves the pending Coding step');
  assert.equal(this.engine.get(pendingChild)?.attempts,pending.attempts);
 });
 node=await start();await node.app.ready();
 assert.ok(startupPoll.mock.callCount()>0);
 assert.ok(node.executor.isCurrentInputAuthority(ids[1]),'the original waiting parent resumes its input authority');
 assert.equal(node.executor.isCurrentInputAuthority(batchId),false,'restart preserves the revoked parent');
 const resumeUntil=Date.now()+10000;
 while(node.executor.get(pendingChild)?.state==='waiting'&&Date.now()<resumeUntil)await yieldTurn();
 assert.equal(node.executor.get(pendingChild)?.state,'running','the deferred poll runs after startup without another wake-up');
});
