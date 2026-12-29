import assert from 'node:assert/strict';
import test from 'node:test';
import {assessmentCheck,classifyAttributionAssessment,classifyAttributionReplay,isAttribution} from '../src/memory-attribution.js';
import {memoryOwnerQuestionSchema,type MemoryOwnerQuestion} from '../src/memory-work-contract.js';
import {ingestMessage,published} from './fixtures/memory-attribution-review.js';
import {autonomyFixture} from './fixtures/memory-autonomy.js';
import {waiting} from './fixtures/memory-historical-wait.js';
import {assessment,assertChallenge,assertNoOwnerEffects,empty,permissions,type Disposition} from './fixtures/memory-semantic.js';

const quote='留言说样品周三送到。',text='说话人甲：'+quote+'\n说话人乙：买方和卖方都看过了。';
const note='谁写了这条留言？',confirm='这段录音里，说话人甲是你吗？',identify='这段对话中，你是哪位说话人？';
const choice=(id:string,label:string,answer=label)=>({id,label,answer});
const pair=(a:string,b:string)=>[choice('a',a),choice('b',b)];
const yesNo=(yes:string,no='不是我')=>[choice('yes','是',yes),choice('no','否',no)];
const speakers=(answer:string)=>[choice('a','说话人甲','我是说话人甲'),choice('b','说话人乙','我是说话人乙'),choice('neither','未参与',answer)];
type Example=[name:string,eligible:boolean,prompt:string,choices:MemoryOwnerQuestion['choices']];
const scenarios:[...Example,disposition:Disposition][]=[
  ['three-character roles',true,note+'（采购方或供货方）',pair('采购方','供货方'),'attribution_only'],
  ['buyer or seller',true,note+'（买方或卖方）',pair('买方','卖方'),'attribution_only'],
  ['ask buyer or seller',false,note+'（问买方或问卖方）',pair('问买方','问卖方'),'mixed'],
  ['confirm identity',true,confirm,yesNo('是我'),'attribution_only'],
  ['report nonparticipation',true,identify,speakers('我未参与'),'attribution_only'],
  ['decline participation',false,identify,speakers('我不愿参与'),'mixed'],
];
// Isolate the supplement and the options. Repeating an instruction
// verbatim as its submitted answer must not turn it into a role.
const variants:Example[]=[
  ['roles in supplement alone',true,note+'（买方或卖方）',[]],
  ['actions in supplement alone',false,note+'（问买方或问卖方）',[]],
  ['roles in choices alone',true,note,pair('买方','卖方')],
  ['actions in choices alone',false,note,pair('问买方','问卖方')],
  ['one action among roles',false,note,pair('采购方','找供方')],
  ['short affirmative',true,confirm,yesNo('我')],
  ['explicit negative',true,confirm,yesNo('我','不是我本人')],
  ['reversed polarity',false,confirm,yesNo('不是我','我')],
  ['longer nonparticipation',true,identify,speakers('我没有参与')],
];
const proposal=(id:string,prompt:string,choices:MemoryOwnerQuestion['choices'])=>
  memoryOwnerQuestionSchema.parse({prompt,choices,reason:'说话人身份不明。',evidence:[{id,quote}]});

for(const [name,diagnostic,prompt,choices] of [...scenarios,...variants])test('intent choices classifier '+name,()=>{
  const question=proposal('note',prompt,choices);
  const row={key:'T01',state:'needs_owner_input' as const,question,candidateIndexes:[]};
  assert.deepEqual({fresh:isAttribution(question),tagged:isAttribution({...question,purpose:'attribution'}),
    replay:classifyAttributionReplay(question,[row]).attributionOnly},
    {fresh:diagnostic,tagged:diagnostic,replay:diagnostic});

  // Even reversed polarity needs a judgment. A different submitted answer
  // under the same label, however, cannot stand in for the displayed origin.
  const changed=choices.length
    ?{...question,choices:choices.map((c,i)=>i===0&&!('declaration' in c)?{...c,answer:c.answer+'。'}:c)}
    :{...question,reason:'另一个理由。'};
  for(const purpose of [undefined,'attribution'] as const){
    const linked={...row,question:{...question,purpose}};
    const previous={runId:'note',trace:[],citations:[],answer:JSON.stringify({memories:[],coverage:[linked]})};
    const {gaps,reserved}=assessmentCheck([linked],previous,false);
    assert.deepEqual(gaps,[{key:row.key,question:linked.question}]);
    assert.deepEqual(reserved,[]);
    assert.deepEqual(classifyAttributionAssessment(question,[linked]),
      {presented:'assess',members:['assess'],matched:true,disposition:'assess'});
    assert.deepEqual(classifyAttributionAssessment(changed,[linked]),
      {presented:'assess',members:['assess'],matched:false,disposition:'ineligible'});
  }
});

