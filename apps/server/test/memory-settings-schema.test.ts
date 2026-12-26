import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {MemoryRecipeSettings} from '../src/memory-recipe-settings.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {RANGE_SELECTION_CODING_RECIPE} from '../src/memory-range-selection-policy.js';
import {SourceStore} from '../src/sources.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

test('only source recipe overrides have the source foreign key and cascade',async t=>{
  const {db,close}=await createTestPgDatabase();t.after(close);
  assert.deepEqual(await db.all(`SELECT confrelid::regclass::text AS parent,confdeltype AS action,convalidated
    FROM pg_constraint WHERE conrelid='memory_control_state'::regclass AND contype='f' AND confrelid='sources'::regclass`),
    [{parent:'sources',action:'c',convalidated:true}]);
  await assert.rejects(db.run("INSERT INTO memory_control_state(id,item_id,kind) VALUES('mrs:source:unknown','unknown','memory_recipe_setting')"),{code:'23503'});
  assert.equal((await db.get("SELECT to_regclass('memory_recipe_settings') AS legacy"))!.legacy,null);
});

for(const nested of [false,true])test(`recipe storage DDL rollback and retry with ${nested?'an outer transaction':'autocommit'}`,async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await checkInstallRetry(db,'memory_control_state_kind',nested);
});

test('MemoryRecipeSettings retries failed seeding and cascades only the deleted source override',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-settings-recipes-')),store=await openTestStore(directory);
  t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const sources=new SourceStore(store),sourceId='generated-memory-settings';
  await sources.register({id:sourceId,name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
  const settings=new MemoryRecipeSettings(store,new MemoryStrategies()),before=await schemaSnapshot(store.db);
  const keys=()=>store.db.all("SELECT id FROM memory_control_state WHERE kind='memory_recipe_setting' ORDER BY id");
  const recover=await rejectPgWrites(store,'memory_control_state','INSERT','memory_recipe_setting');
  await assert.rejects(settings.initialize(),/Generated PostgreSQL write failure/);
  assert.deepEqual(await keys(),[]);await recover();
  await settings.initialize();await settings.initialize();
  const defaults=['mrs:capture-default','mrs:default','mrs:lark-docs-default'].map(id=>({id}));
  assert.deepEqual(await keys(),defaults);
  const selection=async(id?:string)=>(await settings.selection(id)).map(binding=>binding.recipe.id);
  assert.deepEqual(await selection(),['mote.personal-memory-direct']);
  await settings.configure({sourceId,recipes:[RANGE_SELECTION_CODING_RECIPE]});
  assert.deepEqual(await selection(sourceId),['mote.coding-memory']);
  assert.deepEqual(await selection(),['mote.personal-memory-direct']);
  const other='generated-other';
  await sources.register({id:other,name:'Other',kind:'custom',deviceId:'generated',platform:'import'});
  await settings.configure({sourceId:other,recipes:[RANGE_SELECTION_CODING_RECIPE]});
  await store.db.run('DELETE FROM sources WHERE id=$1',[sourceId]);
  assert.deepEqual(await selection(other),['mote.coding-memory']);
  assert.deepEqual(await keys(),[...defaults,{id:'mrs:source:'+other}]);
  await store.db.run('DELETE FROM sources WHERE id=$1',[other]);
  assert.deepEqual(await keys(),defaults);
  assert.deepEqual(await selection(),['mote.personal-memory-direct']);
  assert.deepEqual(await schemaSnapshot(store.db),before);
});
