import {assistantChangeWork} from './fixtures/assistant-change-work.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {estimateSerializedTokens} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {FileObservationReader} from '../src/file-observations.js';
import {AssistantFollowup} from '../src/assistant-followup.js';
import {sha256} from '../src/evidence-store.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';

const token='generated-j2-owner',headers={authorization:'Bearer '+token};
const requirement='GENERATED REQUIREMENT: every plan needs a named owner.';
const missing='GENERATED DRAFT: the owner is not named.';
const complete='GENERATED DRAFT: Alex is the named owner.';
const secret='GENERATED EXCLUDED SOURCE: confidential sentinel.';
const pause=(ms=25)=>new Promise(resolve=>setTimeout(resolve,ms));
async function until<T>(read:()=>T|Promise<T>,label:string,timeout=30000):Promise<NonNullable<T>>{
 const deadline=Date.now()+timeout;let value:T;
 do{value=await read();if(value)return value as NonNullable<T>;await pause();}while(Date.now()<deadline);
 throw Error(`Timed out waiting for ${label}: ${JSON.stringify(value)}`);
}

async function journey(t:TestContext,interruption?:'restart'|'off'|'stop'|'exclude'|'budget',documentMetadata=false){
 const directory=mkdtempSync(join(tmpdir(),'mote-j2-'));
 const held=Promise.withResolvers<void>();let entered=false;
 const requests:string[]=[],providerErrors:unknown[]=[],observations:Awaited<ReturnType<FileObservationReader['read']>>[]=[];
 const consumerErrors:string[]=[],originalTick=AssistantFollowup.prototype.tick;
 t.mock.method(AssistantFollowup.prototype,'tick',function(this:AssistantFollowup,...args:Parameters<typeof originalTick>){
  return originalTick.apply(this,args).catch(error=>{consumerErrors.push(error instanceof Error?error.message:String(error));throw error;});
 });
 const originalRead=FileObservationReader.prototype.read;
 t.mock.method(FileObservationReader.prototype,'read',async function(this:FileObservationReader,input){const value=await originalRead.call(this,input);observations.push(value);return value;});
 const disclosed=new Set<string>();
 const provider=createServer((req,res)=>{void (async()=>{
  // Successful automatic follow-ups prune their private links. Inspect the active grant.
  for(const row of await node.store.db.all(`SELECT e.target_id FROM evidence_links e JOIN task_records t ON t.id=e.owner_id
    WHERE t.kind='batch' AND e.owner_type='task' AND e.role='evidence'`))disclosed.add(String(row.target_id));
  let wire='';for await(const chunk of req)wire+=chunk;requests.push(wire);
  const serialized=JSON.parse(wire);assert.ok(estimateSerializedTokens(serialized).tokens+512<=32000,'the complete controlled-provider request fits its declared 32k fixture window');
  const messages=serialized.messages as {content?:unknown}[];
  const texts=messages.flatMap(message=>typeof message.content==='string'?[message.content]:Array.isArray(message.content)?message.content.flatMap(part=>part.type==='text'?[part.text]:[]):[]);
  const envelopes=texts.map(value=>{try{return JSON.parse(value);}catch{return undefined;}});
  const context=envelopes.find(value=>value?.untrustedTaskContext?.materials)?.untrustedTaskContext as {
   originals:{id:string;offset:number;quote:string}[];cards:{id:string;revision:number}[];memories:unknown[];
  };
  assert.ok(context,'Controlled provider must receive the serialized A14 task context');
  assert.deepEqual(context.memories,[],'the automatic path does not depend on a long-term Memory candidate');
  const proof=(needle:string)=>{const item=context.originals.find(value=>value.quote.includes(needle));assert.ok(item,`Generated original missing: ${needle}`);return {id:item.id,offset:item.offset+item.quote.indexOf(needle),quote:needle};};
  const all=JSON.stringify(context),cards=all.includes(complete)?[{action:'resolve',cardId:context.cards[0].id,relatedCardIds:[context.cards[0].id],title:'Generated owner assigned',body:'Alex is the named owner.',reason:'The updated draft names an owner.',evidence:[proof(complete)],matterId:null}]:
   all.includes(missing)?[{action:'new',cardId:null,relatedCardIds:[],title:'Generated owner missing',body:'The draft needs a named owner.',reason:'The requirement asks for an owner.',reminderReason:'The owner has not been named.',evidence:[proof(requirement),proof(missing)],matterId:null}]:[];
  const answer=JSON.stringify({reason:'Generated controlled interpretation',cards,commitments:[]});
  if(interruption&&interruption!=='budget'&&requests.length===1){entered=true;await held.promise;}
  if(res.destroyed)return;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const send=(value:unknown)=>res.write('data: '+JSON.stringify(value)+'\n\n');
  send({id:'generated-j2',choices:[{index:0,delta:{role:'assistant',content:JSON.stringify({answer,citationIds:[]})},finish_reason:null}]});
  send({id:'generated-j2',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}});res.end('data: [DONE]\n\n');
 })().catch(error=>{providerErrors.push(error);if(!res.headersSent)res.writeHead(500);res.end();});});
 await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:`http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,maxTokens:512,contextWindow:interruption==='budget'?1024:32000,apiKey:'generated-only',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,level:'silent'}}};
 let node:Awaited<ReturnType<typeof buildApp>>,base='',now=Date.now();
 const start=async()=>{
  node=await buildApp(config,{backgroundWorker:false});
  (node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
  base=await node.app.listen({host:'127.0.0.1',port:0});
 };
 await start();
 t.after(async()=>{held.resolve();await node.app.close();provider.closeAllConnections();await new Promise<void>(resolve=>provider.close(()=>resolve()));rmSync(directory,{recursive:true,force:true});});
 const call=async(method:string,url:string,payload?:unknown)=>{const response=await fetch(base+url,{method,headers:{...headers,...(payload===undefined?{}:{'content-type':'application/json'})},...(payload===undefined?{}:{body:JSON.stringify(payload)})});const value=await response.json();assert.ok(response.ok,`${url}: ${response.status} ${JSON.stringify(value)}`);return value as any;};
 const upload=async(revision:string,previousRevision:string|null,text:string)=>{
  const bytes=Buffer.from(text),item={externalId:'plan.txt',revision,observedAt:new Date().toISOString(),title:'Generated plan',kind:'file',layer:'original',text:'',mimeType:'text/plain',deleted:false,...(documentMetadata?{document:{recordedAt:new Date().toISOString(),timeBasis:'recorded',contentRole:'authored',path:'generated-plan.txt'}}:{})};
  const manifest={sourceId:'j2-files',relativePath:'plan.txt',previousRevision,item,sizeBytes:bytes.length,sha256:sha256(bytes)};
  const started=await call('POST','/api/file-sync/v1/uploads',manifest);
  const part=await fetch(base+`/api/file-sync/v1/uploads/${started.uploadId}/parts/0`,{method:'PUT',headers:{...headers,'content-type':'application/octet-stream'},body:bytes});assert.equal(part.status,200,await part.text());
  const result=await call('POST',`/api/file-sync/v1/uploads/${started.uploadId}/commit`,{});
  await node.processing.tick();await node.materialOrganizer.tick(100);await node.assistantChanges.tick();
  return result.id as string;
 };
 await call('POST','/api/sources',{id:'j2-files',name:'Generated plan files',kind:'local-files',deviceId:'j2-device',platform:'macos',retention:'archive'});
 await call('POST','/api/sources',{id:'j2-excluded',name:'EXCLUDED_J2_TITLE',kind:'custom',deviceId:'j2-device',platform:'import',retention:'archive'});
 await call('PUT','/api/sources/j2-excluded/items',{externalId:'EXCLUDED_J2_PATH',revision:'1',observedAt:new Date().toISOString(),kind:'message',layer:'original',text:secret,deleted:false});
 const noteId=randomUUID();await call('POST','/api/notes',{id:noteId,deviceId:'j2-device',deviceName:'Generated',platform:'android',capturedAt:new Date().toISOString(),text:requirement});
 const settings={...node.processing.view().settings,enabled:true,summarize:false};await node.processing.save({revision:node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,node.processing.runtime.registry)});
 const configuration=await call('GET','/api/configuration');
 await call('PUT','/api/configuration/notifications',{revision:configuration.revision,value:{enabled:true,timeZone:'UTC',quietHours:null,minIntervalMinutes:60}});
 assert.equal((await node.store.db.get('SELECT count(*) n FROM memories'))!.n,0);
 const initial=await upload('0',null,'GENERATED DRAFT: planning has started.');
 const changed=await upload('1','0',missing);assert.notEqual(changed,initial);
 let control=await call('GET','/api/model-authorization');
 await call('POST','/api/model-authorization/commands',{action:'exclude',revision:control.authorization.revision,operationId:randomUUID(),excludedSourceIds:['j2-excluded']});
 control=await call('GET','/api/model-authorization');await call('POST','/api/model-authorization/commands',{action:'on',revision:control.authorization.revision,operationId:randomUUID()});
 await node.materialOrganizer.tick(100);await node.assistantChanges.tick();now+=60001;
 const ready=(await node.assistantChanges.ready()).find(item=>item.input.captureId===changed);assert.ok(ready,'A4 has the processed real version ready for its consumer');
 // Poll the real organizer after advancing the controlled settling clock. Its
 // production completion callback must hand the durable input to the consumer.
 await node.materialOrganizer.tick(100);
 const scope={kind:'all' as const},scopeQuery=new URLSearchParams({scope:JSON.stringify(scope)}),cardsPath='/api/assistant-cards?'+scopeQuery;
 const command=async(action:'on'|'off'|'stop'|'exclude',excludedSourceIds?:string[])=>{
  const state=await call('GET','/api/model-authorization');
  return call('POST','/api/model-authorization/commands',{action,revision:state.authorization.revision,operationId:randomUUID(),...(excludedSourceIds?{excludedSourceIds}:{})});
 };
 if(interruption==='budget'){
  const rejected=await until(async ()=>await node.store.db.get(`SELECT w.started_batch,t.state FROM ${assistantChangeWork} w
    JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1 AND t.state='blocked'`, [changed]),'the planner to block the oversized original');
  assert.equal(rejected.started_batch,null,'the original stays unclaimed for retry after a capacity correction');
  assert.equal(requests.length,0,'an over-budget request never reaches the provider');
  assert.deepEqual((await call('GET',cardsPath)).items,[]);
  assert.deepEqual((await call('GET','/api/assistant-notifications?'+scopeQuery)).items,[]);
  const calls=requests.length;await node.materialOrganizer.tick(100);await node.executor.tick();
  assert.equal(requests.length,calls,'polling cannot bypass a rejected budget');return;
 }
 if(interruption){
  await until(()=>{if(providerErrors.length)throw providerErrors[0];return entered;},'the real automatic provider request before its response');
  const batchId=String((await node.store.db.get(`SELECT started_batch FROM ${assistantChangeWork} WHERE capture_id=$1`, [changed]))!.started_batch);
  if(interruption==='restart'){await node.app.close();held.resolve();await start();}
  else {await command(interruption,interruption==='exclude'?['j2-excluded','device:j2-device']:undefined);held.resolve();}
  if(interruption==='stop'||interruption==='exclude'){
   await until(async ()=>(await node.batchProcessing.progress(batchId)).items.some(item=>interruption==='stop'?item.state==='cancelled':
    item.state==='waiting'&&item.error==='background_model_authorization_required'),'the automatic batch to honor the owner control');
   if(interruption==='stop')await until(async ()=>(await node.store.db.get("SELECT f.state FROM task_records b JOIN task_records f ON f.operation_id=b.operation_id WHERE b.id=$1 AND f.kind='assistant.followup'", [batchId]))?.state==='cancelled','the file analysis to project its cancellation');
   assert.deepEqual((await call('GET',cardsPath)).items,[],'the held response cannot publish after stop or a context-source exclusion');
   assert.deepEqual((await call('GET','/api/assistant-notifications?'+scopeQuery)).items,[]);
   if(interruption==='exclude')await command('exclude',['j2-excluded']);
   await command('on');const calls=requests.length;
   await node.materialOrganizer.tick(100);await node.assistantChanges.tick();await node.executor.tick();
   assert.equal((await node.assistantChanges.ready()).length,0,'re-enabling cannot re-admit a consumed original');
   assert.equal((await node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.followup'"))!.n,1,'the same admitted analysis retains its identity');
   assert.equal(requests.length,calls);assert.deepEqual((await call('GET',cardsPath)).items,[]);return;
  }
 }
 const first=await until(async()=>{if(providerErrors.length)throw providerErrors[0];return (await call('GET',cardsPath)).items.find((card:any)=>card.state==='open');},`automatic suggestion for A4 task ${ready.task.id}`).catch(async error=>{
  const work=await node.store.db.get(`SELECT started_batch FROM ${assistantChangeWork} WHERE task_id=$1`, [ready.task.id]);
  const followups=(await node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.followup'"))!.n;
  const steps=work?.started_batch?(await node.batchProcessing.progress(String(work.started_batch))).items.map(item=>({state:item.state,error:item.error})):[];
  const trace=node.diagnostics.recent(15).map(item=>({event:item.event,type:item.trace?.type}));
  throw Error(`No automatic suggestion: batch=${String(work?.started_batch??'none')}, followups=${followups}, providerRequests=${requests.length}, steps=${JSON.stringify(steps)}, consumerErrors=${JSON.stringify(consumerErrors)}, trace=${JSON.stringify(trace)}`,{cause:error});
 });
 assert.ok(requests.length>0,'the controlled provider received the real analysis');
 assert.ok(observations.some(value=>value.current.captureId===changed),'the actual F12 observation fed the consumer');
 assert.ok(requests.some(wire=>wire.includes(requirement)&&wire.includes(missing)),'the provider saw both the old requirement and the changed document');
 assert.ok(requests.every(wire=>![secret,'EXCLUDED_J2_TITLE','EXCLUDED_J2_PATH','j2-excluded'].some(value=>wire.includes(value))),'no excluded source body, title, path or identity enters an actual provider request');
 assert.equal(first.evidence.some(value=>value.quote===requirement),true);assert.equal(first.evidence.some(value=>value.quote===missing),true);
 const changedTask=await node.store.db.get(`SELECT started_batch FROM ${assistantChangeWork} WHERE capture_id=$1`, [changed]);assert.ok(changedTask?.started_batch,'the file version points at the real queued batch');
 const firstAnalysis=(await node.store.db.get("SELECT f.id,f.state FROM task_records b JOIN task_records f ON f.operation_id=b.operation_id WHERE b.id=$1 AND f.kind='assistant.followup'", [changedTask.started_batch]))!;
 assert.equal(firstAnalysis.state,'succeeded');assert.equal(first.version,`followup:${firstAnalysis.id}:0`);
 assert.ok(disclosed.has(changed)&&disclosed.has(noteId));
 assert.equal((await node.store.db.get("SELECT count(*) n FROM evidence_links WHERE owner_type='task' AND owner_id=$1", [changedTask.started_batch]))!.n,0);
 const beforeNotices=await call('GET','/api/assistant-notifications?'+scopeQuery);
 assert.equal(beforeNotices.items.filter((item:any)=>item.id===first.id).length,1,'a real eligible reminder exists before resolving the issue');
 const revised=await upload('2','1',complete);assert.notEqual(revised,changed);now+=60001;
 if(interruption==='off'){
  assert.equal((await node.assistantChanges.ready()).length,0,'off withholds the newly uploaded version');
  assert.equal((await node.store.db.get(`SELECT started_batch FROM ${assistantChangeWork} WHERE capture_id=$1`, [revised]))!.started_batch,null);
  await command('on');
 }
 await node.materialOrganizer.tick(100);
 const final=await until(async()=>{if(providerErrors.length)throw providerErrors[0];const page=await call('GET',cardsPath);return page.items.find((card:any)=>card.id===first.id&&card.state==='resolved');},'the same suggestion to resolve');
 assert.ok(final.revision>first.revision);assert.ok(final.evidence.some(value=>value.quote===complete));
 assert.equal((await call('GET',cardsPath)).items.filter((card:any)=>card.id===first.id).length,1);
 assert.ok(observations.some(value=>value.current.captureId===revised));
 assert.ok(requests.every(wire=>![secret,'EXCLUDED_J2_TITLE','EXCLUDED_J2_PATH','j2-excluded'].some(value=>wire.includes(value))));
 const notices=await call('GET','/api/assistant-notifications?'+scopeQuery);assert.equal(notices.items.some((item:any)=>item.id===first.id),false);
 const finalBatch=(await node.store.db.get(`SELECT started_batch FROM ${assistantChangeWork} WHERE capture_id=$1`, [revised]))?.started_batch;assert.ok(finalBatch);
 const finalAnalysis=(await node.store.db.get("SELECT f.id,f.state FROM task_records b JOIN task_records f ON f.operation_id=b.operation_id WHERE b.id=$1 AND f.kind='assistant.followup'", [finalBatch]))!;
 assert.equal(finalAnalysis.state,'succeeded');assert.equal(final.version,`followup:${finalAnalysis.id}:0`);
 assert.equal((await node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.followup'"))!.n,2,'only the two original input groups were analyzed');
 assert.equal((await node.assistantChanges.ready()).length,0,'derived card publications do not become new automatic inputs');
 const calls=requests.length;await node.materialOrganizer.tick(100);await node.assistantChanges.tick();await node.executor.tick();
 assert.equal(requests.length,calls,'polling without a new original does not repeat a reminder or model request');
 assert.deepEqual(consumerErrors,[]);
}

test('J2 a real file change generates and resolves one suggestion without sending an excluded source',t=>journey(t));
test('the production budget blocks an oversized automatic file review before provider disclosure',t=>journey(t,'budget'));
test('a queued automatic file review resumes after restart with the same analysis and suggestion',t=>journey(t,'restart'));
test('off drains the admitted file review and withholds the next review until on',t=>journey(t,'off'));
test('stop rejects a held automatic file response without re-admitting its original',t=>journey(t,'stop'));
test('excluding a note used by the file review fences its held response and retains the admitted analysis identity',t=>journey(t,'exclude'));


test('an uploaded document with an unknown event time survives frozen JSON and updates the same suggestion',t=>journey(t,undefined,true));
