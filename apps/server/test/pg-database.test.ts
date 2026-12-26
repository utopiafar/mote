import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createTestPgDatabase} from './helpers/pg-test-harness.js';

// FTS5's private rowids have no PostgreSQL analogue. Exercise the same
// indexed deletes with explicit large keys and verify INSERT/DELETE RETURNING.
test('trigram maintenance preserves exact large keys and ordinary mutation counts',async t=>{
  const {db,close}=await createTestPgDatabase();t.after(close);
  await db.exec(`
    CREATE TABLE fixture_search(id bigint PRIMARY KEY, body text);
    CREATE INDEX fixture_trigrams ON fixture_search USING gin(body gin_trgm_ops);
    INSERT INTO fixture_search SELECT 9007199254740991::bigint+n,'Generated searchable fixture '||n FROM generate_series(1,3000) n;
    CREATE TABLE fixture_state(id bigint PRIMARY KEY,state text);
    INSERT INTO fixture_state VALUES(1,'queued')`);
  for(const id of [9007199254740992n,9007199254740993n]){
    const deleted=await db.query('DELETE FROM fixture_search WHERE id=$1 RETURNING id',[id]);
    assert.deepEqual(deleted,{rowCount:1,rows:[{id}]});
  }
  assert.deepEqual(await db.get("SELECT count(*) n FROM fixture_search WHERE body ILIKE '%searchable fixture%'"),{n:2998});
  assert.equal((await db.run("UPDATE fixture_state SET state='failed' WHERE id=$1",[1])).changes,1);
  assert.equal((await db.run("UPDATE fixture_state SET state='failed' WHERE id=$1",[999])).changes,0);
  const sql='UPDATE fixture_state SET state=$1 WHERE id=1 RETURNING id,state';
  assert.equal((await db.run(sql,['succeeded'])).changes,1);
  assert.deepEqual(await db.get(sql,['waiting']),{id:1,state:'waiting'});
  assert.equal((await db.get('SELECT id FROM fixture_state'))!.id,1);
  assert.deepEqual(await db.all('SELECT id FROM fixture_state'),[{id:1}]);
});

test('RETURNING and aggregates preserve both safe integer boundaries across unique violations',async t=>{
  const {db,close}=await createTestPgDatabase({max:1});t.after(close);
  await db.exec('CREATE TABLE fixture(id bigint PRIMARY KEY, value integer UNIQUE)');
  const sql='INSERT INTO fixture VALUES($1,$2) RETURNING id,value';
  const min=Number.MIN_SAFE_INTEGER,max=Number.MAX_SAFE_INTEGER;
  for(const [value,id] of [BigInt(min)-1n,min,max,BigInt(max)+1n].entries()){
    assert.deepEqual(await db.query(sql,[id,value]),{rows:[{id,value}],rowCount:1});
  }
  await assert.rejects(db.run(sql,[1,0]),{code:'23505'});
  assert.deepEqual(await db.get(sql,[1,10]),{id:1,value:10});
  assert.equal((await db.run(sql,[2,11])).changes,1);
  await assert.rejects(db.get(sql,[3,11]),{code:'23505'});
  assert.deepEqual(await db.get(sql,[3n,12]),{id:3,value:12});
  assert.equal((await db.run(sql,[4,13])).changes,1);
  assert.deepEqual(await db.get(sql,[5,14]),{id:5,value:14});
  assert.equal((await db.run('UPDATE fixture SET value=$2 WHERE id=$1',[5,15])).changes,1);
  assert.deepEqual(await db.get('SELECT min(id) lo,max(id) hi FROM fixture'),{lo:BigInt(min)-1n,hi:BigInt(max)+1n});
});

// The SQLite statement LRU and mutable read mode are gone. Unnamed pg
// queries must not accumulate plans or share mutable results on pool reuse.
test('one backend isolates repeated, nested and concurrent reads across savepoints and DDL',async t=>{
  const {db,close}=await createTestPgDatabase({max:1});t.after(close);
  await db.exec(`CREATE TEMP TABLE fixture_items(id bigint PRIMARY KEY,label text);
    INSERT INTO fixture_items SELECT n,'item-'||n FROM generate_series(1,5) n`);
  const session=await db.get('SELECT pg_backend_pid() pid');
  const sql='SELECT * FROM fixture_items WHERE id=$1';
  const [one,two]=await Promise.all([db.all(sql,[1]),db.all(sql,[1])]);
  assert.notEqual(one[0],two[0]);
  one[0].label='changed';
  assert.deepEqual(two,[{id:1,label:'item-1'}]);
  const nested='SELECT id FROM fixture_items WHERE id<=2 ORDER BY id';
  await db.transaction(async tx=>{
    await db.transaction(async child=>{
      assert.deepEqual(await child.get(sql,[1n]),{id:1,label:'item-1'});
    });
    for(const read of [tx,db]){
      const pairs=[];
      for(const a of await tx.all(nested))for(const b of await read.all(nested))pairs.push([a.id,b.id]);
      assert.deepEqual(pairs,[[1,1],[1,2],[2,1],[2,2]]);
    }
  });
  await db.exec('ALTER TABLE fixture_items ADD COLUMN note text');
  assert.deepEqual(await db.get(sql,[1]),{id:1,label:'item-1',note:null});
  const payload='a'.repeat(9000);
  for(let i=0;i<2;i++)assert.deepEqual(await db.get(`SELECT '${payload}' AS payload`),{payload});
  for(let marker=0;marker<=520;marker++)assert.deepEqual(await db.get(`SELECT ${marker} AS marker`),{marker});
  assert.deepEqual(await db.get('SELECT pg_backend_pid() pid'),session);
  assert.deepEqual(await db.all('SELECT name FROM pg_prepared_statements'),[]);
});

test('an explicitly named read reuses only its plan and observes changes across commit and rollback',async t=>{
  const {db,close}=await createTestPgDatabase({max:1});t.after(close);
  await db.exec('CREATE TABLE generated_scope(id text PRIMARY KEY, allowed boolean)');
  await db.run("INSERT INTO generated_scope VALUES('first',true),('second',true)");
  const read=(id:string)=>db.all('SELECT id FROM generated_scope WHERE id=$1 AND allowed',[id],'generated_scope_read');
  for(let i=0;i<12;i++)assert.deepEqual(await read('first'),[{id:'first'}]);
  await assert.rejects(db.transaction(async tx=>{
    await tx.run("UPDATE generated_scope SET allowed=false WHERE id='first'");
    assert.deepEqual(await read('first'),[]);
    assert.deepEqual(await read('second'),[{id:'second'}]);
    throw Error('generated rollback');
  }),/generated rollback/);
  assert.deepEqual(await read('first'),[{id:'first'}]);
  await db.run("UPDATE generated_scope SET allowed=false WHERE id='first'");
  assert.deepEqual(await read('first'),[]);
  assert.deepEqual(await db.all('SELECT name FROM pg_prepared_statements'),[{name:'generated_scope_read'}]);
});
