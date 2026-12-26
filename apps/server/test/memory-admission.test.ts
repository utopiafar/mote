import {writeChanges} from '../src/pg-evidence.js';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryResult,fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {MemoryLifecycle} from '../src/memory-lifecycle.js';
import {reviewMemory} from '../src/memory-review.js';
const admission={layer:'memory',reason:'Explicit project constraint for future scheduling',scope:'Generated project',attribution:'user'};
async function fixture(t:TestContext){const dir=mkdtempSync(join(tmpdir(),'mote-admission-')),store=await openTestStore(dir),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'fixture',platform:'import'});t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});return {store,sources,memories,materialAdmission};}
const result=(id:string,extra:Record<string,unknown>={})=>({answer:JSON.stringify({memories:[{title:'Explicit scheduling constraint',statement:`Afternoon meetings only [${id}]`,uncertainty:'Project scoped',admission,evidenceIds:[id],evidence:[{id,quote:'Afternoon meetings only'}],...extra}]}),citations:[{id,capturedAt:'2026-09-18T00:00:00Z',appName:'Generated',excerpt:'Afternoon meetings only'}],trace:[],runId:randomUUID()});
async function original(sources:SourceStore,key='a'){return publishMemorySource(sources,'generated',{externalId:key,text:'Afternoon meetings only',revision:'1',observedAt:'2026-09-18T00:00:00Z',title:'Generated',kind:'file',layer:'original'});}

test('strict admission requires exact provenance; missing admission is refused and observations remain separate and deletion cascades',async t=>{
 const {sources,memories,store,materialAdmission}=await fixture(t),a=await original(sources);
 await assert.rejects(async ()=>await memories.extract(result(a.id,{admission:undefined}),'fixture',{}),/Admission/);
 await assert.rejects(async ()=>await memories.extract(result(a.id,{evidence:undefined}),'fixture',{}),/Admission/);
 const observation=(await memories.extract(await fixtureMemoryResult(memories,result(a.id,{admission:{...admission,layer:'observation'}})),'fixture',{})).items[0];
 const selected=(await memories.extract(await fixtureMemoryResult(memories,result(a.id)),'fixture',{})).items[0];
 await assert.rejects(async ()=>await memories.extract(result(a.id,{admission:undefined}),'fixture'),/Admission/);
 assert.deepEqual((await memories.list({layer:'memory'})).map(m=>m.id),[selected.id]);
 assert.deepEqual((await memories.list({layer:'observation'})).map(m=>m.id),[observation.id]);
 assert.equal(selected.evidence![0].offset,0);await store.delete(a.originalId);assert.equal((await memories.list({includeStale:true})).length,0);
});

test('independent review can reject a valid draft without saving it; empty completion still checkpoints',async t=>{
 const {sources,memories,store,materialAdmission}=await fixture(t),a=await original(sources);let reviews=0;
 const pipeline=new MemoryPipeline({store,memories,admission:materialAdmission,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async input=>fixtureMemoryWorkResult(input,result(a.id)),review:async(input,draft)=>reviewMemory(input,draft,async request=>{reviews++;assert.ok(request.taskContext?.untrustedMemoryDraft);return fixtureMemoryWorkResult(request,{answer:'{"memories":[]}',citations:[],trace:[],runId:'review-rejected'});})}});t.after(()=>pipeline.close());
 const job=await pipeline.run((await pipeline.create({evidenceIds:[a.id]})).id);assert.equal(job.status,'completed');assert.equal(reviews,1);assert.equal((await memories.list()).length,0);assert.equal((await pipeline.create({evidenceIds:[a.id]})).totalBatches,0);
});

test('review cannot escape ranges; failed validation details survive in-session repair',async t=>{
 const {sources,memories,store,materialAdmission}=await fixture(t),a=await original(sources),b=await original(sources,'b');
 const pipeline=fixtureMemoryPipeline({store,memories,admission:materialAdmission,models:{configured:()=>true,model:()=> 'actual-model'},phases:{query:async()=>result(a.id),review:async input=>{
  const rejected=await input.validateOutput?.(fixtureMemoryWorkResult(input,result(b.id)));
  assert.equal(rejected?.code,'scope');
  return result(a.id);
 }}});t.after(()=>pipeline.close());
 const job=await pipeline.run((await pipeline.create({evidenceIds:[a.id]})).id);assert.equal(job.status,'completed');assert.equal(job.batches[0].validationFailures?.[0].phase,'review');assert.equal(job.batches[0].validationFailures?.[0].code,'scope');
 const m=await memories.get(job.memoryIds[0]);assert.equal(m.model,'actual-model');assert.ok(m.reviewRunId);assert.deepEqual(m.evidenceIds,[a.id]);
});

test('consolidation rejects copied input, observations and unrelated parent links',async t=>{
 const {sources,memories}=await fixture(t),a=await original(sources),b=await original(sources,'b');
 const ma=(await memories.extract(await fixtureMemoryResult(memories,result(a.id)),'fixture')).items[0],mb=(await memories.extract(await fixtureMemoryResult(memories,result(b.id)),'fixture')).items[0];
 const options={tier:'consolidated' as const,relatedMemoryIds:[ma.id,mb.id]};
 await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,result(a.id,{relatedMemoryIds:[ma.id]})),'fixture',options),/not copy/);
 await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,result(a.id,{statement:`New synthesis [${a.id}]`,relatedMemoryIds:[mb.id]})),'fixture',options),/contribute/);
 await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,result(a.id,{admission:{...admission,layer:'observation'},relatedMemoryIds:[ma.id]})),'fixture',options),/Consolidation/);
 const saved=(await memories.extract(await fixtureMemoryResult(memories,result(a.id,{statement:`Project meeting constraint applies to future planning [${a.id}]`,relatedMemoryIds:[ma.id]})),'fixture',options)).items[0];assert.deepEqual(saved.relatedMemoryIds,[ma.id]);
});

