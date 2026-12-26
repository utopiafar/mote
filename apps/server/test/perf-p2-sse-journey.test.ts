import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {CLIMATE_MAP_BUILD_ID} from '@mote/shared/climate-map';
import {buildApp,type QueryAgent} from '../src/app.js';
import {publishOperationChange} from '../src/operation-projection.js';
import {registerNavStateRoutes} from '../src/nav-state.js';
import {ALL_SCOPES,projectionRevisionSubscriberCount} from '../src/projection-revisions.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';

const owner='generated-sse-owner';
const headers={authorization:'Bearer '+owner};
const dayPath='/api/climate-map/day/2026-12-19';
type Revisions=Record<string,number>;
type StreamEvent={event:string;data:{revisions:Revisions;domains:string[];ts:number}};

function eventReader(body:ReadableStream<Uint8Array>){
 const reader=body.getReader(),decoder=new TextDecoder();
 let buffer='';
 return async function next():Promise<StreamEvent>{
  for(;;){
   const boundary=buffer.indexOf('\n\n');
   if(boundary>=0){
    const block=buffer.slice(0,boundary);
    buffer=buffer.slice(boundary+2);
    if(block.split('\n').every(line=>line.startsWith(':')))continue;
    let event='message';
    const data:string[]=[];
    for(const line of block.split('\n')){
     if(line.startsWith('event:'))event=line.slice(6).trimStart();
     else if(line.startsWith('data:'))data.push(line.slice(5).trimStart());
    }
    return {event,data:JSON.parse(data.join('\n')) as StreamEvent['data']};
   }
   const {done,value}=await reader.read();
   if(done)throw new Error('SSE stream ended before the next event');
   buffer+=decoder.decode(value,{stream:true});
  }
 };
}

async function waitFor(check:()=>boolean|Promise<boolean>):Promise<void>{
 const deadline=Date.now()+2_000;
 while(!await check()){
  if(Date.now()>deadline)throw new Error('Timed out waiting for SSE cleanup');
  await new Promise(resolve=>setTimeout(resolve,10));
 }
}

function profile(t:test.TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-sse-'));
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 return directory;
}

async function start(directory:string,query?:QueryAgent['query'],deferBackgroundStart=false){
 const node=await buildApp({
  path:join(directory,'mote.yaml'),privateCredential:{token:owner,tokenPath:'fixture'},
  initialDocument:{
   version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},
   server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
   models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},
   diagnostics:{level:'silent'},
  },
 },{backgroundWorker:false,deferBackgroundStart,agent:{configured:Boolean(query),query:query??(async()=>{throw Error('Unexpected model call');}),close:async()=>{}}});
 const origin=await node.app.listen({host:'127.0.0.1',port:0});
 const controller=new AbortController();
 const persisted=async ():Promise<Revisions>=>Object.fromEntries((await node.store.db.all('SELECT name,value FROM projection_revisions')).map(row=>[String(row.name),Number(row.value)]));
 async function request(method:string,path:string,body?:unknown,status=200){
  const response=await fetch(origin+path,{method,headers:{...headers,...(body?{'content-type':'application/json'}:{})},body:JSON.stringify(body)});
  const text=await response.text();
  assert.equal(response.status,status,method+' '+path+' '+text);
  return JSON.parse(text);
 }
 async function connect(){
  const before=projectionRevisionSubscriberCount();
  const response=await fetch(origin+'/api/events',{headers,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15_000)])});
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type')??'',/^text\/event-stream/);
  assert.equal(response.headers.get('cache-control'),'no-cache');
  assert.equal(response.headers.get('x-accel-buffering'),'no');
  assert.ok(response.body);
  const next=eventReader(response.body);
  const ready=await next();
  assert.equal(ready.event,'ready');
  assert.deepEqual(Object.keys(ready.data.revisions).sort(),[...ALL_SCOPES].sort());
  assert.deepEqual(ready.data.revisions,await persisted());
  assert.equal(projectionRevisionSubscriberCount(),before+1);
  const last={...ready.data.revisions};
  async function revision(...expected:string[]){
   const {event,data}=await next();
   assert.equal(event,'revision');
   assert.equal(typeof data.ts,'number');
   assert.deepEqual(data.domains,Object.keys(data.revisions).sort());
   const current=await persisted();
   for(const domain of expected)assert.ok(data.domains.includes(domain),domain+' missing from '+data.domains);
   for(const domain of data.domains){
    assert.ok(data.revisions[domain]>last[domain],domain+' must advance');
    assert.equal(data.revisions[domain],current[domain],domain+' must match the committed PostgreSQL revision');
   }
   await Object.assign(last,data.revisions);
   return data.revisions;
  }
  return {ready:ready.data.revisions,revision,disconnect:()=>controller.abort()};
 }
 async function close(){controller.abort();await node.app.close();}
 return {node,origin,connect,request,persisted,close};
}

