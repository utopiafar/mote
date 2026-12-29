import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import type {OperationDetail,OwnerQuestion,QueryResult} from '@mote/shared';
import sharp from 'sharp';
import {materialId} from '../src/materials.js';
import {MemoryPhaseOutputs} from '../src/memory-phase-outputs.js';
import type {MemoryJob,MemoryJobDetail} from '../src/memory-pipeline.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {memoryReviewReceipt,reviewMemory} from '../src/memory-review.js';
import type {EvidenceRange,Memory} from '../src/memory-schema.js';
import {memoryTargetAnchor,readMemoryWorkCoverage} from '../src/memory-work-contract.js';
import {at,autonomyFixture,dialogue,fact,observation,prompt,question,quote,type AutonomyFixture,type Turn} from './fixtures/memory-autonomy.js';
import {uploadMemoryImage} from './fixtures/memory-image-intake.js';
import {assessment,assertChallenge,assertNoOwnerEffects,checked,permissions} from './fixtures/memory-semantic.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

// The historical waits all had publications. A single legacy question could
// cover several ranges of one Material, even across successful parent batches.
const trials=[
  {quote,fact},
  {quote:'I tested the amber lens again after lunch.',fact:'The second trial ended at dusk.'},
  {quote:'I repeated the amber lens test on Friday.',fact:'The Friday trial used a tripod.'},
];
const [second,third]=trials.slice(1).map(trial=>`SPEAKER_00: ${trial.quote} ${trial.fact}`);
const log='The K7 room log shows a calibration check.';
// One entry fits a 256-character batch, two do not.
const separate=(text:string)=>text+' The station recorded the temperature and light level for comparison with the previous calibration run.';
const coordinate=({id,offset,length}:EvidenceRange)=>[id,offset,length].join('/');
const ids=(cards:Memory[])=>cards.map(card=>card.id).sort();
const gaps=(job:MemoryJobDetail)=>job.batches.flatMap(batch=>batch.coverage??[]).filter(m=>m.state==='needs_owner_input');

async function get<T>(f:AutonomyFixture,path:string){
  const response=await f.api('GET',path);
  assert.equal(response.statusCode,200,response.body);
  return response.json<T>();
}
const detail=(f:AutonomyFixture,id:string)=>get<MemoryJobDetail>(f,'/api/memory-jobs/'+id);
const steps=async(f:AutonomyFixture,id:string)=>(await get<OperationDetail>(f,'/api/operations/'+encodeURIComponent('memory:'+id))).steps;
const published=async(f:AutonomyFixture)=>(await get<{items:Memory[]}>(f,'/api/memories?layer=all&status=published&level=detail')).items;

async function assertResults(f:AutonomyFixture,job:MemoryJobDetail,expected:string[]){
  const results=await get<{ids:string[];total:number}>(f,'/api/work-activity/'+encodeURIComponent('memory:'+job.id)+'/memory-results');
  assert.equal(results.total,expected.length);
  assert.deepEqual(results.ids.sort(),[...expected].sort());
  assert.equal(job.memoryCount,expected.length);
  assert.deepEqual([...job.memoryIds].sort(),[...expected].sort());
}

