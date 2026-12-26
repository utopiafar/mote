import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SourceStore} from '../src/sources.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {MemoryRecipeSettings} from '../src/memory-recipe-settings.js';
import {RANGE_SELECTION_PERSONAL_RECIPE,RANGE_SELECTION_CODING_RECIPE,RANGE_SELECTION_DAILY_RECIPE,SINGLE_PASS_PERSONAL_RECIPE,SINGLE_PASS_DAILY_RECIPE} from '../src/memory-range-selection-policy.js';
import {uiPageCaptureSource} from '../src/capture-memory-source.js';

async function fixture(t:import('node:test').TestContext){
  const dir=mkdtempSync(join(tmpdir(),'mote-bounded-defaults-')),store=await openTestStore(dir),strategies=new MemoryStrategies();
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const capture=uiPageCaptureSource('generated');
  const sources=new SourceStore(store);
  for(const id of ['ordinary','override',capture])await sources.register({id,kind:'custom',name:'Generated source',deviceId:'generated',platform:'import',retention:'archive'});
  return {store,strategies,capture};
}

test('fresh defaults select only the current single-pass personal and daily-event recipes while keeping 2-pass opt-in',async t=>{
  const f=await fixture(t),settings=new MemoryRecipeSettings(f.store,f.strategies);await settings.initialize();
  assert.deepEqual((await settings.selection()).map(b=>({id:b.recipe.id,version:b.recipe.version})),[SINGLE_PASS_PERSONAL_RECIPE]);
  assert.deepEqual((await settings.selection(f.capture)).map(b=>({id:b.recipe.id,version:b.recipe.version})),[SINGLE_PASS_PERSONAL_RECIPE,SINGLE_PASS_DAILY_RECIPE]);
  assert.ok((await settings.selection(f.capture)).every(binding=>binding.workContract==='range-evaluation@1'&&binding.review===null));
  const directPersonal=f.strategies.resolve(SINGLE_PASS_PERSONAL_RECIPE);
  assert.equal(directPersonal.binding.extract.id,'mote.personal-extraction');
  assert.equal(directPersonal.binding.extract.version,'4');
  assert.equal(directPersonal.binding.review,null);
  assert.match(directPersonal.extract.prompt,/without an additional independent semantic review/);
  const directDaily=f.strategies.resolve(SINGLE_PASS_DAILY_RECIPE);
  assert.equal(directDaily.binding.extract.id,'mote.daily-event-extraction');
  assert.equal(directDaily.binding.extract.version,'3');
  assert.equal(directDaily.binding.review,null);
  assert.deepEqual(directDaily.binding.requires,['daily-events']);
  assert.match(directDaily.extract.prompt,/without an additional independent semantic review/);
  const personal=f.strategies.resolve(RANGE_SELECTION_PERSONAL_RECIPE);
  assert.equal(personal.binding.extract.id,'mote.personal-extraction');
  assert.equal(personal.binding.extract.version,'3');
  assert.equal(personal.binding.review.version,'5');
  assert.equal(personal.binding.workContract,'range-evaluation@1');
  assert.match(personal.extract.prompt,/context_evidence/);assert.match(personal.review.policy,/Use context_evidence yourself/);
  assert.match(personal.extract.prompt,/explicit retrospective interval or year/);assert.match(personal.extract.prompt,/Selection is not incomplete evaluation/);
  const coding=f.strategies.resolve(RANGE_SELECTION_CODING_RECIPE);
  assert.equal(coding.binding.extract.id,'mote.selected-context-extraction');assert.equal(coding.binding.review.version,'3');
  const daily=f.strategies.resolve(RANGE_SELECTION_DAILY_RECIPE);
  assert.equal(daily.binding.extract.version,'2');assert.equal(daily.binding.review.version,'2');
  for(const ref of [{id:'mote.personal-memory',version:'2'},{id:'mote.personal-memory',version:'3'},{id:'mote.personal-memory',version:'4'},{id:'mote.coding-memory',version:'2'},{id:'mote.daily-event-memory',version:'1'}])assert.throws(()=>f.strategies.resolve(ref),/not installed/);
  assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_input_authorizations"))!.n,0,'installation creates no model authority');
});

test('source overrides stay pinned and explicit inheritance returns the current default',async t=>{
  const f=await fixture(t),settings=new MemoryRecipeSettings(f.store,f.strategies);await settings.initialize();
  await settings.configure({sourceId:'override',recipes:[RANGE_SELECTION_CODING_RECIPE]});
  assert.deepEqual((await settings.selection('override')).map(binding=>binding.recipe.id),[RANGE_SELECTION_CODING_RECIPE.id]);
  const chosen=await settings.selection('override');
  const restarted=new MemoryRecipeSettings(f.store,new MemoryStrategies());await restarted.initialize();
  assert.deepEqual(await restarted.selection('override'),chosen,'restart preserves the owner override');
  assert.deepEqual(await restarted.selection('ordinary'),[(await restarted.selection())[0]]);
  await restarted.configure({sourceId:'override',recipes:null});
  assert.equal((await restarted.view('override')).inherited,true);
  assert.deepEqual(await restarted.selection('override'),await restarted.selection());
  assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_input_authorizations"))!.n,0);
});

test('customized default combinations and existing saved 2-pass defaults are preserved across restart',async t=>{
  const f=await fixture(t),settings=new MemoryRecipeSettings(f.store,f.strategies);await settings.initialize();
  await settings.configure({recipes:[RANGE_SELECTION_PERSONAL_RECIPE,RANGE_SELECTION_CODING_RECIPE]});
  const chosen=await settings.selection();
  const restarted=new MemoryRecipeSettings(f.store,new MemoryStrategies());await restarted.initialize();
  assert.deepEqual(await restarted.selection(),chosen);
  assert.equal((await restarted.selection(f.capture))[0].recipe.id,SINGLE_PASS_PERSONAL_RECIPE.id,'capture default remains independently established');
  assert.equal((await restarted.selection(f.capture))[1].recipe.id,SINGLE_PASS_DAILY_RECIPE.id);
  // Existing vaults that already persisted 2-pass defaults must not be rewritten on startup.
  await restarted.configure({scope:'capture',recipes:[RANGE_SELECTION_PERSONAL_RECIPE,RANGE_SELECTION_DAILY_RECIPE]});
  const upgraded=new MemoryRecipeSettings(f.store,new MemoryStrategies());await upgraded.initialize();
  assert.deepEqual((await upgraded.selection(f.capture)).map(b=>({id:b.recipe.id,version:b.recipe.version})),[RANGE_SELECTION_PERSONAL_RECIPE,RANGE_SELECTION_DAILY_RECIPE]);
  // If an existing vault has a 2-pass daily recipe in general defaults and initializes a missing category default, it does not append a duplicate daily recipe.
  await upgraded.configure({recipes:[RANGE_SELECTION_PERSONAL_RECIPE,RANGE_SELECTION_DAILY_RECIPE]});
  await f.store.db.run("DELETE FROM memory_control_state WHERE kind='memory_recipe_setting' AND id='mrs:capture-default'");
  const seededCategory=new MemoryRecipeSettings(f.store,new MemoryStrategies());await seededCategory.initialize();
  assert.deepEqual((await seededCategory.selection(f.capture)).map(b=>({id:b.recipe.id,version:b.recipe.version})),[RANGE_SELECTION_PERSONAL_RECIPE,RANGE_SELECTION_DAILY_RECIPE]);
});
