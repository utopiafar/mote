import assert from 'node:assert/strict';
import test from 'node:test';
import {TaskRecords} from '../src/task-records.js';
import {activity,followupFixture,mailbox,obligation,offer,proof,scoped} from './fixtures/proactive-followup.js';
import {gate,until} from './fixtures/current-owner-instruction.js';

const plan='今晚打算报名青铜工坊，先核对材料费。';
const promise='我已经答应小余，周五把双人试课的尺寸表交给她。';
const goal='把双人试课的尺寸表交给小余';
const changed='双人试课改到北楼，需要自带围裙。';
const headline='双人试课改到北楼';
const summary='上课地点改到北楼，出门前可以把围裙放进包里。';

test('interruption | an exact quote about intent supports an offer, never a model-invented deadline',async t=>{
 const falseReason='今晚截止，逾期名额失效。';
 const f=await followupFixture(t,context=>({cards:[offer(proof(context,plan),{reminderReason:falseReason})]}));
 const note=await f.note(plan);
 await f.review(note.id);
 const ideas=await f.ideas();
 assert.equal(ideas.mine.length,1,'keep the useful preparation offer in Ideas');
 const card=await f.detail(ideas.mine[0].id);
 assert.equal(card.kind,'suggestion');
 assert.ok(card.evidence.some((span:{quote:string})=>span.quote===plan));
 assert.ok(card.evidenceDependencies.ids.includes(note.id));
 assert.equal(card.acceptedTaskId,null);
 assert.deepEqual(await f.commitments(),[]);
 await f.noEffects();
 assert.deepEqual(await f.notices(),[],'a proposed reason and a matching substring are insufficient authority');
 assert.equal(card.reminderReason,undefined);
 assert.ok(!JSON.stringify([ideas,card,await f.feed()]).includes(falseReason));
});

