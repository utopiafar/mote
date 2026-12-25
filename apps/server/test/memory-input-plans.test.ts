import {openTestStore} from './helpers/pg-test-harness.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {fixtureMemoryPipeline,fixtureMemoryResult} from './fixtures/memory-result.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ProviderFailure} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {Operations} from '../src/operations.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline,type MemoryPipelineQuery} from '../src/memory-pipeline.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {materialSourcePin,materialSourceCurrent} from '../src/material-source-pin.js';
import type {ManualMemoryInputPlanRequest} from '../src/memory-input-plans.js';
import {reviewMemory} from '../src/memory-review.js';

const recipes=[{id:'fixture.body',version:'1'},{id:'fixture.transcript',version:'1'}];
async function fixture(t:TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-input-plans-')),options:Parameters<typeof Store.open>[1]={};let store:Store,materials:MaterialStore,sources:SourceStore,pipeline:MemoryPipeline;
 const calls:MemoryPipelineQuery[]=[],control:{allowed:boolean;failure?:Error}={allowed:true};
 const start=async ()=>{store=await openTestStore(directory,options);materials=new MaterialStore(store);sources=new SourceStore(store);const memories=new MemoryStore(store,async ids=>[...await store.evidence(ids),...await materials.evidence(ids)],async id=>await store.isCurrentEvidence(id)||await materials.isCurrentEvidence(id)),strategies=new MemoryStrategies();
  for(const [index,ref] of recipes.entries())strategies.registerRecipe({...ref,workContract:'range-evaluation@1',requires:[index?'transcript':'body'],extract:{id:'mote.selected-context-extraction',version:'1'},review:{id:'mote.personal-review',version:'5'}});
  const query=async(input:MemoryPipelineQuery)=>{calls.push(input);if(control.failure)throw control.failure;return {answer:'{"memories":[]}',citations:[],trace:[],runId:randomUUID()};};
  pipeline=fixtureMemoryPipeline({store,memories,strategies,admission:{materialInput:async (ref,required)=>await materials.input(ref,required),materialAllowedForMemory:async (ref,_profile,required)=>control.allowed&&Boolean((await materials.input(ref,required??['material']))?.ready),materialPlanAllowed:()=>control.allowed,materialSourceCurrent:async (pin,id)=>await materialSourceCurrent(store,materials,pin,id)},models:{configured:()=>true,model:()=> 'generated'},phases:{query,review:(input,result)=>reviewMemory(input,result,async request=>await fixtureMemoryResult(memories,await query(request as MemoryPipelineQuery),request.evidenceRanges,request))}});
 };
 await start();t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 const add=async(name:string)=>{await sources.register({id:name,name:'Generated '+name,kind:'custom',deviceId:'fixture',platform:'import'});return (await sources.upsert(name,{externalId:'original',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text:'Generated original '+name})).id;};
 const publish=async (name:string,raw:string,state:'ready'|'pending'|'failed',body='Generated body '+name)=>{const id=materialId(name,'original'),prior=await materials.get(id);return await materials.publish({id,kind:'mote.message',schemaVersion:1,title:'Generated material',origin:{sourceId:name,externalId:'original',deviceId:'fixture'},members:[{id:'original',kind:'capture',ref:'capture:'+raw}],blocks:[{id:'body',kind:'text',format:'plain',text:body,memberIds:['original']},...(state==='ready'?[{id:'transcript',kind:'text' as const,format:'plain',text:'Generated transcript '+name,memberIds:['original']}]:[])],artifacts:[{key:'body',state:'ready',revision:'body-v1',blockIds:['body']},{key:'transcript',state,revision:state,blockIds:state==='ready'?['transcript']:[]}],coverage:{state:state==='ready'?'complete':'partial'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}},{expectedRevision:prior?.revision??null});};
 const plan=async (id:string,index:number,allow?:string[]):Promise<ManualMemoryInputPlanRequest>=>{const material=(await materials.get(id))!;return {materialId:id,selectedRef:material.ref,sourcePin:await materialSourcePin(store,materials,material),strategy:pipeline.strategies.resolve(recipes[index]).binding,required:[index?'transcript':'body'],evidenceAllowList:allow};};
 return {get store(){return store;},get pipeline(){return pipeline;},get materials(){return materials;},get sources(){return sources;},calls,control,options,add,publish,plan,async restart(){await pipeline.close();await store.close();await start();}};
}

