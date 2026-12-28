import {reconcileSupersededMemoryJobs} from '../src/memory-evidence-revocation.js';
import {checkInstallRetry} from './helpers/pg-catalog.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryResult,fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {fixtureMemoryCapacity,fixtureMemoryPlan,fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {setImmediate as nextTurn,setTimeout as delay} from 'node:timers/promises';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {authorizeFixtureModels,fixtureTopicResult} from './fixtures/model-authorization.js';
import {ActivityProjection} from '../src/activity.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {Operations} from '../src/operations.js';
import {SourceStore} from '../src/sources.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {MemoryStore,MemoryOutputValidationError,memoryEvidenceFingerprint} from '../src/memory.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {MemoryPipeline,type MemoryPipelineOptions,type MemoryPipelineQuery} from '../src/memory-pipeline.js';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';
import {AgentTimeoutError,type QueryInput} from '@mote/agent';
import {ProviderFailure,type QueryResult} from '@mote/shared';

async function fixture(t:TestContext,beforeStoreClose?:()=>Promise<void>){
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-generated-')),store=await openTestStore(directory),sources=new SourceStore(store),memories=memorySource(sources).memories;
  await sources.register({id:'generated',name:'Generated archive',kind:'custom',deviceId:'generated-device',platform:'import'});
  t.after(async()=>{try{await beforeStoreClose?.();}finally{await store.close();rmSync(directory,{recursive:true,force:true});}});
  return {directory,store,sources,memories};
}

async function fixtureWithActivity(t:TestContext,options:Omit<MemoryPipelineOptions,'store'|'memories'>){
  let activity:ActivityProjection|undefined;
  let pipeline:MemoryPipeline|undefined;
  const {store,sources,memories}=await fixture(t,async()=>{
    try{await pipeline?.close();}finally{activity?.close();}
  });
  // Match Host startup by opening Activity's projection over the Store's
  // Memory tables before the pipeline starts writing jobs and batches.
  activity=new ActivityProjection(store,new Operations(store));
  pipeline=fixtureMemoryPipeline({...options,store,memories,admission:{...memorySource(sources).admission,...options.admission}});
  return {store,sources,pipeline};
}

const item=(externalId='a',text='合成原文：我计划学习 TypeScript，尚未开始。',revision='1',observedAt='2026-09-15T01:00:00Z')=>({externalId,text,revision,observedAt,title:'Generated record',kind:'file',layer:'original'});
const result=(id:string,quote?:{offset:number;quote:string})=>({answer:JSON.stringify({memories:[{title:'合成候选',statement:`尚未开始的计划 [${id}]`,uncertainty:'没有完成证据',evidenceIds:[id],...(quote?{evidence:[{id,...quote}]}:{})}]}),citations:[{id,capturedAt:'2026-09-15T01:00:00Z',appName:'Generated',excerpt:'合成'}],trace:[],runId:'generated-run'});
const empty=()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:'generated-empty'});
function jobUpdates(t:TestContext,store:Store,id?:string){
 const updated:string[]=[];
 const query=store.db.query.bind(store.db);
 const spy=t.mock.method(store.db,'query',(sql:string,params?:readonly unknown[])=>{
  if(sql==='UPDATE memory_jobs SET json=$1 WHERE id=$2'&&(!id||params?.[1]===id))updated.push(String(params?.[1]));
  return query(sql,params);
 });
 return {spy,updated};
}

test('unchanged authorization-wait wakes do not rewrite jobs or reorder Activity',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-unchanged-wake-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-memory-wake-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 let calls=0;
 const node=await buildApp(config,{backgroundWorker:false,createModelAgent:async()=>({configured:true,close:async()=>{},query:async()=>{calls++;throw Error('Unauthorized originals must not reach the model');}})});
 t.after(async()=>{try{await node.app.close();}finally{rmSync(directory,{recursive:true,force:true});}});
 await node.app.ready();await authorizeFixtureModels(node,{excludedSourceIds:['generated-denied']});
 await node.sources.register({id:'generated-denied',name:'Generated denied source',kind:'custom',deviceId:'generated',platform:'import'});
 // Each original exceeds half the transport budget, so the real intake creates
 // 20 independent jobs rather than combining the generated members into one.
 for(let i=0;i<20;i++)await node.sources.upsert('generated-denied',item('wait-'+i,'Generated private original '+i+' x'.repeat(3200)));
 await node.materialOrganizer.tick();await node.sourcePipelines.tick();await node.store.db.run(`UPDATE pipeline_work_queue SET metadata_json=metadata_json||'{"ready_at":0}'::jsonb WHERE kind='material_memory_request'`);
 assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true,20),20);
 const jobs=await node.memoryPipeline.list(30);assert.equal(jobs.length,20);
 const waiting=async ()=>await node.store.db.all("SELECT state,error,attempts,available_at FROM jobs WHERE kind='memory.batch'");
 const deadline=Date.now()+10000;
 while(Date.now()<deadline){const steps=await waiting();if(steps.length===20&&steps.every(step=>step.state==='waiting'&&step.error==='background_model_authorization_required'))break;await delay(20);}
 assert.equal((await waiting()).length,20);assert.ok((await waiting()).every(step=>step.state==='waiting'&&step.error==='background_model_authorization_required'&&step.attempts===0&&Number(step.available_at)>Date.now()));
 const flush=async()=>{await nextTurn();await node.executor.tick();await nextTurn();};
 await flush();
 const snapshot=async ()=>(await node.store.db.all("SELECT j.id,j.json::text,coalesce(j.json->>'updatedAt',j.created_at::text) updated_at FROM memory_jobs j ORDER BY j.id")).map(row=>({...row}));
 const before=await snapshot();assert.equal(before.length,20);
 const {spy,updated}=jobUpdates(t,node.store);
 const reads=t.mock.method(node.store.db,'query');
 for(let i=0;i<10;i++){node.memoryPipeline.wake();await flush();}
 t.diagnostic(`20 authorization-wait jobs, 10 unchanged wakes: ${updated.length} job UPDATEs`);
 assert.equal(updated.length,0,'unchanged wakes must not write any Memory job');assert.deepEqual(await snapshot(),before);assert.equal(calls,0);
 const fullReads=reads.mock.calls.filter(({arguments:[sql]})=>/^SELECT json(?:::text)? FROM memory_(jobs WHERE id|batches WHERE job_id)=\$1/.test(sql));
 assert.equal(fullReads.length,0,'unchanged active-job settlement must not open encrypted/frozen job or batch bodies');
 const selected=jobs[0].id,completion=node.memoryPipeline.run(selected);
 await node.memoryPipeline.cancel(selected);assert.equal((await completion).status,'cancelled');await flush();
 assert.deepEqual([...new Set(updated)],[selected],'cancellation must write only the selected job');
 const after=await snapshot(),old=before.find(row=>row.id===selected)!,stopped=after.find(row=>row.id===selected)!;
 assert.equal(JSON.parse(String(stopped.json)).status,'cancelled');assert.equal(JSON.parse(String(stopped.json)).cancellationCause,'owner');
 assert.notEqual(JSON.parse(String(stopped.json)).updatedAt,JSON.parse(String(old.json)).updatedAt);assert.notEqual(stopped.updated_at,old.updated_at);
 assert.deepEqual(after.filter(row=>row.id!==selected),before.filter(row=>row.id!==selected));assert.equal(calls,0);assert.equal((await node.memories.list()).length,0);
 spy.mock.restore();
});

test('a second batch starting while one already runs still rewrites the job and advances Activity ordering',async t=>{
 let slots=1;const releases:(()=>void)[]=[];
 const {store,sources,pipeline}=await fixtureWithActivity(t,{batchCharacters:256,concurrency:()=>slots,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{if(releases.length>=2)return empty();await new Promise<void>(r=>releases.push(r));return empty();}}});
 const a=await publishMemorySource(sources,'generated',item('derived-a','a'.repeat(600))),b=await publishMemorySource(sources,'generated',item('derived-b','b'.repeat(600)));
 const job=await pipeline.create({evidenceIds:[a.id,b.id]}),done=pipeline.run(job.id);
 const storedStatus=async ()=>String(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]) as {json:string}).json)).status);
 while(releases.length<1||await storedStatus()!=='running')await nextTurn();
 assert.equal((await pipeline.get(job.id)).runningBatches,1,'the first batch occupies the only slot while the second waits');
 const snapshot=async ()=>await store.db.get("SELECT j.json::text,coalesce(j.json->>'updatedAt',j.created_at::text) updated_at FROM memory_jobs j WHERE j.id=$1", [job.id]) as {json:string;updated_at:string};
 const before=await snapshot();assert.equal(JSON.parse(before.json).status,'running');
 const {spy,updated}=jobUpdates(t,store);
 await delay(5);slots=2;pipeline.wake();
 while(releases.length<2)await nextTurn();
 for(let i=0;i<3;i++)await nextTurn();
 assert.equal(updated.length,1,'a pending->running batch with unchanged job aggregates must still write the job row once');
 const after=await snapshot(),afterJson=JSON.parse(after.json);
 assert.notEqual(afterJson.updatedAt,JSON.parse(before.json).updatedAt);assert.notEqual(after.updated_at,before.updated_at);
 assert.equal(afterJson.runningBatches,2);assert.equal((await pipeline.get(job.id)).runningBatches,2);
 for(const release of releases)release();const finished=await done;assert.equal(finished.status,'completed');assert.equal(finished.completedBatches,finished.totalBatches);
 spy.mock.restore();
});

test('the first refresh of a job persisted without derived counters does not write or reorder it',async t=>{
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
 const {store,sources,pipeline}=await fixtureWithActivity(t,{batchCharacters:256,concurrency:()=>1,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{await gate;return empty();}}});
 const a=await publishMemorySource(sources,'generated',item('baseline-a','a'.repeat(600)));
 const job=await pipeline.create({evidenceIds:[a.id]}),done=pipeline.run(job.id);
 const storedStatus=async ()=>String(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]) as {json:string}).json)).status);
 while(await storedStatus()!=='running')await nextTurn();
 const snapshot=async ()=>await store.db.get("SELECT j.json::text,coalesce(j.json->>'updatedAt',j.created_at::text) updated_at FROM memory_jobs j WHERE j.id=$1", [job.id]) as {json:string;updated_at:string};
 // Simulate a job row persisted before the derived counters existed; the first
 // refresh afterwards must not count as job activity.
 await store.db.run("UPDATE memory_jobs SET json=json-'runningBatches'-'pendingBatches' WHERE id=$1", [job.id]);
 const before=await snapshot();
 const {spy,updated}=jobUpdates(t,store);
 for(let i=0;i<3;i++){pipeline.wake();await nextTurn();await nextTurn();}
 assert.equal(updated.length,0,'an unchanged first refresh must not write the job row');
 assert.deepEqual(await snapshot(),before,'Activity ordering must not move on an unchanged refresh');
 release();const finished=await done;assert.equal(finished.status,'completed');
 spy.mock.restore();
});

