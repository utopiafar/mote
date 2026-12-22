import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {constants,DatabaseSync} from 'node:sqlite';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {MemoryStore} from '../src/memory.js';
import {Conversations} from '../src/conversations.js';
import {MemoryLifecycle,defaultLifecycleSettings,projectMemoryLifecycleSettings,storedMemoryLifecycleSettings,memoryLifecycleSchemaInstallation} from '../src/memory-lifecycle.js';
import {RUNTIME_STATE_DDL} from '../src/unified-storage.js';
import {installSchemaPlan} from '../src/schema-installation.js';

function fixture(t:test.TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-installation-'));
  const store=new Store(directory,{});
  const memories=new MemoryStore(store);new Conversations(store);
  store.db.prepare('INSERT INTO runtime_state(key,value) VALUES(?,?)').run('generated-history','retained');
  const closers:(()=>Promise<void>)[]=[];
  t.after(async()=>{try{for(const close of closers)await close();}finally{store.db.setAuthorizer(null);if(store.db.isTransaction)store.db.exec('ROLLBACK');store.close();rmSync(directory,{recursive:true,force:true});}});
  const schema=()=>sha256(JSON.stringify(store.db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all()));
  const history=()=>{assert.equal(store.db.prepare('SELECT value FROM runtime_state WHERE key=?').get('generated-history')?.value,'retained');};
  return {store,memories,schema,history,beforeClose:(close:()=>Promise<void>)=>closers.push(close)};
}

function denyTriggerDrop(db:DatabaseSync,name:string){db.setAuthorizer((code,object)=>code===constants.SQLITE_DROP_TRIGGER&&object===name?constants.SQLITE_DENY:constants.SQLITE_OK);}

function sqliteFailure(message:RegExp){
  return (error:unknown)=>{
    assert.ok(error instanceof Error);assert.match(error.message,message);
    assert.equal((error as Error&{code?:string}).code,'ERR_SQLITE_ERROR');
    assert.equal(error.cause,undefined,'an ordinary SQLite failure must not be replaced or wrapped');
    return true;
  };
}

for(const nested of [false,true])test(`lifecycle installation rolls back a real late trigger failure${nested?' inside the caller transaction':''} and retries its borrowed store`,async t=>{
  const {store,schema,history,beforeClose}=fixture(t);
  let lifecycle:MemoryLifecycle|undefined;
  beforeClose(async()=>{await lifecycle?.close();});
  store.db.exec('CREATE TABLE memory_lifecycle_state(id TEXT PRIMARY KEY)');
  for(const name of ['memory_event_insert','memory_event_update','conversation_event_insert','conversation_event_update'])
    store.db.exec('CREATE TRIGGER '+name+' AFTER INSERT ON memories BEGIN SELECT 1; END');
  const before=schema();
  if(nested)store.db.exec("BEGIN;INSERT INTO runtime_state(key,value) VALUES('generated-caller','before');SAVEPOINT generated_caller");
  denyTriggerDrop(store.db,'conversation_event_update');
  assert.throws(()=>new MemoryLifecycle(store,()=>false),sqliteFailure(/not authorized/));
  store.db.setAuthorizer(null);
  assert.equal(schema(),before,'late trigger failure must restore the entire schema');
  assert.equal(store.db.isTransaction,nested);history();
  if(nested){
    assert.equal(store.db.prepare("SELECT value FROM runtime_state WHERE key='generated-caller'").get()?.value,'before');
    store.db.exec("INSERT INTO runtime_state(key,value) VALUES('generated-after','after');ROLLBACK TO generated_caller;RELEASE generated_caller");
    assert.equal(store.db.prepare("SELECT value FROM runtime_state WHERE key='generated-after'").get(),undefined);
  }
  lifecycle=new MemoryLifecycle(store,()=>false);
  assert.deepEqual(storedMemoryLifecycleSettings(store),defaultLifecycleSettings);
  await lifecycle.close();lifecycle=undefined;
  if(nested){
    store.db.exec('ROLLBACK');assert.equal(schema(),before,'the outer rollback must remove the successful installation');
    lifecycle=new MemoryLifecycle(store,()=>false);
  }
  assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name IN ('memory_event_insert','memory_event_update','conversation_event_insert','conversation_event_update')").get()?.n,0);
  assert.equal(store.db.prepare("SELECT name FROM sqlite_master WHERE name='memory_lifecycle_state'").get(),undefined);
  assert.equal(store.db.prepare("SELECT name FROM sqlite_master WHERE name='memory_events'").get()?.name,'memory_events');
  assert.equal(store.db.isTransaction,false);history();
  await lifecycle?.close();lifecycle=undefined;
  assert.equal(store.db.prepare('SELECT 1 alive').get()?.alive,1);
});

