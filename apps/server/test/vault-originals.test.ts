import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ArchivedFileStore} from '../src/archived-files.js';
import {openTestStore,testDatabaseUrl} from './helpers/pg-test-harness.js';
import {createBackup} from '../../../scripts/vault-backup.mjs';

async function fixture(t:TestContext){
  const root=await mkdtemp(join(tmpdir(),'originals-')),source=join(root,'data'),store=await openTestStore(source);
  t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true});});
  const archives=new ArchivedFileStore(store),input={name:'receipt.txt',bytes:Buffer.from('generated original')};
  const file=await archives.put(input);
  const backup=async()=>createBackup(source,join(root,'backup'),await testDatabaseUrl(source));
  return {store,archives,file,input,backup};
}

test('a conflicting archive digest cannot redirect a read or be reused by dedup',async t=>{
  const {store,archives,input,file}=await fixture(t);
  const other=await archives.put({name:'other.txt',bytes:Buffer.from('different original')});
  await store.db.run('UPDATE items SET metadata_json=$2 WHERE id=$1',[file.id,{...file,hash:other.hash}]);
  await assert.rejects(archives.read(file.id),/archived original/i);
  await assert.rejects(archives.put(input),/archived original/i);
});

for(const kind of ['recording_media','recording_export','import_job']){
  test(kind+' independently retains a shared original at deletion',async t=>{
    const {store,archives,file,input}=await fixture(t);
    if(kind==='import_job')await store.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)',['import_job:other',JSON.stringify({files:[file]})]);
    else await store.db.run('INSERT INTO connector_sync_state(id,item_id,kind,content_text,metadata_json) VALUES($1,$2,$3,$4,$5)',
      ['receipt','source',kind,kind==='recording_media'?file.id:'empty',{file_id:file.id}]);
    assert.deepEqual(await archives.removeUnreferenced([file.id],new Set()),{files:0,bytes:0});
    await store.assets.sweep();
    assert.deepEqual(await archives.read(file.id),input.bytes);
  });
}
test('a recording receipt without its archive cannot be published in a portable backup',async t=>{
  const {store,file,backup}=await fixture(t);
  await store.db.run("INSERT INTO connector_sync_state(id,item_id,kind,content_text) VALUES('receipt','source','recording_media',$1)",[file.id]);
  await store.db.run('DELETE FROM items WHERE id=$1',[file.id]);
  await assert.rejects(backup(),/archived original/i);
});
for(const kind of ['recording_media','import_job']){
  test('GC cannot destroy the last bytes of an unresolved '+kind+' receipt',async t=>{
    const {store,file,input,backup}=await fixture(t);
    if(kind==='import_job')await store.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)',['import_job:lost',JSON.stringify({files:[file]})]);
    else await store.db.run("INSERT INTO connector_sync_state(id,item_id,kind,content_text) VALUES('receipt','source','recording_media',$1)",[file.id]);
    await store.db.run('DELETE FROM items WHERE id=$1',[file.id]);
    await assert.rejects(backup(),/archived original/i);
    await assert.rejects(store.assets.sweep(),/archived original/i);
    assert.ok(await store.db.get('SELECT FROM assets WHERE hash=$1',[file.hash]));
    await store.db.run('DELETE FROM assets WHERE hash=$1',[file.hash]);
    // Physical unlink is an afterCommit hook. Inspect the underlying refusal
    // as well as the transaction's hook error and the actual bytes on disk.
    await assert.rejects(store.assets.sweep(),error=>{
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length,1);
      assert.equal(error.errors[0].statusCode,409);
      assert.match(error.errors[0].message,/archived original/i);
      return true;
    });
    assert.deepEqual(await readFile(join(store.assets.directory,file.hash,'0.plain')),input.bytes);
  });
}
test('a missing registry row never makes a referenced chunk safe to unlink',async t=>{
  const {store,file,input}=await fixture(t);
  await store.db.run('DELETE FROM assets WHERE hash=$1',[file.hash]);
  await store.assets.sweep();
  assert.deepEqual(await readFile(join(store.assets.directory,file.hash,'0.plain')),input.bytes);
});
test('a live reader holds the same GC exclusion through deletion and sweeping',async t=>{
  const {store,archives,file}=await fixture(t);
  const stream=store.assets.bytes(file.hash);
  try{
    assert.equal((await stream.next()).done,false);
    await archives.removeUnreferenced([file.id],new Set());
    assert.deepEqual(await store.deletion.gcOrphanAssets(),[]);
    assert.equal((await store.assets.get(file.hash)).hash,file.hash);
  }finally{await stream.return(undefined);}
  assert.equal(await store.assets.sweep(),1);
});

