import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {createMemoryPhasePipeline,type MemoryPhasePipelineOptions} from '../src/plugins/memory-phase-pipeline.js';

const config={owner:'models' as const,fingerprint:'generated-fixed-pin',revision:1,profileId:'generated-profile',provider:'generated',model:'generated-model'};

function resultFor(record:{id:string;ocrText:string;capturedAt:string;appName?:string},runId:string):QueryResult{
  const quote=record.ocrText.slice(0,Math.min(48,record.ocrText.length));
  return {answer:JSON.stringify({memories:[{title:'Generated reviewed decision',statement:`Generated fixture retains the selected decision [${record.id}]`,uncertainty:'Generated fixture only',admission:{layer:'memory',reason:'Generated fixture selection',scope:'This generated fixture only',attribution:'observed'},evidenceIds:[record.id],evidence:[{id:record.id,quote}]}]}),citations:[{id:record.id,capturedAt:record.capturedAt,appName:record.appName??'Generated',excerpt:quote}],trace:[],runId};
}

async function source(t:test.TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-phase-plugin-')),store=new Store(directory),sources=new SourceStore(store);
  t.after(()=>{if(store.db.isOpen)store.close();rmSync(directory,{recursive:true,force:true});});
  sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
  const receipt=await sources.upsert('generated',{externalId:'one',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated',kind:'file',layer:'original',text:'Generated original for an independent Memory phase.'});
  const record=store.evidence([receipt.id])[0]!;
  return {directory,store,sources,record};
}

function phaseOptions(store:Store,memories:MemoryStore,engine:ExecutionEngine,query:(input:QueryInput)=>Promise<QueryResult>):MemoryPhasePipelineOptions{
  return {store,memories,executor:engine,requireAdmission:true,models:{configuration:()=>config,model:()=>config.model,configured:()=>true},phases:{query:async input=>fixtureMemoryResult(memories,await query(input),input.evidenceRanges,input)}} as MemoryPhasePipelineOptions;
}
function reviewed(memories:MemoryStore,record:{id:string;ocrText:string;capturedAt:string;appName?:string},runId:string){
  return async(input:QueryInput)=>fixtureMemoryResult(memories,resultFor(record,runId),input.evidenceRanges,input);
}

test('local publication consumes the exact range, required admission, fixed pin and independent review verdict',async t=>{
  const {store,record}=await source(t),memories=new MemoryStore(store),engine=new ExecutionEngine(store);
  t.after(()=>engine.close());
  let reviewInput:QueryInput|undefined;
  const platform=createMemoryPhasePipeline({
    pipeline:phaseOptions(store,memories,engine,async()=>resultFor(record,'generated-extract')),
    review:{query:async input=>{reviewInput=input;return fixtureMemoryResult(memories,resultFor(record,'generated-independent-review'),input.evidenceRanges,input);},deletions:memories.deletions},
  });
  t.after(()=>platform.close());
  platform.prepare();platform.start();
  const job=await platform.pipeline.run(platform.pipeline.create({evidenceIds:[record.id]}).id);
  assert.equal(job.status,'completed',JSON.stringify(job));
  assert.equal(reviewInput?.traceContext?.phase,'review');
  const memory=memories.get(job.memoryIds[0]!);
  assert.equal(memory.status,'published');
  assert.equal(memory.reviewReceipt?.decision,'independent');
  assert.equal(memory.reviewReceipt?.draftRunId,'generated-extract');
  assert.equal(memory.reviewReceipt?.reviewRunId,'generated-independent-review');
});

test('quiesce refuses new reviews, stop fences a held review, re-enable resumes the fixed pin and restart keeps the accepted result',async t=>{
  const {directory,store,record}=await source(t),memories=new MemoryStore(store),engine=new ExecutionEngine(store);
  let currentStore=store,currentMemories=memories,currentEngine=engine;
  let platform=createMemoryPhasePipeline({pipeline:phaseOptions(store,memories,engine,async()=>resultFor(record,'generated-extract')),review:{query:reviewed(memories,record,'generated-review'),deletions:memories.deletions}});
  const close=async()=>{await platform.close();};
  t.after(async()=>{await close().catch(()=>{});await currentEngine.close().catch(()=>{});if(currentStore.db.isOpen)currentStore.close();rmSync(directory,{recursive:true,force:true});});
  platform.prepare();platform.start();
  const job=platform.pipeline.create({evidenceIds:[record.id]});
  platform.quiesce('disabled');
  assert.throws(()=>platform.pipeline.create({evidenceIds:[record.id]}),{statusCode:503});
  await assert.rejects(platform.pipeline.run(job.id),{statusCode:503});
  await assert.rejects(platform.review({question:'Generated new review',skill:'memory-extraction',responseMode:'memory-extraction',evidenceIds:[record.id],evidenceRanges:[{id:record.id,offset:0,length:8}],contextTime:'2026-10-01T00:00:00Z'} as QueryInput,resultFor(record,'generated-draft')),{statusCode:503});
  platform.start();
  const done=await platform.pipeline.run(job.id);
  assert.equal(done.status,'completed');
  assert.equal((await platform.pipeline.get(job.id)).batches[0]!.configuration?.fingerprint,config.fingerprint);

  // An explicit stop fences a held independent review before its late result.
  await close();
  await engine.close();store.close();
  currentStore=new Store(directory);currentMemories=new MemoryStore(currentStore);currentEngine=new ExecutionEngine(currentStore);
  const secondSources=new SourceStore(currentStore);
  const secondReceipt=await secondSources.upsert('generated',{externalId:'two',revision:'1',observedAt:'2026-10-02T00:00:00Z',title:'Generated second',kind:'file',layer:'original',text:'Generated second original for the stopped Memory phase.'});
  const secondRecord=currentStore.evidence([secondReceipt.id])[0]!;
  let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  platform=createMemoryPhasePipeline({
    pipeline:phaseOptions(currentStore,currentMemories,currentEngine,async()=>resultFor(secondRecord,'generated-extract')),
    review:{query:async input=>{entered();await held;return fixtureMemoryResult(currentMemories,resultFor(secondRecord,'generated-review'),input.evidenceRanges,input);},deletions:currentMemories.deletions},
  });
  platform.prepare();platform.start();
  const blocked=platform.pipeline.create({evidenceIds:[secondRecord.id]}),running=platform.pipeline.run(blocked.id);await started;
  const stopping=platform.stop('disabled');release();
  await stopping;
  const ended=await running;
  assert.equal(ended.memoryIds.length,0,'the held review result never advances the job');
  assert.equal(currentMemories.list().filter(memory=>memory.evidence?.some(span=>span.id===secondRecord.id)).length,0);
  assert.equal(currentStore.db.prepare('SELECT count(*) n FROM memory_checkpoints WHERE evidence_id=?').get(secondRecord.id)!.n,0);
  platform.prepare();platform.start();
  const late=platform.pipeline.create({evidenceIds:[secondRecord.id]});
  const again=await platform.pipeline.run(late.id);
  assert.equal(again.status,'completed');
  const saved=currentMemories.get(again.memoryIds[0]!);
  assert.equal(saved.reviewReceipt?.decision,'independent');
  assert.equal(saved.reviewReceipt?.reviewRunId,'generated-review');
  assert.equal((await platform.pipeline.get(late.id)).batches[0]!.configuration?.fingerprint,config.fingerprint);
});
