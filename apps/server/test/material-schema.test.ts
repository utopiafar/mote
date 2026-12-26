import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {schemaSnapshot} from './helpers/pg-catalog.js';
import {RETIRED_U4_2_TABLES} from './fixtures/retired-tables.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {buildApp} from '../src/app.js';

// Per-feature prerequisites are now a single epoch installation. Force a
// malformed Material parent and check that no other owner was installed.
test('Material indexes require their scoped parent and a failed epoch install leaves no partial owners',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await db.exec('CREATE TABLE material_state(id text PRIMARY KEY)');
  const before=await schemaSnapshot(db);
  await assert.rejects(installPgEpoch8Schema(db),{code:'42703'});
  assert.deepEqual(await schemaSnapshot(db),before);
  assert.equal(db.inTransaction,false);
  await db.exec('DROP TABLE material_state');
  await installPgEpoch8Schema(db);
  const installed=await schemaSnapshot(db);
  const names=new Set(installed.map(row=>row.name));
  for(const name of ['material_state','material_head_source','material_search_text','material_anchor','material_rev_seq'])assert.ok(names.has(name),name);
  for(const name of [...RETIRED_U4_2_TABLES,'settings','material_organizer_inputs','material_memory_requests','material_catalog_generation'])assert.ok(!names.has(name),name);
  for(const name of ['memories','jobs','material_state'])assert.equal((await db.get('SELECT count(*) AS n FROM '+name))!.n,0);
  await installPgEpoch8Schema(db);assert.deepEqual(await schemaSnapshot(db),installed);
});

test('rolled-back Material schema installation can be retried on the same database',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  const before=await schemaSnapshot(db);
  const rollback=new Error('generated rollback');
  await assert.rejects(db.transaction(async()=>{
    await installPgEpoch8Schema(db);
    assert.equal(db.inTransaction,true);
    assert.ok((await schemaSnapshot(db)).some(row=>row.name==='material_head_source'));
    throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(await schemaSnapshot(db),before);
  await installPgEpoch8Schema(db);
  assert.ok((await schemaSnapshot(db)).some(row=>row.name==='material_head_source'));
  assert.equal(db.inTransaction,false);
});

// The catalog generation is derived from current heads. No DDL or mutable
// counter is needed on the first read, including after an outer rollback.
test('catalog generation is read-only before and after a rolled-back first use',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-material-catalog-rollback-')),store=await openTestStore(directory);
  t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const materials=new MaterialStore(store),before=await schemaSnapshot(store.db);
  assert.ok(!before.some(row=>row.name==='material_catalog_generation'));
  const rollback=new Error('generated rollback');
  await assert.rejects(store.db.transaction(async tx=>{
    await tx.exec('SET TRANSACTION READ ONLY');
    assert.equal(await materials.catalog.generation(),'0:0:0:0:0');
    assert.equal(store.db.inTransaction,true);throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(await schemaSnapshot(store.db),before);
  for(let attempt=0;attempt<2;attempt++)assert.equal(await materials.catalog.generation(),'0:0:0:0:0');
  assert.deepEqual(await schemaSnapshot(store.db),before);
});

test('default Host produces current Material evidence from a real source revision and preserves exact reads after restart',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'mote-material-schema-host-')),token='generated-material-schema-owner';
 const config={path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
 const dependencies={backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('Generated Material schema fixtures never query a model');},close:async()=>{}}};
 let node=await buildApp(config,dependencies);
 t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
 await node.app.ready();const installed=await schemaSnapshot(node.store.db);
 const headers={authorization:'Bearer '+token},sourceId='generated-schema-source',externalId='generated-schema-item';
 await node.sources.register({id:sourceId,name:'Generated schema source',kind:'custom',deviceId:'generated-schema-device',platform:'import',retention:'archive'});
 const input=(revision:string,text:string)=>({externalId,revision,observedAt:'2026-11-17T00:00:00.000Z',kind:'message',layer:'original',text});
 await node.sources.upsert(sourceId,input('1','Generated first schema statement'));await node.materialOrganizer.tick(20);
 const id=materialId(sourceId,externalId),first=await node.materials.get(id);assert.ok(first);
 assert.match((await node.materials.read(first.ref)).text,/Generated first schema statement/);
 const capture=await node.sources.upsert(sourceId,input('2','Generated current schema statement'));await node.materialOrganizer.tick(20);
 const current=await node.materials.get(id);assert.ok(current);assert.notEqual(current.revision,first.revision);
 const anchors=await node.materials.evidenceIds(current.ref);assert.ok(anchors.length>0);assert.ok((await Promise.all(anchors.map(async anchor=>await node.materials.isCurrentEvidence(anchor)))).every(Boolean));
 const get=async(url:string)=>{const response=await node.app.inject({url,headers});assert.equal(response.statusCode,200,response.body);return response.json();};
 assert.deepEqual((await get('/api/materials/'+id)).memorySource,{status:'ready',evidenceIds:anchors});
 assert.equal((await get(`/api/materials/${id}/revisions/${first.revision}`)).memorySource,undefined);
 const read=await get(`/api/materials/${id}/read?length=4000`);assert.equal(read.material.ref,current.ref);assert.match(read.text,/Generated current schema statement/);
 await get('/api/library/catalog?limit=1');assert.deepEqual(await schemaSnapshot(node.store.db),installed);
 await node.app.close();node=await buildApp(config,dependencies);await node.app.ready();
 assert.equal((await node.materials.get(id))?.ref,current.ref);assert.deepEqual(await node.materials.evidenceIds(current.ref),anchors);
 assert.equal((await get(`/api/materials/${id}/read?length=4000`)).text,read.text);
 assert.deepEqual((await get('/api/materials/'+id)).memorySource,{status:'ready',evidenceIds:anchors});
 await node.store.delete(capture.id);assert.equal(await node.materials.get(id),undefined);
 assert.deepEqual(await node.store.db.all('SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND contype=\'f\' AND NOT convalidated'),[]);
});
