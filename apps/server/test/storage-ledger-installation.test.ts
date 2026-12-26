import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {StorageLedger} from '../src/storage-ledger.js';
import {vaultStorageMeters} from '../src/vault-storage-meters.js';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {schemaSnapshot} from './helpers/pg-catalog.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import type {PgDatabase} from '../src/pg-database.js';

async function noShadowObjects(db:PgDatabase){
  assert.deepEqual(await db.all(`SELECT relname FROM pg_class WHERE relnamespace=current_schema()::regnamespace
    AND relname IN ('storage_ledger','storage_ledger_meters')`),[]);
  assert.deepEqual(await db.all(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'ledger_%'`),[]);
}

// The PG ledger registers table owners in memory. It has no DDL stage, shadow
// rows or per-write triggers. The byte oracle is the native committed row.
test('registering Vault meters is independent of installation and measures real rows on demand',async t=>{
  const {db,close}=await createTestPgDatabase();t.after(close);
  const before=await schemaSnapshot(db),ledger=new StorageLedger(db);
  assert.equal(await ledger.bytes(),0);
  ledger.registerAll(vaultStorageMeters);
  assert.deepEqual(await schemaSnapshot(db),before);
  await noShadowObjects(db);
  const total=await ledger.bytes();
  await db.run("INSERT INTO runtime_state(key,value) VALUES('generated-ledger','generated-value')");
  assert.ok(await ledger.bytes()>total);
  assert.equal(await ledger.tableBytes('runtime_state'),(await db.get('SELECT sum(pg_column_size(r))::bigint n FROM runtime_state r'))!.n);
});

// Epoch 8 refuses legacy directories before schema installation (backend-epoch).
// On a PG reopen the meter must rebuild from durable rows without replaying
// history or installing any of the retired SQLite accounting machinery.
test('reopening a Vault remeasures committed items with no legacy ledger triggers',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mote-ledger-open-'));
  let store=await openTestStore(directory);
  t.after(async()=>{await store.close();await rm(directory,{recursive:true,force:true});});
  const before=await store.logicalBytes(),id=randomUUID();
  await store.ingest({id,deviceId:'generated-ledger',deviceName:'Generated ledger',platform:'import',capturedAt:new Date().toISOString(),
    source:'note',durationMs:0,ocrText:'Generated metered note'});
  const bytes=await store.tableBytes('items');
  assert.ok(bytes>0);assert.ok(await store.logicalBytes()>before);
  assert.equal(bytes,(await store.db.get('SELECT pg_column_size(i) AS bytes FROM items i WHERE id=$1',[id]))!.bytes);
  await store.close();
  store=await openTestStore(directory);
  assert.equal(await store.tableBytes('items'),bytes);
  await noShadowObjects(store.db);
});

test('a failed post-install stage rolls back the schema and measurements and retries on the same handle',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  const ledger=new StorageLedger(db);ledger.registerAll(vaultStorageMeters);
  const before=await schemaSnapshot(db);
  await db.transaction(async()=>{
    const failure=new Error('generated ledger tail failure');
    await assert.rejects(db.transaction(async tx=>{
      await installPgEpoch8Schema(db);
      await tx.exec('CREATE TABLE generated_half_install(id text)');
      assert.ok(await ledger.bytes()>0);
      throw failure;
    }),error=>error===failure);
    assert.equal(db.inTransaction,true);
    assert.deepEqual(await schemaSnapshot(db),before);
    assert.equal(await ledger.bytes(),0);
    await installPgEpoch8Schema(db);
    assert.ok(await ledger.bytes()>0);
  });
  assert.equal(db.inTransaction,false);
  await noShadowObjects(db);
});
