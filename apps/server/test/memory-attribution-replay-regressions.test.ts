import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import type {OperationDetail,OwnerQuestion,QueryResult} from '@mote/shared';
import {sha256,StoreError} from '../src/evidence-store.js';
import {ExecutionFailure} from '../src/execution-engine.js';
import {claimSchema,MemoryOutputValidationError} from '../src/memory.js';
import {isAttribution} from '../src/memory-attribution.js';
import type {MemoryJobDetail,MemoryPipelineQuery} from '../src/memory-pipeline.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {memoryReviewReceipt,reviewMemory} from '../src/memory-review.js';
import type {Memory,MemoryReviewReceipt} from '../src/memory-schema.js';
import {memoryTargetAnchor,readMemoryWorkCoverage} from '../src/memory-work-contract.js';
import {at,autonomyFixture,dialogue,fact,observation,question,quote,range,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {published} from './fixtures/memory-attribution-review.js';
import {commands,historical,waiting} from './fixtures/memory-historical-wait.js';
import {assessment,assertChallenge,assertNoOwnerEffects,challenge,checked,permissions} from './fixtures/memory-semantic.js';
import {v2Reassessment} from './fixtures/memory-v2-reassessment.js';
import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

type Wait=ReturnType<typeof commands>&{job:MemoryJobDetail;a:{id:string}};
const choice={id:'visitor',label:'Visiting technician',answer:'The visiting technician tested the amber lens.'};
const proposal=(id:string)=>({...question(id).question,choices:[choice]});
const report=(id:string)=>observation(id,quote,'An unidentified participant reported testing the amber lens.');

// Direct fixture publication skips the organizer. Record whole-material readiness
// after each commit, including the new revision published by an owner answer.
async function topicReadyFixture(t:TestContext){
  const f=await autonomyFixture(t),{materials,materialMemoryWork}=f.node;
  t.after(materials.invalidation.subscribe('contentChanged',async ({materialIds=[]})=>{
    for(const id of materialIds){
      const material=await materials.get(id);
      assert.ok(material);
      if(material.origin.sourceId!==f.sourceId)continue;
      await materialMemoryWork.observe(id,['material'],{inputKey:material.revision,change:'rebuild',automatic:false});
      assert.ok(await materialMemoryWork.readyForMemory(material.ref),material.ref);
    }
  }));
  return f;
}

async function settle(f:AutonomyFixture,id:string){
  await f.node.memoryPipeline.run(id);
  f.check();
  return f.node.memoryPipeline.get(id);
}

async function ordinaryRetry(f:AutonomyFixture,id:string){
  const accepted=await f.api('POST','/api/memory-jobs/'+id+'/retry',{});
  assert.equal(accepted.statusCode,202,accepted.body);
  return settle(f,id);
}

async function failCheckpoint(f:AutonomyFixture,id:string){
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  try{
    const job=await f.run(id);
    assert.deepEqual([job.status,job.errorCode],['failed','memory_publication_failed']);
    return job;
  }finally{await restore();}
}

async function checkpointKeys(f:AutonomyFixture,id:string){
  return (await f.node.store.db.all<{key:string}>(
    'SELECT key FROM memory_checkpoints WHERE evidence_id=$1 ORDER BY key',[id])).map(r=>r.key);
}

// The operation includes child jobs and optional topic work, which can outlive
// Memory's own completion promise. Wait only for dispatch to drain.
async function operation(t:TestContext,f:AutonomyFixture,id:string){
  let view:OperationDetail;
  await t.waitFor(async()=>{
    const response=await f.api('GET','/api/operations/'+encodeURIComponent('memory:'+id)+'?limit=100');
    assert.equal(response.statusCode,200,response.body);
    view=response.json<OperationDetail>();
    assert.equal(view.nextCursor,null);
    assert.equal(view.operation.counts.running+view.operation.counts.waiting,0);
  },{timeout:10_000});
  return view!;
}
const problems=(view:OperationDetail)=>view.steps.filter(step=>step.current&&
  ['failed','blocked','running','waiting'].includes(step.state));

test('E1 an exhausted attribution gap keeps its observations but requires ordinary retry',async t=>{
  const f=await topicReadyFixture(t),a=await f.add('trial',dialogue),b=await f.add('weather','The storm ended at noon.');
  const selected=await f.create([a,b]);
  assert.equal(selected.batches.length,1);
  const neutral=observation(a.id),peer=observation(b.id,b.text);
  f.respond(turn=>{
    const target=turn.members.findIndex(m=>m.id===a.id);
    assert.ok(target>=0);
    return {json:{memories:[neutral,peer],coverage:[{...question(a.id),key:memoryTargetAnchor(target),candidateIndexes:[0]}]}};
  });
  const partial=await f.run(selected.id);
  assert.equal(f.calls.length,3,'one extraction and two bounded assessments');
  assert.deepEqual(await f.questions(partial.id),[]);
  assert.deepEqual(await f.checkpoints(),[b.id]);
  const saved=await published(f);
  assert.deepEqual(saved.map(m=>m.statement).sort(),[neutral.statement,peer.statement].sort());
  assert.ok(saved.every(m=>m.reviewReceipt?.decision==='not_required'));
  const view=await operation(t,f,partial.id);
  const gap=partial.batches.find(batch=>batch.status==='failed'&&batch.coverage?.some(m=>m.id===a.id));
  await f.restart();
  const resumed=await f.node.memoryPipeline.get(partial.id);
  assert.equal(f.calls.length,3,'restart alone cannot repeat the assessment');
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[a.id]);
    return {json:{memories:[neutral,report(a.id)]}};
  });
  const done=await ordinaryRetry(f,partial.id);
  // Exercise the public retry even if the first run incorrectly claimed
  // completion. A 202 that only retries topic classification cannot fill A.
  assert.deepEqual({
    status:partial.status,reason:partial.errorCode,afterRestart:resumed.status,
    unfinished:gap?.evaluation?.incompleteTargets,attention:problems(view).map(step=>step.reason),
    afterRetry:done.status,calls:f.calls.length,checkpoints:await f.checkpoints(),
  },{
    status:'failed',reason:'memory_evaluation_incomplete',afterRestart:'failed',
    unfinished:1,attention:['memory_evaluation_incomplete'],
    afterRetry:'completed',calls:4,checkpoints:[a.id,b.id].sort(),
  });
  assert.ok(['blocked','failed'].includes(view.operation.state));
  assert.ok(gap?.coverage?.some(m=>m.id===a.id&&m.state==='incomplete'&&m.reason&&!m.question&&!m.questionId));
  assert.equal((await operation(t,f,done.id)).operation.state,'succeeded');
  assert.deepEqual(await f.questions(done.id),[]);
  for(const prior of saved)assert.deepEqual(await f.node.memories.get(prior.id),prior);
  const cards=await published(f);
  assert.deepEqual(cards.map(m=>m.statement).sort(),[neutral.statement,peer.statement,report(a.id).statement].sort());
  assert.deepEqual([...done.memoryIds].sort(),cards.map(m=>m.id).sort());
  const completed=done.batches.flatMap(batch=>batch.coverage??[]).filter(m=>m.state==='checked');
  for(const card of cards)assert.ok(completed.some(m=>m.id===card.evidenceIds[0]&&m.memoryIds.includes(card.id)));
});

function answer(f:AutonomyFixture,old:Wait,requestId:string){
  return f.api('POST','/api/owner-questions/'+old.pending.id+'/reply',
    {action:'answer',choiceId:choice.id,expectedRevision:old.pending.revision,requestId});
}

async function verifyAnswer(t:TestContext,f:AutonomyFixture,old:Wait,saved:OwnerQuestion,requestId:string){
  assert.equal(saved.state,'answered');
  assert.equal(saved.revision,old.pending.revision+1);
  assert.deepEqual(saved.messages.filter(m=>m.role==='user').map(m=>m.text),[choice.answer]);
  assert.ok(saved.continuationId&&saved.continuationId.startsWith('memory:'));
  const child=await settle(f,saved.continuationId.slice('memory:'.length));
  assert.equal(child.continuationOf,old.job.id);
  assert.equal(child.status,'completed',child.errorCode);
  assert.equal((await operation(t,f,child.id)).operation.state,'succeeded');
  assert.equal(child.memoryCount,1);
  const [revised]=child.evidenceIds;
  assert.notEqual(revised,old.a.id);
  assert.deepEqual(child.evidenceIds,[saved.evidence[0].id]);
  assert.notEqual(saved.materialRef,old.pending.materialRef);
  assert.deepEqual((await f.node.memories.get(child.memoryIds[0])).evidenceIds,[revised]);
  const checked=old.job.batches.flatMap(b=>b.coverage?.filter(m=>m.state==='checked').map(m=>m.id)??[]);
  assert.deepEqual(await f.checkpoints(),[...checked,revised].sort());
  assert.deepEqual(await old.read(),saved);
  const duplicate=await answer(f,old,requestId);
  assert.equal(duplicate.statusCode,200,duplicate.body);
  assert.deepEqual(duplicate.json(),saved);
  const db=f.node.store.db;
  assert.equal((await db.get('SELECT count(*) n FROM owner_question_replies WHERE question_id=$1',[old.pending.id]))!.n,1);
  assert.equal((await db.get("SELECT count(*) n FROM context_annotations WHERE target_type='item' AND target_id=$1",[saved.materialId]))!.n,1);
  assert.deepEqual((await published(f)).map(m=>m.id).sort(),[...old.job.memoryIds,...child.memoryIds].sort());
  const parent=await settle(f,old.job.id);
  const source=old.job.batches.find(b=>b.coverage?.some(m=>m.questionId===old.pending.id))!;
  const linked=parent.batches.find(b=>b.id===source.id)?.coverage?.find(m=>m.id===old.a.id);
  assert.deepEqual(linked?.continuationBatchIds,[child.batches[0].id]);
  const view=await operation(t,f,parent.id);
  assert.ok(view.steps.some(step=>step.id===child.batches[0].id&&step.current&&step.state==='succeeded'));
  return {parent,view,child};
}

function cleanParent(parent:MemoryJobDetail,view:OperationDetail){
  assert.ok(['completed','superseded'].includes(parent.status),parent.status);
  assert.ok(['succeeded','superseded'].includes(view.operation.state),view.operation.state);
  assert.deepEqual(problems(view),[]);
}

