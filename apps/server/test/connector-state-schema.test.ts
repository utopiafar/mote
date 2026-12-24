import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {gmailSyncState} from '../src/connectors/gmail-state.js';
import {larkDocumentState} from '../src/connectors/lark-state.js';
import {mcpImportState} from '../src/connectors/mcp-import-state.js';
import {recordingState} from '../src/connectors/recording-state.js';
import {ArchivedFileStore} from '../src/archived-files.js';

// Activation no longer installs connector tables. Exercise namespace isolation
// with identical keys before any archive or sync host has been constructed.
test('early recording media is independent of source sync and connector namespaces',async t=>{
  const {db,close}=await createTestPgDatabase();t.after(close);
  const before=await schemaSnapshot(db);
  for(const name of ['recording_media','recording_exports','recording_cursors','gmail_sync_members','lark_document_sync','mcp_import_manifests','source_connections']){
    assert.equal(before.some(row=>row.name===name),false,name);
  }
  await db.run("INSERT INTO connector_sync_state(id,item_id,kind) VALUES('recording','generated','recording_media')");
  const gmail=gmailSyncState({db}),lark=larkDocumentState({db},'account','generated','scope'),mcp=mcpImportState({db});
  await gmail.touchMember('generated','same','epoch');
  assert.equal(await lark.get('same'),undefined);assert.equal(await mcp.members('generated','same'),undefined);
  await lark.set('same',{provider:'generated'});await mcp.save('generated','same','generated members');
  assert.deepEqual(await gmail.staleMembers('generated','new'),['same']);
  assert.deepEqual(await lark.get('same'),{provider:'generated'});
  assert.equal(await mcp.members('generated','same'),'generated members');
  assert.deepEqual(await db.all("SELECT kind FROM connector_sync_state"),[{kind:'recording_media'}]);
  assert.deepEqual(await schemaSnapshot(db),before);
});

for(const nested of [false,true])test(`recording cursor retains its epoch across ${nested?'savepoint':'transaction'} rollback and native installation retry`,async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'connector_received',nested);
  const directory=mkdtempSync(join(tmpdir(),'mote-recording-state-')),store=await openTestStore(directory);
  t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const open=()=>recordingState(store,new ArchivedFileStore(store));
  const state=open(),before=await schemaSnapshot(store.db);
  await state.advanceCursor('generated-source','epoch-one','2026-11-17T00:00:00Z',123);
  assert.equal((await state.cursor('generated-source','epoch-one'))?.full_at,123);
  const rollback=new Error('generated rollback');
  const fail=()=>assert.rejects(store.db.transaction(async()=>{
    await state.advanceCursor('generated-source','epoch-two','2026-11-18T00:00:00Z',0);
    assert.equal((await state.cursor('generated-source','epoch-two'))?.full_at,0);
    throw rollback;
  }),error=>error===rollback);
  if(nested)await store.db.transaction(fail);else await fail();
  assert.equal(await state.cursor('generated-source','epoch-two'),undefined);
  assert.equal((await open().cursor('generated-source','epoch-one'))?.full_at,123);
  assert.deepEqual(await schemaSnapshot(store.db),before);
});
