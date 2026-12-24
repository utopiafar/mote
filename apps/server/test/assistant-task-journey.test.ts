import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {sha256} from '../src/evidence-store.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {assistantTaskRecordSchema} from '@mote/shared';
import {TaskRecords} from '../src/task-records.js';
import type {MatterAuthority} from '../src/assistant-matters.js';
import {materialId} from '../src/materials.js';

const token='generated-task-journey-owner',headers={authorization:'Bearer '+token};
const text='GENERATED BLUE ORCHID FILE EVIDENCE';
async function until(check:()=>boolean|Promise<boolean>,details?:()=>string|Promise<string>){const end=Date.now()+10000;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw Error(`Timed out waiting for generated task${details?': '+await details():''}`);}

async function fixture(t:TestContext,contextWindow?:number){
 const directory=mkdtempSync(join(tmpdir(),'mote-task-journey-'));
 let evidenceId='',wire='',taskCalls=0,hold=false,readIds:string[]|undefined,citationIds:string[]|undefined,release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 const provider=createServer(async(req,res)=>{
  let body='';for await(const part of req)body+=part;
  const parsed=JSON.parse(body),messages=parsed.messages as {role:string;content?:unknown}[];
  const isTask=JSON.stringify(messages).includes('Generated task goal');
  let delta:unknown,finish='stop';
  if(!isTask)delta={role:'assistant',content:JSON.stringify({answer:'Generated initial answer',citationIds:[],draft:{goal:'Generated task goal'}})};
  else if(!messages.some(message=>message.role==='tool')){
   taskCalls++;delta={role:'assistant',tool_calls:[{index:0,id:'generated-file-read',type:'function',function:{name:'evidence',arguments:JSON.stringify({ids:readIds??[evidenceId]})}}]};finish='tool_calls';
  }else{
   wire=body;if(hold){entered();await held;}
   delta={role:'assistant',content:JSON.stringify({answer:JSON.stringify({answer:'Generated grounded answer',actions:[]}),citationIds:citationIds??[evidenceId]})};
  }
  if(res.destroyed)return;res.writeHead(200,{'Content-Type':'text/event-stream'});
  const send=(value:unknown)=>res.write('data: '+JSON.stringify(value)+'\n\n');
  send({id:'generated-task',choices:[{index:0,delta,finish_reason:null}]});
  send({id:'generated-task',choices:[{index:0,delta:{},finish_reason:finish}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}});res.end('data: [DONE]\n\n');
 });
 await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:`http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,maxTokens:512,contextWindow,apiKey:'generated-only',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,level:'silent'}}};
 const build=async()=>{
  const node=await buildApp(config,{backgroundWorker:false});
  await node.app.ready();return node;
 };
 let node=await build();
 t.after(async()=>{release();await node.app.close();provider.closeAllConnections();await new Promise<void>(resolve=>provider.close(()=>resolve()));rmSync(directory,{recursive:true,force:true});});
 const note=async(label:string)=>{const id=randomUUID(),r=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId:'generated-device',deviceName:'Generated',platform:'android',capturedAt:'2026-10-01T00:00:00Z',text:label}});assert.equal(r.statusCode,201,r.body);return id;};
 const upload=async()=>{
  const source=await node.app.inject({method:'POST',url:'/api/sources',headers,payload:{id:'generated-files',name:'Generated files',kind:'local-files',deviceId:'generated-device',platform:'macos',retention:'archive'}});assert.equal(source.statusCode,200,source.body);
  const bytes=Buffer.from(text),manifest={sourceId:'generated-files',item:{externalId:'generated.txt',revision:'1',observedAt:new Date().toISOString(),title:'Generated.txt',kind:'file',layer:'original',text:'',mimeType:'text/plain',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)};
  const begun=await node.app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers,payload:manifest});assert.equal(begun.statusCode,200,begun.body);
  const id=begun.json().uploadId;
  const part=await node.app.inject({method:'PUT',url:`/api/file-sync/v1/uploads/${id}/parts/0`,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes});assert.equal(part.statusCode,200,part.body);
  const saved=await node.app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${id}/commit`,headers,payload:{}});assert.equal(saved.statusCode,200,saved.body);
  const fileId=saved.json().id,initial=node.processing.view(),settings={...initial.settings,enabled:true,summarize:false};
  await node.processing.save({revision:initial.revision,settings,policy:fixtureFilePolicy(settings,node.processing.runtime.registry)});
  await node.processing.tick();
  const chunks=await node.files.chunks(fileId);assert.ok(chunks.some(chunk=>chunk.ocrText.includes(text)),'the uploaded file was actually extracted');
  const page=await node.featureServices.evidenceReader.queryPage({limit:100},'browse');
  evidenceId=page.items.find(record=>record.ocrText.includes(text))?.id??chunks.find(chunk=>chunk.ocrText.includes(text))!.id;
  return fileId;
 };
 const draft=async(evidenceIds?:string[])=>{
  const response=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated initial question',...(evidenceIds?{evidenceIds}:{})}});assert.equal(response.statusCode,200,response.body);
  const value=response.json();assert.ok(value.draft);return value;
 };
 const command=(value:any)=>({conversationId:value.conversationId,turnId:value.turnId,requestId:value.draft.requestId,expectedRevision:value.draft.revision,capability:'assistant.task.start',goal:value.draft.goal,scope:value.draft.scope});
 const start=async(value:any)=>{const result=await node.app.inject({method:'POST',url:'/api/assistant/commands',headers,payload:command(value)});assert.equal(result.statusCode,200,result.body);return result.json();};
 const read=async(value:any)=>{const params=new URLSearchParams({scope:JSON.stringify(value.draft.scope)}),response=await node.app.inject({url:`/api/conversations/${value.conversationId}/messages/${value.turnId}/assistant-tasks?${params}`,headers});assert.equal(response.statusCode,200,response.body);return response.json().items;};
 return {get node(){return node;},get wire(){return wire;},get evidenceId(){return evidenceId;},get taskCalls(){return taskCalls;},note,upload,draft,start,read,started,release,setHold(value:boolean){hold=value;},setEvidence(id:string){evidenceId=id;},setReads(ids:string[],citations=ids){readIds=ids;citationIds=citations;},async restart(){await node.app.close();node=await build();}};
}

