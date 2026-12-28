import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ProviderFailure} from '@mote/shared';
import {AgentProviderError} from '@mote/agent';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {retainFailureContext} from '../src/execution-failures.js';
import {fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {RANGE_SELECTION_PERSONAL_RECIPE,SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import type {MemoryJobDetail} from '../src/memory-pipeline.js';
import {generatedMemoryOutput} from './fixtures/memory-planning.js';
import {authorizeFixtureModels,fixtureTopicResult,setFixtureModelProcessing} from './fixtures/model-authorization.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

const empty=()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:randomUUID()});
async function fixture(t:any){const directory=mkdtempSync(join(tmpdir(),'mote-recovery-policy-')),store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});const record=await publishMemorySource(sources,'generated',{externalId:'a',revision:'1',text:'Generated original that must retain its exact scope.',observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'original'});const close=async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});};return {close,directory,store,memories,record,admission:materialAdmission};}
test('typed temporary transport failure resumes the same range automatically within shared recovery',async t=>{
 const f=await fixture(t),inputs:any[]=[];
 const pipeline=fixtureMemoryPipeline({...f,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async input=>{inputs.push(input);if(inputs.length===1)throw new ProviderFailure({category:'transient',code:'provider_unavailable',retryAfterMs:0});return empty();}}});t.after(async()=>{await pipeline.close();await f.close();});
 const job=await pipeline.create({evidenceIds:[f.record.id]}),done=await pipeline.run(job.id);assert.equal(done.status,'completed');assert.equal(inputs.length,2);assert.equal(done.totalBatches,1);assert.deepEqual(inputs[0].evidenceRanges,inputs[1].evidenceRanges);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
});
test('temporary failure stops at the shared three attempts without recursive scope changes',async t=>{
 const f=await fixture(t);let calls=0;
 const pipeline=fixtureMemoryPipeline({...f,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{calls++;throw new ProviderFailure({category:'transient',code:'provider_network',retryAfterMs:0});}}});t.after(async()=>{await pipeline.close();await f.close();});
 const done=await pipeline.run((await pipeline.create({evidenceIds:[f.record.id]})).id);assert.equal(done.status,'failed');assert.equal(calls,3);assert.equal(done.totalBatches,1);assert.equal(done.batches[0].attempts,3);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});
for(const [label,error,expected] of [['unknown generic model failure',new AgentProviderError(),'provider_failed'],['real provider context limit',new ProviderFailure({category:'permanent',code:'processing_limit'}),'processing_limit']] as const)test(`${label} is not automatically replayed`,async t=>{
 const f=await fixture(t);let calls=0;
 const pipeline=fixtureMemoryPipeline({...f,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{calls++;throw error;}}});t.after(async()=>{await pipeline.close();await f.close();});
 const done=await pipeline.run((await pipeline.create({evidenceIds:[f.record.id]})).id);assert.equal(done.status,'failed');assert.equal(calls,1);assert.equal(done.batches[0].errorCode,expected);assert.equal(done.totalBatches,1);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});
