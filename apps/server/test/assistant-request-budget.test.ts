import {assistantChangeWork} from './fixtures/assistant-change-work.js';
import {modelsConfigDomain,conversationsConfigDomain} from '../src/config.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {zstdDecompressSync} from 'node:zlib';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {estimateSerializedTokens} from '@mote/agent';
import {assistantQueryInput,assistantQueryWithinCapacity,assistantRequestBreakdown} from '../src/assistant-request-budget.js';
import type {ModelDomain} from '@mote/shared/models';

const at='2026-11-01T00:00:00.000Z',headers={authorization:'Bearer generated-budget-owner'};
async function fixture(t:TestContext,window=272000){
 const root=mkdtempSync(join(tmpdir(),'mote-followup-codex-')),requests:any[]=[],serverErrors:unknown[]=[];
 let completionGate:Promise<void>|undefined;
 let node!:Awaited<ReturnType<typeof buildApp>>;
 const server=createServer(async(req,res)=>{
  try{
  if(req.method!=='POST'||!req.url?.endsWith('/responses')){res.writeHead(404).end();return;}
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
  const raw=Buffer.concat(chunks),body=JSON.parse((req.headers['content-encoding']==='zstd'?zstdDecompressSync(raw):raw).toString());
  const send=(type:string,value:unknown)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...value as object})}\n\n`);
  requests.push(body);
  assert.ok(estimateSerializedTokens(body).tokens+128000<=window,`payload tokens ${estimateSerializedTokens(body).tokens} + 128000 must stay within ${window}`);
  assert.equal(body.max_output_tokens,undefined);
  assert.equal(body.service_tier,'priority','the assembled follow-up uses the production Terra Fast selection');
  const previous=body.input.findLast((item:any)=>item.type==='function_call_output');
  if(previous)await completionGate;
  const message=body.input.findLast((item:any)=>item.type==='message'&&item.role==='user');
  const envelope=JSON.parse(message.content.find((part:any)=>part.type==='input_text').text);
  const range=envelope.authorizedContextRanges.ranges.at(-1);
  const grant=Array.isArray(range)?{id:range[0],offset:range[1],length:range[2]}:range;
  const output=previous?[{id:'generated-final',type:'message',role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:JSON.stringify({answer:JSON.stringify({reason:'Generated bounded review completed.',cards:[],commitments:[]}),citationIds:[]}),annotations:[]}]}]:[
   {id:'generated-read',type:'function_call',call_id:'generated-read',name:'context_evidence',arguments:JSON.stringify({id:grant.id,offset:grant.offset+Math.max(0,grant.length-100),length:100}),status:'completed'},
  ];
  res.writeHead(200,{'content-type':'text/event-stream'});
  send('response.created',{response:{id:'generated-response-'+requests.length,status:'in_progress'}});
  for(const [output_index,item] of output.entries()){send('response.output_item.added',{output_index,item});send('response.output_item.done',{output_index,item});}
  send('response.completed',{response:{id:'generated-response-'+requests.length,status:'completed',output,usage:{input_tokens:100,output_tokens:10,total_tokens:110}}});res.end();
  }catch(error){serverErrors.push(error);if(!res.headersSent)res.writeHead(500);res.end(String(error));}
 });
 server.on('upgrade',(_req,socket)=>socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
 const executable=join(root,'codex-protocol-fixture.mjs'),origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 writeFileSync(join(root,'auth.json'),JSON.stringify({OPENAI_API_KEY:'generated-unused-credential'}),{mode:0o600});
 writeFileSync(executable,`#!${process.execPath}
import readline from 'node:readline';
const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');
let thread=null,input=[],seq=100,usage={inputTokens:0,outputTokens:0,totalTokens:0};
const pendingTools=new Map();
async function callResponses(turnId){
 for(;;){
  const res=await fetch(${JSON.stringify(origin+'/v1/responses')},{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:thread.model,service_tier:thread.serviceTier,instructions:thread.instructions,tools:thread.tools,input})});
  const text=await res.text();
  let completed=null,failed=null;
  for(const line of text.split('\\n')){
   if(!line.startsWith('data: '))continue;
   const ev=JSON.parse(line.slice(6));
   if(ev.type==='response.completed')completed=ev.response;
   else if(ev.type==='response.failed')failed=ev.response;
  }
  if(failed){
   const code=failed.error?.code==='context_length_exceeded'?'contextWindowExceeded':'internalServerError';
   send({method:'turn/completed',params:{threadId:thread.id,turn:{id:turnId,status:'failed',error:{codexErrorInfo:code}}}});
   return;
  }
  if(completed?.usage){
   usage={inputTokens:usage.inputTokens+completed.usage.input_tokens,outputTokens:usage.outputTokens+completed.usage.output_tokens,totalTokens:usage.totalTokens+completed.usage.total_tokens};
   send({method:'thread/tokenUsage/updated',params:{threadId:thread.id,tokenUsage:{total:usage}}});
  }
  const calls=(completed?.output??[]).filter(item=>item.type==='function_call');
  if(!calls.length){
   const msg=(completed?.output??[]).find(item=>item.type==='message');
   const outText=msg?.content?.find(part=>part.type==='output_text')?.text??'';
   send({method:'item/completed',params:{threadId:thread.id,turnId,item:{id:msg?.id??'msg',type:'agentMessage',text:outText}}});
   send({method:'turn/completed',params:{threadId:thread.id,turn:{id:turnId,status:'completed'}}});
   return;
  }
  for(const call of calls){
   input.push(call);
   const id=++seq;
   const result=await new Promise(resolve=>{pendingTools.set(id,resolve);send({id,method:'item/tool/call',params:{threadId:thread.id,turnId,tool:call.name,namespace:null,arguments:JSON.parse(call.arguments)}});});
   const items=(result?.contentItems??[]).map(item=>item.type==='inputText'?{type:'input_text',text:item.text}:item);
   input.push({type:'function_call_output',call_id:call.call_id,output:items});
  }
 }
}
readline.createInterface({input:process.stdin}).on('line',line=>{
 if(!line.trim())return;
 const m=JSON.parse(line);
 if(m.id!==undefined&&!m.method){const resolve=pendingTools.get(m.id);if(resolve){pendingTools.delete(m.id);resolve(m.result);}return;}
 if(m.method==='initialize')send({id:m.id,result:{}});
 else if(m.method==='account/read')send({id:m.id,result:{account:{type:'apiKey'}}});
 else if(m.method==='thread/start'){
  const tier=m.params.serviceTier==='fast'?'priority':m.params.serviceTier;
  thread={id:'generated-thread',model:m.params.model,serviceTier:tier,instructions:m.params.baseInstructions,tools:m.params.dynamicTools};
  send({id:m.id,result:{thread:{id:thread.id,model:thread.model},model:thread.model,serviceTier:tier,approvalPolicy:'never',sandbox:{type:'readOnly'}}});
 }else if(m.method==='turn/start'){
  const turnId='generated-turn-'+(++seq);
  const parts=(m.params.input??[]).map(part=>part.type==='text'?{type:'input_text',text:part.text}:part);
  input.push({type:'message',role:'user',content:parts});
  send({id:m.id,result:{turn:{id:turnId}}});
  void callResponses(turnId);
 }else if(m.method==='turn/steer'){
  const parts=(m.params.input??[]).map(part=>part.type==='text'?{type:'input_text',text:part.text}:part);
  input.push({type:'message',role:'user',content:parts});
  send({id:m.id,result:{turnId:m.params.expectedTurnId}});
 }
});
`,{mode:0o700});
 const config:ConfigurationPlatformOptions={path:(join(root,'data'))+'/mote.yaml',privateCredential:{token:'generated-budget-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:join(root,'data'),maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{provider:'codex',protocol:'codex-app-server',model:'gpt-6.1-terra',maxTokens:65536,apiKey:'',allowUnauthenticatedLocal:false,reasoningEffort:'high'},codex:{executable:executable,home:root},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 t.after(async()=>{await node?.app.close();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));rmSync(root,{recursive:true,force:true});});
 node=await buildApp(config,{backgroundWorker:false});
 await node.app.ready();
 await node.modelAuthorization.command({action:'off',revision:(await node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const configuration=await node.app.inject({method:'GET',url:'/api/configuration',headers}),models=node.featureServices.configService.current(modelsConfigDomain);
 const fast=await node.app.inject({method:'PUT',url:'/api/configuration/models',headers,payload:{revision:configuration.json().revision,value:{...models,deployment:{...models.deployment,serviceTier:'fast',...(window===272000?{}:{contextWindow:window})}}}});assert.equal(fast.statusCode,200,fast.body);
 const id=randomUUID(),text='Generated complete source. '+Array.from({length:80},(_,i)=>`Generated block ${i}. `+'证'.repeat(1000)).join('');
 const created=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId:'generated-device',deviceName:'Generated',platform:'import',capturedAt:at,text}});assert.equal(created.statusCode,201,created.body);
 await node.materialOrganizer.tick(100);
 const initial=(await node.materials.list({limit:1})).items[0];
 const material=await node.materials.publish({id:initial.id,kind:'mote.note',schemaVersion:1,title:'Generated complete source',origin:initial.origin,members:[{id:'original',kind:'capture',ref:'capture:'+id}],
  blocks:Array.from({length:80},(_,i)=>({id:'generated-'+i,kind:'text' as const,format:'plain',text:`Generated block ${i}. `+'证'.repeat(1000),memberIds:['original']})),
  artifacts:[{key:'body',state:'ready',blockIds:Array.from({length:80},(_,i)=>'generated-'+i)}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}},{expectedRevision:initial.revision});
 return {get node(){return node;},serverErrors,requests,material,originalId:id,setExpectedWindow(value:number){window=value;},holdCompletion(){let release!:()=>void;completionGate=new Promise<void>(done=>release=done);return release;},async restart(){
  const configuration={models:node.featureServices.configService.current(modelsConfigDomain),conversations:node.featureServices.configService.current(conversationsConfigDomain)};
  await node.app.close();node=await buildApp({...config,configuration} as ConfigurationPlatformOptions,{backgroundWorker:false});await node.app.ready();
 }};
}

type Fixture=Awaited<ReturnType<typeof fixture>>;
async function wait(f:Fixture,batch:string){
 const end=Date.now()+15000;while(!['succeeded','failed','blocked','stale'].includes((await f.node.batchProcessing.progress(batch)).task.state)&&Date.now()<end)await new Promise(done=>setTimeout(done,10));
 return await f.node.batchProcessing.progress(batch);
}
function start(f:Fixture){return f.node.featureServices.assistantFollowup.start({operationId:randomUUID(),requestId:randomUUID(),scope:{kind:'all'},materialRefs:[f.material.ref],mode:{kind:'change'}},{identities:[],connections:f.node.featureServices.availableModelConnections()});}

test('assistant follow-up with many backing originals completes through the real native provider and later original reads',async t=>{
 const f=await fixture(t),service=f.node.featureServices.assistantFollowup;
 const task=await start(f);
 const batch=(await service.progress(task.id)).batch!.task.id;
 const progress=await wait(f,batch);assert.equal(progress.task.state,'succeeded',JSON.stringify(await Promise.all(progress.items.map(async item=>await f.node.executor.failure(item.id)??{state:item.state,error:item.error}))));
 assert.deepEqual((await service.finish(task.id)).cardIds,[]);
 assert.equal(f.requests.length,2,'one request and one selected original read; no replay or hidden compaction');
 const result=f.requests[1].input.findLast((item:any)=>item.type==='function_call_output');
 assert.ok(result);assert.match(JSON.stringify(result),/证/,'the later original remains readable rather than permanently omitted');
 const receipt=(await f.node.batchProcessing.result(batch))!.usage!,usage=receipt.tokens!;assert.equal(receipt.status,'completed');assert.equal(usage.inputTokens,200);assert.equal(usage.outputTokens,20);assert.equal(usage.totalTokens,220);assert.equal(usage.measurement,'thread_cumulative');assert.equal(usage.complete,true);
 t.diagnostic(JSON.stringify({requests:f.requests.length,window:272000,outputReserve:128000,minimumHeadroom:Math.min(...f.requests.map(body=>272000-128000-estimateSerializedTokens(body).tokens))}));
});

test('owner retry after restart resumes a settled automatic follow-up with its existing task, batch and trigger',async t=>{
 const f=await fixture(t);let service=f.node.featureServices.assistantFollowup;
 let now=Date.now()+60001;(f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await f.node.assistantChanges.tick(100);now+=60001;
 const legacy=t.mock.method(service,'prepareQuery',input=>input);
 await service.tick(f.node.assistantChanges);
 const task=(await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup'"))!;assert.ok(task);
 const taskId=String(task.id),batch=(await service.progress(taskId)).batch!.task.id;
 const failed=await wait(f,batch);assert.equal(failed.task.state,'failed');assert.equal(failed.items[0].error,'processing_limit');assert.equal(f.requests.length,0,'the oversized effective request never reaches the provider');
 await service.tick(f.node.assistantChanges);
 legacy.mock.restore();
 await f.restart();service=f.node.featureServices.assistantFollowup;
 await assert.rejects(async ()=>await service.retryView(taskId,{kind:'selection',evidenceIds:[]}),{statusCode:404});
 const view=await service.retryView(taskId,{kind:'all'});
 assert.equal(view.task.state,'blocked');assert.deepEqual(view.allowedActions,['retry']);assert.equal(view.batch.task.id,batch);
 await assert.rejects(async ()=>await service.retry(taskId,view.task.revision,{kind:'selection',evidenceIds:[]},f.node.assistantChanges),{statusCode:409});
 await f.node.modelAuthorization.command({action:'off',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 assert.deepEqual((await service.retryView(taskId,{kind:'all'})).allowedActions,[]);
 await assert.rejects(async ()=>await service.retry(taskId,view.task.revision,view.scope,f.node.assistantChanges),{statusCode:409});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await assert.rejects(async ()=>await service.retry(taskId,view.task.revision-1,view.scope,f.node.assistantChanges),{statusCode:409});
 const retried=await service.retry(taskId,view.task.revision,view.scope,f.node.assistantChanges);
 assert.equal(retried.task.id,taskId);assert.equal(retried.batch.task.id,batch);
 await assert.rejects(async ()=>await service.retry(taskId,view.task.revision,view.scope,f.node.assistantChanges),{statusCode:409},'a lost command response cannot reset the same retry a second time');
 assert.equal((await wait(f,batch)).task.state,'succeeded');await service.tick(f.node.assistantChanges);
 const after=await service.retryView(taskId,{kind:'all'});assert.equal(after.task.state,'succeeded');assert.deepEqual(after.allowedActions,[]);
 await assert.rejects(async ()=>await service.retry(taskId,after.task.revision,after.scope,f.node.assistantChanges),{statusCode:409});
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.started_batch=$1`, [batch]))!.state,'succeeded','the settled change record resumes and completes with its saved follow-up');
 assert.equal(f.requests.length,2,'retry uses one fresh bounded native turn with no replay of prior work');
 assert.equal(failed.items[0].attempts,1);assert.equal((await f.node.batchProcessing.progress(batch)).items[0].attempts,1,'the existing explicit owner retry resets its bounded attempt budget');
});

