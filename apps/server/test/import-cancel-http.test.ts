import {readAgentCredential} from './login-fixture.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout} from 'node:timers/promises';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {observeFormatWorkers} from './fixtures/format-worker-lifecycle.js';

async function stoppedFormatImport(t:TestContext,shutdown:boolean){
 const lifecycle=observeFormatWorkers(t),directory=mkdtempSync(join(tmpdir(),'mote-import-format-stop-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-format-stop-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const dependencies={backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('No model belongs in this generated decoder fixture');}}};
 let node:Awaited<ReturnType<typeof buildApp>>|undefined;
 t.after(async()=>{try{await node?.app.close();}finally{rmSync(directory,{recursive:true,force:true});}});
 node=await buildApp(config,dependencies);await node.app.ready();
 const headers={authorization:'Bearer '+config.privateCredential!.token},original='Generated original survives a stopped decoder';
 const created=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{processing:'automatic',files:[{name:'generated.txt',dataBase64:Buffer.from(original).toString('base64')}]}});
 assert.equal(created.statusCode,202,created.body);const id=created.json().id;
 const worker=await lifecycle.first,task=node.importServices.importTasks.get(id);assert.ok(task);
 assert.equal((await node.imports.get(id)).status,'preparing');
 if(shutdown){await node.app.close();node=undefined;}
 else{
  const cancelled=await node.app.inject({method:'POST',url:`/api/imports/${id}/cancel`,headers});
  assert.equal(cancelled.statusCode,200,cancelled.body);assert.equal(cancelled.json().status,'cancelled');
 }
 await task;await worker.closed;
 // Finish the aborted decoder's local cleanup before reopening or retrying.
 await new Promise<void>(resolve=>setImmediate(resolve));
 if(shutdown){node=await buildApp(config,dependencies);await node.app.ready();}
 const current=node!,saved=await current.imports.get(id);
 assert.equal(saved.status,shutdown?'failed':'cancelled',JSON.stringify(saved));
 if(shutdown){assert.equal(saved.execution?.failure?.code,'interrupted');assert.match(saved.error!,/server stopped/);}
 else{assert.equal(saved.error,undefined);assert.equal(saved.execution?.failure?.code,'cancelled');}
 assert.equal(saved.preview,undefined);assert.equal(saved.progress.imported,0);assert.equal((await current.store.list()).items.length,0);
 assert.equal((await current.archivedFiles.read(saved.files[0].id)).toString(),original);
 assert.equal(worker.child.signalCode,'SIGKILL');assert.deepEqual(worker.events,['exit','close']);
 await current.executor.tick();assert.equal((await current.imports.get(id)).status,saved.status,'neither stop cause silently restarts the import');
 const retry=await current.app.inject({method:'POST',url:`/api/imports/${id}/retry`,headers});assert.equal(retry.statusCode,202,retry.body);
 await current.importServices.importTasks.get(id);
 assert.equal((await current.imports.get(id)).status,'completed');assert.equal((await current.imports.get(id)).progress.imported,1);
 assert.equal((await current.store.search({query:original})).length,1);
}

test('owner cancellation of an actual format worker keeps originals and requires explicit retry',async t=>{
 await stoppedFormatImport(t,false);
});

test('application shutdown interrupts an actual format worker without recording owner cancellation',async t=>{
 await stoppedFormatImport(t,true);
});

