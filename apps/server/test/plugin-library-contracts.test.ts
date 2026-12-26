import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {materialId,type MaterialDraft} from '../src/materials.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MaterialStore} from '../src/materials.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';

const at='2026-10-07T01:00:00.000Z';
function formal(sourceId:string,externalId:string):MaterialDraft{return {id:materialId(sourceId,externalId),kind:'fixture.document',schemaVersion:1,title:'Generated '+externalId,origin:{sourceId,externalId,firstAt:at,lastAt:at},blocks:[{id:'body',kind:'text',format:'plain',text:'Generated body',memberIds:['archive']},{id:'extra',kind:'text',format:'plain',text:'Do not disclose unrelated product',memberIds:['archive']}],members:[{id:'archive',kind:'archive',ref:'archive:'+createHash('sha256').update(JSON.stringify([sourceId,externalId])).digest('hex')}],coverage:{state:'partial'},artifacts:[{key:'body',state:'ready',revision:'body-v1',blockIds:['body']},{key:'extra',state:'pending'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};}
async function fixture(t:import('node:test').TestContext,limits:ConstructorParameters<typeof ProcessingRuntime>[2]={}){const directory=mkdtempSync(join(tmpdir(),'mote-library-products-')),store=await openTestStore(directory),materials=new MaterialStore(store),runtime=new ProcessingRuntime(store,[],limits,Date.now,undefined,materials,testScope(t));t.after(async()=>{await runtime.close();await store.close();rmSync(directory,{recursive:true,force:true});});return {store,materials,runtime};}

test('named products expose only their blocks and independent consumers do not wait for unrelated products',async t=>{
 const {store,materials,runtime}=await fixture(t),record=await materials.publish(formal('fixture-source','one'));
 runtime.registry.register({id:'fixture.body',version:'1',lane:'extract',deterministic:true,produces:[{key:'copy',kind:'fixture.copy'}],async process(input){assert.deepEqual(input.observations,[]);assert.equal(input.materials.map(page=>page.text).join(''),'Generated body\n');return [{kind:'fixture.copy',text:'Generated body',metadata:{productKey:'copy'}}];}});
 const job=(await runtime.enqueue([{name:'body',processor:'fixture.body',productInputs:[{authority:'material',ref:record.ref,key:'body'}]}])).body;
 await assert.rejects(async ()=>await runtime.enqueue([{name:'missing',processor:'fixture.body',productInputs:[{authority:'material',ref:record.ref,key:'extra'}]}]),{statusCode:409});
 await runtime.tick();assert.equal((await runtime.engine.get(job))?.state,'succeeded');const artifact=(await runtime.view()).jobs[0].outputs[0];assert.ok(await store.archive.get(artifact));
 assert.equal((await runtime.view()).jobs[0].products?.copy,artifact);
 await materials.publish({...formal('fixture-source','one'),blocks:[{id:'body',kind:'text',format:'plain',text:'Changed body',memberIds:['archive']}] ,artifacts:[{key:'body',state:'ready',revision:'v2',blockIds:['body']}]},{expectedRevision:record.revision});
 assert.equal(await store.archive.get(artifact),undefined,'named output keeps original deletion/revision lineage');
});

test('same-version reinstall cannot commit an old running processor, even when the object is reused',async t=>{
 const {materials,runtime}=await fixture(t),record=await materials.publish(formal('fixture-source','race'));
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
 const processor={id:'fixture.race',version:'1',lane:'extract' as const,async process(){entered();await gate;return [{kind:'fixture.copy',text:'Late old result',metadata:{}}];}};
 const dispose=runtime.registry.register(processor);const id=(await runtime.enqueue([{name:'race',processor:processor.id,materialInputs:[{ref:record.ref}]}])).race;
 const running=runtime.tick();await started;dispose();runtime.registry.register(processor);release();await running;
 assert.equal((await runtime.engine.get(id))?.state,'blocked');assert.equal((await runtime.engine.get(id))?.error,'processor_instance_unavailable');assert.deepEqual((await runtime.view()).jobs[0].outputs,[]);
});

test('plugin installation does not authorize consumers or automatic semantic model work',async t=>{
 const {materials,runtime}=await fixture(t),record=await materials.publish(formal('fixture-source','grant'));let calls=0;
 runtime.registry.register({id:'fixture.paid',version:'1',lane:'semantic',async process(){calls++;return [{kind:'fixture.copy',text:'must not run',metadata:{}}];}});
 runtime.consumers.register({id:'fixture.paid',version:'1',processor:'fixture.paid',processorVersion:'1',accepts:{kind:record.kind,schemaVersion:1,key:'body'}});
 await runtime.tick();assert.equal((await runtime.engine.list()).items.length,0,'registration cannot scan or replay history');
 runtime.consumerAllowed=()=>true;await runtime.observeProducts(record.ref,['fixture.paid']);await runtime.tick();
 assert.equal((await runtime.engine.list()).items[0].error,'consumer_authorization_required');assert.equal(calls,0);
});


test('a paused automatic consumer cannot gain model authorization from same-version processor replacement',async t=>{
 const {materials,runtime}=await fixture(t,{extract:{concurrency:1,enabled:false}}),record=await materials.publish(formal('fixture-source','replacement'));let calls=0;
 const remove=runtime.registry.register({id:'fixture.replace',version:'1',lane:'extract',deterministic:true,async process(){return [{kind:'fixture.copy',text:'Generated deterministic result',metadata:{}}];}});
 runtime.consumers.register({id:'fixture.replace',version:'1',processor:'fixture.replace',processorVersion:'1',accepts:{kind:record.kind,schemaVersion:1,key:'body'}});
 runtime.consumerAllowed=()=>true;await runtime.observeProducts(record.ref,['fixture.replace']);await runtime.tick();await runtime.tick();
 assert.equal((await runtime.view()).jobs.length,1);assert.equal((await runtime.view()).jobs[0].reason,'processing_disabled');
 remove();runtime.registry.register({id:'fixture.replace',version:'1',lane:'semantic',async process(){calls++;return [{kind:'fixture.copy',text:'must not run',metadata:{}}];}});
 await runtime.configure({...runtime.settings(),extract:{concurrency:1,enabled:true}});await runtime.tick();assert.equal(calls,0);assert.equal((await runtime.view()).jobs[0].state,'blocked');assert.equal((await runtime.view()).jobs[0].reason,'consumer_authorization_required');
});

test('catalog cursors pin owner, filter, registration generation and contents; historical unknown types stay readable',async t=>{
 const {materials}=await fixture(t);await materials.publish(formal('fixture-source','one'));await materials.publish(formal('fixture-source','two'));
 const unregister=materials.catalog.registry.register({id:'fixture.document',kind:'fixture.document',schemaVersion:1,label:'Generated type',card:'fixture.card'});
 const page=await materials.catalog.list({limit:1},'generated-owner-a');assert.equal(page.items.length,1);assert.ok(page.nextCursor);
 assert.equal((await materials.catalog.list({limit:1,cursor:page.nextCursor!},'generated-owner-a')).items.length,1);
 for(const args of [{limit:1,cursor:page.nextCursor!,sourceId:'other'},{limit:2,cursor:page.nextCursor!}])await assert.rejects(async ()=>await materials.catalog.list(args,'generated-owner-a'),{statusCode:409});
 await assert.rejects(async ()=>await materials.catalog.list({limit:1,cursor:page.nextCursor!},'generated-owner-b'),{statusCode:409});
 await assert.rejects(async ()=>await materials.catalog.list({limit:1,cursor:page.nextCursor!+'x'},'generated-owner-a'),{statusCode:400});
 unregister();await assert.rejects(async ()=>await materials.catalog.list({limit:1,cursor:page.nextCursor!},'generated-owner-a'),{statusCode:409});
 const generic=await materials.catalog.list({},'generated-owner-a');assert.equal(generic.types.length,0);assert.equal(generic.items.length,2);assert.match((await materials.read(generic.items[0].ref)).text,/Generated body/);
 const latest=await materials.catalog.list({limit:1},'generated-owner-a');await materials.retire(latest.items[0].id,{expectedRevision:latest.items[0].revision});await assert.rejects(async ()=>await materials.catalog.list({limit:1,cursor:latest.nextCursor!},'generated-owner-a'),{statusCode:409});
});
