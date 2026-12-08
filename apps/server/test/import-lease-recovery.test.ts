import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {SourceStore} from '../src/sources.js';

for(const interruptAfter of [1,3])test(`an authorized import resumes an interrupted commit after original ${interruptAfter} without another confirmation`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-import-lease-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-import-lease-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let release!:()=>void,entered!:()=>void,parses=0,interrupted=false,importId='';const gate=new Promise<void>(resolve=>release=resolve),preparing=new Promise<void>(resolve=>entered=resolve),written:string[]=[];
 const dependencies={backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('No model is authorized by this fixture');}},prepareImport:async (input:{workspace:string;inputPaths:string[]})=>{
  parses++;entered();await gate;writeFileSync(join(input.workspace,'records.jsonl'),Array.from({length:3},(_,index)=>JSON.stringify({item:{externalId:'generated-'+(index+1),revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated lease recovery evidence '+(index+1)},evidencePaths:input.inputPaths})).join('\n')+'\n');return {summary:'Three generated originals'};
 }};
 let node=await buildApp(config,dependencies);await node.app.ready();
 t.after(async()=>{release();await node.app.close();rmSync(directory,{recursive:true,force:true});});
 let interruptedCommit!:Promise<void>;
 const upsert=SourceStore.prototype.upsert;
 t.mock.method(SourceStore.prototype,'upsert',async function(this:SourceStore,...args:Parameters<SourceStore['upsert']>){
  const result=await upsert.apply(this,args);written.push(args[1].externalId);
  if(!interrupted&&args[1].externalId==='generated-'+interruptAfter){
   const step=node.store.db.prepare("SELECT id FROM execution_steps WHERE kind='imports.commit' AND json_extract(input,'$.jobId')=? AND state='running'").get(importId);assert.ok(step);interrupted=true;
   // Simulate an in-flight process shutdown mid-commit; startup recovery marks
   // the interrupted commit resumable from its saved checkpoint without re-confirming.
   interruptedCommit=node.app.close();
  }
  return result;
 });
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const created=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{files:[{name:'generated.custom',dataBase64:Buffer.from('Generated archived bytes').toString('base64')}]}});assert.equal(created.statusCode,202,created.body);importId=created.json().id;await preparing;
 const early=await node.app.inject({method:'POST',url:`/api/imports/${importId}/confirm`,headers});assert.equal(early.statusCode,409,'an unreviewed import still requires a preview');
 const parseTask=node.importServices.importTasks.get(importId);release();await parseTask;assert.equal(node.imports.get(importId).status,'awaiting_confirmation');assert.equal(node.store.list().items.length,0);
 const identity=node.imports.confirmationIdentity(importId),confirmed=await node.app.inject({method:'POST',url:`/api/imports/${importId}/confirm`,headers});assert.equal(confirmed.statusCode,202,confirmed.body);await node.importServices.importTasks.get(importId);await interruptedCommit;assert.equal(interrupted,true);
 node=await buildApp(config,dependencies);await node.app.ready();
 assert.equal(node.imports.get(importId).status,'failed');assert.equal(node.imports.confirmationIdentity(importId),identity);
 const retried=await node.app.inject({method:'POST',url:`/api/imports/${importId}/retry`,headers});assert.equal(retried.statusCode,202,retried.body);await node.importServices.importTasks.get(importId);await node.executor.drain([identity]);
 const completed=node.imports.get(importId),step=node.executor.get(identity)!;
 assert.equal(completed.status,'completed',JSON.stringify({status:completed.status,error:completed.error,progress:completed.progress,step,failure:node.executor.failure(identity)}));
 assert.equal(step.state,'succeeded');assert.equal(node.imports.confirmationIdentity(importId),identity);assert.deepEqual(completed.progress,{total:3,processed:3,imported:3,duplicates:0});assert.deepEqual(written,['generated-1','generated-2','generated-3']);assert.equal(parses,1);
 const originals=node.sources.listItems({sourceId:completed.sourceId}).items;assert.equal(originals.length,3);for(const item of originals)assert.equal(node.sources.history(completed.sourceId,item.externalId).length,1);
 const saved=JSON.stringify({completed,step});const again=await node.app.inject({method:'POST',url:`/api/imports/${importId}/confirm`,headers});assert.equal(again.statusCode,202);await node.executor.tick();assert.equal(JSON.stringify({completed:node.imports.get(importId),step:node.executor.get(identity)}),saved,'a completed import is only observed, not replayed');assert.deepEqual(written,['generated-1','generated-2','generated-3']);assert.equal(parses,1);
});
