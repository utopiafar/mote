import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {writeChanges} from '../src/pg-evidence.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {Operations} from '../src/operations.js';
import {MemoryLifecycle} from '../src/memory-lifecycle.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {InsightRuns} from '../src/insight-runs.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {WorkingMemory} from '../src/working-memory.js';
import {Conversations} from '../src/conversations.js';
import {registerMemoryExtensions} from '../src/lifecycle-extensions.js';
import {ExecutionFailure} from '../src/execution-engine.js';
import {ProviderFailure} from '@mote/shared';
import Fastify from 'fastify';
import {registerMemoryRuntimeRoutes} from '../src/features/memory/runtime.js';
async function fixture(t:TestContext,clock=Date.now){const directory=mkdtempSync(join(tmpdir(),'mote-lifecycle-execution-')),store=await openTestStore(directory),engine=new ExecutionEngine(store,clock);const closers:(()=>Promise<unknown>)[]=[];t.after(async()=>{for(const close of closers.reverse())await close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});return {store,engine,closers};}
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};}
async function event(store:Store){await store.db.transaction(tx=>writeChanges(tx,[randomUUID()],'upsert'));}
async function configure(lifecycle:MemoryLifecycle){const settings=lifecycle.settings();await lifecycle.configure({...settings,extraction:{...settings.extraction,minChanges:1},insights:{...settings.insights,minChanges:1}});}
async function legacyPendingWindow(store:Store,engine:ExecutionEngine,kind:'extraction'|'insights',id:string){
 const state=JSON.parse(String((await store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE kind='mem_lifecycle_state' AND id='mls:'||$1", [kind]))!.json));
 delete state.manualRetryRequired;delete state.error;delete state.retryAt;state.failures=0;
 await store.db.run("UPDATE memory_control_state SET metadata_json=$1 WHERE kind='mem_lifecycle_state' AND id='mls:'||$2", [JSON.stringify(state),kind]);
 await engine.retry('lifecycle:'+id);
}

test('a cancelled lifecycle window rejects late commits and does not silently rerun',async t=>{
 const {store,engine,closers}=await fixture(t),lifecycle=new MemoryLifecycle(store,()=>true,Date.now,engine),entered=deferred(),release=deferred();closers.push(()=>lifecycle.close());let calls=0;
 await lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(_window,checkpoint,execution){calls++;assert.ok(execution);await checkpoint('before-provider');entered.resolve();await release.promise;await execution.commit(async ()=>await store.db.run("INSERT INTO runtime_state(key,value) VALUES('late-lifecycle-result','1')"));}});await configure(lifecycle);await event(store);
 const running=lifecycle.tick();await entered.promise;const active=(await lifecycle.view()).extensions[0].active!;assert.equal((await engine.get('lifecycle:'+active.id))?.operationId,active.operationId);await engine.cancel('lifecycle:'+active.id);release.resolve();await running;await lifecycle.tick();
 assert.equal(calls,1);assert.equal((await lifecycle.view()).extensions[0].status,'cancelled');assert.equal((await lifecycle.view()).extensions[0].cursor,0);assert.equal(await store.db.get("SELECT 1 FROM runtime_state WHERE key='late-lifecycle-result'"),undefined);
});

test('another lifecycle instance on the shared engine cannot replace a live checkpoint or execute the same window',async t=>{
 const {store,engine,closers}=await fixture(t),first=new MemoryLifecycle(store,()=>true,Date.now,engine),second=new MemoryLifecycle(store,()=>true,Date.now,engine),entered=deferred(),release=deferred();closers.push(()=>first.close(),()=>second.close());let secondCalls=0;
 await first.register({id:'extraction',version:'fixture',stream:'evidence',async run(_window,checkpoint){await checkpoint('live-child');entered.resolve();await release.promise;}});await second.register({id:'extraction',version:'fixture',stream:'evidence',async run(){secondCalls++;}});await configure(first);await event(store);
 const running=first.tick();await entered.promise;const concurrent=second.tick();await new Promise<void>(r=>setImmediate(r));assert.equal(secondCalls,0);assert.equal((await second.view()).extensions[0].active?.checkpoint,'live-child');release.resolve();await Promise.all([running,concurrent]);await second.tick();assert.equal(secondCalls,0);assert.equal((await second.view()).extensions[0].cursor,1);
});

test('shutdown preserves the replayable checkpoint and restart resumes it once',async t=>{
 const {store,engine,closers}=await fixture(t),first=new MemoryLifecycle(store,()=>true,Date.now,engine),entered=deferred();let calls=0;
 await first.register({id:'extraction',version:'fixture',stream:'evidence',async run(_window,checkpoint,execution){calls++;await checkpoint('resume-child');entered.resolve();await new Promise<void>((_resolve,reject)=>execution!.signal.addEventListener('abort',()=>reject(Error('shutdown')),{once:true}));}});await configure(first);await event(store);const running=first.tick();await entered.promise;await first.close();await running;
 const active=(await first.view()).extensions[0].active!;assert.equal((await engine.get('lifecycle:'+active.id))?.state,'waiting');const next=new MemoryLifecycle(store,()=>true,Date.now,engine);closers.push(()=>next.close());await next.register({id:'extraction',version:'fixture',stream:'evidence',async run(window){calls++;assert.equal(window.checkpoint,'resume-child');}});await next.tick();await next.tick();assert.equal(calls,2);assert.equal((await next.view()).extensions[0].cursor,1);
});

test('automatic insights use versioned snapshots and real parent-child execution receipts',async t=>{
 let now=0;const {store,engine,closers}=await fixture(t),sources=new SourceStore(store),files=new FileStore(store,sources),memories=new MemoryStore(store),pipeline=fixtureMemoryPipeline({store,memories,executor:engine,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>{throw Error('Extraction disabled');}}}),insights=new InsightRuns(store,{executor:engine}),lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);closers.push(()=>pipeline.close(),()=>insights.close(),()=>lifecycle.close());
 await sources.register({id:'fixture',name:'Generated only',kind:'custom',deviceId:'generated',platform:'import'});let calls=0;
 await registerMemoryExtensions({store,files,memories,pipeline,insights,lifecycle,working:new WorkingMemory(store,new Conversations(store)),model:()=> 'generated',query:async(input,module)=>{calls++;assert.equal(module,'insights');assert.ok(input.insightSnapshot);assert.equal(input.traceContext?.operationId,'insight:'+input.insightSnapshot.id);assert.ok(await store.db.get('SELECT 1 FROM jobs WHERE operation_id=$1 AND state=\'running\'', [input.traceContext!.operationId!]));return {runId:randomUUID(),answer:JSON.stringify({title:'Generated fixed report '+calls,markdown:'Generated fixed report '+calls,html:'<p>Generated fixed report</p>'}),citations:[],trace:[]};}});
 const settings=lifecycle.settings();await lifecycle.configure({...settings,consolidation:{...settings.consolidation,enabled:false},working:{...settings.working,enabled:false},insights:{...settings.insights,minChanges:1,intervalHours:1}});
 const add=async(n:number)=>{const record=await sources.upsert('fixture',{externalId:String(n),revision:'1',observedAt:'2025-02-01T00:00:30.000Z',kind:'message',layer:'original',text:'Generated late original '+n});const id=String(n).repeat(64);await store.archive.save(id,id,id,{kind:'semantic',text:'Generated semantics '+n,metadata:{complete:true}},[{id:record.id,fingerprint:(await store.archive.fingerprint(record.id))!}],'fixture','1','fixture');};
 await add(1);await lifecycle.tick();assert.equal(calls,0,'increments alone cannot bypass the Insight interval');now+=3600000;await lifecycle.tick();assert.equal(calls,1);const first=(await insights.list())[0];assert.equal(first.status,'completed');const saved=JSON.stringify(await insights.detail(first.id));const parentOp=((await store.db.all('SELECT ancestors_json::text FROM jobs WHERE operation_id=$1', [first.operationId!])).flatMap(r=>JSON.parse(String(r.ancestors_json)).map((a:any)=>String(a.op)))).find((op:string)=>op.startsWith('workflow:lifecycle:'));assert.ok(parentOp);assert.equal((await new Operations(store).detail(parentOp)).operation.state,'succeeded');
 await add(2);now+=3600000;await lifecycle.tick();assert.equal(calls,2);const next=(await insights.list()).find(run=>run.id!==first.id)!;assert.equal(next.snapshot!.seriesId,first.snapshot!.seriesId);assert.equal(next.snapshot!.version,2);assert.equal(next.snapshot!.previousRunId,first.id);assert.equal(JSON.stringify(await insights.detail(first.id)),saved);assert.equal((await store.db.get('SELECT count(*) n FROM insights'))!.n,2);
});