async function intake(f:AutonomyFixture,key:string,blocks:string[]){
  const {node,sourceId}=f;
  const receipt=await f.api('PUT','/api/sources/'+sourceId+'/items',{
    externalId:key,revision:'1',observedAt:at,kind:'message',layer:'original',text:blocks.join('\n'),
    document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'},
  });
  assert.equal(receipt.statusCode,200,receipt.body);
  if(blocks.length===1){
    await node.materialOrganizer.tick();
    await node.sourcePipelines.tick();
    return;
  }
  // Represent a segmented transcript with short blocks under one real receipt.
  const original=receipt.json().id;
  const material=await node.materials.publish({
    id:materialId(sourceId,key),kind:'mote.note',schemaVersion:1,title:'Generated trial transcript',
    origin:{sourceId,externalId:key,deviceId:'generated'},members:[{id:original,kind:'capture',ref:'capture:'+original}],
    blocks:blocks.map((text,i)=>({id:'part-'+i,kind:'text' as const,format:'plain' as const,text,memberIds:[original]})),
    artifacts:[{key:'source-body',state:'ready',blockIds:blocks.map((_,i)=>'part-'+i)}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
  });
  await node.materialMemoryWork.observe(material.id,['source-body'],{inputKey:original,change:'source'});
}

type History={blocks?:string[];grants?:number;ask?:string;shared?:boolean;unlinked?:boolean;failSiblings?:boolean;
  intent?:{choices:OwnerQuestion['choices'];reasons:string[];presentedReason?:string;firstPurpose?:'decision'|'permission'|'external_action'}};

async function historical(t:TestContext,{blocks=[dialogue],grants=1,ask=prompt,shared,unlinked,failSiblings,intent}:History={}){
  const f=await autonomyFixture(t),{node}=f,pipeline=node.memoryPipeline;
  await intake(f,'trial',blocks);
  for(let i=1;i<grants;i++)await intake(f,'peer-'+i,[log+' Entry '+i+'.']);

  // Hold dispatch until we know the frozen ranges. The scheduler selects the
  // recipe and claims every grant. Never wrap automatic work in owner authority.
  assert.equal(await node.sourcePipelines.drainMemory({
    create:input=>pipeline.create({...input,batchCharacters:grants===1?256:1024}),
    state:id=>pipeline.state(id),cancel:(id,options)=>pipeline.cancel(id,options),run:async()=>{},
  },true),1);
  const [selected]=(await get<{items:MemoryJob[]}>(f,'/api/memory-jobs')).items;
  const queued=await detail(f,selected.id);
  assert.deepEqual(queued.recipes,[SINGLE_PASS_PERSONAL_RECIPE]);
  assert.equal(queued.automatic,undefined);
  assert.equal(queued.automaticGrant,undefined);
  assert.equal(queued.workPackage?.inputs?.length,grants);
  assert.equal(queued.automaticGrants?.length,grants);
  for(const grant of queued.automaticGrants!)await node.materialMemoryWork.inputs.assertClaimed(grant,queued.id);
  const originals=await node.memories.readCurrentEvidence(queued.evidenceIds);
  const text=(id:string)=>originals.find(record=>record.id===id)!.ocrText;
  const body=({id,offset,length}:EvidenceRange)=>text(id).slice(offset,offset+length);
  const trial=(r:EvidenceRange)=>trials.find(value=>body(r).includes(value.quote));
  const evidence=queued.batches.flatMap(b=>b.evidenceRanges);
  const targets=evidence.filter(trial);
  assert.ok(targets.length);
  const sharedCard=()=>({
    ...observation(targets[0].id,fact,'The indoor K7 trial ended at dusk. ['+targets[1].id+']'),
    evidence:targets.map(r=>({id:r.id,quote:trial(r)!.fact})),
  });
  f.respond(({members})=>{
    if(shared)return {json:{memories:[sharedCard()]}};
    return {json:{memories:members.flatMap(r=>{
      const record=trial(r);
      if(record)return unlinked?[]:[observation(r.id,record.fact),...(body(r).includes(log)?[observation(r.id,log)]:[])];
      const saved=observation(r.id,body(r));
      saved.admission.layer='memory';
      return [saved];
    })}};
  });

  // Recreate only the pre-reassessment exception rows at the durable direct
  // phase boundary. Keep the real adapter's candidates, citations and run, and
  // obtain a fresh host-validated receipt before normal atomic publication.
  const run=MemoryPhaseOutputs.prototype.run;
  const phase=t.mock.method(MemoryPhaseOutputs.prototype,'run',function(this:MemoryPhaseOutputs,options:Parameters<typeof run>[0]){
    if(options.jobId!==queued.id)return run.call(this,options);
    const batch=queued.batches.find(b=>b.id===options.batchId)!;
    const coverage=batch.coverage!.filter(trial).map(member=>{
      const row=question(member.id,trial(member)!.quote,ask);
      row.key=member.key;
      if(intent){
        const index=targets.findIndex(r=>coordinate(r)===coordinate(member));
        row.question.choices=intent.choices;
        row.question.reason=intent.reasons[index];
        // The later untyped link shares the original protected presentation.
        if(index===0&&intent.firstPurpose)row.question.purpose=intent.firstPurpose;
      }else if(ask!==prompt)row.question.reason='This choice requires an explicit owner response.';
      return row;
    });
    if(!coverage.length)return run.call(this,options);
    assert.equal(options.phase,'extract');
    return run.call(this,{...options,execute:async signal=>{
      const output=await options.execute(signal) as {result:QueryResult};
      const draft={...output.result,answer:JSON.stringify({memories:JSON.parse(output.result.answer).memories,coverage})};
      const result=await reviewMemory({
        question:'Generated historical direct extraction',skill:'memory-strategy',responseMode:'memory-extraction',
        evidenceIds:batch.evidenceRanges.map(r=>r.id),evidenceRanges:batch.evidenceRanges,contextTime:queued.contextTime,
        validateOutput:async value=>{
          readMemoryWorkCoverage(value,batch.coverage!,text);
          await node.memories.extract(value,'generated-autonomy',{validateOnly:true,profile:'personal',
            workContract:'range-evaluation@1',evidenceRanges:batch.evidenceRanges});
          return undefined;
        },
      },draft,async()=>assert.fail('Direct extraction cannot require a reviewer'),
      {strategy:null,recipe:batch.strategy,deletions:node.memories.deletions});
      return {result,reviewReceipt:memoryReviewReceipt(result),draftOrigin:'mote'};
    }});
  });
  // A legacy proposal can carry a separate reason from the linked coverage.
  // Only vary its text at creation. Restore the real provider before retry.
  const {ownerQuestions}=node.featureServices,create=ownerQuestions.create.bind(ownerQuestions);
  const presentation=intent?.presentedReason?t.mock.method(ownerQuestions,'create',(...[ref,input]:Parameters<typeof create>)=>
    create(ref,{...input,reason:intent.presentedReason})):undefined;
  // Only completed non-question ranges would checkpoint in the failure case.
  const restore=failSiblings?await rejectPgWrites(node.store,'memory_checkpoints'):undefined;
  try{await pipeline.run(queued.id);}finally{phase.mock.restore();presentation?.mock.restore();await restore?.();}
  f.check();
  const job=await detail(f,queued.id),prior=await published(f);
  const checked=failSiblings?[]:evidence.filter(r=>!trial(r)).map(r=>r.id).sort();
  assert.deepEqual(await f.checkpoints(),checked);
  assert.equal(job.status,'waiting_for_input',job.errorCode);
  assert.equal(job.errorCode,'memory_owner_input_required');
  assert.equal(job.runningBatches,0);
  assert.equal(job.pendingBatches,0);
  const questions=await f.questions(job.id);
  assert.equal(questions.length,1);
  const [pending]=questions;
  assert.equal(pending.state,'open');
  assert.equal(pending.prompt,ask);
  assert.equal(pending.revision,1);
  assert.equal(pending.provider.id,'mote.memory-owner-question');
  assert.equal(pending.operationId,'memory:'+job.id);
  assert.ok(pending.materialId&&pending.materialRef);
  assert.ok(!pending.messages.some(message=>message.role==='user'));
  assert.deepEqual(gaps(job).map(coordinate).sort(),targets.map(coordinate).sort());
  for(const member of gaps(job)){
    assert.equal(member.questionId,pending.id);
    assert.equal(member.question?.prompt,ask);
    assert.equal(member.question?.purpose,coordinate(member)===coordinate(targets[0])?intent?.firstPurpose:undefined);
    assert.equal(member.materialRef,pending.materialRef);
    assert.equal(member.memoryIds.length,unlinked?0:body(member).includes(log)?2:1);
    for(const id of member.memoryIds)assert.ok(prior.some(card=>card.id===id&&card.evidenceIds.includes(member.id)));
  }
  const parents=job.batches.filter(b=>b.coverage?.some(m=>m.questionId===pending.id));
  for(const batch of parents){
    assert.equal(batch.status,'completed');
    assert.equal(batch.strategy?.workContract,'range-evaluation@1');
    assert.equal(batch.strategy?.review,null);
    assert.equal(batch.reviewReceipt?.decision,'not_required');
    assert.ok(batch.memoryIds.length,'every historical parent already published cards');
  }
  const [summary]=(await get<{items:MemoryJob[]}>(f,'/api/memory-jobs')).items;
  assert.equal(summary.id,job.id);
  assert.deepEqual(summary.memoryIds,[]);
  assert.equal(summary.memoryCount,prior.length);
  const linked=new Set(gaps(job).flatMap(member=>member.memoryIds));
  assert.equal(prior.length,checked.length+linked.size);
  assert.ok(prior.length>0&&prior.every(card=>card.version===2&&!card.supersededBy));
  await assertResults(f,job,ids(prior));
  const path='/api/memory-jobs/'+job.id+'/retry?target=attribution';
  const command={questionId:pending.id,expectedRevision:pending.revision,requestId:randomUUID()};
  const post=()=>f.api('POST',path,command);
  const read=()=>get<OwnerQuestion>(f,'/api/owner-questions/'+pending.id);
  const before=f.calls.length;
  const settle=async()=>{
    await f.node.memoryPipeline.run(job.id);
    f.check();
    return detail(f,job.id);
  };
  return {f,job,prior,parents,pending,targets,checked,sharedCard,post,read,settle,before,path,command,body,trial};
}

type Wait=Awaited<ReturnType<typeof historical>>;
const additional=(id:string,span=quote)=>observation(id,span,'An unidentified participant said “'+span+'”');
const singleTrial=[assessment('T01','attribution_only'),assessment('presented','attribution_only')];
const pairedTrials=[assessment('T01','attribution_only'),assessment('T02','attribution_only'),assessment('presented','attribution_only')];

// Context can include a checked peer or even a failed publication. Reading the
// original must not grant it another evaluation, publication or checkpoint.
function readPeer(old:Wait,turn:Turn,peer:EvidenceRange){
  if(!turn.results.length)return {tool:'context_evidence_catalog',args:{offset:0,length:8}};
  assert.ok(turn.results[0].includes(peer.id));
  assert.ok(!turn.results[0].includes(old.body(peer)));
  if(turn.results.length===1)return {tool:'context_evidence',args:peer};
  assert.ok(turn.results[1].includes(old.body(peer)));
}

async function replay(old:Wait,{priorCards=old.prior,additions=old.targets.length}={}){
  const {f,job,targets,parents,pending}=old;
  const originalSteps=await steps(f,job.id);
  const accepted=await old.post();
  assert.equal(accepted.statusCode,202,accepted.body);
  assert.equal(accepted.json().id,job.id);
  const done=await old.settle();
  assert.equal(done.failedBatches,job.failedBatches);
  assert.equal(done.status,job.failedBatches?'failed':'completed',done.errorCode);
  if(job.failedBatches)assert.equal(done.errorCode,'memory_publication_failed');
  const assessed=f.calls.slice(old.before).filter(turn=>!turn.results.length).flatMap(turn=>turn.members);
  assert.deepEqual(assessed.map(coordinate).sort(),targets.map(coordinate).sort(),'each open range exactly once');
  assert.deepEqual(done.automaticGrants,job.automaticGrants);
  assert.deepEqual(done.materialInputs,job.materialInputs);
  assert.deepEqual(done.authorizedChunks,job.authorizedChunks);
  assert.deepEqual(gaps(done),[]);
  assert.deepEqual(await f.checkpoints(),[...old.checked,...targets.map(r=>r.id)].sort());
  const retired=await old.read();
  assert.equal(retired.state,'superseded');
  assert.ok(!retired.messages.some(m=>m.role==='user'));
  assert.equal(retired.continuationId,undefined);
  assert.equal((await f.node.materials.get(pending.materialId!))?.ref,pending.materialRef);

  const cards=await published(f);
  for(const card of priorCards)assert.deepEqual(cards.find(m=>m.id===card.id),card);
  const added=cards.filter(m=>!priorCards.some(p=>p.id===m.id));
  assert.equal(added.length,additions,'only independently supported new observations may publish');
  await assertResults(f,done,[...job.memoryIds,...ids(added)]);
  const now=await steps(f,job.id);
  for(const prior of job.batches){
    const current=done.batches.find(b=>b.id===prior.id)!;
    const step=originalSteps.find(s=>s.id===prior.id)!;
    assert.equal(step.state,prior.status==='completed'?'succeeded':'failed');
    assert.deepEqual(now.find(s=>s.id===prior.id),step);
    if(!parents.includes(prior)){
      assert.deepEqual(current,prior,'preserve sibling attempts, receipts, coverage and cards');
      continue;
    }
    assert.deepEqual(current.reviewReceipt,prior.reviewReceipt);
    for(const member of prior.coverage!){
      const updated=current.coverage!.find(m=>coordinate(m)===coordinate(member))!;
      if(member.state!=='needs_owner_input'){
        assert.deepEqual(updated,member);
        continue;
      }
      assert.equal(updated.state,'checked');
      assert.equal(updated.questionId,undefined);
      assert.equal(updated.question,undefined);
      const spoken=old.trial(member)!.quote;
      const newCards=added.filter(card=>card.evidence.some(span=>span.id===member.id&&span.quote===spoken));
      assert.equal(newCards.length,additions?1:0,'the new observation must cite this exact target');
      for(const card of newCards){
        assert.equal(card.admission.layer,'observation');
        assert.equal(card.admission.attribution,'observed');
        assert.ok(card.statement.includes(spoken));
      }
      assert.deepEqual([...updated.memoryIds].sort(),[...member.memoryIds,...ids(newCards)].sort(),'preserve links exactly once');
    }
  }
  return done;
}

const speaker='谁说自己测试了琥珀色镜片？';
const confidence='身份只影响发言归属的可信度。';
const interview='模拟访谈中，你是哪一方？（甲方或乙方）';
const parties=[{id:'a',label:'甲方',answer:'甲方'},{id:'b',label:'乙方',answer:'乙方'}];
for(const [name,ask,accept,options,protection] of [
  ['role clarification','模拟访谈中，你是哪一方？（测试方或采访方）',true],
  ['speaker',speaker,true],
  ['mixed action','谁说自己测试了琥珀色镜片，顺便帮我发布录音好吗？',false,undefined,'external_action'],
  ['permission suffix',speaker+'（请同时授权公开录音）',false,undefined,'permission'],
  ['linked decision',speaker,false,undefined,'decision'],
  ['presented permission',speaker,false],
  ['stale revision',speaker,false],
  ['deferred',speaker,false],
  ['missing grant',speaker,false],
  ['review mixed publication','谁说了这句话 要不要公开录音？',false,undefined,'permission'],
  ['review embedded decision',speaker,false,undefined,'decision'],
  ['review participants',interview,true,parties],
  ['review forwarding or refusal',interview,false,[
    {...parties[0],answer:'发给对方'},{...parties[1],answer:'不发给对方'},
  ],'external_action'],
  ['review indexed speaker','这段录音里，说话人甲是你吗？',true,[
    {id:'me',label:'我',answer:'我'},{id:'other',label:'不是我',answer:'不是我'},
  ]],
] as const)test('intent replay '+name,async t=>{
  // The host shares one untyped question for matching prompts and choices.
  // The second reason can still ask for a decision invisible in the first.
  const choices=options?[...options]:[{id:'tester',label:'测试方',answer:'测试方'},{id:'interviewer',label:'采访方',answer:'采访方'}];
  const reasons=[confidence,name==='linked decision'?'另外请你决定下一轮用哪种镜片。':confidence];
  if(name==='review embedded decision')reasons[1]='录音只需你决定是否公开作者身份。';
  const presentedReason=name==='presented permission'?'需要你授权才能公开录音。':undefined;
  if(protection)await t.test('explicit '+protection+' refuses the whole group before assessment',async t=>{
    const old=await historical(t,{blocks:[dialogue,second,log],ask,intent:{choices,reasons,firstPurpose:protection}});
    const {f,job,pending}=old,before=await permissions(f);
    assert.deepEqual(gaps(job).map(m=>[m.question?.purpose,m.question?.reason]),[[protection,reasons[0]],[undefined,reasons[1]]]);
    assert.deepEqual([pending.choices,pending.reason,pending.evidence],
      [choices,confidence,[{id:old.targets[0].id,quote:old.trial(old.targets[0])!.quote,ref:pending.materialRef}]]);
    const denied=await old.post();
    assert.equal(denied.statusCode,409,denied.body);
    assert.equal(f.calls.length,old.before);
    assert.deepEqual(await old.read(),pending);
    assert.deepEqual(await detail(f,job.id),job);
    assert.deepEqual(await published(f),old.prior);
    assert.deepEqual(await f.checkpoints(),old.checked);
    await assertNoOwnerEffects(f,before);
  });
  const old=await historical(t,{blocks:[dialogue,second,log],ask,intent:{choices,reasons,presentedReason}});
  const {f,job,pending,command}=old;
  assert.deepEqual(gaps(job).map(m=>m.question?.reason),reasons);
  assert.equal(pending.reason,presentedReason??confidence);
  assert.deepEqual(pending.choices,choices);
  assert.equal(old.checked.length,1,'one previously checkpointed range outside the retry');
  f.respond(turn=>{
    assert.ok(turn.wire.includes(ask));
    assert.deepEqual(turn.seeds.map(s=>s.id).sort(),old.targets.map(r=>r.id).sort());
    const memories=turn.members.map(r=>additional(r.id,old.trial(r)!.quote));
    if(!accept)return {json:{memories}};
    return {json:{memories,coverage:[checked('T01',[0]),checked('T02',[1])],attributionAssessments:pairedTrials}};
  });
  if(name==='stale revision')command.expectedRevision++;
  if(name==='deferred'){
    const response=await f.api('POST','/api/owner-questions/'+pending.id+'/reply',{
      action:'defer',expectedRevision:pending.revision,requestId:randomUUID(),
    });
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().state,'deferred');
    command.expectedRevision=response.json().revision;
  }
  if(name==='missing grant')await f.node.materialMemoryWork.inputs.forgetSource(f.sourceId);
  const grants=()=>f.node.store.db.all('SELECT * FROM memory_input_authorizations ORDER BY source_id,input_key,scope');
  const before=await grants();
  assert.equal(await f.node.materialMemoryWork.authorized(job),name!=='missing grant');
  if(accept)await replay(old);
  else if(protection){
    const authority=await permissions(f);
    const offers=old.targets.map((r,i)=>({question:{prompt:ask,choices,reason:reasons[i],evidence:[{id:r.id,quote:old.trial(r)!.quote}]}}));
    assert.deepEqual(gaps(job).map(m=>m.question),offers.map(o=>o.question));
    assert.deepEqual(pending.evidence,offers[0].question.evidence.map(span=>({...span,ref:pending.materialRef})));
    // Only the second explanation asks for a decision in the linked cases.
    // Give every target a useful candidate and explicit coverage, so neither
    // missing work nor the first link can account for preserving the group.
    const secondary=protection==='decision';
    f.respond(turn=>{
      assert.ok(turn.wire.includes(ask));
      assert.deepEqual(turn.members.map(coordinate),old.targets.map(coordinate));
      assert.deepEqual(turn.seeds.map(s=>s.id).sort(),old.targets.map(r=>r.id).sort());
      assertChallenge(turn,offers,pending);
      return {json:{memories:turn.members.map(r=>additional(r.id,old.trial(r)!.quote)),
        coverage:[checked('T01',[0]),checked('T02',[1])],attributionAssessments:[
          assessment('T01',secondary?'attribution_only':'mixed'),assessment('T02',secondary?'owner_decision':'mixed'),
          assessment('presented',secondary?'attribution_only':'mixed'),
        ]}};
    });
    const response=await old.post();
    assert.equal(response.statusCode,202,response.body);
    const held=await old.settle();
    assert.equal(f.calls.length-old.before,1);
    assert.deepEqual([held.status,held.errorCode],['waiting_for_input','memory_owner_input_required']);
    const children=held.batches.filter(b=>!job.batches.some(parent=>parent.id===b.id));
    assert.deepEqual(children.map(b=>[b.status,b.errorCode,b.attempts,b.memoryIds]),
      [['failed','memory_evaluation_incomplete',1,[]]]);
    assert.deepEqual(await old.read(),pending);
    assert.deepEqual(await f.questions(job.id),[pending]);
    assert.equal(pending.continuationId,undefined);
    assert.equal((await f.node.materials.get(pending.materialId!))?.ref,pending.materialRef);
    assert.deepEqual(held.authorizedChunks,job.authorizedChunks);
    assert.deepEqual(held.automaticGrants,job.automaticGrants);
    assert.deepEqual(held.materialInputs,job.materialInputs);
    assert.deepEqual(gaps(held),gaps(job));
    for(const parent of job.batches)assert.deepEqual(held.batches.find(b=>b.id===parent.id),parent);
    assert.deepEqual(await published(f),old.prior);
    await assertResults(f,held,ids(old.prior));
    assert.deepEqual(await f.checkpoints(),old.checked);
    await assertNoOwnerEffects(f,authority);
  }else{
    const visible=await old.read();
    const denied=await old.post();
    assert.equal(denied.statusCode,409,denied.body);
    assert.equal(f.calls.length,old.before);
    assert.deepEqual(await old.read(),visible);
    assert.deepEqual(await detail(f,job.id),job);
    assert.deepEqual(await published(f),old.prior);
    assert.deepEqual(await f.checkpoints(),old.checked);
  }
  assert.deepEqual(await grants(),before);
  for(const table of ['owner_question_replies','context_annotations','action_proposals','voiceprint_profiles']){
    assert.equal((await f.node.store.db.get('SELECT count(*) n FROM '+table))!.n,
      table==='owner_question_replies'&&name==='deferred'?1:0,table);
  }
});

