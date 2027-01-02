import {openTestStore,testDatabaseUrl} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {PgDatabase} from '../src/pg-database.js';
import {lockEvidence} from '../src/pg-evidence.js';
import {retireTaskRecordsByIds} from '../src/task-evidence.js';
import type {QueryInput} from '@mote/agent';
import {isHistoricalContentBackfill,type QueryResult,type SourceDocument} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {AssistantChangeFeed} from '../src/assistant-change-feed.js';
import {BatchProcessing} from '../src/batch-processing.js';
import {TaskRecords} from '../src/task-records.js';
import {assistantChangeWorkId} from '../src/unified-storage.js';
import {materialId,MaterialStore} from '../src/materials.js';
import {noteCaptureSource} from '../src/capture-memory-source.js';
import {sourceModelIdentity} from '../src/model-authorization-host.js';
import {sha256,EvidenceStore as Store,StoreError} from '../src/evidence-store.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';

async function fixture(t:TestContext,manualPolls=false){
 const directory=mkdtempSync(join(tmpdir(),'mote-assistant-changes-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-change-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 let fixtureStore:Store|undefined;
 const build=async ()=>{
  fixtureStore=await openTestStore(directory);
  const node=await buildApp(config,{store:fixtureStore,backgroundWorker:false,deferBackgroundStart:manualPolls,agent:{configured:false,query:async()=>{throw Error('Unexpected model request');},close:async()=>{}}});
  if(manualPolls){
   // Release the organizer's executor before onReady queues the deferred host polls.
   // Keep the real intake listener, but drive the feed explicitly with the fixture clock.
   node.materialOrganizer.setAfterTick(undefined);
   node.startBackgroundWork();
  }
  return node;
 };
 let node=await build(),now=1000;
 const open=()=>new AssistantChangeFeed(node.store,node.materials,node.modelAuthorization,async ids=>{
  if(!await node.featureServices.evidenceReader.contextDependenciesAllowed(ids))throw new StoreError('Evidence unavailable',409);
 },()=>now,10,30);
 let feed=open();await node.app.ready();
 const headers={authorization:'Bearer '+config.privateCredential!.token,'x-mote-ingress-version':'2'};
 const createSource=async(id='generated-source')=>{const result=await node.app.inject({method:'POST',url:'/api/sources',headers,payload:{id,name:'Generated source',kind:'custom',deviceId:'generated-device',platform:'import',retention:'archive'}});assert.equal(result.statusCode,200,result.body);};
 const upsert=async(externalId:string,revision:string,deleted=false,document?:SourceDocument)=>{const result=await node.app.inject({method:'PUT',url:'/api/sources/generated-source/items',headers,payload:{externalId,revision,observedAt:`2026-10-0${revision}T00:00:00Z`,kind:'message',layer:'original',text:deleted?'':`Generated version ${revision}`,deleted,...(document?{document}:{})}});assert.equal(result.statusCode,200,result.body);return result.json().id as string;};
 const command=async (action:'on'|'off'|'stop')=>await node.modelAuthorization.command({action,revision:(await node.modelAuthorization.view()).revision,operationId:randomUUID()});
 t.after(async()=>{await node.app.close();await fixtureStore?.close();rmSync(directory,{recursive:true,force:true});});
 return {get node(){return node;},get feed(){return feed;},headers,createSource,upsert,command,advance(ms:number){now+=ms;},async restart(){await node.app.close();await fixtureStore?.close();node=await build();feed=open();await node.app.ready();}};
}

// A second backend must respect the feed's transaction lock. Unrelated
// PostgreSQL writers no longer compete for a database-wide writer slot.
async function competingWriter(t:TestContext,store:Store){
 const writer=new PgDatabase({connectionString:await testDatabaseUrl(store.directory)});
 t.after(()=>writer.close());
 return writer;
}
async function compete(writer:PgDatabase){
 return writer.transaction(async tx=>{
  if(!(await tx.get("SELECT pg_try_advisory_xact_lock(hashtextextended('assistant:change-feed',8)) AS acquired"))!.acquired)return 'busy';
  assert.equal((await tx.run('UPDATE assistant_change_state SET cursor=cursor WHERE id=1')).changes,1);
  return 'committed';
 });
}

test('an idle assistant change poll leaves the feed writer available',async t=>{
 const f=await fixture(t),db=f.node.store.db,writer=await competingWriter(t,f.node.store);
 const cursor=(await f.feed.coverage()).cursor;
 await writer.transaction(async tx=>{
  await lockEvidence(tx,['assistant:change-feed']);
  await db.transaction(async reader=>{
   await reader.exec("SET TRANSACTION READ ONLY; SET LOCAL lock_timeout='100ms'");
   assert.equal(await f.feed.tick(),0);
   assert.equal((await f.feed.coverage()).cursor,cursor);
  });
 });

 await f.createSource();
 await f.command('on');
 const id=await f.upsert('after-idle','1');
 await f.feed.tick();f.advance(11);
 assert.ok((await f.feed.ready()).some(item=>item.input.captureId===id));
});

test('a competing process cannot invalidate the encrypted change input snapshot before its task and cursor commit',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');const id=await f.upsert('competing','1');
 const writer=await competingWriter(t,f.node.store);
 let contender:'committed'|'busy'|undefined;
 const feed=new AssistantChangeFeed(f.node.store,f.node.materials,f.node.modelAuthorization,async ids=>{
  if(!await f.node.featureServices.evidenceReader.contextDependenciesAllowed(ids))throw new StoreError('Evidence unavailable',409);
  contender??=await compete(writer);
 },()=>1000,0,0);
 const before=Number((await feed.coverage()).cursor);
 await writer.transaction(async tx=>{
  await lockEvidence(tx,['assistant:change-feed']);
  await f.node.store.db.transaction(async reader=>{
   await reader.exec("SET LOCAL lock_timeout='100ms'");
   await assert.rejects(feed.tick(),{code:'55P03'});
  });
  assert.equal(f.node.store.db.inTransaction,false);assert.equal(Number((await feed.coverage()).cursor),before);
  assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.change'"))!.n,0);
 });
 contender=undefined;
 await feed.tick();
 assert.equal(contender,'busy');assert.equal(f.node.store.db.inTransaction,false);
 assert.ok(Number((await feed.coverage()).cursor)>before);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.change'"))!.n,1);
 const ready=await feed.ready();assert.equal(ready.length,1);assert.equal(ready[0].input.captureId,id);
 assert.equal(await compete(writer),'committed');
 const cursor=(await feed.coverage()).cursor,task=ready[0].task;
 await f.restart();await f.feed.tick();f.advance(11);
 assert.ok(Number((await f.feed.coverage()).cursor)>=Number(cursor));
 assert.equal((await f.feed.ready())[0].task.id,task.id);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.change'"))!.n,1);
});

test('PostgreSQL disk_full preserves pending input through restart and resumes after recovery',async t=>{
 const f=await fixture(t);
 await f.createSource();await f.command('on');const id=await f.upsert('quota','1',false,{originalMetadata:{generated:'x'.repeat(16000)}});
 const cursor=Number((await f.feed.coverage()).cursor),bytes=await f.node.store.logicalBytes();
 await f.node.store.db.exec(`CREATE FUNCTION generated_disk_full() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN RAISE EXCEPTION 'Generated disk full' USING ERRCODE='53100'; END $$;
   CREATE TRIGGER generated_disk_full BEFORE INSERT ON pipeline_work_queue FOR EACH ROW
    WHEN (NEW.kind='assistant_change_work') EXECUTE FUNCTION generated_disk_full()`);
 assert.equal(await f.feed.tick(),0);assert.equal(Number((await f.feed.coverage()).cursor),cursor);
 assert.equal(await f.node.store.logicalBytes(),bytes,'a failed task and cursor update leave no charged bytes');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.change'"))!.n,0);
 await f.node.store.db.exec('DROP TRIGGER generated_disk_full ON pipeline_work_queue; DROP FUNCTION generated_disk_full()');await f.restart();
 assert.ok(Number((await f.feed.coverage()).cursor)>=cursor,'recovery never moves the source cursor backwards');
 assert.equal((await f.node.store.evidence([id]))[0]!.ocrText,'Generated version 1');
 await f.feed.tick();const first=Number((await f.node.store.db.get("SELECT min(CAST((metadata_json#>>'{first_at}') AS BIGINT)) n FROM pipeline_work_queue WHERE kind='assistant_change_work'"))!.n);f.advance(first+11-1000);
 assert.equal((await f.feed.ready()).length,1);assert.equal((await f.feed.ready())[0]!.input.captureId,id);
 await f.feed.tick();assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.change'"))!.n,1);
});

test('source intake survives lost wakeups and atomic task/cursor rollback and restart',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');const id=await f.upsert('one','1');
 const before=Number((await f.feed.coverage()).cursor);
 await f.node.store.db.exec("CREATE FUNCTION generated_enqueue_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF new.kind='assistant.change' THEN RAISE EXCEPTION 'generated failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER generated_enqueue_failure BEFORE INSERT ON task_records FOR EACH ROW EXECUTE FUNCTION generated_enqueue_failure();");
 await assert.rejects(async ()=>await f.feed.tick(),/generated failure/);
 assert.equal(Number((await f.feed.coverage()).cursor),before);
 assert.equal((await f.node.store.db.get("SELECT count(*) AS n FROM task_records WHERE kind='assistant.change'"))!.n,0);
 await f.node.store.db.exec('DROP TRIGGER generated_enqueue_failure ON task_records; DROP FUNCTION generated_enqueue_failure()');
 await f.feed.tick();f.advance(11);let ready=await f.feed.ready();assert.equal(ready.length,1);assert.equal(ready[0].input.captureId,id);
 const taskId=ready[0].task.id;await f.restart();f.advance(1);await f.feed.tick();ready=await f.feed.ready();
 assert.equal(ready.length,1);assert.equal(ready[0].task.id,taskId);
 assert.equal((await f.node.store.db.get("SELECT count(*) AS n FROM task_records WHERE kind='assistant.change'"))!.n,1);
 assert.equal((await f.feed.coverage()).initial_captures,0);
});

