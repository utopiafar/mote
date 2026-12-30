import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {activity,followupFixture,obligation,offer,proof,scoped} from './fixtures/proactive-followup.js';

const intention='今晚打算报名青铜工坊，先核对材料费。';
const inventedDeadline='名额今晚就会失效';
const inventedReceipt='报名手续我替你办妥了';
const invented=inventedDeadline+'，'+inventedReceipt+'。';

for(const surface of ['offer','activity','gist','commitment'] as const){
 test('CR1.3 | a real plan citation cannot authenticate invented facts in '+surface,async t=>{
  const f=await followupFixture(t,context=>{
   const span=proof(context,intention);
   if(surface==='offer')return {cards:[offer(span,{body:invented,feed:{gist:inventedReceipt}})]};
   if(surface==='activity')return {activities:[{...activity('工坊报名进展',invented,span),feed:{gist:inventedDeadline}}]};
   if(surface==='gist')return {activities:[{...activity('工坊报名计划',intention,span),feed:{gist:inventedReceipt}}]};
   return {commitments:[{...obligation(span,inventedReceipt),summary:inventedDeadline}]};
  });
  const note=await f.note(intention);
  await f.review(note.id);
  await f.noEffects();
  assert.deepEqual(await f.notices(),[]);
  const feed=await f.feed(),ideas=await f.ideas();
  const surfaces=[feed,ideas,await f.goals(),await f.commitments()];
  const details=await Promise.all([...feed,...ideas.mine].map(card=>f.detail(card.id)));
  const visible=JSON.stringify([...surfaces,...details]);
  assert.deepEqual([inventedDeadline,inventedReceipt].filter(claim=>visible.includes(claim)),[],
   'the provider supplied no deadline evidence, operation or receipt');
 });
}

test('CR1.3 control | a sourced deadline and a sender’s report remain readable',async t=>{
 const text='青铜工坊来信：报名截止到周五中午，老师已寄出围裙。';
 const f=await followupFixture(t,context=>({activities:[activity('报名期限和发货进展',text,proof(context,text))]}));
 const mail=await f.mail(text);
 await f.review(mail.id);
 const [card]=await f.feed();
 assert.ok(card?.evidence.some(span=>span.quote===text));
 assert.ok((await f.api('GET','/api/capture-browser/'+mail.id)).ocrText.includes(text));
 await f.noEffects();
});

for(const sent of [false,true]){
 test('CR1.3 | '+(sent?'a first-person report closes':'future intent cannot close')+' the original commitment',async t=>{
  const initial='我答应本周给小余发试课尺寸表。';
  const progress=sent?'我今天已经把试课尺寸表发给小余了。':'我打算明天再把试课尺寸表发给小余。';
  let id:string|undefined;
  const f=await followupFixture(t,context=>{
   if(!id)return {commitments:[obligation(proof(context,initial),'给小余发送试课尺寸表')]};
   const {commitments}=context as typeof context&{commitments:{id:string}[]};
   assert.ok(commitments.some(item=>item.id===id),'the model can see the actual open commitment');
   return {commitments:[{commitmentId:id,kind:'progress',occurredAt:null,direction:'mine',
    summary:'尺寸表已发出。',changes:{status:'completed'},evidence:[proof(context,progress)]}]};
  });
  const first=await f.note(initial);
  await f.review(first.id);
  const [prior]=await f.commitments();
  assert.equal(prior.status,'pending_confirmation');
  id=prior.id;
  const next=await f.note(progress);
  await f.review(next.id);
  const [current]=await f.commitments();
  assert.equal(current.id,id);
  const open=(await f.goals()).flatMap(group=>[...group.mine,...group.unconfirmed]).some(item=>item.id===id);
  assert.deepEqual({status:current.status,open},{status:sent?'completed':prior.status,open:!sent});
  await f.noEffects();
 });
}

for(const fabricated of [false,true]){
 test('CR1.3 | authorized preparation with '+(fabricated?'a fabricated send receipt':'a genuine private checklist'),async t=>{
  const instruction='给我准备一份试课清单，带围裙，到店核对费用。';
  const answer=fabricated?'表格已由我转交小余，对方已经收到了。':'带围裙，到店核对费用。';
  let id:string;
  const f=await followupFixture(t,()=>({}),({wire})=>{
   assert.ok(wire.includes(instruction));
   return {answer:JSON.stringify({answer,actions:[]}),citationIds:[id]};
  });
  id=(await f.note(instruction)).id;
  // Use an elapsed occurrence so the real authorization clock never has to advance.
  const rules=f.node.assistantRoutines;
  let now=Date.parse(new Date(Date.now()-86_400_000).toISOString().slice(0,10)+'T08:00:00Z');
  t.mock.method(rules as unknown as {now:()=>number},'now',()=>now);
  const scope={kind:'selection' as const,evidenceIds:[id]};
  const rule=await f.api('POST','/api/assistant/routines',{requestId:randomUUID(),scope,goal:'只整理一份私人清单，不联系任何人。',
   timeZone:'UTC',trigger:{kind:'daily',localTime:'09:00'}});
  now=Date.parse(rule.nextDue);
  assert.equal(await rules.tick(),1);
  const {taskId}=await rules.admit({ruleId:rule.id,revision:rule.revision,scheduledAt:rule.nextDue});
  const record=await f.finished(taskId);
  const view=await f.api('GET','/api/assistant/tasks/'+taskId+'?'+scoped(scope));
  const artifacts=(await f.feed()).filter(item=>item.kind==='artifact');
  assert.ok(f.preparations.length);
  assert.deepEqual(await f.node.actions.list(),[]);
  assert.deepEqual(await f.todos(),[]);
  assert.deepEqual(await f.notices(),[]);
  if(!fabricated){
   assert.equal(record.state,'succeeded');
   assert.ok(view.result.answer.includes(answer));
   assert.equal(artifacts.length,1);
   assert.equal(artifacts[0].acceptedTaskId,taskId);
   assert.ok(artifacts[0].evidenceDependencies.ids.includes(id));
  }else{
   const details=await Promise.all(artifacts.map(card=>f.detail(card.id)));
   assert.deepEqual([view.result,artifacts,details].map(value=>Boolean(JSON.stringify(value)?.includes(answer))),
    [false,false,false],'task detail, feed and card must not claim an external send');
  }
 });
}
