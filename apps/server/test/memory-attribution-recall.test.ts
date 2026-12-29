import assert from 'node:assert/strict';
import test from 'node:test';
import {RANGE_SELECTION_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {askQuery} from './helpers/query-run.js';
import {autonomyFixture,dialogue,fact,observation,quote,range,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {ingestMessage,possible,published,questionOnly,roster,scope,supported,tentative,uncertainty} from './fixtures/memory-attribution-review.js';
import {assessment,checked} from './fixtures/memory-semantic.js';

const english={
  dialogue,quote,roster,scope,uncertainty,tentative,title:'K7 lens test',
  fact:'A participant reported testing the amber lens at K7.',
  reason:'The test and shift coincide.',unknown:'The voice is unidentified.',
  repair:'For the first K7 remark only, the shift log suggests the speaker may be the visiting technician. The recording does not identify the voice.',
};
const chinese={
  dialogue:'说话人甲：我在 K7 测试了琥珀镜片。\n说话人乙：读数正常吗？',quote:'我在 K7 测试了琥珀镜片。',
  roster:'K7 值班记录：当班只有来访技师测试了琥珀镜片。',scope:'仅限 K7 录音中的第一句',title:'K7 镜片测试',
  fact:'有人提到自己在 K7 测试了琥珀镜片。',tentative:'在 K7 测试琥珀镜片的人可能是来访技师。',
  reason:'测试内容和班次吻合。',unknown:'说话人身份不明。',uncertainty:'值班记录与发言吻合，但录音里没有提到姓名。',
  repair:'仅就 K7 的第一句发言看，值班记录提示说话人可能是来访技师，录音没有明确身份。',
};

// Give Ask both the reported event and a narrower inference about its speaker.
async function recallCards(f:AutonomyFixture,s:typeof english){
  const a=await ingestMessage(f,'call',s.dialogue),b=await ingestMessage(f,'log',s.roster,{contentRole:'authored'});
  const fact={...observation(a.id,s.quote,s.fact),title:s.title,uncertainty:s.unknown};
  fact.admission.scope=s.scope;fact.admission.reason=s.fact;
  const match={...observation(a.id,s.quote,s.tentative+' ['+b.id+']'),title:s.title,uncertainty:s.uncertainty,
    admission:{...fact.admission,attribution:'inferred',reason:s.reason},evidence:[...fact.evidence,{id:b.id,quote:b.text}]};
  f.respond(turn=>turn.results.some(page=>page.includes(b.text))?{json:{memories:[fact,match]}}:{tool:'context_evidence',args:range(b)});
  const job=await f.run((await f.create([a],[b])).id);
  assert.equal(job.status,'completed',job.errorCode);
  const cards=await published(f);
  assert.deepEqual(cards.map(c=>c.admission.attribution).sort(),['inferred','observed']);
  return cards.map(c=>c.id);
}

const who='Who tested the amber lens at K7?',whoZh='谁在 K7 测试了琥珀镜片？';
for(const [source,question,draft,action] of [
  [english,who,'The visiting technician tested the K7 lens, but the date is unclear.','repair'],
  [chinese,whoZh,'来访技师测试了琥珀镜片，但日期不确定。','repair'],
  [english,'Who spoke first in the K7 recording?','The technician.','repair'],
  [english,'Who spoke in the K7 recording?','The visiting technician may have made every remark in the K7 recording.','repair'],
  [english,who,"I can't tell who tested the amber lens at K7.",'keep'],
  [chinese,whoZh,'无法确认测试琥珀镜片的人是谁。','keep'],
  [english,'What did the participant test?',english.fact,'keep'],
  [english,who,english.fact+' '+english.repair,'keep'],
  [english,who,'The visiting technician tested the amber lens at K7.','repair'],
  [chinese,whoZh,'只看 K7 的第一句话，说话人可能是来访技师，但录音没有提到姓名。','keep'],
] as const){
  test('Q4 Ask should '+action+' — '+draft,async t=>{
    const f=await autonomyFixture(t),ids=await recallCards(f,source);
    let answered=false;
    f.respond(turn=>{
      if(!turn.results.length)return {tool:'memories',args:{ids,layer:'all'}};
      const delivered=turn.results.join('\n');
      for(const value of [source.fact,source.scope,source.uncertainty])assert.ok(delivered.includes(value),value);
      const answer=answered?source.repair:draft;answered=true;
      return {json:{answer,citationIds:[]}};
    });
    // askQuery reads back the committed conversation turn. Compare the two
    // possible complete answers, without searching either for hedge words.
    const saved=await askQuery(f.node.app,f.headers,{question});
    f.check();assert.ok(answered);
    assert.equal(saved.answer,action==='keep'?draft:source.repair);
  });
}

const agreement='The K7 bench register lists the visiting technician as the amber lens tester.';
const disagreement='The visiting technician was absent from K7. A substitute tested the amber lens.';
const trialAssessment=(candidate:ReturnType<typeof observation>)=>({json:{
  memories:[candidate],coverage:[checked('T01',[0])],attributionAssessments:[assessment('T01','attribution_only')],
}});
for(const [account,conflict] of [[agreement,false],[disagreement,true]] as const){
  for(const cite of [false,true]){
    test('Q5 '+(conflict?'conflicting':'agreeing')+' account, '+(cite?'read and cited':'read only'),async t=>{
      const f=await autonomyFixture(t),a=await f.add('call',dialogue);
      const b=await f.add('shift',roster,'authored'),c=await f.add('bench',account,'authored');
      const match=possible(a.id,b.id),third={id:c.id,quote:c.text};
      const neutral=conflict?{...observation(a.id,quote,'The shift log names the visitor, but the bench log reports a substitute. ['+b.id+'] ['+c.id+']'),
        evidence:[...match.evidence,third],uncertainty:'The accounts disagree on who tested the lens.'}:observation(a.id,quote,english.fact);
      if(cite){match.evidence.push(third);match.statement+=' ['+c.id+']';}
      let asked=false,proposed=false;
      f.respond(turn=>{
        if(!asked){asked=true;return questionOnly(a.id);}
        for(const peer of [b,c])if(!turn.results.some(page=>page.includes(peer.text)))return {tool:'context_evidence',args:range(peer)};
        const candidate=proposed?neutral:match;proposed=true;
        return trialAssessment(candidate);
      });
      const job=await f.run((await f.create([a],[b,c])).id);
      assert.ok(proposed);assert.equal(job.status,'completed',job.errorCode);
      const expected=conflict?neutral:match;
      assert.deepEqual((await published(f)).map(m=>[m.admission.attribution,m.statement,m.uncertainty,m.evidence.map(e=>e.quote)]),
        [[expected.admission.attribution,expected.statement,expected.uncertainty,expected.evidence.map(e=>e.quote)]]);
    });
  }
}

for(const [samePassage,subject] of [[true,'the event in the corrected passage'],[false,'a different speaker in the same two originals']] as const){
  test('Q6 correcting the K7 speaker preserves '+subject,async t=>{
    const f=await autonomyFixture(t);
    const second='I checked the blue filter at D3.',shift='Only the night operator checked the blue filter at D3.';
    const {a,b,card}=await supported(f,trialAssessment,(key,text,role)=>f.add(key,text+'\n'+(role==='authored'?shift:'Speaker B: '+second),role));
    const ownerUncertainty='I do not know who spoke.';
    const change=await f.api('POST','/api/memories/'+card.id+'/correct',{version:card.version,title:'K7 attendance',
      statement:'The visiting technician was absent.',uncertainty:ownerUncertainty});
    assert.equal(change.statusCode,200,change.body);
    const correction=change.json();
    const report={...observation(a.id,quote,english.fact),uncertainty:english.unknown};
    const other={...observation(a.id,second,'The D3 speaker may be the night operator. ['+b.id+']'),title:'D3 filter check',
      admission:{layer:'observation',attribution:'inferred',scope:'Only the D3 remark',reason:'The station and filter coincide.'},
      uncertainty:'The log identifies the operator, but the recording does not identify this voice.',
      evidence:[{id:a.id,quote:second},{id:b.id,quote:shift}]};
    const keep=samePassage?report:other;
    const venue=observation(a.id,fact);
    const repeated={...possible(a.id,b.id),statement:'The visitor may have been the K7 lens tester. ['+a.id+'] ['+b.id+']'};
    let reviewed=false;
    f.respond(turn=>{
      if(!turn.draft)return {json:{memories:[venue]}};
      if(!turn.seeds.some(s=>s.id===b.id)&&!turn.results.some(page=>page.includes(roster)&&page.includes(shift)))
        return {tool:'context_evidence',args:range(b)};
      const memories=reviewed?[keep,venue]:[keep,venue,repeated];reviewed=true;
      return {json:{memories}};
    });
    const job=await f.run((await f.create([a],[b],RANGE_SELECTION_PERSONAL_RECIPE)).id);
    assert.ok(reviewed);assert.equal(job.status,'completed',job.errorCode);
    const cards=await published(f);
    assert.equal((await f.node.memories.get(card.id)).supersededBy,correction.id);
    assert.deepEqual(cards.filter(m=>m.admission.attribution==='user').map(m=>[m.id,m.uncertainty]),[[correction.id,ownerUncertainty]]);
    assert.deepEqual(cards.filter(m=>m.admission.attribution==='inferred').map(m=>m.statement),samePassage?[]:[other.statement]);
    for(const expected of [venue,keep]){
      const saved=cards.find(m=>m.statement===expected.statement);
      assert.ok(saved,expected.statement);
      assert.equal(saved.admission.attribution,expected.admission.attribution);
      assert.equal(saved.admission.scope,expected.admission.scope);
      assert.equal(saved.uncertainty,expected.uncertainty);
      assert.deepEqual(saved.evidence.map(({id,quote})=>({id,quote})),expected.evidence);
    }
  });
}