test('a parent cancellation from another host fences the automatic insight commit',async t=>{
 let now=0;const {store,engine,closers}=await fixture(t),other=new ExecutionEngine(store),sources=new SourceStore(store),files=new FileStore(store,sources),memories=new MemoryStore(store),pipeline=fixtureMemoryPipeline({store,memories,executor:engine,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>{throw Error('Extraction disabled');}}}),insights=new InsightRuns(store,{executor:engine}),lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);closers.push(()=>other.close(),()=>pipeline.close(),()=>insights.close(),()=>lifecycle.close());
 await sources.register({id:'fixture',name:'Generated only',kind:'custom',deviceId:'generated',platform:'import'});
 await registerMemoryExtensions({store,files,memories,pipeline,insights,lifecycle,working:new WorkingMemory(store,new Conversations(store)),model:()=> 'generated',query:async input=>{await other.cancel('lifecycle:'+input.traceContext!.jobId);assert.equal(input.signal!.aborted,false,'Other host has only revoked the durable fence');return {runId:randomUUID(),answer:JSON.stringify({title:'Late generated report',markdown:'Late generated report must not publish',html:'<p>Late generated report must not publish</p>'}),citations:[],trace:[]};}});
 const settings=lifecycle.settings();await lifecycle.configure({...settings,consolidation:{...settings.consolidation,enabled:false},working:{...settings.working,enabled:false},insights:{...settings.insights,minChanges:1,intervalHours:1}});
 const record=await sources.upsert('fixture',{externalId:'one',revision:'1',observedAt:'2025-02-01T00:00:30.000Z',kind:'message',layer:'original',text:'Generated only'}),id='f'.repeat(64);await store.archive.save(id,id,id,{kind:'semantic',text:'Generated semantics',metadata:{complete:true}},[{id:record.id,fingerprint:(await store.archive.fingerprint(record.id))!}],'fixture','1','fixture');now+=3600000;await lifecycle.tick();assert.equal((await store.db.get('SELECT count(*) n FROM insights'))!.n,0);assert.equal((await insights.list())[0].status,'failed');assert.equal((await lifecycle.view()).extensions.find(e=>e.id==='insights')!.status,'cancelled');
});