test('consecutive source versions settle to the last input, with a bounded maximum wait and deletion priority',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 const ids:string[]=[];
 for(let n=1;n<=3;n++){ids.push(await f.upsert('document',String(n)));await f.feed.tick();if(n<3)f.advance(8);}
 assert.equal((await f.feed.ready()).length,0);f.advance(10);let ready=await f.feed.ready();assert.equal(ready.length,1);assert.equal(ready[0].input.captureId,ids[2]);
 assert.equal((await f.node.store.db.get("SELECT count(*) AS n FROM task_records WHERE kind='assistant.change' AND state='waiting'"))!.n,1);
 await f.upsert('deleted','1');await f.feed.tick();await f.upsert('deleted','2',true);await f.feed.tick();f.advance(50);
 assert.equal((await f.feed.ready()).filter(value=>value.input.captureId!==ids[2]).length,0);
 const tasks=new TaskRecords(f.node.store),old=ready[0].task;await f.node.store.delete(ids[2]);assert.equal((await tasks.get(old.id)).state,'stale');
 assert.equal((await f.feed.ready()).length,0);
});

test('real K4 queue admits only the latest frozen root and failures do not block another source item',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');const seen:string[]=[];
 await f.node.batchProcessing.close();
 const answer=(input:QueryInput):QueryResult=>({answer:'Generated result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.contextEvidenceDependencies?.ids??[])]}});
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{const id=input.evidenceIds![0];seen.push(id);if(input.question==='fail')throw Error('Generated failure');return answer(input);},async ids=>{if((await Promise.all(ids.map(async id=>!await f.node.store.isCurrentEvidence(id)))).some(Boolean))throw new StoreError('Stale',409);},async ids=>await f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined);
 t.after(()=>batch.close());
 const first=await f.upsert('failing','1');await f.feed.tick();const second=await f.upsert('following','1');await f.feed.tick();f.advance(11);
 const jobs=await f.feed.ready();assert.equal(jobs.length,2);
 const submitted=await Promise.all(jobs.map(async ({task,input})=>({captureId:input.captureId,job:await f.feed.submit(task.id,{operationId:'generated-'+input.captureId,requestId:'generated-'+input.captureId,items:[{question:input.captureId===first?'fail':'follow',evidenceIds:[input.captureId!]}]},batch)})));
 await f.node.executor.drain((await Promise.all(submitted.map(async ({job})=>(await batch.progress(job.id)).items.map(step=>step.id)))).flat());
 assert.deepEqual(new Set(seen),new Set([first,second]));
 assert.equal((await batch.progress(submitted.find(entry=>entry.captureId===second)!.job.id)).items[0].state,'succeeded');
 assert.equal((await f.feed.ready()).length,0);
});

test('continuous saves advance at the maximum wait even while the quiet interval keeps moving',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');let last='';
 for(let n=1;n<=3;n++){last=await f.upsert('frequent',String(n));await f.feed.tick();f.advance(9);}
 assert.equal((await f.feed.ready()).length,0);f.advance(3);
 const ready=await f.feed.ready();assert.equal(ready.length,1);assert.equal(ready[0].input.captureId,last);
});

test('enqueue and receipt claim roll back together, then survive restart without a second batch',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');const id=await f.upsert('atomic','1');await f.feed.tick();f.advance(11);
 const ready=(await f.feed.ready())[0],request={operationId:'generated-atomic',requestId:'generated-atomic',items:[{question:'Inspect generated original',evidenceIds:[id]}]};
 await f.node.store.db.exec("CREATE FUNCTION generated_batch_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF old.kind='assistant_change_work' THEN RAISE EXCEPTION 'generated batch failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER generated_batch_failure BEFORE UPDATE OF revision ON pipeline_work_queue FOR EACH ROW EXECUTE FUNCTION generated_batch_failure();");
 await assert.rejects(async ()=>await f.feed.submit(ready.task.id,request,f.node.batchProcessing),/generated batch failure/);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='batch'"))!.n,0);
 assert.equal((await f.feed.ready())[0].task.id,ready.task.id);
 await f.node.store.db.exec('DROP TRIGGER generated_batch_failure ON pipeline_work_queue; DROP FUNCTION generated_batch_failure()');
 const batch=await f.feed.submit(ready.task.id,request,f.node.batchProcessing);
 assert.equal((await f.feed.submit(ready.task.id,request,f.node.batchProcessing)).id,batch.id);
 await assert.rejects(async ()=>await f.feed.submit(ready.task.id,{...request,items:[{...request.items[0],question:'Different input'}]},f.node.batchProcessing),{statusCode:409});
 await f.restart();await f.feed.tick();
 assert.equal((await f.feed.ready()).length,0);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='batch'"))!.n,1);
 assert.equal((await f.node.store.db.get("SELECT NULLIF(revision,'') AS started_batch FROM pipeline_work_queue WHERE kind='assistant_change_work'"))!.started_batch,batch.id);
});

test('coalesced ready originals claim one batch atomically and replay both work pointers without another receipt',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 const first=await f.upsert('group-one','1'),second=await f.upsert('group-two','1');await f.feed.tick();f.advance(11);
 const ready=await f.feed.ready();assert.equal(ready.length,2);
 const request={operationId:'generated-group',requestId:'generated-group',items:[{question:'Review the two generated originals together',evidenceIds:[first,second]}]};
 const context={evidenceIds:[],taskIds:[ready[1].task.id]};
 await f.node.store.db.exec(`CREATE FUNCTION generated_group_failure() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN RAISE EXCEPTION 'generated group failure'; END $$;
   CREATE TRIGGER generated_group_failure BEFORE UPDATE OF revision ON pipeline_work_queue FOR EACH ROW
   WHEN (OLD.kind='assistant_change_work' AND OLD.metadata_json->>'capture_id'='${second}') EXECUTE FUNCTION generated_group_failure()`);
 await assert.rejects(async ()=>await f.feed.submit(ready[0].task.id,request,f.node.batchProcessing,context),/generated group failure/);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='batch'"))!.n,0);
 assert.equal((await f.feed.ready()).length,2);
 await f.node.store.db.exec('DROP TRIGGER generated_group_failure ON pipeline_work_queue; DROP FUNCTION generated_group_failure()');
 const batch=await f.feed.submit(ready[0].task.id,request,f.node.batchProcessing,context);
 assert.equal((await f.feed.submit(ready[0].task.id,request,f.node.batchProcessing,context)).id,batch.id);
 assert.equal((await f.feed.submit(ready[1].task.id,request,f.node.batchProcessing,{evidenceIds:[],taskIds:[ready[0].task.id]})).id,batch.id);
 assert.deepEqual((await f.node.store.db.all("SELECT NULLIF(revision,'') AS started_batch FROM pipeline_work_queue WHERE kind='assistant_change_work' ORDER BY (metadata_json#>>'{capture_id}')")).map(row=>row.started_batch),[batch.id,batch.id]);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='batch'"))!.n,1);
 await f.restart();await f.feed.tick();assert.equal((await f.feed.ready()).length,0);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='batch'"))!.n,1);
});

test('submitting one prepared group revalidates only its selected original tasks',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 for(let n=0;n<6;n++)await f.upsert('selected-submit-'+n,'1');await f.feed.tick();f.advance(11);
 const ready=await f.feed.ready();assert.equal(ready.length,6);const selected=ready.slice(0,2),ids=new Set(ready.map(item=>item.task.id));
 const read:string[]=[],input=TaskRecords.prototype.input;
 const spy=t.mock.method(TaskRecords.prototype,'input',async function(this:TaskRecords,...args:Parameters<typeof input>){if(ids.has(args[0]))read.push(args[0]);return await input.apply(this,args);});
 const batch=await f.feed.submit(selected[0].task.id,{operationId:'generated-selected-group',requestId:'generated-selected-group',items:[{question:'Review the selected generated originals',evidenceIds:selected.flatMap(item=>item.input.evidenceIds)}]},f.node.batchProcessing,{evidenceIds:[],taskIds:[selected[1].task.id]});
 spy.mock.restore();
 assert.deepEqual(new Set(read),new Set(selected.map(item=>item.task.id)),'unrelated frozen inputs must not be reopened under the submit writer lock');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision=$1", [batch.id]))!.n,2);
 assert.equal((await f.feed.ready()).length,4);
});

