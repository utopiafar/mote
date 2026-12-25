import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {createAuthorizationPlatform} from '../src/plugins/authorization-platform.js';
import {testVault} from './fixtures/plugin-runtime-vault.js';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

const initial={revision:0,state:'on',excludedSourceIds:[]};
const key='background-model-authorization';
const retired=['background_model_authorization','background_model_receipts','background_model_lineage',
 'background_model_work','background_model_trigger_claims','background_model_step_authority','storage_ledger_meters'];

async function fixture(t:TestContext){
 const directory=await mkdtemp(join(tmpdir(),'mote-background-schema-'));
 let store=await openTestStore(directory),control=new BackgroundModelAuthorization(store,()=>[]);
 async function close(){await control.close();await store.close();}
 t.after(async()=>{await close();await rm(directory,{recursive:true,force:true});});
 return {get store(){return store;},get control(){return control;},async reopen(){
  await close();store=await openTestStore(directory);control=new BackgroundModelAuthorization(store,()=>[]);
 }};
}

test('opening an existing PostgreSQL vault preserves a saved revision-zero switch',async t=>{
 const f=await fixture(t),existing={...initial,state:'off'};
 await f.store.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)',[key,JSON.stringify(existing)]);
 await f.reopen();assert.deepEqual(await f.control.view(),existing);
});

// Epoch 8 refuses SQLite at open. The former legacy backfill contract is
// reconstruction from durable job inputs and explicit owner/automatic overrides.
test('reopen recovers batch authority, manual Memory retries and automatic steps without retired ledgers',async t=>{
 const f=await fixture(t),existing={revision:4,state:'off',excludedSourceIds:['src-a']};
 await f.store.db.transaction(async tx=>{
  await tx.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)',[key,JSON.stringify({
   ...existing,manualMemoryJobIds:['j1'],automaticStepIds:['generic-step-1'],
  })]);
  await tx.exec(`INSERT INTO memory_jobs(id,json) VALUES('j1','{"automatic":true}');
   INSERT INTO jobs(id,operation_id,kind,pool,input) VALUES
    ('batch:auto-b:item:0','op:1','batch.item','batch','{"batchId":"auto-b","automatic":true}'),
    ('batch:manual-b:item:0','op:2','batch.item','batch','{"batchId":"manual-b","automatic":false}'),
    ('mem-step-1','memory:j1','memory.batch','memory','{"jobId":"j1"}'),
    ('generic-step-1','gen:1','generated.step','generated','{}')`);
 });
 for(let reopen=0;reopen<2;reopen++){
  await f.reopen();const {control,store}=f;
  assert.deepEqual(await control.view(),existing);
  assert.deepEqual((await schemaSnapshot(store.db)).filter(row=>retired.includes(row.name)),[]);
  assert.deepEqual(await store.db.all("SELECT input->'automatic' automatic FROM jobs WHERE kind='batch.item' ORDER BY id"),[{automatic:true},{automatic:false}]);
  assert.equal(await control.stepAuthority('batch:auto-b:item:0'),'batch:auto-b');
  assert.equal(await control.stepAuthority('batch:manual-b:item:0'),'batch:manual-b');
  assert.equal(await control.stepAuthority('mem-step-1'),'owner-memory:j1');
  assert.equal(await control.stepAuthority('generic-step-1'),'automatic-step:generic-step-1');
  assert.deepEqual(await store.db.get("SELECT automatic_model_sources FROM jobs WHERE id='generic-step-1'"),{automatic_model_sources:[]});
  assert.equal((await store.db.get("SELECT value::jsonb ? 'automaticStepIds' AS legacy FROM runtime_state WHERE key=$1",[key]))?.legacy,false);
 }
});

for(const nested of [false,true]){
 // All DDL belongs to the epoch installer. Force a late failure in the
 // operation index used to resolve execution authority on restart.
 test(`authorization dependencies roll back and reinstall${nested?' within a caller savepoint':''}`,async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'jobs_operation',nested);
  assert.deepEqual((await schemaSnapshot(db)).filter(row=>retired.includes(row.name)),[]);
  assert.deepEqual(await db.all(`SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND NOT convalidated`),[]);
 });

 test(`first authorization command recovers from seed denial${nested?' inside a caller transaction':''}`,async t=>{
  const {store,control}=await fixture(t),{db}=store;
  const count=async()=>Number((await db.get('SELECT count(*) n FROM runtime_state WHERE key=$1',[key]))!.n);
  const command={action:'off',revision:0,operationId:randomUUID()};
  const restore=await rejectPgWrites(store,'runtime_state'),before=await schemaSnapshot(db);
  const run=async()=>{
   await assert.rejects(control.command(command),{code:'P0001',message:'Generated PostgreSQL write failure'});
   assert.equal(db.inTransaction,nested);assert.deepEqual(await schemaSnapshot(db),before);
   assert.equal(await count(),0);assert.deepEqual(await control.view(),initial);
   await restore();await control.command(command);assert.equal(await count(),1);
   assert.deepEqual(await control.view(),{...initial,state:'off',revision:1});
  };
  if(nested){
   const rollback=Error('generated caller rollback');
   await assert.rejects(db.transaction(async tx=>{
    await tx.exec('CREATE TEMP TABLE generated_caller(value int)');
    await tx.run('INSERT INTO generated_caller VALUES(1)');
    await run();assert.deepEqual(await tx.all('SELECT * FROM generated_caller'),[{value:1}]);throw rollback;
   }),error=>error===rollback);
   assert.deepEqual(await schemaSnapshot(db),before);assert.equal(await count(),0);
   await restore();await control.command(command);
  }else await run();
  await control.command(command);assert.equal(await count(),1);
  assert.deepEqual(await control.view(),{...initial,state:'off',revision:1});
 });
}

