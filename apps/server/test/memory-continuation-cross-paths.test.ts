import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import type {MemoryJobDetail} from '../src/memory-pipeline.js';
import {memoryTargetAnchor,type MemoryWorkCoverage} from '../src/memory-work-contract.js';
import type {QueryAgent} from '../src/query-agent.js';
import {dialogue,fact,observation,question} from './fixtures/memory-autonomy.js';
import {blocked,continuationFixture,type ContinuationFixture} from './fixtures/memory-continuation.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

// Extend only the scripted model's JSON for proposals the basic fixture
// cannot express. Its validation callback and the pipeline see the same
// answer, with the original session's reads, citations and dependencies.
function scriptProposal(t:TestContext,f:ContinuationFixture,
  propose:(draft:{memories:ReturnType<typeof observation>[];coverage:MemoryWorkCoverage})=>void){
  const query=f.node.agent.query.bind(f.node.agent);
  function proposal<T extends {answer:string}>(result:T){
    const draft=JSON.parse(result.answer);
    propose(draft);
    return {...result,answer:JSON.stringify(draft)};
  }
  const scripted:QueryAgent['query']=async(input,lease)=>{
    if(input.traceContext?.phase!=='extract'||!input.taskContext?.memoryWork)return query(input,lease);
    const validate=input.validateOutput;
    return proposal(await query({...input,validateOutput:validate&&(result=>validate(proposal(result)))},lease));
  };
  t.mock.method(f.node.agent,'query',scripted);
}

function member(job:MemoryJobDetail,batchId:string,id:string){
  const rows=job.batches.find(batch=>batch.id===batchId)?.coverage?.filter(row=>row.id===id);
  assert.equal(rows?.length,1);
  return rows![0];
}

