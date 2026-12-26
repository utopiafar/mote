import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import type {QueryInput} from '@mote/agent';
import {
 ideasIgnoreAllResultSchema,ideasViewSchema,
 type ConversationTaskStatus,type IdeaItem,type NavState,type QueryResult,type QueryScope,
} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {AssistantCardPublication} from '../src/assistant-cards.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {OwnerQuestionProvider} from '../src/owner-question-contract.js';
import {checkOldEpochRefusal} from './helpers/pg-catalog.js';
import {observeRowWrites} from './fixtures/pg-writer.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {TaskRecords} from '../src/task-records.js';

const token='generated-ideas-owner',headers={authorization:'Bearer '+token};
const all:QueryScope={kind:'all'};
const scoped=(scope:QueryScope)=>new URLSearchParams({scope:JSON.stringify(scope)});
const ideasUrl=(scope:QueryScope=all)=>'/api/assistant/ideas?'+scoped(scope);
const ignoreAllUrl='/api/assistant/ideas/ignore-all';
const captureAt='2026-11-20T01:00:00Z';
type Original={id:string;text:string};

async function until(check:()=>boolean|Promise<boolean>,label:string){
 const end=Date.now()+10_000;
 while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}
 throw Error('Timed out waiting for '+label);
}

async function fixture(t:TestContext,options:{configured?:boolean;query?:(input:QueryInput)=>Promise<QueryResult>}={}){
 const directory=mkdtempSync(join(tmpdir(),'mote-ideas-'));
 const config:ConfigurationPlatformOptions={
  path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},
  initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},
   server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
   models:{deployment:{model:options.configured?'generated-model':'',apiKey:options.configured?'generated-key':'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
    embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}},
 };
 const node=await buildApp(config,{backgroundWorker:false,agent:{
  configured:Boolean(options.configured),
  query:options.query??(async()=>{throw Error('Unexpected model call');}),
  close:async()=>{},
 }});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const {app,store,featureServices}=node,{assistantCards:cards,ownerQuestions:questions}=featureServices;
 const provider:OwnerQuestionProvider={
  id:'fixture.ideas',version:'1',installationEpoch:'generated',validate:()=>true,
  answer:()=>({kind:'continued',continuationId:'fixture:continued'}),
 };
 await questions.register(provider);

 const capture=async(text:string):Promise<Original>=>{
  const id=randomUUID();
  await store.ingest({id,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:captureAt,durationMs:0,ocrText:text});
  return {id,text};
 };
 const publish=async (kind:AssistantCardPublication['kind'],original?:Original,override:Partial<AssistantCardPublication>={},expectedRevision?:number)=>
  await cards.publish({id:randomUUID(),kind,matterId:null,version:'v1',state:'open',title:'Generated '+kind,body:'Generated card detail',
   evidence:original?[{id:original.id,quote:original.text}]:[],evidenceDependencies:{version:1,complete:true,ids:original?[original.id]:[]},
   ...override},expectedRevision,all,()=>{});
 const question=async (original?:Original)=>await questions.create(provider,{
  key:randomUUID(),operationId:'fixture:ideas',workId:'fixture:ideas',title:'Generated clarification',
  prompt:'Which generated record should be used?',choices:[],evidence:original?[{id:original.id,quote:original.text}]:[],
  dependencyIds:original?[original.id]:[],
 });
 const read=async(scope:QueryScope=all)=>{
  const response=await app.inject({url:ideasUrl(scope),headers});
  assert.equal(response.statusCode,200,response.body);
  return ideasViewSchema.parse(response.json());
 };
 const nav=async()=>{
  const response=await app.inject({url:'/api/nav-state',headers});
  assert.equal(response.statusCode,200,response.body);
  return {count:response.json<NavState>().badges.ideas,etag:response.headers.etag};
 };
 const ignoreAll=(upToSeq:number,upToQuestionAt?:number,viewRevision?:string)=>app.inject({method:'POST',url:ignoreAllUrl,headers,payload:{upToSeq,...upToQuestionAt!==undefined?{upToQuestionAt}:{},...viewRevision!==undefined?{viewRevision}:{}}});
 const taskInput=async(item:IdeaItem)=>{
  const response=await app.inject({url:'/api/assistant-cards/'+item.id+'?'+scoped(all),headers});
  assert.equal(response.statusCode,200,response.body);
  const card=response.json<Awaited<ReturnType<typeof cards.get>>>();
  assert.ok(card);
  assert.equal(card.revision,item.revision);
  assert.ok(card.taskScope);
  return {cardId:item.id,expectedRevision:item.revision,goal:card.title,scope:card.taskScope,requestId:randomUUID()};
 };
 const start=(input:Awaited<ReturnType<typeof taskInput>>)=>app.inject({method:'POST',url:'/api/assistant/tasks',headers,payload:input});
 return {app,store,cards,organizer:node.materialOrganizer,questions,capture,publish,question,read,nav,ignoreAll,taskInput,start,connections:node.connections};
}

