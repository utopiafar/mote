import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {RETIRED_U4_1_TABLES,RETIRED_U4_2_TABLES,RETIRED_U4_3_TABLES} from './fixtures/retired-tables.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {schemaSnapshot} from './helpers/pg-catalog.js';

test('fresh and current Store initialization retires legacy source/settings/sub-queue tables and preserves identities on repetition',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-source-schema-owner-'));let store=await openTestStore(directory);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 for(const table of [...RETIRED_U4_1_TABLES,...RETIRED_U4_2_TABLES,...RETIRED_U4_3_TABLES]){
  assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname=$1", [table]),undefined,`retired table ${table} must not exist`);
 }
 const sources=new SourceStore(store);await sources.register({id:'generated-source',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const received=await sources.upsert('generated-source',{externalId:'generated-item',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated exact original'});
 const context=await sources.updateContext('generated-source',{expectedVersion:0,description:'Generated owner declaration'});
 const schema=()=>schemaSnapshot(store.db);
 const before=await schema(),rows=await store.db.all("SELECT * FROM connector_sync_state WHERE kind='source_version'");
 for(let attempt=0;attempt<2;attempt++){await installPgEpoch8Schema(store.db);assert.deepEqual(await schema(),before);assert.deepEqual(await store.db.all("SELECT * FROM connector_sync_state WHERE kind='source_version'"),rows);}
 await store.close();store=await openTestStore(directory);
 assert.deepEqual(await schema(),before);assert.deepEqual(await store.db.all("SELECT * FROM connector_sync_state WHERE kind='source_version'"),rows);
 assert.equal(rows.length,1);
 const restarted=new SourceStore(store);assert.equal((await restarted.getItem('generated-source','generated-item'))?.captureId,received.id);assert.deepEqual(await restarted.contexts.current('generated-source'),context);
 assert.deepEqual(await store.db.all('SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND contype=\'f\' AND NOT convalidated'),[]);
});
