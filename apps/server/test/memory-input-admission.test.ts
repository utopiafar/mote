import {openTestStore} from './helpers/pg-test-harness.js';
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {MemoryStore,memoryEvidenceFingerprint} from '../src/memory.js';
import {MemoryInputAdmission} from '../src/memory-input-admission.js';

async function fixture(t:TestContext) {
  const directory=mkdtempSync(join(tmpdir(),'mote-input-admission-rollback-'));
  const store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const admission=new MemoryInputAdmission(store,new MemoryStore(store));
  const write=async (key:string,value:string)=>await store.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)', [key,value]);
  const read=async (key:string)=>(await store.db.get('SELECT value FROM runtime_state WHERE key=$1', [key]))?.value;
  return {db:store.db,admission,write,read};
}

test('input admission preserves the original PostgreSQL failure when a transaction is aborted',async t=>{
  const f=await fixture(t);
  await f.write('generated.existing','original');
  let original:unknown;
  await assert.rejects(async ()=>await f.admission.withCurrent([],async ()=>{
    await f.write('generated.pending','must roll back');
    try {
      // A uniqueness violation aborts PostgreSQL work until the owner rolls back.
      await f.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)', ['generated.existing','replacement']);
    } catch(error) {
      original=error;
      assert.equal(f.db.inTransaction,true);
      await assert.rejects(f.read('generated.pending'),{code:'25P02'});
      throw error;
    }
  }),error=>{
    assert.ok(original instanceof Error);
    assert.ok('code' in original && 'constraint' in original);
    assert.equal(original.code,'23505');
    assert.equal(original.constraint,'runtime_state_pkey');
    assert.equal(error,original,'a redundant ROLLBACK must not replace the real database failure');
    return true;
  });
  assert.equal(f.db.inTransaction,false);
  assert.equal(await f.read('generated.pending'),undefined);
  assert.equal(await f.read('generated.existing'),'original');
  assert.equal(await f.admission.withCurrent([],async ()=>{await f.write('generated.retry','committed');return 'complete';}),'complete');
  assert.equal(await f.read('generated.retry'),'committed');
  assert.equal(f.db.inTransaction,false);
});

test('input admission rolls back its still-active transaction without replacing the callback failure',async t=>{
  const f=await fixture(t),failure=new Error('Generated owner command failure');
  for(let attempt=0;attempt<2;attempt++) {
    await assert.rejects(async ()=>await f.admission.withCurrent([],async ()=>{await f.write('generated.pending','must roll back');throw failure;}),error=>error===failure);
    assert.equal(f.db.inTransaction,false);
    assert.equal(await f.read('generated.pending'),undefined);
  }
});

test('input admission leaves a borrowed transaction under the caller ownership after failure',async t=>{
  const f=await fixture(t),failure=new Error('Generated inner command failure');
  await assert.rejects(f.db.transaction(async()=>{
    await f.write('generated.outer','outer');
    await assert.rejects(async ()=>await f.admission.withCurrent([],async ()=>{await f.write('generated.inner','inner');throw failure;}),error=>error===failure);
    assert.equal(f.db.inTransaction,true);
    assert.equal(await f.read('generated.outer'),'outer');
    // A borrowed PG connection owns an inner savepoint. The failed write
    // disappears, but the caller can still read, write and roll back.
    assert.equal(await f.read('generated.inner'),undefined);
    await f.admission.withCurrent([],()=>f.write('generated.inner','inner'));
    assert.equal(await f.read('generated.inner'),'inner');
    throw Error('generated outer rollback');
  }),/generated outer rollback/);
  assert.equal(await f.read('generated.outer'),undefined);
  assert.equal(await f.read('generated.inner'),undefined);
});

test('261 frozen ranges validate every fingerprint against one current original snapshot per guard',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-input-fingerprint-')),store=await openTestStore(directory),memories=new MemoryStore(store),admission=new MemoryInputAdmission(store,memories);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const receipt=await store.ingest({id:randomUUID(),deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-11-01T00:00:00Z',durationMs:0,ocrText:'Generated original snapshot. '.repeat(1000)});
 const fingerprint=memoryEvidenceFingerprint((await memories.readCurrentEvidence([receipt.id]))[0]),expected=Array.from({length:261},()=>({id:receipt.id,fingerprint}));
 const read=memories.readCurrentEvidence.bind(memories);let originalReads=0;
 t.mock.method(memories,'readCurrentEvidence',async (ids:readonly string[])=>(await read(ids)).map(record=>{const text=record.ocrText;Object.defineProperty(record,'ocrText',{get:()=>{originalReads++;return text;}});return record;}));
 assert.deepEqual(await admission.admit([receipt.id],undefined,undefined,[],expected),{});
 assert.equal(originalReads,1,'a guard must hash a current original once rather than once per frozen range');
 await assert.rejects(async ()=>await admission.admit([receipt.id],undefined,undefined,[],[...expected,{id:receipt.id,fingerprint:'0'.repeat(64)}]),/Memory evidence changed/,'a conflicting later pin must still be checked');
 assert.equal(originalReads,2,'a later guard must obtain a fresh snapshot');
 await store.delete(receipt.id);await assert.rejects(async ()=>await admission.admit([receipt.id],undefined,undefined,[],expected),/Memory evidence changed/,'deleted originals never reuse a previous guard snapshot');
});

test('raw input admission shares its current snapshot while deletion resolves all requested IDs afresh',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-raw-guard-')),store=await openTestStore(directory);
 const memories=new MemoryStore(store),admission=new MemoryInputAdmission(store,memories);
 t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const ids:string[]=[];
 for(let i=0;i<5;i++)ids.push((await store.ingest({id:randomUUID(),deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:new Date(1760000000000+i).toISOString(),durationMs:0,ocrText:'Generated note '+i})).id);
 const reads=t.mock.method(memories,'readEvidence');
 await admission.assert(ids);assert.equal(reads.mock.callCount(),1);
 await admission.assertDeletion(ids);assert.equal(reads.mock.callCount(),2);
 await store.delete(ids[2]);await assert.rejects(admission.assertDeletion(ids),/Memory deletion evidence/);
});
