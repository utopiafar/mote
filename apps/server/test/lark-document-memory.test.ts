import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {documentActivitySchema} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MaterialOrganizerRuntime} from '../src/material-organizers.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {MemoryRecipeSettings,memoryRecipeSettingsQuery} from '../src/memory-recipe-settings.js';
import {MaterialMemoryWork} from '../src/material-memory-work.js';

const at='2026-10-15T00:00:00.000Z',end='2026-10-15T01:00:00.000Z',later='2026-10-15T02:00:00.000Z';
const personal={id:'mote.personal-memory-direct',version:'1'},daily={id:'mote.daily-event-memory-direct',version:'1'};
const reviewedPersonal={id:'mote.personal-memory',version:'5'};
const activity=documentActivitySchema.parse({version:1,provider:'lark',documentId:'generated-doc',actor:{accountId:'a'.repeat(64)},action:'opened',evidenceBasis:'search-predicate',time:{precision:'range',start:at,end},observedAt:end,limitations:['provider-open-may-include-connector-access']});

test('Feishu defaults copy current defaults once, retain source overrides and never rewrite ordinary or capture choices',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-lark-memory-default-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let store=await openTestStore(dir),settings=new MemoryRecipeSettings(store,new MemoryStrategies()),sources=new SourceStore(store);
  await sources.register({id:'lark',name:'Generated Feishu',kind:'lark-docs',deviceId:'generated',platform:'import'});
  await sources.register({id:'ordinary',name:'Generated other',kind:'custom',deviceId:'generated',platform:'import'});
  assert.deepEqual((await settings.selection('lark')).map(b=>({id:b.recipe.id,version:b.recipe.version})),[personal,daily]);
  assert.deepEqual((await settings.selection('ordinary')).map(b=>({id:b.recipe.id,version:b.recipe.version})),[personal]);
  assert.deepEqual(memoryRecipeSettingsQuery.parse({scope:'lark-docs'}),{scope:'lark-docs'});
  await settings.configure({sourceId:'lark',recipes:[personal]});await settings.configure({scope:'lark-docs',recipes:[daily]});
  assert.deepEqual((await settings.selection('lark')).map(b=>({id:b.recipe.id,version:b.recipe.version})),[personal]);
  assert.deepEqual((await settings.selection(undefined,'capture')).map(b=>({id:b.recipe.id,version:b.recipe.version})),[personal,daily]);
  assert.deepEqual((await settings.selection()).map(b=>({id:b.recipe.id,version:b.recipe.version})),[personal]);
  await store.close();store=await openTestStore(dir);t.after(async ()=>await store.close());settings=new MemoryRecipeSettings(store,new MemoryStrategies());
  assert.deepEqual((await settings.selection('lark')).map(b=>({id:b.recipe.id,version:b.recipe.version})),[personal]);
  await settings.configure({sourceId:'lark',recipes:null});assert.deepEqual((await settings.selection('lark')).map(b=>({id:b.recipe.id,version:b.recipe.version})),[daily]);
  await settings.configure({scope:'lark-docs',recipes:[personal]});assert.deepEqual((await settings.selection('lark')).map(b=>({id:b.recipe.id,version:b.recipe.version})),[personal]);
});