test('a batch update rolled back with its transaction leaves no transition signal for an unchanged refresh',async t=>{
 let allowed=true;
 const {store,sources,pipeline}=await fixtureWithActivity(t,{admission:{evidenceAllowedForMemory:()=>allowed},models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{throw new ProviderFailure({category:'permanent',code:'provider_timeout',retryAfterMs:0});}}});
 const a=await publishMemorySource(sources,'generated',item('rollback-a','a'.repeat(600)));
 const job=await pipeline.create({evidenceIds:[a.id]}),failed=await pipeline.run(job.id);
 assert.equal(failed.status,'failed');assert.equal(failed.failedBatches,1);
 // acceptRetry invalidates the failed batch inside its transaction; failing the job
 // write then rolls the batch update back while an in-memory signal would linger.
 allowed=false;
 const restore=await rejectPgWrites(store,'memory_jobs','UPDATE');
 await assert.rejects(pipeline.acceptRetry(job.id,true),{code:'P0001',message:'Generated PostgreSQL write failure'});
 await restore();
 const batchStatus=async ()=>String(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_batches WHERE job_id=$1', [job.id]) as {json:string}).json)).status);
 assert.equal(await batchStatus(),'failed','the rollback must restore the persisted batch status');
 const snapshot=async ()=>await store.db.get("SELECT j.json::text,coalesce(j.json->>'updatedAt',j.created_at::text) updated_at FROM memory_jobs j WHERE j.id=$1", [job.id]) as {json:string;updated_at:string};
 const before=await snapshot();
 const {spy:spy2,updated}=jobUpdates(t,store);
 const settled=await pipeline.run(job.id);assert.equal(settled.status,'failed');
 assert.equal(updated.length,0,'an unchanged refresh after a rolled-back batch update must not write the job row');
 assert.deepEqual(await snapshot(),before,'Activity ordering must not move after a rolled-back transition');
 spy2.mock.restore();
});

test('an owner reply rolled back inside its real reply transaction leaves no transition signal for an unchanged refresh',{timeout:30000},async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-owner-rollback-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-owner-rollback-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0,memoryConcurrency:1},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 const generate=async(input:QueryInput):Promise<QueryResult>=>{
  const topic=fixtureTopicResult(input);if(topic)return topic;
  const plan=await fixtureMemoryPlan(input);if(plan)return plan;
  const members=(input.taskContext?.memoryWork as {members:MemoryWorkMember[]}|undefined)?.members;
  if(members)return {runId:'generated-'+randomUUID(),answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'needs_owner_input',candidateIndexes:[],question:{purpose:'decision',prompt:'Which personal declaration do you want to add to this generated record?',choices:[{id:'first',label:'Record my account',answer:'The first speaker corresponds to me.'}],evidence:[{id:member.id,quote:'I felt pressured at work.'}]}})),...fixtureMemoryCapacity(input)}),citations:[],trace:[]};
  return {runId:'generated-'+randomUUID(),answer:'{"memories":[]}',citations:[],trace:[]};
 };
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:generate},createModelAgent:async()=>({configured:true,close:async()=>{},query:generate})});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 await node.app.ready();await authorizeFixtureModels(node);
 const settings=node.lifecycle.settings();for(const id of ['working','consolidation','insights'] as const)settings[id].enabled=false;await node.lifecycle.save({revision:node.configService.revision,settings});
 const api=(method:'GET'|'POST'|'PUT',url:string,payload?:unknown)=>node.app.inject({method,url,payload,headers:{authorization:'Bearer '+config.privateCredential!.token,'x-mote-ingress-version':'2'}});
 assert.equal((await api('POST','/api/sources',{id:'generated-dialogues',name:'Generated conversations',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'})).statusCode,200);
 const created=await api('PUT','/api/sources/generated-dialogues/items',{externalId:'dialogue',revision:'1',observedAt:'2026-09-01T00:00:00Z',kind:'message',layer:'original',text:'Speaker A: I felt pressured at work. Speaker B: Could you describe what happened? Speaker A: A colleague kept assigning my tasks.',document:{contentRole:'transcript',recordedAt:'2026-09-01T00:00:00Z',timeBasis:'recorded'}});
 assert.equal(created.statusCode,200,created.body);
 await node.materialOrganizer.tick();await node.sourcePipelines.tick();
 const material=(await node.materials.list({sourceId:'generated-dialogues'})).items.find(value=>value.origin.externalId==='dialogue');
 assert.ok(material);
 const start=await api('POST','/api/memory-jobs',{evidenceIds:await node.materials.evidenceIds(material.ref),recipes:[{id:'mote.personal-memory',version:'5'}]});
 assert.equal(start.statusCode,202,start.body);
 const job=await node.memoryPipeline.run(start.json().id);
 assert.equal(job.status,'waiting_for_input');assert.equal(job.errorCode,'memory_owner_input_required');
 const [pending]=(await api('GET','/api/owner-questions?operationId='+encodeURIComponent('memory:'+job.id))).json().items;
 assert.ok(pending);
 const batches=async ()=>(await node.store.db.all("SELECT json::text AS json FROM memory_batches WHERE job_id=$1 ORDER BY idx", [job.id])).map(row=>JSON.parse(String((row as {json:string}).json)));
 assert.ok((await batches()).every(batch=>batch.status==='completed'),'the dormant question keeps its completed batch');
 const snapshot=async ()=>await node.store.db.get("SELECT j.json::text,coalesce(j.json->>'updatedAt',j.created_at::text) updated_at FROM memory_jobs j WHERE j.id=$1", [job.id]) as {json:string;updated_at:string};
 const before=await snapshot();
 // The real reply transaction invalidates the completed batch via the material
 // declaration, saves it back to completed through the continuation link, then a
 // failing reply receipt must roll the whole transaction back.
 const restore=await rejectPgWrites(node.store,'owner_question_replies');
 const response=await api('POST','/api/owner-questions/'+pending.id+'/reply',{requestId:randomUUID(),expectedRevision:pending.revision,action:'answer',choiceId:'first'});
 assert.equal(response.statusCode,500,response.body);
 await restore();
 assert.ok((await batches()).every(batch=>batch.status==='completed'),'the rollback must restore the persisted batch status');
 const {spy:spy2,updated}=jobUpdates(t,node.store);
 const settled=await node.memoryPipeline.run(job.id);assert.equal(settled.status,'waiting_for_input');
 assert.equal(updated.length,0,'an unchanged refresh after a rolled-back owner reply must not write the job row');
 assert.deepEqual(await snapshot(),before,'Activity ordering must not move after a rolled-back reply transaction');
 spy2.mock.restore();
});

test('overlapping owner replies preserve the first committed batch transition when the second receipt rolls back',{timeout:30000},async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-owner-overlap-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-owner-overlap-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0,memoryConcurrency:1},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 const answers:Array<()=>void>=[];
 const generate=async(input:QueryInput):Promise<QueryResult>=>{
  const topic=fixtureTopicResult(input);if(topic)return topic;
  if(input.taskContext?.ownerClarificationReply){await new Promise<void>(resolve=>answers.push(resolve));return {runId:'generated-'+randomUUID(),answer:'{"disposition":"resolved"}',citations:[],trace:[]};}
  const plan=await fixtureMemoryPlan(input);if(plan)return plan;
  const members=(input.taskContext?.memoryWork as {members:MemoryWorkMember[]}|undefined)?.members;
  if(members)return {runId:'generated-'+randomUUID(),answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'needs_owner_input',candidateIndexes:[],question:{purpose:'decision',prompt:'Which personal declaration do you want to add to this generated record?',choices:[],evidence:[{id:member.id,quote:'I felt pressured at work.'}]}})),...fixtureMemoryCapacity(input)}),citations:[],trace:[]};
  return {runId:'generated-'+randomUUID(),answer:'{"memories":[]}',citations:[],trace:[]};
 };
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:generate},createModelAgent:async()=>({configured:true,close:async()=>{},query:generate})});
 t.after(async()=>{try{await node.app.close();}finally{rmSync(directory,{recursive:true,force:true});}});
 await node.app.ready();await authorizeFixtureModels(node);
 const settings=node.lifecycle.settings();for(const id of ['working','consolidation','insights'] as const)settings[id].enabled=false;await node.lifecycle.save({revision:node.configService.revision,settings});
 const api=(method:'GET'|'POST'|'PUT',url:string,payload?:unknown)=>node.app.inject({method,url,payload,headers:{authorization:'Bearer '+config.privateCredential!.token,'x-mote-ingress-version':'2'}});
 assert.equal((await api('POST','/api/sources',{id:'generated-dialogues',name:'Generated conversations',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'})).statusCode,200);
 for(const externalId of ['first','second']){
  const created=await api('PUT','/api/sources/generated-dialogues/items',{externalId,revision:'1',observedAt:'2026-09-01T00:00:00Z',kind:'message',layer:'original',text:'Speaker A: I felt pressured at work. Speaker B: Could you describe what happened? Speaker A: A colleague kept assigning my tasks.',document:{contentRole:'transcript',recordedAt:'2026-09-01T00:00:00Z',timeBasis:'recorded'}});
  assert.equal(created.statusCode,200,created.body);
 }
 await node.materialOrganizer.tick();await node.sourcePipelines.tick();
 const materials=(await node.materials.list({sourceId:'generated-dialogues'})).items;assert.equal(materials.length,2);
 const start=await api('POST','/api/memory-jobs',{evidenceIds:(await Promise.all(materials.map(async material=>await node.materials.evidenceIds(material.ref)))).flat(),recipes:[{id:'mote.personal-memory',version:'5'}]});
 assert.equal(start.statusCode,202,start.body);
 const job=await node.memoryPipeline.run(start.json().id);assert.equal(job.status,'waiting_for_input');assert.equal(job.batches.length,1);
 const questions=(await api('GET','/api/owner-questions?operationId='+encodeURIComponent('memory:'+job.id))).json().items;
 assert.equal(questions.length,2);assert.notEqual(questions[0].materialId,questions[1].materialId);
 const batch=async ()=>JSON.parse(String((await node.store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [job.batches[0].id]))!.json));
 const snapshot=async ()=>await node.store.db.get("SELECT j.json::text,coalesce(j.json->>'updatedAt',j.created_at::text) updated_at FROM memory_jobs j WHERE j.id=$1", [job.id]) as {json:string;updated_at:string};
 const before=await snapshot(),originalStamp=(await batch()).transitionStamp;
 const {spy,updated}=jobUpdates(t,node.store,job.id);
 const run=node.store.db.run.bind(node.store.db);
 let receipts=0,committedStamp:string|undefined,rolledBackStamp:string|undefined,writesAtFailure:number|undefined;
 t.mock.method(node.store.db,'run',async (sql:string,values?:readonly unknown[])=>{
  if(sql.startsWith('INSERT INTO owner_question_replies')){
   const stamp=(await batch()).transitionStamp;
   if(++receipts===1)committedStamp=stamp;
   else if(receipts===2){
    writesAtFailure=updated.length;
    rolledBackStamp=stamp;
    throw new Error('generated second receipt failure');
   }
  }
  return run(sql,values);
 });
 // Both requests reach the model before either answer is released. Read
 // each transition stamp through the connection pinned to that reply.
 const replies=questions.map((question:{id:string;revision:number})=>api('POST','/api/owner-questions/'+question.id+'/reply',{requestId:randomUUID(),expectedRevision:question.revision,action:'answer',answer:'The first speaker corresponds to me.'}).then(response=>response));
 while(answers.length<2)await nextTurn();
 await delay(5);for(const answer of answers)answer();
 const responses=await Promise.all(replies);
 assert.deepEqual(responses.map(response=>response.statusCode).sort(),[200,500]);assert.equal(receipts,2);
 assert.notEqual(committedStamp,originalStamp);
 assert.notEqual(rolledBackStamp,committedStamp);
 assert.equal(writesAtFailure,0,'both reply transactions must precede the queued parent refresh');
 assert.equal((await batch()).status,'completed');assert.equal((await batch()).transitionStamp,committedStamp,'rollback must restore the successful first reply stamp');
 const states=(await api('GET','/api/owner-questions?operationId='+encodeURIComponent('memory:'+job.id))).json().items.map((question:{state:string})=>question.state).sort();
 assert.deepEqual(states,['answered','open']);
 await t.waitFor(()=>assert.ok(updated.length>0));
 assert.equal(updated.length,1,'the successful reply must advance the parent exactly once despite the later rollback');
 const after=await snapshot(),oldJob=JSON.parse(before.json),newJob=JSON.parse(after.json);
 for(const key of ['status','totalBatches','completedBatches','failedBatches','runningBatches','pendingBatches','errorCode','availableAt'])assert.equal(newJob[key],oldJob[key],key+' remains unchanged');
 assert.ok(newJob.updatedAt>oldJob.updatedAt);assert.ok(after.updated_at>before.updated_at);
 updated.length=0;
 for(let i=0;i<3;i++){node.memoryPipeline.wake();await nextTurn();await nextTurn();}
 assert.equal(updated.length,0,'reconciled or rolled-back stamps must not produce later phantom activity');assert.deepEqual(await snapshot(),after);
 spy.mock.restore();
});

test('job summaries count distinct surviving batch memories without exposing their IDs',async t=>{
 let pipeline!:MemoryPipeline;
 const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),record=await publishMemorySource(sources,'generated',item());
 pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>result(record.id)}});
 const completed=await pipeline.run((await pipeline.create({evidenceIds:[record.id]})).id),id=completed.memoryIds[0];
 assert.ok(id);const summary=async ()=>(await pipeline.list()).find(job=>job.id===completed.id)!;
 assert.deepEqual((await summary()).evidenceIds,[]);assert.deepEqual((await summary()).memoryIds,[]);
 assert.equal((await summary()).memoryCount,1);assert.equal((await pipeline.get(completed.id)).memoryCount,1);
 const row=(await store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [completed.batches[0].id]))!,batch=JSON.parse(String(row.json));
 batch.memoryIds=[id,id,'00000000-0000-4000-8000-000000000000'];
 await store.db.run('UPDATE memory_batches SET json=$1 WHERE id=$2', [JSON.stringify(batch),batch.id]);
 assert.equal((await summary()).memoryCount,1,'duplicates and missing memories do not inflate the summary');
 assert.equal((await summary()).memoryCount,(await pipeline.get(completed.id)).memoryIds.length);
 await memories.delete(id);
 assert.equal((await summary()).memoryCount,0);assert.equal((await pipeline.get(completed.id)).memoryCount,0);
});
test('model deadlines remain typed and retryable without committing a checkpoint',async t=>{
 let pipeline!:MemoryPipeline;
 const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),record=await publishMemorySource(sources,'generated',item());let calls=0;
 pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{if(++calls===1)throw new AgentTimeoutError();return empty();}}});
 const job=await pipeline.create({evidenceIds:[record.id]}),failed=await pipeline.run(job.id);
 assert.equal(failed.status,'failed');assert.equal(failed.batches[0].errorCode,'provider_timeout');assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 await assert.rejects(pipeline.retry(job.id));await new Promise(resolve=>setTimeout(resolve,Math.max(0,failed.availableAt!-Date.now())+10));
 assert.equal((await pipeline.retry(job.id)).status,'completed');assert.equal(calls,2);
});
test('manual timeout retry keeps exact ranges across restart and concurrent retries share one job',async t=>{
 const {store,sources,memories}=await fixture(t),ids:string[]=[],seen:string[]=[];
 for(let i=0;i<20;i++)ids.push((await publishMemorySource(sources,'generated',item(String(i),'前缀🌱合成原文内容'))).id);
 const ranges=ids.map(id=>({id,offset:2,length:6}));let fail=true;
 const query=async(input:MemoryPipelineQuery)=>{assert.deepEqual(input.evidenceRanges,ranges);if(fail)throw new ProviderFailure({category:'permanent',code:'provider_timeout',retryAfterMs:0});seen.push(...input.evidenceIds);return empty();};
 let pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query}});
 try{const job=await pipeline.create({evidenceIds:ids,evidenceRanges:ranges});assert.equal((await pipeline.run(job.id)).failedBatches,1);await pipeline.close();pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query}});fail=false;
 const [done,duplicate]=await Promise.all([pipeline.retry(job.id),pipeline.retry(job.id)]);assert.equal(done.status,'completed');assert.equal(done.totalBatches,1);assert.equal(duplicate.totalBatches,1);assert.deepEqual(new Set(seen),new Set(ids));assert.equal(seen.length,20);
 assert.equal((await pipeline.retry(job.id)).totalBatches,1);assert.equal(seen.length,20);
 }finally{await pipeline.close();}
});

