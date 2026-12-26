import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryCapacity,generatedMemoryOutput} from './fixtures/memory-planning.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {MemoryPhaseOutputs} from '../src/memory-phase-outputs.js';
import {MaterialStore} from '../src/materials.js';
import {OwnerQuestions} from '../src/owner-questions.js';
import {installMemoryOwnerQuestions} from '../src/memory-owner-questions.js';
import {createMemoryOwnerContinuations} from '../src/plugins/memory-phase-pipeline.js';
import {reviewMemory} from '../src/memory-review.js';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';

async function fixture(t:TestContext){
  const directory=await mkdtemp(join(tmpdir(),'mote-owner-material-prerequisite-'));
  let extractCalls=0,reviewCalls=0,originalId='';
  let store:Store,memories:MemoryStore,pipeline:MemoryPipeline,questions:OwnerQuestions,disposeQuestions:()=>void;
  async function open(){
    store=await openTestStore(join(directory,'vault'));memories=new MemoryStore(store);
    pipeline=new MemoryPipeline({store,memories,
      models:{model:()=> 'generated-model',configured:()=>true},phases:{
      query:async input=>{extractCalls++;return {runId:randomUUID(),answer:generatedMemoryOutput(input,[]),citations:[],trace:[]};},
      review:async(input,draft)=>reviewMemory(input,draft,async reviewInput=>{
        reviewCalls++;assert.equal(reviewInput.traceContext?.phase,'review');
        const members=(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members,record=(await memories.readEvidence([originalId]))[0];
        return {runId:randomUUID(),answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'needs_owner_input',candidateIndexes:[],question:{prompt:'Are you the speaker describing the generated telescope?',choices:[],reason:'The generated original does not establish owner correspondence.',evidence:[{id:member.id,quote:record.ocrText}]}})),...fixtureMemoryCapacity(input)}),citations:[{id:originalId,capturedAt:record.capturedAt,appName:record.appName,excerpt:record.ocrText}],trace:[]};
      })}});
    questions=new OwnerQuestions(store);
    disposeQuestions=await installMemoryOwnerQuestions({questions,continuations:createMemoryOwnerContinuations(pipeline),materials:new MaterialStore(store),store,query:async()=>{throw Error('No owner question or reply can be created without its published Material');}});
  }
  async function close(){disposeQuestions();await pipeline.close();await store.close();}
  await open();originalId=randomUUID();
  await store.ingest({id:originalId,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'message',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,appId:'generated',appName:'Generated',ocrText:'Generated speaker: I use a silver telescope.',privacy:{excluded:false,redacted:false,mode:'none'}});
  t.after(async()=>{await close();await rm(directory,{recursive:true,force:true});});
  const phaseCheckpoints=async (batchId:string)=>{const outputs=new MemoryPhaseOutputs(store,pipeline.engine);return await Promise.all((await store.db.all(`SELECT substr(id,5) AS step_id,revision AS phase,content_text AS input_hash,metadata_json->>'output_hash' AS output_hash
    FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 ORDER BY revision`, [batchId])).map(async row=>({...row,state:(await pipeline.engine.get(String(row.step_id)))!.state,output:await outputs.read<any>(String(row.step_id),String(row.input_hash))})));};
  return {phaseCheckpoints,get store(){return store;},get memories(){return memories;},get pipeline(){return pipeline;},calls:()=>({extractCalls,reviewCalls}),create:async ()=>await pipeline.create({evidenceIds:[originalId]}),restart:async()=>{await close();await open();}};
}

test('raw-original reviewed owner question remains blocked and durable across restart and retry',async t=>{
  const f=await fixture(t),job=await f.create(),blocked=await f.pipeline.run(job.id),batchId=job.batches[0].id;
  assert.equal(blocked.status,'waiting_for_input');assert.equal(blocked.errorCode,'memory_owner_material_required');
  assert.equal((await f.pipeline.engine.get(batchId))!.state,'blocked');assert.equal((await f.pipeline.engine.get(batchId))!.error,'memory_owner_material_required');
  const checkpoints=await f.phaseCheckpoints(batchId);assert.deepEqual(checkpoints.map(row=>[row.phase,row.state]),[['extract','succeeded'],['review','succeeded']]);
  const output=checkpoints[1].output,coverage=JSON.parse(output.result.answer).coverage;
  assert.equal(output.reviewReceipt.decision,'independent');assert.equal(output.reviewReceipt.reviewRunId,output.result.runId);assert.equal(coverage[0].state,'needs_owner_input');assert.ok(coverage[0].question);
  assert.deepEqual(f.calls(),{extractCalls:1,reviewCalls:1});
  assert.equal((await f.store.db.get('SELECT count(*) n FROM owner_questions'))!.n,0);
  assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
  await f.restart();assert.deepEqual(await f.phaseCheckpoints(batchId),checkpoints,'restart preserves the extraction proposal and independent review');
  const retried=await f.pipeline.retry(job.id);
  assert.equal(retried.status,'waiting_for_input');assert.equal(retried.errorCode,'memory_owner_material_required');
  assert.deepEqual(await f.phaseCheckpoints(batchId),checkpoints,'retry preserves checkpoint hashes, independent verdict and exact unanswered question');
  assert.deepEqual(f.calls(),{extractCalls:1,reviewCalls:1},'retry reuses approved output without repeating model work');
  assert.equal((await f.store.db.get('SELECT count(*) n FROM owner_questions'))!.n,0);
  assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});