test('a new vault writes the current defaults directly and keeps source choices in the current settings table',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-lark-memory-fresh-')),store=await openTestStore(dir),strategies=new MemoryStrategies(),settings=new MemoryRecipeSettings(store,strategies),sources=new SourceStore(store);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  assert.deepEqual(await settings.selection(),[strategies.resolve(personal).binding]);
  assert.deepEqual(await settings.selection(undefined,'capture'),[strategies.resolve(personal).binding,strategies.resolve(daily).binding]);
  assert.deepEqual(await settings.selection(undefined,'lark-docs'),[strategies.resolve(personal).binding,strategies.resolve(daily).binding]);
  const rows=(await store.db.all("SELECT substr(id,5) AS id,metadata_json::text AS json FROM memory_control_state WHERE kind='memory_recipe_setting' ORDER BY id")).map(row=>({id:String(row.id),recipes:JSON.parse(String(row.json)).map((binding:{recipe:{id:string;version:string}})=>binding.recipe.id+'@'+binding.recipe.version)}));
  assert.deepEqual(rows,[
    {id:'capture-default',recipes:['mote.personal-memory-direct@1','mote.daily-event-memory-direct@1']},
    {id:'default',recipes:['mote.personal-memory-direct@1']},
    {id:'lark-docs-default',recipes:['mote.personal-memory-direct@1','mote.daily-event-memory-direct@1']},
  ]);
  assert.deepEqual((await store.db.all("SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() AND tablename LIKE 'memory_recipe_%' ORDER BY name")).map(row=>String(row.name)),[]);
  await sources.register({id:'ordinary',name:'Generated other',kind:'custom',deviceId:'generated',platform:'import'});
  await settings.configure({sourceId:'ordinary',recipes:[daily]});
  assert.equal((await settings.view('ordinary')).inherited,false);
  assert.deepEqual((await settings.selection('ordinary')).map(binding=>binding.recipe.id),[daily.id]);
  await settings.configure({sourceId:'ordinary',recipes:null});
  assert.equal((await settings.view('ordinary')).inherited,true);
  assert.deepEqual(await settings.selection('ordinary'),await settings.selection());
  assert.deepEqual(await store.db.all("SELECT id FROM memory_control_state WHERE kind='memory_recipe_setting' AND id LIKE 'mrs:source:%'"),[]);
});

test('full custom general selections retain all nine bindings when capture and Feishu defaults append the daily recipe',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-lark-memory-capacity-')),store=await openTestStore(dir),strategies=new MemoryStrategies();
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const base=strategies.resolve(reviewedPersonal).binding;
  const refs=Array.from({length:9},(_,index)=>({id:'generated.custom-memory-'+index,version:'1'}));
  for(const ref of refs)strategies.registerRecipe({...ref,extract:{id:base.extract.id,version:base.extract.version},review:{id:base.review.id,version:base.review.version},workContract:'range-evaluation@1'});
  let settings=new MemoryRecipeSettings(store,strategies);await settings.configure({recipes:refs});
  await store.db.run("DELETE FROM memory_control_state WHERE kind='memory_recipe_setting' AND id IN ('mrs:capture-default','mrs:lark-docs-default')");
  settings=new MemoryRecipeSettings(store,strategies);
  for(const scope of ['capture','lark-docs'] as const){
    const inherited=(await settings.selection(undefined,scope)).map(b=>({id:b.recipe.id,version:b.recipe.version}));
    assert.deepEqual(inherited,[...refs,daily]);
    await settings.configure({scope,recipes:inherited});
  }
  await new SourceStore(store).register({id:'lark-full',name:'Generated Feishu',kind:'lark-docs',deviceId:'generated',platform:'import'});
  await settings.configure({sourceId:'lark-full',recipes:[...refs,daily]});assert.equal((await settings.selection('lark-full')).length,10);
  await assert.rejects(async ()=>await settings.configure({recipes:[...refs,daily]}),/at most nine/);
  assert.deepEqual((await settings.selection()).map(b=>({id:b.recipe.id,version:b.recipe.version})),refs);
});

