import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {taskSteeringFixture as fixture,until} from './fixtures/assistant-task-steering.js';

const runtimePinSql="SELECT *,metadata_json->>'profile_id' AS profile_id FROM assistant_control_state WHERE kind='assistant_task_runtime' AND item_id=$1";

test('a scoped archive request takes a background Task before reading, freezes originals and keeps citations on the original Task',{timeout:30000},async t=>{
 const f=await fixture(t);
 const owner=f.node.assistantTasks;
 const prepareEvidence=owner.prepareEvidence.bind(owner);
 let unlock!:()=>void;
 const held=new Promise<void>(resolve=>{unlock=resolve;});
 t.after(unlock);
 owner.prepareEvidence=async(...args)=>{await held;return prepareEvidence(...args);};
 const scope={kind:'all',after:new Date(Date.now()-86400000).toISOString(),before:new Date(Date.now()+60000).toISOString()};
 const request=await f.post('整理上周例会并生成跟进清单',randomUUID(),scope);
 const accepted=await f.settle(request.message.id);
 assert.equal(accepted.result?.draft?.input,'current-archive-task');assert.deepEqual(accepted.result.draft.scope,scope);
 const items=async ()=>(await f.node.assistantTasks.byConversation(f.id)).items;
 const task=(await items())[0].task;
 assert.equal((await items()).length,1);assert.equal((await items())[0].turnId,request.message.id);
 assert.equal((await f.node.store.db.get("SELECT (metadata_json#>>'{snapshot_json}') AS snapshot_json FROM assistant_control_state WHERE kind='assistant_task_scope' AND item_id=$1", [task.id]))!.snapshot_json,null);
 assert.equal(f.rpc().filter(row=>row.method==='turn/start').length,1,'reading has not started in the reply path');
 const b=await f.post('GENERATED-UNRELATED');
 assert.equal((await f.settle(b.message.id)).status,'completed');
 assert.notEqual((await f.task(task.id)).state,'succeeded');
 unlock();
 await until(()=>f.readOriginal()?true:undefined,'the task reads the generated original');
 assert.equal(typeof (await f.node.store.db.get("SELECT (metadata_json#>>'{snapshot_json}') AS snapshot_json FROM assistant_control_state WHERE kind='assistant_task_scope' AND item_id=$1", [task.id]))!.snapshot_json,'string');
 const alternate=await f.node.app.inject({method:'POST',url:'/api/notes',headers:f.headers,payload:{
  id:randomUUID(),deviceId:'generated-task-device',deviceName:'Generated task fixture',platform:'import',capturedAt:new Date().toISOString(),text:'Generated separate later addition.',
 }});
 assert.equal(alternate.statusCode,201,alternate.body);
 await f.restart();f.release();
 await until(async ()=>(await f.task(task.id)).state==='succeeded'?true:undefined,'the archived task completing after restart');
 assert.equal((await items()).filter(item=>item.resultAvailable).length,1);
 assert.deepEqual((await f.node.assistantTasks.get(task.id,scope as typeof f.scope)).result!.citations.map(c=>c.id),[f.evidenceId]);
 const replay=await f.node.app.inject({method:'POST',url:'/api/conversations/messages',headers:f.headers,payload:request.payload});
 assert.equal(replay.statusCode,202,replay.body);assert.equal(replay.json().id,request.message.id);
 assert.equal((await items()).length,1);
});

test('an archive request with no permitted originals does not run a Task model or widen the scope',{timeout:30000},async t=>{
 const f=await fixture(t);
 const empty=await f.post('整理上周例会并生成跟进清单',randomUUID(),{kind:'selection',evidenceIds:[]});
 assert.equal((await f.settle(empty.message.id)).result?.draft?.input,'current-archive-task');
 const items=async ()=>(await f.node.assistantTasks.byConversation(f.id)).items;
 await until(async ()=>(await items()).find(item=>item.error==='no_usable_evidence'),'task with no usable original');
 assert.equal((await items())[0].task.state,'needs_input');assert.equal((await items())[0].resultAvailable,false);
 assert.equal(f.rpc().filter(row=>row.method==='turn/start').length,1);
 const outside=await f.post('GENERATED-OUTSIDE-ARCHIVE-SOURCE',randomUUID(),{kind:'all'});
 const refused=await f.settle(outside.message.id);
 assert.equal(refused.status,'completed');assert.equal(refused.result?.draft,undefined);
 assert.notEqual(refused.result?.answer,'Generated proposed task');
 assert.equal((await items()).length,1);
});

