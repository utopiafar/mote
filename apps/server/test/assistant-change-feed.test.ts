import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import type {QueryInput} from '@mote/agent';
import type {QueryResult,SourceDocument} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {AssistantChangeFeed} from '../src/assistant-change-feed.js';
import {BatchProcessing} from '../src/batch-processing.js';
import {TaskRecords} from '../src/task-records.js';
import {materialId,MaterialStore} from '../src/materials.js';
import {sha256,EvidenceStore as Store,StoreError} from '../src/evidence-store.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {competingSqliteWrite} from './fixtures/sqlite-writer.js';

async function fixture(t:TestContext,fault?:(store:Store)=>void){
 const directory=mkdtempSync(join(tmpdir(),'mote-assistant-changes-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-change-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 let fixtureStore:Store|undefined;
 const build=()=>{fixtureStore=fault?new Store(directory):undefined;if(fixtureStore)fault?.(fixtureStore);return buildApp(config,{store:fixtureStore,backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('Unexpected model request');},close:async()=>{}}});};
 let node=await build(),now=1000;
 const open=()=>new AssistantChangeFeed(node.store,node.materials,node.modelAuthorization,ids=>{
  if(!node.featureServices.evidenceReader.contextDependenciesAllowed(ids))throw new StoreError('Evidence unavailable',409);
 },()=>now,10,30);
 let feed=open();await node.app.ready();
 const headers={authorization:'Bearer '+config.privateCredential!.token,'x-mote-ingress-version':'2'};
 const createSource=async(id='generated-source')=>{const result=await node.app.inject({method:'POST',url:'/api/sources',headers,payload:{id,name:'Generated source',kind:'custom',deviceId:'generated-device',platform:'import',retention:'archive'}});assert.equal(result.statusCode,200,result.body);};
 const upsert=async(externalId:string,revision:string,deleted=false,document?:SourceDocument)=>{const result=await node.app.inject({method:'PUT',url:'/api/sources/generated-source/items',headers,payload:{externalId,revision,observedAt:`2026-10-0${revision}T00:00:00Z`,kind:'message',layer:'original',text:deleted?'':`Generated version ${revision}`,deleted,...(document?{document}:{})}});assert.equal(result.statusCode,200,result.body);return result.json().id as string;};
 const command=(action:'on'|'off'|'stop')=>node.modelAuthorization.command({action,revision:node.modelAuthorization.view().revision,operationId:randomUUID()});
 t.after(async()=>{await node.app.close();fixtureStore?.close();rmSync(directory,{recursive:true,force:true});});
 return {get node(){return node;},get feed(){return feed;},headers,createSource,upsert,command,advance(ms:number){now+=ms;},async restart(){await node.app.close();fixtureStore?.close();node=await build();feed=open();await node.app.ready();}};
}

test('an idle assistant change poll leaves the SQLite writer available',async t=>{
 const f=await fixture(t),db=f.node.store.db;
 const cursor=f.feed.coverage().cursor;
 const writer=new DatabaseSync(join(f.node.store.directory,'mote.sqlite'));
 try{
  writer.exec('BEGIN IMMEDIATE');
  db.exec('PRAGMA busy_timeout=0');
  assert.equal(f.feed.tick(),0);
  assert.equal(f.feed.coverage().cursor,cursor);
 }finally{writer.close();db.exec('PRAGMA busy_timeout=5000');}

 await f.createSource();
 f.command('on');
 const id=await f.upsert('after-idle','1');
 f.feed.tick();f.advance(11);
 assert.ok(f.feed.ready().some(item=>item.input.captureId===id));
});

test('a competing process cannot invalidate the encrypted change input snapshot before its task and cursor commit',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');const id=await f.upsert('competing','1');
 let contender:'committed'|'busy'|undefined;
 const feed=new AssistantChangeFeed(f.node.store,f.node.materials,f.node.modelAuthorization,ids=>{
  if(!f.node.featureServices.evidenceReader.contextDependenciesAllowed(ids))throw new StoreError('Evidence unavailable',409);
  contender??=competingSqliteWrite(f.node.store.directory,'during-change');
 },()=>1000,0,0);
 const before=Number(feed.coverage().cursor);
 const writer=new DatabaseSync(join(f.node.store.directory,'mote.sqlite'));
 try{
  writer.exec('BEGIN IMMEDIATE');f.node.store.db.exec('PRAGMA busy_timeout=0');
  assert.throws(()=>feed.tick(),{errcode:5});
  assert.equal(f.node.store.db.isTransaction,false);assert.equal(Number(feed.coverage().cursor),before);
  assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='assistant.change'").get()!.n,0);
  writer.exec('COMMIT');
 }finally{writer.close();f.node.store.db.exec('PRAGMA busy_timeout=5000');}
 contender=undefined;
 feed.tick();
 assert.equal(contender,'busy');assert.equal(f.node.store.db.isTransaction,false);
 assert.ok(Number(feed.coverage().cursor)>before);
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='assistant.change'").get()!.n,1);
 const ready=feed.ready();assert.equal(ready.length,1);assert.equal(ready[0].input.captureId,id);
 assert.equal(competingSqliteWrite(f.node.store.directory,'after-change'),'committed');
 const cursor=feed.coverage().cursor,task=ready[0].task;
 await f.restart();f.feed.tick();f.advance(11);
 assert.ok(Number(f.feed.coverage().cursor)>=Number(cursor));
 assert.equal(f.feed.ready()[0].task.id,task.id);
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='assistant.change'").get()!.n,1);
});

