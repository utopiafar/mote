import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {TodoStore} from '../src/todos.js';
import {createAssistantActions} from '../src/assistant-actions.js';

test('assistant Action links require the native assistant owner and late DDL rolls back before retry',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'assistant_control_state_kind',true);
  const names=new Set((await schemaSnapshot(db)).map(row=>row.name));
  assert.ok(names.has('action_proposals'));assert.ok(names.has('assistant_control_state'));
  assert.equal(names.has('assistant_action_links'),false);
  assert.equal(names.has('storage_ledger_meters'),false);
});

test('assistant Action link activation preserves caller ownership and meters only committed links',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-assistant-link-schema-')),store=await openTestStore(directory);
  t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const inactive=new Proxy({},{get(){throw Error('Link installation must not activate a runtime port');}});
  type Args=Parameters<typeof createAssistantActions>;
  const todos=new TodoStore(store),open=()=>createAssistantActions(store,inactive as Args[1],inactive as Args[2],todos,inactive as Args[4]);
  const {db}=store,before=await schemaSnapshot(db);
  const bytes=()=>store.tableBytes('assistant_control_state');
  const original=await bytes();
  const insert=()=>db.run(`INSERT INTO assistant_control_state(id,item_id,kind,revision,content_text,metadata_json)
    VALUES('aal:generated-task:0','generated-task','assistant_action_link','0','generated-proposal','{"matter_id":"fixture"}')`);
  const rollback=new Error('generated rollback');
  await assert.rejects(db.transaction(async()=>{
    open();await insert();assert.ok(await bytes()>original);
    assert.equal(db.inTransaction,true);throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(await schemaSnapshot(db),before);assert.equal(await bytes(),original);
  open();await insert();
  const delta=Number((await db.get("SELECT pg_column_size(a) n FROM assistant_control_state a WHERE kind='assistant_action_link'"))!.n);
  assert.ok(delta>0);open();
  assert.equal(await bytes(),original+delta);assert.equal(db.inTransaction,false);
  assert.deepEqual(await schemaSnapshot(db),before);
});