test('the main conversation keeps an explicit supplement and one result on the original task across independent work and restart',{timeout:30000},async t=>{
 const f=await fixture(t);
 f.setMode('hold-terminal');
 const a=await f.start(),taskPath=`/api/conversations/${f.id}/assistant-tasks`;
 const read=async()=>{const response=await f.node.app.inject({url:taskPath,headers:f.headers});assert.equal(response.statusCode,200,response.body);return response.json().items;};
 assert.deepEqual((await read()).map((item:any)=>[item.task.id,item.task.state]),[[a.taskId,'running']]);
 const b=await f.post('GENERATED-UNRELATED',randomUUID(),{kind:'all'});
 assert.match((await f.settle(b.message.id)).result!.answer,/independent answer/);
 assert.equal((await f.task(a.taskId)).state,'running');
 const send=async(payload:unknown)=>f.node.app.inject({method:'POST',url:'/api/conversations/messages',headers:f.headers,payload});
 const before=f.rpc().filter(row=>row.method==='turn/start').length;
 const wrongScope=await send({conversationId:f.id,clientRequestId:randomUUID(),question:'Generated out-of-scope supplement',scope:{kind:'all'},supplementTaskId:a.taskId});
 assert.equal(wrongScope.statusCode,409,wrongScope.body);
 const supplement=await f.post('Generated explicit supplement',randomUUID(),a.draft.scope,{supplementTaskId:a.taskId});
 const receipt=await f.settle(supplement.message.id);
 assert.equal(receipt.status,'completed',JSON.stringify(receipt));assert.equal(receipt.taskSteering?.targetTaskId,a.taskId);
 assert.equal(receipt.taskSteering?.state,'accepted');
 assert.equal(f.rpc().filter(row=>row.method==='turn/start').length,before,'a selected target needs no extra model turn');
 assert.equal((await f.task(a.taskId)).state,'running');
 await f.restart();
 await until(async ()=>(await f.task(a.taskId)).state==='succeeded'?true:undefined,'original task with its accepted supplement');
 const items=await read();assert.deepEqual(items.map((item:any)=>[item.task.id,item.turnId,item.resultAvailable]),[[a.taskId,a.turn.id,true]]);
 assert.equal(items[0].result,undefined,'the footer is a short entry');
 const result=(await f.node.assistantTasks.get(a.taskId,a.draft.scope)).result!;
 assert.match(result.answer,/Generated explicit supplement/);assert.deepEqual(result.citations.map(c=>c.id),[f.evidenceId]);
 const repeat=await send(supplement.payload);assert.equal(repeat.statusCode,202,repeat.body);assert.equal(repeat.json().id,receipt.id);
 assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);
 assert.deepEqual((await f.node.conversations.get(f.id)).scope,{kind:'all'});
});

test('stopping a task from its conversation fences a held result and is idempotent',{timeout:30000},async t=>{
 const f=await fixture(t),a=await f.start();
 const stop=()=>f.node.app.inject({method:'POST',url:`/api/conversations/${f.id}/assistant-tasks/${a.taskId}/cancel`,headers:f.headers});
 const receipt=await stop();assert.equal(receipt.statusCode,200,receipt.body);
 assert.deepEqual(receipt.json(),{id:a.taskId,state:'cancelled'});
 f.release();await f.restart();
 assert.deepEqual((await stop()).json(),receipt.json());
 assert.equal((await f.node.assistantTasks.get(a.taskId,a.draft.scope)).task.state,'cancelled');
 assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [a.taskId]))!.result_json,null);
});