function watchReplay(t:TestContext,f:AutonomyFixture,jobId:string,pickup:(id:string)=>Promise<void>){
  const {db}=f.node.store,all=db.all.bind(db),transaction=db.transaction.bind(db);
  const victims=new Set<unknown>();
  // Hold the actual discovery result outside any transaction. The claim still
  // has to acquire every lock itself, in whatever order the worker chooses.
  const discovery=t.mock.method(db,'all',async (...args:Parameters<typeof all>)=>{
    const rows=await all(...args);
    if(!db.inTransaction&&args[1]?.[0]==='memory.batch'){
      const row=rows.find(r=>r.operation_id==='memory:'+jobId&&r.kind==='memory.batch'&&r.state==='waiting');
      if(row)await pickup(String(row.id));
    }
    return rows;
  });
  // The admission transaction may automatically retry a 40P01. Observe the
  // original callback error on either side, preserving the real retry policy.
  const monitor=t.mock.method(db,'transaction',(...[work,options]:Parameters<typeof transaction>)=>transaction(async tx=>{
    try{return await work(tx);}
    catch(error){
      if(error instanceof Error&&'code' in error&&error.code==='40P01')victims.add(error);
      throw error;
    }
  },options));
  return {discovery,monitor,victims};
}

test('E2 an owner declaration racing a waiting replay claim has no PostgreSQL deadlock victim',async t=>{
  const f=await topicReadyFixture(t),old=await waiting(t,f,'claim',{proposal});
  const {store:{db},materials,memoryPipeline}=f.node,declare=materials.declareContext.bind(materials);
  const release=Promise.withResolvers<void>();
  let candidate:string|undefined,contended=false;
  const {discovery,monitor,victims}=watchReplay(t,f,old.job.id,id=>{candidate=id;return release.promise;});
  const declaration=t.mock.method(materials,'declareContext',async (...args:Parameters<typeof declare>)=>{
    assert.equal(args[2].id,old.pending.id);
    assert.ok(db.inTransaction);
    release.resolve();
    await t.waitFor(async()=>{
      assert.ok(candidate&&memoryPipeline.engine.isActiveStep(candidate));
      assert.ok(await db.get(`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND pid<>pg_backend_pid()
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`));
    },{timeout:10_000});
    contended=true;
    return declare(...args);
  });
  f.respond(turn=>({json:{memories:[observation(turn.members[0].id)]}}));
  const requestId=randomUUID();
  let response;
  try{
    const accepted=await old.retry();
    assert.equal(accepted.statusCode,202,accepted.body);
    await t.waitFor(()=>assert.ok(candidate),{timeout:10_000});
    assert.notEqual(candidate,old.job.batches[0].id);
    assert.equal((await memoryPipeline.engine.get(candidate!))?.state,'waiting');
    response=await answer(f,old,requestId);
  }finally{
    release.resolve();
    discovery.mock.restore();declaration.mock.restore();monitor.mock.restore();
  }
  assert.ok(contended,'the worker must actually wait on the answer transaction');
  assert.deepEqual({http:response.statusCode,deadlocks:victims.size},{http:200,deadlocks:0},response.body);
  const {parent,view}=await verifyAnswer(t,f,old,response.json<OwnerQuestion>(),requestId);
  cleanParent(parent,view);
  assert.equal(f.calls.length,1);
  assert.ok(!f.calls.some(turn=>turn.members.some(m=>m.id===old.a.id)));
});

const violet='I inspected the violet filter.';
async function twoPassages(f:AutonomyFixture,second=violet){
  const morning=dialogue+' The technician recorded the room temperature before the test.\n';
  const afternoon='SPEAKER_01: '+second+' The afternoon report includes a calibration reading and the final alignment check.';
  const a=await f.add('shifts',morning+afternoon);
  const selected=await f.create([a],[],undefined,256);
  assert.deepEqual(selected.batches.map(b=>b.evidenceRanges),[
    [{id:a.id,offset:0,length:morning.length}],[{id:a.id,offset:morning.length,length:afternoon.length}],
  ]);
  return {a,selected};
}

