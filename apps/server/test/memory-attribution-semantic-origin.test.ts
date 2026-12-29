import assert from 'node:assert/strict';
import test from 'node:test';
import {memoryTargetAnchor,type MemoryWorkMember} from '../src/memory-work-contract.js';
import {published} from './fixtures/memory-attribution-review.js';
import {autonomyFixture} from './fixtures/memory-autonomy.js';
import {commands,historical} from './fixtures/memory-historical-wait.js';
import {
  assessment,assertNoOwnerEffects,challenge,empty,offer,permissions,promise,
} from './fixtures/memory-semantic.js';

type Sent=NonNullable<ReturnType<typeof challenge>>['questions'][number];
const provenance=(row:Sent)=>[row.target,row.purpose,row.reasonSource,row.reason,row.memberReason];

for(const [originIndex,explicit] of [[0,false],[1,true],[1,false]] as const){
  test('semantic recorded origin '+memoryTargetAnchor(originIndex)+' / '+(explicit?'explicit offset':'repeated offset-free quote'),async t=>{
    const f=await autonomyFixture(t),p=f.node.memoryPipeline;
    const parts=['Harbor watch','Return watch'].map(title=>(title+'. Voice 3: '+promise).padEnd(256,'.'));
    const a=await f.add('log',parts.join(''));
    const selected=await f.create([a],[],undefined,256);
    const ranges=parts.map((part,i)=>({id:a.id,offset:i*256,length:part.length}));
    assert.deepEqual(selected.batches.map(b=>b.evidenceRanges),ranges.map(range=>[range]));
    const origin=selected.batches[originIndex],other=selected.batches[1-originIndex];
    const proposals=selected.batches.map((_,i)=>i===originIndex?offer(a.id,'past','attribution'):offer(a.id,'fallback'));
    const shown=proposals[originIndex],linked=proposals[1-originIndex];
    assert.equal(shown.question.prompt,linked.question.prompt);
    assert.deepEqual(shown.question.choices,linked.question.choices);
    assert.equal(shown.question.reason,linked.reason);
    assert.notEqual(shown.reason,linked.reason);
    assert.deepEqual(shown.question.evidence,linked.question.evidence);
    if(explicit){
      for(const [i,proposal] of proposals.entries()){
        proposal.question.evidence[0].offset=ranges[i].offset+parts[i].indexOf(promise);
      }
    }

    // Make the chosen parent publish first through the normal job dependency
    // mechanism. Keep the original indices, ranges, provider and link creation.
    const enqueue=p.engine.enqueue.bind(p.engine);
    const order=t.mock.method(p.engine,'enqueue',(...[operation,kind,input,options]:Parameters<typeof enqueue>)=>{
      if(operation==='memory:'+selected.id&&kind==='memory.batch'&&input.batchId===other.id){
        return enqueue(operation,kind,input,{...options,dependencies:[...(options?.dependencies??[]),origin.id]});
      }
      return enqueue(operation,kind,input,options);
    });
    const byAnchor=new Map(selected.batches.map((batch,i)=>[batch.coverage![0].anchorKey,proposals[i]]));
    const {job,questions}=await historical(t,f,selected,{
      question:m=>byAnchor.get(m.anchorKey)!.question,memberReason:m=>byAnchor.get(m.anchorKey)!.reason,
    }).finally(()=>order.mock.restore());
    assert.equal(f.calls.length,0);
    assert.equal(questions.length,1);
    const old=commands(f,job.id,questions[0]);
    const links=job.batches.flatMap(b=>b.coverage!);
    assert.deepEqual(links.map(m=>[m.state,m.questionId]),Array(2).fill(['needs_owner_input',old.pending.id]));
    assert.equal(new Set(links.map(m=>m.anchorKey)).size,2);
    assert.deepEqual(await f.checkpoints(),[]);
    for(const batch of job.batches){
      const scope=p['contextReadScope'](job,await p['batch'](batch.id));
      assert.deepEqual(scope.chunks.map(({id,offset,length})=>({id,offset,length})),ranges);
    }

    // Read the generated provider record before retirement removes its private
    // context. A prompt or quote search cannot tell these two ranges apart.
    const stored=await f.node.store.db.get<{payload:string}>(
      "SELECT json->>'private' AS payload FROM owner_questions WHERE id=$1",[old.pending.id]);
    assert.ok(stored?.payload);
    const recorded=JSON.parse(stored.payload).context as {jobId:string;batchId:string;member:MemoryWorkMember;purpose:string};
    assert.deepEqual([recorded.jobId,recorded.batchId,recorded.member.anchorKey,recorded.purpose],
      [job.id,origin.id,origin.coverage![0].anchorKey,'attribution']);
    assert.equal(recorded.member.reason,shown.reason);
    assert.equal(recorded.member.question?.reason,shown.question.reason);
    assert.deepEqual(old.pending.evidence,shown.question.evidence.map(span=>({...span,ref:a.material.ref})));
    assert.equal(old.pending.reason,shown.question.reason);
    const recordedIndex=links.findIndex(m=>m.anchorKey===recorded.member.anchorKey);
    assert.equal(recordedIndex,originIndex);

    const before=await permissions(f);
    f.respond(()=>({json:{memories:[],coverage:[empty('T01'),empty('T02')],
      attributionAssessments:[assessment('presented'),assessment('T02'),assessment('T01')]}}));
    const accepted=await old.retry();
    assert.equal(accepted.statusCode,202,accepted.body);
    const done=await p.run(job.id);
    f.check();
    assert.equal(f.calls.length,1);
    const [turn]=f.calls,input=challenge(turn);
    assert.ok(input?.presented);
    assert.deepEqual(turn.members.map(({id,offset,length})=>({id,offset,length})),ranges);
    assert.deepEqual(input.questions.map(provenance),proposals.map(({question,reason},i)=>[
      memoryTargetAnchor(i),question.purpose,question.reason?'question':'member',question.reason??reason,reason,
    ]));
    for(const [i,q] of input.questions.entries()){
      assert.deepEqual([q.prompt,q.choices,q.evidence],[old.pending.prompt,old.pending.choices,proposals[i].question.evidence]);
    }
    assert.deepEqual([input.presented.prompt,input.presented.choices],[old.pending.prompt,old.pending.choices]);
    assert.deepEqual(input.presented.evidence.map(({id,quote,offset})=>[id,quote,offset]),
      old.pending.evidence.map(({id,quote,offset})=>[id,quote,offset]));
    assert.deepEqual(provenance(input.presented),
      [memoryTargetAnchor(recordedIndex),recorded.purpose,'question',old.pending.reason,recorded.member.reason],
      'the separate presentation must be bound to the provider-recorded member');
    assert.equal(done.status,'completed',done.errorCode);
    assert.equal((await old.read()).state,'superseded');
    assert.deepEqual(await f.checkpoints(),[a.id,a.id]);
    assert.deepEqual(done.batches.flatMap(b=>b.coverage!).map(m=>[m.state,m.questionId]),
      Array(4).fill(['no_candidates',undefined]));
    assert.deepEqual(await published(f),[]);
    await assertNoOwnerEffects(f,before);
  });
}