test('other chat clients see both admission and settlement through the query cursor and SSE',async t=>{
 let release=Promise.withResolvers<void>();
 const directory=mkdtempSync(join(tmpdir(),'mote-sse-query-'));
 const server=await start(directory,async()=>{
  await release.promise;
  return {answer:'Generated reply',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[]}};
 });
 t.after(async()=>{release.resolve();await server.close();rmSync(directory,{recursive:true,force:true});});
 const {request}=server,main=await request('GET','/api/conversations/main');
 const stream=await server.connect();
 let {cursor}=await request('GET','/api/operations/changes');
 async function changed(id:string){
  await stream.revision('query');
  const changes=await request('GET','/api/operations/changes?since='+cursor);
  assert.ok(changes.ids.includes('query:'+id),JSON.stringify(changes));
  cursor=changes.cursor;
 }
 const db=server.node.store.db,conversations=server.node.conversations;
 await assert.rejects(db.transaction(async()=>{
  await conversations.receive({question:'Rolled back message',conversationId:main.id,kind:'all'});
 throw Error('generated outer rollback');}),/generated outer rollback/);
 assert.equal((await server.persisted()).query,stream.ready.query);
 assert.deepEqual((await request('GET','/api/operations/changes?since='+cursor)).ids,[]);
 for(const path of ['/api/conversations/messages','/api/query-runs']){
  release=Promise.withResolvers<void>();
  const question='Generated question '+path;
  const payload=path==='/api/query-runs'?{id:randomUUID(),input:{question}}:
   {clientRequestId:randomUUID(),conversationId:main.id,scope:{kind:'all'},question};
  const accepted=await request('POST',path,payload,202);
  await changed(accepted.id);
  assert.equal((await request('GET','/api/query-runs/'+accepted.id)).status,'running');
  release.resolve();
  await changed(accepted.id);
  const run=await request('GET','/api/query-runs/'+accepted.id);
  assert.equal(run.status,'completed');
  const detail=await request('GET','/api/conversations/'+run.conversationId);
  assert.equal(detail.turns.at(-1).result.answer,'Generated reply');
  await request('POST',path,payload,202);
  assert.deepEqual((await request('GET','/api/operations/changes?since='+cursor)).ids.filter((id:string)=>id.startsWith('query:')),[]);
 }
 for(const terminal of ['failed','cancelled']){
  const message=await conversations.receive({conversationId:main.id,question:'Generated '+terminal,kind:'all'});
  await changed(message.id);
  if(terminal==='failed')await conversations.fail(message.id,{code:'generated',message:'Generated failure'},{expectedVersion:message.version});
  else await conversations.cancel(message.id);
  await changed(message.id);
  assert.equal((await conversations.message(message.id)).status,terminal);
 }
});

test('foreground device, action and operation updates wake readers without changing plugin pages',async t=>{
 const server=await start(profile(t));
 try{
  const {node,request}=server,stream=await server.connect();
  const device={deviceId:'generated-phone',deviceName:'Generated phone'};
  await request('POST','/api/devices/heartbeat',{...device,platform:'android',status:'capturing',queueDepth:0});
  await stream.revision('connections','nav');
  await request('POST','/api/actions/targets',{...device,calendars:[]});
  await stream.revision('actions');
  await publishOperationChange(node.store,'file:generated');
  await stream.revision('operations');
  assert.equal((await server.persisted())['plugin-builds'],stream.ready['plugin-builds']);
 }finally{await server.close();}
});

