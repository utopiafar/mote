import {fixtureMemoryResult,fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {AgentTimeoutError} from '@mote/agent';
import {ProviderFailure} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {recordMemoryLifecycleEvent,recordConversationLifecycleEvent} from '../src/memory-lifecycle-events.js';
import {MemoryLifecycle} from '../src/memory-lifecycle.js';
import {MemoryIntegrationSettings} from '../src/memory-integration-settings.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {ConfigService} from '../src/config-service.js';
import {lifecycleSettingsSchema,defaultLifecycleSettings} from '../src/memory-configuration.js';
import {Conversations} from '../src/conversations.js';
import {WorkingMemory} from '../src/working-memory.js';
import {seedMemoryFixtures} from '../../../scripts/memory-fixtures.js';
const empty=()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:randomUUID()});
function fixture(t:TestContext){const directory=mkdtempSync(join(tmpdir(),'mote-lifecycle-fixture-')),store=new Store(directory);t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});return store;}
function event(store:Store,id=randomUUID()){store.db.prepare("INSERT INTO changes(id,operation,changed_at) VALUES(?,'upsert',?)").run(id,new Date().toISOString());return id;}
async function memoryService(store:Store){const service=new ConfigService({path:join(store.directory,'mote.yaml'),initialDocument:{version:1,revision:0,memory:structuredClone(defaultLifecycleSettings)}});service.register({id:'memory',schema:lifecycleSettingsSchema,defaultValue:defaultLifecycleSettings});await service.initialize();return service;}

test('automatic insights require both the configured interval and increments across restart; manual requests remain immediate',async t=>{
 const store=fixture(t);let now=0,calls=0,service=await memoryService(store),lifecycle=new MemoryLifecycle(store,()=>true,()=>now,undefined,undefined,service);
 const register=()=>lifecycle.register({id:'insights',version:'generated',stream:'evidence',async run(){calls++;}});register();
 const settings=lifecycle.settings();await lifecycle.save({revision:service.revision,settings:{...settings,insights:{...settings.insights,intervalHours:24,minChanges:2,maxWaitHours:1/60}}});
 event(store);event(store);now=3600000;await lifecycle.tick();assert.equal(calls,0);assert.equal(lifecycle.view().extensions[0].status,'waiting_for_interval');assert.equal(lifecycle.view().extensions[0].dueAt,24*3600000);
 await lifecycle.close();await service.close();service=await memoryService(store);lifecycle=new MemoryLifecycle(store,()=>true,()=>now,undefined,undefined,service);t.after(async()=>{await lifecycle.close();await service.close();});register();
 now=24*3600000-1;await lifecycle.tick();assert.equal(calls,0);now++;await lifecycle.tick();assert.equal(calls,1);
 event(store);now+=48*3600000;await lifecycle.tick();assert.equal(calls,1);assert.equal(lifecycle.view().extensions[0].status,'waiting_for_increment');
 event(store);await lifecycle.tick();assert.equal(calls,2);await lifecycle.tick();assert.equal(calls,2,'no empty repeat');
 await lifecycle.save({revision:service.revision,settings:{...lifecycle.settings(),insights:{...settings.insights,enabled:false}}});
 lifecycle.request('insights',[randomUUID()],'generated-manual');await lifecycle.tick();assert.equal(calls,3);
});

test('durable threshold-or-maximum-wait admission, immutable window, arrivals during work, no empty repeats and coalesced ticks',async t=>{
  const store=fixture(t);let now=0,calls=0,release!:()=>void,entered!:()=>void;const ready=new Promise<void>(r=>entered=r);
  const lifecycle=new MemoryLifecycle(store,()=>true,()=>now);t.after(()=>lifecycle.close());
  lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(w){calls++;assert.equal(w.ids.length,calls===1?25:1);if(calls===1){entered();await new Promise<void>(r=>release=r);}}});
  for(let i=0;i<24;i++)event(store);await lifecycle.tick();assert.equal(calls,0);event(store);
  now=6*3600000;const running=lifecycle.tick();await ready;const coalesced=lifecycle.tick();void coalesced;assert.equal(calls,1);event(store);release();await running;
  assert.equal(lifecycle.view().extensions[0].pendingChanges,1);assert.equal(lifecycle.view().extensions[0].cursor,25);now+=3600000;await lifecycle.tick();assert.equal(calls,2);await lifecycle.tick();assert.equal(calls,2);
  assert.throws(()=>lifecycle.configure({...lifecycle.settings(),summaryCharacters:12000,contextCharacters:4000}));
});

