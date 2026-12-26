import {executionConfigDomain} from '../src/config.js';
import {testScope} from './fixtures/plugin-scope.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ProviderFailure} from '@mote/shared';
import type {PluginScope} from '@mote/shared/plugin-contracts';
import {ConfigService} from '../src/config-service.js';
import {ExecutionSettings,executionSettingsObjectSchema,executionSettingsSchema} from '../src/execution-settings.js';
import {ExecutionFailure,type ExecutionHandler,type ExecutionGrant} from '../src/execution-engine.js';
import {EXECUTION_POLICIES} from '../src/execution-policy.js';
import {modelConnection} from '../src/background-model-authorization.js';
import {MaterialStore} from '../src/materials.js';
import {SourceStore} from '../src/sources.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';
import {ImportStore} from '../src/imports.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {FileStore} from '../src/files.js';
import {FileProcessing} from '../src/file-processing.js';
import {sha256} from '../src/evidence-store.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {createVaultPlatformAssembly} from '../src/plugins/vault-platform.js';
import {createAuthorizationPlatform} from '../src/plugins/authorization-platform.js';
import {createExecutionPlatform} from '../src/plugins/execution-platform.js';

const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};
const createScope=()=>{
  const controller=new AbortController(),cleanups:Array<()=>void|Promise<void>>=[];
  const scope:PluginScope={
    get signal(){return controller.signal;},
    assertCurrent(){if(controller.signal.aborted)throw new Error('Scope closed');},
    defer(cleanup){cleanups.push(cleanup);},
  };
  return {scope,async close(reason='revoked'){if(controller.signal.aborted)return;controller.abort(reason);for(const fn of cleanups.reverse())await fn();}};
};
const base:ExecutionHandler={kind:'generated.execution',pool:'generated.execution',policy:EXECUTION_POLICIES.localProcessing,concurrency:()=>1,validate:()=>true,execute:async step=>step.id,commit:()=>{}};
async function fixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-execution-platform-'));
  const config=new ConfigService({path:join(directory,'mote.yaml'),initialDocument:{version:1,revision:0}});
  config.register({...executionConfigDomain,defaultValue:executionSettingsSchema.parse({})});await config.initialize();const settings=new ExecutionSettings(config);
  const model=modelConnection('generated-model',{model:'generated',apiKey:'generated-only'}),dependents:(()=>Promise<unknown>)[]=[];
  let now=Date.now(),vault=createVaultPlatformAssembly({dataDir:directory});await vault.prepare();
  let authorization=createAuthorizationPlatform({ownerToken:'generated-execution-owner'},{vault,availableModelConnections:()=>[model]});await authorization.prepare();
  let platform=createExecutionPlatform({vault,settings,modelAuthorization:authorization.trusted().modelAuthorization,clock:()=>now});await platform.prepare();platform.start();
  let scopes:ReturnType<typeof createScope>[]=[];
  const install=async(handlers:readonly ExecutionHandler[])=>{
    const handle=createScope();scopes.push(handle);
    const binding=platform.handlersForAssembly(handle.scope);
    try{for(const handler of handlers)binding.register(handler);return handle;}
    catch(error){await handle.close('failed');throw error;}
  };
  t.after(async()=>{for(const close of dependents.reverse())await close();for(const s of scopes.reverse())await s.close('shutdown');await platform.close();await authorization.close();await config.close();await vault.close();rmSync(directory,{recursive:true,force:true});});
  return {directory,config,settings,model,install,beforeClose(close:()=>Promise<unknown>){dependents.push(close);},get platform(){return platform;},get authorization(){return authorization;},get store(){return vault.store;},get vault(){return vault;},advance(ms:number){now+=ms;},
    async restart(){for(const s of scopes.reverse())await s.close('restart');scopes=[];await platform.close();await authorization.close();await vault.close();vault=createVaultPlatformAssembly({dataDir:directory});await vault.prepare();authorization=createAuthorizationPlatform({ownerToken:'generated-execution-owner'},{vault,availableModelConnections:()=>[model]});await authorization.prepare();platform=createExecutionPlatform({vault,settings,modelAuthorization:authorization.trusted().modelAuthorization,clock:()=>now});await platform.prepare();platform.start();},
  };
}

