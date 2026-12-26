import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import type {ReleaseManifest} from '@mote/shared/release';
import type {PluginScope} from '@mote/shared/plugin-contracts';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine,ExecutionFailure} from '../src/execution-engine.js';
import {EXECUTION_POLICIES} from '../src/execution-policy.js';
import {ServerDiagnostics,safeError} from '../src/diagnostics.js';
import {createObservabilityPlatform,type ObservabilityRouteViews} from '../src/plugins/observability-platform.js';
import {MOTE_PROTOCOL_RANGE} from '@mote/shared';
import {FeatureScope} from '../src/features/index.js';
import type {ReleaseCheck} from '../src/updates.js';
import {createVaultPlatformAssembly} from '../src/plugins/vault-platform.js';
import {createTestScope} from './fixtures/plugin-scope.js';

const secret='GENERATED_OBSERVABILITY_PRIVATE_BODY_AND_TOKEN';
const release:ReleaseManifest={schemaVersion:1,version:'0.4.1',tag:'v0.4.1',channel:'stable',publishedAt:new Date().toISOString(),repository:'utopiafar/mote',notesUrl:'https://github.com/utopiafar/mote/releases/tag/v0.4.1',assets:[],images:[]};
const tokens={requests:1,reportedRequests:1,inputTokens:120,outputTokens:30,totalTokens:150};

