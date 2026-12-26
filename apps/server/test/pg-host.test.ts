import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import Fastify from 'fastify';
import {createTestScope} from './fixtures/plugin-scope.js';
import {EvidenceStore} from '../src/evidence-store.js';
import {IngressService} from '../src/ingress.js';
import {MaterialStore} from '../src/materials.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {createServerLifecycle} from '../src/assembly/lifecycle.js';
import {executionSettingsSchema} from '../src/execution-settings.js';
import {createVaultPlatformAssembly} from '../src/plugins/vault-platform.js';
import {createAuthorizationPlatform} from '../src/plugins/authorization-platform.js';
import {createExecutionPlatform} from '../src/plugins/execution-platform.js';
import {createImportServices} from '../src/plugins/import-services.js';
import {registerModelAuthorizationRoutes} from '../src/plugins/model-authorization-routes.js';
import {ImportIntakeRegistry,installImportIntake} from '../src/import-intake.js';

async function activate(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-host-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  const close:Array<()=>unknown>=[];
  t.after(async()=>{
    try{for(const dispose of close.reverse())await dispose();}
    finally{await store.close();await rm(dir,{recursive:true,force:true});}
  });
  const vault=createVaultPlatformAssembly({dataDir:dir},{store});
  close.push(vault.close);
  await vault.prepare();
  const sources=new SourceStore(store),files=new FileStore(store,sources),materials=new MaterialStore(store);
  close.push(()=>files.close());
  const ownerToken=randomUUID();
  const auth=createAuthorizationPlatform({ownerToken},{vault,availableModelConnections:()=>[]});
  close.push(auth.close);
  await auth.prepare();
  auth.bindRepositories({sources,files,materials,ingress:new IngressService(store,sources,files)});
  await auth.start();
  const {modelAuthorization}=auth.trusted();
  const execution=createExecutionPlatform({vault,modelAuthorization,settings:{execution:()=>executionSettingsSchema.parse({})}});
  close.push(execution.close);
  await execution.prepare();
  execution.start();
  return {vault,store,sources,files,modelAuthorization,execution,close,auth,ownerToken};
}

test('trusted host scope awaits grant and handler commits before returning a serializable execution receipt',async t=>{
  const {execution,store,close}=await activate(t);
  const root=createTestScope();
  close.push(root.close);
  const handlers=execution.handlersForAssembly(root.scope);
  const entered=Promise.withResolvers<void>(),proceed=Promise.withResolvers<void>();
  handlers.register({kind:'generated.host',pool:'generated.host',concurrency:()=>1,validate:()=>true,
    execute:async(_step,_signal,grant)=>{await grant.assert();return grant.commit(async()=>1);},
    commit:async(_step,value)=>{
      assert.equal(value,1);
      entered.resolve();await proceed.promise;
      await store.db.run("INSERT INTO runtime_state(key,value) VALUES('generated-test-result','done')");
    }});
  const id=await execution.submission.enqueue('generated-operation','generated.host',{});
  const work=execution.submission.drain([id]);
  await entered.promise;
  try{
    assert.equal((await execution.submission.get(id))?.state,'running');
    assert.equal(await store.db.get("SELECT 1 FROM runtime_state WHERE key='generated-test-result'"),undefined);
  }finally{proceed.resolve();}
  await work;
  const receipt=structuredClone(await execution.receipt(id));
  assert.equal(receipt.step?.state,'succeeded');
  assert.equal((await store.db.get("SELECT value FROM runtime_state WHERE key='generated-test-result'"))?.value,'done');
  assert.equal('db' in execution.assembly.executor,false);
  await root.close();
  assert.throws(()=>execution.submission.enqueue('generated-operation','generated.host',{}),{statusCode:503});
});