test('a failed insight checkpoint cannot create another model run when a legacy window resumes',async t=>{
 const {store,engine,closers}=await fixture(t),sources=new SourceStore(store),files=new FileStore(store,sources),memories=new MemoryStore(store),pipeline=fixtureMemoryPipeline({store,memories,executor:engine,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>{throw Error('Extraction disabled');}}}),insights=new InsightRuns(store,{executor:engine});closers.push(()=>pipeline.close(),()=>insights.close());
 await sources.register({id:'generated-insight',name:'Generated insight',kind:'custom',deviceId:'fixture',platform:'import'});
 const record=await sources.upsert('generated-insight',{externalId:'one',revision:'1',observedAt:'2026-09-27T00:00:00Z',kind:'message',layer:'original',text:'Generated insight input.'}),artifactId='c'.repeat(64);
 await store.archive.save(artifactId,artifactId,artifactId,{kind:'semantic',text:'Generated interpretation',metadata:{complete:true}},[{id:record.id,fingerprint:(await store.archive.fingerprint(record.id))!}],'fixture','1','fixture');
 let now=0,calls=0;
 const register=async (lifecycle:MemoryLifecycle)=>{
  lifecycle.automaticAdmission=id=>id!=='extraction';
  await registerMemoryExtensions({store,files,memories,pipeline,insights,lifecycle,working:new WorkingMemory(store,new Conversations(store)),model:()=> 'generated',query:async()=>{calls++;throw new ProviderFailure({category:'permanent',code:'generated_insight_failure'});}});
  const settings=lifecycle.settings();for(const id of ['consolidation','working'] as const)settings[id].enabled=false;settings.insights.minChanges=1;settings.insights.intervalHours=1;await lifecycle.configure(settings);
 };
 let lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);await register(lifecycle);now=3600000;await lifecycle.tick();
 const failed=(await lifecycle.view()).extensions.find(e=>e.id==='insights')!;assert.equal(calls,1);assert.equal((await insights.list())[0].status,'failed');assert.ok(failed.active?.checkpoint?.startsWith('insight:'));
 await lifecycle.close();await legacyPendingWindow(store,engine,'insights',failed.active!.id);
 lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);await register(lifecycle);await lifecycle.tick();
 assert.equal(calls,1);assert.equal((await insights.list()).length,1);assert.equal((await lifecycle.view()).extensions.find(e=>e.id==='insights')!.manualRetryRequired,true);
 await lifecycle.close();lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);closers.push(()=>lifecycle.close());await register(lifecycle);
 for(let index=0;index<3;index++){now+=86400000;await lifecycle.tick();}
 assert.equal(calls,1);assert.equal((await insights.list()).length,1);assert.equal((await lifecycle.view()).extensions.find(e=>e.id==='insights')!.active?.checkpoint,failed.active!.checkpoint);
});

