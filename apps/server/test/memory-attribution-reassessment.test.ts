import assert from 'node:assert/strict';
import test from 'node:test';
import {memoryTargetAnchor,type MemoryOwnerQuestion} from '../src/memory-work-contract.js';
import {autonomyFixture,dialogue,fact,observation,question,type Turn} from './fixtures/memory-autonomy.js';
import {ingestMessage,published} from './fixtures/memory-attribution-review.js';

type Reassessment={
  priorCandidates:{evidence:{quote:string}[]}[];
  questions:({target:string}&Partial<MemoryOwnerQuestion>)[];
};
function reassessment(turn:Turn){
  return (turn.task as {memoryWork:{untrustedAttribution?:Reassessment}}).memoryWork.untrustedAttribution;
}

// A new session can copy only what it was shown. Fill in a missing title
// from the quotation and offer free text when no choices were supplied.
function answerFromRequest(input:Reassessment){
  const memories=input.priorCandidates.map(candidate=>({
    domain:'personal',title:candidate.evidence[0].quote,...candidate,
  }));
  const coverage=input.questions.filter(q=>q.purpose==='permission').map(({target,...q})=>({
    key:target,state:'needs_owner_input',question:{choices:[],reason:'The draft is private.',...q},
  }));
  return {json:{memories,coverage}};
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
      const omit=Boolean(reassessment(turn))&&!dropped;dropped||=omit;
      return {json:{memories:[report],coverage:omit?[]:[row]}};
    });
    const job=await f.run((await f.create([a])).id);
    assert.deepEqual((await published(f)).map(m=>[m.admission.attribution,m.statement]),[['observed',report.statement]]);
    assert.deepEqual((await f.questions(job.id)).map(q=>[q.state,q.prompt]),owner?[['open',prompt]]:[]);
    assert.equal(job.status,owner?'waiting_for_input':'completed',job.errorCode);
  });
}