test('lifecycle view identifies manual consolidation without attributing an automatic window to it',async t=>{
  const store=fixture(t),lifecycle=new MemoryLifecycle(store,()=>true);t.after(()=>lifecycle.close());
  let release!:()=>void,entered!:()=>void;
  const ready=new Promise<void>(resolve=>entered=resolve);
  lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(){entered();await new Promise<void>(resolve=>release=resolve);}});
  lifecycle.register({id:'consolidation',version:'fixture',stream:'memory',async run(){}});
  const settings=lifecycle.settings();lifecycle.configure({...settings,extraction:{...settings.extraction,minChanges:1},consolidation:{...settings.consolidation,enabled:false}});
  event(store);const running=lifecycle.tick();await ready;await new Promise(resolve=>setImmediate(resolve));
  const manualId=lifecycle.request('consolidation',[randomUUID()],'generated-checkpoint');
  const views=lifecycle.view().extensions;
  assert.equal(views.find(item=>item.id==='extraction')?.active?.manual,false);
  assert.equal(views.find(item=>item.id==='consolidation')?.active?.manual,true);
  assert.equal(views.find(item=>item.id==='consolidation')?.active?.id,manualId);
  assert.equal(views.find(item=>item.id==='consolidation')?.status,'pending','manual work remains available while automatic consolidation is off');
  release();await running;
});

test('restart preserves failed window, snapshot settings and backoff; success alone advances cursor',async t=>{
  const store=fixture(t);let now=0;let lifecycle=new MemoryLifecycle(store,()=>true,()=>now);
  lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(_w,checkpoint){checkpoint('durable-child');throw new ProviderFailure({category:'transient',code:'provider_network'});}});
  for(let i=0;i<25;i++)event(store);now=6*3600000;await lifecycle.tick();assert.equal(lifecycle.view().extensions[0].cursor,0);await lifecycle.close();
  lifecycle=new MemoryLifecycle(store,()=>true,()=>now);t.after(()=>lifecycle.close());let seen=0;
  lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(w){seen++;assert.equal(w.checkpoint,'durable-child');assert.equal(w.settings.batchCharacters,12000);}});
  lifecycle.configure({...lifecycle.settings(),batchCharacters:500});await lifecycle.tick();assert.equal(seen,0);now+=121000;await lifecycle.tick();assert.equal(seen,1);assert.equal(lifecycle.view().extensions[0].cursor,25);
});

test('consolidation model timeout remains visible across restart without changing its window or retry delay',async t=>{
 for(const sharedEngine of [false,true])await t.test(sharedEngine?'shared executor':'direct extension',async t=>{
  const store=fixture(t);let now=Date.now(),calls=0;const engine=sharedEngine?new ExecutionEngine(store,()=>now):undefined;
  let lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);
  try{
   lifecycle.register({id:'consolidation',version:'fixture',stream:'memory',async run(_window,checkpoint){calls++;checkpoint('generated-consolidation');throw new AgentTimeoutError();}});
   lifecycle.configure({...lifecycle.settings(),consolidation:{...lifecycle.settings().consolidation,minChanges:1}});
   recordMemoryLifecycleEvent(store.db,randomUUID(),'episode');
   await lifecycle.tick();const failed=lifecycle.view().extensions[0];
   assert.equal(failed.error,'provider_timeout');assert.equal(failed.status,'retry_wait');assert.equal(failed.failures,1);assert.equal(failed.cursor,0);assert.equal(failed.retryAt,now+120000);assert.equal(failed.active?.checkpoint,'generated-consolidation');
   await lifecycle.close();lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);
   lifecycle.register({id:'consolidation',version:'fixture',stream:'memory',async run(window){calls++;assert.equal(window.id,failed.active!.id);assert.equal(window.checkpoint,'generated-consolidation');}});
   assert.equal(lifecycle.view().extensions[0].error,'provider_timeout');now=failed.retryAt!-1;await lifecycle.tick();assert.equal(calls,1);
   now++;await lifecycle.tick();await lifecycle.tick();const completed=lifecycle.view().extensions[0];
   assert.equal(calls,2);assert.equal(completed.cursor,failed.active!.through);assert.equal(completed.error,undefined);assert.equal(completed.retryAt,undefined);assert.equal(completed.failures,0);assert.equal(completed.active,undefined);
  }finally{await lifecycle.close();await engine?.close();}
 });
});