test('owner cancellation aborts import parsing, fences late results, survives restart and resumes only explicitly',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-import-cancel-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-import-cancel-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let calls=0,release!:()=>void,entered!:()=>void,signal:AbortSignal|undefined;
 const started=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
 const dependencies={backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('No real model');}},prepareImport:async(input:import('../src/imports.js').ImportPreparation)=>{
  calls++;signal=input.signal;if(calls===1){entered();await gate;}
  writeFileSync(join(input.workspace,'records.jsonl'),JSON.stringify({item:{externalId:'generated-one',revision:'1',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original',title:'Generated',text:'Generated original'},evidencePaths:[input.inputPaths[0]],attachments:[]})+'\n');
  if(calls===1)writeFileSync(join(input.workspace,'dispositions.json'),JSON.stringify({items:[{path:input.inputPaths[0],status:'parsed',reason:'Generated complete input'}]}));
  return {summary:'Generated parser result',...(calls===1?{reviewDecision:{confidence:'high' as const,ambiguous:false,requiresConfirmation:false,reason:'Generated exact mapping'}}:{})};
 }};
 let node=await buildApp(config,dependencies);await node.app.ready();
 t.after(async()=>{release();await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const get=async(id:string)=>(await node.app.inject({method:'GET',url:'/api/imports/'+id,headers})).json();
 const wait=async(id:string,status:string)=>{await node.importServices.importTasks.get(id);const job=await get(id);assert.equal(job.status,status,'Import task settled before its HTTP state is inspected');return job;};
 const created=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{processing:'automatic',files:[{name:'generated.custom',dataBase64:Buffer.from('Generated original').toString('base64')}]}});assert.equal(created.statusCode,202);
 const id=created.json().id;await started;
 const {invitation}=node.connections.invite({serverUrl:'http://127.0.0.1:3456',label:'Generated collector'});const collector=await readAgentCredential(node.connections);
 for(const [authorization,status] of [['',401],['Bearer '+collector.token,403]] as const)assert.equal((await node.app.inject({method:'POST',url:`/api/imports/${id}/cancel`,headers:{authorization}})).statusCode,status);
 const cancelled=await node.app.inject({method:'POST',url:`/api/imports/${id}/cancel`,headers});assert.equal(cancelled.statusCode,200);assert.equal(cancelled.json().status,'cancelled');assert.equal(signal?.aborted,true);
 const premature=await node.app.inject({method:'POST',url:`/api/imports/${id}/retry`,headers});assert.equal(premature.statusCode,409);assert.equal(premature.json().error,'import_stopping');assert.equal(calls,1);
 await setTimeout(3100);assert.equal(node.importServices.importTasks.has(id),false,'logical task is settled while physical parser is still held');
 const delayed=await node.app.inject({method:'POST',url:`/api/imports/${id}/retry`,headers});assert.equal(delayed.statusCode,409);assert.equal(delayed.json().error,'import_stopping');assert.equal((await get(id)).status,'cancelled');assert.equal(calls,1);
 await assert.rejects(node.imports.retry(id),{statusCode:409});assert.equal((await get(id)).status,'cancelled');
 release();await node.featureServices.executor.drain((await node.store.db.all("SELECT id FROM jobs WHERE kind LIKE 'imports.%'")).map(row=>String(row.id)));
 for(let i=0;i<100&&node.imports.hasActiveWorker(id);i++)await setTimeout(10);assert.equal(node.imports.hasActiveWorker(id),false);
 assert.equal((await get(id)).status,'cancelled');assert.equal((await get(id)).preview,undefined);assert.equal((await node.store.list()).items.length,0);
 const file=cancelled.json().files[0];assert.equal((await node.archivedFiles.read(file.id)).toString(),'Generated original');
 await node.app.close();node=await buildApp(config,dependencies);await node.app.ready();await node.featureServices.executor.tick();await node.featureServices.executor.drain((await node.store.db.all("SELECT id FROM jobs WHERE kind LIKE 'imports.%'")).map(row=>String(row.id)));
 assert.equal((await get(id)).status,'cancelled');assert.equal(calls,1);
 const retried=await node.app.inject({method:'POST',url:`/api/imports/${id}/retry`,headers});assert.equal(retried.statusCode,202);await wait(id,'awaiting_confirmation');assert.equal(calls,2);
 const previewCancel=await node.app.inject({method:'POST',url:`/api/imports/${id}/cancel`,headers});assert.equal(previewCancel.statusCode,409);assert.equal((await get(id)).status,'awaiting_confirmation');
 const confirmed=await node.app.inject({method:'POST',url:`/api/imports/${id}/confirm`,headers});assert.equal(confirmed.statusCode,202);await wait(id,'completed');
 const late=await node.app.inject({method:'POST',url:`/api/imports/${id}/cancel`,headers});assert.equal(late.json().status,'completed');assert.equal((await node.store.list()).items.length,1);assert.equal((await node.archivedFiles.read(file.id)).toString(),'Generated original');
});

for(const changed of [false,true])test(`confirm during settled preview cleanup ${changed?'rejects a changed preview':'is bounded and idempotent'}`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-import-confirm-tail-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-confirm-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(r=>release=r),atCleanup=new Promise<void>(r=>entered=r);
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('No model');}},prepareImport:async input=>{
  writeFileSync(join(input.workspace,'records.jsonl'),JSON.stringify({item:{externalId:'generated',revision:'1',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original',text:'Generated confirmation boundary'},evidencePaths:input.inputPaths})+'\n');
  return {summary:'Generated preview'};
 }});await node.app.ready();
 t.after(async()=>{release();await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const executor=node.featureServices.executor,drain=executor.drain.bind(executor);let held=false;
 executor.drain=async ids=>{await drain(ids);if(!held&&(await Promise.all(ids.map(async id=>(await executor.get(id))?.kind==='imports.prepare'))).some(Boolean)){held=true;entered();await gate;}};
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const created=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{files:[{name:'generated.custom',dataBase64:Buffer.from('Generated confirmation boundary').toString('base64')}]}});
 assert.equal(created.statusCode,202);const id=created.json().id;await atCleanup;
 assert.equal((await node.imports.get(id)).status,'awaiting_confirmation');assert.equal(node.imports.hasActiveWorker(id),false);
 assert.equal(node.importServices.importTasks.has(id),true,'only preparation orchestration cleanup remains');
 const timedOut=await node.app.inject({method:'POST',url:`/api/imports/${id}/confirm`,headers});
 assert.equal(timedOut.statusCode,409,'unsettled cleanup must not hang or falsely acknowledge confirmation');assert.equal(timedOut.json().error,'import_finishing');
 assert.equal((await node.store.list()).items.length,0);
 const confirming=node.app.inject({method:'POST',url:`/api/imports/${id}/confirm`,headers});
 const concurrent=node.app.inject({method:'POST',url:`/api/imports/${id}/confirm`,headers});
 await setTimeout(20);if(changed){await node.imports.updateInstruction(id,'Generated new analysis request');await node.imports.prepare(id);assert.equal((await node.imports.get(id)).status,'awaiting_confirmation');}release();
 const responses=await Promise.all([confirming,concurrent]);
 for(const response of responses)assert.equal(response.statusCode,changed?409:202,response.body);
 if(changed){assert.equal((await node.imports.get(id)).status,'awaiting_confirmation');assert.equal((await node.store.list()).items.length,0);return;}
 // HTTP 202 acknowledges admission; await the launched task within the existing test budget.
 await node.importServices.importTasks.get(id);
 assert.equal((await node.imports.get(id)).status,'completed');assert.equal((await node.store.list()).items.length,1);
});

