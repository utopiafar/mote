import test from 'node:test';
import assert from 'node:assert/strict';
import {constants} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {createAuthorizationPlatform} from '../src/plugins/authorization-platform.js';
import {testVault} from './fixtures/plugin-runtime-vault.js';

const schema=(store:Store)=>store.db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all();
const exists=(store:Store,name:string)=>Boolean(store.db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name));
function fixture(t:import('node:test').TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-background-schema-')),store=new Store(directory);
 const controls:BackgroundModelAuthorization[]=[];
 t.after(()=>{store.db.setAuthorizer(null);for(const control of controls)control.close();if(store.db.isTransaction)store.db.exec('ROLLBACK');store.close();rmSync(directory,{recursive:true,force:true});});
 return {store,open(){const control=new BackgroundModelAuthorization(store,()=>[]);controls.push(control);return control;}};
}
function denyAuthTable(store:Store){
 store.db.setAuthorizer((code,name)=>code===constants.SQLITE_CREATE_TABLE&&name==='background_model_authorization'?constants.SQLITE_DENY:constants.SQLITE_OK);
}

test('opening a vault with the previous revision-zero seed preserves its saved switch',t=>{
 const f=fixture(t),existing={revision:0,state:'off',excludedSourceIds:[]};
 f.store.db.exec('CREATE TABLE background_model_authorization(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL)');
 f.store.db.prepare('INSERT INTO background_model_authorization(id,json) VALUES(1,?)').run(JSON.stringify(existing));
 assert.deepEqual(f.open().view(),existing);
});

test('opening an existing vault backfills legacy step authority and drops retired ledger tables idempotently',t=>{
 const f=fixture(t),{store}=f,existing={revision:4,state:'off',excludedSourceIds:['src-a']};
 store.db.exec(`CREATE TABLE background_model_authorization(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL);
  CREATE TABLE background_model_receipts(seq INTEGER PRIMARY KEY AUTOINCREMENT,identity TEXT NOT NULL UNIQUE,source_id TEXT NOT NULL,eligible INTEGER NOT NULL);
  CREATE TABLE background_model_lineage(identity TEXT NOT NULL,original TEXT NOT NULL,PRIMARY KEY(identity,original));
  CREATE TABLE background_model_work(id TEXT PRIMARY KEY,json TEXT NOT NULL);
  CREATE TABLE background_model_trigger_claims(original TEXT NOT NULL,purpose TEXT NOT NULL,work_id TEXT NOT NULL REFERENCES background_model_work(id),PRIMARY KEY(original,purpose));
  CREATE TABLE background_model_step_authority(step_id TEXT PRIMARY KEY,work_id TEXT NOT NULL REFERENCES background_model_work(id));
  CREATE TABLE IF NOT EXISTS execution_steps(id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,kind TEXT NOT NULL,pool TEXT NOT NULL,input TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL DEFAULT 0,error TEXT,fence TEXT,lease_until INTEGER NOT NULL DEFAULT 0,recovery_deadline INTEGER,created_at INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL DEFAULT 0);`);
 store.db.prepare('INSERT INTO background_model_authorization(id,json) VALUES(1,?)').run(JSON.stringify(existing));
 store.db.prepare('INSERT INTO background_model_work VALUES(?,?)').run('batch:auto-b',JSON.stringify({id:'batch:auto-b',kind:'automatic',purpose:'assistant',roots:[]}));
 store.db.prepare('INSERT INTO background_model_work VALUES(?,?)').run('batch:manual-b',JSON.stringify({id:'batch:manual-b',kind:'manual',roots:[],connections:[]}));
 store.db.prepare('INSERT INTO background_model_work VALUES(?,?)').run('owner-retry-mem',JSON.stringify({id:'owner-retry-mem',kind:'manual',roots:['memory:j1'],connections:[]}));
 store.db.prepare('INSERT INTO background_model_work VALUES(?,?)').run('auto-generic',JSON.stringify({id:'auto-generic',kind:'automatic',purpose:'working',roots:[]}));
 store.db.prepare("INSERT INTO execution_steps(id,operation_id,kind,pool,input,state) VALUES('batch:auto-b:item:0','op:1','batch.item','batch','{\"batchId\":\"auto-b\"}','waiting')").run();
 store.db.prepare("INSERT INTO execution_steps(id,operation_id,kind,pool,input,state) VALUES('batch:manual-b:item:0','op:2','batch.item','batch','{\"batchId\":\"manual-b\"}','waiting')").run();
 store.db.prepare("INSERT INTO execution_steps(id,operation_id,kind,pool,input,state) VALUES('mem-step-1','memory:j1','memory.batch','memory','{\"jobId\":\"j1\"}','waiting')").run();
 store.db.prepare("INSERT INTO execution_steps(id,operation_id,kind,pool,input,state) VALUES('generic-step-1','gen:1','generated.step','generated','{}','waiting')").run();
 store.db.prepare('INSERT INTO background_model_step_authority VALUES(?,?)').run('batch:auto-b:item:0','batch:auto-b');
 store.db.prepare('INSERT INTO background_model_step_authority VALUES(?,?)').run('batch:manual-b:item:0','batch:manual-b');
 store.db.prepare('INSERT INTO background_model_step_authority VALUES(?,?)').run('mem-step-1','owner-retry-mem');
 store.db.prepare('INSERT INTO background_model_step_authority VALUES(?,?)').run('generic-step-1','auto-generic');
 store.db.prepare("INSERT OR REPLACE INTO storage_ledger_meters(name,plugin,expression) VALUES('background_model_work','authorization-platform','128')").run();
 const control=f.open();
 assert.deepEqual(control.view(),existing);
 for(const retired of ['background_model_receipts','background_model_lineage','background_model_work','background_model_trigger_claims','background_model_step_authority']){
  assert.equal(exists(store,retired),false,`${retired} should be dropped`);
 }
 assert.equal(store.db.prepare("SELECT count(*) n FROM storage_ledger_meters WHERE name='background_model_work'").get()?.n,0);
 assert.equal(JSON.parse(String(store.db.prepare("SELECT input FROM execution_steps WHERE id='batch:auto-b:item:0'").get()?.input)).automatic,true);
 assert.equal(JSON.parse(String(store.db.prepare("SELECT input FROM execution_steps WHERE id='batch:manual-b:item:0'").get()?.input)).automatic,false);
 assert.equal(control.stepAuthority('batch:auto-b:item:0'),'batch:auto-b');
 assert.equal(control.stepAuthority('batch:manual-b:item:0'),'batch:manual-b');
 assert.equal(control.stepAuthority('generic-step-1'),'automatic-step:generic-step-1');
 const overrides=JSON.parse(String(store.db.prepare("SELECT value FROM settings WHERE key='background_model_step_overrides'").get()?.value));
 assert.equal(overrides['mem-step-1'],'manual');
 assert.equal(overrides['generic-step-1'],'automatic');
 assert.deepEqual(f.open().view(),existing);
});

