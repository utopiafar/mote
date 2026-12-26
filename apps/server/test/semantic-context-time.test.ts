import {writeChanges} from '../src/pg-evidence.js';
import {openTestStore,testDatabaseUrl} from './helpers/pg-test-harness.js';
import {authorizeFixtureModels,withFixtureOwnerModelWork,fixtureTopicResult} from './fixtures/model-authorization.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {ContextReader,QueryInput} from '@mote/agent';
import {ProviderFailure,type QueryResult} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {MemoryLifecycle,freezeSemanticContextTime,type LifecycleWindow} from '../src/memory-lifecycle.js';
import {requestMemoryIntegration} from '../src/memory-integration.js';
import {defaultMemoryIntegrationRecipe} from '../src/memory-integration-policy.js';
import {reviewMemory,memoryReviewReceipt} from '../src/memory-review.js';
import {ConfigService} from '../src/config-service.js';
import {lifecycleSettingsSchema,defaultLifecycleSettings} from '../src/memory-configuration.js';
import {hostRun} from './fixtures/host-run.js';
import {admitQueryRun,askQuery,waitQueryRun} from './helpers/query-run.js';

// Mechanical, independently generated text fixtures; all model calls are local stubs.
const early='2001-01-02T03:04:05+08:00',later='2001-02-02T03:04:05+08:00',expiry='2001-03-01T00:00:00Z';
const token='generated-semantic-clock-owner-token',headers={authorization:'Bearer '+token};
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-stub',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}});
type Node=Awaited<ReturnType<typeof buildApp>>;
const empty=(answer='Generated answer'):QueryResult=>({answer,citations:[],trace:[],runId:randomUUID()});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>resolve=done);return {promise,resolve};};
const ids=(page:{items:unknown[]})=>page.items.map(item=>(item as {id:string}).id).sort();
const catalogIds=(value:unknown)=>(value as {entries:{id:string}[]}).entries.map(item=>item.id).sort();
const realTime=(value:string|undefined,start:number)=>{assert.ok(value);assert.ok(Date.parse(value)>=start&&Date.parse(value)<=Date.now(),value);};
async function disabled(node:Node){const s=node.lifecycle.settings();await node.lifecycle.save({revision:node.configService.revision,settings:{...s,consolidation:{...s.consolidation,enabled:false},insights:{...s.insights,enabled:false},working:{...s.working,enabled:false}}});}
async function appFixture(t:TestContext,query:(input:QueryInput,reader:ContextReader)=>Promise<QueryResult>,clock?:()=>string){
  const directory=mkdtempSync(join(tmpdir(),'mote-semantic-clock-'));
  let node:Node|undefined;
  t.after(async()=>{try{await node?.app.close();}finally{rmSync(directory,{recursive:true,force:true});}});
  const created=await buildApp(config(directory),{backgroundWorker:false,databaseUrl:await testDatabaseUrl(directory),semanticContextTime:clock,createModelAgent:async(_settings,reader,host)=>({configured:true,close:async()=>{},query:async(input,lease)=>{
    lease?.onFinalizer?.('host');
    return host!.runModel!(async()=>{
      try{
        const topic=fixtureTopicResult(input);
        const result=topic??await query(input,reader);
        hostRun(input);
        return input.responseMode==='memory-extraction'&&!topic?fixtureMemoryWorkResult(input,result):result;
      }catch(error){hostRun(input,{terminal:'failed'});throw error;}
    },input.signal);
  }})});
  if(t.signal.aborted){await created.app.close();throw t.signal.reason;}
  node=created;
  await disabled(node);await node.app.ready();await authorizeFixtureModels(node);return {node,directory};
}
async function queueIntegration(node:Node,input:Parameters<typeof requestMemoryIntegration>[0]){
  const queued=await requestMemoryIntegration(input,{lifecycle:node.lifecycle,memories:node.memories,pipeline:node.memoryPipeline});
  // The HTTP owner route persists this same authority for its deferred lifecycle work.
  return node.modelAuthorizationHost.manual('owner-integration:'+queued.id,node.featureServices.availableModelConnections(),async()=>queued);
}
async function note(node:Node,text:string){
  const id=randomUUID();await node.store.ingest({id,deviceId:'generated',deviceName:'Generated device',platform:'import',source:'note',capturedAt:'2000-12-01T00:00:00Z',durationMs:0,ocrText:text});return (await node.store.evidence([id]))[0];
}
function draft(record:Awaited<ReturnType<Node['store']['evidence']>>[number],claims:Record<string,unknown>[]):QueryResult {
  return {answer:JSON.stringify({memories:claims.map(claim=>({domain:'personal',uncertainty:'Generated fixture only',admission:{layer:'memory',reason:'Generated time contract',scope:'Generated fixture',attribution:'user'},evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText}],...claim}))}),citations:[{id:record.id,capturedAt:record.capturedAt,appName:'Generated',excerpt:record.ocrText}],trace:[],runId:randomUUID()};
}
async function timedCard(node:Node){
  const record=await note(node,'Generated access expires at '+expiry);
  return await node.memories.publish((await node.memories.extract(await fixtureMemoryResult(node.memories,draft(record,[{title:'Generated access',statement:'Generated access ['+record.id+']',validUntil:expiry}])),'generated')).items[0].id);
}