test('actual SQLite FULL preserves pending input through restart and resumes after recovery',async t=>{
 let pageLimit:number|undefined;const f=await fixture(t,store=>{if(pageLimit!==undefined)store.db.exec('PRAGMA max_page_count='+pageLimit);});
 await f.createSource();f.command('on');const id=await f.upsert('quota','1',false,{originalMetadata:{generated:'x'.repeat(16000)}});
 const cursor=Number(f.feed.coverage().cursor),bytes=f.node.store.logicalBytes();f.node.store.db.exec('VACUUM');pageLimit=Number(f.node.store.db.prepare('PRAGMA page_count').get()!.page_count);f.node.store.db.exec('PRAGMA max_page_count='+pageLimit);
 assert.equal(f.feed.tick(),0);assert.equal(Number(f.feed.coverage().cursor),cursor);
 assert.equal(f.node.store.logicalBytes(),bytes,'a failed task and cursor update leave no charged bytes');
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='assistant.change'").get()!.n,0);
 pageLimit=undefined;f.node.store.db.exec('PRAGMA max_page_count=1073741823');await f.restart();
 assert.ok(Number(f.feed.coverage().cursor)>=cursor,'recovery never moves the source cursor backwards');
 assert.equal(f.node.store.evidence([id])[0]!.ocrText,'Generated version 1');
 f.feed.tick();const first=Number(f.node.store.db.prepare("SELECT min(CAST(json_extract(metadata_json,'$.first_at') AS INTEGER)) n FROM pipeline_work_queue WHERE kind='assistant_change_work'").get()!.n);f.advance(first+11-1000);
 assert.equal(f.feed.ready().length,1);assert.equal(f.feed.ready()[0]!.input.captureId,id);
 f.feed.tick();assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='assistant.change'").get()!.n,1);
});

test('source intake survives lost wakeups and atomic task/cursor rollback and restart',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');const id=await f.upsert('one','1');
 const before=Number(f.feed.coverage().cursor);
 f.node.store.db.exec("CREATE TEMP TRIGGER generated_enqueue_failure BEFORE INSERT ON task_records WHEN new.kind='assistant.change' BEGIN SELECT RAISE(ABORT,'generated failure'); END");
 assert.throws(()=>f.feed.tick(),/generated failure/);
 assert.equal(Number(f.feed.coverage().cursor),before);
 assert.equal(f.node.store.db.prepare("SELECT count(*) AS n FROM task_records WHERE kind='assistant.change'").get()!.n,0);
 f.node.store.db.exec('DROP TRIGGER generated_enqueue_failure');
 f.feed.tick();f.advance(11);let ready=f.feed.ready();assert.equal(ready.length,1);assert.equal(ready[0].input.captureId,id);
 const taskId=ready[0].task.id;await f.restart();f.advance(1);f.feed.tick();ready=f.feed.ready();
 assert.equal(ready.length,1);assert.equal(ready[0].task.id,taskId);
 assert.equal(f.node.store.db.prepare("SELECT count(*) AS n FROM task_records WHERE kind='assistant.change'").get()!.n,1);
 assert.equal(f.feed.coverage().initial_captures,0);
});

test('consecutive source versions settle to the last input, with a bounded maximum wait and deletion priority',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 const ids:string[]=[];
 for(let n=1;n<=3;n++){ids.push(await f.upsert('document',String(n)));f.feed.tick();if(n<3)f.advance(8);}
 assert.equal(f.feed.ready().length,0);f.advance(10);let ready=f.feed.ready();assert.equal(ready.length,1);assert.equal(ready[0].input.captureId,ids[2]);
 assert.equal(f.node.store.db.prepare("SELECT count(*) AS n FROM task_records WHERE kind='assistant.change' AND state='waiting'").get()!.n,1);
 await f.upsert('deleted','1');f.feed.tick();await f.upsert('deleted','2',true);f.feed.tick();f.advance(50);
 assert.equal(f.feed.ready().filter(value=>value.input.captureId!==ids[2]).length,0);
 const tasks=new TaskRecords(f.node.store),old=ready[0].task;f.node.store.delete(ids[2]);assert.equal(tasks.get(old.id).state,'stale');
 assert.equal(f.feed.ready().length,0);
});

test('real K4 queue admits only the latest frozen root and failures do not block another source item',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');const seen:string[]=[];
 await f.node.batchProcessing.close();
 const answer=(input:QueryInput):QueryResult=>({answer:'Generated result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.contextEvidenceDependencies?.ids??[])]}});
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{const id=input.evidenceIds![0];seen.push(id);if(input.question==='fail')throw Error('Generated failure');return answer(input);},ids=>{if(ids.some(id=>!f.node.store.isCurrentEvidence(id)))throw new StoreError('Stale',409);},ids=>f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined);
 t.after(()=>batch.close());
 const first=await f.upsert('failing','1');f.feed.tick();const second=await f.upsert('following','1');f.feed.tick();f.advance(11);
 const jobs=f.feed.ready();assert.equal(jobs.length,2);
 const submitted=jobs.map(({task,input})=>({captureId:input.captureId,job:f.feed.submit(task.id,{operationId:'generated-'+input.captureId,requestId:'generated-'+input.captureId,items:[{question:input.captureId===first?'fail':'follow',evidenceIds:[input.captureId!]}]},batch)}));
 await f.node.executor.drain(submitted.flatMap(({job})=>batch.progress(job.id).items.map(step=>step.id)));
 assert.deepEqual(new Set(seen),new Set([first,second]));
 assert.equal(batch.progress(submitted.find(entry=>entry.captureId===second)!.job.id).items[0].state,'succeeded');
 assert.equal(f.feed.ready().length,0);
});

test('continuous saves advance at the maximum wait even while the quiet interval keeps moving',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');let last='';
 for(let n=1;n<=3;n++){last=await f.upsert('frequent',String(n));f.feed.tick();f.advance(9);}
 assert.equal(f.feed.ready().length,0);f.advance(3);
 const ready=f.feed.ready();assert.equal(ready.length,1);assert.equal(ready[0].input.captureId,last);
});

test('enqueue and receipt claim roll back together, then survive restart without a second batch',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');const id=await f.upsert('atomic','1');f.feed.tick();f.advance(11);
 const ready=f.feed.ready()[0],request={operationId:'generated-atomic',requestId:'generated-atomic',items:[{question:'Inspect generated original',evidenceIds:[id]}]};
 f.node.store.db.exec("CREATE TEMP TRIGGER generated_batch_failure BEFORE UPDATE OF revision ON pipeline_work_queue WHEN old.kind='assistant_change_work' BEGIN SELECT RAISE(ABORT,'generated batch failure'); END");
 assert.throws(()=>f.feed.submit(ready.task.id,request,f.node.batchProcessing),/generated batch failure/);
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='batch'").get()!.n,0);
 assert.equal(f.feed.ready()[0].task.id,ready.task.id);
 f.node.store.db.exec('DROP TRIGGER generated_batch_failure');
 const batch=f.feed.submit(ready.task.id,request,f.node.batchProcessing);
 assert.equal(f.feed.submit(ready.task.id,request,f.node.batchProcessing).id,batch.id);
 assert.throws(()=>f.feed.submit(ready.task.id,{...request,items:[{...request.items[0],question:'Different input'}]},f.node.batchProcessing),{statusCode:409});
 await f.restart();f.feed.tick();
 assert.equal(f.feed.ready().length,0);
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='batch'").get()!.n,1);
 assert.equal(f.node.store.db.prepare("SELECT NULLIF(revision,'') AS started_batch FROM pipeline_work_queue WHERE kind='assistant_change_work'").get()!.started_batch,batch.id);
});