test('automatic insight recovery replaces only its typed transient checkpoint within the finite window budget',async t=>{
 for(const recover of [true,false])await t.test(recover?'recovers after restart and admits the next window':'stops at the declared failure bound',async sub=>{
  const {store,engine,closers}=await fixture(sub),sources=new SourceStore(store),files=new FileStore(store,sources),memories=new MemoryStore(store),pipeline=fixtureMemoryPipeline({store,memories,executor:engine,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>{throw Error('Extraction disabled');}}}),insights=new InsightRuns(store,{executor:engine});closers.push(()=>pipeline.close(),()=>insights.close());
  await sources.register({id:'generated-insight-recovery',name:'Generated insight recovery',kind:'custom',deviceId:'fixture',platform:'import'});
  let now=0,calls=0;
  const add=async(n:number)=>{const record=await sources.upsert('generated-insight-recovery',{externalId:String(n),revision:'1',observedAt:'2026-09-27T00:00:00Z',kind:'message',layer:'original',text:'Generated insight recovery input.'}),id=String(n).repeat(64);await store.archive.save(id,id,id,{kind:'semantic',text:'Generated interpretation',metadata:{complete:true}},[{id:record.id,fingerprint:(await store.archive.fingerprint(record.id))!}],'fixture','1','fixture');};
  const register=async (lifecycle:MemoryLifecycle)=>{
   lifecycle.automaticAdmission=id=>id!=='extraction';
   await registerMemoryExtensions({store,files,memories,pipeline,insights,lifecycle,working:new WorkingMemory(store,new Conversations(store)),model:()=> 'generated',query:async()=>{calls++;if(!recover||calls===1)throw new ProviderFailure({category:'transient',code:'provider_unavailable',executionStarted:false});return {runId:randomUUID(),answer:JSON.stringify({title:'Generated recovered report',markdown:'Generated recovered report',html:'<p>Generated recovered report</p>'}),citations:[],trace:[]};}});
   const settings=lifecycle.settings();for(const id of ['consolidation','working'] as const)settings[id].enabled=false;settings.insights.minChanges=1;settings.insights.intervalHours=1;await lifecycle.configure(settings);
  };
  let lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);await register(lifecycle);await add(1);now=3600000;await lifecycle.tick();
  const first=(await lifecycle.view()).extensions.find(e=>e.id==='insights')!,checkpoint=first.active!.checkpoint!,failureReceipt=await engine.failure(checkpoint);assert.equal(calls,1);assert.equal(first.status,'retry_wait');assert.equal(first.failures,1);assert.equal((await insights.list())[0].status,'failed');assert.ok(failureReceipt);
  await lifecycle.close();lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);closers.push(()=>lifecycle.close());await register(lifecycle);await lifecycle.tick();assert.equal(calls,1,'restart cannot bypass the saved backoff');
  now=first.retryAt!;
  if(recover){
   const entered=deferred(),release=deferred(),unregister=engine.register({kind:'generated-insight-slot',pool:'lifecycle.insights',concurrency:()=>1,timeoutMs:30000,maxAttempts:1,validate:()=>true,execute:async()=>{entered.resolve();await release.promise;},commit:()=>{}});closers.push(unregister);
   await engine.enqueue('generated-slot-holder','generated-insight-slot',{});const occupying=engine.tick();await entered.promise;await lifecycle.tick();assert.equal(calls,1,'recovery yields while another window owns the execution slot');assert.equal((await engine.get('lifecycle:'+first.active!.id))!.state,'waiting');
   await lifecycle.close();release.resolve();await occupying;lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);closers.push(()=>lifecycle.close());await register(lifecycle);now=(await lifecycle.view()).extensions.find(e=>e.id==='insights')!.retryAt!;
  }
  await lifecycle.tick();
  if(recover){
   assert.equal(calls,2);assert.equal((await lifecycle.view()).extensions.find(e=>e.id==='insights')!.active,undefined);assert.equal((await insights.list()).length,2);assert.equal((await insights.get(checkpoint.slice(8))).status,'failed','the failed observation remains terminal');assert.deepEqual(await engine.failure(checkpoint),failureReceipt,'replacement does not rewrite the failed receipt');
   const children=await store.db.all("SELECT DISTINCT j.operation_id FROM jobs j, jsonb_array_elements(j.ancestors_json) a WHERE (a.value#>>'{op}')=$1", ['workflow:lifecycle:'+first.active!.id]);assert.equal(children.length,2,'both observations belong to the same authorized window');
   assert.equal((await store.db.get('SELECT count(*) n FROM insights'))!.n,1);await add(2);now+=3600000;await lifecycle.tick();assert.equal(calls,3,'a recovered window no longer blocks later insights');assert.equal((await store.db.get('SELECT count(*) n FROM insights'))!.n,2);
  }else{
   now=(await lifecycle.view()).extensions.find(e=>e.id==='insights')!.retryAt!;await lifecycle.tick();
   const stopped=(await lifecycle.view()).extensions.find(e=>e.id==='insights')!;assert.equal(calls,3);assert.equal(stopped.status,'failed');assert.equal(stopped.failures,3);assert.equal(stopped.manualRetryRequired,true);assert.equal(stopped.retryAt,undefined);assert.equal(stopped.active!.id,first.active!.id);assert.equal((await insights.list()).length,3);
   now+=86400000;await lifecycle.tick();assert.equal(calls,3,'a parent tick cannot reset the finite recovery budget');
  }
 });
});