test('owner HTTP adjusts a real accepted assistant task through its own native turn and preserves the task/result conversation link',{timeout:30000},async t=>{
 const f=await fixture(t),original=await f.start();assert.equal((await f.task(original.taskId)).state,'running');
 const amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');await until(()=>f.rpc().find(row=>row.method==='turn/steer'),'formal task native steering');
 const received=await f.settle(amendment.message.id);assert.equal(received.status,'completed',JSON.stringify(received));
 const repeated=await f.node.app.inject({method:'POST',url:'/api/conversations/messages',headers:f.headers,payload:amendment.payload});assert.equal(repeated.statusCode,202,repeated.body);assert.equal(repeated.json().id,amendment.message.id);
 await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'the original formal task result');
 const view=await f.node.assistantTasks.get(original.taskId,original.draft.scope);assert.equal(view.task.id,original.taskId);assert.match(view.result!.answer,/GENERATED-FORMAL-TASK-CORRECTION/);
 assert.equal(received.taskSteering?.targetTaskId,original.taskId);assert.equal(received.taskSteering?.state,'accepted');
 const publicReceipt=await f.node.app.inject({url:`/api/conversations/${f.id}/messages/${amendment.message.id}`,headers:f.headers});assert.equal(publicReceipt.statusCode,200,publicReceipt.body);const publicSteering=publicReceipt.json().taskSteering;
 assert.deepEqual(Object.keys(publicSteering).sort(),['origin','scope','state','targetOperationId','targetRevision','targetTaskId'].sort());assert.deepEqual(publicSteering.scope,original.draft.scope);assert.deepEqual(publicSteering.origin,{conversationId:f.id,turnId:original.turn.id});
 const history=(await f.node.conversations.get(f.id)).turns.find(turn=>turn.id===amendment.message.id)!.taskSteering!;assert.deepEqual(history,publicSteering,'native turn/step/hash fences are private in both receipt and history projections');
 const linked=await f.node.assistantTasks.byTurn(f.id,original.turn.id,original.draft.scope);assert.equal(linked.items.length,1);assert.equal(linked.items[0].task.id,original.taskId);
 const delivery=f.rpc().filter(row=>row.method==='turn/steer');assert.equal(delivery.length,1);assert.equal(f.rpc().filter(row=>row.pid===delivery[0].pid&&row.method==='turn/start').length,1);
});

test('cancelling an acknowledged Task amendment preserves the original Task and source grant while independent input answers',{timeout:30000},async t=>{
 const f=await fixture(t);f.setMode('hold-terminal');const original=await f.start(),before=await f.task(original.taskId),firstStep=(await f.node.store.db.get("SELECT id FROM jobs WHERE operation_id=$1 AND kind='batch.item'", [before.operation_id]))!;
 const amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');assert.equal((await f.settle(amendment.message.id)).taskSteering?.state,'accepted');
 const independent=await f.post('GENERATED-UNRELATED');assert.equal((await f.settle(independent.message.id)).status,'completed');assert.equal((await f.task(original.taskId)).state,'running');
 const cancel=await f.cancel(amendment.message.id);assert.equal(cancel.statusCode,200,cancel.body);assert.equal(cancel.json().taskSteering.state,'cancelled');assert.notEqual((await f.task(original.taskId)).state,'cancelled');
 f.release();await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'original Task after withdrawing the amendment');
 const view=await f.node.assistantTasks.get(original.taskId,original.draft.scope);assert.match(view.result!.answer,/original task/);assert.doesNotMatch(view.result!.answer,/GENERATED-FORMAL-TASK-CORRECTION/);
 const steps=await f.node.store.db.all("SELECT id,state FROM jobs WHERE operation_id=$1 AND kind='batch.item' ORDER BY queue_seq", [before.operation_id]);assert.equal(steps.length,2);assert.deepEqual(steps.map(row=>row.state),['cancelled','succeeded']);
 assert.equal(await f.node.modelAuthorization.stepAuthority(String(steps[1].id)),await f.node.modelAuthorization.stepAuthority(String(firstStep.id)),'the replacement inherits the original Task authority, never the amendment query grant');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.task'"))!.n,1);assert.ok(Number((await f.task(original.taskId)).revision)>Number(before.revision));
 await f.restart();assert.equal((await f.node.conversations.message(amendment.message.id)).status,'cancelled');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);
});

