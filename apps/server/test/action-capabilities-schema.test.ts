import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {ActionCapabilities} from '../src/plugins/action-capabilities.js';
import {SourceStore} from '../src/sources.js';
import type {Connections} from '../src/connections.js';

test('capability storage rolls back partial DDL and retries the four scoped kinds on the same database',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'plugin_control_state_kind',false);
  const kinds=['action_dev_cap','action_cap_grant','action_cap_draft','action_cap_cmd'];
  await db.run("INSERT INTO plugin_control_state(id,item_id,kind) SELECT k,'generated',k FROM unnest($1::text[]) k",[kinds]);
  assert.deepEqual((await db.all("SELECT kind FROM plugin_control_state ORDER BY kind")).map(row=>row.kind),kinds.sort());
  await assert.rejects(db.run("INSERT INTO plugin_control_state(id,item_id,kind) VALUES('wrong','generated','assistant_action_link')"),{code:'23514'});
});

test('capability receipt rolls back with its caller and survives repeated activation with exact metering',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-capability-schema-')),store=await openTestStore(directory);
  t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const inactive=new Proxy({} as Connections,{get(){throw new Error('Activation cannot use a connection');}});
  const open=()=>new ActionCapabilities(store,new SourceStore(store),inactive);
  const {db}=store,before=await schemaSnapshot(db);
  const write=()=>db.run(`INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text)
    VALUES('acc:generated-command','generated-command','action_cap_cmd','generated-fingerprint','{"generated":true}')`);
  const rollback=new Error('caller rollback');
  await assert.rejects(db.transaction(async()=>{
    open();await write();assert.equal(db.inTransaction,true);throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(await schemaSnapshot(db),before);
  open();assert.equal(db.inTransaction,false);
  assert.equal((await db.get("SELECT count(*) n FROM plugin_control_state WHERE kind='action_cap_cmd'"))!.n,0);
  await write();open();
  assert.deepEqual(await db.all("SELECT revision,content_text FROM plugin_control_state WHERE kind='action_cap_cmd'"),
    [{revision:'generated-fingerprint',content_text:'{"generated":true}'}]);
  const bytes=Number((await db.get("SELECT sum(pg_column_size(p)) AS bytes FROM plugin_control_state p"))!.bytes);
  assert.ok(bytes>0);assert.equal(await store.tableBytes('plugin_control_state'),bytes);
  assert.deepEqual(await schemaSnapshot(db),before);
});
