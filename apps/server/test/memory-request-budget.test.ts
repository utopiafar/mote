import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {AgentResponseError,assembleHostContext,createHttpConversation,estimateSerializedTokens,resolveModelCapabilities,type QueryInput} from '@mote/agent';
import {ProviderFailure,type ContentHash} from '@mote/shared';
import {OPENCODE_GO_PROVIDER} from '@mote/shared/models';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {resolveHostOutput} from '../../../packages/agent/dist/host/run-session.js';
import {createRequestBudget} from '../../../packages/agent/dist/models/request-budget.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {retainFailureContext} from '../src/execution-failures.js';
import {materialId} from '../src/materials.js';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';
import {memoryWorkInstruction} from '../src/memory-work-contract.js';
import {assertMemoryRequestFits,httpMemoryRequestCapacity,memoryRequestUsage,memoryRequestSizer,type MemoryRequestCapacity} from '../src/memory-request-budget.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {MemoryPipeline,type MemoryPipelineQuery} from '../src/memory-pipeline.js';
import {reviewMemory} from '../src/memory-review.js';

const at='2026-11-01T08:00:00Z';

test('OpenCode Go Memory fits a long recording through the HTTP transport guard and reviews every original range',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-http-memory-budget-'));
 const {id:provider,baseUrl,protocol}=OPENCODE_GO_PROVIDER;
 const model='deepseek-v4.1-flash',maxTokens=16384;
 const config:ConfigurationPlatformOptions={
  path:join(directory,'mote.yaml'),privateCredential:{token:'generated-http-budget',tokenPath:'generated'},
  initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},
   server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
   models:{deployment:{model,provider,protocol,baseUrl,maxTokens,reasoningEffort:'max',apiKey:'generated',allowUnauthenticatedLocal:false},embedding:{model:'',baseUrl:'',apiKey:''}},
   diagnostics:{enabled:false,traceEnabled:false,level:'silent'}},
 };
 const {contextWindow}=resolveModelCapabilities({maxTokens});
 let sent=0,refused=0;
 const calls:{phase:string;ids:string[]}[]=[];
 const failures:unknown[]=[];
 const node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,reader)=>({
  configured:true,close:async()=>{},query:async input=>{
   const bridge=await startBridge(reader,input);
   try{
    const {system,tools,prompt,outputSchema}=assembleHostContext(input,bridge.seedEvidence,maxTokens);
    const budget=createRequestBudget(contextWindow,maxTokens,protocol);
    const body={model,max_tokens:maxTokens,tools,response_format:outputSchema,messages:[{role:'system',content:system},{role:'user',content:prompt}]};
    if(!budget.fit(body)){refused++;throw new ProviderFailure({category:'permanent',code:'processing_limit',executionStarted:false});}
    sent++;
    const members=(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members;
    assert.deepEqual(bridge.seedEvidence.map(record=>record.id),members.map(member=>member.id));
    assert.deepEqual(bridge.seedEvidence.map(record=>record.ocrText.length),members.map(member=>member.length));
    assert.ok(input.evidenceReadRanges!.length>=members.length);
    calls.push({phase:input.traceContext!.phase!,ids:members.map(member=>member.id)});
    return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID(),evidenceReadRanges:bridge.deliveredRanges,evidenceDependencies:bridge.evidenceDependencies};
   }catch(error){failures.push(error);throw error;}finally{await bridge.close();}
  },
 })});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 await node.app.ready();
 const sourceId='generated-http-recording';
 await node.sources.register({id:sourceId,name:'Generated HTTP recording',kind:'custom',deviceId:'generated',platform:'import'});
 const texts=Array.from({length:320},(_,index)=>`第${String(index).padStart(3,'0')}段合成转写：只读核对虚构的设备流水记录。`);
 const original=await node.sources.upsert(sourceId,{externalId:'recording',revision:'1',text:texts.join('\n'),observedAt:at,kind:'file',layer:'original',document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'}});
 const material=await node.materials.publish({id:materialId(sourceId,'segmented-recording'),kind:'mote.note',schemaVersion:1,title:'Generated segmented recording',origin:{sourceId,externalId:'segmented-recording',deviceId:'generated',firstAt:at,lastAt:at},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],
  blocks:texts.map((text,index)=>({id:'segment-'+index,kind:'text' as const,format:'plain',text,memberIds:[original.id],evidenceContext:{observedAt:new Date(Date.parse(at)+index*1000).toISOString(),document:{contentRole:'transcript' as const,recordedAt:at,timeBasis:'recorded' as const}}})),
  artifacts:[{key:'transcript',state:'ready',blockIds:texts.map((_,index)=>'segment-'+index)}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const evidenceIds=(await node.materials.input(material.ref,['transcript']))!.evidenceIds;
 assert.equal(evidenceIds.length,320);
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const response=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds,recipes:[{id:'mote.personal-memory',version:'5'}]}});
 assert.equal(response.statusCode,202,response.body);
 const job=await node.memoryPipeline.run(response.json().id);
 assert.equal(refused,0,'the HTTP transport accepts every planned request');
 if(failures.length)throw failures[0];
 assert.equal(job.status,'completed');
 assert.ok(job.batches.length>1,'the oversized original target list is partitioned before dispatch');
 assert.equal(job.inputPlans.completed,1);
 assert.equal(sent,job.batches.length*2);
 for(const phase of ['extract','review']){
  const delivered=calls.filter(call=>call.phase===phase).flatMap(call=>call.ids);
  assert.equal(delivered.length,evidenceIds.length);
  assert.deepEqual(new Set(delivered),new Set(evidenceIds));
 }
 assert.ok(job.batches.every(batch=>batch.reviewReceipt?.decision==='independent'));
 assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,evidenceIds.length);
});

