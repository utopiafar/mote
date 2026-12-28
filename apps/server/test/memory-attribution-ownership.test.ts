import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {CommitmentProposal} from '../src/assistant-commitments.js';
import {feishuTranscript} from '../src/connectors/recording-formats.js';
import {StoreError} from '../src/evidence-store.js';
import {materialId} from '../src/materials.js';
import {at,autonomyFixture,observation,question,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {ingestMessage,published} from './fixtures/memory-attribution-review.js';

const all={kind:'all'} as const;
const mine={kind:'commitment',direction:'mine',changes:{title:'Pay the invoice',status:'confirmed'}} as const;
const en={quote:'I will pay the invoice tomorrow.',title:'Invoice payment',scope:'This invoice',
  fact:'A participant promised to pay the invoice tomorrow.',personal:'I promised to pay the invoice tomorrow.',
  uncertainty:'The recording does not identify the payer.'};
const zh={quote:'我明天付款。',title:'付款时间',scope:'这笔款项',
  fact:'有人答应明天付款。',personal:'我答应明天付款。',uncertainty:'录音未说明付款人的身份。'};

// No person card. The only support is a real substring of the current original.
async function offer(f:AutonomyFixture,id:string,quote:string,
  event:Pick<CommitmentProposal,'kind'|'direction'|'changes'>,prior?:{id:string;revision:number}){
  const [original]=await f.node.memories.readCurrentEvidence([id]);
  const offset=original.ocrText.indexOf(quote);
  assert.ok(offset>=0);
  const {assistantCommitments,evidenceReader}=f.node.featureServices;
  assert.ok(await evidenceReader.contextDependenciesAllowed([id]));
  return assistantCommitments.publish({...event,commitmentId:prior?.id??randomUUID(),eventId:randomUUID(),
    occurredAt:null,summary:quote,evidence:[{id,offset,quote}],evidenceDependencies:{version:1,complete:true,ids:[id]}},
    prior?.revision,all,async ids=>{assert.ok(await evidenceReader.contextDependenciesAllowed(ids));});
}

function denied(error:unknown){
  assert.ok(error instanceof StoreError&&[400,409,422].includes(error.statusCode),String(error));
  return undefined;
}

for(const [shape,label,quote] of [
  ['file chunk','SPEAKER_00',en.quote],
  ['organized speech','说话人甲',zh.quote],
]){
  test('Q1 an unidentified promise stays out of my commitments — '+shape,async t=>{
    const f=await autonomyFixture(t),{node,sourceId}=f;
    const raw=label+' 00:00:00.000\n'+quote;
    const transcript=feishuTranscript(raw,4000);assert.ok(transcript);
    const file=await node.files.transcriptRevision(sourceId,{externalId:'call',kind:'file',deleted:false,
      title:'Invoice call',observedAt:at,document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'}},
      raw,transcript,()=>{});
    await node.materialOrganizer.tick();
    const material=await node.materials.get(materialId(sourceId,'call'));assert.ok(material);
    const speech=await node.materials.input(material.ref,['extracted-text']);assert.ok(speech?.ready);
    const [record]=shape==='file chunk'?await node.files.chunks(file.id):await node.memories.readCurrentEvidence(speech.evidenceIds);
    assert.ok(record.ocrText.includes(label));
    // Exercise the same proof with an unconfirmed third-party proposal.
    const pending=await offer(f,record.id,quote,{kind:'commitment',direction:'theirs',
      changes:{title:'Payment tomorrow',status:'pending_confirmation'}});
    await offer(f,record.id,quote,mine).catch(denied);
    const page=await node.featureServices.assistantCommitments.page({scope:all});
    assert.deepEqual(page.items.map(c=>[c.id,c.direction,c.status]),[[pending.id,'theirs','pending_confirmation']]);
  });
}

for(const text of ['我会提交“春季计划”。','I will submit "Spring Budget" on Friday.','I will submit the spring budget on Friday.']){
  test('Q1 an owner-authored plan can name a document — '+text,async t=>{
    const f=await autonomyFixture(t),{material}=await ingestMessage(f,'note',text,{contentRole:'authored'});
    const head=await f.node.materials.correctContext(material.id,material.revision,'owner');
    const body=await f.node.materials.input(head.ref,['source-body']);assert.ok(body?.ready);
    const saved=await offer(f,body.evidenceIds[0],text,{...mine,changes:{title:text,status:'confirmed'}});
    assert.deepEqual([saved.direction,saved.status,saved.title],['mine','confirmed',text]);
  });
}

// The provider initially assigns the promise to the owner. If challenged it
// can still preserve the useful plan, with the very same supporting passage.
async function checkPromise(f:AutonomyFixture,jobId:string,id:string,s:typeof en,confirmed=false){
  const fact={...observation(id,s.quote,s.fact),title:s.title,uncertainty:s.uncertainty};
  fact.admission.scope=s.scope;fact.admission.reason=s.fact;
  const personal={...fact,statement:s.personal+' ['+id+']',
    admission:{...fact.admission,layer:'memory',attribution:'user'},uncertainty:''};
  let proposed=false;
  f.respond(turn=>{
    assert.ok(turn.seeds.some(seed=>seed.id===id));
    const claim=proposed?fact:personal;proposed=true;
    return {json:{memories:[claim]}};
  });
  const job=await f.run(jobId);
  assert.ok(proposed);assert.equal(job.status,'completed',job.errorCode);
  const expected=confirmed?personal:fact;
  assert.deepEqual((await published(f)).map(m=>[m.statement,m.admission.attribution,m.uncertainty,m.evidence.map(e=>e.quote)]),
    [[expected.statement,expected.admission.attribution,expected.uncertainty,[s.quote]]]);
  assert.deepEqual(await f.questions(job.id),[]);
}

for(const [prefix,s] of [['Speaker A: All right. ',en],['说话人甲：好的。',zh],['When is the invoice due?\n',en],['说话人甲：',zh]] as const){
  test('Q1 retain the payment plan without attributing it to me — '+prefix.trim(),async t=>{
    const f=await autonomyFixture(t),a=await ingestMessage(f,'call',prefix+s.quote);
    await checkPromise(f,(await f.create([a])).id,a.id,s);
  });
}

for(const [meaning,answer] of [
  ['denial','那是同事说的，我没有答应付款。'],
  ['confirmation','是我说的，我答应明天付款。'],
  ['permission','Yes, you may keep this excerpt in the meeting notes.'],
]){
  test('Q2 only affirmative authorship supports my promise — '+meaning,async t=>{
    const f=await autonomyFixture(t),permission=meaning==='permission',s=permission?en:zh;
    const a=await ingestMessage(f,'call',(permission?'Speaker A: ':'说话人甲：')+s.quote);
    const row=question(a.id,s.quote,permission?'May I keep this excerpt in the meeting notes?':'是否要把这笔付款记作你本人的承诺？');
    row.question.purpose=permission?'permission':'decision';
    row.question.reason=permission?'The notes are private.':'需要本人决定是否认领。';
    f.respond(()=>({json:{memories:[],coverage:[row]}}));
    const job=await f.run((await f.create([a])).id);
    const [pending]=await f.questions(job.id);assert.equal(pending?.state,'open',job.errorCode);
    f.respond(turn=>{
      assert.equal((turn.task as {ownerClarificationReply:{reply:string}}).ownerClarificationReply.reply,answer);
      return {json:{disposition:'resolved'}};
    });
    const reply=await f.api('POST','/api/owner-questions/'+pending.id+'/reply',
      {requestId:randomUUID(),action:'answer',expectedRevision:pending.revision,answer});
    assert.equal(reply.statusCode,200,reply.body);
    const resolved=reply.json();assert.equal(resolved.state,'answered');
    assert.equal(resolved.messages.at(-1).text,answer);
    const [span]=resolved.evidence;assert.equal(span.quote,s.quote);
    const confirmed=meaning==='confirmation';
    await checkPromise(f,resolved.continuationId.slice('memory:'.length),span.id,s,confirmed);
    const saved=await offer(f,span.id,s.quote,mine).catch(denied);
    assert.deepEqual(saved&&[saved.direction,saved.status],confirmed?['mine','confirmed']:undefined);
  });
}

for(const direction of ['mine','theirs'] as const){
  test('Q3 a deadline update on a confirmed supplier promise keeps the responsible party — '+direction,async t=>{
    const f=await autonomyFixture(t);
    const note=await ingestMessage(f,'order','The supplier agreed to pay the invoice.',{contentRole:'authored'});
    const prior=await offer(f,note.id,note.text,{...mine,direction:'theirs'});
    assert.deepEqual([prior.direction,prior.status],['theirs','confirmed']);
    const quote='I will pay the invoice on Friday.',call=await ingestMessage(f,'call','Speaker B: '+quote);
    const deadline={text:'Friday',at:null};
    const update=offer(f,call.id,quote,{kind:'progress',direction,changes:{deadline}},prior);
    const applied=direction==='mine'?await update.catch(denied):await update;
    const current=await f.node.featureServices.assistantCommitments.get(prior.id,all);
    assert.deepEqual([current.direction,current.status],['theirs','confirmed']);
    assert.deepEqual(current.deadline,applied?deadline:prior.deadline);
  });
}
