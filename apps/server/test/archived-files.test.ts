import {openTestStore} from './helpers/pg-test-harness.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ArchivedFileStore} from '../src/archived-files.js';
import {SourceStore} from '../src/sources.js';

test('generic originals preserve bytes, names and MIME with content-addressed deduplication',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-files-')),store=await openTestStore(directory),files=new ArchivedFileStore(store);t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const bytes=Buffer.from([0,1,255,50]),first=await files.put({name:'fixture/附件.bin',bytes,mimeType:'application/x-fixture'});
  assert.deepEqual(await files.read(first.id),bytes);assert.equal(first.name,'附件.bin');
  assert.equal((await files.put({name:'fixture/附件.bin',bytes,mimeType:'application/x-fixture'})).id,first.id);
  assert.notEqual((await files.put({name:'copy.bin',bytes})).id,first.id);
  assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM assets'))?.n,1);
  await assert.rejects(async ()=>await files.put({name:'../escape',bytes}),/traverse/);await assert.rejects(async ()=>await files.put({name:'/escape',bytes}),/Invalid/);
});
test('ordinary and recorder media above the parser budget keep their full portable archive round trip',async t=>{
 const originDirectory=mkdtempSync(join(tmpdir(),'mote-recording-original-')),restoreDirectory=mkdtempSync(join(tmpdir(),'mote-recording-restore-'));
 const origin=await openTestStore(originDirectory),restored=await openTestStore(restoreDirectory);t.after(async ()=>{await origin.close();await restored.close();for(const directory of [originDirectory,restoreDirectory])rmSync(directory,{recursive:true,force:true});});
 const files=new ArchivedFileStore(origin),bytes=Buffer.alloc(68*1024*1024,7);
 const file=await files.putRecordingMedia({name:'generated-large.wav',mimeType:'audio/wav',bytes},()=>{});
 assert.equal((await files.put({name:'generated-large.wav',mimeType:'audio/wav',bytes})).id,file.id,'ordinary archival shares the same original despite the separate parser budget');
 const archive=await origin.exportArchive(110*1024*1024);assert.ok(archive.files[0].dataBase64.length>90_000_000);await restored.importArchive(archive);
 const restoredFiles=new ArchivedFileStore(restored);assert.deepEqual(await restoredFiles.get(file.id),file);assert.equal((await restoredFiles.read(file.id)).equals(bytes),true);
});
test('revoked archive authorization leaves no asset or original row',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-files-fence-')),store=await openTestStore(directory),files=new ArchivedFileStore(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const bytes=Buffer.from('Generated ZIP expansion child');let checks=0;
  await assert.rejects(async ()=>await files.putParts({name:'archive.contents/child.txt'},[bytes],bytes.length,()=>{
    if(++checks===4)throw Error('generated grant revoked');
  }),/grant revoked/);
  assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM assets'))?.n,0);
  assert.equal((await store.db.get("SELECT COUNT(*) AS n FROM items WHERE kind='archived_file'"))?.n,0);
  assert.deepEqual(readdirSync(store.assets.directory),[]);
});
test('originals store .plain content and detect corrupted content',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-files-')),store=await openTestStore(directory),files=new ArchivedFileStore(store);t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const bytes=Buffer.from('synthetic original'),file=await files.put({name:'fixture.bin',bytes});
  assert.deepEqual(await files.read(file.id),bytes);assert.deepEqual(readFileSync(join(store.assets.directory,file.hash,'0.plain')),bytes);
});
test('portable archive restores original bytes, stable file IDs and attachment relations',async t=>{
 const originDirectory=mkdtempSync(join(tmpdir(),'mote-file-origin-')),restoreDirectory=mkdtempSync(join(tmpdir(),'mote-file-restore-'));
 const origin=await openTestStore(originDirectory),restored=await openTestStore(restoreDirectory);t.after(async ()=>{await origin.close();await restored.close();rmSync(originDirectory,{recursive:true,force:true});rmSync(restoreDirectory,{recursive:true,force:true});});
 const files=new ArchivedFileStore(origin),sources=new SourceStore(origin),file=await files.put({name:'synthetic.docx',bytes:Buffer.from('synthetic original bytes'),mimeType:'application/x-fixture'}),attachment=await files.put({name:'synthetic.bin',bytes:Buffer.from([0,255,8])});
 await sources.register({id:'portable-files',name:'Synthetic archive',kind:'upload',deviceId:'synthetic',platform:'import',retention:'archive'});
 const capture=await sources.upsert('portable-files',{externalId:'entry',revision:'v1',observedAt:'2026-09-15T12:00:00Z',kind:'file',layer:'original',text:'Synthetic authored text',document:{fileId:file.id,timeBasis:'unknown',contentRole:'authored',attachments:[{id:attachment.id,name:attachment.name}]}});await files.attach(capture.id,[file.id,attachment.id]);
 const archive=await origin.exportArchive(100000);assert.equal(archive.files.length,2);assert.equal('import_jobs'in archive,false);assert.equal('settings'in archive,false);
 await restored.importArchive(archive);
 const replay=new SourceStore(restored),restoredFiles=new ArchivedFileStore(restored);
 assert.equal((await replay.getSource('portable-files')).enabled,false);
 assert.deepEqual(await restoredFiles.listForCapture(capture.id),[]);
 await replay.update('portable-files',{enabled:true});
 assert.deepEqual(await restoredFiles.get(file.id),file);assert.equal((await restoredFiles.read(file.id)).toString(),'synthetic original bytes');assert.deepEqual(await restoredFiles.read(attachment.id),Buffer.from([0,255,8]));assert.equal((await restoredFiles.listForCapture(capture.id)).length,2);
 assert.equal((await restored.evidence([capture.id]))[0].provenance?.document?.fileId,file.id);assert.deepEqual(readFileSync(join(restored.assets.directory,file.hash,'0.plain')),await restoredFiles.read(file.id));
 assert.equal((await restored.importArchive(archive)).duplicates,1);
});
test('portable file validation, PostgreSQL failure and late rollback leave no partial originals',async t=>{
 const originDirectory=mkdtempSync(join(tmpdir(),'mote-file-origin-')),restoreDirectory=mkdtempSync(join(tmpdir(),'mote-file-restore-')),quotaDirectory=mkdtempSync(join(tmpdir(),'mote-file-quota-'));
 const origin=await openTestStore(originDirectory),restored=await openTestStore(restoreDirectory),quota=await openTestStore(quotaDirectory,{});t.after(async ()=>{await origin.close();await restored.close();await quota.close();for(const path of [originDirectory,restoreDirectory,quotaDirectory])rmSync(path,{recursive:true,force:true});});
 const file=await new ArchivedFileStore(origin).put({name:'fixture.bin',bytes:Buffer.from('synthetic original')});const archive=await origin.exportArchive(10000);
 await assert.rejects(restored.importArchive({...archive,files:[{...archive.files[0],dataBase64:Buffer.from('corrupt').toString('base64')}]}),/checksum/);assert.equal((await restored.db.get("SELECT COUNT(*) AS n FROM items WHERE kind='archived_file'"))?.n,0);
 await assert.rejects(restored.importArchive({...archive,sourceHeads:[{source_id:'missing',external_id:'entry',capture_id:randomUUID(),deleted:0,observed_at:'2026-09-15T12:00:00Z'}]}),/Source pointer has no revision/);assert.equal((await restored.db.get("SELECT COUNT(*) AS n FROM items WHERE kind='archived_file'"))?.n,0);assert.deepEqual(readdirSync(restored.assets.directory),[]);
 new ArchivedFileStore(quota);const recover=await rejectPgWrites(quota,'items');await assert.rejects(quota.importArchive(archive),/Generated PostgreSQL write failure/);await recover();assert.deepEqual(readdirSync(quota.assets.directory),[]);await assert.rejects(async ()=>await origin.exportArchive(20),{statusCode:413});assert.equal((await new ArchivedFileStore(origin).read(file.id)).toString(),'synthetic original');
});
