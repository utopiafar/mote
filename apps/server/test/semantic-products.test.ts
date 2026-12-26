import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {Actions} from '../src/actions.js';
import {UsageLedger} from '../src/usage.js';
import {parseSemanticProducts,semanticProcessor} from '../src/semantic-extraction.js';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
const text='Generated fixture: I will attend Project A review on 2099-02-01 from 09:00 to 10:00 UTC. In Project A I explicitly prefer written decisions. Unselected original detail remains searchable.';
const event={title:'Project A review',start:'2099-02-01T09:00:00Z',end:'2099-02-01T10:00:00Z',timeZone:'UTC',allDay:false,location:'',description:'Generated fixture'};
function output(id:string,memory=true,action=true){const evidence=[{id,quote:text}];return {summary:'Generated fixture with explicit scoped decision and appointment',evidence,events:[{statement:'A future appointment is planned; attendance unknown',uncertainty:'future plan',evidence}],memoryCandidates:memory?[{title:'Written decisions in Project A',statement:`The author prefers written decisions in Project A [${id}]`,uncertainty:'Project A only',admission:{layer:'memory',reason:'Explicit decision preference for later Project A work',scope:'Project A only',attribution:'user'},evidenceIds:[id],evidence}]:[],actionCues:action?[{kind:'calendar.create',event,uncertainty:'Future plan only',evidence}]:[]};}
async function fixture(t:TestContext){const dir=mkdtempSync(join(tmpdir(),'mote-semantic-products-')),store=await openTestStore(dir),sources=new SourceStore(store),files=new FileStore(store,sources),memories=new MemoryStore(store);t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});await sources.register({id:'fixture',kind:'custom',name:'Generated only',deviceId:'fixture',platform:'import'});const {id}=await sources.upsert('fixture',{externalId:'1',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text});await store.archive.aggregate();const segment=(await store.archive.page({kind:'segment'})).items[0];return {store,sources,files,memories,id,segment:(await store.archive.get(segment.id))!};}
function result(id:string,body:unknown):QueryResult{return {answer:JSON.stringify(body),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Fixture',excerpt:text}],trace:[],runId:'generated-semantic'};}
const config={owner:'models' as const,fingerprint:'a'.repeat(64),revision:1,profileId:'generated',provider:'openai',model:'fixture',configured:true};
async function produce(f:Awaited<ReturnType<typeof fixture>>,body=output(f.id),query?:(input:QueryInput)=>Promise<QueryResult>){const processor=semanticProcessor({store:f.store,memories:f.memories,records:async ids=>await f.store.evidence(ids),query:query??(async()=>result(f.id,body)),selection:()=>config,usage:new UsageLedger(f.store)});const products=await processor.process({observations:[],materials:[],artifacts:[{id:f.segment.id,outputs:[f.segment]}],config:{artifactId:f.segment.id,modelFingerprint:config.fingerprint},signal:new AbortController().signal});const id='f'.repeat(64);await f.store.archive.save(id,id,id,products[0],[],'mote.segment-understanding','3',config.fingerprint,[],[{id:f.segment.id,revision:f.segment.revision}]);return id;}
test('legacy unified products preserve action consumers and require compatible Memory generation before independent review',async t=>{
 const f=await fixture(t);let semanticCalls=0,generationCalls=0,reviewCalls=0,relationCalls=0;const artifact=await produce(f,output(f.id),async input=>{semanticCalls++;assert.equal(input.modelOverride,'fixture');assert.equal(input.evidenceRanges?.length,1);return result(f.id,output(f.id));});
 const {memories,admission}=memorySource(f.sources);
 const pipeline=fixtureMemoryPipeline({store:f.store,memories,admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{
   generationCalls++;const [id]=input.evidenceIds;return fixtureMemoryWorkResult(input,result(id,{memories:output(id).memoryCandidates}));
 },review:async(_input,draft)=>{reviewCalls++;return draft;}}});
 await assert.rejects(pipeline.createFromArtifacts([artifact],'generated-raw'),{statusCode:409});
 // Keep the legacy product for Actions. The Memory consumer needs the same
 // verified range bound to the published block, with the old product as parent.
 const block=await publishMemorySource(f.sources,'fixture',{externalId:'1',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text});
 assert.equal(block.originalId,f.id);
 const product=(await f.store.archive.get(artifact))!,key='d'.repeat(64);
 await f.store.archive.save(key,key,key,{kind:'semantic',text:product.text,metadata:{...product.metadata,evidenceRanges:[{id:block.id,offset:0,length:text.length}]}},
   [],'mote.segment-understanding','3',config.fingerprint,[],[{id:artifact,revision:product.revision}]);
 const job=(await pipeline.createFromArtifacts([key],'generated-unified'))!,done=await pipeline.run(job.id);
 assert.equal(done.status,'completed');assert.equal(done.memoryIds.length,1);assert.equal((await memories.get(done.memoryIds[0])).status,'proposed');
 const actions=new Actions(f.store,f.files,async input=>{relationCalls++;assert.ok(input.question.includes('sharedActionCues'));return result(f.id,{actions:[{...output(f.id).actionCues[0],sameAs:null}]});},()=>true,{semanticArtifacts:async()=>[artifact]});await actions.configure({enabled:true,timeZone:'UTC',reviewDeviceIds:[]});await actions.tick();assert.equal((await actions.list()).length,1);assert.equal((await actions.list())[0].status,'proposed');assert.equal(semanticCalls,1);assert.equal(generationCalls,1,'legacy products have no complete target coverage/capacity/generation contract and cannot bypass generation');assert.equal((await f.store.archive.get(artifact))!.metadata.productsVersion,1);assert.equal(reviewCalls,1);assert.equal(relationCalls,1);
 assert.ok((await f.store.search({query:'Unselected original'})).some(r=>r.id===f.id));await actions.tick();assert.equal(relationCalls,1);await actions.close();await pipeline.close();
});
test('zero memories does not suppress an action cue; zero actions skips relationship model work',async t=>{
 const f=await fixture(t),artifact=await produce(f,output(f.id,false,true));let calls=0;const actions=new Actions(f.store,f.files,async()=>{calls++;return result(f.id,{actions:[{...output(f.id,false,true).actionCues[0],sameAs:null}]});},()=>true,{semanticArtifacts:async()=>[artifact]});await actions.configure({enabled:true,timeZone:'UTC',reviewDeviceIds:[]});await actions.tick();assert.equal((await actions.list()).length,1);assert.equal((await f.memories.list()).length,0);assert.equal(calls,1);await actions.close();
 const other=await f.sources.upsert('fixture',{externalId:'2',revision:'1',observedAt:'2026-01-02T00:00:00Z',kind:'message',layer:'original',text});await f.store.archive.aggregate();const segment=(await f.store.archive.page({kind:'segment'})).items.find(s=>s.id!==f.segment.id)!;f.segment=(await f.store.archive.get(segment.id))!;f.id=other.id;const none=await produce(f,output(other.id,false,false));const skip=new Actions(f.store,f.files,async()=>{throw Error('No action cue needs no relation query');},()=>true,{semanticArtifacts:async()=>[none]});await skip.configure(await actions.settings());await skip.tick();assert.equal((await skip.progress()).error,null);assert.equal((await skip.progress()).jobs.find((j:any)=>j.status==='completed')?.count,2);await skip.close();
});
test('shared products reject fabricated, ambiguous, uncited, and oversized evidence without saving any memory',async t=>{
 const f=await fixture(t);const value=output(f.id);value.actionCues[0].evidence[0].quote='Invented original';await assert.rejects(async ()=>parseSemanticProducts(JSON.stringify(value),await f.store.evidence([f.id])));await assert.rejects(async ()=>parseSemanticProducts(JSON.stringify(output(f.id)),await f.store.evidence([f.id]),[]));await assert.rejects(async ()=>parseSemanticProducts(' '.repeat(64001),await f.store.evidence([f.id])));await assert.rejects(produce(f,value));assert.equal((await f.memories.list()).length,0);
});
test('relevant model settings changing during shared extraction reject the commit',async t=>{
 const f=await fixture(t);let selected={...config};const processor=semanticProcessor({store:f.store,memories:f.memories,records:async ids=>await f.store.evidence(ids),query:async()=>{selected={...selected,fingerprint:'b'.repeat(64)};return result(f.id,output(f.id));},selection:()=>selected,usage:new UsageLedger(f.store)});await assert.rejects(processor.process({observations:[],materials:[],artifacts:[{id:f.segment.id,outputs:[f.segment]}],config:{artifactId:f.segment.id,modelFingerprint:config.fingerprint},signal:new AbortController().signal}),{statusCode:409});assert.equal((await f.memories.list()).length,0);
});

test('large shared products stay expandable under the ordinary detail response budget',async t=>{
 const f=await fixture(t),id='e'.repeat(64);await f.store.archive.save(id,id,id,{kind:'semantic',text:'Generated event summary',metadata:{productsVersion:1,events:Array.from({length:12},()=>({statement:'x'.repeat(1200)})),memoryCandidates:Array.from({length:8},()=>({statement:'m'.repeat(3000)})),actionCues:Array.from({length:8},()=>({event:{description:'a'.repeat(2000)}})),evidenceRanges:[{id:f.id,offset:0,length:text.length}],citations:[f.id],complete:true}},[],'fixture','1','fixture',[],[{id:f.segment.id,revision:f.segment.revision}]);const page=await f.store.archive.page({id});assert.equal(page.items.length,1);assert.equal(page.items[0].metadata.productBodiesOmitted,true);assert.deepEqual(page.items[0].metadata.productCounts,{workRecords:0,events:12,memoryCandidates:8,actionCues:8,evidenceRanges:1});assert.ok(page.characters<24000);assert.equal(((await f.store.archive.get(id))!.metadata.actionCues as unknown[]).length,8);
});

test('version 3 product navigation hides candidate accounting while retaining exact original references',async t=>{
 const f=await fixture(t),id='3'.repeat(64),parent={id:f.segment.id,revision:f.segment.revision};
 const metadata={productsVersion:3,workContract:'range-evaluation@1',memoryCandidates:Array.from({length:80},()=>({statement:'Generated private proposal '.repeat(100)})),memoryCoverage:[{key:'a'.repeat(64),state:'checked',candidateIndexes:Array.from({length:80},(_,index)=>index)}],evidenceRanges:[{id:f.id,offset:0,length:text.length}],citations:[f.id],complete:true};
 await f.store.archive.save(id,id,id,{kind:'semantic',text:'Generated readable summary and source navigation.',metadata},[],'fixture','1','fixture',[],[parent]);
 const listing=await f.store.archive.page({query:'Generated readable summary'});assert.equal(listing.items[0].metadata.detail,id);
 const page=await f.store.archive.page({id});assert.equal(page.items.length,1);const detail=page.items[0];
 assert.equal(detail.text,'Generated readable summary and source navigation.');assert.equal(detail.textRange.complete,true);assert.deepEqual(detail.parents,[parent]);assert.deepEqual(detail.metadata.citations,[f.id]);assert.equal(detail.metadata.productBodiesOmitted,true);
 for(const field of ['memoryCandidates','memoryCoverage','evidenceRanges'])assert.equal(detail.metadata[field],undefined,'read-only navigation omits '+field);
 assert.equal((detail.metadata.productCounts as {memoryCandidates:number}).memoryCandidates,80);assert.ok(page.characters<24000);
 const original=(await f.store.archive.get(detail.parents![0].id))!;assert.ok(original.members.includes(f.id));assert.equal((await f.store.evidence(detail.metadata.citations as string[]))[0].ocrText,text);
 assert.deepEqual((await f.store.archive.get(id))!.metadata,metadata,'navigation leaves the immutable consumer products intact');
});
test('one shared action cue consumes all its original supports exactly once across observation jobs',async t=>{
 const f=await fixture(t),other=await f.sources.upsert('fixture',{externalId:'second',revision:'1',observedAt:'2026-01-02T00:00:00Z',kind:'message',layer:'original',text:'Generated participant confirms the same Project A review.'});const id='d'.repeat(64),proof=[{id:f.id,quote:text},{id:other.id,quote:(await f.store.evidence([other.id]))[0].ocrText}];await f.store.archive.save(id,id,id,{kind:'semantic',text:'Generated cross-observation cue',metadata:{productsVersion:1,events:[],memoryCandidates:[],actionCues:[{kind:'calendar.create',event,uncertainty:'Generated only',evidence:proof}],evidenceRanges:proof.map(p=>({id:p.id,offset:0,length:p.quote.length})),complete:true}},await Promise.all(proof.map(async p=>({id:p.id,fingerprint:(await f.store.archive.fingerprint(p.id))!}))),'fixture','1','fixture');let calls=0;const actions=new Actions(f.store,f.files,async input=>{calls++;assert.deepEqual([...input.evidenceIds!].sort(),[f.id,other.id].sort());return {...result(f.id,{actions:[{kind:'calendar.create',event,uncertainty:'Generated',sameAs:null,evidence:proof}]}),citations:proof.map(p=>({id:p.id,capturedAt:'2026-01-01T00:00:00Z',appName:'Fixture',excerpt:p.quote}))};},()=>true,{semanticArtifacts:async()=>[id]});await actions.configure({enabled:true,timeZone:'UTC',reviewDeviceIds:[]});await actions.tick();await actions.tick();assert.equal(calls,1);assert.equal((await actions.list())[0].evidence.length,2);assert.equal((await actions.progress()).jobs.find((j:any)=>j.status==='completed')?.count,2);await actions.close();
});

test('semantic model trace and usage reference the executing workflow operation',async t=>{
 const {ProcessingRuntime}=await import('../src/processing-runtime.js');const f=await fixture(t),runtime=new ProcessingRuntime(f.store,undefined,undefined,undefined,undefined,undefined,testScope(t)),usage=new UsageLedger(f.store);let seen:QueryInput['traceContext'];
 runtime.registry.register(semanticProcessor({store:f.store,memories:f.memories,records:async ids=>await f.store.evidence(ids),usage,selection:()=>config,query:async input=>{seen=input.traceContext;const current=await f.store.db.get("SELECT operation_id FROM jobs WHERE id=$1 AND state='running'", [seen!.jobId!]);assert.equal(seen!.operationId,current?.operation_id);return result(f.id,output(f.id));}}));
 const ids=await runtime.enqueue([{name:'semantics',processor:'mote.segment-understanding',artifactInputs:[{id:f.segment.id,revision:f.segment.revision}],config:{artifactId:f.segment.id,modelFingerprint:config.fingerprint}}]);await runtime.tick();assert.equal((await runtime.engine.get(ids.semantics))?.state,'succeeded');assert.equal(seen?.jobId,ids.semantics);const receipt=JSON.parse(String((await f.store.db.get('SELECT json::text AS json FROM model_usage'))!.json));assert.equal(receipt.attribution.operationId,seen!.operationId);assert.equal(receipt.attribution.jobId,ids.semantics);await runtime.close();
});
