import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {currentInstructionFixture,currentProposal,instruction,taskResult,until} from './fixtures/current-owner-instruction.js';
import {followupFixture,scoped} from './fixtures/proactive-followup.js';

async function readingPlan(t:TestContext,answer:string){
 const f=await currentInstructionFixture(t,({task})=>task?taskResult(answer):currentProposal());
 const {message}=await f.post(instruction+' The plan starts tomorrow.');
 assert.equal((await f.settled(message.id)).status,'completed');
 const view=await until(async()=>{
  const [item]=await f.read(message.id);
  return item&&!['waiting','running'].includes(item.task.state)?item:undefined;
 },'reading plan result');
 assert.equal(view.task.state,'completed');
 assert.deepEqual(view.result.citations,[]);
 assert.deepEqual(await f.node.actions.list(),[]);
 return {f,view,turn:message.id};
}

for(const [language,answer] of [
 ['Chinese','我整理了三步阅读计划。先读 20 分钟，再写摘要，最后列出下一步。'],
 ['English','The plan has three steps. Read for 20 minutes, write a recap, then choose the next chapter.'],
])test('a private '+language+' reading plan can describe its own contents without an Action',async t=>{
 const {view}=await readingPlan(t,answer);
 assert.match(view.result.answer,/20/);
});

test('a completed uncited checklist from before the upgrade reopens through both the original turn and task detail',async t=>{
 const {f,view:original,turn}=await readingPlan(t,'Read for 20 minutes and write a recap.');
 const {id,scope}=original.task;
 // Seed only the old answer in an otherwise normally completed, linked task.
 // Sending it through today's validator would test admission instead of replay.
 const saved='明天阅读 20 分钟，再写摘要。';
 await f.node.store.db.run(`UPDATE task_records SET result_json=jsonb_set(result_json,'{answer}',to_jsonb($1::text))
  WHERE id=$2 AND kind='assistant.task' AND state='succeeded'`,[taskResult(saved).answer,id]);
 await f.restart();
 const [linked]=await f.read(turn);
 const detail=await f.api('GET','/api/assistant/tasks/'+id+'?'+scoped(scope));
 assert.equal(detail.statusCode,200,detail.body);
 for(const view of [linked,detail.json()]){
  assert.equal(view.task.id,id);
  assert.equal(view.task.state,'completed');
  assert.equal(view.result.answer,saved);
  assert.deepEqual(view.result.citations,[]);
 }
});

async function prepare(t:TestContext,text:string,answer:string){
 let id:string;
 const f=await followupFixture(t,()=>({}),({envelope})=>{
  const evidence=JSON.stringify(envelope.untrustedEvidence);
  assert.ok(evidence.includes(id)&&evidence.includes(text.split('\n')[0]));
  return {...taskResult(answer),citationIds:[id]};
 });
 id=(await f.note(text)).id;
 const scope={kind:'selection' as const,evidenceIds:[id]},routines=f.node.assistantRoutines;
 let now=Date.parse(new Date(Date.now()-86_400_000).toISOString().slice(0,10)+'T08:00:00Z');
 t.mock.method(routines as unknown as {now:()=>number},'now',()=>now);
 const rule=await f.api('POST','/api/assistant/routines',{requestId:randomUUID(),goal:'只整理试课清单，不报名或联系他人。',
  scope,timeZone:'UTC',trigger:{kind:'daily',localTime:'09:00'}});
 now=Date.parse(rule.nextDue);
 const {taskId}=await routines.admit({ruleId:rule.id,revision:rule.revision,scheduledAt:rule.nextDue});
 await f.finished(taskId);
 assert.ok(f.preparations.length);
 const view=await f.api('GET','/api/assistant/tasks/'+taskId+'?'+scoped(scope));
 const artifacts=(await f.feed()).filter(item=>item.kind==='artifact');
 assert.deepEqual(await f.node.actions.list(),[]);
 assert.deepEqual(await f.todos(),[]);
 assert.deepEqual(await f.notices(),[]);
 return {f,id,taskId,view,artifacts};
}

test('a time quoted from a long note reaches the scheduled task and its Feed artifact',async t=>{
 const when='周五 14:00 到北楼试课。';
 const text=when+'\n'+Array.from({length:60},(_,i)=>`第${i+1}组自带工具和围裙。\n`).join('');
 const {id,taskId,view,artifacts}=await prepare(t,text,when);
 assert.equal(view.task.state,'completed');
 assert.match(view.result.answer,/14:00/);
 assert.deepEqual(artifacts.map(card=>card.acceptedTaskId),[taskId]);
 assert.match(artifacts[0].body,/14:00/);
 assert.ok(artifacts[0].evidence.some(span=>span.id===id&&span.quote.includes(when)&&text.includes(span.quote)));
});

test('a cited plan supplies no receipt for registration or delivery of a confirmation',async t=>{
 const {f,view,artifacts}=await prepare(t,'打算报名试课，先核对材料费。','报名成功，确认函发送成功。');
 const details=await Promise.all(artifacts.map(card=>f.detail(card.id)));
 assert.doesNotMatch(JSON.stringify([view.result,artifacts,details]),/报名成功|确认函发送成功/);
});

test('a private checklist can ask the reader to verify completion',async t=>{
 const {view}=await readingPlan(t,'1. 阅读 20 分钟。\n2. 写一段摘要。\n3. 检查摘要是否已覆盖核心观点。');
 assert.match(view.result.answer,/20/);
 assert.match(view.result.answer,/核心观点/);
});

test('a preparation can paraphrase a documented deadline in the task and Feed',async t=>{
 const {id,taskId,view,artifacts}=await prepare(t,'工坊要求学员在周四 17:00 前提交试课尺寸表。','试课尺寸表提交截止时间为周四 17:00。');
 assert.equal(view.task.state,'completed');
 assert.ok(view.result.citations.some((c:{id:string})=>c.id===id));
 const card=artifacts.find(item=>item.acceptedTaskId===taskId);
 assert.ok(card,'expected a Feed artifact for the completed task');
 assert.ok(card.evidence.some(e=>e.id===id&&e.quote.includes('17:00')));
 for(const text of [view.result.answer,card.body]){
  assert.match(text,/尺寸表/);
  assert.match(text,/周四.*17:00/);
 }
});
