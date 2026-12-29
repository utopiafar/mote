import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import type {QueryResult} from '@mote/shared';
import {sha256} from '../src/evidence-store.js';
import {memoryEvidenceFingerprint,MemoryOutputValidationError,type Memory} from '../src/memory.js';
import {MemoryPipeline,type MemoryJobDetail} from '../src/memory-pipeline.js';
import {reviewMemory} from '../src/memory-review.js';
import {memorySchema} from '../src/memory-schema.js';
import {SourceStore} from '../src/sources.js';
import {generatedMemoryOutput} from './fixtures/memory-planning.js';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {openTestStore} from './helpers/pg-test-harness.js';

const at='2026-05-01T00:00:00Z';
const sourceId='generated-logbook';
type Span={id:string;quote:string;offset:number;length:number};
function claim(evidence:Span[]){
  const evidenceIds=[...new Set(evidence.map(span=>span.id))];
  return {
    domain:'personal',title:'Station log',statement:'The stations reported in. '+evidenceIds.map(id=>'['+id+']').join(' '),
    uncertainty:'Only the recorded stations are included.',
    admission:{layer:'observation',attribution:'observed',reason:'Document the test run',scope:'Generated field trial'},
    evidenceIds,evidence,
  };
}
function response(candidate:ReturnType<typeof claim>,answer=JSON.stringify({memories:[candidate]})):QueryResult{
  return {runId:randomUUID(),answer,trace:[],citations:candidate.evidenceIds.map(id=>({id,capturedAt:at,appName:'Logbook',excerpt:''}))};
}

async function logbook(t:TestContext,count:number){
  const dir=await mkdtemp(join(tmpdir(),'mote-reference-lineage-'));
  const calls:QueryResult[]=[],spans:Span[]=[],originals:string[]=[];
  async function open(){
    const store=await openTestStore(dir),sources=new SourceStore(store);
    const {memories,admission}=memorySource(sources);
    const pipeline=new MemoryPipeline({
      store,memories,admission,batchCharacters:12000,
      models:{configured:()=>true,model:()=>'generated-logbook-model'},
      phases:{
        defaultReviewMode:'direct',
        async query(input){
          const candidate=claim(spans),draft=response(candidate,generatedMemoryOutput(input,[candidate]));
          calls.push(draft);
          return draft;
        },
        review:(input,draft,strategy,draftOrigin,recipe)=>reviewMemory(input,draft,
          async()=>assert.fail('Direct extraction must not dispatch a reviewer'),{strategy,draftOrigin,recipe,deletions:memories.deletions}),
      },
    });
    return {store,sources,memories,pipeline};
  }
  let current=await open();
  async function close(){await current.pipeline.close();await current.store.close();}
  t.after(async()=>{try{await close();}finally{await rm(dir,{recursive:true,force:true});}});
  await current.sources.register({id:sourceId,name:'Logbook',kind:'custom',deviceId:'fixture',platform:'import'});
  for(let i=0;i<count;i++){
    const quote='Station '+i+' reported in.',extra='Station '+i+' checked out.';
    const text='Entry '+i+' — '+quote+' '+extra;
    const {id,originalId}=await publishMemorySource(current.sources,sourceId,{
      externalId:String(i),revision:'1',observedAt:at,text,kind:'message',layer:'original',
    });
    originals.push(originalId);
    spans.push({id,quote,offset:text.indexOf(quote),length:quote.length});
    // One authorized original supplies two disjoint quotes in the 43-reference case.
    if(count===43&&i===0)spans.push({id,quote:extra,offset:text.indexOf(extra),length:extra.length});
  }
  const ids=claim(spans).evidenceIds;
  assert.equal(ids.length,count);
  return {
    calls,spans,ids,originals,get current(){return current;},
    create:()=>current.pipeline.create({evidenceIds:ids,contextTime:at}),
    async restart(){await close();current=await open();},
  };
}

