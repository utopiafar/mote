import {writeChanges} from '../src/pg-evidence.js';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {MemoryLifecycle} from '../src/memory-lifecycle.js';
import {MemoryAutomation} from '../src/memory-automation.js';
import {MemoryInputAuthorization,DEFAULT_MEMORY_INPUT_SCOPE} from '../src/memory-input-authorization.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {createMemoryControl} from '../src/memory-control.js';
import {seedMemoryControlBacklog} from './fixtures/memory-control-backlog.js';

test('Memory control counts real receipt claims separately from manual queued jobs and stop preserves the manual tail',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-control-')),store=await openTestStore(directory),executor=new ExecutionEngine(store),automation=new MemoryAutomation(store);
 await automation.initialize();
 // Keep these real jobs queued through the asynchronous control reads.
 // This scenario stops admitted work before the worker starts.
 const dispatch=executor.deferStartupDispatch();
 let automatic=true;
 const grants=new MemoryInputAuthorization(store,()=>automatic),sources=new SourceStore(store,undefined,grants),{memories,admission}=memorySource(sources);
 const pipeline=new MemoryPipeline({store,memories,admission,executor,models:{model:()=> 'generated',configured:()=>true},phases:{query:async()=>{throw Error('Control projections must not start models');}}}),lifecycle=new MemoryLifecycle(store,()=>true,Date.now,executor);
 t.after(async()=>{await lifecycle.close();await pipeline.close();await executor.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 const control=createMemoryControl({store,pipeline,lifecycle,executor,publication:{pending:()=>0}});
 automation.onStop=control.stop;automation.onResume=control.resume;automation.counts=control.counts;
 await sources.register({id:'generated',name:'Generated originals',kind:'custom',deviceId:'generated-device',platform:'import'});
 const receive=(id:string)=>publishMemorySource(sources,'generated',{externalId:id,revision:'1',observedAt:'2026-09-15T01:00:00Z',text:'Generated original '+id,kind:'message',layer:'original'});
 await receive('unclaimed');const admitted=await receive('admitted');automatic=false;const historical=await receive('manual');automatic=true;
 const job=await pipeline.create({evidenceIds:[admitted.id],automaticGrant:{sourceId:'generated',inputKey:admitted.originalId,scope:DEFAULT_MEMORY_INPUT_SCOPE}}),manual=await pipeline.create({evidenceIds:[historical.id]});
 const hostJob=await pipeline.create({evidenceIds:[historical.id]},{activateAutomatically:async (_id,enqueue)=>await enqueue()});
 assert.equal(hostJob.activationRequired,false);
 assert.ok((await Promise.all(hostJob.batches.map(async batch=>(await executor.get(batch.id))?.state==='waiting'))).every(Boolean));
 await store.db.transaction(async()=>{assert.equal(await grants.claim('generated',admitted.originalId,job.id),true);});
 assert.deepEqual(await control.counts(),{queued:3,running:0,checkpointed:0,resultUnknown:0});
 assert.equal(await control.pendingTail(),3,'the binding tail counts durable jobs and excludes unclaimed receipts');
 const stop={expectedRevision:(await automation.state()).revision,operationId:randomUUID()};
 assert.equal((await automation.command('stop',stop)).state,'paused');
 assert.equal((await pipeline.get(job.id)).status,'cancelled');assert.equal((await pipeline.get(job.id)).cancellationCause,'authority');
 assert.equal((await pipeline.get(hostJob.id)).status,'cancelled');assert.equal((await pipeline.get(hostJob.id)).cancellationCause,'authority');
 assert.equal((await pipeline.get(manual.id)).status,'queued','automatic stop must retain independent manual work');
 assert.deepEqual(await control.counts(),{queued:0,running:0,checkpointed:0,resultUnknown:0});assert.equal(await control.pendingTail(),1);
 const revision=(await automation.state()).revision;await automation.command('stop',stop);assert.equal((await automation.state()).revision,revision);assert.equal((await pipeline.get(manual.id)).status,'queued');
 dispatch();
});

test('automatic lifecycle tail remains visible beside independent manual work and stop revokes only that tail',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-control-round-')),store=await openTestStore(directory),executor=new ExecutionEngine(store),automation=new MemoryAutomation(store);
 await automation.initialize();
 new MemoryInputAuthorization(store,async ()=>await automation.accepting());
 const lifecycle=new MemoryLifecycle(store,()=>true,Date.now,executor),seen:string[]=[];
 await lifecycle.register({id:'extraction',version:'generated-round',stream:'evidence',async run(window){seen.push(...window.ids);}});
 await lifecycle.configure({...lifecycle.settings(),drainWindows:2,extraction:{...lifecycle.settings().extraction,minChanges:1,maxItems:1}});
 t.after(async()=>{await lifecycle.close();await executor.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 const control=createMemoryControl({store,pipeline:{cancel(){assert.fail('No pipeline job was created');}},lifecycle,executor,publication:{pending:()=>0}});
 automation.onStop=control.stop;automation.onResume=control.resume;automation.counts=control.counts;lifecycle.automaticAdmission=async ()=>await automation.accepting();
 await store.db.transaction(tx=>writeChanges(tx,[randomUUID(),randomUUID(),randomUUID()],'upsert'));
 await lifecycle.tick();assert.equal(seen.length,1);assert.equal(await control.pendingTail(),1);assert.equal((await control.counts()).queued,1);
 const manual=await lifecycle.request('extraction',[randomUUID()],'generated-manual');assert.equal((await control.counts()).queued,1,'manual work cannot hide the admitted automatic round');
 const before=String((await store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id='mls:extraction'"))!.json);
 automation.onStop=async ()=>{await control.stop();throw Error('Generated stop participant failure');};
 await assert.rejects(async ()=>await automation.command('stop',{expectedRevision:(await automation.state()).revision,operationId:randomUUID()}),/Generated stop participant failure/);
 assert.equal((await store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id='mls:extraction'"))!.json,before,'a failed command cannot revoke the persisted round');assert.equal(await automation.accepting(),true);
 automation.onStop=control.stop;
 await automation.command('stop',{expectedRevision:(await automation.state()).revision,operationId:randomUUID()});
 assert.equal((await control.counts()).queued,0);assert.equal(await control.pendingTail(),1,'manual work retains its independent authority');
 assert.equal((await lifecycle.view()).extensions[0].active!.id,manual);assert.equal((await lifecycle.view()).extensions[0].drainThrough,undefined);assert.notEqual((await lifecycle.view()).extensions[0].status,'cancelled');
});

test('automatic control stays readable with 540 persisted jobs and keeps partial, running and terminal counts current',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-control-backlog-')),store=await openTestStore(directory),executor=new ExecutionEngine(store);
 const grants=new MemoryInputAuthorization(store,()=>true),sources=new SourceStore(store,undefined,grants),memories=new MemoryStore(store);
 const pipeline=new MemoryPipeline({store,memories,executor,models:{model:()=> 'generated',configured:()=>true},phases:{query:async()=>assert.fail('Reading automatic state must never call a model')}});
 const lifecycle=new MemoryLifecycle(store,()=>true,Date.now,executor);
 t.after(async()=>{await lifecycle.close();await pipeline.close();await executor.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 const {ids}=await seedMemoryControlBacklog({store,sources,pipeline,grants});
 const control=createMemoryControl({store,pipeline,lifecycle,executor,publication:{pending:()=>0}});
 const began=performance.now();
 assert.deepEqual(await control.counts(),{queued:540,running:0,checkpointed:0,resultUnknown:0});
 const elapsed=performance.now()-began;
 assert.ok(elapsed<1000,`Reading automatic state blocked the event loop for ${elapsed.toFixed(0)} ms with 540 jobs`);
 const status=async (id:string,value:string)=>await store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb($1::text)) WHERE id=$2", [value,id]);
 const batchStatus=async (id:string,value:string)=>await store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb($1::text)) WHERE job_id=$2", [value,id]);
 await status(ids[0],'running');
 await batchStatus(ids[1],'running'); // Queued job with an admitted batch projects running.
 await status(ids[2],'paused');await store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('completed'::text)) WHERE id=(SELECT id FROM memory_batches WHERE job_id=$1 ORDER BY idx LIMIT 1)", [ids[2]]);
 await status(ids[3],'completed');await batchStatus(ids[3],'completed');
 await status(ids[4],'cancelled');
 await status(ids[5],'superseded');await batchStatus(ids[5],'superseded'); // A superseded job is terminal and excluded from active/queued counts.
 await status(ids[7],'completed');await batchStatus(ids[7],'completed');await store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('failed'::text)) WHERE id=(SELECT id FROM memory_batches WHERE job_id=$1 ORDER BY idx LIMIT 1)", [ids[7]]);
 await status(ids[8],'waiting_for_model');await status(ids[9],'waiting_for_input');await status(ids[10],'pausing');await status(ids[11],'failed');
 await store.db.run('UPDATE memory_input_authorizations SET revoked_at=now() WHERE job_id=$1', [ids[6]]);
 // Multiple receipt claims for the same job count once.
 await store.db.transaction(async()=>{await grants.receive({sourceId:'generated',inputKey:'duplicate-claim',scope:DEFAULT_MEMORY_INPUT_SCOPE});assert.equal(await grants.claim('generated','duplicate-claim',ids[0]),true);});
 assert.deepEqual(await control.counts(),{queued:532,running:2,checkpointed:2,resultUnknown:0});
 const rollback=new Error('generated rollback');
 await assert.rejects(store.db.transaction(async()=>{
 await status(ids[0],'completed');await batchStatus(ids[0],'completed');
 assert.deepEqual(await control.counts(),{queued:532,running:1,checkpointed:2,resultUnknown:0});
 throw rollback;
 }),error=>error===rollback);
 assert.deepEqual(await control.counts(),{queued:532,running:2,checkpointed:2,resultUnknown:0},'a rolled-back batch transition cannot change control counts');
 t.diagnostic(`540 jobs, 261 frozen ranges per job: automatic state ${elapsed.toFixed(0)} ms`);
});