test('real vault restart retains retry receipts and commits one immutable operation only once',async t=>{
  const f=await fixture(t);await f.store.db.exec('CREATE TABLE generated_execution_outputs(id TEXT PRIMARY KEY,value TEXT NOT NULL)');let calls=0;
  const handler:ExecutionHandler={...base,execute:async step=>{calls++;if(calls===1)throw new ExecutionFailure('transient','generated_retry',2000);return step.input.value;},commit:async (step,value)=>{await f.store.db.run('INSERT INTO generated_execution_outputs VALUES($1,$2)', [step.id,String(value)]);}};
  await f.install([handler]);const input={value:'Generated durable result',pin:{revision:1}},id=await f.platform.submission.enqueue('generated:restart',handler.kind,input);
  await f.platform.submission.drain([id]);assert.equal((await f.platform.receipt(id)).step?.state,'waiting');assert.equal((await f.platform.receipt(id)).failure?.code,'generated_retry');const deadline=(await f.platform.receipt(id)).step!.availableAt;
  await f.restart();await f.install([handler]);assert.equal(await f.platform.submission.enqueue('generated:restart',handler.kind,input),id);assert.equal((await f.platform.receipt(id)).step?.availableAt,deadline);
  await f.platform.submission.drain([id]);assert.equal(calls,1);f.advance(2001);await f.platform.submission.drain([id]);
  assert.equal((await f.platform.receipt(id)).step?.state,'succeeded');assert.equal(calls,2);
  assert.equal(await f.platform.submission.enqueue('generated:restart',handler.kind,input),id);await f.platform.submission.drain([id]);assert.equal(calls,2);
  assert.deepEqual((await f.store.db.all('SELECT value FROM generated_execution_outputs')).map(row=>row.value),[input.value]);
  assert.equal((await f.platform.trusted().operations.detail('generated:restart')).operation.state,'succeeded');
  await f.restart();await f.install([handler]);await f.platform.submission.drain([id]);assert.equal(calls,2);assert.equal((await f.platform.receipt(id)).step?.state,'succeeded');
});

test('restored jobs retain real C04 model grants and fail closed after an explicit epoch stop',async t=>{
  const f=await fixture(t),control=f.authorization.trusted().modelAuthorization,connection=f.model;let calls=0;
  const handler={...base,execute:async()=>{calls++;return null;}};await f.install([handler]);
  await control.command({action:'on',revision:0,operationId:randomUUID()});
  await f.store.db.transaction(()=>control.receive('generated-original',{sourceId:'generated-source'}));await control.automatic('generated-authorized-work',['generated-original'],'working');
  const id=await control.run('generated-authorized-work',async()=>await f.platform.submission.enqueue('generated:grant',handler.kind,{revision:1}));
  await control.command({action:'stop',revision:(await control.view()).revision,operationId:randomUUID()});await f.restart();await f.install([handler]);await f.platform.submission.drain([id]);
  assert.equal(calls,0);assert.equal((await f.platform.receipt(id)).step?.state,'waiting');assert.equal((await f.platform.receipt(id)).step?.attempts,0);assert.equal((await f.platform.receipt(id)).failure?.code,'background_model_authorization_required');
  await f.authorization.trusted().modelAuthorization.command({action:'on',revision:(await f.authorization.trusted().modelAuthorization.view()).revision,operationId:randomUUID()});f.advance(60000);await f.platform.submission.drain([id]);
  assert.equal(calls,1);assert.equal((await f.platform.receipt(id)).step?.state,'succeeded');
});