test('pinned pages advance the plugin snapshot and navigation without a build command',async t=>{
 const server=await start(profile(t));
 try{
  const {request}=server,stream=await server.connect();
  const before=await request('GET','/api/nav-state');
  const {revision}=await request('GET','/api/ui/plugin-pages');
  await request('PUT','/api/configuration/ui',{revision,value:{pinnedPages:['climate-map']}});
  await stream.revision('plugin-builds','nav');
  assert.notEqual((await request('GET','/api/nav-state')).revisions.plugins,before.revisions.plugins);
  assert.deepEqual((await request('GET','/api/ui/plugin-pages')).pinnedPages,['climate-map']);
 }finally{await server.close();}
});

test('owner SSE coalesces real HTTP writes and releases its listener on disconnect',async t=>{
 const before=projectionRevisionSubscriberCount();
 const server=await start(profile(t));
 const {node,request}=server;
 try{
  assert.equal((await fetch(server.origin+'/api/events')).status,401);
  const questions=node.featureServices.ownerQuestions,provider={id:'generated.sse',version:'1'};
  const beforeProvider=(await server.persisted())['owner-questions'];
  await questions.register({...provider,installationEpoch:'fixture',validate:()=>true,answer:()=>({kind:'closed',outcome:'Generated'})});
  const question=await questions.create(provider,{key:'fixture',operationId:'generated-operation',workId:'generated-work',
   title:'Generated question',prompt:'Confirm this fixture?',choices:[],evidence:[],dependencyIds:[],context:{}});
  const {ready,revision,disconnect}=await server.connect();
  assert.equal(ready['climate-map'],0);
  assert.equal(ready['owner-questions'],beforeProvider+2,'provider registration and question creation both advance the ledger');

  // A rolled-back write must not advance the stream's baseline or leak into the next burst.
  await assert.rejects(node.store.db.transaction(async()=>{
   await questions.supersede(question.id);
   assert.equal((await questions.get(question.id)).state,'superseded');
   throw Error('generated question rollback');
  }),/generated question rollback/);
  assert.equal((await questions.get(question.id)).state,'open');
  const started=Date.now();
  await request('PUT',dayPath,{weather:'bright',ownerNote:'Generated first note'});
  await request('PUT',dayPath,{weather:'blank',ownerNote:'Generated reset'});
  const burst=await revision('climate-map');
  const elapsed=Date.now()-started;
  assert.deepEqual(burst,{'climate-map':2});
  assert.ok(elapsed>=200&&elapsed<1_500,`burst should arrive after one 250ms debounce, got ${elapsed}ms`);

  await request('PUT','/api/climate-map/settings',{honestBlank:false,timeZone:'UTC'});
  await revision('climate-map','plugin-builds');
  const path='/api/plugin-builds/'+encodeURIComponent(CLIMATE_MAP_BUILD_ID);
  const build=await request('GET',path);
  const command={expectedRevision:build.revision,operationId:randomUUID(),selection:null};
  assert.equal((await request('PATCH',path,command)).observed,'stopped');
  const disabled=await revision('plugin-builds','nav');
  await request('PATCH',path,command);
  assert.equal((await server.persisted())['plugin-builds'],disabled['plugin-builds'],'replaying a command is a no-op');

  const ignored=await request('POST','/api/owner-questions/'+question.id+'/ignore',{expectedRevision:question.revision});
  assert.equal(ignored.state,'ignored');
  await revision('owner-questions','ideas-base','assistant');

  const id=randomUUID(),capturedAt='2026-12-19T12:00:00Z',text='Generated afternoon meetings only';
  await request('POST','/api/notes',{id,deviceId:'generated-device',deviceName:'Generated',platform:'import',capturedAt,text},201);
  await revision('ideas-content','library','assistant','nav','assistant-followup');
  const card=await node.featureServices.assistantCards.publish({
   id:randomUUID(),kind:'suggestion',matterId:null,version:'v1',state:'open',title:'Generated suggestion',body:'Check the generated schedule',
   evidence:[{id,quote:text,offset:0}],evidenceDependencies:{version:1,complete:true,ids:[id]},
  },undefined,{kind:'all'},()=>{});
  await revision('assistant','nav');
  const task=await request('POST','/api/assistant/tasks',{requestId:randomUUID(),goal:card.title,scope:card.taskScope,cardId:card.id,expectedRevision:card.revision});
  assert.ok(task.taskId);
  await revision('ideas-started','assistant');

  const proposed=(await node.memories.extract(await fixtureMemoryResult(node.memories,{
   answer:JSON.stringify({memories:[{title:'Generated schedule',statement:text+' ['+id+']',uncertainty:'Fixture only',evidenceIds:[id]}]}),
   citations:[{id,capturedAt,appName:'Generated',excerpt:text}],trace:[],runId:randomUUID(),
  }),'generated')).items[0];
  await revision('memory-results');
  const published=await request('POST','/api/memories/'+proposed.id+'/publish',{version:proposed.version});
  assert.equal(published.status,'published');
  await revision('memory-results','assistant');
  const linked=await questions.create(provider,{key:'linked',operationId:'generated-operation',workId:'generated-work',
   title:'Generated follow-up',prompt:'Confirm this note?',choices:[],evidence:[],dependencyIds:[id],context:{}});
  await revision('owner-questions');
  await request('DELETE','/api/notes/'+id);
  await revision('library','memory-results','owner-questions');
  assert.equal((await questions.get(linked.id)).state,'superseded');
  const withdrawn=await request('GET','/api/memories/'+proposed.id,undefined,410);
  assert.equal(withdrawn.error,'deleted');
  assert.equal((await request('DELETE','/api/memories/'+proposed.id)).deleted,1);
  await revision('memory-results');
  disconnect();
  await waitFor(()=>projectionRevisionSubscriberCount()===before);
 }finally{await server.close();}
});