test('ID1-01 suggestions, question cards and clarifications share the list and badge',async t=>{
 const f=await fixture(t),original=await f.capture('Generated scope for suggestions');
 const first=await f.publish('suggestion',original),second=await f.publish('suggestion',original);
 const question=await f.publish('question',original),clarification=await f.question(original);
 await f.publish('activity',original);
 await f.publish('suggestion',original,{state:'resolved'});
 const view=await f.read();
 assert.deepEqual(view.mine.map(item=>item.id),[second.id,first.id]);
 assert.ok(view.mine.every(item=>item.source==='card'&&item.kind==='suggestion'));
 assert.deepEqual(view.mine[0].actions,['start','later','ignore']);
 assert.deepEqual(view.yours.map(item=>[item.id,item.source,item.kind,item.actions]),[
  [question.id,'card','question',['answer','later','ignore']],
  [clarification.id,'owner-question','needs-info',['answer']],
 ]);
 assert.deepEqual(view.started,[]);
 assert.equal(view.watermark,view.yours[0].seq);
 assert.equal((await f.nav()).count,4);
 assert.equal((await f.read()).revision,view.revision);
});

test('ID1-02 starting a suggestion moves it into started with honest task progress',async t=>{
 const f=await fixture(t),original=await f.capture('Generated accepted suggestion original');
 const card=await f.publish('suggestion',original);
 const before=await f.read();
 assert.equal((await f.nav()).count,1);
 const command=await f.taskInput(before.mine[0]);
 const response=await f.start({...command,goal:'Generated edited task goal'});
 assert.equal(response.statusCode,200,response.body);
 const {taskId}=response.json<{taskId:string}>();
 const current=await f.read(),record=await new TaskRecords(f.store).get(taskId);
 assert.deepEqual(current.mine,[]);
 assert.equal(current.started.length,1);
 assert.equal(current.started[0].taskId,taskId);
 assert.equal(current.started[0].title,'Generated edited task goal');
 assert.equal(current.started[0].state,record.state);
 assert.equal(current.started[0].progress,record.state==='blocked'?'需要你补充':'已完成 0/1');
 assert.ok(Date.parse(current.started[0].updatedAt)>=Date.parse(record.updatedAt));
 assert.notEqual(current.revision,before.revision);
 assert.equal((await f.cards.get(card.id,all)).acceptedTaskId,taskId);
 assert.equal((await f.nav()).count,0);
});

test('a started suggestion waiting on its own owner question is not duplicated and flows back to started and main chat after reply',async t=>{
 let calls=0;
 const f=await fixture(t,{
  configured:true,
  query:async input=>{
   calls++;
   const id=input.evidenceIds?.[0]!;
   if(calls===1){
    return {
     answer:JSON.stringify({state:'needs_owner_input',question:{
      prompt:'Generated monthly due date question?',reason:'Missing due day',choices:[],
      evidence:[{id,quote:'Generated rent reminder original',offset:0}],
     }}),
     citations:[{id,snippet:'Generated rent reminder original'}],
     evidenceDependencies:{version:1,complete:true,ids:[id]},
     trace:[],runId:randomUUID(),
    };
   }
   return {
    answer:JSON.stringify({answer:'Generated rent reminder prepared for the first of each month.',actions:[]}),
    citations:[{id,snippet:'Generated rent reminder original'}],
    evidenceDependencies:{version:1,complete:true,ids:[id]},
    trace:[],runId:randomUUID(),
   };
  },
 });
 const original=await f.capture('Generated rent reminder original');
 await f.publish('suggestion',original,{title:'Generated offer: set up monthly rent reminder'});
 const before=await f.read();
 const command=await f.taskInput(before.mine[0]);
 const started=await f.start(command);
 assert.equal(started.statusCode,200,started.body);
 const {taskId}=started.json<{taskId:string}>();
 const records=new TaskRecords(f.store);
 await until(async ()=>(await records.get(taskId)).state==='blocked','task blocked on clarification');

 // Only one row appears in Ideas (under yours), never duplicated in started.
 const waiting=await f.read();
 assert.deepEqual(waiting.mine,[]);
 assert.deepEqual(waiting.started,[],'a started task with an active clarification in yours must not appear twice');
 assert.equal(waiting.yours.length,1);
 assert.equal(waiting.yours[0].source,'owner-question');
 assert.equal(waiting.yours[0].detail,'Generated monthly due date question?');
 assert.equal((await f.nav()).count,1);

 // Answering the clarification resumes the same task and removes it from yours.
 const reply=await f.app.inject({method:'POST',url:'/api/owner-questions/'+waiting.yours[0].id+'/reply',headers,
  payload:{requestId:randomUUID(),expectedRevision:waiting.yours[0].revision,action:'answer',answer:'1st of each month, 2 days early'}});
 assert.equal(reply.statusCode,200,reply.body);
 await until(async ()=>(await records.get(taskId)).state==='succeeded','resumed task succeeded');

 const finished=await f.read();
 assert.deepEqual(finished.yours,[]);
 assert.equal((await f.nav()).count,0);
 assert.equal(finished.started.length,1);
 assert.equal(finished.started[0].taskId,taskId);
 assert.equal(finished.started[0].state,'succeeded');
 assert.match(finished.started[0].progress??'',/2\/2/);

 // The completed suggestion task also surfaces in the main conversation task stream.
 const main=(await f.app.inject({url:'/api/conversations/main',headers})).json<{id:string}>();
 const chatTasksResponse=await f.app.inject({url:`/api/conversations/${main.id}/assistant-tasks`,headers});
 assert.equal(chatTasksResponse.statusCode,200,chatTasksResponse.body);
 const chatTasks=chatTasksResponse.json<{items:ConversationTaskStatus[]}>().items;
 const match=chatTasks.find(item=>item.task.id===taskId);
 assert.ok(match,'suggestion task is surfaced in main chat');
 assert.equal(match.task.state,'completed');
 assert.equal(match.resultAvailable,true);
 assert.equal(match.turnId,undefined);
 assert.equal(match.task.goal,'Generated offer: set up monthly rent reminder');
});

