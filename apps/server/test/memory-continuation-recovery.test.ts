import assert from 'node:assert/strict';
import test from 'node:test';
import type {MemoryBatch} from '../src/memory-pipeline.js';
import {memoryTargetAnchor} from '../src/memory-work-contract.js';
import {dialogue,prompt,question} from './fixtures/memory-autonomy.js';
import {blocked,continuationFixture} from './fixtures/memory-continuation.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

function member(batch:MemoryBatch,id:string){
  const matches=batch.coverage?.filter(row=>row.id===id);
  assert.equal(matches?.length,1);
  return matches![0];
}

function assertSingletons(turns:{ids:string[]}[],expected:string[]){
  assert.ok(turns.every(turn=>turn.ids.length===1));
  assert.deepEqual(turns.flatMap(turn=>turn.ids).sort(),[...expected].sort());
}

test('an explicit gap beside exhausted attribution can advance on exact owner retry',async t=>{
  const f=await continuationFixture(t);
  const [a]=await f.add('empty','The log contains a heading.');
  const [b]=await f.add('trial','The K7 trial started at noon.');
  const [c]=await f.add('speaker',dialogue);
  // Keep proposing the same attribution question through both bounded
  // turns. Neither delivery nor classification completes its target.
  f.respond(()=>({incomplete:[b],ask:c}));
  const initial=await f.run((await f.create([a,b,c])).id),batch=blocked(initial);
  assert.equal(f.calls.length,3);
  for(const turn of f.calls.slice(1)){
    assert.equal(turn.questions.length,1);
    const [{target,prompt,reason,choices,evidence}]=turn.questions;
    assert.equal(target,memoryTargetAnchor(turn.ids.indexOf(c)));
    assert.deepEqual({prompt,reason,choices,evidence},question(c).question);
  }
  const prior=await f.saved(initial.id,f.calls[2]);
  assert.deepEqual(prior.result.unresolvedAttribution,[member(batch,c).anchorKey]);
  assert.equal(batch.evaluation?.assessedTargets,1);
  assert.equal(batch.evaluation?.incompleteTargets,2);
  for(const id of [b,c])assert.equal(member(batch,id).state,'incomplete');
  await f.checkpoints(initial,[]);
  await f.restart();
  assert.deepEqual(await f.saved(initial.id,f.calls[2]),prior);
  assert.equal(f.calls.length,3);

  // A fresh assessment can cover the residual pair or fall back to the
  // complete scope. Resolve C only in response to an actual challenge.
  f.respond(({ids,questions})=>({
    checked:ids.includes(b)?[b]:[],
    ask:ids.includes(c)&&!questions.length?c:undefined,
  }));
  const done=await f.retry(initial.id,batch.id);
  const fresh=f.calls.slice(3);
  assert.ok(fresh.length,'the exact retry replayed both gaps without attempting either one');
  assert.ok(fresh.some(turn=>turn.ids.includes(b)));
  assert.ok(fresh.some(turn=>turn.questions.some(q=>q.prompt===prompt&&q.target===memoryTargetAnchor(turn.ids.indexOf(c)))));
  assert.equal(done.status,'completed',done.errorCode);
  const parent=done.batches.find(row=>row.id===batch.id)!;
  assert.deepEqual([a,b,c].map(id=>member(parent,id).state),['no_candidates','checked','no_candidates']);
  assert.equal(done.memoryCount,1);
  assert.deepEqual((await f.node.memories.get(done.memoryIds[0])).evidenceIds,[b]);
  await f.checkpoints(done,[a,b,c]);
  const questions=await f.node.app.inject({url:'/api/owner-questions?operationId='+encodeURIComponent('memory:'+done.id),headers:f.headers});
  assert.equal(questions.statusCode,200,questions.body);
  assert.deepEqual(questions.json().items,[]);
});