test('480 originals across six months replay all current segments; FTS finds old scoped Chinese/English; pagination and deletion stay correct',async t=>{
  const store=fixture(t),data=await seedMemoryFixtures(store),memories=new MemoryStore(store),seen=new Set<string>();
  assert.equal(data.currentIds.length,472);assert.equal(store.list({limit:1}).totalCount,472);
  assert.equal(store.search({query:'离线索引实验',after:'2026-03-01T00:00:00Z',before:'2026-04-01T00:00:00Z'})[0].id,data.anchors.late);
  assert.ok(store.search({query:'uncertain outcome',deviceId:'fixture-device-0',limit:200}).every(e=>e.deviceId==='fixture-device-0'));
  for(const query of ['林岚 清晨','清晨 开会','林岚 喜欢 清晨 开会'])assert.deepEqual(store.search({query}).map(r=>r.id),[data.anchors['other-person']],query+' finds embedded short Chinese words');
  const pipeline=fixtureMemoryPipeline({store,memories,models:{configured:()=>true,model:()=> 'fixture-only'},phases:{query:async input=>{for(const id of input.evidenceIds)seen.add(id);assert.ok(input.evidenceRanges.reduce((n,r)=>n+r.length,0)<=12000);return empty();}}});t.after(()=>pipeline.close());
  const job=await pipeline.run(pipeline.create({evidenceIds:data.currentIds}).id);assert.equal(job.status,'completed');assert.equal(seen.size,472);assert.equal(pipeline.create({evidenceIds:data.currentIds}).totalBatches,0);
  for(const id of data.currentIds.slice(0,160)){const record=store.evidence([id])[0];memories.extract(fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'索引候选 '+id,statement:`原文记录 [${id}]`,uncertainty:'合成验证',evidenceIds:[id],evidence:[{id,offset:0,quote:record.ocrText}]}]}),citations:[{id,capturedAt:record.capturedAt,appName:'Generated',excerpt:record.ocrText}],trace:[],runId:randomUUID()}),'fixture-only');}
  const all:string[]=[];let cursor:string|undefined;do{const page=memories.page({query:'索引候选',limit:17,cursor});all.push(...page.items.map(m=>m.id));cursor=page.nextCursor??undefined;}while(cursor);assert.equal(new Set(all).size,160);
  const oldest=memories.get(all.at(-1)!);assert.equal(memories.page({id:oldest.id,level:'detail'}).items[0].id,oldest.id);assert.match(memories.text(oldest.id),/Provenance/);
  store.delete(oldest.evidenceIds[0]);assert.equal(memories.page({id:oldest.id,includeStale:true}).items.length,0);assert.equal(store.db.prepare("SELECT item_id FROM items_fts WHERE kind='memory' AND item_id=?").get(oldest.id),undefined);
});

test('working summary preserves prefix, discloses recent turns and cannot survive source deletion or conversation deletion',async t=>{
  const store=fixture(t),conversations=new Conversations(store),working=new WorkingMemory(store,conversations),lifecycle=new MemoryLifecycle(store,()=>true),settings=lifecycle.settings();t.after(()=>lifecycle.close());
  let id:string|undefined;for(let i=0;i<20;i++){const result=conversations.append(id?conversations.get(id):undefined,{question:'合成问题 '+i},{answer:'合成回答 '+i,citations:[],trace:[],runId:randomUUID()});id=result.conversationId;}
  assert.equal(working.context(conversations.get(id!),settings).turns.length,20,'Retain available context while periodic compaction is pending');
  await working.compact(id!,settings,async input=>{assert.equal(input.skill,'working-memory');return {...empty(),answer:'早期决定：只处理合成资料；待办：验证分页。'};});
  const context=working.context(conversations.get(id!),settings);assert.equal(context.turns.length,8);assert.equal(context.workingMemory?.coveredTurns,12);assert.equal(context.omittedTurns,0);
  store.invalidateMemoryEvidence(randomUUID());assert.equal(working.get(conversations.get(id!))?.text,'早期决定：只处理合成资料；待办：验证分页。','An unrelated source revision preserves committed working context');
  store.invalidateConversationAnswers();assert.equal(working.get(conversations.get(id!)),undefined);
  await working.compact(id!,settings,async()=>{conversations.delete(id!);return {...empty(),answer:'禁止复活'};}).then(()=>assert.fail('Deleted conversation resurrected'),()=>{});
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM runtime_state WHERE key LIKE 'wm:%'").get()!.n,0);
});

