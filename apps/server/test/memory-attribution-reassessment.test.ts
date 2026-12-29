import assert from 'node:assert/strict';
import test from 'node:test';
import {assessmentCheck,classifyAttributionAssessment,classifyAttributionReplay,isAttribution} from '../src/memory-attribution.js';
import {memoryOwnerQuestionSchema,memoryTargetAnchor,type MemoryOwnerQuestion} from '../src/memory-work-contract.js';
import {autonomyFixture,dialogue,fact,observation,question,type Turn} from './fixtures/memory-autonomy.js';
import {ingestMessage,published} from './fixtures/memory-attribution-review.js';
import {assessment,checked} from './fixtures/memory-semantic.js';

const author='谁写了这条谜语？';
const roles=[{id:'setter',label:'出题方',answer:'出题方'},{id:'solver',label:'猜题方',answer:'猜题方'}];
const interview='模拟访谈中，你是哪一方？（甲方或乙方）';
const sides=[{id:'a',label:'甲方',answer:'甲方'},{id:'b',label:'乙方',answer:'乙方'}];
const identity=[{id:'me',label:'我',answer:'我'},{id:'other',label:'不是我',answer:'不是我'}];
const intents:[string,boolean,Partial<MemoryOwnerQuestion>][]=[
  ['conversation role',true,{prompt:'模拟对话中，你是哪一方？'}],
  ['future role',false,{prompt:'下一轮比赛你想代表哪一方？'}],
  ['personal reference',true,{prompt:'这段虚构录音里，念谜面的是你本人吗？',choices:[]}],
  ['commitment',false,{prompt:'你愿意负责下次活动的出题吗？',choices:[]}],
  ['reported decision',true,{prompt:'谁宣布了上轮比赛的决定？'}],
  ['owner decision',false,{prompt:'下一轮采用哪套规则，请你决定。',choices:[]}],
  // Keep the same already recognizable attribution stem across each one-field change.
  ['author',true,{}],
  ['role clarification',true,{prompt:author+'（出题方或猜题方）'}],
  ['permission suffix',false,{prompt:author+'（请同时授权公开录音）'}],
  ['unresolved suffix',false,{prompt:author+'（还有一件事请你处理）'}],
  ['mixed action',false,{prompt:'谁写了这条谜语，顺便帮我发布到公告栏好吗？'}],
  ['uncertain identity',true,{choices:[...roles,{id:'unknown',label:'不确定',answer:'不知道是谁写的。'}]}],
  ['choice label',false,{choices:[roles[0],{...roles[1],label:'猜题方，并授权公开录音'}]}],
  ['choice answer',false,{choices:[roles[0],{...roles[1],answer:'猜题方。请永久保存录音。'}]}],
  ['confidence',true,{reason:'需要核实作者身份，因为这决定了署名的可信度。'}],
  ['decision in reason',false,{reason:'另外请你决定下一轮由谁出题。'}],
  ['permission reason',false,{reason:'需要你的许可才能公开录音。'}],
  ['permission',false,{purpose:'permission'}],
  ['external action',false,{purpose:'external_action'}],
  ['declaration',false,{purpose:'decision',choices:[{id:'mine',declaration:'my_words'}]}],
  ['review quoted permission',true,{prompt:'谁说“要不要公开录音”？'}],
  ['review mixed permission',false,{prompt:'谁写了这条谜语 我可以把它发到群里吗？'}],
  ['review mixed publication',false,{prompt:'谁说了这句话 要不要公开录音？'}],
  ['review adjacent permission',false,{prompt:'谁写了这条谜语我可以把它发到群里吗？'}],
  ['review descriptive reason',true,{reason:'录音只标出了作者身份。'}],
  ['review embedded decision',false,{reason:'录音只需你决定是否公开作者身份。'}],
  // Each mutation leaves the other participant and the opposite field intact.
  ['review participants',true,{prompt:interview,choices:sides}],
  ['review action',false,{prompt:interview,choices:[{...sides[0],answer:'发给对方'},sides[1]]}],
  ['review refusal',false,{prompt:interview,choices:[sides[0],{...sides[1],answer:'不发给对方'}]}],
  ['review action label',false,{prompt:interview,choices:[{...sides[0],label:'通知作者'},sides[1]]}],
  ['review action supplement',false,{prompt:'模拟访谈中，你是哪一方？（转发给甲方或乙方）',choices:sides}],
  ['review indexed speaker first',true,{prompt:'这段录音里，说话人甲是你吗？',choices:identity}],
  ['review indexed speaker last',true,{prompt:'这段录音里，你是说话人甲吗？',choices:identity}],
  ['review nonparticipant',true,{prompt:'这段对话中，你是哪位说话人？',choices:[
    {id:'a',label:'说话人甲',answer:'我是说话人甲'},{id:'b',label:'说话人乙',answer:'我是说话人乙'},
    {id:'neither',label:'未参与',answer:'我没有参与'},
  ]}],
  ['review yes or no',true,{prompt:'这句话是你说的吗？',choices:[{...identity[0],label:'是'},{...identity[1],label:'否'}]}],
];
for(const [name,diagnostic,fields] of intents){
  for(const purpose of fields.purpose?[fields.purpose]:[undefined,'attribution'] as const){
    test('intent classifier '+name+' / '+(purpose??'untyped'),()=>{
      const q=memoryOwnerQuestionSchema.parse({prompt:author,choices:roles,evidence:[{id:'game',quote:'我来念谜面。'}],...fields,purpose});
      const row={key:'T01',state:'needs_owner_input' as const,question:q,candidateIndexes:[]};
      const previous={runId:'game',trace:[],citations:[],answer:JSON.stringify({memories:[],coverage:[row]})};
      assert.equal(isAttribution(q),diagnostic);
      assert.equal(classifyAttributionReplay(q,[row]).attributionOnly,diagnostic);

      const protectedPurpose=purpose==='permission'||purpose==='external_action'||purpose==='decision';
      const gate=protectedPurpose?'owner_required':'assess';
      const {gaps,reserved}=assessmentCheck([row],previous,false);
      const link={key:row.key,question:q};
      assert.deepEqual(gaps,protectedPurpose?[]:[link]);
      assert.deepEqual(reserved,protectedPurpose?[link]:[]);
      assert.deepEqual(classifyAttributionAssessment(q,[row]),
        {presented:gate,members:[gate],matched:true,disposition:gate});
      if(protectedPurpose){
        // A public display may omit purpose. A declaration still protects
        // the presentation itself, and a protected link always vetoes.
        const shown={...q,purpose:undefined};
        assert.deepEqual(classifyAttributionAssessment(shown,[row]),
          {presented:name==='declaration'?'owner_required':'assess',members:['owner_required'],matched:true,disposition:'owner_required'});
      }
    });
  }
}