function consumer(name='generated-consumer'){
  const controller=new AbortController(),cleanups:(()=>unknown)[]=[];
  const scope:PluginScope={identity:{packageId:'generated.consumer',installationId:'generated-install',instanceId:name,activationId:'generated-activation',host:{kind:'central',id:'generated-host'}},signal:controller.signal,
    assertCurrent(){controller.signal.throwIfAborted();},defer(dispose){cleanups.push(dispose);}};
  return {scope,close(){controller.abort();for(const dispose of cleanups)dispose();}};
}
async function fixture(t:import('node:test').TestContext,checkRelease:ReleaseCheck = async()=>({manifest:release,available:false})){
  const directory=mkdtempSync(join(tmpdir(),'mote-observability-platform-')),store=await openTestStore(directory),logs=join(directory,'logs');
  const vault=createVaultPlatformAssembly({dataDir:directory},{store}),vaultOwner=createTestScope(),owner=consumer();
  await vault.prepare();
  const platform=createObservabilityPlatform({logDirectory:logs,diagnostics:{level:'info',maxEntries:500},update:{currentVersion:'0.4.0',runtime:'native',profile:'generated'},updateDependencies:{checkRelease}},
    {usageForScope:scope=>vault.usageForAssembly(vaultOwner.scope,scope)},owner.scope);
  t.after(async()=>{owner.close();await platform.close().catch(()=>{});await vault.close();await vaultOwner.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  return {directory,logs,store,platform,owner};
}
const today=()=>new Date().toISOString().slice(0,10);
function routeViews(overrides:{status?:unknown;updates?:unknown;buildInfo?:unknown;diagnostics?:Record<string,unknown>}={}):ObservabilityRouteViews{
  return {
    system:{
      status:()=>overrides.status??{generated:'status'},
      updates:()=>overrides.updates??{items:[],next:null},
      buildInfo:()=>overrides.buildInfo??{serverVersion:'0.4.0',webVersion:'0.4.0',consistent:true},
    },
    diagnostics:()=>({execution:{},services:{},queue:{},storage:{},...overrides.diagnostics}),
  };
}

test('retained meters drain while quiescing and reject writes after stop',async t=>{
  const f=await fixture(t);await f.platform.prepare();await f.platform.start();
  const assembly=f.platform.forAssembly(f.owner.scope),port=f.platform.usagePort();
  const published=port.start('fixture','fixture-model','generated-quiesce',{operationId:'generated-quiesce',agentId:'generated-agent',moduleId:'generated-module',skillId:null});
  const admitted=assembly.admittedUsage('fixture','fixture-model','generated-admitted',{operationId:'generated-admitted',agentId:'generated-agent',moduleId:'generated-module',skillId:null});
  admitted.modelStarted();
  f.platform.quiesce('restart');
  await published.update(tokens);assert.equal((await published.finish('completed')).status,'completed');
  admitted.update(tokens);assert.equal((await admitted.complete())?.status,'completed');
  await f.platform.stop('shutdown');
  await assert.rejects(async ()=>await published.update(tokens),{statusCode:503});
  await assert.rejects(async ()=>await published.finish('failed'),{statusCode:503});
  assert.throws(()=>admitted.update(tokens),{statusCode:503});
  await assert.rejects(async ()=>await admitted.fail(),{statusCode:503});
  assert.throws(()=>port.start('fixture','fixture-model','generated-late'),{statusCode:503});
  assert.equal((await f.store.db.get('SELECT count(*) count FROM model_usage'))!.count,2,'only the two drained meters wrote receipts');
});

test('real PostgreSQL execution writes one admitted receipt and keeps diagnostic, domain-job and ledger identities distinct',async t=>{
  const f=await fixture(t);
  await f.platform.prepare();await f.platform.start();
  const assembly=f.platform.forAssembly(f.owner.scope),diagnostics=assembly.diagnostics;
  const engine=new ExecutionEngine(f.store),meters=new Map<string,ReturnType<typeof assembly.admittedUsage>>();
  t.after(()=>engine.close());
  engine.register({kind:'generated.observation',pool:'generated.observation',policy:EXECUTION_POLICIES.deterministic,concurrency:()=>1,validate:()=>true,
    execute:async step=>{
      const domainJobId=String(step.input.domainJobId),meter=assembly.admittedUsage('fixture','fixture-model','generated-operation',{operationId:step.operationId,jobId:domainJobId,agentId:'generated-agent',moduleId:'generated-module',skillId:null});
      meters.set(step.id,meter);meter.modelStarted();meter.modelStarted();
      diagnostics.record('agent.harness_timing',{taskKey:step.id,attempt:step.attempts,durationMs:110,...{prompt:secret,token:secret}} as never);
      meter.update(tokens);return step.id;
    },commit:(step,value)=>{assert.equal(value,step.id);}});
  engine.register({kind:'generated.queued',pool:'generated.queued',policy:EXECUTION_POLICIES.deterministic,concurrency:()=>1,validate:()=>true,
    admit:()=>new ExecutionFailure('waiting','generated_hold',60000),execute:async()=>{throw Error('queued work must not execute');},commit:()=>{}});
  engine.register({kind:'generated.lease',pool:'generated.lease',policy:EXECUTION_POLICIES.deterministic,concurrency:()=>1,validate:()=>true,
    admit:()=>new ExecutionFailure('waiting','generated_lease_hold',60000),execute:async()=>null,commit:()=>{}});
  const domainJobId=randomUUID(),operationId='generated-operation:'+randomUUID(),id=await engine.enqueue(operationId,'generated.observation',{domainJobId});
  await engine.drain([id]);await meters.get(id)!.complete();
  assert.equal((await engine.get(id))!.state,'succeeded');
  const admitted=(await assembly.usage.operation(operationId)).items;
  assert.equal(admitted.length,1,'two modelStarted calls still produce one admitted receipt');
  assert.equal(admitted[0].attribution?.operationId,operationId);assert.equal(admitted[0].attribution?.jobId,domainJobId);
  assert.notEqual(admitted[0].id,id,'the ledger owns its receipt identity, not step.id');assert.notEqual(admitted[0].attribution?.jobId,id,'step.id is not relabelled as the domain job id');

  // A queued-admission step and a cancelled-before-start step never create a receipt.
  const queued=await engine.enqueue('generated-queued-operation','generated.queued',{}),cancelled=await engine.enqueue('generated-cancelled-operation','generated.queued',{});
  await engine.cancel(cancelled);await engine.drain([queued,cancelled]);await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal((await assembly.usage.operation('generated-queued-operation')).items.length,0);
  assert.equal((await assembly.usage.operation('generated-cancelled-operation')).items.length,0);
  assert.equal((await f.store.db.get('SELECT count(*) count FROM model_usage'))!.count,1);
  const leaseId=await engine.enqueue('generated-lease-operation','generated.lease',{});
  await f.store.db.run("UPDATE jobs SET state='running',attempts=1,lease_until=0 WHERE id=$1", [leaseId]);
  await engine.tick();
  assert.equal((await assembly.usage.operation('generated-lease-operation')).items.length,0,'an interrupted lease is not model usage');

  const app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{const failure=safeError(error);reply.code(failure.status).send({error:failure.category,message:failure.message,requestId:'generated'});});
  f.platform.routes(app,f.owner.scope,routeViews());
  const day=today(),usage=await app.inject(`/api/usage?from=${day}&to=${day}&timeZone=UTC&agentId=generated-agent&moduleId=generated-module`);
  assert.equal(usage.statusCode,200,usage.body);const summary=usage.json();
  assert.equal(summary.itemsTotal,1);assert.equal(summary.items[0].attribution.jobId,domainJobId);assert.equal(summary.items[0].attribution.operationId,operationId);assert.equal(summary.items[0].status,'completed');
  const eventPage=await app.inject('/api/diagnostics/events?afterSeq=0&limit=200');assert.equal(eventPage.statusCode,200,eventPage.body);
  const observed=eventPage.json().items.find((event:{event?:string;taskKey?:string})=>event.event==='agent.harness_timing');
  assert.ok(observed,'the real diagnostic event is consumed by diagnostics');assert.equal(observed.taskKey,id);assert.equal(observed.attempt,1);assert.notEqual(observed.taskKey,domainJobId,'diagnostic execution identity and domain job id stay distinct');
  assert.equal((await app.inject('/api/diagnostics/logs?file=100001')).statusCode,400,'diagnostic HTTP errors keep their validation mapping');
  assert.equal((await app.inject('/api/diagnostics/logs?file=11111111-1111-4111-8111-111111111111')).statusCode,400,'retired UUID log file selector is rejected');
  assert.equal((await app.inject('/api/diagnostics/logs?file=central.info.1700000000000.1700000001000.11111111-1111-4111-8111-111111111111.ndjson')).statusCode,400,'retired 13-digit log filename is rejected');
  await diagnostics.flush();const persisted=readdirSync(f.logs).filter(name=>name.endsWith('.ndjson')).map(name=>readFileSync(join(f.logs,name),'utf8')).join('');
  assert.ok(persisted.includes('agent.harness_timing'));assert.ok(!persisted.includes(secret));
  await app.close();
});

test('sanitized reads stay flat, a write failure is visible, and disposal still stops timers and the updater',async t=>{
  const f=await fixture(t);
  await f.platform.prepare();await f.platform.start();
  const assembly=f.platform.forAssembly(f.owner.scope),read=f.platform.read(f.owner.scope);
  const snapshot=read.snapshot();
  assert.ok(Object.values(snapshot).every(value=>value===null||['string','number','boolean'].includes(typeof value)));
  assert.equal(Object.hasOwn(snapshot,'limits'),false);assert.equal(typeof snapshot.instanceId,'string');
  assembly.diagnostics.record('server.started');
  assembly.diagnostics.record('agent.harness_timing',{jobId:randomUUID(),attempt:1,durationMs:110,...{prompt:secret}} as never);
  const page=read.events(0,200);
  assert.ok(page.items.length>=2);for(const item of page.items){assert.equal(Object.hasOwn(item,'trace'),false);assert.ok(Object.values(item).every(value=>value===null||['string','number','boolean'].includes(typeof value)));}
  assert.ok(!JSON.stringify(page).includes(secret));

  let disabled=0;const eventLoop=assembly.eventLoop,disable=eventLoop.disable.bind(eventLoop);eventLoop.disable=()=>{disabled++;disable();};
  chmodSync(f.logs,0o500);
  try{assembly.diagnostics.record('server.started');await assembly.diagnostics.flush();assert.ok(assembly.diagnostics.snapshot().writeFailures>=1,'the failed writer is observable');}
  finally{chmodSync(f.logs,0o700);}
  await f.platform.stop('shutdown');assert.ok(disabled>=1,'the event loop watcher is disabled during disposal');
  const reopened=new ServerDiagnostics({directory:f.logs});try{await reopened.init();assert.equal(reopened.snapshot().writeFailures,0,'the failed writer still released its log lock');}finally{await reopened.close();}
});

test('default health exposes only liveness while system, update, usage and diagnostics stay separate platform route contributions',async t=>{
  const f=await fixture(t);await f.platform.prepare();await f.platform.start();
  const app=Fastify();
  app.get('/api/health',async()=>({ok:true,version:'0.4.0',protocol:MOTE_PROTOCOL_RANGE}));
  f.platform.routes(app,f.owner.scope,routeViews({status:{generated:'status'},updates:{items:[],next:null}}));
  const health=await app.inject('/api/health');assert.deepEqual(health.json(),{ok:true,version:'0.4.0',protocol:health.json().protocol});
  assert.deepEqual((await app.inject('/api/status')).json(),{generated:'status'});
  assert.deepEqual((await app.inject('/api/updates?cursor=0&limit=10')).json(),{items:[],next:null});
  const update=await app.inject('/api/software-update');assert.equal(update.statusCode,200);assert.equal(update.json().currentVersion,'0.4.0');assert.equal(update.json().state,'idle');
  assert.deepEqual((await app.inject('/api/build-info')).json(),{serverVersion:'0.4.0',webVersion:'0.4.0',consistent:true});
  const diagnostics=await app.inject('/api/diagnostics');assert.equal(diagnostics.statusCode,200);assert.equal(diagnostics.json().scope,'central-safe-diagnostics');
  const isolated=Fastify();isolated.get('/api/health',async()=>({ok:true,version:'0.4.0',protocol:MOTE_PROTOCOL_RANGE}));
  assert.equal((await isolated.inject('/api/status')).statusCode,404,'health bootstrap exposes no business view');
  await app.close();await isolated.close();
});

test('mounted observability routes fail closed without an active activation and the diagnostics snapshot omits sensitive data',async t=>{
  const secret='GENERATED_OBSERVABILITY_SNAPSHOT_SECRET_TOKEN';
  const f=await fixture(t);await f.platform.prepare();await f.platform.start();
  const app=Fastify();
  f.platform.routes(app,f.owner.scope,routeViews({diagnostics:{queue:{index:{textReady:1}}}}));
  const snapshot=await app.inject('/api/diagnostics');
  assert.equal(snapshot.statusCode,200,snapshot.body);
  assert.equal(snapshot.json().version,1);assert.equal(snapshot.json().scope,'central-safe-diagnostics');
  assert.equal(snapshot.json().queue.index.textReady,1);
  assert.ok(!snapshot.body.includes(secret));
  f.platform.quiesce('restart');
  assert.equal((await app.inject('/api/diagnostics')).statusCode,200,'accepted read work drains while quiescing');
  assert.equal((await app.inject({method:'PUT',url:'/api/usage/prices',payload:{provider:'fixture',model:'fixture-model',currency:'USD',input:1,output:1,cacheRead:1,cacheWrite:1}})).statusCode,503,'quiescing rejects new writes');
  await f.platform.stop('shutdown');
  assert.equal((await app.inject('/api/diagnostics')).statusCode,503);
  assert.equal((await app.inject('/api/status')).statusCode,503);
  assert.equal((await app.inject(`/api/usage?from=${today()}&to=${today()}&timeZone=UTC`)).statusCode,503);
  assert.throws(()=>f.platform.routes(Fastify(),f.owner.scope,routeViews()),{statusCode:503},'routes mount only once');
  await app.close();
});

test('closing the update service aborts an in-flight check before disposal returns',async t=>{
  let aborted=false;
  const f=await fixture(t,async options=>new Promise((_resolve,reject)=>{options?.signal?.addEventListener('abort',()=>{aborted=true;reject(new Error('generated check aborted'));},{once:true});}));
  await f.platform.prepare();await f.platform.start();
  const assembly=f.platform.forAssembly(f.owner.scope),pending=assembly.softwareUpdate.check();
  await f.platform.stop('shutdown');
  const status=await pending;assert.equal(aborted,true);assert.equal(status.state,'error');assert.equal(status.error,'release_check_failed');
});

test('a failing updater close stays observable without blocking the rest of scope cleanup',async t=>{
  const f=await fixture(t);
  await f.platform.prepare();await f.platform.start();
  const assembly=f.platform.forAssembly(f.owner.scope);
  let disabled=0;const eventLoop=assembly.eventLoop,disable=eventLoop.disable.bind(eventLoop);eventLoop.disable=()=>{disabled++;disable();};
  assembly.softwareUpdate.close=async()=>{throw new Error('generated updater close failure');};
  await assert.rejects(f.platform.stop('disabled'),/Observability platform disposal failed/);
  assert.ok(disabled>=1,'diagnostics and timer cleanup continue after an updater failure');
  const reopened=new ServerDiagnostics({directory:f.logs});try{await reopened.init();assert.ok(reopened.snapshot());}finally{await reopened.close();}
});