test('lexical scope is applied before the former 500-candidate global limit',async t=>{
  const store=fixture(t);const {SourceStore}=await import('../src/sources.js');const sources=new SourceStore(store);sources.register({id:'scope-fixture',name:'Generated scope boundary',kind:'custom',deviceId:'generated',platform:'import'});
  for(let i=0;i<501;i++)await sources.upsert('scope-fixture',{externalId:String(i),revision:'1',observedAt:'2026-08-01T00:00:00Z',text:'shared lexical fixture',kind:'file',layer:'original'});
  const late=await sources.upsert('scope-fixture',{externalId:'late',revision:'1',observedAt:'2026-08-02T00:00:00Z',text:'shared lexical fixture',kind:'file',layer:'original',document:{recordedAt:'2026-03-01T00:00:00Z',timeBasis:'recorded',contentRole:'authored'}});
  assert.deepEqual(store.search({query:'shared',after:'2026-03-01T00:00:00Z',before:'2026-04-01T00:00:00Z'}).map(r=>r.id),[late.id]);
});

test('pressure compacts unsummarized dialogue immediately using separate task context',async t=>{
  const store=fixture(t),conversations=new Conversations(store),working=new WorkingMemory(store,conversations),lifecycle=new MemoryLifecycle(store,()=>true);t.after(()=>lifecycle.close());
  let id:string|undefined;
  for(let i=0;i<10;i++)id=conversations.append(id?conversations.get(id):undefined,{question:i===0?'Explicitly reject cloud upload':'Continue '+i},{...empty(),answer:'Generated lengthy reply. '.repeat(200)}).conversationId;
  let calls=0;const summarized:{question:unknown;answer:unknown}[]=[];
  const context=await working.prepare(conversations.get(id!),lifecycle.settings(),'Continue',async input=>{
    calls++;assert.ok(input.question.length<20000);summarized.push(...input.taskContext!.turns.map(turn=>({question:turn.question,answer:turn.answer})));return {...empty(),answer:'User explicitly rejected cloud upload (first turn); this remains a constraint.'};
  });
  assert.ok(calls>1);assert.ok(JSON.stringify(summarized).length>20000);assert.equal(context.omittedTurns,0);assert.match(context.workingMemory!.text,/rejected cloud/);assert.ok(context.turns.length>0);
  assert.deepEqual([...summarized.map(turn=>turn.question),...context.turns.map(turn=>turn.question)],Array.from({length:10},(_,i)=>i===0?'Explicitly reject cloud upload':'Continue '+i));
  assert.ok(summarized.every(turn=>turn.answer==='Generated lengthy reply. '.repeat(200)));
});

test('failed compaction cannot silently discard dialogue and oversized latest turn is summarized',async t=>{
  const store=fixture(t),conversations=new Conversations(store),working=new WorkingMemory(store,conversations),lifecycle=new MemoryLifecycle(store,()=>true);t.after(()=>lifecycle.close());
  const {conversationId}=conversations.append(undefined,{question:'x'.repeat(19000)},{...empty(),answer:'y'.repeat(19000)});
  await assert.rejects(working.prepare(conversations.get(conversationId),lifecycle.settings(),'continue',async()=>{throw Error('provider unavailable');}),/provider unavailable/);
  const context=await working.prepare(conversations.get(conversationId),lifecycle.settings(),'continue',async()=>({...empty(),answer:'Explicit generated constraint preserved'}));
  assert.equal(context.omittedTurns,0);assert.equal(context.workingMemory?.coveredTurns,1);
});

test('a single huge turn is summarized in bounded spans and partial failure never advances the cursor',async t=>{
 const store=fixture(t),conversations=new Conversations(store),working=new WorkingMemory(store,conversations),lifecycle=new MemoryLifecycle(store,()=>true);t.after(()=>lifecycle.close());
 const text='generated🌱'.repeat(10000),{conversationId}=conversations.append(undefined,{question:'Preserve all spans'},{...empty(),answer:text});
 let calls=0;
 await assert.rejects(working.prepare(conversations.get(conversationId),lifecycle.settings(),'continue',async()=>{if(++calls===3)throw Error('synthetic failure');return {...empty(),answer:'partial'};}));
 assert.equal(working.get(conversations.get(conversationId)),undefined);
 const pieces:string[]=[];
 await working.prepare(conversations.get(conversationId),lifecycle.settings(),'continue',async input=>{assert.ok(JSON.stringify(input.taskContext).length<80000);for(const span of input.taskContext!.turns)if(span.field==='answer')pieces.push(String(span.text));return {...empty(),answer:'complete generated summary'};});
 assert.equal(pieces.join(''),text);assert.equal(working.get(conversations.get(conversationId))?.coveredThroughSeq,0);
});

