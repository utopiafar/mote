import {randomBytes} from 'node:crypto';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore,testDatabaseUrl} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EvidenceStore as Store,StoreError} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {ExecutionFailure} from '../src/execution-engine.js';
import {EXECUTION_POLICIES} from '../src/execution-policy.js';
import {MemoryPhaseOutputs,pruneCompletedMemoryPhaseOutputs} from '../src/memory-phase-outputs.js';

async function fixture(t:import('node:test').TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-phase-output-')),store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const record=await publishMemorySource(sources,'generated',{externalId:'one',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated',kind:'file',layer:'original',text:'Generated original for phase recovery.'});
 const pipeline=new MemoryPipeline({store,memories,admission,models:{model:()=> 'generated',configured:()=>true},phases:{query:async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:'generated'})}});
 const job=await pipeline.create({evidenceIds:[record.id]}),batch=job.batches[0],engine=pipeline.engine,outputs=new MemoryPhaseOutputs(store,engine);
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 return {store,engine,outputs,pipeline,jobId:job.id,batchId:batch.id,record};
}

test('a single-attempt coordinator can complete a three-attempt child and retain a full large committed output',async t=>{
 const f=await fixture(t);let calls=0,received:unknown;
 const expected={answer:'Generated long output 🌱 '.repeat(30000)+' EXACT COMPLETE TAIL',receipts:[{id:f.record.id,offset:0,length:25}]};
 assert.ok(Buffer.byteLength(JSON.stringify(expected))>512*1024);
 f.engine.register({kind:'generated-parent',pool:'generated-parent',concurrency:()=>1,policy:EXECUTION_POLICIES.control,validate:()=>true,
  execute:(_step,signal)=>f.outputs.run({batchId:f.batchId,jobId:f.jobId,phase:'extract',inputHash:'generated-large',generation:'frozen',signal,validate:()=>true,assertCommit:()=>{},execute:async()=>{if(++calls<3)throw new ExecutionFailure('transient','provider_network',0);return expected;}}),commit:(_step,result)=>{received=result;}});
 const id=await f.engine.enqueue('generated-parent','generated-parent',{});await f.engine.drain([id]);assert.equal(calls,3);assert.deepEqual(received,expected);assert.equal((await f.engine.get(id))!.attempts,1);
 const child=f.outputs.id(f.batchId,'extract','generated-large');assert.equal((await f.engine.get(child))!.state,'succeeded');assert.equal((await f.engine.get(child))!.attempts,3);
 await f.engine.retry(id,true);await f.engine.drain([id]);assert.equal(calls,3);assert.deepEqual(received,expected);
 await f.store.logicalBytes();const saved=await f.store.db.get(`SELECT metadata_json,pg_column_size(d) AS bytes
   FROM memory_phase_drafts d WHERE id=$1`,['mpo:'+child]);
 assert.deepEqual(JSON.parse(saved!.metadata_json.private),expected);
 assert.equal(await f.store.tableBytes('memory_phase_drafts'),saved!.bytes,'the complete committed output is metered including PostgreSQL compression');
});

test('PostgreSQL disk-full phase rejection preserves the earlier checkpoint and cancellation releases its accounted bytes',async t=>{
 const f=await fixture(t),payload={answer:randomBytes(600*1024).toString('base64')};
 const run=(phase:'extract'|'review')=>f.outputs.run({batchId:f.batchId,jobId:f.jobId,phase,inputHash:'generated-quota-'+phase,generation:'frozen',signal:new AbortController().signal,validate:()=>true,assertCommit:()=>{},execute:async()=>payload});
 await run('extract');const extractId=f.outputs.id(f.batchId,'extract','generated-quota-extract');
 await f.store.logicalBytes();const accounted=await f.store.tableBytes('memory_phase_drafts');assert.ok(accounted>512*1024);
 // PostgreSQL SQLSTATE 53100 replaces the SQLite page cap. Refuse
 // the actual phase insert in the transaction that completes its step.
 await f.store.db.exec(`CREATE FUNCTION generated_full() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN RAISE EXCEPTION 'Generated disk full' USING ERRCODE='53100'; END $$;
   CREATE TRIGGER reject_review BEFORE INSERT ON memory_phase_drafts
   FOR EACH ROW WHEN (NEW.revision='review') EXECUTE FUNCTION generated_full()`);
 await assert.rejects(run('review'),error=>error instanceof ExecutionFailure&&error.code==='storage_full');
 const reviewId=f.outputs.id(f.batchId,'review','generated-quota-review');assert.equal((await f.engine.get(reviewId))!.state,'blocked');assert.equal(await f.outputs.read(reviewId,'generated-quota-review'),undefined);
 assert.deepEqual(await f.outputs.read(extractId,'generated-quota-extract'),payload);assert.equal(await f.store.tableBytes('memory_phase_drafts'),accounted);
 await f.store.db.exec('DROP TRIGGER reject_review ON memory_phase_drafts; DROP FUNCTION generated_full()');await f.pipeline.cancel(f.jobId);assert.equal(await f.outputs.read(extractId,'generated-quota-extract'),undefined);
 assert.equal(await f.store.tableBytes('memory_phase_drafts'),0,'real cancellation deletes the checkpoint and its transactional ledger charge');
});