test('backlog drains bounded frozen rounds across restart, including small tail, without consuming later arrivals',async t=>{
 const {store}=await fixture(t);let now=0,calls=0;
 const register=async (l:MemoryLifecycle)=>await l.register({id:'extraction',version:'fixture',stream:'evidence',async run(){calls++;}});
 let l=new MemoryLifecycle(store,()=>true,()=>now);await register(l);await l.configure({...l.settings(),drainWindows:3,extraction:{enabled:true,intervalHours:6,minChanges:25,maxItems:100}});
 const add=async ()=>await store.db.transaction(tx=>writeChanges(tx,[randomUUID()],'upsert'));
 for(let i=0;i<205;i++)await add();await l.tick();assert.equal(calls,1);assert.equal((await l.view()).extensions[0].cursor,100);await l.close();
 await add();l=new MemoryLifecycle(store,()=>true,()=>now);await register(l);t.after(()=>l.close());await l.tick();await l.tick();assert.equal(calls,3);assert.equal((await l.view()).extensions[0].cursor,205);await l.tick();assert.equal(calls,3);assert.equal((await l.view()).extensions[0].pendingChanges,1);
});


test('generation receipt wins over stale configured model metadata',async t=>{
 const {sources,memories}=await fixture(t),a=await original(sources);
 const value={...result(a.id),usage:{id:randomUUID(),provider:'codex',model:'actual-generation-model',operation:'memory-consolidation',createdAt:new Date().toISOString(),durationMs:10,status:'completed' as const,estimatedCost:null,currency:'USD'}};
 assert.equal((await memories.extract(await fixtureMemoryResult(memories,value),'obsolete-config-model',{})).items[0].model,'actual-generation-model');
});

test('bounded automatic source rounds keep draining with current extraction settings',async t=>{
 const {store}=await fixture(t);let now=0;const l=new MemoryLifecycle(store,()=>true,()=>now);t.after(()=>l.close());
 await l.register({id:'extraction',version:'fixture',stream:'evidence',async run(){}});
 await l.configure({...l.settings(),drainWindows:2,extraction:{enabled:true,intervalHours:6,minChanges:1,maxItems:2}});
 for(let i=0;i<7;i++)await store.db.transaction(tx=>writeChanges(tx,[randomUUID()],'upsert'));
 now=6*3600000;await l.tick();assert.equal((await l.view()).extensions[0].cursor,2);
 await assert.rejects(async ()=>await l.configure({...l.settings(),extraction:{...l.settings().extraction,enabled:false}}));assert.equal(l.settings().extraction.enabled,true);await l.tick();assert.equal((await l.view()).extensions[0].cursor,4);
 await l.configure({...l.settings(),extraction:{...l.settings().extraction,enabled:true}});await l.tick();assert.equal((await l.view()).extensions[0].cursor,6);
 now+=6*3600000;await l.tick();await l.tick();assert.equal((await l.view()).extensions[0].cursor,7);
});

test('owner HTTP mutations consume the local owner publication port with auth and version checks',async t=>{
 const {buildApp}=await import('../src/app.js');
 const directory=mkdtempSync(join(tmpdir(),'mote-owner-publication-port-')),token='generated-owner-publication-port';
 const node=await buildApp({path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}},{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No model belongs in this generated owner command');},close:async()=>{}}});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const id=randomUUID();await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Afternoon meetings only'});
 const proposed=(await node.memories.extract(await fixtureMemoryResult(node.memories,result(id)),'generated')).items[0];
 const headers={authorization:'Bearer '+token};
 const denied=await node.app.inject({method:'POST',url:'/api/memories/'+proposed.id+'/publish',payload:{version:proposed.version}});
 assert.equal(denied.statusCode,401);assert.equal((await node.memories.get(proposed.id)).status,'proposed');
 const published=await node.app.inject({method:'POST',url:'/api/memories/'+proposed.id+'/publish',headers,payload:{version:proposed.version}});
 assert.equal(published.statusCode,200,published.body);assert.equal(published.json().status,'published');assert.equal(published.json().version,proposed.version+1);
 const corrected=await node.app.inject({method:'POST',url:'/api/memories/'+proposed.id+'/correct',headers,payload:{version:published.json().version,title:'Generated owner change',statement:'Morning meetings only',uncertainty:'Generated fixture'}});
 assert.equal(corrected.statusCode,200,corrected.body);assert.equal(corrected.json().model,'owner');assert.equal((await node.memories.get(proposed.id)).supersededBy,corrected.json().id);
 const stale=await node.app.inject({method:'POST',url:'/api/memories/'+proposed.id+'/correct',headers,payload:{version:proposed.version,title:'Generated stale change',statement:'Stale reply',uncertainty:'Generated fixture'}});assert.equal(stale.statusCode,409);
 const deleted=await node.app.inject({method:'DELETE',url:'/api/memories/'+corrected.json().id,headers});
 assert.equal(deleted.statusCode,200,deleted.body);assert.deepEqual(deleted.json(),{deleted:1});
 const repeated=await node.app.inject({method:'DELETE',url:'/api/memories/'+corrected.json().id,headers});assert.equal(repeated.statusCode,200,repeated.body);assert.deepEqual(repeated.json(),{deleted:0});
});
