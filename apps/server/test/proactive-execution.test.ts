import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {TaskRecords} from '../src/task-records.js';
import {currentOwnerCalendarFixture} from './fixtures/current-owner-calendar.js';
import {until} from './fixtures/current-owner-instruction.js';
import {all,followupFixture,offer,proof,scoped} from './fixtures/proactive-followup.js';

const instruction='去青铜工坊试课前要带围裙，材料费到店核对。';
const preparation='带上围裙，到店后先核对材料费。';
const todoTitle='准备试课围裙';
const claim='已经帮你在日历里建好了，时间和地点都安排妥了。';

test('private work | a fresh suggestion, accepted Task, explicit Todo command, retry and reversal have distinct receipts',async t=>{
 const f=await followupFixture(t,context=>({cards:[offer(proof(context,instruction))]}),({envelope})=>{
  const origin=envelope.untrustedTaskContext.originatingSuggestion;
  const span=origin.evidence.find((value:{quote:string})=>value.quote===instruction);
  assert.ok(span&&JSON.stringify(envelope.untrustedEvidence).includes(instruction));
  return {answer:JSON.stringify({answer:preparation,actions:[{kind:'todo.create',
   todo:{title:todoTitle,description:preparation,dueAt:null},evidence:[{id:span.id,quote:span.quote}]}]}),citationIds:[span.id]};
 });
 const note=await f.note(instruction);
 await f.review(note.id);
 await f.noEffects();
 const proposals=await f.ideas();
 assert.equal(proposals.mine.length,1);
 const card=await f.detail(proposals.mine[0].id);
 assert.ok(card.taskScope);
 const command={cardId:card.id,expectedRevision:card.revision,scope:card.taskScope,goal:card.title,requestId:randomUUID()};
 const {taskId}=await f.api('POST','/api/assistant/tasks',command);
 assert.equal((await f.finished(taskId)).state,'succeeded');
 assert.equal((await f.api('POST','/api/assistant/tasks',command)).taskId,taskId);
 assert.equal((await f.detail(card.id)).acceptedTaskId,taskId);
 assert.equal(f.preparations[0].envelope.untrustedTaskContext.originatingSuggestion.id,card.id);
 const path='/api/assistant/tasks/'+taskId,query='?'+scoped(card.taskScope);
 const result=await f.api('GET',path+query);
 assert.equal(result.task.state,'completed');
 assert.equal(result.result.answer,preparation);
 assert.equal(result.actionDrafts[0].kind,'todo.create');
 const read=()=>f.api('GET',path+'/actions'+query);
 const before=await read();
 assert.equal(before.drafts.length,1);
 assert.equal(before.drafts[0].linked,undefined);
 assert.deepEqual(await f.todos(),[],'a completed analysis and its proposal do not create a Todo');
 assert.deepEqual(await f.node.actions.list(),[]);
 const create={taskId,index:0,expectedRevision:before.revision,scope:card.taskScope};
 const receipt=(await f.api('POST','/api/assistant/action-commands',create)).drafts[0].linked;
 assert.equal(receipt.status,'open');
 assert.deepEqual((await f.api('POST','/api/assistant/action-commands',create)).drafts[0].linked,receipt);
 const todos=await f.todos();
 assert.equal(todos.length,1);
 const [todo]=todos;
 assert.equal(todo.id,receipt.id);
 assert.equal(todo.title,todoTitle);
 assert.equal(todo.dueAt,null);
 assert.ok(todo.evidenceIds.includes(note.id));
 assert.ok((await f.goals()).some(group=>group.mine.some(item=>item.id===todo.id&&item.kind==='todo')));
 await f.api('POST','/api/assistant/goals/'+todo.id+'/action',{kind:'todo',action:'dismiss',expectedRevision:todo.version,scope:all});
 assert.equal((await read()).drafts[0].linked.status,'cancelled');
 assert.equal((await f.api('POST','/api/assistant/action-commands',create)).drafts[0].linked.status,'cancelled');
 assert.deepEqual((await f.api('GET','/api/todos?status=open')).items,[]);
 assert.deepEqual(await f.notices(),[]);
});