for(const nested of [false,true])test(`background constructor table denial rolls back its owner${nested?' within a caller savepoint':''}`,t=>{
 const f=fixture(t),{store}=f,db=store.db;
 db.exec('CREATE TABLE generated_outer(value TEXT)');
 if(nested)db.exec("BEGIN;INSERT INTO generated_outer VALUES('before');SAVEPOINT generated_caller");
 const before=schema(store);denyAuthTable(store);
 assert.throws(()=>f.open(),{errcode:23});db.setAuthorizer(null);
 assert.deepEqual(schema(store),before);assert.equal(db.isTransaction,nested);assert.equal(exists(store,'background_model_authorization'),false);
 if(nested){db.exec("INSERT INTO generated_outer VALUES('after');ROLLBACK TO generated_caller;RELEASE generated_caller");assert.deepEqual(db.prepare('SELECT value FROM generated_outer').all().map(row=>row.value),['before']);}
 const control=f.open(),installed=schema(store);
 assert.deepEqual(control.view(),{revision:0,state:'on',excludedSourceIds:[]});assert.equal(db.isTransaction,nested);
 assert.equal(db.prepare('SELECT count(*) n FROM background_model_authorization').get()?.n,1);
 assert.equal(exists(store,'material_heads'),false);assert.equal(exists(store,'assistant_routines'),false);
 if(nested){db.exec('ROLLBACK');assert.deepEqual(schema(store),before);assert.deepEqual(f.open().view(),control.view());assert.deepEqual(schema(store),installed);}
 assert.deepEqual(f.open().view(),control.view());assert.deepEqual(schema(store),installed);assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

for(const nested of [false,true])test(`background constructor seed denial preserves the existing schema${nested?' and caller transaction':''}`,t=>{
 const f=fixture(t),{store}=f,db=store.db;
 db.exec("CREATE TABLE background_model_authorization(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL);CREATE TRIGGER generated_seed_refusal BEFORE INSERT ON background_model_authorization BEGIN SELECT RAISE(ABORT,'generated seed refusal');END;CREATE TABLE generated_outer(value TEXT)");
 if(nested)db.exec("BEGIN;INSERT INTO generated_outer VALUES('before');SAVEPOINT generated_caller");
 const before=schema(store);assert.throws(()=>f.open(),/generated seed refusal/);
 assert.deepEqual(schema(store),before);assert.equal(db.isTransaction,nested);
 assert.equal(db.prepare('SELECT count(*) n FROM background_model_authorization').get()?.n,0);assert.equal(exists(store,'background_model_work'),false);
 if(nested){db.exec("INSERT INTO generated_outer VALUES('after');ROLLBACK TO generated_caller;RELEASE generated_caller");assert.deepEqual(db.prepare('SELECT value FROM generated_outer').all().map(row=>row.value),['before']);}
 db.exec('DROP TRIGGER generated_seed_refusal');assert.deepEqual(f.open().view(),{revision:0,state:'on',excludedSourceIds:[]});
 if(nested){db.exec('ROLLBACK');assert.deepEqual(schema(store),before);db.exec('DROP TRIGGER generated_seed_refusal');assert.deepEqual(f.open().view(),{revision:0,state:'on',excludedSourceIds:[]});}
 assert.equal(db.prepare('SELECT count(*) n FROM background_model_authorization').get()?.n,1);
});

test('authorization prepare publishes control only after schema and singleton installation succeed',async t=>{
 const f=fixture(t),{store}=f,options={ownerToken:'generated-owner'};
 const vault=await testVault(store,store.directory),dependencies={vault,availableModelConnections:()=>[]};
 t.after(()=>vault.close());
 const failed=createAuthorizationPlatform(options,dependencies);t.after(()=>failed.close());const before=schema(store);denyAuthTable(store);
 await assert.rejects(failed.prepare(),{errcode:23});store.db.setAuthorizer(null);
 assert.deepEqual(schema(store),before);assert.throws(()=>failed.assembly,{code:'authorization_unavailable',statusCode:503});
 const platform=createAuthorizationPlatform(options,dependencies);t.after(()=>platform.close());
 assert.throws(()=>platform.assembly,{code:'authorization_unavailable',statusCode:503});await platform.prepare();
 assert.deepEqual(platform.assembly.modelAuthorization.view(),{revision:0,state:'on',excludedSourceIds:[]});assert.equal(platform.assembly.connections,undefined);
 assert.equal(exists(store,'background_model_authorization'),true);assert.equal(exists(store,'background_model_step_authority'),false);assert.equal(exists(store,'material_heads'),false);
});