test('a known temporary review failure reuses the valid draft during automatic recovery',async t=>{
 const f=await fixture(t);let extracts=0,reviews=0;
 const pipeline=fixtureMemoryPipeline({...f,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{extracts++;return empty();},review:async(_input,draft)=>{reviews++;if(reviews===1)throw new ProviderFailure({category:'transient',code:'provider_network',retryAfterMs:0});return draft;}}});t.after(async()=>{await pipeline.close();await f.close();});
 const done=await pipeline.run((await pipeline.create({evidenceIds:[f.record.id]})).id);assert.equal(done.status,'completed');assert.equal(extracts,1);assert.equal(reviews,2);assert.equal(done.totalBatches,1);
});
for(const phase of ['extract','review'] as const)test(`a terminal generic ${phase} failure retains its trusted not-started fact without replay`,async t=>{
 const f=await fixture(t),runId=randomUUID();let extracts=0,reviews=0;
 const fail=()=>{throw retainFailureContext(new AgentProviderError({category:'transient',code:'provider_failed',executionStarted:false},{source:'runtime',stage:'startup',code:'service_tier_mismatch'}),{runId,phase,causeCode:'service_tier_mismatch'});};
 const pipeline=fixtureMemoryPipeline({...f,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{extracts++;if(phase==='extract')fail();return empty();},review:async()=>{reviews++;return fail();}}});t.after(async()=>{await pipeline.close();await f.close();});
 const job=await pipeline.create({evidenceIds:[f.record.id]}),done=await pipeline.run(job.id);
 assert.equal(done.status,'failed');assert.equal(done.batches[0].errorCode,'provider_failed');assert.equal(extracts,1);assert.equal(reviews,phase==='review'?1:0);
 const receipt=await f.store.db.get("SELECT failure_json::text AS json FROM jobs WHERE operation_id=$1 AND kind LIKE 'memory.phase.%' AND (input#>>'{phase}')=$2 AND failure_json IS NOT NULL", ['memory:'+job.id,phase]);
 assert.ok(receipt);const failure=JSON.parse(String(receipt.json));assert.equal(failure.executionStarted,false);assert.equal(failure.runId,runId);assert.equal(failure.causeCode,'service_tier_mismatch');assert.equal(failure.category,'permanent');assert.equal(failure.attempt,1);
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});
test('HTTP retry rejects cancelled work during admission instead of swallowing rejection behind 202',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-retry-http-'));const config:ConfigurationPlatformOptions={path:(dir)+'/mote.yaml',privateCredential:{token:'generated-retry-owner-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>empty()}});t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
 await node.sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});const record=await node.sources.upsert('generated',{externalId:'a',revision:'1',text:'Generated original.',observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'original'});
 await node.materialOrganizer.tick();const material=(await node.materials.list({sourceId:'generated'})).items[0];const job=await node.memoryPipeline.create({evidenceIds:await node.materials.evidenceIds(material.ref)});await node.memoryPipeline.cancel(job.id);
 const response=await node.app.inject({method:'POST',url:'/api/memory-jobs/'+job.id+'/retry',headers:{authorization:'Bearer '+config.privateCredential!.token}});assert.equal(response.statusCode,409,response.body);assert.equal(response.json().error,'conflict');assert.equal((await node.memoryPipeline.get(job.id)).status,'cancelled');
});

for(const failure of ['provider_failed','processing_limit'] as const)test(`an exact batch retry preserves the terminal sibling and its saved extraction (${failure})`,async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-retry-one-batch-')),token='generated-scoped-retry',headers={authorization:'Bearer '+token};
 const config:ConfigurationPlatformOptions={path:join(dir,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},initialDocument:{
  version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
  execution:{insightIntervalHours:0,memoryConcurrency:1},models:{deployment:{model:'generated-model',provider:'custom',
   protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated-only',allowUnauthenticatedLocal:false}},diagnostics:{enabled:false}
 }};
 let firstBatch:string|undefined,failing=true;
 const calls:{batchId:string;phase?:string;ranges:unknown}[]=[];
 const node=await buildApp(config,{backgroundWorker:false,defaultMemoryReviewMode:'independent',createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
  const topic=fixtureTopicResult(input);if(topic)return topic;
  const batchId=input.traceContext!.batchId!,phase=input.traceContext?.phase;
  firstBatch??=batchId;calls.push({batchId,phase,ranges:input.evidenceRanges});
  if(failing&&batchId===firstBatch&&phase==='review')throw new ProviderFailure({category:'permanent',code:'provider_failed'});
  if(failing&&batchId!==firstBatch)throw new ProviderFailure({category:'permanent',code:failure});
  const bridge=await startBridge(reader,input);
  try{return {...empty(),answer:generatedMemoryOutput(input),evidenceReadRanges:bridge.deliveredRanges,evidenceDependencies:bridge.evidenceDependencies};}
  finally{await bridge.close();}
 }})});
 t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
 await node.app.ready();
 const evidenceIds=[randomUUID(),randomUUID()];
 for(const id of evidenceIds){
  const note=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId:'generated-retry',deviceName:'Generated',
   platform:'import',capturedAt:'2026-05-01T00:00:00Z',text:'Generated original '+id+'. '+'A bounded synthetic original paragraph. '.repeat(175)}});
  assert.equal(note.statusCode,201,note.body);
 }
 const created=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds}});assert.equal(created.statusCode,202,created.body);
 const id=created.json().id,before=await node.memoryPipeline.run(id);
 assert.equal(before.batches.length,2);
 const sibling=before.batches.find(b=>b.id===firstBatch)!,selected=before.batches.find(b=>b.id!==firstBatch)!;
 assert.equal(sibling.errorCode,'provider_failed');assert.equal(selected.errorCode,failure);
 assert.ok(sibling);assert.ok(selected);assert.equal(sibling.phase,'review');assert.equal(selected.phase,'extract');
 const pins=async ()=>await node.store.db.all("SELECT metadata_json->>'output_hash' AS output_hash,content_text AS input_hash FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 ORDER BY id", [sibling.id]);
 const priorPins=await pins(),numCalls=calls.length;assert.equal(priorPins.length,1);
 const retry=(batchId:string)=>node.app.inject({method:'POST',url:'/api/memory-jobs/'+id+'/retry',headers,payload:{batchId}});
 assert.equal((await retry(randomUUID())).statusCode,409);
 assert.equal(calls.length,numCalls);
 failing=false;
 const response=await retry(selected.id);assert.equal(response.statusCode,202,response.body);
 const done=await node.memoryPipeline.run(id),recovered=done.batches.find(b=>b.id===selected.id)!,untouched=done.batches.find(b=>b.id===sibling.id)!;
 assert.equal(recovered.status,'completed');
 // Only a capacity rejection repartitions the original frozen target.
 // The independent receipts belong to the two actual reviewed children.
 const reviewed=failure==='processing_limit'?done.batches.filter(b=>recovered.supersededBy?.includes(b.id)).sort((a,b)=>a.index-b.index):[recovered];
 if(failure==='processing_limit'){
  const [range]=selected.evidenceRanges;
  const half=Math.floor(range.length/2);
  assert.equal(reviewed.length,2);
  assert.deepEqual(reviewed.map(b=>b.id),recovered.supersededBy);
  assert.deepEqual(reviewed.map(b=>b.evidenceRanges),[[{...range,length:half}],[{...range,offset:range.offset+half,length:range.length-half}]]);
 }else assert.equal(recovered.supersededBy,undefined);
 for(const batch of reviewed){
  assert.equal(batch.status,'completed');
  assert.equal(batch.reviewReceipt?.decision,'independent');
 }
 assert.deepEqual(recovered.evidenceRanges,selected.evidenceRanges);assert.equal(done.configuration?.fingerprint,before.configuration?.fingerprint);
 assert.equal(untouched.status,'failed');assert.equal(untouched.errorCode,sibling.errorCode);assert.equal(untouched.attempts,sibling.attempts);
 assert.deepEqual(await pins(),priorPins);
 assert.deepEqual(calls.slice(numCalls).map(c=>[c.batchId,c.phase,c.ranges]),reviewed.flatMap(batch=>[[batch.id,'extract',batch.evidenceRanges],[batch.id,'review',batch.evidenceRanges]]));
 assert.equal((await retry(selected.id)).statusCode,409);
});

