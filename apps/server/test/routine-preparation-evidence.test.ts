import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {followupFixture,scoped} from './fixtures/proactive-followup.js';

test('a scheduled preparation citing a long note is reachable from Feed with a verbatim source passage',async t=>{
 const instruction='观测前先校准望远镜，再拍摄月面。';
 const text=instruction+Array.from({length:80},(_,i)=>`观测记录第${i+1}页，保留一份原始底片。\n`).join('');
 const answer='先校准望远镜，然后拍摄月面。';
 let original:string;
 const f=await followupFixture(t,()=>({}),({envelope})=>{
  const evidence=JSON.stringify(envelope.untrustedEvidence);
  assert.ok(evidence.includes(original)&&evidence.includes(instruction));
  return {answer:JSON.stringify({answer,actions:[]}),citationIds:[original]};
 });
 original=(await f.note(text)).id;
 const scope={kind:'selection' as const,evidenceIds:[original]};
 // Match the existing preparation journey. Only the scheduler moves to an
 // elapsed occurrence, leaving the provider and task completion on real time.
 const routines=f.node.assistantRoutines;
 const yesterday=new Date(Date.now()-86_400_000).toISOString().slice(0,10);
 let clock=Date.parse(yesterday+'T08:00:00Z');
 t.mock.method(routines as unknown as {now:()=>number},'now',()=>clock);
 const rule=await f.api('POST','/api/assistant/routines',{requestId:randomUUID(),goal:'整理观测前的准备步骤',
  scope,timeZone:'UTC',trigger:{kind:'daily',localTime:'09:00'}});
 clock=Date.parse(rule.nextDue);
 const {taskId}=await routines.admit({ruleId:rule.id,revision:rule.revision,scheduledAt:rule.nextDue});
 assert.equal((await f.finished(taskId)).state,'succeeded');
 const {result}=await f.api('GET','/api/assistant/tasks/'+taskId+'?'+scoped(scope));
 assert.equal(result.answer,answer);
 assert.ok(result.citations.some((c:{id:string;excerpt:string})=>c.id===original&&c.excerpt.includes(instruction)));

 const artifacts=(await f.feed()).filter(card=>card.kind==='artifact'&&card.acceptedTaskId===taskId);
 assert.equal(artifacts.length,1,'a successful preparation must remain discoverable when the citation preview is shortened');
 const [card]=artifacts;
 assert.ok(card.body.includes(answer));
 assert.ok(card.evidenceDependencies.ids.includes(original));
 const passage=card.evidence.find(span=>span.id===original&&span.quote.includes(instruction));
 assert.ok(passage&&text.includes(passage.quote));
 if(passage.offset!==undefined)assert.equal(text.slice(passage.offset,passage.offset+passage.quote.length),passage.quote);
 assert.deepEqual(await f.notices(),[]);
});
