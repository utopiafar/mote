import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {ProviderFailure} from '@mote/shared';
import type {QueryInput} from '@mote/agent';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {reviewMemory} from '../src/memory-review.js';
import {generatedMemoryOutput} from './fixtures/memory-planning.js';

async function fixture(t:import('node:test').TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-phase-lifecycle-'));let store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);
 await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const record=await publishMemorySource(sources,'generated',{externalId:'one',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated',kind:'file',layer:'original',text:'Generated complete original for durable independent Memory phases.'});
 const state={extractCalls:0,reviewCalls:0,extractFailures:0,reviewFailures:0,retryAfterMs:0,extractAt:[] as number[],held:undefined as Promise<void>|undefined,entered:undefined as (()=>void)|undefined};
 const response=(input:QueryInput,runId:string)=>({answer:generatedMemoryOutput(input,[]),citations:[],trace:[],runId});
 const open=()=>new MemoryPipeline({store,memories,admission:materialAdmission,concurrency:()=>2,
  models:{configured:()=>true,model:()=> 'generated'},phases:{
  query:async input=>{state.extractCalls++;state.extractAt.push(Date.now());if(state.extractFailures-->0)throw new ProviderFailure({category:'transient',code:'provider_network',retryAfterMs:state.retryAfterMs});return response(input,'generated-extract-'+state.extractCalls);},
  review:(input,draft)=>reviewMemory(input,draft,async request=>{state.reviewCalls++;state.entered?.();if(state.held)await state.held;if(state.reviewFailures-->0)throw new ProviderFailure({category:'transient',code:'provider_network',retryAfterMs:0});return response(request,'generated-review-'+state.reviewCalls);})}});
 let pipeline=open();t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 return {get store(){return store;},get pipeline(){return pipeline;},get sources(){return sources;},state,record,directory,
  async restart(){await pipeline.close();await store.close();store=await openTestStore(directory);sources=new SourceStore(store);({memories,admission:materialAdmission}=memorySource(sources));pipeline=open();}};
}

test('extraction and independent review each receive three attempts without multiplying the parent budget',async t=>{
 const f=await fixture(t);f.state.extractFailures=2;f.state.reviewFailures=2;
 const job=await f.pipeline.run((await f.pipeline.create({evidenceIds:[f.record.id]})).id);assert.equal(job.status,'completed');assert.equal(f.state.extractCalls,3);assert.equal(f.state.reviewCalls,3);
 const children=await f.store.db.all("SELECT attempts,state FROM jobs WHERE kind LIKE 'memory.phase.%'");assert.equal(children.length,2);assert.ok(children.every(child=>child.attempts===3&&child.state==='succeeded'));
});

test('a runnable Memory batch defers owner-question validation until it can affect the job',async t=>{
 const f=await fixture(t),review=Promise.withResolvers<void>(),held=Promise.withResolvers<void>();
 let validations=0;
 f.pipeline.setOwnerQuestionHandler({create:()=>assert.fail('Only the pending question is needed'),pending:()=>{validations++;return true;}});
 f.state.entered=review.resolve;f.state.held=held.promise;
 const job=await f.pipeline.create({evidenceIds:[f.record.id]}),completion=f.pipeline.run(job.id);
 await review.promise;
 try{assert.equal((await f.pipeline.get(job.id)).status,'running');assert.equal(validations,0);}
 finally{held.resolve();}
 const result=await completion;
 assert.equal(result.status,'waiting_for_input');assert.equal(result.errorCode,'memory_owner_input_required');assert.ok(validations>0);
});

test('restart and owner retry preserve completed extraction and its independent receipt',async t=>{
 const f=await fixture(t);f.state.reviewFailures=3;
 const failed=await f.pipeline.run((await f.pipeline.create({evidenceIds:[f.record.id]})).id);assert.equal(failed.status,'failed');assert.equal(f.state.extractCalls,1);assert.equal(f.state.reviewCalls,3);
 assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,1);
 await f.restart();
 const availableAt=Math.max(...failed.batches.map(batch=>batch.availableAt??0));if(availableAt>Date.now())await new Promise(resolve=>setTimeout(resolve,availableAt-Date.now()+5));
 const automatic=await f.pipeline.retry(failed.id,false);assert.equal(automatic.status,'failed');assert.equal(f.state.reviewCalls,3);
 const completed=await f.pipeline.retry(failed.id);assert.equal(completed.status,'completed');assert.equal(f.state.extractCalls,1);assert.equal(f.state.reviewCalls,4);
 // A settled job keeps the independent receipt and purges both private bodies.
 const receipt=completed.batches[0].reviewReceipt!;
 assert.equal(receipt.draftRunId,'generated-extract-1');assert.equal(receipt.reviewRunId,'generated-review-4');assert.equal(receipt.decision,'independent');
 assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,0);
});

test('deletion during independent review removes extraction output and fences every late phase write',async t=>{
 const f=await fixture(t);let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve);f.state.entered=entered;f.state.held=new Promise<void>(resolve=>release=resolve);
 const job=await f.pipeline.create({evidenceIds:[f.record.id]}),running=f.pipeline.run(job.id);await started;
 try{assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,1);await f.store.delete(f.record.originalId);assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,0);}finally{release();}
 // Deletion supersedes the generation. No retry may reactivate it.
 const ended=await running;assert.equal(ended.status,'superseded');assert.equal(ended.batches[0].status,'superseded');assert.equal(ended.batches[0].errorCode,'evidence_deleted');assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,0);assert.equal(f.state.extractCalls,1);assert.equal(f.state.reviewCalls,1);
});

test('a child backoff and its consumed failure survive an actual Store restart',async t=>{
 const f=await fixture(t);f.state.extractFailures=1;f.state.retryAfterMs=250;
 const job=await f.pipeline.create({evidenceIds:[f.record.id]}),running=f.pipeline.run(job.id);
 let saved:{attempts:number;available_at:number}|undefined;
 for(const deadline=Date.now()+5000;Date.now()<deadline;){saved=await f.store.db.get("SELECT attempts,available_at FROM jobs WHERE kind LIKE 'memory.phase.%' AND state='waiting' AND attempts=1") as typeof saved;if(saved)break;await setImmediate();}
 assert.ok(saved);assert.equal(f.state.extractCalls,1);assert.ok(saved.available_at>f.state.extractAt[0]);
 await f.restart();await running;
 const retained=(await f.store.db.get("SELECT attempts,available_at FROM jobs WHERE kind LIKE 'memory.phase.%'"))!;
 assert.equal(retained.attempts,1);assert.equal(retained.available_at,saved.available_at);
 const recovering=f.pipeline.run(job.id);if(saved.available_at>Date.now())await new Promise(resolve=>setTimeout(resolve,saved.available_at-Date.now()+5));await f.pipeline.engine.tick();const completed=await recovering;assert.equal(completed.status,'completed');assert.equal(f.state.extractCalls,2);assert.ok(f.state.extractAt[1]>=saved.available_at);assert.equal(f.state.reviewCalls,1);
});