const retrySource='generated-automatic-retry';
type RetryFailure='memory_publication_failed'|'memory_evaluation_incomplete'|'model_failed'|'provider_unavailable';

// Use source intake for the original grant. POST /api/memory-jobs would start
// with owner authority and could hide an accidental renewal on retry.
async function automaticRetryFixture(t:TestContext,{
 reviewed=false,siblings=false,failure='memory_publication_failed',turnOffDuringExtract=false,
}:{reviewed?:boolean;siblings?:boolean;failure?:RetryFailure;turnOffDuringExtract?:boolean}={}){
 const dir=mkdtempSync(join(tmpdir(),'mote-automatic-retry-')),token='generated-automatic-retry-owner',headers={authorization:'Bearer '+token};
 const config:ConfigurationPlatformOptions={path:join(dir,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},initialDocument:{
  version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
  execution:{insightIntervalHours:0,memoryConcurrency:1},models:{deployment:{model:'generated-original',provider:'custom',
   protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated-only',allowUnauthenticatedLocal:false}},diagnostics:{enabled:false}
 }};
 let node!:Awaited<ReturnType<typeof buildApp>>,initial=true;
 const calls:{batchId:string;phase:string;runId:string;model:string;authority?:string}[]=[],topics:(string|undefined)[]=[];
 const open=async()=>{
  node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
   const authority=node.modelAuthorization.currentKind,topic=fixtureTopicResult(input);
   if(topic){topics.push(authority);return topic;}
   const {batchId,phase}=input.traceContext!;
   assert.ok(batchId&&phase);
   const runId=randomUUID();
   calls.push({batchId,phase,runId,model:settings.model,authority});
   if(initial&&failure==='model_failed')throw Error('Generated extraction failure');
   if(initial&&failure==='provider_unavailable')throw new ProviderFailure({category:'permanent',code:failure,executionStarted:false,retryAfterMs:60000});
   if(turnOffDuringExtract&&calls.length===1)await setFixtureModelProcessing(node,'off');
   const [record]=await reader.evidence({ids:[input.evidenceRanges![0].id]});
   const id=record.id,quote=record.ocrText.trim();
   const candidate={domain:'personal',title:'Generated sketching preference',statement:quote+' ['+id+']',uncertainty:'',
    admission:{layer:'memory',reason:'Stated preference',scope:'Sketching',attribution:'user'},evidenceIds:[id],evidence:[{id,quote}]};
   const output=JSON.parse(generatedMemoryOutput(input,[candidate]));
   if(initial&&failure==='memory_evaluation_incomplete'&&phase===(reviewed?'review':'extract')){
    output.coverage[0]={...output.coverage[0],state:'incomplete',reason:'The final passage remains unassessed.'};
   }
   return {runId,answer:JSON.stringify(output),citations:[{id,capturedAt:record.capturedAt,appName:record.appName,excerpt:''}],trace:[]};
  }})});
  await node.app.ready();
 };
 await open();
 t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
 await authorizeFixtureModels(node);
 const settings=node.lifecycle.settings();
 await node.lifecycle.save({revision:node.configService.revision,settings:{...settings,batchCharacters:256}});
 await node.sources.register({id:retrySource,name:'Generated retry source',kind:'custom',deviceId:'fixture',platform:'import'});
 await node.sourcePipelines.configure(retrySource,{settleSeconds:0});
 const recipe=reviewed?RANGE_SELECTION_PERSONAL_RECIPE:SINGLE_PASS_PERSONAL_RECIPE;
 await node.memoryRecipeSettings.configure({sourceId:retrySource,recipes:[recipe]});
 const add=(externalId:string,revision='1')=>node.sources.upsert(retrySource,{externalId,revision,observedAt:'2026-05-01T00:00:00Z',
  kind:'message',layer:'original',document:{contentRole:'authored'},
  text:`I prefer ${externalId} ink when sketching landscapes. I label each drawing in the same ink so that I can find it easily in my collection of field notebooks. Edition ${revision}.`});
 await add('blue');
 if(siblings)await add('green');
 await node.materialOrganizer.tick();await node.sourcePipelines.tick();
 const restore=failure==='memory_publication_failed'?await rejectPgWrites(node.store,'memory_checkpoints'):undefined;
 let failed:MemoryJobDetail;
 try{
  assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true),1);
  const [job]=await node.memoryPipeline.list();
  assert.equal(job.automaticGrants?.length,siblings?2:1);
  if(turnOffDuringExtract){
   // The first admitted batch drains. Its sibling cannot enter the model.
   await t.waitFor(async()=>{
    const current=await node.memoryPipeline.get(job.id);
    assert.equal(current.failedBatches,1);
    assert.ok(current.batches.some(b=>b.status==='pending'&&b.errorCode==='background_model_authorization_required'));
   },{timeout:10000});
   failed=await node.memoryPipeline.get(job.id);
  }else failed=await node.memoryPipeline.run(job.id);
 }finally{await restore?.();}
 initial=false;
 const id=failed.id,path='/api/memory-jobs/'+id,operationId='memory:'+id;
 const read=async()=>{
  const response=await node.app.inject({url:path,headers});
  assert.equal(response.statusCode,200,response.body);
  return response.json<MemoryJobDetail>();
 };
 const retry=(payload:{batchId?:string;modelProfileId?:string})=>node.app.inject({method:'POST',url:path+'/retry',headers,payload});
 const setExclusions=async(excludedSourceIds:string[])=>{
  const {revision}=await node.modelAuthorization.view();
  const response=await node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers,
   payload:{action:'exclude',revision,operationId:randomUUID(),excludedSourceIds}});
  assert.equal(response.statusCode,200,response.body);
  return response.json();
 };
 const steps=async()=>(await node.executor.list({operationId})).items.filter(step=>step.operationId===operationId);
 const authorities=async()=>Object.fromEntries(await Promise.all((await steps()).map(async step=>
  [step.id,await node.modelAuthorization.stepAuthority(step.id)] as const)));
 const drain=async()=>{
  await node.executor.drain(failed.batches.map(batch=>batch.id));
  const dependent=(await steps()).filter(step=>step.kind==='memory.topics');
  await node.executor.drain(dependent.map(step=>step.id));
  return read();
 };
 const retryBatch=async(batchId:string)=>{
  const response=await retry({batchId});
  assert.equal(response.statusCode,202,response.body);
  return drain();
 };
 assert.equal(failed.batches.length,siblings?2:1);
 assert.equal(failed.failedBatches,turnOffDuringExtract?1:failed.batches.length);
 for(const batch of failed.batches.filter(b=>b.status==='failed')){
  assert.equal(batch.errorCode,failure);
  assert.ok(batch.failureReceipt);
  assert.equal(batch.failureReceipt.code,failure);
  assert.equal(batch.failureReceipt.stepId,batch.id);
 }
 assert.ok(calls.length>0&&calls.every(call=>call.authority==='automatic'));
 assert.deepEqual(topics,[]);
 assert.deepEqual(await node.memories.list(),[]);
 const original=await authorities();
 for(const batch of failed.batches)assert.equal(original[batch.id],'automatic-memory:'+id);
 for(const grant of Object.values(original))assert.equal(grant,'automatic-memory:'+id);
 return {get node(){return node;},headers,path,failed:await read(),calls,topics,steps,original,authorities,read,retry,retryBatch,drain,add,setExclusions,
  async restart(){await node.app.close();await open();}};
}