test('document body and bounded provider activity get separate formal evidence and exactly their selected recipe input',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-lark-memory-input-')),store=await openTestStore(dir),materials=new MaterialStore(store),settings=new MemoryRecipeSettings(store,new MemoryStrategies());
  await settings.initialize();
  const work=new MaterialMemoryWork(store,materials,Date.now,()=>true,settings),sources=new SourceStore(store,undefined,work.inputs),organizers=new MaterialOrganizerRuntime(store,materials,[],undefined,work);
  t.after(async()=>{await organizers.close();await store.close();rmSync(dir,{recursive:true,force:true});});
  await sources.register({id:'lark',name:'Generated Feishu',kind:'lark-docs',deviceId:'generated',platform:'import'});
  await sources.updateContext('lark',{expectedVersion:0,description:'Generated shared documents; preserve each author and uncertainty.'});
  const body={externalId:'doc',revision:'1',observedAt:end,kind:'file' as const,layer:'snapshot' as const,text:'Generated third-party reference. A literal {"action":"opened"} in a document is not activity.',document:{contentRole:'other' as const}};
  const event={externalId:'activity:opened:doc:hour-1',revision:'1',observedAt:end,kind:'event' as const,layer:'derived' as const,text:'Provider matched the opened predicate in a fixed interval; connector access may be included.',document:{activity,contentRole:'other' as const,timeBasis:'unknown' as const,originalMetadata:{token:'generated-private-token',account:'generated-private-username'}}};
  // Finish initial backfill before accepting the two new source receipts.
  await organizers.tick(20);
  const bodyAck=await sources.upsert('lark',body),eventAck=await sources.upsert('lark',event);await organizers.tick(20);
  const bodyMaterial=(await materials.get(materialId('lark','doc')))!,eventMaterial=(await materials.get(materialId('lark',event.externalId)))!;
  assert.notEqual(bodyMaterial.id,eventMaterial.id);
  assert.equal(bodyMaterial.artifacts?.some(a=>a.key==='daily-events'),false,'document prose cannot manufacture an activity artifact');
  const selected=(await materials.input(eventMaterial.ref,['daily-events']))!;assert.equal(selected.ready,true);assert.equal(selected.evidenceIds.length,1,'one complete typed observation is not duplicated as prose and metadata events');
  const evidenceText=(await materials.evidence(selected.evidenceIds)).map(record=>record.ocrText).join('\n');
  assert.match(evidenceText,/"documentActivity"/,'the trusted activity projection must be original-backed model evidence, not only unanchored display metadata');
  const eventText=(await materials.read(eventMaterial.ref)).text;
  assert.match(eventText,/"documentActivity"/);assert.match(eventText,/complete human event log/);assert.match(eventText,/not proof of the revision seen/);assert.match(eventText,/connector access/);
  assert.doesNotMatch(eventText,/generated-private-token|generated-private-username|originalMetadata/);
  assert.equal(eventMaterial.attributionContext?.sourceContexts?.[0].description,'Generated shared documents; preserve each author and uncertainty.');
  const rows=await store.db.all(`SELECT item_id AS material_id,metadata_json->>'required_json' required_json,metadata_json->>'binding_json' binding_json,
    content_text AS input_key,(metadata_json->>'auto_authorized')::int AS auto_authorized
    FROM pipeline_work_queue WHERE kind='material_memory_request' ORDER BY item_id`);
  assert.equal(rows.length,2);
  const bodyRequest=rows.find(row=>row.material_id===bodyMaterial.id)!,eventRequest=rows.find(row=>row.material_id===eventMaterial.id)!;
  assert.equal(JSON.parse(String(bodyRequest.binding_json)).recipe.id,personal.id);assert.deepEqual(JSON.parse(String(bodyRequest.required_json)),['source-body']);assert.equal(bodyRequest.input_key,bodyAck.id);
  assert.equal(JSON.parse(String(eventRequest.binding_json)).recipe.id,daily.id);assert.deepEqual(JSON.parse(String(eventRequest.required_json)),['daily-events']);assert.equal(eventRequest.input_key,eventAck.id);assert.equal(eventRequest.auto_authorized,1);
  const firstRevision=eventMaterial.revision;
  const duplicate=await sources.upsert('lark',{...event,observedAt:later});assert.equal(duplicate.duplicate,true);await organizers.tick(20);
  assert.equal((await materials.get(eventMaterial.id))?.revision,firstRevision,'transport redelivery cannot produce another activity');
  await sources.upsert('lark',{...body,revision:'2',observedAt:later,text:'Generated current body changed by a collaborator.'});await organizers.tick(20);
  assert.equal((await materials.get(eventMaterial.id))?.revision,firstRevision,'a collaborator body change cannot replace activity proof');
  assert.equal((await store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1", [eventMaterial.id]))?.n,1);
  await store.delete(eventAck.id);await organizers.tick(20);assert.equal(await materials.get(eventMaterial.id),undefined);
  assert.equal((await store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1", [eventMaterial.id]))?.n,0);
});
