import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import type {QueryResult} from '@mote/shared';
import {MemoryPhaseOutputs} from '../src/memory-phase-outputs.js';
import {memoryReviewReceipt,reviewMemory} from '../src/memory-review.js';
import {readMemoryWorkCoverage} from '../src/memory-work-contract.js';
import {autonomyFixture,dialogue,observation,prompt,question,quote,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {assessment,checked} from './fixtures/memory-semantic.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

// Supply a historical direct phase output at the existing durable phase
// boundary. The real executor commits it, including owner-question validation,
// public cards, dependencies and partial coverage. Restore before any retry.
// This keeps old waiting jobs reproducible after new extractions stop asking.
async function historicalWait(t:TestContext,f:AutonomyFixture,partial=false,failedSibling=false){
  const target=await f.add('trial',dialogue);
  const sibling=partial||failedSibling?await f.add('unrelated',Array(failedSibling?6:1).fill('Another trial used a violet lens.').join(' ')):undefined;
  const selected=await f.create(sibling?[target,sibling]:[target],[],undefined,failedSibling?256:undefined);
  assert.equal(selected.batches.length,failedSibling?2:1);
  const batch=selected.batches.find(b=>b.evidenceRanges.some(r=>r.id===target.id))!,members=batch.coverage!;
  const evidenceIds=batch.evidenceRanges.map(r=>r.id);
  const records=await f.node.memories.readCurrentEvidence(evidenceIds);
  const row=question(target.id);
  row.key=members.find(member=>member.id===target.id)!.key;
  row.question.choices.push({id:'visitor',label:'The visitor',answer:'The visiting technician tested the amber lens.'});
  const memories=partial&&sibling?[observation(target.id),observation(sibling.id,sibling.text)]:[];
  const draft:QueryResult={answer:JSON.stringify({memories,coverage:[row]}),runId:randomUUID(),trace:[],
    citations:records.map(({id,capturedAt,appName})=>({id,capturedAt,appName,excerpt:''}))};
  const result=await reviewMemory({
    question:'Generated historical extraction',skill:'memory-strategy',responseMode:'memory-extraction',
    evidenceIds,evidenceRanges:batch.evidenceRanges,
    validateOutput:async value=>{
      readMemoryWorkCoverage(value,members,id=>records.find(record=>record.id===id)?.ocrText);
      await f.node.memories.extract(value,'generated-autonomy',{validateOnly:true,profile:'personal',
        workContract:'range-evaluation@1',evidenceRanges:batch.evidenceRanges});
      return undefined;
    },
  },draft,async()=>{throw Error('A historical direct phase has no reviewer');},
  {strategy:null,recipe:batch.strategy,deletions:f.node.memories.deletions});
  const run=MemoryPhaseOutputs.prototype.run;
  const phase=t.mock.method(MemoryPhaseOutputs.prototype,'run',function(this:MemoryPhaseOutputs,options:Parameters<typeof run>[0]){
    if(failedSibling&&options.batchId!==batch.id)return run.call(this,options);
    assert.equal(options.batchId,batch.id);
    assert.equal(options.phase,'extract');
    return run.call(this,{...options,execute:async()=>({result,reviewReceipt:memoryReviewReceipt(result),draftOrigin:'mote'})});
  });
  const restore=failedSibling?await rejectPgWrites(f.node.store,'memory_checkpoints'):undefined;
  if(failedSibling)f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[sibling!.id]);
    return {json:{memories:[observation(sibling!.id,sibling!.text)]}};
  });
  let job;
  try{job=await f.run(selected.id);}finally{phase.mock.restore();await restore?.();}
  assert.equal(job.status,'waiting_for_input',job.errorCode);
  assert.equal(job.errorCode,'memory_owner_input_required');
  assert.equal(job.memoryCount,memories.length);
  const [pending]=await f.questions(job.id);
  assert.equal(pending.state,'open');
  assert.equal(pending.prompt,prompt);
  assert.equal(job.batches.find(b=>b.id===batch.id)!.coverage!.find(member=>member.id===target.id)!.questionId,pending.id);
  assert.deepEqual(await f.checkpoints(),partial&&sibling?[sibling.id]:[]);
  const path='/api/memory-jobs/'+job.id+'/retry?target=attribution';
  const command={questionId:pending.id,expectedRevision:pending.revision,requestId:randomUUID()};
  const retry=()=>f.api('POST',path,command);
  const read=async()=>(await f.api('GET','/api/owner-questions/'+pending.id)).json();
  return {job,target,sibling,pending,command,path,retry,read};
}

