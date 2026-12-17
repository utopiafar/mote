import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {installUnifiedStorageSchema,RETIRED_U4_1_TABLES,RETIRED_U4_2_TABLES,RETIRED_U4_3_TABLES} from '../src/unified-storage.js';
import {initializeSourceCatalog} from '../src/source-catalog.js';

test('fresh and current Store initialization retires legacy source/settings/sub-queue tables and preserves identities on repetition',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-source-schema-owner-'));let store=new Store(directory);
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 for(const table of [...RETIRED_U4_1_TABLES,...RETIRED_U4_2_TABLES,...RETIRED_U4_3_TABLES]){
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),undefined,`retired table ${table} must not exist`);
 }
 const sources=new SourceStore(store);sources.register({id:'generated-source',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const received=await sources.upsert('generated-source',{externalId:'generated-item',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated exact original'});
 const context=sources.updateContext('generated-source',{expectedVersion:0,description:'Generated owner declaration'});
 const schema=()=>store.db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name IN ('sources','connector_sync_state','runtime_state','pipeline_work_queue') OR name GLOB 'file_*' ORDER BY type,name").all();
 const before=schema(),rows=store.db.prepare("SELECT * FROM connector_sync_state WHERE kind='source_version'").all();
 for(let attempt=0;attempt<2;attempt++){installUnifiedStorageSchema(store.db);initializeSourceCatalog(store.db);assert.deepEqual(schema(),before);assert.deepEqual(store.db.prepare("SELECT * FROM connector_sync_state WHERE kind='source_version'").all(),rows);}
 store.close();store=new Store(directory);
 assert.deepEqual(schema(),before);assert.deepEqual(store.db.prepare("SELECT * FROM connector_sync_state WHERE kind='source_version'").all(),rows);
 const restarted=new SourceStore(store);assert.equal(restarted.getItem('generated-source','generated-item')?.captureId,received.id);assert.deepEqual(restarted.contexts.current('generated-source'),context);
 assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
});