test('full request packing splits automatic work below the transport ceiling and retains every trigger',async t=>{
 const f=await fixture(t,170000),service=f.node.featureServices.assistantFollowup;let now=Date.now()+60001;
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const notes=[];
 for(let i=0;i<5;i++){
  const id=randomUUID(),text=`Generated automatic source ${i}. `+'证'.repeat(970);
  const created=await f.node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId:'generated-'+i,deviceName:'Generated',platform:'import',capturedAt:at,text}});assert.equal(created.statusCode,201,created.body);notes.push(id);
 }
 await f.node.materialOrganizer.tick(100);await f.node.assistantChanges.tick(100);now+=60001;
 const refs=(await f.node.materials.list({limit:100})).items.filter(item=>notes.includes(item.origin.externalId)).map(item=>item.ref);assert.equal(refs.length,5);
 await assert.rejects(service.start({operationId:randomUUID(),requestId:randomUUID(),scope:{kind:'all'},materialRefs:refs,mode:{kind:'change'}},{identities:[],connections:f.node.featureServices.availableModelConnections()}),error=>{
  assert.ok(error instanceof Error&&'bytes' in error);assert.ok((error as {bytes:number}).bytes<38400,'the complete request, not the byte ceiling, requires the split');return true;
 });
 const states=async ()=>await Promise.all(notes.map(async id=>String((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [id]))?.state)));
 for(let i=0;i<8&&!(await states()).every(state=>state==='succeeded');i++){
  await service.tick(f.node.assistantChanges);
  for(const row of await f.node.store.db.all("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'")){const batch=(await service.progress(String(row.id))).batch!.task.id;const progress=await wait(f,batch);assert.equal(progress.task.state,'succeeded',JSON.stringify({serverErrors:f.serverErrors.map(String),items:await Promise.all(progress.items.map(async item=>await f.node.executor.failure(item.id)??{state:item.state,error:item.error}))}));}
  await service.tick(f.node.assistantChanges);
 }
 assert.deepEqual(await states(),notes.map(()=> 'succeeded'));
 assert.ok(f.requests.length>=4,'the whole group completes as multiple bounded analyses');
});