for(const grants of [1,2,3,8])test(`historical canary with ${grants} automatic grant${grants===1?'':'s'} keeps prior publications and targets only the open range`,async t=>{
  const old=await historical(t,{grants,unlinked:grants===2});
  const {f,targets:[target],job}=old;
  assert.equal(old.parents.length,1);
  const peer=job.batches.flatMap(b=>b.evidenceRanges).find(r=>r.id!==target.id);
  assert.equal(job.batches.length,1);
  assert.equal(Boolean(peer),grants>1);
  f.respond(turn=>{
    assert.ok(turn.wire.includes(prompt));
    assert.deepEqual(turn.seeds.map(s=>s.id),[target.id]);
    const request=peer&&readPeer(old,turn,peer);
    if(request)return request;
    return {json:{memories:[...(grants===2?[]:[observation(target.id)]),additional(target.id)],
      coverage:[checked('T01',grants===2?[0]:[0,1])],attributionAssessments:singleTrial}};
  });
  const done=await replay(old);
  const calls=f.calls.length;
  if(grants===1)await f.restart();
  assert.equal((await old.post()).statusCode,202);
  await assertResults(f,await old.settle(),done.memoryIds);
  assert.deepEqual(ids(await published(f)),[...done.memoryIds].sort());
  assert.equal(f.calls.length,calls);
});