test('a real Task accepted-write failure persists unknown without resending, and explicit amendment cancellation can resume the original goal',{timeout:30000},async t=>{
 const f=await fixture(t),original=await f.start();await f.node.store.db.exec("CREATE FUNCTION generated_task_ack_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.json#>>'{taskSteering,state}'='accepted' THEN RAISE EXCEPTION 'generated task receipt write failed'; END IF; RETURN NEW; END $$; CREATE TRIGGER generated_task_ack_failure BEFORE UPDATE ON conversation_turns FOR EACH ROW EXECUTE FUNCTION generated_task_ack_failure();");
 const amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION'),unknown=await f.settle(amendment.message.id);assert.equal(unknown.status,'failed');assert.equal(unknown.taskSteering?.state,'unknown');
 await until(async ()=>(await f.task(original.taskId)).state!=='running'?true:undefined,'Task stopped after failed receipt');assert.notEqual((await f.task(original.taskId)).state,'succeeded');
 await f.node.store.db.exec('DROP TRIGGER generated_task_ack_failure ON conversation_turns; DROP FUNCTION generated_task_ack_failure()');await f.restart();
 const duplicate=await f.node.app.inject({method:'POST',url:'/api/conversations/messages',headers:f.headers,payload:amendment.payload});assert.equal(duplicate.statusCode,202,duplicate.body);assert.equal(duplicate.json().taskSteering.state,'unknown');
 const independent=await f.post('GENERATED-UNRELATED',randomUUID(),{kind:'selection',evidenceIds:[]});assert.equal((await f.settle(independent.message.id)).status,'completed');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);
 const cancelled=await f.cancel(amendment.message.id);assert.equal(cancelled.statusCode,200,cancelled.body);f.release();
 await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'same Task resuming without the unknown amendment');
 assert.match((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/original task/);assert.equal((await f.node.conversations.message(amendment.message.id)).status,'cancelled');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);
});

test('Task restart consumes acknowledged owner text from its durable receipt under the same persisted model pin',{timeout:30000},async t=>{
 const f=await fixture(t);f.setMode('hold-terminal');const original=await f.start(),pin=(await f.node.store.db.get(runtimePinSql, [original.taskId]))!;
 const amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');assert.equal((await f.settle(amendment.message.id)).taskSteering?.state,'accepted');await f.restart();
 await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'restored Task consuming its accepted owner amendment');
 assert.match((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/GENERATED-FORMAL-TASK-CORRECTION/);assert.deepEqual(await f.node.store.db.get(runtimePinSql, [original.taskId]),pin);
 assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);const restored=f.rpc().filter(row=>row.method==='turn/start').at(-1),envelope=JSON.parse(restored.params.input[0].text);assert.deepEqual(envelope.untrustedTaskContext.ownerAmendments,[{messageId:amendment.message.id,question:'GENERATED-FORMAL-TASK-CORRECTION'}]);
});

for(const restriction of ['scope','model'] as const)test(`a formal Task outside the new ${restriction} cannot be exposed or adjusted`,{timeout:30000},async t=>{
 const f=await fixture(t),original=await f.start(),before=f.rpc().filter(row=>row.method==='turn/start').length;
 const separate=await f.post('GENERATED-UNRELATED',randomUUID(),restriction==='scope'?{kind:'selection',evidenceIds:[]}:f.scope,restriction==='model'?{modelOverride:'generated-other-model'}:{});
 assert.equal((await f.settle(separate.message.id)).status,'completed');assert.equal((await f.node.conversations.message(separate.message.id)).taskSteering,undefined);assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,0);assert.equal(f.rpc().filter(row=>row.method==='turn/start').length,before+1,'no eligible target adds no disposition model call');
 const last=f.rpc().filter(row=>row.method==='turn/start').at(-1);assert.doesNotMatch(last.params.input[0].text,/Generated formal task goal/);assert.equal((await f.task(original.taskId)).state,'running');f.release();
});

test('a waiting owner-question Task resumes through a message continuation without reusing the old question revision',{timeout:30000},async t=>{
 const f=await fixture(t);f.setMode('question');const original=await f.start();await until(async ()=>(await f.task(original.taskId)).state==='blocked'?true:undefined,'Task waiting for owner input');
 const questions=await f.node.app.inject({url:'/api/owner-questions?'+new URLSearchParams({operationId:String((await f.task(original.taskId)).operation_id)}),headers:f.headers});assert.equal(questions.statusCode,200,questions.body);const [question]=questions.json().items;assert.ok(question);
 const amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');const completed=await f.settle(amendment.message.id);assert.equal(completed.status,'completed',JSON.stringify(completed));assert.equal(completed.taskSteering?.state,'continuation');
 assert.equal((await f.task(original.taskId)).state,'succeeded');assert.match((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/GENERATED-FORMAL-TASK-CORRECTION/);assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,0);
 const stale=await f.node.app.inject({method:'POST',url:'/api/owner-questions/'+question.id+'/reply',headers:f.headers,payload:{requestId:randomUUID(),expectedRevision:question.revision,action:'answer',answer:'Generated stale owner-question reply'}});assert.equal(stale.statusCode,409,stale.body);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE operation_id=$1 AND kind='batch'", [(await f.task(original.taskId)).operation_id]))!.n,2,'a stale question cannot enqueue another continuation');
});