test('ready plans retain same-recipe batching and waiting plans persist without a model attempt',async t=>{
 const f=await fixture(t),a=await f.add('a'),b=await f.add('b'),ma=await f.publish('a',a,'pending'),mb=await f.publish('b',b,'pending');
 const job=await f.pipeline.create({evidenceIds:[],recipes,manualPlans:[await f.plan(ma.id,0),await f.plan(mb.id,0),await f.plan(ma.id,1)]}),done=await f.pipeline.run(job.id);
 assert.equal(done.status,'waiting_for_input');assert.equal(done.completedBatches,1);assert.equal(f.calls.length,2);assert.equal(f.calls[0].evidenceIds.length,2);assert.equal(done.inputPlans?.completed,2);assert.equal(done.inputPlans?.waiting,1);
 assert.equal((await new Operations(f.store).detail('memory:'+job.id)).operation.state,'waiting');assert.equal((await f.store.db.get("SELECT attempts FROM jobs WHERE kind='memory.input' AND state='waiting'"))!.attempts,0);
 const completed=done.batches[0];await f.restart();await f.publish('a',a,'ready');await f.pipeline.wakeInputs([ma.id]);const resumed=await f.pipeline.run(job.id);
 assert.equal(resumed.status,'completed');assert.equal(resumed.batches.length,2);assert.equal(f.calls.length,4);assert.deepEqual(resumed.batches.find(batch=>batch.id===completed.id),completed);await f.pipeline.tickInputs();assert.equal(f.calls.length,4);assert.equal((await new Operations(f.store).detail('memory:'+job.id)).operation.state,'succeeded');
});

test('waiting-only jobs pause and cancel without launching late ready inputs',async t=>{
 const f=await fixture(t),raw=await f.add('pause'),material=await f.publish('pause',raw,'pending'),job=await f.pipeline.create({evidenceIds:[],recipes:[recipes[1]],manualPlans:[await f.plan(material.id,1)]});
 assert.equal((await f.pipeline.run(job.id)).status,'waiting_for_input');assert.equal(f.calls.length,0);assert.equal((await f.pipeline.pause(job.id)).status,'paused');await f.publish('pause',raw,'ready');await f.pipeline.wakeInputs();await f.pipeline.tickInputs();assert.equal(f.calls.length,0);
 await f.pipeline.cancel(job.id);await f.pipeline.tickInputs();assert.equal((await f.pipeline.get(job.id)).status,'cancelled');assert.equal(f.calls.length,0);assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_batches WHERE job_id=$1", [job.id]))!.n,0);
});

test('material-first selection order still coalesces ready inputs by recipe',async t=>{
 const f=await fixture(t),a=await f.add('group-a'),b=await f.add('group-b'),ma=await f.publish('group-a',a,'ready'),mb=await f.publish('group-b',b,'ready');
 const job=await f.pipeline.create({evidenceIds:[],recipes,manualPlans:[await f.plan(ma.id,0),await f.plan(ma.id,1),await f.plan(mb.id,0),await f.plan(mb.id,1)]}),done=await f.pipeline.run(job.id);
 assert.equal(done.status,'completed');assert.equal(done.completedBatches,2);assert.equal(f.calls.length,4);assert.ok(f.calls.every(call=>call.evidenceIds.length===2));
});