test('automatic insight recovery does not reopen unknown, cancelled or unscheduled historical failures',async t=>{
 for(const kind of ['unknown','cancelled','legacy-transient'] as const)await t.test(kind,async sub=>{
  const {store,engine,closers}=await fixture(sub),sources=new SourceStore(store),files=new FileStore(store,sources),memories=new MemoryStore(store),pipeline=fixtureMemoryPipeline({store,memories,executor:engine,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>{throw Error('Extraction disabled');}}}),insights=new InsightRuns(store,{executor:engine});closers.push(()=>pipeline.close(),()=>insights.close());
  await sources.register({id:'generated-insight-stop',name:'Generated insight stop',kind:'custom',deviceId:'fixture',platform:'import'});
  const record=await sources.upsert('generated-insight-stop',{externalId:'one',revision:'1',observedAt:'2026-09-27T00:00:00Z',kind:'message',layer:'original',text:'Generated insight stop input.'}),artifactId='b'.repeat(64);await store.archive.save(artifactId,artifactId,artifactId,{kind:'semantic',text:'Generated interpretation',metadata:{complete:true}},[{id:record.id,fingerprint:(await store.archive.fingerprint(record.id))!}],'fixture','1','fixture');
  let now=0,calls=0;
  const register=async (lifecycle:MemoryLifecycle)=>{lifecycle.automaticAdmission=id=>id!=='extraction';await registerMemoryExtensions({store,files,memories,pipeline,insights,lifecycle,working:new WorkingMemory(store,new Conversations(store)),model:()=> 'generated',query:async()=>{calls++;if(kind==='unknown')throw Error('Generated unknown response outcome');throw new ProviderFailure({category:'transient',code:'provider_unavailable',executionStarted:false});}});const settings=lifecycle.settings();for(const id of ['consolidation','working'] as const)settings[id].enabled=false;settings.insights.minChanges=1;settings.insights.intervalHours=1;await lifecycle.configure(settings);};
  let lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);await register(lifecycle);now=3600000;await lifecycle.tick();const first=(await lifecycle.view()).extensions.find(e=>e.id==='insights')!;if(kind==='cancelled')await lifecycle.cancel('insights',first.active!.id);
  await lifecycle.close();if(kind==='legacy-transient')await legacyPendingWindow(store,engine,'insights',first.active!.id);lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);closers.push(()=>lifecycle.close());await register(lifecycle);for(let index=0;index<3;index++){now+=86400000;await lifecycle.tick();}
  const stopped=(await lifecycle.view()).extensions.find(e=>e.id==='insights')!;assert.equal(calls,1);assert.equal((await insights.list()).length,1);assert.equal(stopped.active!.checkpoint,first.active!.checkpoint);assert.equal(stopped.status,kind==='cancelled'?'cancelled':'failed');assert.equal((await store.db.get('SELECT count(*) n FROM insights'))!.n,0);
 });
});

