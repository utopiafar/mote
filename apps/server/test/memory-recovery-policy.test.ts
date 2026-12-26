import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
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
import {generatedMemoryOutput} from './fixtures/memory-planning.js';
import {fixtureTopicResult} from './fixtures/model-authorization.js';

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