test('ignoring a blocked suggestion clarification returns the task to started with blocked status instead of 1/1 completed',async t=>{
 const f=await fixture(t,{
  configured:true,
  query:async input=>{
   const id=input.evidenceIds?.[0]!;
   return {
    answer:JSON.stringify({state:'needs_owner_input',question:{
     prompt:'Generated question to ignore?',reason:'Missing info',choices:[],
     evidence:[{id,quote:'Generated blocked original',offset:0}],
    }}),
    citations:[{id,snippet:'Generated blocked original'}],
    evidenceDependencies:{version:1,complete:true,ids:[id]},
    trace:[],runId:randomUUID(),
   };
  },
 });
 const original=await f.capture('Generated blocked original');
 await f.publish('suggestion',original,{title:'Generated blocked suggestion'});
 const command=await f.taskInput((await f.read()).mine[0]);
 const response=await f.start(command);assert.equal(response.statusCode,200,response.body);
 const {taskId}=response.json<{taskId:string}>();
 const records=new TaskRecords(f.store);
 await until(async ()=>(await records.get(taskId)).state==='blocked','task blocked');

 const waiting=await f.read();
 assert.equal(waiting.yours.length,1);
 assert.equal(waiting.started.length,0);
 const ignored=await f.ignoreAll(waiting.watermark,waiting.questionWatermark,waiting.revision);
 assert.equal(ignored.statusCode,200,ignored.body);

 const after=await f.read();
 assert.deepEqual(after.yours,[]);
 assert.equal((await f.nav()).count,0);
 assert.equal(after.started.length,1);
 assert.equal(after.started[0].taskId,taskId);
 assert.equal(after.started[0].state,'blocked');
 assert.equal(after.started[0].progress,'需要你补充','blocked task must never report Completed 1/1');
});

test('main chat can stop a suggestion task while another conversation cannot see or stop it',async t=>{
 let release!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 t.after(()=>release());
 const f=await fixture(t,{
  configured:true,
  query:async input=>{
   await gate;
   const id=input.evidenceIds?.[0]!;
   return {answer:JSON.stringify({answer:'Generated late result',actions:[]}),citations:[{id,snippet:'Generated stoppable original'}],
    evidenceDependencies:{version:1,complete:true,ids:[id]},trace:[],runId:randomUUID()};
  },
 });
 const original=await f.capture('Generated stoppable original');
 await f.publish('suggestion',original,{title:'Generated stoppable suggestion'});
 const command=await f.taskInput((await f.read()).mine[0]);
 const response=await f.start(command);assert.equal(response.statusCode,200,response.body);
 const {taskId}=response.json<{taskId:string}>();

 const main=(await f.app.inject({url:'/api/conversations/main',headers})).json<{id:string}>();
 const mainTasks=(await f.app.inject({url:`/api/conversations/${main.id}/assistant-tasks`,headers})).json<{items:ConversationTaskStatus[]}>().items;
 assert.ok(mainTasks.some(item=>item.task.id===taskId));

 const otherId=randomUUID();
 const otherTasks=(await f.app.inject({url:`/api/conversations/${otherId}/assistant-tasks`,headers})).json<{items:ConversationTaskStatus[]}>().items;
 assert.deepEqual(otherTasks,[]);
 const denied=await f.app.inject({method:'POST',url:`/api/conversations/${otherId}/assistant-tasks/${taskId}/cancel`,headers});
 assert.equal(denied.statusCode,404);

 const stopped=await f.app.inject({method:'POST',url:`/api/conversations/${main.id}/assistant-tasks/${taskId}/cancel`,headers});
 assert.equal(stopped.statusCode,200,stopped.body);
 assert.equal(stopped.json().state,'cancelled');
 const remaining=(await f.app.inject({url:`/api/conversations/${main.id}/assistant-tasks`,headers})).json<{items:ConversationTaskStatus[]}>().items;
 assert.deepEqual(remaining,[]);
});

