import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {AgentResponseError,AgentTimeoutError,parseAnswer,validateHostOutput} from '@mote/agent';
import {buildApp} from '../src/app.js';
import {lockEvidence} from '../src/pg-evidence.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {TOPIC_CLASSIFICATION_INSTRUCTION} from '../src/automatic-topics.js';
import {planGeneratedMemory,generatedMemoryOutput} from './fixtures/memory-planning.js';
async function fixture(t:TestContext){
 const directory=await mkdtemp(join(tmpdir(),'mote-topics-host-')),token='generated-topic-owner',headers={authorization:'Bearer '+token};
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let holdMemoryReview=false,interruptible=false,calls=0,checkTopicValidation=false,validatedTopics=0,hold:Promise<void>|undefined,entered:()=>void=()=>{},release:()=>void=()=>{};
 const topicFailures:Error[]=[];
 let phaseCalls=0;
 const dependencies:NonNullable<Parameters<typeof buildApp>[1]>={backgroundWorker:false,createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
  if(input.question.startsWith(TOPIC_CLASSIFICATION_INSTRUCTION)){
   calls++;const records=JSON.parse(input.question.slice(TOPIC_CLASSIFICATION_INSTRUCTION.length+1));entered();
   if(hold&&interruptible)await Promise.race([hold,new Promise<void>((_resolve,reject)=>{if(input.signal?.aborted)reject(input.signal.reason);else input.signal?.addEventListener('abort',()=>reject(input.signal!.reason),{once:true});})]);else await hold;
   input.assertContextAuthority?.();
   const failure=topicFailures.shift();if(failure)throw failure;
   const answer={answer:JSON.stringify({trees:[{id:'generated',label:'Generated quiet work',nodes:[{id:'focus',label:'Focused mornings',memoryIds:records.map((record:any)=>record.id)}]}]}),citations:[],trace:[],runId:randomUUID()};
   if(checkTopicValidation){
    const parseWire=(raw:string)=>parseAnswer(raw,new Map(),{allowBareStructuredAnswer:input.structuredAnswer?.allowBare===true&&Boolean(input.validateOutput)});
    const direct=parseWire(answer.answer);
    const wrapped=parseWire(JSON.stringify({answer:answer.answer,citationIds:[]}));
    assert.equal(direct.answer,answer.answer);
    assert.deepEqual(direct,wrapped);
    assert.equal(input.responseMode,'other');
    const invalid={...answer,answer:JSON.stringify({trees:[{id:'generated',label:'Generated navigation',nodes:[{id:'empty',label:'Empty generated node',memoryIds:[]}]}]})};
    await assert.rejects(validateHostOutput(input,invalid),error=>error instanceof AgentResponseError&&error.reason==='host_validation');
    const unknownMemory={...answer,answer:JSON.stringify({trees:[{id:'generated',label:'Generated navigation',nodes:[{id:'unknown',label:'Unknown generated member',memoryIds:[randomUUID()]}]}]})};
    await assert.rejects(validateHostOutput(input,unknownMemory),error=>error instanceof AgentResponseError&&error.reason==='host_validation');
    const accepted={...answer,...direct};
    await validateHostOutput(input,accepted);validatedTopics++;
    return accepted;
   }
   return answer;
  }
  if(await planGeneratedMemory(input))return {answer:'Generated plan submitted.',citations:[],trace:[],runId:randomUUID()};
  if(input.traceContext?.phase==='extract'||input.traceContext?.phase==='review')phaseCalls++;
  if(holdMemoryReview&&input.traceContext?.phase==='review'){entered();await hold;}
  const records=await reader.evidence({ids:input.evidenceIds??[]}),record=records.find(record=>record.ocrText.includes('quiet mornings'));assert.ok(record);
  const candidate={domain:'personal',title:'Generated focus',statement:`The generated owner prefers quiet mornings [${record.id}]`,uncertainty:'Generated fixture only',admission:{layer:'memory',reason:'Explicit generated preference',scope:'Generated fixture',attribution:'user'},evidenceIds:[record.id],evidence:[{id:record.id,quote:'I prefer quiet mornings.'}]};
  return {answer:generatedMemoryOutput(input,[candidate]),citations:[{id:record.id,capturedAt:record.capturedAt,appName:record.appName,excerpt:''}],trace:[],runId:randomUUID()};
 }})};
 let node=await buildApp(config,dependencies);await node.app.ready();
 t.after(async()=>{release();await node.app.close();await rm(directory,{recursive:true,force:true});});
 const command=async(action:'on'|'off'|'stop')=>{const view=(await node.app.inject({url:'/api/model-authorization',headers})).json();const result=await node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers,payload:{revision:view.authorization.revision,operationId:randomUUID(),action}});assert.equal(result.statusCode,200,result.body);};
 await node.sources.register({id:'generated-topics',name:'Generated topics',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'});
 await node.memoryRecipeSettings.configure({sourceId:'generated-topics',recipes:[{id:'mote.personal-memory',version:'5'}]});
 return {get node(){return node;},headers,command,get calls(){return calls;},get validatedTopics(){return validatedTopics;},checkTopicValidation(){checkTopicValidation=true;},failNextTopic(error:Error){topicFailures.push(error);},hold(canInterrupt=false,memoryReview=false){interruptible=canInterrupt;holdMemoryReview=memoryReview;let notify!:()=>void;const started=new Promise<void>(resolve=>notify=resolve);entered=notify;hold=new Promise<void>(resolve=>release=resolve);return {started,release};},
 async intake(){await node.sources.upsert('generated-topics',{externalId:randomUUID(),revision:'1',observedAt:new Date().toISOString(),kind:'message',layer:'original',text:'I prefer quiet mornings.'});await node.materialOrganizer.tick(100);await node.sourcePipelines.tick(100);await node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{ready_at}',to_jsonb(0)) WHERE kind='material_memory_request'");await node.sourcePipelines.drainMemory(node.memoryPipeline,true,100);const job=(await node.memoryPipeline.list())[0];assert.ok(job);return node.memoryPipeline.run(job.id);},
 async settle(){for(let i=0;i<10;i++){await node.executor.tick();const ids=(await node.store.db.all("SELECT id FROM jobs WHERE kind='memory.topics'")).map(row=>String(row.id));await node.executor.drain(ids);if((await Promise.all(ids.map(async id=>!['running','waiting'].includes((await node.executor.get(id))!.state)))).every(Boolean))break;}},
 get phaseCalls(){return phaseCalls;},
 async restart(){await node.app.close();node=await buildApp(config,dependencies);await node.app.ready();},
 };
}

test('actual fresh Memory publication schedules durable topics under its original admission exactly once',async t=>{
 const f=await fixture(t);await f.command('on');const done=await f.intake();assert.equal(done.status,'completed',JSON.stringify(done));await f.settle();assert.equal(f.calls,1,JSON.stringify({steps:await f.node.store.db.all("SELECT id,kind,state,error,input FROM jobs WHERE kind IN ('memory.topics','memory.batch')"),memories:(await f.node.memories.list()).map(row=>({id:row.id,status:row.status}))}));
 const step=(await f.node.store.db.get("SELECT id,input FROM jobs WHERE kind='memory.topics'"))!;assert.ok(step);
 const parent=(step.input as {parentId:string}).parentId;
 assert.equal(await f.node.modelAuthorization.stepAuthority(String(step.id)),await f.node.modelAuthorization.stepAuthority(parent));
 const before=(await f.node.memories.list()).length;
 const catalog=await f.node.app.inject({url:'/api/context-trees',headers:f.headers});assert.equal(catalog.statusCode,200,catalog.body);assert.match(catalog.body,/Generated quiet work/);
 await f.restart();await f.settle();assert.equal(f.calls,1);assert.equal((await f.node.memories.list()).length,before);
 assert.match((await f.node.app.inject({url:'/api/context-trees',headers:f.headers})).body,/Generated quiet work/);
});

test('Memory publication leaves the operation journal available while waiting to link topics',async t=>{
 const f=await fixture(t);await f.command('on');
 const review=f.hold(false,true);
 let finished=false;
 const publication=f.intake().finally(()=>{finished=true;});
 await review.started;
 // A concurrent membership writer takes the tree first and needs the journal
 // to finish. Probe its second lock without provoking a random deadlock victim.
 const journal=await f.node.store.db.transaction(async tx=>{
  await lockEvidence(tx,['operation-tree']);
  review.release();
  await t.waitFor(async()=>assert.ok(finished||await tx.get(`SELECT 1 FROM pg_locks
    WHERE locktype='advisory' AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)),{timeout:5000});
  return tx.get("SELECT name FROM change_sequences WHERE name='operation_changes' FOR UPDATE SKIP LOCKED");
 },{maxRetries:0});
 const job=await publication;await f.settle();
 assert.equal(job.status,'completed');
 assert.equal(job.memoryIds.length,1);
 assert.equal(f.calls,1);
 assert.ok(journal,'the Memory transaction held the operation journal while waiting for the operation tree');
});

test('scoped Memory retry after a publication conflict reuses saved phases and publishes once',async t=>{
 const f=await fixture(t);await f.command('on');
 const {memories,store}=f.node,extract=memories.extract.bind(memories);
 let writes=0;
 t.mock.method(memories,'extract',async (...args:Parameters<typeof extract>)=>{
  const result=await extract(...args);
  if(args[2]?.onSaved){
   writes++;
   await store.db.exec("DO $$ BEGIN RAISE EXCEPTION 'generated SQL canary' USING ERRCODE='40P01'; END $$");
  }
  return result;
 });
 const failed=await f.intake(),[batch]=failed.batches,phases=f.phaseCalls;
 assert.equal(writes,1);assert.ok(phases>0);assert.equal(f.calls,0);
 assert.equal(batch.status,'failed');assert.equal(batch.errorCode,'memory_publication_failed');
 assert.equal(batch.failureReceipt?.causeCode,'40P01');
 assert.doesNotMatch(JSON.stringify(batch.failureReceipt),/generated SQL canary/);
 assert.equal((await memories.list()).length,0);
 await f.restart();
 const response=await f.node.app.inject({method:'POST',url:'/api/memory-jobs/'+failed.id+'/retry',headers:f.headers,payload:{batchId:batch.id}});
 assert.equal(response.statusCode,202);
 await t.waitFor(async()=>assert.equal((await f.node.memoryPipeline.get(failed.id)).status,'completed'),{timeout:5000});
 await f.settle();
 assert.equal(f.phaseCalls,phases);assert.equal(f.calls,1);
 assert.equal((await f.node.memories.list()).length,1);
});

test('bare and wrapped topic output reach Agent validation before a corrected classification publishes',async t=>{
 const f=await fixture(t);f.checkTopicValidation();await f.command('on');
 const done=await f.intake();assert.equal(done.status,'completed');await f.settle();
 assert.equal(f.validatedTopics,1,'invalid topic structure and membership must be rejected within the model conversation');
 assert.equal(f.calls,1,'output repair must not require a new topic operation');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,1);
 assert.ok((await f.node.memories.list()).length>0,'topic validation preserves published Memory');
 assert.match((await f.node.app.inject({url:'/api/context-trees',headers:f.headers})).body,/Generated quiet work/);
});

for(const typed of [true,false])test(`topic failure receipt distinguishes ${typed?'typed host validation':'untyped failure'} without storing prose`,async t=>{
 const f=await fixture(t),detail='host_validation generated diagnostic canary';
 f.failNextTopic(typed?new AgentResponseError(detail,'host_validation'):new Error(detail));
 await f.command('on');
 const job=await f.intake();await f.settle();
 assert.equal(job.status,'completed');
 const [step]=(await f.node.executor.list({operationId:'memory:'+job.id,kind:'memory.topics'})).items;
 assert.equal(step.state,'blocked');
 const receipt=await f.node.executor.failure(step.id);
 assert.ok(receipt);
 assert.equal(receipt.code,'topic_classification_failed');
 assert.doesNotMatch(JSON.stringify(receipt),/diagnostic canary/);
 assert.equal(receipt.causeCode,typed?'host_validation':undefined);
 assert.equal(f.calls,1);
});

test('a topic model timeout retries within the original admission and only publishes once',async t=>{
 const f=await fixture(t);f.failNextTopic(new AgentTimeoutError());await f.command('on');
 const job=await f.intake();assert.equal(job.status,'completed');await f.settle();
 const [step]=(await f.node.executor.list({operationId:'memory:'+job.id,kind:'memory.topics'})).items;
 assert.equal(step.state,'waiting');assert.equal(step.error,'provider_timeout');assert.equal(step.attempts,1);
 const admission=await f.node.modelAuthorization.stepAuthority(step.id);assert.ok(admission);
 await new Promise(resolve=>setTimeout(resolve,Math.max(0,step.availableAt-Date.now())+10));await f.settle();
 assert.equal(f.calls,2);assert.equal((await f.node.executor.get(step.id))!.state,'succeeded');
 assert.equal(await f.node.modelAuthorization.stepAuthority(step.id),admission);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,1);
});

test('retrying a completed Memory job recovers its blocked topics without reopening Memory or minting authority',async t=>{
 const f=await fixture(t);f.failNextTopic(new Error('Generated topic classification failure'));await f.command('on');
 const job=await f.intake();assert.equal(job.status,'completed');await f.settle();
 const operationId='memory:'+job.id,[step]=(await f.node.executor.list({operationId,kind:'memory.topics'})).items;
 assert.equal(step.state,'blocked');assert.equal(step.error,'topic_classification_failed');
 const admission=await f.node.modelAuthorization.stepAuthority(step.id);
 const path='/api/memory-jobs/'+job.id+'/retry';
 assert.equal((await f.node.app.inject({method:'POST',url:path})).statusCode,401);
 const responses=await Promise.all([1,2].map(()=>f.node.app.inject({method:'POST',url:path,headers:f.headers})));
 for(const response of responses){assert.equal(response.statusCode,202,response.body);assert.equal(response.json().status,'completed');assert.deepEqual(response.json().memoryIds,job.memoryIds);}
 await f.settle();assert.equal(f.calls,2);assert.equal((await f.node.executor.get(step.id))!.state,'succeeded');
 assert.equal(await f.node.modelAuthorization.stepAuthority(step.id),admission);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,1);
});

test('an explicit topic retry preserves the rest of an in-progress Memory job and respects pause',async t=>{
 const f=await fixture(t);f.failNextTopic(new Error('Generated topic classification failure'));await f.command('on');
 const job=await f.intake();await f.settle();
 const operationId='memory:'+job.id,executor=f.node.executor,[topic]=(await executor.list({operationId,kind:'memory.topics'})).items;
 assert.equal(topic.state,'blocked');
 const primary=(await executor.list({operationId,kind:'memory.batch'})).items;
 const pipeline=f.node.memoryPipeline,get=pipeline.get.bind(pipeline);
 let status:'paused'|'running'='paused';
 t.mock.method(pipeline,'get',async (id:string)=>({...await get(id),status}));
 const retry=t.mock.method(pipeline,'acceptRetry');
 const path='/api/memory-jobs/'+job.id+'/retry?target=topics';
 assert.equal((await f.node.app.inject({method:'POST',url:path,headers:f.headers})).statusCode,409);
 assert.equal((await executor.get(topic.id))!.state,'blocked');
 status='running';
 const accepted=await f.node.app.inject({method:'POST',url:path,headers:f.headers});
 assert.equal(accepted.statusCode,202,accepted.body);assert.equal(accepted.json().status,'running');
 await f.settle();assert.equal((await executor.get(topic.id))!.state,'succeeded');assert.equal(f.calls,2);
 assert.deepEqual((await executor.list({operationId,kind:'memory.batch'})).items,primary);
 assert.equal(retry.mock.callCount(),0,'topic retry must not invoke the primary retry path');
});

test('stop fences a late topic result without deleting its already published Memory',async t=>{
 const f=await fixture(t);await f.command('on');const held=f.hold(),working=f.intake();await held.started;await f.command('stop');held.release();await working;await f.settle();
 assert.equal(f.calls,1);assert.ok((await f.node.memories.list()).length>0);assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,0);
 await f.restart();await f.settle();assert.equal(f.calls,1);assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,0);
});


test('interrupted topic work resumes after restart and pause with its original admission and no fresh trigger',async t=>{
 const f=await fixture(t);await f.command('on');const held=f.hold(true),working=f.intake();await held.started;await working;
 const step=(await f.node.store.db.get("SELECT id FROM jobs WHERE kind='memory.topics'"))!,admission=await f.node.modelAuthorization.stepAuthority(String(step.id));assert.ok(admission);
 await f.command('off');await f.restart();await f.command('on');const resumed=await f.node.executor.get(String(step.id));
 assert.ok(resumed);if(resumed.state==='blocked'||resumed.state==='failed')await f.node.executor.retry(String(step.id),true);
 else assert.ok(['waiting','running'].includes(resumed.state),resumed.state);
 held.release();await f.settle();
 assert.equal(f.calls,2);assert.ok(await f.node.modelAuthorization.stepAuthority(String(step.id)));
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,1);
 assert.match((await f.node.app.inject({url:'/api/context-trees',headers:f.headers})).body,/Generated quiet work/);
});


test('stopping the original Memory review blocks both Memory publication and its topic dependent',async t=>{
 const f=await fixture(t);await f.command('on');const held=f.hold(false,true),working=f.intake();await held.started;await f.command('stop');held.release();
 // Model completion may be retained as an error, but neither publication is allowed.
 await f.node.executor.drain((await f.node.store.db.all('SELECT id FROM jobs')).map(row=>String(row.id)));void working.catch(()=>{});
 assert.equal((await f.node.memories.list()).length,0);assert.equal(f.calls,0);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM jobs WHERE kind='memory.topics'"))!.n,0);
});


test('revoked original blocks the next topic send and publication while the frozen Memory body still exists',async t=>{
 const f=await fixture(t);await f.command('on');const held=f.hold(),working=f.intake();await held.started;await working;
 const original=(await f.node.store.db.get('SELECT id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL LIMIT 1'))!;await f.node.store.delete(String(original.id));held.release();await f.settle();
 assert.equal(f.calls,1);assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,0);
});