for(const corruption of ['missing','corrupt'] as const)test(`a succeeded phase with ${corruption} output fails closed instead of calling its model again`,async t=>{
 const f=await fixture(t);let calls=0;
 const run=()=>f.outputs.run({batchId:f.batchId,jobId:f.jobId,phase:'review' as const,inputHash:'generated-durable',generation:'frozen',signal:new AbortController().signal,validate:()=>true,assertCommit:()=>{},execute:async()=>{calls++;return {answer:'Generated complete output'};}});
 await run();const child=f.outputs.id(f.batchId,'review','generated-durable');
 if(corruption==='missing')await f.store.db.run('DELETE FROM memory_phase_drafts WHERE id=$1', ['mpo:'+child]);
 else await f.store.db.run("UPDATE memory_phase_drafts SET metadata_json=jsonb_set(metadata_json,'{private}',to_jsonb('invalid JSON'::text)) WHERE id=$1", ['mpo:'+child]);
 await assert.rejects(run(),error=>error instanceof ExecutionFailure&&error.category==='permanent'&&error.code===`memory_phase_output_${corruption==='missing'?'missing':'invalid'}`);
 assert.equal(calls,1);assert.equal((await f.engine.get(child))!.state,'succeeded');
});

test('output and success commit atomically, and cancellation removes the committed private checkpoint',async t=>{
 const f=await fixture(t);let allow=false,calls=0;
 const run=()=>f.outputs.run({batchId:f.batchId,jobId:f.jobId,phase:'extract' as const,inputHash:'generated-atomic',generation:'frozen',signal:new AbortController().signal,validate:()=>true,assertCommit:()=>{if(!allow)throw new StoreError('Generated storage unavailable',507);},execute:async()=>{calls++;return {answer:'Generated private output'};}});
 await assert.rejects(run());const child=f.outputs.id(f.batchId,'extract','generated-atomic');assert.equal((await f.engine.get(child))!.state,'blocked');assert.equal((await f.engine.get(child))!.error,'storage_full');assert.equal(await f.outputs.read(child,'generated-atomic'),undefined);
 allow=true;await f.engine.retry(child,true);await run();assert.equal((await f.engine.get(child))!.state,'succeeded');assert.equal(calls,2);
 await f.pipeline.cancel(f.jobId);assert.equal(await f.outputs.read(child,'generated-atomic'),undefined);
});

for(const boundary of ['before-commit','after-commit'] as const)test(`actual process loss ${boundary} only reuses durably committed phase output`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-phase-crash-')),callsFile=join(directory,'generated-calls');
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const source=`
 import {appendFileSync} from 'node:fs';
 import {EvidenceStore as Store} from ${JSON.stringify(new URL('../src/evidence-store.ts',import.meta.url).href)};
 import {SourceStore} from ${JSON.stringify(new URL('../src/sources.ts',import.meta.url).href)};
 import {memorySource,publishMemorySource} from ${JSON.stringify(new URL('./fixtures/memory-source.ts',import.meta.url).href)};
 import {MemoryPipeline} from ${JSON.stringify(new URL('../src/memory-pipeline.ts',import.meta.url).href)};
 import {MemoryPhaseOutputs,pruneCompletedMemoryPhaseOutputs} from ${JSON.stringify(new URL('../src/memory-phase-outputs.ts',import.meta.url).href)};
 const store=await Store.open(${JSON.stringify(directory)},{databaseUrl:${JSON.stringify(await testDatabaseUrl(directory))}}),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const record=await publishMemorySource(sources,'generated',{externalId:'one',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated',kind:'file',layer:'original',text:'Generated process recovery original.'});
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>({answer:'{}',citations:[],trace:[],runId:'unused'})}});
 const job=await pipeline.create({evidenceIds:[record.id]}),outputs=new MemoryPhaseOutputs(store,pipeline.engine);
 await outputs.run({batchId:job.batches[0].id,jobId:job.id,phase:'extract',inputHash:'generated-crash',generation:'frozen',signal:new AbortController().signal,validate:()=>true,assertCommit:()=>{},execute:async()=>{appendFileSync(${JSON.stringify(callsFile)},'call\\n');if(${JSON.stringify(boundary)}==='before-commit')process.exit(23);return {answer:'Complete committed response',runId:'generated-original'};}});
 process.exit(24);`;
 const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',source],{encoding:'utf8',timeout:15000});
 assert.equal(child.status,boundary==='before-commit'?23:24,child.stderr);
 const store=await openTestStore(directory),{memories,admission}=memorySource(new SourceStore(store)),pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>({answer:'{}',citations:[],trace:[],runId:'unused'})}});
 t.after(async()=>{await pipeline.close();await store.close();});
 const batch=(await store.db.get('SELECT id,job_id FROM memory_batches'))!,outputs=new MemoryPhaseOutputs(store,pipeline.engine);let recoveryCalls=0;
 // The elapsed lease is controlled after the actual process has exited.
 await store.db.run("UPDATE jobs SET lease_until=0 WHERE state='running'");
 const result=await outputs.run({batchId:String(batch.id),jobId:String(batch.job_id),phase:'extract',inputHash:'generated-crash',generation:'frozen',signal:new AbortController().signal,validate:()=>true,assertCommit:()=>{},execute:async()=>{recoveryCalls++;return {answer:'Complete committed response',runId:'generated-recovery'};}});
 assert.equal(readFileSync(callsFile,'utf8'),'call\n');assert.equal(recoveryCalls,boundary==='before-commit'?1:0);assert.equal(result.runId,boundary==='before-commit'?'generated-recovery':'generated-original');
});