test('background selection crosses metadata pages in retry order while leaving the writer available',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 for(let n=0;n<37;n++)await f.upsert('paged-selection-'+n,'1');await f.feed.tick();f.advance(11);
 const initial=await f.feed.ready();await f.feed.defer(initial[0].task.id);await f.feed.defer(initial[1].task.id);
 const ordered=await f.feed.ready(),allowed=new Set(ordered.slice(-5).map(item=>item.input.captureId));let yielded=false;
 const writer=await competingWriter(t,f.node.store);
 const turn=new Promise<void>((resolve,reject)=>setImmediate(async()=>{try{
  assert.equal(f.node.store.db.inTransaction,false);
  assert.equal(await compete(writer),'committed');yielded=true;resolve();
 }catch(error){reject(error);}}));
 const selected=await f.feed.selectReady(5,input=>allowed.has(input.captureId));await turn;
 assert.equal(yielded,true);assert.deepEqual(selected.map(item=>item.task.id),ordered.slice(-5).map(item=>item.task.id));
 assert.equal((await f.feed.ready()).length,37,'selection consumes no receipt or work pointer');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision!=''"))!.n,0);
});

test('withdrawal during background selection rejects submission without consuming its original',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 const id=await f.upsert('withdraw-during-selection','1');await f.feed.tick();f.advance(11);
 // Discovery may now yield before the first candidate. Withdraw the
 // original after selection, while selectReady yields before submission.
 let turn:Promise<void>|undefined;
 const selected=await f.feed.selectReady(1,()=>{
  turn=new Promise<void>(resolve=>setImmediate(async ()=>{await f.node.store.delete(id);resolve();}));
  return true;
 });
 await turn;assert.equal(selected.length,1);
 await assert.rejects(async ()=>await f.feed.submit(selected[0].task.id,{operationId:'generated-withdrawn-selection',requestId:'generated-withdrawn-selection',items:[{question:'Read withdrawn generated original',evidenceIds:[id]}]},f.node.batchProcessing),{statusCode:409});
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='batch'"))!.n,0);
});

test('a real uploaded file waits for extraction and resumes the original receipt after a lost wakeup',async t=>{
 const f=await fixture(t);await f.command('on');
 await f.node.sources.register({id:'generated-files',name:'Generated files',kind:'local-files',deviceId:'generated-device',platform:'import',retention:'archive'});
 const bytes=Buffer.from('Generated file body: the final section is present.'),item={externalId:'generated.txt',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated file',kind:'file' as const,layer:'original' as const,text:'',mimeType:'text/plain',deleted:false};
 const upload=await f.node.files.begin({sourceId:'generated-files',item,sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});
 await f.node.files.part(upload.uploadId,0,bytes,()=>{});const received=await f.node.files.commit(upload.uploadId,()=>{});
 await f.feed.tick();f.advance(20);assert.equal((await f.feed.ready()).length,0);
 await f.node.materialOrganizer.tick(100);await f.feed.tick();
 const pending=(await f.node.store.db.get("SELECT item_id AS task_id FROM pipeline_work_queue WHERE kind='assistant_change_work' AND (metadata_json#>>'{capture_id}')=$1", [received.id]))!;
 const pendingTask=await new TaskRecords(f.node.store).get(String(pending.task_id));
 assert.equal((await new TaskRecords(f.node.store).input<{readiness:string}>(pendingTask.id,pendingTask.revision,()=>{})).readiness,'pending');
 const settings={...f.node.processing.view().settings,enabled:true,summarize:false};
 await f.node.processing.save({revision:f.node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,f.node.processing.runtime.registry)});
 await f.node.processing.tick();
 await f.node.materialOrganizer.tick(100);
 // A lost callback does not matter: poll the committed feed after processing.
 await f.feed.tick();const ready=await f.feed.ready();assert.equal(ready.length,1,JSON.stringify({job:(await f.node.files.detail(received.id)).job,material:await f.node.materials.get(materialId('generated-files','generated.txt')),pending:await f.node.store.db.get("SELECT * FROM pipeline_work_queue WHERE kind='assistant_change_work' AND (metadata_json#>>'{capture_id}')=$1", [received.id])}));
 assert.equal(ready[0].input.root,'capture:'+received.id);
 assert.equal(ready[0].input.captureId,received.id);assert.equal(ready[0].input.readiness,'ready');
 assert.equal(ready[0].input.material?.ref,(await f.node.materials.get(materialId('generated-files','generated.txt')))?.ref);
 assert.match((await f.node.materials.read(ready[0].input.material!.ref)).text,/final section is present/);
 await f.node.batchProcessing.close();let consumed='';
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{
  assert.deepEqual(input.evidenceIds,[received.id]);consumed=(await f.node.materials.read(ready[0].input.material!.ref)).text;
  return {answer:'Generated result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[received.id]}};
 },async ids=>{if((await Promise.all(ids.map(async id=>!await f.node.store.isCurrentEvidence(id)))).some(Boolean))throw new StoreError('Stale',409);},async ids=>await f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined);
 t.after(()=>batch.close());
 const submitted=await f.feed.submit(ready[0].task.id,{operationId:'generated-file-understanding',requestId:'generated-file-understanding',items:[{question:'Inspect the generated file',evidenceIds:[received.id]}]},batch);
 await f.node.executor.drain((await batch.progress(submitted.id)).items.map(step=>step.id));
 assert.match(consumed,/final section is present/);assert.equal((await batch.progress(submitted.id)).items[0].state,'succeeded');
});

test('derived publications do not mint new roots, late card updates conflict, and waiting work stays ready',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');const id=await f.upsert('feedback','1');await f.feed.tick();f.advance(11);
 const task=(await f.feed.ready())[0].task;const cards=f.node.featureServices.assistantCards,cardId=randomUUID(),scope={kind:'selection' as const,evidenceIds:[id]};
 const publication={id:cardId,kind:'suggestion' as const,matterId:null,version:'generated-v1',state:'open' as const,title:'Generated title',body:'Generated initial result',evidence:[{id,quote:'Generated version 1'}],evidenceDependencies:{version:1 as const,complete:true as const,ids:[id]}};
 const card=await cards.publish(publication,undefined,scope,()=>{});
 await cards.feedback(cardId,{expectedRevision:card.revision,action:'correct',note:'Generated owner correction'},scope);
 await assert.rejects(async ()=>await cards.publish({...publication,version:'late',body:'Late result'},card.revision,scope,()=>{}),{statusCode:409});
 assert.equal((await f.node.store.db.get("SELECT CASE WHEN current=false THEN 1 ELSE 0 END AS needs_review FROM pipeline_work_queue WHERE kind='assistant_change_work' AND item_id=$1", [task.id]))!.needs_review,0);
 assert.deepEqual((await f.feed.ready()).map(item=>item.task.id),[task.id],'card publication and owner feedback do not wedge waiting work');
 const originals=Number((await f.node.store.db.get("SELECT count(*) n FROM assistant_change_log WHERE kind='original'"))!.n);
 await f.node.store.archive.save(randomUUID(),'generated-summary','generated-v1',{kind:'summary',text:'Generated derived summary',metadata:{}},[{id,fingerprint:(await f.node.store.archive.fingerprint(id))!}],'generated.processor','1','generated-config');
 await f.feed.tick();
 assert.equal(Number((await f.node.store.db.get("SELECT count(*) n FROM assistant_change_log WHERE kind='original'"))!.n),originals);
 await f.node.materialOrganizer.tick(100);await f.feed.tick();await f.feed.tick();
 assert.equal(Number((await f.node.store.db.get("SELECT count(*) n FROM assistant_change_log WHERE kind='original'"))!.n),originals);
});