import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {ImportUploads} from '../src/import-uploads.js';

test('a live original cannot be turned into a snapshot sentinel by clearing the reader digest',async t=>{
  const {store,backup}=await fixture(t);
  const sources=new SourceStore(store),files=new FileStore(store,sources);
  try{
    await sources.register({id:'generated',kind:'custom',name:'Generated',deviceId:'generated',platform:'import'});
    const ack=await files.transcriptRevision('generated',{externalId:'recording',kind:'file',title:'Generated',deleted:false,
      observedAt:'2026-10-01T00:00:00Z',document:{contentRole:'transcript'}},'original',
      {durationMs:1000,coverage:'full',engine:'generated',segments:[{text:'original',startMs:0,endMs:1000}]},()=>{});
    await store.db.run("UPDATE file_control_state SET content_text='' WHERE item_id=$1 AND kind='file_version'",[ack.id]);
    await assert.rejects(backup(),/file original/i);
    const row=await store.db.get<{hash:string}>("SELECT metadata_json->>'object_hash' hash FROM file_control_state WHERE item_id=$1 AND kind='file_version'",[ack.id]);
    assert.ok(row?.hash);const original=await store.assets.read(row.hash);
    await store.db.run('UPDATE files SET asset_hash=NULL WHERE id=$1',[ack.id]);
    await assert.rejects(store.assets.sweep(),/file original/i);
    assert.deepEqual(await store.assets.read(row.hash),original);
    await store.db.run('DELETE FROM assets WHERE hash=$1',[row.hash]);
    await assert.rejects(store.assets.discardUnregistered([row.hash]),/file original/i);
    assert.deepEqual(await readFile(join(store.assets.directory,row.hash,'0.plain')),original);
  }finally{await files.close();}
});

test('cancellation while installing a small upload cannot leave an unacknowledged archived item',async t=>{
  const {store,archives}=await fixture(t);
  const uploads=new ImportUploads(store,archives),controller=new AbortController();
  const bytes=Buffer.from('generated small upload'),{id}=uploads.begin({name:'small.txt',sizeBytes:bytes.length});
  uploads.part(id,0,bytes);
  const put=store.assets.putParts.bind(store.assets);
  const hook=t.mock.method(store.assets,'putParts',async(...args:Parameters<typeof put>)=>{
    const asset=await put(...args);controller.abort();return asset;
  });
  try{
    await assert.rejects(uploads.commit(id,controller.signal),{name:'AbortError'});
    assert.equal(await store.db.get("SELECT FROM items WHERE kind='archived_file' AND title='small.txt'"),undefined);
    hook.mock.restore();
    const file=await uploads.commit(id);
    assert.deepEqual(await archives.read(file.id),bytes);
  }finally{await uploads.close();}
});

test('generic release and deletion cannot invalidate a retained archive receipt',async t=>{
  const {store,file,archives,input}=await fixture(t);
  await store.db.run("INSERT INTO connector_sync_state(id,item_id,kind,content_text) VALUES('receipt','source','recording_media',$1)",[file.id]);
  await assert.rejects(store.deletion.releaseOriginalAsset({itemIds:[file.id]}),{statusCode:409});
  await assert.rejects(store.deletion.hardDeleteItem(file.id),{statusCode:409});
  assert.deepEqual(await archives.read(file.id),input.bytes);
});

test('registering a new owner excludes removal even if deletion began before publication',async t=>{
  const {store,file,archives,input}=await fixture(t);
  const {promise:entered,resolve:locked}=Promise.withResolvers<void>();
  const {promise:wait,resolve:release}=Promise.withResolvers<void>();
  const publishing=archives.registerExisting(file.id,async value=>{
    locked();await wait;
    await store.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)',['import_job:new',JSON.stringify({files:[value]})]);
  });
  await entered;
  const deleting=archives.removeUnreferenced([file.id]);
  try{
    for(let i=0;i<100;i++){
      if(await store.db.get("SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%archived_file%FOR UPDATE%'"))break;
      assert.ok(i<99,'deletion must wait for the archive registration');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
  }finally{release();await publishing;}
  assert.equal((await deleting).files,0);
  assert.deepEqual(await archives.read(file.id),input.bytes);
});