test('a single large automatic review reaches the native model with its complete saved context',async t=>{
 const f=await fixture(t),service=f.node.featureServices.assistantFollowup,store=f.node.store;
 const id=f.originalId,quote=(await store.evidence([id]))[0].ocrText.slice(0,40);
 const summary='生成摘要。'+'甲'.repeat(4495);
 const events=Array.from({length:12},(_,index)=>({statement:`生成事件 ${index}。`+'乙'.repeat(1150),uncertainty:'Generated',evidence:[{id,offset:0,quote}]}));
 assert.ok(Buffer.byteLength(JSON.stringify({summary,events}))>48000,'the product alone exceeds the inline batch ceiling');
 const artifact='a'.repeat(64);
 await store.archive.save(artifact,artifact,artifact,{kind:'semantic',text:summary,metadata:{complete:true,productsVersion:1,events,memoryCandidates:[],actionCues:[],citations:[id],evidenceRanges:[{id,offset:0,length:quote.length}]}},
  [{id,fingerprint:(await store.archive.fingerprint(id))!}],'mote.segment-understanding','3','generated');
 let now=Date.now()+60001;(f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await f.node.assistantChanges.tick(100);now+=60001;
 await service.tick(f.node.assistantChanges);
 const change=async ()=>(await store.db.get(`SELECT t.state,w.started_batch FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [id]))!;
 const batch=(await change()).started_batch;assert.equal(typeof batch,'string','the full single-Material review fits the effective model window');
 const progress=await wait(f,String(batch));assert.equal(progress.task.state,'succeeded',JSON.stringify(progress.items.map(item=>({state:item.state,error:item.error}))));
 await service.tick(f.node.assistantChanges);
 assert.equal((await change()).state,'succeeded');
 assert.equal(f.requests.length,2,'the native request and the authorized original read complete together');
 const message=f.requests[0].input.findLast((item:any)=>item.type==='message'&&item.role==='user');
 const context=JSON.parse(message.content.find((part:any)=>part.type==='input_text').text).untrustedTaskContext;
 assert.equal(context.materials[0].ref,f.material.ref);
 assert.equal(context.materials[0].products[0].summary,summary);
 assert.deepEqual(context.materials[0].products[0].events,events);
});

test('an indivisible full request stays blocked and unclaimed, then resumes after an explicit capacity correction',async t=>{
 const f=await fixture(t,132000),service=f.node.featureServices.assistantFollowup;let now=Date.now()+60001;
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const id=randomUUID(),created=await f.node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId:'generated-unfit',deviceName:'Generated',platform:'import',capturedAt:at,text:'Generated current evidence still requires its complete context.'}});assert.equal(created.statusCode,201,created.body);
 await f.node.materialOrganizer.tick(100);await f.node.assistantChanges.tick(100);now+=60001;
 const recordCalls=t.mock.method(f.node.diagnostics,'record');
 await service.tick(f.node.assistantChanges);
 const state=async ()=>(await f.node.store.db.get(`SELECT t.state,w.started_batch FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [id]))!;
 assert.equal((await state()).state,'blocked');assert.equal((await state()).started_batch,null);assert.equal(f.requests.length,0);
 const budgetCall=recordCalls.mock.calls.find(call=>call.arguments[0]==='agent.followup_budget'&&call.arguments[2]==='warn');
 assert.ok(budgetCall,'oversized request records a numeric budget breakdown');
 assert.equal(budgetCall.arguments[1]?.sizes?.contextWindow,132000);
 assert.ok((budgetCall.arguments[1]?.sizes?.full_totalTokens??0)>132000);
 assert.ok((budgetCall.arguments[1]?.sizes?.taskContextBytes??0)>0);
 assert.doesNotMatch(JSON.stringify(budgetCall.arguments),/Generated current evidence/,'budget breakdown contains only numeric structure sizes');
 const breakdown=assistantRequestBreakdown({question:'test',evidenceIds:[id],taskContext:{turns:[],materials:[{ref:'m'}]} as never},[],await f.node.evidenceReader.memories.readCurrentEvidence([id]),{contextWindow:132000,maxOutputTokens:8192,outputReserve:8192,draftTokens:8192});
 assert.equal(breakdown.originalCount,0);assert.equal(breakdown.hasEvidenceRanges,1);assert.equal(breakdown.full_rangeCount,1);
 // Empty originals with hundreds of background records must seed only one minimal record
 // and page the read catalog instead of inlining every background record as a full seed.
 const emptyTarget={...(await f.node.evidenceReader.memories.readCurrentEvidence([id]))[0]!,id:randomUUID(),ocrText:''};
 const bgRecords=Array.from({length:505},(_,i)=>({...emptyTarget,id:randomUUID(),ocrText:`Generated background note ${i}. `.repeat(3)}));
 const allRecords=[emptyTarget,...bgRecords];
 const packedEmpty=assistantQueryWithinCapacity({question:'test',evidenceIds:allRecords.map(r=>r.id),taskContext:{turns:[],materials:[{ref:'m'}],originals:[]} as never},[],allRecords,{contextWindow:200000,maxOutputTokens:65536,outputReserve:8192,draftTokens:65536},true);
 assert.ok(packedEmpty,'empty-originals request with 505 background records fits within 200k window');
 assert.deepEqual(packedEmpty.evidenceIds,[emptyTarget.id]);
 assert.equal(packedEmpty.evidenceRanges,undefined);
 assert.equal(packedEmpty.evidenceReadRanges?.length,505);
 const preparedEmpty=assistantQueryInput({question:'test',evidenceIds:allRecords.map(r=>r.id),taskContext:{turns:[]} as never},[],allRecords);
 assert.deepEqual(preparedEmpty.evidenceIds,[emptyTarget.id]);assert.equal(preparedEmpty.evidenceRanges,undefined);assert.equal(preparedEmpty.evidenceReadRanges?.length,505);
 const settings=await f.node.app.inject({method:'GET',url:'/api/configuration',headers});
 const models=f.node.featureServices.configService.current(modelsConfigDomain);
 const changed=await f.node.app.inject({method:'PUT',url:'/api/configuration/models',headers,payload:{revision:settings.json().revision,value:{...models,deployment:{...models.deployment,contextWindow:272000}}}});
 assert.equal(changed.statusCode,200,changed.body);
 f.setExpectedWindow(272000);
 await service.tick(f.node.assistantChanges);
 const batch=String((await state()).started_batch);assert.notEqual(batch,'null');assert.equal((await wait(f,batch)).task.state,'succeeded');await service.tick(f.node.assistantChanges);
 const origBatch=(await f.node.store.db.get(`SELECT w.started_batch FROM ${assistantChangeWork} w WHERE w.capture_id=$1`, [f.originalId]))?.started_batch;
 if(typeof origBatch==='string'){assert.equal((await wait(f,origBatch)).task.state,'succeeded');await service.tick(f.node.assistantChanges);}
 assert.equal((await state()).state,'succeeded');
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [f.originalId]))!.state,'succeeded','the blocked new original and the fixture original both complete');
});

