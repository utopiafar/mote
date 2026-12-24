import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {fixtureMemoryPipeline,fixtureMemoryResult} from './fixtures/memory-result.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore} from '../src/materials.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {MemoryPipeline,type MemoryPipelineQuery} from '../src/memory-pipeline.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {reviewMemory} from '../src/memory-review.js';

for(const phase of ['queued','running'] as const)test(`manual archive selection rejects a new original before organization while ${phase}`,{timeout:10000},async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-manual-source-pin-')),store=await openTestStore(directory),materials=new MaterialStore(store),runtime=new SourcePipelineRuntime(store,materials,[],testScope(t));
 let pipeline:MemoryPipeline|undefined,release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 t.after(async()=>{release();await pipeline?.close();await runtime.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await runtime.ready;const sources=new SourceStore(store,runtime),reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials,runtime),strategies=new MemoryStrategies();
 const recipe={id:'fixture.coding-input',version:'1'};strategies.registerRecipe({...recipe,workContract:'range-evaluation@1',requires:['conversation'],extract:{id:'mote.selected-context-extraction',version:'1'},review:{id:'mote.coding-review',version:'3'}});
 await sources.register({id:'generated-coding',name:'Generated Coding',kind:'coding-agent',deviceId:'fixture',platform:'macos'});
 const event=(index:number)=>({externalId:'event-'+index,revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'snapshot',text:'Generated observation '+index,document:{contentRole:'transcript',coding:{version:1,provider:'codex',sessionId:'fixture-session',projectKey:'fixture-project',eventId:String(index),role:'user',attribution:'human',part:0,parts:1}}});
 await sources.upsert('generated-coding',event(1));await runtime.tick();const material=(await materials.list()).items[0],calls:MemoryPipelineQuery[]=[];
 const query=async(input:MemoryPipelineQuery)=>{calls.push(input);entered();if(phase==='running')await held;return {answer:'{"memories":[]}',citations:[],trace:[],runId:'fixture'};};
 pipeline=fixtureMemoryPipeline({store,memories:reader.memories,strategies,admission:{materialInput:async (ref,required)=>await materials.input(ref,required),materialAllowedForMemory:async (ref,_profile,required)=>await reader.materialAllowedForMemory(ref,undefined,required),materialPlanAllowed:async id=>await reader.materialPlanAllowed(id),materialSourceCurrent:async (pin,id)=>await reader.materialSourceCurrent(pin,id)},models:{configured:()=>true,model:()=> 'fixture'},phases:{query,review:(input,result)=>reviewMemory(input,result,async request=>await fixtureMemoryResult(reader.memories,await query(request as MemoryPipelineQuery),request.evidenceRanges,request))}});
 const selected=await reader.memoryPlanSelection({},[strategies.resolve(recipe).binding]);assert.equal(selected.manualPlans[0].sourcePin.kind,'archive-group');
 const job=await pipeline.create({recipes:[recipe],evidenceIds:selected.evidenceIds,manualPlans:selected.manualPlans});
 if(phase==='queued')await pipeline.pause(job.id);else {void pipeline.run(job.id);await started;}
 await sources.upsert('generated-coding',event(2));
 assert.notEqual((await materials.get(material.id))!.ref,material.ref,'new coding event published updated Material immediately');
 assert.equal(await reader.materialSourceCurrent(selected.manualPlans[0].sourcePin,material.id),false,'original archive group changed');
 if(phase==='queued')await pipeline.resume(job.id);else release();
 const result=await pipeline.run(job.id);assert.equal(result.status,'superseded');assert.equal(result.batches[0].status,'superseded');assert.equal(result.batches[0].errorCode,'evidence_changed');assert.equal(calls.length,phase==='queued'?0:1);
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0,'stale result cannot publish a completed checkpoint');
});
