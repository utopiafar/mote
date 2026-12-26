import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SourceStore} from '../src/sources.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';

// The shared installer owns these objects. Replace late SQLite DROP denials
// (parts, archived blobs, material inputs, capture triggers and dependency
// edges) with PostgreSQL DDL refusals on the corresponding live indexes.
for(const index of ['asset_pins_hash','items_asset','evidence_links_material','asset_references_hash','evidence_links_target']){
 for(const nested of [false,true])test(`asset dependency DDL failure restores ${index}${nested?' and caller transaction':''}`,async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,index,nested);
 });
}

test('epoch installer requires actual output and asset tables and leaves no retired projections',async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 for(const name of ['assets','item_outputs']){
  await db.exec(`CREATE VIEW ${name} AS SELECT 'generated' id`);
  const before=await schemaSnapshot(db);
  await assert.rejects(installPgEpoch8Schema(db),error=>['42809','42703'].includes(error.code));
  assert.deepEqual(await schemaSnapshot(db),before);
  await db.exec(`DROP VIEW ${name}`);
 }
 await installPgEpoch8Schema(db);
 const schema=await schemaSnapshot(db);
 for(const name of ['assets','asset_pins','asset_references','items','item_outputs'])assert.ok(schema.some(row=>row.name===name&&row.type==='r'),name);
 for(const name of ['captures','material_heads','asset_parts','capture_files','file_blobs','artifact_material_inputs','archived_files'])
  assert.ok(!schema.some(row=>row.name===name),name);
 await assert.rejects(db.run("INSERT INTO asset_references(owner_type,owner_id,role,asset_hash) VALUES('item','generated','file','missing')"),{code:'23503'});
});

test('dependency view resolves forward references with and without material anchors across outer rollback',async t=>{
 const {db,close}=await createTestPgDatabase();t.after(close);
 await db.exec(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id)
   VALUES('memory','generated-memory','item','generated-original')`);
 const read=()=>db.all("SELECT parent_kind,parent_id FROM evidence_dependency_edges WHERE child_kind='memory' AND child_id='generated-memory'");
 const original=[{parent_kind:'capture',parent_id:'generated-original'}],before=await schemaSnapshot(db);
 assert.deepEqual(await read(),original);
 const rollback=Error('rollback generated anchor');
 const publish=async()=>{
  await db.exec(`INSERT INTO material_state(id,item_id,kind,revision,content_text)
    VALUES('me:generated-original','generated-material','material_evidence','1','generated-original')`);
  await installPgEpoch8Schema(db);
  assert.deepEqual(await read(),[{parent_kind:'material_evidence',parent_id:'generated-original'}]);
 };
 await assert.rejects(db.transaction(async()=>{await publish();throw rollback;}),error=>error===rollback);
 assert.deepEqual(await schemaSnapshot(db),before);assert.deepEqual(await read(),original);
 await publish();assert.deepEqual(await schemaSnapshot(db),before);
});

test('archived file publication reconnects after caller rollback and preserves live asset references',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-asset-projection-')),store=await openTestStore(directory);
 t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const {db}=store,bytes=Buffer.from('Generated live asset'),rollback=Error('rollback generated file');
 const put=()=>new ArchivedFileStore(store).put({name:'generated.bin',bytes});
 await assert.rejects(db.transaction(async()=>{await put();throw rollback;}),error=>error===rollback);
 assert.deepEqual(await db.all("SELECT id FROM items WHERE kind='archived_file'"),[]);
 const files=new ArchivedFileStore(store),file=await put();
 assert.equal((await db.get("SELECT asset_hash FROM items WHERE id=$1 AND kind='archived_file'",[file.id]))!.asset_hash,file.hash);
 assert.equal((await db.get("SELECT count(*) n FROM asset_pins"))!.n,0);
 await store.assets.sweep();assert.deepEqual(await files.read(file.id),bytes);
});

test('archived asset capture evidence survives restart then deletion removes attachments and read authority',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-asset-evidence-restart-'));let store=await openTestStore(directory);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 let files=new ArchivedFileStore(store),sources=new SourceStore(store);
 const bytes=Buffer.from('Generated original evidence bytes'),file=await files.put({name:'generated.txt',mimeType:'text/plain',bytes});await sources.register({id:'generated-upload',name:'Generated upload',kind:'upload',deviceId:'generated',platform:'import',retention:'archive'});
 const capture=await sources.upsert('generated-upload',{externalId:'generated-entry',revision:'v1',observedAt:'2026-11-17T00:00:00Z',kind:'file',layer:'original',text:'Generated authored evidence',document:{fileId:file.id,timeBasis:'unknown',contentRole:'authored'}});await files.attach(capture.id,[file.id]);
 assert.equal((await store.evidence([capture.id]))[0].provenance?.document?.fileId,file.id);assert.deepEqual(await files.read(file.id),bytes);const hash=file.hash;
 await store.close();store=await openTestStore(directory);files=new ArchivedFileStore(store);sources=new SourceStore(store);assert.deepEqual(await files.read(file.id),bytes);assert.equal((await files.listForCapture(capture.id))[0].hash,hash);assert.equal((await store.evidence([capture.id])).length,1);
 await store.delete(capture.id);assert.equal((await store.evidence([capture.id])).length,0);assert.deepEqual(await files.listForCapture(capture.id),[]);await assert.rejects(async ()=>await files.attach(capture.id,[file.id]),{statusCode:409});assert.equal((await store.db.get("SELECT count(*) n FROM asset_pins"))!.n,0);
 await store.close();store=await openTestStore(directory);files=new ArchivedFileStore(store);assert.equal((await store.evidence([capture.id])).length,0);assert.deepEqual(await files.listForCapture(capture.id),[]);
});
