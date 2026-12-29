import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {sha256} from '../src/evidence-store.js';
import {materialId} from '../src/materials.js';
import type {MemoryJobDetail} from '../src/memory-pipeline.js';
import {memoryTargetAnchor} from '../src/memory-work-contract.js';
import {at,autonomyFixture,type Turn} from './fixtures/memory-autonomy.js';
import {published} from './fixtures/memory-attribution-review.js';
import {commands,historical} from './fixtures/memory-historical-wait.js';
import {
  assessment,assertChallenge,assertNoOwnerEffects,checked,deferred,empty,excludeInFlight,neutral,offer,permissions,promise,type Offer,
} from './fixtures/memory-semantic.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

const gaps=(job:MemoryJobDetail)=>job.batches.flatMap(b=>b.coverage??[]).filter(m=>m.state==='needs_owner_input');
const facts=['The launch left at sunrise.','The ebb lasted two hours.','The crew returned at noon.','The fuel gauge was replaced.'];
type LastLink='ordinary'|'mixed'|'decision'|'permission'|'external_action'|'declaration';
function linkedOffer(id:string,i:number,kind:LastLink):Offer{
  const q=offer(id,i===1?'fallback':'past',i===1?'attribution':undefined);
  if(i===0)return q;
  if(i===1){
    q.question.prompt='交接班前，谈到先前答应打捞浮标的那句话，是瞭望员说的，还是掌舵的人说的？';
    q.question.choices=[{id:'fore',label:'当时在船头观察水深的人',answer:'之前作出承诺的应该是在船头值班的那位。'},
      {id:'aft',label:'交接班后操作方向舵的人',answer:'回忆这件事的是刚接手方向舵的船员。'}];
    q.reason='两次交接都使用了同一个麦克风。日志只写了设备编号和登记时间，记录里的停顿又恰好和换班广播重叠，无法据此判断究竟是哪个人在描述之前的承诺。';
    return q;
  }
  q.question.prompt='As the tide turned, who recalled volunteering for the recovery earlier in the voyage?';
  q.question.choices=[{id:'relief',label:'Crew member taking over the helm at the bell',answer:'It was the person who relieved the pilot.'}];
  q.question.reason='The last deck entry quotes a volunteer without giving a name. A change of station separates that entry from the roll call, so the list of crew on duty cannot resolve the overlap.';
  if(kind==='mixed')q.question.reason+=' Please also decide which crew should take the next recovery shift.';
  if(kind==='declaration'){
    q.question.purpose='decision';
    q.question.choices=[{id:'mine',declaration:'my_words'}];
  }else if(kind!=='ordinary'&&kind!=='mixed')q.question.purpose=kind;
  return q;
}

