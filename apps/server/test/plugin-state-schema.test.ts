import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {testInstanceState,testPluginControl} from './fixtures/plugin-storage.js';
import {createTestScope} from './fixtures/plugin-scope.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

async function fixture(t:TestContext){
  const directory=await mkdtemp(join(tmpdir(),'mote-plugin-state-schema-'));
  const store=await openTestStore(directory),owner=createTestScope();
  t.after(async()=>{await owner.close();await store.close();await rm(directory,{recursive:true,force:true});});
  const control=testPluginControl(store),state=testInstanceState(store,owner.scope);
  const input={operationId:randomUUID(),expectedRevision:1};
  const select=()=>control.command('select',input,()=>control.revision(),()=>{});
  return {store,control,state,input,select};
}

// Both facades now share the epoch installer. Their row ownership and first
// writes must remain independent even when they use the same operation ID.
test('plugin control and instance state write independently without lazy DDL',async t=>{
  const {store,control,state,input,select}=await fixture(t);
  const before=await schemaSnapshot(store.db);
  await state.compareAndSet(input.operationId,null,{generated:true});
  assert.equal(await control.revision(),1);
  assert.equal(await control.receipt(input.operationId),undefined);
  assert.equal(await select(),true);
  assert.equal(await select(),false);
  assert.equal((await control.receipt(input.operationId))?.revision,2);
  assert.deepEqual((await state.get(input.operationId))?.value,{generated:true});
  assert.deepEqual(await schemaSnapshot(store.db),before);
});

// The old seed is the lazy revision 1 -> 2 transition. A late receipt failure
// must also undo that transition and the earlier command row.
for(const nested of [false,true])for(const late of [false,true])
test(`plugin ${late?'receipt':'revision'} failure rolls back and retries${nested?' in a caller transaction':''}`,async t=>{
  const {store,control,input,select}=await fixture(t),{db}=store;
  const restore=late?await rejectPgWrites(store,'plugin_control_state','INSERT','plugin_control_receipt'):await rejectPgWrites(store,'runtime_state');
  await db.exec('CREATE TEMP TABLE generated_outer(key text PRIMARY KEY,value text)');const before=await schemaSnapshot(db);
  const failure=async()=>{
    await assert.rejects(select(),{code:'P0001',message:'Generated PostgreSQL write failure'});
    assert.equal(await control.revision(),1);
    assert.equal(await control.receipt(input.operationId),undefined);
    assert.deepEqual(await db.all('SELECT id FROM plugin_control_state WHERE item_id=$1',[input.operationId]),[]);
    assert.deepEqual(await db.all("SELECT value FROM runtime_state WHERE key='plugin-center-revision'"),[]);
    assert.deepEqual(await schemaSnapshot(db),before);
  };
  if(nested){
    await db.transaction(async tx=>{
      await tx.run("INSERT INTO generated_outer(key,value) VALUES('generated-before','before')");
      await failure();
      await tx.run("INSERT INTO generated_outer(key,value) VALUES('generated-after','after')");
    });
    assert.deepEqual(await db.all("SELECT value FROM generated_outer WHERE key LIKE 'generated-%' ORDER BY value"),[{value:'after'},{value:'before'}]);
  }else await failure();
  await restore();
  assert.equal(await select(),true);
  assert.equal(await control.revision(),2);
});

test('late plugin DDL failure rolls back the epoch installer and retries on the same handle',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'plugin_delivery',true);
});

test('outer rollback permits both plugin facades to repeat their first writes',async t=>{
  const {store,control,state,input,select}=await fixture(t);
  const write=async()=>{await state.compareAndSet('key',null,1);assert.equal(await select(),true);};
  const rollback=new Error('generated rollback');
  await assert.rejects(store.db.transaction(async()=>{await write();throw rollback;}),error=>error===rollback);
  assert.equal(await control.revision(),1);
  assert.equal(await control.receipt(input.operationId),undefined);
  assert.deepEqual(await state.list(),[]);
  await write();
  assert.equal(await control.revision(),2);
  assert.equal((await state.get('key'))?.value,1);
  assert.equal((await store.db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value,'8');
  assert.ok(Number.isFinite(await store.logicalBytes()));
});