test('scoped retry of an automatic publication never grants manual permission even if publication fails again',async t=>{
 const f=await automaticRetryFixture(t),[batch]=f.failed.batches;
 assert.equal((await f.retry({batchId:randomUUID()})).statusCode,409);
 assert.equal((await f.retry({batchId:batch.id,modelProfileId:f.failed.configuration!.profileId})).statusCode,400);
 assert.deepEqual((await f.read()).batches,f.failed.batches);
 assert.deepEqual(await f.authorities(),f.original);
 const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
 try{
  const again=await f.retryBatch(batch.id);
  assert.equal(again.batches[0].errorCode,'memory_publication_failed');
  assert.equal(again.batches[0].evaluation?.resultHash,batch.evaluation!.resultHash);
  assert.deepEqual(await f.node.memories.list(),[]);
  assert.deepEqual(f.calls.map(c=>c.phase),['extract']);
  assert.deepEqual(f.topics,[]);
 }finally{await restore();}
 const active=await f.authorities();
 await f.restart();
 assert.deepEqual({active,restored:await f.authorities()},{active:f.original,restored:f.original});
 const done=await f.retryBatch(batch.id);
 assert.equal(done.status,'completed',done.errorCode);
 assert.equal(done.memoryIds.length,1);
 assert.equal(done.batches[0].reviewReceipt?.draftRunId,f.calls[0].runId);
 assert.equal(done.batches[0].reviewReceipt?.resultHash,batch.evaluation!.resultHash);
 assert.deepEqual(f.calls.map(c=>c.phase),['extract']);
 assert.deepEqual(f.topics,['automatic']);
});