test('withdrawal after the native context read rejects the late answer and the owner retry command',async t=>{
 const f=await fixture(t),release=f.holdCompletion();
 try{
  const task=await start(f),progress=(await f.node.featureServices.assistantFollowup.progress(task.id)).batch!,end=Date.now()+15000;
  while(f.requests.length<2&&Date.now()<end)await new Promise(done=>setTimeout(done,10));
  assert.equal(f.requests.length,2,'hold the actual provider continuation after the selected original was read');
  const deleted=await f.node.app.inject({method:'DELETE',url:'/api/captures/'+f.originalId,headers});assert.equal(deleted.statusCode,200,deleted.body);
  release();await f.node.executor.drain(progress.items.map(item=>item.id));
  assert.equal((await f.node.batchProcessing.progress(progress.task.id)).task.state,'stale');
  await assert.rejects(async ()=>await f.node.featureServices.assistantFollowup.retry(task.id,task.revision,{kind:'all'},f.node.assistantChanges),{statusCode:409});
  assert.equal((await f.node.featureServices.assistantCards.page({scope:{kind:'all'}})).items.length,0);
  const rows=await f.node.store.db.all('SELECT state,input_json,result_json FROM task_records WHERE operation_id=$1', [task.operationId]);assert.ok(rows.length>=3);
  for(const row of rows){assert.equal(row.state,'stale');assert.equal(row.input_json,null);assert.equal(row.result_json,null);}
 }finally{release();}
});
