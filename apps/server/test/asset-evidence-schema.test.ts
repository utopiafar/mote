import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync,constants} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {installSchemaPlan,type SchemaInstallation} from '../src/schema-installation.js';
import {unifiedStorageSchemaInstallation} from '../src/unified-storage.js';
import {assetSchemaInstallation,archivedFilesSchemaInstallation,evidenceMaterialLineageSchemaInstallation,evidenceDependenciesWithoutMaterialsInstallation,evidenceDependenciesWithMaterialsInstallation} from '../src/asset-evidence-schema.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {installEvidenceDependencies} from '../src/evidence-dependencies.js';

const schema=(db:DatabaseSync)=>db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
const table=(db:DatabaseSync,name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
// V2 installs the shared storage first. Asset-specific steps now remove the
// retired projections, and a failure partway through must roll that removal back.
const plan=(entry:SchemaInstallation)=>entry.requires.includes('unified-storage')?[unifiedStorageSchemaInstallation,entry]:[entry];
const denyDrop=(name:string,operation=Number(constants.SQLITE_DROP_TABLE))=>(db:DatabaseSync)=>
 db.setAuthorizer((code,object)=>code===operation&&object===name?constants.SQLITE_DENY:constants.SQLITE_OK);
const repair=(db:DatabaseSync)=>db.setAuthorizer(null);
const cases:Array<{installation:SchemaInstallation;setup:(db:DatabaseSync)=>void;fault:(db:DatabaseSync)=>void;repair:(db:DatabaseSync)=>void;label?:string}>=[
 {installation:assetSchemaInstallation,setup:db=>db.exec('CREATE TABLE asset_parts(marker);CREATE TABLE asset_pins(marker)'),fault:denyDrop('asset_pins'),repair},
 {installation:archivedFilesSchemaInstallation,setup:db=>db.exec('CREATE TABLE capture_files(marker);CREATE TABLE file_blobs(marker)'),fault:denyDrop('file_blobs'),repair},
 {installation:evidenceMaterialLineageSchemaInstallation,setup:db=>{
   installSchemaPlan(db,[unifiedStorageSchemaInstallation]);
   db.exec('CREATE TABLE artifact_material_inputs(marker)');
 },fault:denyDrop('artifact_material_inputs'),repair},
 {installation:assetSchemaInstallation,label:'capture references',setup:db=>db.exec(`
   CREATE TRIGGER asset_captures_insert AFTER INSERT ON generated_outer BEGIN SELECT 1; END;
   CREATE TRIGGER asset_captures_update AFTER UPDATE ON generated_outer BEGIN SELECT 1; END;`),
  fault:denyDrop('asset_captures_update',constants.SQLITE_DROP_TRIGGER),repair},
 {installation:evidenceDependenciesWithoutMaterialsInstallation,setup:db=>db.exec("CREATE VIEW evidence_dependency_edges AS SELECT 'generated-old' parent_kind"),fault:db=>db.setAuthorizer(code=>code===constants.SQLITE_CREATE_VIEW?constants.SQLITE_DENY:constants.SQLITE_OK),repair:db=>db.setAuthorizer(null)},
];

for(const entry of cases)for(const nested of [false,true])test(`native tail failure restores ${entry.label??entry.installation.owner}${nested?' and caller transaction/savepoint; outer rollback retries':''}`,()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('PRAGMA foreign_keys=ON;CREATE TABLE generated_outer(value TEXT)');entry.setup(db);entry.fault(db);
  if(nested)db.exec("BEGIN;INSERT INTO generated_outer VALUES('before');SAVEPOINT generated_caller");
  const before=schema(db);
  assert.throws(()=>installSchemaPlan(db,plan(entry.installation)),/not authorized|already (a table|an index) named/);assert.deepEqual(schema(db),before);assert.equal(db.isTransaction,nested);
  if(nested){db.exec("INSERT INTO generated_outer VALUES('after');ROLLBACK TO generated_caller;RELEASE generated_caller");assert.deepEqual(db.prepare('SELECT value FROM generated_outer').all().map(row=>row.value),['before']);}
  entry.repair(db);installSchemaPlan(db,plan(entry.installation));const installed=schema(db);assert.notDeepEqual(installed,before);assert.equal(db.isTransaction,nested);
  if(nested){
   db.exec('ROLLBACK');assert.deepEqual(schema(db),before);entry.repair(db);installSchemaPlan(db,plan(entry.installation));assert.deepEqual(schema(db),installed);assert.equal(db.isTransaction,false);
  }
  installSchemaPlan(db,plan(entry.installation));assert.deepEqual(schema(db),installed);
 }finally{db.setAuthorizer(null);db.close();}
});