test('main chat cannot cancel a suggestion task after its original is excluded or its card is republished',async t=>{
 let release!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 t.after(()=>release());
 const f=await fixture(t,{
  configured:true,
  query:async input=>{
   await gate;
   const id=input.evidenceIds?.[0]!;
   return {answer:JSON.stringify({answer:'Generated late result',actions:[]}),citations:[{id,snippet:'Generated'}],
    evidenceDependencies:{version:1,complete:true,ids:[id]},trace:[],runId:randomUUID()};
  },
 });
 const main=(await f.app.inject({url:'/api/conversations/main',headers})).json<{id:string}>();

 // Case 1: excluding the original revokes card visibility and blocks main-chat cancellation.
 const excludedOriginal=await f.capture('Generated excluded cancel original');
 await f.publish('suggestion',excludedOriginal,{title:'Generated excluded task'});
 const firstCommand=await f.taskInput((await f.read()).mine[0]);
 const firstTaskId=(await f.start(firstCommand)).json<{taskId:string}>().taskId;
 await f.store.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb),privacy_excluded=true WHERE id=$1", [excludedOriginal.id]);
 const deniedExcluded=await f.app.inject({method:'POST',url:`/api/conversations/${main.id}/assistant-tasks/${firstTaskId}/cancel`,headers});
 assert.equal(deniedExcluded.statusCode,404);

 // Case 2: republishing the accepted card supersedes its version and blocks main-chat cancellation.
 const updatedOriginal=await f.capture('Generated republished cancel original');
 const card=await f.publish('suggestion',updatedOriginal,{title:'Generated versioned task'});
 const secondCommand=await f.taskInput((await f.read()).mine[0]);
 const secondTaskId=(await f.start(secondCommand)).json<{taskId:string}>().taskId;
 const currentCard=await f.cards.get(card.id,all);
 await f.publish('suggestion',updatedOriginal,{id:card.id,version:'v2',title:'Generated updated task'},currentCard.revision);
 const deniedSuperseded=await f.app.inject({method:'POST',url:`/api/conversations/${main.id}/assistant-tasks/${secondTaskId}/cancel`,headers});
 assert.equal(deniedSuperseded.statusCode,404);
});

test('ID1-03 a stale watermark keeps new cards and newly published versions',async t=>{
 const f=await fixture(t);
 const edited=await f.publish('suggestion'),dismissed=await f.publish('question'),clarification=await f.question();
 const before=await f.read();
 const fresh=await f.publish('suggestion');
 await f.publish('suggestion',undefined,{id:edited.id,version:'v2'},edited.revision);
 const response=await f.ignoreAll(before.watermark);
 assert.equal(response.statusCode,200,response.body);
 const result=ideasIgnoreAllResultSchema.parse(response.json()),after=await f.read();
 assert.deepEqual(result,{ignored:1,revision:after.revision});
 assert.deepEqual(after.mine.map(item=>item.id),[edited.id,fresh.id]);
 assert.ok(after.mine.every(item=>item.seq>before.watermark));
 assert.deepEqual(after.yours.map(item=>item.id),[clarification.id]);
 assert.equal((await f.cards.get(dismissed.id,all)).feedback.at(-1)?.action,'ignore');
 assert.equal((await f.nav()).count,3);
 const retried=await f.ignoreAll(before.watermark);
 assert.equal(retried.statusCode,200,retried.body);
 assert.deepEqual(retried.json(),{ignored:0,revision:after.revision});
});

test('ID2-04 bulk ignore dismisses the clarifications the surface has seen',async t=>{
 const f=await fixture(t),card=await f.publish('suggestion'),question=await f.question();
 const before=await f.read();
 assert.equal(before.mine.length,1);
 assert.equal(before.yours.length,1);
 assert.ok(before.questionWatermark>0);
 assert.equal((await f.nav()).count,2);
 const response=await f.ignoreAll(before.watermark,before.questionWatermark,before.revision);
 assert.equal(response.statusCode,200,response.body);
 const result=ideasIgnoreAllResultSchema.parse(response.json()),after=await f.read();
 assert.deepEqual(result,{ignored:2,revision:after.revision});
 assert.deepEqual(after.mine,[]);
 assert.deepEqual(after.yours,[]);
 assert.equal(after.questionWatermark,0);
 assert.equal((await f.nav()).count,0);
 const detail=await f.app.inject({url:'/api/owner-questions/'+question.id,headers});
 assert.equal(detail.statusCode,200,detail.body);
 assert.equal(detail.json().state,'ignored','ignoring the Ideas row resolves the question as ignored');
 assert.equal('ignoredAt' in detail.json(),false);
 assert.deepEqual((await f.cards.get(card.id,all)).feedback.map(value=>value.action),['ignore']);
});