test('late progress and validation from a failed attempt cannot overwrite its reclaimed exact batch',async t=>{
 const {store,sources,memories}=await fixture(t),ids:string[]=[];for(let i=0;i<4;i++)ids.push((await publishMemorySource(sources,'generated',item(String(i)))).id);
 let oldInput!:MemoryPipelineQuery,calls=0,release!:()=>void,entered!:()=>void;const started=new Promise<void>(resolve=>entered=resolve);
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{if(++calls===1){oldInput=input;throw new ProviderFailure({category:'permanent',code:'provider_timeout',retryAfterMs:0});}if(calls===2){entered();await new Promise<void>(resolve=>release=resolve);}return empty();}}});
 try{const job=await pipeline.create({evidenceIds:ids});await pipeline.run(job.id);const retry=pipeline.retry(job.id);await started;
 const before=(await store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [job.batches[0].id]))!.json;
 oldInput.onProgress?.({stage:'model',message:'Generated late callback'});oldInput.onTrace?.({type:'generated.late'});
 await assert.rejects(async()=>oldInput.validateOutput!(empty()));
 assert.equal((await store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [job.batches[0].id]))!.json,before);
 release();assert.equal((await retry).status,'completed');
 }finally{release?.();await pipeline.close();}
});

test('memory references preserve source versions, authored time and exact UTF-16 quotes',async t=>{
  const {store,sources,memories}=await fixture(t),text='开头🌱\n合成原文：我计划学习 TypeScript，尚未开始。';
  const document={fileId:'generated-file',path:'diary/day.md',recordedAt:'2021-01-02T08:00:00+08:00',timeBasis:'recorded',contentRole:'authored',originalMetadata:{tags:['generated'],author:'fixture'}};
  const ack=await sources.upsert('generated',{...item('a',text),document}),offset=text.indexOf('我计划'),quote=text.slice(offset);
  const saved=(await memories.extract(await fixtureMemoryResult(memories,result(ack.id,{offset,quote})),'fixture-model',{skillVersion:'test-v1'})).items[0];
  assert.equal(saved.skillVersion,'test-v1');assert.equal(saved.evidence![0].sourceId,'generated');assert.equal(saved.evidence![0].externalId,'a');assert.equal(saved.evidence![0].revision,'1');
  assert.equal(saved.evidence![0].recordedAt,document.recordedAt);assert.equal(saved.evidence![0].capturedAt,'2026-09-15T01:00:00.000Z');assert.equal(saved.evidence![0].fileId,'generated-file');
  assert.equal(saved.evidence![0].offset,offset);assert.equal(saved.evidence![0].quote,quote);
  await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,result(ack.id,{offset:offset+1,quote})),'fixture-model'),/quote does not match/);
  await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,result(ack.id,{offset,quote})),'fixture-model',{evidenceRanges:[{id:ack.id,offset:0,length:2}]}),/outside the supplied segment/);
  assert.equal((await store.list({after:'2021-01-01T00:00:00Z',before:'2021-01-03T00:00:00Z'})).totalCount,1);
  assert.equal((await store.list({after:'2026-09-01T00:00:00Z'})).totalCount,0);
  assert.equal((await sources.listItems({after:'2021-01-01T00:00:00Z',before:'2021-01-03T00:00:00Z'})).items.length,1);
  assert.equal((await memories.list({after:'2021-01-01T00:00:00Z',before:'2021-01-03T00:00:00Z'})).length,1);
  assert.deepEqual((await sources.getItem('generated','a'))?.document,document);
});

test('source revisions and privacy deletion affect only dependent memory cards',async t=>{
  const {store,sources,memories}=await fixture(t),a=await sources.upsert('generated',item('a')),b=await sources.upsert('generated',item('b'));
  const ma=(await memories.extract(await fixtureMemoryResult(memories,result(a.id)),'fixture')).items[0],mb=(await memories.extract(await fixtureMemoryResult(memories,result(b.id)),'fixture')).items[0];await memories.publish(mb.id);
  await sources.upsert('generated',item('a','更正后的合成原文','2','2026-09-15T02:00:00Z'));
  assert.equal((await memories.get(ma.id)).status,'stale');assert.equal((await memories.get(mb.id)).status,'published');
  await store.delete(a.id);await assert.rejects(async ()=>await memories.get(ma.id),{statusCode:404});assert.equal((await memories.get(mb.id)).status,'published');
  await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,result(a.id,{offset:0,quote:item().text})),'fixture'),{statusCode:409});
});

test('pipeline covers all long-text segments within a character budget, checkpoints zero results and replays imports idempotently',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),text='🌱'.repeat(430),a=await publishMemorySource(sources,'generated',item('long',text)),b=await publishMemorySource(sources,'generated',item('short','合成短文'));
  const calls:MemoryPipelineQuery[]=[];pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,batchCharacters:257,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{calls.push(input);return empty();}}});

  const job=await pipeline.create({evidenceIds:[a.id,b.id],importJobId:'generated-import'});
  assert.equal((await pipeline.create({evidenceIds:[a.id,b.id],importJobId:'generated-import'})).id,job.id);
  const completed=await pipeline.run(job.id);assert.equal(completed.status,'completed');assert.equal(completed.completedBatches,completed.totalBatches);assert.deepEqual(completed.memoryIds,[]);
  const ranges=calls.flatMap(c=>c.evidenceRanges).filter(r=>r.id===a.id).sort((x,y)=>x.offset-y.offset);let end=0;
  for(const range of ranges){assert.equal(range.offset,end);end+=range.length;assert.equal(range.length%2,0);}
  assert.equal(end,text.length);assert.ok(calls.every(c=>c.skill==='memory-extraction'&&c.evidenceRanges.reduce((sum,r)=>sum+r.length,0)<=257));
  assert.ok(calls.some(c=>c.evidenceIds.includes(b.id)));
  const repeated=await pipeline.create({evidenceIds:[a.id,b.id]});assert.equal(repeated.totalBatches,0);assert.equal(repeated.status,'completed');assert.equal(repeated.skippedChunks,ranges.length+1);
});