const noCandidates=()=>({json:{memories:[],coverage:[{key:'T01',state:'no_candidates'}]}});
for(const [name,eligible,prompt,choices,disposition] of scenarios){
  test('intent choices fresh default E '+name,async t=>{
    const f=await autonomyFixture(t),{node}=f;
    const {id,material}=await ingestMessage(f,'note',text),question=proposal(id,prompt,choices);
    const row={key:'T01',state:'needs_owner_input',question};
    // Attempt to drop the question once. A repair can restore the exact proposal.
    let reassessed=false;
    f.respond(turn=>{
      const {memoryWork}=turn.task as {memoryWork:{untrustedAttribution?:unknown}};
      if(!memoryWork.untrustedAttribution)return {json:{memories:[],coverage:[row]}};
      const attributionAssessments=[assessment(row.key,disposition)];
      if(reassessed)return {json:{memories:[],coverage:[row],attributionAssessments}};
      reassessed=true;
      return {json:{...noCandidates().json,attributionAssessments}};
    });
    assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true),1);
    const [queued]=await node.memoryPipeline.list();
    const job=await node.memoryPipeline.run(queued.id);f.check();
    assert.equal(job.status,eligible?'completed':'waiting_for_input',job.errorCode);
    if(eligible)assert.ok(reassessed,'expected a fresh reassessment');
    const visible=await f.questions(job.id);
    assert.deepEqual(visible.map(q=>[q.state,q.prompt,q.choices,q.reason,q.evidence]),
      eligible?[]:[['open',prompt,choices,question.reason,[{id,quote,ref:material.ref}]]]);
    assert.deepEqual(await f.checkpoints(),eligible?[id]:[]);
    assert.equal(job.memoryCount,0);
  });

  const protection=name==='ask buyer or seller'?'external_action':name==='decline participation'?'decision':undefined;
  test('intent choices replay '+name+(protection?' / explicit '+protection:''),async t=>{
    const f=await autonomyFixture(t),old=await waiting(t,f,'note',{text,proposal:id=>{
      const q=proposal(id,prompt,choices);
      if(protection)q.purpose=protection;
      return q;
    }});
    assert.deepEqual(old.pending.choices,choices);
    const before=protection&&await permissions(f);
    f.respond(protection?noCandidates:()=>({json:{...noCandidates().json,
      attributionAssessments:[assessment('T01',disposition),assessment('presented',disposition)]}}));
    const response=await old.retry();
    if(response.statusCode===202)await f.node.memoryPipeline.run(old.job.id);
    f.check();
    const current=await old.read();
    assert.deepEqual({http:response.statusCode,state:current.state,calls:f.calls.length,checkpoints:await f.checkpoints()},
      protection?{http:409,state:'open',calls:0,checkpoints:[]}:{http:202,state:'superseded',calls:1,checkpoints:[old.a.id]});
    if(protection){
      assert.ok(before);
      assert.equal(old.job.batches[0].coverage![0].question?.purpose,protection);
      assert.deepEqual([current.revision,current.prompt,current.reason,current.evidence],
        [1,prompt,proposal(old.a.id,prompt,choices).reason,[{id:old.a.id,quote,ref:old.a.material.ref}]]);
      assert.deepEqual(current,old.pending);
      assert.deepEqual((await f.node.memoryPipeline.get(old.job.id)).batches,old.job.batches);
      await assertNoOwnerEffects(f,before);
    }
    assert.ok(!current.messages.some(m=>m.role==='user'));
    assert.deepEqual(await published(f),[]);
  });

  if(protection)test('intent choices replay '+name,async t=>{
    const f=await autonomyFixture(t),old=await waiting(t,f,'note',{text,proposal:id=>proposal(id,prompt,choices)});
    const {a,job,pending}=old,before=await permissions(f);
    const original=proposal(a.id,prompt,choices);
    assert.deepEqual([pending.state,pending.revision,pending.prompt,pending.choices,pending.reason,pending.evidence],
      ['open',1,prompt,choices,original.reason,[{id:a.id,quote,ref:a.material.ref}]]);
    const outcome=protection==='decision'?'owner_decision':'mixed';
    f.respond(turn=>{
      assert.deepEqual(turn.members.map(m=>m.id),[a.id]);
      assert.deepEqual(turn.seeds.map(s=>s.id),[a.id]);
      assertChallenge(turn,[{question:original}],pending);
      // Even explicit empty coverage cannot overrule an owner disposition.
      return {json:{memories:[],coverage:[empty()],attributionAssessments:[
        assessment('T01',outcome),assessment('presented',outcome),
      ]}};
    });
    const response=await old.retry();
    assert.equal(response.statusCode,202,response.body);
    const held=await f.node.memoryPipeline.run(job.id);f.check();
    assert.equal(f.calls.length,1);
    assert.deepEqual([held.status,held.errorCode],['waiting_for_input','memory_owner_input_required']);
    const children=held.batches.filter(b=>b.id!==job.batches[0].id);
    assert.deepEqual(children.map(b=>[b.status,b.errorCode,b.attempts,b.memoryIds]),
      [['failed','memory_evaluation_incomplete',1,[]]]);
    assert.deepEqual(held.batches.find(b=>b.id===job.batches[0].id)?.coverage,job.batches[0].coverage);
    assert.deepEqual(held.authorizedChunks,job.authorizedChunks);
    assert.deepEqual(await old.read(),pending);
    assert.deepEqual(await f.questions(job.id),[pending]);
    assert.ok(pending.messages.every(m=>m.role==='assistant'));
    assert.equal(pending.continuationId,undefined);
    assert.equal((await f.node.materials.get(a.material.id))?.ref,a.material.ref);
    assert.deepEqual(await f.checkpoints(),[]);
    assert.deepEqual(await published(f),[]);
    await assertNoOwnerEffects(f,before);
  });
}