test('a slow insight does not block subsequent extraction windows or overlap itself',async t=>{
  const store=fixture(t);let now=0,extractions=0,insights=0,release!:()=>void;
  const lifecycle=new MemoryLifecycle(store,()=>true,()=>now);t.after(()=>lifecycle.close());
  lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(){extractions++;}});
  lifecycle.register({id:'insights',version:'fixture',stream:'evidence',async run(){insights++;await new Promise<void>(r=>release=r);}});
  const settings=lifecycle.settings();lifecycle.configure({...settings,extraction:{...settings.extraction,minChanges:1,maxItems:1},insights:{...settings.insights,minChanges:1}});
  event(store);event(store);now=24*3600000;
  const first=lifecycle.tick();await new Promise(r=>setImmediate(r));
  assert.equal(extractions,1);assert.equal(insights,1);
  const second=lifecycle.tick();await new Promise(r=>setImmediate(r));
  assert.equal(extractions,2);assert.equal(insights,1);assert.equal(lifecycle.view().extensions.find(e=>e.id==='insights')!.cursor,0);
  release();await Promise.all([first,second]);assert.ok(lifecycle.view().extensions.find(e=>e.id==='insights')!.cursor>0);
});

test('startup recovers explicit jobs while lifecycle windows retain their own recovery authority',async t=>{
  const {recoverableMemoryJobs}=await import('../src/lifecycle-extensions.js');
  const store=fixture(t),lifecycle=new MemoryLifecycle(store,()=>true);t.after(()=>lifecycle.close());
  lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(){}});
  store.db.exec('CREATE TABLE IF NOT EXISTS memory_jobs(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL)');
  for(const [id,status,importJobId] of [['manual','queued',null],['orphan','queued','lifecycle:old'],['active','queued','lifecycle:current'],['paused','paused','lifecycle:paused'],['cancelled','cancelled',null]])store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run(id,new Date().toISOString(),JSON.stringify({id,status,importJobId,activationRequired:false}));
  store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run('material',new Date().toISOString(),JSON.stringify({id:'material',status:'queued',originKey:'material:generated@revision',activationRequired:false}));
  store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run('material-package',new Date().toISOString(),JSON.stringify({id:'material-package',status:'queued',originKey:'memory-package:generated-pkg',activationRequired:false}));
  for(const activationRequired of [true,undefined])store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run('unstarted-'+String(activationRequired),new Date().toISOString(),JSON.stringify({id:'unstarted-'+String(activationRequired),status:'queued',activationRequired}));
  for(const inputPlanVersion of [undefined,1])store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run('waiting-'+String(inputPlanVersion),new Date().toISOString(),JSON.stringify({status:'waiting_for_input',inputPlanVersion,activationRequired:false}));
  for(const errorCode of ['memory_owner_input_required','memory_context_required','memory_owner_material_required','image_disclosure_disabled'])store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run('parked-'+errorCode,new Date().toISOString(),JSON.stringify({status:'waiting_for_input',inputPlanVersion:1,errorCode,activationRequired:false}));
  store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run('waiting-future',new Date().toISOString(),JSON.stringify({status:'waiting_for_input',inputPlanVersion:1,errorCode:'memory_input_pending',availableAt:Date.now()+60000,activationRequired:false}));
  store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run('waiting-due',new Date().toISOString(),JSON.stringify({status:'waiting_for_input',inputPlanVersion:1,errorCode:'memory_input_pending',availableAt:Date.now()-1000,activationRequired:false}));
  store.db.prepare('UPDATE memory_control_state SET metadata_json=? WHERE id=?').run(JSON.stringify({cursor:0,lastSuccess:0,failures:1,retryAt:Date.now()+60000,active:{id:'generated-window',contextTime:new Date().toISOString(),checkpoint:'active',ids:[]}}),'mls:extraction');
  assert.deepEqual(recoverableMemoryJobs(store,lifecycle),['manual','waiting-1','waiting-due']);
  const settings=lifecycle.settings();assert.throws(()=>lifecycle.configure({...settings,extraction:{...settings.extraction,enabled:false}}));
  assert.deepEqual(recoverableMemoryJobs(store,lifecycle),['manual','waiting-1','waiting-due']);
});

