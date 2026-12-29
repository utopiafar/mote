import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {ProviderFailure} from '@mote/shared';
import type {MemoryJobDetail,MemoryPipelineQuery} from '../src/memory-pipeline.js';
import {memoryTargetAnchor} from '../src/memory-work-contract.js';
import {published} from './fixtures/memory-attribution-review.js';
import {autonomyFixture,dialogue,fact,observation,question,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {blocked} from './fixtures/memory-continuation.js';
import {commands} from './fixtures/memory-historical-wait.js';
import {assessment,assertChallenge,assertNoOwnerEffects,challenge,checked,empty,permissions} from './fixtures/memory-semantic.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

function member(job:MemoryJobDetail,batchId:string,id:string){
  const rows=job.batches.find(batch=>batch.id===batchId)?.coverage?.filter(row=>row.id===id);
  assert.equal(rows?.length,1);
  return rows![0];
}

async function settle(f:AutonomyFixture,id:string){
  await f.node.memoryPipeline.run(id);
  const steps=(await f.node.executor.list({operationId:'memory:'+id})).items;
  await f.node.executor.drain(steps.filter(step=>step.kind==='memory.topics').map(step=>step.id));
  f.check();
  return f.node.memoryPipeline.get(id);
}

// The first assessment can retain B's independent observation while its
// speaker remains unresolved. In either history B's eventual leaf has no
// candidate of its own and opens a real, untyped owner question.
async function splitWait(t:TestContext,retainB:boolean){
  const f=await autonomyFixture(t);
  const a=await f.add('heading','The K7 gate opened.'),b=await f.add('trial',dialogue);
  const c=await f.add('north','The north gate was closed.');
  const gaps=retainB?[c,await f.add('south','The south gate was closed.')]:[b,c];
  const targets=retainB?[a,b,...gaps]:[a,...gaps];
  for(const {material} of targets){
    await f.node.materialMemoryWork.observe(material.id,['material'],{inputKey:material.revision,change:'rebuild',automatic:false});
    assert.ok(await f.node.materialMemoryWork.readyForMemory(material.ref));
  }
  const proposal=question(b.id),selected=await f.create(targets);
  assert.equal(selected.batches.length,1);
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),targets.map(m=>m.id));
    const coverage=gaps.map(gap=>({key:memoryTargetAnchor(targets.indexOf(gap)),state:'incomplete',
      candidateIndexes:[],reason:'This gate entry remains unassessed.'}));
    if(!retainB)return {json:{memories:[observation(a.id,a.text)],coverage}};
    // Repeat the intact question through the bounded follow-up. The initial
    // mixed verdict must stay private until the exact batch retry.
    return {json:{memories:[observation(b.id)],coverage:[
      {...proposal,key:'T02',candidateIndexes:[0]},...coverage,
    ],...(challenge(turn)?{attributionAssessments:[assessment('T02')]}:{})}};
  });
  const initial=await f.run(selected.id),root=blocked(initial);
  assert.deepEqual(f.calls.map(turn=>challenge(turn)?.questions.map(q=>q.target)??[]),retainB?[[],['T02'],['T02']]:[[]]);
  assert.equal(root.evaluation?.incompleteTargets,targets.length-1);
  assert.ok(root.reviewReceipt);
  assert.equal(root.reviewReceipt.decision,'not_required');
  assert.deepEqual(await f.checkpoints(),[]);
  assert.deepEqual(await published(f),[]);

  // Refuse only multi-target follow-ups. Every successful extraction and
  // challenge still goes through the real adapter and delivery validation.
  const phases=f.node.memoryPipeline['options'].phases,query=phases.query.bind(phases);
  const refused:{id:string;ids:string[]}[]=[];
  const overflow=t.mock.method(phases,'query',async (input:MemoryPipelineQuery)=>{
    if(input.evidenceIds.length===1)return query(input);
    const id=input.traceContext?.batchId;
    assert.ok(id);
    refused.push({id,ids:input.evidenceIds});
    throw new ProviderFailure({category:'permanent',code:'processing_limit',executionStarted:false},
      'Generated capacity refusal',{source:'runtime',stage:'startup',code:'input_too_large'});
  });
  const start=f.calls.length;
  f.respond(turn=>{
    assert.equal(turn.members.length,1);
    if(turn.members[0].id!==b.id)return {json:{memories:[]}};
    if(challenge(turn))assertChallenge(turn,[proposal]);
    return {json:{memories:[],coverage:[proposal],
      ...(challenge(turn)?{attributionAssessments:[assessment('T01','unclear')]}:{})}};
  });
  let waiting:MemoryJobDetail;
  try{
    const accepted=await f.api('POST','/api/memory-jobs/'+initial.id+'/retry',{batchId:root.id});
    assert.equal(accepted.statusCode,202,accepted.body);
    waiting=await settle(f,initial.id);
  }finally{overflow.mock.restore();}
  assert.equal(waiting.status,'waiting_for_input',waiting.errorCode);
  assert.equal(waiting.errorCode,'memory_owner_input_required');
  const ids=targets.slice(1).map(m=>m.id);
  assert.deepEqual(refused.map(call=>call.ids),retainB?[ids,[b.id,c.id]]:[ids]);
  assert.deepEqual(f.calls.slice(start).map(turn=>turn.members[0].id).sort(),[...ids,b.id].sort());
  const [pending,...extra]=await f.questions(initial.id);
  assert.ok(pending);
  assert.deepEqual(extra,[]);
  assert.equal(pending.state,'open');
  const leaf=waiting.batches.find(batch=>batch.coverage?.some(row=>row.questionId===pending.id));
  assert.ok(leaf);
  const row=member(waiting,leaf.id,b.id);
  assert.deepEqual([row.state,row.question,row.memoryIds],['needs_owner_input',proposal.question,[]]);
  assert.equal(row.question?.purpose,undefined);
  const ancestors=[root.id,...refused.map(call=>call.id)];
  for(const [i,id] of ancestors.entries()){
    const next:string=ancestors[i+1]??leaf.id,entry=member(waiting,id,b.id);
    assert.equal(entry.state,'incomplete');
    assert.deepEqual(entry.continuationBatchIds,[next]);
    if(i)assert.ok(waiting.batches.find(batch=>batch.id===id)?.supersededBy?.includes(next));
  }
  const complete=targets.filter(m=>m.id!==b.id).map(m=>m.id).sort();
  assert.deepEqual(await f.checkpoints(),complete);
  const [kept,...others]=await published(f);
  assert.ok(kept);
  assert.deepEqual(others,[]);
  assert.deepEqual(kept.reviewReceipt,root.reviewReceipt);
  assert.equal(kept.runId,root.reviewReceipt.draftRunId);
  assert.deepEqual(member(waiting,root.id,retainB?b.id:a.id).memoryIds,[kept.id]);

  const old=commands(f,waiting.id,pending);
  const replay=async (candidate?:ReturnType<typeof observation>)=>{
    const before=await permissions(f),count=f.calls.length;
    f.respond(turn=>{
      assert.deepEqual(turn.members.map(m=>m.id),[b.id]);
      assert.deepEqual(turn.seeds.map(m=>m.id),[b.id]);
      assertChallenge(turn,[proposal],pending);
      return {json:{memories:candidate?[candidate]:[],coverage:[candidate?checked():empty()],
        attributionAssessments:[assessment('T01'),assessment('presented')]}};
    });
    const response=await old.retry();
    assert.equal(response.statusCode,202,response.body);
    const current=await settle(f,waiting.id);
    assert.equal(f.calls.length,count+1);
    await assertNoOwnerEffects(f,before);
    const added=current.batches.filter(batch=>!waiting.batches.some(prior=>prior.id===batch.id));
    assert.equal(added.length,1);
    assert.deepEqual(added[0].evidenceRanges,leaf.evidenceRanges);
    assert.deepEqual(current.authorizedChunks,waiting.authorizedChunks);
    return added[0].id;
  };
  return {f,waiting,old,leaf,ancestors,b,c,kept,complete,replay};
}