test('the serialized request fits exactly at its buffered boundary and fails before dispatch just above it',async t=>{
 const id=randomUUID(),record={id,capturedAt:at,appName:'Generated audio',deviceId:'generated',ocrText:'合成的原始录音🧪'.repeat(600),provenance:{sourceId:'generated-budget',externalId:'generated-original',layer:'original',document:{recordedAt:at,contentRole:'transcript',timeBasis:'recorded'}}};
 const member:MemoryWorkMember={key:'a'.repeat(64),anchorKey:'a'.repeat(64) as ContentHash,id,offset:0,length:record.ocrText.length,fingerprint:'b'.repeat(64),contextTime:at,state:'pending',memoryIds:[]};
 const input:QueryInput={question:'Independently inspect the complete generated recording.',skill:'memory-strategy',responseMode:'memory-extraction',contextTime:at,evidenceIds:[id],evidenceRanges:[{id,offset:0,length:record.ocrText.length}],evidenceReadRanges:[{id,offset:0,length:record.ocrText.length}],taskContext:{turns:[],memoryWork:{members:[member],contextMembers:[],authorizedMembers:[member],history:[],workContract:'range-evaluation@1',instruction:memoryWorkInstruction([member])}}};
 const bridge=await startBridge({search:async()=>[],timeline:async()=>({items:[],nextCursor:null}),evidence:async()=>[record],activity:async()=>({}),devices:async()=>[]},input);t.after(()=>bridge.close());
 const assembled=assembleHostContext(input,bridge.seedEvidence,65536);
 const serialized=estimateSerializedTokens({system:assembled.system,tools:assembled.tools,prompt:assembled.prompt,outputSchema:assembled.outputSchema}).tokens;
 const base=serialized+128000,window=Math.ceil(base*10/9),capacity={contextWindow:window,maxOutputTokens:128000,draftTokens:65536};
 const usage=memoryRequestUsage(input,[record],capacity);
 assert.equal(usage.inputTokens,serialized,'the planner measures the real producer envelope, including Unicode, exact ranges, metadata, tools and schema');
 assert.equal(usage.totalTokens,window);assert.equal(usage.fits,true);assert.doesNotThrow(()=>assertMemoryRequestFits(input,[record],capacity));
 for(const deficit of [1,50000]){
  const smaller={...capacity,contextWindow:window-deficit};assert.equal(memoryRequestUsage(input,[record],smaller).fits,false);
  assert.throws(()=>assertMemoryRequestFits(input,[record],smaller),(error:unknown)=>error instanceof ProviderFailure&&error.details.code==='processing_limit'&&error.details.executionStarted===false);
 }
 const withDraft=memoryRequestUsage(input,[record],capacity,65536);assert.equal(withDraft.totalTokens-usage.totalTokens,65536,'planning reserves review draft space separately from the native output ceiling');assert.equal(withDraft.fits,false);
 const reviewed={...input,taskContext:{...input.taskContext!,untrustedMemoryDraft:{memories:[],coverage:[],generatedDetail:'x'.repeat(100000)}}};
 assert.throws(()=>assertMemoryRequestFits(reviewed,[record],capacity),ProviderFailure,'an unexpectedly large real review draft is rejected before calling the provider');
 assert.equal(bridge.deliveredRanges[0].length,record.ocrText.length,'budget rejection does not shorten the original or certify its coverage');
 const measure=memoryRequestSizer([record],capacity);
 for(const timeZone of ['UTC','Asia/Shanghai','UTC']){
  const request={...input,timeZone},consumer=await startBridge({search:async()=>[],timeline:async()=>({items:[],nextCursor:null}),evidence:async()=>[record],activity:async()=>({}),devices:async()=>[]},request);
  try{const actual=assembleHostContext(request,consumer.seedEvidence,capacity.draftTokens);assert.equal(measure(request).inputTokens,estimateSerializedTokens({system:actual.system,tools:actual.tools,prompt:actual.prompt,outputSchema:actual.outputSchema}).tokens,'repeated sizing preserves the real consumer envelope and each requested time zone');}finally{await consumer.close();}
 }
});

test('owner retry repartitions a saved overflow using current budgets without certifying or losing any old target',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-budget-retry-')),store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 const capacity:MemoryRequestCapacity={contextWindow:200000,maxOutputTokens:128000,draftTokens:16000};let budgetEnabled=false;
 const calls:{phase:string;ids:string[]}[]=[];
 const query=async(input:MemoryPipelineQuery)=>{
  assertMemoryRequestFits(input,await memories.readEvidence(input.evidenceIds),capacity);
  const members=(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members;
  calls.push({phase:input.traceContext!.phase!,ids:members.map(member=>member.id)});
  return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
 };
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=> 'gpt-6.1-terra',capacity:()=>budgetEnabled?capacity:undefined},phases:{query,review:(input,draft,strategy)=>reviewMemory(input,draft,query,{strategy})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-retry',name:'Generated retry recording',kind:'custom',deviceId:'generated',platform:'import'});
 const ids:string[]=[];
 for(let index=0;index<160;index++){const recordedAt=new Date(Date.parse(at)+index*1000).toISOString();ids.push((await publishMemorySource(sources,'generated-retry',{externalId:String(index),revision:'1',title:`Generated recording segment ${index} `+'generated metadata '.repeat(40),text:`Generated recording segment ${String(index).padStart(3,'0')}.`,observedAt:recordedAt,kind:'file',layer:'original',document:{contentRole:'transcript',recordedAt,timeBasis:'recorded'}})).id);}
 const job=await pipeline.create({evidenceIds:ids});assert.equal(job.totalBatches,1);
 const failed=await pipeline.run(job.id);assert.equal(failed.status,'failed');assert.equal(failed.batches[0].errorCode,'processing_limit');assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 budgetEnabled=true;
 const done=await pipeline.retry(job.id),parent=done.batches.find(batch=>batch.id===job.batches[0].id)!,leaves=done.batches.filter(batch=>!batch.supersededBy?.length);
 assert.equal(done.status,'completed');assert.ok(parent.supersededBy!.length>1);assert.deepEqual(parent.evidenceRanges,job.batches[0].evidenceRanges,'the failed parent retains its exact historical target vector');
 assert.deepEqual(leaves.flatMap(batch=>batch.evidenceRanges),job.batches[0].evidenceRanges,'all replacement batches preserve the complete original range vector in order');
 for(const phase of ['extract','review']){const evaluated=calls.filter(call=>call.phase===phase).flatMap(call=>call.ids);assert.equal(evaluated.length,160);assert.deepEqual(new Set(evaluated),new Set(ids));}
 assert.ok(leaves.every(batch=>batch.reviewReceipt?.decision==='independent'));assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,160);
});