test('unsupported DSH Task steering uses the same Task and inherited authority across a persisted continuation and restart',{timeout:30000},async t=>{
 const f=await fixture(t,{runtime:'dsh'});f.setMode('hold-continuation');const original=await f.start(),operationId=(await f.task(original.taskId)).operation_id;
 const amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');await until(async ()=>(await f.node.conversations.message(amendment.message.id)).taskSteering?.state==='continuation'?true:undefined,'durable Task continuation');
 await until(()=>f.requests.some(row=>JSON.stringify(row).includes('ownerAmendments'))?true:undefined,'the actual DSH continuation reading the owner amendment');await f.restart();f.release();
 const completed=await f.settle(amendment.message.id);assert.equal(completed.status,'completed',JSON.stringify(completed));assert.equal(completed.taskSteering?.state,'continuation');assert.equal((await f.task(original.taskId)).state,'succeeded');assert.match((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/GENERATED-FORMAL-TASK-CORRECTION/);
 const steps=await f.node.store.db.all("SELECT id,state FROM jobs WHERE operation_id=$1 AND kind='batch.item' ORDER BY queue_seq", [operationId]);assert.deepEqual(steps.map(row=>row.state),['cancelled','succeeded']);assert.equal(await f.node.modelAuthorization.stepAuthority(String(steps[0].id)),await f.node.modelAuthorization.stepAuthority(String(steps[1].id)));assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,0);
});


test('an acknowledged Task restart keeps its actual saved profile when the owner changes the default profile',{timeout:30000},async t=>{
 const f=await fixture(t);await f.copyProfile('generated-task-pin');await f.copyProfile('generated-new-default');await f.selectProfile('generated-task-pin');f.setMode('hold-terminal');
 const original=await f.start(),amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');assert.equal((await f.settle(amendment.message.id)).taskSteering?.state,'accepted');
 const saved=(await f.node.store.db.get(runtimePinSql, [original.taskId]))!;assert.equal(saved.profile_id,'generated-task-pin');
 await f.selectProfile('generated-new-default');await f.restart();await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'Task restored with its saved profile instead of the new default');
 assert.match((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/GENERATED-FORMAL-TASK-CORRECTION/);assert.deepEqual(await f.node.store.db.get(runtimePinSql, [original.taskId]),saved);assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);
});

test('deleting the actually selected Task profile before the native ACK rejects that amendment and late result',{timeout:30000},async t=>{
 const f=await fixture(t);const initial=(await f.models()).defaults.chat;await f.copyProfile('generated-task-removed');await f.selectProfile('generated-task-removed');f.setMode('hold-ack');
 const original=await f.start(),amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');await until(()=>f.rpc().some(row=>row.method==='turn/steer')?true:undefined,'Task steer sent before changing its actual model selection');
 await f.selectProfile(initial);await f.removeProfile('generated-task-removed');f.releaseAck();const failed=await f.settle(amendment.message.id);assert.equal(failed.status,'failed');assert.equal(failed.taskSteering?.state,'unknown');
 await until(async ()=>(await f.task(original.taskId)).state!=='running'?true:undefined,'removed-profile Task stopped');assert.notEqual((await f.task(original.taskId)).state,'succeeded');assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [original.taskId]))!.result_json,null);
 const separate=await f.post('GENERATED-UNRELATED');assert.equal((await f.settle(separate.message.id)).status,'completed');await f.restart();assert.notEqual((await f.task(original.taskId)).state,'succeeded');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);
});

