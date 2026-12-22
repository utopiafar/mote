import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import type {QueryInput} from '@mote/agent';
import {ProviderFailure,type QueryResult,type OperationDetail} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {agentModelConnection} from '../src/model-authorization-host.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {authorizeFixtureModels,fixtureTopicResult} from './fixtures/model-authorization.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';

const reviewed={id:'mote.personal-memory',version:'5'};
const gate=()=>{let release!:()=>void;const promise=new Promise<void>(resolve=>release=resolve);return {promise,release};};
async function until(check:()=>boolean,tick?:()=>Promise<unknown>){const end=Date.now()+10000;while(Date.now()<end){if(check())return;await tick?.();await wait(10);}assert.fail('Generated Memory consumer did not reach its expected state');}

// Only semantic responses are generated. Owner HTTP, receipt claims, queue,
// shared Engine, private stages and publication are real.
async function fixture(t:TestContext){
 const directory=await mkdtemp(join(tmpdir(),'mote-memory-task-consumer-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-memory-consumer-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated',baseUrl:'https://generated.invalid',apiKey:'generated-unused',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const headers={authorization:'Bearer '+config.privateCredential!.token},calls:QueryInput[]=[],releases:Array<()=>void>=[],control:{hold?:(input:QueryInput)=>Promise<void>;failReview?:boolean}={};
 let node:Awaited<ReturnType<typeof buildApp>>;
 const build=()=>buildApp(config,{backgroundWorker:false,agent:{configured:true,async close(){},async query(input:QueryInput):Promise<QueryResult>{
  const topic=fixtureTopicResult(input);if(topic)return topic;
  calls.push(input);
  if(!['extract','review'].includes(input.traceContext?.phase??'')){
   if(input.question.startsWith('Generated cancelled manual batch')||input.question.startsWith('Generated retained manual batch'))await control.hold?.(input);
   return {answer:'Generated independent manual result',runId:randomUUID(),citations:[],trace:[],evidenceDependencies:{version:1,complete:true,ids:[...(input.contextEvidenceDependencies?.ids??[])]}};
  }
  const evidence=node.memories.readEvidence(input.evidenceIds!)[0],id=evidence.id;
  const value={domain:'personal',contextPriority:'standing',title:'Generated scoped preference',statement:`The generated owner prefers this prototype's explicit retry policy [${id}]`,uncertainty:'Generated claim remains limited to this source and time.',admission:{layer:'memory',reason:'Generated explicit owner preference',scope:'Generated prototype only',attribution:'user'},evidenceIds:[id],evidence:[{id,quote:evidence.ocrText.trim()}]};
  await control.hold?.(input);
  if(input.traceContext?.phase==='review'&&control.failReview)throw new ProviderFailure({category:'permanent',code:'generated_review_failure'});
  return fixtureMemoryWorkResult(input,{answer:JSON.stringify({memories:[value]}),runId:randomUUID(),citations:[{id,capturedAt:evidence.capturedAt,appName:evidence.appName,excerpt:''}],trace:[]});
 }}});
 node=await build();await node.app.ready();await authorizeFixtureModels(node);
 t.after(async()=>{for(const release of releases)release();await node.app.close();await rm(directory,{recursive:true,force:true});});
 const post=async(url:string,payload:unknown={},status=200)=>{const response=await node.app.inject({method:'POST',url,headers,payload});assert.equal(response.statusCode,status,response.body);return response.json();};
 const detail=async(id:string)=>{const response=await node.app.inject({url:'/api/operations/'+encodeURIComponent(id)+'?limit=100',headers});assert.equal(response.statusCode,200,response.body);return response.json<OperationDetail>();};
 const jobs=()=>node.memoryPipeline.list().map(job=>node.memoryPipeline.get(job.id));
 const tick=async()=>{await node.sourcePipelines.drainMemory(node.memoryPipeline,true);};
 const originals:string[]=[];
 const inputs=async(sourceIds:readonly string[]=['generated-direct','generated-reviewed'])=>{
  for(const [sourceId,recipe] of [['generated-direct',SINGLE_PASS_PERSONAL_RECIPE],['generated-reviewed',reviewed]] as const){
   if(!sourceIds.includes(sourceId))continue;
   node.sources.register({id:sourceId,name:'Generated source',kind:'custom',deviceId:'generated-device',platform:'import'});node.sourcePipelines.configure(sourceId,{settleSeconds:0});
   const selected=await node.app.inject({method:'PUT',url:'/api/memory-recipe-settings',headers,payload:{sourceId,recipes:[recipe]}});assert.equal(selected.statusCode,200,selected.body);
   const received=await node.sources.upsert(sourceId,{externalId:'generated-original',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated explicit retry preference for '+sourceId,document:{contentRole:'authored'}});originals.push(received.id);
  }
  await node.materialOrganizer.tick(10);await node.sourcePipelines.tick(10);
 };
 const dispatch=async()=>{assert.ok(await node.sourcePipelines.drainMemory(node.memoryPipeline,true)>=1);};
 const membership=(id:string)=>node.store.db.prepare('SELECT id AS step_id,active,optional,slot,generation FROM jobs WHERE operation_id=? ORDER BY id').all(id);
 const manual=(question:string)=>{const profile=node.modelSettings.select('chat');return node.batchProcessing.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question,evidenceIds:[originals[0]]}]},{kind:'manual',identities:[],connections:[agentModelConnection({kind:'profile',id:profile.id},profile.settings)]});};
 const memoryCommand=async(kind:'pause'|'resume'|'stop')=>{const current=(await node.app.inject({url:'/api/memory-spaces/default/binding',headers})).json();return post('/api/memory-spaces/default/binding/'+kind,{expectedRevision:current.revision,operationId:randomUUID()});};
 return {get node(){return node;},calls,control,originals,post,detail,jobs,tick,inputs,dispatch,membership,manual,memoryCommand,
  gate(){const value=gate();releases.push(value.release);return value;},
  count:(phase:string)=>calls.filter(input=>input.traceContext?.phase===phase).length,
  async restart(){await node.app.close();node=await build();await node.app.ready();},
 };
}