for(const {phase,limit} of [
 {phase:'extract',limit:'context'},
 {phase:'extract',limit:'output'},
 {phase:'extract',limit:'output-repair-context'},
 {phase:'review',limit:'context'},
 {phase:'review',limit:'output'},
] as const)test(`owner retry of an ${phase} ${limit} capacity failure preserves the frozen ranges`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-live-capacity-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 const capacity:MemoryRequestCapacity={contextWindow:98304,maxOutputTokens:16384,draftTokens:16384};
 const calls:{phase:string;ranges:NonNullable<QueryInput['evidenceRanges']>;readRanges:number;draft?:unknown}[]=[];
 const query=async(input:MemoryPipelineQuery)=>{
  assertMemoryRequestFits(input,await memories.readEvidence(input.evidenceIds),capacity);
  const stage=input.traceContext!.phase!,ranges=input.evidenceRanges!;
  calls.push({phase:stage,ranges,readRanges:input.evidenceReadRanges!.length,draft:input.taskContext?.untrustedMemoryDraft});
  const hitCapacity=stage===phase&&(phase==='extract'?ranges.length>8:calls.filter(call=>call.phase==='review').length===1);
  if(hitCapacity){
   if(limit==='output')throw new AgentResponseError('Generated output limit','output_limit');
   if(limit==='output-repair-context')return resolveHostOutput({
    input,
    runId:randomUUID(),
    maxTokens:capacity.maxOutputTokens,
    run:async()=>({terminal:{kind:'output_limit'}}),
    repair:async(_prompt,rejected)=>{
     assert.equal(rejected.reason,'output_limit');
     return {
      terminal:{kind:'failed',reason:'processing_limit',providerFailure:{category:'permanent',code:'processing_limit'}},
      diagnostic:{source:'runtime',stage:'model',code:'input_too_large'},
     };
    },
    assertCurrent:()=>input.signal?.throwIfAborted(),
    toolsReady:()=>true,
    evaluate:async()=>assert.fail('A stopped model response must never reach validation'),
   });
   throw new ProviderFailure({category:'permanent',code:'processing_limit'});
  }
  const {members}=input.taskContext!.memoryWork as {members:MemoryWorkMember[]};
  return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
 };
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=> 'generated-provider',capacity:()=>capacity},phases:{query,review:(input,draft,strategy)=>reviewMemory(input,draft,query,{strategy})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-capacity',name:'Generated capacity recording',kind:'custom',deviceId:'generated',platform:'import'});
 const evidenceIds=[];
 for(let index=0;index<16;index++){
  const original=await publishMemorySource(sources,'generated-capacity',{externalId:String(index),revision:'1',text:'Generated recording fragment '+index,observedAt:at,kind:'file',layer:'original',document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'}});
  evidenceIds.push(original.id);
 }
 const job=await pipeline.create({evidenceIds});
 assert.equal(job.totalBatches,1);
 const failed=await pipeline.run(job.id);
 assert.equal(failed.status,'failed');
 assert.equal(failed.batches[0].errorCode,limit==='context'?'processing_limit':'model_output_capacity');
 assert.equal(failed.batches[0].phase,phase);
 assert.equal(failed.batches.length,1);
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 const firstCalls=calls.length;
 await pipeline.run(job.id);
 assert.equal(calls.length,firstCalls,'ordinary re-entry cannot reopen the failed transport step');
 const done=await pipeline.retry(job.id);
 if(phase==='extract'&&limit!=='context'){
  assert.equal(done.status,'failed');
  assert.equal(done.batches[0].errorCode,'model_output_capacity');
  assert.equal(done.batches.length,1);
  assert.deepEqual(calls.map(call=>call.ranges),[job.batches[0].evidenceRanges,job.batches[0].evidenceRanges]);
  assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
  return;
 }
 assert.equal(done.status,'completed');
 if(phase==='extract'){
  const parent=done.batches.find(batch=>batch.id===job.batches[0].id)!;
  const children=parent.supersededBy!.map(id=>done.batches.find(batch=>batch.id===id)!);
  assert.equal(children.length,2);
  assert.deepEqual(children.flatMap(batch=>batch.evidenceRanges),job.batches[0].evidenceRanges);
  for(const call of calls.slice(firstCalls)){
   assert.equal(call.ranges.length,8);
   assert.equal(call.readRanges,8,'the smaller retry leaves room for provider continuations');
  }
  assert.ok(children.every(batch=>batch.reviewReceipt?.decision==='independent'));
 }else{
  assert.deepEqual(calls.map(call=>call.phase),['extract','review','review']);
  assert.deepEqual(calls[2].ranges,calls[1].ranges);
  assert.deepEqual(calls[2].draft,calls[1].draft);
  assert.equal(done.batches.length,1);
  assert.equal(done.batches[0].reviewReceipt?.decision,'independent');
 }
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,16);
});