for(const reviewed of [false,true])test(`scoped retry preserves automatic authority and both ${reviewed?'reviewed':'direct'} publication receipts across restart`,async t=>{
 const f=await automaticRetryFixture(t,{reviewed,siblings:true});
 const {failed}=f,[selected,sibling]=failed.batches;
 const phases=async()=>(await f.steps()).filter(step=>step.pool==='memory.phase');
 const saved=await phases(),expected=reviewed?['extract','review']:['extract'];
 for(const batch of failed.batches){
  assert.deepEqual(f.calls.filter(c=>c.batchId===batch.id).map(c=>c.phase),expected);
  assert.ok(batch.attempts>0);
  assert.ok(batch.evaluation?.resultHash);
  const outputs=saved.filter(step=>step.input.batchId===batch.id);
  assert.deepEqual(outputs.map(step=>step.input.phase).sort(),expected);
  assert.ok(outputs.every(step=>step.state==='succeeded'&&step.input.inputHash));
 }
 const before=f.calls.length;
 const publish=async(batch:typeof selected)=>{
  const job=await f.retryBatch(batch.id),done=job.batches.find(b=>b.id===batch.id)!;
  assert.equal(done.status,'completed',done.errorCode);
  assert.deepEqual(done.evidenceRanges,batch.evidenceRanges);
  assert.deepEqual(job.configuration,failed.configuration);
  assert.deepEqual(job.automaticGrants,failed.automaticGrants);
  assert.equal(done.memoryIds.length,1);
  const card=await f.node.memories.get(done.memoryIds[0]),receipt=done.reviewReceipt;
  const [extract,review]=f.calls.filter(c=>c.batchId===batch.id);
  assert.equal(f.calls.length,before,'no extraction or review may be repeated');
  assert.ok(receipt);
  assert.equal(receipt.decision,reviewed?'independent':'not_required');
  assert.equal(receipt.draftRunId,extract.runId);
  assert.equal(receipt.reviewRunId,review?.runId);
  assert.equal(receipt.resultHash,batch.evaluation!.resultHash);
  assert.equal(card.runId,review?.runId??extract.runId);
  assert.equal(card.reviewRunId,review?.runId);
  assert.deepEqual(card.reviewReceipt,receipt);
  assert.equal(card.status,'published');
  assert.deepEqual(card.evidenceIds,[batch.evidenceRanges[0].id]);
  assert.deepEqual(await phases(),saved,'preserve both batches’ successful phase identities, inputs and attempts');
  return job;
 };
 await f.restart();
 assert.deepEqual(await f.authorities(),f.original);
 const partial=await publish(selected);
 assert.equal(partial.failedBatches,1);
 assert.deepEqual(partial.batches.find(b=>b.id===sibling.id),sibling);
 const dependents=(await f.steps()).filter(step=>step.kind==='memory.topics');
 assert.deepEqual(dependents.map(step=>[step.input.parentId,step.state]),[[selected.id,'succeeded']]);
 const active=await f.authorities();
 assert.equal((await f.retry({batchId:selected.id})).statusCode,409,'a completed selection is stale even beside a failure');
 await f.restart();
 const restored=await f.authorities(),current=await f.read();
 assert.deepEqual(current.batches,partial.batches);
 assert.deepEqual((await f.node.memories.list()).map(m=>m.id),partial.memoryIds);
 // A cached binding can mask a job-wide owner override until the next boot.
 const automatic={...f.original,[dependents[0].id]:f.original[selected.id]};
 assert.deepEqual({active,restored},{active:automatic,restored:automatic});
 assert.deepEqual(f.topics,['automatic']);

 // Replaying the sibling separately proves that its draft is still usable.
 const done=await publish(sibling);
 assert.equal(done.status,'completed');
 assert.equal(new Set(done.memoryIds).size,2);
 assert.deepEqual(new Set((await f.node.memories.list()).map(m=>m.id)),new Set(done.memoryIds));
 assert.deepEqual(f.topics,['automatic','automatic']);
});