const additional=(id:string)=>observation(id,quote,'A participant reported testing the amber lens at station K7.');
const trialReplay=(id:string,partial=false)=>({json:{
  memories:[...(partial?[observation(id)]:[]),additional(id)],coverage:[checked('T01',partial?[0,1]:[0])],
  attributionAssessments:[assessment('T01','attribution_only'),assessment('presented','attribution_only')],
}});
const cardIds=async(f:AutonomyFixture)=>(await f.node.memories.list({layer:'all',status:'published'})).map(card=>card.id).sort();

test('ordinary retry still cannot consume an unanswered historical question',async t=>{
  const f=await autonomyFixture(t),old=await historicalWait(t,f);
  const job=await f.node.memoryPipeline.retry(old.job.id);
  assert.equal(job.status,'waiting_for_input');
  assert.deepEqual(await old.read(),old.pending);
  assert.equal(f.calls.length,0);
});

for(const partial of [false,true])test('scoped replay is idempotent across concurrent requests and restart with '+(partial?'partial publication':'no previous cards'),async t=>{
  const f=await autonomyFixture(t),old=await historicalWait(t,f,partial);
  const prior=await Promise.all(old.job.memoryIds.map(id=>f.node.memories.get(id)));
  await f.restart();
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(member=>member.id),[old.target.id],'a completed sibling must never become a target');
    assert.ok(turn.wire.includes(prompt));
    return trialReplay(old.target.id,partial);
  });
  const both=await Promise.all([old.retry(),old.retry()]);
  for(const accepted of both){
    assert.equal(accepted.statusCode,202,accepted.body);
    assert.equal(accepted.json().id,old.job.id);
  }
  const done=await f.node.memoryPipeline.run(old.job.id);f.check();
  assert.equal(done.status,'completed',done.errorCode);
  assert.deepEqual(done.authorizedChunks,old.job.authorizedChunks);
  assert.deepEqual(done.materialInputs,old.job.materialInputs);
  assert.deepEqual(done.recipes,old.job.recipes);
  assert.equal(done.contextTime,old.job.contextTime);
  assert.equal(done.memoryCount,prior.length+1);
  assert.deepEqual(await cardIds(f),[...done.memoryIds].sort());
  for(const card of prior)assert.deepEqual(await f.node.memories.get(card.id),card);
  assert.deepEqual(await f.checkpoints(),[...old.job.evidenceIds].sort());
  assert.ok(!done.batches.some(batch=>batch.coverage?.some(member=>member.state==='needs_owner_input')));
  assert.equal((await old.read()).state,'superseded','successful assessment retires the proposal without a user answer');
  assert.equal((await f.node.materials.get(old.target.material.id))!.ref,old.target.material.ref);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,0);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM context_annotations'))!.n,0);
  assert.equal(f.calls.length,1);
  await f.restart();
  assert.equal((await old.retry()).statusCode,202,'repeat of the same command returns the durable receipt');
  assert.equal((await f.api('POST',old.path,{...old.command,questionId:randomUUID()})).statusCode,409,'receipt is bound to its exact input');
  assert.equal((await f.api('POST',old.path,{...old.command,requestId:randomUUID()})).statusCode,409);
  assert.deepEqual(await cardIds(f),[...done.memoryIds].sort());
  assert.equal((await f.node.memoryPipeline.list()).length,1);
  assert.equal(f.calls.length,1);
});