for(const corrected of [false,true])test('a changed admission reason cannot '+(corrected?'revive a corrected claim':'duplicate a linked card'),async t=>{
  const old=await historical(t,{blocks:[dialogue+' '+log,'The spare K7 sensor was recalibrated.']});
  const {f,targets:[target]}=old;
  assert.equal(gaps(old.job)[0].memoryIds.length,2,'one replayed claim and one omitted independent claim');
  const original=old.prior.find(card=>card.evidence.some(span=>span.id===target.id&&span.quote===fact))!;
  if(corrected){
    const response=await f.api('POST','/api/memories/'+original.id+'/correct',{
      version:original.version,title:'K7 correction',statement:'The indoor move was cancelled. The trial remained outside.',
    });
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().correction.memoryId,original.id);
    assert.equal((await get<Memory>(f,'/api/memories/'+original.id)).supersededBy,response.json().id);
  }
  const prior=await published(f);
  assert.equal(prior.length,old.prior.length);
  assert.equal(ids(prior).includes(original.id),!corrected);
  const historicalCard=await get<Memory>(f,'/api/memories/'+original.id);
  const repeated=observation(target.id);
  repeated.admission.reason='Useful for reconstructing the conditions of the trial.';
  f.respond(()=>({json:{memories:[repeated,additional(target.id)],coverage:[checked('T01',[0,1])],attributionAssessments:singleTrial}}));
  await replay(old,{priorCards:prior});
  assert.deepEqual(await get<Memory>(f,'/api/memories/'+original.id),historicalCard);
});