test('unconfigured models stay retryable, and retry reruns only failed batches',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item('long','文'.repeat(600)));
  let configured=false,failed=false;const calls:number[]=[];
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,batchCharacters:256,models:{model:()=> 'fixture',configured:()=>configured},phases:{query:async input=>{const offset=input.evidenceRanges[0].offset;calls.push(offset);if(offset===256&&!failed){failed=true;throw new Error('generated transport failure');}return empty();}}});
  const job=await pipeline.create({evidenceIds:[a.id]});assert.equal((await pipeline.run(job.id)).status,'waiting_for_model');assert.deepEqual(calls,[]);
  configured=true;const partial=await pipeline.retry(job.id);assert.equal(partial.status,'failed');assert.equal(partial.completedBatches,2);assert.equal(partial.failedBatches,1);
  const done=await pipeline.retry(job.id);assert.equal(done.status,'completed');assert.deepEqual(calls,[0,256,512,256]);
});

test('memory batches retain the selected profile through recovery and wait if it disappears',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),record=await publishMemorySource(sources,'generated',item('long','文'.repeat(600)));
  let available=true;const calls:string[]=[];
  const options={store,memories,admission:memorySource(sources).admission,batchCharacters:256,models:{model:(id?:string)=>{assert.equal(id,'selected');if(!available)throw Error('deleted profile');return 'fixture';},configured:(id?:string)=>id==='selected'&&available},phases:{query:async(input:MemoryPipelineQuery)=>{calls.push(input.modelProfileId!);available=false;return empty();}}};
  pipeline=fixtureMemoryPipeline(options);
  const job=await pipeline.create({evidenceIds:[record.id],modelProfileId:'selected'});
  const paused=await pipeline.run(job.id);assert.equal(paused.status,'waiting_for_model');assert.equal(paused.completedBatches,1);assert.equal(paused.batches[1].status,'pending');
  await pipeline.close();pipeline=fixtureMemoryPipeline({...options,phases:{...options.phases,query:async(input)=>{calls.push(input.modelProfileId!);return empty();}}});
  assert.equal((await pipeline.get(job.id)).modelProfileId,'selected');assert.equal((await pipeline.retry(job.id)).status,'waiting_for_model');
  available=true;assert.equal((await pipeline.retry(job.id)).status,'completed');assert.deepEqual(calls,['selected','selected','selected']);
});

test('privacy deletion during a model run cannot resurrect memory or create a completed checkpoint',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item());
  let enter!:()=>void,finish!:(value:ReturnType<typeof result>)=>void;const entered=new Promise<void>(resolve=>enter=resolve);
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{enter();return new Promise(resolve=>finish=resolve);}}});
  const job=await pipeline.create({evidenceIds:[a.id]}),running=pipeline.run(job.id);await entered;await store.delete(a.originalId);finish(result(a.id));
  const done=await running;assert.equal(done.status,'superseded');assert.equal(done.batches[0].status,'superseded');assert.equal((await memories.list({includeStale:true})).length,0);assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM memory_checkpoints'))!.n,0);
});

test('recovery retries interrupted batches and commits memory with its checkpoint atomically',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item());
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>result(a.id)}});
  await assert.rejects(async ()=>await pipeline.create({evidenceIds:[a.id],timeZone:'generated/invalid-zone'}));
  const job=await pipeline.create({evidenceIds:[a.id],timeZone:'Asia/Shanghai'});
  const batch=JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_batches WHERE job_id=$1', [job.id]))!.json));
  await pipeline.engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId:batch.id,evidenceIds:batch.resourceEvidenceIds??[...new Set(batch.chunks.map((chunk:{id:string})=>chunk.id))]},{id:batch.id});
  await pipeline.close();
  await store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('running'::text)) WHERE id=$1", [job.id]);
  await store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('running'::text)) WHERE job_id=$1", [job.id]);
  await store.db.run("UPDATE jobs SET state='running',lease_until=1,fence='generated-crashed-grant',recovery_deadline=0 WHERE id=$1", [batch.id]);
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{assert.equal(input.timeZone,'Asia/Shanghai');return result(a.id);}}});
  assert.equal((await pipeline.get(job.id)).timeZone,'Asia/Shanghai');
  await pipeline.engine.tick();assert.equal((await pipeline.get(job.id)).status,'queued');assert.equal((await pipeline.get(job.id)).batches[0].status,'pending');assert.equal((await pipeline.engine.get(batch.id))?.error,'awaiting_activation');
  const completed=await pipeline.run(job.id);assert.equal(completed.status,'completed');assert.equal(completed.memoryIds.length,1);assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM memory_checkpoints'))!.n,1);
  await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,{...result(a.id),answer:JSON.stringify({memories:[{title:'另一候选',statement:`另一条陈述 [${a.id}]`,uncertainty:'生成测试',evidenceIds:[a.id]}]})}),'fixture',{onSaved:()=>{throw new Error('checkpoint transaction failed');}}),/checkpoint transaction failed/);
  assert.equal((await memories.list()).length,1);
});

test('new revisions are queued and completed old batches become visibly invalidated',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item());
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>empty()}});
  const originalHash=memoryEvidenceFingerprint((await memories.readEvidence([a.id]))[0]!);
  const job=await pipeline.create({evidenceIds:[a.id]});await pipeline.run(job.id);
  const b=await publishMemorySource(sources,'generated',item('a','新的合成版本','2','2026-09-15T02:00:00Z'));
  const invalid=await pipeline.get(job.id);assert.equal(invalid.status,'superseded');assert.equal(invalid.failedBatches,0);assert.equal(invalid.supersededBatches,1);assert.equal(invalid.execution?.status,'superseded');assert.equal(invalid.execution?.failure,undefined);
  assert.equal(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]))!.json)).status,'superseded');
  const summary=(await pipeline.page()).items.find(row=>row.id===job.id)!;assert.equal(summary.status,'superseded');assert.equal(summary.failedBatches,0);assert.equal(summary.supersededBatches,1);assert.equal(summary.execution?.status,'superseded');assert.equal(summary.errorCode,'evidence_changed');
  assert.equal((await pipeline.create({evidenceIds:[b.id]})).totalBatches,1);
  await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,result(a.id)),'fixture',{expectedFingerprints:{[a.id]:originalHash}}),{statusCode:409});
});

test('document metadata and source receipts survive roundtrip; throwing receipt callbacks roll back',async t=>{
  const {store,sources}=await fixture(t),files=new ArchivedFileStore(store),attachment=await files.put({name:'diagram.png',bytes:Buffer.from('generated attachment fixture'),mimeType:'application/x-fixture'}),document={recordedAt:'2019-02-01T10:00:00Z',timeBasis:'recorded',contentRole:'authored',attachments:[{id:attachment.id,name:'diagram.png'}],originalMetadata:{nested:{flags:[true,null,3]}}};
  let callbackId='';const a=await sources.upsert('generated',{...item(),document},undefined,ack=>{callbackId=ack.id;});assert.equal(callbackId,a.id);
  await assert.rejects(sources.upsert('generated',item('rollback'),undefined,()=>{throw new Error('generated receipt failure');}));assert.equal(await sources.getItem('generated','rollback'),undefined);
  const restored=await fixture(t);await restored.store.importArchive(await store.exportArchive(1_000_000));assert.deepEqual((await restored.sources.getItem('generated','a'))?.document,document);
  await assert.rejects(sources.upsert('generated',{...item('invalid'),document:{originalMetadata:{text:'x'.repeat(32001)}}}));
});

// The agent normally repairs invalid output in-session. A capacity failure
// during that repair authorizes one fresh attempt over the same originals.
async function repairAtCapacity(input:Pick<QueryInput,'validateOutput'>,invalid:QueryResult):Promise<never>{
 const issue=await input.validateOutput!(invalid);
 assert.ok(issue instanceof MemoryOutputValidationError);
 issue.cause=new ProviderFailure({category:'permanent',code:'processing_limit'});
 throw issue;
}

test('invalid inner memory schema regenerates once with trusted feedback and unchanged evidence scope',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item());const calls:MemoryPipelineQuery[]=[];
  const untrusted='UNTRUSTED_BAD_OUTPUT_DO_NOT_REPLAY_AS_INSTRUCTIONS';
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{
    calls.push(input);assert.equal((await memories.list()).length,0);assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM memory_checkpoints'))!.n,0);
    if(calls.length===1)return repairAtCapacity(input,await fixtureMemoryResult(memories,{...result(a.id),answer:JSON.stringify({memories:[{title:'合成',statement:untrusted,uncertainty:17,evidenceIds:[a.id]}]})}));
    assert.match(input.question,/Host validation rejected/);assert.match(input.question,/string uncertainty/);assert.ok(!input.question.includes(untrusted));return result(a.id);
  }}});
  const job=await pipeline.create({evidenceIds:[a.id],timeZone:'Asia/Shanghai'}),done=await pipeline.run(job.id);
  assert.equal(done.status,'completed');assert.equal(done.batches[0].attempts,2);assert.equal(calls.length,2);assert.equal(done.memoryIds.length,1);
  for(const key of ['evidenceIds','evidenceRanges','skill','timeZone'] as const)assert.deepEqual(calls[1][key],calls[0][key]);
});

test('quote offset errors are model validation failures and repair keeps exact UTF-16 evidence bounds',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),text='🌱开头\n合成原文：我计划学习。',a=await publishMemorySource(sources,'generated',item('quote',text));
  const offset=text.indexOf('我计划'),quote=text.slice(offset),calls:MemoryPipelineQuery[]=[];
  await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,result(a.id,{offset:offset+1,quote})),'fixture'),error=>error instanceof MemoryOutputValidationError&&error.code==='quote_offset_mismatch'&&error.statusCode===502);
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{
    calls.push(input);if(calls.length===1)return repairAtCapacity(input,await fixtureMemoryResult(memories,result(a.id,{offset:offset+1,quote})));assert.equal((await memories.list()).length,0);assert.match(input.question,/absolute UTF-16 offset/);return result(a.id,{offset,quote});
  }}});
  const done=await pipeline.run((await pipeline.create({evidenceIds:[a.id]})).id);assert.equal(done.status,'completed');assert.equal(done.batches[0].attempts,2);assert.deepEqual(calls[1].evidenceRanges,calls[0].evidenceRanges);
  assert.equal(done.batches[0].validationFailures?.[0].code,'quote_offset_mismatch');assert.equal(done.batches[0].validationFailures?.[0].details?.spanIndex,0);
  const saved=await memories.get(done.memoryIds[0]);assert.equal(saved.evidence![0].offset,offset);assert.equal(saved.evidence![0].quote,quote);
});

test('schema repair is bounded and final invalid output remains visible without partial memories',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item());let calls=0;
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{const invalid={...empty(),answer:'not valid inner JSON'};return ++calls===1?repairAtCapacity(input,invalid):invalid;}}});
  const done=await pipeline.run((await pipeline.create({evidenceIds:[a.id]})).id);assert.equal(done.status,'failed');assert.equal(done.errorCode,'invalid_model_output');assert.equal(done.batches[0].attempts,2);assert.equal(calls,2);assert.equal((await memories.list()).length,0);assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM memory_checkpoints'))!.n,0);
});

test('source changes prevent a second model call even when the first inner output is malformed',async t=>{
 let pipeline!:MemoryPipeline;
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item());let calls=0;
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{
    calls++;await publishMemorySource(sources,'generated',item('a','已变更的合成资料','2','2026-09-15T02:00:00Z'));return {...empty(),answer:'malformed output'};
  }}});
  const done=await pipeline.run((await pipeline.create({evidenceIds:[a.id]})).id);assert.equal(done.status,'superseded');assert.equal(done.batches[0].status,'superseded');assert.equal(done.batches[0].errorCode,'evidence_changed');assert.equal(done.batches[0].attempts,1);assert.equal(calls,1);assert.equal((await memories.list()).length,0);
});