test('a correction filtered before a checkpoint rollback can be reapplied after restart',async t=>{
  const f=await continuationFixture(t);
  const [a]=await f.add('amended','The K7 trial ended at noon.');
  const [b]=await f.add('independent','The K7 trial used an amber lens.');
  const [gap]=await f.add('pending','The K7 trial took place indoors.');
  // The earlier recipe clock gives the old publication its own checkpoint.
  f.respond(()=>({checked:[a]}));
  const old=await f.run((await f.create([a])).id);
  assert.equal(old.status,'completed',old.errorCode);
  const original=await f.node.memories.get(old.memoryIds[0]);
  f.respond(()=>({checked:[a,b],incomplete:[gap]}));
  const initial=await f.run((await f.create([a,b,gap],'2026-10-10T10:00:00Z')).id),batch=blocked(initial);
  const turn=f.calls[1],prior=await f.saved(initial.id,turn);
  assert.deepEqual(turn.ids,[a,b,gap]);
  assert.equal(batch.evaluation?.resultHash,prior.reviewReceipt.resultHash);
  const correction=await f.node.app.inject({method:'POST',url:'/api/memories/'+original.id+'/correct',headers:f.headers,
    payload:{version:original.version,title:'Trial time',statement:'The trial ended at one.'}});
  assert.equal(correction.statusCode,200,correction.body);
  const corrected=await f.node.memories.get(correction.json().id);
  assert.equal(corrected.correction?.memoryId,original.id);
  assert.equal(await f.node.memories.deletions.snapshot(),prior.reviewReceipt.deletionSnapshot);
  const activeIds=async()=>(await f.node.memories.list({status:'published',layer:'all'})).map(card=>card.id).sort();
  assert.deepEqual(await activeIds(),[corrected.id]);

  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  try{
    const rolledBack=await f.retry(initial.id,batch.id);
    assert.equal(blocked(rolledBack,'memory_publication_failed').id,batch.id);
    assert.deepEqual(rolledBack.memoryIds,[]);
    assert.equal(rolledBack.batches.length,1);
    assert.deepEqual(await activeIds(),[corrected.id]);
    await f.checkpoints(rolledBack,[]);
    await f.checkpoints(old,[a]);
    assert.equal(f.calls.length,2);
  }finally{await restore();}
  await f.restart();
  assert.deepEqual(await f.saved(initial.id,turn),prior);
  f.respond(()=>({}));
  const done=await f.retry(initial.id,batch.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.deepEqual(f.calls.slice(2).map(call=>call.ids),[[gap]]);
  assert.equal(done.memoryCount,1);
  const kept=await f.node.memories.get(done.memoryIds[0]),parent=done.batches.find(row=>row.id===batch.id)!;
  assert.equal(kept.runId,turn.runId);
  assert.deepEqual(kept.evidenceIds,[b]);
  assert.equal(kept.evidence[0].quote,'The K7 trial used an amber lens.');
  assert.equal(kept.reviewReceipt?.draftRunId,turn.runId);
  assert.notEqual(kept.reviewReceipt?.resultHash,prior.reviewReceipt.resultHash);
  assert.deepEqual(member(parent,b).memoryIds,[kept.id]);
  assert.deepEqual(member(parent,a).memoryIds,[]);
  assert.equal(member(parent,gap).state,'no_candidates');
  assert.deepEqual(await f.node.memories.get(corrected.id),corrected);
  assert.equal((await f.node.memories.get(original.id)).supersededBy,corrected.id);
  assert.deepEqual(await activeIds(),[corrected.id,kept.id].sort());
  await f.checkpoints(done,[a,b,gap]);
  await f.checkpoints(old,[a]);
});

test('a retained all-incomplete verdict cannot prevent splitting a later preflight failure',async t=>{
  const f=await continuationFixture(t);
  const [a]=await f.add('first','The first K7 run started.');
  const [b]=await f.add('second','The second K7 run started.');
  f.respond(({ids})=>({incomplete:ids}));
  const initial=await f.run((await f.create([a,b])).id),batch=blocked(initial);
  assert.equal(batch.evaluation?.assessedTargets,0);
  assert.equal(batch.evaluation?.incompleteTargets,2);
  const prior=await f.saved(initial.id,f.calls[0]);

  // Reject every multi-target request, without the diagnostic that would
  // trigger an immediate transport split. Singletons genuinely succeed.
  f.rejectLargeRequests('preflight');
  f.respond(()=>({}));
  const failed=await f.retry(initial.id,batch.id);
  assert.equal(blocked(failed,'processing_limit').id,batch.id);
  assert.deepEqual(f.refused,[{batchId:batch.id,ids:[a,b]}]);
  const phases=(await f.steps(initial.id)).filter(step=>step.input.batchId===batch.id&&step.input.phase==='extract');
  const current=phases.find(step=>step.state==='failed'),previous=phases.find(step=>step.state==='succeeded');
  assert.ok(current&&previous);
  assert.equal(current.input.generation,previous.input.generation);
  assert.notEqual(current.input.inputHash,previous.input.inputHash);
  assert.equal((await f.node.executor.failure(current.id))?.executionStarted,false);
  await f.checkpoints(failed,[]);
  await f.restart();
  assert.deepEqual(await f.saved(initial.id,f.calls[0]),prior);
  const done=await f.retry(initial.id,batch.id);
  assert.deepEqual(f.refused,[{batchId:batch.id,ids:[a,b]}],'the rejected full request must not recur');
  assert.equal(done.status,'completed',done.errorCode);
  assertSingletons(f.calls.slice(1),[a,b]);
  assert.deepEqual(done.configuration,initial.configuration);
  assert.equal(done.memoryCount,0);
  await f.checkpoints(done,[a,b]);
});

test('automatic transport splitting of a continuation resolves exact parent anchors and activity',async t=>{
  const f=await continuationFixture(t);
  const [a]=await f.add('kept','The K7 gate opened.');
  const [b]=await f.add('reported','The K7 weather station reported rain.');
  const [c]=await f.add('blank','The K7 schedule was blank.');
  f.respond(()=>({checked:[a],incomplete:[b,c]}));
  const initial=await f.run((await f.create([a,b,c])).id),batch=blocked(initial);
  assert.equal(batch.evaluation?.incompleteTargets,2);
  f.rejectLargeRequests('overflow');
  f.respond(({ids})=>({checked:ids.filter(id=>id===b)}));
  const done=await f.retry(initial.id,batch.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(f.refused.length,1);
  assert.deepEqual(f.refused[0].ids,[b,c]);
  const split=done.batches.find(row=>row.id===f.refused[0].batchId)!;
  assert.notEqual(split.id,batch.id);
  assert.equal(split.supersededBy?.length,2);
  assertSingletons(f.calls.slice(1),[b,c]);
  assert.equal(done.memoryCount,2);
  await f.checkpoints(done,[a,b,c]);
  await f.restart();
  const restored=await f.read(initial.id),parent=restored.batches.find(row=>row.id===batch.id)!;
  assert.equal(f.calls.length,3);
  assert.deepEqual(parent.reviewReceipt,batch.reviewReceipt);
  assert.equal((await f.node.memories.get(parent.memoryIds[0])).runId,f.calls[0].runId);
  for(const id of [b,c]){
    const leaf=restored.batches.find(row=>split.supersededBy!.includes(row.id)&&row.evidenceRanges[0].id===id)!;
    const target=member(parent,id),resolved=member(leaf,id);
    assert.equal(resolved.state,id===b?'checked':'no_candidates');
    assert.equal(resolved.anchorKey,target.anchorKey);
    assert.equal(resolved.fingerprint,target.fingerprint);
    assert.equal(target.state,resolved.state,'parent coverage must follow the split through restart');
    assert.deepEqual(target.memoryIds,resolved.memoryIds);
    assert.equal(target.reason,undefined);
    assert.ok(target.continuationBatchIds?.some(link=>link===leaf.id||link===split.id));
  }
  const activity=await f.node.app.inject({url:'/api/work-activity/'+encodeURIComponent('memory:'+initial.id),headers:f.headers});
  assert.equal(activity.statusCode,200,activity.body);
  const {progress,branches}=activity.json();
  const branch=branches.find((row:{id:string})=>row.id===parent.id);
  assert.ok(branch);
  assert.deepEqual([progress.total,progress.completed],[3,3]);
  assert.deepEqual([branch.progress.total,branch.progress.completed],[3,3]);
});

test('an unchanged evaluated subset reuses its verdict after a peer checkpointed the first target',async t=>{
  const f=await continuationFixture(t);
  const [a]=await f.add('peer','The K7 north gate opened.');
  const [b]=await f.add('retained','The K7 south gate opened.');
  const [c]=await f.add('remaining','The K7 west gate opened.');
  const frozen=await f.create([a,b,c]);
  assert.equal(frozen.batches[0].evidenceRanges.length,3);
  f.respond(()=>({checked:[a]}));
  const peer=await f.run((await f.create([a])).id);
  assert.equal(peer.status,'completed',peer.errorCode);
  await f.checkpoints(frozen,[a]);
  const before=await f.node.memories.get(peer.memoryIds[0]);
  f.respond(()=>({checked:[b],incomplete:[c]}));
  const initial=await f.run(frozen.id),batch=blocked(initial);
  const turn=f.calls[1],prior=await f.saved(initial.id,turn);
  assert.deepEqual(turn.ids,[b,c]);
  assert.deepEqual(batch.coverage?.map(row=>row.anchorKey),turn.members.map(row=>row.anchorKey));
  assert.equal(batch.evidenceRanges.length,3);
  await f.restart();
  f.respond(()=>({}));
  const done=await f.retry(initial.id,batch.id);
  assert.deepEqual(f.calls.slice(2).map(call=>call.ids),[[c]],'B was already assessed in this exact input');
  assert.equal(done.status,'completed',done.errorCode);
  const parent=done.batches.find(row=>row.id===batch.id)!;
  assert.deepEqual(parent.reviewReceipt,prior.reviewReceipt);
  assert.deepEqual(parent.coverage?.map(row=>[row.id,row.state]),[[b,'checked'],[c,'no_candidates']]);
  assert.equal(done.memoryCount,1);
  const saved=await f.node.memories.get(done.memoryIds[0]);
  assert.equal(saved.runId,turn.runId);
  assert.deepEqual(saved.evidenceIds,[b]);
  assert.deepEqual(member(parent,b).memoryIds,[saved.id]);
  assert.deepEqual(await f.node.memories.get(before.id),before);
  await f.checkpoints(done,[a,b,c]);
});