test('coalesced ready originals claim one batch atomically and replay both work pointers without another receipt',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 const first=await f.upsert('group-one','1'),second=await f.upsert('group-two','1');f.feed.tick();f.advance(11);
 const ready=f.feed.ready();assert.equal(ready.length,2);
 const request={operationId:'generated-group',requestId:'generated-group',items:[{question:'Review the two generated originals together',evidenceIds:[first,second]}]};
 const context={evidenceIds:[],taskIds:[ready[1].task.id]};
 f.node.store.db.exec(`CREATE TEMP TRIGGER generated_group_failure BEFORE UPDATE OF revision ON pipeline_work_queue
  WHEN old.kind='assistant_change_work' AND json_extract(old.metadata_json,'$.capture_id')='${second}' BEGIN SELECT RAISE(ABORT,'generated group failure'); END`);
 assert.throws(()=>f.feed.submit(ready[0].task.id,request,f.node.batchProcessing,context),/generated group failure/);
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='batch'").get()!.n,0);
 assert.equal(f.feed.ready().length,2);
 f.node.store.db.exec('DROP TRIGGER generated_group_failure');
 const batch=f.feed.submit(ready[0].task.id,request,f.node.batchProcessing,context);
 assert.equal(f.feed.submit(ready[0].task.id,request,f.node.batchProcessing,context).id,batch.id);
 assert.equal(f.feed.submit(ready[1].task.id,request,f.node.batchProcessing,{evidenceIds:[],taskIds:[ready[0].task.id]}).id,batch.id);
 assert.deepEqual(f.node.store.db.prepare("SELECT NULLIF(revision,'') AS started_batch FROM pipeline_work_queue WHERE kind='assistant_change_work' ORDER BY json_extract(metadata_json,'$.capture_id')").all().map(row=>row.started_batch),[batch.id,batch.id]);
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='batch'").get()!.n,1);
 await f.restart();f.feed.tick();assert.equal(f.feed.ready().length,0);
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='batch'").get()!.n,1);
});

test('submitting one prepared group revalidates only its selected original tasks',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 for(let n=0;n<6;n++)await f.upsert('selected-submit-'+n,'1');f.feed.tick();f.advance(11);
 const ready=f.feed.ready();assert.equal(ready.length,6);const selected=ready.slice(0,2),ids=new Set(ready.map(item=>item.task.id));
 const read:string[]=[],input=TaskRecords.prototype.input;
 const spy=t.mock.method(TaskRecords.prototype,'input',function(this:TaskRecords,...args:Parameters<typeof input>){if(ids.has(args[0]))read.push(args[0]);return input.apply(this,args);});
 const batch=f.feed.submit(selected[0].task.id,{operationId:'generated-selected-group',requestId:'generated-selected-group',items:[{question:'Review the selected generated originals',evidenceIds:selected.flatMap(item=>item.input.evidenceIds)}]},f.node.batchProcessing,{evidenceIds:[],taskIds:[selected[1].task.id]});
 spy.mock.restore();
 assert.deepEqual(new Set(read),new Set(selected.map(item=>item.task.id)),'unrelated frozen inputs must not be reopened under the submit writer lock');
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision=?").get(batch.id)!.n,2);
 assert.equal(f.feed.ready().length,4);
});

test('background selection crosses metadata pages in retry order while leaving the writer available',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 for(let n=0;n<37;n++)await f.upsert('paged-selection-'+n,'1');f.feed.tick();f.advance(11);
 const initial=f.feed.ready();f.feed.defer(initial[0].task.id);f.feed.defer(initial[1].task.id);
 const ordered=f.feed.ready(),allowed=new Set(ordered.slice(-5).map(item=>item.input.captureId));let yielded=false;
 const turn=new Promise<void>((resolve,reject)=>setImmediate(()=>{try{
  assert.equal(f.node.store.db.isTransaction,false);
  assert.equal(competingSqliteWrite(f.node.store.directory,'during-ready-selection'),'committed');yielded=true;resolve();
 }catch(error){reject(error);}}));
 const selected=await f.feed.selectReady(5,input=>allowed.has(input.captureId));await turn;
 assert.equal(yielded,true);assert.deepEqual(selected.map(item=>item.task.id),ordered.slice(-5).map(item=>item.task.id));
 assert.equal(f.feed.ready().length,37,'selection consumes no receipt or work pointer');
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision!=''").get()!.n,0);
});

test('withdrawal during background selection rejects submission without consuming its original',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 const id=await f.upsert('withdraw-during-selection','1');f.feed.tick();f.advance(11);
 // Discovery may now yield before the first candidate. Withdraw the
 // original after selection, while selectReady yields before submission.
 let turn:Promise<void>|undefined;
 const selected=await f.feed.selectReady(1,()=>{
  turn=new Promise<void>(resolve=>setImmediate(()=>{f.node.store.delete(id);resolve();}));
  return true;
 });
 await turn;assert.equal(selected.length,1);
 assert.throws(()=>f.feed.submit(selected[0].task.id,{operationId:'generated-withdrawn-selection',requestId:'generated-withdrawn-selection',items:[{question:'Read withdrawn generated original',evidenceIds:[id]}]},f.node.batchProcessing),{statusCode:409});
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='batch'").get()!.n,0);
});