test('manual lifecycle work has bounded attempts, explicit retry and cancellation without advancing automatic history',async t=>{
 let now=0,calls=0,fail=true;const {store,engine,closers}=await fixture(t,()=>now);const lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);closers.push(()=>lifecycle.close());
 await lifecycle.register({id:'consolidation',version:'fixture',maxAttempts:3,stream:'memory',async run(window,checkpoint){calls++;assert.equal(window.manual,true);if(fail)throw new ProviderFailure({category:'transient',code:'provider_unavailable'});await checkpoint('done');}});
 const s=lifecycle.settings();await lifecycle.configure({...s,consolidation:{...s.consolidation,enabled:false}});
 const id=await lifecycle.request('consolidation',[randomUUID()],'initial');
 for(let i=0;i<3;i++){await lifecycle.tick();now+=3600000;}
 assert.equal(calls,3);assert.equal((await lifecycle.view()).extensions[0].status,'failed');assert.equal((await lifecycle.view()).extensions[0].retryAt,undefined);await lifecycle.tick();assert.equal(calls,3);
 await lifecycle.cancel('consolidation',id);await lifecycle.tick();assert.equal(calls,3);assert.equal((await lifecycle.view()).extensions[0].status,'cancelled');
 fail=false;await lifecycle.retry('consolidation',id);await lifecycle.tick();assert.equal(calls,4);assert.equal((await lifecycle.view()).extensions[0].active,undefined);assert.equal((await lifecycle.view()).extensions[0].cursor,0);
});

test('every lifecycle type keeps confirmed waiting outside its actual-failure budget',async t=>{
 for(const kind of ['working','insights'] as const)await t.test(kind,async sub=>{
  const {store,closers}=await fixture(sub);let now=0,calls=0;
  const lifecycle=new MemoryLifecycle(store,()=>true,()=>now);closers.push(()=>lifecycle.close());
  await lifecycle.register({id:kind,version:'generated',stream:'evidence',maxAttempts:1,async run(){if(++calls<=5)throw new ExecutionFailure('waiting','resource_pending',1234);}});
  await lifecycle.request(kind,[randomUUID()],'generated');
  for(let index=0;index<5;index++){await lifecycle.tick();const status=(await lifecycle.view()).extensions[0];assert.equal(status.failures,0);assert.equal(status.manualRetryRequired,false);assert.equal(status.retryAt,now+1234);now+=1234;}
  await lifecycle.tick();assert.equal(calls,6);assert.equal((await lifecycle.view()).extensions[0].active,undefined);
 });
});