test('ID2-04 a clarification created after the read stays even in the same millisecond',async t=>{
 const f=await fixture(t),at=Date.parse('2026-11-21T06:00:00Z');
 t.mock.timers.enable({apis:['Date'],now:at});
 const card=await f.publish('suggestion'),seen=await f.question();
 const before=await f.read();
 assert.deepEqual(before.mine.map(item=>item.id),[card.id]);
 assert.deepEqual(before.yours.map(item=>item.id),[seen.id]);
 assert.equal(before.questionWatermark,at);
 const unseen=await f.question();
 assert.equal(unseen.updatedAt,seen.updatedAt);
 t.mock.timers.setTime(at+1000);
 const response=await f.ignoreAll(before.watermark,before.questionWatermark,before.revision);
 assert.equal(response.statusCode,200,response.body);
 assert.equal(response.json().ignored,2,'the card and the clarification the surface read are dismissed');
 const after=await f.read();
 assert.deepEqual(after.mine,[]);
 assert.deepEqual(after.yours.map(item=>item.id),[unseen.id],'the clarification created after the read is outside its surface');
 assert.equal((await f.nav()).count,1);
 const detail=await f.app.inject({url:'/api/owner-questions/'+unseen.id,headers});
 assert.equal(detail.statusCode,200,detail.body);
 assert.equal(detail.json().state,'open');
 assert.equal('ignoredAt' in detail.json(),false);
});

test('ID2-04 two views at the same watermark cannot widen each other\'s bulk ignore',async t=>{
 const f=await fixture(t),at=Date.parse('2026-11-21T06:00:00Z');
 t.mock.timers.enable({apis:['Date'],now:at});
 const card=await f.publish('suggestion'),seen=await f.question();
 const first=await f.read();
 assert.deepEqual(first.mine.map(item=>item.id),[card.id]);
 assert.deepEqual(first.yours.map(item=>item.id),[seen.id]);
 const unseen=await f.question();
 assert.equal(unseen.updatedAt,seen.updatedAt);
 const second=await f.read();
 assert.deepEqual(new Set(second.yours.map(item=>item.id)),new Set([seen.id,unseen.id]));
 assert.equal(second.watermark,first.watermark);
 assert.equal(second.questionWatermark,first.questionWatermark);
 assert.notEqual(second.revision,first.revision);
 t.mock.timers.setTime(at+1000);
 const response=await f.ignoreAll(first.watermark,first.questionWatermark,first.revision);
 assert.equal(response.statusCode,200,response.body);
 assert.equal(response.json().ignored,2,'only the card and the clarification the first view displayed are dismissed');
 const after=await f.read(),nav=await f.nav();
 assert.deepEqual(after.mine,[]);
 assert.deepEqual(after.yours.map(item=>item.id),[unseen.id],'the clarification only the later view displayed stays');
 assert.equal(nav.count,1);
 const shown=await f.app.inject({url:'/api/owner-questions/'+seen.id,headers});
 assert.equal(shown.statusCode,200,shown.body);
 assert.equal(shown.json().state,'ignored');
 const hidden=await f.app.inject({url:'/api/owner-questions/'+unseen.id,headers});
 assert.equal(hidden.statusCode,200,hidden.body);
 assert.equal(hidden.json().state,'open');
});

test('ID2-04 the latest view can dismiss the complete list it displayed',async t=>{
 const f=await fixture(t),at=Date.parse('2026-11-21T06:00:00Z');
 t.mock.timers.enable({apis:['Date'],now:at});
 const card=await f.publish('suggestion'),seen=await f.question();
 const first=await f.read();
 assert.deepEqual(first.mine.map(item=>item.id),[card.id]);
 assert.deepEqual(first.yours.map(item=>item.id),[seen.id]);
 const unseen=await f.question();
 assert.equal(unseen.updatedAt,seen.updatedAt);
 const second=await f.read();
 assert.deepEqual(new Set(second.yours.map(item=>item.id)),new Set([seen.id,unseen.id]));
 assert.equal(second.watermark,first.watermark);
 assert.equal(second.questionWatermark,first.questionWatermark);
 assert.notEqual(second.revision,first.revision);
 t.mock.timers.setTime(at+1000);
 const response=await f.ignoreAll(second.watermark,second.questionWatermark,second.revision);
 assert.equal(response.statusCode,200,response.body);
 assert.equal(response.json().ignored,3,'the card and both clarifications this view displayed are dismissed');
 const after=await f.read(),nav=await f.nav();
 assert.deepEqual(after.mine,[]);
 assert.deepEqual(after.yours,[]);
 assert.equal(nav.count,0);
 for(const id of [seen.id,unseen.id]){
  const detail=await f.app.inject({url:'/api/owner-questions/'+id,headers});
  assert.equal(detail.statusCode,200,detail.body);
  assert.equal(detail.json().state,'ignored');
 }
});

