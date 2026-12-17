import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {installSchemaPlan} from '../src/schema-installation.js';
import {hasMaterialsSchema,installUnifiedStorageSchema,materialSchemaInstallation,RETIRED_U4_2_TABLES} from '../src/unified-storage.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {buildApp} from '../src/app.js';

const schema=(db:DatabaseSync)=>db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
const exists=(db:DatabaseSync,name:string)=>Boolean(db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name));

test('Material checks unified-storage prerequisites and installs indexes on material_state without legacy tables',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  let invoked=false;
  const plan=[{owner:'generated-first',requires:[],install:()=>{invoked=true;db.exec('CREATE TABLE generated_partial(id TEXT)');}},materialSchemaInstallation];
  assert.throws(()=>installSchemaPlan(db,[{...materialSchemaInstallation,prerequisites:[{owner:'unified-storage',objects:[]}]}]),/material schema prerequisite unified-storage has no objects/);
  assert.throws(()=>installSchemaPlan(db,plan),/material schema requires unified-storage object\(s\):/);
  assert.equal(invoked,false);assert.deepEqual(schema(db),[]);assert.equal(db.isTransaction,false);
  installUnifiedStorageSchema(db);
  assert.equal(hasMaterialsSchema(db),false);
  installSchemaPlan(db,[materialSchemaInstallation]);
  assert.equal(hasMaterialsSchema(db),true);
  assert.ok(exists(db,'material_state'));
  assert.ok(exists(db,'material_state_head_source'));
  for(const retired of RETIRED_U4_2_TABLES)assert.equal(exists(db,retired),false,`${retired} must stay absent`);
  for(const name of ['settings','memories','jobs','material_organizer_inputs','material_memory_requests','material_catalog_generation'])
   assert.equal(exists(db,name),false,`${name} must retain its own activation time`);
  const installed=schema(db);installSchemaPlan(db,[materialSchemaInstallation]);assert.deepEqual(schema(db),installed);
 }finally{db.close();}
});

test('rolled-back Material schema installation can be retried cleanly on the same handle',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  installUnifiedStorageSchema(db);
  const before=schema(db);
  db.exec('BEGIN');installSchemaPlan(db,[materialSchemaInstallation]);
  assert.equal(db.isTransaction,true);assert.equal(hasMaterialsSchema(db),true);
  db.exec('ROLLBACK');assert.deepEqual(schema(db),before);assert.equal(hasMaterialsSchema(db),false);
  installSchemaPlan(db,[materialSchemaInstallation]);
  assert.equal(hasMaterialsSchema(db),true);assert.equal(db.isTransaction,false);
 }finally{db.close();}
});

test('lazy catalog indexes install on first use and recover after rollback',t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-material-catalog-rollback-')),store=new Store(directory),materials=new MaterialStore(store);
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 const before=schema(store.db);assert.equal(exists(store.db,'material_catalog_order'),false);
 store.db.exec('BEGIN');assert.equal(materials.catalog.generation(),'0::0:0:0');assert.equal(store.db.isTransaction,true);
 store.db.exec('ROLLBACK');assert.deepEqual(schema(store.db),before);
 assert.equal(materials.catalog.generation(),'0::0:0:0');assert.ok(exists(store.db,'material_catalog_order'));
 assert.equal(exists(store.db,'material_catalog_generation'),false);
 const installed=schema(store.db);assert.equal(materials.catalog.generation(),'0::0:0:0');assert.deepEqual(schema(store.db),installed);
});

test('default Host produces current Material evidence from a real source revision and preserves exact reads after restart',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'mote-material-schema-host-')),token='generated-material-schema-owner';
 const config={path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
 const dependencies={backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('Generated Material schema fixtures never query a model');},close:async()=>{}}};
 let node=await buildApp(config,dependencies);
 t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
 await node.app.ready();assert.equal(exists(node.store.db,'material_catalog_order'),false);
 const headers={authorization:'Bearer '+token},sourceId='generated-schema-source',externalId='generated-schema-item';
 node.sources.register({id:sourceId,name:'Generated schema source',kind:'custom',deviceId:'generated-schema-device',platform:'import',retention:'archive'});
 const input=(revision:string,text:string)=>({externalId,revision,observedAt:'2026-11-17T00:00:00.000Z',kind:'message',layer:'original',text});
 await node.sources.upsert(sourceId,input('1','Generated first schema statement'));await node.materialOrganizer.tick(20);
 const id=materialId(sourceId,externalId),first=node.materials.get(id);assert.ok(first);
 assert.match(node.materials.read(first.ref).text,/Generated first schema statement/);
 const capture=await node.sources.upsert(sourceId,input('2','Generated current schema statement'));await node.materialOrganizer.tick(20);
 const current=node.materials.get(id);assert.ok(current);assert.notEqual(current.revision,first.revision);
 const anchors=node.materials.evidenceIds(current.ref);assert.ok(anchors.length>0);assert.ok(anchors.every(anchor=>node.materials.isCurrentEvidence(anchor)));
 const get=async(url:string)=>{const response=await node.app.inject({url,headers});assert.equal(response.statusCode,200,response.body);return response.json();};
 assert.deepEqual((await get('/api/materials/'+id)).memorySource,{status:'ready',evidenceIds:anchors});
 assert.equal((await get(`/api/materials/${id}/revisions/${first.revision}`)).memorySource,undefined);
 const read=await get(`/api/materials/${id}/read?length=4000`);assert.equal(read.material.ref,current.ref);assert.match(read.text,/Generated current schema statement/);
 await get('/api/library/catalog?limit=1');assert.ok(exists(node.store.db,'material_catalog_order'));
 await node.app.close();node=await buildApp(config,dependencies);await node.app.ready();
 assert.equal(node.materials.get(id)?.ref,current.ref);assert.deepEqual(node.materials.evidenceIds(current.ref),anchors);
 assert.equal((await get(`/api/materials/${id}/read?length=4000`)).text,read.text);
 assert.deepEqual((await get('/api/materials/'+id)).memorySource,{status:'ready',evidenceIds:anchors});
 node.store.delete(capture.id);assert.equal(node.materials.get(id),undefined);
 assert.deepEqual(node.store.db.prepare('PRAGMA foreign_key_check').all(),[]);
});
