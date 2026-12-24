import test from 'node:test';
import assert from 'node:assert/strict';
import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import {checkInstallRetry} from './helpers/pg-catalog.js';

// Runtime selections moved into assistant_control_state. The Task parent and
// complete-or-absent model pin must still be enforced by PostgreSQL.
test('formal Task runtime ownership, complete selection and caller rollback survive reinstallation',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'tasks_operation',true);
  const marker=()=>db.run(`INSERT INTO assistant_control_state(id,item_id,kind,revision)
    VALUES('atr:generated-task','generated-task','assistant_task_runtime','generated-input-hash')`);
  await assert.rejects(marker(),{code:'23503'});
  await db.run(`INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash)
    VALUES('generated-task','op','assistant.task','waiting',1,'generated-request','generated-input-hash')`);
  await marker();
  const update=(value:Record<string,string>)=>db.run("UPDATE assistant_control_state SET metadata_json=$1 WHERE id='atr:generated-task'",[value]);
  await assert.rejects(update({profile_id:'incomplete-pin'}),{code:'23514'});
  assert.equal((await db.get("SELECT metadata_json->>'profile_id' AS profile FROM assistant_control_state WHERE id='atr:generated-task'"))!.profile,null);
  const pin={profile_id:'fixture',model_id:'generated',configuration_fingerprint:'generated-fingerprint'};
  await update(pin);
  assert.deepEqual((await db.get("SELECT metadata_json FROM assistant_control_state WHERE id='atr:generated-task'"))!.metadata_json,pin);
  await db.run("DELETE FROM task_records WHERE id='generated-task'");
  assert.equal(await db.get("SELECT id FROM assistant_control_state WHERE id='atr:generated-task'"),undefined);
});