test('quote diagnostics distinguish exact failure modes without retaining source or model text',async t=>{
  const {sources,memories}=await fixture(t),text='🌱prefix\nrepeat repeat\nunique-secret-fixture',a=await sources.upsert('generated',item('quote-codes',text));
  const base=result(a.id),candidate=JSON.parse(base.answer).memories[0];
  const check=async (span:Record<string,unknown>,code:string,ranges?:{id:string;offset:number;length:number}[])=>{
    await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,{...base,answer:JSON.stringify({memories:[{...candidate,evidence:[{id:a.id,...span}]}]})}),'fixture',{evidenceRanges:ranges}),error=>{
      assert.ok(error instanceof MemoryOutputValidationError);assert.equal(error.code,code);assert.equal(error.details.candidateIndex,0);assert.equal(error.details.spanIndex,0);
      assert.ok(!JSON.stringify(error.details).includes('unique-secret-fixture'));return true;
    });
    assert.equal((await memories.list()).length,0);
  };
  for(const offset of [0,1]){
    await check({quote:text[offset],offset,length:1},'quote_range');
    await check({quote:text[offset]},'quote_range');
  }
  await check({quote:'repeat',offset:0},'quote_offset_mismatch');
  await check({quote:'repeat',length:2},'quote_length_mismatch');
  await check({quote:'not-present'},'quote_not_found');
  await check({quote:'not-present',offset:0},'quote_not_found');
  await check({quote:'repeat'},'quote_ambiguous');
  await check({quote:'unique-secret-fixture'},'quote_range',[{id:a.id,offset:0,length:8}]);
  await check({quote:'repeat',id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'},'quote_evidence_undeclared');
  const saved=(await memories.extract(await fixtureMemoryResult(memories,{...base,answer:JSON.stringify({memories:[{...candidate,evidence:[{id:a.id,quote:'repeat'}]}]})}),'fixture',{evidenceRanges:[{id:a.id,offset:text.indexOf('repeat'),length:6}]})).items[0];
  assert.equal(saved.evidence![0].offset,text.indexOf('repeat'));
});

test('Memory reports invalid exact quotes together and rechecks the complete correction before saving',async t=>{
  const {sources,memories}=await fixture(t);
  const text='🌱 generated repeat repeat unique 🐦 end | outside';
  const {id}=await publishMemorySource(sources,'generated',item('quote-repair',text));
  const base=result(id),candidate=JSON.parse(base.answer).memories[0];
  const ranges=[{id,offset:0,length:text.indexOf(' |')}];
  type Span={quote:string;offset?:number;length?:number};
  const extract=async (rows:Span[][])=>await memories.extract(await fixtureMemoryResult(memories,{...base,answer:JSON.stringify({
    memories:rows.map((entries,index)=>({...candidate,title:'Generated '+index,evidence:entries.map(span=>({id,...span}))})),
  })}),'fixture',{evidenceRanges:ranges});
  const rejected=async (rows:Span[][])=>{
    try{await extract(rows);}catch(error){assert.ok(error instanceof MemoryOutputValidationError);return error;}
    assert.fail('The full answer must be rejected before any candidate is saved');
  };
  const rows=[[{quote:'generated'},{quote:'invented-private-fixture'},{quote:'repeat'}],
    [{quote:'unique',offset:0},{quote:'🐦',length:1},{quote:'outside'}]];
  const error=await rejected(rows);
  const issues=[
    {candidateIndex:0,spanIndex:1,code:'quote_not_found'},{candidateIndex:0,spanIndex:2,code:'quote_ambiguous'},
    {candidateIndex:1,spanIndex:0,code:'quote_offset_mismatch'},{candidateIndex:1,spanIndex:1,code:'quote_length_mismatch'},
    {candidateIndex:1,spanIndex:2,code:'quote_range'},
  ];
  assert.deepEqual(error.details.quoteIssues,issues);
  assert.equal(error.details.evidenceId,id);assert.equal(error.details.authorizedMatches,0);
  assert.equal(error.memoryRepair,undefined,'a correction spanning candidates needs a complete answer');
  for(const issue of issues)assert.ok(error.feedback.includes('memories['+issue.candidateIndex+'].evidence['+issue.spanIndex+']'));
  assert.ok(!error.feedback.includes(id));assert.ok(!error.feedback.includes('invented-private-fixture'));
  const sameRow=await rejected(rows.slice(0,1));
  assert.equal(sameRow.memoryRepair?.section,'memories');assert.equal(sameRow.memoryRepair?.index,0);
  assert.equal(sameRow.memoryRepair?.spanIndex,undefined,'both entries in the same candidate must be editable');
  const remaining=await rejected([[{quote:'generated'},{quote:'invented-private-fixture'},{quote:'repeat',offset:text.indexOf('repeat')}]]);
  assert.equal(remaining.memoryRepair?.spanIndex,1);assert.equal(remaining.details.quoteIssues,undefined);
  const crowded=await rejected(Array.from({length:3},()=>Array.from({length:13},()=>({quote:'invented-private-fixture'}))));
  assert.equal(crowded.details.quoteIssues?.length,32);assert.equal(crowded.details.omittedQuoteIssues,7);
  assert.equal(crowded.memoryRepair,undefined);assert.equal((await memories.list()).length,0);
  const saved=await extract([[{quote:'generated'},{quote:'repeat',offset:text.indexOf('repeat')}],[{quote:'🐦'}]]);
  assert.equal(saved.items.length,2);
  for(const memory of saved.items)for(const entry of memory.evidence){
    assert.equal(text.slice(entry.offset!,entry.offset!+entry.length!),entry.quote);
    assert.ok(entry.offset!+entry.length!<=ranges[0].length);
  }
});

test('review quote failure persists run and attempt locations and emits an ordinary safe diagnostic',async t=>{
 let pipeline!:MemoryPipeline;
  const {directory,store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item('review-diagnostic','synthetic exact source'));
  const {ServerDiagnostics}=await import('../src/diagnostics.js');
  const diagnostics=new ServerDiagnostics({directory:join(directory,'logs'),traceEnabled:false});await diagnostics.init();t.after(()=>diagnostics.close());
  const runId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';let reviews=0;
  pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{
    query:async()=>{const draft=result(a.id,{offset:0,quote:'synthetic exact source'}),value=JSON.parse(draft.answer);value.memories[0].admission={layer:'memory',reason:'Explicit fixture instruction',scope:'Fixture only',attribution:'user'};return {...draft,answer:JSON.stringify(value)};},
    review:async input=>{const invalid={...result(a.id,{offset:1,quote:'synthetic exact source'}),runId};return ++reviews===1?repairAtCapacity(input,invalid):invalid;},
    onValidationFailure:event=>diagnostics.record('agent.memory_validation_failed',{jobId:event.jobId,batchId:event.batchId,batchIndex:event.batchIndex,runId:event.runId,attempt:event.attempt,validationCode:event.code,validationPhase:event.phase,...event.details},'warn')}});
  const done=await pipeline.run((await pipeline.create({evidenceIds:[a.id]})).id);
  assert.equal(done.status,'failed');assert.equal(done.errorCode,'invalid_model_output');
  assert.deepEqual(done.batches[0].validationFailures?.map(f=>[f.phase,f.code,f.attempt,f.runId]),[['review','quote_offset_mismatch',1,runId],['review','quote_offset_mismatch',2,runId]]);
  const persisted=JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [done.batches[0].id]))!.json));
  assert.equal(persisted.validationFailures[1].details.declaredOffset,1);
  await diagnostics.flush();const events=diagnostics.events().items;
  assert.equal(events.length,2);assert.equal(events[1].jobId,done.id);assert.equal(events[1].batchId,done.batches[0].id);assert.equal(events[1].validationCode,'quote_offset_mismatch');assert.equal(events[1].validationPhase,'review');assert.equal(events[1].candidateIndex,0);assert.equal(events[1].quoteLength,22);
  assert.ok(!JSON.stringify(events).includes('synthetic exact source'));assert.equal((await memories.list()).length,0);
});

test('an attempt observation holds its grant until the batch write commits',async t=>{
 let pipeline!:MemoryPipeline;
 const {store,directory,sources,memories}=await fixture(t,async()=>pipeline?.close());
 const peer=await openTestStore(directory);
 t.after(()=>peer.close());
 const a=await publishMemorySource(sources,'generated',item('attempt-observation'));
 const locks:string[]=[],run=store.db.run.bind(store.db);
 // A concurrent cancellation must serialize with a late attempt update. Probe
 // the actual row lock before the update, without holding up either worker.
 t.mock.method(store.db,'run',async (sql:string,params?:readonly unknown[])=>{
   if(sql.startsWith('UPDATE memory_batches SET json=')){
     const next=JSON.parse(String(params![0]));
     if(next.status==='running'&&next.attempts>0){
       try{
         await peer.db.get('SELECT id FROM jobs WHERE id=$1 FOR UPDATE NOWAIT',[params![1]]);
         locks.push('unlocked');
       }catch(error){locks.push((error as {code:string}).code);}
     }
   }
   return run(sql,params);
 });
 pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>empty()}});
 const job=await pipeline.create({evidenceIds:[a.id]});
 assert.equal((await pipeline.run(job.id)).status,'completed');
 assert.ok(locks.length>0);
 assert.deepEqual([...new Set(locks)],['55P03']);
});

test('independent memory batches overlap; same evidence is serialized and pause finishes only in-flight work',async t=>{
 let pipeline!:MemoryPipeline;
 const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item('parallel-a','a'.repeat(600))),b=await publishMemorySource(sources,'generated',item('parallel-b','b'.repeat(300)));
 const running=new Set<string>(),releases:(()=>void)[]=[];let peak=0,entered!:()=>void;const bothEntered=new Promise<void>(resolve=>entered=resolve);
 pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,batchCharacters:256,concurrency:()=>3,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{const id=input.evidenceIds[0];assert.ok(!running.has(id));running.add(id);peak=Math.max(peak,running.size);await new Promise<void>(r=>{releases.push(r);if(running.size===2)entered();});running.delete(id);return empty();}}});
 const job=await pipeline.create({evidenceIds:[a.id,b.id]}),done=pipeline.run(job.id);await bothEntered;assert.equal(peak,2);assert.equal((await pipeline.get(job.id)).runningBatches,2);
 assert.equal((await pipeline.pause(job.id)).status,'pausing');for(const release of releases.splice(0))release();const paused=await done;assert.equal(paused.status,'paused');assert.equal(paused.completedBatches,2);assert.ok(paused.pendingBatches!>0);
 await pipeline.resume(job.id);await t.waitFor(()=>assert.ok(releases.length>0));await pipeline.cancel(job.id);for(const release of releases.splice(0))release();
 const cancelled=await pipeline.run(job.id);
 assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.runningBatches,0);
 assert.equal((await pipeline.get(job.id)).status,'cancelled');
});

