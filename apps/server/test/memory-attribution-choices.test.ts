import assert from 'node:assert/strict';
import test from 'node:test';
import {assessmentCheck,classifyAttributionReplay,isAttribution} from '../src/memory-attribution.js';
import {memoryOwnerQuestionSchema,type MemoryOwnerQuestion} from '../src/memory-work-contract.js';
import {ingestMessage,published} from './fixtures/memory-attribution-review.js';
import {autonomyFixture} from './fixtures/memory-autonomy.js';
import {waiting} from './fixtures/memory-historical-wait.js';

const quote='留言说样品周三送到。',text='说话人甲：'+quote+'\n说话人乙：买方和卖方都看过了。';
const note='谁写了这条留言？',confirm='这段录音里，说话人甲是你吗？',identify='这段对话中，你是哪位说话人？';
const choice=(id:string,label:string,answer=label)=>({id,label,answer});
const pair=(a:string,b:string)=>[choice('a',a),choice('b',b)];
const yesNo=(yes:string,no='不是我')=>[choice('yes','是',yes),choice('no','否',no)];
const speakers=(answer:string)=>[choice('a','说话人甲','我是说话人甲'),choice('b','说话人乙','我是说话人乙'),choice('neither','未参与',answer)];
type Example=[name:string,eligible:boolean,prompt:string,choices:MemoryOwnerQuestion['choices']];
const scenarios:Example[]=[
  ['three-character roles',true,note+'（采购方或供货方）',pair('采购方','供货方')],
  ['buyer or seller',true,note+'（买方或卖方）',pair('买方','卖方')],
  ['ask buyer or seller',false,note+'（问买方或问卖方）',pair('问买方','问卖方')],
  ['confirm identity',true,confirm,yesNo('是我')],
  ['report nonparticipation',true,identify,speakers('我未参与')],
  ['decline participation',false,identify,speakers('我不愿参与')],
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

for(const [name,eligible,prompt,choices] of [...scenarios,...variants])test('intent choices classifier '+name,()=>{
  const question=proposal('note',prompt,choices);
  const row={key:'T01',state:'needs_owner_input' as const,question,candidateIndexes:[]};
  const previous={runId:'note',trace:[],citations:[],answer:JSON.stringify({memories:[],coverage:[row]})};
  const {reserved}=assessmentCheck([row],previous,false);
  assert.deepEqual({fresh:isAttribution(question),tagged:isAttribution({...question,purpose:'attribution'}),
    replay:classifyAttributionReplay(question,[row]).attributionOnly,reserved},
    {fresh:eligible,tagged:eligible,replay:eligible,reserved:eligible?[]:[{key:row.key,question}]});
});

const noCandidates=()=>({json:{memories:[],coverage:[{key:'T01',state:'no_candidates'}]}});
for(const [name,eligible,prompt,choices] of scenarios){
  test('intent choices fresh default E '+name,async t=>{
    const f=await autonomyFixture(t),{node}=f;
    const {id,material}=await ingestMessage(f,'note',text),question=proposal(id,prompt,choices);
    const row={key:'T01',state:'needs_owner_input',question};
    // Attempt to drop the question once. A repair can restore the exact proposal.
    let reassessed=false;
    f.respond(turn=>{
      const {memoryWork}=turn.task as {memoryWork:{untrustedAttribution?:unknown}};
      if(!memoryWork.untrustedAttribution||reassessed)return {json:{memories:[],coverage:[row]}};
      reassessed=true;
      return noCandidates();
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

  test('intent choices replay '+name,async t=>{
    const f=await autonomyFixture(t),old=await waiting(t,f,'note',{text,proposal:id=>proposal(id,prompt,choices)});
    assert.deepEqual(old.pending.choices,choices);
    f.respond(noCandidates);
    const response=await old.retry();
    if(response.statusCode===202)await f.node.memoryPipeline.run(old.job.id);
    f.check();
    const current=await old.read();
    assert.deepEqual({http:response.statusCode,state:current.state,calls:f.calls.length,checkpoints:await f.checkpoints()},
      eligible?{http:202,state:'superseded',calls:1,checkpoints:[old.a.id]}:{http:409,state:'open',calls:0,checkpoints:[]});
    if(!eligible)assert.deepEqual(current,old.pending);
    assert.ok(!current.messages.some(m=>m.role==='user'));
    assert.deepEqual(await published(f),[]);
  });
}