test('scope handler removal fences late grants, preserves recoverable work and lets another pool advance',async t=>{
  const f=await fixture(t),started=deferred(),release=deferred();let grant!:ExecutionGrant,signal!:AbortSignal,commits=0;
  t.after(()=>release.resolve());await f.store.db.exec('CREATE TABLE generated_late_commits(value TEXT)');
  const handler={...base,execute:async(_step:Parameters<ExecutionHandler['execute']>[0],current:AbortSignal,currentGrant:ExecutionGrant)=>{signal=current;grant=currentGrant;started.resolve();await release.promise;return 'generated late';},commit:()=>{commits++;}};
  const owner=await f.install([handler]);const id=await f.platform.submission.enqueue('generated:inflight',handler.kind,{}),queued=await f.platform.submission.enqueue('generated:queued',handler.kind,{}),run=f.platform.submission.drain([id]);await started.promise;
  await f.install([{...base,kind:'generated.other',pool:'generated.other',commit:()=>{commits++;}}]);const other=await f.platform.submission.enqueue('generated:other','generated.other',{});await f.platform.submission.drain([other]);assert.equal((await f.platform.receipt(other)).step?.state,'succeeded');
  await owner.close('revoked');await run;assert.equal(signal.aborted,true);assert.equal((await f.platform.receipt(id)).step?.state,'waiting');assert.equal((await f.platform.receipt(queued)).step?.state,'waiting');
  await assert.rejects(async ()=>await f.platform.submission.enqueue('generated:late',handler.kind,{}));await assert.rejects(async ()=>await grant.commit(async ()=>await f.store.db.run('INSERT INTO generated_late_commits VALUES($1)', ['forbidden'])));
  assert.equal((await f.store.db.get('SELECT count(*) n FROM generated_late_commits'))!.n,0);release.resolve();await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(commits,1);
  await f.install([{...base,commit:()=>{commits++;}}]);await f.platform.submission.drain([id,queued]);assert.equal((await f.platform.receipt(id)).step?.state,'succeeded');assert.equal((await f.platform.receipt(queued)).step?.state,'succeeded');assert.equal(commits,3);
});

test('quiesce refuses new work but lets an accepted lease commit without starting the backlog',async t=>{
  const f=await fixture(t),started=deferred(),release=deferred();let calls=0,commits=0;t.after(()=>release.resolve());
  await f.install([{...base,execute:async()=>{calls++;started.resolve();await release.promise;return null;},commit:()=>{commits++;}}]);
  const id=await f.platform.submission.enqueue('generated:accepted',base.kind,{}),queued=await f.platform.submission.enqueue('generated:backlog',base.kind,{}),run=f.platform.submission.drain([id]);await started.promise;
  f.platform.quiesce();await assert.rejects(async ()=>await f.platform.submission.enqueue('generated:new',base.kind,{}),{statusCode:503});await assert.rejects(async ()=>await f.platform.trusted().executor.enqueue('generated:raw-new',base.kind,{}),{statusCode:503});
  await f.platform.tick();release.resolve();await run;assert.equal(calls,1);assert.equal(commits,1);assert.equal((await f.platform.receipt(queued)).step?.state,'waiting');
  await f.restart();await f.install([base]);await f.platform.submission.drain([queued]);assert.equal((await f.platform.receipt(queued)).step?.state,'succeeded');
});

test('leaf provider gate consumes configuration and durable provider cooldowns survive resource replacement',async t=>{
  const f=await fixture(t),settings={protocol:'openai-completions' as const,provider:'custom',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'generated-private-key',headers:{}},provider=f.platform.assembly.providerAdmission;
  await assert.rejects(provider.run(settings,async()=>{throw new ProviderFailure({category:'transient',code:'rate_limited',retryAfterMs:5000});}),ProviderFailure);
  const apply=(value:unknown)=>f.platform.refreshSettings(executionSettingsObjectSchema.strip().parse(value));
  f.config.setHandler(executionConfigDomain,(next,previous)=>({apply:()=>{},publish:()=>apply(next),rollback:()=>apply(previous)}));
  await f.config.update('execution',{interactiveConcurrency:1,llmConcurrency:3,memoryConcurrency:1},f.config.revision);
  assert.equal(f.platform.assembly.llmGate.snapshot().limit,3);
  assert.equal(f.platform.assembly.llmGate.snapshot().interactiveLimit,1);
  const gate=f.platform.assembly.llmGate,started=deferred(),release=deferred();t.after(()=>release.resolve());let accepted=false;
  const running=gate.run(async()=>{started.resolve();await release.promise;accepted=true;return 42;},undefined,undefined,'interactive');await started.promise;const waiting=assert.rejects(gate.run(async()=>0,undefined,undefined,'interactive'));
  const lateFailure=assert.rejects(provider.run({...settings,apiKey:'generated-late-key'},async()=>{await release.promise;throw new ProviderFailure({category:'transient',code:'rate_limited',retryAfterMs:60000});}),ProviderFailure);
  await f.platform.close();await waiting;assert.equal(accepted,false,'local close is not proof of remote rollback');assert.throws(()=>provider.check(settings),{statusCode:503});release.resolve();assert.equal(await running,42);await lateFailure;assert.equal((await f.store.db.get("SELECT count(*) n FROM pg_class WHERE relname='provider_cooldowns'"))!.n,0,'provider cooldowns stay in-memory without a persisted relation');assert.equal((await f.store.db.get('SELECT 1 AS ok'))?.ok,1);
  await f.restart();assert.doesNotThrow(()=>f.platform.assembly.providerAdmission.check(settings));
});