test('shutdown preserves the checkpoint without counting interrupted work as another failure',async t=>{
  const store=fixture(t);let now=0,reject!:(error:Error)=>void;
  const lifecycle=new MemoryLifecycle(store,()=>true,()=>now);
  lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(_window,checkpoint){checkpoint('resume-after-restart');await new Promise<void>((_resolve,r)=>reject=r);}});
  for(let i=0;i<25;i++)event(store);now=6*3600000;
  const running=lifecycle.tick();await new Promise(r=>setImmediate(r));const closing=lifecycle.close();reject(Error('shutdown'));
  await Promise.all([running,closing]);const state=lifecycle.view().extensions[0];assert.equal(state.failures,0);assert.equal(state.retryAt,undefined);assert.equal(state.cursor,0);assert.equal(state.active?.checkpoint,'resume-after-restart');
});

test('cross-turn summaries persist and consume only newly uncovered turns, with edits invalidating the prefix',async t=>{
 const store=fixture(t),conversations=new Conversations(store),working=new WorkingMemory(store,conversations),lifecycle=new MemoryLifecycle(store,()=>true),settings=lifecycle.settings();t.after(()=>lifecycle.close());
 let id:string|undefined;
 const append=(n:number)=>{id=conversations.append(id?conversations.get(id):undefined,{question:'Generated question '+n},{...empty(),answer:'Generated answer '+n}).conversationId;};
 for(let n=0;n<20;n++)append(n);
 let calls=0;
 const summarize=async(input:any)=>{calls++;if(calls===2){assert.equal(input.taskContext.previousSummary,'Generated persistent summary');assert.equal(input.taskContext.turns.length,1);assert.equal(input.taskContext.turns[0].question,'Generated question 12');}return {...empty(),answer:'Generated persistent summary'};};
 await working.compact(id!,settings,summarize);assert.equal(calls,1);
 const reopened=new WorkingMemory(store,new Conversations(store));assert.equal(reopened.get(conversations.get(id!))?.coveredThroughSeq,11);
 await reopened.compact(id!,settings,summarize);assert.equal(calls,1,'No repeated summarization of a covered prefix');
 append(20);await reopened.compact(id!,settings,summarize);assert.equal(calls,2);assert.equal(reopened.get(conversations.get(id!))?.coveredThroughSeq,12);
 store.db.prepare("UPDATE conversation_turns SET json=json_set(json,'$.question','Generated edited constraint') WHERE conversation_id=? AND idx=0").run(id!);
 assert.equal(reopened.get(conversations.get(id!)),undefined,'An edited source turn retires the persisted summary');
});

test('provider Retry-After survives lifecycle restart and exceeds the ordinary backoff when required',async t=>{
 const {ProviderFailure}=await import('@mote/shared');const store=fixture(t);let now=6*3600000,calls=0;let lifecycle=new MemoryLifecycle(store,()=>true,()=>now);
 lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(){calls++;throw new ProviderFailure({category:'transient',code:'rate_limited',retryAfterMs:86400000});}});
 for(let i=0;i<25;i++)event(store);await lifecycle.tick();assert.equal(calls,1);assert.equal(lifecycle.view().extensions[0].retryAt,now+86400000);assert.equal(lifecycle.view().extensions[0].error,'rate_limited');await lifecycle.close();
 lifecycle=new MemoryLifecycle(store,()=>true,()=>now);t.after(()=>lifecycle.close());lifecycle.register({id:'extraction',version:'fixture',stream:'evidence',async run(){calls++;}});
 now+=86399999;await lifecycle.tick();assert.equal(calls,1);now++;await lifecycle.tick();assert.equal(calls,2);assert.equal(lifecycle.view().extensions[0].pendingChanges,0);
});


test('shared lifecycle counts each failed invocation once and retains three-attempt exhaustion across restart',async t=>{
 const store=fixture(t);let now=Date.now(),calls=0,engine=new ExecutionEngine(store,()=>now),lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);
 const register=()=>lifecycle.register({id:'consolidation',version:'bounded-fixture',stream:'memory',async run(_window,checkpoint){calls++;checkpoint('retained-window');throw new ProviderFailure({category:'transient',code:'provider_network',retryAfterMs:1000});}});
 register();lifecycle.configure({...lifecycle.settings(),consolidation:{...lifecycle.settings().consolidation,minChanges:1}});recordMemoryLifecycleEvent(store.db,randomUUID(),'episode');
 try{
  for(let attempt=1;attempt<=3;attempt++){
   await lifecycle.tick();const state=lifecycle.view().extensions[0];assert.equal(calls,attempt);assert.equal(state.failures,attempt);assert.equal(state.cursor,0);assert.equal(state.active?.checkpoint,'retained-window');
   await lifecycle.tick();assert.equal(calls,attempt);assert.equal(lifecycle.view().extensions[0].failures,attempt,'observing one receipt cannot count it twice');
   if(attempt<3){
    const retryAt=state.retryAt!;assert.ok(retryAt>=now+120000);await lifecycle.close();await engine.close();engine=new ExecutionEngine(store,()=>now);lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);register();
    now=retryAt-1;await lifecycle.tick();assert.equal(calls,attempt);assert.equal(lifecycle.view().extensions[0].failures,attempt);now++;
   }
  }
  const exhausted=lifecycle.view().extensions[0];assert.equal(exhausted.manualRetryRequired,true);now+=86400000;await lifecycle.tick();assert.equal(calls,3);
  await lifecycle.close();await engine.close();engine=new ExecutionEngine(store,()=>now);lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);register();await lifecycle.tick();assert.equal(calls,3);assert.equal(lifecycle.view().extensions[0].failures,3);
 }finally{await lifecycle.close();await engine.close();}
});