test('a retained neutral observation survives two capacity splits and a revised admission reason exactly once',async t=>{
  const f=await continuationFixture(t);
  const [a]=await f.add('heading','The trial log contains a heading.');
  const [b]=await f.add('trial',dialogue);
  const [c]=await f.add('north','The north gate opened.');
  const [d]=await f.add('south','The south gate opened.');
  f.respond(()=>({checked:[b],incomplete:[c,d]}));
  scriptProposal(t,f,({coverage,memories})=>{
    if(!memories.length)return;
    memories[0]=observation(b);
    if(coverage.length===1)memories[0].admission.reason='The log records the change of venue.';
    else{
      const row=coverage.find(row=>row.state==='checked')!;
      row.state='needs_owner_input';
      row.question=question(b).question;
    }
  });
  const initial=await f.run((await f.create([a,b,c,d])).id),root=blocked(initial);
  const anchor=memoryTargetAnchor(1);
  assert.deepEqual(f.calls.map(turn=>turn.questions.map(q=>q.target)),[[],[anchor],[anchor]]);
  const turn=f.calls[2],prior=await f.saved(initial.id,turn);
  assert.deepEqual(prior.result.unresolvedAttribution,[member(initial,root.id,b).anchorKey]);
  assert.equal(root.evaluation?.incompleteTargets,3);
  assert.deepEqual(initial.memoryIds,[]);
  await f.checkpoints(initial,[]);

  f.rejectLargeRequests('overflow');
  f.respond(({ids})=>({checked:ids.filter(id=>id===b)}));
  const done=await f.retry(initial.id,root.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.deepEqual(f.refused.map(call=>call.ids),[[b,c,d],[b,c]]);
  const leaves=f.calls.slice(3);
  assert.deepEqual(leaves.map(call=>call.ids).sort(),[[b],[c],[d]].sort());
  const leaf=leaves.find(call=>call.ids[0]===b)!;
  const [outer,inner]=f.refused.map(call=>done.batches.find(batch=>batch.id===call.batchId)!);
  assert.ok(outer.supersededBy?.includes(inner.id)&&inner.supersededBy?.includes(leaf.batchId));
  await f.checkpoints(done,[a,b,c,d]);
  await f.restart();
  const restored=await f.read(initial.id),parent=restored.batches.find(batch=>batch.id===root.id)!;
  assert.equal(f.calls.length,6);
  const kept=await f.node.memories.get(parent.memoryIds[0]);
  assert.equal(kept.runId,turn.runId);
  assert.deepEqual(kept.reviewReceipt,prior.reviewReceipt);
  assert.equal(kept.admission.reason,observation(b).admission.reason);
  assert.deepEqual(kept.evidence.map(({id,quote,offset})=>({id,quote,offset})),[{id:b,quote:fact,offset:dialogue.indexOf(fact)}]);
  assert.equal(restored.memoryCount,1,'the B leaf must reuse the retained publication across both splits');
  assert.deepEqual((await f.node.memories.list({status:'published',layer:'all'})).map(card=>card.id),[kept.id]);
  for(const id of [root.id,outer.id,inner.id,leaf.batchId]){
    const row=member(restored,id,b);
    assert.equal(row.state,'checked');
    assert.deepEqual(row.memoryIds,[kept.id]);
  }
});

test('whole-job retry after a correction rollback leaves the original verdict usable by exact retry',async t=>{
  const f=await continuationFixture(t);
  const [a]=await f.add('amended','The K7 trial ended at noon.');
  const [b]=await f.add('retained','The K7 trial used an amber lens.');
  const [gap]=await f.add('pending','The K7 trial took place indoors.');
  f.respond(()=>({checked:[a]}));
  const old=await f.run((await f.create([a])).id);
  assert.equal(old.status,'completed',old.errorCode);
  const original=await f.node.memories.get(old.memoryIds[0]);
  f.respond(()=>({checked:[a,b],incomplete:[gap]}));
  const initial=await f.run((await f.create([a,b,gap],'2026-10-10T10:00:00Z')).id),batch=blocked(initial);
  const turn=f.calls[1],prior=await f.saved(initial.id,turn);
  const correction=await f.node.app.inject({method:'POST',url:'/api/memories/'+original.id+'/correct',headers:f.headers,
    payload:{version:original.version,title:'Trial time',statement:'The trial ended at one.'}});
  assert.equal(correction.statusCode,200,correction.body);
  const corrected=await f.node.memories.get(correction.json().id);
  assert.equal(corrected.correction?.memoryId,original.id);
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  try{
    const rolledBack=await f.retry(initial.id,batch.id);
    assert.equal(blocked(rolledBack,'memory_publication_failed').id,batch.id);
    assert.deepEqual(rolledBack.memoryIds,[]);
    await f.checkpoints(rolledBack,[]);
  }finally{await restore();}
  await f.restart();
  f.respond(()=>({}));
  const retry=await f.node.app.inject({method:'POST',url:'/api/memory-jobs/'+initial.id+'/retry',headers:f.headers,payload:{}});
  assert.equal(retry.statusCode,202,retry.body);
  const whole=await f.settle(initial.id);
  assert.equal(blocked(whole).id,batch.id);
  assert.deepEqual(whole.configuration,initial.configuration);
  assert.deepEqual(whole.memoryIds,[]);
  assert.equal(f.calls.length,2);
  assert.deepEqual(await f.saved(initial.id,turn),prior);
  await f.checkpoints(whole,[]);
  await f.checkpoints(old,[a]);

  const done=await f.retry(initial.id,batch.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.deepEqual(f.calls.slice(2).map(call=>call.ids),[[gap]]);
  assert.equal(done.memoryCount,1);
  const kept=await f.node.memories.get(done.memoryIds[0]);
  assert.equal(kept.runId,turn.runId);
  assert.equal(kept.reviewReceipt?.draftRunId,turn.runId);
  assert.notEqual(kept.reviewReceipt?.resultHash,prior.reviewReceipt.resultHash);
  assert.deepEqual(kept.evidenceIds,[b]);
  assert.deepEqual(member(done,batch.id,b).memoryIds,[kept.id]);
  assert.deepEqual(member(done,batch.id,a).memoryIds,[]);
  assert.equal(member(done,batch.id,gap).state,'no_candidates');
  assert.deepEqual(await f.node.memories.get(corrected.id),corrected);
  assert.deepEqual((await f.node.memories.list({status:'published',layer:'all'})).map(card=>card.id).sort(),[corrected.id,kept.id].sort());
  await f.checkpoints(done,[a,b,gap]);
});

test('closing a split decision as unknown resolves its ancestors and activity through restart',async t=>{
  const f=await continuationFixture(t);
  const [a]=await f.add('kept','The K7 gate opened.');
  const [b]=await f.add('decision',dialogue);
  const [c]=await f.add('empty','The K7 schedule was blank.');
  f.respond(()=>({checked:[a],incomplete:[b,c]}));
  const initial=await f.run((await f.create([a,b,c])).id),root=blocked(initial);
  const prompt='Should the indoor K7 trial be repeated?';
  scriptProposal(t,f,({coverage})=>{
    for(const row of coverage)if(row.question)row.question={purpose:'decision',prompt,choices:[],
      evidence:[{id:b,quote:fact}],reason:'Only the owner can decide whether to repeat the trial.'};
  });
  f.rejectLargeRequests('overflow');
  f.respond(({ids})=>({ask:ids.includes(b)?b:undefined}));
  const waiting=await f.retry(initial.id,root.id);
  assert.equal(waiting.status,'waiting_for_input',waiting.errorCode);
  assert.deepEqual(f.refused.map(call=>call.ids),[[b,c]]);
  assert.deepEqual(f.calls.slice(1).map(call=>call.ids).sort(),[[b],[c]].sort());
  const split=f.refused[0].batchId,leaf=f.calls.find(call=>call.ids.length===1&&call.ids[0]===b)!.batchId;
  const target=member(waiting,leaf,b);
  assert.equal(target.state,'needs_owner_input');
  assert.equal(target.question?.purpose,'decision');
  assert.ok(target.questionId);
  assert.ok(waiting.batches.find(batch=>batch.id===split)?.supersededBy?.includes(leaf));
  assert.equal(member(waiting,root.id,b).state,'incomplete');
  assert.equal(member(waiting,root.id,c).state,'no_candidates');
  await f.checkpoints(waiting,[a,c]);
  const url='/api/owner-questions/'+target.questionId;
  const pending=await f.node.app.inject({url,headers:f.headers});
  assert.equal(pending.statusCode,200,pending.body);
  assert.equal(pending.json().state,'open');
  assert.equal(pending.json().prompt,prompt);
  const reply=await f.node.app.inject({method:'POST',url:url+'/reply',headers:f.headers,
    payload:{action:'unknown',requestId:randomUUID(),expectedRevision:pending.json().revision}});
  assert.equal(reply.statusCode,200,reply.body);
  assert.equal(reply.json().state,'closed');
  assert.equal(reply.json().continuationId,undefined);
  await f.settle(initial.id);
  await f.restart();
  const done=await f.read(initial.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(f.calls.length,3);
  assert.deepEqual(done.memoryIds,waiting.memoryIds);
  await f.checkpoints(done,[a,b,c]);
  const closed=member(done,leaf,b);
  assert.equal(closed.state,'no_candidates');
  assert.deepEqual(closed.memoryIds,[]);
  assert.deepEqual(member(done,root.id,c),member(waiting,root.id,c));
  const activity=await f.node.app.inject({url:'/api/work-activity/'+encodeURIComponent('memory:'+done.id),headers:f.headers});
  assert.equal(activity.statusCode,200,activity.body);
  const {progress,branches}=activity.json();
  const parent=branches.find((row:{id:string})=>row.id===root.id);
  assert.ok(parent);
  assert.deepEqual({
    ancestors:[split,root.id].map(id=>member(done,id,b).state),
    job:[progress.completed,progress.total],parent:[parent.progress.completed,parent.progress.total],
  },{ancestors:['no_candidates','no_candidates'],job:[3,3],parent:[3,3]});
});