test('intent classifier review operator checks the submitted answer on either side of a shared link',()=>{
  const q=memoryOwnerQuestionSchema.parse({prompt:interview,choices:sides,evidence:[{id:'interview',quote:'我来提问。'}]});
  const refusal={...q,choices:[sides[0],{...sides[1],answer:'不发给对方'}]};
  const classify=(presented:MemoryOwnerQuestion,second:MemoryOwnerQuestion)=>
    classifyAttributionReplay(presented,[{question:q},{question:second}]).attributionOnly;
  assert.deepEqual([classify(q,q),classify(refusal,q),classify(q,refusal)],[true,false,false]);
  const linked=[{question:q},{question:q}];
  assert.deepEqual(classifyAttributionAssessment(refusal,linked),
    {presented:'assess',members:['assess','assess'],matched:false,disposition:'ineligible'});
  assert.deepEqual(classifyAttributionAssessment(q,[{question:q},{question:refusal}]),
    {presented:'assess',members:['assess','assess'],matched:true,disposition:'assess'});
});

type Proposal=MemoryOwnerQuestion&{target:string;reasonSource:'question'|'member'|'none';memberReason?:string};
type Reassessment={
  priorCandidates:ReturnType<typeof observation>[];
  questions:Proposal[];
  ownerRequired:Proposal[];
};
function reassessment(turn:Turn){
  return (turn.task as {memoryWork:{untrustedAttribution?:Reassessment}}).memoryWork.untrustedAttribution;
}

// Q7 has one speaker challenge. Copy both accounts and the protected
// permission from the new session's input, including its original reasons.
function answerFromRequest(input:Reassessment){
  const [speaker]=input.questions;
  const [{target,reason,reasonSource,memberReason,...permission}]=input.ownerRequired;
  const keep={key:target,state:'needs_owner_input',reason:memberReason,
    question:{...permission,reason:reasonSource==='question'?reason:undefined}};
  return {json:{memories:input.priorCandidates,coverage:[checked(speaker.target,[0,1]),keep],
    attributionAssessments:[assessment(speaker.target,'attribution_only')]}};
}