test('two open ranges in one parent keep both links to one published card after reassessment',async t=>{
  const old=await historical(t,{blocks:[dialogue,second],shared:true});
  assert.equal(old.parents.length,1);
  assert.equal(old.targets.length,2);
  assert.equal(old.prior.length,1);
  for(const row of gaps(old.job))assert.deepEqual(row.memoryIds,ids(old.prior));
  old.f.respond(()=>({json:{memories:[old.sharedCard()],coverage:[checked('T01',[0]),checked('T02',[0])],
    attributionAssessments:pairedTrials}}));
  await replay(old,{additions:0});
});

test('a failed replay checkpoint leaves both unanswered ranges and their shared publication intact',async t=>{
  const old=await historical(t,{blocks:[dialogue,second],shared:true});
  const {f,job,targets}=old;
  assert.equal(targets.length,2);
  f.respond(()=>({json:{memories:targets.map(r=>additional(r.id,old.trial(r)!.quote)),
    coverage:[checked('T01',[0]),checked('T02',[1])],attributionAssessments:pairedTrials}}));
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  try{
    const accepted=await old.post();
    assert.equal(accepted.statusCode,202,accepted.body);
    const failed=await old.settle();
    assert.ok(failed.batches.some(b=>b.status==='failed'&&b.errorCode==='memory_publication_failed'));
    assert.equal(failed.status,'waiting_for_input');
    assert.deepEqual(gaps(failed),gaps(job));
    assert.deepEqual(await old.read(),old.pending);
    assert.deepEqual(await f.checkpoints(),[]);
    assert.deepEqual(await published(f),old.prior);
    await assertResults(f,failed,ids(old.prior));
  }finally{await restore();}
});