test('a committed failure receipt survives a failed window accounting write and restart without duplicate counting or a fourth attempt',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-lifecycle-receipt-gap-'));
 let now=Date.now(),calls=0,store!:Store,engine!:ExecutionEngine,lifecycle!:MemoryLifecycle;
 const open=()=>{
  store=new Store(directory);engine=new ExecutionEngine(store,()=>now);lifecycle=new MemoryLifecycle(store,()=>true,()=>now,engine);
  lifecycle.register({id:'consolidation',version:'receipt-gap-fixture',stream:'memory',maxAttempts:3,async run(_window,checkpoint){calls++;checkpoint('retained-receipt-gap-input');throw new ProviderFailure({category:'transient',code:'provider_network',retryAfterMs:200000});}});
  lifecycle.configure({...lifecycle.settings(),consolidation:{...lifecycle.settings().consolidation,minChanges:1}});
 };
 const restart=async()=>{await lifecycle.close();await engine.close();store.close();open();};
 open();t.after(async()=>{await lifecycle.close();await engine.close();store.close();rmSync(directory,{recursive:true,force:true});});
 recordMemoryLifecycleEvent(store.db,randomUUID(),'episode');
 store.db.exec("CREATE TEMP TRIGGER generated_window_accounting_failure BEFORE INSERT ON memory_control_state WHEN new.id='mls:consolidation' AND json_extract(new.metadata_json,'$.countedFailure') IS NOT NULL BEGIN SELECT RAISE(ABORT,'Generated window accounting failure'); END");
 await assert.rejects(lifecycle.tick(),/Generated window accounting failure/);
 const before=lifecycle.view().extensions[0],stepId='lifecycle:'+before.active!.id,step=engine.get(stepId)!,receipt=engine.failure(stepId)!;
 assert.equal(calls,1);assert.equal(before.failures,0);assert.equal(before.retryAt,undefined);assert.equal(before.active!.checkpoint,'retained-receipt-gap-input');
 assert.equal(step.state,'waiting');assert.equal(step.attempts,1);assert.equal(receipt.attempt,1);assert.equal(receipt.category,'transient');assert.equal(receipt.code,'provider_network');
 const expectedRetryAt=now+200000;assert.equal(receipt.availableAt,expectedRetryAt);
 now+=10000;await restart();
 assert.deepEqual(engine.failure(stepId),receipt,'restart sees the exact committed executor receipt');
 await lifecycle.tick();const accounted=lifecycle.view().extensions[0];
 assert.equal(calls,1,'account the retained receipt before dispatching another invocation');assert.equal(accounted.failures,1);assert.equal(accounted.retryAt,expectedRetryAt,'recovery keeps the failure time, not the restart time');
 assert.equal(accounted.active!.id,before.active!.id);assert.equal(accounted.active!.checkpoint,before.active!.checkpoint);
 const counted=String(store.db.prepare("SELECT json_extract(metadata_json,'$.countedFailure') counted FROM memory_control_state WHERE id='mls:consolidation'").get()!.counted);assert.match(counted,/^[a-f0-9]{64}$/);
 await lifecycle.tick();await restart();await lifecycle.tick();
 assert.equal(calls,1);assert.equal(lifecycle.view().extensions[0].failures,1);assert.equal(lifecycle.view().extensions[0].retryAt,expectedRetryAt);
 assert.equal(store.db.prepare("SELECT json_extract(metadata_json,'$.countedFailure') counted FROM memory_control_state WHERE id='mls:consolidation'").get()!.counted,counted);
 now=expectedRetryAt-1;await lifecycle.tick();assert.equal(calls,1);
 for(let attempt=2;attempt<=3;attempt++){
  now=lifecycle.view().extensions[0].retryAt!;await lifecycle.tick();
  assert.equal(calls,attempt);assert.equal(lifecycle.view().extensions[0].failures,attempt);assert.equal(engine.get(stepId)!.attempts,attempt);
  await lifecycle.tick();assert.equal(calls,attempt);assert.equal(lifecycle.view().extensions[0].failures,attempt);
 }
 assert.equal(lifecycle.view().extensions[0].manualRetryRequired,true);assert.equal(engine.get(stepId)!.state,'failed');
 now+=86400000;await restart();await lifecycle.tick();await lifecycle.tick();
 assert.equal(calls,3);assert.equal(lifecycle.view().extensions[0].failures,3);assert.equal(engine.get(stepId)!.attempts,3);
});