test('five stub calls share frozen generation/review/Ask times and preserve real receipts',async t=>{
  const start=Date.now(),calls:QueryInput[]=[];let semantic=early,samples=0,oldId='',timedId='',newId='';
  let record:Awaited<ReturnType<typeof note>>,node!:Node;
  const f=await appFixture(t,async(input,reader)=>{
    calls.push(input);
    if(input.skill==='memory-integration'){
      const old=await node.memories.get(oldId);input.onEvidence?.(await reader.evidence({ids:[record.id]}));
      return draft(record,[{title:'Generated beta',statement:'Generated beta replaces alpha ['+record.id+']',relatedMemoryIds:[old.id],relations:[{kind:'supersedes',memoryId:old.id,fingerprint:old.fingerprint,version:old.version}]}]);
    }
    if(input.responseMode==='memory-extraction')return draft(record,[
      {title:'Generated alpha',statement:'Generated alpha ['+record.id+']'},
      {title:'Generated access',statement:'Generated access ['+record.id+']',validUntil:expiry},
    ]);
    assert.equal(input.contextTime,later);
    assert.deepEqual(input.openingMemories!.map(m=>m.id).sort(),[newId,timedId].sort());
    assert.deepEqual(ids(await reader.memories!({})),[newId,timedId].sort());
    assert.deepEqual(catalogIds(await reader.catalog!({path:'/context/memory'})),[newId,timedId].sort());
    assert.deepEqual(ids(await reader.memories!({asOf:'2001-04-01T00:00:00Z'})),[newId]);
    assert.deepEqual(ids(await reader.memories!({includeHistory:true})),[oldId,newId,timedId].sort());
    return empty();
  },()=>{samples++;return semantic;});node=f.node;
  record=await note(node,'Generated dial alpha. Generated access expires at '+expiry+'. Generated dial beta replaces alpha.');
  realTime(record.receivedAt,start);
  const request={evidenceIds:[record.id],recipes:[{id:'mote.personal-memory',version:'5'}],contextTime:early};
  const job=await withFixtureOwnerModelWork(node,async()=>node.memoryPipeline.run((await node.memoryPipeline.create(request)).id));
  assert.equal(job.status,'completed');assert.equal(job.totalBatches,1);assert.equal(calls.length,2);assert.equal(samples,0);
  const cards=await Promise.all(job.memoryIds.map(async id=>await node.memories.get(id)));oldId=(await cards.find(m=>m.title==='Generated alpha'))!.id;timedId=(await cards.find(m=>m.title==='Generated access'))!.id;
  for(const card of cards){assert.equal(card.reviewReceipt?.contextTime,early);realTime(card.reviewReceipt?.checkedAt,start);realTime(card.createdAt,start);}
  assert.equal((await node.memoryPipeline.create(request)).totalBatches,0,'same semantic checkpoint is reusable');
  const different=await node.memoryPipeline.create({...request,contextTime:later});assert.equal(different.totalBatches,1,'a different context time is a different checkpoint');await node.memoryPipeline.cancel(different.id);
  semantic=later;
  await queueIntegration(node,{recipe:defaultMemoryIntegrationRecipe,inputs:[{id:oldId,version:(await node.memories.get(oldId)).version,fingerprint:(await node.memories.get(oldId)).fingerprint}]});
  assert.equal(samples,1);
  const state=JSON.parse(String((await node.store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id='mls:consolidation'"))!.json));
  assert.equal(state.active.contextTime,later);assert.ok(state.active.startedAt>=start);
  semantic='2002-01-01T00:00:00Z';await node.lifecycle.tick();assert.equal(samples,1,'queued window cannot resample');
  const view=(await node.lifecycle.view()).extensions.find(e=>e.id==='consolidation')!;assert.equal(view.error,undefined);assert.equal(view.active,undefined);
  const integrated=(await Promise.all((await node.memories.list({includeHistory:true})).map(async m=>await node.memories.get(m.id)))).find(m=>m.tier==='consolidated')!;assert.ok(integrated);newId=integrated.id;
  assert.equal(integrated.reviewReceipt?.contextTime,later);assert.equal((await node.memories.get(oldId)).supersededAt,later);realTime((await node.memories.get(oldId)).updatedAt,start);
  assert.ok(ids(await node.memories.page({asOf:early})).includes(oldId));assert.ok(!ids(await node.memories.page({asOf:later})).includes(oldId));
  assert.ok(ids(await node.memories.page({asOf:later})).includes(timedId));assert.ok(!ids(await node.memories.page({})).includes(timedId));
  semantic=later;await askQuery(node.app,headers,{question:'Generated clock check'});
  assert.equal(samples,2);assert.deepEqual(calls.map(input=>input.contextTime),[early,early,later,later,later]);
  await node.app.close();
  const reopened=await openTestStore(f.directory),{db}=reopened;
  try{const usage=(await db.all('SELECT json::text AS json FROM model_usage')).map(row=>JSON.parse(String(row.json)));const topics=usage.filter(row=>row.attribution?.moduleId==='memories'&&row.attribution?.skillId===null);assert.equal(usage.length-topics.length,5,'generation, review, integration and Ask retain their five real receipts');assert.equal(topics.length,1,'the admitted Memory publication also records its independent topic classifier');assert.ok(usage.every(row=>row.status==='completed'));for(const row of usage)realTime(row.createdAt,start);}finally{await reopened.close();}
});

test('simultaneous Ask sessions isolate default Memory and catalog times',{timeout:15000},async t=>{
  const first=deferred(),second=deferred(),release=deferred();let sample=0,timedId='';const seen:string[]=[];
  t.after(()=>release.resolve());
  const {node}=await appFixture(t,async(input,reader)=>{
    const historical=input.question==='Generated historical';seen.push(input.contextTime!);
    (historical?first:second).resolve();await release.promise;
    const expected=historical?[timedId]:[];
    assert.deepEqual(input.openingMemories!.map(m=>m.id),expected);
    assert.deepEqual(ids(await reader.memories!({})),expected);
    assert.deepEqual(catalogIds(await reader.catalog!({path:'/context/memory'})),expected);
    assert.deepEqual(ids(await reader.memories!({asOf:early})),[timedId]);return empty();
  },()=>++sample===1?early:'2002-01-01T00:00:00Z');
  timedId=(await timedCard(node)).id;
  const a=await admitQueryRun(node.app,headers,{question:'Generated historical'});assert.equal(a.response.statusCode,202,a.response.body);await first.promise;
  const b=await admitQueryRun(node.app,headers,{question:'Generated later'});assert.equal(b.response.statusCode,202,b.response.body);await second.promise;
  release.resolve();const results=await Promise.all([waitQueryRun(node.app,headers,a.id),waitQueryRun(node.app,headers,b.id)]);for(const result of results)assert.equal(result.status,'completed',JSON.stringify(result));
  assert.deepEqual(seen,[early,'2002-01-01T00:00:00Z']);assert.equal(sample,2);
});

test('Ask samples before model queuing and every working summary inherits the same time',{timeout:15000},async t=>{
  const entered=deferred(),release=deferred(),thirdSample=deferred();let samples=0,semantic=early;const calls:QueryInput[]=[];
  t.after(()=>release.resolve());
  const {node}=await appFixture(t,async input=>{calls.push(input);if(input.skill==='working-memory')assert.deepEqual(input.contextEvidenceDependencies,{version:1,complete:true,ids:[]});if(input.question==='Generated blocker'){entered.resolve();await release.promise;}return empty(input.skill==='working-memory'?'Generated complete summary':'Generated answer');},()=>{samples++;if(samples===3)thirdSample.resolve();return semantic;});
  node.featureServices.llmGate.configure(4,1);
  const conversations=node.conversations;
  let conversationId:string|undefined;
  // These owner-generated prefixes read no original evidence. Their complete
  // empty lineage is explicit, as a real host receipt would record it.
  for(let i=0;i<5;i++)conversationId=(await conversations.append(conversationId?await conversations.get(conversationId):undefined,{question:'Generated prefix '+i},{...empty('X'.repeat(2000)),evidenceDependencies:{version:1,complete:true,ids:[]}})).conversationId;
  const settings=node.lifecycle.settings();await node.lifecycle.save({revision:node.configService.revision,settings:{...settings,contextCharacters:4000,summaryCharacters:1000}});
  await askQuery(node.app,headers,{question:'Generated follow-up',conversationId});
  assert.ok(calls.some(input=>input.skill==='working-memory'));assert.ok(calls.every(input=>input.contextTime===early));assert.equal(samples,1);
  const blocker=await admitQueryRun(node.app,headers,{question:'Generated blocker'});assert.equal(blocker.response.statusCode,202,blocker.response.body);await entered.promise;
  semantic=later;const queued=await admitQueryRun(node.app,headers,{question:'Generated queued'});assert.equal(queued.response.statusCode,202,queued.response.body);await thirdSample.promise;
  semantic='2002-01-01T00:00:00Z';release.resolve();for(const result of await Promise.all([waitQueryRun(node.app,headers,blocker.id),waitQueryRun(node.app,headers,queued.id)]))assert.equal(result.status,'completed',JSON.stringify(result));
  assert.equal(calls.find(input=>input.question==='Generated queued')?.contextTime,later);assert.equal(samples,3);
});

test('default host clock is real and HTTP bodies cannot inject semantic time',async t=>{
  const start=Date.now(),calls:QueryInput[]=[];const {node}=await appFixture(t,async input=>{calls.push(input);return empty();});
  const {response:rejected}=await admitQueryRun(node.app,headers,{question:'Generated',contextTime:early});assert.equal(rejected.statusCode,400);assert.equal(calls.length,0);
  await askQuery(node.app,headers,{question:'Generated'});realTime(calls[0].contextTime,start);
  const denied=await node.app.inject({method:'POST',url:'/api/memory-integrations',headers,payload:{recipe:defaultMemoryIntegrationRecipe,memoryIds:[randomUUID()],contextTime:early}});assert.equal(denied.statusCode,400);
});

test('invalid host times fail before model work or creation of a lifecycle window',async t=>{
  let semantic='not-a-time',calls=0;const {node}=await appFixture(t,async()=>{calls++;return empty();},()=>semantic);
  for(const invalid of ['not-a-time','2001-01-01T00:00:00','2001-02-30T00:00:00Z','2001-01-01']){
    semantic=invalid;assert.throws(()=>freezeSemanticContextTime(()=>invalid));
    const {response}=await admitQueryRun(node.app,headers,{question:'Generated'});assert.equal(response.statusCode,400,response.body);
    await assert.rejects(async ()=>await node.lifecycle.request('consolidation',[randomUUID()],'generated'));
    assert.equal((await node.lifecycle.view()).extensions.find(e=>e.id==='consolidation')!.active,undefined);
  }
  assert.equal(calls,0);assert.equal(freezeSemanticContextTime(()=>early),early);
});

for(const manual of [false,true])test(`${manual?'manual':'automatic'} lifecycle windows retain semantic time across retries and restart`,async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-window-clock-')),store=await openTestStore(directory);let now=Date.now(),semantic=early,samples=0,calls=0,fail=true;
  const windows:LifecycleWindow[]=[],clock=()=>{samples++;return semantic;};
  const service=new ConfigService({path:join(directory,'mote.yaml'),initialDocument:{version:1,revision:0,memory:structuredClone(defaultLifecycleSettings)}});service.register({id:'memory',schema:lifecycleSettingsSchema,defaultValue:defaultLifecycleSettings});await service.initialize();
  let lifecycle=new MemoryLifecycle(store,()=>true,()=>now,undefined,clock,service);
  const register=async ()=>await lifecycle.register({id:'consolidation',version:'generated',stream:'evidence',async run(window,checkpoint){calls++;windows.push(window);await checkpoint('generated checkpoint');if(fail)throw new ProviderFailure({category:'transient',code:'provider_network'});}});
  await register();const settings=lifecycle.settings();await lifecycle.save({revision:service.revision,settings:{...settings,consolidation:{...settings.consolidation,minChanges:1}}});
  t.after(async()=>{await lifecycle.close();await service.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  const id=randomUUID();if(manual)await lifecycle.request('consolidation',[id],'generated checkpoint');else await store.db.transaction(tx=>writeChanges(tx,[id],'upsert'));
  await lifecycle.tick();assert.equal(samples,1);assert.equal(calls,1);assert.equal(windows[0].contextTime,early);assert.equal(windows[0].startedAt,now);
  const original=(await lifecycle.view()).extensions[0].active!.id,retryAt=(await lifecycle.view()).extensions[0].retryAt!;assert.ok(retryAt>now);
  semantic=later;now++;await lifecycle.tick();assert.equal(calls,1);assert.equal(samples,1);
  await lifecycle.close();lifecycle=new MemoryLifecycle(store,()=>true,()=>now,undefined,clock,service);await register();
  assert.equal((await lifecycle.view()).extensions[0].active?.id,original);await lifecycle.tick();assert.equal(calls,1);
  now=retryAt;await lifecycle.tick();assert.equal(calls,2);assert.equal(samples,1);assert.equal(windows[1].contextTime,early);assert.equal(windows[1].startedAt,windows[0].startedAt);
  fail=false;await lifecycle.retry('consolidation',original);await lifecycle.tick();assert.equal(calls,3);assert.equal(samples,1);assert.equal(windows[2].contextTime,early);
  if(manual)await lifecycle.request('consolidation',[randomUUID()],'generated checkpoint');else await store.db.transaction(tx=>writeChanges(tx,[id],'upsert'));
  await lifecycle.tick();assert.equal(samples,2);assert.equal(windows[3].contextTime,later);assert.equal(windows[3].startedAt,now);
});

test('integration windows missing their frozen clock are refused without sampling a new clock',async t=>{
  let samples=0;const calls:QueryInput[]=[];
  const {node}=await appFixture(t,async input=>{calls.push(input);return empty('{"memories":[]}');},()=>{samples++;return later;});
  const card=await timedCard(node);await queueIntegration(node,{recipe:defaultMemoryIntegrationRecipe,inputs:[{id:card.id,version:card.version,fingerprint:card.fingerprint}]});assert.equal(samples,1);
  await node.store.db.run("UPDATE memory_control_state SET metadata_json=jsonb_set((metadata_json #- '{active,contextTime}'),'{active,startedAt}',to_jsonb($1::bigint)) WHERE id='mls:consolidation'", [Date.parse(early)]);
  await assert.rejects(node.lifecycle.tick(),/Unsupported lifecycle window/);assert.equal(samples,1);assert.equal(calls.length,0);
});

test('a queued integration survives closing and reopening its PostgreSQL vault without resampling',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-reopened-clock-')),calls:QueryInput[]=[];let semantic=early,samples=0;
  const dependencies={backgroundWorker:false,semanticContextTime:()=>{samples++;return semantic;},agent:{configured:true,close:async()=>{},query:async(input:QueryInput)=>{calls.push(input);return empty('{"memories":[]}');}}};
  let node=await buildApp(config(directory),dependencies);await disabled(node);await authorizeFixtureModels(node);
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const card=await timedCard(node),queued=await queueIntegration(node,{recipe:defaultMemoryIntegrationRecipe,inputs:[{id:card.id,version:card.version,fingerprint:card.fingerprint}]});
  assert.equal(samples,1);await node.app.close();semantic=later;
  node=await buildApp(config(directory),dependencies);
  assert.equal((await node.lifecycle.view()).extensions.find(e=>e.id==='consolidation')!.active?.id,queued.id);
  await node.lifecycle.tick();assert.equal(samples,1);assert.equal(calls.length,1);assert.equal(calls[0].contextTime,early);
});

test('explicit validity wins over reviewed time and owner corrections keep their real clock',async t=>{
  const start=Date.now();const {node}=await appFixture(t,async()=>empty(),()=>early);const record=await note(node,'Generated first, replacement, and owner correction evidence.');
  const original=await node.memories.publish((await node.memories.extract(await fixtureMemoryResult(node.memories,draft(record,[{title:'Generated original',statement:'Generated original ['+record.id+']'}])),'generated')).items[0].id);
  const explicit='2001-01-03T00:00:00Z',candidate=draft(record,[{title:'Generated explicit',statement:'Generated explicit replacement ['+record.id+']',validFrom:explicit,relations:[{kind:'supersedes',memoryId:original.id,fingerprint:original.fingerprint,version:original.version}]}]);
  const reviewed=await reviewMemory({question:'Generated review',contextTime:later},candidate,async()=>({...candidate,runId:randomUUID()}));
  const replacement=(await node.memories.extract(await fixtureMemoryResult(node.memories,reviewed),'generated',{reviewReceipt:memoryReviewReceipt(reviewed)})).items[0];assert.equal((await node.memories.get(original.id)).supersededAt,explicit);
  const corrected=await node.memories.correct(replacement.id,{version:replacement.version,title:'Generated owner correction',statement:'Generated owner statement'});realTime(corrected.validFrom,start);assert.equal((await node.memories.get(replacement.id)).supersededAt,corrected.validFrom);
});