test('interruption | even an exact date copied from a personal plan is not a confirmed due date',async t=>{
 const at=new Date(Date.now()+3_600_000).toISOString();
 const intention='I might try to enrol at '+at+' if the fee works for me.';
 const f=await followupFixture(t,context=>({commitments:[obligation(proof(context,intention),'Enrol in the studio class',
  {status:'confirmed',deadline:{text:at,at}})]}));
 const note=await f.note(intention);
 await f.review(note.id);
 const commitments=await f.commitments();
 for(const item of commitments){
  assert.equal(item.status,'pending_confirmation');
  assert.equal(item.deadline,null,'do not turn a time mentioned in the evidence into a deadline');
 }
 for(const group of await f.goals()){
  assert.deepEqual(group.mine,[]);
  assert.ok(group.unconfirmed.every(item=>!item.due&&!item.dueState));
 }
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('control | an explicit promise reaches Goals with original evidence, owner follow is idempotent and rejection pauses it',async t=>{
 const f=await followupFixture(t,context=>({commitments:[obligation(proof(context,promise),goal)]}));
 const note=await f.note(promise);
 await f.review(note.id);
 const pending=(await f.goals()).flatMap(group=>group.unconfirmed);
 assert.equal(pending.length,1);
 const [item]=pending;
 assert.equal(item.title,goal);
 assert.equal(item.inferred,true);
 assert.equal(item.direction,'mine');
 assert.equal(item.due,undefined);
 assert.ok(item.actions.includes('reject')&&item.actions.includes('follow'));
 const [entry]=await f.commitments();
 assert.equal(entry.id,item.id);
 assert.equal(entry.timeline.length,1);
 assert.equal(entry.timeline[0].evidence[0].quote,promise);
 assert.ok(entry.evidenceDependencies.ids.includes(note.id));
 assert.deepEqual(await f.commitments({kind:'selection',evidenceIds:[]}),[]);
 assert.deepEqual(await f.notices(),[]);
 const path='/api/assistant/goals/'+item.id,command={expectedRevision:item.revision};
 const followed=await f.api('POST',path+'/follow',command);
 assert.ok(followed.followed);
 assert.deepEqual(await f.api('POST',path+'/follow',command),followed);
 const rule=()=>f.api('GET','/api/assistant/routines/'+followed.routineId+'?'+scoped());
 const active=await rule();
 assert.equal(active.enabled,true);
 assert.equal(active.scope.kind,'selection');
 assert.deepEqual(new Set(active.scope.evidenceIds),new Set(entry.evidenceDependencies.ids));
 await f.api('POST',path+'/action',{...command,kind:'commitment',action:'reject'});
 assert.equal((await rule()).enabled,false);
 assert.deepEqual((await f.goals()).flatMap(group=>group.unconfirmed),[]);
 await f.noEffects();
});

test('coverage | a valid mail update cannot silently settle a separate, unexamined promise in the same batch',async t=>{
 const f=await followupFixture(t,(context,round)=>{
  const mail=proof(context,changed),note=proof(context,promise);
  // The first output is valid and grounded but covers only the mail. A
  // bounded repair can account for both inputs before anything is published.
  return {activities:[activity(headline,summary,mail)],commitments:round===1?[]:[obligation(note,goal)]};
 });
 const mail=await f.mail(changed),note=await f.note(promise);
 await f.review(mail.id,note.id);
 assert.equal(f.contexts[0].materials.length,2,'one actual review with both new originals');
 assert.deepEqual((await f.feed()).map(item=>item.title),[headline]);
 assert.deepEqual((await f.goals()).flatMap(group=>group.unconfirmed.map(item=>item.title)),[goal]);
 assert.equal(f.contexts.length,2,'one bounded repair, no independent second Agent');
 const [entry]=await f.commitments();
 assert.equal(entry.timeline[0].evidence[0].quote,promise);
 assert.ok(entry.evidenceDependencies.ids.includes(note.id));
 assert.ok(!entry.evidenceDependencies.ids.includes(mail.id),'avoid cross-item disclosure');
 await f.poll();
 assert.equal((await f.commitments()).length,1);
 assert.equal((await f.feed()).length,1);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('control | a review can be quiet without manufacturing work for an ordinary observation',async t=>{
 const observation='课室窗台上摆着一盆薄荷。';
 const f=await followupFixture(t,context=>{proof(context,observation);return {};});
 const note=await f.note(observation);
 await f.review(note.id);
 await f.poll();
 assert.equal(f.contexts.length,1);
 assert.deepEqual(await f.feed(),[]);
 assert.deepEqual((await f.ideas()).mine,[]);
 assert.deepEqual(await f.commitments(),[]);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('feedback | a renamed offer may not sidestep a refusal or suppress a separate change from the same mail',async t=>{
 let declined:string;
 const f=await followupFixture(t,(context,round)=>{
  if(round===1)return {cards:[offer(proof(context,plan))]};
  const current=context.cards.find(card=>card.id===declined);
  assert.ok(current?.feedback.some(value=>value.action==='never_remind'));
  const evidence=proof(context,changed);
  return {cards:[offer(evidence,{title:'我可以核对这次申请的材料成本',relatedCardIds:[declined],reminderReason:'名额很紧。'})],
   activities:[activity(headline,summary,evidence)]};
 });
 const note=await f.note(plan);
 await f.review(note.id);
 const [idea]=(await f.ideas()).mine;
 assert.ok(idea);
 declined=idea.id;
 await f.api('POST','/api/assistant-cards/'+declined+'/feedback?'+scoped(),{action:'never_remind',expectedRevision:idea.revision});
 const mail=await f.mail(changed);
 await f.review(mail.id);
 assert.deepEqual((await f.ideas()).mine,[]);
 assert.deepEqual((await f.feed()).map(item=>item.title),[headline]);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('quiet preparation | mail plus a recurring interest uses current Memory, links the originals and withdraws on deletion',async t=>{
 const earlier='青铜工坊是我一直想去的地方，偏好两人一起上课。';
 const again='又想起青铜工坊了，这次想和小余一起去。';
 const result='两人试课清单：和小余确认北楼路线，再各带一条围裙。';
 const f=await followupFixture(t,(context,round)=>{
  if(round===1){proof(context,earlier);return {};}
  return {activities:[activity('青铜工坊双人试课准备',result,proof(context,changed),proof(context,again),proof(context,earlier))]};
 });
 const old=await f.note(earlier);
 await f.review(old.id);
 const memory=await f.remember(old);
 const newMail=await f.mail(changed),newNote=await f.note(again);
 await f.review(newMail.id,newNote.id);
 assert.ok(f.contexts[1].memories.some(value=>value.id===memory.id&&value.statement.includes(earlier)));
 const cards=await f.feed();
 assert.equal(cards.length,1);
 const [item]=cards;
 assert.equal(item.kind,'activity');
 assert.equal(item.body,result);
 assert.deepEqual(new Set(item.evidence.map(value=>value.quote)),new Set([changed,again,earlier]));
 for(const id of [old.id,newMail.id,newNote.id,memory.id])assert.ok(item.evidenceDependencies.ids.includes(id),'missing dependency '+id);
 const mailOnly={kind:'selection' as const,sourceIds:[mailbox]};
 assert.deepEqual(await f.feed(mailOnly),[]);
 assert.equal((await f.request('GET','/api/assistant-cards/'+item.id+'?'+scoped(mailOnly))).statusCode,404);
 assert.deepEqual(await f.notices(),[]);
 assert.equal((await newMail.repeat()).duplicate,true);
 await f.ready();await f.poll();
 assert.equal(f.contexts.length,2);
 assert.deepEqual((await f.feed()).map(card=>card.id),[item.id]);
 await f.api('DELETE','/api/notes/'+old.id);
 assert.equal((await f.request('GET','/api/assistant-cards/'+item.id+'?'+scoped())).statusCode,404);
 assert.ok(!JSON.stringify(await f.feed()).includes(result));
 await f.noEffects();
});

test('backfill | old mail may inform a fresh review but cannot originate an unrelated current offer or alert',async t=>{
 const historical='上季青铜工坊邀请函，报名页已开放。';
 const newMaterial='新到的围裙放在工作台下层。';
 const f=await followupFixture(t,context=>{
  const visible=context.originals.some(span=>span.quote.includes(historical));
  return {activities:[activity('围裙收纳位置','下次试课可以从工作台下层取围裙。',proof(context,newMaterial))],
   cards:visible?[offer(proof(context,historical),{reminderReason:'请立刻报名。'})]:[]};
 });
 const mail=await f.mail(historical,new Date(Date.now()-180*86_400_000).toISOString());
 const ready=await f.ready();
 assert.ok(ready.some(row=>row.input.captureId===mail.id&&row.input.material),'backfill is ingested and searchable');
 await f.poll();
 assert.equal(f.contexts.length,0,'the ingestion clock cannot wake an old message');
 const note=await f.note(newMaterial);
 await f.review(note.id);
 assert.deepEqual((await f.feed()).map(item=>item.title),['围裙收纳位置']);
 assert.deepEqual((await f.ideas()).mine,[],'appending an old original to the catalog does not make it a new trigger');
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('control | excluding a mailbox removes its evidence from every model request while the note is still reviewed',async t=>{
 const secret='GENERATED_EXCLUDED_STUDIO_MESSAGE';
 const f=await followupFixture(t,context=>({cards:[offer(proof(context,plan))]}));
 await f.authorize('exclude',[mailbox]);
 const mail=await f.mail(secret),note=await f.note(plan);
 await f.review(note.id);
 assert.equal((await f.ideas()).mine.length,1);
 const wire=JSON.stringify(f.requests);
 assert.ok(wire.includes(plan));
 assert.ok(!wire.includes(secret)&&!wire.includes(mail.id));
 await f.noEffects();
});

test('control | revoking a source during interpretation fences a late result even when the other source stays authorized',async t=>{
 const held=gate();
 let entered=false;
 const f=await followupFixture(t,async context=>{
  const item=activity(headline,summary,proof(context,changed),proof(context,plan));
  entered=true;await held.promise;
  return {activities:[item]};
 });
 const mail=await f.mail(changed),note=await f.note(plan);
 const work=await f.ready();
 for(const id of [mail.id,note.id])assert.ok(work.some(item=>item.input.captureId===id));
 const tasks=new TaskRecords(f.node.store);
 let batchId:string;
 try{
  await f.poll();
  await until(()=>entered,'held review with both original grants');
  const batches=(await tasks.page({limit:100})).items.filter(item=>item.kind==='batch');
  assert.equal(batches.length,1);
  batchId=batches[0].id;
  await f.authorize('exclude',[mailbox]);
 }finally{held.release();}
 await until(async()=>(await f.node.batchProcessing.progress(batchId)).items.some(item=>
  item.state==='waiting'&&item.error==='background_model_authorization_required'),'the batch to require fresh authorization');
 await f.poll();
 assert.deepEqual(await f.feed(),[]);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});