test('an empty replacement journal recovers before row 1, while changes and valid watermarks stay independent',async t=>{
 const store=fixture(t),seen:string[]=[];
 let lifecycle=new MemoryLifecycle(store,()=>true);
 const register=()=>{
  lifecycle.register({id:'working',version:'generated',stream:'conversation',async run(window){seen.push(...window.ids);}});
  lifecycle.register({id:'extraction',version:'generated',stream:'artifact',async run(){}});
  lifecycle.register({id:'insights',version:'generated',stream:'evidence',async run(){}});
 };
 register();await lifecycle.close();
 store.db.prepare("UPDATE memory_control_state SET metadata_json=json_set(metadata_json,'$.cursor',1) WHERE kind='mem_lifecycle_state'").run();
 assert.equal(store.db.prepare('SELECT count(*) n FROM memory_events').get()!.n,0);
 lifecycle=new MemoryLifecycle(store,()=>true);register();
 assert.deepEqual(lifecycle.view().extensions.map(item=>item.cursor),[0,0,1]);
 const id=randomUUID();recordConversationLifecycleEvent(store.db,id);
 lifecycle.configure({...lifecycle.settings(),working:{...lifecycle.settings().working,minChanges:1}});
 await lifecycle.tick();assert.deepEqual(seen,[id]);await lifecycle.close();
 lifecycle=new MemoryLifecycle(store,()=>true);register();t.after(()=>lifecycle.close());
 assert.deepEqual(lifecycle.view().extensions.map(item=>item.cursor),[1,0,1]);
});

test('a saved cutoff of one on an empty replacement journal does not skip the first episode',t=>{
 const store=fixture(t),strategies=new MemoryStrategies();
 const original=new MemoryIntegrationSettings(store,strategies).selection();
 store.db.prepare("UPDATE runtime_state SET value=json_set(value,'$.afterSequence',1) WHERE key='memory-integration-selection'").run();
 const settings=new MemoryIntegrationSettings(store,strategies);
 const id=randomUUID();recordMemoryLifecycleEvent(store.db,id,'episode');
 assert.deepEqual(settings.selection(),original);
 assert.deepEqual(settings.eligible([id],settings.selection().afterSequence,1),[id]);
 const valid=settings.configure({recipe:null});
 assert.equal(valid.afterSequence,1);
 assert.equal(new MemoryIntegrationSettings(store,strategies).selection().afterSequence,1);
});

test('a retained window cannot acknowledge new rows in a replacement journal',async t=>{
 const store=fixture(t),visits:string[][]=[];
 let lifecycle=new MemoryLifecycle(store,()=>true);
 const register=()=>lifecycle.register({id:'working',version:'generated',stream:'conversation',async run(window){
  visits.push(window.ids);
  if(window.manual)assert.equal(window.checkpoint,'generated-checkpoint');
 }});
 register();
 const previous=randomUUID(),current=randomUUID();
 lifecycle.request('working',[previous],'generated-checkpoint');
 await lifecycle.close();
 store.db.prepare("UPDATE memory_control_state SET metadata_json=json_set(metadata_json,'$.cursor',50,'$.active.from',50,'$.active.through',50,'$.drainThrough',51,'$.resumeAfter',52) WHERE id='mls:working'").run();
 recordConversationLifecycleEvent(store.db,current);
 lifecycle=new MemoryLifecycle(store,()=>true);register();t.after(()=>lifecycle.close());
 lifecycle.configure({...lifecycle.settings(),working:{...lifecycle.settings().working,minChanges:1}});
 await lifecycle.tick();await lifecycle.tick();
 assert.deepEqual(visits,[[previous],[current]]);
 assert.equal(lifecycle.view().extensions[0].cursor,1);
});