for(const nested of [false,true])test(`lifecycle projection failure rolls back runtime DDL and preserves the previous settings${nested?' inside the caller transaction':''}`,async t=>{
  const {store,schema,history}=fixture(t),previous=structuredClone(defaultLifecycleSettings);
  previous.consolidation.enabled=false;projectMemoryLifecycleSettings(store,previous);
  store.db.exec("CREATE TABLE memory_lifecycle_effective(id TEXT); CREATE TRIGGER generated_projection_failure BEFORE INSERT ON runtime_state WHEN NEW.key='memory-lifecycle-effective' BEGIN SELECT RAISE(ABORT,'generated projection failure');END");
  const before=schema();
  if(nested)store.db.exec("BEGIN;INSERT INTO runtime_state(key,value) VALUES('generated-caller','retained')");
  assert.throws(()=>new MemoryLifecycle(store,()=>false),sqliteFailure(/generated projection failure/));
  assert.equal(schema(),before);assert.deepEqual(storedMemoryLifecycleSettings(store),previous);
  assert.equal(store.db.isTransaction,nested);history();
  if(nested){assert.equal(store.db.prepare("SELECT value FROM runtime_state WHERE key='generated-caller'").get()?.value,'retained');store.db.exec('ROLLBACK');}
  store.db.exec('DROP TRIGGER generated_projection_failure');
  const lifecycle=new MemoryLifecycle(store,()=>false);
  try{assert.deepEqual(storedMemoryLifecycleSettings(store),defaultLifecycleSettings);history();}
  finally{await lifecycle.close();}
});

test('early lifecycle projection stays independent and rolls back a failed seed or the caller transaction before retry',()=>{
  const db=new DatabaseSync(':memory:'),store={db} as Store,settings=structuredClone(defaultLifecycleSettings);
  settings.consolidation.enabled=false;
  try{
    db.exec(RUNTIME_STATE_DDL);
    db.exec('CREATE TABLE memory_lifecycle_effective(id TEXT)');
    const tables=()=>db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row=>row.name);
    assert.deepEqual(storedMemoryLifecycleSettings(store),defaultLifecycleSettings);
    db.setAuthorizer((code,object)=>code===constants.SQLITE_INSERT&&object==='runtime_state'?constants.SQLITE_DENY:constants.SQLITE_OK);
    assert.throws(()=>projectMemoryLifecycleSettings(store,settings),sqliteFailure(/not authorized/));
    db.setAuthorizer(null);
    assert.deepEqual(tables(),['memory_lifecycle_effective','runtime_state']);assert.equal(db.isTransaction,false);
    db.exec('BEGIN');projectMemoryLifecycleSettings(store,settings);
    assert.deepEqual(storedMemoryLifecycleSettings(store),settings);db.exec('ROLLBACK');
    assert.deepEqual(tables(),['memory_lifecycle_effective','runtime_state']);
    projectMemoryLifecycleSettings(store,settings);assert.deepEqual(storedMemoryLifecycleSettings(store),settings);
    assert.deepEqual(tables(),['runtime_state']);
  }finally{db.setAuthorizer(null);if(db.isTransaction)db.exec('ROLLBACK');db.close();}
});

test('Memory runtime plans check only their actual external trigger targets before any DDL',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    assert.throws(()=>installSchemaPlan(db,[memoryLifecycleSchemaInstallation]),/memory-lifecycle schema requires memory object\(s\): table:memories/);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all(),[]);assert.equal(db.isTransaction,false);
    db.exec('CREATE TABLE memories(id TEXT PRIMARY KEY,json TEXT NOT NULL)');
    const before=db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all();
    assert.throws(()=>installSchemaPlan(db,[memoryLifecycleSchemaInstallation]),/memory-lifecycle schema requires conversation object\(s\): table:conversations/);
    assert.deepEqual(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all(),before);assert.equal(db.isTransaction,false);
  }finally{db.close();}
});