for(const variant of ['new titles','permission details','matching defaults']){
  test('Q7 a fresh assessment retains both accounts and a separate permission — '+variant,async t=>{
    const f=await autonomyFixture(t),outside='The K7 trial stayed outdoors.';
    const a=await f.add('call',dialogue+'\nSpeaker B: '+outside);
    const b=await f.add('draft','The workshop draft is private.','authored');
    const reports=[observation(a.id,fact,'One account places the K7 trial indoors.'),
      observation(a.id,outside,'Another account places the K7 trial outdoors.')].map((report,i)=>({
      ...report,title:variant==='new titles'?['Indoor trial','Outdoor trial'][i]:report.evidence[0].quote,
      uncertainty:'The two accounts disagree on the location.',
    }));
    const permission:MemoryOwnerQuestion={purpose:'permission',prompt:'May I share the draft with the editor?',
      evidence:[{id:b.id,quote:b.text}],reason:'The draft is private.',choices:[]};
    if(variant==='permission details'){
      permission.reason='Sharing this private draft requires your consent.';
      permission.choices=[{id:'share',label:'Share',answer:'Share only with the editor.'},
        {id:'private',label:'Keep private',answer:'Keep the draft private.'}];
    }
    let reassessed=false;
    f.respond(turn=>{
      const input=reassessment(turn);
      if(input){reassessed=true;return answerFromRequest(input);}
      const key=(id:string)=>memoryTargetAnchor(turn.members.findIndex(m=>m.id===id));
      const who=question(a.id);who.key=key(a.id);who.question.purpose='attribution';
      return {json:{memories:reports,coverage:[who,{key:key(b.id),state:'needs_owner_input',question:permission}]}};
    });
    const job=await f.run((await f.create([a,b])).id);
    assert.ok(reassessed);assert.equal(job.status,'waiting_for_input',job.errorCode);
    const cards=await published(f);
    assert.deepEqual(cards.map(m=>m.statement).sort(),reports.map(m=>m.statement).sort());
    for(const report of reports){
      const current=cards.find(m=>m.statement===report.statement)!;
      assert.equal(current.uncertainty,report.uncertainty);
      assert.deepEqual(current.evidence.map(({id,quote})=>({id,quote})),report.evidence);
    }
    assert.deepEqual((await f.questions(job.id)).map(q=>[q.state,q.prompt,q.choices]),[['open',permission.prompt,permission.choices]]);
  });
}

for(const [language,purpose,prompt,quote,statement] of [
  ['en','attribution','Who said “I will pay for delivery”?','I will pay for delivery.','Someone offered to pay for delivery.'],
  ['zh','attribution','谁说“我会发送报告”？','我会发送报告。','有人答应发送报告。'],
  ['zh','attribution','谁说会场改到了二楼？','会场改到了二楼。','有人说会场改到了二楼。'],
  ['zh',undefined,'谁承诺付款？','我来付款。','有人答应付款。'],
  ['en','decision','Which participant gets the last seat?','Ming and Rae both requested the last seat.','Two people requested the last seat.'],
  ['en','permission','May I send the report to the group?','The report is still private.','The report is private.'],
] as const){
  test('Q8 route the question by what the owner must resolve — '+prompt,async t=>{
    const f=await autonomyFixture(t),owner=purpose==='decision'||purpose==='permission';
    const chinese=language==='zh';
    const a=await ingestMessage(f,'meeting',(chinese?'说话人甲：':'Speaker A: ')+quote);
    const row=question(a.id,quote,prompt);
    row.question.purpose=purpose;
    row.question.reason=chinese?'录音没有注明说话人。':owner?'The owner has not given an answer.':'The speaker is unnamed.';
    const report={...observation(a.id,quote,statement),title:chinese?'会议记录':'Meeting notes',
      uncertainty:chinese?'说话人身份不明。':owner?'No decision is recorded.':'The speaker is unidentified.'};
    report.admission.scope=chinese?'仅限本次会议':'This meeting';report.admission.reason=statement;
    // A second reader can preserve the fact while dropping the question.
    // If asked to repair a lost owner choice, it can also restore the row.
    let dropped=false;
    f.respond(turn=>{
      const input=reassessment(turn);
      const omit=Boolean(input)&&!dropped;dropped||=omit;
      if(input&&!owner)return {json:{memories:[report],coverage:omit?[]:[checked(row.key,[0])],
        attributionAssessments:[assessment(row.key,'attribution_only')]}};
      return {json:{memories:[report],coverage:omit?[]:[row]}};
    });
    const job=await f.run((await f.create([a])).id);
    assert.deepEqual((await published(f)).map(m=>[m.admission.attribution,m.statement]),[['observed',report.statement]]);
    assert.deepEqual((await f.questions(job.id)).map(q=>[q.state,q.prompt]),owner?[['open',prompt]]:[]);
    assert.equal(job.status,owner?'waiting_for_input':'completed',job.errorCode);
  });
}
