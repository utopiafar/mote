import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import type {OwnerQuestion,QueryResult} from '@mote/shared';
import {sha256} from '../src/evidence-store.js';
import {ExecutionFailure} from '../src/execution-engine.js';
import {memoryReviewReceipt,reviewMemory} from '../src/memory-review.js';
import {readMemoryWorkCoverage} from '../src/memory-work-contract.js';
import {at,autonomyFixture,range,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {published} from './fixtures/memory-attribution-review.js';
import {waiting} from './fixtures/memory-historical-wait.js';
import {
  assessment,assertChallenge,assertNoOwnerEffects,checked,deferred,empty,neutral,offer,permissions,promise,transcript,
} from './fixtures/memory-semantic.js';

const completeAssessment=[assessment('T01'),assessment('presented')];
const report=(id:string)=>({...neutral(id,promise),title:'Recovery promise',
  statement:'An unidentified crew member described a promise to retrieve the copper buoy. ['+id+']'});

// Generate one real private @2 step and interrupt it after the output is
// durable. Only the old generation tuple and old model answer are simulated.
// Current admission, owner-question checks and recovery are never stubbed.
async function oldReceipt(t:TestContext,f:AutonomyFixture,withFact:boolean){
  const old=await waiting(t,f,'receipt',{text:transcript,proposal:id=>offer(id,'plain','attribution').question});
  const {a,job}=old,[parent]=job.batches,p=f.node.memoryPipeline;
  const [record]=await f.node.memories.readCurrentEvidence([a.id]);
  const rawDraft:QueryResult={runId:randomUUID(),trace:[],
    citations:[{id:a.id,capturedAt:record.capturedAt,appName:record.appName,excerpt:''}],
    answer:JSON.stringify({memories:withFact?[neutral(a.id)]:[],coverage:[withFact?checked():empty()]})};
  const result=await reviewMemory({
    question:'Generated previous direct assessment',skill:'memory-strategy',responseMode:'memory-extraction',
    evidenceIds:[a.id],evidenceRanges:[range(a)],contextTime:at,validateOutput:async value=>{
      readMemoryWorkCoverage(value,parent.coverage!,()=>record.ocrText);
      await f.node.memories.extract(value,'generated-autonomy',{validateOnly:true,profile:'personal',
        workContract:'range-evaluation@1',evidenceRanges:[range(a)]});
      return undefined;
    },
  },rawDraft,async()=>assert.fail('Direct recipe'),{strategy:null,recipe:parent.strategy,deletions:f.node.memories.deletions});
  const receipt=memoryReviewReceipt(result)!;
  assert.equal(receipt.decision,'not_required');
  assert.equal(receipt.resultHash,sha256(result.answer));
  assert.equal(JSON.parse(result.answer).attributionAssessments,undefined);
  const resolve=p['resolveGeneration'];
  let generation='',inputHash='';
  p['resolveGeneration']=async (...args:Parameters<typeof resolve>)=>{
    const current=await resolve.call(p,...args);
    const [source,batch]=args,replay=batch.attributionReplay;
    if(!replay)return current;
    const {workContract,extract}=batch.strategy!;
    const scope=[batch.id,replay.questionId,replay.expectedRevision,replay.parentIds??[replay.parentId]];
    const catalog=p['contextReadScope'](source,batch).chunks.map(c=>JSON.stringify([c.id,c.offset,c.length,c.fingerprint])).sort();
    generation=sha256(JSON.stringify(['memory-generation@4',workContract,extract.id,extract.version.split('.')[0],
      [...current.byChunk.values()].sort(),'personal-attribution@2',scope,catalog]));
    return {contract:generation,byChunk:current.byChunk};
  };
  const phases=p['phaseOutputs'],run=phases.run.bind(phases);
  const legacy=t.mock.method(phases,'run',async (options:Parameters<typeof run>[0])=>{
    assert.equal(options.jobId,job.id);
    assert.notEqual(options.batchId,parent.id);
    assert.equal(options.phase,'extract');
    assert.equal(options.generation,generation);
    const draftKey=sha256(JSON.stringify(['memory-extraction-draft@3',generation,job.skillVersion,job.configuration!.fingerprint,[],[]]));
    inputHash=options.inputHash;
    await run({...options,execute:async()=>({result,rawDraft,draftKey,reviewReceipt:receipt,draftOrigin:'mote'})});
    throw new ExecutionFailure('permanent','memory_publication_failed');
  });
  try{
    const response=await old.retry();assert.equal(response.statusCode,202,response.body);
    await p.run(job.id);f.check();
  }finally{legacy.mock.restore();p['resolveGeneration']=resolve;}
  const failed=(await p.get(job.id)).batches.find(b=>b.id!==parent.id)!;
  assert.equal(failed.errorCode,'memory_publication_failed');
  const read=()=>f.node.memoryPipeline['phaseOutputs'].currentExtraction<{result:QueryResult,reviewReceipt:typeof receipt}>(
    job.id,failed.id,generation,inputHash);
  const saved=await read();
  assert.equal(saved?.result.answer,result.answer);
  assert.deepEqual(saved?.reviewReceipt,JSON.parse(JSON.stringify(receipt)));
  assert.deepEqual(await old.read(),old.pending);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.deepEqual(await published(f),[]);
  assert.equal(f.calls.length,0);
  return {old,failed,read,saved,generation};
}

for(const withFact of [false,true]){
  test('semantic @2 '+(withFact?'neutral':'empty')+' replay receipt proves transport only and needs a new judgment',async t=>{
    const f=await autonomyFixture(t);
    const {old,failed,read,saved,generation}=await oldReceipt(t,f,withFact);
    const before=await permissions(f);
    await f.restart();
    assert.equal((await old.retry()).statusCode,202,'an acknowledged request must stay idempotent');
    assert.deepEqual(await read(),saved);
    assert.deepEqual(await old.read(),old.pending);
    assert.equal(f.calls.length,0);
    const pipeline=f.node.memoryPipeline,child=await pipeline['batch'](failed.id);
    const candidate=await pipeline['resolveGeneration'](await pipeline.get(old.job.id),child,child.chunks);
    const current=report(old.a.id);
    f.respond(()=>({json:{memories:[current],coverage:[checked()],attributionAssessments:completeAssessment}}));
    const fresh={...old.command,requestId:randomUUID()};
    const accepted=await f.api('POST',old.path,fresh);assert.equal(accepted.statusCode,202,accepted.body);
    const done=await f.node.memoryPipeline.run(old.job.id);f.check();
    assert.equal(f.calls.length,1,'an old result without assessments cannot be replayed as a current verdict');
    assertChallenge(f.calls[0],[offer(old.a.id,'plain','attribution')],old.pending);
    assert.equal(done.status,'completed',done.errorCode);
    assert.equal(done.batches.length,2);
    assert.notEqual(candidate.contract,generation);
    assert.deepEqual(done.batches.find(b=>b.id===old.job.batches[0].id)?.reviewReceipt,old.job.batches[0].reviewReceipt);
    const [card,...rest]=await published(f);
    assert.deepEqual(rest,[]);
    assert.equal(card.statement,current.statement);
    assert.notEqual(card.runId,saved!.result.runId);
    assert.notEqual(card.reviewReceipt?.resultHash,saved!.reviewReceipt.resultHash);
    assert.equal((await old.read()).state,'superseded');
    assert.deepEqual(await f.checkpoints(),[old.a.id]);
    for(const command of [old.command,fresh])assert.equal((await f.api('POST',old.path,command)).statusCode,202);
    assert.equal(f.calls.length,1);
    await assertNoOwnerEffects(f,before);
  });
}

for(const corrected of [false,true]){
  test('semantic a complete replay cannot '+(corrected?'resurrect a corrected observation':'duplicate an earlier observation'),async t=>{
    const f=await autonomyFixture(t),old=await waiting(t,f,'partial',{
      text:transcript,proposal:id=>offer(id).question,memories:id=>[neutral(id)],
    });
    const [prior]=await published(f);
    let kept=prior;
    if(corrected){
      const response=await f.api('POST','/api/memories/'+prior.id+'/correct',{
        version:prior.version,title:'Channel correction',statement:'The west channel closed. The east passage remained open.',
      });
      assert.equal(response.statusCode,200,response.body);
      kept=await f.node.memories.get(response.json().id);
      assert.equal(kept.correction?.memoryId,prior.id);
    }
    const history=await f.node.memories.get(prior.id),before=await permissions(f);
    const duplicate=neutral(old.a.id),additional=report(old.a.id);
    duplicate.admission.reason='The same observation helps reconstruct navigation conditions.';
    f.respond(()=>({json:{memories:[duplicate,additional],coverage:[checked('T01',[0,1])],attributionAssessments:completeAssessment}}));
    const accepted=await old.retry();assert.equal(accepted.statusCode,202,accepted.body);
    const done=await f.node.memoryPipeline.run(old.job.id);f.check();
    assert.equal(done.status,'completed',done.errorCode);
    assert.equal((await old.read()).state,'superseded');
    assert.deepEqual(await f.node.memories.get(prior.id),history);
    assert.deepEqual(await f.node.memories.get(kept.id),kept);
    assert.deepEqual((await published(f)).map(c=>c.statement).sort(),[kept.statement,additional.statement].sort());
    assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memories'))!.n,corrected?3:2);
    assert.deepEqual(await f.checkpoints(),[old.a.id]);
    await assertNoOwnerEffects(f,before);
  });
}

test('semantic an actual answer wins over a late otherwise valid assessment',async t=>{
  const f=await autonomyFixture(t),old=await waiting(t,f,'answer',{text:transcript,proposal:id=>offer(id).question});
  const release=deferred();
  f.respond(async turn=>{
    if(turn.members[0].id!==old.a.id)return {json:{memories:[]}}; // Owner-authorized continuation on a new revision.
    await release.promise;
    return {json:{memories:[neutral(old.a.id)],coverage:[checked()],attributionAssessments:completeAssessment}};
  });
  let answer:OwnerQuestion;
  try{
    const response=await old.retry();assert.equal(response.statusCode,202,response.body);
    await t.waitFor(()=>assert.equal(f.calls.length,1),{timeout:10_000});
    assert.deepEqual(await old.read(),old.pending);
    const reply=await f.api('POST','/api/owner-questions/'+old.pending.id+'/reply',{
      action:'answer',choiceId:'bow',expectedRevision:old.pending.revision,requestId:randomUUID(),
    });
    assert.equal(reply.statusCode,200,reply.body);
    answer=reply.json<OwnerQuestion>();
  }finally{release.resolve();}
  await f.node.memoryPipeline.run(old.job.id);
  assert.ok(answer.continuationId);
  await f.node.memoryPipeline.run(answer.continuationId.slice('memory:'.length));f.check();
  const current=await old.read();
  assert.equal(current.state,'answered');
  assert.equal(current.revision,answer.revision);
  assert.equal(current.continuationId,answer.continuationId);
  assert.deepEqual(current.messages.filter(m=>m.role==='user').map(m=>m.text),[old.pending.choices[0].answer]);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,1);
  assert.ok(!(await f.checkpoints()).includes(old.a.id));
  assert.deepEqual(await published(f),[]);
});
