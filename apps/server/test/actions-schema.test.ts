import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {Actions} from '../src/actions.js';
import {actionsRuntimeSettingsSchema} from '../src/actions-configuration.js';
import {ConfigService} from '../src/config-service.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {SourceStore} from '../src/sources.js';
import {Connections} from '../src/connections.js';
import {FileStore} from '../src/files.js';
import {syncActionJobForStep} from '../src/operation-projection.js';
import {recordActionChunkChangesForArtifacts} from '../src/pg-evidence.js';
import {createActionsServiceInputs} from '../src/action-service-inputs.js';

// The former core, execution and retirement installers share one PostgreSQL
// transaction. Exercise their real prerequisites, install and rollback together.
test('Actions dependencies reject incompatible definitions before any seeding or job recovery',async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 for(const relation of ['item_chunks','jobs','evidence_links']){
  await db.exec(`CREATE TABLE ${relation}(id text PRIMARY KEY)`);
  const before=await schemaSnapshot(db);
  await assert.rejects(installPgEpoch8Schema(db),{code:'42703'});
  assert.deepEqual(await schemaSnapshot(db),before);
  await db.exec(`DROP TABLE ${relation}`);
 }
 await installPgEpoch8Schema(db);
 for(const table of ['action_meta','action_proposals','action_chunk_changes','jobs']){
  assert.equal((await db.get(`SELECT count(*) n FROM ${table}`))!.n,0);
 }
 assert.equal((await db.get("SELECT to_regclass('action_jobs') legacy"))!.legacy,null);
});

for(const nested of [false,true])test(`a native Actions index failure rolls back the entire install (nested=${nested})`,async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 await checkInstallRetry(db,'action_proposals_recent',nested);
});

for(const [phase,index] of [['core','action_proposals_recent'],['execution','jobs_queue_seq'],['retirement','evidence_links_target']]){
 test(`Actions ${phase} storage survives caller rollback and repeated installation without business triggers`,async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await db.exec("CREATE TABLE generated_existing(value text); INSERT INTO generated_existing VALUES('retained')");
  const before=await schemaSnapshot(db);
  await assert.rejects(db.transaction(async()=>{
   await installPgEpoch8Schema(db);
   assert.equal(db.inTransaction,true);
   assert.ok((await schemaSnapshot(db)).some(row=>row.name===index));
   throw Error('generated caller rollback');
  }),/generated caller rollback/);
  assert.deepEqual(await schemaSnapshot(db),before);
  await installPgEpoch8Schema(db);
  const installed=await schemaSnapshot(db);
  await installPgEpoch8Schema(db);
  assert.deepEqual(await schemaSnapshot(db),installed);
  assert.deepEqual(await db.all('SELECT * FROM generated_existing'),[{value:'retained'}]);
  assert.deepEqual(await db.all("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('items'::regclass,'jobs'::regclass,'item_chunks'::regclass)"),[]);
 });
}

async function realOwners(t:TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-actions-schema-')),store=await openTestStore(directory);
 const sources=new SourceStore(store),files=new FileStore(store,sources),connections=new Connections(store,sources);
 const actions:Actions[]=[],engines:ExecutionEngine[]=[];
 t.after(async()=>{
  for(const action of actions.reverse())await action.close();
  for(const engine of engines.reverse())await engine.close();
  await connections.close();await store.close();rmSync(directory,{recursive:true,force:true});
 });
 await connections.init();
 let modelCalls=0;
 const query=async()=>{modelCalls++;throw Error('Actions startup must not run model work');};
 return {directory,store,files,sources,connections,actions,engines,query,modelCalls:()=>modelCalls};
}