test('scoped retry of an excluded publication cannot publish or dispatch a topic',async t=>{
 const f=await automaticRetryFixture(t),[batch]=f.failed.batches;
 const policy=await f.setExclusions([retrySource]);
 await f.restart();
 const parked=await f.retryBatch(batch.id);
 assert.deepEqual(f.calls.map(c=>c.phase),['extract']);
 assert.deepEqual(f.topics,[]);
 assert.deepEqual(parked.memoryIds,[]);
 assert.deepEqual(await f.node.memories.list(),[]);
 assert.equal(parked.batches[0].errorCode,'background_model_authorization_required');
 assert.deepEqual(parked.batches[0].evaluation,batch.evaluation);
 assert.deepEqual(await f.authorities(),f.original);
 await f.restart();
 assert.deepEqual(await f.node.modelAuthorization.view(),policy);
 assert.deepEqual(await f.authorities(),f.original);
 // Reopening automatic admission should finish the original work without
 // another retry request or a replacement extraction.
 await setFixtureModelProcessing(f.node,'off');
 await f.setExclusions([]);
 await setFixtureModelProcessing(f.node,'on');
 const resumed=await f.drain();
 assert.equal(resumed.status,'completed',resumed.errorCode);
 assert.equal(resumed.memoryIds.length,1);
 assert.equal(resumed.batches[0].reviewReceipt?.draftRunId,f.calls[0].runId);
 assert.equal(resumed.batches[0].reviewReceipt?.resultHash,batch.evaluation!.resultHash);
 assert.deepEqual(f.calls.map(c=>c.phase),['extract']);
 assert.deepEqual(f.topics,['automatic']);
});

test('scoped retry while off cannot authorize a pending sibling after restart and exclusion',async t=>{
 const f=await automaticRetryFixture(t,{siblings:true,turnOffDuringExtract:true});
 const selected=f.failed.batches.find(b=>b.status==='failed')!,pending=f.failed.batches.find(b=>b.status==='pending')!;
 assert.deepEqual(f.calls.map(c=>c.batchId),[selected.id]);
 const off=await f.retryBatch(selected.id);
 await f.restart();
 // Wake deferred admissions under an exclusion so the sibling actually
 // encounters the policy again, without waiting for its retry timer.
 assert.equal((await f.node.modelAuthorization.view()).state,'off');
 await f.setExclusions([retrySource]);
 await setFixtureModelProcessing(f.node,'on');
 const reopened=await f.drain();
 assert.deepEqual(f.calls.map(c=>c.batchId),[selected.id],'no model call for the pending sibling');
 assert.deepEqual(f.topics,[]);
 assert.deepEqual(await f.node.memories.list(),[]);
 for(const job of [off,reopened]){
  assert.deepEqual(job.memoryIds,[]);
  for(const batch of job.batches){
   assert.equal(batch.status,'pending');
   assert.equal(batch.errorCode,'background_model_authorization_required');
  }
  assert.equal(job.batches.find(b=>b.id===pending.id)!.attempts,pending.attempts);
 }
 assert.deepEqual(await f.authorities(),f.original);
});