async function checkLineage(f:Awaited<ReturnType<typeof logbook>>,card:Memory){
  const {memories}=f.current;
  const intents=await memories.deletions.export();
  assert.equal(intents.length,1);
  const [intent]=intents;
  assert.equal(intent.memoryId,card.id);
  assert.deepEqual(intent.dependencies.sort(),[...f.originals].sort());
  assert.deepEqual(intent.originalTexts.sort(),f.spans.map(span=>span.quote).sort());
  assert.deepEqual(intent.derivationSourceIds,[sourceId]);
  assert.equal(intent.sourceLineageComplete,true);
  assert.equal(new Set(intent.lineageKeys).size,f.ids.length);
  // A prefix-only ledger could still suppress an exact replay of the full card.
  const last=claim([f.spans.at(-1)!]);
  const filtered=await memories.deletions.review({question:'Generated station report'},response(last));
  assert.deepEqual(JSON.parse(filtered.answer).memories,[]);
  assert.deepEqual((await memories.readCurrentEvidence(f.ids)).map(record=>record.id).sort(),[...f.ids].sort());
}

for(const count of [30,43,64])test('direct publication retains every span and deletion dependency for '+count+' references',async t=>{
  const f=await logbook(t,count);
  const job=await f.create();
  assert.equal(job.batches.length,1);
  const [batch]=job.batches;
  assert.equal(batch.evidenceRanges.length,count);
  // Force a rollback after validation even once the read limit has been fixed.
  const restore=count===64?await rejectPgWrites(f.current.store,'memory_checkpoints'):undefined;
  let done:MemoryJobDetail;
  try{done=await f.current.pipeline.run(job.id);}finally{await restore?.();}
  assert.equal(f.calls.length,1);
  const [draft]=f.calls;
  assert.equal(done.batches[0].evaluation?.resultHash,sha256(draft.answer));
  if(count===64){
    assert.equal(done.errorCode,'memory_publication_failed');
    assert.equal(await f.current.memories.count(),0);
    assert.equal((await f.create()).skippedChunks,0);
    await f.restart();
    done=await (await f.current.pipeline.acceptRetry(job.id,true,undefined,{batchId:batch.id})).completion;
    assert.equal(f.calls.length,1,'reuse the validated direct extraction after restart');
  }
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(done.memoryIds.length,1);
  const [id]=done.memoryIds,[published]=done.batches;
  assert.equal(published.reviewReceipt?.decision,'not_required');
  assert.equal(published.reviewReceipt?.draftRunId,draft.runId);
  assert.equal(published.reviewReceipt?.resultHash,sha256(draft.answer));
  assert.deepEqual(published.coverage?.map(row=>[row.id,row.state,row.memoryIds]),f.ids.map(key=>[key,'checked',[id]]));
  const saved=await f.current.memories.get(id);
  assert.equal(saved.status,'published');
  assert.equal(saved.runId,draft.runId);
  assert.deepEqual(saved.reviewReceipt,published.reviewReceipt);
  assert.deepEqual(saved.evidenceIds,f.ids);
  assert.equal(saved.statement,claim(f.spans).statement);
  assert.equal(saved.evidence.length,count===43?44:count);
  const hashes=new Map((await f.current.memories.readCurrentEvidence(f.ids)).map(record=>[record.id,memoryEvidenceFingerprint(record)]));
  assert.deepEqual(saved.evidence.map(({id,quote,offset,length,contentHash})=>({id,quote,offset,length,contentHash})),
    f.spans.map(span=>({...span,contentHash:hashes.get(span.id)})));
  await f.restart();
  assert.deepEqual(await f.current.memories.get(id),saved);
  assert.deepEqual(await f.current.memories.list({level:'detail'}),[saved]);
  assert.equal((await f.create()).skippedChunks,count);
  assert.deepEqual(await f.current.memories.delete(id),{deleted:1});
  await f.restart();
  assert.equal(await f.current.memories.count(),0);
  await checkLineage(f,saved);
});