test('owner operation progress recovers real Memory jobs, preserves recipe decisions and retries only the failed review',async t=>{
 const f=await fixture(t);await f.inputs();f.control.failReview=true;await f.dispatch();
 await until(()=>f.jobs().some(job=>job.status==='failed')&&f.jobs().some(job=>job.status==='completed'),f.tick);
 const done=f.jobs().find(job=>job.status==='completed')!,failed=f.jobs().find(job=>job.status==='failed')!;
 assert.equal(done.batches[0].reviewReceipt!.decision,'not_required');assert.equal(done.batches[0].strategy!.review,null);assert.equal(f.count('planning'),0);assert.equal(f.count('extract'),2);assert.equal(f.count('review'),1);
 const progress=await f.detail('memory:'+failed.id);assert.equal(progress.operation.state,'failed');assert.equal(progress.steps.filter(step=>step.kind==='memory.batch').length,1);
 const saved={batch:f.node.store.db.prepare('SELECT json FROM memory_batches WHERE id=?').get(done.batches[0].id)!.json,phases:f.node.store.db.prepare("SELECT * FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=? ORDER BY revision").all(done.batches[0].id),membership:f.membership('memory:'+done.id)};
 assert.deepEqual(saved.phases,[],'completed batches retire private phase drafts');
 const publication=f.node.memories.get(done.memoryIds[0]);assert.equal(publication.contextPriority,'standing');assert.equal(publication.uncertainty,'Generated claim remains limited to this source and time.');
 await f.restart();await f.tick();assert.deepEqual(f.membership('memory:'+done.id),saved.membership);assert.equal((await f.detail('memory:'+failed.id)).operation.total,progress.operation.total);
 f.control.failReview=false;await f.post('/api/memory-jobs/'+failed.id+'/retry',{},202);
 await until(()=>f.jobs().every(job=>job.status==='completed'),f.tick);
 let complete=await f.detail('memory:'+failed.id);
 await until(()=>complete.operation.state==='succeeded',async()=>{complete=await f.detail('memory:'+failed.id);});
 assert.equal(complete.operation.state,'succeeded');assert.equal(f.count('extract'),2);assert.equal(f.count('review'),2,'the valid failed-job extraction is reused too');
 assert.deepEqual(f.node.store.db.prepare('SELECT json FROM memory_batches WHERE id=?').get(done.batches[0].id)!.json,saved.batch);assert.deepEqual(f.node.store.db.prepare("SELECT * FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=? ORDER BY revision").all(done.batches[0].id),saved.phases);
 assert.deepEqual(f.node.memories.get(publication.id),publication);assert.equal(f.node.memories.list().length,2);assert.equal(f.node.store.db.prepare('SELECT count(*) n FROM memory_checkpoints').get()!.n,2);
 await f.restart();await f.tick();assert.equal((await f.detail('memory:'+failed.id)).operation.total,complete.operation.total);assert.equal(f.node.memories.list().length,2);assert.equal(f.count('extract'),2);assert.equal(f.count('review'),2);
});