test('ID2-04 a clarification retained by an older view can be dismissed after reloading',async t=>{
 const f=await fixture(t),at=Date.parse('2026-11-21T06:00:00Z');
 t.mock.timers.enable({apis:['Date'],now:at});
 const card=await f.publish('suggestion'),seen=await f.question();
 const first=await f.read();
 const unseen=await f.question();
 assert.equal(unseen.updatedAt,seen.updatedAt);
 const second=await f.read();
 assert.deepEqual(new Set(second.yours.map(item=>item.id)),new Set([seen.id,unseen.id]));
 t.mock.timers.setTime(at+1000);
 const narrowed=await f.ignoreAll(first.watermark,first.questionWatermark,first.revision);
 assert.equal(narrowed.statusCode,200,narrowed.body);
 assert.equal(narrowed.json().ignored,2,'the older view dismisses only the card and clarification it displayed');
 const retained=await f.read();
 assert.deepEqual(retained.mine,[]);
 assert.deepEqual(retained.yours.map(item=>item.id),[unseen.id]);
 assert.equal((await f.nav()).count,1);
 t.mock.timers.setTime(at+60_000);
 const reloaded=await f.read();
 assert.deepEqual(reloaded.yours.map(item=>item.id),[unseen.id]);
 assert.equal(reloaded.questionWatermark,Date.parse(unseen.updatedAt));
 const response=await f.ignoreAll(reloaded.watermark,reloaded.questionWatermark,reloaded.revision);
 assert.equal(response.statusCode,200,response.body);
 assert.equal(response.json().ignored,1,'the reloaded view dismisses the clarification it displayed');
 const after=await f.read();
 assert.deepEqual(after.mine,[]);
 assert.deepEqual(after.yours,[]);
 assert.equal((await f.nav()).count,0);
 const detail=await f.app.inject({url:'/api/owner-questions/'+unseen.id,headers});
 assert.equal(detail.statusCode,200,detail.body);
 assert.equal(detail.json().state,'ignored');
 assert.equal(detail.json().updatedAt,new Date(at+60_000).toISOString());
});

test('ID1-04 a snoozed card stays out of both views until tomorrow at 09:00',async t=>{
 const f=await fixture(t);
 let now=Date.parse('2026-11-21T08:00:00+08:00');
 t.mock.method(Date,'now',()=>now);
 const until='2026-11-22T09:00:00+08:00',card=await f.publish('suggestion');
 const before=await f.nav();
 const response=await f.app.inject({method:'POST',url:'/api/assistant-cards/'+card.id+'/feedback?'+scoped(all),
  headers,payload:{expectedRevision:card.revision,action:'later',until}});
 assert.equal(response.statusCode,200,response.body);
 const hidden=await f.read(),navHidden=await f.nav();
 assert.equal(before.count,1);
 assert.deepEqual(hidden.mine,[]);
 assert.equal(navHidden.count,0);
 now=Date.parse(until)-1;
 assert.equal((await f.read()).revision,hidden.revision);
 assert.equal((await f.nav()).etag,navHidden.etag);
 now++;
 const due=await f.read(),navDue=await f.nav();
 assert.deepEqual(due.mine.map(item=>item.id),[card.id]);
 assert.equal(navDue.count,1);
 assert.notEqual(navDue.etag,navHidden.etag);
 assert.notEqual(due.revision,hidden.revision);
});

test('ID1-05 two tabs starting the same revision admit only one task and batch',async t=>{
 const f=await fixture(t),original=await f.capture('Generated simultaneous start original');
 await f.publish('suggestion',original);
 const [idea]=(await f.read()).mine;
 const command=await f.taskInput(idea),inputs=[command,{...command,requestId:randomUUID()}];
 const responses=await Promise.all(inputs.map(f.start));
 assert.deepEqual(responses.map(response=>response.statusCode).sort(),[200,409]);
 const winner=responses.findIndex(response=>response.statusCode===200);
 const {taskId}=responses[winner].json<{taskId:string}>();
 const replay=await f.start(inputs[winner]);
 assert.equal(replay.statusCode,200,replay.body);
 assert.equal(replay.json().taskId,taskId);
 const tasks=await f.store.db.all("SELECT id FROM task_records WHERE kind='assistant.task'");
 assert.deepEqual(tasks.map(row=>row.id),[taskId]);
 assert.equal((await f.store.db.get("SELECT count(*) n FROM task_records WHERE kind='batch.item'"))?.n,1);
 assert.deepEqual((await f.read()).started.map(item=>item.taskId),[taskId]);
});

