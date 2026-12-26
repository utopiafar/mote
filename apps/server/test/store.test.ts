import {openTestStore,testDatabaseUrl} from './helpers/pg-test-harness.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync,readdirSync,mkdirSync,chmodSync,statSync,writeFileSync,symlinkSync,linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {PG_EPOCH8_VERSION} from '../src/pg-schema.js';
import sharp from 'sharp';
import { EvidenceStore as Store } from '../src/evidence-store.js';

async function fixture(overrides:Record<string,unknown>={}) {
  const image=await sharp({create:{width:60,height:30,channels:3,background:'#83a69b'}}).png().toBuffer();
  return {id:randomUUID(),deviceId:'fixture-device',deviceName:'合成测试设备',platform:'macos',capturedAt:'2026-09-12T01:00:00.000Z',durationMs:15000,appName:'合成笔记',appId:'fixture.notes',ocrText:'Mote 的资料保存在独立中央。Synthetic evidence, not personal data.',source:'screen',privacy:{excluded:false,redacted:false,mode:'local'},imageBase64:image.toString('base64'),imageMime:'image/png',...overrides};
}
async function vault(t:{after(fn:()=>void):void},options:Parameters<typeof Store.open>[1]={}) {
  const directory=mkdtempSync(join(tmpdir(),'mote-store-test-'));const store=await openTestStore(directory,options);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});return store;
}
test('opening a current vault waits for an existing process lock before its first schema read',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-store-open-lock-'));
  const probe=await openTestStore(directory);
  // The epoch installer waits on a database-scoped advisory lock. Observe
  // the blocked installer before allowing the external writer to commit.
  const writer=spawn(process.execPath,['--input-type=module','-e',String.raw`
    import {Client} from 'pg';
    const db=new Client(process.argv[1]);await db.connect();await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext(current_database()),$1)',[Number(process.argv[2])]);
    await db.query("INSERT INTO runtime_state(key,value) VALUES('generated-open-lock','committed-before-open')");
    process.send('locked');
    process.once('message',async()=>{await db.query('COMMIT');await db.end();process.disconnect();});
  `,await testDatabaseUrl(directory),String(PG_EPOCH8_VERSION)],{stdio:['ignore','ignore','pipe','ipc'],env:{PATH:process.env.PATH}});
  let stderr='',reopened:Store|undefined;writer.stderr!.on('data',chunk=>{stderr+=String(chunk);});
  const exited=new Promise<number|null>((resolve,reject)=>{writer.once('exit',resolve);writer.once('error',reject);});
  t.after(async()=>{try{if(writer.exitCode===null&&writer.signalCode===null)writer.kill();await exited;}finally{await probe.close();await reopened?.close();rmSync(directory,{recursive:true,force:true});}});
  await new Promise<void>((resolve,reject)=>{
    writer.once('message',message=>{assert.equal(message,'locked');resolve();});
    writer.once('error',reject);writer.once('exit',()=>reject(Error(stderr||'Generated writer exited before locking')));
  });
  assert.equal((await probe.db.get("SELECT pg_try_advisory_xact_lock(hashtext(current_database()),$1) free",[PG_EPOCH8_VERSION]))!.free,false);
  const opening=openTestStore(directory);
  await t.waitFor(async()=>assert.equal((await probe.db.get("SELECT count(*) n FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND NOT granted"))!.n,1));
  writer.send('release');reopened=await opening;
  assert.equal((await reopened.db.get('SELECT value FROM runtime_state WHERE key=$1', ['generated-open-lock']))!.value,'committed-before-open');
  assert.equal(await exited,0,stderr);
});
test('pre-created storage and restored databases gain private permissions before use',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-store-permissions-'));
  chmodSync(directory,0o755);mkdirSync(join(directory,'files'),{mode:0o755});
  const cluster=join(directory,'pgdata'),settings=join(cluster,'postgresql.auto.conf');
  const first=await Store.open(directory,{databaseUrl:''});await first.close();chmodSync(settings,0o644);
  const reopened=await Store.open(directory,{databaseUrl:''});
  t.after(async()=>{await reopened.close();rmSync(directory,{recursive:true,force:true});});
  for(const path of [directory,join(directory,'files'),cluster])assert.equal(statSync(path).mode&0o777,0o700);
  for(const path of [settings,join(cluster,'PG_VERSION'),join(cluster,'postmaster.pid'),join(cluster,'postgres.log')])
    assert.equal(statSync(path).mode&0o777,0o600,path);
});
test('vault, asset directories, database and sidecar links cannot redirect private storage',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mote-store-links-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const external=join(root,'external');mkdirSync(external,{mode:0o755});
  const attempt=async(path:string)=>{const store=await Store.open(path,{databaseUrl:''});await store.close();};
  const linked=join(root,'linked');symlinkSync(external,linked);await assert.rejects(attempt(linked),/owned directory/);
  assert.equal(statSync(external).mode&0o777,0o755);
  const outside=join(root,'outside-file');writeFileSync(outside,'synthetic external file',{mode:0o644});
  for(const [index,name] of ['files','pgdata','mote.sqlite','mote.sqlite-wal','mote.sqlite-shm','mote.sqlite-journal'].entries()){
    const directory=join(root,`vault-${index}`);mkdirSync(directory);
    symlinkSync(['files','pgdata'].includes(name)?external:outside,join(directory,name));await assert.rejects(attempt(directory));
  }
  const hardlink=join(root,'hardlink-vault');mkdirSync(hardlink);linkSync(outside,join(hardlink,'mote.sqlite'));
  await assert.rejects(attempt(hardlink),{code:'MOTE_EPOCH8_SQLITE_ARCHIVE_REQUIRED'});
  assert.deepEqual(readdirSync(external),[]);assert.equal(statSync(external).mode&0o777,0o755);
  assert.equal(readFileSync(outside,'utf8'),'synthetic external file');assert.equal(statSync(outside).mode&0o777,0o644);
});
test('retries are idempotent, images deduplicate independently, conflicting event IDs reject',async t=>{
  const store=await vault(t);const first=await fixture();
  assert.equal((await store.ingest(first)).duplicate,false);
  assert.equal((await store.ingest(first)).duplicate,true);
  await assert.rejects(store.ingest({...first,ocrText:'conflicting content'}),/different content/);
  await store.ingest({...first,id:randomUUID(),capturedAt:'2026-09-12T01:00:15.000Z'});
  const stats=await store.stats() as {captures:number;blobs:number};assert.equal(stats.captures,2);assert.equal(stats.blobs,1);
  assert.equal((await store.activity({})).totalDurationMs,30000);
});
test('same-time pagination has no dropped records and Unicode retrieval works',async t=>{
  const store=await vault(t);for(let i=0;i<5;i++)await store.ingest(await fixture());
  const ids=new Set<string>();let cursor:string|null=null;
  do {const page=await store.list({limit:2,...(cursor?{cursor}:{})});for(const item of page.items){assert.ok(!ids.has(item.id));ids.add(item.id);}cursor=page.nextCursor;}while(cursor);
  assert.equal(ids.size,5);assert.equal((await store.search({query:'资料'})).length,5);assert.equal((await store.search({query:'Synthetic'})).length,5);
  assert.equal((await store.search({query:"' OR 1=1 --"})).length,0);
});
test('retention counts and journals selected excerpts even when parent invalidation removes them first',async t=>{
  const store=await vault(t),parent=await fixture(),excerpt=await fixture();await store.ingest(parent);await store.ingest(excerpt);
  await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role) VALUES('file',$1,'item',$2,'file_evidence')", [parent.id,excerpt.id]);
  assert.equal(await store.prune('2026-09-13T00:00:00Z'),2);
  const deleted=(await store.db.all("SELECT id FROM changes WHERE operation='delete'")).map(row=>String(row.id)).sort();
  assert.deepEqual(deleted,[parent.id,excerpt.id].sort());assert.equal((await store.list()).items.length,0);
});
test('privacy-excluded, oversized/mismatched image and invalid events fail before writing',async t=>{
  const store=await vault(t);const f=await fixture();
  await assert.rejects(store.ingest({...f,privacy:{excluded:true,redacted:false,mode:'local'}}));
  await assert.rejects(store.ingest({...f,imageMime:'image/jpeg'}),/MIME/);
  await assert.rejects(store.ingest({...f,imageBase64:'<script>alert(1)</script>'}),/base64/);
  await assert.rejects(store.ingest({...f,durationMs:-5}));
  assert.equal((await store.stats() as {captures:number}).captures,0);assert.equal(readdirSync(store.assets.directory).length,0);
});
test('logical volume does not impose a quota and a PostgreSQL trigger failure preserves saved retries',async t=>{
  const sample=await fixture(),store=await vault(t);await store.ingest(sample);
  for(let index=0;index<4;index++)await store.ingest({...sample,id:randomUUID()});
  await store.ingest({...sample,id:randomUUID(),ocrText:'x'.repeat(2000)});
  const pending={...sample,id:randomUUID()},before=await store.logicalBytes(),recover=await rejectPgWrites(store,'items');
  await assert.rejects(store.ingest(pending),(error:any)=>{assert.match(error.message,/Generated PostgreSQL write failure/);assert.equal(error.code,'P0001');assert.notEqual(error.statusCode,507);return true;});assert.equal(await store.logicalBytes(),before);
  assert.equal((await store.ingest(sample)).duplicate,true);assert.equal((await store.evidence([sample.id]))[0].ocrText,sample.ocrText);
  await recover();assert.equal((await store.ingest(pending)).duplicate,false);
});

