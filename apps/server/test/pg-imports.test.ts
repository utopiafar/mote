import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {SourceStore} from '../src/sources.js';
import {ImportStore,type ImportRuntime} from '../src/imports.js';

const file=(name:string,text:string)=>({name,dataBase64:Buffer.from(text).toString('base64')});
async function fixture(t:import('node:test').TestContext,runtime:ImportRuntime={}){
  const dir=await mkdtemp('/tmp/mote-pg-import-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  const files=new ArchivedFileStore(store),sources=new SourceStore(store);
  const stores:ImportStore[]=[];
  t.after(async()=>{for(const instance of stores.reverse())await instance.stop();await store.close();await rm(dir,{recursive:true,force:true});});
  async function open(){
    const instance=new ImportStore(store,files,sources,runtime);
    stores.push(instance);
    await instance.ready;
    return instance;
  }
  return {store,files,sources,imports:await open(),open};
}

test('request receipts deduplicate concurrent creation and survive restart and job deletion',async t=>{
  const {imports,open,store,files}=await fixture(t);
  const request={requestId:randomUUID(),files:[file('a.txt','Generated one'),file('b.txt','Generated two')]};
  const [first,duplicate]=await Promise.all([imports.create(request),imports.create(request)]);
  assert.equal(first.id,duplicate.id);
  assert.equal(first.files.length,2);
  assert.equal('createFingerprint' in first,false);
  assert.equal('workspace' in first,false);
  assert.equal((await files.read(first.files[0].id)).toString(),'Generated one');
  assert.equal((await imports.list()).length,1);
  await imports.stop();
  const next=await open();
  assert.equal((await next.create(request)).id,first.id);
  await assert.rejects(next.create({...request,instruction:'Different intent'}),{statusCode:409});
  assert.equal((await next.delete(first.id)).files,2);
  await assert.rejects(next.create(request),{statusCode:410});
  assert.equal((await store.db.all('SELECT request_id FROM import_create_requests')).length,1);
});

test('a plain text import uses the shared ingest path and persists one record with its original',async t=>{
  const {imports,store}=await fixture(t);
  const job=await imports.create({processing:'automatic',files:[file('generated.txt','Generated source line for import.')]});
  const result=await imports.prepare(job.id);
  assert.equal(result.status,'completed',result.error);
  assert.equal(result.progress.imported,1);
  const [record]=await store.evidence(result.captureIds);
  assert.match(record.ocrText,/Generated source line/);
  assert.equal(record.provenance?.sourceId,job.sourceId);
  assert.equal((await imports.confirm(job.id)).progress.imported,1);
  assert.equal((await store.db.all("SELECT id FROM file_control_state WHERE kind='capture_file' AND item_id=$1",[record.id])).length,1);
  assert.equal((await imports.delete(job.id)).captures,1);
  assert.deepEqual(await store.evidence(result.captureIds),[]);
});

import {ImportUploads} from '../src/import-uploads.js';

test('multipart upload replay waits for the archived file and shares its commit receipt',async t=>{
  const {store,files,imports}=await fixture(t);
  const uploads=new ImportUploads(store,files);
  t.after(()=>uploads.close());
  const data=Buffer.from('Generated staged file');
  const {id}=uploads.begin({name:'input.txt',sizeBytes:data.length});
  uploads.part(id,0,data);
  const [first,replay]=await Promise.all([uploads.commit(id),uploads.commit(id)]);
  assert.deepEqual(replay,first);
  assert.equal(uploads.status(id).fileId,first.id);
  assert.deepEqual(await files.read(first.id),data);
  const job=await imports.create({requestId:randomUUID(),archivedFileIds:[first.id]});
  assert.equal(job.files[0].id,first.id);
});

test('a failed original link rolls back the item and import progress before retry',async t=>{
  const {store,imports}=await fixture(t);
  const job=await imports.create({processing:'automatic',files:[file('generated.txt','Generated transaction test.')]});
  await store.db.run(`CREATE FUNCTION reject_import_link() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'generated failure'; END $$`);
  await store.db.run(`CREATE TRIGGER reject_import BEFORE INSERT ON file_control_state FOR EACH ROW
    WHEN (NEW.kind='capture_file') EXECUTE FUNCTION reject_import_link()`);
  const failed=await imports.prepare(job.id);
  assert.equal(failed.status,'failed');
  assert.equal(failed.progress.processed,0);
  assert.deepEqual(failed.captureIds,[]);
  assert.deepEqual(await store.db.all('SELECT id FROM items WHERE source_id=$1',[job.sourceId]),[]);
  await store.db.run('DROP TRIGGER reject_import ON file_control_state');
  const retried=await imports.retry(job.id);
  assert.equal(retried.status,'completed',retried.error);
  assert.equal(retried.progress.imported,1);
  assert.equal(retried.captureIds.length,1);
});

test('cancelling a parser fences its late preview and retains the original',async t=>{
  const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const {imports,files}=await fixture(t,{prepare:async()=>{
    started.resolve();await release.promise;
    return {summary:'late result'};
  }});
  const job=await imports.create({files:[file('generated.custom','Generated unparsed original')]});
  const work=imports.prepare(job.id);
  await started.promise;
  try{
    assert.equal((await imports.cancel(job.id)).status,'cancelled');
  }finally{release.resolve();}
  assert.equal((await work).status,'cancelled');
  const saved=await imports.get(job.id);
  assert.equal(saved.status,'cancelled');
  assert.equal(saved.preview,undefined);
  assert.equal((await files.read(job.files[0].id)).toString(),'Generated unparsed original');
});

test('directory imports stream the verified original before accepting the receipt',async t=>{
  const {files,imports}=await fixture(t);
  const source=await mkdtemp('/tmp/mote-pg-import-input-');
  t.after(()=>rm(source,{recursive:true,force:true}));
  const bytes=Buffer.alloc(5*1024*1024+123,42);
  const {writeFile}=await import('node:fs/promises');
  await writeFile(source+'/generated.bin',bytes);
  const job=await imports.create({directory:source});
  assert.equal(job.files.length,1);
  assert.equal(job.files[0].sizeBytes,bytes.length);
  assert.deepEqual(await files.read(job.files[0].id),bytes);
});
