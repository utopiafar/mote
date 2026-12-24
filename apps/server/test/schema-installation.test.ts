import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {StoreError} from '../src/store-error.js';
import {ALL_SCOPES} from '../src/projection-scopes.js';
import {installPgEpoch8Schema,listInstalledPgTables} from '../src/pg-schema.js';
import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import {schemaSnapshot} from './helpers/pg-catalog.js';

async function empty(t:TestContext){
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  assert.deepEqual(await listInstalledPgTables(db),[]);
  await db.exec("CREATE TABLE generated_existing(value text); INSERT INTO generated_existing VALUES('retained')");
  return db;
}

// The optional per-owner SQLite plan no longer exists. Race two real first
// opens and verify the complete dependency order, unique seeds and retry.
test('concurrent first installs publish a complete schema and one seed per projection',async t=>{
  const db=await empty(t);
  await Promise.all([installPgEpoch8Schema(db),installPgEpoch8Schema(db)]);
  const before=await schemaSnapshot(db);
  const names=await listInstalledPgTables(db);
  for(const name of ['items','item_chunks','assets','jobs','task_records','model_usage'])assert.ok(names.includes(name),name);
  assert.deepEqual((await db.all('SELECT name FROM projection_revisions ORDER BY name')).map(r=>r.name),[...ALL_SCOPES].sort());
  assert.deepEqual(await db.all('SELECT key,value FROM runtime_state ORDER BY key'),[
    {key:'backend_epoch',value:'8'},{key:'schema_version',value:'8'},
  ]);
  assert.deepEqual(await db.all("SELECT conname FROM pg_constraint WHERE connamespace='public'::regnamespace AND NOT convalidated"),[]);
  await installPgEpoch8Schema(db);
  assert.deepEqual(await schemaSnapshot(db),before);
});

for(const nested of [false,true])test(`late native DDL failure rolls back ${nested?'only the installer savepoint':'all installer writes'} and permits retry`,async t=>{
  const db=await empty(t);
  // Auxiliary indexes are built after all domain tables.
  await db.exec("CREATE TABLE model_usage(marker text); INSERT INTO model_usage VALUES('existing')");
  const before=await schemaSnapshot(db);
  const attempt=async()=>{
    await assert.rejects(installPgEpoch8Schema(db),{code:'42703'});
    assert.equal(db.inTransaction,nested);
    assert.deepEqual(await schemaSnapshot(db),before);
    assert.deepEqual(await db.get('SELECT * FROM model_usage'),{marker:'existing'});
    assert.deepEqual(await db.get('SELECT * FROM generated_existing'),{value:'retained'});
    await db.run("INSERT INTO generated_existing VALUES('after')");
  };
  if(nested)await db.transaction(attempt);else await attempt();
  assert.equal(db.inTransaction,false);
  assert.deepEqual(await db.get('SELECT count(*) n FROM generated_existing'),{n:2});
  await db.exec('DROP TABLE model_usage');
  await installPgEpoch8Schema(db);
  assert.deepEqual(await db.get('SELECT count(*) n FROM assets'),{n:0});
  assert.ok(await db.get("SELECT 1 FROM pg_indexes WHERE tablename='items' AND indexdef LIKE '%gin_trgm_ops%'"));
  assert.deepEqual(await db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"),{value:'8'});
});

test('caller rollback removes the successful install and its extension and allows another first open',async t=>{
  const db=await empty(t),before=await schemaSnapshot(db);
  const extensions=()=>db.all('SELECT extname FROM pg_extension ORDER BY extname'),original=await extensions();
  await assert.rejects(db.transaction(async tx=>{
    await installPgEpoch8Schema(db);
    assert.equal(db.inTransaction,true);
    assert.deepEqual(await tx.get('SELECT count(*) n FROM assets'),{n:0});
    assert.ok(await tx.get("SELECT 1 FROM pg_extension WHERE extname='pg_trgm'"));
    throw Error('generated caller rollback');
  }),/generated caller rollback/);
  assert.deepEqual(await schemaSnapshot(db),before);
  assert.deepEqual(await extensions(),original);
  await installPgEpoch8Schema(db);
  assert.deepEqual(await db.get('SELECT * FROM generated_existing'),{value:'retained'});
  assert.deepEqual(await db.get('SELECT count(*) n FROM assets'),{n:0});
});

// Raise PostgreSQL disk_full on the last seed, without consuming host disk.
// Exercise the native SQLSTATE, 507 normalization and rejection identity.
for(const nested of [false,true])test(`PostgreSQL disk_full retains its 507 cause across ${nested?'outer':'installer'} rollback`,async t=>{
  const db=await empty(t);
  await db.exec(`
    CREATE TABLE runtime_state(key text PRIMARY KEY,value text NOT NULL,updated_at timestamptz DEFAULT now());
    CREATE FUNCTION generated_full() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'generated disk full' USING ERRCODE='53100'; END $$;
    CREATE TRIGGER generated_full BEFORE INSERT ON runtime_state FOR EACH ROW
      WHEN (new.key='schema_version') EXECUTE FUNCTION generated_full()`);
  const before=await schemaSnapshot(db);
  let original:unknown;
  const run=async()=>{
    if(nested)await db.run("UPDATE generated_existing SET value='pending'");
    try{await installPgEpoch8Schema(db);}catch(error){original=error;throw error;}
  };
  await assert.rejects(nested?db.transaction(run):run(),error=>{
    assert.equal(error,original);assert.ok(error instanceof StoreError);
    assert.equal(error.statusCode,507);assert.equal((error.cause as {code:string}).code,'53100');
    return true;
  });
  assert.equal(db.inTransaction,false);
  assert.deepEqual(await schemaSnapshot(db),before);
  assert.deepEqual(await db.all('SELECT * FROM runtime_state'),[]);
  assert.deepEqual(await db.get('SELECT * FROM generated_existing'),{value:'retained'});
  await db.exec('DROP TRIGGER generated_full ON runtime_state; DROP FUNCTION generated_full()');
  await installPgEpoch8Schema(db);
  assert.deepEqual(await db.get('SELECT count(*) n FROM runtime_state'),{n:2});
});
