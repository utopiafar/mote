import test from 'node:test';
import assert from 'node:assert/strict';
import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';

// Legacy per-owner tables map to constrained scoped kinds. The file upload
// and its receipts still have an independently enforced parent relationship.
test('file processing rejects missing uploads and rolls media intent back with its caller',async t=>{
  const {db,close}=await createTestPgDatabase();t.after(close);
  const before=await schemaSnapshot(db);
  await assert.rejects(db.run("INSERT INTO file_parts(upload_id,idx,bytes,hash) VALUES('missing',0,1,'generated')"),{code:'23503'});
  const controls=['file_diarization_override','file_semantic_withdrawal','file_semantic_call','media_execution_call'];
  for(const kind of controls)await db.run("INSERT INTO file_control_state(id,item_id,kind) VALUES($1,'fixture',$1)",[kind]);
  await db.run("INSERT INTO item_outputs(id,item_id,kind) VALUES('summary','fixture','file_summary_page')");
  await assert.rejects(db.run("INSERT INTO file_control_state(id,item_id,kind) VALUES('summary','fixture','file_summary_page')"),{code:'23514'});
  const write=()=>db.run("INSERT INTO file_control_state(id,item_id,kind) VALUES('intent','fixture','media_model_intent')");
  const rollback=new Error('generated rollback');
  await assert.rejects(db.transaction(async()=>{await write();throw rollback;}),error=>error===rollback);
  assert.equal(await db.get("SELECT id FROM file_control_state WHERE id='intent'"),undefined);
  await write();
  assert.deepEqual((await db.all('SELECT kind FROM file_control_state ORDER BY kind')).map(row=>row.kind),[...controls,'media_model_intent'].sort());
  assert.deepEqual(await schemaSnapshot(db),before);
});

test('late file owner index failure restores the whole epoch and permits retry',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'file_version_identity',false);
});

test('epoch 8 keeps imports and attribution independent of retired staging tables',async t=>{
  const {db,close}=await createTestPgDatabase();t.after(close);
  const names=new Set((await schemaSnapshot(db)).map(row=>row.name));
  for(const name of ['import_uploads','import_upload_parts','image_intake_overrides','import_owner_declarations','capture_import_declarations',
    'file_diarization_overrides','file_summary_pages','file_semantic_withdrawals','file_semantic_calls','media_execution_instance','media_execution_calls','media_execution_pending','media_model_intents']){
    assert.equal(names.has(name),false,name);
  }
  for(const name of ['context_annotations','import_create_requests','file_control_state','file_parts','item_outputs'])assert.ok(names.has(name),name);
});
