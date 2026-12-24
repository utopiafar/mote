import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {Conversations} from '../src/conversations.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';

test('late assistant turn index failure rolls chat storage back and leaves its parent installer usable',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'assistant_task_turn',false);
});

test('conversation identity and accepted messages survive failed installation and retry on an active Store',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-chat-schema-')),store=await openTestStore(directory);
  const engine=new ExecutionEngine(store),conversations=new Conversations(store);
  t.after(async()=>{await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  const conversation=await conversations.create();
  const message=await conversations.receive({conversationId:conversation.id,question:'Generated stored owner text'});
  const {db}=store,before=await schemaSnapshot(db);
  await assert.rejects(db.transaction(async tx=>{
    await tx.exec('ALTER TABLE conversation_turns RENAME COLUMN steering_target TO generated_missing; DROP INDEX conversation_steering');
    await installPgEpoch8Schema(db);
  }),{code:'42703'});
  assert.deepEqual(await schemaSnapshot(db),before);
  assert.equal(engine.closed,false);assert.equal(db.inTransaction,false);
  await installPgEpoch8Schema(db);
  assert.deepEqual(await schemaSnapshot(db),before);
  const retained=await conversations.message(message.id);
  assert.equal(retained.question,'Generated stored owner text');
  assert.equal(retained.status,'accepted');
  assert.equal(engine.closed,false);
});

test('conversation and query schema installation keeps the outer transaction and preserves retained JSONB',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  const before=await schemaSnapshot(db),rollback=new Error('generated caller rollback');
  const insert=(id:string)=>db.run("INSERT INTO query_runs(id,request_hash,json) VALUES($1,'generated-hash',$2)",[id,{generated:true}]);
  await assert.rejects(db.transaction(async()=>{
    await installPgEpoch8Schema(db);assert.equal(db.inTransaction,true);
    await insert('generated-rollback');throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(await schemaSnapshot(db),before);
  await installPgEpoch8Schema(db);assert.equal(db.inTransaction,false);
  assert.equal((await db.get('SELECT count(*) n FROM query_runs'))!.n,0);
  await insert('generated-retained');await installPgEpoch8Schema(db);
  assert.deepEqual((await db.get("SELECT json FROM query_runs WHERE id='generated-retained'"))!.json,{generated:true});
});
