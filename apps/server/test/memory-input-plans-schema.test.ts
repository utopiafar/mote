import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {MemoryInputPlans} from '../src/memory-input-plans.js';

for(const nested of [false,true])test(`input-plan index failure preserves the ${nested?'caller savepoint':'empty database'} and retry installs its job FK`,async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'memory_input_material',nested);
  assert.deepEqual(await db.all(`SELECT confrelid::regclass::text AS parent,confdeltype AS action
    FROM pg_constraint WHERE conrelid='memory_input_plans'::regclass AND contype='f'`),[{parent:'memory_jobs',action:'c'}]);
  await assert.rejects(db.run("INSERT INTO memory_input_plans(id,job_id,material_id,json) VALUES('plan','missing','generated','{}')"),{code:'23503'});
  assert.equal((await db.get("SELECT to_regclass('material_heads') AS legacy"))!.legacy,null);
  assert.equal((await db.get('SELECT count(*) n FROM memory_jobs'))!.n,0);
});

test('input plans retry a failed read on the same Store without consuming an outer savepoint or creating Materials',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-plan-schema-')),store=await openTestStore(directory);
  t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const {db}=store,plans=new MemoryInputPlans(store),before=await schemaSnapshot(db);
  await db.transaction(async tx=>{
    await tx.run("INSERT INTO runtime_state VALUES('generated_outer','retained')");
    await assert.rejects(db.transaction(async inner=>{
      await inner.exec('ALTER TABLE memory_input_plans RENAME TO generated_unavailable');
      await plans.list('generated-job');
    }),{code:'42P01'});
    assert.equal(db.inTransaction,true);
    assert.deepEqual(await plans.list('generated-job'),[]);
    assert.equal(await plans.get('missing'),undefined);
    assert.equal((await tx.get("SELECT value FROM runtime_state WHERE key='generated_outer'"))!.value,'retained');
  });
  assert.deepEqual(await new MemoryInputPlans(store).list('generated-job'),[]);
  assert.equal((await db.get("SELECT count(*) n FROM material_state"))!.n,0);
  assert.deepEqual(await schemaSnapshot(db),before);
});