for(const [failure,reviewed] of [
 ['memory_evaluation_incomplete',false],['memory_evaluation_incomplete',true],['model_failed',false],
] as const)test(`scoped retry of ${failure} repeats only ${reviewed?'review':'extraction'} under automatic authority`,async t=>{
 const f=await automaticRetryFixture(t,{reviewed,failure}),[batch]=f.failed.batches;
 assert.deepEqual(f.calls.map(c=>c.phase),reviewed?['extract','review','review']:['extract']);
 if(failure==='memory_evaluation_incomplete')assert.equal(batch.evaluation?.incompleteTargets,1);
 const before=f.calls.length;
 await f.restart();
 const done=await f.retryBatch(batch.id),[completed]=done.batches;
 assert.equal(done.status,'completed',done.errorCode);
 assert.equal(completed.id,batch.id);
 assert.deepEqual(completed.evidenceRanges,batch.evidenceRanges);
 assert.deepEqual(done.configuration,f.failed.configuration);
 assert.equal(done.memoryIds.length,1);
 assert.equal(completed.reviewReceipt?.draftRunId,f.calls[reviewed?0:before].runId);
 assert.equal(completed.reviewReceipt?.reviewRunId,reviewed?f.calls[before].runId:undefined);
 const active=await f.authorities();
 await f.restart();
 assert.deepEqual(f.calls.slice(before).map(c=>[c.batchId,c.phase,c.authority]),[[batch.id,reviewed?'review':'extract','automatic']]);
 assert.deepEqual(f.topics,['automatic']);
 assert.deepEqual(await f.authorities(),active);
 for(const grant of Object.values(active))assert.equal(grant,f.original[batch.id]);
});

for(const cause of ['stale evidence','cancelled','cooldown'] as const)test(`scoped retry rejects ${cause} without changing authority or receipts`,async t=>{
 const f=await automaticRetryFixture(t,{failure:cause==='cooldown'?'provider_unavailable':'memory_publication_failed'});
 const [batch]=f.failed.batches;
 if(cause==='stale evidence'){
  await f.add('blue','2');
  await f.node.materialOrganizer.tick();await f.node.sourcePipelines.tick();
 }else if(cause==='cancelled'){
  const cancelled=await f.node.app.inject({method:'POST',url:f.path+'/cancel',headers:f.headers});
  assert.equal(cancelled.statusCode,200,cancelled.body);
  assert.equal(cancelled.json().status,'cancelled');
 }else{
  // GET derives execution.failure.retryAfterMs from availableAt on every read.
  // Hold the clock still across the rejection to compare both full receipts.
  const now=Date.now();
  assert.ok(batch.availableAt!>now);
  t.mock.method(Date,'now',()=>now);
 }
 const prior=await f.read(),steps=await f.steps();
 const refused=await f.retry({batchId:batch.id});
 if(cause==='cooldown'){
  assert.equal(refused.statusCode,502,refused.body);
  assert.equal(refused.json().reason,'provider_unavailable');
  assert.ok(refused.json().retryAfterMs>0);
  assert.equal(refused.json().retryAfterMs,batch.availableAt!-Date.now());
  assert.equal(prior.batches[0].execution?.failure?.retryAfterMs,refused.json().retryAfterMs);
 }else assert.equal(refused.statusCode,409,refused.body);
 assert.deepEqual((await f.read()).batches,prior.batches);
 if(cause==='cooldown')t.mock.restoreAll();
 assert.deepEqual(await f.steps(),steps);
 assert.deepEqual(await f.authorities(),f.original);
 await f.restart();
 assert.deepEqual(await f.authorities(),f.original);
 assert.deepEqual(f.calls.map(c=>c.phase),['extract']);
 assert.deepEqual(f.topics,[]);
 assert.deepEqual(await f.node.memories.list(),[]);
});