test('Fastify import and owner routes share real PostgreSQL vault, authorization and execution services',async t=>{
  const {vault,store,sources,files,modelAuthorization,execution,close}=await activate(t);
  const app=Fastify(),intake=new ImportIntakeRegistry();
  const diagnostics=new ServerDiagnostics({directory:store.directory,enabled:false});
  close.push(()=>diagnostics.close(),installImportIntake(intake));
  const services=createImportServices({store,diagnostics,lifecycle:createServerLifecycle(),archivedFiles:vault.archivedFiles,
    sources,executor:execution.trusted().executor,processing:{runtime:{intake}},files,modelAuthorization,
    availableModelConnections:()=>[],evidenceReader:new EvidenceReader(store,sources,files)},
    {prepare:async()=>{throw Error('unexpected parser call');},close:async()=>{}});
  close.push(services.close,()=>app.close());
  await services.prepare();
  services.routes(app,()=>new AbortController().signal);
  registerModelAuthorizationRoutes(app,modelAuthorization,()=>undefined);
  await services.start();
  const owner=await app.inject({method:'GET',url:'/api/model-authorization'});
  assert.equal(owner.statusCode,200,owner.body);
  assert.equal(owner.json().authorization.state,'on');
  const requestId=randomUUID();
  const job=await app.inject({method:'POST',url:'/api/imports',payload:{requestId,processing:'automatic',
    files:[{name:'generated.txt',dataBase64:Buffer.from('Generated host input').toString('base64')}]}});
  assert.equal(job.statusCode,202,job.body);
  assert.equal(job.json().id,requestId);
  await services.importTasks.get(requestId);
  const list=await app.inject({method:'GET',url:'/api/imports'});
  assert.equal(list.statusCode,200,list.body);
  const [item]=list.json().items;
  assert.equal(item.status,'completed',item.error);
  assert.equal(item.progress.imported,1);
  assert.equal('workspace' in item,false);
  const content=await app.inject({method:'GET',url:'/api/archived-files/'+item.files[0].id+'/content'});
  assert.equal(content.statusCode,200,content.body);
  assert.equal(content.body,'Generated host input');
  await services.quiesce('disabled');
  assert.equal((await app.inject({method:'POST',url:'/api/imports',payload:{}})).statusCode,503);
  await services.stop('disabled');
  assert.equal((await app.inject({method:'GET',url:'/api/imports'})).statusCode,503);
  await services.start();
  assert.equal((await app.inject({method:'GET',url:'/api/imports/'+requestId})).json().status,'completed');
  const next=await services.imports.create({processing:'automatic',files:[{name:'second.txt',dataBase64:Buffer.from('Generated reactivation').toString('base64')}]});
  assert.equal((await services.imports.prepare(next.id)).status,'completed');
});