test('ID1-06 answering through the chat question route removes the clarification and lowers the badge',async t=>{
 const f=await fixture(t);
 const pending=await f.question(),card=await f.publish('question');
 const before=await f.read(),navBefore=await f.nav();
 assert.ok(before.yours.some(item=>item.id===pending.id&&item.actions.includes('answer')));
 assert.equal(navBefore.count,2);
 const response=await f.app.inject({method:'POST',url:'/api/owner-questions/'+pending.id+'/reply',headers,
  payload:{requestId:randomUUID(),expectedRevision:pending.revision,action:'answer',answer:'Use the first generated record.'}});
 assert.equal(response.statusCode,200,response.body);
 assert.equal(response.json().state,'answered');
 const after=await f.read();
 assert.deepEqual(after.yours.map(item=>item.id),[card.id]);
 assert.equal((await f.nav()).count,1);
 assert.notEqual(after.revision,before.revision);
 await f.publish('question',undefined,{id:card.id,version:'v2',state:'resolved'},card.revision);
 assert.deepEqual((await f.read()).yours,[]);
 assert.equal((await f.nav()).count,0);
});

test('scoped ideas hide other originals and cannot supply a global dismissal watermark',async t=>{
 const f=await fixture(t);
 const selected=await f.capture('Generated selected original'),outside=await f.capture('Generated unselected original');
 const card=await f.publish('suggestion',selected),other=await f.publish('suggestion',outside);
 const question=await f.question(selected),otherQuestion=await f.question(outside);
 const ungrounded=await f.publish('suggestion');
 assert.deepEqual((await f.read()).mine.find(item=>item.id===ungrounded.id)?.actions,['later','ignore']);
 const scope:QueryScope={kind:'selection',evidenceIds:[selected.id]};
 const filtered=await f.read(scope);
 assert.deepEqual(filtered.mine.map(item=>item.id),[card.id]);
 assert.deepEqual(filtered.yours.map(item=>item.id),[question.id]);
 assert.equal(filtered.watermark,0);
 assert.equal(filtered.questionWatermark,0,'a scoped view cannot supply a global clarification watermark');
 const ignored=await f.ignoreAll(filtered.watermark);
 assert.equal(ignored.statusCode,200,ignored.body);
 assert.equal(ignored.json().ignored,0);
 assert.equal((await f.nav()).count,5);
 await f.store.delete(selected.id);
 const remaining=await f.read();
 assert.deepEqual(remaining.mine.map(item=>item.id),[ungrounded.id,other.id]);
 assert.deepEqual(remaining.yours.map(item=>item.id),[otherQuestion.id]);
 assert.equal((await f.nav()).count,3);
});

test('ideas include pending clarifications beyond the first owner-question page',async t=>{
 const f=await fixture(t);
 const ids=await Promise.all(Array.from({length:101},async ()=>(await f.question()).id));
 const view=await f.read();
 assert.deepEqual(view.yours.map(item=>item.id).sort(),ids.sort());
 assert.equal(view.watermark,0);
 assert.equal((await f.nav()).count,view.yours.length);
});

test('idea routes require owner authorization and a valid scope and watermark',async t=>{
 const f=await fixture(t);
 assert.equal((await f.app.inject({url:ideasUrl()})).statusCode,401);
 assert.equal((await f.app.inject({method:'POST',url:ignoreAllUrl,payload:{upToSeq:0}})).statusCode,401);
 const agent=(await f.connections.mintMcp({serverUrl:'https://generated.invalid',label:'Generated scoped agent',access:'read'},
  {directory:join(tmpdir(),'generated-agent-ideas'),mcpEnabled:true})).config.mcpServers.mote.headers.Authorization;
 assert.equal((await f.app.inject({url:ideasUrl(),headers:{authorization:agent}})).statusCode,403);
 assert.equal((await f.app.inject({method:'POST',url:ignoreAllUrl,headers:{authorization:agent},payload:{upToSeq:0}})).statusCode,403);
 assert.equal((await f.app.inject({url:'/api/assistant/ideas?scope=invalid',headers})).statusCode,400);
 assert.equal((await f.ignoreAll(-1)).statusCode,400);
});

test('bulk ignore rolls back prior card feedback when a later write fails',async t=>{
 const f=await fixture(t),first=await f.publish('question'),second=await f.publish('suggestion');
 const before=await f.read();
 await f.store.db.exec(`CREATE FUNCTION generated_ignore_failure() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'Generated feedback write failure'; END $$;
  CREATE TRIGGER generated_ignore_failure BEFORE INSERT ON assistant_card_feedback
  FOR EACH ROW WHEN (new.card_id='${first.id}') EXECUTE FUNCTION generated_ignore_failure()`);
 const failed=await f.ignoreAll(before.watermark);
 assert.equal(failed.statusCode,500,failed.body);
 assert.equal((await f.read()).revision,before.revision);
 assert.equal((await f.nav()).count,2);
 assert.deepEqual((await f.cards.get(second.id,all)).feedback,[]);
 await f.store.db.exec('DROP TRIGGER generated_ignore_failure ON assistant_card_feedback; DROP FUNCTION generated_ignore_failure()');
 const retried=await f.ignoreAll(before.watermark);
 assert.equal(retried.statusCode,200,retried.body);
 assert.equal(retried.json().ignored,2);
 assert.equal((await f.nav()).count,0);
});