for(const sameProof of [true,false]){
  test('split attribution replay / '+(sameProof?'reuses the ancestor observation with a new reason':'keeps a different proof separate'),async t=>{
    const {f,waiting,old,leaf,b,kept,complete,replay}=await splitWait(t,true);
    const candidate=observation(b.id);
    assert.equal(kept.statement,candidate.statement);
    assert.deepEqual(kept.admission,candidate.admission);
    assert.deepEqual(kept.evidence.map(e=>[e.id,e.quote,e.offset]),[[b.id,fact,dialogue.indexOf(fact)]]);
    candidate.admission.reason='The log records the change of venue.';
    if(!sameProof)candidate.evidence[0].quote='K7 trial was moved indoors.';
    const child=await replay(candidate);
    await f.restart();
    const done=await f.node.memoryPipeline.get(waiting.id);
    assert.equal(done.status,'completed',done.errorCode);
    assert.equal((await old.read()).state,'superseded');
    assert.deepEqual(await f.checkpoints(),[...complete,b.id].sort());
    assert.deepEqual(await f.node.memories.get(kept.id),kept);
    const cards=await published(f);
    assert.deepEqual([done.memoryCount,cards.length],sameProof?[1,1]:[2,2]);
    const linked=cards.find(card=>sameProof?card.id===kept.id:card.id!==kept.id);
    assert.ok(linked);
    assert.equal(linked.statement,kept.statement);
    assert.equal(linked.admission.reason,sameProof?kept.admission.reason:candidate.admission.reason);
    const span=candidate.evidence[0].quote;
    assert.deepEqual(linked.evidence.map(e=>[e.id,e.quote,e.offset]),[[b.id,span,dialogue.indexOf(span)]]);
    for(const id of [child,leaf.id]){
      const row=member(done,id,b.id);
      assert.deepEqual([row.state,row.memoryIds],['checked',[linked.id]]);
    }
  });
}