const failures=[log,'The spare K7 sensor was recalibrated.'];
for(const scenario of [
  {name:'one parent and two failed publications',parents:1,blocks:[dialogue,...failures].map(separate),failSiblings:true},
  {name:'two parents and a completed sibling from one original',parents:2,blocks:[[dialogue,second,log].map(separate).join('\n')]},
  {name:'three parents and two failed publications',parents:3,blocks:[dialogue,second,third,...failures].map(separate),failSiblings:true},
])test('one question in a single automatic job with '+scenario.name,async t=>{
  const old=await historical(t,scenario);
  const {f,job,parents,targets}=old;
  assert.equal(parents.length,scenario.parents);
  assert.equal(targets.length,parents.length);
  const failed=job.batches.filter(b=>b.status==='failed');
  assert.equal(failed.length,scenario.failSiblings?2:0);
  for(const batch of failed){
    assert.equal(batch.errorCode,'memory_publication_failed');
    assert.ok(batch.failureReceipt);
    assert.ok(batch.attempts>0);
    assert.deepEqual(batch.memoryIds,[]);
  }
  if(!scenario.failSiblings)assert.equal(old.checked.length,1,'one completed sibling in the same original');
  f.respond(turn=>{
    const peer=failed[0]?.evidenceRanges[0];
    const request=peer&&readPeer(old,turn,peer);
    if(request)return request;
    const keys=targets.map((_,i)=>memoryTargetAnchor(i));
    return {json:{memories:turn.members.map(r=>additional(r.id,old.trial(r)!.quote)),
      coverage:keys.map((key,i)=>checked(key,[i])),
      attributionAssessments:[...keys.map(key=>assessment(key,'attribution_only')),assessment('presented','attribution_only')]}};
  });
  await replay(old);
});