test('a transcript becoming unavailable cannot invalidate the body batch in the same manual job',async t=>{
 const f=await fixture(t),raw=await f.add('independent'),material=await f.publish('independent',raw,'ready'),body=(await f.materials.input(material.id,['body']))!;
 const job=await f.pipeline.create({evidenceIds:[],recipes,manualPlans:[await f.plan(material.id,0),await f.plan(material.id,1)]});await f.publish('independent',raw,'failed');
 assert.equal((await f.materials.input(material.id,['body']))!.fingerprint,body.fingerprint);
 const done=await f.pipeline.run(job.id);assert.equal(done.completedBatches,1);assert.equal(done.failedBatches,0);assert.equal(done.supersededBatches,1);assert.equal(done.status,'superseded');assert.equal(done.execution?.status,'superseded');assert.equal(f.calls.length,2);assert.deepEqual(f.calls[0].processingMaterialInputs?.map(pin=>pin.required),[['body']]);
 const summary=(await f.pipeline.page()).items.find(row=>row.id===job.id)!;assert.equal(summary.supersededBatches,1);assert.equal(summary.failedBatches,0);assert.equal(summary.status,done.status);
 assert.equal(done.recipeProgress.reduce((n,recipe)=>n+(recipe.supersededBatches??0),0),1);assert.equal(done.recipeProgress.reduce((n,recipe)=>n+recipe.failedBatches,0),0);
});

test('a paused waiting plan resumes only its original ready input and current authorization',async t=>{
 const f=await fixture(t),raw=await f.add('resume'),material=await f.publish('resume',raw,'pending'),job=await f.pipeline.create({evidenceIds:[],recipes:[recipes[1]],manualPlans:[await f.plan(material.id,1)]});await f.pipeline.run(job.id);await f.pipeline.pause(job.id);
 await f.publish('resume',raw,'ready');f.control.allowed=false;await f.pipeline.resume(job.id);const blocked=await f.pipeline.run(job.id);assert.equal(blocked.status,'failed');assert.equal(f.calls.length,0);
 f.control.allowed=true;const restored=await f.pipeline.retry(job.id);assert.equal(restored.status,'completed');assert.equal(f.calls.length,2);
});

test('failed inputs remain local to their recipe and exact IDs never grant a future sibling output',async t=>{
 const f=await fixture(t),raw=await f.add('precise'),material=await f.publish('precise',raw,'failed'),ids=(await f.materials.input(material.id,['body']))!.evidenceIds;
 const job=await f.pipeline.create({evidenceIds:[],recipes,manualPlans:[await f.plan(material.id,0),await f.plan(material.id,1,ids)]});assert.equal((await f.pipeline.run(job.id)).status,'failed');assert.equal(f.calls.length,2);assert.equal((await f.pipeline.get(job.id)).completedBatches,1);
 await f.publish('precise',raw,'ready');const result=await f.pipeline.retry(job.id);assert.equal(result.status,'failed');assert.equal(f.calls.length,2);assert.ok(result.recipeProgress?.flatMap(recipe=>recipe.reasons).some(reason=>reason.code==='memory_input_outside_selection'));
});

test('source replacement stales waiting plans and source deletion clears private plan metadata',async t=>{
 const f=await fixture(t),raw=await f.add('replace'),material=await f.publish('replace',raw,'pending'),job=await f.pipeline.create({evidenceIds:[],recipes:[recipes[1]],manualPlans:[await f.plan(material.id,1)]});await f.pipeline.run(job.id);
 await f.sources.upsert('replace',{externalId:'original',revision:'2',observedAt:'2026-02-01T00:00:00Z',kind:'message',layer:'original',text:'Generated unrelated new input'});await f.pipeline.tickInputs();assert.equal((await f.pipeline.get(job.id)).inputPlans?.stale,1);assert.equal(f.calls.length,0);
 await f.materials.forget(material.id);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_input_plans'))!.n,0);
});

