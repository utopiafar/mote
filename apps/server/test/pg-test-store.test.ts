import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {openTestStore} from './helpers/pg-test-harness.js';

test('generated stores use private databases and reopen committed state only in the same directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mote-store-fixture-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const dir = join(root, 'one');
  const [a, b] = await Promise.all([openTestStore(dir), openTestStore(join(root, 'two'))]);
  const read = (store: typeof a) => store.db.get("SELECT value FROM runtime_state WHERE key='probe'");
  try {
    assert.deepEqual(await a.db.get('SELECT inet_server_addr() AS address'), {address:null});
    await a.db.run("INSERT INTO runtime_state(key,value) VALUES('probe','generated')");
    assert.equal(await read(b), undefined);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
  const reopened = await openTestStore(dir);
  try {
    assert.deepEqual(await read(reopened), {value:'generated'});
  } finally {
    await reopened.close();
  }
});

test('server suite starts without an inherited external database target', () => {
  // Never print a URL or a password in an assertion message.
  assert.equal(Boolean(process.env.MOTE_DATABASE_URL?.trim()), false);
  assert.equal(Boolean(process.env.PGHOSTADDR?.trim()), false);
});

import {EvidenceStore} from '../src/evidence-store.js';
import {ManagedPostgresRuntime} from '../src/pg-runtime.js';
import {testDatabaseUrl,createTestPgDatabase} from './helpers/pg-test-harness.js';
import {backupDatabase} from '../src/pg-backup.js';

test('implicit opens never select even a writable inherited Unix socket',async t=>{
  const root=await mkdtemp(join(tmpdir(),'generated-selection-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const sentinel=await openTestStore(join(root,'sentinel'));
  t.after(()=>sentinel.close());
  const previous=process.env.MOTE_DATABASE_URL;
  try{
    process.env.MOTE_DATABASE_URL=await testDatabaseUrl(sentinel.directory);
    const dataDir=join(root,'private');
    assert.equal(new ManagedPostgresRuntime({dataDir}).databaseUrl,undefined);
    const store=await EvidenceStore.open(dataDir);
    try{await store.db.exec("CREATE TABLE generated_probe(x integer)");}
    finally{await store.close();}
    assert.equal(await sentinel.db.get("SELECT FROM pg_class WHERE relname='generated_probe'"),undefined);
  }finally{if(previous===undefined)delete process.env.MOTE_DATABASE_URL;else process.env.MOTE_DATABASE_URL=previous;}
});

test('a database is bound to one file vault, including offline backup, before any schema repair',async t=>{
  const root=await mkdtemp(join(tmpdir(),'generated-binding-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const template=await testDatabaseUrl(join(root,'fixture')),empty=await createTestPgDatabase({empty:true});
  t.after(()=>empty.close());
  const url=new URL(template);url.pathname='/'+empty.databaseName;
  const databaseUrl=url.href,one=join(root,'one'),two=join(root,'two');
  const open=async(dir:string)=>{const store=await EvidenceStore.open(dir,{databaseUrl});await store.close();};
  await open(one);
  await open(one);
  await empty.db.exec('DROP INDEX changes_entity');
  await assert.rejects(open(two),/vault identity/i);
  assert.equal(await empty.db.get("SELECT FROM pg_class WHERE relname='changes_entity'"),undefined);
  await assert.rejects(backupDatabase(two,root,databaseUrl),/vault identity/i);
  await rm(join(one,'files','.vault-id'));
  await assert.rejects(open(one),/vault identity/i);
});