test('a started legacy Task without a selection pin still recovers normally but is not a steering candidate',{timeout:30000},async t=>{
 const f=await fixture(t),original=await f.start();await f.node.store.db.run("DELETE FROM assistant_control_state WHERE kind='assistant_task_runtime' AND item_id=$1", [original.taskId]);await f.restart();
 const before=f.rpc().filter(row=>row.method==='turn/start').length,other=await f.post('GENERATED-UNRELATED');assert.equal((await f.settle(other.message.id)).status,'completed');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,0);
 assert.equal(await f.node.store.db.get(runtimePinSql, [original.taskId]),undefined);assert.ok(f.rpc().filter(row=>row.method==='turn/start').length>before);f.release();
 await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'legacy Task recovery without inventing an old model selection');assert.match((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/original task/);
});

test('an accepted Task amendment with a missing persisted selection cannot invent a profile during restart',{timeout:30000},async t=>{
 const f=await fixture(t);f.setMode('hold-terminal');const original=await f.start(),amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');assert.equal((await f.settle(amendment.message.id)).taskSteering?.state,'accepted');
 await f.node.store.db.run("DELETE FROM assistant_control_state WHERE kind='assistant_task_runtime' AND item_id=$1", [original.taskId]);const before=f.rpc().filter(row=>row.method==='turn/start').length;await f.restart();
 await until(async ()=>(await f.task(original.taskId)).state==='blocked'?true:undefined,'Task refusing an unknown prior model selection');const failed=(await f.node.store.db.get("SELECT error FROM jobs WHERE operation_id=$1 AND kind='batch.item'", [(await f.task(original.taskId)).operation_id]))!;assert.equal(failed.error,'assistant_task_selection_unavailable');
 assert.equal(f.rpc().filter(row=>row.method==='turn/start').length,before);assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);assert.equal((await f.node.conversations.message(amendment.message.id)).taskSteering?.state,'accepted');
});

test('cancelling a waiting unsupported-runtime amendment preserves the Task and fences its old continuation result',{timeout:30000},async t=>{
 const f=await fixture(t,{runtime:'dsh'});f.setMode('hold-continuation');const original=await f.start(),amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');
 await until(()=>f.requests.some(row=>JSON.stringify(row).includes('ownerAmendments'))?true:undefined,'DSH continuation receiving its persisted owner amendment');const cancelled=await f.cancel(amendment.message.id);assert.equal(cancelled.statusCode,200,cancelled.body);assert.equal(cancelled.json().taskSteering.state,'cancelled');assert.notEqual((await f.task(original.taskId)).state,'cancelled');f.release();
 await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'original Task after cancelling its waiting amendment');assert.match((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/original task/);assert.doesNotMatch((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/GENERATED-FORMAL-TASK-CORRECTION/);
 assert.deepEqual((await f.node.store.db.all("SELECT state FROM jobs WHERE operation_id=$1 AND kind='batch.item' ORDER BY queue_seq", [(await f.task(original.taskId)).operation_id])).map(row=>row.state),['cancelled','cancelled','succeeded']);
});

test('withdrawal of the original Task evidence before a native ACK rejects both the amendment and late Task result',{timeout:30000},async t=>{
 const f=await fixture(t);f.setMode('hold-ack');const original=await f.start(),amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');await until(()=>f.rpc().some(row=>row.method==='turn/steer')?true:undefined,'Task native request awaiting ACK');
 const deleted=await f.node.app.inject({method:'DELETE',url:'/api/captures/'+f.evidenceId,headers:f.headers});assert.equal(deleted.statusCode,200,deleted.body);f.releaseAck();const failed=await f.settle(amendment.message.id);assert.equal(failed.status,'failed');assert.notEqual(failed.taskSteering?.state,'accepted');
 await until(async ()=>(await f.task(original.taskId)).state!=='running'?true:undefined,'Task stopped after its original was withdrawn');assert.notEqual((await f.task(original.taskId)).state,'succeeded');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);const retired=await f.node.assistantTasks.get(original.taskId,original.draft.scope);assert.equal(retired.task.state,'stale');assert.equal(retired.result,undefined);
});