test('a real uploaded file waits for extraction and resumes the original receipt after a lost wakeup',async t=>{
 const f=await fixture(t);f.command('on');
 f.node.sources.register({id:'generated-files',name:'Generated files',kind:'local-files',deviceId:'generated-device',platform:'import',retention:'archive'});
 const bytes=Buffer.from('Generated file body: the final section is present.'),item={externalId:'generated.txt',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated file',kind:'file' as const,layer:'original' as const,text:'',mimeType:'text/plain',deleted:false};
 const upload=f.node.files.begin({sourceId:'generated-files',item,sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});
 f.node.files.part(upload.uploadId,0,bytes,()=>{});const received=await f.node.files.commit(upload.uploadId,()=>{});
 f.feed.tick();f.advance(20);assert.equal(f.feed.ready().length,0);
 await f.node.materialOrganizer.tick(100);f.feed.tick();
 const pending=f.node.store.db.prepare("SELECT item_id AS task_id FROM pipeline_work_queue WHERE kind='assistant_change_work' AND json_extract(metadata_json,'$.capture_id')=?").get(received.id)!;
 const pendingTask=new TaskRecords(f.node.store).get(String(pending.task_id));
 assert.equal(new TaskRecords(f.node.store).input<{readiness:string}>(pendingTask.id,pendingTask.revision,()=>{}).readiness,'pending');
 const settings={...f.node.processing.view().settings,enabled:true,summarize:false};
 await f.node.processing.save({revision:f.node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,f.node.processing.runtime.registry)});
 await f.node.processing.tick();
 await f.node.materialOrganizer.tick(100);
 // A lost callback does not matter: poll the committed feed after processing.
 f.feed.tick();const ready=f.feed.ready();assert.equal(ready.length,1,JSON.stringify({job:f.node.files.detail(received.id).job,material:f.node.materials.get(materialId('generated-files','generated.txt')),pending:f.node.store.db.prepare("SELECT * FROM pipeline_work_queue WHERE kind='assistant_change_work' AND json_extract(metadata_json,'$.capture_id')=?").get(received.id)}));
 assert.equal(ready[0].input.root,'capture:'+received.id);
 assert.equal(ready[0].input.captureId,received.id);assert.equal(ready[0].input.readiness,'ready');
 assert.equal(ready[0].input.material?.ref,f.node.materials.get(materialId('generated-files','generated.txt'))?.ref);
 assert.match(f.node.materials.read(ready[0].input.material!.ref).text,/final section is present/);
 await f.node.batchProcessing.close();let consumed='';
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{
  assert.deepEqual(input.evidenceIds,[received.id]);consumed=f.node.materials.read(ready[0].input.material!.ref).text;
  return {answer:'Generated result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[received.id]}};
 },ids=>{if(ids.some(id=>!f.node.store.isCurrentEvidence(id)))throw new StoreError('Stale',409);},ids=>f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined);
 t.after(()=>batch.close());
 const submitted=f.feed.submit(ready[0].task.id,{operationId:'generated-file-understanding',requestId:'generated-file-understanding',items:[{question:'Inspect the generated file',evidenceIds:[received.id]}]},batch);
 await f.node.executor.drain(batch.progress(submitted.id).items.map(step=>step.id));
 assert.match(consumed,/final section is present/);assert.equal(batch.progress(submitted.id).items[0].state,'succeeded');
});

test('derived publications do not mint new roots, late card updates conflict, and waiting work stays ready',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');const id=await f.upsert('feedback','1');f.feed.tick();f.advance(11);
 const task=f.feed.ready()[0].task;const cards=f.node.featureServices.assistantCards,cardId=randomUUID(),scope={kind:'selection' as const,evidenceIds:[id]};
 const publication={id:cardId,kind:'suggestion' as const,matterId:null,version:'generated-v1',state:'open' as const,title:'Generated title',body:'Generated initial result',evidence:[{id,quote:'Generated version 1'}],evidenceDependencies:{version:1 as const,complete:true as const,ids:[id]}};
 const card=cards.publish(publication,undefined,scope,()=>{});
 cards.feedback(cardId,{expectedRevision:card.revision,action:'correct',note:'Generated owner correction'},scope);
 assert.throws(()=>cards.publish({...publication,version:'late',body:'Late result'},card.revision,scope,()=>{}),{statusCode:409});
 assert.equal(f.node.store.db.prepare("SELECT CASE WHEN current=0 THEN 1 ELSE 0 END AS needs_review FROM pipeline_work_queue WHERE kind='assistant_change_work' AND item_id=?").get(task.id)!.needs_review,0);
 assert.deepEqual(f.feed.ready().map(item=>item.task.id),[task.id],'card publication and owner feedback do not wedge waiting work');
 const originals=Number(f.node.store.db.prepare("SELECT count(*) n FROM assistant_change_log WHERE kind='original'").get()!.n);
 f.node.store.archive.save(randomUUID(),'generated-summary','generated-v1',{kind:'summary',text:'Generated derived summary',metadata:{}},[{id,fingerprint:f.node.store.archive.fingerprint(id)!}],'generated.processor','1','generated-config');
 f.feed.tick();
 assert.equal(Number(f.node.store.db.prepare("SELECT count(*) n FROM assistant_change_log WHERE kind='original'").get()!.n),originals);
 await f.node.materialOrganizer.tick(100);f.feed.tick();f.feed.tick();
 assert.equal(Number(f.node.store.db.prepare("SELECT count(*) n FROM assistant_change_log WHERE kind='original'").get()!.n),originals);
});