test('C1 retiring a queued replay cannot deadlock a genuine reply on another passage',async t=>{
  const f=await topicReadyFixture(t),{a,selected}=await twoPassages(f);
  const {job,questions}=await historical(t,f,selected,{question:m=>m.offset
    ?question(a.id,violet,'Who inspected the violet filter?').question:proposal(a.id)});
  assert.equal(questions.length,2);
  const [other,replay]=[quote,violet].map(span=>({a,job,...commands(f,job.id,questions.find(q=>q.evidence[0].quote===span)!)}));
  const {store:{db},memoryPipeline:{engine}}=f.node,cancel=engine.cancel.bind(engine);
  const release=Promise.withResolvers<void>();
  let candidate:string|undefined,retiring=false,contended=false;
  const {discovery,monitor,victims}=watchReplay(t,f,job.id,id=>{candidate=id;return release.promise;});
  // The unknown reply has committed. Hold its retirement transaction until
  // PostgreSQL sees the independent reply waiting on this very backend.
  const barrier=t.mock.method(engine,'cancel',async(...args:Parameters<typeof cancel>)=>{
    if(args[0]===candidate&&args[2]==='memory_attribution_resolved'&&!retiring){
      assert.ok(db.inTransaction);
      retiring=true;
      await t.waitFor(async()=>assert.ok(await db.get(`SELECT 1 FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid','advisory')
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)),{timeout:10_000});
      contended=true;
    }
    return cancel(...args);
  });
  f.respond(({members:[m]})=>({json:{memories:m.offset?[]:[observation(m.id,quote,choice.answer)]}}));
  let response;
  try{
    const accepted=await replay.retry();assert.equal(accepted.statusCode,202,accepted.body);
    await t.waitFor(()=>assert.ok(candidate),{timeout:10_000});
    assert.equal((await engine.get(candidate!))?.state,'waiting');
    assert.deepEqual(await other.read(),other.pending);
    [,response]=await Promise.all([replay.close('unknown'),(async()=>{
      await t.waitFor(()=>assert.ok(retiring),{timeout:10_000});
      assert.equal((await replay.read()).state,'closed');
      return answer(f,other,randomUUID());
    })()]);
  }finally{
    release.resolve();discovery.mock.restore();barrier.mock.restore();monitor.mock.restore();
  }
  assert.ok(contended,'the two reply paths must actually contend');
  assert.deepEqual({http:response.statusCode,deadlocks:victims.size},{http:200,deadlocks:0});
  const saved=response.json<OwnerQuestion>();
  assert.equal(saved.state,'answered');assert.equal(saved.messages.at(-1)?.text,choice.answer);
  assert.ok(saved.continuationId);assert.deepEqual(await other.read(),saved);
  assert.equal((await f.node.materials.get(a.material.id))?.attributionContext?.itemAnnotations?.[0].note,choice.answer);
  assert.ok(['cancelled','superseded'].includes((await engine.get(candidate!))!.state));
  const child=await settle(f,saved.continuationId.slice('memory:'.length)),revised=saved.evidence[0].id;
  assert.notEqual(revised,a.id);
  assert.deepEqual([child.continuationOf,child.status,child.memoryCount],[job.id,'completed',1]);
  assert.deepEqual(await f.checkpoints(),[revised,revised]);
  assert.deepEqual(f.calls.flatMap(turn=>turn.members.map(m=>m.id)),[revised,revised]);
  assert.deepEqual((await published(f)).map(card=>card.id),child.memoryIds);
  cleanParent(await settle(f,job.id),await operation(t,f,job.id));
});

for(const action of ['unknown','ignore'] as const)test('C2 identical declaration prompts keep separate passages on '+action,async t=>{
  const f=await autonomyFixture(t),second=action==='unknown'?violet:quote;
  const {a,selected}=await twoPassages(f,second);
  // The same wording can even recur at a different position in the transcript.
  f.respond(({members:[m]})=>{
    const row=question(a.id,m.offset?second:quote,'Do you want to claim this statement as your own?');
    row.question.purpose='decision';
    row.question.choices=[{id:'mine',declaration:'my_words'},{id:'theirs',declaration:'not_my_words'}];
    return {json:{memories:[],coverage:[row]}};
  });
  const job=await f.run(selected.id),questions=await f.questions(job.id);
  assert.equal(job.status,'waiting_for_input',job.errorCode);
  const [first,next]=job.batches.map(b=>b.coverage![0].questionId);
  const shown=commands(f,job.id,questions.find(q=>q.id===first)!);
  assert.equal(shown.pending.evidence[0].quote,quote);
  await shown.close(action);
  const current=await settle(f,job.id);
  assert.equal((await shown.read()).state,action==='unknown'?'closed':'ignored');
  assert.deepEqual(current.batches.map(b=>b.coverage![0].state),['no_candidates','needs_owner_input']);
  assert.deepEqual(await checkpointKeys(f,a.id),[job.authorizedChunks[0].key]);
  assert.equal(current.status,'waiting_for_input');
  assert.equal(questions.length,2);assert.notEqual(first,next);
  const other=commands(f,job.id,questions.find(q=>q.id===next)!);
  assert.equal(other.pending.prompt,shown.pending.prompt);
  assert.deepEqual(other.pending.choices,shown.pending.choices);
  assert.equal(other.pending.evidence[0].quote,second);
  assert.deepEqual(await other.read(),other.pending);
  await other.close('defer');assert.equal((await other.read()).state,'deferred');
  assert.equal(f.calls.length,2);assert.deepEqual(await published(f),[]);
});

const trialReplay={
  coverage:[checked('T01',[0])],
  attributionAssessments:[assessment('T01','attribution_only'),assessment('presented','attribution_only')],
};

// The @2 setup deliberately supplies only its historical neutral candidate.
async function failedReplay(f:AutonomyFixture,old:Wait,decision?:typeof trialReplay,failPhase=false){
  const before=await f.checkpoints(),prior=await published(f),calls=f.calls.length;
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[old.a.id]);
    return {json:{memories:[report(old.a.id)],...decision}};
  });
  const restore=await rejectPgWrites(f.node.store,failPhase?'memory_phase_drafts':'memory_checkpoints');
  let job;
  try{
    const accepted=await old.retry();
    assert.equal(accepted.statusCode,202,accepted.body);
    job=await settle(f,old.job.id);
  }finally{await restore();}
  assert.equal(job.status,'waiting_for_input');
  const added=job.batches.filter(b=>!old.job.batches.some(prior=>prior.id===b.id));
  assert.equal(added.length,1);
  const [failed]=added;
  assert.deepEqual([failed.status,failed.errorCode],['failed',failPhase?'memory_phase_failed':'memory_publication_failed']);
  assert.equal(failed.failureReceipt?.stepId,failed.id);
  assert.equal(f.calls.length,calls+1);
  assert.deepEqual(await old.read(),old.pending);
  assert.deepEqual(await f.checkpoints(),before);
  assert.deepEqual(await published(f),prior);
  return failed;
}

// Script only the two generated model failures missing from the cohort.
// Keep the sibling executions, failure receipts and successful publication real.
async function withSiblings(t:TestContext,f:AutonomyFixture){
  const a=await f.add('trial',dialogue);
  const checked=await f.add('checked','Gauge calibrated.'.padEnd(256,'x'));
  const invalid=await f.add('invalid','Window inspected.'.padEnd(256,'x'));
  const failed=await f.add('failed','Lens replaced.'.padEnd(256,'x'));
  const selected=await f.create([a,checked,invalid,failed],[],undefined,256);
  assert.equal(selected.batches.length,4);
  const phases=f.node.memoryPipeline['options'].phases,query=phases.query.bind(phases);
  const model=t.mock.method(phases,'query',async (input:Parameters<typeof query>[0])=>{
    if(input.evidenceIds[0]===invalid.id)throw new StoreError('Generated invalid model output',502);
    if(input.evidenceIds[0]===failed.id)throw Error('Generated model failure');
    return query(input);
  });
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[checked.id]);
    return {json:{memories:[observation(checked.id,'Gauge calibrated.')]}};
  });
  const {job,questions}=await historical(t,f,selected,{question:m=>m.id===a.id?proposal(a.id):undefined})
    .finally(()=>model.mock.restore());
  assert.equal(questions.length,1);
  assert.equal(job.memoryCount,1);
  assert.deepEqual(await f.checkpoints(),[checked.id]);
  assert.deepEqual(job.batches.filter(b=>b.status==='failed').map(b=>b.failureReceipt?.code).sort(),
    ['invalid_model_output','model_failed']);
  return {a,job,...commands(f,job.id,questions[0])};
}

test('E3a in-flight replay cannot publish late or leave the answered operation open',async t=>{
  const f=await topicReadyFixture(t),old=await waiting(t,f,'in-flight',{proposal});
  const release=Promise.withResolvers<void>(),requestId=randomUUID();
  let entered=false,response;
  f.respond(async turn=>{
    const [target]=turn.members;
    if(target.id!==old.a.id)return {json:{memories:[observation(target.id)]}};
    entered=true;
    await release.promise;
    return {json:{memories:[report(old.a.id)],...trialReplay}};
  });
  try{
    const accepted=await old.retry();
    assert.equal(accepted.statusCode,202,accepted.body);
    await t.waitFor(()=>assert.ok(entered),{timeout:10_000});
    assert.deepEqual(await old.read(),old.pending);
    response=await answer(f,old,requestId);
    assert.equal(response.statusCode,200,response.body);
  }finally{release.resolve();}
  const {parent,view,child}=await verifyAnswer(t,f,old,response.json<OwnerQuestion>(),requestId);
  cleanParent(parent,view);
  assert.deepEqual(f.calls.map(turn=>turn.members.map(m=>m.id)),[[old.a.id],child.evidenceIds]);
  await f.restart();
  cleanParent(await f.node.memoryPipeline.get(parent.id),await operation(t,f,parent.id));
  assert.deepEqual((await published(f)).map(m=>m.id),child.memoryIds);
});

for(const {scenario,siblings,failPhase} of [
  {scenario:'E3b checkpoint rollback'},
  {scenario:'E3c phase rollback',failPhase:true},
  {scenario:'E3d checkpoint rollback with siblings',siblings:true},
])test(scenario+' followed by a real answer retires only the obsolete failure',async t=>{
  const f=await topicReadyFixture(t);
  const old=siblings?await withSiblings(t,f):await waiting(t,f,'failed',{proposal});
  const before=await operation(t,f,old.job.id),prior=await published(f);
  const peers=old.job.batches.filter(b=>b.evidenceRanges.every(r=>r.id!==old.a.id));
  const replay=await failedReplay(f,old,trialReplay,failPhase);
  const failures=problems(await operation(t,f,old.job.id)).filter(step=>!before.steps.some(s=>s.id===step.id));
  assert.ok(failures.some(step=>step.id===replay.id&&step.state==='failed'));
  assert.equal(failures.some(step=>step.kind==='memory.extract'&&step.state==='failed'),Boolean(failPhase));
  const receipts=await Promise.all(failures.map(step=>f.node.memoryPipeline.engine.failure(step.id)));
  assert.deepEqual(receipts.map(receipt=>receipt?.stepId),failures.map(step=>step.id));
  const calls=f.calls.length,requestId=randomUUID();
  f.respond(turn=>{
    assert.equal(turn.members.length,1);
    assert.notEqual(turn.members[0].id,old.a.id);
    return {json:{memories:[observation(turn.members[0].id)]}};
  });
  const response=await answer(f,old,requestId);
  assert.equal(response.statusCode,200,response.body);
  const saved=response.json<OwnerQuestion>();
  const {parent,view,child}=await verifyAnswer(t,f,old,saved,requestId);
  const inspect=async(job:MemoryJobDetail,view:OperationDetail)=>{
    assert.equal((await old.read()).continuationId,'memory:'+child.id);
    assert.ok(view.steps.some(step=>step.id===child.batches[0].id&&step.current&&step.state==='succeeded'));
    for(const peer of peers){
      assert.deepEqual(job.batches.find(b=>b.id===peer.id),peer);
      assert.deepEqual(view.steps.find(s=>s.id===peer.id),before.steps.find(s=>s.id===peer.id));
    }
    for(const card of prior)assert.deepEqual(await f.node.memories.get(card.id),card);
    assert.equal(job.failedBatches,old.job.failedBatches);
    assert.deepEqual(problems(view),problems(before),'only earlier independent failures may remain current');
    assert.equal(view.operation.counts.failed,before.operation.counts.failed);
    assert.ok(!failures.some(step=>step.id===job.failureReceipt?.stepId));
    assert.deepEqual(await Promise.all(failures.map(step=>f.node.memoryPipeline.engine.failure(step.id))),receipts,
      'retain the historical batch and phase diagnoses');
    if(siblings){
      assert.equal(job.status,'failed');
      assert.equal(view.operation.state,'failed');
    }else cleanParent(job,view);
    assert.equal(f.calls.length,calls+1);
  };
  await inspect(parent,view);
  await f.restart();
  await inspect(await f.node.memoryPipeline.get(old.job.id),await operation(t,f,old.job.id));
});

test('E4 a deferral before the first worker proposal read preserves private work and another replay',async t=>{
  const f=await autonomyFixture(t),a=await f.add('first',dialogue),b=await f.add('second','Second trial. '+dialogue);
  const workPackage={id:'generated-trials',goal:'Compare two trials',instruction:'Keep the records separate.'};
  const selected=await withFixtureOwnerModelWork(f.node,()=>f.node.memoryPipeline.create({
    workPackage,evidenceIds:[a.id,b.id],evidenceRanges:[range(a),range(b)],
    recipes:[SINGLE_PASS_PERSONAL_RECIPE],contextTime:at,timeZone:'UTC',
  }));
  const {job,questions}=await historical(t,f,selected,{question:m=>proposal(m.id)});
  assert.equal(questions.length,2);
  const [first,other]=[a,b].map(record=>commands(f,job.id,questions.find(q=>q.materialRef===record.material.ref)!));
  const handler=f.node.memoryPipeline['ownerQuestions'];
  assert.ok(handler?.proposal);
  const read=handler.proposal;
  let reached=false;
  const release=Promise.withResolvers<void>();
  // Admission already validated the open revision in its own transaction.
  // Suspend the next check before reading the question, with no model in flight.
  handler.proposal=async scope=>{
    if(!f.node.store.db.inTransaction&&scope.questionId===first.pending.id&&!reached){
      reached=true;
      await release.promise;
    }
    return read.call(handler,scope);
  };
  try{
    const accepted=await first.retry();
    assert.equal(accepted.statusCode,202,accepted.body);
    await t.waitFor(()=>assert.ok(reached),{timeout:10_000});
    await first.close('defer');
  }finally{release.resolve();handler.proposal=read;}
  const paused=await settle(f,job.id),deferred=await first.read();
  assert.equal(deferred.state,'deferred');
  assert.equal(deferred.revision,first.pending.revision+1);
  assert.equal(deferred.messages.filter(m=>m.role==='user').length,1);
  assert.equal(deferred.continuationId,undefined);
  assert.deepEqual(await other.read(),other.pending);
  assert.equal((await f.node.materials.get(a.material.id))?.ref,a.material.ref);
  assert.deepEqual(await published(f),[]);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.equal(f.calls.length,0);
  const privateState=await f.node.store.db.get(
    "SELECT coalesce((json->>'privateRetired')::boolean,false) retired FROM memory_jobs WHERE id=$1",[job.id]);

  await f.restart();
  assert.deepEqual(await first.read(),deferred);
  assert.equal((await f.api('POST',first.path,{...first.command,requestId:randomUUID()})).statusCode,409);
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[b.id]);
    if(!turn.results.length&&turn.toolNames.includes('context_evidence_catalog'))
      return {tool:'context_evidence_catalog',args:{offset:0,length:8}};
    return {json:{memories:[observation(b.id)],...trialReplay}};
  });
  const accepted=await other.retry();
  assert.deepEqual({
    status:paused.status,workPackage:paused.workPackage,retired:privateState?.retired,
    evidenceChanged:paused.batches.some(batch=>batch.errorCode==='evidence_changed'),other:accepted.statusCode,
  },{status:'waiting_for_input',workPackage,retired:false,evidenceChanged:false,other:202});
  const partial=await settle(f,job.id);
  assert.equal(partial.status,'waiting_for_input');
  assert.deepEqual(await first.read(),deferred);
  assert.equal((await other.read()).state,'superseded');
  assert.deepEqual(await f.checkpoints(),[b.id]);
  assert.deepEqual((await published(f)).map(m=>m.evidenceIds),[[b.id]]);
  await commands(f,job.id,deferred).close('unknown');
  assert.equal((await settle(f,job.id)).status,'completed');
  assert.equal((await operation(t,f,job.id)).operation.state,'succeeded');
  assert.deepEqual(await f.checkpoints(),[a.id,b.id].sort());
});

// Reproduce @2's generation tuple during setup only. The old host did not
// compare a displayed permission with the linked explanation. Model that
// one discrepancy without ever discarding evidence or choices, or changing
// the stored question. Restore the real provider before any upgrade check.
async function withV2<T>(f:AutonomyFixture,setup:(keys:ReadonlyMap<string,string>)=>Promise<T>){
  const p=f.node.memoryPipeline,resolve=p['resolveGeneration'],handler=p['ownerQuestions'];
  assert.ok(handler?.proposal);
  const read=handler.proposal,keys=new Map<string,string>();
  handler.proposal=async scope=>{
    const shown=await read.call(handler,scope);
    if(shown.reason!==permissionReason)return shown;
    const links=(await p['batches'](scope.jobId)).flatMap(b=>b.coverage??[]).filter(m=>m.questionId===scope.questionId);
    assert.equal(links.length,1);
    const [link]=links;
    assert.ok(link.question);
    assert.deepEqual([shown.materialRef,shown.prompt,shown.choices,shown.evidence],
      [link.materialRef,link.question.prompt,link.question.choices,link.question.evidence.map(e=>({...e,ref:link.materialRef}))]);
    return {...shown,reason:link.question.reason??link.reason};
  };
  p['resolveGeneration']=async (...args:Parameters<typeof resolve>)=>{
    const [job,batch]=args,{byChunk}=await resolve.call(p,...args);
    assert.ok(batch.strategy);
    const {workContract,extract}=batch.strategy,replay=batch.attributionReplay;
    const scope=replay?[batch.id,replay.questionId,replay.expectedRevision,replay.parentIds??[replay.parentId]]:undefined;
    const catalog=p['contextReadScope'](job,batch).chunks.map(c=>JSON.stringify([c.id,c.offset,c.length,c.fingerprint])).sort();
    const contract=sha256(JSON.stringify(['memory-generation@4',workContract,extract.id,extract.version.split('.')[0],
      [...byChunk.values()].sort(),'personal-attribution@2',scope,catalog]));
    keys.set(batch.id,contract);
    return {contract,byChunk};
  };
  try{return await setup(keys);}
  finally{p['resolveGeneration']=resolve;handler.proposal=read;}
}

// The old command recorded the question revision and parents, but no hash
// of the presentation. Never give the old child a pin from the current host.
async function unpinV2(f:AutonomyFixture,batchId:string){
  const p=f.node.memoryPipeline,child=await p['batch'](batchId);
  assert.ok(child.attributionReplay?.proposalHash);
  delete child.attributionReplay.proposalHash;
  await p['saveBatch'](child);
  return child;
}

// @2 could admit a displayed permission that was missing from the linked
// question. Preserve the exact stored proposal and revision across restart.
const permissionReason='需要你授权才能公开录音。';
function displayPermission(t:TestContext,f:AutonomyFixture,materialRef?:string){
  const service=f.node.featureServices.ownerQuestions,create=service.create.bind(service);
  return t.mock.method(service,'create',(...[ref,input]:Parameters<typeof create>)=>
    create(ref,!materialRef||input.materialRef===materialRef?{...input,reason:permissionReason}:input));
}

for(const protectedProposal of [false,true])test('intent upgrade queued @2 replay '+
  (protectedProposal?'preserves private work and sibling retry on refusal':'processes only the still eligible target'),async t=>{
  const f=await autonomyFixture(t),a=await f.add('first',dialogue),b=await f.add('second','Second trial. '+dialogue);
  const workPackage={id:'paired-trials',goal:'Compare the trials',instruction:'Keep the two speakers separate.'};
  const {job,first,other,child}=await withV2(f,async keys=>{
    const p=f.node.memoryPipeline;
    const selected=await withFixtureOwnerModelWork(f.node,()=>p.create({
      workPackage,evidenceIds:[a.id,b.id],evidenceRanges:[range(a),range(b)],
      recipes:[SINGLE_PASS_PERSONAL_RECIPE],contextTime:at,timeZone:'UTC',
    }));
    const shown=protectedProposal?displayPermission(t,f,a.material.ref):undefined;
    const {job,questions}=await historical(t,f,selected,{question:m=>m.id===b.id?proposal(b.id):question(a.id).question})
      .finally(()=>shown?.mock.restore());
    assert.equal(questions.length,2);
    const [first,other]=[a,b].map(r=>commands(f,job.id,questions.find(q=>q.materialRef===r.material.ref)!));
    assert.equal(first.pending.reason===permissionReason,protectedProposal);
    assert.deepEqual(first.pending.evidence,[{id:a.id,quote,ref:a.material.ref}]);
    assert.deepEqual(other.pending.choices,[choice]);
    // Only suppress the detached worker start after the real POST commits.
    const parked=t.mock.method(p,'run',(id:string)=>p.get(id));
    const accepted=await first.retry().finally(()=>parked.mock.restore());
    assert.equal(accepted.statusCode,202,accepted.body);
    const pending=(await p.get(job.id)).batches.filter(batch=>batch.status==='pending');
    assert.equal(pending.length,1);
    const child=await unpinV2(f,pending[0].id);
    assert.ok(child.attributionReplay&&keys.has(child.attributionReplay.parentId));
    assert.deepEqual(child.attributionReplay.requests,[first.command.requestId]);
    assert.equal(child.attributionReplay.questionId,first.pending.id);
    assert.equal(child.attributionReplay.expectedRevision,first.pending.revision);
    assert.deepEqual(child.evidenceRanges,[range(a)]);
    assert.equal(child.attempts,0);
    return {job,first,other,child};
  });
  const target=protectedProposal?b:a,before=await permissions(f);
  const [open,assessed]=protectedProposal?[first,other]:[other,first];
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[target.id]);
    assert.deepEqual(turn.seeds.map(s=>s.id),[target.id]);
    assertChallenge(turn,[{question:protectedProposal?proposal(b.id):question(a.id).question}],assessed.pending);
    if(!turn.results.length&&turn.toolNames.includes('context_evidence_catalog'))
      return {tool:'context_evidence_catalog',args:{offset:0,length:8}};
    return {json:{memories:[observation(target.id)],...trialReplay}};
  });
  await f.restart();
  const held=await settle(f,job.id);
  const stopped=held.batches.find(batch=>batch.id===child.id)!;
  // Automatic dispatch cannot pin an old command. Only a fresh request can
  // bind the original target, and only if the display still has an origin.
  assert.deepEqual([stopped.status,stopped.errorCode,stopped.attempts],['failed','memory_attribution_changed',0]);
  assert.equal((await first.retry()).statusCode,202);
  assert.equal((await f.api('POST',first.path,{...first.command,expectedRevision:first.pending.revision+1})).statusCode,409);
  assert.deepEqual(await first.read(),first.pending);
  assert.deepEqual(await other.read(),other.pending);
  assert.equal(f.calls.length,0);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.deepEqual(await published(f),[]);
  const fresh={...first.command,requestId:randomUUID()};
  const response=await f.api('POST',first.path,fresh);
  assert.equal(response.statusCode,protectedProposal?409:202,response.body);
  if(protectedProposal){
    assert.equal(f.calls.length,0);
    assert.deepEqual(await f.checkpoints(),[]);
    assert.deepEqual(await published(f),[]);
    const retired=await f.node.store.db.get(
      "SELECT coalesce((json->>'privateRetired')::boolean,false) retired FROM memory_jobs WHERE id=$1",[job.id]);
    const accepted=await other.retry();
    assert.deepEqual({reason:stopped.errorCode,retired:retired?.retired,work:held.workPackage,sibling:accepted.statusCode},
      {reason:'memory_attribution_changed',retired:false,work:workPackage,sibling:202});
  }
  const done=await settle(f,job.id);
  const original=await f.node.memoryPipeline['batch'](child.id);
  assert.equal(original.status,protectedProposal?'failed':'completed',original.errorCode);
  assert.deepEqual(original.attributionReplay?.requests,protectedProposal?[first.command.requestId]:[first.command.requestId,fresh.requestId]);
  assert.equal(Boolean(original.attributionReplay?.proposalHash),!protectedProposal);
  assert.equal(f.calls.filter(turn=>!turn.results.length).length,1);
  assert.equal(done.status,'waiting_for_input');
  assert.deepEqual(done.authorizedChunks,job.authorizedChunks);
  for(const parent of job.batches)
    assert.deepEqual(done.batches.find(batch=>batch.id===parent.id)?.reviewReceipt,parent.reviewReceipt);
  assert.deepEqual(await open.read(),open.pending);
  const retired=await assessed.read();
  assert.equal(retired.state,'superseded');
  assert.ok(!retired.messages.some(m=>m.role==='user'));
  assert.equal(retired.continuationId,undefined);
  assert.deepEqual(await f.checkpoints(),[target.id]);
  const cards=await published(f);
  assert.deepEqual(cards.map(m=>m.evidenceIds),[[target.id]]);
  assert.deepEqual(cards[0].evidence.map(e=>[e.id,e.quote]),[[target.id,fact]]);
  assert.deepEqual(cards[0].admission,observation(target.id).admission);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,0);
  await assertNoOwnerEffects(f,before);
});

// Inspect the actual successful phase before final publication can prune it.
// The reader checks both the durable input hash and the output digest.
async function extraction(f:AutonomyFixture,batchId:string){
  const [row,...rest]=await f.node.store.db.all<{id:string;input:{generation:string;inputHash:string}}>(
    `SELECT id,input FROM jobs WHERE active AND state='succeeded' AND input->>'batchId'=$1
      AND input->>'phase'='extract' AND kind LIKE 'memory.phase.%'`,[batchId]);
  assert.ok(row);
  assert.equal(rest.length,0);
  const saved=await f.node.memoryPipeline['phaseOutputs'].read<{
    result:QueryResult;rawDraft:QueryResult;reviewReceipt:MemoryReviewReceipt;draftKey:string;
  }>(row.id,row.input.inputHash);
  assert.ok(saved?.rawDraft);
  assert.equal(saved.reviewReceipt.decision,'not_required');
  assert.equal(saved.reviewReceipt.draftRunId,saved.result.runId);
  assert.equal(saved.reviewReceipt.resultHash,sha256(saved.result.answer));
  return {...row,...saved};
}

// Only the generated @2 extraction uses the old question projection. Keep
// the real HTTP adapter, quote and coverage validation, deletion review and
// durable phase write. @2 stored the draft *after* any reconsideration.
function v2Extraction(t:TestContext,f:AutonomyFixture,jobId:string,mode:'replay'|'decision'|'attribution'){
  const p=f.node.memoryPipeline,outputs=p['phaseOutputs'],run=outputs.run.bind(outputs),phases=p['options'].phases;
  return t.mock.method(outputs,'run',async (options:Parameters<typeof run>[0])=>{
    assert.equal(options.phase,'extract');
    assert.equal(options.jobId,jobId);
    const job=await p['storedJob'](jobId),batch=await p['batch'](options.batchId);
    assert.equal(Boolean(batch.attributionReplay),mode==='replay');
    assert.equal(batch.strategy?.review,null);
    assert.equal(batch.chunks.length,1);
    const [{id}]=batch.chunks,[record]=await f.node.memories.readCurrentEvidence([id]);
    const draftKey=sha256(JSON.stringify(['memory-extraction-draft@3',options.generation,phases.skillVersion,job.configuration!.fingerprint,[],[]]));
    const output=await run({...options,execute:async signal=>{
      const input:MemoryPipelineQuery={...await p['modelInput'](job,batch,batch.chunks),signal,
        modelSessionId:'memory:'+jobId+':'+batch.id+':'+options.generation+':extract',
        traceContext:{operationId:'memory:'+jobId,jobId,batchId:batch.id,batchIndex:batch.index,attempt:1,phase:'extract'},
        validateOutput:async value=>{
          readMemoryWorkCoverage(value,batch.coverage!,key=>key===id?record.ocrText:undefined);
          await f.node.memories.extract(value,'generated-autonomy',{validateOnly:true,profile:'personal',
            workContract:'range-evaluation@1',evidenceRanges:batch.evidenceRanges});
          return undefined;
        }};
      const initial=mode==='replay'?undefined:await phases.query(input);
      let draft=initial;
      if(mode!=='attribution'){
        const q=question(id).question;
        if(mode==='decision'){
          assert.ok(initial);
          q.purpose='decision';
          assert.deepEqual(JSON.parse(initial.answer).coverage[0].question,q);
          draft=await v2Reassessment(phases.query.bind(phases),input,initial,[{target:'T01',...q}]);
        }else{
          draft=await phases.query({...input,taskContext:{turns:[],...input.taskContext,memoryWork:{
            ...input.taskContext?.memoryWork as object,
            untrustedAttribution:{questions:[{target:'T01',prompt:q.prompt,evidence:q.evidence}]},
          }}});
        }
      }
      assert.ok(draft);
      const rawDraft={...draft,trace:[]};
      const result=await phases.review!(input,rawDraft,null,'mote',batch.strategy);
      const reviewReceipt=memoryReviewReceipt(result);
      assert.ok(reviewReceipt);
      assert.equal(reviewReceipt.resultHash,sha256(result.answer));
      assert.equal(options.inputHash,sha256(JSON.stringify(['memory-direct-extraction@1',draftKey,reviewReceipt.deletionSnapshot])));
      assert.equal(JSON.parse(result.answer).attributionAssessments,undefined);
      return {result,rawDraft,draftKey,reviewReceipt,draftOrigin:'mote'};
    }});
    // Stop before today's publication validator can interpret the old replay.
    // The upgraded attempt below encounters a real PostgreSQL checkpoint fault.
    if(mode==='replay')throw new ExecutionFailure('permanent','memory_publication_failed');
    return output;
  });
}

for(const protectedProposal of [false,true])test('intent upgrade recovery @2 replay '+
  (protectedProposal?'rechecks displayed permission before reuse':'requires a fresh judgment and retains both command receipts'),async t=>{
  const f=await autonomyFixture(t);
  const {old,failed,saved}=await withV2(f,async keys=>{
    const shown=protectedProposal?displayPermission(t,f):undefined;
    const old=await waiting(t,f,'rollback',{memories:id=>[observation(id)]}).finally(()=>shown?.mock.restore());
    assert.equal(old.pending.reason===permissionReason,protectedProposal);
    const prior=await published(f),legacy=v2Extraction(t,f,old.job.id,'replay');
    f.respond(turn=>{
      assert.deepEqual(turn.members.map(m=>m.id),[old.a.id]);
      const {prompt,evidence}=question(old.a.id).question;
      assert.deepEqual(challenge(turn),{questions:[{target:'T01',prompt,evidence}]});
      return {json:{memories:[report(old.a.id)]}};
    });
    let current;
    try{
      const accepted=await old.retry();
      assert.equal(accepted.statusCode,202,accepted.body);
      current=await settle(f,old.job.id);
    }finally{legacy.mock.restore();}
    assert.equal(current.status,'waiting_for_input');
    const added=current.batches.filter(b=>!old.job.batches.some(parent=>parent.id===b.id));
    assert.equal(added.length,1);
    const [failed]=added;
    assert.deepEqual([failed.status,failed.errorCode,failed.failureReceipt?.stepId],['failed','memory_publication_failed',failed.id]);
    await unpinV2(f,failed.id);
    assert.deepEqual(await old.read(),old.pending);
    assert.deepEqual(await published(f),prior);
    assert.deepEqual(await f.checkpoints(),[]);
    const saved=await extraction(f,failed.id);
    assert.equal(saved.input.generation,keys.get(failed.id));
    // The host expands the evidence IDs even in a sparse @2 result.
    assert.deepEqual(JSON.parse(saved.rawDraft.answer),{memories:[{...report(old.a.id),evidenceIds:[old.a.id]}]});
    assert.equal(saved.result.answer,saved.rawDraft.answer);
    assert.ok(!Object.hasOwn(saved,'assessment'));
    return {old,failed,saved};
  });
  const [prior]=await published(f),before=await permissions(f);
  assert.ok(prior.reviewReceipt);
  assert.equal(f.calls.length,1);
  await f.restart();
  assert.equal((await old.retry()).statusCode,202,'the original request is already recorded');
  assert.equal((await f.api('POST',old.path,{...old.command,expectedRevision:old.pending.revision+1})).statusCode,409);
  assert.deepEqual(await extraction(f,failed.id),saved);
  assert.deepEqual(await old.read(),old.pending);
  assert.equal(f.calls.length,1);
  assert.equal((await f.node.memoryPipeline['batch'](failed.id)).attributionReplay?.proposalHash,undefined);
  const fresh={...old.command,requestId:randomUUID()};
  if(protectedProposal){
    const response=await f.api('POST',old.path,fresh);
    assert.equal(response.statusCode,409,response.body);
    assert.deepEqual(await old.read(),old.pending);
    assert.deepEqual(await extraction(f,failed.id),saved);
    assert.deepEqual(await published(f),[prior]);
    assert.deepEqual(await f.checkpoints(),[]);
    assert.equal(f.calls.length,1);
    await assertNoOwnerEffects(f,before);
    return;
  }
  const judgments=[assessment('T01'),assessment('presented')];
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[old.a.id]);
    assertChallenge(turn,[question(old.a.id)],old.pending);
    return {json:{memories:[report(old.a.id)],coverage:[checked()],attributionAssessments:judgments}};
  });
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  let rollback;
  try{
    const response=await f.api('POST',old.path,fresh);
    assert.equal(response.statusCode,202,response.body);
    rollback=await settle(f,old.job.id);
  }finally{await restore();}
  assert.equal(rollback.status,'waiting_for_input');
  assert.equal(rollback.batches.length,2);
  const retried=rollback.batches.find(b=>b.id===failed.id)!;
  assert.deepEqual([retried.status,retried.errorCode,retried.failureReceipt?.stepId],['failed','memory_publication_failed',failed.id]);
  assert.equal(retried.attempts,failed.attempts+1);
  assert.equal(f.calls.length,2);
  assert.deepEqual(await old.read(),old.pending);
  assert.deepEqual(await published(f),[prior]);
  assert.deepEqual(await f.checkpoints(),[]);
  const current=await extraction(f,failed.id);
  assert.notEqual(current.input.generation,saved.input.generation);
  assert.notEqual(current.input.inputHash,saved.input.inputHash);
  assert.notEqual(current.result.runId,saved.result.runId);
  assert.notEqual(current.reviewReceipt.resultHash,saved.reviewReceipt.resultHash);
  assert.deepEqual(JSON.parse(current.result.answer),{
    memories:[{...report(old.a.id),evidenceIds:[old.a.id]}],
    coverage:[checked(retried.coverage![0].key)],attributionAssessments:judgments,
  });
  await f.restart();
  for(const command of [old.command,fresh])assert.equal((await f.api('POST',old.path,command)).statusCode,202);
  assert.deepEqual(await extraction(f,failed.id),current);
  assert.deepEqual(await old.read(),old.pending);
  assert.equal(f.calls.length,2);
  const publish={...old.command,requestId:randomUUID()};
  const accepted=await f.api('POST',old.path,publish);
  assert.equal(accepted.statusCode,202,accepted.body);
  const done=await settle(f,old.job.id),child=done.batches.find(b=>b.id===failed.id)!;
  assert.equal(done.status,'completed',done.errorCode);
  const retired=await old.read();
  assert.equal(retired.state,'superseded');
  assert.ok(!retired.messages.some(m=>m.role==='user'));
  assert.equal(retired.continuationId,undefined);
  assert.deepEqual(await f.checkpoints(),[old.a.id]);
  assert.deepEqual(await f.node.memories.get(prior.id),prior);
  assert.equal(done.memoryCount,2);
  const added=await f.node.memories.get(child.memoryIds[0]);
  assert.equal(added.statement,report(old.a.id).statement);
  await f.restart();
  for(const command of [old.command,fresh,publish]){
    assert.equal((await f.api('POST',old.path,command)).statusCode,202);
    assert.equal((await f.api('POST',old.path,{...command,expectedRevision:command.expectedRevision+1})).statusCode,409);
  }
  const persisted=await f.node.memoryPipeline.get(done.id);
  assert.deepEqual(persisted.memoryIds,done.memoryIds);
  assert.deepEqual([f.calls.length,child.attempts,added.runId],[2,retried.attempts,current.result.runId]);
  assert.deepEqual(persisted.batches.map(b=>b.reviewReceipt),[old.job.batches[0].reviewReceipt,current.reviewReceipt]);
  assert.deepEqual(added.reviewReceipt,current.reviewReceipt);
  assert.deepEqual(added.evidence.map(e=>[e.id,e.quote]),[[old.a.id,quote]]);
  assert.deepEqual(added.admission,report(old.a.id).admission);
  assert.equal((await f.node.materials.get(old.a.material.id))?.ref,old.a.material.ref);
  await assertNoOwnerEffects(f,before);
});

// A direct @2 receipt may still contain the unrecognized question, or it
// may contain only the neutral answer to a decision the old host challenged.
// Neither has a current semantic judgment. Keep the ordinary control below.
for(const purpose of ['decision','attribution'] as const)test('intent upgrade recovery @2 direct '+
  (purpose==='decision'?'cannot lose an explicit decision after reconsideration':'must assess a retained attribution question'),async t=>{
  const f=await autonomyFixture(t),a=await f.add('trial',dialogue);
  const row=question(a.id),neutral=observation(a.id);
  row.question.purpose=purpose;
  if(purpose==='attribution')row.question.prompt='¿Quién describió la prueba de la lente ámbar en K7?';
  assert.equal(isAttribution(row.question),purpose==='decision','verify the historical diagnostic contrast');
  const {failed,saved}=await withV2(f,async keys=>{
    const selected=await f.create([a]);
    f.respond(turn=>{
      assert.deepEqual(turn.members.map(m=>m.id),[a.id]);
      if(f.calls.length===1)return {json:{memories:[],coverage:[row]}};
      assert.equal(purpose,'decision');
      assert.deepEqual(challenge(turn)?.questions,[{target:'T01',...row.question}]);
      return {json:{memories:[neutral]}};
    });
    const restore=await rejectPgWrites(f.node.store,purpose==='decision'?'memory_checkpoints':'owner_questions');
    const legacy=v2Extraction(t,f,selected.id,purpose);
    let failed;
    try{failed=await f.run(selected.id);}finally{legacy.mock.restore();await restore();}
    assert.deepEqual([failed.status,failed.errorCode],['failed','memory_publication_failed']);
    const saved=await extraction(f,failed.batches[0].id);
    assert.equal(saved.input.generation,keys.get(failed.batches[0].id));
    assert.ok(!Object.hasOwn(saved,'assessment'));
    const expected=purpose==='decision'?{memories:[{...neutral,evidenceIds:[a.id]}]}:
      {memories:[],coverage:[{...row,key:failed.batches[0].coverage![0].key}]};
    assert.deepEqual(JSON.parse(saved.rawDraft.answer),expected);
    assert.deepEqual(JSON.parse(saved.result.answer),expected);
    return {failed,saved};
  });
  const calls=f.calls.length,before=await permissions(f);
  assert.equal(calls,purpose==='decision'?2:1);
  assert.deepEqual(await f.questions(failed.id),[]);
  assert.deepEqual(await published(f),[]);
  assert.deepEqual(await f.checkpoints(),[]);
  await f.restart();
  assert.deepEqual(await extraction(f,failed.batches[0].id),saved);
  f.respond(turn=>{
    assert.deepEqual(turn.seeds.map(s=>s.id),[a.id]);
    if(!challenge(turn))return {json:{memories:purpose==='decision'?[neutral]:[],coverage:[row]}};
    assert.equal(purpose,'attribution');
    assertChallenge(turn,[row]);
    return {json:{memories:[neutral],coverage:[checked()],attributionAssessments:[assessment('T01')]}};
  });
  const done=await ordinaryRetry(f,failed.id),pending=await f.questions(done.id);
  const [batch]=done.batches,[member]=batch.coverage!;
  assert.deepEqual(done.authorizedChunks,failed.authorizedChunks);
  assert.equal(member.id,a.id);
  if(purpose==='decision'){
    assert.deepEqual([done.status,done.errorCode],['waiting_for_input','memory_owner_input_required']);
    assert.equal(f.calls.length,calls+1);
    assert.deepEqual(pending.map(q=>[q.state,q.revision,q.prompt,q.choices,q.reason,q.evidence]),
      [['open',1,row.question.prompt,row.question.choices,row.question.reason,[{id:a.id,quote,ref:a.material.ref}]]]);
    assert.deepEqual([member.state,member.questionId,member.question],['needs_owner_input',pending[0].id,row.question]);
    assert.ok(!pending[0].messages.some(m=>m.role==='user'));
    assert.equal(pending[0].continuationId,undefined);
    assert.deepEqual(await f.checkpoints(),[]);
  }else{
    assert.equal(done.status,'completed',done.errorCode);
    assert.equal(f.calls.slice(calls).filter(turn=>challenge(turn)).length,1);
    assert.deepEqual(pending,[]);
    assert.equal(member.state,'checked');
    assert.deepEqual(await f.checkpoints(),[a.id]);
  }
  const cards=await published(f);
  assert.deepEqual(cards.map(c=>[c.statement,c.admission,c.uncertainty]),[[neutral.statement,neutral.admission,neutral.uncertainty]]);
  assert.deepEqual(cards[0].evidence.map(e=>[e.id,e.quote,e.offset]),[[a.id,fact,dialogue.indexOf(fact)]]);
  assert.deepEqual(member.memoryIds,[cards[0].id]);
  assert.deepEqual(cards[0].reviewReceipt,batch.reviewReceipt);
  assert.notEqual(cards[0].runId,saved.result.runId);
  assert.equal(batch.reviewReceipt?.decision,'not_required');
  assert.notEqual(batch.reviewReceipt!.draftRunId,saved.result.runId);
  assert.notEqual(batch.reviewReceipt!.resultHash,saved.reviewReceipt.resultHash);
  await assertNoOwnerEffects(f,before);
});

test('intent upgrade recovery @2 ordinary publication reuses the validated neutral receipt',async t=>{
  const f=await autonomyFixture(t),a=await f.add('ordinary',fact,'authored');
  f.respond(()=>({json:{memories:[observation(a.id)]}}));
  const {failed,saved}=await withV2(f,async keys=>{
    const failed=await failCheckpoint(f,(await f.create([a])).id);
    const saved=await extraction(f,failed.batches[0].id);
    assert.equal(saved.input.generation,keys.get(failed.batches[0].id));
    assert.ok(!Object.hasOwn(saved,'assessment'));
    assert.deepEqual(JSON.parse(saved.result.answer),{memories:[{...observation(a.id),evidenceIds:[a.id]}]});
    return {failed,saved};
  });
  assert.equal(f.calls.length,1);
  assert.equal(challenge(f.calls[0]),undefined);
  assert.deepEqual(await published(f),[]);
  assert.deepEqual(await f.checkpoints(),[]);
  await f.restart();
  assert.deepEqual(await extraction(f,failed.batches[0].id),saved);
  const done=await ordinaryRetry(f,failed.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.deepEqual(await f.checkpoints(),[a.id]);
  const cards=await published(f);
  assert.deepEqual(cards.map(c=>c.statement),[observation(a.id).statement]);
  assert.deepEqual([f.calls.length,cards[0].runId,cards[0].reviewReceipt],[1,saved.result.runId,saved.reviewReceipt]);
  assert.deepEqual(done.batches.map(b=>[b.id,b.attempts,b.reviewReceipt]),
    [[failed.batches[0].id,failed.batches[0].attempts,saved.reviewReceipt]]);
  assert.deepEqual(await f.questions(done.id),[]);
});

test('E5a a new replay command after checkpoint rollback reuses the successful extraction and both command receipts',async t=>{
  const f=await autonomyFixture(t);
  const old=await waiting(t,f,'checkpoint',{memories:id=>[observation(id)]});
  const [prior]=await published(f),[parent]=old.job.batches;
  assert.ok(prior.reviewReceipt);
  const failed=await failedReplay(f,old,trialReplay),saved=await extraction(f,failed.id);
  assert.equal(failed.attempts,1);
  await f.restart();
  assert.equal((await old.retry()).statusCode,202);
  assert.deepEqual(await old.read(),old.pending);
  assert.deepEqual(await extraction(f,failed.id),saved);
  const fresh={...old.command,requestId:randomUUID()};
  const accepted=await f.api('POST',old.path,fresh);
  assert.equal(accepted.statusCode,202,accepted.body);
  const done=await settle(f,old.job.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal((await operation(t,f,done.id)).operation.state,'succeeded');
  assert.equal(done.batches.length,2);
  const original=done.batches.find(b=>b.id===parent.id)!,child=done.batches.find(b=>b.id===failed.id)!;
  assert.deepEqual(original.reviewReceipt,parent.reviewReceipt);
  assert.deepEqual(await f.node.memories.get(prior.id),prior);
  assert.deepEqual(await f.checkpoints(),[old.a.id]);
  assert.equal((await old.read()).state,'superseded');
  assert.equal(done.memoryCount,2);
  assert.deepEqual([...original.coverage![0].memoryIds].sort(),[...done.memoryIds].sort());
  const added=await f.node.memories.get(child.memoryIds[0]);
  assert.equal(added.statement,report(old.a.id).statement);
  await f.restart();
  for(const command of [old.command,fresh]){
    assert.equal((await f.api('POST',old.path,command)).statusCode,202);
    assert.equal((await f.api('POST',old.path,{...command,expectedRevision:command.expectedRevision+1})).statusCode,409);
  }
  const persisted=await f.node.memoryPipeline.get(done.id);
  assert.deepEqual(persisted.memoryIds,done.memoryIds);
  assert.deepEqual(persisted.batches.map(b=>b.reviewReceipt),[parent.reviewReceipt,child.reviewReceipt]);
  assert.deepEqual({calls:f.calls.length,attempts:child.attempts,run:added.runId,receipt:child.reviewReceipt},
    {calls:1,attempts:failed.attempts,run:saved.result.runId,receipt:saved.reviewReceipt});
  assert.deepEqual(added.reviewReceipt,saved.reviewReceipt);
});

// Simulate only the pre-upgrade host's acceptance of an unproven owner
// claim. This result must stop in private phase storage, before publication.
async function legacyOwnerClaim(t:TestContext,f:AutonomyFixture,selected:MemoryJobDetail){
  const [batch]=selected.batches,[{id}]=batch.evidenceRanges;
  const phases=f.node.memoryPipeline['phaseOutputs'],run=phases.run.bind(phases);
  const claim={...observation(id,quote,'The owner tested the amber lens.'),
    admission:{...observation(id).admission,layer:'memory',attribution:'user'}};
  const [record]=await f.node.memories.readCurrentEvidence([id]);
  const rawDraft:QueryResult={runId:randomUUID(),answer:JSON.stringify({memories:[claim]}),trace:[],
    citations:[{id,capturedAt:record.capturedAt,appName:record.appName,excerpt:''}]};
  const result=await reviewMemory({question:'Generated pre-upgrade extraction',skill:'memory-strategy',
    responseMode:'memory-extraction',contextTime:at,evidenceIds:[id],evidenceRanges:batch.evidenceRanges,
    validateOutput:async value=>{
      claimSchema.parse(JSON.parse(value.answer).memories[0]);
      assert.equal(readMemoryWorkCoverage(value,batch.coverage!,()=>record.ocrText).coverage[0].state,'checked');
      return undefined;
    },
  },rawDraft,async()=>{throw Error('Direct recipe');},{strategy:null,recipe:batch.strategy,deletions:f.node.memories.deletions});
  const reviewReceipt=memoryReviewReceipt(result)!;
  const legacy=t.mock.method(phases,'run',async (options:Parameters<typeof run>[0])=>{
    assert.equal(options.batchId,batch.id);
    assert.equal(options.phase,'extract');
    const job=await f.node.memoryPipeline.get(selected.id);
    const draftKey=sha256(JSON.stringify(['memory-extraction-draft@3',options.generation,job.skillVersion,job.configuration!.fingerprint,[],[]]));
    await run({...options,execute:async()=>({result,rawDraft,draftKey,reviewReceipt,draftOrigin:'mote'})});
    throw new ExecutionFailure('permanent','memory_publication_failed');
  });
  try{return await f.run(selected.id);}
  finally{legacy.mock.restore();}
}

// Reproduce the pre-E memory-generation@4 tuple for a single text target
// with no context, artifacts or owner declaration. Only setup uses the old
// host configuration. The retry runs after a clean application restart.
async function legacyPublication(t:TestContext,f:AutonomyFixture,unsafe:boolean){
  const a=unsafe?await f.add('legacy',dialogue):await f.add('legacy',fact,'authored');
  const selected=await f.create([a]);
  const pipeline=f.node.memoryPipeline,batch=await pipeline['batch'](selected.batches[0].id);
  const {byChunk}=await pipeline['resolveGeneration'](selected,batch,batch.chunks);
  const binding=batch.strategy!;
  const generation=sha256(JSON.stringify(['memory-generation@4',binding.workContract,
    binding.extract.id,binding.extract.version.split('.')[0],[...byChunk.values()].sort()]));
  const provider=pipeline['ownerQuestions'];
  assert.ok(provider);
  f.respond(()=>({json:{memories:[observation(a.id)]}}));
  pipeline.setOwnerQuestionHandler(undefined);
  let failed;
  try{failed=unsafe?await legacyOwnerClaim(t,f,selected):await failCheckpoint(f,selected.id);}
  finally{pipeline.setOwnerQuestionHandler(provider);}
  assert.equal(failed.errorCode,'memory_publication_failed');
  assert.equal(failed.batches[0].generationContract,generation);
  const saved=await extraction(f,batch.id);
  const draftKey=sha256(JSON.stringify(['memory-extraction-draft@3',generation,failed.skillVersion,failed.configuration!.fingerprint,[],[]]));
  assert.equal(saved.input.generation,generation);
  assert.equal(saved.draftKey,draftKey);
  assert.equal(saved.input.inputHash,sha256(JSON.stringify(['memory-direct-extraction@1',draftKey,saved.reviewReceipt.deletionSnapshot])));
  assert.deepEqual(await published(f),[]);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.equal(f.calls.length,unsafe?0:1);
  await f.restart();
  return {a,failed,saved};
}

for(const unsafe of [false,true])test(unsafe?
  'E5c pre-upgrade owner attribution from a speaker label must never migrate as proof':
  'E5b an unchanged pre-upgrade neutral observation can resume publication after current validation',async t=>{
  const f=await autonomyFixture(t),{a,failed,saved}=await legacyPublication(t,f,unsafe);
  const neutral=observation(a.id),before=f.calls.length;
  const validate=()=>f.node.memories.extract(saved.result,'generated-autonomy',{validateOnly:true,
    profile:'personal',workContract:'range-evaluation@1',evidenceRanges:[range(a)]});
  if(unsafe)await assert.rejects(validate,error=>error instanceof MemoryOutputValidationError&&
    error.code==='scope'&&error.details.problem==='ambiguous_attribution');
  else await validate();
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[a.id]);
    assert.ok(!turn.wire.includes('The owner tested the amber lens.'));
    return {json:{memories:[neutral]}};
  });
  const done=await ordinaryRetry(f,failed.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal((await operation(t,f,done.id)).operation.state,'succeeded');
  assert.deepEqual(await f.checkpoints(),[a.id]);
  assert.deepEqual(await f.questions(done.id),[]);
  const cards=await published(f);
  assert.deepEqual(cards.map(m=>[m.statement,m.admission.attribution,m.admission.layer]),
    [[neutral.statement,'observed','observation']]);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memories'))!.n,1);
  assert.ok(cards[0].reviewReceipt?.resultHash);
  if(unsafe){
    assert.equal(f.calls.length-before,1,'an unsupported legacy claim requires current assessment');
    assert.notEqual(cards[0].runId,saved.result.runId);
    assert.notEqual(cards[0].reviewReceipt?.resultHash,saved.reviewReceipt.resultHash);
  }else{
    assert.equal(f.calls.length-before,0,'unchanged neutral proof can be revalidated locally');
    assert.equal(cards[0].runId,saved.result.runId);
    assert.deepEqual(cards[0].reviewReceipt,saved.reviewReceipt);
  }
});

const first='The K7 indicator flashed twice.';
const passage=(id:string,quote:string,offset:number,statement:string)=>({
  ...observation(id,quote,statement),evidence:[{id,quote,offset}],
});

async function priorLog(t:TestContext,f:AutonomyFixture,second:string){
  const a=await f.add('log',first+' '+second,'authored');
  const original=passage(a.id,first,0,first);
  f.respond(()=>({json:{memories:[original]}}));
  // A strict prefix gives the prior publication its own genuine checkpoint.
  const job=await f.run((await f.create([{id:a.id,text:first}])).id);
  assert.equal(job.status,'completed',job.errorCode);
  assert.equal((await operation(t,f,job.id)).operation.state,'succeeded');
  const prior=await f.node.memories.get(job.memoryIds[0]);
  assert.ok(prior.reviewReceipt?.resultHash);
  assert.deepEqual(prior.evidence.map(e=>[e.quote,e.offset]),[[first,0]]);
  const correct=async()=>{
    const response=await f.api('POST','/api/memories/'+prior.id+'/correct',{version:prior.version,
      title:'Morning run',statement:'The morning indicator flashed once. The log was wrong.'});
    assert.equal(response.statusCode,200,response.body);
    const kept=await f.node.memories.get(response.json().id);
    assert.equal(kept.correction?.memoryId,prior.id);
    assert.equal((await f.node.memories.get(prior.id)).supersededBy,kept.id);
    return kept;
  };
  return {a,prior,original,correct,checkpoints:()=>checkpointKeys(f,a.id),oldKey:job.authorizedChunks[0].key};
}

async function priorObservation(t:TestContext,f:AutonomyFixture,second:string){
  const {a,prior,original,correct,checkpoints,oldKey}=await priorLog(t,f,second);
  const selected=await f.create([a]);
  assert.deepEqual(selected.batches.map(b=>b.evidenceRanges),[[range(a)]]);
  const newKey=selected.authorizedChunks[0].key;
  assert.notEqual(oldKey,newKey);
  assert.deepEqual(await checkpoints(),[oldKey]);
  const verify=async(done:MemoryJobDetail,kept:Memory,expected:ReturnType<typeof passage>)=>{
    assert.equal(done.status,'completed',done.errorCode);
    assert.equal((await operation(t,f,done.id)).operation.state,'succeeded');
    assert.deepEqual(await checkpoints(),[oldKey,newKey].sort());
    assert.deepEqual(await f.node.memories.get(kept.id),kept);
    const history=await f.node.memories.get(prior.id);
    assert.equal(history.supersededBy,kept.id);
    assert.deepEqual(history.reviewReceipt,prior.reviewReceipt);
    const cards=await published(f);
    assert.deepEqual(cards.map(m=>m.statement).sort(),[kept.statement,expected.statement].sort());
    const independent=cards.find(m=>m.id!==kept.id)!;
    assert.deepEqual(independent.evidence.map(({id,quote,offset})=>({id,quote,offset})),expected.evidence);
    assert.deepEqual(done.memoryIds,[independent.id]);
    assert.deepEqual(done.batches[0].coverage?.map(m=>[m.state,m.memoryIds]),[['checked',[independent.id]]]);
    assert.ok(independent.reviewReceipt?.resultHash);
    assert.deepEqual(done.batches[0].reviewReceipt,independent.reviewReceipt);
    assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memories'))!.n,3);
    return independent;
  };
  return {a,selected,original,correct,verify,checkpoints,oldKey};
}

test('E6 a correction after durable extraction cannot poison ordinary publication retry',async t=>{
  const f=await autonomyFixture(t),second='The afternoon run used a spare indicator.';
  const old=await priorObservation(t,f,second);
  const independent=passage(old.a.id,second,first.length+1,second);
  f.respond(()=>({json:{memories:[old.original,independent]}}));
  // The ordinary job has a durable, reviewed two-candidate extraction. The
  // owner's only intervening action is to correct the first candidate's proof.
  const failed=await failCheckpoint(f,old.selected.id),saved=await extraction(f,failed.batches[0].id);
  assert.deepEqual(JSON.parse(saved.result.answer).memories.map((m:Memory)=>m.statement),
    [old.original.statement,independent.statement]);
  assert.equal(f.calls.length,2);
  const kept=await old.correct();
  assert.deepEqual(await published(f),[kept]);
  assert.deepEqual(await old.checkpoints(),[old.oldKey]);
  await f.restart();
  const done=await ordinaryRetry(f,failed.id);
  const card=await old.verify(done,kept,independent);
  assert.equal(f.calls.length,2,'recheck the saved raw draft without regenerating it');
  assert.equal(card.runId,saved.result.runId);
  assert.notEqual(card.reviewReceipt?.resultHash,saved.reviewReceipt.resultHash);
});

for(const offset of [null,undefined])test('C3 correction retry resolves a disjoint unique quote with '+(offset===null?'null':'omitted')+' offset',async t=>{
  const f=await autonomyFixture(t),second='The afternoon run used a spare indicator.';
  const old=await priorObservation(t,f,second),id=old.a.id;
  const independent=passage(id,second,first.length+1,second);
  f.respond(()=>({json:{memories:[old.original,{...independent,evidence:[{id,quote:second,offset}]}]}}));
  const failed=await failCheckpoint(f,old.selected.id),saved=await extraction(f,failed.batches[0].id);
  const draft=JSON.parse(saved.result.answer);
  assert.equal(draft.coverage,undefined);
  assert.equal(draft.memories[1].evidence[0].offset,offset);
  const kept=await old.correct();
  await f.restart();
  const card=await old.verify(await ordinaryRetry(f,failed.id),kept,independent);
  assert.equal(f.calls.length,2);assert.equal(card.runId,saved.result.runId);
  assert.notEqual(card.reviewReceipt?.resultHash,saved.reviewReceipt.resultHash);
});

for(const indexed of [false,true])test('C4 correction retry accounts for disjoint targets sharing one ID '+(indexed?'with':'without')+' indexes',async t=>{
  const f=await autonomyFixture(t),second='Afternoon repeat. '+first;
  const old=await priorLog(t,f,second),{a}=old;
  // Include the separator so the first target differs from the prior checkpoint.
  const start=first.length+1,ranges=[{id:a.id,offset:0,length:start},{id:a.id,offset:start,length:second.length}];
  const selected=await withFixtureOwnerModelWork(f.node,()=>f.node.memoryPipeline.create({
    evidenceIds:[a.id],evidenceRanges:ranges,recipes:[SINGLE_PASS_PERSONAL_RECIPE],contextTime:at,timeZone:'UTC',
  }));
  assert.deepEqual(selected.batches.map(b=>b.evidenceRanges),[ranges]);
  const repeated=passage(a.id,first,a.text.lastIndexOf(first),'Two flashes were recorded in the afternoon.');
  const coverage=ranges.map((_,i)=>({key:memoryTargetAnchor(i),state:'checked',...(indexed?{candidateIndexes:[i]}:{})}));
  f.respond(()=>({json:{memories:[old.original,repeated],coverage}}));
  const failed=await failCheckpoint(f,selected.id),saved=await extraction(f,failed.batches[0].id);
  const draft=JSON.parse(saved.result.answer);
  assert.deepEqual(draft.coverage,coverage.map((row,i)=>({...row,key:selected.batches[0].coverage![i].key})));
  assert.deepEqual(draft.memories.map((m:Memory)=>m.evidence),[old.original.evidence,repeated.evidence]);
  const kept=await old.correct();
  assert.deepEqual(await old.checkpoints(),[old.oldKey]);
  await f.restart();
  const done=await ordinaryRetry(f,failed.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(f.calls.length,2);assert.equal(done.memoryIds.length,1);
  const card=await f.node.memories.get(done.memoryIds[0]);
  assert.deepEqual(done.batches[0].coverage?.map(m=>[m.offset,m.state,m.memoryIds]),
    [[0,'no_candidates',[]],[start,'checked',[card.id]]]);
  assert.deepEqual(card.evidence.map(({id,quote,offset})=>({id,quote,offset})),repeated.evidence);
  assert.equal(card.statement,repeated.statement);assert.equal(card.runId,saved.result.runId);
  assert.deepEqual((await published(f)).map(m=>m.id).sort(),[kept.id,card.id].sort());
  assert.deepEqual(await old.checkpoints(),[old.oldKey,...selected.authorizedChunks.map(c=>c.key)].sort());
});

test('E7 explicit disjoint offsets preserve repeated wording while the corrected occurrence stays suppressed',async t=>{
  const f=await autonomyFixture(t),second='Afternoon repeat. '+first;
  const old=await priorObservation(t,f,second),kept=await old.correct();
  const repeated=passage(old.a.id,first,old.a.text.lastIndexOf(first),'Two flashes were recorded in the afternoon.');
  const overlap=passage(old.a.id,'flashed twice.',first.indexOf('flashed'),'The morning log reported two flashes.');
  assert.ok(repeated.evidence[0].offset>=first.length);
  f.respond(()=>({json:{memories:[old.original,overlap,repeated],
    coverage:[{key:'T01',state:'checked',candidateIndexes:[0,1,2]}]}}));
  const done=await f.run(old.selected.id);
  await old.verify(done,kept,repeated);
  assert.equal(f.calls.length,2);
});

for(const drift of [0,1])test('memory repair rechecks corrected proof and preserves disjoint support after restart / drift '+drift,async t=>{
  const f=await autonomyFixture(t),quote='The afternoon run used a spare indicator.';
  const old=await priorObservation(t,f,'🔬 '+quote),{id,text}=old.a,offset=text.indexOf(quote);
  const expected=passage(id,quote,offset,quote);
  f.respond(()=>({json:{memories:[old.original,passage(id,quote,offset-drift,quote)],
    coverage:[{key:'T01',state:'checked',candidateIndexes:[0,1]}]}}));
  const failed=await failCheckpoint(f,old.selected.id),saved=await extraction(f,failed.batches[0].id);
  assert.deepEqual(JSON.parse(saved.result.answer).memories[1].evidence,expected.evidence);
  const kept=await old.correct();
  await f.restart();
  const card=await old.verify(await ordinaryRetry(f,failed.id),kept,expected);
  assert.equal(f.calls.length,2,'the initial extraction and the fresh selection each took one call');
  assert.equal(card.runId,saved.result.runId);
  assert.notEqual(card.reviewReceipt?.resultHash,saved.reviewReceipt.resultHash);
});

for(const variant of ['bound','missing key','wrong offset','contradiction','ambiguous','missing state','missing question'] as const){
  test('memory repair binds a permission question to exact proof, never to row order / '+variant,async t=>{
    const f=await autonomyFixture(t),head='First trial. ',tail='🔬 '+quote+(variant==='ambiguous'?' '+quote:'');
    const a=await f.add('trial',head+tail),offset=a.text.indexOf(quote);
    const ranges=[{id:a.id,offset:0,length:head.length},{id:a.id,offset:head.length,length:tail.length}];
    const selected=await withFixtureOwnerModelWork(f.node,()=>f.node.memoryPipeline.create({
      evidenceIds:[a.id],evidenceRanges:ranges,recipes:[SINGLE_PASS_PERSONAL_RECIPE],contextTime:at,timeZone:'UTC',
    }));
    assert.deepEqual(selected.batches.map(b=>b.evidenceRanges),[ranges]);
    const before=await permissions(f),ask='May I share this passage with the trial team?';
    const proposal={...question(a.id,quote,ask).question,purpose:'permission',reason:'Sharing requires explicit approval.',
      evidence:[{id:a.id,quote,offset:variant==='ambiguous'?undefined:variant==='wrong offset'?offset-1:offset}]};
    const row={key:variant==='missing key'?undefined:variant==='contradiction'?'T01':'T02',
      state:variant==='missing state'?undefined:'needs_owner_input',question:variant==='missing question'?undefined:proposal};
    f.respond(()=>({json:{memories:[],coverage:[row]}}));
    const job=await f.run(selected.id),questions=await f.questions(job.id);
    await assertNoOwnerEffects(f,before);
    assert.deepEqual(await published(f),[]);
    if(['bound','missing key','wrong offset'].includes(variant)){
      assert.deepEqual([job.status,questions.length,questions[0]?.prompt,f.calls.length],['waiting_for_input',1,ask,1]);
      const [one,two]=job.batches[0].coverage!;
      assert.deepEqual([one.state,two.state,two.questionId],['no_candidates','needs_owner_input',questions[0].id]);
      assert.deepEqual(two.question,{...proposal,evidence:[{id:a.id,quote,offset}]});
    }else{
      assert.equal(job.status,'failed');
      assert.deepEqual(questions,[]);
      assert.deepEqual(await f.checkpoints(),[]);
    }
  });
}

for(const selected of ['first','second','conflicting'])test('repair review 2 / correction on the first of two near-identical passages / '+selected,async t=>{
  const f=await autonomyFixture(t),second=first.replace('K7 ','K7  ');
  const old=await priorObservation(t,f,second),kept=await old.correct();
  const independent=passage(old.a.id,second,first.length+1,'Two flashes were recorded in the second entry.');
  const candidate=selected==='first'?old.original:selected==='second'?independent:
    passage(old.a.id,second,0,'Two flashes were recorded in the first entry.');
  f.respond(()=>({json:{memories:[candidate]}}));
  const done=await f.run(old.selected.id);
  if(selected==='second'){
    await old.verify(done,kept,independent);
    return;
  }
  assert.deepEqual(await published(f),[kept],'a conflicting offset must never turn corrected evidence into a disjoint claim');
  assert.deepEqual(done.memoryIds,[]);
  if(selected==='first')assert.equal(done.status,'completed');
  else{
    assert.equal(done.status,'failed');
    assert.deepEqual(await old.checkpoints(),[old.oldKey]);
  }
});

for(const defects of [32,33,97])test('repair review 10 / complete correction of '+defects+' incorrect target links',async t=>{
  const f=await autonomyFixture(t);
  const labels=Array.from({length:defects+1},(_,i)=>'Sample '+String(i).padStart(3,'0')+'.');
  const a=await f.add('samples',labels.join(' '),'authored');
  const ranges=labels.map(label=>({id:a.id,offset:a.text.indexOf(label),length:label.length}));
  const selected=await withFixtureOwnerModelWork(f.node,()=>f.node.memoryPipeline.create({
    evidenceIds:[a.id],evidenceRanges:ranges,recipes:[SINGLE_PASS_PERSONAL_RECIPE],contextTime:at,timeZone:'UTC',
  }));
  assert.deepEqual(selected.batches.map(b=>b.evidenceRanges),[ranges]);
  const candidate=passage(a.id,labels[0],0,labels[0]);
  f.respond(turn=>{
    assert.equal(turn.members.length,ranges.length);
    const coverage=ranges.map((_,i)=>i===0||f.calls.length===1?checked(memoryTargetAnchor(i)):
      {key:memoryTargetAnchor(i),state:'no_candidates',candidateIndexes:[]});
    return {json:{memories:[candidate],coverage}};
  });
  const done=await f.run(selected.id),batch=done.batches[0],details=batch.validationFailures?.[0].details;
  assert.equal(details?.coverageLinks?.length,32);
  assert.equal(details?.omittedCoverageLinks??0,defects-32);
  assert.deepEqual([done.status,f.calls.length],['completed',2]);
  assert.deepEqual((await published(f)).map(card=>card.statement),[candidate.statement]);
  assert.deepEqual(batch.coverage?.map(row=>[row.state,row.memoryIds]),ranges.map((_,i)=>i?['no_candidates',[]]:['checked',done.memoryIds]));
  assert.equal((await checkpointKeys(f,a.id)).length,ranges.length);
});

for(const [form,proof,singleRange] of [
  ['patch','corrected',false],['patch','moved',false],
  ['full','independent',false],['full','moved',false],
  ['full','independent',true],['full','moved',true],
] as const){
  test('repair boundary 2 / corrected occurrence in a shared anchor / '+form+' / '+proof+(singleRange?' / single-segment range':''),async t=>{
    const f=await autonomyFixture(t),second=first.replace('K7 ','K7  ');
    const old=await priorObservation(t,f,second),kept=await old.correct();
    const statement='The log reports two flashes.',independent=passage(old.a.id,second,first.length+1,statement);
    // The old proof is uniquely locatable even though its redundant length is wrong.
    const initial=proof==='independent'?second:first,repaired=proof==='corrected'?first:second;
    let attempts=0;
    f.respond(turn=>{
      const match=turn.seeds.find(s=>s.id===old.a.id)?.anchoredText?.match(/^\[(S\d+)\] (.+)$/u);
      assert.ok(match);
      assert.equal(match[2],first+' '+second);
      const anchor=match[1],value={anchor,quote:repaired};
      const answer=(span:object)=>({memories:[{...independent,evidence:[span]}]});
      const initialAnchor=singleRange?anchor+'-'+anchor:anchor;
      if(++attempts===1)return {json:answer({anchor:initialAnchor,quote:initial,length:initial===first?second.length:first.length})};
      return {json:form==='patch'?{patches:[{path:'memories[0].evidence[0]',value}]}:answer(value)};
    });
    const done=await f.run(old.selected.id);
    assert.partialDeepStrictEqual(done.batches[0].validationFailures?.[0],{origin:'parser',details:{problem:'invalid_anchor'}});
    if(proof==='independent'){
      assert.equal(attempts,2);
      await old.verify(done,kept,independent);
      return;
    }
    assert.deepEqual(await published(f),[kept]);
    assert.deepEqual(done.memoryIds,[]);
    if(proof==='moved'){
      assert.equal(done.status,'failed');
      assert.deepEqual(await old.checkpoints(),[old.oldKey]);
    }else assert.deepEqual([done.status,attempts],['completed',2]);
  });
}
