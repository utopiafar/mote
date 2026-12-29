import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {ProviderFailure,type QueryResult} from '@mote/shared';
import {sha256} from '../src/evidence-store.js';
import {isAttribution} from '../src/memory-attribution.js';
import type {MemoryJobDetail,MemoryPipelineQuery} from '../src/memory-pipeline.js';
import {RANGE_SELECTION_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {retainedMemoryReadReceipt} from '../src/memory-read-context.js';
import {memoryReviewReceipt} from '../src/memory-review.js';
import type {MemoryReviewReceipt} from '../src/memory-schema.js';
import {memoryTargetAnchor,readMemoryWorkCoverage} from '../src/memory-work-contract.js';
import {published} from './fixtures/memory-attribution-review.js';
import {autonomyFixture,dialogue,question,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {
  assessment,assertChallenge,assertNoOwnerEffects,challenge,checked,empty,neutral,offer,permissions,transcript,waitingRow,
} from './fixtures/memory-semantic.js';
import {v2Reassessment} from './fixtures/memory-v2-reassessment.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

type Saved={result:QueryResult;reviewReceipt:MemoryReviewReceipt;rawDraft?:QueryResult;assessment?:unknown};
const retain=(value:QueryResult)=>({...value,trace:[],...retainedMemoryReadReceipt(value)});

// Only the deciding callback uses the old policy. Keep the actual empty
// extraction for two-pass review, the Agent's original reads, the phase
// journal and the failing publication transaction. Remove the hook before
// restart so every recovery decision belongs to the current implementation.
async function rollbackV2(t:TestContext,f:AutonomyFixture,selected:MemoryJobDetail,
  phase:'extract'|'review',fault:'owner_questions'|'memory_checkpoints'){
  assert.equal(selected.batches.length,1);
  const [parent]=selected.batches,p=f.node.memoryPipeline,phases=p['options'].phases;
  const outputs=p['phaseOutputs'],run=outputs.run.bind(outputs);
  const records=await f.node.memories.readCurrentEvidence(selected.evidenceIds);
  const hook=t.mock.method(outputs,'run',async (options:Parameters<typeof run>[0])=>{
    if(options.phase!==phase)return run(options);
    const {jobId,batchId,generation}=options;
    assert.deepEqual([jobId,batchId],[selected.id,parent.id]);
    const job=await p['storedJob'](jobId),batch=await p['batch'](batchId);
    const binding=batch.strategy!;
    const {byChunk}=await p['resolveGeneration'](job,batch,batch.chunks);
    const catalog=p['contextReadScope'](job,batch).chunks.map(c=>JSON.stringify([c.id,c.offset,c.length,c.fingerprint])).sort();
    assert.equal(generation,sha256(JSON.stringify(['memory-generation@4',binding.workContract,binding.extract.id,
      binding.extract.version.split('.')[0],[...byChunk.values()].sort(),'personal-attribution@2',undefined,catalog])));
    const draftKey=sha256(JSON.stringify(['memory-extraction-draft@3',generation,phases.skillVersion,job.configuration!.fingerprint,[],[]]));
    return run({...options,execute:async signal=>{
      const modelSessionId='memory:'+jobId+':'+batchId+':'+generation+(phase==='extract'?':extract':'');
      const input:MemoryPipelineQuery={...await p['modelInput'](job,batch,batch.chunks),signal,modelSessionId,
        traceContext:{operationId:'memory:'+jobId,jobId,batchId,batchIndex:batch.index,attempt:1,phase},
        validateOutput:async result=>{
          readMemoryWorkCoverage(result,parent.coverage!,id=>records.find(record=>record.id===id)?.ocrText);
          await f.node.memories.extract(result,'generated-autonomy',{validateOnly:true,profile:'personal',
            workContract:'range-evaluation@1',evidenceRanges:batch.evidenceRanges});
          return undefined;
        }};
      if(phase==='review'){
        const extracted=await outputs.currentExtraction<{result:QueryResult}>(jobId,batchId,generation,draftKey);
        assert.ok(extracted);
        assert.deepEqual(JSON.parse(extracted.result.answer),{memories:[]});
        const strategy=p.strategies.resolvePinned(binding).review;
        assert.ok(strategy);
        assert.equal(options.inputHash,sha256(JSON.stringify(['memory-review-phase@1',draftKey,extracted,strategy])));
        const reviewed=await phases.review!(input,extracted.result,strategy,'mote',binding);
        return {result:retain(reviewed),reviewReceipt:memoryReviewReceipt(reviewed)};
      }
      assert.equal(binding.review,null);
      const initial=await phases.query(input);
      const {coverage}=readMemoryWorkCoverage(initial,parent.coverage!);
      const questions=coverage.flatMap(row=>row.question?[{...row.question,
        target:memoryTargetAnchor(parent.coverage!.findIndex(m=>m.key===row.key))}]:[]);
      assert.ok(isAttribution(questions[0]));
      const raw=await v2Reassessment(phases.query.bind(phases),input,initial,questions);
      const reviewed=await phases.review!(input,raw,null,'mote',binding);
      const reviewReceipt=memoryReviewReceipt(reviewed)!;
      assert.equal(options.inputHash,sha256(JSON.stringify(['memory-direct-extraction@1',draftKey,reviewReceipt.deletionSnapshot])));
      return {draftKey,draftOrigin:'mote',rawDraft:retain(raw),result:retain(reviewed),reviewReceipt};
    }});
  });
  const restore=await rejectPgWrites(f.node.store,fault);
  let failed;
  try{failed=await f.run(selected.id);}
  finally{hook.mock.restore();await restore();}
  assert.deepEqual([failed.status,failed.errorCode],['failed','memory_publication_failed']);
  assert.equal(f.calls.length,2);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.deepEqual(await f.questions(selected.id),[]);
  assert.deepEqual(await published(f),[]);
  const [step,...extra]=await f.node.store.db.all<{id:string;input:{inputHash:string}}>(
    `SELECT id,input FROM jobs WHERE operation_id=$1 AND active AND state='succeeded'
      AND input->>'batchId'=$2 AND input->>'phase'=$3 AND kind LIKE 'memory.phase.%'`,
    ['memory:'+selected.id,parent.id,phase]);
  assert.ok(step);
  assert.deepEqual(extra,[]);
  const read=()=>f.node.memoryPipeline['phaseOutputs'].read<Saved>(step.id,step.input.inputHash);
  const saved=await read();
  assert.ok(saved);
  assert.equal(saved.assessment,undefined);
  assert.equal(JSON.parse(saved.result.answer).attributionAssessments,undefined);
  assert.equal(saved.reviewReceipt.resultHash,sha256(saved.result.answer));
  assert.equal(saved.reviewReceipt.deletionSnapshot,await f.node.memories.deletions.snapshot());
  await f.restart();
  assert.deepEqual(await read(),saved);
  assert.equal(f.calls.length,2);
  return {saved,read};
}

async function retryJob(f:AutonomyFixture,id:string){
  const accepted=await f.api('POST','/api/memory-jobs/'+id+'/retry',{});
  assert.equal(accepted.statusCode,202,accepted.body);
  const done=await f.node.memoryPipeline.run(id);
  f.check();
  return done;
}

async function retry(f:AutonomyFixture,selected:MemoryJobDetail){
  const before=await permissions(f);
  const done=await retryJob(f,selected.id);
  assert.deepEqual(done.batches.map(b=>b.id),selected.batches.map(b=>b.id));
  assert.deepEqual(done.authorizedChunks,selected.authorizedChunks);
  await assertNoOwnerEffects(f,before);
  return done;
}

for(const permission of [true,false]){
  test('direct @2 reassessment / '+(permission?'a sparse replacement cannot erase a separate permission':'a sparse replacement can complete without a permission'),async t=>{
    const f=await autonomyFixture(t),a=await f.add('speaker',dialogue);
    const b=await f.add('release','The private trial notes have not been released.','authored');
    const selected=await f.create([a,b]),speaker=question(a.id);
    const gate=question(b.id,b.text,'May I release the trial notes to the visitors?');
    gate.key='T02';
    gate.question.purpose='permission';
    gate.question.reason='The owner has not authorized disclosure.';
    gate.question.choices=[{id:'private',label:'Keep private',answer:'Keep the notes private.'}];
    const other=permission?gate:empty('T02');
    f.respond(turn=>{
      assert.equal(turn.draft,undefined);
      assert.deepEqual(turn.members.map(m=>m.id),[a.id,b.id]);
      return {json:{memories:[],coverage:[challenge(turn)?empty():speaker,other]}};
    });
    const {saved}=await rollbackV2(t,f,selected,'extract','memory_checkpoints');
    assert.deepEqual(challenge(f.calls[1])?.questions.map(q=>[q.target,q.purpose]),
      permission?[['T01',undefined],['T02','permission']]:[['T01',undefined]]);
    assert.equal(saved.reviewReceipt.decision,'not_required');
    assert.equal(saved.reviewReceipt.draftRunId,saved.result.runId);
    assert.equal(saved.rawDraft?.answer,saved.result.answer);
    const history=readMemoryWorkCoverage(saved.result,selected.batches[0].coverage!).coverage;
    assert.deepEqual(history.map(row=>[row.state,row.question]),[
      ['no_candidates',undefined],[other.state,permission?gate.question:undefined],
    ]);
    // First offer the same ordinary sparse completion in both cases. If
    // validation requests a repair, the provider can restore B verbatim.
    f.respond(turn=>{
      assert.equal(turn.draft,undefined);
      assert.deepEqual(turn.members.map(m=>m.id),[a.id,b.id]);
      return {json:permission&&f.calls.length>3?{memories:[],coverage:[empty(),gate]}:{memories:[]}};
    });
    const done=await retry(f,selected),[batch]=done.batches;
    assert.ok(f.calls.length>2,'the lost speaker proposal requires fresh extraction');
    assert.notEqual(batch.reviewReceipt?.draftRunId,saved.result.runId);
    assert.deepEqual(await published(f),[]);
    const questions=await f.questions(done.id);
    if(!permission){
      assert.equal(done.status,'completed',done.errorCode);
      assert.deepEqual(questions,[]);
      assert.deepEqual(await f.checkpoints(),[a.id,b.id].sort());
      return;
    }
    assert.deepEqual([done.status,done.errorCode,await f.checkpoints()],
      ['waiting_for_input','memory_owner_input_required',[a.id]]);
    assert.equal(questions.length,1);
    const [pending]=questions;
    assert.deepEqual([pending.state,pending.prompt,pending.reason,pending.choices,pending.evidence],
      ['open',gate.question.prompt,gate.question.reason,gate.question.choices,[{id:b.id,quote:b.text,ref:b.material.ref}]]);
    assert.deepEqual(batch.coverage!.map(row=>[row.id,row.state,row.questionId,row.question]),[
      [a.id,'no_candidates',undefined,undefined],[b.id,'needs_owner_input',pending.id,gate.question],
    ]);
  });
}

for(const proposal of [true,false]){
  test('independent @2 review / '+(proposal?'a reviewer-only proposal needs current judgment':'ordinary review keeps its receipt'),async t=>{
    const f=await autonomyFixture(t),a=await f.add('watch',transcript);
    const selected=await f.create([a],[],RANGE_SELECTION_PERSONAL_RECIPE);
    const intent=offer(a.id,'past','attribution'),fact=neutral(a.id);
    assert.equal(isAttribution(intent.question),false,'the historical grammar skipped this typed question');
    const proposed={memories:[],coverage:[waitingRow(intent)]},ordinary={memories:[fact]};
    f.respond(turn=>({json:!turn.draft?{memories:[]}:proposal?proposed:ordinary}));
    const {saved}=await rollbackV2(t,f,selected,'review',proposal?'owner_questions':'memory_checkpoints');
    assert.deepEqual(f.calls.map(turn=>Boolean(turn.draft)),[false,true]);
    assert.equal(saved.reviewReceipt.decision,'independent');
    assert.equal(saved.reviewReceipt.reviewRunId,saved.result.runId);
    const [row]=readMemoryWorkCoverage(saved.result,selected.batches[0].coverage!).coverage;
    if(proposal)assert.deepEqual([row.state,row.question,row.reason],['needs_owner_input',intent.question,intent.reason]);
    else assert.equal(row.state,'checked');
    f.respond(turn=>{
      assert.deepEqual(turn.draft,{memories:[]});
      assert.deepEqual(turn.seeds.map(s=>s.id),[a.id]);
      if(!challenge(turn))return {json:proposal?proposed:ordinary};
      assertChallenge(turn,[intent]);
      return {json:{...ordinary,coverage:[checked()],attributionAssessments:[assessment('T01')]}};
    });
    const done=await retry(f,selected),calls=f.calls.slice(2);
    assert.equal(calls.filter(challenge).length,proposal?1:0,'only the retained proposal requires a deciding turn');
    assert.equal(done.status,'completed',done.errorCode);
    assert.deepEqual(await f.questions(done.id),[]);
    assert.deepEqual(await f.checkpoints(),[a.id]);
    const receipt=done.batches[0].reviewReceipt!;
    assert.equal(receipt.decision,'independent');
    assert.equal(receipt.draftRunId,saved.reviewReceipt.draftRunId);
    if(proposal)assert.notEqual(receipt.reviewRunId,saved.reviewReceipt.reviewRunId);
    else{
      assert.equal(calls.length,0);
      assert.deepEqual(receipt,saved.reviewReceipt);
    }
    const [card,...extra]=await published(f);
    assert.deepEqual(extra,[]);
    assert.deepEqual([card.statement,card.runId,card.reviewReceipt],[fact.statement,receipt.reviewRunId,receipt]);
    assert.deepEqual(card.evidence.map(e=>[e.id,e.quote]),[[a.id,fact.evidence[0].quote]]);
  });
}

type ReviewScope={questions:unknown[];ownerRequired:unknown[]};
function reviewScope(task:unknown){
  return (task as {memoryWork:{untrustedAttribution?:ReviewScope}}).memoryWork.untrustedAttribution;
}

// Refuse only the parent review. Any split children still run both real
// phases against the same sparse provider response.
async function refusePair(f:AutonomyFixture,failure:ProviderFailure,attempt:()=>Promise<MemoryJobDetail>){
  const phases=f.node.memoryPipeline['options'].phases,review=phases.review!;
  const refused:Parameters<typeof review>[]=[];
  phases.review=async(...args)=>{
    if(args[0].evidenceIds.length!==2)return review(...args);
    refused.push(args);
    throw failure;
  };
  let job;
  try{job=await attempt();}finally{phases.review=review;}
  assert.equal(refused.length,1);
  const [[input,draft]]=refused;
  assert.deepEqual(JSON.parse(draft.answer),{memories:[]});
  return {job,input,draft};
}

for(const historical of [true,false]){
  test('independent review overflow / '+(historical?'@2 attribution and permission survive restart':'ordinary resumed review still splits'),async t=>{
    const f=await autonomyFixture(t),a=await f.add('watch',transcript);
    const b=await f.add('log','The watch log is private.','authored');
    const selected=await f.create([a,b],[],RANGE_SELECTION_PERSONAL_RECIPE),[parent]=selected.batches;
    assert.equal(selected.batches.length,1);
    const intent=offer(a.id,'past','attribution');
    const gate=waitingRow({reason:'The log contains private remarks.',question:{
      purpose:'permission',prompt:'May I share the watch log with the club?',reason:'Disclosure requires permission.',
      choices:[{id:'private',label:'Keep private',answer:'Keep the log private.'}],evidence:[{id:b.id,quote:b.text}],
    }},'T02');
    let history:Awaited<ReturnType<typeof rollbackV2>>|undefined;
    if(historical){
      f.respond(turn=>({json:turn.draft?{memories:[],coverage:[waitingRow(intent),gate]}:{memories:[]}}));
      history=await rollbackV2(t,f,selected,'review','owner_questions');
      assert.equal(history.saved.reviewReceipt.decision,'independent');
    }else{
      // Resume the same kind of empty draft, this time without a prior verdict.
      f.respond(()=>({json:{memories:[]}}));
      const failed=await refusePair(f,new ProviderFailure({category:'permanent',code:'provider_failed'}),()=>f.run(selected.id));
      assert.deepEqual([failed.job.status,failed.job.errorCode,f.calls.length],['failed','provider_failed',1]);
      await f.restart();
    }

    const start=f.calls.length,before=await permissions(f);
    const activeDraft=()=>f.node.memoryPipeline['phaseOutputs'].activeExtractionId(selected.id,parent.id);
    const draftId=await activeDraft();
    assert.ok(draftId);
    f.respond(()=>({json:{memories:[]}}));
    const overflow=new ProviderFailure({category:'permanent',code:'processing_limit',executionStarted:false},
      'Generated capacity refusal',{source:'runtime',stage:'startup',code:'input_too_large'});
    const {job,input,draft}=await refusePair(f,overflow,()=>retryJob(f,selected.id));
    assert.equal(input.resumeReviewFromExtraction,true);
    assert.equal(input.traceContext?.batchId,parent.id);
    assert.deepEqual(input.evidenceRanges,parent.evidenceRanges);
    const refused=reviewScope(input.taskContext);
    assert.deepEqual(job.authorizedChunks,selected.authorizedChunks);
    assert.deepEqual(await published(f),[]);
    assert.deepEqual(await f.questions(job.id),[]);
    await assertNoOwnerEffects(f,before);
    if(!history){
      assert.equal(refused,undefined);
      assert.equal(job.status,'completed',job.errorCode);
      const [root,...children]=job.batches;
      assert.equal(root.id,parent.id);
      assert.deepEqual(root.supersededBy,children.map(child=>child.id));
      assert.deepEqual(children.map(child=>child.evidenceRanges),parent.evidenceRanges.map(range=>[range]));
      assert.deepEqual(children.map(child=>child.reviewReceipt?.decision),['independent','independent']);
      assert.deepEqual(children.flatMap(child=>child.coverage!.map(row=>[row.id,row.state])),
        [[a.id,'no_candidates'],[b.id,'no_candidates']]);
      assert.equal(f.calls.length,start+4);
      for(const id of [a.id,b.id]){
        const calls=f.calls.slice(start).filter(turn=>turn.members.length===1&&turn.members[0].id===id);
        assert.deepEqual(calls.map(turn=>turn.draft),[undefined,{memories:[]}]);
      }
      assert.deepEqual(await f.checkpoints(),[a.id,b.id].sort());
      return;
    }

    assert.equal(draft.runId,history.saved.reviewReceipt.draftRunId);
    assert.ok(refused);
    assert.deepEqual(refused.questions,[{target:'T01',...intent.question,reasonSource:'question',memberReason:intent.reason}]);
    assert.deepEqual(refused.ownerRequired,[{target:gate.key,...gate.question,reasonSource:'question',memberReason:gate.reason}]);
    assert.deepEqual(await f.checkpoints(),[],'empty children cannot settle a challenged speaker or owner permission');
    assert.deepEqual([job.status,job.errorCode,job.batches[0].phase],['failed','processing_limit','review']);
    assert.deepEqual(job.batches.map(batch=>batch.id),[parent.id]);
    assert.equal(job.batches[0].supersededBy,undefined);
    assert.deepEqual(await history.read(),history.saved);

    // Explicit retry can also repartition a preflight failure. It must
    // resume the original draft and both obligations after a cold start.
    await f.restart();
    assert.equal(await activeDraft(),draftId);
    assert.deepEqual(await history.read(),history.saved);
    assert.deepEqual(await f.checkpoints(),[]);
    assert.deepEqual(await f.questions(job.id),[]);
    assert.equal(f.calls.length,start);
    f.respond(turn=>{
      if(turn.members.length===1)return {json:{memories:[]}};
      assert.deepEqual(turn.draft,{memories:[]});
      assert.deepEqual(turn.members.map(m=>m.id),[a.id,b.id]);
      assertChallenge(turn,[intent]);
      assert.deepEqual(reviewScope(turn.task)?.ownerRequired,refused.ownerRequired);
      return {json:{memories:[],coverage:[empty(),gate],attributionAssessments:[assessment('T01')]}};
    });
    const done=await retry(f,selected),[batch]=done.batches;
    assert.equal(f.calls.length,start+1);
    assert.deepEqual([done.status,done.errorCode,await f.checkpoints()],['waiting_for_input','memory_owner_input_required',[a.id]]);
    assert.deepEqual(await published(f),[]);
    assert.ok(batch.reviewReceipt?.reviewRunId);
    assert.equal(batch.reviewReceipt.decision,'independent');
    assert.equal(batch.reviewReceipt.draftRunId,draft.runId);
    assert.notEqual(batch.reviewReceipt.reviewRunId,history.saved.result.runId);
    const questions=await f.questions(done.id);
    assert.equal(questions.length,1);
    const [pending]=questions;
    assert.deepEqual([pending.state,pending.prompt,pending.reason,pending.choices,pending.evidence],
      ['open',gate.question.prompt,gate.question.reason,gate.question.choices,[{id:b.id,quote:b.text,ref:b.material.ref}]]);
    assert.deepEqual(batch.coverage!.map(row=>[row.id,row.state,row.questionId,row.question,row.reason]),[
      [a.id,'no_candidates',undefined,undefined,undefined],[b.id,'needs_owner_input',pending.id,gate.question,gate.reason],
    ]);
  });
}