test('a plan write failure rolls back the job, plans, batches and execution membership together',async t=>{
 const f=await fixture(t),raw=await f.add('quota'),material=await f.publish('quota',raw,'pending');const recover=await rejectPgWrites(f.store,'memory_input_plans');
 await assert.rejects(async ()=>await f.pipeline.create({evidenceIds:[],recipes,manualPlans:[await f.plan(material.id,0),await f.plan(material.id,1)]}),/Generated PostgreSQL write failure/);await recover();
 for(const table of ['memory_jobs','memory_input_plans','memory_batches','jobs'])assert.equal((await f.store.db.get(`SELECT count(*) n FROM ${table}`))!.n,0);
});


test('a repaired failed input retries immediately while a different original still waits',async t=>{
 const f=await fixture(t),a=await f.add('retry-a'),b=await f.add('retry-b'),ma=await f.publish('retry-a',a,'failed'),mb=await f.publish('retry-b',b,'pending');
 const job=await f.pipeline.create({evidenceIds:[],recipes,manualPlans:[await f.plan(ma.id,0),await f.plan(ma.id,1),await f.plan(mb.id,0),await f.plan(mb.id,1)]});
 const waiting=await f.pipeline.run(job.id);assert.equal(waiting.status,'waiting_for_input');assert.equal(waiting.inputPlans?.blocked,1);assert.equal(waiting.inputPlans?.waiting,1);assert.equal(f.calls.length,2);
 await f.publish('retry-a',a,'ready');const retried=await f.pipeline.retry(job.id);
 assert.equal(retried.status,'waiting_for_input');assert.equal(retried.inputPlans?.blocked,0);assert.equal(retried.inputPlans?.completed,3);assert.equal(retried.inputPlans?.waiting,1);assert.equal(f.calls.length,4);
 assert.deepEqual(f.calls[2].processingMaterialInputs?.map(pin=>({id:pin.materialId,required:pin.required})),[{id:ma.id,required:['transcript']}]);
});

test('a manual input recheck still honors a failed model batch cooldown',async t=>{
 const f=await fixture(t),raw=await f.add('retry-provider'),material=await f.publish('retry-provider',raw,'pending');
 f.control.failure=new ProviderFailure({category:'permanent',code:'provider_unavailable',retryAfterMs:60000});
 const job=await f.pipeline.create({evidenceIds:[],recipes,manualPlans:[await f.plan(material.id,0),await f.plan(material.id,1)]}),waiting=await f.pipeline.run(job.id);
 assert.equal(waiting.status,'waiting_for_input');assert.equal(waiting.failedBatches,1);assert.equal(f.calls.length,1);
 await assert.rejects(f.pipeline.retry(job.id),error=>error instanceof ProviderFailure&&error.details.code==='provider_unavailable'&&(error.details.retryAfterMs??0)>50000);
 assert.equal(f.calls.length,1);
});

test('manual selection checks source heads and members in sets and rejects a changed original on the next check',async t=>{
 const f=await fixture(t),plans:ManualMemoryInputPlanRequest[]=[];
 for(let i=0;i<6;i++){
  const source='group-'+i,material=await f.publish(source,await f.add(source),'ready');
  plans.push(await f.plan(material.id,0));
 }
 const {materialSourcesCurrent}=await import('../src/material-source-pin.js');
 const queries=t.mock.method(f.store.db,'query');
 assert.deepEqual(await materialSourcesCurrent(f.store,f.materials,plans),plans.map(()=>true));
 const statements=queries.mock.calls.map(call=>String(call.arguments[0]));
 assert.equal(statements.filter(sql=>sql.includes("kind='source_head'")&&sql.includes('connector_sync_state')&&!sql.includes('FROM items i')).length,1);
 assert.equal(statements.filter(sql=>sql.includes('SELECT w.owner_id,page.*')).length,1);
 await f.sources.upsert('group-2',{externalId:'original',revision:'2',observedAt:'2026-01-02T00:00:00Z',kind:'message',layer:'original',text:'Replacement'});
 assert.deepEqual(await materialSourcesCurrent(f.store,f.materials,plans),plans.map((_,i)=>i!==2));
});