test('an unclassified lifecycle exception stops once even without an extension attempt override',async t=>{
 const {store,engine,closers}=await fixture(t);let now=0,calls=0;
 const lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);closers.push(()=>lifecycle.close());
 await lifecycle.register({id:'working',version:'generated',stream:'evidence',async run(){calls++;throw Error('Generated unexplained failure');}});
 await lifecycle.request('working',[randomUUID()],'generated');await lifecycle.tick();
 for(let index=0;index<5;index++){now+=86400000;await lifecycle.tick();}
 const status=(await lifecycle.view()).extensions[0];assert.equal(calls,1);assert.equal(status.failures,1);assert.equal(status.status,'failed');assert.equal(status.manualRetryRequired,true);assert.equal(status.retryAt,undefined);
});

test('a permanent artifact extraction failure stops once across restart and resumes only on explicit retry',async t=>{
 const {store,engine,closers}=await fixture(t),sources=new SourceStore(store),files=new FileStore(store,sources),{memories,admission}=memorySource(sources),working=new WorkingMemory(store,new Conversations(store));
 await sources.register({id:'generated-lifecycle',name:'Generated lifecycle source',kind:'custom',deviceId:'fixture',platform:'import'});
 const content='Generated artifact extraction input.',record=await publishMemorySource(sources,'generated-lifecycle',{externalId:'one',revision:'1',observedAt:'2026-09-27T00:00:00Z',kind:'message',layer:'original',text:content});
 const artifactId='e'.repeat(64);await store.archive.save(artifactId,artifactId,artifactId,{kind:'semantic',text:'Generated interpretation',metadata:{complete:true,evidenceRanges:[{id:record.id,offset:0,length:content.length}]}},[{id:record.originalId,fingerprint:(await store.archive.fingerprint(record.originalId))!}],'fixture','1','fixture');
 let now=Date.now(),calls=0,fail=true;
 const pipeline=fixtureMemoryPipeline({store,memories,admission,executor:engine,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>{calls++;if(fail)throw new ProviderFailure({category:'permanent',code:'generated_provider_failure'});return {runId:randomUUID(),answer:'{"memories":[]}',citations:[],trace:[]};}}});closers.push(()=>pipeline.close());
 const register=async (lifecycle:MemoryLifecycle)=>{
   await registerMemoryExtensions({store,files,memories,pipeline,working,lifecycle,model:()=> 'generated',query:async()=>{throw Error('Unexpected integration query');},semanticArtifacts:async ids=>ids});
   const settings=lifecycle.settings();for(const id of ['consolidation','insights','working'] as const)settings[id].enabled=false;settings.extraction.minChanges=1;await lifecycle.configure(settings);
 };
 let lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);await register(lifecycle);await lifecycle.tick();
 const first=(await lifecycle.view()).extensions.find(e=>e.id==='extraction')!;assert.equal(calls,1);assert.equal(first.failures,1);assert.equal(first.maxAttempts,3);assert.equal(first.cursor,0);assert.ok(first.active?.checkpoint);
 await lifecycle.close();await legacyPendingWindow(store,engine,'extraction',first.active!.id);lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);closers.push(()=>lifecycle.close());await register(lifecycle);await lifecycle.tick();
 assert.equal((await lifecycle.view()).extensions.find(e=>e.id==='extraction')!.failures,1,'failure count survives a host restart');
 for(let attempt=2;attempt<=3;attempt++){now+=3600000;await lifecycle.tick();assert.equal(calls,1);assert.equal((await lifecycle.view()).extensions.find(e=>e.id==='extraction')!.failures,1);}
 const exhausted=(await lifecycle.view()).extensions.find(e=>e.id==='extraction')!;assert.equal(exhausted.status,'failed');assert.equal(exhausted.retryAt,undefined);assert.equal(exhausted.cursor,0);
 now+=86400000;await lifecycle.tick();await lifecycle.tick();assert.equal(calls,1,'automatic ticks cannot purchase another permanent failure');
 const app=Fastify();closers.push(()=>app.close());registerMemoryRuntimeRoutes(app,{store,files,memories,pipeline:()=>pipeline,lifecycle:()=>lifecycle,inputReader:{} as never,modelSettings:{} as never,modelAuthorizationHost:{} as never,availableModelConnections:()=>[],readable:()=>true,writable:()=>true});
 const status=await app.inject({method:'GET',url:'/api/memory-settings'});assert.equal(status.statusCode,200);assert.equal(status.json().extensions.find((item:{id:string})=>item.id==='extraction').status,'failed','the API must not mask the terminal lifecycle state with a child job status');
 const stale=await app.inject({method:'POST',url:'/api/memory-settings/extraction/'+randomUUID()+'/retry'});assert.equal(stale.statusCode,409);assert.equal(calls,1);
 fail=false;const resumed=await app.inject({method:'POST',url:'/api/memory-settings/extraction/'+exhausted.active!.id+'/retry'});assert.equal(resumed.statusCode,202,resumed.body);await lifecycle.tick();assert.equal(calls,2);assert.equal((await lifecycle.view()).extensions.find(e=>e.id==='extraction')!.active,undefined);
});