test('asset evidence owners validate actual prerequisites without activating unrelated schemas',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  for(const step of [archivedFilesSchemaInstallation,assetSchemaInstallation]){
   assert.throws(()=>installSchemaPlan(db,[step]),/missing owner unified-storage/);
   assert.deepEqual(schema(db),[]);
  }
  assert.throws(()=>installSchemaPlan(db,[evidenceMaterialLineageSchemaInstallation]),/table:item_outputs/);
  db.exec("CREATE VIEW item_outputs AS SELECT 'generated' id");
  assert.throws(()=>installSchemaPlan(db,[evidenceMaterialLineageSchemaInstallation]),/table:item_outputs/);
  db.exec('DROP VIEW item_outputs');
  installSchemaPlan(db,plan(assetSchemaInstallation));
  assert.equal(table(db,'assets'),true);
  for(const name of ['captures','material_heads','memories','asset_references','asset_pins','artifact_material_inputs'])assert.equal(table(db,name),false);
 }finally{db.close();}
});

test('dependency view preserves both material variants and forward references across outer rollback',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  installSchemaPlan(db,[evidenceDependenciesWithoutMaterialsInstallation]);const original=schema(db);assert.equal(table(db,'memories'),false);assert.equal(table(db,'material_evidence'),false);
  db.exec('BEGIN');installSchemaPlan(db,[evidenceDependenciesWithMaterialsInstallation]);assert.match(String(db.prepare("SELECT sql FROM sqlite_master WHERE name='evidence_dependency_edges'").get()!.sql),/FROM evidence_links d .*d.owner_type='material_anchor'/);db.exec('ROLLBACK');assert.deepEqual(schema(db),original);
  installSchemaPlan(db,[evidenceDependenciesWithMaterialsInstallation]);assert.notDeepEqual(schema(db),original);
 }finally{db.close();}
});

test('asset producer projections reconnect after caller rollback and preserve live references',t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-asset-projection-')),store=new Store(directory);
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 const db=store.db;
 db.exec('CREATE TABLE archived_files(marker);BEGIN');
 new ArchivedFileStore(store);assert.equal(table(db,'archived_files'),false);
 db.exec('ROLLBACK');assert.equal(table(db,'archived_files'),true);
 const files=new ArchivedFileStore(store),bytes=Buffer.from('Generated live asset'),file=files.put({name:'generated.bin',bytes});
 assert.equal(table(db,'archived_files'),false);
 assert.equal(db.prepare("SELECT asset_hash FROM items WHERE id=? AND kind='archived_file'").get(file.id)!.asset_hash,file.hash);
 assert.equal(db.prepare("SELECT count(*) n FROM file_control_state WHERE kind='asset_pin'").get()!.n,0);
 store.assets.sweep();assert.deepEqual(files.read(file.id),bytes);
});

test('archived asset capture evidence survives restart then deletion removes attachments and read authority',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-asset-evidence-restart-'));let store=new Store(directory);
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 let files=new ArchivedFileStore(store),sources=new SourceStore(store);installEvidenceDependencies(store);
 const bytes=Buffer.from('Generated original evidence bytes'),file=files.put({name:'generated.txt',mimeType:'text/plain',bytes});sources.register({id:'generated-upload',name:'Generated upload',kind:'upload',deviceId:'generated',platform:'import',retention:'archive'});
 const capture=await sources.upsert('generated-upload',{externalId:'generated-entry',revision:'v1',observedAt:'2026-11-17T00:00:00Z',kind:'file',layer:'original',text:'Generated authored evidence',document:{fileId:file.id,timeBasis:'unknown',contentRole:'authored'}});files.attach(capture.id,[file.id]);
 assert.equal(store.evidence([capture.id])[0].provenance?.document?.fileId,file.id);assert.deepEqual(files.read(file.id),bytes);const hash=file.hash;
 store.close();store=new Store(directory);files=new ArchivedFileStore(store);sources=new SourceStore(store);installEvidenceDependencies(store);assert.deepEqual(files.read(file.id),bytes);assert.equal(files.listForCapture(capture.id)[0].hash,hash);assert.equal(store.evidence([capture.id]).length,1);
 store.delete(capture.id);assert.equal(store.evidence([capture.id]).length,0);assert.deepEqual(files.listForCapture(capture.id),[]);assert.throws(()=>files.attach(capture.id,[file.id]),{statusCode:409});assert.equal(store.db.prepare("SELECT count(*) n FROM file_control_state WHERE kind='asset_pin'").get()!.n,0);
 store.close();store=new Store(directory);files=new ArchivedFileStore(store);assert.equal(store.evidence([capture.id]).length,0);assert.deepEqual(files.listForCapture(capture.id),[]);
});