test('65 references fail extraction before a receipt, card or checkpoint is committed',async t=>{
  const f=await logbook(t,65);
  const excessive=response(claim(f.spans));
  await assert.rejects(f.current.memories.extract(excessive,'generated-model',{validateOnly:true}),error=>{
    assert.ok(error instanceof MemoryOutputValidationError);
    assert.equal(error.code,'schema');
    assert.equal(error.details.fieldPath,'memories[0].evidenceIds');
    assert.equal(error.details.maxItems,64);
    assert.ok(!error.feedback.includes(f.spans[64].quote));
    assert.ok(!error.feedback.includes(f.ids[64]));
    return true;
  });
  const failed=await f.current.pipeline.run((await f.create()).id);
  assert.equal(failed.status,'failed');
  assert.equal(failed.batches.length,1);
  const [batch]=failed.batches;
  const [issue]=batch.validationFailures??[];
  assert.equal(issue?.phase,'extract');
  assert.equal(issue.code,'schema');
  assert.equal(issue.details?.fieldPath,'memories[0].evidenceIds');
  assert.equal(issue.details.maxItems,64);
  assert.equal(batch.reviewReceipt,undefined);
  assert.equal(batch.evaluation,undefined);
  assert.deepEqual(failed.memoryIds,[]);
  await f.restart();
  assert.equal(await f.current.memories.count(),0);
  assert.deepEqual(await f.current.memories.deletions.export(),[]);
  assert.equal((await f.create()).skippedChunks,0);
});

test('the deletion ledger independently accepts 64 originals and rejects a 65th atomically',async t=>{
  const f=await logbook(t,65),{memories}=f.current;
  // Use actual extracted proposals so the activation read cannot mask the ledger's own bound.
  const propose=async(spans:Span[])=>(await memories.extract(response(claim(spans)),'generated-model')).items[0];
  const full=await propose(f.spans.slice(0,64)),extra=await propose(f.spans.slice(64));
  const overflow={...full,evidenceIds:[...full.evidenceIds,...extra.evidenceIds],evidence:[...full.evidence,...extra.evidence]};
  const rejected=memorySchema.safeParse(overflow);
  assert.equal(rejected.success,false);
  assert.deepEqual(rejected.error.issues.map(issue=>[issue.path,issue.code]),[[['evidenceIds'],'too_big']]);
  await assert.rejects(memories.deletions.remember(overflow),{statusCode:409});
  assert.deepEqual(await memories.deletions.export(),[]);
  await memories.deletions.remember(full);
  await f.restart();
  const [intent]=await f.current.memories.deletions.export();
  assert.deepEqual(intent.dependencies.sort(),f.originals.slice(0,64).sort());
  assert.deepEqual(intent.originalTexts.sort(),f.spans.slice(0,64).map(span=>span.quote).sort());
  const fresh=claim(f.spans.slice(64));
  const allowed=await f.current.memories.deletions.review({question:'Generated separate station'},response(fresh));
  assert.deepEqual(JSON.parse(allowed.answer).memories,[fresh]);
});

test('deleting a correction follows all 64 references of its ancestor plus the correction note',async t=>{
  const f=await logbook(t,64),{memories}=f.current;
  const declared=claim(f.spans);
  // Exercise the other supported wire shape, with IDs derived from exact spans.
  const {evidenceIds,...derived}=declared;
  const draft=response(declared,JSON.stringify({memories:[derived]}));
  const [proposal]=(await memories.extract(draft,'generated-model')).items;
  const original=await memories.publish(proposal.id,proposal.version);
  assert.deepEqual(original.evidenceIds,evidenceIds);
  const correction=await memories.correct(original.id,{
    version:original.version,title:'Station log correction',statement:'The station entries were a rehearsal.',
  });
  await f.restart();
  assert.deepEqual(await f.current.memories.delete(correction.id),{deleted:1});
  const [intent]=await f.current.memories.deletions.export();
  assert.equal(intent.memoryId,correction.id);
  assert.deepEqual(intent.dependencies.sort(),[...f.originals,correction.correction!.noteId].sort());
});