test('archive checkpoint intake reaches K4 through the current Material evidence reader',async t=>{
 const f=await fixture(t);f.command('on');
 f.node.sources.register({id:'generated-coding',kind:'coding-agent',name:'Generated coding',deviceId:'generated-device',platform:'macos'});
 const at='2026-10-01T00:00:00Z';
 await f.node.sources.upsert('generated-coding',{externalId:'generated-event',revision:'1',observedAt:at,kind:'message',layer:'original',text:'Generated coding requirement',
  document:{recordedAt:at,timeBasis:'recorded',contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-project',sessionId:'generated-session',eventId:'generated-event',role:'user',attribution:'human',part:0,parts:1}}});
 f.feed.tick();f.advance(11);const ready=f.feed.ready();assert.equal(ready.length,1);
 assert.ok(ready[0].input.root.startsWith('source:'));assert.ok(ready[0].input.material);assert.ok(ready[0].input.evidenceIds.length);
 assert.match(f.node.materials.read(ready[0].input.material!.ref).text,/Generated coding requirement/);
 await f.node.batchProcessing.close();let calls=0;
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{calls++;return {answer:'Generated result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.evidenceIds??[])]}};},ids=>{
  if(ids.some(id=>!f.node.featureServices.evidenceReader.memories.isCurrentEvidence(id)))throw new StoreError('Evidence changed',409);
 },ids=>f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined,()=>1,false,f.node.featureServices.evidenceReader.memories);
 t.after(()=>batch.close());
 const job=f.feed.submit(ready[0].task.id,{operationId:'generated-archive',requestId:'generated-archive',items:[{question:'Inspect generated archive',evidenceIds:ready[0].input.evidenceIds}]},batch);
 await f.node.executor.drain(batch.progress(job.id).items.map(step=>step.id));assert.equal(calls,1);assert.equal(batch.progress(job.id).items[0].state,'succeeded');
});

test('off withholds new work, and stop cancels admitted K4 work without re-admission',async t=>{
 const f=await fixture(t);f.command('off');await f.createSource();const id=await f.upsert('off','1');f.feed.tick();f.advance(11);
 assert.equal(f.feed.ready().length,0);f.command('on');const task=f.feed.ready()[0].task;
 const job=f.feed.submit(task.id,{operationId:'generated-stop',requestId:'generated-stop',items:[{question:'Inspect generated input',evidenceIds:[id]}]},f.node.batchProcessing);
 f.command('stop');assert.equal(f.node.batchProcessing.progress(job.id).task.state,'cancelled');
 f.command('on');f.feed.tick();assert.equal(f.feed.ready().length,0);
});

test('an unavailable original is retried independently across restart without stopping the global cursor',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');const first=await f.upsert('deferred','1'),second=await f.upsert('independent','1');let blocked=true;
 const assertCurrent=(ids:readonly string[])=>{
  if(blocked&&ids.includes(first))throw new StoreError('Generated unavailable source',409);
  if(ids.some(id=>!f.node.store.isCurrentEvidence(id)))throw new StoreError('Stale',409);
 };
 const feed=new AssistantChangeFeed(f.node.store,f.node.materials,f.node.modelAuthorization,assertCurrent,()=>1000,0,0);
 feed.tick();
 assert.equal(f.node.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_change_deferred'").get(),undefined);
 assert.deepEqual(feed.ready().map(item=>item.input.captureId),[second]);
 // Simulate a restart / fresh AssistantChangeFeed instance before the 409 clears.
 const restarted=new AssistantChangeFeed(f.node.store,f.node.materials,f.node.modelAuthorization,assertCurrent,()=>1000,0,0);
 blocked=false;restarted.tick();
 assert.deepEqual(new Set(restarted.ready().map(item=>item.input.captureId)),new Set([first,second]));
 assert.equal(f.node.store.db.prepare("SELECT value FROM runtime_state WHERE key='assistant-change-deferred'").get(),undefined);
});

test('deleting the original while K4 runs prevents a late result from publishing',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');const id=await f.upsert('late','1');f.feed.tick();f.advance(11);
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
 await f.node.batchProcessing.close();
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{entered();await gate;return {answer:'Late generated result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.evidenceIds??[])]}};},ids=>{
  if(ids.some(value=>!f.node.store.isCurrentEvidence(value)))throw new StoreError('Deleted',409);
 },ids=>f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined);
 t.after(async()=>{release();await batch.close();});
 const task=f.feed.ready()[0].task,job=f.feed.submit(task.id,{operationId:'generated-late',requestId:'generated-late',items:[{question:'Inspect generated input',evidenceIds:[id]}]},batch);
 const steps=batch.progress(job.id).items.map(step=>step.id),running=f.node.executor.drain(steps);await started;
 f.node.store.delete(id);release();await running;
 assert.equal(new TaskRecords(f.node.store).get(job.id).state,'stale');
 assert.throws(()=>batch.result(job.id),{statusCode:409});assert.equal(f.feed.ready().length,0);
});

test('a new archive checkpoint invalidates a running batch before its Material is rebuilt',async t=>{
 const f=await fixture(t);f.command('on');
 f.node.sources.register({id:'generated-coding-race',kind:'coding-agent',name:'Generated coding',deviceId:'generated-device',platform:'macos'});
 const event=(externalId:string,at:string)=>({externalId,revision:'1',observedAt:at,kind:'message' as const,layer:'original' as const,text:'Generated '+externalId,
  document:{recordedAt:at,timeBasis:'recorded' as const,contentRole:'transcript' as const,coding:{version:1 as const,provider:'codex' as const,projectKey:'generated-project',sessionId:'generated-session',eventId:externalId,role:'user' as const,attribution:'human' as const,part:0,parts:1}}});
 await f.node.sources.upsert('generated-coding-race',event('first','2026-10-01T00:00:00Z'));f.feed.tick();await f.node.sourcePipelines.tick();f.feed.tick();f.advance(11);
 const ready=f.feed.ready()[0];assert.ok(ready);
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
 await f.node.batchProcessing.close();
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{entered();await gate;return {answer:'Late archive result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.evidenceIds??[])]}};},ids=>{
  if(ids.some(id=>!f.node.featureServices.evidenceReader.memories.isCurrentEvidence(id)))throw new StoreError('Evidence changed',409);
 },ids=>f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined,()=>1,false,f.node.featureServices.evidenceReader.memories);
 t.after(async()=>{release();await batch.close();});
 const job=f.feed.submit(ready.task.id,{operationId:'generated-archive-race',requestId:'generated-archive-race',items:[{question:'Inspect generated archive',evidenceIds:ready.input.evidenceIds}]},batch);
 const running=f.node.executor.drain(batch.progress(job.id).items.map(step=>step.id));await started;
 await f.node.sources.upsert('generated-coding-race',event('second','2026-10-02T00:00:00Z'));
 assert.equal(new TaskRecords(f.node.store).get(job.id).state,'stale');release();await running;
 assert.throws(()=>batch.result(job.id),{statusCode:409});
 await f.node.sourcePipelines.tick();f.feed.tick();f.advance(11);assert.equal(f.feed.ready().length,1);
});

test('an archive append with no new model-visible Material does not create fresh analysis',async t=>{
 const f=await fixture(t);f.command('on');
 f.node.sources.register({id:'generated-coding-hidden',kind:'coding-agent',name:'Generated coding',deviceId:'generated-device',platform:'macos'});
 const at='2026-10-01T00:00:00Z',event=(id:string,role:'user'|'tool_result')=>({externalId:id,revision:'1',observedAt:at,kind:'message' as const,layer:'original' as const,text:'Generated '+id,
  document:{recordedAt:at,timeBasis:'recorded' as const,contentRole:'transcript' as const,coding:{version:1 as const,provider:'codex' as const,projectKey:'generated-project',sessionId:'generated-session',eventId:id,role,attribution:role==='user'?'human' as const:'unknown' as const,part:0,parts:1}}});
 await f.node.sources.upsert('generated-coding-hidden',event('visible','user'));f.feed.tick();await f.node.sourcePipelines.tick();f.feed.tick();f.advance(11);
 const first=f.feed.ready()[0];assert.ok(first);const priorRef=first.input.material!.ref;
 await f.node.sources.upsert('generated-coding-hidden',event('tool-only','tool_result'));await f.node.sourcePipelines.tick();f.feed.tick();f.advance(11);
 assert.equal(f.node.materials.get(priorRef.split('@')[0])!.ref,priorRef);
 assert.equal(f.feed.ready().length,0);
});

test('a source item declared derived is not an automatic assistant input',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 const response=await f.node.app.inject({method:'PUT',url:'/api/sources/generated-source/items',headers:f.headers,payload:{externalId:'derived',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'derived',text:'Generated interpretation'}});
 assert.equal(response.statusCode,200,response.body);f.feed.tick();f.advance(20);
 assert.equal(f.feed.ready().length,0);assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='assistant.change'").get()!.n,0);
});

test('forgetting an archive before organization clears its pending input and change identities',async t=>{
 const f=await fixture(t);f.command('on');f.node.sources.register({id:'generated-forget-archive',kind:'coding-agent',name:'Generated coding',deviceId:'generated-device',platform:'macos'});
 const at='2026-10-01T00:00:00Z';
 await f.node.sources.upsert('generated-forget-archive',{externalId:'generated-event',revision:'1',observedAt:at,kind:'message',layer:'original',text:'Generated private input',
  document:{recordedAt:at,timeBasis:'recorded',contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-project',sessionId:'generated-session',eventId:'generated-event',role:'user',attribution:'human',part:0,parts:1}}});
 f.feed.tick();const taskId=String(f.node.store.db.prepare("SELECT item_id AS task_id FROM pipeline_work_queue WHERE kind='assistant_change_work' AND content_text=?").get('generated-forget-archive')!.task_id);
 f.node.sourcePipelines.forget('generated-forget-archive');
 assert.equal(new TaskRecords(f.node.store).get(taskId).state,'stale');
 assert.equal(f.node.store.db.prepare('SELECT input_json FROM task_records WHERE id=?').get(taskId)!.input_json,null);
 assert.equal(f.node.store.db.prepare('SELECT count(*) n FROM assistant_change_log WHERE source_id=?').get('generated-forget-archive')!.n,0);
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM pipeline_work_queue WHERE kind='assistant_change_work' AND content_text=?").get('generated-forget-archive')!.n,0);
});

test('initial retained history records coverage silently without manufacturing receipt eligibility',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-assistant-history-')),store=new Store(directory);
 const id=randomUUID();await store.ingest({id,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2020-01-01T00:00:00Z',durationMs:0,ocrText:'Generated old note'});
 const materials=new MaterialStore(store);
 for(const state of ['complete','pending'] as const){
  const sourceId='generated-history',externalId=state;
  materials.publish({id:materialId(sourceId,externalId),kind:'mote.note',schemaVersion:1,title:'Generated historical note',origin:{sourceId,externalId},
   members:[{id,kind:'capture',ref:'capture:'+id}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated old note',memberIds:[id]}],
   coverage:{state},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 }
 const engine=new ExecutionEngine(store);
 const authority=new BackgroundModelAuthorization(store,()=>[]),feed=new AssistantChangeFeed(store,materials,authority,()=>{},()=>1000,0,0);
 t.after(async()=>{authority.close();await engine.close();store.close();rmSync(directory,{recursive:true,force:true});});
 authority.command({action:'on',revision:authority.view().revision,operationId:randomUUID()});feed.tick();
 assert.equal(feed.coverage().initial_captures,1);assert.equal(feed.coverage().initial_materials,2);
 assert.equal(feed.coverage().initial_complete,1);assert.equal(feed.coverage().initial_pending,1);assert.equal(feed.coverage().initial_partial,0);assert.equal(feed.ready().length,0);
 assert.equal(store.db.prepare("SELECT count(*) n FROM task_records WHERE kind='assistant.change'").get()!.n,0);
});

test('source exclusion withholds its original and re-inclusion makes it eligible without another receipt',async t=>{
 const f=await fixture(t);await f.createSource();await f.createSource('generated-other');f.command('on');
 const excluded=await f.upsert('excluded','1');
 const response=await f.node.app.inject({method:'PUT',url:'/api/sources/generated-other/items',headers:f.headers,payload:{externalId:'allowed',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated allowed'}});
 assert.equal(response.statusCode,200,response.body);const allowed=response.json().id as string;
 const exclude=(excludedSourceIds:string[])=>f.node.modelAuthorization.command({action:'exclude',revision:f.node.modelAuthorization.view().revision,operationId:randomUUID(),excludedSourceIds});
 exclude(['generated-source']);f.feed.tick();f.advance(11);assert.deepEqual(f.feed.ready().map(item=>item.input.captureId),[allowed]);
 const originals=Number(f.node.store.db.prepare("SELECT count(*) n FROM assistant_change_log WHERE kind='original'").get()!.n);
 exclude([]);assert.deepEqual(new Set(f.feed.ready().map(item=>item.input.captureId)),new Set([excluded,allowed]));
 assert.equal(Number(f.node.store.db.prepare("SELECT count(*) n FROM assistant_change_log WHERE kind='original'").get()!.n),originals);
});

test('a blocked unclaimed original refreshes after its Material arrives and remains recoverable across restart',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');const id=await f.upsert('blocked-preparation','1');
 f.feed.tick();f.advance(11);const ready=f.feed.ready()[0];assert.equal(ready.input.material,undefined);
 f.feed.defer(ready.task.id);assert.equal(new TaskRecords(f.node.store).get(ready.task.id).state,'blocked');
 await f.node.materialOrganizer.tick(100);f.feed.tick();
 const refreshed=f.feed.ready().find(value=>value.input.captureId===id);assert.ok(refreshed?.input.material);
 assert.equal(refreshed.task.id,ready.task.id);assert.equal(refreshed.task.state,'waiting');
 await f.restart();f.feed.tick();f.advance(11);
 assert.equal(f.feed.ready().find(value=>value.input.captureId===id)?.task.id,ready.task.id);
 assert.equal(f.node.store.db.prepare("SELECT count(*) n FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision!=''").get()!.n,0);
});

test('selectReady caches unchanged pending revisions and applies acceptRow before decoding private inputs',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 f.node.sources.register({id:'generated-pending-files',name:'Generated pending files',kind:'local-files',deviceId:'generated-device',platform:'import',retention:'archive'});
 const bytes=Buffer.from('Generated pending file body awaits extraction.');
 const upload=f.node.files.begin({sourceId:'generated-pending-files',item:{externalId:'pending-cache.txt',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated pending',kind:'file',layer:'original',text:'',mimeType:'text/plain',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});
 f.node.files.part(upload.uploadId,0,bytes,()=>{});const pendingCapture=await f.node.files.commit(upload.uploadId,()=>{});
 const readyId=await f.upsert('ready-skip-check','1');
 f.feed.tick();await f.node.materialOrganizer.tick(100);f.feed.tick();f.advance(20);
 const feedTasks=(f.feed as unknown as {tasks:TaskRecords}).tasks;
 const inputSpy=t.mock.method(feedTasks,'input');
 // First scan inspects the pending file once and caches its pending revision,
 // while acceptRow rejects generated-source before decoding its task input.
 const first=await f.feed.selectReady(5,()=>true,()=>{},row=>row.sourceId!=='generated-source');
 assert.equal(first.length,0);
 assert.equal(inputSpy.mock.callCount(),1,'only the uncached pending file task input is decoded on first pass');
 // Second scan skips both the cached pending revision and acceptRow-rejected row with zero decodes.
 inputSpy.mock.resetCalls();
 const second=await f.feed.selectReady(5,()=>true,()=>{},row=>row.sourceId!=='generated-source');
 assert.equal(second.length,0);
 assert.equal(inputSpy.mock.callCount(),0,'cached pending revision and pre-filtered rows avoid re-decoding private inputs');
 // Allowing generated-source immediately returns its ready item without re-decoding the pending file.
 const third=await f.feed.selectReady(5,()=>true);
 assert.deepEqual(third.map(item=>item.input.captureId),[readyId]);
 assert.equal(inputSpy.mock.callCount(),1,'only the ready task input is decoded');
 // Once extraction finishes and refreshMaterial bumps the pending task revision, selectReady sees it immediately.
 const settings={...f.node.processing.view().settings,enabled:true,summarize:false};
 await f.node.processing.save({revision:f.node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,f.node.processing.runtime.registry)});
 await f.node.processing.tick();await f.node.materialOrganizer.tick(100);f.feed.tick();
 const fourth=await f.feed.selectReady(5,input=>input.captureId===pendingCapture.id);
 assert.deepEqual(fourth.map(item=>item.input.captureId),[pendingCapture.id]);
});

test('upgrading a legacy vault retires dead feedback/review triggers and tables, carries deferred retries, and un-wedges needs_review',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 const stuckId=await f.upsert('stuck-work','1');
 f.feed.tick();f.advance(11);
 const stuckTask=f.feed.ready()[0].task;
 const deferredId=await f.upsert('legacy-deferred','1');
 const db=f.node.store.db;
 const deferredSeq=Number(db.prepare("SELECT seq FROM assistant_change_log WHERE kind='original' AND identity=?").get('capture:'+deferredId)!.seq);
 // Advance cursor past deferredSeq as if a prior release deferred it to SQLite.
 db.prepare('UPDATE assistant_change_state SET cursor=? WHERE id=1').run(deferredSeq);
 db.exec(`
  CREATE TABLE assistant_change_feedback_tasks(feedback_seq INTEGER PRIMARY KEY REFERENCES assistant_card_feedback(seq) ON DELETE CASCADE,task_id TEXT NOT NULL REFERENCES task_records(id));
  CREATE TABLE assistant_change_deferred(seq INTEGER PRIMARY KEY REFERENCES assistant_change_log(seq) ON DELETE CASCADE,attempts INTEGER NOT NULL DEFAULT 0);
  CREATE TRIGGER assistant_change_feedback AFTER INSERT ON assistant_card_feedback BEGIN SELECT 1; END;
  CREATE TRIGGER assistant_change_feedback_forget BEFORE DELETE ON assistant_card_feedback BEGIN SELECT 1; END;
  CREATE TRIGGER assistant_change_card_review AFTER UPDATE OF revision ON assistant_cards BEGIN SELECT 1; END;
  CREATE TRIGGER assistant_change_memory_review AFTER UPDATE OF json ON memories BEGIN SELECT 1; END;
 `);
 db.prepare('INSERT INTO assistant_change_deferred VALUES(?,1)').run(deferredSeq);
 db.prepare("INSERT INTO assistant_change_log(kind,identity,source_id,object_id,previous_revision,at) VALUES('feedback','legacy:1',NULL,'card-1','1',1000)").run();
 db.prepare("UPDATE pipeline_work_queue SET current=0,metadata_json=json_set(metadata_json,'$.needs_review',1) WHERE kind='assistant_change_work' AND item_id=?").run(stuckTask.id);
 const feedbackTask=new TaskRecords(f.node.store).create({operationId:'legacy-feedback-op',kind:'assistant.feedback',requestId:'legacy-feedback-req',
  input:{cardId:'card-1',feedbackId:1},evidenceDependencies:{version:1,complete:true,ids:[stuckId]}},()=>{});
 const alreadyStaleTask=new TaskRecords(f.node.store).create({operationId:'legacy-stale-feedback-op',kind:'assistant.feedback',requestId:'legacy-stale-feedback-req',
  input:{cardId:'card-2',feedbackId:2},evidenceDependencies:{version:1,complete:true,ids:[stuckId]}},()=>{});
 db.prepare("UPDATE task_records SET state='stale',result_json=? WHERE id=?").run(JSON.stringify({private:'Generated stale payload'}),alreadyStaleTask.id);
 const cards=f.node.featureServices.assistantCards,cardId=randomUUID();
 const published=cards.publish({id:cardId,kind:'suggestion',matterId:null,version:'v1',state:'open',title:'Generated',body:'Generated',evidence:[],evidenceDependencies:{version:1,complete:true,ids:[]}},undefined,{kind:'all'},()=>{});
 cards.feedback(cardId,{expectedRevision:published.revision,action:'correct',note:'Generated legacy feedback'},{kind:'all'});
 const feedbackSeq=Number(db.prepare('SELECT seq FROM assistant_card_feedback WHERE card_id=?').get(cardId)!.seq);
 db.prepare('INSERT INTO assistant_change_feedback_tasks VALUES(?,?)').run(feedbackSeq,feedbackTask.id);

 // First constructor upgrades and drops legacy tables without calling tick().
 new AssistantChangeFeed(f.node.store,f.node.materials,f.node.modelAuthorization,ids=>{
  if(ids.some(id=>!f.node.store.isCurrentEvidence(id)))throw new StoreError('Stale',409);
 },()=>1000,0,0);
 assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('assistant_change_feedback_tasks','assistant_change_deferred','assistant_change_feedback','assistant_change_feedback_forget','assistant_change_card_review','assistant_change_memory_review')").all(),[]);
 assert.equal(db.prepare("SELECT count(*) n FROM assistant_change_log WHERE kind='feedback'").get()!.n,0);
 assert.equal(db.prepare("SELECT CASE WHEN current=0 THEN 1 ELSE 0 END AS needs_review FROM pipeline_work_queue WHERE kind='assistant_change_work' AND item_id=?").get(stuckTask.id)!.needs_review,0);
 for(const id of [feedbackTask.id,alreadyStaleTask.id]){
  const retiredTask=db.prepare('SELECT state,input_json,result_json FROM task_records WHERE id=?').get(id)!;
  assert.equal(retiredTask.state,'stale');assert.equal(retiredTask.input_json,null);assert.equal(retiredTask.result_json,null);
 }

 // A subsequent restarted instance (idempotent second constructor) still retries the migrated deferred seq.
 const restarted=new AssistantChangeFeed(f.node.store,f.node.materials,f.node.modelAuthorization,ids=>{
  if(ids.some(id=>!f.node.store.isCurrentEvidence(id)))throw new StoreError('Stale',409);
 },()=>1000,0,0);
 restarted.tick();
 assert.deepEqual(new Set(restarted.ready().map(item=>item.input.captureId)),new Set([stuckId,deferredId]));
 assert.equal(db.prepare("SELECT value FROM runtime_state WHERE key='assistant-change-deferred'").get(),undefined);
});

test('ready and selectReady order newest content first while keeping deferred work behind waiting work',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 const putAt=async(externalId:string,observedAt:string)=>{
  const res=await f.node.app.inject({method:'PUT',url:'/api/sources/generated-source/items',headers:f.headers,
   payload:{externalId,revision:'1',observedAt,kind:'message',layer:'original',text:'Generated '+externalId}});
  assert.equal(res.statusCode,200,res.body);
  return res.json().id as string;
 };
 const oldest=await putAt('item-oldest','2026-10-01T00:00:00Z');
 const newest=await putAt('item-newest','2026-10-03T08:00:00+08:00');
 const middle=await putAt('item-middle','2026-10-02T12:00:00.000Z');
 f.feed.tick();f.advance(11);
 const initial=f.feed.ready();
 assert.deepEqual(initial.map(item=>item.input.captureId),[newest,middle,oldest]);
 assert.deepEqual((await f.feed.selectReady(2,()=>true)).map(item=>item.input.captureId),[newest,middle]);
 assert.deepEqual((await f.feed.selectReady(5,()=>true)).map(item=>item.input.captureId),[newest,middle,oldest]);

 f.feed.defer(initial[0].task.id);
 f.feed.defer(initial[2].task.id);
 assert.deepEqual(f.feed.ready().map(item=>item.input.captureId),[middle,newest,oldest]);
 assert.deepEqual((await f.feed.selectReady(5,()=>true)).map(item=>item.input.captureId),[middle,newest,oldest]);
});

test('releaseForSplit releases multi-item blocked batches back to waiting while keeping single-item batches settled',async t=>{
 const f=await fixture(t);await f.createSource();f.command('on');
 const putAt=async(externalId:string,observedAt:string)=>{
  const res=await f.node.app.inject({method:'PUT',url:'/api/sources/generated-source/items',headers:f.headers,
   payload:{externalId,revision:'1',observedAt,kind:'message',layer:'original',text:'Generated '+externalId}});
  assert.equal(res.statusCode,200,res.body);
  return res.json().id as string;
 };
 await putAt('split-a','2026-10-01T10:00:00Z');
 await putAt('split-b','2026-10-01T11:00:00Z');
 f.feed.tick();f.advance(11);
 const ready=f.feed.ready();assert.equal(ready.length,2);
 const multiBatch=f.feed.submit(ready[0].task.id,{
  operationId:'generated-split-multi',requestId:'generated-split-multi',
  items:[{question:'Generated multi batch',evidenceIds:ready.map(r=>r.input.captureId!)}],
 },f.node.batchProcessing,{evidenceIds:ready.map(r=>r.input.captureId!),taskIds:[ready[1].task.id]});
 const released=f.feed.releaseForSplit(multiBatch.id);
 assert.deepEqual(new Set(released),new Set(ready.map(r=>r.task.id)));
 assert.equal(f.feed.ready().length,2,'both items return to waiting ready state after multi-item split');

 // A single-item batch is never split-released so it settles normally.
 const solo=f.feed.ready()[0];
 const soloBatch=f.feed.submit(solo.task.id,{
  operationId:'generated-split-solo',requestId:'generated-split-solo',
  items:[{question:'Generated solo batch',evidenceIds:[solo.input.captureId!]}],
 },f.node.batchProcessing,{evidenceIds:[solo.input.captureId!],taskIds:[]});
 assert.deepEqual(f.feed.releaseForSplit(soloBatch.id),[]);
});