test('replay leaves an unrelated failed publication visible and untouched',async t=>{
  const f=await autonomyFixture(t),old=await historicalWait(t,f,false,true);
  const failed=old.job.batches.find(batch=>batch.status==='failed')!;
  assert.equal(failed.errorCode,'memory_publication_failed');
  assert.deepEqual(failed.evidenceRanges.map(r=>r.id),[old.sibling!.id]);
  const before=f.calls.length;
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[old.target.id]);
    assert.deepEqual(turn.seeds.map(m=>m.id),[old.target.id]);
    return trialReplay(old.target.id);
  });
  const accepted=await old.retry();assert.equal(accepted.statusCode,202,accepted.body);
  const done=await f.node.memoryPipeline.run(old.job.id);f.check();
  assert.equal(f.calls.length,before+1);
  assert.equal(done.status,'failed');
  assert.equal(done.failedBatches,1);
  const retained=done.batches.find(batch=>batch.id===failed.id)!;
  assert.equal(retained.status,'failed');
  assert.equal(retained.attempts,failed.attempts);
  assert.equal(retained.errorCode,failed.errorCode);
  assert.deepEqual(retained.failureReceipt,failed.failureReceipt);
  assert.deepEqual(await f.checkpoints(),[old.target.id]);
  assert.equal((await old.read()).state,'superseded');
  assert.equal(done.memoryCount,1);
  assert.deepEqual(await cardIds(f),done.memoryIds);
});

test('withdrawal of the original while replay is in flight prevents late publication',async t=>{
  const f=await autonomyFixture(t),old=await historicalWait(t,f);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  f.respond(async()=>{
    entered.resolve();await release.promise;
    return trialReplay(old.target.id);
  });
  try{
    const accepted=await old.retry();assert.equal(accepted.statusCode,202,accepted.body);
    const timer=setTimeout(()=>entered.reject(Error('Replay did not start')),15_000);
    try{await entered.promise;}finally{clearTimeout(timer);}
    await f.node.materials.forget(old.target.material.id);
  }finally{release.resolve();}
  await f.node.memoryPipeline.run(old.job.id);f.check();
  assert.deepEqual(await cardIds(f),[]);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,0);
});

test('a material-level question shared across operations cannot be retired for just one job',async t=>{
  const f=await autonomyFixture(t),old=await historicalWait(t,f);
  const second=await f.create([old.target]);
  assert.notEqual(second.id,old.job.id);
  const decision=question(old.target.id,quote,'Do you want to keep this trial as your personal account?');
  decision.question.purpose='decision';
  f.respond(()=>({json:{memories:[],coverage:[decision]}}));
  const linked=await f.run(second.id);
  assert.equal(linked.batches[0].coverage![0].questionId,old.pending.id);
  const before=f.calls.length;
  const rejected=await old.retry();
  assert.equal(rejected.statusCode,409,rejected.body);
  assert.deepEqual(await old.read(),old.pending);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.equal(f.calls.length,before);
});

test('a confirmed name in a historical question is insufficient to retire it',async t=>{
  const f=await autonomyFixture(t),old=await historicalWait(t,f);
  const result=await f.api('POST','/api/owner-identity/confirm',{canonicalName:'amber'});
  assert.equal(result.statusCode,200,result.body);
  assert.deepEqual(await old.read(),old.pending);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.equal(f.calls.length,0);
});

test('replay rejects a changed question, another job’s question and attempts to grant more scope',async t=>{
  const f=await autonomyFixture(t),old=await historicalWait(t,f);
  const other=await f.add('other','Generated separate trial.');
  const unrelated=await f.create([other]);
  const mismatch=await f.api('POST','/api/memory-jobs/'+unrelated.id+'/retry?target=attribution',old.command);
  assert.equal(mismatch.statusCode,409,mismatch.body);
  assert.equal((await f.api('POST',old.path,{...old.command,evidenceIds:[other.id]})).statusCode,400);
  assert.equal((await f.api('POST',old.path,{...old.command,modelProfileId:'other'})).statusCode,400);
  const deferred=await f.api('POST','/api/owner-questions/'+old.pending.id+'/reply',
    {action:'defer',requestId:randomUUID(),expectedRevision:old.pending.revision});
  assert.equal(deferred.statusCode,200,deferred.body);
  assert.equal((await old.retry()).statusCode,409);
  assert.equal((await f.api('POST',old.path,{...old.command,requestId:randomUUID(),expectedRevision:deferred.json().revision})).statusCode,409);
  assert.deepEqual(await old.read(),deferred.json());
  assert.deepEqual(await f.checkpoints(),[]);
  assert.equal(f.calls.length,0);
});

