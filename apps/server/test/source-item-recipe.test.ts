import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {SOURCE_ITEM_BUILD_COMPONENT,SourceItemRecipeCatalog} from '../src/source-item-recipe.js';

test('ordinary SourceItems pin a declarative recipe for their actual registered source kind',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-source-item-recipe-')),store=await openTestStore(directory),sources=new SourceStore(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  await sources.register({id:'generated-upload',name:'Generated upload',kind:'upload',deviceId:'fixture',platform:'import'});
  await sources.register({id:'generated-custom',name:'Generated custom',kind:'custom',deviceId:'fixture',platform:'import'});
  const catalog=new SourceItemRecipeCatalog(store,'1');
  const upload=await catalog.resolveForSourceId('generated-upload'),custom=await catalog.resolveForSourceId('generated-custom');
  assert.equal(upload.recipeId,'mote.source-item.upload');assert.equal(upload.sourceKind,'upload');
  assert.equal(custom.recipeId,'mote.source-item.custom');assert.notEqual(custom.definitionFingerprint,upload.definitionFingerprint);
  assert.match(upload.configFingerprint,/^[a-f0-9]{64}$/);
  assert.ok(upload.componentPins.some(pin=>pin.id==='mote.capture-raw-reader'&&pin.kind==='raw-reader'));
  assert.ok(upload.componentPins.some(pin=>pin.id===SOURCE_ITEM_BUILD_COMPONENT&&pin.kind==='step'&&pin.version==='1'));
  const routes=await catalog.routesForSourceId('generated-upload');
  for(const phase of ['pending','partial','ready'])for(const readProjection of ['capture','image','material','segment'])
    assert.ok(routes.some(route=>route.audience==='query'&&route.operation==='ask'&&route.phase===phase&&route.readProjection===readProjection));
  assert.ok(routes.some(route=>route.audience==='memory'&&route.phase==='partial'&&route.readProjection==='material'));
  assert.ok(!routes.some(route=>route.audience==='memory'&&route.readProjection==='capture'));
  assert.equal((await catalog.resolveForSourceId('generated-upload')).configFingerprint,upload.configFingerprint);
  await assert.rejects(async ()=>await catalog.resolveForSourceId('missing-source'),/unavailable/);
  catalog.registry.uninstallComponent(SOURCE_ITEM_BUILD_COMPONENT);
  await assert.rejects(async ()=>await catalog.resolveForSourceId('generated-upload'),/unavailable component/);
  catalog.registry.installComponent({id:SOURCE_ITEM_BUILD_COMPONENT,version:'2',kind:'step'});
  await assert.rejects(async ()=>await catalog.resolveForSourceId('generated-upload'),/unavailable component/);
});

test('pause, retention and resume preserve accepted work pins; identity drift stales them',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-source-item-recipe-')),store=await openTestStore(directory),sources=new SourceStore(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  await sources.register({id:'generated-source',name:'Generated source',kind:'upload',deviceId:'fixture',platform:'import'});
  const catalog=new SourceItemRecipeCatalog(store,'1'),before=await catalog.resolveForSourceId('generated-source');
  await sources.update('generated-source',{name:'Renamed generated source'});
  assert.equal((await catalog.resolveForSourceId('generated-source')).configFingerprint,before.configFingerprint);
  await sources.update('generated-source',{enabled:false});
  const paused=await catalog.resolveForSourceId('generated-source');assert.equal(paused.configFingerprint,before.configFingerprint);
  await sources.update('generated-source',{retention:'reference'});
  const retained=await catalog.resolveForSourceId('generated-source');assert.equal(retained.configFingerprint,before.configFingerprint);
  await sources.update('generated-source',{enabled:true});
  assert.equal((await catalog.resolveForSourceId('generated-source')).configFingerprint,before.configFingerprint);
  const row=await store.db.get('SELECT config_json::text AS json FROM sources WHERE id=$1', ['generated-source']) as {json:string};
  await store.db.run("UPDATE sources SET kind='custom',config_json=$1 WHERE id=$2", [JSON.stringify({...JSON.parse(row.json),kind:'custom'}),'generated-source']);
  const after=await catalog.resolveForSourceId('generated-source');
  assert.notEqual(after.recipeId,before.recipeId);assert.notEqual(after.configFingerprint,before.configFingerprint);
  await store.db.run('DELETE FROM sources WHERE id=$1', ['generated-source']);
  await assert.rejects(async ()=>await catalog.resolveForSourceId('generated-source'),/unavailable/);
});