test('the actual SourcePipeline serializes work into the owned engine and publishes retained Coding material',async t=>{
  const f=await fixture(t),materials=new MaterialStore(f.store),runtime=new SourcePipelineRuntime(f.store,materials,[],testScope(t),f.platform.trusted().executor);await runtime.ready;
  f.beforeClose(async()=>{await runtime.close();await materials.index?.close();});
  const sources=new SourceStore(f.store,runtime);await sources.register({id:'generated-coding',name:'Generated coding',kind:'coding-agent',deviceId:'generated-device',platform:'macos'});
  const event={externalId:'generated-event',revision:'1',observedAt:'2026-11-03T01:00:00Z',kind:'message',layer:'snapshot',text:'Generated durable source requirement and result.',document:{contentRole:'transcript',coding:{version:1,provider:'codex',sessionId:'generated-session',projectKey:'generated-project',eventId:'000001',role:'user',attribution:'human',part:0,parts:1}}};
  const receipt=await sources.upsert('generated-coding',event);await runtime.tick();const published=(await materials.list()).items[0];assert.ok(published);assert.match((await materials.read(published.ref,{length:12000})).text,/Generated durable source requirement/);
  const convCount=Number((await f.store.db.get("SELECT count(*) n FROM items WHERE source_id='generated-coding' AND modality='conversation'") as {n:number}).n);assert.equal(convCount,1);
  const repeated=await sources.upsert('generated-coding',event);assert.equal(repeated.id,receipt.id);assert.equal(repeated.duplicate,true);await runtime.tick();assert.equal((await materials.list()).items[0].ref,published.ref);
  await runtime.close();assert.equal(f.platform.trusted().executor.closed,false);await materials.index?.close();
});

test('execution platform guards the flat public submission port without publishing raw handler authority',async t=>{
  const f=await fixture(t);await f.platform.close();
  const platform=createExecutionPlatform({vault:f.vault,settings:f.settings,modelAuthorization:f.authorization.trusted().modelAuthorization});
  await platform.prepare();platform.start();
  const scope=createScope();
  let committed=0;platform.handlersForAssembly(scope.scope).register({...base,commit:()=>{committed++;}});
  const retained=platform.submission;
  assert.equal(await retained.get('generated-absent'),undefined);assert.equal('store' in retained,false);assert.equal('register' in retained,false);
  const id=await retained.enqueue('generated:public-contract',base.kind,{revision:1});await retained.drain([id]);assert.equal((await retained.get(id))?.state,'succeeded');assert.equal(committed,1);
  await platform.stop('restart');await assert.rejects(async ()=>await retained.get('generated-absent'),{statusCode:503});assert.equal((await f.store.db.get('SELECT 1 AS ok'))?.ok,1);assert.ok(await f.store.stats());
});


test('a failed H04 handler prepare releases earlier registrations without deleting durable work',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.install([base,base]),/Duplicate execution handler/);
  await assert.rejects(async ()=>await f.platform.submission.enqueue('generated:orphan',base.kind,{}),{statusCode:503});
  assert.equal((await f.platform.trusted().executor.list()).items.length,0);
  await f.install([base]);const id=await f.platform.submission.enqueue('generated:reinstalled',base.kind,{revision:1});await f.platform.submission.drain([id]);assert.equal((await f.platform.receipt(id)).step?.state,'succeeded');assert.equal((await f.store.db.get('SELECT 1 AS ok'))?.ok,1);
});


