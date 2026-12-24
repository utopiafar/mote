import {openTestStore} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import type {ContextReader} from '@mote/agent';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionHandler} from '../src/execution-engine.js';
import {Operations} from '../src/operations.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {UsageLedger} from '../src/usage.js';
import {mountAgentView} from './fixtures/agent-view.js';
import type {AgentViewRouteDependencies} from '../src/plugins/agent-view-routes.js';
import {createActivityServices,type ActivityServicesDependencies} from '../src/plugins/activity-services.js';

const model='generated-activity-model';
async function fixture(t:TestContext,beforeClose?:()=>Promise<void>){
  const directory=mkdtempSync(join(tmpdir(),'mote-activity-services-')),store=await openTestStore(directory),engine=new ExecutionEngine(store),operations=new Operations(store);
  const diagnostics=new ServerDiagnostics({directory,enabled:false});
  t.after(async()=>{await beforeClose?.();await diagnostics.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  return {store,engine,operations,diagnostics};
}
function dependencies(f:Awaited<ReturnType<typeof fixture>>):ActivityServicesDependencies{
  return {store:f.store,operations:f.operations,isCollector:()=>false};
}
function viewDependencies(f:Awaited<ReturnType<typeof fixture>>):AgentViewRouteDependencies{return {
  archiveReader:{} as unknown as ContextReader,
  diagnostics:f.diagnostics,
  evidenceReader:{artifact:async()=>undefined},
};}

test('stop, restart and close gate Activity routes cleanly without mounting retired automatic-activity endpoints',async t=>{
  const f=await fixture(t),service=createActivityServices(dependencies(f));
  service.prepare();service.start();service.start();
  const app=Fastify();app.setErrorHandler<Error>((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));t.after(()=>app.close());
  service.routes(app);const view=await mountAgentView(app,viewDependencies(f));await app.ready();
  assert.equal((await app.inject({url:'/api/work-activity'})).statusCode,200);
  assert.equal((await app.inject({url:'/api/processing/activity'})).statusCode,404,'retired automatic-activity route is no longer mounted');
  assert.equal((await app.inject({url:'/api/agent-view/runs'})).statusCode,200,'the Agent view has its own read-only route owner');
  assert.equal((await f.store.db.get("SELECT count(*) n FROM pg_trigger WHERE NOT tgisinternal AND starts_with(tgname,'activity_memory_')"))!.n,0,'Activity projection installs no temporary or permanent triggers');
  service.quiesce('shutdown');
  assert.equal((await app.inject({url:'/api/work-activity'})).statusCode,503);
  assert.equal((await app.inject({url:'/api/agent-view/runs'})).statusCode,200,'stopping Activity leaves the independent Agent view usable');
  await view.stop();assert.equal((await app.inject({url:'/api/agent-view/runs'})).statusCode,503,'the read-only view still has its own activation fence');
  await service.stop('disabled');
  assert.throws(()=>service.activity,{statusCode:503});
  service.start();
  assert.equal((await app.inject({url:'/api/work-activity'})).statusCode,200,'the same route table resumes without remounting');
  assert.equal((await app.inject({url:'/api/agent-view/runs'})).statusCode,503,'restarting Activity cannot re-enable the Agent view');
  await view.start();assert.equal((await app.inject({url:'/api/agent-view/runs'})).statusCode,200);
  const firstClose=service.close(),secondClose=service.close(),disposed=service.dispose() as Promise<void>;
  assert.equal(secondClose,firstClose);assert.equal(disposed,firstClose);
  await firstClose;
  assert.equal((await app.inject({url:'/api/work-activity'})).statusCode,503,'disposing the activation fences the mounted route');
  assert.throws(()=>service.activity,{statusCode:503});
  assert.throws(()=>service.start(),{statusCode:503});
});

test('the activity projection reads the exact operation, attempt and usage receipts produced for the same work',async t=>{
  const f=await fixture(t),service=createActivityServices(dependencies(f)),startedAt=Date.now();
  service.prepare();service.start();
  let executions=0;
  const handler:ExecutionHandler={kind:'fixture.processing',pool:'fixture.processing',concurrency:()=>1,policy:{timeoutMs:null,maxAttempts:2,maxRecoveryWindowMs:null},validate:()=>true,
    execute:async()=>{executions++;if(executions===1)throw new ExecutionFailure('transient','fixture_retry');return {generated:true};},commit:()=>{},classify:error=>error instanceof ExecutionFailure?error:new ExecutionFailure('permanent','fixture_failed')};
  f.engine.register(handler);
  const operationId='workflow:generated-operation',stepId=await f.engine.enqueue(operationId,'fixture.processing',{jobId:'generated-job'});
  await f.engine.drain([stepId]);
  assert.equal((await f.engine.get(stepId))!.attempts,1);
  await f.store.db.run('UPDATE jobs SET available_at=0 WHERE id=$1', [stepId]);
  await f.engine.drain([stepId]);
  const step=(await f.engine.get(stepId))!;
  assert.equal(step.state,'succeeded');assert.equal(step.attempts,2);
  const operation=await f.operations.detail(operationId,0,5);
  assert.equal(operation.operation.id,operationId);assert.equal(operation.steps[0]?.attempts,2);
  const activity=await service.activity.detail(operationId);
  assert.equal(activity.id,operation.operation.id);
  assert.equal(activity.kind,operation.operation.kind);
  assert.equal(activity.state,'completed');
  assert.deepEqual(activity.technical.operationIds,[operation.operation.id]);
  assert.equal(activity.createdAt,new Date(operation.operation.createdAt).toISOString());
  assert.equal(activity.updatedAt,new Date(operation.operation.updatedAt).toISOString());
  assert.ok(Date.parse(activity.createdAt)>=startedAt-1000&&Date.parse(activity.updatedAt)>=Date.parse(activity.createdAt));
  const usage=new UsageLedger(f.store),meter=usage.start('generated-provider',model,'fixture',{operationId:operation.operation.id,agentId:'fixture',moduleId:'fixture',skillId:null});
  await meter.update({requests:1,reportedRequests:1,inputTokens:3,outputTokens:2,totalTokens:5,cacheReadTokens:0,cacheWriteTokens:0});
  const receipt=await meter.finish('completed'),measured=await usage.operation(activity.technical.operationIds[0],activity.createdAt,activity.updatedAt);
  assert.equal(measured.items.length,1);
  assert.equal(measured.items[0]?.id,receipt.id);
  assert.equal(measured.items[0]?.attribution?.operationId,activity.technical.operationIds[0]);
  assert.equal(measured.modelDurationMs,receipt.durationMs);
  await service.close();
});

test('the Agent view reads only actual execution traces with status, time, metering and complete pagination',async t=>{
  const f=await fixture(t),directory=mkdtempSync(join(tmpdir(),'mote-agent-view-services-'));
  const diagnostics=new ServerDiagnostics({directory,traceEnabled:true});
  t.after(async()=>{await diagnostics.close();rmSync(directory,{recursive:true,force:true});});
  await diagnostics.init();
  const app=Fastify();app.setErrorHandler<Error>((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));
  t.after(()=>app.close());await mountAgentView(app,{...viewDependencies(f),diagnostics});await app.ready();
  // A declared execution step that has not run is not a recorded Agent run.
  f.engine.register({kind:'fixture.declared',pool:'fixture.declared',concurrency:()=>1,validate:()=>true,execute:async()=>({generated:true}),commit:()=>{}});
  await f.engine.enqueue('workflow:generated-declared','fixture.declared',{generated:true});
  assert.deepEqual((await app.inject({url:'/api/agent-view/runs'})).json().items,[]);
  // The real execution emits the same trace shape the query assembly forwards.
  const runId=randomUUID();
  f.engine.register({kind:'fixture.agent-view',pool:'fixture.agent-view',concurrency:()=>1,validate:()=>true,execute:async()=>{
    diagnostics.agentTrace({type:'run.started',runId,payload:{model:'generated-model',provider:'generated-provider'}});
    for(let index=0;index<100;index++)diagnostics.agentTrace({type:'tool.completed',runId,tool:'evidence',status:'succeeded',durationMs:index,payload:{index,text:'x'.repeat(450)}});
    diagnostics.agentTrace({type:'model.completed',runId,status:'succeeded',durationMs:42.5,payload:{response:'Generated answer'}});
    diagnostics.agentTrace({type:'run.completed',runId,status:'succeeded',payload:{citations:[]}});
    diagnostics.record('queue.snapshot',{queueDepth:0});
    return {generated:true};
  },commit:()=>{}});
  const stepId=await f.engine.enqueue('query:generated-agent-view','fixture.agent-view',{generated:true});
  await f.engine.drain([stepId]);
  const runsResponse=await app.inject({url:'/api/agent-view/runs'});assert.equal(runsResponse.statusCode,200,runsResponse.body);
  const runs=runsResponse.json();
  assert.deepEqual(runs.items.map((run:{runId:string})=>run.runId),[runId],'only the executed run is listed, not the waiting step');
  assert.match(runs.items[0].at,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(runs.items[0].firstSeq>0);assert.equal(runs.recording.enabled,true);
  type Event={seq:number;at:string;trace:{type:string;status?:string;durationMs?:number}};
  const seen:Event[]=[];let afterSeq=0,pages=0;
  for(let page=0;page<5;page++){
    const response=await app.inject({url:'/api/agent-view/events?runId='+encodeURIComponent(runId)+'&afterSeq='+afterSeq});assert.equal(response.statusCode,200,response.body);
    const body=response.json() as {items:Event[];nextSeq:number;hasMore:boolean};seen.push(...body.items);pages++;
    if(!body.hasMore)break;assert.ok(body.nextSeq>afterSeq);afterSeq=body.nextSeq;
  }
  assert.ok(pages>1,'the retained run spans more than one bounded page');
  assert.equal(seen.length,103,'every actual trace event is reachable across bounded pages');
  assert.equal(new Set(seen.map(event=>event.seq)).size,103);
  assert.deepEqual(seen.map(event=>event.seq),[...seen.map(event=>event.seq)].sort((a,b)=>a-b));
  assert.ok(seen.every(event=>/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(event.at)));
  const modelEvent=seen.find(event=>event.trace.type==='model.completed')!;
  assert.equal(modelEvent.trace.status,'succeeded');assert.equal(modelEvent.trace.durationMs,42.5);
  assert.equal(seen.find(event=>event.trace.type==='run.completed')!.trace.status,'succeeded');
  assert.equal((await app.inject({url:'/api/agent-view/events?afterSeq=-1'})).statusCode,400,'invalid pagination is a visible error branch');
});