test('Epoch 8 refuses incompatible Ideas caches and normal GET /api/assistant/ideas writes no rows',async t=>{
 const f=await fixture(t),pending=await f.question();
 const db=f.store.db;
 await checkOldEpochRefusal(db,`
  CREATE TABLE owner_question_surfaces(watermark INTEGER PRIMARY KEY,questions TEXT NOT NULL);
  CREATE TABLE owner_question_surface_views(view_revision TEXT PRIMARY KEY,watermark INTEGER NOT NULL,questions TEXT NOT NULL);
  INSERT INTO owner_question_surfaces VALUES(1000,'[]');
  INSERT INTO owner_question_surface_views VALUES('v1',1000,'[]');
 `);
 const retired=()=>db.all("SELECT relname FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname IN ('owner_question_surfaces','owner_question_surface_views')");
 assert.deepEqual(await retired(),[]);
 const wrote=await observeRowWrites(f.store);
 const view=await f.read();
 assert.deepEqual(view.yours.map(item=>item.id),[pending.id]);
 assert.equal(await wrote(),false,'normal GET /api/assistant/ideas writes no PostgreSQL rows');
 assert.deepEqual(await retired(),[]);
 await installPgEpoch8Schema(db);
 assert.deepEqual(await retired(),[]);
});

test('Ideas SWR coalesces capture refresh, honors force and keeps owner writes strongly consistent',async t=>{
 const f=await fixture(t);
 // Hold derived Material publication outside the raw-capture window. It
 // independently advances the strong Ideas revision just like an owner edit.
 f.organizer.quiesce();
 await f.organizer.drainAccepted();
 const original=await f.capture('Generated SWR original'),firstCard=await f.publish('suggestion',original);
 const cold=await f.read();
 const candidates=t.mock.method(f.cards,'ideaCandidates');
 const {IdeasProjectionRevisions}=await import('../src/projection-revisions.js'),revisions=new IdeasProjectionRevisions(f.store.db);
 const beforeUpload=await revisions.read();
 await f.capture('Generated upload that does not directly create an Idea');
 const afterUpload=await revisions.read();
 assert.equal(afterUpload.baseRevision,beforeUpload.baseRevision,'raw capture is not a strong Ideas write');
 assert.equal(afterUpload.contentRevision,beforeUpload.contentRevision+1);
 const staleResponses=await Promise.all(Array.from({length:5},()=>f.app.inject({url:ideasUrl(),headers})));
 for(const response of staleResponses){
  assert.equal(response.statusCode,200,response.body);
  assert.equal(response.headers['x-ideas-stale'],'1');
  assert.equal(response.json().revision,cold.revision);
  assert.deepEqual(response.json().mine.map(item=>item.id),[firstCard.id]);
 }
 await until(()=>candidates.mock.callCount()===1,'single background Ideas refresh');
 assert.equal(candidates.mock.callCount(),1,'five stale reads share one revalidation');
 // Starting the asynchronous candidate read does not publish the refreshed projection.
 await until(async()=> (await f.app.inject({url:ideasUrl(),headers})).headers['x-ideas-stale']==='0','Ideas refresh publication');
 assert.equal(candidates.mock.callCount(),1);
 const refreshed=await f.app.inject({url:ideasUrl(),headers});
 assert.equal(refreshed.headers['x-ideas-stale'],'0');
 assert.equal(refreshed.json().revision,cold.revision);

 await f.capture('Generated second upload');
 const forced=await f.app.inject({url:ideasUrl()+'&refresh=1',headers});
 assert.equal(forced.statusCode,200,forced.body);
 assert.equal(forced.headers['x-ideas-stale'],'0');
 assert.equal(candidates.mock.callCount(),2,'refresh=1 recomputes before responding');

 const secondCard=await f.publish('suggestion');
 const afterPublish=await f.app.inject({url:ideasUrl(),headers});
 assert.equal(afterPublish.headers['x-ideas-stale'],'0');
 assert.deepEqual(afterPublish.json().mine.map(item=>item.id),[secondCard.id,firstCard.id]);
 await f.cards.feedback(secondCard.id,{expectedRevision:secondCard.revision,action:'ignore'},all);
 const afterIgnore=await f.app.inject({url:ideasUrl(),headers});
 assert.equal(afterIgnore.headers['x-ideas-stale'],'0');
 assert.deepEqual(afterIgnore.json().mine.map(item=>item.id),[firstCard.id],'an ignored Idea cannot flash back from a stale snapshot');
});