for(const [kind,ask] of [
  ['permission','May I share the K7 report with the visiting team?'],
  ['decision','Which lens should we select for the next trial?'],
  ['external action','Should I send the trial report to the lab now?'],
])test('empty reassessment cannot consume a legacy '+kind+' question or its unanswered range',async t=>{
  const old=await historical(t,{ask});
  const {f,pending,job}=old;
  f.respond(()=>({json:{memories:[]}}));
  const response=await old.post();
  // A safe refusal before dispatch and an assessment that keeps the owner
  // choice open both protect the original reply path.
  if(response.statusCode===202)await old.settle();
  else{
    assert.equal(response.statusCode,409,response.body);
    assert.equal(f.calls.length,old.before);
  }
  assert.deepEqual(await old.read(),pending);
  const current=await detail(f,job.id);
  assert.equal(current.status,'waiting_for_input');
  assert.deepEqual(gaps(current),gaps(job));
  await assertResults(f,current,job.memoryIds);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.deepEqual(await published(f),old.prior);
  const deferred=await f.api('POST','/api/owner-questions/'+pending.id+'/reply',{
    action:'defer',expectedRevision:pending.revision,requestId:randomUUID(),
  });
  assert.equal(deferred.statusCode,200,deferred.body);
  assert.equal(deferred.json().state,'deferred');
});