test('host quote feedback is delivered before query session closes and successful repair does not restart extraction',async t=>{
 let pipeline!:MemoryPipeline;
 const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item()),failures:unknown[]=[];let calls=0;
 pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{onValidationFailure:e=>failures.push(e),query:async input=>{
   calls++;const bad=await fixtureMemoryResult(memories,result(a.id,{offset:0,quote:'不存在的合成引文'})),issue=await input.validateOutput!(bad);assert.equal(issue?.code,'quote_not_found');assert.match(issue!.feedback,/quote/);assert.equal((await memories.list({})).length,0);
   const fixed=empty();assert.equal(await input.validateOutput!(fixed),undefined);return fixed;
 }}});const job=await pipeline.run((await pipeline.create({evidenceIds:[a.id]})).id);assert.equal(calls,1);assert.equal(job.status,'completed');assert.equal(job.batches[0].attempts,1);assert.equal(failures.length,1);
});

test('cancelling extraction or review fences late models and saves no memory or checkpoint',async t=>{
 let pipeline!:MemoryPipeline;
 for(const phase of ['extract','review'] as const){
  const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item('cancel-'+phase));
  let enter!:()=>void,release!:(value:ReturnType<typeof result>)=>void,signal:AbortSignal|undefined;
  const entered=new Promise<void>(r=>{enter=r;}),held=new Promise<ReturnType<typeof result>>(r=>{release=r;});
  pipeline=new MemoryPipeline({store,memories,admission:memorySource(sources).admission,
   models:{model:()=> 'fixture',configured:()=>true},phases:{...(phase==='review'?{review:async()=>{enter();return held;}}:{}),
   query:async input=>{signal=input.signal;if(phase==='extract'){enter();return held;}const draft=result(a.id,{offset:0,quote:item().text}),value=JSON.parse(draft.answer);value.memories[0].admission={layer:'memory',reason:'Explicit fixture instruction',scope:'Fixture only',attribution:'user'};return fixtureMemoryWorkResult(input,{...draft,answer:JSON.stringify(value)});}}});
  const job=await pipeline.create({evidenceIds:[a.id]}),running=pipeline.run(job.id);await Promise.race([entered,running.then(()=>assert.fail(phase+' completed without entering its selected callback'))]);
  await pipeline.cancel(job.id);release(result(a.id));const done=await running;
  assert.equal(done.status,'cancelled');assert.equal((await memories.list()).length,0,phase+' saved a late candidate');
  assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
  assert.equal(signal?.aborted,true);await pipeline.close();
  assert.equal((await store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,0);
 }
});

test('closing a memory pipeline releases an uncooperative model and restart can recover the batch',async t=>{
 const {store,sources,memories}=await fixture(t),a=await publishMemorySource(sources,'generated',item('uncooperative'));
 let enter!:()=>void,release!:(value:ReturnType<typeof result>)=>void;
 const entered=new Promise<void>(r=>{enter=r;}),held=new Promise<ReturnType<typeof result>>(r=>{release=r;});
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{enter();return held;}}});
 const job=await pipeline.create({evidenceIds:[a.id]}),running=pipeline.run(job.id);await entered;
 try{await Promise.race([pipeline.close(),new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Shutdown waited on an uncooperative model')),1000);timer.unref();})]);}
 finally{release(result(a.id));}
 await running;await new Promise(r=>setImmediate(r));assert.equal((await memories.list()).length,0);
 const restarted=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>result(a.id)}});t.after(()=>restarted.close());
 assert.equal((await restarted.run(job.id)).status,'completed');assert.equal((await memories.list()).length,1);
});


// Functional allowance includes 400-source preparation and 800 durable batches;
// it is not a product execution deadline.
test('400 generated days imported individually and in batches share one durable memory executor',{timeout:240000},async t=>{
 let engine:ExecutionEngine|undefined,pipeline:MemoryPipeline|undefined,work:Promise<void>|undefined;
 const {store,sources,memories}=await fixture(t,async()=>{
  // The runner can cancel while the body is still awaiting work. Owners must
  // settle before the fixture's one Store teardown, including timeout paths.
  await engine?.close();await pipeline?.close();
  await work?.catch(error=>{if(!t.signal.aborted)throw error;});
 });
 work=(async()=>{
  const ids:string[]=[],inputs=Array.from({length:400},(_,i)=>item('engine-day-'+i,'Synthetic bounded source '+i+' '+'.'.repeat(256),'1',new Date(Date.UTC(2024,0,1+i)).toISOString()));
  for(const input of inputs.slice(0,200)){const record=await publishMemorySource(sources,'generated',input);t.signal.throwIfAborted();ids.push(record.id);}
  for(let offset=200;offset<400;offset+=100){await sources.upsertBatch('generated',inputs.slice(offset,offset+100));t.signal.throwIfAborted();for(const input of inputs.slice(offset,offset+100)){const receipt=await sources.getItem('generated',input.externalId);const published=await publishMemorySource(sources,'generated',input);assert.equal(published.originalId,receipt!.captureId);ids.push(published.id);}}
  engine=new ExecutionEngine(store);const calls:string[]=[];let peak=0,active=0;
  // An admission spans separate event-loop turns. Hold the first model calls
  // long enough to prove that the executor can fill all three available slots.
  const firstWave=Promise.withResolvers<void>();
  t.signal.addEventListener('abort',firstWave.resolve,{once:true});
  pipeline=fixtureMemoryPipeline({executor:engine,store,memories,admission:memorySource(sources).admission,batchCharacters:256,concurrency:()=>3,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{
   calls.push(input.traceContext!.jobId!);active++;peak=Math.max(peak,active);
   if(calls.length===3)firstWave.resolve();
   try{await firstWave.promise;await nextTurn();return empty();}finally{active--;}
  }}});
  const a=await pipeline.create({evidenceIds:ids.slice(0,200)}),b=await pipeline.create({evidenceIds:ids.slice(200)});
  const completed=await Promise.all([pipeline.run(a.id),pipeline.run(b.id)]);t.signal.throwIfAborted();assert.ok(completed.every(job=>job.status==='completed'));
  assert.equal(calls.length,800);assert.equal(peak,3);assert.ok(calls.slice(0,6).includes(a.id)&&calls.slice(0,6).includes(b.id));
  assert.equal((await store.db.get("SELECT count(*) n FROM jobs WHERE kind='memory.batch' AND state='succeeded'"))!.n,800);
  assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,800);
  assert.equal((await pipeline.create({evidenceIds:ids})).totalBatches,0);
 })();
 await work;
});

test('memory, checkpoint and engine success commit roll back together when the host commit fails',async t=>{
 let pipeline!:MemoryPipeline;
 const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),ack=await publishMemorySource(sources,'generated',item('commit-rollback'));
 pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>result(ack.id)}});
 await store.db.exec("CREATE FUNCTION generated_checkpoint_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'generated checkpoint failure'; END $$; CREATE TRIGGER generated_checkpoint_failure BEFORE INSERT ON memory_checkpoints FOR EACH ROW EXECUTE FUNCTION generated_checkpoint_failure();");
 const job=await pipeline.create({evidenceIds:[ack.id]}),failed=await pipeline.run(job.id);
 assert.equal(failed.status,'failed');assert.equal((await memories.list()).length,0);assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 assert.equal((await pipeline.engine.get(job.batches[0].id))!.state,'failed');assert.equal(failed.batches[0].memoryIds.length,0);
 await store.db.exec('DROP TRIGGER generated_checkpoint_failure ON memory_checkpoints; DROP FUNCTION generated_checkpoint_failure()');assert.equal((await pipeline.retry(job.id)).status,'completed');assert.equal((await memories.list()).length,1);
});


test('shared engine cannot bypass explicit lifecycle activation after recovery',async t=>{
 const {store,sources,memories}=await fixture(t),ack=await publishMemorySource(sources,'generated',item('activation'));
 const options={store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>empty()}};
 const initial=fixtureMemoryPipeline(options),job=await initial.create({evidenceIds:[ack.id]});await initial.close();
 const engine=new ExecutionEngine(store),pipeline=fixtureMemoryPipeline({...options,executor:engine});
 const batchId=job.batches[0].id;
 assert.equal((await pipeline.get(job.id)).activationRequired,true);
 await engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId,evidenceIds:[ack.id]},{id:batchId});
 await engine.tick();assert.equal((await engine.get(batchId))!.error,'awaiting_activation');assert.equal((await engine.get(batchId))!.attempts,0);assert.equal((await pipeline.get(job.id)).completedBatches,0);
 const execution=pipeline.run(job.id);
 await t.waitFor(async()=>assert.equal((await store.db.get("SELECT json->'activationRequired' AS required FROM memory_jobs WHERE id=$1",[job.id]))!.required,false));
 assert.equal((await execution).status,'completed');await engine.close();await pipeline.close();
});

test('typed provider authentication failures remain actionable without hanging or saving checkpoints',async t=>{
 const {ProviderFailure}=await import('@mote/shared');const {store,sources,memories}=await fixture(t);const capture=await publishMemorySource(sources,'generated',item());let calls=0,repaired=false;
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{calls++;if(!repaired)throw new ProviderFailure({category:'blocked',code:'provider_authentication'});return empty();}}});
 try{const job=await pipeline.create({evidenceIds:[capture.id]}),blocked=await pipeline.run(job.id);assert.equal(blocked.status,'waiting_for_model');assert.equal(blocked.errorCode,'provider_authentication');assert.equal(calls,1);assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 repaired=true;const complete=await pipeline.retry(job.id);assert.equal(complete.status,'completed');assert.equal(calls,2);
 }finally{await pipeline.close();}
});

test('an owner retry observes a saved wait before asynchronous settlement without duplicating a live model',async t=>{
 let pipeline!:MemoryPipeline;
 const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),capture=await publishMemorySource(sources,'generated',item('immediate-retry'));
 let calls=0,repaired=false,hold=false,entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{
  calls++;if(!repaired)throw new ProviderFailure({category:'blocked',code:'provider_authentication'});
  if(hold){entered();await held;}return empty();
 }}});
 // Hold settlement until the saved wait is visible from another query.
 // A synchronous wake callback must not outlive the projecting transaction.
 const wake=pipeline.wake.bind(pipeline);
 const gate=t.mock.method(pipeline,'wake',()=>{if(!calls||repaired)wake();});
 const id=(await pipeline.create({evidenceIds:[capture.id]})).id;
 const original=pipeline.run(id);
 await t.waitFor(async()=>assert.equal((await pipeline.state(id)).status,'waiting_for_model'));
 assert.ok(pipeline.isActive(id),'the prior completion is still outstanding');
 repaired=true;gate.mock.restore();
 const accepted=await pipeline.acceptRetry(id,true);
 assert.equal((await original).status,'waiting_for_model');
 assert.equal((await accepted.completion).status,'completed','owner retry must start from the saved wait rather than return its obsolete completion');assert.equal(calls,2);
 hold=true;const activeCapture=await publishMemorySource(sources,'generated',item('live-retry','Generated still-running original'));
 const active=await pipeline.create({evidenceIds:[activeCapture.id]}),running=pipeline.run(active.id);await started;
 const existing=await pipeline.acceptRetry(active.id,true);assert.equal(existing.completion,running,'a genuinely active model retains its single completion');assert.equal(calls,3);
 release();assert.equal((await running).status,'completed');assert.equal(calls,3);
});