test('archive checkpoint intake reaches K4 through the current Material evidence reader',async t=>{
 const f=await fixture(t);await f.command('on');
 await f.node.sources.register({id:'generated-coding',kind:'coding-agent',name:'Generated coding',deviceId:'generated-device',platform:'macos'});
 const at='2026-10-01T00:00:00Z';
 await f.node.sources.upsert('generated-coding',{externalId:'generated-event',revision:'1',observedAt:at,kind:'message',layer:'original',text:'Generated coding requirement',
  document:{recordedAt:at,timeBasis:'recorded',contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-project',sessionId:'generated-session',eventId:'generated-event',role:'user',attribution:'human',part:0,parts:1}}});
 await f.feed.tick();f.advance(11);const ready=await f.feed.ready();assert.equal(ready.length,1);
 assert.ok(ready[0].input.root.startsWith('source:'));assert.ok(ready[0].input.material);assert.ok(ready[0].input.evidenceIds.length);
 assert.match((await f.node.materials.read(ready[0].input.material!.ref)).text,/Generated coding requirement/);
 await f.node.batchProcessing.close();let calls=0;
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{calls++;return {answer:'Generated result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.evidenceIds??[])]}};},async ids=>{
  if((await Promise.all(ids.map(async id=>!await f.node.featureServices.evidenceReader.memories.isCurrentEvidence(id)))).some(Boolean))throw new StoreError('Evidence changed',409);
 },async ids=>await f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined,()=>1,false,f.node.featureServices.evidenceReader.memories);
 t.after(()=>batch.close());
 const job=await f.feed.submit(ready[0].task.id,{operationId:'generated-archive',requestId:'generated-archive',items:[{question:'Inspect generated archive',evidenceIds:ready[0].input.evidenceIds}]},batch);
 await f.node.executor.drain((await batch.progress(job.id)).items.map(step=>step.id));assert.equal(calls,1);assert.equal((await batch.progress(job.id)).items[0].state,'succeeded');
});

test('off withholds new work, and stop cancels admitted K4 work without re-admission',async t=>{
 const f=await fixture(t);await f.command('off');await f.createSource();const id=await f.upsert('off','1');await f.feed.tick();f.advance(11);
 assert.equal((await f.feed.ready()).length,0);await f.command('on');const task=(await f.feed.ready())[0].task;
 const job=await f.feed.submit(task.id,{operationId:'generated-stop',requestId:'generated-stop',items:[{question:'Inspect generated input',evidenceIds:[id]}]},f.node.batchProcessing);
 await f.command('stop');assert.equal((await f.node.batchProcessing.progress(job.id)).task.state,'cancelled');
 await f.command('on');await f.feed.tick();assert.equal((await f.feed.ready()).length,0);
});

test('an unavailable original is retried independently across restart without stopping the global cursor',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');const first=await f.upsert('deferred','1'),second=await f.upsert('independent','1');let blocked=true;
 const assertCurrent=async (ids:readonly string[])=>{
  if(blocked&&ids.includes(first))throw new StoreError('Generated unavailable source',409);
  if((await Promise.all(ids.map(async id=>!await f.node.store.isCurrentEvidence(id)))).some(Boolean))throw new StoreError('Stale',409);
 };
 const feed=new AssistantChangeFeed(f.node.store,f.node.materials,f.node.modelAuthorization,assertCurrent,()=>1000,0,0);
 await feed.tick();
 assert.equal(await f.node.store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='assistant_change_deferred'"),undefined);
 assert.deepEqual((await feed.ready()).map(item=>item.input.captureId),[second]);
 // Simulate a restart / fresh AssistantChangeFeed instance before the 409 clears.
 const restarted=new AssistantChangeFeed(f.node.store,f.node.materials,f.node.modelAuthorization,assertCurrent,()=>1000,0,0);
 blocked=false;await restarted.tick();
 assert.deepEqual(new Set((await restarted.ready()).map(item=>item.input.captureId)),new Set([first,second]));
 assert.equal(await f.node.store.db.get("SELECT value FROM runtime_state WHERE key='assistant-change-deferred'"),undefined);
});

test('deleting the original while K4 runs prevents a late result from publishing',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');const id=await f.upsert('late','1');await f.feed.tick();f.advance(11);
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
 await f.node.batchProcessing.close();
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{entered();await gate;return {answer:'Late generated result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.evidenceIds??[])]}};},async ids=>{
  if((await Promise.all(ids.map(async value=>!await f.node.store.isCurrentEvidence(value)))).some(Boolean))throw new StoreError('Deleted',409);
 },async ids=>await f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined);
 t.after(async()=>{release();await batch.close();});
 const task=(await f.feed.ready())[0].task,job=await f.feed.submit(task.id,{operationId:'generated-late',requestId:'generated-late',items:[{question:'Inspect generated input',evidenceIds:[id]}]},batch);
 const steps=(await batch.progress(job.id)).items.map(step=>step.id),running=f.node.executor.drain(steps);await started;
 await f.node.store.delete(id);release();await running;
 assert.equal((await new TaskRecords(f.node.store).get(job.id)).state,'stale');
 await assert.rejects(async ()=>await batch.result(job.id),{statusCode:409});assert.equal((await f.feed.ready()).length,0);
});

test('a new archive checkpoint invalidates a running batch before its Material is rebuilt',async t=>{
 const f=await fixture(t);await f.command('on');
 await f.node.sources.register({id:'generated-coding-race',kind:'coding-agent',name:'Generated coding',deviceId:'generated-device',platform:'macos'});
 const event=(externalId:string,at:string)=>({externalId,revision:'1',observedAt:at,kind:'message' as const,layer:'original' as const,text:'Generated '+externalId,
  document:{recordedAt:at,timeBasis:'recorded' as const,contentRole:'transcript' as const,coding:{version:1 as const,provider:'codex' as const,projectKey:'generated-project',sessionId:'generated-session',eventId:externalId,role:'user' as const,attribution:'human' as const,part:0,parts:1}}});
 await f.node.sources.upsert('generated-coding-race',event('first','2026-10-01T00:00:00Z'));await f.feed.tick();await f.node.sourcePipelines.tick();await f.feed.tick();f.advance(11);
 const ready=(await f.feed.ready())[0];assert.ok(ready);
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
 await f.node.batchProcessing.close();
 const batch=new BatchProcessing(f.node.store,f.node.executor,f.node.modelAuthorization,async input=>{entered();await gate;return {answer:'Late archive result',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.evidenceIds??[])]}};},async ids=>{
  if((await Promise.all(ids.map(async id=>!await f.node.featureServices.evidenceReader.memories.isCurrentEvidence(id)))).some(Boolean))throw new StoreError('Evidence changed',409);
 },async ids=>await f.node.modelAuthorizationHost.assertEvidence(ids),()=>{},()=>undefined,()=>1,false,f.node.featureServices.evidenceReader.memories);
 t.after(async()=>{release();await batch.close();});
 const job=await f.feed.submit(ready.task.id,{operationId:'generated-archive-race',requestId:'generated-archive-race',items:[{question:'Inspect generated archive',evidenceIds:ready.input.evidenceIds}]},batch);
 const running=f.node.executor.drain((await batch.progress(job.id)).items.map(step=>step.id));await started;
 await f.node.sources.upsert('generated-coding-race',event('second','2026-10-02T00:00:00Z'));
 assert.equal((await new TaskRecords(f.node.store).get(job.id)).state,'stale');release();await running;
 await assert.rejects(async ()=>await batch.result(job.id),{statusCode:409});
 await f.node.sourcePipelines.tick();await f.feed.tick();f.advance(11);assert.equal((await f.feed.ready()).length,1);
});