test('file chunk and execution projections propagate to Actions and deletion scrubs original and related evidence',async t=>{
 const {store}=await realOwners(t),db=store.db;
 const ingest=async(id:string)=>store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated original '+id});
 const original=randomUUID(),parent=randomUUID(),chunk=randomUUID(),artifact=randomUUID();
 await ingest(original);await ingest(parent);
 await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,current) VALUES($1,$2,'file_artifact','transcript',true)",[artifact,parent]);
 await db.run("INSERT INTO item_chunks(id,item_id,seq,content_text,metadata_json) VALUES($1,$2,0,'Generated chunk',$3)",[chunk,parent,{artifact_id:artifact}]);
 for(let i=0;i<2;i++)await db.transaction(tx=>recordActionChunkChangesForArtifacts(tx,[artifact]));
 assert.deepEqual(await db.all('SELECT id FROM action_chunk_changes ORDER BY seq'),[{id:chunk},{id:chunk}]);
 await db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text) VALUES('aj:generated-job',$1,'action_job','pending','generated-job')",[original]);
 for(const [id,kind] of [['step','actions.extract'],['unrelated','generated.other']]){
  await db.run("INSERT INTO jobs(id,operation_id,kind,input,state,attempts) VALUES($1,'generated-operation',$2,$3,'failed',99)",[id,kind,{jobKey:'generated-job'}]);
 }
 for(const [state,status,attempts] of [['running','running',1],['blocked','blocked',2],['waiting','pending',2],['succeeded','completed',3]] as const){
  await db.run("UPDATE jobs SET state=$1,attempts=$2 WHERE id='step'",[state,attempts]);
  await syncActionJobForStep(db,'step');await syncActionJobForStep(db,'unrelated');
  assert.deepEqual(await db.get("SELECT revision status,(metadata_json->>'attempts')::int attempts FROM pipeline_work_queue WHERE kind='action_job'"),{status,attempts});
 }
 const event={title:'Generated private appointment',start:null,end:null,timeZone:null,allDay:false,location:'Generated room',description:'Generated original-only detail'};
 const put=(id:string,sourceId:string,status='proposed',related=false)=>db.run('INSERT INTO action_proposals(id,json) VALUES($1,$2)',[id,{id,status,version:1,event,evidence:[{id:sourceId,quote:'Generated private quotation'}],uncertainty:'Generated uncertainty',...(related?{related:{actionId:'generated-parent',event}}:{})}]);
 await put('proposed',original);await put('related',original,'approved',true);await put('executing',original,'executing');await put('chunk',chunk);
 await store.delete(original);
 const read=async(id:string)=>(await db.get("SELECT json FROM action_proposals WHERE id=$1",[id]))!.json;
 for(const id of ['proposed','related']){
  const item=await read(id);assert.equal(item.status,'stale');assert.equal(item.version,2);
  assert.deepEqual(item.evidence,[]);assert.equal(item.event.description,'');assert.equal(item.uncertainty,'');
 }
 assert.equal((await read('related')).related.event.description,'');
 const executing=await read('executing');assert.equal(executing.status,'executing');assert.deepEqual(executing.event,event);assert.deepEqual(executing.evidence,[]);
 assert.equal((await db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='action_job'"))!.n,0);
 assert.equal((await read('chunk')).status,'proposed');
 await store.delete(parent);
 assert.equal((await read('chunk')).status,'stale');assert.equal((await read('chunk')).event.description,'');
});

// Schema setup precedes domain initialization. Recovery and ConfigService
// publication belong to initialize(), after handler registration succeeds.
for(const borrowed of [false,true])test(`Actions recovers completed jobs on its ${borrowed?'borrowed':'owned'} engine without executing them`,async t=>{
 const f=await realOwners(t),engine=borrowed?new ExecutionEngine(f.store):undefined;
 if(engine)f.engines.push(engine);
 const key='a'.repeat(64),id=randomUUID(),db=f.store.db;
 await db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json) VALUES($1,$2,'action_job','completed',$3,$4)",
  ['aj:'+key,id,key,{offset:0,length:1,fingerprint:'b'.repeat(64),attempts:2}]);
 const action=new Actions(f.store,f.files,f.query,()=>false,{executor:engine});f.actions.push(action);
 assert.equal(action.engine===engine,borrowed);
 assert.equal(await action.engine.get('actions:'+key),undefined);
 await action.initialize();
 const step=await action.engine.get('actions:'+key);
 assert.equal(step!.state,'succeeded');assert.equal(step!.attempts,2);
 assert.equal((await db.get("SELECT json FROM action_meta WHERE key='chunksInitialized'"))!.json,true);
 await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal(f.modelCalls(),0);assert.equal(db.inTransaction,false);
});

