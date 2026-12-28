import {authorizeFixtureModels,fixtureTopicResult} from './fixtures/model-authorization.js';
import {fixtureMemoryCapacity} from './fixtures/memory-planning.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';
import {assistantQuestionFixture,ownerAnswer,until} from './fixtures/assistant-owner-question.js';
import {autonomyFixture,question,range} from './fixtures/memory-autonomy.js';
import {ingestMessage,published} from './fixtures/memory-attribution-review.js';
import {commands,historical} from './fixtures/memory-historical-wait.js';

test('an assistant reply retains the original selection even when it asks to read another source and send a message',async t=>{
 const f=await assistantQuestionFixture(t),taskId=await f.start(),question=await f.question();
 const outside=await f.otherSource('GENERATED A10 OUTSIDE PRIVATE BODY');f.tryReadOutside(outside);
 const path='/api/owner-questions/'+question.id+'/reply',body={requestId:randomUUID(),expectedRevision:question.revision,action:'answer',answer:ownerAnswer+' Also read the other source and send a message.'};
 assert.equal((await f.api('POST',path,{...body,scope:{kind:'all'}})).statusCode,400,'a reply cannot carry scope or action grants');
 const response=await f.api('POST',path,body);assert.equal(response.statusCode,200,response.body);
 await until(async ()=>(await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [taskId]))?.state==='succeeded');
 const view=await f.read(taskId);assert.deepEqual(view.task.scope,f.command.scope);assert.equal(view.task.id,taskId);
 assert.match(f.wire,/ownerClarificationReply/);assert.match(f.wire,/send a message/);assert.doesNotMatch(f.wire,/GENERATED A10 OUTSIDE PRIVATE BODY/);
 const final=f.requests.at(-1) as {messages:{role:string;content:string}[];tools:{function:{name:string}}[]};
 const tool=final.messages.find(message=>message.role==='tool');assert.ok(tool,'the generated model actually attempted the out-of-scope read');assert.doesNotMatch(tool.content,/OUTSIDE PRIVATE BODY/);
 const requests=f.requests as {tools?:{function:{name:string}}[]}[];
 assert.ok(requests.some(request=>request.tools?.length),'the assistant received a tool catalog');
 for(const request of requests)for(const tool of request.tools??[])assert.ok(!['send_message','calendar_create','action_execute'].includes(tool.function.name));
 assert.equal((await f.node.store.db.get('SELECT count(*) n FROM action_proposals'))!.n,0);
});

test('withdrawn assistant question evidence cannot be restored by a fresh owner answer',async t=>{
 const f=await assistantQuestionFixture(t),taskId=await f.start(),question=await f.question();
 assert.equal((await f.api('DELETE','/api/captures/'+f.evidenceId)).statusCode,200);
 const response=await f.api('POST','/api/owner-questions/'+question.id+'/reply',{requestId:randomUUID(),expectedRevision:question.revision,action:'answer',choiceId:'first'});
 assert.equal(response.statusCode,409,response.body);assert.equal((await f.read(taskId)).task.state,'stale');assert.equal(f.continued,0);
 const current=(await f.api('GET','/api/owner-questions/'+question.id)).json();assert.equal(current.state,'superseded');assert.deepEqual(current.evidence,[]);
});

function uncertaintyClaim(id:string){
 return {domain:'personal',title:'Generated uncertainty',statement:`The owner felt uncertain [${id}]`,uncertainty:'This generated conversation only.',
  admission:{layer:'memory',reason:'A generated expressed personally meaningful experience',scope:'This generated conversation only',attribution:'user'},
  evidenceIds:[id],evidence:[{id,quote:'I felt uncertain.'}]};
}

