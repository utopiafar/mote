import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {StoreDatabase} from '../src/sqlite-database.js';

function index(db:DatabaseSync){
 db.exec("CREATE VIRTUAL TABLE fixture_fts USING fts5(text,content='',contentless_delete=1,tokenize='trigram'); CREATE TABLE fixture_state(id INTEGER PRIMARY KEY,state TEXT); INSERT INTO fixture_state VALUES(1,'waiting')");
 const insert=db.prepare('INSERT INTO fixture_fts(rowid,text) VALUES(?,?)');
 for(let i=1;i<=3000;i++)insert.run(i,'Generated searchable fixture '+i);
}

test('store writes preserve FTS internal rowids without changing ordinary query and receipt numbers',()=>{
 const db=new StoreDatabase(':memory:');
 try{
  index(db);
  const update=db.prepare("UPDATE fixture_state SET state='failed' WHERE id=?"),remove=db.prepare('DELETE FROM fixture_fts WHERE rowid=?');
  remove.run(1);const deleted=remove.run(2);
  assert.equal(deleted.changes,1);assert.equal(typeof deleted.lastInsertRowid,'bigint');
  assert.ok(deleted.lastInsertRowid>BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(update.run(1).changes,1);assert.equal(update.run(999).changes,0);
  const returning=db.prepare('UPDATE fixture_state SET state=? WHERE id=1 RETURNING id,state');
  assert.equal(returning.run('succeeded').changes,1);
  assert.deepEqual({...returning.get('waiting')},{id:1,state:'waiting'});
  const query=db.prepare('SELECT id FROM fixture_state');
  assert.equal(query.get()!.id,1);assert.equal(query.all()[0]!.id,1);assert.equal([...query.iterate()][0]!.id,1);
 }finally{db.close();}
});

test('write receipts retain exact integer boundaries and explicit BigInt reads survive success and errors',()=>{
 const db=new StoreDatabase(':memory:');
 try{
  db.exec('CREATE TABLE fixture(id INTEGER PRIMARY KEY,value INTEGER UNIQUE)');
  const statement=db.prepare('INSERT INTO fixture VALUES(?,?) RETURNING id,value');
  for(const [i,id] of [BigInt(Number.MIN_SAFE_INTEGER)-1n,BigInt(Number.MIN_SAFE_INTEGER),BigInt(Number.MAX_SAFE_INTEGER),BigInt(Number.MAX_SAFE_INTEGER)+1n].entries()){
   const receipt=statement.run(id,i);
   assert.equal(receipt.changes,1);
   assert.equal(receipt.lastInsertRowid,i===1||i===2?Number(id):id);
  }
  assert.throws(()=>statement.run(1,0),/UNIQUE constraint/);
  assert.equal(statement.get(1,10)!.value,10);
  statement.setReadBigInts(true);
  assert.equal(statement.run(2,11).changes,1n);
  assert.throws(()=>statement.run(3,11),/UNIQUE constraint/);
  assert.equal(statement.get(3,12)!.id,3n);
  statement.setReadBigInts(false);
  assert.equal(statement.run(4,13).changes,1);
  assert.equal(statement.get(5,14)!.id,5);
  const named=db.prepare('UPDATE fixture SET value=$value WHERE id=$id');
  assert.equal(named.run({id:5,value:15}).changes,1);
  assert.throws(()=>db.prepare('SELECT max(id) id FROM fixture').get(),{code:'ERR_OUT_OF_RANGE'},'query overflow remains explicit');
 }finally{db.close();}
});

test('statement LRU cache reuses compiled statements, isolates handles/BigInt/nested iterators, and clears on DDL only',t=>{
 const db=new StoreDatabase(':memory:');
 let nativePrepares=0;
 const origPrepare=DatabaseSync.prototype.prepare;
 t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
  if(this===db)nativePrepares++;
  return origPrepare.call(this,sql);
 });
 try{
  db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY,label TEXT)');
  const insert=db.prepare('INSERT INTO items(id,label) VALUES(?,?)');
  for(let i=1;i<=5;i++)insert.run(i,'item-'+i);

  const selectSql='SELECT id,label FROM items WHERE id=?';
  const beforeSelect=nativePrepares;
  const first=db.prepare(selectSql);
  assert.equal(nativePrepares,beforeSelect+1,'first prepare compiles statement');
  const second=db.prepare(selectSql);
  assert.equal(nativePrepares,beforeSelect+1,'identical SQL should hit statement LRU cache');
  assert.notEqual(first,second,'each prepare returns an isolated handle facade');

  // Monkey-patching one handle must not leak onto subsequent handles.
  let patchedCalls=0;
  const origAll=first.all;
  first.all=((...args:Parameters<typeof origAll>)=>{patchedCalls++;return origAll(...args);}) as typeof origAll;
  assert.equal(first.all(1).length,1);
  assert.equal(second.all(1).length,1);
  assert.equal(patchedCalls,1,'handle mutations must stay isolated per prepare() call');

  // Transactions must not flush cached statements.
  db.exec('BEGIN');
  db.exec('SAVEPOINT sp1');
  db.exec('RELEASE sp1');
  db.exec('COMMIT');
  db.prepare(selectSql).get(1);
  assert.equal(nativePrepares,beforeSelect+1,'transactions should preserve cached statements');

  // setReadBigInts forks a dedicated statement without affecting shared cache.
  first.setReadBigInts(true);
  assert.equal(nativePrepares,beforeSelect+2,'setReadBigInts should allocate a dedicated statement');
  assert.equal(first.get(1)!.id,1n);
  const fresh=db.prepare(selectSql);
  assert.equal(nativePrepares,beforeSelect+2,'shared cached statement remains usable in default numeric mode');
  assert.equal(fresh.get(1)!.id,1,'new handle should stay in default numeric mode');

  // Nested iteration over the same SQL (both via prepare and same handle) stays isolated.
  const iterSql='SELECT id FROM items ORDER BY id';
  const pairs:Array<[number,number]>=[];
  const outerStmt=db.prepare(iterSql);
  for(const outer of outerStmt.iterate()){
   for(const inner of db.prepare(iterSql).iterate()){
    if(Number(outer.id)<=2&&Number(inner.id)<=2)pairs.push([Number(outer.id),Number(inner.id)]);
   }
  }
  assert.deepEqual(pairs,[[1,1],[1,2],[2,1],[2,2]]);

  const sameRefPairs:Array<[number,number]>=[];
  for(const outer of outerStmt.iterate()){
   for(const inner of outerStmt.iterate()){
    if(Number(outer.id)<=2&&Number(inner.id)<=2)sameRefPairs.push([Number(outer.id),Number(inner.id)]);
   }
  }
  assert.deepEqual(sameRefPairs,[[1,1],[1,2],[2,1],[2,2]]);

  // Schema-changing DDL clears cached statements.
  const beforeDdl=nativePrepares;
  db.exec('ALTER TABLE items ADD COLUMN note TEXT');
  db.prepare(selectSql).get(1);
  assert.equal(nativePrepares,beforeDdl+1,'DDL should invalidate cached statements');

  // Oversized SQL strings bypass the cache.
  const oversized=`SELECT '${'a'.repeat(9000)}' AS payload`;
  const beforeBig=nativePrepares;
  db.prepare(oversized).get();
  db.prepare(oversized).get();
  assert.equal(nativePrepares,beforeBig+2,'oversized SQL should bypass cache');

  // Bounded eviction keeps cache size <= 512.
  db.prepare('SELECT 0 AS marker').get();
  for(let i=1;i<=520;i++)db.prepare(`SELECT ${i} AS marker`);
  const beforeRecompile=nativePrepares;
  db.prepare('SELECT 0 AS marker').get();
  assert.equal(nativePrepares,beforeRecompile+1,'oldest cached statement should be evicted');
 }finally{db.close();}
});
