import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {buildApp} from '../src/app.js';
import {materialId} from '../src/materials.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {runQuery} from './helpers/query-run.js';

for(const mutation of ['lease-renewal','delete-during-validation','delete-during-provider'] as const)test(`a large existing conversation completes actual HTTP continuation with ${mutation} and exact private dependencies`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-large-query-lineage-')),token='generated-large-query-owner',headers={authorization:'Bearer '+token};
 let node!:Awaited<ReturnType<typeof buildApp>>,providerStarts=0,victim='',deleted=false;
 const endpoint=createServer(async(req,res)=>{
  let raw='';for await(const bytes of req)raw+=bytes;const body=JSON.parse(raw);providerStarts++;
  assert.ok(!JSON.stringify(body).includes('evidenceDependencies'),'private dependencies never become model evidence');
  if(mutation==='lease-renewal')await delay(31_000);
  if(mutation==='delete-during-provider'){deleted=true;await node.store.delete(victim);}
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const send=(value:unknown)=>res.write('data: '+JSON.stringify(value)+'\n\n');
  send({id:'generated-large-'+providerStarts,choices:[{index:0,delta:{role:'assistant',content:JSON.stringify({answer:'Generated supported continuation.',citationIds:[]})},finish_reason:null}]});
  send({id:'generated-large-'+providerStarts,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}});res.end('data: [DONE]\n\n');
 });await new Promise<void>(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-provider',provider:'custom',protocol:'openai-completions',baseUrl:`http://127.0.0.1:${(endpoint.address() as {port:number}).port}/v1`,apiKey:'generated-fixture-only',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 node=await buildApp(config,{backgroundWorker:false});await node.app.ready();
 // Keep automatic Assistant reviews of the generated originals off this endpoint.
 await node.modelAuthorization.command({action:'off',revision:(await node.modelAuthorization.view()).revision,operationId:randomUUID()});
 t.after(async()=>{await node.app.close();endpoint.closeAllConnections();await new Promise<void>(resolve=>endpoint.close(()=>resolve()));rmSync(directory,{recursive:true,force:true});});
 const dependencies:string[]=[];
 for(let index=0;index<3;index++){
  const sourceId='generated-large-'+index,id=randomUUID(),texts=Array.from({length:2730},(_,line)=>`Generated ${index} paragraph ${line}.`);if(index===0)victim=id;
  await node.sources.register({id:sourceId,name:'Generated large source',kind:'custom',deviceId:'generated',platform:'import'});
  await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:texts.join('\n')});
  const material=await node.materials.publish({id:materialId(sourceId,'generated-paragraphs'),kind:'mote.note',schemaVersion:1,title:'Generated long original',origin:{sourceId,externalId:'generated-paragraphs',deviceId:'generated'},members:[{id,kind:'capture',ref:'capture:'+id}],blocks:texts.map((text,line)=>({id:'line-'+line,kind:'text' as const,format:'plain',text,memberIds:[id]})),coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  dependencies.push(id,...await node.materials.evidenceIds(material.ref));
 }
 assert.equal(dependencies.length,8193);
 const saved=await node.conversations.append(undefined,{question:'Generated previous overview'},{answer:'Generated previous overview.',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:dependencies}});
 const reader=node.featureServices.evidenceReader,validate=reader.contextDependenciesAllowed.bind(reader);const checkedBefore=new Set<string>(),checkedAfter=new Set<string>();
 let yieldedBeforeDispatch=false;
 reader.contextDependenciesAllowed=async (ids,...args)=>{const allowed=await validate(ids,...args);
  if(allowed){
   const checked=providerStarts===0?checkedBefore:checkedAfter;
   for(const id of ids)checked.add(id);
   if(!providerStarts&&ids.includes(victim))setImmediate(()=>{if(!providerStarts)yieldedBeforeDispatch=true;});
  }
  if(mutation==='delete-during-validation'&&ids.includes(victim)&&!deleted){deleted=true;setImmediate(async ()=>await node.store.delete(victim));}
  return allowed;
 };
 const started=performance.now(),settled=await runQuery(node.app,headers,{question:'Generated follow-up',conversationId:saved.conversationId},{timeoutMs:60_000});
 assert.equal(settled.admitted.statusCode,202,settled.admitted.body);
 if(mutation!=='lease-renewal'){assert.equal(settled.run?.status,'failed',JSON.stringify(settled.run));assert.equal(deleted,true);assert.equal(providerStarts,mutation==='delete-during-validation'?0:1);return;}
 assert.equal(settled.run?.status,'completed',JSON.stringify(settled.run));assert.equal(providerStarts,1,'lease renewal never repeats a submitted provider call');
 assert.ok(performance.now()-started>=31_000);assert.ok(yieldedBeforeDispatch,'validation yields before network dispatch');
 assert.ok(dependencies.every(id=>checkedBefore.has(id)&&checkedAfter.has(id)),'all private dependencies are validated before dispatch and again before publication');
 assert.equal(settled.result!.evidenceDependencies!.complete,true);assert.deepEqual(new Set(settled.result!.evidenceDependencies!.ids),new Set(dependencies));
 const runs=(await node.queryRuns.list()).filter(run=>run.conversationId===saved.conversationId);
 assert.equal(runs.length,1);
 assert.equal(runs[0].execution?.status,'succeeded');assert.equal(runs[0].execution?.attempts,1);
});