test('host source admission rechecks pause and request lifetime when a write resumes',async t=>{
  const {auth,sources,ownerToken}=await activate(t);
  const sourceId='generated';
  await sources.register({id:sourceId,name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  const item={externalId:'ref',revision:'1',observedAt:'2026-09-16T00:00:00Z',kind:'message',layer:'original',text:'Generated original'};
  const bind=()=>auth.bindRequest({authorization:'Bearer '+ownerToken,method:'PUT',route:'/api/sources/:id/items',params:{id:sourceId}});
  const request=bind();
  const result=await auth.withSource(request,sourceId,item,()=>auth.sourceIntake.sourceItem(sourceId,item,auth.commits.capture()));
  assert.equal(result.duplicate,false);
  const next={...item,revision:'2',text:'Generated update'};
  const paused=auth.withSource(request,sourceId,next,async()=>{
    const permit=auth.commits.capture();
    await sources.update(sourceId,{enabled:false});
    return auth.sourceIntake.sourceItem(sourceId,next,permit);
  });
  await assert.rejects(paused);
  assert.equal(await sources.getItem(sourceId,item.externalId),undefined);
  await sources.update(sourceId,{enabled:true});
  assert.equal((await sources.getItem(sourceId,item.externalId))?.captureId,result.id);
  await assert.rejects(auth.withSource(request,sourceId,next,async()=>{
    const permit=auth.commits.capture();
    auth.releaseRequest(request);
    return auth.sourceIntake.sourceItem(sourceId,next,permit);
  }));
  assert.equal((await sources.getItem(sourceId,item.externalId))?.captureId,result.id);
});

test('host operation readers retain shared steps across parent cursors and report committed waiting reasons',async t=>{
  const {execution,store}=await activate(t);
  const {linkOperationParent,publishStepOperationChanges}=await import('../src/operation-projection.js');
  const {operations}=execution.assembly;
  const initial=await operations.page();
  await store.db.transaction(async tx=>{
    await tx.run(`INSERT INTO jobs(id,operation_id,kind,state,error,created_at,depends_on) VALUES
      ('one','file:same','file-step.generated','blocked','processor_response_unknown',1,'[]'),
      ('two','file:same','file-step.generated','succeeded',NULL,1,'["one"]'),
      ('three','file:another','file-step.generated','succeeded',NULL,1,'[]')`);
    await linkOperationParent(store,'workflow:parent','file:same');
    await publishStepOperationChanges(store.db,'one');
  });
  const ids:string[]=[];
  let cursor:number|undefined;
  do{
    const page=await operations.page({cursor,limit:1});
    assert.ok(page.counts);
    assert.equal(page.counts.attention,2);
    assert.equal(page.counts.completed,1);
    ids.push(...page.items.map(row=>row.id));
    cursor=page.nextCursor??undefined;
  }while(cursor!==undefined&&ids.length<4);
  assert.deepEqual(ids.sort(),['file:another','file:same','workflow:parent']);
  const {ActivityProjection}=await import('../src/activity.js');
  const activity=new ActivityProjection(store,execution.trusted().operations);
  const active=await activity.page({state:'attention',limit:1});
  assert.equal(active.items.length,1);
  assert.ok(active.counts);
  assert.equal(active.counts.attention,2);
  assert.equal(active.nextCursor,1);
  const next=await activity.page({state:'attention',limit:1,cursor:1});
  assert.notEqual(next.items[0].id,active.items[0].id);
  assert.equal((await activity.detail('file:same')).state,'needs_input');
  assert.equal((await activity.traceSubjectItem('generated')).stages.length,5);
  activity.close();
  const scope=await operations.page({kind:'file',group:'attention'});
  assert.equal(scope.items.length,1);
  assert.equal(scope.items[0]?.waitingReason,'processor_response_unknown');
  const first=await operations.detail('workflow:parent',0,1);
  assert.equal(first.operation.total,2);
  assert.equal(first.steps[0]?.id,'one');
  assert.ok(first.nextCursor);
  const second=await operations.detail('workflow:parent',first.nextCursor,1);
  assert.deepEqual(second.steps[0]?.dependencies,['one']);
  assert.equal(second.nextCursor,null);
  assert.ok((await operations.changes(initial.changeCursor)).ids.includes('workflow:parent'));
});

test('maintenance awaits sweep, aggregate and measurement and closes a borrowed PostgreSQL profile cleanly',async t=>{
  const {store}=await activate(t);
  const {MaintenanceWorker}=await import('../src/maintenance.js');
  const calls:string[]=[];
  const sweep=store.sweep.bind(store),aggregate=store.archive.aggregate.bind(store.archive);
  store.sweep=async()=>{const result=await sweep();calls.push('swept');return result;};
  store.archive.aggregate=async(...args)=>{const result=await aggregate(...args);calls.push('aggregated');return result;};
  const loop=new MaintenanceWorker(store);
  try{
    const end=Date.now()+3000;
    while(loop.snapshot().status==='starting'&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(loop.snapshot().status,'ready');
    assert.deepEqual(calls,['swept','aggregated']);
  }finally{await loop.close();}
  assert.equal((await store.db.get('SELECT 1 n'))?.n,1);
});

test('usage recovery marks interrupted counters incomplete and ordered samples settle within the consumer lease',async t=>{
  const {store,vault,close}=await activate(t);
  const owner=createTestScope(),consumer=createTestScope();
  close.push(owner.close,consumer.close);
  const createdAt=new Date().toISOString();
  const tokens={measurement:'thread_cumulative' as const,complete:true,requests:1,reportedRequests:1,inputTokens:5,outputTokens:7,totalTokens:12,cacheReadTokens:0,cacheWriteTokens:0};
  await store.db.run("INSERT INTO model_usage(id,json) VALUES('interrupted',$1)",[{id:'interrupted',createdAt,status:'running',
    provider:'generated',model:'generated',attribution:{operationId:'older'},tokens,durationMs:100,estimatedCost:1}]);
  const usage=vault.usageForAssembly(owner.scope,consumer.scope);
  const earlier=await usage.operation('older');
  assert.equal(earlier.items[0]?.status,'failed');
  assert.equal(earlier.items[0]?.tokens?.complete,false);
  assert.equal(earlier.items[0]?.estimatedCost,null);
  const meter=usage.start('generated','generated','query',{operationId:'current',agentId:'query',moduleId:'query',skillId:null});
  const pending=meter.update(tokens);
  const final=await meter.finish('completed');
  await pending;
  assert.equal(final.tokens?.totalTokens,12);
  assert.equal((await usage.operation('current')).total.completed,1);
  const waiting=usage.start('generated','generated','query',{operationId:'waiting',agentId:'query',moduleId:'query',skillId:null});
  await waiting.discard();
  assert.equal((await usage.operation('waiting')).items.length,0);
  await consumer.close();
  assert.throws(()=>usage.start('generated','generated','query'),{statusCode:503});
});

import {UsageStatistics} from '../src/usage-statistics.js';
import {hostTerminal} from './fixtures/host-run.js';
import {captureSchema} from '@mote/shared';
import {Conversations} from '../src/conversations.js';

test('usage statistics preserve civil-day boundaries, tied cursors, interrupted attempts and terminal retry outcomes',async t=>{
  const {store}=await activate(t);
  let now=Date.parse('2026-10-29T12:00:00Z');
  const statistics=new UsageStatistics(store,()=>now);
  await statistics.initialize();
  const at='2026-10-29T16:00:00.000Z';
  now=Date.parse(at);
  const runId=randomUUID(),id=randomUUID(),interrupted=randomUUID();
  const start={kind:'started' as const,runId,attemptId:'first-attempt',tool:'search_context'};
  statistics.observeTool({...start,id});
  statistics.observeTool({...start,id});
  statistics.observeTool({kind:'finished',id,result:'failed',reason:'invalid_tool_arguments',durationMs:19});
  statistics.observeTool({kind:'finished',id,result:'completed',durationMs:21});
  hostTerminal({onHostRunEvent:event=>statistics.observeRun(event)},'completed',runId);
  statistics.observeTool({...start,id:interrupted,tool:'evidence'});
  for(const capturedAt of [at,'2026-10-29T15:59:59.999Z']){
    await store.ingest(captureSchema.parse({id:randomUUID(),capturedAt,platform:'import',source:'note',
      deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Generated body'}));
  }
  await new Conversations(store).appendFailure(undefined,{question:'Generated'},{code:'generated_failure',message:'Generated'});
  await store.db.run("UPDATE conversation_turns SET json=jsonb_set(json,'{createdAt}',to_jsonb($1::text))",[at]);
  const range={from:'2026-10-30',to:'2026-10-30',timeZone:'Asia/Shanghai'};
  const {total}=await statistics.summary(range);
  assert.equal(total.captures.other,1);
  assert.equal(total.turns,1);
  assert.equal(total.turnFailures,1);
  assert.deepEqual(total.toolCalls,{value:2,partial:false});
  assert.deepEqual(total.toolFailures,{value:1,partial:true});
  const restarted=new UsageStatistics(store,()=>now);
  await restarted.initialize();
  const failures=await restarted.failures(range,{kind:'tool',limit:1});
  assert.deepEqual(failures.items,[{kind:'tool',id,at,tool:'search_context',reason:'invalid_tool_arguments',retry:'completed'}]);
  assert.equal((await restarted.failures(range,{kind:'turn',limit:2})).items[0]?.reason,'generated_failure');
  assert.equal((await restarted.failures(range,{kind:'processing',limit:2})).items.length,0);
  const page=await restarted.day(range.from,range.timeZone,{limit:2});
  assert.ok(page.nextCursor);
  const next=await restarted.day(range.from,range.timeZone,{limit:2,cursor:JSON.parse(Buffer.from(page.nextCursor,'base64url').toString())});
  assert.equal(next.nextCursor,null);
  const rows=[...page.items,...next.items];
  assert.equal(new Set(rows.map(row=>row.id)).size,4);
  assert.ok(rows.some(row=>row.kind==='tool'&&row.id===interrupted&&row.state==='unknown'));
  assert.ok(rows.some(row=>row.kind==='tool'&&row.id===id&&row.durationMs===19));
  assert.equal(JSON.stringify(rows).includes('Generated body'),false);
});
