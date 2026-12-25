import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {openTestStore} from './helpers/pg-test-harness.js';
import {watchSourceEnables} from './fixtures/plugin-storage.js';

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
  const sentinels=await Promise.all(['mote','libpq'].map(name=>openTestStore(join(root,name))));
  t.after(async()=>{for(const store of sentinels)await store.close();});
  const snapshot=(store:EvidenceStore)=>store.db.get(`SELECT
    (SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace) relations,
    (SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace) routines,
    (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal) triggers,
    (SELECT count(*) FROM items) items,(SELECT count(*) FROM changes) changes,
    (SELECT jsonb_agg(s ORDER BY key) FROM runtime_state s) runtime`);
  const before=await Promise.all(sentinels.map(snapshot));
  const previous={...process.env},other=new URL(await testDatabaseUrl(sentinels[1].directory));
  try{
    process.env.MOTE_DATABASE_URL=await testDatabaseUrl(sentinels[0].directory);
    process.env.PGHOST=other.searchParams.get('host')!;
    process.env.PGDATABASE=other.pathname.slice(1);
    const dataDir=join(root,'private');
    assert.equal(new ManagedPostgresRuntime({dataDir}).databaseUrl,undefined);
    const store=await EvidenceStore.open(dataDir);
    try{
      await watchSourceEnables(store,'generated');
      await store.db.exec("CREATE TABLE generated_probe(x integer); INSERT INTO runtime_state(key,value) VALUES('generated','private')");
      assert.equal((await store.db.get("SELECT count(*) n FROM pg_trigger WHERE tgname='generated_mode'"))?.n,1);
    }finally{await store.close();}
    assert.deepEqual(await Promise.all(sentinels.map(snapshot)),before);
    for(const sentinel of sentinels)assert.equal(await sentinel.db.get("SELECT FROM pg_class WHERE relname='generated_probe'"),undefined);
  }finally{
    for(const key of ['MOTE_DATABASE_URL','PGHOST','PGDATABASE']){
      if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];
    }
  }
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

test('an incomplete external target never falls back to a managed or inherited database',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'generated-url-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  for(const databaseUrl of ['  ','postgresql:///','postgresql:///?host=%2Fdev%2Fnull','invalid',
    'postgresql:///unbound','postgresql:///unbound?host=','postgresql://generated.invalid/test?hostaddr=127.0.0.1',
    'postgresql://generated.invalid/test?service=unexpected','postgresql:///test?host=a&host=b',
    'postgresql://generated.invalid/test?port=','postgresql://generated.invalid/test?port=99999']){
    assert.throws(()=>new ManagedPostgresRuntime({dataDir,databaseUrl}),/Invalid PostgreSQL database/);
  }
  const endpoint=new ManagedPostgresRuntime({dataDir,databaseUrl:'postgresql:///generated?host=%2Fdev%2Fnull'});
  assert.equal(new URL(endpoint.databaseUrl!).searchParams.get('port'),'5432');
});

test('first binding cannot adopt unmarked originals or a nonempty external schema',async t=>{
  const root=await mkdtemp(join(tmpdir(),'generated-foreign-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const empty=await createTestPgDatabase({empty:true});
  t.after(()=>empty.close());
  const url=new URL(await testDatabaseUrl(join(root,'fixture')));url.pathname='/'+empty.databaseName;
  const open=async()=>{const store=await EvidenceStore.open(root,{databaseUrl:url.href});await store.close();};
  const {mkdir,writeFile,readFile}=await import('node:fs/promises');
  const originals=join(root,'files','objects');
  await mkdir(originals,{recursive:true,mode:0o700});
  await writeFile(join(originals,'generated-original'),'untouched');
  await assert.rejects(open(),/vault identity/);
  assert.equal(await readFile(join(originals,'generated-original'),'utf8'),'untouched');
  assert.equal(await empty.db.get("SELECT 1 WHERE to_regclass('public.runtime_state') IS NOT NULL"),undefined);
  await rm(originals,{recursive:true});
  await empty.db.exec("CREATE FUNCTION generated_marker() RETURNS integer LANGUAGE sql AS 'SELECT 123'");
  await assert.rejects(open(),/vault identity/);
  assert.equal((await empty.db.get('SELECT generated_marker() n'))?.n,123);
  assert.equal(await empty.db.get("SELECT 1 WHERE to_regclass('public.runtime_state') IS NOT NULL"),undefined);
});

test('backup rejects a different bound database returned by the dump connection',async t=>{
  const root=await mkdtemp(join(tmpdir(),'generated-dump-selection-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'source'),other=join(root,'other');
  const databaseUrl=await testDatabaseUrl(source);
  const second=new ManagedPostgresRuntime({dataDir:other,databaseUrl:await testDatabaseUrl(other)});
  const dump=ManagedPostgresRuntime.prototype.dumpDatabase;
  t.mock.method(ManagedPostgresRuntime.prototype,'dumpDatabase',(...args:Parameters<typeof dump>)=>dump.apply(second,args),{times:1});
  await assert.rejects(backupDatabase(source,root,databaseUrl),/vault identity/i);
  const {access}=await import('node:fs/promises');
  await assert.rejects(access(join(root,'database.dump')),{code:'ENOENT'});
});

test('the generated startup child cannot select an inherited database without its parent',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'generated-standalone-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const {readdir}=await import('node:fs/promises');
  const script=fileURLToPath(new URL('./fixtures/startup-source-memory-backlog.ts',import.meta.url));
  const child=spawnSync(process.execPath,['--import','tsx',script,'seed',dir,'12345'],{
    env:{HOME:dir,PATH:process.env.PATH,TMPDIR:tmpdir(),MOTE_TEST_BACKLOG_DATABASE:'deliberately-invalid'},
    encoding:'utf8',timeout:15000});
  assert.notEqual(child.status,0);
  assert.match(child.stderr,/parent.*private database/);
  assert.deepEqual(await readdir(dir),[]);
});
