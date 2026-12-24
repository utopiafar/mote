import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {OwnerQuestions} from '../src/owner-questions.js';
import type {OwnerQuestionCreate,OwnerQuestionProvider} from '../src/owner-question-contract.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';

test('a late owner-question index failure rolls back to the caller savepoint and permits retry',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'questions_material',true);
});

test('a question created after a rolled-back installation remains readable on the same Store',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-owner-questions-install-')),store=await openTestStore(directory);
  t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const {db}=store,before=await schemaSnapshot(db);
  await db.transaction(async tx=>{
    await tx.exec('DROP INDEX questions_work');
    const failure=new Error('Generated late owner-question installation failure');
    await assert.rejects(db.transaction(async()=>{
      await installPgEpoch8Schema(db);throw failure;
    }),error=>error===failure);
    assert.equal(db.inTransaction,true);
    assert.equal((await tx.get("SELECT to_regclass('questions_work') AS idx"))!.idx,null);
    await installPgEpoch8Schema(db);
  });
  assert.deepEqual(await schemaSnapshot(db),before);
  const questions=new OwnerQuestions(store);
  const provider:OwnerQuestionProvider={id:'fixture.schema-retry',version:'1',installationEpoch:'retry-install',validate:()=>true,answer:()=>({kind:'continued',continuationId:'retry:once'})};
  await questions.register(provider);
  const input:OwnerQuestionCreate={key:'retry-current',operationId:'retry:work',workId:'retry-work',title:'Generated retry question',prompt:'Confirm the retried schema.',evidence:[],choices:[],dependencyIds:[]};
  const question=await questions.create(provider,input);
  assert.equal((await questions.get(question.id)).prompt,input.prompt);
  assert.equal((await db.get("SELECT count(*) n FROM owner_questions"))!.n,1);
});
