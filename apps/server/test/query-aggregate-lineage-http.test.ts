import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {buildApp} from '../src/app.js';
import {Conversations} from '../src/conversations.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {runQuery} from './helpers/query-run.js';

for(const transition of ['heartbeat','delete-before-followup','delete-during-query'] as const)test(`formal Ask aggregate lineage survives ${transition} with precise original and device scope`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-aggregate-query-')),token='generated-aggregate-owner',headers={authorization:'Bearer '+token},id=randomUUID();let node!:Awaited<ReturnType<typeof buildApp>>,calls=0,fixtureFailure:unknown;
 const cfg:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 node=await buildApp(cfg,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{
  calls++;const bridge=await startBridge(node.featureServices.archiveReader,{...input,hostContextToolMode:'catalog'});
  try{
   const call=async(tool:string,args:unknown)=>{const response=await fetch(bridge.url+'/'+tool,{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify(args)});const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body;};
   const capability=async(name:string)=>{const found=await call('capability_discover',{name});return call('capability_execute',{name,version:found.data.version,argumentsJson:'{}'});};
   const activity=await capability('activity'),devices=await capability('devices');assert.equal(devices.data.length,1);assert.equal(devices.data[0].deviceId,'generated-selected');assert.ok(devices.data[0].directoryObservedAt);assert.equal(devices.data[0].metadata.observedAt,'2026-10-01T00:00:00Z');
   assert.ok(!JSON.stringify({activity,devices}).includes('disclosureDependencies'));assert.equal(bridge.records.size,0,'aggregate and device metadata do not grant original body citations');assert.equal(bridge.evidenceDependencies.complete,true);
   if(calls===1){assert.ok(bridge.evidenceDependencies.ids.includes(id));if(transition==='delete-during-query')await node.store.delete(id);else await node.store.heartbeat({deviceId:'generated-selected',deviceName:'Generated updated heartbeat',platform:'android',status:'offline',queueDepth:0,metadata:{version:1,observedAt:'2026-10-01T00:00:00Z'}});}
   if(calls===2){assert.ok(input.conversation);assert.equal(input.conversation.turns[0].evidenceDeleted,undefined);if(transition==='delete-before-followup'){assert.equal(input.conversation.turns[0].evidenceUnavailable,true);assert.equal(input.conversation.turns[0].answer,'Generated aggregate snapshot only.');assert.equal(activity.data.captures,0);assert.ok(bridge.evidenceDependencies.ids.includes(id),'saved dialogue retains its original lineage so privacy revocation still invalidates derived answers');assert.deepEqual(await node.store.evidence([id]),[]);}else assert.ok(bridge.evidenceDependencies.ids.includes(id));}
   return {answer:'Generated aggregate snapshot only.',citations:[],trace:bridge.trace,runId:randomUUID(),evidenceDependencies:bridge.evidenceDependencies,sourceContextDependencies:bridge.sourceContextDependencies};
  }catch(error){fixtureFailure=error;throw error;}finally{await bridge.close();}
 }}});t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 await node.store.heartbeat({deviceId:'generated-selected',deviceName:'Generated selected',platform:'android',status:'online',queueDepth:0,metadata:{version:1,observedAt:'2026-10-01T00:00:00Z'}});await node.store.heartbeat({deviceId:'generated-hidden',deviceName:'Generated outside device',platform:'android',status:'online',queueDepth:0});
 await node.store.ingest({id,deviceId:'generated-selected',deviceName:'Generated selected',platform:'android',source:'activity',capturedAt:'2026-10-01T01:00:00Z',durationMs:30000,ocrText:'',appId:'generated.app',appName:'Generated app',privacy:{excluded:false,redacted:false,mode:'none',collection:'activity'}});
 const first=await runQuery(node.app,headers,{question:'Generated aggregate question',deviceId:'generated-selected'});
 if(fixtureFailure)throw fixtureFailure;
 if(transition==='delete-during-query'){assert.equal(first.admitted.statusCode,202,first.admitted.body);assert.equal(first.run?.status,'failed',JSON.stringify(first.run));assert.ok((await new Conversations(node.store).list()).items.every(item=>item.status==='failed'));return;}
 assert.equal(first.run?.status,'completed',JSON.stringify(first.run));assert.equal(first.result!.evidenceDependencies!.complete,true);if(transition==='delete-before-followup')await node.store.delete(id);
 const second=await runQuery(node.app,headers,{question:'Generated aggregate follow-up',conversationId:first.result!.conversationId,deviceId:'generated-selected'});if(fixtureFailure)throw fixtureFailure;assert.equal(second.run?.status,'completed',JSON.stringify(second.run));assert.equal(second.result!.evidenceDependencies!.complete,true);assert.equal(calls,2);
});