test('an uploaded file is read through the real draft command and its completed result survives restart and new arrivals',async t=>{
 const f=await fixture(t),fileId=await f.upload(),turn=await f.draft();
 const first=await f.start(turn),again=await f.start(turn);assert.equal(first.taskId,again.taskId);
 await until(async ()=>(await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [first.taskId]))?.state==='succeeded');
 assert.match(f.wire,new RegExp(text));
 const [before]=await f.read(turn);assert.equal(before.task.id,first.taskId);assert.equal(before.task.state,'completed');
 assert.equal(assistantTaskRecordSchema.parse(before.task).goal,'Generated task goal');
 assert.equal(before.result.answer,'Generated grounded answer');assert.deepEqual(before.result.citations.map((item:any)=>item.id),[f.evidenceId]);
 const hiddenPath=`/api/conversations/${turn.conversationId}/messages/${turn.turnId}/assistant-tasks?`+new URLSearchParams({scope:JSON.stringify({kind:'selection',evidenceIds:[]})});
 const hidden=await f.node.app.inject({url:hiddenPath,headers});assert.equal(hidden.statusCode,200);assert.deepEqual(hidden.json(),{items:[]});
 const {invitation}=f.node.connections.invite({serverUrl:'https://generated.invalid',label:'Generated collector'},'collector');
 const collector=await f.node.connections.redeem({code:invitation.code,deviceId:'generated-collector',deviceName:'Generated collector',platform:'android'});
 const originalPath=`/api/conversations/${turn.conversationId}/messages/${turn.turnId}/assistant-tasks?`+new URLSearchParams({scope:JSON.stringify(turn.draft.scope)});
 assert.equal((await f.node.app.inject({url:originalPath})).statusCode,401);
 assert.equal((await f.node.app.inject({url:originalPath,headers:{authorization:'Bearer '+collector.token}})).statusCode,403);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.task'")).n,1);
 assert.ok(await f.node.store.db.get("SELECT 1 FROM evidence_links WHERE owner_type='task' AND owner_id=$1 AND target_id=$2 AND role='evidence'", [first.taskId,fileId]),'file origin is retained in result lineage');
 await f.restart();const [recovered]=await f.read(turn);assert.equal(recovered.result.answer,before.result.answer);assert.equal(recovered.task.id,first.taskId);
 await f.note('Generated newly arrived original');const [preserved]=await f.read(turn);assert.equal(preserved.task.state,'completed','reading a completed task never retires its historical snapshot on new arrivals');assert.equal(preserved.result.answer,before.result.answer);
 const kept=(await f.node.store.db.get('SELECT input_json,result_json FROM task_records WHERE id=$1', [first.taskId]))!;assert.ok(kept.input_json);assert.ok(kept.result_json);
 const old=await f.node.app.inject({method:'POST',url:'/api/assistant/commands',headers,payload:{conversationId:turn.conversationId,turnId:turn.turnId,requestId:turn.draft.requestId,expectedRevision:1,capability:'assistant.task.start',goal:turn.draft.goal,scope:turn.draft.scope}});assert.equal(old.statusCode,409);
 const fileView=(await f.node.featureServices.evidenceReader.queryPage({limit:100},'browse')).items.find(item=>item.ocrText.includes(text));
 f.setEvidence(fileView?.id??(await f.node.files.chunks(fileId)).find(item=>item.ocrText.includes(text))!.id);
 const fresh=await f.node.app.inject({method:'POST',url:'/api/assistant/commands',headers,payload:{conversationId:turn.conversationId,turnId:turn.turnId,requestId:randomUUID(),expectedRevision:2,capability:'assistant.task.start',goal:'Generated task goal revised',scope:turn.draft.scope}});
 assert.equal(fresh.statusCode,200,fresh.body);assert.notEqual(fresh.json().taskId,first.taskId);
 await until(async ()=>['succeeded','failed','blocked','stale'].includes(String((await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [fresh.json().taskId]))?.state)));
 assert.equal((await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [fresh.json().taskId]))?.state,'succeeded',JSON.stringify(await f.read(turn)));
 const updated=await f.read(turn);assert.equal(updated[0].task.state,'stale');assert.equal(updated[1].task.state,'completed');
});