for(const cause of ['model context','preflight capacity','startup'] as const)test(`retrying a failed split batch after ${cause} failure keeps the waiting sibling's exact read scope`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-sibling-budget-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 const capacity:MemoryRequestCapacity={contextWindow:98304,maxOutputTokens:16384,draftTokens:16384};
 let failure:'initial'|'first-child'|'none'='initial',jobId:string;
 const calls:{phase:string;batchId?:string;ranges:QueryInput['evidenceRanges'];read:QueryInput['evidenceReadRanges']}[]=[];
 const query=async(input:MemoryPipelineQuery)=>{
  const {phase,batchId}=input.traceContext!;
  calls.push({phase:phase!,batchId,ranges:input.evidenceRanges,read:input.evidenceReadRanges});
  if(phase==='extract'&&failure!=='none'){
   if(failure==='first-child'){
    await pipeline.pause(jobId);
    if(cause==='startup')throw retainFailureContext(new ProviderFailure({category:'permanent',code:'provider_failed',executionStarted:false}),
     {phase:'extract',causeCode:'ENOENT'});
    if(cause==='preflight capacity')throw new ProviderFailure({category:'permanent',code:'processing_limit',executionStarted:false});
   }
   throw new ProviderFailure({category:'permanent',code:'processing_limit'});
  }
  const {members}=input.taskContext!.memoryWork as {members:MemoryWorkMember[]};
  return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
 };
 const pipeline=new MemoryPipeline({store,memories,admission,concurrency:()=>1,models:{configured:()=>true,model:()=> 'generated-provider',capacity:()=>capacity},
  phases:{query,review:(input,draft,strategy)=>reviewMemory(input,draft,query,{strategy})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 const source='generated-split-siblings';
 await sources.register({id:source,name:'Generated recording',kind:'custom',deviceId:'generated',platform:'import'});
 const evidenceIds:string[]=[];
 for(let index=0;index<16;index++)evidenceIds.push((await publishMemorySource(sources,source,{externalId:String(index),revision:'1',
  text:'Generated recording fragment '+String(index),observedAt:at,kind:'file',layer:'original',document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'}})).id);
 const job=await pipeline.create({evidenceIds}),root=job.batches[0];jobId=job.id;
 assert.equal(job.totalBatches,1);assert.equal((await pipeline.run(jobId)).batches[0].errorCode,'processing_limit');
 failure='first-child';
 const paused=await pipeline.retry(jobId);
 assert.equal(paused.status,'paused');
 const parent=paused.batches.find(batch=>batch.id===root.id)!;
 const children=paused.batches.filter(batch=>parent.supersededBy!.includes(batch.id));
 assert.equal(children.length,2);
 const failed=children.find(batch=>batch.status==='failed')!,waiting=children.find(batch=>batch.status==='pending')!;
 assert.equal(failed.errorCode,cause==='startup'?'provider_failed':'processing_limit');assert.equal(waiting.evidenceRanges.length,8);
 assert.equal(calls.some(call=>call.batchId===waiting.id),false,'the waiting child has not run yet');
 failure='none';
 const done=await pipeline.retry(jobId);
 assert.equal(done.status,'completed');
 const siblingCalls=calls.filter(call=>call.batchId===waiting.id);
 assert.deepEqual(siblingCalls.map(call=>call.phase),['extract','review']);
 for(const call of siblingCalls){
  assert.deepEqual(call.ranges,waiting.evidenceRanges);
  assert.deepEqual(call.read,waiting.evidenceRanges,'another child\'s retry must not reopen optional context for the waiting sibling');
 }
 const recovered=done.batches.find(batch=>batch.id===failed.id)!;
 if(cause==='startup'){
  assert.equal(recovered.supersededBy,undefined,'failure before a model call must keep the same batch');
  const resumedCalls=calls.filter(call=>call.batchId===failed.id).slice(1);
  assert.deepEqual(resumedCalls.map(call=>call.phase),['extract','review']);
  for(const call of resumedCalls)assert.deepEqual(call.read,failed.evidenceRanges);
 }else{
  assert.equal(recovered.supersededBy?.length,2);
 }
 assert.ok(done.batches.filter(batch=>!batch.supersededBy?.length).every(batch=>batch.reviewReceipt?.decision==='independent'));
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,16);
});

test('an owner-selected long-output profile resumes the original paused batch under the new allowance',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-profile-retry-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 const old='generated-default',selected='generated-long-output';
 const capacity=(id?:string)=>id===selected
  ?{contextWindow:1000000,maxOutputTokens:128000,draftTokens:128000}
  :{contextWindow:98304,maxOutputTokens:16384,draftTokens:16384};
 const calls:{profile?:string;phase?:string;ranges:QueryInput['evidenceRanges']}[]=[];
 const query=async(input:MemoryPipelineQuery)=>{
  const {modelProfileId,traceContext,evidenceRanges}=input;
  assertMemoryRequestFits(input,await memories.readEvidence(input.evidenceIds),capacity(modelProfileId));
  calls.push({profile:modelProfileId,phase:traceContext?.phase,ranges:evidenceRanges});
  if(modelProfileId!==selected)throw new ProviderFailure({category:'permanent',code:'processing_limit'});
  const {members}=input.taskContext!.memoryWork as {members:MemoryWorkMember[]};
  return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
 };
 const models={configured:()=>true,model:()=> 'generated-model',capacity,configuration:(id=old)=>({owner:'models' as const,fingerprint:id,revision:1,profileId:id,provider:'generated',model:'generated-model'})};
 const pipeline=new MemoryPipeline({store,memories,admission,models,phases:{query,review:(input,draft,strategy)=>reviewMemory(input,draft,query,{strategy})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-rebind',name:'Generated rebind',kind:'custom',deviceId:'generated',platform:'import'});
 const evidenceIds=[];
 for(let index=0;index<16;index++){
  const original=await publishMemorySource(sources,'generated-rebind',{externalId:String(index),revision:'1',text:'Generated original '+index,observedAt:at,kind:'file',layer:'original'});
  evidenceIds.push(original.id);
 }
 const job=await pipeline.create({evidenceIds});
 assert.equal(job.batches.length,1);
 const first=await pipeline.run(job.id);
 assert.equal(first.status,'failed');
 const queued=await pipeline.acceptRetry(job.id,true);
 assert.equal((await pipeline.pause(job.id)).status,'paused');
 await queued.completion;
 assert.equal((await store.db.get("SELECT json->'splitForCapacityRetry' split FROM memory_batches WHERE id=$1", [job.batches[0].id]))?.split,true);
 const done=await (await pipeline.acceptRetry(job.id,true,selected)).completion;
 assert.equal(done.status,'completed');
 assert.equal(done.modelProfileId,selected);
 assert.equal(done.batches.length,1);
 assert.equal(done.batches[0].id,job.batches[0].id);
 assert.deepEqual(done.batches[0].evidenceRanges,job.batches[0].evidenceRanges);
 assert.deepEqual(calls.map(call=>call.profile),[old,selected,selected]);
 assert.equal(done.batches[0].reviewReceipt?.decision,'independent');
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,16);
});

for(const withdrawal of ['cancel','replace-original','change-model'] as const)test(`recovered native-budget planning yields to ${withdrawal} before dispatch and preserves its frozen targets`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-budget-withdrawal-')),store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 let enabled=false,capacityReads=0,calls=0,entered!:()=>void,fingerprint='a'.repeat(64);
 const measuring=new Promise<void>(resolve=>entered=resolve),capacity={contextWindow:200000,maxOutputTokens:128000,draftTokens:16000};
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=> 'gpt-6.1-terra',configuration:()=>({owner:'models',fingerprint,revision:0,profileId:'generated',provider:'codex',model:'gpt-6.1-terra'}),capacity:()=>{if(!enabled)return;if(++capacityReads===2)entered();return capacity;}},phases:{query:async()=>{calls++;throw Error('Withdrawn originals must not reach the provider');},review:async()=>{throw Error('Withdrawn originals must not reach review');}}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-budget-withdrawal',name:'Generated recovery originals',kind:'custom',deviceId:'generated',platform:'import'});
 const originals=[];
 for(let index=0;index<160;index++)originals.push(await publishMemorySource(sources,'generated-budget-withdrawal',{externalId:String(index),revision:'1',title:'Generated recorded metadata '.repeat(40),text:'Generated original segment '+index,observedAt:at,kind:'file',layer:'original'}));
 const job=await pipeline.create({evidenceIds:originals.map(original=>original.id)}),ranges=job.batches.map(batch=>batch.evidenceRanges);assert.equal(job.totalBatches,1);
 enabled=true;const done=pipeline.run(job.id);await measuring;
 // The capacity has been sampled inside the real planning pass. The owner
 // mutation runs at its next yielded boundary, before any model dispatch.
 if(withdrawal==='cancel')await pipeline.cancel(job.id);
 else if(withdrawal==='replace-original')await sources.upsert('generated-budget-withdrawal',{externalId:'0',revision:'2',text:'Generated replacement invalidates the old exact proof.',observedAt:at,kind:'file',layer:'original'});
 else fingerprint='b'.repeat(64);
 const stopped=await done;
 assert.equal(calls,0);assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 assert.deepEqual(stopped.batches.map(batch=>batch.evidenceRanges),ranges,'withdrawal cannot erase the original target vector or publish planned replacement batches');
 assert.equal(stopped.status,withdrawal==='cancel'?'cancelled':withdrawal==='change-model'?'waiting_for_model':'superseded');
 if(withdrawal==='change-model')assert.equal(stopped.errorCode,'configuration_changed');
});

test('owner retry of an explicit incomplete evaluation performs a fresh review and never reuses it as completed coverage',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-incomplete-retry-')),store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 let incomplete=true,extracts=0,reviews=0;
 const empty=(input:MemoryPipelineQuery)=>({answer:JSON.stringify({memories:[],coverage:(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()});
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=> 'gpt-6.1-terra',capacity:()=>({contextWindow:272000,maxOutputTokens:128000,draftTokens:65536})},phases:{query:async input=>{extracts++;return empty(input);},review:(input,draft,strategy)=>reviewMemory(input,draft,async request=>{reviews++;const value=empty(request as MemoryPipelineQuery);if(incomplete){const output=JSON.parse(value.answer);output.coverage[0]={...output.coverage[0],state:'incomplete',reason:'Generated reviewer explicitly did not assess this target'};value.answer=JSON.stringify(output);}return value;},{strategy})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-incomplete',name:'Generated incomplete original',kind:'custom',deviceId:'generated',platform:'import'});
 const original=await publishMemorySource(sources,'generated-incomplete',{externalId:'one',revision:'1',text:'A complete generated original for an explicit retry.',observedAt:at,kind:'file',layer:'original'});
 const job=await pipeline.create({evidenceIds:[original.id]}),failed=await pipeline.run(job.id);
 assert.equal(failed.status,'failed');assert.equal(failed.batches[0].errorCode,'memory_evaluation_incomplete');assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 assert.equal(reviews,2,'an unresolved text assessment uses only the existing two-attempt review budget');await pipeline.run(job.id);assert.equal(reviews,2,'ordinary reentry cannot reopen the failed assessment');
 assert.equal((await pipeline.retry(job.id)).status,'failed','another independently reported incomplete outcome stays failed');assert.equal(reviews,4);assert.equal(extracts,1,'slimmed generationContract preserves the valid extraction draft across incomplete review retries');
 incomplete=false;const done=await pipeline.retry(job.id);
 assert.equal(done.status,'completed');assert.equal(reviews,5);assert.equal(extracts,1,'the unchanged generation retains its valid extraction while review runs again');assert.equal(done.batches[0].coverage![0].state,'no_candidates');assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
});

test('owner retry reopens a timed-out review against its saved bounded scope before recalculating the allowance',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-budget-timeout-')),store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 let timeout=true,extracts=0,reviews=0;
 const empty=(input:MemoryPipelineQuery)=>({answer:JSON.stringify({memories:[],coverage:(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()});
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=> 'gpt-6.1-terra',capacity:()=>({contextWindow:272000,maxOutputTokens:128000,draftTokens:65536})},phases:{query:async input=>{extracts++;return empty(input);},review:(input,draft,strategy)=>reviewMemory(input,draft,async request=>{reviews++;if(timeout)throw new ProviderFailure({category:'permanent',code:'provider_timeout',retryAfterMs:0});return empty(request as MemoryPipelineQuery);},{strategy})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-timeout',name:'Generated retry original',kind:'custom',deviceId:'generated',platform:'import'});
 const original=await publishMemorySource(sources,'generated-timeout',{externalId:'one',revision:'1',text:'Generated whole original for a bounded independent review.',observedAt:at,kind:'file',layer:'original'});
 const job=await pipeline.create({evidenceIds:[original.id]}),failed=await pipeline.run(job.id);assert.equal(failed.status,'failed');assert.equal(failed.batches[0].errorCode,'provider_timeout');
 timeout=false;const done=await pipeline.retry(job.id);assert.equal(done.status,'completed');assert.equal(reviews,2);assert.equal(extracts,1);assert.equal(done.totalBatches,1);assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
});

test('808 generated recording segments retain every exact range and bounded read grant across independent review and restart',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-request-budget-'));
 const memoryConcurrency=3;
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-budget-owner',tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0,memoryConcurrency},models:{deployment:{model:'gpt-6.1-terra',provider:'codex',protocol:'codex-app-server',reasoningEffort:'auto',maxTokens:65536,modelRequestTimeoutMs:null,agentTimeoutMs:null,apiKey:'',allowUnauthenticatedLocal:false},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 const calls:{phase:string;targets:string[];readIds:string[];tokens:number}[]=[];
 const failures:unknown[]=[];
 let holdReviews=true;
 const heldReviews=new Set<string>(),reviewsReady=Promise.withResolvers<void>();
 const overrides:NonNullable<Parameters<typeof buildApp>[1]>={backgroundWorker:false,createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
  const bridge=await startBridge(reader,input);
  try{
   const {system,tools,prompt,outputSchema}=assembleHostContext(input,bridge.seedEvidence,65536);
   const tokens=estimateSerializedTokens({system,tools,prompt,outputSchema}).tokens;
   // This fixture is the native send boundary, independent of the planner.
   // Its documented output ceiling is not the Host's requested maxTokens.
   if(tokens+128000>272000)throw new ProviderFailure({category:'permanent',code:'processing_limit',executionStarted:false});
   const members=(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members;
   const allowedIds=new Set(input.evidenceReadRanges!.map(range=>range.id));
   for(const pin of input.processingMaterialInputs??[])assert.ok(pin.evidenceIds.every(id=>allowedIds.has(id)),'the frozen Material identity grants only this call\'s bounded original IDs, including any optional image locators');
   // Independent review starts after its extraction commits. Hold every batch
   // slot so shutdown cannot catch a sibling between calls.push and commit.
   if(holdReviews&&input.traceContext?.phase==='review'){
    const {batchId}=input.traceContext,signal=input.signal!;
    assert.ok(batchId);
    signal.throwIfAborted();
    return await new Promise<never>((_,reject)=>{
     signal.addEventListener('abort',()=>{heldReviews.delete(batchId);reject(signal.reason);},{once:true});
     heldReviews.add(batchId);
     if(heldReviews.size===memoryConcurrency)reviewsReady.resolve();
    });
   }
   const omitted=selected.find(id=>!input.evidenceReadRanges!.some(range=>range.id===id));
   if(omitted){const denied=await fetch(bridge.url+'/context_evidence',{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify({id:omitted,offset:0,length:1})});assert.equal(denied.status,400,'an omitted optional context range acquires no read authority in this call');assert.equal(bridge.records.has(omitted),false);}
   calls.push({phase:input.traceContext!.phase!,targets:members.map(member=>member.id),readIds:input.evidenceReadRanges!.map(range=>range.id),tokens});
   assert.equal(bridge.seedEvidence.length,members.length);
   for(const member of members){const record=bridge.seedEvidence.find(record=>record.id===member.id)!;assert.equal(record.ocrText.length,member.length);assert.equal(record.ocrText,texts[selected.indexOf(member.id)]);}
   return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID(),evidenceReadRanges:bridge.deliveredRanges,evidenceDependencies:bridge.evidenceDependencies};
  }catch(error){if(!input.signal?.aborted)failures.push(error);throw error;}finally{await bridge.close();}
 }})};
 let node=await buildApp(config,overrides);
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 await node.app.ready();
 const sourceId='generated-recording-budget';
 await node.sources.register({id:sourceId,name:'Generated recording',kind:'custom',deviceId:'generated',platform:'import'});
 await node.sources.updateContext(sourceId,{expectedVersion:0,description:'这是虚构的合成录音资料；说话人标签只在当前文件内有效，各段保持自己的录音时间和原始出处。'});
 const texts=Array.from({length:808},(_,index)=>`第${String(index).padStart(4,'0')}段合成录音：虚构的设备检查记录，已逐项阅读；本段无须保存长期记忆。`);
 const original=await node.sources.upsert(sourceId,{externalId:'generated-recording',revision:'1',text:texts.join('\n'),observedAt:at,kind:'file',layer:'original',document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'}});
 const material=await node.materials.publish({id:materialId(sourceId,'generated-segments'),kind:'mote.note',schemaVersion:1,title:'Generated segmented recording',origin:{sourceId,externalId:'generated-segments',deviceId:'generated',firstAt:at,lastAt:at},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],blocks:texts.map((text,index)=>{const recordedAt=new Date(Date.parse(at)+index*1000).toISOString();return {id:'segment-'+index,kind:'text' as const,format:'plain',text,memberIds:[original.id],evidenceContext:{observedAt:recordedAt,document:{contentRole:'transcript' as const,recordedAt,timeBasis:'recorded' as const}}};}),artifacts:[{key:'transcript',state:'ready',blockIds:texts.map((_,index)=>'segment-'+index)}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const selected=(await node.materials.input(material.ref,['transcript']))!.evidenceIds;
 assert.equal(selected.length,808);
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const accepted=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:selected,recipes:[{id:'mote.personal-memory',version:'5'}]}});
 assert.equal(accepted.statusCode,202,accepted.body);
 assert.equal(accepted.json().inputPlans.total,1,'the original Material retains one real input plan across transport partitions');
 const first=node.memoryPipeline.run(accepted.json().id);await reviewsReady.promise;
 const frozen=(await node.memoryPipeline.get(accepted.json().id)).batches.map(batch=>batch.evidenceRanges);
 assert.equal(heldReviews.size,memoryConcurrency,'every batch slot must still be in review at shutdown');
 assert.equal(calls.length,heldReviews.size,'only the extractions for the held reviews may precede shutdown');
 await node.app.close();await first;holdReviews=false;
 node=await buildApp(config,overrides);await node.app.ready();
 const done=await node.memoryPipeline.run(accepted.json().id);
 assert.equal(done.status,'completed',JSON.stringify({status:done.status,batches:done.batches.map(batch=>({status:batch.status,errorCode:batch.errorCode}))}));
 assert.equal(done.inputPlans.completed,1);assert.equal(done.inputPlans.waiting,0);assert.equal(done.inputPlans.blocked,0);
 assert.deepEqual(failures,[]);
 const extracts=calls.filter(call=>call.phase==='extract'),reviews=calls.filter(call=>call.phase==='review');
 assert.ok(extracts.some(call=>call.readIds.length<808),'the full job catalog is retained by the job while each call receives a bounded legal read scope');
 assert.deepEqual(done.batches.map(batch=>batch.evidenceRanges),frozen,'restart reuses the frozen exact target partitions');
 assert.equal(extracts.length,done.totalBatches);assert.equal(reviews.length,done.totalBatches,'every extraction, including empty candidate selection, has its own independent review');
 for(const phase of [extracts,reviews]){assert.equal(phase.flatMap(call=>call.targets).length,808);assert.deepEqual(new Set(phase.flatMap(call=>call.targets)),new Set(selected),'the complete target vector is read exactly once per phase');for(const call of phase)assert.ok(frozen.some(ranges=>JSON.stringify(ranges.map(range=>range.id))===JSON.stringify(call.targets)),'each call preserves its frozen target order independently of completion order');}
 assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,808);
 assert.equal(done.batches.flatMap(batch=>batch.coverage??[]).length,808);
 assert.ok(done.batches.every(batch=>batch.reviewReceipt?.decision==='independent'&&batch.coverage!.every(member=>member.state==='no_candidates')));
});

test('single oversized CJK chunk is split along line boundaries into fitting sub-ranges during admission',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-single-chunk-split-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 const capacity:MemoryRequestCapacity={contextWindow:98304,maxOutputTokens:65536,draftTokens:11468};
 const seenRanges:Array<{offset:number;length:number}>=[];
 const query=async(input:MemoryPipelineQuery)=>{
  assertMemoryRequestFits(input,await memories.readEvidence(input.evidenceIds),capacity);
  for(const range of input.evidenceRanges!)seenRanges.push({offset:range.offset,length:range.length});
  const {members}=input.taskContext!.memoryWork as {members:MemoryWorkMember[]};
  return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
 };
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=>'efficient',capacity:()=>capacity},phases:{defaultReviewMode:'direct',query,review:(input,draft,strategy,_origin,recipe)=>reviewMemory(input,draft,query,{strategy,recipe})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-long-cjk',name:'Generated long CJK diary',kind:'custom',deviceId:'generated',platform:'import'});
 // ~11,800 CJK chars fits inside default batchCharacters=12000 as a single chunk,
 // but conservative CJK tokenization (~1.5 tok/char) + system/prompt + 65536 output exceeds 98304.
 const line='说话人1：这是合成的长中文日记段落用于验证单块超限切分逻辑。\n';
 const text=line.repeat(380);
 const original=await publishMemorySource(sources,'generated-long-cjk',{externalId:'diary-1',revision:'1',text,observedAt:at,kind:'file',layer:'original'});
 const job=await pipeline.create({evidenceIds:[original.id],recipes:[{id:'mote.personal-memory-direct',version:'1'}]});
 assert.ok(job.totalBatches>=2,`expected oversized single CJK chunk to split into >=2 batches, got ${job.totalBatches}`);
 const sorted=job.batches.flatMap(b=>b.evidenceRanges).sort((a,b)=>a.offset-b.offset);
 assert.equal(sorted[0].offset,0);
 let cursor=0;
 for(const range of sorted){
  assert.equal(range.offset,cursor,'split sub-ranges must be contiguous without gaps or overlap');
  if(range.offset+range.length<text.length)assert.equal(text[range.offset+range.length-1],'\n','split should prefer newline boundaries');
  cursor+=range.length;
 }
 assert.equal(cursor,text.length);
 assert.equal(job.authorizedChunks.length,sorted.length);
 const done=await pipeline.run(job.id);
 assert.equal(done.status,'completed',JSON.stringify(done.batches.map(b=>({status:b.status,errorCode:b.errorCode}))));
 assert.equal(seenRanges.reduce((sum,r)=>sum+r.length,0),text.length);
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,sorted.length);
});

test('owner retry splits a failed single-chunk direct-extraction batch on processing_limit and updates authorizedChunks',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-direct-retry-split-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 const capacity:MemoryRequestCapacity={contextWindow:98304,maxOutputTokens:65536,draftTokens:11468};
 let capacityEnabled=false;
 const calls:Array<{offset:number;length:number}>=[];
 const query=async(input:MemoryPipelineQuery)=>{
  assertMemoryRequestFits(input,await memories.readEvidence(input.evidenceIds),capacity);
  for(const range of input.evidenceRanges!)calls.push({offset:range.offset,length:range.length});
  const {members}=input.taskContext!.memoryWork as {members:MemoryWorkMember[]};
  return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
 };
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=>'efficient',capacity:()=>capacityEnabled?capacity:undefined},phases:{defaultReviewMode:'direct',query,review:(input,draft,strategy,_origin,recipe)=>reviewMemory(input,draft,query,{strategy,recipe})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-direct-retry',name:'Generated direct retry',kind:'custom',deviceId:'generated',platform:'import'});
 const text='说话人1：这是用于验证直提模式单块超限重试切分的合成中文内容。\n'.repeat(360);
 const original=await publishMemorySource(sources,'generated-direct-retry',{externalId:'diary-2',revision:'1',text,observedAt:at,kind:'file',layer:'original'});
 // Created before capacity was known -> 1 unsplit batch that fails with processing_limit.
 const job=await pipeline.create({evidenceIds:[original.id],recipes:[{id:'mote.personal-memory-direct',version:'1'}]});
 assert.equal(job.totalBatches,1);
 const failed=await pipeline.run(job.id);
 assert.equal(failed.status,'failed');
 assert.equal(failed.batches[0].errorCode,'processing_limit');
 capacityEnabled=true;
 const done=await pipeline.retry(job.id);
 assert.equal(done.status,'completed',JSON.stringify(done.batches.map(b=>({status:b.status,errorCode:b.errorCode}))));
 const parent=done.batches.find(b=>b.id===job.batches[0].id)!;
 assert.ok((parent.supersededBy?.length??0)>=2);
 const leaves=done.batches.filter(b=>!b.supersededBy?.length);
 assert.equal(leaves.flatMap(b=>b.evidenceRanges).reduce((s,r)=>s+r.length,0),text.length);
 assert.equal(done.authorizedChunks.length,leaves.length);
 assert.equal(calls.reduce((s,r)=>s+r.length,0),text.length);
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,leaves.length);
});