test('a late semantic disposition cannot adjust a replacement attempt of the same Task after exact amendment cancellation',{timeout:30000},async t=>{
 const f=await fixture(t);f.setMode('hold-terminal');const original=await f.start(),first=await f.post('GENERATED-FORMAL-TASK-CORRECTION');assert.equal((await f.settle(first.message.id)).taskSteering?.state,'accepted');f.setMode('hold-route');const before=f.rpc().filter(row=>row.method==='turn/start').length;
 const late=await f.post('GENERATED-SECOND-TASK-CORRECTION');await until(()=>f.rpc().filter(row=>row.method==='turn/start').length>before?true:undefined,'classification pinned to the original Task batch');const prior=await f.task(original.taskId),cancelled=await f.cancel(first.message.id);assert.equal(cancelled.statusCode,200,cancelled.body);assert.ok(Number((await f.task(original.taskId)).revision)>Number(prior.revision));
 f.releaseRoute();const rejected=await f.settle(late.message.id);assert.equal(rejected.status,'failed');assert.equal(rejected.taskSteering,undefined);assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1,'the old selected batch cannot steer the new same-Task runtime');f.release();
 await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'original Task without either withdrawn or late amendment');assert.match((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/original task/);
});


test('a model-selected Task outside the actual Host candidate identities cannot receive owner text',{timeout:30000},async t=>{
 const f=await fixture(t),original=await f.start();f.setMode('unlisted-task');const amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION'),failed=await f.settle(amendment.message.id);
 assert.equal(failed.status,'failed');assert.equal(failed.taskSteering,undefined);assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,0);assert.equal((await f.task(original.taskId)).state,'running');f.release();
 await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'original Task after rejecting an unlisted target identity');assert.match((await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer,/original task/);
});


test('withdrawing a Task supplement keeps the previously answered owner question in the real replacement attempt',{timeout:30000},async t=>{
 const f=await fixture(t);f.setMode('question');const original=await f.start();await until(async ()=>(await f.task(original.taskId)).state==='blocked'?true:undefined,'Task waiting for its original owner question');
 const page=await f.node.app.inject({url:'/api/owner-questions?'+new URLSearchParams({operationId:String((await f.task(original.taskId)).operation_id)}),headers:f.headers});assert.equal(page.statusCode,200,page.body);const [question]=page.json().items;assert.ok(question);f.setMode('hold-terminal');
 const reply=await f.node.app.inject({method:'POST',url:'/api/owner-questions/'+question.id+'/reply',headers:f.headers,payload:{requestId:randomUUID(),expectedRevision:question.revision,action:'answer',answer:'GENERATED-PREVIOUS-OWNER-CHOICE'}});assert.equal(reply.statusCode,200,reply.body);
 await until(()=>f.rpc().some(row=>row.method==='turn/start'&&row.params.input[0].text.includes('ownerClarificationReply'))?true:undefined,'the normal Task continuation reading its owner answer');
 const amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');assert.equal((await f.settle(amendment.message.id)).taskSteering?.state,'accepted');const cancelled=await f.cancel(amendment.message.id);assert.equal(cancelled.statusCode,200,cancelled.body);f.release();
 await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'Task retaining the prior owner choice after cancelling a later amendment');const result=(await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!;assert.match(result.answer,/GENERATED-PREVIOUS-OWNER-CHOICE/);assert.doesNotMatch(result.answer,/GENERATED-FORMAL-TASK-CORRECTION/);assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);
});


test('restoring accepted Task amendments preserves the original batch context byte budget without truncating owner messages',{timeout:30000},async t=>{
 const f=await fixture(t);f.setMode('hold-terminal');const original=await f.start(),question='GENERATED-BOUNDED-OWNER-AMENDMENT '+ 'x'.repeat(7560),ids:string[]=[];
 for(let index=0;index<7;index++){const amendment=await f.post(question+' '+index),accepted=await f.settle(amendment.message.id);assert.equal(accepted.status,'completed');assert.equal(accepted.taskSteering?.state,'accepted');ids.push(amendment.message.id);}
 assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,7);const before=f.rpc().filter(row=>row.method==='turn/start').length;await f.restart();
 await until(async ()=>(await f.task(original.taskId)).state!=='running'&&(await f.task(original.taskId)).state!=='waiting'?true:undefined,'bounded Task reconstruction');const step=(await f.node.store.db.get("SELECT error FROM jobs WHERE operation_id=$1 AND kind='batch.item'", [(await f.task(original.taskId)).operation_id]))!;
 assert.equal((await f.task(original.taskId)).state,'blocked');assert.equal(step.error,'assistant_task_context_budget');assert.equal(f.rpc().filter(row=>row.method==='turn/start').length,before,'oversized combined owner input is blocked before another native model call');
 assert.deepEqual(await Promise.all(ids.map(async id=>(await f.node.conversations.message(id)).question)),ids.map((_,index)=>question+' '+index));assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,7,'accepted text is never silently truncated or resent');
 const cancelled=await f.cancel(ids[0]);assert.equal(cancelled.statusCode,200,cancelled.body);await until(async ()=>(await f.task(original.taskId)).state==='succeeded'?true:undefined,'the same Task recovering after explicit cancellation reduces its accepted context');assert.equal((await f.node.conversations.message(ids[0])).status,'cancelled');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,7);const output=(await f.node.assistantTasks.get(original.taskId,original.draft.scope)).result!.answer;assert.ok(output.includes(question+' 6'));assert.ok(!output.includes(question+' 0'));
});