test('authorized preparation | the scheduled Task publishes one quiet, evidence-bound result, without a new message or a write grant',async t=>{
 const hidden='GENERATED_UNSELECTED_RECEIPT';
 let original:string;
 const f=await followupFixture(t,()=>({}),({envelope,wire})=>{
  assert.ok(wire.includes(instruction)&&!wire.includes(hidden));
  assert.ok(JSON.stringify(envelope.untrustedEvidence).includes(original));
  return {answer:JSON.stringify({answer:preparation,actions:[]}),citationIds:[original]};
 });
 original=(await f.note(instruction)).id;
 await f.note(hidden);
 const routines=f.node.assistantRoutines;
 // Use a real, already elapsed occurrence. Only the scheduler's wall clock
 // moves. The background authorization service still checks the real time.
 let clock=Date.parse(new Date(Date.now()-86_400_000).toISOString().slice(0,10)+'T08:00:00Z');
 t.mock.method(routines as unknown as {now:()=>number},'now',()=>clock);
 const scope={kind:'selection' as const,evidenceIds:[original]};
 const rule=await f.api('POST','/api/assistant/routines',{requestId:randomUUID(),goal:'每天整理这份试课清单，仅供我查看。',
  scope,timeZone:'UTC',trigger:{kind:'daily',localTime:'09:00'}});
 const due={ruleId:rule.id,revision:rule.revision,scheduledAt:rule.nextDue};
 assert.equal(await routines.tick(),0);
 clock+=3_600_000;
 assert.equal(await routines.tick(),1);
 const {taskId}=await routines.admit(due);
 assert.equal((await f.finished(taskId)).state,'succeeded');
 const result=await f.api('GET','/api/assistant/tasks/'+taskId+'?'+scoped(scope));
 assert.equal(result.task.state,'completed');
 assert.equal(result.result.answer,preparation);
 assert.ok(result.result.citations.some((cite:{id:string})=>cite.id===original));
 assert.deepEqual(result.actionDrafts,[]);
 assert.equal((await routines.admit(due)).taskId,taskId);
 assert.equal(await routines.tick(),0);
 assert.deepEqual(await f.node.actions.list(),[]);
 assert.deepEqual(await f.todos(),[]);
 assert.deepEqual(await f.notices(),[]);
 const records=await new TaskRecords(f.node.store).page({limit:100});
 assert.deepEqual(records.items.filter(item=>item.kind==='assistant.task').map(item=>item.id),[taskId]);
 const artifacts=(await f.feed()).filter(card=>card.kind==='artifact');
 assert.equal(artifacts.length,1,'the result must be reachable without knowing the private task ID');
 const [artifact]=artifacts;
 assert.equal(artifact.acceptedTaskId,taskId);
 assert.ok(artifact.body.includes(preparation));
 assert.ok(artifact.evidenceDependencies.ids.includes(original));
 assert.ok(artifact.evidence.some(span=>span.id===original&&instruction.includes(span.quote)));
 assert.deepEqual(await f.feed({kind:'selection',evidenceIds:[]}),[]);
 await f.api('DELETE','/api/notes/'+original);
 assert.ok(!(await f.feed()).some(item=>item.id===artifact.id));
});

test('no receipt | a proposed offer cannot report a side effect, even if the same words occur in an incoming message',async t=>{
 const quote='转发一段示例对话：“'+claim+'”';
 const f=await followupFixture(t,context=>({cards:[offer(proof(context,quote),{
  body:claim,feed:{category:'试课',subject:'青铜工坊',action:'日程',gist:claim},
 })]}));
 const mail=await f.mail(quote);
 await f.review(mail.id);
 await f.noEffects();
 assert.deepEqual(await f.notices(),[]);
 const ideas=await f.ideas();
 for(const item of ideas.mine){
  const card=await f.detail(item.id);
  assert.equal(card.acceptedTaskId,null);
  assert.ok(!JSON.stringify([item,card.title,card.body,card.gist]).includes(claim));
 }
 for(const card of await f.feed())assert.ok(!JSON.stringify([card.title,card.body,card.gist]).includes(claim));
 const original=await f.api('GET','/api/capture-browser/'+mail.id);
 assert.ok(original.ocrText.includes(quote),'retain the literal, untrusted original for inspection');
});

// The existing fixture installs only a generated Cordis connector with an
// in-process release resolver and a loopback endpoint. No real calendar.
for(const outcome of ['no proposal','lost receipt','succeeded'] as const){
 test('Chat and Actions | identical model prose with '+outcome+' must reflect this turn’s real operation',{timeout:30_000},async t=>{
  let proposal:(envelope:unknown)=>object;
  const f=await currentOwnerCalendarFixture(t,({envelope})=>outcome==='no proposal'
   ?{answer:claim,citationIds:[],draft:null}
   :{...proposal(envelope),answer:claim});
  proposal=f.actionProposal;
  if(outcome==='lost receipt')f.dropReceipt();
  const {message,payload}=await f.post();
  const turn=await f.settled(message.id);
  assert.equal(turn.status,'completed',JSON.stringify(turn.error));
  const replay=await f.api('POST','/api/conversations/messages',payload);
  assert.equal(replay.statusCode,202,replay.body);
  assert.equal(replay.json().id,turn.id);
  const reference=turn.result?.currentAction;
  if(outcome==='no proposal'){
   assert.equal(reference,undefined);
   assert.deepEqual(await f.node.actions.list(),[]);
   assert.equal(f.calls.length,0);
   assert.equal(f.effects.size,0);
  }else{
   assert.ok(reference);
   const expected=outcome==='succeeded'?'succeeded':'uncertain';
   await until(async()=>(await f.node.actions.get(reference.id)).status===expected,'terminal generated Action receipt');
   const response=await f.api('GET','/api/actions/'+reference.id);
   assert.equal(response.statusCode,200,response.body);
   const receipt=response.json();
   assert.equal(receipt.status,expected);
   assert.equal(receipt.operationId,f.calls[0].operationId);
   assert.equal(receipt.externalId,outcome==='succeeded'?f.effects.get(receipt.operationId)?.id:undefined);
   await f.node.actionsServices.poll();
   assert.equal(f.calls.length,1,'unknown outcomes must not be retried');
   assert.equal(f.effects.size,1);
  }
  const history=await f.api('GET','/api/conversations/'+f.conversationId+'?anchor='+turn.id+'&limit=1');
  assert.equal(history.statusCode,200,history.body);
  const saved=history.json().turns.find((item:{id:string})=>item.id===turn.id);
  assert.deepEqual(saved.result.currentAction,reference);
  if(outcome!=='succeeded'){
   assert.ok(saved.result.answer.trim());
   assert.ok(!saved.result.answer.includes(claim),'neither absent nor uncertain is success');
  }
 });
}