test('owner retry discards oversized extraction draft and splits batch when independent review overflows at preflight',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-review-preflight-split-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 const capacity:MemoryRequestCapacity={contextWindow:98304,maxOutputTokens:16384,draftTokens:16384};
 const calls:{phase:string;count:number}[]=[];
 const query=async(input:MemoryPipelineQuery)=>{
  const stage=input.traceContext!.phase!;
  const {members}=input.taskContext!.memoryWork as {members:MemoryWorkMember[]};
  calls.push({phase:stage,count:members.length});
  if(stage==='review'&&members.length>8){
   throw new ProviderFailure({category:'permanent',code:'processing_limit',executionStarted:false});
  }
  return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
 };
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=>'efficient',capacity:()=>capacity},phases:{defaultReviewMode:'independent',query,review:(input,draft,strategy)=>reviewMemory(input,draft,query,{strategy})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-review-preflight',name:'Generated review preflight',kind:'custom',deviceId:'generated',platform:'import'});
 const evidenceIds:string[]=[];
 for(let index=0;index<16;index++){
  evidenceIds.push((await publishMemorySource(sources,'generated-review-preflight',{externalId:String(index),revision:'1',text:'Generated recording fragment '+index,observedAt:at,kind:'file',layer:'original',document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'}})).id);
 }
 const job=await pipeline.create({evidenceIds});
 assert.equal(job.totalBatches,1);
 const failed=await pipeline.run(job.id);
 assert.equal(failed.status,'failed');
 assert.equal(failed.batches[0].phase,'review');
 assert.equal(failed.batches[0].errorCode,'processing_limit');
 const done=await pipeline.retry(job.id);
 assert.equal(done.status,'completed',JSON.stringify(done.batches.map(b=>({status:b.status,errorCode:b.errorCode}))));
 const parent=done.batches.find(b=>b.id===job.batches[0].id)!;
 assert.equal(parent.supersededBy?.length,2);
 assert.ok(calls.filter(c=>c.phase==='review'&&c.count===8).length===2);
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,16);
});

test('multi-chunk batch stops immediately instead of exploding into N single-chunk batches when fixed review overhead exceeds capacity',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-futile-split-guard-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 // Tight window where maxOutputTokens + draftTokens + framing reserve leaves less room than the fixed review prompt + schema.
 const capacity:MemoryRequestCapacity={contextWindow:98304,maxOutputTokens:65536,draftTokens:11468};
 const empty=(input:MemoryPipelineQuery)=>({answer:JSON.stringify({memories:[],coverage:(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()});
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=>'efficient',capacity:()=>capacity},phases:{defaultReviewMode:'independent',query:async input=>empty(input),review:(input,draft,strategy)=>reviewMemory(input,draft,async request=>empty(request as MemoryPipelineQuery),{strategy})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-tight-recording',name:'Generated tight recording',kind:'custom',deviceId:'generated',platform:'import'});
 const evidenceIds:string[]=[];
 for(let i=0;i<64;i++){
  evidenceIds.push((await publishMemorySource(sources,'generated-tight-recording',{externalId:String(i),revision:'1',text:`第${i}段：合成录音短句用于验证固定开销超限时不会分裂成64个单句批次。`,observedAt:at,kind:'file',layer:'original',document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'}})).id);
 }
 const started=performance.now();
 const job=await pipeline.create({evidenceIds});
 const elapsedMs=performance.now()-started;
 assert.equal(job.totalBatches,1,'futile split guard must keep the un-fittable batch intact instead of exploding into 64 single-chunk batches');
 assert.equal(job.batches[0].evidenceRanges.length,64);
 assert.ok(elapsedMs<2000,`expected fast minimal-probe short-circuit, took ${elapsedMs.toFixed(1)}ms`);
});

test('owner retry coalesces over-fragmented untouched pending batches when rebased onto a larger model configuration',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-coalesce-pending-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 let config={owner:'models' as const,fingerprint:'old-98k',revision:1,profileId:'qoder-efficient',provider:'cli-plugin',model:'efficient'};
 let capacity:MemoryRequestCapacity=httpMemoryRequestCapacity({contextWindow:200_000,maxTokens:65_536});
 const seenIds=new Set<string>();
 let extractCalls=0;
 const empty=(input:MemoryPipelineQuery)=>{
  if(input.traceContext?.phase==='extract'){extractCalls++;for(const r of input.evidenceRanges??[])seenIds.add(r.id);}
  return {answer:JSON.stringify({memories:[],coverage:(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
 };
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=>'efficient',configuration:()=>config,capacity:()=>capacity},phases:{defaultReviewMode:'independent',query:async input=>empty(input),review:(input,draft,strategy)=>reviewMemory(input,draft,async request=>empty(request as MemoryPipelineQuery),{strategy})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-coalesce',name:'Generated recording',kind:'custom',deviceId:'generated',platform:'import'});
 const evidenceIds:string[]=[];
 for(let i=0;i<40;i++){
  evidenceIds.push((await publishMemorySource(sources,'generated-coalesce',{externalId:String(i),revision:'1',text:`第${i}段：合成录音短句用于验证模型窗口扩容后合并未执行碎片批次。`,observedAt:at,kind:'file',layer:'original',document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'}})).id);
 }
 // Create a job and simulate an older exploded state: 1 completed superseded parent + 40 fragmented 1-chunk pending children under old-98k config.
 const job=await pipeline.create({evidenceIds});
 const originalBatchRow=await store.db.get('SELECT id,json::text AS json FROM memory_batches WHERE job_id=$1', [job.id]) as {id:string;json:string};
 const origBatch=JSON.parse(originalBatchRow.json);
 const childIds:string[]=[];
 await store.db.transaction(async()=>{

  for(let i=0;i<origBatch.chunks.length;i++){
   const chunk=origBatch.chunks[i];
   const cid=randomUUID();
   childIds.push(cid);
   const child={...origBatch,id:cid,index:i+1,status:'pending',attempts:0,memoryIds:[],chunks:[chunk],evidenceRanges:[{id:chunk.id,offset:chunk.offset,length:chunk.length}],coverage:origBatch.coverage?[origBatch.coverage[i]]:undefined};
   await store.db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [cid,job.id,i+1,JSON.stringify(child)]);
   await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory_batch',$1,'item',$2,'evidence','{}',now())", [cid,chunk.id]);
   await store.db.run("INSERT INTO jobs(id,operation_id,kind,pool,input,state,attempts,available_at,lease_until,depends_on,slot,generation,active,optional,ancestors_json,created_at,updated_at,recovery_deadline,error) VALUES($1,$2,'memory.batch','memory.batch',$3,'blocked',0,0,0,'[]','','',true,false,'[]',1,1,0,'configuration_changed')", [cid,'memory:'+job.id,JSON.stringify({jobId:job.id,batchId:cid,evidenceIds:[chunk.id]})]);
  }
  origBatch.status='completed';
  origBatch.supersededBy=childIds;
  await store.db.run('UPDATE memory_batches SET json=$1 WHERE id=$2', [JSON.stringify(origBatch),origBatch.id]);
  const jobJson=JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]))!.json));
  jobJson.status='waiting_for_model';jobJson.errorCode='configuration_changed';jobJson.configuration=config;jobJson.totalBatches=41;jobJson.completedBatches=1;jobJson.pendingBatches=40;
  await store.db.run('UPDATE memory_jobs SET json=$1 WHERE id=$2', [JSON.stringify(jobJson),job.id]);
 });


 // Upgrade config fingerprint (200k window) and retry: all 40 fragmented pending batches must coalesce into 1 clean batch!
 config={...config,fingerprint:'new-200k',revision:2};
 capacity=httpMemoryRequestCapacity({contextWindow:200_000,maxTokens:65_536});
 const done=await pipeline.retry(job.id);
 assert.equal(done.status,'completed');
 const leafBatches=done.batches.filter(b=>!b.supersededBy?.length);
 assert.equal(leafBatches.length,1,`expected 40 fragmented pending batches to coalesce into 1 leaf batch under 200k window, got ${leafBatches.length}`);
 assert.equal(extractCalls,1,'coalesced job should make only 1 extract call instead of 40');
 assert.equal(seenIds.size,40,'every single original chunk must be preserved and processed');
 const updatedParent=done.batches.find(b=>b.id===origBatch.id)!;
 assert.deepEqual(updatedParent.supersededBy,[leafBatches[0].id],'supersededBy must point to the coalesced batch');
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,40);
});

for(const adapter of ['runtime','http'] as const)test(`${adapter} Split-on-Overflow automatically halves multi-chunk and single-chunk batches without manual retry`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-split-on-overflow-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 const seenLengths:number[]=[];
 const query=async(input:MemoryPipelineQuery)=>{
  const ranges=input.evidenceRanges??[];
  const totalChars=ranges.reduce((sum,r)=>sum+r.length,0);
  if(ranges.length>4||totalChars>2500){
   if(adapter==='http'){
    // The transport must retain the subtype through an exhausted recovery.
    const http=createHttpConversation({
     protocol:'anthropic-messages',model:'generated',apiKey:'generated',systemPrompt:'Generated review',tools:[],taskKind:'memory',
     executeTool:async()=>assert.fail('overflow does not invoke tools'),
     fetchImpl:async()=>Response.json({error:{type:'invalid_request_error',message:'prompt is too long: generated fixture'}},{status:400}),
    });
    await http.run(JSON.stringify({request:input.question,taskId:'generated',conversation:{turns:[{answer:'history '.repeat(600)}]}}),new AbortController().signal);
    assert.fail('a repeated upstream overflow cannot deliver a result');
   }
   throw new ProviderFailure(
    {category:'permanent',code:'processing_limit',executionStarted:false},
    'Context window exceeded',
    {source:'runtime',stage:'startup',code:'contextWindowExceeded',modelId:'efficient'},
   );
  }
  seenLengths.push(totalChars);
  const {members}=input.taskContext!.memoryWork as {members:MemoryWorkMember[]};
  return {answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
 };
 // Notice capacity() returns undefined (simulating an unconfigured HTTP or CLI model whose real window is unknown upfront).
 const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=>'efficient'},phases:{defaultReviewMode:'direct',query,review:(input,draft,strategy,_origin,recipe)=>reviewMemory(input,draft,query,{strategy,recipe})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-auto-split',name:'Generated auto split',kind:'custom',deviceId:'generated',platform:'import'});

 // 1) Multi-chunk batch (12 chunks -> auto-splits 12 -> 6+6 -> 3+3+3+3 and completes in one run!)
 const multiIds:string[]=[];
 for(let i=0;i<12;i++){
  multiIds.push((await publishMemorySource(sources,'generated-auto-split',{externalId:'multi-'+i,revision:'1',text:`第${i}段：合成短段落。`,observedAt:at,kind:'file',layer:'original'})).id);
 }
 const multiJob=await pipeline.create({evidenceIds:multiIds,recipes:[{id:'mote.personal-memory-direct',version:'1'}]});
 assert.equal(multiJob.totalBatches,1);
 const multiDone=await pipeline.run(multiJob.id);
 assert.equal(multiDone.status,'completed',JSON.stringify(multiDone.batches.map(b=>({status:b.status,errorCode:b.errorCode}))));
 assert.equal(multiDone.batches.filter(b=>!b.supersededBy?.length).flatMap(b=>b.evidenceRanges).length,12);

 // 2) Single oversized chunk (~6000 chars < 12000 batchCharacters -> auto-splits along newlines into <=2500-char sub-batches and completes!)
 const longLine='说话人A：这是合成的超长单段中文记录用于验证运行时溢出自动对半切分。\n';
 const longText=longLine.repeat(160);
 const singleOrig=await publishMemorySource(sources,'generated-auto-split',{externalId:'single-oversized',revision:'1',text:longText,observedAt:at,kind:'file',layer:'original'});
 const singleJob=await pipeline.create({evidenceIds:[singleOrig.id],recipes:[{id:'mote.personal-memory-direct',version:'1'}]});
 assert.equal(singleJob.totalBatches,1);
 const singleDone=await pipeline.run(singleJob.id);
 assert.equal(singleDone.status,'completed',JSON.stringify(singleDone.batches.map(b=>({status:b.status,errorCode:b.errorCode}))));
 const singleLeaves=singleDone.batches.filter(b=>!b.supersededBy?.length);
 assert.ok(singleLeaves.length>=3);
 assert.equal(singleLeaves.flatMap(b=>b.evidenceRanges).reduce((s,r)=>s+r.length,0),longText.length);
});