test('authorization prepare checks durable owner state before publishing control',async t=>{
 const {store}=await fixture(t),options={ownerToken:'generated-owner'};
 const vault=await testVault(store),dependencies={vault,availableModelConnections:()=>[]};
 t.after(()=>vault.close());
 const failed=createAuthorizationPlatform(options,dependencies);t.after(()=>failed.close());
 const before=await schemaSnapshot(store.db);
 await store.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)',[key,'invalid generated switch']);
 await assert.rejects(failed.prepare(),SyntaxError);
 assert.deepEqual(await schemaSnapshot(store.db),before);assert.throws(()=>failed.assembly,{code:'authorization_unavailable',statusCode:503});
 await store.db.run('DELETE FROM runtime_state WHERE key=$1',[key]);
 const platform=createAuthorizationPlatform(options,dependencies);t.after(()=>platform.close());
 assert.throws(()=>platform.assembly,{code:'authorization_unavailable',statusCode:503});await platform.prepare();
 assert.deepEqual(await platform.assembly.modelAuthorization.view(),initial);assert.equal(platform.assembly.connections,undefined);
 assert.deepEqual(await schemaSnapshot(store.db),before);
});

test('513 old automatic jobs keep excluded sources, unknown scope and deterministic work distinct after reopen and portable recovery',async t=>{
 const {dumpTestStore,restoreTestStore}=await import('./helpers/pg-test-harness.js');
 const {ExecutionEngine}=await import('../src/execution-engine.js');
 const root=await mkdtemp(join(tmpdir(),'legacy-grants-')),directory=join(root,'source'),snapshot=join(root,'backup');
 const source=await openTestStore(directory);
 t.after(async()=>{await source.close();await rm(root,{force:true,recursive:true});});
 const ids=Array.from({length:513},(_,i)=>'historic-'+i);
 await source.db.run("INSERT INTO runtime_state(key,value) VALUES($1,$2)",[key,JSON.stringify({
   ...initial,excludedSourceIds:['source-a'],automaticStepIds:ids.slice(1),
 })]);
 await source.db.exec(`INSERT INTO jobs(id,operation_id,kind,input) VALUES
   ('partial','other','older-model','{"automatic":true,"sourceId":"source-b","evidenceIds":42}'),
   ('invalid-source','other','older-model','{"automatic":true,"sourceId":{"id":"source-a"}}'),
   ('ordinary','other','generated.local','{"sourceId":"source-b"}');
   INSERT INTO jobs(id,operation_id,kind,input)
   SELECT 'historic-'||n,'op-'||n,'generated.model',
     CASE WHEN n=512 THEN '{}'::jsonb ELSE '{"sourceId":"source-a"}'::jsonb END
   FROM generate_series(0,512) n;
   INSERT INTO jobs(id,operation_id,kind,input) VALUES('deterministic','other','generated.local','{}');`);
 await source.close();
 await dumpTestStore(directory,snapshot);
 for(const restored of [false,true]){
   const store=restored?await restoreTestStore(snapshot,join(root,'restored')):await openTestStore(directory);
   const control=new BackgroundModelAuthorization(store,()=>[]),queue=new ExecutionEngine(store);
   queue.bindModelAuthority(control);
   queue.register({kind:'generated.model',pool:'default',concurrency:()=>1,validate:()=>true,execute:async()=>1,commit:()=>{}});
   try{
     const execute=async(id:string)=>control.runStep((await queue.get(id))!,async()=>id,new AbortController().signal);
     for(const id of [ids[0],ids[1],ids[512]])await assert.rejects(execute(id),{statusCode:502});
     assert.equal(await execute('deterministic'),'deterministic');
     assert.equal(await execute('ordinary'),'ordinary');
     for(const id of ['partial','invalid-source'])await assert.rejects(execute(id),{statusCode:502});
     assert.equal((await store.db.get("SELECT count(*) n FROM jobs WHERE automatic_model_sources=ARRAY['source-a']"))?.n,512);
     await control.command({revision:0,operationId:randomUUID(),action:'exclude',excludedSourceIds:[]});
     assert.equal(await execute(ids[0]),ids[0]);assert.equal(await execute(ids[1]),ids[1]);
     await assert.rejects(execute(ids[512]),{statusCode:502});
     await queue.enqueue('op-512','generated.model',{},{id:ids[512]});
     await assert.rejects(execute(ids[512]),{statusCode:502});
     await control.automaticCommand('verified',['source:'+JSON.stringify(['source-a','original'])],'working',()=>
       queue.enqueue('op-512','generated.model',{},{id:ids[512]}));
     assert.equal(await execute(ids[512]),ids[512]);
     await control.command({revision:1,operationId:randomUUID(),action:'exclude',excludedSourceIds:['source-a']});
     await assert.rejects(execute(ids[512]),{statusCode:502});
   }finally{await queue.close();control.close();await store.close();}
 }
});
