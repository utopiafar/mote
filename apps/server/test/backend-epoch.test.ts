import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {schemaSnapshot} from './helpers/pg-catalog.js';
import {openTestStore} from './helpers/pg-test-harness.js';

test('new epoch 8 vaults reopen twice without schema or evidence drift',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-epoch-vault-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const id=randomUUID();
  const read=async(store:Store)=>({
    epoch:(await store.db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value,
    version:(await store.db.get("SELECT value FROM runtime_state WHERE key='schema_version'"))?.value,
    schema:await schemaSnapshot(store.db),
    evidence:(await store.evidence([id])).map(record=>({id:record.id,ocrText:record.ocrText}))
  });
  const store=await openTestStore(directory);
  await store.ingest({id,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-01-01T00:00:00Z',durationMs:0,ocrText:'Generated epoch evidence'});
  const first=await read(store);
  assert.equal(first.epoch,'8');assert.equal(first.version,'8');assert.deepEqual(first.evidence,[{id,ocrText:'Generated epoch evidence'}]);
  await store.close();
  for(let attempt=0;attempt<2;attempt++){
    const reopened=await openTestStore(directory);
    assert.deepEqual(await read(reopened),first);
    await reopened.close();
  }
});

// Refusal precedes parsing. Even an unreadable, truncated SQLite file and its
// sidecars must survive byte for byte, irrespective of any epoch marker.
for(const epoch of [undefined,'4','6','7','8','9']){
  test('refuses a synthetic SQLite vault with '+(epoch?'marker '+epoch:'no marker')+' before initialization',async t=>{
    const directory=mkdtempSync(join(tmpdir(),'mote-old-vault-'));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    const path=join(directory,'mote.sqlite');
    const original=Buffer.from('SQLite format 3\0'+JSON.stringify({backend_epoch:epoch,id:'generated-old-capture',ocrText:'Generated retained row'}));
    writeFileSync(path,original);
    writeFileSync(path+'-wal','generated uncheckpointed writes');
    writeFileSync(path+'-shm','generated locks');
    const snapshot=()=>readdirSync(directory).sort().map(name=>{
      const file=join(directory,name);
      return [name,statSync(file).mtimeMs,readFileSync(file)];
    });
    const before=snapshot();
    await assert.rejects(Store.open(directory,{databaseUrl:''}),{
      code:'MOTE_EPOCH8_SQLITE_ARCHIVE_REQUIRED',statusCode:409,message:/Epoch 8.*clean start.*preserved untouched/
    });
    assert.deepEqual(snapshot(),before);
    assert.deepEqual(readFileSync(path),original);
  });
}

test('a future PostgreSQL epoch is refused without downgrading its marker or rewriting evidence',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-future-epoch-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const store=await openTestStore(directory);
  const id=randomUUID();
  await store.ingest({id,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-01-01T00:00:00Z',durationMs:0,ocrText:'Generated retained evidence'});
  await store.db.run("UPDATE runtime_state SET value='9' WHERE key='backend_epoch'");
  const before=await schemaSnapshot(store.db);
  await assert.rejects(openTestStore(directory),{statusCode:409,message:/Incompatible Mote PostgreSQL schema/});
  assert.deepEqual(await schemaSnapshot(store.db),before);
  assert.equal((await store.db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value,'9');
  assert.equal((await store.evidence([id]))[0].ocrText,'Generated retained evidence');
});
