import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryLifecycle,defaultLifecycleSettings,projectMemoryLifecycleSettings,storedMemoryLifecycleSettings} from '../src/memory-lifecycle.js';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

async function fixture(t:TestContext){
  const directory=await mkdtemp(join(tmpdir(),'mote-memory-installation-'));
  const store=await openTestStore(directory);
  t.after(async()=>{await store.close();await rm(directory,{recursive:true,force:true});});
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('generated-history','retained')");
  return store;
}

const refusal={code:'P0001',message:'Generated PostgreSQL write failure'};
const rollback=new Error('generated rollback');
for(const nested of [false,true]){
  // Trigger-based projection installation moved into the epoch schema. Deny
  // its real lifecycle history index, including after creating the event table.
  test(`lifecycle history DDL rolls back and retries${nested?' within a caller transaction':''}`,async t=>{
    const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
    await checkInstallRetry(db,'memory_lifecycle_history',nested);
    assert.deepEqual(await db.all('SELECT * FROM memory_lifecycle_events'),[]);
  });

  test(`lifecycle projection failure preserves settings and unrelated state${nested?' inside a caller transaction':''}`,async t=>{
    const store=await fixture(t),{db}=store,lifecycle=new MemoryLifecycle(store,()=>false);
    const previous=structuredClone(defaultLifecycleSettings);previous.consolidation.enabled=false;
    try{
      await lifecycle.configure(previous);
      const restore=await rejectPgWrites(store,'runtime_state','UPDATE');
      const before=await schemaSnapshot(db);
      const failure=async()=>{
        await assert.rejects(lifecycle.configure(defaultLifecycleSettings),refusal);
        assert.equal(db.inTransaction,nested);
        assert.deepEqual(lifecycle.settings(),previous);
        assert.deepEqual(await storedMemoryLifecycleSettings(store),previous);
        assert.deepEqual(await schemaSnapshot(db),before);
        assert.equal((await db.get("SELECT value FROM runtime_state WHERE key='generated-history'"))?.value,'retained');
      };
      if(nested){
        await db.transaction(async tx=>{
          await tx.run("INSERT INTO runtime_state(key,value) VALUES('generated-caller','before')");
          await failure();
          await tx.run("INSERT INTO runtime_state(key,value) VALUES('generated-after','after')");
        });
        assert.deepEqual(await db.all("SELECT value FROM runtime_state WHERE key IN ('generated-caller','generated-after') ORDER BY value"),[{value:'after'},{value:'before'}]);
      }else await failure();
      await restore();
      await assert.rejects(db.transaction(async()=>{
        await lifecycle.configure(defaultLifecycleSettings);
        assert.deepEqual(await storedMemoryLifecycleSettings(store),defaultLifecycleSettings);
        assert.deepEqual(lifecycle.settings(),previous);
        throw rollback;
      }),error=>error===rollback);
      assert.deepEqual(await storedMemoryLifecycleSettings(store),previous);
      assert.deepEqual(lifecycle.settings(),previous);
      await lifecycle.configure(defaultLifecycleSettings);
      assert.deepEqual(await storedMemoryLifecycleSettings(store),defaultLifecycleSettings);
      assert.deepEqual(lifecycle.settings(),defaultLifecycleSettings);
    }finally{await lifecycle.close();}
  });
}

test('early lifecycle projection rolls back a refused first write and a successful caller write before retry',async t=>{
  const store=await fixture(t),{db}=store,before=await schemaSnapshot(db);
  const settings=structuredClone(defaultLifecycleSettings);settings.consolidation.enabled=false;
  const restore=await rejectPgWrites(store,'runtime_state');
  await assert.rejects(projectMemoryLifecycleSettings(store,settings),refusal);
  assert.deepEqual(await storedMemoryLifecycleSettings(store),defaultLifecycleSettings);
  await restore();
  await assert.rejects(db.transaction(async()=>{
    await projectMemoryLifecycleSettings(store,settings);
    assert.deepEqual(await storedMemoryLifecycleSettings(store),settings);
    throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(await storedMemoryLifecycleSettings(store),defaultLifecycleSettings);
  await projectMemoryLifecycleSettings(store,settings);
  assert.deepEqual(await storedMemoryLifecycleSettings(store),settings);
  assert.deepEqual(await schemaSnapshot(db),before);
  assert.equal(before.some(row=>row.name==='memory_lifecycle_effective'),false);
});

// Runtime activation no longer executes DDL against Memory and conversation
// tables. A projection must depend only on the preinstalled runtime state.
test('an early settings projection needs no Memory or conversation tables',async t=>{
  const store=await fixture(t),{db}=store;
  await db.transaction(async tx=>{
    await tx.exec('DROP TABLE memories, conversations CASCADE');
    const before=await schemaSnapshot(db);
    await projectMemoryLifecycleSettings(store,defaultLifecycleSettings);
    assert.deepEqual(await storedMemoryLifecycleSettings(store),defaultLifecycleSettings);
    assert.deepEqual(await schemaSnapshot(db),before);
  });
});