test('no available evidence reports a real gap and sends no task model request',async t=>{
 const f=await fixture(t);const turn=await f.draft(),started=await f.start(turn);
 const [view]=await f.read(turn);assert.equal(view.task.id,started.taskId);assert.equal(view.task.state,'needs_input');assert.equal(assistantTaskRecordSchema.parse(view.task).state,'needs_input');assert.equal(view.error,'no_usable_evidence');assert.equal(view.result,undefined);assert.equal(f.taskCalls,0);
});

test('a reference-only file remains metadata and is not sent as readable task content',async t=>{
 const f=await fixture(t);
 const source=await f.node.app.inject({method:'POST',url:'/api/sources',headers,payload:{id:'generated-reference',name:'Generated reference',kind:'local-files',deviceId:'generated-device',platform:'macos',retention:'reference'}});assert.equal(source.statusCode,200,source.body);
 const revision=await f.node.app.inject({method:'PUT',url:'/api/file-sync/v1/revisions',headers,payload:{sourceId:'generated-reference',relativePath:'generated.txt',
  item:{externalId:'generated.txt',revision:'1',observedAt:'2026-11-01T00:00:00Z',title:'Generated reference',kind:'file',layer:'reference',text:'',mimeType:'text/plain',deleted:false},sizeBytes:123}});
 assert.equal(revision.statusCode,200,revision.body);assert.equal((await f.node.files.detail(revision.json().id)).hasOriginal,false);
 const turn=await f.draft(),started=await f.start(turn),[view]=await f.read(turn);
 assert.equal(view.task.id,started.taskId);assert.equal(view.error,'no_usable_evidence');assert.equal(view.result,undefined);assert.equal(f.taskCalls,0);
});

test('an explicit empty selection stays empty even when other evidence is available',async t=>{
 const f=await fixture(t);await f.note('GENERATED OUTSIDE EMPTY SELECTION');
 const main=await f.node.app.inject({url:'/api/conversations/main',headers});assert.equal(main.statusCode,200,main.body);
 const conversationId=main.json().id;
 const accepted=await f.node.app.inject({method:'POST',url:'/api/conversations/messages',headers,payload:{conversationId,clientRequestId:randomUUID(),question:'Generated initial question',scope:{kind:'selection',evidenceIds:[]}}});assert.equal(accepted.statusCode,202,accepted.body);
 const turnId=accepted.json().id;
 await until(async ()=>(await f.node.conversations.message(turnId)).status==='completed');
 const saved=await f.node.app.inject({url:'/api/conversations/'+conversationId,headers});assert.equal(saved.statusCode,200,saved.body);
 const turn=saved.json().turns.find((item:any)=>item.id===turnId);assert.deepEqual(turn.result.draft.scope,{kind:'selection',evidenceIds:[]});
 const value={conversationId,turnId,draft:turn.result.draft},started=await f.start(value),[view]=await f.read(value);
 assert.equal(view.task.id,started.taskId);assert.equal(view.error,'no_usable_evidence');assert.equal(view.result,undefined);assert.equal(f.taskCalls,0);
});