test('accepted real import preparation keeps its preview and blocked confirmation child during quiesce',async t=>{
  const f=await fixture(t),started=deferred(),release=deferred(),engine=f.platform.trusted().executor;
  const imports=new ImportStore(f.store,new ArchivedFileStore(f.store),new SourceStore(f.store),{executor:engine,prepare:async({workspace,inputPaths})=>{
    started.resolve();await release.promise;
    writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:{externalId:'generated-quiesce-import',revision:'1',observedAt:'2026-11-03T01:00:00Z',kind:'file',layer:'original',text:'Generated accepted import'},evidencePaths:[inputPaths[0]],attachments:[]})+'\n');return {summary:'Generated accepted preview'};
  }});
  f.beforeClose(()=>imports.stop());t.after(()=>release.resolve());
  const job=await imports.create({processing:'preview',files:[{name:'generated.unknown',dataBase64:Buffer.from('Generated original bytes').toString('base64')}]});
  const preparing=imports.prepare(job.id);await started.promise;f.platform.quiesce();release.resolve();const preview=await preparing;
  assert.equal(preview.status,'awaiting_confirmation');assert.equal(preview.preview?.count,1);
  const phases=(await engine.list({operationId:'import:'+job.id})).items;assert.equal(phases.find(step=>step.kind==='imports.prepare')?.state,'succeeded');
  const confirmation=phases.find(step=>step.kind==='imports.commit');assert.ok(confirmation);assert.equal(confirmation.state,'blocked');assert.equal(confirmation.error,'awaiting_confirmation');assert.equal(confirmation.attempts,0);assert.equal((await f.store.stats()).captures,0);
});