test('PostgreSQL disk_full preserves its cause, rolls back admission and permits retry after storage recovery',async t=>{
  const store=await vault(t),sample=await fixture();await store.ingest(sample);
  await store.db.exec(`CREATE FUNCTION quota_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'generated disk full' USING ERRCODE='53100'; END $$;
    CREATE TRIGGER quota_failure BEFORE INSERT ON items FOR EACH ROW EXECUTE FUNCTION quota_failure();
    CREATE FUNCTION quota_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'generated disk full' USING ERRCODE='53100'; END $$;
    CREATE EVENT TRIGGER quota_ddl ON ddl_command_end WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION quota_ddl()`);
  const pending={...sample,id:randomUUID(),ocrText:'Generated disk full input '.repeat(2000)},before=await store.logicalBytes();
  await assert.rejects(store.ingest(pending),(error:any)=>error.statusCode===507&&error.cause?.code==='53100');
  await assert.rejects(async ()=>await store.db.exec('CREATE TABLE generated_storage_full(id INTEGER PRIMARY KEY)'),(error:any)=>error.statusCode===507&&error.cause?.code==='53100');
  assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='generated_storage_full'"),undefined);
  assert.equal(store.db.inTransaction,false);assert.equal(await store.logicalBytes(),before);assert.equal((await store.evidence([pending.id])).length,0);assert.equal((await store.evidence([sample.id]))[0].ocrText,sample.ocrText);
  await store.db.exec('DROP EVENT TRIGGER quota_ddl;DROP FUNCTION quota_ddl();DROP TRIGGER quota_failure ON items;DROP FUNCTION quota_failure()');const result=await store.ingest(pending);assert.equal(result.duplicate,false);assert.equal((await store.evidence([result.id]))[0].ocrText,pending.ocrText);
});
test('PostgreSQL disk_full after staged batch members returns no false acknowledgements and the whole pending batch can replay',async t=>{
  const store=await vault(t),sample=await fixture();await store.ingest(sample);
  await store.db.exec('CREATE TABLE generated_batch_content(capture_id TEXT PRIMARY KEY,body TEXT)');await store.logicalBytes();
  const pending=Array.from({length:25},(_,index)=>({...sample,id:randomUUID(),ocrText:'Generated pending batch '+index}));
  await store.db.exec(`CREATE FUNCTION quota_batch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'generated disk full' USING ERRCODE='53100'; END $$;
    CREATE TRIGGER quota_batch BEFORE INSERT ON generated_batch_content FOR EACH ROW EXECUTE FUNCTION quota_batch()`);let staged=0;
  await assert.rejects(store.ingestSettled(pending,undefined,async (result,index)=>{staged++;if(index===1)await store.db.run('INSERT INTO generated_batch_content VALUES($1,$2)', [result.id,'x'.repeat(1_000_000)]);}),(error:any)=>error.statusCode===507&&error.cause?.code==='53100');
  assert.equal(staged,2);assert.equal(store.db.inTransaction,false);assert.equal((await store.evidence(pending.map(value=>value.id))).length,0);assert.equal((await store.db.get('SELECT count(*) n FROM generated_batch_content'))!.n,0);assert.equal((await store.evidence([sample.id]))[0].ocrText,sample.ocrText);
  await store.db.exec('DROP TRIGGER quota_batch ON generated_batch_content;DROP FUNCTION quota_batch()');const accepted=await store.ingestSettled(pending);assert.equal(accepted.length,25);assert.ok(accepted.every(item=>item.result?.duplicate===false));assert.equal((await store.evidence(pending.map(value=>value.id))).length,25);
  assert.ok((await store.ingestSettled(pending)).every(item=>item.result?.duplicate===true));
});
test('image blobs round trip; export contains plaintext evidence',async t=>{
  const store=await vault(t);const f=await fixture();const saved=await store.ingest(f);
  const physical=readFileSync(join(store.assets.directory,saved.blobHash!,'0.plain'));assert.deepEqual(physical,Buffer.from(f.imageBase64!,'base64'));
  assert.equal((await store.image(f.id)).bytes.toString('base64'),f.imageBase64);
  const archive=await store.exportArchive(1000000);assert.equal(archive.captures[0].imageBase64,f.imageBase64);
});
test('archive import validates checksums and rolls back all entries on a late conflict',async t=>{
  const source=await vault(t);const target=await vault(t);const f=await fixture();await source.ingest(f);
  const archive=await source.exportArchive(1000000);
  assert.deepEqual(await target.importArchive(archive),{imported:1,duplicates:0});
  assert.deepEqual(await target.importArchive(archive),{imported:0,duplicates:1});
  await assert.rejects(target.importArchive({...archive,captures:[{...archive.captures[0],blobHash:'invalid'}]}),/checksum/);
  await assert.rejects(target.importArchive({...archive,captures:[{...f,id:randomUUID()}, {...f,ocrText:'conflict'}]}),/different content/);
  assert.equal((await target.stats() as {captures:number}).captures,1);
});
test('deletion respects shared blobs, preserves insights on ordinary delete, and removes referencing insights on privacy erasure',async t=>{
  const store=await vault(t);const a=await fixture(),b={...a,id:randomUUID()};await store.ingest(a);await store.ingest(b);
  await store.saveInsight({answer:'fixture-a',evidenceDependencies:{version:1,complete:true,ids:[a.id]}},randomUUID());
  await store.saveInsight({answer:'fixture-b',evidenceDependencies:{version:1,complete:true,ids:[b.id]}},randomUUID());
  await store.delete(a.id);
  assert.equal((await store.stats() as {blobs:number}).blobs,1);assert.equal((await store.insights()).items.length,2,'ordinary deletion preserves historical insights');
  await store.db.transaction(()=>store.deleteInTransaction(b.id,false,false));await store.collectDeletedEvidence();
  assert.equal((await store.stats() as {blobs:number}).blobs,0);assert.equal(readdirSync(store.assets.directory).length,0);assert.equal((await store.search({query:'Mote'})).length,0);
  assert.deepEqual((await store.insights()).items.map(item=>item.answer),['fixture-a'],'privacy erasure deletes only insights referencing the erased record');
});
test('sampled intervals clip to range, do not overlap within a device, and keep device time separate',async t=>{
  const store=await vault(t);
  await store.ingest(await fixture({capturedAt:'2026-09-12T01:00:00.000Z',durationMs:15000}));
  await store.ingest(await fixture({capturedAt:'2026-09-12T01:00:05.000Z',durationMs:15000}));
  await store.ingest(await fixture({capturedAt:'2026-09-12T01:00:05.000Z',durationMs:15000,deviceId:'other'}));
  assert.equal((await store.activity({})).totalDurationMs,35000);
  assert.equal((await store.activity({after:'2026-09-12T00:59:55Z',before:'2026-09-12T01:00:02Z'})).totalDurationMs,14000);
});
test('out-of-order arrivals preserve event and arrival times and survive reopen',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-reopen-test-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const store=await openTestStore(directory);const f=await fixture();await store.ingest(f);await store.close();
  const reopened=await openTestStore(directory);try {const item=(await reopened.list()).items[0];assert.equal(item.capturedAt,f.capturedAt);assert.ok(item.receivedAt>f.capturedAt);assert.equal((await reopened.image(f.id)).bytes.toString('base64'),f.imageBase64);}finally{await reopened.close();}
});
test('export capacity counts each expanded image reference before allocating the archive',async t=>{
  const store=await vault(t);const f=await fixture();
  for(let i=0;i<20;i++)await store.ingest({...f,id:randomUUID()});
  assert.equal((await store.stats()).blobs,1);
  await assert.rejects(async ()=>await store.exportArchive(1000),/too large/);
});
test('incremental arrival cursor includes late data and deletion tombstones',async t=>{
  const store=await vault(t);const newer=await fixture(),older=await fixture({capturedAt:'2026-09-01T01:00:00.000Z'});
  await store.ingest(newer);const initial=await store.updates(0);await store.ingest(older);
  const late=await store.updates(initial.nextCursor);assert.equal(late.items[0].id,older.id);assert.equal(late.items[0].record?.capturedAt,older.capturedAt);
  await store.delete(newer.id);assert.equal((await store.updates(late.nextCursor)).items[0].operation,'delete');
});
test('opening a legacy encrypted vault or reading an .aes object fails closed with migration guidance',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-legacy-encrypted-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const store=await openTestStore(directory),f=await fixture(),saved=await store.ingest(f);
  const objectDir=join(store.assets.directory,saved.blobHash!);
  rmSync(join(objectDir,'0.plain'));writeFileSync(join(objectDir,'0.aes'),Buffer.from('legacy-ciphertext'));
  await assert.rejects(async ()=>await store.image(f.id),/decrypt-legacy-vault\.mjs/);
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('content-key-id',$1)", ['ab'.repeat(32)]);
  await store.close();
  await assert.rejects(async ()=>await openTestStore(directory),/decrypt-legacy-vault\.mjs/);
});