for(const boundary of ['between originals','during second original'])test('retry refuses cancelled partial uploads before HTTP acceptance '+boundary,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-import-cancel-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-import-cancel-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('unexpected model');}}});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+config.privateCredential!.token},requestId=crypto.randomUUID();
 const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 const put=node.archivedFiles.put.bind(node.archivedFiles);
 const started=t.mock.method(node.archivedFiles,'put',async(...args:Parameters<typeof put>)=>{
   if(boundary==='during second original'&&args[0].name==='two.txt'){entered.resolve();await release.promise;}
   const file=await put(...args);
   if(boundary==='between originals'&&args[0].name==='one.txt'){entered.resolve();await release.promise;}
   return file;
 });
 const creating=node.imports.create({requestId,files:['one','two','three'].map(name=>({name:name+'.txt',dataBase64:Buffer.from(name).toString('base64')}))});
 await entered.promise;
 try{await node.imports.cancel(requestId);}finally{release.resolve();}
 const cancelled=await creating;
 assert.equal(cancelled.status,'cancelled');
 const expected=boundary==='between originals'?['one.txt']:['one.txt','two.txt'];
 assert.deepEqual(started.mock.calls.map(call=>call.arguments[0].name),expected);
 assert.deepEqual(cancelled.files.map(file=>file.name),expected);
 const retry=await node.app.inject({method:'POST',url:'/api/imports/'+requestId+'/retry',headers});
 assert.equal(retry.statusCode,409,retry.body);
 assert.match(retry.json().message,/upload the complete input again/i);
 assert.equal(node.importServices.importTasks.has(requestId),false);
});