test('an accepted terminal projection persists its child during quiesce without lending admission to late callbacks',async t=>{
  const f=await fixture(t),engine=f.platform.trusted().executor,started=deferred(),release=deferred(),late=deferred();let child='',lateAttempt:Promise<boolean>|undefined,calls=0;
  t.after(()=>{release.resolve();late.resolve();});await f.store.db.exec('CREATE TABLE generated_projection_outputs(id TEXT PRIMARY KEY)');
  const next={...base,kind:'generated.projected-child',pool:'generated.projected-child',execute:async()=>{calls++;return null;}};
  const parent:ExecutionHandler={...base,execute:async step=>{lateAttempt=late.promise.then(async ()=>{try{await engine.enqueue('generated:detached',next.kind,{});return false;}catch{return true;}});started.resolve();await release.promise;return step.id;},
    commit:async step=>{await f.store.db.run('INSERT INTO generated_projection_outputs VALUES($1)', [step.id]);},
    project:async step=>{if(step.state==='succeeded')child=await engine.enqueue(step.operationId,next.kind,{parent:step.id},{dependencies:[step.id]});}};
  await f.install([parent,next]);const id=await f.platform.submission.enqueue('generated:projection',parent.kind,{}),run=f.platform.submission.drain([id]);await started.promise;
  const backlog=await f.platform.submission.enqueue('generated:backlog',next.kind,{backlog:true});
  f.platform.quiesce();await assert.rejects(async ()=>await engine.enqueue('generated:new-external',next.kind,{}),{statusCode:503});assert.throws(()=>engine.register({...next,kind:'generated.new-external'}),{statusCode:503});release.resolve();await run;
  assert.equal((await engine.get(id))?.state,'succeeded');assert.ok(child);assert.equal((await engine.get(child))?.state,'waiting');assert.equal((await engine.get(backlog))?.state,'waiting');assert.equal(calls,0);
  late.resolve();assert.equal(await lateAttempt,true);assert.equal((await engine.list({operationId:'generated:detached'})).items.length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM generated_projection_outputs'))!.n,1);
  await f.restart();await f.install([next]);await f.platform.submission.drain([child,backlog]);assert.equal(calls,2);assert.equal((await f.platform.receipt(child)).step?.state,'succeeded');
});


test('an accepted replay program durably yields its child during quiesce and resumes the same artifact once',async t=>{
  const f=await fixture(t),started=deferred(),release=deferred();let calls=0;const child='generated-replay-child';t.after(()=>release.resolve());
  await f.store.db.exec('CREATE TABLE generated_replay_outputs(id TEXT PRIMARY KEY,value TEXT)');
  const parent:ExecutionHandler={...base,execute:async(step,signal)=>{
    started.resolve();await release.promise;
    return f.platform.trusted().executor.runStep({id:child,operationId:step.operationId,kind:'generated.replay',pool:'generated.replay',input:{parent:step.id},signal,validate:()=>true,
      execute:async()=>{calls++;return 'Generated replay artifact';},commit:async value=>{await f.store.db.run('INSERT INTO generated_replay_outputs VALUES($1,$2)', [child,String(value)]);},
      read:async ()=>{const row=await f.store.db.get('SELECT value FROM generated_replay_outputs WHERE id=$1', [child]);return row?String(row.value):undefined;},project:()=>{}});
  },commit:async (step,value)=>{await f.store.db.run('INSERT INTO generated_replay_outputs VALUES($1,$2)', [step.id,String(value)]);}};
  await f.install([parent]);const id=await f.platform.submission.enqueue('generated:replay',parent.kind,{}),run=f.platform.submission.drain([id]);await started.promise;f.platform.quiesce();release.resolve();await run;
  assert.equal((await f.platform.receipt(id)).step?.state,'waiting');assert.equal((await f.platform.receipt(id)).step?.error,'step_pending');assert.equal((await f.platform.receipt(id)).step?.attempts,0);assert.equal((await f.platform.receipt(child)).step?.state,'waiting');assert.equal(calls,0);
  await f.restart();await f.install([parent]);f.advance(2);await f.platform.submission.drain([id]);await f.platform.trusted().executor.drain([child]);f.advance(2);await f.platform.submission.drain([id]);
  assert.equal((await f.platform.receipt(id)).step?.state,'succeeded');assert.equal((await f.platform.receipt(child)).step?.state,'succeeded');assert.equal(calls,1);assert.equal((await f.store.db.get('SELECT count(*) n FROM generated_replay_outputs'))!.n,2);
});


for(const mode of ['queued','after-preparation','stop'] as const)test(`accepted handler ${mode} gate work survives quiesce or remains recoverable on stop`,async t=>{
  const f=await fixture(t),occupied=deferred(),release=deferred(),started=deferred(),prepared=deferred();let commits=0,calls=0;t.after(()=>{release.resolve();prepared.resolve();});
  f.platform.refreshSettings({...f.settings.execution(),llmConcurrency:1});const gate=f.platform.assembly.llmGate;
  const holding=gate.run(async()=>{occupied.resolve();await release.promise;});await occupied.promise;
  await f.install([{...base,execute:async(_step,signal,grant)=>{started.resolve();if(mode==='after-preparation')await prepared.promise;return gate.run(async()=>{signal.throwIfAborted();await grant.assert();calls++;return 'Generated admitted gate result';},signal);},commit:()=>{commits++;}}]);
  const id=await f.platform.submission.enqueue('generated:gate-quiesce',base.kind,{}),run=f.platform.submission.drain([id]);await started.promise;
  if(mode!=='after-preparation')assert.equal(gate.snapshot().waiting,1);
  f.platform.quiesce();
  if(mode==='stop'){
    await f.platform.stop('restart');await run;assert.equal((await f.store.db.get('SELECT 1 AS ok'))?.ok,1);assert.throws(()=>f.platform.assembly,{statusCode:503});
  }else{
    prepared.resolve();release.resolve();await holding;await run;assert.equal((await f.platform.receipt(id)).step?.state,'succeeded');assert.equal((await f.platform.receipt(id)).step?.attempts,1);assert.equal(commits,1);assert.equal(calls,1);
  }
  if(mode==='stop'){
    release.resolve();await holding;await f.restart();assert.equal((await f.platform.receipt(id)).step?.state,'waiting');assert.equal((await f.platform.receipt(id)).step?.attempts,0);
    await f.install([{...base,execute:async()=>{calls++;return null;},commit:()=>{commits++;}}]);await f.platform.submission.drain([id]);assert.equal((await f.platform.receipt(id)).step?.state,'succeeded');assert.equal(commits,1);assert.equal(calls,1);
  }
});


test('actual text FileProcessing preserves its successful artifact and summary projection across quiesce',async t=>{
  const f=await fixture(t),engine=f.platform.trusted().executor,started=deferred(),release=deferred(),sources=new SourceStore(f.store),files=new FileStore(f.store,sources);
  const register=engine.register.bind(engine);let processing:FileProcessing;
  engine.register=handler=>register({...handler,execute:async(step,signal,grant)=>{const result=await handler.execute(step,signal,grant);if(handler.kind==='files.pipeline'){started.resolve();await release.promise;}return result;}});
  try{processing=new FileProcessing(testScope(t),files,undefined,undefined,{executor:engine});}finally{engine.register=register;}
  f.beforeClose(async()=>{release.resolve();await processing.close();await files.close();});
  await processing.runtime.ready;const settings={...processing.view().settings,enabled:true,summarize:false};await processing.update({revision:processing.view().revision,settings,policy:fixtureFilePolicy(settings,processing.runtime.registry)});
  await sources.register({id:'generated-processing',name:'Generated processing',kind:'local-files',deviceId:'generated-device',platform:'macos',retention:'archive'});
  const bytes=Buffer.from('Generated actual text processing artifact.'),upload=await files.begin({sourceId:'generated-processing',item:{externalId:'generated.txt',revision:'1',observedAt:'2026-11-03T01:00:00Z',title:'Generated text',kind:'file',layer:'original',text:'',mimeType:'text/plain',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});await files.part(upload.uploadId,0,bytes,()=>{});const ack=await files.commit(upload.uploadId,()=>{});
  // tick's next prepare pass is external admission and remains fenced. The
  // already-accepted pipeline transaction and its projection must still finish.
  const stoppedPump=assert.rejects(processing.tick(),{statusCode:503});await started.promise;f.platform.quiesce();release.resolve();await stoppedPump;
  const steps=(await engine.list({operationId:'file:'+ack.id})).items;assert.equal(steps.find(step=>step.kind==='files.pipeline')?.state,'succeeded');const summary=steps.find(step=>step.kind==='files.summary');assert.ok(summary);assert.equal(summary.attempts,0);assert.equal(summary.state,'waiting');assert.equal(summary.error,undefined);
  assert.equal((await files.detail(ack.id)).job.state,'succeeded');assert.match(JSON.stringify(await files.chunks(ack.id)),/Generated actual text processing artifact/);assert.equal(f.store.db.inTransaction,false);
});

test('public execution ports are frozen function-only closures with no Store or class escape',async t=>{
  const f=await fixture(t),assembly=f.platform.assembly;
  assert.equal(Object.getPrototypeOf(assembly),Object.prototype);
  assert.equal('store' in assembly,false);assert.equal(Reflect.get(assembly,'store'),undefined);
  for(const port of [assembly.executor,assembly.providerAdmission,assembly.operations]){
    assert.ok(Object.isFrozen(port));assert.equal(Object.getPrototypeOf(port),Object.prototype);
    assert.equal('store' in port,false);assert.equal(port.constructor,Object);
    for(const key of Reflect.ownKeys(port))assert.equal(typeof (port as unknown as Record<PropertyKey,unknown>)[key],'function',String(key));
    assert.throws(()=>structuredClone(port),/could not be cloned|DataCloneError/i);
  }
  assert.equal(assembly.executor.closed(),false);assert.equal(assembly.executor.sameVault(f.store),true);
  assert.equal(await assembly.executor.get('generated-missing'),undefined);assert.equal((await assembly.operations.page()).items.length,0);
  await f.platform.close();assert.equal(assembly.executor.closed(),true);await assert.rejects(async ()=>await assembly.executor.enqueue('generated:late','generated.execution',{}));
});