for(const rollback of [false,true]){
  test('split attribution closure / '+(rollback?'checkpoint rollback preserves the wait':'no_candidates reaches every ancestor and Activity'),async t=>{
    const {f,waiting,old,leaf,ancestors,b,c,kept,complete,replay}=await splitWait(t,false);
    const [root,split]=ancestors;
    const restore=rollback?await rejectPgWrites(f.node.store,'memory_checkpoints'):undefined;
    let child:string;
    try{child=await replay();}finally{await restore?.();}
    await f.restart();
    const done=await f.node.memoryPipeline.get(waiting.id);
    const replayed=done.batches.find(batch=>batch.id===child)!;
    assert.deepEqual(await published(f),[kept]);
    assert.deepEqual(member(done,root,c.id),member(waiting,root,c.id));
    if(rollback){
      assert.equal(replayed.errorCode,'memory_publication_failed');
      assert.equal(done.status,'waiting_for_input');
      assert.deepEqual(await old.read(),old.pending);
      assert.deepEqual(member(done,leaf.id,b.id),member(waiting,leaf.id,b.id));
      assert.deepEqual(await f.checkpoints(),complete);
    }else{
      assert.equal(done.status,'completed',done.errorCode);
      assert.equal((await old.read()).state,'superseded');
      assert.deepEqual(await f.checkpoints(),[...complete,b.id].sort());
      for(const id of [child,leaf.id]){
        const row=member(done,id,b.id);
        assert.deepEqual([row.state,row.memoryIds,row.questionId],['no_candidates',[],undefined]);
      }
    }
    const activity=await f.api('GET','/api/work-activity/'+encodeURIComponent('memory:'+done.id));
    assert.equal(activity.statusCode,200,activity.body);
    const {progress,branches}=activity.json();
    const parent=branches.find((row:{id:string})=>row.id===root);
    assert.ok(parent);
    const count=rollback?2:3,state=rollback?'incomplete':'no_candidates';
    assert.deepEqual({
      ancestors:[split,root].map(id=>member(done,id,b.id).state),
      job:[progress.completed,progress.total],parent:[parent.progress.completed,parent.progress.total],
    },{ancestors:[state,state],job:[count,3],parent:[count,3]});
  });
}
