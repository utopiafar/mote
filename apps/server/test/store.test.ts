import {rejectSqliteWrites} from './fixtures/sqlite-writer.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync,readdirSync,mkdirSync,chmodSync,statSync,writeFileSync,symlinkSync,linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { EvidenceStore as Store } from '../src/evidence-store.js';

async function fixture(overrides:Record<string,unknown>={}) {
  const image=await sharp({create:{width:60,height:30,channels:3,background:'#83a69b'}}).png().toBuffer();
  return {id:randomUUID(),deviceId:'fixture-device',deviceName:'合成测试设备',platform:'macos',capturedAt:'2026-09-12T01:00:00.000Z',durationMs:15000,appName:'合成笔记',appId:'fixture.notes',ocrText:'Mote 的资料保存在独立中央。Synthetic evidence, not personal data.',source:'screen',privacy:{excluded:false,redacted:false,mode:'local'},imageBase64:image.toString('base64'),imageMime:'image/png',...overrides};
}
function vault(t:{after(fn:()=>void):void},options:ConstructorParameters<typeof Store>[1]={}) {
  const directory=mkdtempSync(join(tmpdir(),'mote-store-test-'));const store=new Store(directory,options);
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});return store;
}
test('opening a current vault waits for an existing process lock before its first schema read',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-store-open-lock-')),path=join(directory,'mote.sqlite');
  new Store(directory).close();
  // An exclusive rollback-journal writer makes the initial schema read block
  // deterministically, without relying on a chance WAL recovery collision.
  const setup=new DatabaseSync(path);setup.exec('PRAGMA journal_mode=DELETE');setup.close();
  const writer=spawn(process.execPath,['--input-type=module','-e',String.raw`
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(process.argv[1]);db.exec('BEGIN EXCLUSIVE');
    db.prepare('INSERT INTO runtime_state(key,value) VALUES(?,?)').run('generated-open-lock','committed-before-open');
    process.send('locked');
    process.once('message',()=>setTimeout(()=>{db.exec('COMMIT');db.close();process.disconnect();},100));
  `,path],{stdio:['ignore','ignore','pipe','ipc'],env:{PATH:process.env.PATH}});
  let stderr='',reopened:Store|undefined;writer.stderr!.on('data',chunk=>{stderr+=String(chunk);});
  const exited=new Promise<number|null>((resolve,reject)=>{writer.once('exit',resolve);writer.once('error',reject);});
  t.after(async()=>{try{if(writer.exitCode===null&&writer.signalCode===null)writer.kill();await exited;}finally{reopened?.close();rmSync(directory,{recursive:true,force:true});}});
  await new Promise<void>((resolve,reject)=>{
    writer.once('message',message=>{assert.equal(message,'locked');resolve();});
    writer.once('error',reject);writer.once('exit',()=>reject(Error(stderr||'Generated writer exited before locking')));
  });
  const probe=new DatabaseSync(path);
  try{assert.throws(()=>probe.prepare('SELECT value FROM runtime_state').get(),{errcode:5});}finally{probe.close();}
  // Release only after proving the lock is held. The new Store must wait on
  // that same lock rather than failing before its configured busy handler exists.
  writer.send('release');reopened=new Store(directory);
  assert.equal(reopened.db.prepare('SELECT value FROM runtime_state WHERE key=?').get('generated-open-lock')!.value,'committed-before-open');
  assert.equal(await exited,0,stderr);
});
test('pre-created storage and restored databases gain private permissions before use',t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-store-permissions-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  chmodSync(directory,0o755);mkdirSync(join(directory,'files'),{mode:0o755});
  const first=new Store(directory);first.close();chmodSync(join(directory,'mote.sqlite'),0o644);
  const reopened=new Store(directory);t.after(()=>reopened.close());
  assert.equal(statSync(directory).mode&0o777,0o700);assert.equal(statSync(join(directory,'files')).mode&0o777,0o700);
  assert.equal(statSync(join(directory,'mote.sqlite')).mode&0o777,0o600);
  for(const name of readdirSync(directory).filter(name=>name.startsWith('mote.sqlite-')))assert.equal(statSync(join(directory,name)).mode&0o777,0o600);
});
test('vault, asset directories, database and sidecar links cannot redirect private storage',t=>{
  const root=mkdtempSync(join(tmpdir(),'mote-store-links-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const external=join(root,'external');mkdirSync(external,{mode:0o755});
  const linked=join(root,'linked');symlinkSync(external,linked);assert.throws(()=>new Store(linked),/owned directory/);
  assert.equal(statSync(external).mode&0o777,0o755);
  const outside=join(root,'outside-file');writeFileSync(outside,'synthetic external file',{mode:0o644});
  for(const [index,name] of ['files','mote.sqlite','mote.sqlite-wal','mote.sqlite-shm','mote.sqlite-journal'].entries()){
    const directory=join(root,`vault-${index}`);mkdirSync(directory);
    symlinkSync(name==='files'?external:outside,join(directory,name));assert.throws(()=>new Store(directory));
  }
  const hardlink=join(root,'hardlink-vault');mkdirSync(hardlink);linkSync(outside,join(hardlink,'mote.sqlite'));
  assert.throws(()=>new Store(hardlink),/one link/);
  assert.equal(readFileSync(outside,'utf8'),'synthetic external file');assert.equal(statSync(outside).mode&0o777,0o644);
});
test('retries are idempotent, images deduplicate independently, conflicting event IDs reject',async t=>{
  const store=vault(t);const first=await fixture();
  assert.equal((await store.ingest(first)).duplicate,false);
  assert.equal((await store.ingest(first)).duplicate,true);
  await assert.rejects(store.ingest({...first,ocrText:'conflicting content'}),/different content/);
  await store.ingest({...first,id:randomUUID(),capturedAt:'2026-09-12T01:00:15.000Z'});
  const stats=store.stats() as {captures:number;blobs:number};assert.equal(stats.captures,2);assert.equal(stats.blobs,1);
  assert.equal(store.activity({}).totalDurationMs,30000);
});
test('same-time pagination has no dropped records and Unicode retrieval works',async t=>{
  const store=vault(t);for(let i=0;i<5;i++)await store.ingest(await fixture());
  const ids=new Set<string>();let cursor:string|null=null;
  do {const page=store.list({limit:2,...(cursor?{cursor}:{})});for(const item of page.items){assert.ok(!ids.has(item.id));ids.add(item.id);}cursor=page.nextCursor;}while(cursor);
  assert.equal(ids.size,5);assert.equal(store.search({query:'资料'}).length,5);assert.equal(store.search({query:'Synthetic'}).length,5);
  assert.equal(store.search({query:"' OR 1=1 --"}).length,0);
});
test('retention counts and journals selected excerpts even when parent invalidation removes them first',async t=>{
  const store=vault(t),parent=await fixture(),excerpt=await fixture();await store.ingest(parent);await store.ingest(excerpt);
  store.db.prepare('INSERT INTO file_evidence_links(parent_id,capture_id) VALUES(?,?)').run(parent.id,excerpt.id);
  assert.equal(store.prune('2026-09-13T00:00:00Z'),2);
  const deleted=store.db.prepare("SELECT id FROM changes WHERE operation='delete'").all().map(row=>String(row.id)).sort();
  assert.deepEqual(deleted,[parent.id,excerpt.id].sort());assert.equal(store.list().items.length,0);
});
test('privacy-excluded, oversized/mismatched image and invalid events fail before writing',async t=>{
  const store=vault(t);const f=await fixture();
  await assert.rejects(store.ingest({...f,privacy:{excluded:true,redacted:false,mode:'local'}}));
  await assert.rejects(store.ingest({...f,imageMime:'image/jpeg'}),/MIME/);
  await assert.rejects(store.ingest({...f,imageBase64:'<script>alert(1)</script>'}),/base64/);
  await assert.rejects(store.ingest({...f,durationMs:-5}));
  assert.equal((store.stats() as {captures:number}).captures,0);assert.equal(readdirSync(store.assets.directory).length,0);
});
test('logical volume does not impose a quota and a real SQLite failure preserves saved retries',async t=>{
  const sample=await fixture(),store=vault(t);await store.ingest(sample);
  for(let index=0;index<4;index++)await store.ingest({...sample,id:randomUUID()});
  await store.ingest({...sample,id:randomUUID(),ocrText:'x'.repeat(2000)});
  const pending={...sample,id:randomUUID()},before=store.logicalBytes(),recover=rejectSqliteWrites(store,'captures');
  await assert.rejects(store.ingest(pending),(error:any)=>{assert.match(error.message,/Generated SQLite write failure/);assert.equal(error.errcode&255,19);assert.notEqual(error.statusCode,507);return true;});assert.equal(store.logicalBytes(),before);
  assert.equal((await store.ingest(sample)).duplicate,true);assert.equal(store.evidence([sample.id])[0].ocrText,sample.ocrText);
  recover();assert.equal((await store.ingest(pending)).duplicate,false);
});

test('actual SQLite FULL preserves its cause, rolls back admission and permits retry after storage recovery',async t=>{
  const store=vault(t),sample=await fixture();await store.ingest(sample);
  const pages=Number(store.db.prepare('PRAGMA page_count').get()!.page_count);store.db.exec('PRAGMA max_page_count='+pages);
  const pending={...sample,id:randomUUID(),ocrText:'Generated disk full input '.repeat(2000)},before=store.logicalBytes();
  await assert.rejects(store.ingest(pending),(error:any)=>error.statusCode===507&&(error.cause?.errcode&255)===13);
  assert.throws(()=>store.db.exec('CREATE TABLE generated_storage_full(id INTEGER PRIMARY KEY)'),(error:any)=>error.statusCode===507&&(error.cause?.errcode&255)===13);
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='generated_storage_full'").get(),undefined);
  assert.equal(store.db.isTransaction,false);assert.equal(store.logicalBytes(),before);assert.equal(store.evidence([pending.id]).length,0);assert.equal(store.evidence([sample.id])[0].ocrText,sample.ocrText);
  store.db.exec('PRAGMA max_page_count=1073741823');const result=await store.ingest(pending);assert.equal(result.duplicate,false);assert.equal(store.evidence([result.id])[0].ocrText,pending.ocrText);
});
test('SQLite FULL after staged batch members returns no false acknowledgements and the whole pending batch can replay',async t=>{
  const store=vault(t),sample=await fixture();await store.ingest(sample);
  store.db.exec('CREATE TABLE generated_batch_content(capture_id TEXT PRIMARY KEY,body TEXT)');store.logicalBytes();
  const pending=Array.from({length:25},(_,index)=>({...sample,id:randomUUID(),ocrText:'Generated pending batch '+index})),pages=Number(store.db.prepare('PRAGMA page_count').get()!.page_count);
  store.db.exec(`PRAGMA max_page_count=${pages+8}`);let staged=0;
  await assert.rejects(store.ingestSettled(pending,undefined,(result,index)=>{staged++;if(index===1)store.db.prepare('INSERT INTO generated_batch_content VALUES(?,?)').run(result.id,'x'.repeat(1_000_000));}),(error:any)=>error.statusCode===507&&(error.cause?.errcode&255)===13);
  assert.equal(staged,2);assert.equal(store.db.isTransaction,false);assert.equal(store.evidence(pending.map(value=>value.id)).length,0);assert.equal(store.db.prepare('SELECT count(*) n FROM generated_batch_content').get()!.n,0);assert.equal(store.evidence([sample.id])[0].ocrText,sample.ocrText);
  store.db.exec('PRAGMA max_page_count=4294967294');const accepted=await store.ingestSettled(pending);assert.equal(accepted.length,25);assert.ok(accepted.every(item=>item.result?.duplicate===false));assert.equal(store.evidence(pending.map(value=>value.id)).length,25);
  assert.ok((await store.ingestSettled(pending)).every(item=>item.result?.duplicate===true));
});
test('image blobs round trip; export contains plaintext evidence',async t=>{
  const store=vault(t);const f=await fixture();const saved=await store.ingest(f);
  const physical=readFileSync(join(store.assets.directory,saved.blobHash!,'0.plain'));assert.deepEqual(physical,Buffer.from(f.imageBase64!,'base64'));
  assert.equal(store.image(f.id).bytes.toString('base64'),f.imageBase64);
  const archive=store.exportArchive(1000000);assert.equal(archive.captures[0].imageBase64,f.imageBase64);
});
test('archive import validates checksums and rolls back all entries on a late conflict',async t=>{
  const source=vault(t);const target=vault(t);const f=await fixture();await source.ingest(f);
  const archive=source.exportArchive(1000000);
  assert.deepEqual(await target.importArchive(archive),{imported:1,duplicates:0});
  assert.deepEqual(await target.importArchive(archive),{imported:0,duplicates:1});
  await assert.rejects(target.importArchive({...archive,captures:[{...archive.captures[0],blobHash:'invalid'}]}),/checksum/);
  await assert.rejects(target.importArchive({...archive,captures:[{...f,id:randomUUID()}, {...f,ocrText:'conflict'}]}),/different content/);
  assert.equal((target.stats() as {captures:number}).captures,1);
});
test('deletion respects shared blobs, preserves insights on ordinary delete, and removes referencing insights on privacy erasure',async t=>{
  const store=vault(t);const a=await fixture(),b={...a,id:randomUUID()};await store.ingest(a);await store.ingest(b);
  store.saveInsight({answer:'fixture-a',evidenceDependencies:{version:1,complete:true,ids:[a.id]}},randomUUID());
  store.saveInsight({answer:'fixture-b',evidenceDependencies:{version:1,complete:true,ids:[b.id]}},randomUUID());
  store.delete(a.id);
  assert.equal((store.stats() as {blobs:number}).blobs,1);assert.equal(store.insights().items.length,2,'ordinary deletion preserves historical insights');
  store.db.exec('BEGIN IMMEDIATE');store.deleteInTransaction(b.id,false,false);store.db.exec('COMMIT');store.collectDeletedEvidence();
  assert.equal((store.stats() as {blobs:number}).blobs,0);assert.equal(readdirSync(store.assets.directory).length,0);assert.equal(store.search({query:'Mote'}).length,0);
  assert.deepEqual(store.insights().items.map(item=>item.answer),['fixture-a'],'privacy erasure deletes only insights referencing the erased record');
});
test('sampled intervals clip to range, do not overlap within a device, and keep device time separate',async t=>{
  const store=vault(t);
  await store.ingest(await fixture({capturedAt:'2026-09-12T01:00:00.000Z',durationMs:15000}));
  await store.ingest(await fixture({capturedAt:'2026-09-12T01:00:05.000Z',durationMs:15000}));
  await store.ingest(await fixture({capturedAt:'2026-09-12T01:00:05.000Z',durationMs:15000,deviceId:'other'}));
  assert.equal(store.activity({}).totalDurationMs,35000);
  assert.equal(store.activity({after:'2026-09-12T00:59:55Z',before:'2026-09-12T01:00:02Z'}).totalDurationMs,14000);
});
test('out-of-order arrivals preserve event and arrival times and survive reopen',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-reopen-test-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const store=new Store(directory);const f=await fixture();await store.ingest(f);store.close();
  const reopened=new Store(directory);try {const item=reopened.list().items[0];assert.equal(item.capturedAt,f.capturedAt);assert.ok(item.receivedAt>f.capturedAt);assert.equal(reopened.image(f.id).bytes.toString('base64'),f.imageBase64);}finally{reopened.close();}
});
test('export capacity counts each expanded image reference before allocating the archive',async t=>{
  const store=vault(t);const f=await fixture();
  for(let i=0;i<20;i++)await store.ingest({...f,id:randomUUID()});
  assert.equal(store.stats().blobs,1);
  assert.throws(()=>store.exportArchive(1000),/too large/);
});
test('incremental arrival cursor includes late data and deletion tombstones',async t=>{
  const store=vault(t);const newer=await fixture(),older=await fixture({capturedAt:'2026-09-01T01:00:00.000Z'});
  await store.ingest(newer);const initial=store.updates(0);await store.ingest(older);
  const late=store.updates(initial.nextCursor);assert.equal(late.items[0].id,older.id);assert.equal(late.items[0].record?.capturedAt,older.capturedAt);
  store.delete(newer.id);assert.equal(store.updates(late.nextCursor).items[0].operation,'delete');
});
test('opening a legacy encrypted vault or reading an .aes object fails closed with migration guidance',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-legacy-encrypted-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const store=new Store(directory),f=await fixture(),saved=await store.ingest(f);
  const objectDir=join(store.assets.directory,saved.blobHash!);
  rmSync(join(objectDir,'0.plain'));writeFileSync(join(objectDir,'0.aes'),Buffer.from('legacy-ciphertext'));
  assert.throws(()=>store.image(f.id),/decrypt-legacy-vault\.mjs/);
  store.db.prepare("INSERT INTO runtime_state(key,value) VALUES('content-key-id',?)").run('ab'.repeat(32));
  store.close();
  assert.throws(()=>new Store(directory),/decrypt-legacy-vault\.mjs/);
});
