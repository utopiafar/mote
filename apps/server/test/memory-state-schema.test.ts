import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {SourceStore} from '../src/sources.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {MemoryPhaseOutputs} from '../src/memory-phase-outputs.js';
import {MemoryInputAuthorization} from '../src/memory-input-authorization.js';

// The per-owner trigger dependencies have become FKs and a closed set of
// phase output kinds. Invalid parents and cross-owner writes fail natively.
test('phase drafts and input grants enforce their real storage boundaries',async t=>{
  const {db,close}=await createTestPgDatabase();t.after(close);
  const before=await schemaSnapshot(db);
  await assert.rejects(db.run("INSERT INTO memory_phase_drafts(id,item_id,kind) VALUES('draft','batch','memory_recipe_setting')"),{code:'23514'});
  await assert.rejects(db.run(`INSERT INTO memory_input_authorizations(source_id,input_key,scope,authorized,received_at)
    VALUES('missing','input','memory.default',true,now())`),{code:'23503'});
  assert.deepEqual(await schemaSnapshot(db),before);
  assert.equal(db.inTransaction,false);
});

for(const index of ['memory_phase_drafts_kind','memory_authorizations_capture'])test(`${index} failure preserves caller data and retries installation`,async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,index,true);
});

test('outer rollback permits original Memory state handles to consume real reinstalled tables and revoke their own grant',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-state-retry-')),store=await openTestStore(directory),engine=new ExecutionEngine(store),sources=new SourceStore(store);
 try{
  await sources.register({id:'generated-memory-state',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
  const capture=await sources.upsert('generated-memory-state',{externalId:'one',revision:'1',observedAt:'2026-11-17T00:00:00Z',kind:'message',layer:'original',text:'Generated authorized input'});
  const db=store.db,before=await schemaSnapshot(db);
  const phase=new MemoryPhaseOutputs(store,engine),authorization=new MemoryInputAuthorization(store,()=>true);
  const rollback=new Error('generated rollback');
  await assert.rejects(db.transaction(async tx=>{
    await tx.exec('DROP INDEX memory_authorizations_capture; DROP INDEX memory_phase_drafts_item');
    await installPgEpoch8Schema(db);
    await authorization.receive({sourceId:'generated-memory-state',inputKey:'one',captureId:capture.id});
    throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(await schemaSnapshot(db),before);
  assert.equal((await db.get('SELECT count(*) AS n FROM memory_input_authorizations'))!.n,0);
  await installPgEpoch8Schema(db);
  assert.equal(await phase.read('generated-absent','generated-input'),undefined);
  await db.transaction(()=>authorization.receive({sourceId:'generated-memory-state',inputKey:'one',captureId:capture.id}));
  assert.equal(await db.transaction(()=>authorization.claim('generated-memory-state','one','generated-job')),true);
  await authorization.assertClaimed({sourceId:'generated-memory-state',inputKey:'one',scope:'memory.default'},'generated-job');
  await authorization.forgetSource('generated-memory-state');await assert.rejects(async ()=>await authorization.assertClaimed({sourceId:'generated-memory-state',inputKey:'one',scope:'memory.default'},'generated-job'),/unavailable/);
  assert.equal((await store.db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value,'8');assert.deepEqual(await store.db.all('SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND contype=\'f\' AND NOT convalidated'),[]);
 }finally{await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});}
});
