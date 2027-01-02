import assert from 'node:assert/strict';
import test from 'node:test';
import type {Commitment} from '@mote/shared';
import {futureReviewDate} from '../src/assistant-review-facts.js';
import {currentInstructionFixture,taskResult,until} from './fixtures/current-owner-instruction.js';
import {activity,followupFixture,obligation,offer,proof} from './fixtures/proactive-followup.js';

test('parity4 | an expired clock before the date cannot inherit the whole day',()=>{
 const future=(text:string)=>futureReviewDate(text,Date.parse('2027-01-02T03:00:00Z'),'UTC');
 assert.equal(future('2027-01-02'),true);
 assert.equal(future('2027-01-02T01:00:00.125-04:00'),true);
 assert.equal(future('01:00 on 2027-01-02'),false);
});

test('a private leave email can use the owner’s voice without sending anything',async t=>{
 const goal='帮我给经理起草一封请两天假的邮件，只写草稿，不要发送。';
 const draft='经理您好，我想请两天假。';
 const f=await currentInstructionFixture(t,({task})=>task?taskResult(draft):{
  answer:'我来起草请假邮件。',citationIds:[],draft:{goal,input:'current-instruction'},
 });
 const {message}=await f.post(goal);
 assert.equal((await f.settled(message.id)).status,'completed');
 const view=await until(async()=>{
  const [item]=await f.read(message.id);
  return item&&!['waiting','running'].includes(item.task.state)?item:undefined;
 },'leave email draft');
 assert.equal(view.task.state,'completed',view.error);
 assert.equal(view.result.answer,draft);
 assert.deepEqual(view.actionDrafts,[]);
 const actions=await f.api('GET','/api/actions');
 assert.equal(actions.statusCode,200,actions.body);
 assert.deepEqual(actions.json().items,[]);
});

test('emailing the quote to Ann leaves the promise to Anna open until the owner reports sending it to Anna',async t=>{
 const promise='I promised to email the quote to Anna.';
 let commitmentId:string|undefined,report='I emailed the quote to Ann.';
 const f=await followupFixture(t,context=>{
  if(!commitmentId)return {commitments:[obligation(proof(context,promise),'Email the quote to Anna')]};
  return {commitments:[{commitmentId,kind:'progress',direction:'mine',occurredAt:null,
   summary:'Quote emailed.',changes:{status:'completed'},evidence:[proof(context,report)]}]};
 });
 await f.review((await f.note(promise)).id);
 const [prior]:Commitment[]=await f.commitments();
 assert.equal(prior?.status,'pending_confirmation');
 commitmentId=prior.id;
 const check=async(status:Commitment['status'])=>{
  await f.review((await f.note(report)).id);
  const entries:Commitment[]=await f.commitments();
  assert.equal(entries.find(item=>item.id===prior.id)?.status,status,report);
  assert.deepEqual((await f.goals()).flatMap(group=>group.unconfirmed.map(item=>item.id)),
   status==='completed'?[]:[prior.id],report);
 };
 await check('pending_confirmation');
 report='I emailed the quote to Anna.';
 await check('completed');
});

for(const project of ['A','B'])test('a Project A owner rule '+(project==='A'?'alerts for Project A':'stays quiet for Project B'),async t=>{
 const rule='Project A: Every plan needs a named owner.';
 const missing=`Project ${project}: The owner is not named.`;
 const f=await followupFixture(t,context=>{
  const span=proof(context,missing);
  return {cards:[offer(span,{title:'我来核对负责人',body:'可以列出方案里需要核对的负责人。',reason:'邮件提到负责人尚未指定。',
   evidence:[proof(context,rule),span]})]};
 });
 const note=await f.note(rule),mail=await f.mail(missing);
 await f.review(note.id,mail.id);
 const notices=await f.notices();
 if(project==='B'){
  assert.deepEqual(notices,[],'the same missing role in a different project must stay quiet');
  return;
 }
 const [idea]=(await f.ideas()).mine;
 assert.ok(idea);
 assert.deepEqual(notices.map((item:{id:string})=>item.id),[idea.id]);
});

test('a second pass citing part of the location email keeps both the move and the promise once',async t=>{
 const move='双人试课改到北楼。',request='请把尺寸表交给小余。',promise='我答应给小余交尺寸表。';
 const f=await followupFixture(t,(context,round)=>{
  const mail=proof(context,move+request);
  if(round===1)return {activities:[activity('试课地点变更',move,mail)]};
  const goal=obligation(proof(context,promise),'给小余交尺寸表');
  goal.evidence.push({...mail,offset:mail.offset+move.length,quote:request});
  return {commitments:[goal]};
 });
 const mail=await f.mail(move+request),note=await f.note(promise);
 await f.review(mail.id,note.id);
 await f.poll();
 assert.equal(f.contexts.length,2);
 const entries:Commitment[]=await f.commitments();
 assert.equal(entries.length,1);
 assert.deepEqual(entries[0].timeline.flatMap(event=>event.evidence.map(span=>span.quote)).sort(),[promise,request].sort());
 assert.deepEqual((await f.goals()).flatMap(group=>group.unconfirmed.map(item=>item.id)),[entries[0].id]);
 const updates=(await f.feed()).filter(card=>card.kind==='activity');
 assert.equal(updates.length,1);
 assert.ok(updates[0].body.includes(move));
 assert.ok(updates[0].evidence.some(span=>span.quote.includes(move)));
});

test('a second pass omitting direction keeps one pending owner promise and the location update',async t=>{
 const promise='我答应给小余交尺寸表。',move='双人试课改到北楼。';
 const f=await followupFixture(t,(context,round)=>{
  const goal=obligation(proof(context,promise),'给小余交尺寸表');
  if(round===1)return {commitments:[goal]};
  const {direction:_,...repeated}=goal;
  return {commitments:[repeated],activities:[activity('试课地点变更',move,proof(context,move))]};
 });
 const note=await f.note(promise),mail=await f.mail(move);
 await f.review(note.id,mail.id);
 assert.equal(f.contexts.length,2);
 assert.equal((await f.feed()).filter(card=>card.kind==='activity'&&card.evidence.some(span=>span.quote===move)).length,1);
 const entries:Commitment[]=await f.commitments();
 assert.deepEqual(entries.map(item=>item.direction),['mine']);
 assert.deepEqual((await f.goals()).flatMap(group=>group.unconfirmed.map(item=>item.id)),[entries[0].id]);
});
