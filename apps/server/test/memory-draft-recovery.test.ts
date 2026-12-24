import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProviderFailure,type QueryResult} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline,type MemoryPipelineOptions} from '../src/memory-pipeline.js';
import {reviewMemory} from '../src/memory-review.js';

async function fixture(t:TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-draft-recovery-'));let store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);
 await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const originals=[];
 for(const externalId of ['one','two'])originals.push(await publishMemorySource(sources,'generated',{externalId,revision:'1',text:'I enjoyed making a bowl.',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'}));
 const ids=originals.map(r=>r.id),draft:QueryResult={runId:'original-extraction',answer:JSON.stringify({memories:[{title:'Making a bowl',statement:`The owner enjoyed making a bowl [${ids[0]}]`,uncertainty:'A single experience',admission:{layer:'memory',attribution:'user',reason:'An expressed personal experience',scope:'This occasion'},evidenceIds:[ids[0]],evidence:[{id:ids[0],quote:'I enjoyed making a bowl.'}]}]}),citations:[{id:ids[0],capturedAt:'2026-09-01T00:00:00Z',appName:'Generated',excerpt:'I enjoyed making a bowl.'}],trace:[]};
 let extracts=0,reviews=0,failReview=true,config='one',skillVersion='generated-v1',reviewHook:(()=>Promise<void>)|undefined;
 const options=():MemoryPipelineOptions=>({store,memories,admission:materialAdmission,models:{configured:()=>true,model:()=> 'fixture',configuration:()=>({owner:'models',fingerprint:config,revision:1,profileId:'generated',provider:'fixture',model:'fixture'})},phases:{skillVersion,query:async input=>{extracts++;return fixtureMemoryWorkResult(input,{...draft,runId:'extraction-'+extracts});},review:(input,result)=>reviewMemory(input,result,async reviewInput=>{reviews++;await reviewHook?.();if(failReview)throw new ProviderFailure({category:'permanent',code:'provider_timeout',retryAfterMs:0});return fixtureMemoryWorkResult(reviewInput,{...result,runId:'review-'+reviews});})}});
 let pipeline=new MemoryPipeline(options());
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 return {ids,originals,draft,get store(){return store;},get sources(){return sources;},get memories(){return memories;},get pipeline(){return pipeline;},counts:()=>({extracts,reviews}),succeed(){failReview=false;reviewHook=undefined;},holdReview(){let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),held=new Promise<void>(resolve=>release=resolve);reviewHook=()=>{enter();return held;};return {entered,release};},configuration(value:string){config=value;},policy(value:string){skillVersion=value;},async restart(){await pipeline.close();await store.close();store=await openTestStore(directory);sources=new SourceStore(store);({memories,admission:materialAdmission}=memorySource(sources));pipeline=new MemoryPipeline(options());}};
}

test('review timeout resumes a validated draft across a vault restart without splitting or re-extracting',async t=>{
 const f=await fixture(t),job=await f.pipeline.create({evidenceIds:f.ids}),failed=await f.pipeline.run(job.id);
 assert.equal(job.workContract,'range-evaluation@1');assert.equal(job.recipes,undefined,'The raw entry point must not acquire an old recipe binding');
 assert.equal(failed.status,'failed');assert.equal(failed.batches[0].phase,'review');assert.equal((await f.memories.list()).length,0);
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 assert.ok(!JSON.stringify(await f.pipeline.get(job.id)).includes('making a bowl'),'Unreviewed text is not public job state');
 await f.restart();f.succeed();const done=await f.pipeline.retry(job.id);
 assert.equal(done.status,'completed');assert.equal(done.totalBatches,1);assert.deepEqual(f.counts(),{extracts:1,reviews:2});
 const memory=await f.memories.get(done.memoryIds[0]);assert.equal(memory.status,'published');assert.equal(memory.reviewReceipt?.draftRunId,'extraction-1');assert.equal(memory.reviewReceipt?.decision,'independent');
 assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,0,'successful publication retires the private phase bodies');
});

test('changed model configuration discards the saved draft before explicit retry',async t=>{
 const f=await fixture(t),job=await f.pipeline.create({evidenceIds:f.ids});await f.pipeline.run(job.id);
 f.configuration('two');f.succeed();assert.equal((await f.pipeline.retry(job.id)).status,'completed');assert.deepEqual(f.counts(),{extracts:2,reviews:2});
});

test('a changed extraction policy regenerates after restart instead of admitting the old draft',async t=>{
 const f=await fixture(t),job=await f.pipeline.create({evidenceIds:f.ids});await f.pipeline.run(job.id);
 f.policy('generated-v2');await f.restart();f.succeed();assert.equal((await f.pipeline.retry(job.id)).status,'completed');assert.deepEqual(f.counts(),{extracts:2,reviews:2});
});

test('shutdown during review resumes only review; a late old response cannot write after restart',async t=>{
 const f=await fixture(t),held=f.holdReview(),job=await f.pipeline.create({evidenceIds:f.ids}),running=f.pipeline.run(job.id);
 await held.entered;assert.equal((await f.memories.list()).length,0);f.succeed();await f.restart();await running;
 const done=await f.pipeline.run(job.id);assert.equal(done.status,'completed');assert.deepEqual(f.counts(),{extracts:1,reviews:2});
 held.release();await new Promise(resolve=>setImmediate(resolve));assert.equal((await f.memories.list()).length,1);
 assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,0,'successful publication retires the private phase bodies');
});

for(const mutation of ['delete','revise','cancel'] as const)test(`${mutation} purges private phase output text and cannot publish it`,async t=>{
 const f=await fixture(t),job=await f.pipeline.create({evidenceIds:f.ids});await f.pipeline.run(job.id);
 assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND revision='extract'"))!.n,1);
 if(mutation==='delete')await f.store.delete(f.originals[1].originalId);
 else if(mutation==='revise')await f.sources.upsert('generated',{externalId:'two',revision:'2',text:'A corrected generated record.',observedAt:'2026-09-02T00:00:00Z',kind:'file',layer:'original'});
 else await f.pipeline.cancel(job.id);
 assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,0);assert.equal((await f.memories.list()).length,0);
});