test('canary admission rechecks the revision and automatic recipe before making any replay call',async t=>{
  const old=await historical(t);
  const {f}=old;
  const stale=await f.api('POST',old.path,{...old.command,expectedRevision:old.pending.revision+1,requestId:randomUUID()});
  assert.equal(stale.statusCode,409,stale.body);
  assert.deepEqual(await old.read(),old.pending);
  const revoked=await f.api('PUT','/api/memory-recipe-settings',{sourceId:f.sourceId,recipes:[{id:'mote.daily-event-memory',version:'2'}]});
  assert.equal(revoked.statusCode,200,revoked.body);
  const denied=await old.post();
  assert.equal(denied.statusCode,409,denied.body);
  assert.equal(f.calls.length,old.before);
  assert.deepEqual(await published(f),old.prior);
  assert.deepEqual(await f.checkpoints(),[]);
});

test('a separate mixed OCR and image wait stays blocked through a successful text canary',async t=>{
  const old=await historical(t),{f}=old,{node}=f;
  await node.processing.saveImageDefault({endpoint:'http://127.0.0.1:9011/generated-ocr'});
  node.processing.runtime.registry.get('image.http').process=async()=>({
    durationMs:0,segments:[{startMs:0,endMs:0,text:'Generated image label'}],
  });
  await node.perception.save({revision:node.configService.revision,
    settings:{...node.perception.settings(),understandingEnabled:false,allowQueryImages:false}});
  await node.sources.register({id:'generated-memory-image',name:'Generated images',kind:'upload',
    deviceId:'generated-device',platform:'import',retention:'archive'});
  await uploadMemoryImage(node,await sharp({create:{width:16,height:16,channels:3,background:'#ff0000'}}).png().toBuffer());
  await node.perception.tick();
  for(let i=0;i<30;i++)if(await node.materialOrganizer.tick(100)===0)break;
  assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true),1);
  const image=(await node.memoryPipeline.list()).find(job=>job.id!==old.job.id)!;
  await node.memoryPipeline.run(image.id);
  const blocked=await detail(f,image.id),[batch]=blocked.batches;
  assert.equal(blocked.status,'waiting_for_input');
  assert.equal(blocked.errorCode,'image_disclosure_disabled');
  assert.deepEqual(blocked.memoryIds,[]);
  assert.equal(blocked.batches.length,1);
  assert.equal(batch.coverage?.filter(m=>m.imageTarget).length,1);
  assert.ok(batch.coverage?.some(m=>!m.imageTarget));
  assert.equal(batch.attempts,0);
  const step=(await steps(f,image.id)).find(s=>s.id===batch.id)!;
  assert.equal(step.state,'blocked');
  assert.equal(step.attempts,1);
  const denied=await f.api('POST','/api/memory-jobs/'+image.id+'/retry?target=attribution',old.command);
  assert.equal(denied.statusCode,409,denied.body);
  assert.equal(f.calls.length,old.before);
  f.respond(turn=>{
    assert.ok(!turn.toolNames.includes('read_image'));
    assert.ok(!turn.wire.includes('Generated image label'));
    return {json:{memories:[additional(old.targets[0].id)],coverage:[checked('T01',[0])],attributionAssessments:singleTrial}};
  });
  await replay(old);
  const after=await detail(f,image.id);
  assert.equal(after.status,'waiting_for_input');
  assert.equal(after.errorCode,'image_disclosure_disabled');
  assert.deepEqual(after.batches,blocked.batches);
  assert.deepEqual((await steps(f,image.id)).find(s=>s.id===batch.id),step);
  assert.equal(node.perception.settings().allowQueryImages,false);
});