// Four generated clips of one material. Two fit per parent. One is already
// checked and must remain outside the three-target assessment.
async function sharedWait(t:TestContext,kind:LastLink='ordinary'){
  const f=await autonomyFixture(t),{node,sourceId}=f,p=node.memoryPipeline;
  const parts=facts.map((fact,i)=>('Voice '+i+': '+promise+' '+fact).padEnd(116,'.'));
  const receipt=await f.api('PUT','/api/sources/'+sourceId+'/items',{
    externalId:'watch',revision:'1',kind:'message',layer:'original',observedAt:at,text:parts.join('\n'),
    document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'},
  });
  assert.equal(receipt.statusCode,200,receipt.body);
  const raw=receipt.json().id;
  const blocks=parts.map((text,i)=>({id:'clip-'+i,kind:'text' as const,format:'plain' as const,text,memberIds:[raw]}));
  const material=await node.materials.publish({
    id:materialId(sourceId,'watch'),kind:'mote.note',title:'Watch recording',schemaVersion:1,
    origin:{sourceId,externalId:'watch',deviceId:'generated'},members:[{id:raw,kind:'capture',ref:'capture:'+raw}],blocks,
    artifacts:[{key:'source-body',state:'ready',blockIds:blocks.map(b=>b.id)}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
  });
  await node.materialMemoryWork.observe(material.id,['source-body'],{inputKey:raw,change:'source'});
  assert.equal(await node.sourcePipelines.drainMemory({
    create:input=>p.create({...input,batchCharacters:256}),state:id=>p.state(id),cancel:(id,options)=>p.cancel(id,options),run:async()=>{},
  },true),1);
  const selected=await p.get((await p.list())[0].id);
  assert.equal(selected.automaticGrants?.length,1);
  assert.ok(await node.materialMemoryWork.authorized(selected));
  assert.deepEqual(selected.batches.map(b=>b.coverage?.length),[2,2]);
  // T03 always follows another question in its own parent, independently of
  // which parent the scheduler dispatches first.
  const members=selected.batches.flatMap(b=>b.coverage!),sibling=members[1];
  const targets=members.filter(m=>m.id!==sibling.id);
  assert.equal(targets.length,3);
  const records=await node.memories.readCurrentEvidence(members.map(m=>m.id));
  const fact=(id:string)=>{
    const line=facts.find(text=>records.find(r=>r.id===id)?.ocrText.includes(text));
    assert.ok(line);return neutral(id,line);
  };
  const offers=targets.map((m,i)=>linkedOffer(m.id,i,kind));
  const byId=new Map(targets.map((m,i)=>[m.id,offers[i]]));
  // The current provider splits differently worded questions. Reproduce only
  // historical ID sharing at creation. The first presentation and all phase
  // receipts, coverage, authority and publication go through real services.
  const handler=p['ownerQuestions']!;
  const create=handler.create.bind(handler);
  let shared:string|undefined;
  const hook=t.mock.method(handler,'create',async (input:Parameters<typeof create>[0])=>{
    assert.equal(input.job.id,selected.id);
    assert.equal(input.member.materialRef,material.ref);
    return shared??=await create(input);
  });
  const {job,questions}=await historical(t,f,selected,{
    question:m=>byId.get(m.id)?.question,memberReason:m=>byId.get(m.id)?.reason,
    memories:group=>group.filter(m=>m.id===sibling.id).map(m=>fact(m.id)),
  }).finally(()=>hook.mock.restore());
  assert.equal(f.calls.length,0);
  assert.equal(questions.length,1);
  const [pending]=questions;
  assert.ok(offers.slice(0,2).some(q=>q.question.prompt===pending.prompt));
  assert.deepEqual(gaps(job).map(m=>[m.id,m.questionId,m.question?.prompt,m.reason]),
    targets.map((m,i)=>[m.id,pending.id,offers[i].question.prompt,offers[i].reason]));
  assert.deepEqual(await f.checkpoints(),[sibling.id]);
  const original=await published(f);
  assert.deepEqual(original.map(c=>c.statement),[fact(sibling.id).statement]);
  const authority=await node.modelAuthorization.stepAuthority(job.batches[0].id);
  assert.ok(authority);
  assert.equal(await node.modelAuthorization.stepAuthority(job.batches[1].id),authority);
  const before=await permissions(f);
  const keys=targets.map((_,i)=>memoryTargetAnchor(i));
  const good={
    memories:targets.map(m=>fact(m.id)),coverage:keys.map((key,i)=>checked(key,[i])),
    attributionAssessments:[assessment('presented'),...keys.map(key=>assessment(key))],
  };
  const command=commands(f,job.id,pending);
  const settle=async()=>{
    await f.node.memoryPipeline.run(job.id);f.check();
    return f.node.memoryPipeline.get(job.id);
  };
  function inspect(turn:Turn){
    assert.deepEqual(turn.members.map(m=>m.id),targets.map(m=>m.id));
    assert.deepEqual(turn.seeds.map(m=>m.id).sort(),targets.map(m=>m.id).sort());
    assertChallenge(turn,offers,pending);
  }
  async function unchanged(current:MemoryJobDetail){
    assert.equal(current.status,'waiting_for_input',current.errorCode);
    assert.deepEqual(await command.read(),pending);
    assert.deepEqual(gaps(current),gaps(job));
    assert.deepEqual(await f.checkpoints(),[sibling.id]);
    assert.deepEqual(await published(f),original);
    assert.deepEqual(current.memoryIds,job.memoryIds);
    for(const parent of job.batches){
      const saved=current.batches.find(b=>b.id===parent.id)!;
      assert.deepEqual(saved.coverage,parent.coverage);
      assert.deepEqual(saved.reviewReceipt,parent.reviewReceipt);
    }
    await assertNoOwnerEffects(f,before);
  }
  return {f,job,targets,offers,sibling,original,before,authority,good,settle,unchanged,inspect,...command};
}

test('semantic replay inspects every paraphrase across parents and atomically completes only the exact common targets',async t=>{
  const old=await sharedWait(t),{f,job,targets,sibling}=old;
  const p=f.node.memoryPipeline;
  // A capacity-limited second parent never offered the checked sibling as
  // context. The first parent alone cannot extend the replay catalog.
  const limited=await p['batch'](job.batches[1].id);
  limited.readRanges=targets.map(({id,offset,length})=>({id,offset,length}));
  await p['saveBatch'](limited);
  f.respond(turn=>{
    if(!turn.results.length){
      assert.ok(!turn.wire.includes(sibling.id));
      return {tool:'context_evidence',args:{id:sibling.id,offset:sibling.offset,length:sibling.length}};
    }
    assert.ok(!turn.results[0].includes(old.original[0].evidence[0].quote!));
    return {json:{...old.good,attributionAssessments:[...old.good.attributionAssessments].reverse()}};
  });
  const response=await old.retry();assert.equal(response.statusCode,202,response.body);
  const done=await old.settle();
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(f.calls.length,2);
  old.inspect(f.calls[0]);
  assert.deepEqual(done.authorizedChunks,job.authorizedChunks);
  assert.deepEqual(done.automaticGrants,job.automaticGrants);
  assert.deepEqual(done.materialInputs,job.materialInputs);
  const children=done.batches.filter(b=>!job.batches.some(prior=>prior.id===b.id));
  assert.equal(children.length,1);
  const [child]=children;
  assert.equal(await f.node.modelAuthorization.stepAuthority(child.id),old.authority);
  assert.deepEqual(child.evidenceRanges,limited.readRanges);
  assert.deepEqual(child.coverage?.map(m=>m.state),['checked','checked','checked']);
  const cards=await published(f);
  assert.equal(cards.length,4);
  for(const parent of job.batches){
    const saved=done.batches.find(b=>b.id===parent.id)!;
    assert.deepEqual(saved.reviewReceipt,parent.reviewReceipt);
    for(const row of parent.coverage!){
      const updated=saved.coverage!.find(m=>m.id===row.id)!;
      if(row.id===sibling.id){assert.deepEqual(updated,row);continue;}
      assert.equal(updated.state,'checked');
      assert.equal(updated.questionId,undefined);
      assert.equal(updated.question,undefined);
      assert.deepEqual(updated.continuationBatchIds,[child.id]);
      const card=cards.find(c=>c.evidenceIds.includes(row.id))!;
      assert.deepEqual(updated.memoryIds,[card.id]);
      assert.deepEqual(card.evidence.map(e=>[e.id,e.quote]),[[row.id,old.good.memories.find(m=>m.evidence[0].id===row.id)!.evidence[0].quote]]);
    }
  }
  assert.deepEqual(await f.checkpoints(),[...targets.map(m=>m.id),sibling.id].sort());
  assert.equal((await old.read()).state,'superseded');
  assert.deepEqual(await f.node.memories.get(old.original[0].id),old.original[0]);
  await assertNoOwnerEffects(f,old.before);
});

for(const complete of [true,false]){
  test('semantic empty replay with '+(complete?'every target assessed':'one silent target'),async t=>{
    const old=await sharedWait(t),{f,targets}=old;
    const coverage=targets.map((_,i)=>empty(memoryTargetAnchor(i)));
    if(!complete)coverage.splice(1,1);
    f.respond(()=>({json:{memories:[],coverage,attributionAssessments:old.good.attributionAssessments}}));
    const response=await old.retry();assert.equal(response.statusCode,202,response.body);
    const current=await old.settle();
    if(complete){
      assert.equal(current.status,'completed',current.errorCode);
      assert.equal((await old.read()).state,'superseded');
      for(const target of targets){
        const rows=current.batches.flatMap(b=>b.coverage??[]).filter(m=>m.id===target.id);
        assert.deepEqual(rows.map(m=>[m.state,m.questionId]),[['no_candidates',undefined],['no_candidates',undefined]]);
      }
      assert.deepEqual(await f.checkpoints(),[old.sibling.id,...targets.map(m=>m.id)].sort());
      assert.deepEqual(await published(f),old.original);
      await assertNoOwnerEffects(f,old.before);
    }else await old.unchanged(current);
    old.inspect(f.calls[0]);
  });
}

for(const defect of ['missing presentation','missing last assessment','missing last coverage','duplicate presentation',
  'unclear presentation','mixed last link','last link requires a decision','unread last link'] as const){
  test('semantic replay holds the entire group on '+defect,async t=>{
    const old=await sharedWait(t,defect==='last link requires a decision'?'mixed':'ordinary');
    const {f,good}=old;
    const assessments=good.attributionAssessments.slice();
    const coverage=good.coverage.slice();
    if(defect==='missing presentation')assessments.shift();
    if(defect==='missing last assessment')assessments.pop();
    if(defect==='duplicate presentation')assessments.push(assessment('presented'));
    if(defect==='unclear presentation')assessments[0]=assessment('presented','unclear');
    if(defect==='mixed last link')assessments[3]=assessment('T03','mixed');
    if(defect==='last link requires a decision')assessments[3]=assessment('T03','owner_decision');
    if(defect==='missing last coverage'||defect==='unread last link')coverage.pop();
    f.respond(()=>({json:{...good,attributionAssessments:assessments,coverage:defect==='unread last link'?
      [...coverage,{key:'T03',state:'incomplete',candidateIndexes:[2],reason:'Part of this clip is missing.'}]:coverage}}));
    const response=await old.retry();assert.equal(response.statusCode,202,response.body);
    await old.unchanged(await old.settle());
    assert.ok(f.calls.length>0&&f.calls.length<=4);
    old.inspect(f.calls[0]);
  });
}

for(const kind of ['decision','permission','external_action','declaration'] as const){
  test('semantic replay refuses a secondary explicit '+kind+' before contacting the agent',async t=>{
    const old=await sharedWait(t,kind);
    assert.equal(old.offers[0].question.purpose,undefined);
    assert.ok(old.offers[2].question.purpose);
    const response=await old.retry();assert.equal(response.statusCode,409,response.body);
    const current=await old.f.node.memoryPipeline.get(old.job.id);
    assert.equal(current.batches.length,2);
    assert.equal(old.f.calls.length,0);
    await old.unchanged(current);
  });
}

test('semantic replay cannot union mutually incomplete read scopes or accept an expanded retry request',async t=>{
  const old=await sharedWait(t),{f,job,path,command}=old;
  const p=f.node.memoryPipeline;
  for(const extra of [{modelProfileId:'replacement'},{evidenceIds:[old.sibling.id]},{attributionAssessments:old.good.attributionAssessments}]){
    const response=await f.api('POST',path,{...command,...extra});
    assert.equal(response.statusCode,400,response.body);
  }
  const stale=await f.api('POST',path,{...command,expectedRevision:command.expectedRevision+1});
  assert.equal(stale.statusCode,409,stale.body);
  for(const parent of job.batches){
    const stored=await p['batch'](parent.id);
    stored.readRanges=parent.evidenceRanges;
    await p['saveBatch'](stored);
  }
  const response=await old.retry();assert.equal(response.statusCode,409,response.body);
  assert.equal(f.calls.length,0);
  const current=await p.get(job.id);
  assert.equal(current.batches.length,2);
  await old.unchanged(current);
});

test('semantic replay rolls back all links on checkpoint failure and reuses the validated current assessment once',async t=>{
  const old=await sharedWait(t),{f,job}=old;
  f.respond(()=>({json:old.good}));
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  let failed;
  try{
    const response=await old.retry();assert.equal(response.statusCode,202,response.body);
    const current=await old.settle();
    await old.unchanged(current);
    failed=current.batches.find(b=>b.errorCode==='memory_publication_failed');
    assert.ok(failed);
    assert.equal(f.calls.length,1);
  }finally{await restore();}
  const step=await f.node.store.db.get<{id:string,input:{inputHash:string}}>(`
    SELECT id,input FROM jobs WHERE active AND state='succeeded' AND input->>'batchId'=$1
      AND input->>'phase'='extract' AND kind LIKE 'memory.phase.%'`,[failed.id]);
  assert.ok(step);
  const saved=await f.node.memoryPipeline['phaseOutputs'].read<{
    result:{answer:string},reviewReceipt:{resultHash:string},
  }>(step.id,step.input.inputHash);
  assert.ok(saved);
  assert.equal(saved.reviewReceipt.resultHash,sha256(saved.result.answer));
  assert.deepEqual(JSON.parse(saved.result.answer).attributionAssessments,old.good.attributionAssessments);
  await f.restart();
  await old.unchanged(await f.node.memoryPipeline.get(job.id));
  assert.equal((await old.retry()).statusCode,202);
  assert.deepEqual(await old.read(),old.pending);
  const fresh={...old.command,requestId:randomUUID()};
  const retry=await f.api('POST',old.path,fresh);
  assert.equal(retry.statusCode,202,retry.body);
  const done=await old.settle();
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(done.batches.length,3);
  const child=done.batches.find(b=>b.id===failed.id)!;
  assert.equal(child.attempts,failed.attempts);
  assert.equal(child.reviewReceipt?.decision,'not_required');
  assert.deepEqual(child.reviewReceipt,saved.reviewReceipt);
  assert.equal(f.calls.length,1);
  assert.equal((await old.read()).state,'superseded');
  assert.deepEqual(await f.checkpoints(),[old.sibling.id,...old.targets.map(m=>m.id)].sort());
  assert.equal((await published(f)).length,4);
  for(const command of [old.command,fresh]){
    assert.equal((await f.api('POST',old.path,command)).statusCode,202);
    assert.equal((await f.api('POST',old.path,{...command,expectedRevision:2})).statusCode,409);
  }
  assert.equal(f.calls.length,1);
  await assertNoOwnerEffects(f,old.before);
});

for(const change of ['defer','exclude source','edit fallback'] as const){
  test('semantic replay cannot publish a formerly complete group after an in-flight '+change,async t=>{
    const old=await sharedWait(t),{f,job}=old;
    const release=deferred();
    f.respond(async()=>{await release.promise;return {json:old.good};});
    let expected=old.pending,settle=old.settle;
    try{
      const response=await old.retry();assert.equal(response.statusCode,202,response.body);
      await t.waitFor(()=>assert.equal(f.calls.length,1),{timeout:10_000});
      old.inspect(f.calls[0]);
      assert.deepEqual(await old.read(),old.pending);
      if(change==='defer'){
        await old.close('defer');
        expected=await old.read();
        assert.equal(expected.state,'deferred');
        assert.equal(expected.revision,old.pending.revision+1);
      }else if(change==='exclude source'){
        settle=await excludeInFlight(f,job.id,old.before.model.revision);
      }else{
        // Simulate drift in just one effective explanation. The presented
        // revision, membership, question IDs and original texts do not move.
        const p=f.node.memoryPipeline,source=await p['batch'](job.batches[1].id);
        const row=source.coverage!.find(m=>m.id===old.targets[1].id)!;
        assert.equal(row.question?.reason,undefined);
        row.reason+=' May I send this clip to the sailing club?';
        await p['saveBatch'](source);
      }
    }finally{release.resolve();}
    async function assertUnpublished(){
      const current=await settle();
      assert.notEqual(current.status,'completed');
      assert.deepEqual(await old.read(),expected);
      assert.deepEqual(await f.checkpoints(),[old.sibling.id]);
      assert.deepEqual(await published(f),old.original);
      assert.deepEqual(gaps(current).map(m=>[m.id,m.questionId]),gaps(job).map(m=>[m.id,m.questionId]));
    }
    try{
      await assertUnpublished();
      if(change==='exclude source'){
        assert.deepEqual((await f.node.modelAuthorization.view()).excludedSourceIds,[f.sourceId]);
        const next=await f.api('POST',old.path,{...old.command,requestId:randomUUID()});
        if(next.statusCode===202)await assertUnpublished();
        else assert.equal(next.statusCode,409,next.body);
        assert.equal(f.calls.length,1,'retry cannot mint a replacement authority');
        assert.deepEqual(await f.checkpoints(),[old.sibling.id]);
      }
      if(change==='edit fallback')await assertNoOwnerEffects(f,old.before);
    }finally{
      if(change==='exclude source')await f.node.memoryPipeline.cancel(job.id);
    }
  });
}