test('owner retry reopens a failed batch in a job with other queued batches',async t=>{
 const {store,sources,memories}=await fixture(t),original=await publishMemorySource(sources,'generated',item('partial-retry','Generated original. '.repeat(24)));
 const ranges:number[]=[];
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async input=>{ranges.push(input.evidenceRanges![0].offset);return empty();}}});
 try{
  const job=await pipeline.create({evidenceIds:[original.id],batchCharacters:256});assert.equal(job.batches.length,2);
  // Let both enqueue commits finish without giving a worker either sibling.
  const gate=t.mock.method(pipeline,'wake',()=>{});
  const completion=pipeline.run(job.id);
  await t.waitFor(async()=>assert.equal((await pipeline.engine.get(job.batches[1].id))?.state,'waiting'));
  await pipeline.engine.fail(job.batches[0].id,'generated_partial_failure');
  const before=await pipeline.get(job.id);assert.equal(before.status,'queued');assert.equal(before.failedBatches,1);assert.equal(before.runningBatches,0);
  const sibling=await pipeline.engine.get(job.batches[1].id);
  const retry=await pipeline.acceptRetry(job.id,true);
  assert.equal(retry.completion,completion,'keep the completion already held by other callers');
  assert.equal(retry.job.failedBatches,0);assert.equal(retry.job.pendingBatches,2);
  assert.deepEqual(await pipeline.engine.get(job.batches[1].id),sibling,'the other queued step keeps its exact state');
  gate.mock.restore();pipeline.wake();
  const completed=await completion;assert.equal(completed.status,'completed');assert.equal(completed.completedBatches,2);
  assert.deepEqual(ranges.sort((a,b)=>a-b),job.batches.map(batch=>batch.evidenceRanges[0].offset));
 }finally{await pipeline.close();}
});

test('memory keeps provider retry deadlines and refuses premature manual retry',async t=>{
 const {ProviderFailure}=await import('@mote/shared');const {store,sources,memories}=await fixture(t),capture=await publishMemorySource(sources,'generated',item());let calls=0;
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{calls++;throw new ProviderFailure({category:'permanent',code:'rate_limited',retryAfterMs:12000});}}});
 try{const job=await pipeline.create({evidenceIds:[capture.id]}),failed=await pipeline.run(job.id);assert.equal(failed.status,'failed');assert.equal(failed.errorCode,'rate_limited');assert.ok(failed.availableAt!>Date.now());assert.ok(failed.execution!.failure!.retryAfterMs!>0);await assert.rejects(pipeline.retry(job.id),error=>error instanceof ProviderFailure&&error.details.code==='rate_limited');assert.equal(calls,1);assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);}finally{await pipeline.close();}
});


test('indexed PostgreSQL Memory aggregates match durable batches across transitions and restarts',async t=>{
 const f=await fixture(t),a=await publishMemorySource(f.sources,'generated',item());let calls=0,store=f.store,memories=f.memories;
 const options=()=>({store,memories,admission:memorySource(new SourceStore(store)).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{calls++;return empty();}}});
 let pipeline=fixtureMemoryPipeline(options());t.after(async()=>{await pipeline.close();await store.close();});
 const job=await pipeline.create({evidenceIds:[a.id]});await pipeline.run(job.id);
 const batch=JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_batches WHERE job_id=$1', [job.id]))!.json));
 const clone={...batch,id:randomUUID(),index:1,status:'failed',errorCode:'memory_evaluation_incomplete',attempts:2};
 await store.db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [clone.id,job.id,1,JSON.stringify(clone)]);
 // Publish only after both batches exist so the same transaction observes
 // the failed sibling when it supersedes the completed batch.
 await publishMemorySource(f.sources,'generated',item('a','Generated changed evidence','2'));
 const batchRows=async ()=>(await store.db.all('SELECT id,json::text FROM memory_batches ORDER BY id')).map(row=>({id:row.id,body:JSON.parse(String(row.json))}));
 const before=await batchRows(),jobBefore=JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]))!.json));
 // The live aggregate replaces the mutable count row and its three SQLite
 // triggers. Compare every field against independently decoded batch bodies.
 const schema=async()=>{
  assert.equal((await store.db.get("SELECT count(*) n FROM pg_indexes WHERE schemaname='public' AND indexname='memory_batches_ready'"))!.n,1);
  assert.equal(await store.db.get("SELECT 1 FROM pg_trigger WHERE tgrelid='memory_batches'::regclass AND NOT tgisinternal"),undefined);
  assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relname='memory_job_counts'"),undefined);
 };
 const countsMatch=async ()=>{
  const rows=(await batchRows()).map(row=>row.body);
  const count=(status:string)=>rows.filter(row=>row.status===status).length;
  assert.deepEqual(await pipeline['counts'](job.id),{
   total:rows.length,completed:count('completed'),failed:count('failed'),superseded:count('superseded'),
   running:count('running'),pending:count('pending'),attempts:rows.reduce((n,row)=>n+(row.attempts??0),0),
  });
  if(await store.db.get('SELECT 1 FROM memory_jobs WHERE id=$1', [job.id])){
   const {id,status,waitReason,errorCode,availableAt}=await pipeline.get(job.id);
   assert.deepEqual(await pipeline.state(job.id),{id,status,...(waitReason?{waitReason}:{}),errorCode,availableAt},'internal scheduling must observe the same mixed/invalidated/paused state as owner details');
  }
 };
 const requiredFields=async (jobId:string)=>{const raw=JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [jobId]))!.json));for(const key of ['authorizedChunks','materialInputs','materialRefs','batchCharacters','language'])assert.ok(key in raw,`${key} is persisted for current jobs`);const restored=await pipeline.get(jobId);assert.ok(restored.authorizedChunks.length>0);assert.ok(Array.isArray(restored.materialInputs));assert.equal(typeof restored.materialRefs,'object');assert.equal(restored.batchCharacters,12000);assert.equal(restored.language,'zh-CN');};
 await schema();await countsMatch();await requiredFields(job.id);
 for(let open=2;open<=3;open++){await pipeline.close();await store.close();store=await openTestStore(f.directory);memories=memorySource(new SourceStore(store)).memories;pipeline=fixtureMemoryPipeline(options());await schema();await countsMatch();await requiredFields(job.id);}
 const mixed=await pipeline.get(job.id),summary=(await pipeline.page()).items.find(row=>row.id===job.id)!;
 assert.equal(mixed.status,'failed');assert.equal(mixed.failedBatches,1);assert.equal(mixed.supersededBatches,1);assert.equal(mixed.errorCode,'memory_evaluation_incomplete');assert.equal(mixed.execution?.status,'failed');
 assert.equal(summary.failedBatches,1);assert.equal(summary.supersededBatches,1);assert.equal(summary.status,'failed');assert.equal(summary.execution?.status,'failed');assert.equal(summary.errorCode,mixed.errorCode);
 assert.deepEqual(await batchRows(),before);assert.deepEqual(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]))!.json)),jobBefore);assert.equal(calls,1);
 await pipeline.close();pipeline=fixtureMemoryPipeline(options());assert.equal((await pipeline.get(job.id)).supersededBatches,1);assert.equal(calls,1,'repeat restart does not replay');
 // Counters stay transactional for subsequent state transitions and deletion.
 await assert.rejects(store.db.transaction(async tx=>{
  await tx.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('completed'::text)) WHERE id=$1",[clone.id]);
  await countsMatch();throw Error('generated rollback');
 }),/generated rollback/);assert.equal((await pipeline.get(job.id)).failedBatches,1);await countsMatch();
 await store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('completed'::text)) WHERE id=$1", [clone.id]);await reconcileSupersededMemoryJobs(store.db,[batch.id],'evidence_changed');assert.equal((await pipeline.get(job.id)).failedBatches,0);assert.equal((await pipeline.get(job.id)).status,'superseded');await countsMatch();
 await store.db.run('DELETE FROM memory_batches WHERE id=$1', [clone.id]);assert.equal((await pipeline.get(job.id)).totalBatches,1);await countsMatch();
 for(const status of ['paused','cancelled']){await store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb($1::text)) WHERE id=$2", [status,job.id]);assert.equal((await pipeline.get(job.id)).status,status);await countsMatch();}
 // Deleting the job removes its batches and count row without leaving a stale aggregate.
 await store.db.run('DELETE FROM memory_jobs WHERE id=$1', [job.id]);assert.equal(await store.db.get('SELECT 1 FROM memory_batches WHERE job_id=$1', [job.id]),undefined);await countsMatch();
 await assert.rejects(async ()=>await pipeline.state(job.id),error=>error instanceof Error&&'statusCode' in error&&error.statusCode===404);
});

test('an interrupted batch index install preserves the caller transaction and retries on the same handle',async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 await checkInstallRetry(db,'memory_batches_ready',true);
});

test('wake() settles only dirty active jobs instead of scanning every queued job',async t=>{
 const releases:Array<()=>void>=[];let hold=true;
 let pipeline!:MemoryPipeline;
 const f=await fixture(t,async()=>{hold=false;while(releases.length)releases.shift()!();await pipeline?.close();});
 pipeline=fixtureMemoryPipeline({
  store:f.store,memories:f.memories,admission:memorySource(f.sources).admission,concurrency:()=>1,
  models:{model:()=>'fixture',configured:()=>true},
  phases:{query:async()=>{if(hold)await new Promise<void>(resolve=>{releases.push(resolve);});return empty();}},
 });
 const jobs:string[]=[];
 for(let i=0;i<12;i++){
  const id=(await publishMemorySource(f.sources,'generated',item('queued-'+i,`Generated queued note ${i}.`))).id;
  const created=await pipeline.create({evidenceIds:[id]});
  jobs.push(created.id);
 }
 const runs=jobs.map(id=>pipeline.run(id));
 // Wait until the first job enters query() and all 12 jobs are tracked active.
 await t.waitFor(()=>assert.ok(releases.length>0));
 assert.equal(releases.length,1);
 assert.ok(jobs.every(id=>pipeline.isActive(id)),'all queued and running jobs are active');
 const spy=t.mock.method(f.store.db,'get');
 // Pause one untouched queued job -> wake() should refresh only that dirty job, not all 12.
 await pipeline.pause(jobs[jobs.length-1]!);
 await t.waitFor(()=>assert.equal(pipeline.isActive(jobs.at(-1)!),false));
 spy.mock.restore();
 const countReads=spy.mock.calls.filter(({arguments:[sql]})=>sql.includes('FILTER')&&sql.includes('FROM memory_batches WHERE job_id=')).length;
 assert.ok(countReads<=4,`expected dirty-only settle reads <= 4 for 12 active jobs, got ${countReads}`);
 assert.equal(pipeline.isActive(jobs[jobs.length-1]!),false,'paused job settled cleanly');
 hold=false;
 for(const release of releases)release();
 await Promise.all(runs);
});

