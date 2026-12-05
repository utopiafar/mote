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
  function open(){
    store=new Store(join(directory,'vault'));memories=new MemoryStore(store);
    pipeline=new MemoryPipeline({store,memories,requireAdmission:true,
      models:{model:()=> 'generated-model',configured:()=>true},phases:{
      query:async input=>{extractCalls++;return {runId:randomUUID(),answer:generatedMemoryOutput(input,[]),citations:[],trace:[]};},
      review:async(input,draft)=>reviewMemory(input,draft,async reviewInput=>{
        reviewCalls++;assert.equal(reviewInput.traceContext?.phase,'review');
        const members=(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members,record=memories.readEvidence([originalId])[0];
        return {runId:randomUUID(),answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'needs_owner_input',candidateIndexes:[],question:{prompt:'Are you the speaker describing the generated telescope?',choices:[],reason:'The generated original does not establish owner correspondence.',evidence:[{id:member.id,quote:record.ocrText}]}})),...fixtureMemoryCapacity(input)}),citations:[{id:originalId,capturedAt:record.capturedAt,appName:record.appName,excerpt:record.ocrText}],trace:[]};
      })}});
    questions=new OwnerQuestions(store);
    disposeQuestions=installMemoryOwnerQuestions({questions,continuations:createMemoryOwnerContinuations(pipeline),materials:new MaterialStore(store),store,query:async()=>{throw Error('No owner question or reply can be created without its published Material');}});
  }
  async function close(){disposeQuestions();await pipeline.close();store.close();}
  open();originalId=randomUUID();
  await store.ingest({id:originalId,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'message',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,appId:'generated',appName:'Generated',ocrText:'Generated speaker: I use a silver telescope.',privacy:{excluded:false,redacted:false,mode:'none'}});
  t.after(async()=>{await close();await rm(directory,{recursive:true,force:true});});
  const phaseCheckpoints=(batchId:string)=>{const outputs=new MemoryPhaseOutputs(store,pipeline.engine);return store.db.prepare('SELECT step_id,phase,input_hash,output_hash FROM memory_phase_outputs WHERE batch_id=? ORDER BY phase').all(batchId).map(row=>({...row,state:pipeline.engine.get(String(row.step_id))!.state,output:outputs.read<any>(String(row.step_id),String(row.input_hash))}));};
  return {phaseCheckpoints,get store(){return store;},get memories(){return memories;},get pipeline(){return pipeline;},calls:()=>({extractCalls,reviewCalls}),create:()=>pipeline.create({evidenceIds:[originalId]}),restart:async()=>{await close();open();}};
}

test('raw-original reviewed owner question remains blocked and durable across restart and retry',async t=>{
  const f=await fixture(t),job=f.create(),blocked=await f.pipeline.run(job.id),batchId=job.batches[0].id;
  assert.equal(blocked.status,'waiting_for_input');assert.equal(blocked.errorCode,'memory_owner_material_required');
  assert.equal(f.pipeline.engine.get(batchId)!.state,'blocked');assert.equal(f.pipeline.engine.get(batchId)!.error,'memory_owner_material_required');
  const checkpoints=f.phaseCheckpoints(batchId);assert.deepEqual(checkpoints.map(row=>[row.phase,row.state]),[['extract','succeeded'],['review','succeeded']]);
  const output=checkpoints[1].output,coverage=JSON.parse(output.result.answer).coverage;
  assert.equal(output.reviewReceipt.decision,'independent');assert.equal(output.reviewReceipt.reviewRunId,output.result.runId);assert.equal(coverage[0].state,'needs_owner_input');assert.ok(coverage[0].question);
  assert.deepEqual(f.calls(),{extractCalls:1,reviewCalls:1});
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM owner_questions').get()!.n,0);
  assert.equal(f.memories.list().length,0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_checkpoints').get()!.n,0);
  await f.restart();assert.deepEqual(f.phaseCheckpoints(batchId),checkpoints,'restart preserves the extraction proposal and independent review');
  const retried=await f.pipeline.retry(job.id);
  assert.equal(retried.status,'waiting_for_input');assert.equal(retried.errorCode,'memory_owner_material_required');
  assert.deepEqual(f.phaseCheckpoints(batchId),checkpoints,'retry preserves checkpoint hashes, independent verdict and exact unanswered question');
  assert.deepEqual(f.calls(),{extractCalls:1,reviewCalls:1},'retry reuses approved output without repeating model work');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM owner_questions').get()!.n,0);
  assert.equal(f.memories.list().length,0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_checkpoints').get()!.n,0);
});