test('a failed draft enqueue rolls back its task and turn link before the same command is retried',async t=>{
 const f=await fixture(t),id=await f.note('Generated rollback evidence');f.setEvidence(id);const turn=await f.draft();
 const payload={conversationId:turn.conversationId,turnId:turn.turnId,requestId:turn.draft.requestId,expectedRevision:turn.draft.revision,capability:'assistant.task.start',goal:turn.draft.goal,scope:turn.draft.scope};
 const submit=t.mock.method(f.node.batchProcessing,'submit',()=>{throw Error('Generated enqueue failure');});
 const failed=await f.node.app.inject({method:'POST',url:'/api/assistant/commands',headers,payload});assert.equal(failed.statusCode,500,failed.body);
 assert.equal((await f.node.store.db.get('SELECT count(*) n FROM task_records')).n,0,'task must roll back');
 for(const kind of ['assistant_task_turn','assistant_task_scope'])assert.equal((await f.node.store.db.get('SELECT count(*) n FROM assistant_control_state WHERE kind=$1', [kind])).n,0,kind+' must roll back');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM jobs WHERE kind='batch.item'")).n,0);
 submit.mock.restore();const retried=await f.start(turn);await until(async ()=>(await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [retried.taskId]))?.state==='succeeded');
 assert.equal((await f.start(turn)).taskId,retried.taskId);
});

test('the assembled product rejects an over-budget task before provider disclosure',async t=>{
 const f=await fixture(t,1024);await f.note('Generated available evidence');const turn=await f.draft();
 const started=await f.start(turn);
 await until(async ()=>(await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [started.taskId]))?.state==='failed');
 const [view]=await f.read(turn);assert.equal(view.error,'processing_limit');assert.equal(view.result,undefined);assert.equal(f.taskCalls,0);
});

test('a selected file excludes unrelated sources and only its withdrawal retires the result',async t=>{
 const f=await fixture(t),fileId=await f.upload();await f.note('GENERATED PRIVATE OUTSIDE SOURCE');
 const turn=await f.draft([fileId]),started=await f.start(turn);
 await until(async ()=>(await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [started.taskId]))?.state==='succeeded');
 assert.match(f.wire,new RegExp(text));assert.doesNotMatch(f.wire,/GENERATED PRIVATE OUTSIDE SOURCE/);
 await f.note('GENERATED LATER OUTSIDE SOURCE');const [current]=await f.read(turn);assert.equal(current.task.state,'completed');assert.equal(current.result.citations[0].id,f.evidenceId);
 const removed=await f.node.app.inject({method:'DELETE',url:'/api/files/'+fileId,headers});assert.equal(removed.statusCode,200,removed.body);
 const [stale]=await f.read(turn);assert.equal(stale.task.state,'stale');assert.equal(stale.result,undefined);
});

