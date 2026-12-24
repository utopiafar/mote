import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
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
  const directory=mkdtempSync(join(tmpdir(),'mote-phase-plugin-')),store=await openTestStore(directory),sources=new SourceStore(store);
  const cleanup=async()=>{await store.close();rmSync(directory,{recursive:true,force:true});};
  await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
  const receipt=await publishMemorySource(sources,'generated',{externalId:'one',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated',kind:'file',layer:'original',text:'Generated original for an independent Memory phase.'});
  const record=(await memorySource(sources).memories.readEvidence([receipt.id]))[0]!;
  return {directory,store,sources,record,cleanup};
}

function phaseOptions(store:Store,memories:MemoryStore,engine:ExecutionEngine,query:(input:QueryInput)=>Promise<QueryResult>):MemoryPhasePipelineOptions{
  return {store,memories,admission:memorySource(new SourceStore(store)).admission,executor:engine,models:{configuration:()=>config,model:()=>config.model,configured:()=>true},phases:{query:async input=>await fixtureMemoryResult(memories,await query(input),input.evidenceRanges,input)}} as MemoryPhasePipelineOptions;
}
function reviewed(memories:MemoryStore,record:{id:string;ocrText:string;capturedAt:string;appName?:string},runId:string){
  return async(input:QueryInput)=>await fixtureMemoryResult(memories,resultFor(record,runId),input.evidenceRanges,input);
}

test('local publication consumes the exact range, required admission, fixed pin and independent review verdict',async t=>{
  const {store,record,cleanup}=await source(t),memories=memorySource(new SourceStore(store)).memories,engine=new ExecutionEngine(store);
  let reviewInput:QueryInput|undefined;
  const platform=createMemoryPhasePipeline({
    pipeline:phaseOptions(store,memories,engine,async()=>resultFor(record,'generated-extract')),
    review:{query:async input=>{reviewInput=input;return await fixtureMemoryResult(memories,resultFor(record,'generated-independent-review'),input.evidenceRanges,input);},deletions:memories.deletions},
  });
  t.after(async()=>{await platform.close();await engine.close();await cleanup();});
  await platform.prepare();await platform.start();
  const job=await platform.pipeline.run((await platform.pipeline.create({evidenceIds:[record.id]})).id);
  assert.equal(job.status,'completed',JSON.stringify(job));
  assert.equal(reviewInput?.traceContext?.phase,'review');
  const memory=await memories.get(job.memoryIds[0]!);
  assert.equal(memory.status,'published');
  assert.equal(memory.reviewReceipt?.decision,'independent');
  assert.equal(memory.reviewReceipt?.draftRunId,'generated-extract');
  assert.equal(memory.reviewReceipt?.reviewRunId,'generated-independent-review');
});

test('quiesce refuses new reviews, stop fences a held review, re-enable resumes the fixed pin and restart keeps the accepted result',async t=>{
  const {directory,store,record}=await source(t),memories=memorySource(new SourceStore(store)).memories,engine=new ExecutionEngine(store);
  let currentStore=store,currentMemories=memories,currentEngine=engine;
  let platform=createMemoryPhasePipeline({pipeline:phaseOptions(store,memories,engine,async()=>resultFor(record,'generated-extract')),review:{query:reviewed(memories,record,'generated-review'),deletions:memories.deletions}});
  const close=async()=>{await platform.close();};
  t.after(async()=>{await close();await currentEngine.close();await currentStore.close();rmSync(directory,{recursive:true,force:true});});
  await platform.prepare();await platform.start();
  const job=await platform.pipeline.create({evidenceIds:[record.id]});
  await platform.quiesce('disabled');
  await assert.rejects(async ()=>await platform.pipeline.create({evidenceIds:[record.id]}),{statusCode:503});
  await assert.rejects(platform.pipeline.run(job.id),{statusCode:503});
  await assert.rejects(platform.review({question:'Generated new review',skill:'memory-extraction',responseMode:'memory-extraction',evidenceIds:[record.id],evidenceRanges:[{id:record.id,offset:0,length:8}],contextTime:'2026-10-01T00:00:00Z'} as QueryInput,resultFor(record,'generated-draft')),{statusCode:503});
  await platform.start();
  const done=await platform.pipeline.run(job.id);
  assert.equal(done.status,'completed');
  assert.equal((await platform.pipeline.get(job.id)).batches[0]!.configuration?.fingerprint,config.fingerprint);

  // An explicit stop fences a held independent review before its late result.
  await close();
  await engine.close();await store.close();
  currentStore=await openTestStore(directory);currentMemories=memorySource(new SourceStore(currentStore)).memories;currentEngine=new ExecutionEngine(currentStore);
  const secondSources=new SourceStore(currentStore);
  const secondReceipt=await publishMemorySource(secondSources,'generated',{externalId:'two',revision:'1',observedAt:'2026-10-02T00:00:00Z',title:'Generated second',kind:'file',layer:'original',text:'Generated second original for the stopped Memory phase.'});
  const secondRecord=(await currentMemories.readEvidence([secondReceipt.id]))[0]!;
  let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  platform=createMemoryPhasePipeline({
    pipeline:phaseOptions(currentStore,currentMemories,currentEngine,async()=>resultFor(secondRecord,'generated-extract')),
    review:{query:async input=>{entered();await held;return await fixtureMemoryResult(currentMemories,resultFor(secondRecord,'generated-review'),input.evidenceRanges,input);},deletions:currentMemories.deletions},
  });
  await platform.prepare();await platform.start();
  const blocked=await platform.pipeline.create({evidenceIds:[secondRecord.id]}),running=platform.pipeline.run(blocked.id);await started;
  const stopping=platform.stop('disabled');release();
  await stopping;
  const ended=await running;
  assert.equal(ended.memoryIds.length,0,'the held review result never advances the job');
  assert.equal((await currentMemories.list()).filter(memory=>memory.evidence?.some(span=>span.id===secondRecord.id)).length,0);
  assert.equal((await currentStore.db.get('SELECT count(*) n FROM memory_checkpoints WHERE evidence_id=$1', [secondRecord.id]))!.n,0);
  await platform.prepare();await platform.start();
  const late=await platform.pipeline.create({evidenceIds:[secondRecord.id]});
  const again=await platform.pipeline.run(late.id);
  assert.equal(again.status,'completed');
  const saved=await currentMemories.get(again.memoryIds[0]!);
  assert.equal(saved.reviewReceipt?.decision,'independent');
  assert.equal(saved.reviewReceipt?.reviewRunId,'generated-review');
  assert.equal((await platform.pipeline.get(late.id)).batches[0]!.configuration?.fingerprint,config.fingerprint);
});

test('defaultReviewMode=direct publishes host-validated extraction via direct-extraction@1 with zero review LLM calls and no outer retry multiplication',async t=>{
  const {store,record,cleanup}=await source(t),memories=memorySource(new SourceStore(store)).memories,engine=new ExecutionEngine(store);
  let closeBad=async()=>{};
  let extractCalls=0,reviewCalls=0;
  const directOptions=phaseOptions(store,memories,engine,async()=>{extractCalls++;return resultFor(record,'generated-direct-extract');});
  const platform=createMemoryPhasePipeline({
    pipeline:{...directOptions,phases:{...directOptions.phases,defaultReviewMode:'direct'}},
    review:{query:async()=>{reviewCalls++;throw Error('Direct mode must not invoke an independent review model');},deletions:memories.deletions},
  });
  t.after(async()=>{await closeBad();await platform.close();await engine.close();await cleanup();});
  await platform.prepare();await platform.start();
  const job=await platform.pipeline.run((await platform.pipeline.create({evidenceIds:[record.id]})).id);
  assert.equal(job.status,'completed',JSON.stringify(job));
  assert.equal(extractCalls,1);
  assert.equal(reviewCalls,0);
  const memory=await memories.get(job.memoryIds[0]!);
  assert.equal(memory.status,'published');
  assert.equal(memory.reviewReceipt?.policy,'direct-extraction@1');
  assert.equal(memory.reviewReceipt?.decision,'not_required');
  assert.equal(memory.reviewReceipt?.draftRunId,'generated-direct-extract');
  assert.equal(memory.reviewReceipt?.reviewRunId,undefined);

  // Normal validation errors exhausted in-session must NOT multiply into a second outer extraction attempt.
  await platform.close();
  const badRecord=await publishMemorySource(new SourceStore(store),'generated',{externalId:'bad',revision:'1',observedAt:'2026-10-03T00:00:00Z',title:'Bad',kind:'file',layer:'original',text:'Different original text.'});
  let badExtractCalls=0;
  const badEngine=new ExecutionEngine(store);
  const badOptions=phaseOptions(store,memories,badEngine,async()=>{
    badExtractCalls++;
    return {answer:JSON.stringify({memories:[{title:'Bad quote',statement:`Wrong [${badRecord.id}]`,uncertainty:'',admission:{layer:'memory',reason:'x',scope:'x',attribution:'user'},evidence:[{id:badRecord.id,quote:'FABRICATED_NONEXISTENT_QUOTE'}]}]}),citations:[{id:badRecord.id,capturedAt:'2026-10-03T00:00:00Z',appName:'Gen',excerpt:'Different original text.'}],trace:[],runId:'bad-extract'};
  });
  const badPlatform=createMemoryPhasePipeline({
    pipeline:{...badOptions,phases:{...badOptions.phases,defaultReviewMode:'direct'}},
    review:{query:async()=>{throw Error('No review call');},deletions:memories.deletions},
  });
  closeBad=async()=>{await badPlatform.close();await badEngine.close();};
  await badPlatform.prepare();await badPlatform.start();
  const failed=await badPlatform.pipeline.run((await badPlatform.pipeline.create({evidenceIds:[badRecord.id]})).id);
  assert.equal(failed.status,'failed');
  assert.equal(badExtractCalls,1,'normal validation error must not trigger a redundant outer retry loop');

  // SINGLE_PASS_CODING_RECIPE resolves cleanly with review=null.
  const {MemoryStrategies}=await import('../src/memory-strategies.js');
  const {SINGLE_PASS_CODING_RECIPE}=await import('../src/memory-range-selection-policy.js');
  const resolved=new MemoryStrategies().resolve(SINGLE_PASS_CODING_RECIPE);
  assert.equal(resolved.review,null);
  assert.equal(resolved.binding.review,null);
});

test('MemoryDeletions.review handles Host-derived omitted evidenceIds and omitted coverage.candidateIndexes',async t=>{
  const {store,sources,record,cleanup}=await source(t),memories=memorySource(new SourceStore(store)).memories,engine=new ExecutionEngine(store);
  const secondReceipt=await publishMemorySource(sources,'generated',{externalId:'two',revision:'1',observedAt:'2026-10-02T00:00:00Z',title:'Second',kind:'file',layer:'original',text:'Second generated original for derived evidenceIds.'});
  const second=(await memories.readEvidence([secondReceipt.id]))[0]!;
  const makeDerivedAnswer=(input:QueryInput)=>{
    const members=(input.taskContext?.memoryWork as {members?:{key:string;id:string}[]}|undefined)?.members??[];
    const rows=members.map(m=>({key:m.key,state:'checked'}));
    const list=members.map(m=>{
      const rec=m.id===record.id?record:second;
      const quote=rec.ocrText.slice(0,24);
      return {title:`Derived ${rec.id.slice(0,6)}`,statement:`Derived statement [${rec.id}]`,uncertainty:'Fixture only',admission:{layer:'memory',reason:'Derived test',scope:'Fixture',attribution:'user'},evidence:[{id:rec.id,quote}]};
    });
    return {
      answer:JSON.stringify({memories:list,coverage:rows}),
      citations:members.map(m=>{const rec=m.id===record.id?record:second;return {id:rec.id,capturedAt:rec.capturedAt,appName:'Generated',excerpt:rec.ocrText.slice(0,24)};}),
      trace:[],runId:`derived-${randomUUID()}`,
    };
  };
  const directOptions:MemoryPhasePipelineOptions={store,memories,admission:memorySource(new SourceStore(store)).admission,executor:engine,models:{configuration:()=>config,model:()=>config.model,configured:()=>true},phases:{defaultReviewMode:'direct',query:async input=>makeDerivedAnswer(input)}};
  const platform=createMemoryPhasePipeline({
    pipeline:directOptions,
    review:{query:async()=>{throw Error('Direct mode must not call independent review');},deletions:memories.deletions},
  });
  t.after(async()=>{await platform.close();await engine.close();await cleanup();});
  await platform.prepare();await platform.start();

  // First run: omitted evidenceIds and omitted candidateIndexes publish cleanly with 0 deletions.
  const firstJob=await platform.pipeline.run((await platform.pipeline.create({evidenceIds:[record.id,second.id]})).id);
  assert.equal(firstJob.status,'completed',JSON.stringify(firstJob));
  assert.equal(firstJob.memoryIds.length,2);

  // Delete the first record's memory to create a tombstone, then re-evaluate both records.
  const firstMemory=(await (await Promise.all(firstJob.memoryIds.map(async id=>await memories.get(id)))).find(m=>m.evidenceIds.includes(record.id)))!;
  await memories.delete(firstMemory.id);
  const workMembers=[
    {key:'k1',id:record.id,offset:0,length:record.ocrText.length},
    {key:'k2',id:second.id,offset:0,length:second.ocrText.length},
  ];
  const fakeInput={question:'test',taskContext:{memoryWork:{members:workMembers}}} as QueryInput;
  const reviewed=await memories.deletions.review(fakeInput,makeDerivedAnswer(fakeInput));
  const parsed=JSON.parse(reviewed.answer) as {memories:{evidence:{id:string}[]}[];coverage:{key:string;state:string}[]};
  assert.equal(parsed.memories.length,1,'tombstoned record candidate is rejected using derived evidence[*].id');
  assert.equal(parsed.memories[0]!.evidence[0]!.id,second.id);
  assert.equal(parsed.coverage.find(r=>r.key==='k1')?.state,'no_candidates','rejected member flips to no_candidates when candidateIndexes was omitted');
  assert.equal(parsed.coverage.find(r=>r.key==='k2')?.state,'checked','surviving member stays checked');
});