for(const action of ['answer','defer'] as const)test('an owner '+(action==='answer'?'answer':'deferral')+' wins while the old attribution assessment is in flight',async t=>{
  const f=await autonomyFixture(t),old=await historicalWait(t,f);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  f.respond(async turn=>{
    if(turn.members[0].id!==old.target.id)return {json:{memories:[]}}; // owner-authorized revised original
    entered.resolve();await release.promise;
    return trialReplay(old.target.id);
  });
  // Deferring changes only the question. Evidence freshness alone cannot
  // fence a late model response in that case.
  let updated:typeof old.pending;
  try{
    const accepted=await old.retry();assert.equal(accepted.statusCode,202,accepted.body);
    const timer=setTimeout(()=>entered.reject(Error('Replay did not reach the model')),15_000);
    try{await entered.promise;}finally{clearTimeout(timer);}
    assert.deepEqual(await old.read(),old.pending,'a replay must leave the real answer path open');
    const answer=await f.api('POST','/api/owner-questions/'+old.pending.id+'/reply',
      {action,...(action==='answer'?{choiceId:'visitor'}:{}),expectedRevision:old.pending.revision,requestId:randomUUID()});
    assert.equal(answer.statusCode,200,answer.body);
    updated=answer.json();
  }finally{release.resolve();}
  await f.node.memoryPipeline.run(old.job.id);
  if(action==='answer')await f.node.memoryPipeline.run(updated.continuationId!.slice('memory:'.length));
  f.check();
  const current=await old.read();
  assert.equal(current.state,action==='answer'?'answered':'deferred');
  assert.equal(current.revision,updated.revision);
  assert.equal(current.continuationId,updated.continuationId);
  assert.deepEqual(current.messages,updated.messages);
  const replies=updated.messages.filter(m=>m.role==='user');
  assert.equal(replies.length,1);
  if(action==='answer')assert.equal(replies[0].text,old.pending.choices[0].answer);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,1);
  assert.deepEqual(await cardIds(f),[],'the held obsolete assessment cannot publish');
  assert.ok(!(await f.checkpoints()).includes(old.target.id));
});

test('failure at the replay checkpoint rolls back publication and question retirement together',async t=>{
  const f=await autonomyFixture(t),old=await historicalWait(t,f,true);
  f.respond(()=>trialReplay(old.target.id));
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  try{
    const accepted=await old.retry();assert.equal(accepted.statusCode,202,accepted.body);
    const failed=await f.node.memoryPipeline.run(old.job.id);f.check();
    assert.notEqual(failed.status,'completed');
    assert.equal(f.calls.length,1);
    assert.ok(failed.batches.some(batch=>batch.status==='failed'),'the failed attempt must remain visible');
    assert.deepEqual(await old.read(),old.pending);
    assert.deepEqual(await cardIds(f),[...old.job.memoryIds].sort());
    assert.deepEqual(await f.checkpoints(),[old.sibling!.id]);
  }finally{await restore();}
  await f.restart();
  assert.deepEqual(await old.read(),old.pending);
  const accepted=await f.api('POST',old.path,{...old.command,requestId:randomUUID()});
  assert.equal(accepted.statusCode,202,accepted.body);
  const done=await f.node.memoryPipeline.run(old.job.id);f.check();
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(done.memoryCount,old.job.memoryCount+1);
  assert.deepEqual(await cardIds(f),[...done.memoryIds].sort());
  assert.equal((await old.read()).state,'superseded');
});