test('scoped retry control keeps explicit owner model selection effective while automatic processing is off',async t=>{
 const f=await automaticRetryFixture(t,{failure:'model_failed'}),[batch]=f.failed.batches;
 const profile='generated-replacement',settings=f.node.modelSettings;
 const update=await f.node.app.inject({method:'PUT',url:'/api/model-settings/profiles/'+profile,headers:f.headers,
  payload:{revision:settings.view().revision,name:profile,settings:{...settings.select('memory').settings,model:'generated-renewed'}}});
 assert.equal(update.statusCode,200,update.body);
 await setFixtureModelProcessing(f.node,'off');
 const accepted=await f.retry({modelProfileId:profile});
 assert.equal(accepted.statusCode,202,accepted.body);
 const done=await f.drain();
 assert.equal(done.status,'completed',done.errorCode);
 assert.equal(done.configuration?.profileId,profile);
 assert.equal(done.batches[0].id,batch.id);
 assert.deepEqual(done.batches[0].evidenceRanges,batch.evidenceRanges);
 assert.equal(done.memoryIds.length,1);
 assert.deepEqual(f.calls.map(c=>[c.model,c.authority]),[['generated-original','automatic'],['generated-renewed','manual']]);
 assert.deepEqual(f.topics,['manual']);
 await f.restart();
 assert.equal((await f.node.modelAuthorization.view()).state,'off');
 assert.equal(await f.node.modelAuthorization.stepAuthority(batch.id),'owner-memory:'+done.id);
});

for(const action of ['exact only','bulk retry','owner renewal'] as const)for(const restart of [false,true])
test(`scoped retry parked after model failure, ${action} ${restart?'with':'without'} restart`,async t=>{
 const bulk=action==='bulk retry',renew=action==='owner renewal';
 const f=await automaticRetryFixture(t,{failure:'model_failed',siblings:!renew});
 const [selected,sibling]=f.failed.batches,before=f.calls.length;
 await setFixtureModelProcessing(f.node,'off');
 const parked=await f.retryBatch(selected.id);
 assert.equal(parked.status,'queued');
 assert.equal(parked.batches[0].status,'pending');
 assert.equal(parked.batches[0].errorCode,'background_model_authorization_required');
 if(sibling)assert.deepEqual(parked.batches[1],sibling);
 assert.equal(f.calls.length,before);
 assert.deepEqual(f.topics,[]);

 if(bulk){
  // Only the failed sibling qualifies this queued job for Retry all failed.
  const accepted=await f.node.app.inject({method:'POST',url:'/api/memory-jobs/retry-failed',headers:f.headers,payload:{}});
  assert.equal(accepted.statusCode,202,accepted.body);
  assert.deepEqual(accepted.json(),{retried:1,jobIds:[f.failed.id],skipped:0,skippedReasons:{}});
  const waiting=await f.drain();
  assert.deepEqual(waiting.batches.map(b=>[b.id,b.status,b.errorCode]),
   f.failed.batches.map(b=>[b.id,'pending','background_model_authorization_required']));
  assert.deepEqual(waiting.memoryIds,[]);
  assert.equal(f.calls.length,before);
  assert.deepEqual(f.topics,[]);
 }else if(renew){
  // Explicitly retry the one waiting job, including its reset extraction.
  const accepted=await f.retry({});
  assert.equal(accepted.statusCode,202,accepted.body);
 }
 if(restart)await f.restart();
 await setFixtureModelProcessing(f.node,'on');
 const done=await f.drain(),calls=f.calls.slice(before);
 const expected=bulk?f.failed.batches:[selected],authority=renew?'manual':'automatic';
 assert.equal(done.supersededBatches,0,done.errorCode);
 assert.deepEqual(done.configuration,f.failed.configuration);
 for(const original of expected){
  const batch=done.batches.find(b=>b.id===original.id)!;
  assert.equal(batch.status,'completed',batch.errorCode);
  assert.deepEqual(batch.evidenceRanges,original.evidenceRanges);
  const retried=calls.filter(c=>c.batchId===original.id);
  assert.deepEqual(retried.map(c=>[c.phase,c.authority]),[['extract',authority]]);
  assert.equal(batch.reviewReceipt?.draftRunId,retried[0].runId);
  assert.equal(batch.memoryIds.length,1);
 }
 if(sibling&&!bulk)assert.deepEqual(done.batches[1],sibling);
 else assert.equal(done.status,'completed',done.errorCode);
 assert.equal(calls.length,expected.length);
 assert.equal(done.memoryIds.length,expected.length);
 assert.deepEqual(f.topics,expected.map(()=>authority));
});