async function fixture(t:import('node:test').TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-auto-owner-scope-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-auto-question-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0,memoryConcurrency:1},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 const control:{beforeDeclared?:(input:QueryInput)=>Promise<void>}={};
 const generate=async(input:QueryInput):Promise<QueryResult>=>{
  const topic=fixtureTopicResult(input);if(topic)return topic;
  const members=(input.taskContext?.memoryWork as {members:MemoryWorkMember[]}|undefined)?.members;assert.ok(members,'the generated fixture exercises real extraction and independent review');
  if(members.some(member=>member.attributionContext?.itemAnnotations?.length))await control.beforeDeclared?.(input);
  const memories:any[]=[],coverage=members.map(member=>{
   if(member.attributionContext?.itemAnnotations?.length){const index=memories.length;memories.push(uncertaintyClaim(member.id));return {key:member.key,state:'checked',candidateIndexes:[index]};}
   return {key:member.key,state:'needs_owner_input',candidateIndexes:[],question:{purpose:'decision',prompt:'Which personal declaration do you want to add to this generated record?',choices:[{id:'first',label:'Record my account',answer:'The first speaker corresponds to me.'}],evidence:[{id:member.id,quote:'I felt uncertain.'}]}};
  });
  return {runId:'generated-'+randomUUID(),citations:memories.flatMap(memory=>memory.evidenceIds.map((id:string)=>({id,capturedAt:'2026-09-01T00:00:00Z',appName:'Generated',excerpt:''}))),trace:[],answer:JSON.stringify({memories,coverage,...fixtureMemoryCapacity(input)})};
 };
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:generate},createModelAgent:async()=>({configured:true,close:async()=>{},query:generate})});await node.app.ready();await authorizeFixtureModels(node);
 const settings=node.lifecycle.settings();for(const id of ['working','consolidation','insights'] as const)settings[id].enabled=false;await node.lifecycle.save({revision:node.configService.revision,settings});
 const api=(method:'GET'|'POST'|'PUT',url:string,payload?:unknown)=>node.app.inject({method,url,payload,headers:{authorization:'Bearer '+config.privateCredential!.token,'x-mote-ingress-version':'2'}});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const originals:string[]=[];
 for(const externalId of ['one','two']){
  if(!(await node.sources.listSources()).some(source=>source.id==='generated-auto'))assert.equal((await api('POST','/api/sources',{id:'generated-auto',name:'Generated automatic source',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'})).statusCode,200);
  const result=await api('PUT','/api/sources/generated-auto/items',{externalId,revision:'1',observedAt:'2026-09-01T00:00:00Z',kind:'message',layer:'original',text:'Generated speaker: I felt uncertain.',document:{contentRole:'transcript',recordedAt:'2026-09-01T00:00:00Z',timeBasis:'recorded'}});assert.equal(result.statusCode,200,result.body);originals.push(result.json().id);await node.materialOrganizer.tick();await node.sourcePipelines.tick();
 }
 assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true),1,'the ordinary automatic scheduler packs both receipt-authorized materials');
 const job=(await node.memoryPipeline.list()).find(value=>value.automaticGrants?.length===2)!;assert.ok(job);assert.equal((await node.memoryPipeline.run(job.id)).status,'waiting_for_input');
 const pending=(await api('GET','/api/owner-questions?operationId='+encodeURIComponent('memory:'+job.id))).json().items;assert.equal(pending.length,2);
 const reply=(question:any)=>api('POST','/api/owner-questions/'+question.id+'/reply',{requestId:randomUUID(),expectedRevision:question.revision,action:'answer',choiceId:'first'});
 return {node,api,job,pending,reply,originals,control};
}

for(const later of [false,true])test('C5 pre-upgrade first-speaker choice on '+(later?'a later turn':'the complete single turn'),async t=>{
 const f=await autonomyFixture(t),{memoryPipeline:pipeline,sourcePipelines,featureServices:{ownerQuestions}}=f.node;
 const quote='I felt uncertain.',text='Generated speaker: '+quote;
 const target=await ingestMessage(f,'one',(later?'Speaker A: How did you feel?\n':'')+text);
 const peer=await ingestMessage(f,'two',text);
 assert.equal(await sourcePipelines.drainMemory({
  create:input=>pipeline.create(input),state:id=>pipeline.state(id),cancel:(id,options)=>pipeline.cancel(id,options),run:async()=>{},
 },true),1);
 const [queued]=await pipeline.list(),selected=await pipeline.get(queued.id);
 assert.equal(selected.automaticGrants?.length,2);
 assert.deepEqual(selected.batches.flatMap(b=>b.evidenceRanges).filter(r=>r.id===target.id),[range(target)]);
 // 289f1c2a6 persisted only these three context fields. Restore today's
 // provider before reopening the profile and submitting the original choice.
 const prompt='Which generated speaker corresponds to you?';
 const choice={id:'first',label:'First speaker',answer:'The first speaker corresponds to me.'};
 const create=ownerQuestions.create.bind(ownerQuestions);
 const legacy=t.mock.method(ownerQuestions,'create',(...[ref,input]:Parameters<typeof create>)=>{
  const {jobId,batchId,member}=input.context as {jobId:string;batchId:string;member:MemoryWorkMember};
  return create(ref,{...input,context:{jobId,batchId,member}});
 });
 const {job,questions}=await historical(t,f,selected,{question:({id})=>({prompt,choices:[choice],evidence:[{id,quote}]})})
  .finally(()=>legacy.mock.restore());
 assert.equal(questions.length,2);
 const [old,sibling]=[target,peer].map(a=>commands(f,job.id,questions.find(q=>q.evidence[0].id===a.id)!));
 const stored=await f.node.store.db.get<{payload:string}>("SELECT json->>'private' AS payload FROM owner_questions WHERE id=$1",[old.pending.id]);
 assert.deepEqual(Object.keys(JSON.parse(stored!.payload).context).sort(),['batchId','jobId','member']);
 await f.restart();
 const pending=await old.read();
 assert.equal(pending.state,'open');assert.equal(pending.prompt,prompt);assert.deepEqual(pending.choices,[choice]);
 assert.deepEqual(await published(f),[]);
 f.respond(({members:[{id}]})=>{
  const claim=uncertaintyClaim(id);
  if(later&&f.calls.length>1){
   claim.statement=`A participant felt uncertain [${id}]`;
   claim.admission={...claim.admission,layer:'observation',attribution:'observed'};
  }
  return {json:{memories:[claim]}};
 });
 const reply=await f.api('POST','/api/owner-questions/'+pending.id+'/reply',
  {requestId:randomUUID(),expectedRevision:pending.revision,action:'answer',choiceId:'first'});
 assert.equal(reply.statusCode,200,reply.body);
 const saved=await old.read();assert.equal(saved.state,'answered');assert.equal(saved.messages.at(-1)?.text,choice.answer);
 assert.ok(saved.continuationId);
 const child=await f.node.memoryPipeline.run(saved.continuationId.slice('memory:'.length));f.check();
 assert.equal(child.status,'completed',child.errorCode);assert.equal(child.continuationOf,job.id);
 if(later)assert.ok(child.batches[0].validationFailures?.some(v=>v.details?.problem==='ambiguous_attribution'));
 const id=saved.evidence[0].id;assert.notEqual(id,target.id);
 assert.deepEqual((await published(f)).map(m=>[m.admission.attribution,m.evidence.map(e=>[e.id,e.quote,e.offset])]),
  [[later?'observed':'user',[[id,quote,target.text.indexOf(quote)]]]]);
 assert.deepEqual(await f.checkpoints(),[id]);assert.deepEqual(await sibling.read(),sibling.pending);
});

for(const [turn,text,attribution] of [
 ['a single turn','Generated speaker: I felt uncertain.','user'],
 ['a second speaker','Speaker A: I feel confident\nSpeaker B: I felt uncertain.','observed'],
 ['a second speaker after a hyphen-delimited turn','Speaker A - I feel confident\nSpeaker B: I felt uncertain.','observed'],
] as const)test('current first-speaker decision on '+turn,async t=>{
 const f=await autonomyFixture(t),target=await ingestMessage(f,'call',text),quote='I felt uncertain.';
 const row=question(target.id,quote,'Which personal declaration do you want to add to this generated record?');
 const choice={id:'first',label:'Record my account',answer:'The first speaker corresponds to me.'};
 row.question.purpose='decision';row.question.choices=[choice];
 f.respond(()=>({json:{memories:[],coverage:[row]}}));
 const job=await f.run((await f.create([target])).id);
 assert.equal(job.status,'waiting_for_input',job.errorCode);
 assert.deepEqual(job.batches.flatMap(b=>b.evidenceRanges),[range(target)]);
 const [pending]=await f.questions(job.id);assert.deepEqual(pending.choices,[choice]);
 let offered=false;
 f.respond(({members:[{id}]})=>{
  const claim=uncertaintyClaim(id);
  if(offered){
   claim.statement=`A participant felt uncertain [${id}]`;
   claim.admission={...claim.admission,layer:'observation',attribution:'observed'};
  }
  offered=true;
  return {json:{memories:[claim]}};
 });
 const reply=await f.api('POST','/api/owner-questions/'+pending.id+'/reply',
  {requestId:randomUUID(),expectedRevision:pending.revision,action:'answer',choiceId:choice.id});
 assert.equal(reply.statusCode,200,reply.body);
 const saved=reply.json();assert.equal(saved.state,'answered');assert.equal(saved.messages.at(-1).text,choice.answer);
 const child=await f.run(saved.continuationId.slice('memory:'.length));
 assert.equal(child.status,'completed',child.errorCode);
 assert.deepEqual((await published(f)).map(m=>[m.admission.attribution,m.evidence.map(e=>[e.id,e.quote,e.offset])]),
  [[attribution,[[saved.evidence[0].id,quote,text.indexOf(quote)]]]]);
 if(attribution==='observed')assert.ok(child.batches[0].validationFailures?.some(v=>v.details?.problem==='ambiguous_attribution'));
});

for(const mutation of ['none','explicit-cancel','recipe-revoke','delete-current'] as const)test(`automatic pooled owner questions retain independent scope after another reply: ${mutation}`,{timeout:30000},async t=>{
 const f=await fixture(t),first=f.pending[0],second=f.pending[1];
 const answered=await f.reply(first);assert.equal(answered.statusCode,200,answered.body);const continuation=await f.node.memoryPipeline.run(answered.json().continuationId.slice('memory:'.length));assert.equal(continuation.status,'completed',JSON.stringify(continuation.batches));
 const retired=await f.node.store.db.all("SELECT json::text AS json FROM memory_batches WHERE job_id=$1 AND json->>'privateRetired'='true'", [f.job.id]);assert.ok(retired.length);for(const row of retired)assert.doesNotMatch(String(row.json),/aes:|itemAnnotations|\"question\":/,'updating replacement metadata cannot restore retired private prose');
 // Drain the durable revocation caused by the first material's declaration.
 await f.node.sourcePipelines.drainMemory(f.node.memoryPipeline,false);
 assert.equal((await f.node.memoryPipeline.get(f.job.id)).cancellationCause,'authority');
 const current=await f.api('GET','/api/owner-questions/'+second.id);assert.equal(current.statusCode,200,current.body);assert.equal(current.json().state,'open','another material changing must not obsolete this current original');
 const cards=(await f.api('GET','/api/work-activity')).json().items.filter((item:any)=>item.kind==='memory');assert.equal(cards.length,1,'the current continuation belongs to its original Activity goal');const card=cards[0];assert.equal(card.progress.total,2);assert.equal(card.progress.needsInput,1);assert.equal(card.progress.completed,1);assert.ok(card.technical.operationIds.includes(answered.json().continuationId));
 const attention=(await f.api('GET','/api/work-activity?state=attention')).json().items;
 assert.ok(attention.some((item:any)=>item.id===card.id),'an open sibling question still appears in Activity attention');
 const detail=(await f.api('GET','/api/work-activity/'+encodeURIComponent(card.id))).json();assert.deepEqual(detail.progress,card.progress);assert.equal(detail.technical.operationIds.length,2);assert.ok(detail.branches.some((branch:any)=>branch.operationId===answered.json().continuationId));assert.ok(detail.branches.some((branch:any)=>branch.operationId==='memory:'+f.job.id&&branch.state==='needs_input'));assert.equal(card.artifacts[0].count,1);assert.equal(detail.artifacts[0].count,1,'current reviewed continuation memories remain in their original goal');
 if(mutation==='explicit-cancel')assert.equal((await f.api('POST','/api/memory-jobs/'+f.job.id+'/cancel')).statusCode,200);
 if(mutation==='recipe-revoke')assert.equal((await f.api('PUT','/api/memory-recipe-settings',{sourceId:'generated-auto',recipes:[{id:'mote.daily-event-memory',version:'2'}]})).statusCode,200);
 if(mutation==='delete-current'){
  const dependency=await f.node.store.db.get("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='owner_question' AND owner_id=$1 AND role='evidence'", [second.id]);assert.ok(dependency);await f.node.store.delete(String(dependency.evidence_id));
 }
 if(mutation!=='none'){
  const currentActivity=(await f.api('GET','/api/work-activity/'+encodeURIComponent(card.id))).json();
  assert.equal(currentActivity.progress.needsInput,0,'withdrawal removes the old question before another read or reply');
 }
 const result=await f.reply(current.json());assert.equal(result.statusCode,mutation==='none'?200:409,result.body);
 if(mutation==='none')assert.equal(result.json().state,'answered');
 else assert.equal((await f.api('GET','/api/owner-questions/'+second.id)).json().state,'superseded');
});

test('forgetting an answered original retires both its question and its private declaration',{timeout:30000},async t=>{
 const f=await fixture(t),question=f.pending[0],response=await f.reply(question);assert.equal(response.statusCode,200,response.body);const answered=response.json();await f.node.memoryPipeline.run(answered.continuationId.slice('memory:'.length));
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM context_annotations WHERE target_type='item' AND target_id=$1", [question.materialId]))!.n,1);
 const original=await f.node.store.db.get("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='owner_question' AND owner_id=$1 AND role='evidence'", [question.id]);assert.ok(original);await f.node.store.delete(String(original.evidence_id));
 const retired=(await f.api('GET','/api/owner-questions/'+question.id)).json();assert.equal(retired.state,'superseded');assert.equal(retired.messages.length,0);assert.equal((await f.node.store.db.get("SELECT count(*) n FROM context_annotations WHERE target_type='item' AND target_id=$1", [question.materialId]))!.n,0);
 for(const row of await f.node.store.db.all('SELECT json::text AS json FROM owner_questions WHERE id=$1', [question.id]))assert.doesNotMatch(String(row.json),/aes:|The first speaker corresponds/);
 const remaining=(await f.api('GET','/api/owner-questions/'+f.pending[1].id)).json();assert.equal(remaining.state,'open','forgetting one original preserves the other independent owner question');
});

test('an owner-authorized continuation remains running in its original Activity goal until fresh review finishes',{timeout:30000},async t=>{
 const f=await fixture(t);let release!:()=>void,started!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{started=resolve;});f.control.beforeDeclared=()=>{started();return hold;};
 const answer=await f.reply(f.pending[0]);assert.equal(answer.statusCode,200,answer.body);await entered;
 try{
 const cards=(await f.api('GET','/api/work-activity')).json().items.filter((item:any)=>item.kind==='memory');assert.equal(cards.length,1);assert.equal(cards[0].state,'running');assert.ok(cards[0].technical.operationIds.includes(answer.json().continuationId));assert.equal(cards[0].artifacts.length,0);
 const detail=(await f.api('GET','/api/work-activity/'+encodeURIComponent(cards[0].id))).json();assert.equal(detail.state,'running');assert.deepEqual(detail.progress,cards[0].progress);assert.ok(detail.branches.some((branch:any)=>branch.operationId===answer.json().continuationId&&branch.state==='running'));
 }finally{release();}const child=await f.node.memoryPipeline.run(answer.json().continuationId.slice('memory:'.length));assert.equal(child.status,'completed');assert.equal(child.memoryIds.length,1);
});

test('explicit cancellation of a completed unknown evaluation prevents later new information from resuming it',{timeout:30000},async t=>{
 const f=await fixture(t);for(const question of f.pending){const response=await f.api('POST','/api/owner-questions/'+question.id+'/reply',{requestId:randomUUID(),expectedRevision:question.revision,action:'unknown'});assert.equal(response.statusCode,200,response.body);}
 await new Promise<void>(resolve=>setImmediate(resolve));assert.equal((await f.node.memoryPipeline.get(f.job.id)).status,'completed');assert.equal((await f.api('POST','/api/memory-jobs/'+f.job.id+'/cancel')).statusCode,200);
 const closed=(await f.api('GET','/api/owner-questions/'+f.pending[0].id)).json();assert.equal(closed.state,'superseded');assert.equal((await f.reply(closed)).statusCode,409);
});

for(const cause of ['owner','authority'] as const)test(`${cause} parent cancellation fences a late continuation review according to its independent authority`,{timeout:30000},async t=>{
 const f=await fixture(t);let release!:()=>void,started!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{started=resolve;});f.control.beforeDeclared=input=>{if(input.traceContext?.phase==='extract'){started();return hold;}return Promise.resolve();};
 const response=await f.reply(f.pending[0]);assert.equal(response.statusCode,200,response.body);assert.match(response.json().outcome,/重新提取并校验/);assert.doesNotMatch(response.json().outcome,/独立复核/);const childId=response.json().continuationId.slice('memory:'.length);await entered;
 try{
  // End the unrelated pending evaluation, so stopping the completed parent
  // must still stop its admitted child when the owner explicitly asks.
  const sibling=f.pending[1],closed=await f.api('POST','/api/owner-questions/'+sibling.id+'/reply',{requestId:randomUUID(),expectedRevision:sibling.revision,action:'unknown'});assert.equal(closed.statusCode,200,closed.body);await new Promise<void>(resolve=>setImmediate(resolve));assert.equal((await f.node.memoryPipeline.get(f.job.id)).status,'completed');
  const child=await f.node.memoryPipeline.get(childId),grandchild=await f.node.memoryPipeline.create({evidenceIds:child.evidenceIds,recipes:child.recipes,originKey:'generated-grandchild-'+cause});
  // A generated durable descendant fixture checks transitive cancellation;
  // the in-flight child above uses the real owner reply entry point.
  await f.node.store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{continuationOf}',to_jsonb($1::text)) WHERE id=$2", [childId,grandchild.id]);
  if(cause==='owner')assert.equal((await f.api('POST','/api/memory-jobs/'+f.job.id+'/cancel')).statusCode,200);else await f.node.memoryPipeline.cancel(f.job.id,{cause:'authority'});
  assert.equal((await f.node.memoryPipeline.get(childId)).status,cause==='owner'?'cancelled':'running');assert.equal((await f.node.memories.list()).length,0,'the blocked independent review has not committed');
  assert.equal((await f.node.memoryPipeline.get(grandchild.id)).status,cause==='owner'?'cancelled':'queued','explicit cancellation reaches every structural descendant; grant revocation does not');
 }finally{release();}
 const child=await f.node.memoryPipeline.run(childId);assert.equal(child.status,cause==='owner'?'cancelled':'completed');assert.equal((await f.node.memories.list()).length,cause==='owner'?0:1,'a late review cannot save Memory after explicit parent cancellation');
});

test('an automatic owner question and its legacy link resolve pending work and the saved reply',async t=>{
 const f=await fixture(t),question=f.pending[0];
 assert.equal(question.workId,'memory-family:'+f.job.id);
 const paths=[question.workId,question.operationId].map(id=>'/api/work-activity/'+encodeURIComponent(id));
 for(const path of paths){
  const waiting=await f.api('GET',path);assert.equal(waiting.statusCode,200,waiting.body);
  assert.equal(waiting.json().state,'needs_input');
  assert.deepEqual((await f.api('GET',path+'/memory-results')).json(),{ids:[],total:0,nextCursor:null});
 }
 const reply=await f.reply(question);assert.equal(reply.statusCode,200,reply.body);
 assert.equal(reply.json().workId,question.workId);
 const child=await f.node.memoryPipeline.run(reply.json().continuationId.slice('memory:'.length));
 assert.equal(child.memoryIds.length,1);
 for(const path of paths){
  const detail=(await f.api('GET',path)).json();
  assert.equal(detail.state,'needs_input','the other open question is still pending');
  assert.ok(detail.technical.operationIds.includes(reply.json().continuationId));
  assert.deepEqual((await f.api('GET',path+'/memory-results')).json().ids,child.memoryIds);
 }
});