test('an interrupted task resumes its original queue entry after a server restart',async t=>{
 const f=await fixture(t);await f.upload();const turn=await f.draft();f.setHold(true);const started=await f.start(turn);
 await Promise.race([f.started,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Timed out waiting for provider')),10000);timer.unref();})]);
 await f.node.app.close();f.setHold(false);f.release();await f.restart();
 await until(async ()=>(await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [started.taskId]))?.state==='succeeded',async()=>JSON.stringify({task:await f.node.store.db.all('SELECT kind,state FROM task_records'),jobs:await f.node.store.db.all('SELECT kind,state,error,attempts,available_at,lease_until FROM jobs')}));
 const [resumed]=await f.read(turn);assert.equal(resumed.task.id,started.taskId);assert.equal(resumed.result.answer,'Generated grounded answer');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.task'")).n,1);
 assert.equal(f.taskCalls,2,'only the interrupted work is retried');
});

test('withdrawal and new in-scope data reject late task results',async t=>{
 const f=await fixture(t),fileId=await f.upload(),turn=await f.draft();f.setHold(true);const started=await f.start(turn);
 await Promise.race([f.started,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Timed out waiting for provider')),10000);timer.unref();})]);
 await f.note('Generated newer original');f.release();
 await until(async ()=>(await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [started.taskId]))?.state==='stale');
 const [view]=await f.read(turn);assert.equal(view.result,undefined);
 const work=await f.node.store.db.all('SELECT input_json,result_json,state FROM task_records WHERE operation_id=$1', ['assistant.task:'+turn.draft.requestId]);
 assert.ok(work.every(row=>row.state==='stale'&&row.input_json===null&&row.result_json===null));
 const removed=await f.node.app.inject({method:'DELETE',url:'/api/files/'+fileId,headers});assert.equal(removed.statusCode,200,removed.body);
});

test('withdrawing a selected file while the provider is in flight prevents a late result',async t=>{
 const f=await fixture(t),fileId=await f.upload(),turn=await f.draft([fileId]);f.setHold(true);const started=await f.start(turn);
 await Promise.race([f.started,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Timed out waiting for provider')),10000);timer.unref();})]);
 const removed=await f.node.app.inject({method:'DELETE',url:'/api/files/'+fileId,headers});assert.equal(removed.statusCode,200,removed.body);
 f.release();const step=(await f.node.store.db.get("SELECT id FROM jobs WHERE operation_id=$1 AND kind='batch.item'", ['assistant.task:'+turn.draft.requestId]))!;
 await until(()=>!f.node.executor.isActiveStep(String(step.id)));
 const [view]=await f.read(turn);assert.equal(view.task.state,'stale');assert.equal(view.result,undefined);
 const work=await f.node.store.db.all('SELECT input_json,result_json,state FROM task_records WHERE operation_id=$1', ['assistant.task:'+turn.draft.requestId]);
 assert.ok(work.every(row=>row.state==='stale'&&row.input_json===null&&row.result_json===null));
});

test('an accepted suggestion links its real result to its matter, and withdrawal erases it',async t=>{
 const f=await fixture(t),original=await f.note('Generated matter evidence');f.setEvidence(original);
 const scope={kind:'all' as const},tasks=new TaskRecords(f.node.store);
 const authority:MatterAuthority={currentEvidence:async ids=>(await Promise.all(ids.map(async id=>{const item=(await f.node.store.evidence([id]))[0];return item?[{id,title:item.windowTitle??'',deviceId:item.deviceId,sourceId:item.provenance?.sourceId,at:item.capturedAt}]:[];}))).flat(),
  currentTask:async id=>{try{const task=await tasks.get(id);return {id,state:task.state,revision:task.revision,updatedAt:task.updatedAt};}catch{return undefined;}}};
 const matter=await f.node.featureServices.assistantMatters.command({type:'create',requestId:randomUUID(),goal:'Generated matter goal',scope,evidenceIds:[original]},authority);
 const cardId=randomUUID(),cards=f.node.featureServices.assistantCards;
 const card=await cards.publish({id:cardId,kind:'suggestion',matterId:matter.id,version:'v1',state:'open',title:'Generated suggestion',body:'Generated suggestion',
  evidence:[{id:original,quote:'Generated matter evidence'}],evidenceDependencies:{version:1,complete:true,ids:[original]}},undefined,scope,()=>{});
 const request={requestId:randomUUID(),goal:'Generated task goal',scope:card.taskScope!},ref={cardId,expectedRevision:card.revision};
 const started=await f.node.assistantTasks.acceptSuggestion(request,ref,authority);
 assert.equal((await f.node.assistantTasks.acceptSuggestion(request,ref,authority)).id,started.id);
 assert.deepEqual((await f.node.featureServices.assistantMatters.get(matter.id)).taskIds,[started.id]);
 await until(async ()=>(await tasks.get(started.id)).state==='succeeded');
 const path='/api/assistant/tasks/'+started.id+'?'+new URLSearchParams({scope:JSON.stringify(scope)});
 const response=await f.node.app.inject({url:path,headers});assert.equal(response.statusCode,200,response.body);
 assert.equal(response.json().result.answer,'Generated grounded answer');assert.equal(response.json().result.citations[0].id,original);
 const restricted=await f.node.app.inject({url:'/api/assistant/tasks/'+started.id+'?'+new URLSearchParams({scope:JSON.stringify({kind:'selection',evidenceIds:[]})}),headers});assert.equal(restricted.statusCode,404);
 const deleted=await f.node.app.inject({method:'DELETE',url:'/api/captures/'+original,headers});assert.equal(deleted.statusCode,200,deleted.body);
 const expired=await f.node.app.inject({url:path,headers});assert.equal(expired.statusCode,200,expired.body);assert.equal(expired.json().task.state,'stale');assert.equal(expired.json().result,undefined);
 assert.equal((await f.node.store.db.get("SELECT (metadata_json#>>'{snapshot_json}') AS snapshot_json FROM assistant_control_state WHERE kind='assistant_task_scope' AND item_id=$1", [started.id]))!.snapshot_json,null);
 const record=(await f.node.store.db.get('SELECT input_json,result_json FROM task_records WHERE id=$1', [started.id]))!;assert.equal(record.input_json,null);assert.equal(record.result_json,null);
 assert.equal((await f.node.featureServices.assistantMatters.detail(matter.id,authority)).linkedTasks[0].state,'stale');
});

test('a mixed-source suggestion starts beside a Material over 1000 blocks, limits actual tool reads and survives retry and restart',async t=>{
 const f=await fixture(t),all={kind:'all' as const};
 const source=async(id:string,text:string)=>{
  await f.node.sources.register({id,name:'Generated '+id,kind:'custom',deviceId:'generated-device',platform:'import'});
  return f.node.sources.upsert(id,{externalId:'selected',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated document',kind:'message',layer:'original',text});
 };
 const a=await source('generated-a','GENERATED ALLOWED A ORIGINAL'),b=await source('generated-b','GENERATED ALLOWED B ORIGINAL'),outside=await source('generated-outside','Generated unrelated document. '.repeat(10)+'GENERATED_FORBIDDEN_BODY');
 const wide=await f.node.materials.publish({id:materialId('generated-outside','selected'),kind:'mote.file',schemaVersion:1,title:'Generated oversized unrelated Material',origin:{sourceId:'generated-outside',externalId:'selected',deviceId:'generated-device',firstAt:'2026-10-01T00:00:00Z',lastAt:'2026-10-01T00:00:00Z'},members:[{id:'original',kind:'capture',ref:'capture:'+outside.id}],blocks:Array.from({length:1002},(_,index)=>({id:'body-'+index,kind:'text' as const,format:'plain' as const,text:'Generated unrelated block '+index,memberIds:['original']})),artifacts:[{key:'source-body',state:'ready',blockIds:Array.from({length:1002},(_,index)=>'body-'+index)}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}},{expectedRevision:null});
 assert.equal((await f.node.materials.evidenceIds(wide.ref,undefined,1003)).length,1002);
 const matterScope={kind:'selection' as const,sourceIds:['generated-a','generated-b']},matters=f.node.featureServices.assistantMatters;
 const matter=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated mixed-source matter',scope:matterScope},{currentEvidence:()=>[],currentTask:()=>undefined});
 const cards=f.node.featureServices.assistantCards,card=await cards.publish({id:randomUUID(),kind:'suggestion',matterId:matter.id,version:'mixed-v1',state:'open',title:'Generated mixed-source suggestion',body:'Generated task uses both originals; ownership remains unknown.',evidence:[{id:a.id,quote:'GENERATED ALLOWED A ORIGINAL'},{id:b.id,quote:'GENERATED ALLOWED B ORIGINAL'}],evidenceDependencies:{version:1,complete:true,ids:[a.id,b.id]}},undefined,all,()=>{});
 const scope=card.taskScope!;assert.deepEqual(scope,{kind:'selection',evidenceIds:[a.id,b.id].sort()});assert.deepEqual(card.taskEvidence.map(item=>item.sourceId).sort(),['generated-a','generated-b']);
 const submit=(command:unknown)=>f.node.app.inject({method:'POST',url:'/api/assistant/tasks',headers,payload:command as any});
 const request={requestId:randomUUID(),goal:'Generated task goal with the owner edit',scope,cardId:card.id,expectedRevision:card.revision};
 assert.equal((await submit({...request,scope:all})).statusCode,409,'the feed scope cannot stand in for the reviewed task selection');
 assert.equal((await submit({...request,scope:{kind:'selection',evidenceIds:[a.id,b.id,outside.id].sort()}})).statusCode,409);
 assert.equal((await submit({...request,scope:{kind:'selection',sourceIds:['generated-a']}})).statusCode,404,'mixed-source content is not projected into a partial source view');
 assert.deepEqual((await cards.page({scope:{kind:'selection',sourceIds:['generated-a']}})).items,[]);
 f.setReads([a.id,b.id,outside.id],[a.id,b.id]);
 const started=await submit(request);assert.equal(started.statusCode,200,started.body);const taskId=started.json().taskId;
 assert.equal((await submit(request)).json().taskId,taskId,'a lost receipt retries the same task');
 await until(async ()=>(await f.node.store.db.get('SELECT state FROM task_records WHERE id=$1', [taskId]))?.state==='succeeded');
 assert.match(f.wire,/GENERATED ALLOWED A ORIGINAL/);assert.match(f.wire,/GENERATED ALLOWED B ORIGINAL/);assert.doesNotMatch(f.wire,/GENERATED_FORBIDDEN_BODY|Generated unrelated block/);
 const read=async(selected:unknown=all)=>f.node.app.inject({url:'/api/assistant/tasks/'+taskId+'?'+new URLSearchParams({scope:JSON.stringify(selected)}),headers});
 const result=await read();assert.equal(result.statusCode,200,result.body);assert.deepEqual(result.json().result.citations.map((item:any)=>item.id).sort(),[a.id,b.id].sort());assert.deepEqual(result.json().task.scope,scope);
 assert.equal((await read({kind:'selection',sourceIds:['generated-a']})).statusCode,404);
 const detail=await f.node.app.inject({url:'/api/assistant/matters/'+matter.id+'?'+new URLSearchParams({scope:JSON.stringify(all)}),headers});assert.equal(detail.statusCode,200,detail.body);assert.equal(detail.json().linkedTasks[0].id,taskId);
 await f.note('Generated unrelated new evidence');assert.equal((await read()).json().task.state,'completed','unrelated arrivals cannot retire a fixed suggestion read set');
 await f.restart();assert.equal((await read()).json().result.answer,'Generated grounded answer');assert.equal((await submit(request)).json().taskId,taskId);assert.equal(f.taskCalls,1);
 const latest=await f.node.featureServices.assistantMatters.get(matter.id);
 await f.node.featureServices.assistantMatters.command({type:'edit',matterId:matter.id,expectedRevision:latest.revision,scope:{kind:'selection',sourceIds:['generated-a']}},{currentEvidence:()=>[],currentTask:async id=>{const record=await new TaskRecords(f.node.store).get(id);return {id,state:record.state,revision:record.revision,updatedAt:record.updatedAt};}});
 const historical=await read(scope);assert.equal(historical.statusCode,200,historical.body);assert.equal(historical.json().task.state,'completed','reading a completed historical task never destructively retires it');assert.equal(historical.json().result.answer,'Generated grounded answer');
 assert.equal((await submit(request)).statusCode,409);
});

test('a fixed suggestion rejects stale card revisions and discards a provider answer after source withdrawal',async t=>{
 const f=await fixture(t),a=await f.note('Generated withdrawal original'),cards=f.node.featureServices.assistantCards,all={kind:'all' as const};
 f.setEvidence(a);f.setHold(true);
 const publication={id:randomUUID(),kind:'suggestion' as const,matterId:null,version:'v1',state:'open' as const,title:'Generated initial suggestion',body:'Generated initial suggestion',evidence:[{id:a,quote:'Generated withdrawal original'}],evidenceDependencies:{version:1 as const,complete:true as const,ids:[a]}};
 const first=await cards.publish(publication,undefined,all,()=>{}),current=await cards.publish({...publication,version:'v2'},first.revision,all,()=>{});
 const request={requestId:randomUUID(),goal:'Generated task goal',scope:current.taskScope!,cardId:current.id,expectedRevision:current.revision};
 const post=(payload:unknown)=>f.node.app.inject({method:'POST',url:'/api/assistant/tasks',headers,payload:payload as any});
 assert.equal((await post({...request,expectedRevision:first.revision})).statusCode,409);
 const accepted=await post(request);assert.equal(accepted.statusCode,200,accepted.body);const taskId=accepted.json().taskId;
 await f.started;
 const deleted=await f.node.app.inject({method:'DELETE',url:'/api/captures/'+a,headers});assert.equal(deleted.statusCode,200,deleted.body);f.release();
 const step=(await f.node.store.db.get("SELECT id FROM jobs WHERE operation_id=$1 AND kind='batch.item'", ['assistant.task:'+request.requestId]))!;
 await until(()=>!f.node.executor.isActiveStep(String(step.id)));
 const saved=(await f.node.store.db.get('SELECT state,input_json,result_json FROM task_records WHERE id=$1', [taskId]))!;
 assert.equal(saved.state,'stale');assert.equal(saved.input_json,null);assert.equal(saved.result_json,null);
 assert.equal((await post(request)).statusCode,409);
});

test('an explicit conversation selection prepares indexed file descendants without scanning unrelated catalogs',async t=>{
 const f=await fixture(t),fileId=await f.upload();
 const chunks=(await f.node.files.chunks(fileId)).filter(record=>record.ocrText.trim()),original=chunks.find(record=>record.ocrText.includes(text));
 assert.ok(original,'the generated model must cite an exact extracted chunk');
 f.setEvidence(original.id);
 await f.node.sources.register({id:'generated-selection-outside',name:'Generated outside',kind:'custom',deviceId:'generated-device',platform:'import'});
 const outside=await f.node.sources.upsert('generated-selection-outside',{externalId:'wide',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated outside selection'});
 await f.node.materials.publish({id:materialId('generated-selection-outside','wide'),kind:'mote.file',schemaVersion:1,title:'Generated unrelated oversized Material',origin:{sourceId:'generated-selection-outside',externalId:'wide',deviceId:'generated-device'},members:[{id:'original',kind:'capture',ref:'capture:'+outside.id}],blocks:Array.from({length:1002},(_,index)=>({id:'body-'+index,kind:'text' as const,format:'plain' as const,text:'Generated unrelated block '+index,memberIds:['original']})),artifacts:[{key:'source-body',state:'ready',blockIds:Array.from({length:1002},(_,index)=>'body-'+index)}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}},{expectedRevision:null});
 const evidenceIds=[fileId];
 for(let index=0;index<5;index++)evidenceIds.push((await f.node.sources.upsert('generated-files',{externalId:'selected-'+index,revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'original',text:'Generated selected original '+index})).id);
 const scope={kind:'selection' as const,sourceIds:['generated-files'],evidenceIds},main=await f.node.app.inject({url:'/api/conversations/main',headers});assert.equal(main.statusCode,200,main.body);
 const conversationId=main.json().id,accepted=await f.node.app.inject({method:'POST',url:'/api/conversations/messages',headers,payload:{conversationId,clientRequestId:randomUUID(),question:'Generated initial question',scope}});assert.equal(accepted.statusCode,202,accepted.body);
 const turnId=accepted.json().id;await until(async ()=>(await f.node.conversations.message(turnId)).status==='completed');
 const conversation=await f.node.app.inject({url:'/api/conversations/'+conversationId,headers});assert.equal(conversation.statusCode,200,conversation.body);
 const turn={conversationId,turnId,draft:conversation.json().turns.find((item:any)=>item.id===turnId).result.draft};assert.deepEqual(turn.draft.scope,scope);
 const reader=f.node.featureServices.evidenceReader,queryPage=reader.queryPage.bind(reader);let catalogReads=0;
 t.mock.method(reader,'queryPage',async (...args:Parameters<typeof reader.queryPage>)=>{catalogReads++;return await queryPage(...args);});
 const began=performance.now(),first=await f.start(turn),admissionMs=performance.now()-began;
 const state=()=>f.node.store.db.get('SELECT state FROM task_records WHERE id=$1',[first.taskId]);
 const details=async ()=>JSON.stringify({task:(await state()),providerRequests:f.taskCalls,steps:await f.node.store.db.all('SELECT kind,state,error,attempts FROM jobs WHERE operation_id=$1', ['assistant.task:'+turn.draft.requestId])});
 await until(async()=>['succeeded','blocked','failed','stale','cancelled'].includes(String((await state())?.state)),details);
 assert.equal((await state())?.state,'succeeded',await details());
 const [result]=await f.read(turn);assert.equal(result.result.answer,'Generated grounded answer');assert.equal(result.result.citations[0].id,f.evidenceId);
 const taskRecords=new TaskRecords(f.node.store),item=(await f.node.store.db.get("SELECT id FROM task_records WHERE operation_id=$1 AND kind='batch.item'", ['assistant.task:'+turn.draft.requestId]))!;
 const frozen=await taskRecords.input<{evidenceIds:string[]}>(String(item.id),(await taskRecords.get(String(item.id))).revision,()=>{});
 for(const chunk of chunks)assert.ok(frozen.evidenceIds.includes(chunk.id),'every selected extracted chunk remains in the read set');
 assert.equal(frozen.evidenceIds.includes(outside.id),false);assert.equal((await f.start(turn)).taskId,first.taskId);assert.equal(catalogReads,0,'admission, currentness and idempotent retry never browse the unrelated library');
 t.diagnostic(JSON.stringify({generatedOnly:true,unrelatedMaterialBlocks:1002,selectedOriginals:evidenceIds.length,selectedFileChunks:chunks.length,catalogReads,admissionMs:Math.round(admissionMs)}));
});

test('a reference-only suggestion reports missing usable content instead of reading other library records',async t=>{
 const f=await fixture(t),all={kind:'all' as const};await f.note('Generated unrelated readable original');
 await f.node.sources.register({id:'generated-suggestion-reference',name:'Generated reference source',kind:'custom',deviceId:'generated-device',platform:'import'});
 const reference=await f.node.sources.upsert('generated-suggestion-reference',{externalId:'reference',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'reference',text:''});
 const card=await f.node.featureServices.assistantCards.publish({id:randomUUID(),kind:'suggestion',matterId:null,version:'v1',state:'open',title:'Generated reference suggestion',body:'Generated reference metadata only; content coverage is unknown.',evidence:[],evidenceDependencies:{version:1,complete:true,ids:[reference.id]}},undefined,all,()=>{});
 assert.deepEqual(card.taskScope,{kind:'selection',evidenceIds:[reference.id]});
 const start=await f.node.app.inject({method:'POST',url:'/api/assistant/tasks',headers,payload:{requestId:randomUUID(),goal:'Generated task goal',scope:card.taskScope,cardId:card.id,expectedRevision:card.revision}});assert.equal(start.statusCode,200,start.body);
 const result=await f.node.app.inject({url:'/api/assistant/tasks/'+start.json().taskId+'?'+new URLSearchParams({scope:JSON.stringify(all)}),headers});assert.equal(result.statusCode,200,result.body);
 assert.equal(result.json().task.state,'needs_input');assert.equal(result.json().error,'no_usable_evidence');assert.equal(result.json().result,undefined);assert.equal(f.taskCalls,0);
});