test('retiring a sibling original preserves an independently authorized successful checkpoint through storage restart',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-phase-siblings-'));let store:Store,pipeline:MemoryPipeline,outputs:MemoryPhaseOutputs,calls=0;
 const open=async ()=>{store=await openTestStore(directory);pipeline=new MemoryPipeline({store,...memorySource(new SourceStore(store)),models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>{throw Error('Checkpoint replay must not call a model');},review:async()=>{throw Error('Checkpoint replay must not call independent review');}}});outputs=new MemoryPhaseOutputs(store,pipeline.engine);};
 await open();t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 const sources=new SourceStore(store);await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const originals=[];for(const externalId of ['retained','retired'])originals.push(await publishMemorySource(sources,'generated',{externalId,revision:'1',text:('Generated independent '+externalId+' original. ').padEnd(240,'x'),observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'original'}));
 const job=await pipeline.create({evidenceIds:originals.map(record=>record.id),batchCharacters:256,workPackage:{id:'generated-independent',goal:'Inspect the independently selected originals',instruction:'Preserve independent original authority.'}});
 assert.equal(job.batches.length,2);const kept=job.batches.find(batch=>batch.evidenceRanges[0].id===originals[0].id)!,retired=job.batches.find(batch=>batch.id!==kept.id)!;
 const payload={answer:'Complete independent generated result',runId:'generated-retained-run',receipts:[{id:originals[0].id,offset:0,length:240}]};
 const run=()=>outputs.run({batchId:kept.id,jobId:job.id,phase:'extract' as const,inputHash:'generated-independent',generation:'frozen',signal:new AbortController().signal,validate:async ()=>await store.isCurrentEvidence(originals[0].originalId),assertCommit:async ()=>assert.ok(await store.isCurrentEvidence(originals[0].originalId)),execute:async()=>{calls++;return payload;}});
 assert.deepEqual(await run(),payload);const stepId=outputs.id(kept.id,'extract','generated-independent'),before=await store.db.get(`SELECT content_text input_hash,metadata_json->>'output_hash' AS output_hash,metadata_json FROM memory_phase_drafts WHERE id=$1`, ['mpo:'+stepId]);
 await store.invalidateMemoryEvidence(originals[1].id);
 assert.equal(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [retired.id]))!.json)).status,'superseded');
 assert.equal((await store.db.get("SELECT json->'privateRetired' retired FROM memory_jobs WHERE id=$1", [job.id]))!.retired,true);
 assert.deepEqual(await outputs.read(stepId,'generated-independent'),payload,'shared package prose retirement does not revoke independent batch output');
 await pipeline.close();await store.close();await open();
 await pruneCompletedMemoryPhaseOutputs(store.db);
 assert.equal(await outputs.findSharedExtraction('generated-independent'),undefined);
 assert.deepEqual(await store.db.get(`SELECT content_text input_hash,metadata_json->>'output_hash' AS output_hash,metadata_json FROM memory_phase_drafts WHERE id=$1`, ['mpo:'+stepId]),before,'the complete private checkpoint and hashes survive a real storage restart');
 assert.deepEqual(await run(),payload);assert.equal(calls,1,'restart reuses the successful independent phase');
});

for(const action of ['cancel','delete'] as const)test(`a held phase cannot restore private output after real ${action}`,async t=>{
 const f=await fixture(t);let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
 t.after(()=>release());
 const pending=f.outputs.run({batchId:f.batchId,jobId:f.jobId,phase:'extract',inputHash:'generated-late-'+action,generation:'frozen',signal:new AbortController().signal,validate:()=>true,assertCommit:()=>{},execute:async()=>{entered();await held;return {answer:'Generated late private result'};}});
 const rejected=assert.rejects(pending);await started;
 if(action==='cancel')await f.pipeline.cancel(f.jobId);else assert.equal((await f.store.delete(f.record.originalId)).deleted,1);
 release();await rejected;
 const child=f.outputs.id(f.batchId,'extract','generated-late-'+action);assert.notEqual((await f.engine.get(child))!.state,'succeeded');
 assert.equal(await f.outputs.read(child,'generated-late-'+action),undefined);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_phase_drafts WHERE item_id=$1', [f.batchId]))!.n,0,'late private output never revives after authority retirement');
});