test('legacy extraction waits for semantic dependencies without spending failure attempts',async t=>{
 const {store,engine,closers}=await fixture(t),sources=new SourceStore(store),files=new FileStore(store,sources),{memories,admission}=memorySource(sources),working=new WorkingMemory(store,new Conversations(store));
 await sources.register({id:'generated-wait',name:'Generated wait source',kind:'custom',deviceId:'fixture',platform:'import'});
 const content='Generated waiting input.',record=await publishMemorySource(sources,'generated-wait',{externalId:'one',revision:'1',observedAt:'2026-09-27T00:00:00Z',kind:'message',layer:'original',text:content});
 const artifactId='d'.repeat(64);await store.archive.save(artifactId,artifactId,artifactId,{kind:'semantic',text:'Generated interpretation',metadata:{complete:true,evidenceRanges:[{id:record.id,offset:0,length:content.length}]}},[{id:record.originalId,fingerprint:(await store.archive.fingerprint(record.originalId))!}],'fixture','1','fixture');
 let now=Date.now(),checks=0,calls=0,modelReady=false;
 const pipeline=fixtureMemoryPipeline({store,memories,admission,executor:engine,models:{configured:()=>modelReady,model:()=> 'generated'},phases:{query:async()=>{calls++;return {runId:randomUUID(),answer:'{"memories":[]}',citations:[],trace:[]};}}});closers.push(()=>pipeline.close());
 const lifecycle=new MemoryLifecycle(store,()=>true,()=>now);closers.push(()=>lifecycle.close());
 await registerMemoryExtensions({store,files,memories,pipeline,working,lifecycle,model:()=> 'generated',query:async()=>{throw Error('Unexpected integration query');},semanticArtifacts:async ids=>{checks++;if(checks<3)throw new ExecutionFailure('waiting','semantic_processing_pending',60000);return ids;}});
 const settings=lifecycle.settings();for(const id of ['consolidation','insights','working'] as const)settings[id].enabled=false;settings.extraction.minChanges=1;await lifecycle.configure(settings);
 for(let i=0;i<2;i++){await lifecycle.tick();const state=(await lifecycle.view()).extensions.find(e=>e.id==='extraction')!;assert.equal(state.failures,0);assert.equal(state.error,'semantic_processing_pending');assert.equal(state.status,'retry_wait');assert.equal(calls,0);now+=60000;}
 await lifecycle.tick();assert.equal(checks,3);assert.equal(calls,0);assert.equal((await lifecycle.view()).extensions.find(e=>e.id==='extraction')!.failures,0,'model admission is also not a provider failure');
 modelReady=true;now+=60000;await lifecycle.tick();assert.equal(calls,1);assert.equal((await lifecycle.view()).extensions.find(e=>e.id==='extraction')!.failures,0);
});