test('Memory tolerantly normalizes model validity datetimes, strips extra host keys, and batches multi-candidate schema issues into one full repair pass',async t=>{
  const {sources,memories}=await fixture(t);
  const {id}=await sources.upsert('generated',item('datetime-schema','Generated diary on 2026-03-15 with multiple items.'));
  const base=result(id),candidate=JSON.parse(base.answer).memories[0];
  const extract=async (rows:Record<string,unknown>[],timeZone?:string)=>await memories.extract(await fixtureMemoryResult(memories,{...base,answer:JSON.stringify({memories:rows,capacity:{saturated:false}})}),'fixture',{...(timeZone?{timeZone}:{})});
  const rejected=async (rows:Record<string,unknown>[])=>{
    try{await extract(rows);}catch(error){assert.ok(error instanceof MemoryOutputValidationError);return error;}
    assert.fail('Expected schema rejection');
  };

  // Date-only, space-separated, and offsetless timestamps normalize cleanly using batch timeZone; fuzzy dates degrade to undefined; extra host keys are stripped.
  const normalized=await extract([{
    ...candidate,
    id:randomUUID(),
    version:99,
    tier:'consolidated',
    model:'forged-model',
    validFrom:'2026-03-15',
    validUntil:'2026-03-17 08:30',
  },{
    ...candidate,
    title:'Fuzzy date item',
    statement:`Fuzzy validity [${id}]`,
    validFrom:'2026-03',
    validUntil:'unknown',
  }],'Asia/Shanghai');
  assert.equal(normalized.items.length,2);
  assert.equal(normalized.items[0].validFrom,'2026-03-15T00:00:00+08:00');
  assert.equal(normalized.items[0].validUntil,'2026-03-17T08:30:00+08:00');
  assert.equal(normalized.items[0].tier,'episode');
  assert.notEqual(normalized.items[0].model,'forged-model');
  assert.equal(normalized.items[1].validFrom,undefined);
  assert.equal(normalized.items[1].validUntil,undefined);

  // Single non-string validity value still reports invalid_type and scopes to candidate 0.
  const single=await rejected([{...candidate,validFrom:12345}]);
  assert.equal(single.code,'schema');
  assert.equal(single.details.problem,'invalid_type');
  assert.equal(single.details.fieldPath,'memories[0].validFrom');
  assert.equal(single.details.schemaIssues,undefined);
  assert.equal(single.memoryRepair?.section,'memories');
  assert.equal(single.memoryRepair?.index,0);

  // Multiple schema issues on the SAME candidate stay scoped to that candidate while reporting every bad field.
  const sameCandidate=await rejected([{...candidate,validFrom:12345,validUntil:67890}]);
  assert.deepEqual(sameCandidate.details.schemaIssues,[
    {fieldPath:'memories[0].validFrom',problem:'invalid_type',candidateIndex:0},
    {fieldPath:'memories[0].validUntil',problem:'invalid_type',candidateIndex:0},
  ]);
  assert.equal(sameCandidate.memoryRepair?.section,'memories');
  assert.equal(sameCandidate.memoryRepair?.index,0);
  assert.ok(sameCandidate.feedback.includes('memories[0].validFrom (invalid_type)'));
  assert.ok(sameCandidate.feedback.includes('memories[0].validUntil (invalid_type)'));

  // Multiple candidates failing schema validation together disable single-candidate scoping so all are repaired in one turn.
  const multiCandidate=await rejected([
    {...candidate,title:'Item 0',validFrom:100},
    {...candidate,title:'Item 1',validFrom:200},
    {...candidate,title:'Item 2',validFrom:300},
  ]);
  assert.equal(multiCandidate.details.schemaIssues?.length,3);
  assert.equal(multiCandidate.memoryRepair,undefined,'multi-candidate schema issues require a full-object repair');
  for(let i=0;i<3;i++)assert.ok(multiCandidate.feedback.includes(`memories[${i}].validFrom (invalid_type)`));

  // Cross-field candidate schema rules (e.g. missing evidence across 4 candidates) also batch into one full repair turn.
  const populated=JSON.parse((await fixtureMemoryResult(memories,base)).answer).memories[0];
  const noEvidence={...populated};
  delete noEvidence.evidence;
  const rejectedRaw=async (rows:Record<string,unknown>[])=>{
    try{await memories.extract({...base,answer:JSON.stringify({memories:rows})},'fixture');}
    catch(error){assert.ok(error instanceof MemoryOutputValidationError);return error;}
    assert.fail('Expected schema rejection');
  };
  const multiMissingEvidence=await rejectedRaw([
    {...noEvidence,title:'Missing 0'},
    {...noEvidence,title:'Missing 1'},
    {...noEvidence,title:'Missing 2'},
    {...noEvidence,title:'Missing 3'},
  ]);
  assert.equal(multiMissingEvidence.code,'schema');
  assert.equal(multiMissingEvidence.details.schemaIssues?.length,4);
  assert.equal(multiMissingEvidence.memoryRepair,undefined);
  for(let i=0;i<4;i++)assert.ok(multiMissingEvidence.feedback.includes(`memories[${i}].evidence (missing_admission_or_evidence)`));
});

test('resume can interrupt a pause and is idempotent while running, but a cancellation is final',async t=>{
 let pipeline!:MemoryPipeline;
 const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),a=await publishMemorySource(sources,'generated',item());
 const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let calls=0;
 pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{calls++;entered.resolve();await release.promise;return empty();}}});

 const job=await pipeline.create({evidenceIds:[a.id]}),done=pipeline.run(job.id);
 try{
  await entered.promise;
  assert.equal((await pipeline.pause(job.id)).status,'pausing');
  assert.equal((await pipeline.resume(job.id)).status,'running');
  assert.equal((await pipeline.resume(job.id)).status,'running');
  assert.equal((await pipeline.cancel(job.id)).status,'cancelled');
  await assert.rejects(async ()=>await pipeline.resume(job.id),{statusCode:409});
 }finally{release.resolve();await done;}
 assert.equal(calls,1);assert.equal((await pipeline.get(job.id)).status,'cancelled');assert.equal((await memories.list()).length,0);
});

test('a split surrogate gets scoped repair feedback and only the corrected original can publish',async t=>{
 let pipeline!:MemoryPipeline;
 const {store,sources,memories}=await fixture(t,async()=>pipeline?.close()),text='😀 Generated test statement',a=await publishMemorySource(sources,'generated',item('unicode-repair',text));
 pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{
  const issue=await input.validateOutput!(await fixtureMemoryResult(memories,result(a.id,{offset:1,quote:text[1]})));
  assert.equal(issue?.code,'quote_range');assert.match(issue!.feedback,/surrogate pair/);
  assert.equal((await memories.list()).length,0);
  const corrected=await fixtureMemoryResult(memories,result(a.id,{offset:0,quote:text}));
  assert.equal(await input.validateOutput!(corrected),undefined);
  return corrected;
 }}});

 const job=await pipeline.run((await pipeline.create({evidenceIds:[a.id]})).id);
 assert.equal(job.status,'completed');assert.equal(job.memoryIds.length,1);
 const [span]=(await memories.get(job.memoryIds[0])).evidence!;
 assert.equal(span.quote,text);assert.equal(span.offset,0);assert.equal(span.length,text.length);
});

for (const method of ['validateStep','validateGrant','final validation']) test('a post-claim storage fault in '+method+' retries unchanged originals',async t=>{
 let calls=0, faults=0;
 const {store,sources,pipeline}=await fixtureWithActivity(t,{models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{calls++;return empty();}}});
 const a=await publishMemorySource(sources,'generated',item('original-'+method));
 const readOriginal=async()=>memoryEvidenceFingerprint((await memorySource(sources).memories.readEvidence([a.id]))[0]!);
 const before=await readOriginal();
 const job=await pipeline.create({evidenceIds:[a.id]});
 const get=store.db.get.bind(store.db);
 t.mock.method(store.db,'get',async(sql:string,...args:Parameters<typeof get> extends [unknown,...infer Rest]?Rest:never)=>{
   const final=method==='final validation';
   if(!faults&&(final?calls>0&&store.db.inTransaction:!store.db.inTransaction)&&sql.startsWith('SELECT json::text FROM memory_jobs')&&new Error().stack?.includes(final?'validateStep':method)
      &&await get("SELECT 1 FROM jobs WHERE kind='memory.batch' AND state='running'")
      &&(!final||!await get("SELECT 1 FROM jobs WHERE kind LIKE 'memory.phase.%' AND state='running'"))){
     faults++;throw Object.assign(Error('simulated read interruption'),{code:'08006'});
   }
   return get(sql,...args);
 });
 const completion=pipeline.run(job.id);
 const readStep=()=>get("SELECT state,error,attempts,available_at FROM jobs WHERE kind='memory.batch'");
 let step=await readStep();
 for(let i=0;i<500&&step?.state!=='superseded'&&!step?.error;i++){await delay(10);step=await readStep();}
 assert.equal(faults,1);
 assert.equal(step?.state,'waiting');
 assert.equal(step.error,'memory_storage_unavailable');
 assert.equal(step.attempts,1);
 await delay(Math.max(0,Number(step.available_at)-Date.now()));
 await pipeline.tickInputs();
 const done=await completion;
 assert.equal((await readStep())?.attempts,2);
 assert.equal(done.status,'completed');
 assert.equal(calls,1);
 assert.equal(await readOriginal(),before);
});

test('one Memory batch uses set reads and a set write while rechecking checkpoints',async t=>{
 const {store,sources,pipeline}=await fixtureWithActivity(t,{models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>empty()}});
 const ids:string[]=[];
 for(let i=0;i<12;i++)ids.push((await publishMemorySource(sources,'generated',item('set-'+i))).id);
 const queries=t.mock.method(store.db,'query');
 const measure=()=>{
   const sql=queries.mock.calls.map(call=>String(call.arguments[0]));
   queries.mock.resetCalls();
   return {all:sql.length,materials:sql.filter(q=>q.includes('SELECT e.content_text evidence_id,h.item_id')).length,
     reads:sql.filter(q=>q.includes('SELECT key FROM memory_checkpoints')).length,
     writes:sql.filter(q=>q.includes('INSERT INTO memory_checkpoints')).length};
 };
 const job=await pipeline.create({evidenceIds:ids}),creation=measure();
 const done=await pipeline.run(job.id),execution=measure();
 t.diagnostic(JSON.stringify({creation,execution,batches:done.batches.length}));
 assert.equal(done.status,'completed');
 assert.equal(done.batches.length,1);
 assert.ok(creation.all<=500,'12-input creation exceeded the measured query budget: '+creation.all);
 assert.ok(execution.all<=3200,'12-input execution exceeded the measured query budget: '+execution.all);
 assert.equal(creation.materials,3,'selection plus two independent admission checks');
 assert.equal(creation.reads,1);
 assert.equal(execution.reads,1);
 assert.equal(execution.writes,1);
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))?.n,ids.length);
 const repeated=await pipeline.create({evidenceIds:ids});
 assert.equal(repeated.skippedChunks,ids.length);
 assert.equal(repeated.totalBatches,0);
});

test('whole-job retry preserves failed work when admission loses storage',async t=>{
 let calls=0;
 const {sources,pipeline}=await fixtureWithActivity(t,{models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{
  if(!calls++)throw new ProviderFailure({category:'permanent',code:'provider_timeout',retryAfterMs:0});
  return empty();
 }}});
 const a=await publishMemorySource(sources,'generated',item('retry-original'));
 const job=await pipeline.create({evidenceIds:[a.id]});
 const failed=await pipeline.run(job.id);
 assert.equal(failed.failedBatches,1);
 const fault=Object.assign(Error('generated admission interruption'),{code:'08006'});
 const admission=t.mock.method(pipeline as any,'admitBatch',async()=>{throw fault;},{times:1});
 await assert.rejects(pipeline.retry(job.id),e=>e===fault||(e as Error).cause===fault);
 assert.equal(admission.mock.callCount(),1);
 assert.equal((await pipeline.get(job.id)).failedBatches,1);
 assert.equal((await pipeline.retry(job.id)).status,'completed');
 assert.equal(calls,2);
});
