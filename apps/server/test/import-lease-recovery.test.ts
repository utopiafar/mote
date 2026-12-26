import test from 'node:test';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {SourceStore} from '../src/sources.js';

for(const boundary of ['before','after'])for(const interruptAfter of [1,3])test(`an authorized import resumes shutdown ${boundary} commit of original ${interruptAfter} without another confirmation`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-import-lease-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-import-lease-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let release!:()=>void,entered!:()=>void,parses=0,interrupted=false,importId='';const gate=new Promise<void>(resolve=>release=resolve),preparing=new Promise<void>(resolve=>entered=resolve),written:string[]=[];
 const dependencies={backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('No model is authorized by this fixture');}},prepareImport:async (input:{workspace:string;inputPaths:string[]})=>{
  parses++;entered();await gate;writeFileSync(join(input.workspace,'records.jsonl'),Array.from({length:3},(_,index)=>JSON.stringify({item:{externalId:'generated-'+(index+1),revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated lease recovery evidence '+(index+1)},evidencePaths:input.inputPaths})).join('\n')+'\n');return {summary:'Three generated originals'};
 }};
 let node=await buildApp(config,dependencies);await node.app.ready();
 t.after(async()=>{release();await node.app.close();rmSync(directory,{recursive:true,force:true});});
 // Request shutdown outside the lease transaction. Closing from inside
 // upsert would give the disposal hooks its PostgreSQL async context.
 let interrupt!:()=>void;
 const interruptedCommit=new Promise<void>(resolve=>{interrupt=resolve;}).then(()=>node.app.close());
 const attempts:string[]=[],expected=['generated-1','generated-2','generated-3'];
 const checkpoint=interruptAfter-(boundary==='before'?1:0);
 let lease:AbortSignal|undefined;
 const confirm=node.imports['confirmNow'].bind(node.imports);
 node.imports['confirmNow']=async (id,grant,signal)=>{
  lease=signal;
  return confirm(id,grant,signal);
 };
 const shutdown=async()=>{
  assert.ok(lease);assert.equal(lease.aborted,false);
  const stopped=once(lease,'abort');
  interrupted=true;interrupt();
  await stopped;
 };
 const upsert=SourceStore.prototype.upsert;
 t.mock.method(SourceStore.prototype,'upsert',async function(this:SourceStore,...args:Parameters<SourceStore['upsert']>){
  const result=await upsert.apply(this,args),id=args[1].externalId;
  attempts.push(id);
  const target=!interrupted&&id==='generated-'+interruptAfter;
  if(target){
   assert.ok(node.store.db.inTransaction);
   assert.ok(await node.store.db.get("SELECT id FROM jobs WHERE kind='imports.commit' AND (input#>>'{jobId}')=$1 AND state='running'",[importId]));
  }
  // SourceStore returned from the nested savepoint. Only the outer grant
  // commits the original, archive link and checkpoint together.
  node.store.db.afterCommit(async()=>{
   written.push(id);
   if(target&&boundary==='after')await shutdown();
  });
  if(target&&boundary==='before')await shutdown();
  return result;
 });
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const created=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{files:[{name:'generated.custom',dataBase64:Buffer.from('Generated archived bytes').toString('base64')}]}});assert.equal(created.statusCode,202,created.body);importId=created.json().id;await preparing;
 const early=await node.app.inject({method:'POST',url:`/api/imports/${importId}/confirm`,headers});assert.equal(early.statusCode,409,'an unreviewed import still requires a preview');
 const parseTask=node.importServices.importTasks.get(importId);release();await parseTask;assert.equal((await node.imports.get(importId)).status,'awaiting_confirmation');assert.equal((await node.store.list()).items.length,0);
 const identity=await node.imports.confirmationIdentity(importId),confirmed=await node.app.inject({method:'POST',url:`/api/imports/${importId}/confirm`,headers});assert.equal(confirmed.statusCode,202,confirmed.body);await node.importServices.importTasks.get(importId);assert.equal(interrupted,true);await interruptedCommit;
 assert.deepEqual(attempts,expected.slice(0,interruptAfter));
 assert.deepEqual(written,expected.slice(0,checkpoint));
 node=await buildApp(config,dependencies);await node.app.ready();
 const recovered=await node.imports.get(importId);
 assert.equal(recovered.status,'failed');
 assert.equal(await node.imports.confirmationIdentity(importId),identity);
 const checkOwnership=async(job:typeof recovered,n:number)=>{
  assert.deepEqual(job.progress,{total:3,processed:n,imported:n,duplicates:0});
  assert.equal(job.files.length,1);
  const fileId=job.files[0]!.id;
  assert.equal((await node.archivedFiles.read(fileId)).toString(),'Generated archived bytes');
  assert.deepEqual((await node.store.db.all("SELECT id FROM items WHERE kind='archived_file'")).map(row=>row.id),[fileId]);
  assert.equal(job.captureIds.length,n);
  assert.equal((await node.store.list()).items.length,n);
  assert.deepEqual((await node.sources.listItems({sourceId:job.sourceId})).items.map(item=>item.externalId).sort(),expected.slice(0,n));
  assert.equal((await node.store.db.get("SELECT count(*) n FROM file_control_state WHERE kind='capture_file'"))!.n,n);
  for(const id of job.captureIds)assert.deepEqual((await node.archivedFiles.listForCapture(id)).map(file=>file.id),[fileId]);
 };
 await checkOwnership(recovered,checkpoint);
 const retried=await node.app.inject({method:'POST',url:`/api/imports/${importId}/retry`,headers});assert.equal(retried.statusCode,202,retried.body);await node.importServices.importTasks.get(importId);await node.executor.drain([identity]);
 const completed=await node.imports.get(importId),step=(await node.executor.get(identity))!;
 assert.equal(completed.status,'completed',JSON.stringify({status:completed.status,error:completed.error,progress:completed.progress,step,failure:await node.executor.failure(identity)}));
 assert.equal(step.state,'succeeded');assert.equal(await node.imports.confirmationIdentity(importId),identity);assert.deepEqual(completed.progress,{total:3,processed:3,imported:3,duplicates:0});assert.deepEqual(written,['generated-1','generated-2','generated-3']);assert.equal(parses,1);
 await checkOwnership(completed,3);
 const exactAttempts=[...expected.slice(0,interruptAfter),...expected.slice(checkpoint)];
 assert.deepEqual(attempts,exactAttempts);
 const originals=(await node.sources.listItems({sourceId:completed.sourceId})).items;assert.equal(originals.length,3);for(const item of originals)assert.equal((await node.sources.history(completed.sourceId,item.externalId)).length,1);
 const saved=JSON.stringify({completed,step});const again=await node.app.inject({method:'POST',url:`/api/imports/${importId}/confirm`,headers});assert.equal(again.statusCode,202);await node.executor.tick();assert.equal(JSON.stringify({completed:await node.imports.get(importId),step:await node.executor.get(identity)}),saved,'a completed import is only observed, not replayed');assert.deepEqual(written,['generated-1','generated-2','generated-3']);assert.equal(parses,1);
 assert.deepEqual(attempts,exactAttempts);
});