test('failed Actions startup unregisters only its borrowed handler and permits the sibling and a same-engine retry',async t=>{
 const f=await realOwners(t),executor=new ExecutionEngine(f.store);f.engines.push(executor);
 const close=t.mock.method(executor,'close');let siblingRuns=0;
 const unregister=executor.register({kind:'generated.sibling',pool:'generated.sibling',concurrency:()=>1,
  validate:()=>true,execute:async()=>{siblingRuns++;},commit:()=>{}});
 const adapter=createActionsServiceInputs({store:f.store,files:f.files,sources:f.sources,connections:f.connections,executor,
  actionProviders:()=>[],query:f.query,configured:()=>false,authorization:{credential:()=>undefined,connectionIdentity:()=>undefined}});
 const restore=await rejectPgWrites(f.store,'action_meta');
 await assert.rejects(adapter.inputs.open(),{code:'P0001',message:'Generated PostgreSQL write failure'});
 assert.equal(close.mock.callCount(),0);
 assert.throws(()=>adapter.actionsForAssembly,/unavailable/);
 const step=await executor.enqueue(randomUUID(),'generated.sibling',{});await executor.drain([step]);
 assert.equal((await executor.get(step))!.state,'succeeded');assert.equal(siblingRuns,1);
 await restore();
 const active=await adapter.inputs.open();
 try{
  assert.equal(adapter.actionsForAssembly.engine,executor);
  assert.throws(()=>new Actions(f.store,f.files,f.query,()=>false,{executor}),/Duplicate execution handler/);
  const retained=await executor.enqueue(randomUUID(),'actions.extract',{jobKey:'retained-owner'},{initial:{state:'succeeded',attempts:0,availableAt:0}});
  assert.equal((await executor.get(retained))!.state,'succeeded');
 }finally{await active.close();await unregister();}
 assert.equal(f.modelCalls(),0);assert.equal(close.mock.callCount(),0);
});

test('failed initialization closes an owned engine exactly once and preserves the native write failure',async t=>{
 const f=await realOwners(t);
 const restore=await rejectPgWrites(f.store,'action_meta');
 const failed=new Actions(f.store,f.files,f.query,()=>true);f.actions.push(failed);
 const close=t.mock.method(failed.engine,'close');
 await assert.rejects(failed.initialize(),{code:'P0001',message:'Generated PostgreSQL write failure'});
 assert.equal(close.mock.callCount(),1);
 await close.mock.calls[0].result;
 await failed.close();assert.equal(close.mock.callCount(),1);
 await restore();
 const action=new Actions(f.store,f.files,f.query,()=>false);f.actions.push(action);await action.initialize();
 assert.notEqual(action.engine,failed.engine);assert.equal(f.modelCalls(),0);
});

test('only successful initialization publishes a settings handler and the previous live owner survives a database failure',async t=>{
 const f=await realOwners(t),service=new ConfigService({path:join(f.directory,'mote.yaml'),initialDocument:{version:1,revision:0,actions:{enabled:true,timeZone:'UTC'}}});
 service.register({id:'actions',schema:actionsRuntimeSettingsSchema,defaultValue:{},updatePaths:['enabled','timeZone']});
 await service.initialize();t.after(()=>service.close());
 const handler=t.mock.method(service,'setHandler');
 const owner=()=>{
  const action=new Actions(f.store,f.files,f.query,()=>false,{configService:service});
  f.actions.push(action);return action;
 };
 const previous=owner();await previous.initialize();assert.equal(handler.mock.callCount(),1);
 await f.store.db.exec('ALTER TABLE action_meta RENAME TO generated_inaccessible_meta');
 try{
  await assert.rejects(owner().initialize(),{code:'42P01'});
  assert.equal(handler.mock.callCount(),1);
 }finally{await f.store.db.exec('ALTER TABLE generated_inaccessible_meta RENAME TO action_meta');}
 await service.update('actions',{enabled:true,timeZone:'Europe/Paris'},service.revision);
 assert.equal((await previous.settings()).timeZone,'Europe/Paris');
 const replacement=owner();await replacement.initialize();assert.equal(handler.mock.callCount(),2);
 await service.update('actions',{enabled:false,timeZone:'UTC'},service.revision);
 assert.equal((await replacement.settings()).timeZone,'UTC');assert.equal((await replacement.settings()).enabled,false);
 assert.equal((await previous.settings()).timeZone,'Europe/Paris');assert.equal(f.modelCalls(),0);
});