test('Memory cancellation and unrelated manual batch cancellation remain independent despite shared execution membership',async t=>{
 const f=await fixture(t);await f.inputs();const memory=f.gate(),manual=f.gate(),retained=f.gate();
 f.control.hold=async input=>{if(['extract','review'].includes(input.traceContext?.phase??'')){if(f.node.memoryPipeline.get(input.traceContext!.jobId!).recipes![0].id===reviewed.id)await memory.promise;}else if(input.question.startsWith('Generated retained manual batch'))await retained.promise;else await manual.promise;};
 await f.dispatch();await until(()=>f.count('extract')===2&&f.jobs().some(job=>job.status==='completed'),f.tick);
 const completed=f.jobs().find(job=>job.status==='completed')!,running=f.jobs().find(job=>job.status==='running')!,product=f.node.memories.get(completed.memoryIds[0]);
 const first=f.manual('Generated cancelled manual batch');await until(()=>f.node.batchProcessing.progress(first.id).items[0].state==='running');
 f.node.batchProcessing.cancel(first.id);manual.release();await until(()=>f.node.batchProcessing.progress(first.id).task.state==='cancelled');
 assert.equal(f.jobs().filter(job=>job.status==='running').length,1);assert.equal((await f.detail('memory:'+running.id)).operation.state,'running');
 const second=f.manual('Generated retained manual batch');await until(()=>f.node.batchProcessing.progress(second.id).items[0].state==='running');
 f.node.memoryPipeline.cancel(running.id);memory.release();retained.release();await until(()=>f.jobs().some(job=>job.status==='cancelled')&&f.node.batchProcessing.progress(second.id).task.state==='succeeded',f.tick);
 assert.equal(f.node.batchProcessing.progress(second.id).task.state,'succeeded');assert.equal(f.node.batchProcessing.result(second.id)!.answer,'Generated independent manual result');assert.equal(f.node.batchProcessing.progress(first.id).task.state,'cancelled');
 assert.notEqual((await f.detail('memory:'+running.id)).operation.state,'succeeded');assert.equal(f.node.memories.list().length,1);assert.equal(f.node.store.db.prepare('SELECT count(*) n FROM memory_checkpoints').get()!.n,1);assert.deepEqual(f.node.memories.get(product.id),product);
 const automatic=f.count('extract');await f.restart();await f.tick();assert.equal(f.jobs().filter(job=>job.status==='cancelled').length,1);assert.equal(f.node.memoryPipeline.get(completed.id).status,'completed');assert.equal(f.count('extract'),automatic);assert.equal(f.node.memories.list().length,1);assert.equal(f.node.batchProcessing.progress(second.id).task.state,'succeeded');
});

test('automatic Memory work retains pause authority while immediate stop withdraws grants and cannot revive the paused gap',async t=>{
 const f=await fixture(t);await f.inputs();const hold=f.gate();f.control.hold=async input=>{if(f.node.memoryPipeline.get(input.traceContext!.jobId!).recipes![0].id===reviewed.id)await hold.promise;};
 await f.dispatch();await until(()=>f.count('extract')===2&&f.jobs().some(job=>job.status==='completed'),f.tick);
 const running=f.jobs().find(job=>job.status==='running')!,product=f.node.memories.get(f.jobs().find(job=>job.status==='completed')!.memoryIds[0]);
 await f.memoryCommand('pause');
 const gap=await f.node.sources.upsert('generated-reviewed',{externalId:'paused-gap',revision:'1',observedAt:'2026-10-02T00:00:00Z',kind:'message',layer:'original',text:'Generated paused input',document:{contentRole:'authored'}});
 assert.ok(f.node.store.db.prepare('SELECT authorized FROM memory_input_authorizations WHERE capture_id=?').all(gap.id).every(row=>row.authorized===0));
 assert.equal(f.jobs().filter(job=>job.status==='running').length,1);assert.equal((await f.detail('memory:'+running.id)).operation.state,'running');
 await f.memoryCommand('stop');hold.release();f.control.hold=undefined;
 await until(()=>f.jobs().some(job=>job.status==='cancelled'),f.tick);assert.equal(f.node.memories.list().length,1);assert.deepEqual(f.node.memories.get(product.id),product);
 const grants=f.node.store.db.prepare('SELECT authorized,revoked_at,job_id FROM memory_input_authorizations WHERE capture_id!=?').all(gap.id);assert.ok(grants.every(row=>row.authorized===1&&row.revoked_at!==null&&row.job_id));
 await f.restart();await f.memoryCommand('resume');await f.node.materialOrganizer.tick(10);await f.node.sourcePipelines.tick(10);await f.tick();
 assert.equal(f.jobs().length,2);assert.equal(f.count('extract'),2);assert.equal(f.count('review'),0);assert.equal(f.node.memories.list().length,1);assert.notEqual((await f.detail('memory:'+running.id)).operation.state,'succeeded');
 assert.ok(f.node.store.db.prepare('SELECT authorized,job_id FROM memory_input_authorizations WHERE capture_id=?').all(gap.id).every(row=>row.authorized===0&&row.job_id===null));
});
