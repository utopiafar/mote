import assert from 'node:assert/strict';
import test from 'node:test';
import type {MemoryJobDetail} from '../src/memory-pipeline.js';
import {RANGE_SELECTION_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import type {MemoryOwnerQuestion} from '../src/memory-work-contract.js';
import {published} from './fixtures/memory-attribution-review.js';
import {autonomyFixture,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {commands,historical} from './fixtures/memory-historical-wait.js';
import {
  assessment,assertChallenge,assertNoOwnerEffects,challenge,checked,empty,offer,permissions,promise,transcript,waitingRow,
} from './fixtures/memory-semantic.js';

const unanimous=()=>({memories:[],coverage:[empty()],
  attributionAssessments:[assessment('T01'),assessment('presented')]});

// Both paths use the owner route and the actual deciding agent. A veto may
// terminate the phase immediately or survive repair. Neither can close a link.
async function replay(f:AutonomyFixture,job:MemoryJobDetail,old:ReturnType<typeof commands>,hold:boolean){
  const before=await permissions(f),start=f.calls.length;
  const response=await old.retry();
  assert.equal(response.statusCode,202,response.body);
  await f.node.memoryPipeline.run(job.id);
  f.check();
  const current=await f.node.memoryPipeline.get(job.id);
  const [original]=job.batches;
  const parent=current.batches.find(batch=>batch.id===original.id)!;
  const [child,...extra]=current.batches.filter(batch=>batch.id!==original.id);
  assert.ok(child);
  assert.equal(extra.length,0);
  assert.deepEqual(child.evidenceRanges,original.evidenceRanges);
  assert.deepEqual(current.authorizedChunks,job.authorizedChunks);
  assert.deepEqual(current.configuration,job.configuration);
  assert.deepEqual(parent.reviewReceipt,original.reviewReceipt);
  if(current.status==='completed'){
    assert.equal(f.calls.length-start,2,'closing requires the second response in this scenario');
  }
  assert.deepEqual(await published(f),[]);
  await assertNoOwnerEffects(f,before);
  const question=await old.read(),checkpoints=await f.checkpoints();
  if(hold){
    assert.deepEqual([current.status,current.errorCode,question.state,checkpoints],
      ['waiting_for_input','memory_owner_input_required','open',[]],
      'a later all-attribution response cannot erase an owner requirement');
    assert.notEqual(child.status,'completed');
    assert.deepEqual(question,old.pending);
    assert.deepEqual(parent.coverage,original.coverage);
    assert.deepEqual(await f.questions(job.id),[old.pending]);
  }else{
    assert.equal(current.status,'completed',current.errorCode);
    assert.equal(question.state,'superseded');
    assert.equal(question.continuationId,undefined);
    assert.deepEqual(checkpoints,[original.evidenceRanges[0].id]);
    for(const batch of [parent,child]){
      assert.equal(batch.status,'completed');
      assert.deepEqual(batch.coverage?.map(m=>[m.state,m.questionId]),[['no_candidates',undefined]]);
    }
    assert.deepEqual(parent.coverage![0].continuationBatchIds,[child.id]);
  }
  return child;
}

// A complete replacement is the second HTTP response in the very same
// session. Vary the location of the valid veto relative to the malformed row.
for(const defect of ['foreign first','duplicate before display','invalid peer','invalid coverage','foreign last'] as const){
  for(const veto of [false,true]){
    if(defect==='foreign last'&&!veto)continue;
    test('semantic repair '+defect+' / '+(veto?'keeps the owner veto':'accepts a complete repair without a veto'),async t=>{
      const f=await autonomyFixture(t),a=await f.add('radio',transcript);
      const proposal=offer(a.id,veto?'disclosure':'past');
      const {job,questions}=await historical(t,f,await f.create([a]),{
        question:()=>proposal.question,memberReason:()=>proposal.reason,
      });
      assert.equal(questions.length,1);
      const old=commands(f,job.id,questions[0]);
      const disposition=veto?'permission':'attribution_only';
      const target=assessment('T01',disposition),display=assessment('presented',disposition);
      const rows={
        'foreign first':[assessment('T99'),target,display],
        'duplicate before display':[assessment('T01'),assessment('T01'),display],
        'invalid peer':[target,{target:'presented',disposition:'unrecognized'}],
        'invalid coverage':[target,display],
        'foreign last':[target,display,assessment('T99')],
      }[defect];
      const first={memories:[],coverage:[defect==='invalid coverage'?checked('T01',[]):empty()],
        attributionAssessments:rows};
      f.respond(turn=>{
        assert.equal(turn.draft,undefined);
        assertChallenge(turn,[proposal],old.pending);
        return {json:f.calls.length===1?first:unanimous()};
      });
      const child=await replay(f,job,old,veto);
      assert.equal(child.attempts,1);
      assert.ok(f.calls.length>=1&&f.calls.length<=4);
      if(!veto){
        assert.equal(f.calls.length,2,'the malformed answer itself cannot complete replay');
        assert.equal(child.reviewReceipt?.decision,'not_required');
      }
    });
  }
}

function protectedDraft(id:string,kind:'permission'|'declaration'):MemoryOwnerQuestion{
  const evidence=[{id,quote:promise}];
  return kind==='permission'?{
    purpose:'permission',prompt:'May I release the unedited deck recording to the sailing club?',
    reason:'The handover includes voices of other crew members.',evidence,
    choices:[{id:'keep',label:'Keep private',answer:'Keep this recording private.'},
      {id:'release',label:'Release the recording',answer:'I authorize release to the sailing club.'}],
  }:{
    purpose:'decision',prompt:'Do you personally claim this quoted promise as your own words?',evidence,
    choices:[{id:'affirm',declaration:'my_words'},{id:'deny',declaration:'not_my_words'}],
  };
}

// The same protected draft is valid on a fresh independent pass. Attempt
// to drop it once, then let the reviewer return it unchanged on repair.
for(const kind of ['permission','declaration'] as const){
  test('semantic fresh independent review preserves the same '+kind,async t=>{
    const f=await autonomyFixture(t),a=await f.add('deck',transcript);
    const selected=await f.create([a],[],RANGE_SELECTION_PERSONAL_RECIPE);
    const question=protectedDraft(a.id,kind),before=await permissions(f);
    const keep={memories:[],coverage:[waitingRow({question})]};
    f.respond(turn=>{
      if(!turn.draft)return {json:keep};
      return {json:{...(f.calls.length===2?{memories:[],coverage:[empty()]}:keep),attributionAssessments:[]}};
    });
    const job=await f.run(selected.id);
    assert.equal(job.status,'waiting_for_input',job.errorCode);
    assert.deepEqual(f.calls.map(turn=>Boolean(turn.draft)),[false,true,true]);
    assert.equal(job.batches[0].reviewReceipt?.decision,'independent');
    const [pending,...extra]=await f.questions(job.id);
    assert.equal(extra.length,0);
    assert.deepEqual([pending.state,pending.prompt,pending.choices.map(c=>c.id)],
      ['open',question.prompt,question.choices.map(c=>c.id)]);
    const [row]=job.batches[0].coverage!;
    assert.deepEqual([row.state,row.questionId,row.question],['needs_owner_input',pending.id,question]);
    assert.deepEqual(await f.checkpoints(),[]);
    assert.deepEqual(await published(f),[]);
    await assertNoOwnerEffects(f,before);
  });
}

for(const kind of ['ordinary','permission','declaration'] as const){
  test('semantic independent replay / '+(kind==='ordinary'?'ordinary draft can close':'review cannot drop a new '+kind),async t=>{
    const f=await autonomyFixture(t),a=await f.add('deck',transcript);
    const selected=await f.create([a],[],RANGE_SELECTION_PERSONAL_RECIPE);
    // Establish a real independent wait. The original proposal is eligible,
    // untyped and contains no declarations. No synthetic direct receipt.
    const original=offer(a.id,kind==='permission'?'disclosure':'past');
    f.respond(turn=>({json:{memories:[],coverage:[waitingRow(original)],
      ...(turn.draft?{attributionAssessments:[assessment('T01','unclear')]}:{})}}));
    const job=await f.run(selected.id);
    assert.equal(job.status,'waiting_for_input',job.errorCode);
    assert.equal(job.batches[0].reviewReceipt?.decision,'independent');
    assert.deepEqual(f.calls.map(turn=>Boolean(turn.draft)),[false,true]);
    assertChallenge(f.calls[1],[original]);
    const questions=await f.questions(job.id);
    assert.equal(questions.length,1);
    const old=commands(f,job.id,questions[0]),start=f.calls.length;
    assert.equal(job.batches[0].coverage![0].questionId,old.pending.id);
    assert.equal(job.batches[0].coverage![0].question?.purpose,undefined);
    const added=kind==='ordinary'?undefined:protectedDraft(a.id,kind);
    f.respond(turn=>{
      if(!turn.draft){
        assert.equal(f.calls.length,start+1);
        assert.equal(challenge(turn),undefined);
        return {json:{memories:[],coverage:[added?waitingRow({question:added}):empty()]}};
      }
      // This vote is complete for the historical targets. The new draft
      // question is a separate protection even though it uses the same T01.
      assertChallenge(turn,[original],old.pending);
      const rows=turn.draft.coverage as {state:string;question?:MemoryOwnerQuestion}[];
      assert.deepEqual(rows.map(row=>[row.state,row.question]),[[added?'needs_owner_input':'no_candidates',added]]);
      return {json:unanimous()};
    });
    const child=await replay(f,job,old,Boolean(added));
    const calls=f.calls.slice(start);
    assert.ok(calls.length>=1&&calls.length<=5);
    assert.equal(calls[0].draft,undefined);
    if(!added){
      assert.deepEqual(calls.map(turn=>Boolean(turn.draft)),[false,true]);
      assert.equal(child.reviewReceipt?.decision,'independent');
      assert.ok(child.reviewReceipt?.reviewRunId);
    }
  });
}