test('SSE resumes persisted revisions after restart and isolates separate live vaults',async t=>{
 const directory=profile(t);
 const first=await start(directory);
 let saved:Revisions;
 try{
  const stream=await first.connect();
  await first.request('PUT',dayPath,{weather:'tense',ownerNote:'Generated persisted note'});
  await stream.revision('climate-map');
  await first.request('POST','/api/notes',{id:randomUUID(),deviceId:'generated-device',deviceName:'Generated',platform:'import',capturedAt:'2026-12-19T12:00:00Z',text:'Generated before restart'},201);
  await stream.revision('library','assistant');
  saved=await first.persisted();
 }finally{await first.close();}

 // Keep the isolation probe independent of when the asynchronous
 // organizer catches up with the note committed before restart.
 const restarted=await start(directory,undefined,true);
 try{
  const stream=await restarted.connect();
  assert.equal(stream.ready['climate-map'],saved['climate-map']);
  for(const domain of ['climate-map','assistant','library']){
   assert.ok(saved[domain]>0&&stream.ready[domain]>=saved[domain],domain+' must survive restart');
  }
  const other=await start(profile(t));
  try{
   const isolated=await other.connect();
   assert.equal(isolated.ready['climate-map'],0);
   await restarted.request('PUT',dayPath,{weather:'calm',ownerNote:'Generated after restart'});
   assert.deepEqual(await stream.revision('climate-map'),{'climate-map':saved['climate-map']+1});
   await other.request('PUT',dayPath,{weather:'flow'});
   assert.deepEqual(await isolated.revision('climate-map'),{'climate-map':1});
  }finally{await other.close();}
 }finally{await restarted.close();}
});

test('standalone nav routes without a vault release the connection and listener',async t=>{
 const app=Fastify(),controller=new AbortController();
 const before=projectionRevisionSubscriberCount();
 const events=registerNavStateRoutes(app,{read:()=>({body:'{"revisions":{},"badges":{}}',etag:'"generated"'})});
 t.after(async()=>{controller.abort();events.close();await app.close();});
 const origin=await app.listen({host:'127.0.0.1',port:0});
 const response=await fetch(origin+'/api/events',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5_000)])});
 assert.ok(response.body);
 const ready=await eventReader(response.body)();
 assert.equal(ready.event,'ready');
 assert.equal(ready.data.revisions['climate-map'],0);
 assert.equal(events.activeConnections,1);
 assert.equal(projectionRevisionSubscriberCount(),before+1);
 controller.abort();
 await waitFor(()=>events.activeConnections===0&&projectionRevisionSubscriberCount()===before);
});