for(const changed of [false,true])test(`a newly queued Task waits for its own actual model selection before amendment delivery (${changed?'different selection rejected':'same selection steered'})`,{timeout:30000},async t=>{
 const f=await fixture(t);if(changed)await f.copyProfile('generated-queued-model');const first=await f.start(),queued=await f.start('GENERATED-QUEUED-DRAFT-REQUEST');assert.notEqual(queued.taskId,first.taskId);assert.equal((await f.task(queued.taskId)).state,'waiting');assert.equal((await f.node.store.db.get(runtimePinSql, [queued.taskId]))!.profile_id,null);f.setTargetTask(queued.taskId);
 let amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');
 const pendingSelection=async ()=>{
  const id=amendment.message.id;
  if(!f.node.queryRuns.isActive(id))return;
  const execution=(await f.node.queryRuns.get(id)).execution;
  return execution?.status==='retry_wait'&&execution.failure?.code==='assistant_task_selection_pending'?true:undefined;
 };
 await until(pendingSelection,'the related message waiting without choosing the queued Task model');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,0);assert.equal((await f.node.conversations.message(amendment.message.id)).taskSteering,undefined);
 if(!changed){const cancelled=await f.cancel(amendment.message.id);assert.equal(cancelled.statusCode,200,cancelled.body);assert.equal(cancelled.json().status,'cancelled');assert.equal((await f.task(queued.taskId)).state,'waiting');const repeated=await f.node.app.inject({method:'POST',url:'/api/conversations/messages',headers:f.headers,payload:amendment.payload});assert.equal(repeated.statusCode,202,repeated.body);assert.equal(repeated.json().status,'cancelled');amendment=await f.post('GENERATED-FORMAL-TASK-CORRECTION');await until(pendingSelection,'the replacement owner input waiting on the same queued Task');}
 const independent=await f.post('GENERATED-UNRELATED');assert.equal((await f.settle(independent.message.id)).status,'completed');assert.equal((await f.task(first.taskId)).state,'running');assert.equal((await f.task(queued.taskId)).state,'waiting');if(changed)await f.selectProfile('generated-queued-model');f.release();
 const result=await f.settle(amendment.message.id);if(changed){assert.equal(result.status,'failed');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,0);assert.equal((await f.node.store.db.get(runtimePinSql, [queued.taskId]))!.profile_id,'generated-queued-model');f.releaseQueued();}else{assert.equal(result.status,'completed');assert.equal(result.taskSteering?.targetTaskId,queued.taskId);assert.equal(result.taskSteering?.state,'accepted');assert.equal(f.rpc().filter(row=>row.method==='turn/steer').length,1);}
 await until(async ()=>(await f.task(queued.taskId)).state==='succeeded'?true:undefined,'the same queued Task completing once');assert.equal((await f.task(first.taskId)).state,'succeeded');const answer=(await f.node.assistantTasks.get(queued.taskId,queued.draft.scope)).result!.answer;assert.equal(answer.includes('GENERATED-FORMAL-TASK-CORRECTION'),!changed);assert.equal((await f.node.store.db.get("SELECT count(*) n FROM jobs WHERE operation_id=$1 AND kind='batch.item'", [(await f.task(queued.taskId)).operation_id]))!.n,1,'waiting never replaces the queued Task batch or borrows the message model grant');
});