function archiveEvent(id:string,role:'user'|'tool_result',sessionId='generated-session'){
 const at='2026-10-01T00:00:00Z';
 return {externalId:id,revision:'1',observedAt:at,kind:'message',layer:'original',text:'Generated '+id,
  document:{recordedAt:at,timeBasis:'recorded',contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-project',sessionId,eventId:id,role,attribution:role==='user'?'human':'unknown',part:0,parts:1}}} as const;
}

test('an archive append with no new model-visible Material does not create fresh analysis',async t=>{
 const f=await fixture(t);await f.command('on');
 await f.node.sources.register({id:'generated-coding-hidden',kind:'coding-agent',name:'Generated coding',deviceId:'generated-device',platform:'macos'});
 await f.node.sources.upsert('generated-coding-hidden',archiveEvent('visible','user'));await f.feed.tick();await f.node.sourcePipelines.tick();await f.feed.tick();f.advance(11);
 const first=(await f.feed.ready())[0];assert.ok(first);const priorRef=first.input.material!.ref;
 await f.node.sources.upsert('generated-coding-hidden',archiveEvent('tool-only','tool_result'));await f.node.sourcePipelines.tick();await f.feed.tick();f.advance(11);
 assert.equal((await f.node.materials.get(priorRef.split('@')[0]))!.ref,priorRef);
 assert.equal((await f.feed.ready()).length,0);
});

test('a source item declared derived is not an automatic assistant input',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 const response=await f.node.app.inject({method:'PUT',url:'/api/sources/generated-source/items',headers:f.headers,payload:{externalId:'derived',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'derived',text:'Generated interpretation'}});
 assert.equal(response.statusCode,200,response.body);await f.feed.tick();f.advance(20);
 assert.equal((await f.feed.ready()).length,0);assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.change'"))!.n,0);
});

test('forgetting an archive before organization clears its pending input and change identities',async t=>{
 const f=await fixture(t);await f.command('on');await f.node.sources.register({id:'generated-forget-archive',kind:'coding-agent',name:'Generated coding',deviceId:'generated-device',platform:'macos'});
 const at='2026-10-01T00:00:00Z';
 await f.node.sources.upsert('generated-forget-archive',{externalId:'generated-event',revision:'1',observedAt:at,kind:'message',layer:'original',text:'Generated private input',
  document:{recordedAt:at,timeBasis:'recorded',contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-project',sessionId:'generated-session',eventId:'generated-event',role:'user',attribution:'human',part:0,parts:1}}});
 await f.feed.tick();const taskId=String((await f.node.store.db.get("SELECT item_id AS task_id FROM pipeline_work_queue WHERE kind='assistant_change_work' AND content_text=$1", ['generated-forget-archive']))!.task_id);
 await f.node.sourcePipelines.forget('generated-forget-archive');
 assert.equal((await new TaskRecords(f.node.store).get(taskId)).state,'stale');
 assert.equal((await f.node.store.db.get('SELECT input_json FROM task_records WHERE id=$1', [taskId]))!.input_json,null);
 assert.equal((await f.node.store.db.get('SELECT count(*) n FROM assistant_change_log WHERE source_id=$1', ['generated-forget-archive']))!.n,0);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='assistant_change_work' AND content_text=$1", ['generated-forget-archive']))!.n,0);
});

test('initial retained history records coverage silently without manufacturing receipt eligibility',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-assistant-history-')),store=await openTestStore(directory);
 const id=randomUUID();await store.ingest({id,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2020-01-01T00:00:00Z',durationMs:0,ocrText:'Generated old note'});
 const materials=new MaterialStore(store);
 for(const state of ['complete','pending'] as const){
  const sourceId='generated-history',externalId=state;
  await materials.publish({id:materialId(sourceId,externalId),kind:'mote.note',schemaVersion:1,title:'Generated historical note',origin:{sourceId,externalId},
   members:[{id,kind:'capture',ref:'capture:'+id}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated old note',memberIds:[id]}],
   coverage:{state},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 }
 const engine=new ExecutionEngine(store);
 const authority=new BackgroundModelAuthorization(store,()=>[]),feed=new AssistantChangeFeed(store,materials,authority,()=>{},()=>1000,0,0);
 t.after(async()=>{authority.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await feed.initialize();
 await authority.command({action:'on',revision:(await authority.view()).revision,operationId:randomUUID()});await feed.tick();
 assert.equal((await feed.coverage()).initial_captures,1);assert.equal((await feed.coverage()).initial_materials,2);
 assert.equal((await feed.coverage()).initial_complete,1);assert.equal((await feed.coverage()).initial_pending,1);assert.equal((await feed.coverage()).initial_partial,0);assert.equal((await feed.ready()).length,0);
 assert.equal((await store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.change'"))!.n,0);
});

type FeedFixture=Awaited<ReturnType<typeof fixture>>;

async function upgrade(f:FeedFixture,captureIds:string[],checkpointRoots:string[]=[]){
 // Model the old consumer's high-water mark and absence of a repair checkpoint.
 // All originals and material changes must come from the host's receive transactions.
 const {db}=f.node.store;
 await db.run('UPDATE assistant_change_state SET cursor=(SELECT max(seq) FROM assistant_change_log) WHERE id=1');
 const cursor=Number((await f.feed.coverage()).cursor);
 const originals=await db.all<{identity:string}>(`SELECT identity FROM assistant_change_log
  WHERE kind='original' AND seq<=$1`,[cursor]);
 assert.deepEqual(originals.map(row=>row.identity).sort(),[...captureIds.map(id=>'capture:'+id),...checkpointRoots].sort());
 await db.run("DELETE FROM runtime_state WHERE key='assistant-material-repair-v1'");
 await f.restart();
 await f.command('on');
 return cursor;
}

async function pollRepair(f:FeedFixture){
 await f.feed.tick(8);f.advance(31);
 return f.feed.ready();
}

async function assertRecoveredOnce(f:FeedFixture,expected:Map<string,string>){
 const ready=await pollRepair(f);
 assert.deepEqual(new Map(ready.map(({input})=>[input.captureId,input.material?.ref])),expected);
 assert.equal(ready.length,expected.size);
 for(const {input} of ready)assert.deepEqual(input.evidenceIds,[input.captureId]);
 await f.restart();
 assert.deepEqual((await pollRepair(f)).map(r=>r.task.id).sort(),ready.map(r=>r.task.id).sort());
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.change'"))!.n,expected.size);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM assistant_change_log WHERE kind='original'"))!.n,expected.size);
}

test('upgrade reviews a received note but never a portable restore of the same authored content',async t=>{
 const origin=await fixture(t,true),f=await fixture(t,true),restored=randomUUID(),received=randomUUID();
 const note={deviceId:'generated-phone',deviceName:'Generated phone',platform:'android',source:'note',
  capturedAt:'2026-10-01T10:00:00Z',durationMs:0,ocrText:'Generated authored plan'};
 const noteId=(id:string)=>materialId(noteCaptureSource(note.deviceId),id);
 await origin.node.store.ingest({...note,id:restored});await origin.node.materialOrganizer.tick();
 const original=await origin.node.materials.get(noteId(restored));assert.ok(original);
 await f.node.store.ingest({...note,id:received});await f.node.materialOrganizer.tick();
 const control=await f.node.materials.get(noteId(received));assert.ok(control);
 assert.equal((await f.node.store.importArchive(await origin.node.store.exportArchive(1_000_000))).imported,1);
 await upgrade(f,[received]);
 assert.ok(await f.node.store.isCurrentEvidence(restored));
 assert.equal((await f.node.materials.get(noteId(restored)))?.ref,original.ref);
 assert.deepEqual(await f.node.materials.findMaterialIdsForCapture(restored),[original.id]);
 await assertRecoveredOnce(f,new Map([[received,control.ref]]));
});

test('upgrade recovers direct Android state and capture events once alongside an authored note',async t=>{
 const f=await fixture(t,true),event=randomUUID(),screen=randomUUID(),note=randomUUID();
 const base={deviceId:'generated-phone',deviceName:'Generated phone',platform:'android',capturedAt:'2026-10-01T10:00:00Z',durationMs:0};
 await f.node.store.ingest({...base,id:event,source:'device_event',metadata:{version:1,observedAt:base.capturedAt,
  collector:{method:'notification_listener'},observation:{sessionId:randomUUID(),elapsedRealtimeMs:1000},
  deviceEvent:{action:'screen_off',keyguardLocked:false,screenInteractive:false}}});
 await f.node.store.ingest({...base,id:screen,source:'screen',ocrText:'Generated screen text',ocr:{status:'completed'}});
 await f.node.store.ingest({...base,id:note,source:'note',ocrText:'Generated note'});
 await f.node.materialOrganizer.tick();
 const expected=new Map<string,string>();
 for(const [id,kind] of [[event,'mote.state-series'],[screen,'mote.capture-event'],[note,'mote.note']]){
  const [direct]=(await f.node.materials.list({kind})).items;assert.ok(direct,kind);
  assert.ok((await f.node.materials.findMaterialIdsForCapture(id)).includes(direct.id));
  expected.set(id,direct.ref);
 }
 await upgrade(f,[...expected.keys()]);
 await assertRecoveredOnce(f,expected);
});

function playbackSample(id:string,capturedAt:string){
 const app={appId:'generated.player',appName:'Generated player'};
 return {id,deviceId:'generated-phone',deviceName:'Generated phone',platform:'android',source:'media',...app,
  capturedAt,durationMs:1000,privacy:{collection:'content'},metadata:{version:1,observedAt:capturedAt,media:{status:'available',
   sessions:[{...app,sessionId:'generated-session',mediaId:'generated-media',playbackState:'playing',appVisibility:'background',playbackType:'local'}]}}};
}

test('parity3 upgrade recovers one Android playback receipt through its media interval',async t=>{
 const f=await fixture(t,true),id=randomUUID();
 await f.node.store.ingest(playbackSample(id,'2026-10-01T10:00:00Z'));
 await f.node.materialOrganizer.tick();
 const [series]=(await f.node.materials.list({kind:'mote.state-series'})).items;assert.ok(series);
 assert.equal(series.memberCount,1);
 await upgrade(f,[id]);
 await assertRecoveredOnce(f,new Map([[id,series.ref]]));
});

test('parity4 | one review claims all thirteen recovered samples of the same playback interval',async t=>{
 const f=await fixture(t,true),start=Date.parse('2026-10-01T10:00:00Z');
 const samples=Array.from({length:13},(_,i)=>playbackSample(randomUUID(),new Date(start+i*1000).toISOString()));
 await f.node.store.ingestBatch(samples);
 await f.node.materialOrganizer.tick();
 const [series]=(await f.node.materials.list({kind:'mote.state-series'})).items;
 assert.equal(series?.memberCount,samples.length);
 await upgrade(f,samples.map(sample=>sample.id));
 await pollRepair(f);
 const ready=await pollRepair(f);
 assert.equal(ready.length,samples.length);
 assert.ok(ready.every(row=>row.input.material?.ref===series.ref));
 // Inspect the actual admission and claims before the unconfigured executor runs.
 t.mock.method(f.node.executor,'tick',async()=>{});
 await f.node.featureServices.assistantFollowup.tick(f.feed);
 const {rows}=await f.feed.pendingFollowups(['','']);
 assert.deepEqual(rows.map(row=>row.workIds.sort()),[ready.map(row=>row.task.id).sort()]);
});

test('parity3 upgrade recovers the current Coding checkpoint but skips a tool-only append',async t=>{
 const f=await fixture(t,true),sourceId='generated-coding';
 await f.node.sources.register({id:sourceId,kind:'coding-agent',name:'Generated coding',deviceId:'generated-device',platform:'macos'});
 const append=async(session:string,id:string,role:'user'|'tool_result')=>{
  await f.node.sources.upsert(sourceId,archiveEvent(id,role,session));
  const material=(await f.node.materials.list({kind:'mote.coding-session'})).items.find(m=>m.origin.sessionId===session);assert.ok(material);
  const base=await f.node.materials.codingBase(material.id);assert.ok(base);
  return {root:sourceModelIdentity(sourceId,base.archiveCheckpoint),ref:material.ref};
 };
 const changed=await append('changed','request','user'),prior=await append('quiet','visible','user'),hidden=await append('quiet','tool-only','tool_result');
 assert.equal(hidden.ref,prior.ref);assert.notEqual(hidden.root,prior.root);
 const evidence=await f.node.materials.evidenceIds(changed.ref);assert.ok(evidence.length);
 await upgrade(f,[],[changed.root,prior.root,hidden.root]);
 const ready=await pollRepair(f);
 assert.deepEqual(ready.map(({input})=>[input.root,input.material?.ref,input.evidenceIds]),[[changed.root,changed.ref,evidence]]);
 assert.ok(await f.feed.settleEmpty(ready[0].task.id));
 await f.restart();assert.deepEqual(await pollRepair(f),[]);
});

for(const path of ['resume','upgrade','upgrade after deletion','reference'])test(path==='reference'
 ?'parity4 | a deferred edit survives reference-only access until the original is readable'
 :`parity3 ${path} recovers a newer revision after an earlier decision`,async t=>{
 const f=await fixture(t,true),sourceId='generated-source',externalId='edited';
 await f.createSource();await f.command('on');
 const receipts=[await f.upsert(externalId,'1')];await f.node.materialOrganizer.tick();
 const [first]=await pollRepair(f);assert.equal(first?.input.captureId,receipts[0]);
 assert.ok(await f.feed.settleEmpty(first.task.id));
 if(path==='upgrade after deletion'){
  receipts.push(await f.upsert(externalId,'2',true));await f.node.materialOrganizer.tick();
  assert.equal(await f.node.materials.get(materialId(sourceId,externalId)),undefined);
 }
 const revision=String(receipts.length+1),id=await f.upsert(externalId,revision);await f.node.materialOrganizer.tick();
 const current=await f.node.materials.get(materialId(sourceId,externalId));assert.ok(current);
 assert.ok((await f.node.materials.findMaterialIdsForCapture(id)).includes(current.id));
 if(path==='resume'||path==='reference'){
  await f.node.sources.update(sourceId,{enabled:false});
  assert.deepEqual(await pollRepair(f),[]);
  assert.ok(await f.node.store.db.get("SELECT 1 FROM assistant_change_log WHERE kind='original' AND identity=$1 AND seq<=$2",['capture:'+id,(await f.feed.coverage()).cursor]));
  await f.restart();
  if(path==='reference'){
   await f.node.sources.update(sourceId,{enabled:true,retention:'reference'});
   assert.equal(await f.node.store.isCurrentEvidence(id),false);
   assert.deepEqual(await pollRepair(f),[]);
   await f.node.sources.update(sourceId,{retention:'archive'});
  }else await f.node.sources.update(sourceId,{enabled:true});
  await f.node.materialOrganizer.tick();
 }else await upgrade(f,[...receipts,id]);
 assert.ok(await f.node.store.isCurrentEvidence(id));
 const ready=await pollRepair(f);
 assert.deepEqual(ready.map(({input})=>[input.root,input.sourceRevision,input.material?.ref]),[['capture:'+id,revision,current.ref]]);
 assert.notEqual(ready[0].task.id,first.task.id);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM assistant_change_log WHERE kind='original'"))!.n,receipts.length+1);
});

test('an organized upload paused during upgrade recovers after restart and resume without another receipt',async t=>{
 const f=await fixture(t,true),sourceId='generated-paused',externalId='upload',note=randomUUID();
 const observedAt='2026-10-01T10:00:00Z';
 await f.node.sources.register({id:sourceId,name:'Generated upload',kind:'upload',deviceId:'mote-import',platform:'import',retention:'archive'});
 const {id}=await f.node.sources.upsert(sourceId,{externalId,revision:'1',observedAt,kind:'message',layer:'original',text:'Generated upload'});
 await f.node.store.ingest({id:note,deviceId:'generated-phone',deviceName:'Generated',platform:'android',source:'note',capturedAt:observedAt,durationMs:0,ocrText:'Generated note'});
 await f.node.materialOrganizer.tick();
 const material=await f.node.materials.get(materialId(sourceId,externalId));assert.ok(material);
 assert.ok(await f.node.store.db.get("SELECT 1 FROM pipeline_work_queue WHERE kind='mo_input' AND item_id=$1",[id]));
 await f.node.sources.update(sourceId,{enabled:false});
 await upgrade(f,[id,note]);
 assert.equal(await f.node.store.isCurrentEvidence(id),false);
 const paused=await pollRepair(f);
 assert.deepEqual(paused.map(r=>r.input.captureId),[note],'other originals progress while the upload is hidden');
 await f.restart();
 assert.deepEqual((await pollRepair(f)).map(r=>r.task.id),[paused[0].task.id]);
 await f.node.sources.update(sourceId,{enabled:true});
 await f.node.materialOrganizer.tick();
 assert.ok(await f.node.store.isCurrentEvidence(id));
 await assertRecoveredOnce(f,new Map([[note,paused[0].input.material!.ref],[id,material.ref]]));
});

test('upgrade reconsiders current upload materials in bounded pages after the entire change log was consumed',async t=>{
 const sourceId='generated-upgrade',expected=new Map<string,string>(),observedAt=new Date().toISOString();
 const f=await fixture(t,true),{sources,materials,store}=f.node;
 await sources.register({id:sourceId,name:'Generated archive',kind:'upload',deviceId:'mote-import',platform:'import',retention:'archive'});
 const {receipts}=await sources.upsertBatch(sourceId,Array.from({length:6},(_,i)=>({
  externalId:'archive-'+i,revision:'1',observedAt,kind:i===0?'file':'message',layer:'original',text:'Generated plan '+i,
 })));
 await f.node.materialOrganizer.tick();
 for(const {id,externalId} of receipts){
  const material=await materials.get(materialId(sourceId,externalId));assert.ok(material);
  expected.set(id,material.ref);
 }
 // The old consumer froze inline text as pending while waiting for a nonexistent extraction.
 const {id:captureId,externalId}=receipts[0],root='capture:'+captureId,key=sha256(JSON.stringify(['source',sourceId,externalId]));
 const material=(await materials.get(expected.get(captureId)!))!;
 const artifacts=material.artifacts!.map(({key,state,reason})=>({key,state,...(reason?{reason}:{})}));
 assert.ok(artifacts.some(a=>a.key==='source-body'&&a.state==='ready')&&!artifacts.some(a=>a.key==='extracted-text'));
 const seq=(await store.db.get("SELECT seq FROM assistant_change_log WHERE identity=$1 AND kind='original'",[root]))!.seq;
 const {id:pendingId}=await new TaskRecords(store).create({kind:'assistant.change',operationId:'assistant-change:'+key,requestId:'assistant-change:'+seq,
  input:{root,sourceId,captureId,observedAt,sourceRevision:'1',material:{ref:material.ref,coverage:material.coverage,artifacts},readiness:'pending',evidenceIds:[captureId]},
  evidenceDependencies:{version:1,complete:true,ids:[captureId]}},()=>{});
 await store.db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json)
  VALUES($1,$2,'assistant_change_work','',$3,$4)`,[assistantChangeWorkId(key),pendingId,sourceId,
  {key,root,source_id:sourceId,capture_id:captureId,material_id:material.id,previous_revision:null,task_id:pendingId,first_at:1000,last_at:1000,started_batch:null,needs_review:0}]);
 let cursor=await upgrade(f,[...expected.keys()]);
 const count=async()=>Number((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.change'"))!.n);
 const page=async()=>{
  const before=await count(),readyBefore=(await f.feed.ready()).length;
  await f.feed.tick(2);f.advance(31);
  const ready=await f.feed.ready();
  assert.ok((await count())<=before+2&&ready.length<=readyBefore+2,'the poll budget also bounds recovery');
  assert.equal((await f.feed.coverage()).cursor,cursor,'never rewind or advance the live cursor for recovery');
  return ready;
 };
 assert.equal(await count(),1,'only the legacy pending task exists before the first poll');
 const first=await page();
 assert.ok(first.length>0&&first.length<=2,'make progress with no new intake');
 assert.equal(first[0].input.material?.ref,expected.get(first[0].input.captureId!));
 const settled=first[0].task.id;
 assert.ok(await f.feed.settleEmpty(settled));
 expected.delete(first[0].input.captureId!);
 await f.restart();
 const live=await f.node.sources.upsert(sourceId,{externalId:'live',revision:'1',observedAt:new Date().toISOString(),kind:'message',layer:'original',text:'Generated live update'});
 cursor=Number((await f.node.store.db.get("SELECT seq FROM assistant_change_log WHERE kind='original' AND identity=$1",['capture:'+live.id]))!.seq);
 await f.feed.tick(1);f.advance(31);
 assert.equal((await f.feed.coverage()).cursor,cursor,'a new original goes first even with a one-item poll budget');
 const current=(await f.feed.ready()).find(item=>item.input.captureId===live.id);
 assert.ok(current&&await f.feed.settleEmpty(current.task.id));
 for(let i=0;i<8;i++)await page();
 const work=await f.feed.ready();
 assert.ok([first[0],...work].some(item=>item.task.id===pendingId),'refresh the frozen input in place');
 assert.deepEqual(new Map(work.map(({input})=>[input.captureId,input.material?.ref])),expected);
 await f.restart();
 assert.deepEqual((await page()).map(item=>item.task.id).sort(),work.map(item=>item.task.id).sort());
 assert.equal((await new TaskRecords(f.node.store).get(settled)).state,'succeeded');
 assert.equal(await count(),7,'neither quiet nor pending reviews are duplicated');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM assistant_change_log WHERE kind='original'"))!.n,7,'no manufactured intake');
});

test('source exclusion withholds its original and re-inclusion makes it eligible without another receipt',async t=>{
 const f=await fixture(t);await f.createSource();await f.createSource('generated-other');await f.command('on');
 const excluded=await f.upsert('excluded','1');
 const response=await f.node.app.inject({method:'PUT',url:'/api/sources/generated-other/items',headers:f.headers,payload:{externalId:'allowed',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated allowed'}});
 assert.equal(response.statusCode,200,response.body);const allowed=response.json().id as string;
 const exclude=async (excludedSourceIds:string[])=>await f.node.modelAuthorization.command({action:'exclude',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID(),excludedSourceIds});
 await exclude(['generated-source']);await f.feed.tick();f.advance(11);assert.deepEqual((await f.feed.ready()).map(item=>item.input.captureId),[allowed]);
 const originals=Number((await f.node.store.db.get("SELECT count(*) n FROM assistant_change_log WHERE kind='original'"))!.n);
 await exclude([]);assert.deepEqual(new Set((await f.feed.ready()).map(item=>item.input.captureId)),new Set([excluded,allowed]));
 assert.equal(Number((await f.node.store.db.get("SELECT count(*) n FROM assistant_change_log WHERE kind='original'"))!.n),originals);
});

test('a blocked unclaimed original refreshes after its Material arrives and remains recoverable across restart',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');const id=await f.upsert('blocked-preparation','1');
 await f.feed.tick();f.advance(11);const ready=(await f.feed.ready())[0];assert.equal(ready.input.material,undefined);
 await f.feed.defer(ready.task.id);assert.equal((await new TaskRecords(f.node.store).get(ready.task.id)).state,'blocked');
 await f.node.materialOrganizer.tick(100);await f.feed.tick();
 const refreshed=(await f.feed.ready()).find(value=>value.input.captureId===id);assert.ok(refreshed?.input.material);
 assert.equal(refreshed.task.id,ready.task.id);assert.equal(refreshed.task.state,'waiting');
 await f.restart();await f.feed.tick();f.advance(11);
 assert.equal((await f.feed.ready()).find(value=>value.input.captureId===id)?.task.id,ready.task.id);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision!=''"))!.n,0);
});

test('selectReady caches unchanged pending revisions and applies acceptRow before decoding private inputs',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 await f.node.sources.register({id:'generated-pending-files',name:'Generated pending files',kind:'local-files',deviceId:'generated-device',platform:'import',retention:'archive'});
 const bytes=Buffer.from('Generated pending file body awaits extraction.');
 const upload=await f.node.files.begin({sourceId:'generated-pending-files',item:{externalId:'pending-cache.txt',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated pending',kind:'file',layer:'original',text:'',mimeType:'text/plain',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});
 await f.node.files.part(upload.uploadId,0,bytes,()=>{});const pendingCapture=await f.node.files.commit(upload.uploadId,()=>{});
 const readyId=await f.upsert('ready-skip-check','1');
 await f.feed.tick();await f.node.materialOrganizer.tick(100);await f.feed.tick();f.advance(20);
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
 await f.node.processing.tick();await f.node.materialOrganizer.tick(100);await f.feed.tick();
 const fourth=await f.feed.selectReady(5,input=>input.captureId===pendingCapture.id);
 assert.deepEqual(fourth.map(item=>item.input.captureId),[pendingCapture.id]);
});

test('reopen preserves deferred work and ready tasks without retired review objects or private stale feedback',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 const stuckId=await f.upsert('stuck-work','1');
 await f.feed.tick();f.advance(11);
 const stuckTask=(await f.feed.ready())[0].task;
 const deferredId=await f.upsert('legacy-deferred','1');
 const db=f.node.store.db;
 const deferredSeq=Number((await db.get("SELECT seq FROM assistant_change_log WHERE kind='original' AND identity=$1", ['capture:'+deferredId]))!.seq);
 // Cross-epoch import is refused. Seed the durable retry checkpoint that
 // replaces assistant_change_deferred, and verify its lifetime across reopens.
 await db.transaction(async tx=>{
  await tx.run('UPDATE assistant_change_state SET cursor=$1 WHERE id=1',[deferredSeq]);
  await tx.run("INSERT INTO runtime_state(key,value) VALUES('assistant-change-deferred',$1)",[JSON.stringify([[deferredSeq,1]])]);
 });
 const feedbackTask=await new TaskRecords(f.node.store).create({operationId:'legacy-feedback-op',kind:'assistant.feedback',requestId:'legacy-feedback-req',
  input:{cardId:'card-1',feedbackId:1},evidenceDependencies:{version:1,complete:true,ids:[stuckId]}},()=>{});
 const alreadyStaleTask=await new TaskRecords(f.node.store).create({operationId:'legacy-stale-feedback-op',kind:'assistant.feedback',requestId:'legacy-stale-feedback-req',
  input:{cardId:'card-2',feedbackId:2},evidenceDependencies:{version:1,complete:true,ids:[stuckId]}},()=>{});
 await db.run("UPDATE task_records SET state='stale',result_json=$1 WHERE id=$2", [JSON.stringify({private:'Generated stale payload'}),alreadyStaleTask.id]);
 const cards=f.node.featureServices.assistantCards,cardId=randomUUID();
 const published=await cards.publish({id:cardId,kind:'suggestion',matterId:null,version:'v1',state:'open',title:'Generated',body:'Generated',evidence:[],evidenceDependencies:{version:1,complete:true,ids:[]}},undefined,{kind:'all'},()=>{});
 await cards.feedback(cardId,{expectedRevision:published.revision,action:'correct',note:'Generated legacy feedback'},{kind:'all'});
 await retireTaskRecordsByIds(db,[feedbackTask.id,alreadyStaleTask.id]);
 await f.restart();
 const reopened=f.node.store.db;
 const retired=['assistant_change_feedback_tasks','assistant_change_deferred','assistant_change_feedback','assistant_change_feedback_forget','assistant_change_card_review','assistant_change_memory_review'];
 assert.deepEqual(await reopened.all('SELECT relname FROM pg_class WHERE relname=ANY($1) UNION SELECT tgname FROM pg_trigger WHERE tgname=ANY($1)',[retired]),[]);
 assert.equal((await reopened.get("SELECT count(*) n FROM assistant_change_log WHERE kind='feedback'"))!.n,0);
 assert.equal((await reopened.get("SELECT CASE WHEN current=false THEN 1 ELSE 0 END AS needs_review FROM pipeline_work_queue WHERE kind='assistant_change_work' AND item_id=$1", [stuckTask.id]))!.needs_review,0);
 for(const id of [feedbackTask.id,alreadyStaleTask.id]){
  const retiredTask=(await reopened.get('SELECT state,input_json,result_json FROM task_records WHERE id=$1', [id]))!;
  assert.equal(retiredTask.state,'stale');assert.equal(retiredTask.input_json,null);assert.equal(retiredTask.result_json,null);
 }

 assert.deepEqual(JSON.parse((await reopened.get("SELECT value FROM runtime_state WHERE key='assistant-change-deferred'"))!.value),[[deferredSeq,1]]);
 await f.restart();await f.feed.tick();
 // Reopen may process the retry on the application clock before the fixture poll.
 const last=await f.node.store.db.get("SELECT max((metadata_json->>'last_at')::bigint) at FROM pipeline_work_queue WHERE kind='assistant_change_work'");
 f.advance(Number(last!.at)+11-1011);
 assert.deepEqual(new Set((await f.feed.ready()).map(item=>item.input.captureId)),new Set([stuckId,deferredId]));
 assert.equal(await f.node.store.db.get("SELECT value FROM runtime_state WHERE key='assistant-change-deferred'"),undefined);
});

test('ready and selectReady order newest content first while keeping deferred work behind waiting work',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 const putAt=async(externalId:string,observedAt:string)=>{
  const res=await f.node.app.inject({method:'PUT',url:'/api/sources/generated-source/items',headers:f.headers,
   payload:{externalId,revision:'1',observedAt,kind:'message',layer:'original',text:'Generated '+externalId}});
  assert.equal(res.statusCode,200,res.body);
  return res.json().id as string;
 };
 const oldest=await putAt('item-oldest','2026-10-01T00:00:00Z');
 const newest=await putAt('item-newest','2026-10-03T08:00:00+08:00');
 const middle=await putAt('item-middle','2026-10-02T12:00:00.000Z');
 await f.feed.tick();f.advance(11);
 const initial=await f.feed.ready();
 assert.deepEqual(initial.map(item=>item.input.captureId),[newest,middle,oldest]);
 assert.deepEqual((await f.feed.selectReady(2,()=>true)).map(item=>item.input.captureId),[newest,middle]);
 assert.deepEqual((await f.feed.selectReady(5,()=>true)).map(item=>item.input.captureId),[newest,middle,oldest]);

 await f.feed.defer(initial[0].task.id);
 await f.feed.defer(initial[2].task.id);
 assert.deepEqual((await f.feed.ready()).map(item=>item.input.captureId),[middle,newest,oldest]);
 assert.deepEqual((await f.feed.selectReady(5,()=>true)).map(item=>item.input.captureId),[middle,newest,oldest]);
});

async function historicalUploads(t:TestContext){
 const f=await fixture(t,true),sourceId='generated-history',other='generated-active';
 await f.command('on');
 for(const id of [sourceId,other])await f.node.sources.register({id,name:'Generated history',kind:'upload',deviceId:'generated-import',platform:'import',retention:'archive'});
 const now=Date.now(),maxBackfillAgeMs=30*86_400_000,minContentAt=new Date(now-maxBackfillAgeMs).toISOString();
 const item=(externalId:string,at:number)=>({externalId,revision:'1',observedAt:new Date(at).toISOString(),kind:'message',layer:'original',text:'Generated '+externalId});
 const add=async(externalId:string,at:number)=>{
  const {id}=await f.node.sources.upsert(other,item(externalId,at));
  await f.node.materialOrganizer.tick();await f.feed.tick(200);f.advance(31);
  return id;
 };
 // Exactly one discovery page plus a single older, independently eligible upload.
 const {receipts}=await f.node.sources.upsertBatch(sourceId,Array.from({length:64},(_,i)=>item('archive-'+i,now-2*maxBackfillAgeMs)));
 const tail=await add('tail',now-3*maxBackfillAgeMs);
 const poll=async(historyFirst:boolean,allow=true)=>{
  const seen:string[]=[];
  const selected=await f.feed.selectReady(5,input=>!!input.material&&allow,()=>{},undefined,
   {requireMaterial:true,excludeSourceIds:[]},{historyFirst,minContentAt,maxBackfillAgeMs,historical:async row=>{
    // These plain messages have no title or modified-time fallback.
    if(row.contentAt>=minContentAt)return false;
    seen.push(row.captureId!);return true;
   }});
  return {selected,seen};
 };
 return {f,sourceId,tail,history:[...receipts.map(r=>r.id),tail],poll,live:(n:number)=>add('live-'+n,now+n)};
}

test('reserved history turns advance past a paused page across restart while fresh uploads keep arriving',async t=>{
 const {f,sourceId,history,tail,poll,live}=await historicalUploads(t);
 const ordered=await f.feed.ready();
 assert.deepEqual(new Set(ordered.map(r=>r.input.captureId)),new Set(history));
 assert.equal(ordered.at(-1)?.input.captureId,tail);
 await f.node.sources.update(sourceId,{enabled:false});
 assert.deepEqual((await f.feed.ready()).map(r=>r.input.captureId),[tail],'the older upload remains eligible');
 const accepted:string[]=[];
 for(let turn=0;turn<2;turn++){
  const fresh=await live(turn),normal=await poll(false);
  assert.deepEqual(normal.selected.map(r=>r.input.captureId),[fresh]);
  assert.equal(normal.seen.length,0);
  const {selected,seen}=await poll(true);
  assert.ok(seen.length<=64,'a reserved turn may inspect at most one page of history');
  assert.equal(selected.length,1);
  const [next]=selected;
  assert.equal(next.input.captureId,next.backfill?tail:fresh);
  if(next.backfill){
   accepted.push(next.input.captureId!);
   assert.ok(await f.feed.settleEmpty(normal.selected[0].task.id));
  }
  assert.ok(await f.feed.settleEmpty(next.task.id));
  if(turn===0)await f.restart();
 }
 assert.deepEqual(accepted,[tail],'the next reserved turn must reach the eligible upload behind the first 64');
});

test('idle priority polls bound historical candidates and Material reads and revisit skipped uploads',async t=>{
 const {f,history,poll}=await historicalUploads(t);
 const reads=t.mock.method(f.node.materials,'get');
 const visited=new Set<string>(),costs:{candidates:number;snapshots:number}[]=[];
 for(let i=0;i<2;i++){
  reads.mock.resetCalls();
  const {selected,seen}=await poll(false,false);
  assert.deepEqual(selected,[]);
  for(const id of seen)visited.add(id);
  costs.push({candidates:seen.length,snapshots:reads.mock.callCount()});
 }
 assert.deepEqual(visited,new Set(history),'skipped rows must not starve the tail');
 const {selected}=await poll(false);
 assert.ok(selected.length>0&&selected.every(r=>r.backfill&&r.input.material),'a later grant makes history reviewable');
 assert.ok(costs.every(c=>c.candidates<=64&&c.snapshots<=64),JSON.stringify(costs));
});

test('parity3 idle discovery bounds modified-time and filename fallbacks and reaches fresh work behind them',async t=>{
 const f=await fixture(t,true);await f.createSource();await f.command('on');
 const now=Date.now(),maxBackfillAgeMs=30*86_400_000,modifiedAt=new Date(now-3*maxBackfillAgeMs).toISOString();
 const message={revision:'1',observedAt:new Date(now).toISOString(),kind:'message',layer:'original',text:'Generated message'};
 const {receipts}=await f.node.sources.upsertBatch('generated-source',Array.from({length:65},(_,i)=>({
  ...message,externalId:'history-'+i,...(i%2?{modifiedAt}:{title:'Generated_20200101_120000.m4a'}),
 })));
 const tail=await f.node.sources.upsert('generated-source',{...message,externalId:'recent',observedAt:new Date(now-86_400_000).toISOString()});
 await f.node.materialOrganizer.tick();await f.feed.tick(200);f.advance(31);
 const offered=new Set<string>(),freshRejections:number[]=[];
 for(let i=0;i<2;i++){
  let oldChecks=0,historyOffers=0;
  const selected=await f.feed.selectReady(5,input=>{
   offered.add(input.captureId!);
   if(input.captureId!==tail.id)historyOffers++;
   return false;
  },()=>{},undefined,{requireMaterial:true},{
   historyFirst:false,maxBackfillAgeMs,minContentAt:new Date(now-maxBackfillAgeMs).toISOString(),historical:async row=>{
    const old=isHistoricalContentBackfill({contentAt:row.contentAt,ingestedAt:row.ingestedAt,title:row.titleHint,modifiedAt:row.modifiedAt,timeZone:'UTC'},maxBackfillAgeMs);
    assert.equal(old,row.captureId!==tail.id);
    if(old)oldChecks++;
    return old;
   }});
  assert.deepEqual(selected,[]);
  // Only the history pass offers these old messages to the input policy.
  freshRejections.push(oldChecks-historyOffers);
 }
 assert.deepEqual(offered,new Set([...receipts,tail].map(r=>r.id)),'both passes must advance past rejected rows');
 assert.ok(freshRejections.every(n=>n<=64),'expected at most 64 fresh-pass rejections per poll, saw '+freshRejections.join(', '));
});

test('seven fresh follow-up batches still reserve the next turn for history after restart',async t=>{
 const f=await fixture(t,true);await f.createSource();await f.command('on');
 const selected:string[]=[];
 const recordBatches=()=>{
  // Exercise the actual priority policy and selection. Stop before model preparation.
  const consumeGroup=async(feed:AssistantChangeFeed,ready:Awaited<ReturnType<AssistantChangeFeed['ready']>>)=>{
   for(const {input,task} of ready){assert.ok(await feed.settleEmpty(task.id));selected.push(input.captureId!);}
  };
  t.mock.method(f.node.featureServices.assistantFollowup as unknown as {consumeGroup:typeof consumeGroup},'consumeGroup',consumeGroup);
 };
 recordBatches();
 const add=async(externalId:string,observedAt:string)=>(await f.node.sources.upsert('generated-source',{
  externalId,revision:'1',observedAt,kind:'message',layer:'original',text:'Generated '+externalId})).id;
 const old=await add('archive','2020-01-01T00:00:00Z'),fresh:string[]=[];
 for(let n=0;n<8;n++){
  if(n===7){assert.deepEqual(selected,fresh);await f.restart();recordBatches();}
  fresh.push(await add('live-'+n,new Date().toISOString()));
  await f.node.materialOrganizer.tick();await f.feed.tick();f.advance(31);
  await f.node.featureServices.assistantFollowup.tick(f.feed);
 }
 assert.deepEqual(selected,[...fresh.slice(0,7),old]);
 assert.deepEqual((await f.feed.ready()).map(r=>r.input.captureId),fresh.slice(7));
});

test('releaseForSplit releases multi-item blocked batches back to waiting while keeping single-item batches settled',async t=>{
 const f=await fixture(t);await f.createSource();await f.command('on');
 const putAt=async(externalId:string,observedAt:string)=>{
  const res=await f.node.app.inject({method:'PUT',url:'/api/sources/generated-source/items',headers:f.headers,
   payload:{externalId,revision:'1',observedAt,kind:'message',layer:'original',text:'Generated '+externalId}});
  assert.equal(res.statusCode,200,res.body);
  return res.json().id as string;
 };
 await putAt('split-a','2026-10-01T10:00:00Z');
 await putAt('split-b','2026-10-01T11:00:00Z');
 await f.feed.tick();f.advance(11);
 const ready=await f.feed.ready();assert.equal(ready.length,2);
 const multiBatch=await f.feed.submit(ready[0].task.id,{
  operationId:'generated-split-multi',requestId:'generated-split-multi',
  items:[{question:'Generated multi batch',evidenceIds:ready.map(r=>r.input.captureId!)}],
 },f.node.batchProcessing,{evidenceIds:ready.map(r=>r.input.captureId!),taskIds:[ready[1].task.id]});
 const released=await f.feed.releaseForSplit(multiBatch.id);
 assert.deepEqual(new Set(released),new Set(ready.map(r=>r.task.id)));
 assert.equal((await f.feed.ready()).length,2,'both items return to waiting ready state after multi-item split');

 // A single-item batch is never split-released so it settles normally.
 const solo=(await f.feed.ready())[0];
 const soloBatch=await f.feed.submit(solo.task.id,{
  operationId:'generated-split-solo',requestId:'generated-split-solo',
  items:[{question:'Generated solo batch',evidenceIds:[solo.input.captureId!]}],
 },f.node.batchProcessing,{evidenceIds:[solo.input.captureId!],taskIds:[]});
 assert.deepEqual(await f.feed.releaseForSplit(soloBatch.id),[]);
});
