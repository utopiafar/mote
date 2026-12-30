import {authorizeFixtureModels,withFixtureOwnerModelWork,fixtureTopicResult} from './fixtures/model-authorization.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import {autonomyFixture,observation} from './fixtures/memory-autonomy.js';
import {assertNoOwnerEffects,permissions} from './fixtures/memory-semantic.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {AgentTimeoutError,createAgent,type ContextReader,type QueryInput} from '@mote/agent';
import {ProviderFailure,type CodingEvidence,type QueryResult,type SourceItem,type TokenUsage,type UsageReceipt} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {modelConfiguration} from '../src/model-configuration.js';
import type {MemoryWorkPackage} from '../src/memory-work-contract.js';
import {StoreError} from '../src/evidence-store.js';
import {AssistantUnderstandingReader} from '../src/assistant-understanding.js';
import {hostRun} from './fixtures/host-run.js';
import {startBridge} from '../../../packages/agent/dist/bridge.js';

// All conversation content and model results below are generated local fixtures.
type Node=Awaited<ReturnType<typeof buildApp>>;
const recordedAt='2001-01-01T10:00:00Z',contextTime='2001-01-02T00:00:00Z';
const owner='Generated owner: In this workspace I prefer concise written decisions.';
const report='Generated assistant: Automatic tests passed; physical-device checks remain unknown. PR #123 is ready.';
const toolSecret='PRIVATE_GENERATED_TOOL_BODY';
const tokens=(inputTokens:number,outputTokens:number,complete=true):TokenUsage=>({measurement:'thread_cumulative',complete,inputTokens,outputTokens,totalTokens:inputTokens+outputTokens,requests:0,reportedRequests:0,cacheReadTokens:0,cacheWriteTokens:0});
const usage=async (node:Node)=>(await node.store.db.all('SELECT json::text AS json FROM model_usage ORDER BY created_at,id')).map(row=>JSON.parse(String(row.json)) as UsageReceipt);
const token='generated-coding-understanding-owner-token';
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-stub',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>resolve=done);return {promise,resolve};};
function event(id:string,role:CodingEvidence['role'],text:string):SourceItem{return {externalId:id,revision:'1',observedAt:recordedAt,kind:'message',layer:'original',text,
 document:{recordedAt,timeBasis:'recorded',contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-project',projectName:'Generated project',projectIdentity:'workspace',sessionId:'generated-session',eventId:id,role,...(role==='assistant'?{channel:'final'}:{}),attribution:role==='user'?'human':role==='assistant'?'agent':'unknown',part:0,parts:1}}};}
async function appFixture(t:TestContext,query:(input:QueryInput,reader:ContextReader,provider:string)=>Promise<QueryResult>,automatic=false,options:Partial<ConfigurationPlatformOptions>={},extraDependencies:Partial<NonNullable<Parameters<typeof buildApp>[1]>>={}){
 const directory=mkdtempSync(join(tmpdir(),'mote-coding-understanding-e2e-'));
 const dependencies:NonNullable<Parameters<typeof buildApp>[1]>={backgroundWorker:false,...extraDependencies,createModelAgent:async(settings,reader)=>({configured:true,close:async()=>{},query:async(input,lease)=>{
  lease?.onFinalizer?.('host');
  let usage:TokenUsage|undefined;
  const observed={...input,onUsage:(sample:TokenUsage)=>{usage=sample;input.onUsage?.(sample);}};
  try{const result=fixtureTopicResult(observed)??fixtureMemoryWorkResult(observed,await query(observed,reader,settings.provider));hostRun(observed,{usage});return result;}
  catch(error){hostRun(observed,{usage,terminal:'failed'});throw error;}
 }})};
 let node=await buildApp({...config(directory),...options},dependencies);
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const settings=node.lifecycle.settings();await node.lifecycle.save({revision:node.configService.revision,settings:{...settings,consolidation:{...settings.consolidation,enabled:false},insights:{...settings.insights,enabled:false},working:{...settings.working,enabled:false}}});
 await node.sources.register({id:'coding',kind:'coding-agent',name:'Generated coding',deviceId:'fixture',platform:'macos'});
 await node.sourcePipelines.configure('coding',{settleSeconds:0});await node.app.ready();await authorizeFixtureModels(node);
 return Object.assign(node,{restartFixture:async()=>{await node.app.close();node=await buildApp({...config(directory),...options},dependencies);await node.app.ready();return node;}});
}
async function receive(node:Node){
 await node.sources.upsertBatch('coding',[event('owner','user',owner),event('call','tool_call',toolSecret),event('result','tool_result',toolSecret),event('assistant','assistant',report)]);
 await node.sourcePipelines.tick();
 const material=(await node.materials.list({kind:'mote.coding-session'})).items[0];assert.ok(material);
 const page=await node.materials.read(material.ref,{length:12000});assert.ok(page.text.includes(owner));assert.ok(page.text.includes(report));assert.ok(!page.text.includes(toolSecret));
 return {material,page,ids:await node.materials.evidenceIds(material.ref)};
}
function response(id:string,text:string,output:unknown):QueryResult{return {answer:JSON.stringify(output),citations:[{id,capturedAt:recordedAt,appName:'Generated fixture',excerpt:text}],trace:[],runId:randomUUID()};}
function products(id:string,memory:boolean){
 const proof=[{id,quote:owner}],user={statement:'Owner prefers concise written decisions in the generated workspace',actor:'user',status:'decision',basis:'direct_expression',sourceTime:null,uncertainty:'Workspace only',evidence:proof};
 const assistant={statement:'Assistant reports automatic tests passed; device validation remains unknown',actor:'assistant',status:'reported_outcome',basis:'assistant_reported',sourceTime:null,uncertainty:'Assistant report only',evidence:[{id,quote:report}]};
 return {summary:'Generated scoped decision and assistant report; device validation unknown',evidence:proof,
  workRecords:[{title:'Generated workspace decisions',requirements:[],constraints:[],decisions:[user],results:[assistant],validation:[],openItems:[],artifactRefs:[]}],events:[user],
  memoryCandidates:memory?[{domain:'personal',title:'Generated workspace decisions',statement:`In the generated workspace the owner prefers concise written decisions [${id}]`,uncertainty:'Scoped to this workspace',admission:{layer:'memory',reason:'Explicit preference for future work in this workspace',scope:'Generated workspace only',attribution:'user'},evidenceIds:[id],evidence:proof}]:[],actionCues:[]};
}
function isUnderstanding(input:QueryInput){return input.traceContext?.agentId==='coding-conversation-understanding'||input.question.includes('FINAL UNIFIED RESPONSE CONTRACT');}
async function supplied(input:QueryInput,reader:ContextReader){
 assert.equal(input.responseMode,'memory-extraction');assert.ok(input.processingMaterialInputs?.length,'named material authorization must reach the model reader');
 assert.ok(input.evidenceIds?.length);assert.ok(input.evidenceRanges?.length);
 const records=await reader.evidence({ids:input.evidenceIds!});assert.equal(records.length,input.evidenceIds!.length,'material input admission must permit exactly the supplied originals');
 assert.ok(records.every(record=>!record.ocrText.includes(toolSecret)));return records;
}
async function manualJob(node:Node,ids:string[],workPackage:MemoryWorkPackage={id:'generated-explicit-coding',goal:'Inspect every selected Coding range',instruction:'Preserve original attribution and each target context'}){return await node.memoryPipeline.create({evidenceIds:ids,recipes:[{id:'mote.personal-memory',version:'5'}],contextTime,timeZone:'Asia/Shanghai',batchCharacters:12000,workPackage});}
async function preparationConfig(node:Node){const rows=await node.store.db.all("SELECT payload_json::text AS json FROM jobs WHERE (payload_json#>>'{processor}')='mote.coding-conversation-understanding'");assert.ok(rows.length);return rows.map(row=>{const config=JSON.parse(String(row.json)).config;assert.ok(JSON.stringify(config).length<=16000,'host transport keeps its existing bound');assert.equal(config.memoryWork,undefined,'private work metadata resolves through the host');assert.equal(config.candidatePolicy,undefined,'model policy is not copied into transport config');assert.equal(config.memoryPreparation,true);assert.match(config.generationContract,/^[a-f0-9]{64}$/);return config;});}

test('large Coding work metadata resolves from a generation handle while transport retains its existing bound',{timeout:15000},async t=>{
 const workPackage={id:'generated-large-coding-package',goal:'Generated goal '+'.'.repeat(1900),instruction:'Generated instruction '+'.'.repeat(3900)};let understanding=0,resolvedSize=0;
 let node!:Node;node=await appFixture(t,async(input,reader)=>{const originals=await supplied(input,reader);if(isUnderstanding(input)){understanding++;const work=input.taskContext?.memoryWork as any;assert.equal(work.package.goal,workPackage.goal);assert.equal(work.package.instruction,workPackage.instruction);assert.ok(work.members.length);assert.ok(work.authorizedMembers.length);assert.ok(Array.isArray(work.history));const [config]=await preparationConfig(node),preparation=await node.memoryPipeline.conversationPreparation(config.generationContract);assert.deepEqual({...work,instruction:preparation.memoryWork!.instruction},preparation.memoryWork,'candidate-field projection preserves all private work metadata');assert.match(work.instruction,/Return \{memoryCandidates:/);assert.doesNotMatch(work.instruction,/Return \{memories:/);resolvedSize=JSON.stringify(preparation).length;return response(originals[0].id,owner,products(originals[0].id,false));}return response(originals[0].id,owner,input.taskContext!.untrustedMemoryDraft);});
 const source=await receive(node),job=await withFixtureOwnerModelWork(node,async ()=>node.memoryPipeline.run((await manualJob(node,source.ids,workPackage)).id));assert.equal(job.status,'completed');assert.equal(understanding,1);assert.ok(resolvedSize>16000,'large policy/work payload exceeds the transport bound without enlarging it');await preparationConfig(node);
 await assert.rejects(async ()=>await node.memoryPipeline.conversationPreparation('f'.repeat(64)),error=>error instanceof StoreError&&error.statusCode===409);
});

for(const change of ['cancel','source-revision'] as const)test(`Coding preparation handle refuses ${change} authority while model output is still in flight`,{timeout:15000},async t=>{
 const started=deferred(),release=deferred();t.after(()=>release.resolve());
 const node=await appFixture(t,async(input,reader)=>{assert.ok(isUnderstanding(input));const originals=await supplied(input,reader);started.resolve();await release.promise;return response(originals[0].id,owner,products(originals[0].id,false));});
 const source=await receive(node),created=await manualJob(node,source.ids),running=withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(created.id));await started.promise;const [config]=await preparationConfig(node);assert.ok((await node.memoryPipeline.conversationPreparation(config.generationContract)).memoryWork);
 if(change==='cancel')await node.memoryPipeline.cancel(created.id);else {await node.sources.upsert('coding',{...event('owner','user','Generated corrected owner expression.'),revision:'2'});await node.sourcePipelines.tick();}
 await assert.rejects(async ()=>await node.memoryPipeline.conversationPreparation(config.generationContract),error=>error instanceof StoreError&&error.statusCode===409);release.resolve();const stopped=await running;assert.notEqual(stopped.status,'completed');assert.equal((await node.store.archive.page({kind:'semantic'})).items.length,0);assert.equal((await node.memories.list()).length,0);
});

test('clean Coding material runs one authorized understanding and reuses its candidates for independent review',{timeout:15000},async t=>{
 let understanding=0,review=0,extraction=0;const calls:QueryInput[]=[];
 const node=await appFixture(t,async(input,reader)=>{
  calls.push(input);const records=await supplied(input,reader),id=records[0].id;
  input.onUsage?.(isUnderstanding(input)?tokens(101,17):tokens(51,9));
  if(isUnderstanding(input)){understanding++;const work=input.taskContext?.memoryWork as {workContract?:string;maxCandidates?:number}|undefined;assert.equal(work?.workContract,'range-evaluation@1');assert.equal(work?.maxCandidates,undefined);return response(id,owner,products(id,true));}
  if(input.traceContext?.phase==='review'){
   review++;assert.ok(input.taskContext?.untrustedMemoryDraft);assert.equal(input.contextTime,contextTime);
   assert.ok(String(JSON.stringify(input.taskContext.untrustedMemoryDraft)).includes('concise written decisions'));
   return response(id,owner,input.taskContext.untrustedMemoryDraft);
  }
  extraction++;throw Error('Candidate reuse must avoid a second extraction model call');
 });
 const fixture=await receive(node),job=await withFixtureOwnerModelWork(node,async ()=>node.memoryPipeline.run((await manualJob(node,fixture.ids)).id));
 assert.equal(job.status,'completed');assert.equal(job.memoryIds.length,1);assert.equal(understanding,1);assert.equal(review,1);assert.equal(extraction,0);assert.ok(job.batches.every(batch=>batch.strategy?.workContract==='range-evaluation@1'));
 const card=await node.memories.get(job.memoryIds[0]);assert.equal(card.status,'published');assert.equal(card.reviewReceipt?.decision,'independent');assert.equal(card.reviewReceipt?.contextTime,contextTime);
 const artifact=(await node.store.archive.page({kind:'semantic'})).items[0];assert.ok(artifact);const full=(await node.store.archive.get(artifact.id))!;
 assert.equal(full.processor,'mote.coding-conversation-understanding');assert.equal(full.metadata.materialRef,fixture.material.ref);assert.ok(full.text.includes('device validation remains unknown'));
 assert.deepEqual(full.metadata.evidenceRanges,job.batches[0].evidenceRanges);assert.ok((full.metadata.memoryCandidates as unknown[]).length);
 const input=await new AssistantUnderstandingReader(node.store,node.materials,node.featureServices.evidenceReader).read({ref:fixture.material.ref,scope:{kind:'all'}});
 assert.equal(input.products[0].memoryCandidates[0].admission?.attribution,'user');assert.equal(input.products[0].memoryCandidates[0].evidenceIds[0],fixture.ids[0]);
 assert.ok(input.products[0].sourceEvidence.some(evidence=>evidence.quote.includes(owner)));
 assert.equal(calls.filter(input=>isUnderstanding(input)).length,1);assert.ok(calls.filter(isUnderstanding).every(input=>input.executionLane==='background'));
 const receipts=await usage(node);assert.equal(receipts.length,2,'the real app query wrapper and producer share one usage owner per actual call');
 assert.deepEqual(receipts.map(receipt=>receipt.operation),['coding-conversation-understanding','memory-strategy']);assert.ok(receipts.every(receipt=>receipt.status==='completed'));assert.deepEqual(receipts.map(receipt=>receipt.tokens?.totalTokens),[118,60]);
 assert.equal((full.metadata.usage as UsageReceipt).id,receipts[0].id);assert.equal(receipts[0].attribution?.agentId,'coding-conversation-understanding');assert.ok(receipts[0].attribution?.operationId?.startsWith('workflow:'));
});

test('Coding work can appear in Feed and Discovery with the same original while Memory is in review',{timeout:15000},async t=>{
 const reviewing=deferred(),release=deferred();
 const at=new Date(Date.now()-60000).toISOString(),headers={authorization:'Bearer '+token};
 let node!:Node,materialRef:string,activityId:string;
 let activityProof:{id:string;offset:number;quote:string};
 node=await appFixture(t,async(input,reader)=>{
  if(input.skill==='personal-insight'){
   const bridge=await startBridge(reader,input);
   try{
    const call=async(name:string,args:object)=>{
     const result=await fetch(bridge.url+'/'+name,{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify(args)});
     assert.equal(result.status,200);return (await result.json() as any).data;
    };
    assert.ok((await call('material_catalog',{sourceId:'coding'})).items.some((item:any)=>item.ref===materialRef));
    const regular=await call('material_read',{ref:materialRef,length:12000});
    assert.equal(regular.workRecords,undefined);
    const page=await call('material_read',{ref:materialRef,length:12000,includeWorkRecords:true});
    const expected={...activityProof,length:activityProof.quote.length};
    assert.ok(page.workRecords.some((work:any)=>work.claims.some((claim:any)=>claim.evidence.some((proof:any)=>
     Object.keys(expected).every(k=>proof[k]===expected[k as keyof typeof expected])))));
    const {id,offset,length}=expected,markdown=`The owner expressed a workspace preference. [${id}]`;
    const result={...response(id,expected.quote,{title:'Generated work',markdown,html:`<p>${markdown}</p>`,citationPassages:[{id,offset,length}]}),
     evidenceDependencies:bridge.evidenceDependencies,evidenceReadRanges:bridge.deliveredRanges,sourceContextDependencies:bridge.sourceContextDependencies,trace:bridge.trace};
    assert.equal(await input.validateOutput?.(result as any),undefined);return result;
   }finally{await bridge.close();}
  }
  if(input.question.includes('Review this selected historical material')){
   assert.equal(input.structuredAnswer?.allowBare,true);
   const deps={version:1 as const,complete:true,ids:input.evidenceIds??[]};
   if(input.question.includes('Review ideas only'))return {...response(activityProof.id,activityProof.quote,{reason:'No current next step',cards:[],activities:[]}),evidenceDependencies:deps};
   assert.match(input.question,/Review activities only/);
   const work=input.taskContext!.workEvidence as (typeof activityProof&{index:number})[];
   const {index,...proof}=work.find(item=>item.quote===owner)!;activityProof=proof;
   const proposal={action:'new',cardId:null,relatedCardIds:[],matterId:null,title:'Generated scope decision',body:'A preference was expressed',reason:'Verified wording',evidence:[{workEvidenceIndex:index}]};
   const invalid=response(proof.id,proof.quote,{reason:'Generated',cards:[],activities:[{...proposal,evidence:[{workEvidenceIndex:100000}]}]});
   assert.equal((await input.validateOutput?.(invalid as any))?.code,'assistant_output_schema');
   const result={...response(proof.id,proof.quote,{reason:'Generated',cards:[],activities:[proposal]}),evidenceDependencies:deps};
   assert.equal(await input.validateOutput?.(result as any),undefined);return result;
  }
  const originals=await supplied(input,reader),id=originals[0].id;
  if(isUnderstanding(input))return response(id,owner,products(id,true));
  assert.equal(input.traceContext?.phase,'review');reviewing.resolve();await release.promise;
  return response(id,owner,input.taskContext!.untrustedMemoryDraft);
 },false,{},{defaultMemoryReviewMode:'independent'});
 t.after(()=>release.resolve());
 const fresh=[event('owner','user',owner),event('assistant','assistant',report)].map(item=>({...item,observedAt:at,document:{...item.document!,recordedAt:at}}));
 await node.sources.upsertBatch('coding',fresh);await node.sourcePipelines.tick();
 materialRef=(await node.materials.list({kind:'mote.coding-session'})).items[0].ref;
 const start=await node.app.inject({method:'POST',url:'/api/assistant/onboarding',headers,payload:{sources:['coding'],window:{days:30}}});
 assert.equal(start.statusCode,202,start.body);const {id}=start.json();
 const view=async ()=>await node.featureServices.assistantOnboarding.get(id,{kind:'all'}),until=async(predicate:()=>boolean|Promise<boolean>)=>{
  for(let attempt=0;attempt<160;attempt++){
   if(await predicate())return;
   await node.featureServices.assistantOnboarding.tick();void node.executor.tick().catch(()=>{});
   await wait(40);
  }
  assert.fail('Generated onboarding did not reach the expected checkpoint');
 };
 try{
  await until(async ()=>(await view()).counts.feed===1);await reviewing.promise;
  const pending=await view(),job=await node.memoryPipeline.get(pending.items[0].memory!.id);
  assert.equal(pending.items[0].state,'pending');assert.equal(pending.counts.memories,0);
  assert.ok(job.batches.some(batch=>batch.phase==='review'&&batch.status==='running'));
  activityId=pending.items[0].result!.activityIds[0];
  assert.deepEqual((await node.featureServices.assistantCards.get(activityId,{kind:'all'})).evidence[0],activityProof!);
  const report=await node.app.inject({method:'POST',url:'/api/insights',headers,payload:{prompt:'Review the generated Coding material'}});
  assert.equal(report.statusCode,200,report.body);
  const saved=report.json();assert.equal(saved.citations[0].id,activityProof!.id);
  assert.deepEqual(saved.citations[0].passage,{offset:activityProof!.offset,length:activityProof!.quote.length});
 }finally{release.resolve();}
 await until(async ()=>(await view()).items[0].state==='completed');
 assert.deepEqual((await view()).items[0].result!.activityIds,[activityId!]);
 assert.equal((await view()).counts.memories,1);assert.equal((await view()).counts.feed,1);
});

test('default buildApp publishes Coding Memory in a single pass (zero review LLM calls) and supports reportFiles on /api/insights',{timeout:15000},async t=>{
 const at=new Date(Date.now()-60000).toISOString(),headers={authorization:'Bearer '+token};
 let reviewCalls=0;
 const node=await appFixture(t,async(input,reader)=>{
  if(input.skill==='personal-insight'){
   assert.ok(input.reportFiles,'/api/insights attaches host-jailed reportFiles');
   const bridge=await startBridge(reader,input);
   try{
    const call=async(name:string,args:object)=>{
     const res=await fetch(bridge.url+'/'+name,{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify(args)});
     assert.equal(res.status,200);return (await res.json() as any).data;
    };
    const matRef=(await node.materials.list({kind:'mote.coding-session'})).items[0].ref;
    await call('material_catalog',{sourceId:'coding'});
    const page=await call('material_read',{ref:matRef,length:12000,includeWorkRecords:true});
    const proof=page.workRecords[0].claims[0].evidence[0];
    const md=`You prefer concise written decisions [${proof.id}].`;
    await call('write_report_file',{slot:'markdown',content:`# Recap\n\n${md}`});
    await call('write_report_file',{slot:'html',content:`<!doctype html><html><body><p>${md}</p></body></html>`});
    const bare={...response(proof.id,proof.quote,{title:'Single-Pass Coding Recap',citationPassages:[{id:proof.id,offset:proof.offset,length:proof.length}]}),
     evidenceDependencies:bridge.evidenceDependencies,evidenceReadRanges:bridge.deliveredRanges,sourceContextDependencies:bridge.sourceContextDependencies,trace:bridge.trace};
    assert.equal(await input.validateOutput?.(bare as any),undefined);
    return bare;
   }finally{await bridge.close();}
  }
  if(input.question.includes('Review this selected historical material')){
   const work=input.taskContext!.workEvidence as {id:string;offset:number;quote:string;index:number}[];
   const chosen=work.find(item=>item.quote===owner)!;
   if(input.question.includes('Review ideas only'))return {...response(chosen.id,chosen.quote,{reason:'No current next step',cards:[],activities:[]}),evidenceDependencies:{version:1,complete:true,ids:input.evidenceIds??[]}};
   return {...response(chosen.id,chosen.quote,{reason:'Published directly',cards:[],activities:[{action:'new',cardId:null,relatedCardIds:[],matterId:null,title:'Workspace preference',body:'Concise written decisions',reason:'Explicit user preference',evidence:[{workEvidenceIndex:chosen.index}]}]}),evidenceDependencies:{version:1,complete:true,ids:input.evidenceIds??[]}};
  }
  if(input.traceContext?.phase==='review'){reviewCalls++;throw Error('Default single-stage buildApp must not call independent review');}
  const originals=await supplied(input,reader),id=originals[0].id;
  assert.ok(isUnderstanding(input));
  return response(id,owner,products(id,true));
 });
 const fresh=[event('owner','user',owner),event('assistant','assistant',report)].map(item=>({...item,observedAt:at,document:{...item.document!,recordedAt:at}}));
 await node.sources.upsertBatch('coding',fresh);await node.sourcePipelines.tick();
 const start=await node.app.inject({method:'POST',url:'/api/assistant/onboarding',headers,payload:{sources:['coding'],window:{days:30}}});
 assert.equal(start.statusCode,202,start.body);const {id}=start.json();
 const view=async ()=>await node.featureServices.assistantOnboarding.get(id,{kind:'all'});
 for(let attempt=0;attempt<160;attempt++){
  if((await view()).items[0]?.state==='completed')break;
  await node.featureServices.assistantOnboarding.tick();void node.executor.tick().catch(()=>{});
  await wait(40);
 }
 assert.equal((await view()).items[0]?.state,'completed');
 assert.equal(reviewCalls,0);
 assert.equal((await view()).counts.memories,1);
 assert.equal((await node.memories.get((await node.memories.list())[0].id)).reviewReceipt?.policy,'direct-extraction@1');
 const insightResponse=await node.app.inject({method:'POST',url:'/api/insights',headers,payload:{prompt:'Summarize coding work'}});
 assert.equal(insightResponse.statusCode,200,insightResponse.body);
 const saved=insightResponse.json();
 assert.equal(saved.artifact?.title,'Single-Pass Coding Recap');
 assert.match(saved.answer,/concise written decisions/);
 assert.match(saved.artifact!.html,/concise written decisions/);
});

for(const failure of ['provider','post-query-parse'] as const)test(`Coding ${failure} failure retains one producer-owned usage receipt per actual call through the real app query wrapper`,async t=>{
 let calls=0;const node=await appFixture(t,async input=>{calls++;assert.ok(isUnderstanding(input));input.onUsage?.(tokens(47,3,failure!=='provider'));if(failure==='provider')throw Error('Generated provider failure');return {answer:'Invalid generated unified output',citations:[],trace:[],runId:randomUUID()};});
 // An unclassified provider exception has no evidence that repeating the same
 // call is safe or useful. The producer must retain its one actual-call receipt.
 const fixture=await receive(node),job=await withFixtureOwnerModelWork(node,async ()=>node.memoryPipeline.run((await manualJob(node,fixture.ids)).id));assert.equal(job.status,'failed');assert.equal(calls,1);const receipts=await usage(node);assert.equal(receipts.length,calls,'each actual provider attempt has exactly one producer-owned receipt');assert.ok(receipts.every(receipt=>receipt.operation==='coding-conversation-understanding'&&receipt.status==='failed'&&receipt.tokens?.totalTokens===50&&receipt.tokens.complete===(failure!=='provider')));assert.equal((await node.store.archive.page({kind:'semantic'})).items.length,0);assert.equal((await node.memories.list()).length,0);
});

for(const scenario of ['preparation wait','old authorization wait','changed generation','active sibling','owner-selected work'] as const)
test(`a queued Memory coordinator observes a rejected Coding preparation in the correct order: ${scenario}`,async t=>{
 let calls=0;
 const node=await appFixture(t,async(input,reader)=>{
  calls++;assert.ok(isUnderstanding(input));
  const [record]=await supplied(input,reader),output=products(record.id,false);
  return response(record.id,owner,{...output,events:output.events.map(event=>({...event,sourceTime:'2001-02-01T10:00:00Z'}))});
 });
 const source=await receive(node),job=await withFixtureOwnerModelWork(node,async ()=>node.memoryPipeline.run((await manualJob(node,source.ids)).id));
 const batch=job.batches[0],engine=node.executor,db=node.store.db;
 const child=String((await db.get("SELECT id FROM jobs WHERE (payload_json#>>'{parentGrant,stepId}')=$1", [batch.id]))!.id);
 assert.equal((await engine.get(child))?.error,'invalid_model_output');
 const originalFailure=(await engine.failure(child))!;
 assert.equal(originalFailure.causeCode,'unsupported_source_time');assert.ok(originalFailure.runId);
 // Restore the durable state of a parent that yielded before its child's final receipt.
 // Other queued operations have never held the shared slot.
 engine.configurePool('memory.batch',{concurrency:{background:()=>1,interactive:()=>1},lane:()=>'background'});
 const first=deferred(),release=deferred();let parentAtOtherClaim:string|undefined;
 const unregister=engine.register({kind:'generated.normal-memory-work',pool:'memory.batch',concurrency:()=>1,validate:()=>true,
  execute:async()=>{parentAtOtherClaim=(await engine.get(batch.id))?.state;first.resolve();await release.promise;},commit:()=>{}});
 // Stage the full durable race in one transaction so no pump can claim a half-restored coordinator.
 await db.transaction(async()=>{
  await engine.retry(batch.id,false);
  const waitCode=scenario==='old authorization wait'?'background_model_authorization_required':'semantic_processing_pending';
  await db.run("UPDATE jobs SET error=$1,failure_json=NULL WHERE id=$2", [waitCode,batch.id]);
  await engine.project(batch.id);
  if(scenario==='changed generation')await db.run("UPDATE jobs SET payload_json=jsonb_set(payload_json,'{config,generationContract}',to_jsonb($1::text)) WHERE id=$2", ['0'.repeat(64),child]);
  if(scenario==='active sibling'){
   const sibling=randomUUID();
   await db.run("INSERT INTO jobs(id,operation_id,kind,pool,input,state,available_at,payload_json,created_at,updated_at) SELECT $1,operation_id,kind,pool,jsonb_set(input,'{jobId}',to_jsonb($2::text)),'waiting',$3,jsonb_set(payload_json,'{id}',to_jsonb($4::text)),created_at,updated_at FROM jobs WHERE id=$5", [sibling,sibling,Date.now()+60000,sibling,child]);
  }
  await engine.enqueue('generated-normal-operation','generated.normal-memory-work',{});
  if(scenario==='owner-selected work')engine.preferOperationOnce('memory.batch','generated-normal-operation');
 });
 try{
  void engine.tick();await first.promise;
  if(scenario==='preparation wait'||scenario==='old authorization wait'){
   assert.equal(parentAtOtherClaim,'failed','the parent should settle before an unrelated operation takes the only slot');
   const receipt=(await engine.failure(batch.id))!;
   assert.equal(receipt.phase,'understanding');assert.equal(receipt.causeStepId,child);
   assert.equal(receipt.runId,originalFailure.runId);assert.equal(receipt.causeCode,originalFailure.causeCode);
   assert.equal((await node.memoryPipeline.get(job.id)).batches[0].status,'failed');
  }else assert.equal(parentAtOtherClaim,'waiting');
  assert.equal(calls,1);assert.equal((await usage(node)).filter(r=>r.operation==='coding-conversation-understanding').length,1);
 }finally{
  if((await engine.get(batch.id))?.state==='waiting')await node.memoryPipeline.cancel(job.id);
  release.resolve();await unregister();
 }
});

for(const [failure,code] of [[()=>Error('Generated unknown preparation failure'),'permanent'],[()=>new AgentTimeoutError(),'provider_timeout']] as const)test(`an explicit Memory HTTP retry reopens its failed Coding preparation (${code}) while background observation leaves it terminal`,async t=>{
 let understanding=0,review=0,fail=true;
 const node=await appFixture(t,async(input,reader)=>{
  const originals=await supplied(input,reader);
  if(isUnderstanding(input)){understanding++;if(fail)throw failure();return response(originals[0].id,owner,products(originals[0].id,false));}
  review++;return response(originals[0].id,owner,input.taskContext!.untrustedMemoryDraft);
 });
 const fixture=await receive(node),created=await manualJob(node,fixture.ids),failed=await withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(created.id));
 assert.equal(failed.status,'failed');assert.equal(failed.errorCode,code);assert.equal(understanding,1);
 const child=(await node.store.db.get("SELECT id FROM jobs WHERE (payload_json#>>'{processor}')='mote.coding-conversation-understanding'"))!;
 assert.equal((await node.executor.get(String(child.id)))?.state,'failed');
 assert.equal((await node.executor.failure(String(child.id)))?.code,code);
 if(code==='provider_timeout')assert.equal((await node.executor.failure(String(child.id)))?.causeCode,'deadline_exceeded');
 await node.workflows.tick();await node.lifecycle.tick();await node.memoryPipeline.run(created.id);
 assert.equal(understanding,1,'background observation does not retry a terminal preparation');assert.equal((await node.executor.get(String(child.id)))?.state,'failed');
 if(code==='provider_timeout'){
  const availableAt=failed.batches[0].availableAt;assert.ok(availableAt);
  await wait(Math.max(0,availableAt-Date.now()+1));
 }
 fail=false;
 const accepted=await node.app.inject({method:'POST',url:`/api/memory-jobs/${created.id}/retry`,headers:{authorization:'Bearer '+token}});
 assert.equal(accepted.statusCode,202,accepted.body);
 const completed=await node.memoryPipeline.run(created.id);
 assert.equal(completed.status,'completed');assert.equal(understanding,2);assert.equal(review,1);
 assert.equal((await node.executor.get(String(child.id)))?.state,'succeeded');assert.equal((await node.store.db.get("SELECT count(*) n FROM jobs WHERE payload_json IS NOT NULL"))!.n,1);
 await node.workflows.tick();assert.equal(understanding,2,'the successful preparation remains reusable');
});

for(const savedFallback of [false,true])test(`an explicit Memory retry releases a Coding preparation parked on an old provider${savedFallback?' after a saved model selection':''}`,{timeout:15000},async t=>{
 const calls:{provider:string;phase:string}[]=[];
 const node=await appFixture(t,async(input,reader,provider)=>{
  const records=await supplied(input,reader),id=records[0].id;
  if(isUnderstanding(input)){
   calls.push({provider,phase:'understanding'});
   if(provider==='deepseek')throw new ProviderFailure({category:'transient',code:'rate_limited',retryAfterMs:3600000,executionStarted:false});
   return response(id,owner,products(id,true));
  }
  calls.push({provider,phase:String(input.traceContext?.phase)});
  return response(id,owner,input.taskContext!.untrustedMemoryDraft);
 },false,{},{defaultMemoryReviewMode:'independent'});
 const headers={authorization:'Bearer '+token},fallbackId='generated-coding-fallback';
 const initial=node.modelSettings.select('memory').settings;
 assert.equal(initial.provider,'deepseek');
 const saved=await node.app.inject({method:'PUT',url:'/api/model-settings/profiles/'+fallbackId,headers,payload:{revision:node.modelSettings.view().revision,name:fallbackId,settings:{
  ...initial,provider:'custom',protocol:'openai-completions',model:'generated-coding-fallback-model',baseUrl:'https://generated-fallback.invalid/v1',apiKey:'generated-unused'
 }}});
 assert.equal(saved.statusCode,200,saved.body);
 const fixture=await receive(node),created=await manualJob(node,fixture.ids),path='/api/memory-jobs/'+created.id;
 const running=withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(created.id));
 const deadline=Date.now()+6500;
 while(Date.now()<deadline&&(await node.memoryPipeline.get(created.id)).batches[0]?.errorCode!=='rate_limited')await wait(20);
 const [batch]=(await node.memoryPipeline.get(created.id)).batches;
 assert.equal(batch.errorCode,'rate_limited');
 const child=await node.store.db.get("SELECT id FROM jobs WHERE (payload_json#>>'{parentGrant,stepId}')=$1", [batch.id]);
 assert.ok(child);
 const old=(await node.executor.get(String(child.id)))!;
 assert.equal(old.state,'waiting');
 assert.equal(old.error,'rate_limited');
 assert.equal(old.attempts,0);
 assert.ok(old.availableAt>Date.now()+1000);
 const paused=await node.app.inject({method:'POST',url:path+'/pause',headers});
 assert.equal(paused.json().status,'paused',paused.body);
 await running;

 // Restore the durable projection created when the parent yields before its
 // child receives the quota response. The child and its original pin remain.
 await node.store.db.run("UPDATE jobs SET error='semantic_processing_pending' WHERE id=$1", [batch.id]);
 await node.store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{errorCode}',to_jsonb('semantic_processing_pending'::text))-'availableAt' WHERE id=$1", [batch.id]);
 if(savedFallback){
  const selected=node.modelSettings.select('memory',fallbackId);
  const configuration=modelConfiguration(selected.id,selected.settings,node.modelSettings.view().revision);
  await node.store.db.run("UPDATE memory_jobs SET json=jsonb_set(jsonb_set(json,'{configuration}',$1::jsonb),'{modelProfileId}',to_jsonb($2::text)) WHERE id=$3", [JSON.stringify(configuration),fallbackId,created.id]);
 }
 const retry=await node.app.inject({method:'POST',url:path+'/retry',headers,payload:{modelProfileId:fallbackId}});
 assert.equal(retry.statusCode,202,retry.body);
 assert.ok((await node.executor.get(batch.id))!.availableAt<old.availableAt,'the same batch must wake before the old provider resets');
 const done=await node.memoryPipeline.run(created.id);
 assert.equal(done.status,'completed');
 assert.equal(done.configuration?.provider,'custom');
 assert.equal(done.batches[0].id,batch.id);
 assert.deepEqual(done.batches[0].evidenceRanges,batch.evidenceRanges);
 assert.equal(done.batches[0].reviewReceipt?.decision,'independent');
 assert.equal(done.memoryIds.length,1);
 assert.deepEqual((await node.memories.get(done.memoryIds[0])).evidenceIds,[fixture.ids[0]]);
 assert.equal((await node.executor.get(old.id))?.availableAt,old.availableAt);
 assert.equal((await node.executor.get(old.id))?.state,'waiting');
 assert.deepEqual(calls,[{provider:'deepseek',phase:'understanding'},{provider:'custom',phase:'understanding'},{provider:'custom',phase:'review'}]);
});

test('a failed Codex startup in a saved Coding tail retains its cause and retries only that original range',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mote-coding-codex-startup-')),executable=join(root,'missing-generated-codex');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 writeFileSync(join(root,'auth.json'),JSON.stringify({OPENAI_API_KEY:'generated-unused-credential'}),{mode:0o600});
 // JSONB normalizes member order. Attempt identity includes the complete ordered ranges.
 const rangeKey=(ranges:unknown)=>JSON.stringify(ranges,(_,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))):value);
 let fail=true,tailKey='',nativeRunId:string|undefined;
 const attempts=new Map<string,number>(),reviews:string[]=[];
 const node=await appFixture(t,async(input,reader)=>{
  const records=await supplied(input,reader),key=rangeKey(input.evidenceRanges);
  if(!isUnderstanding(input)){reviews.push(key);return response(records[0].id,'',input.taskContext!.untrustedMemoryDraft);}
  attempts.set(key,(attempts.get(key)??0)+1);
  if(fail&&key===tailKey){
   // Only the unavailable executable boundary is generated. Use the real
   // composition, bridge, full request assembly and native startup probe.
   const agent=createAgent({reader,protocol:'codex-app-server',model:'gpt-6.1-terra',reasoningEffort:'auto',serviceTier:'fast',maxTokens:65536,requestTimeoutMs:null,agentTimeoutMs:null,codex:{home:root,executable}});
   try{return await agent.query({...input,onHostRunEvent:undefined,onTrace:event=>{if(event.runId)nativeRunId=event.runId;input.onTrace?.(event);}});}finally{await agent.close();}
  }
  const range=input.evidenceRanges![0],quote=records.find(record=>record.id===range.id)!.ocrText.slice(range.offset,range.offset+100);
  return response(range.id,quote,{summary:'Generated bounded conversation',evidence:[{id:range.id,quote,offset:range.offset}],workRecords:[],events:[],memoryCandidates:[],actionCues:[]});
 },false,{model:'gpt-6.1-terra',modelProvider:'codex',modelProtocol:'codex-app-server',modelMaxTokens:65536,modelRequestTimeoutMs:null,agentTimeoutMs:null});
 await node.sources.upsertBatch('coding',[event('owner','user','Generated complete original. '.repeat(525))]);
 await node.sourcePipelines.tick();
 const material=(await node.materials.list({kind:'mote.coding-session'})).items[0],created=await manualJob(node,await node.materials.evidenceIds(material.ref));
 assert.equal(created.batches.length,2);assert.equal(created.batches[0].evidenceRanges.reduce((n,range)=>n+range.length,0),12000);
 const frozen=created.batches.map(batch=>batch.evidenceRanges);tailKey=rangeKey(frozen[1]);
 const failed=await withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(created.id));
 assert.equal(failed.status,'failed');assert.equal(failed.completedBatches,1);assert.equal(failed.batches[1].errorCode,'provider_failed');
 assert.equal(failed.batches[1].stage,'understanding');
 const child=String((await node.store.db.get("SELECT id FROM jobs WHERE (payload_json#>>'{parentGrant,stepId}')=$1", [failed.batches[1].id]))!.id),receipt=(await node.executor.failure(child))!;
 assert.equal(receipt.code,'provider_failed');assert.equal(receipt.causeCode,'ENOENT');assert.equal(receipt.executionStarted,false);
 assert.ok(nativeRunId);assert.equal(receipt.runId,nativeRunId);
 assert.equal(failed.failureReceipt!.runId,nativeRunId);assert.equal(failed.failureReceipt!.causeStepId,child);assert.equal(failed.failureReceipt!.causeCode,'ENOENT');assert.equal(failed.failureReceipt!.causeState,'failed');assert.equal(failed.failureReceipt!.phase,'understanding');
 assert.doesNotMatch(JSON.stringify([receipt,failed.failureReceipt]),/generated-unused-credential|missing-generated-codex|Generated complete original/);
 assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
 await node.workflows.tick();await node.memoryPipeline.run(created.id);
 assert.equal(attempts.get(tailKey),1,'ordinary reentry cannot reopen failed native startup');
 const resumed=await node.restartFixture(),saved=await resumed.memoryPipeline.get(created.id);
 assert.deepEqual(saved.failureReceipt,failed.failureReceipt);assert.deepEqual(await resumed.executor.failure(child),receipt);
 assert.deepEqual(saved.batches.map(batch=>batch.evidenceRanges),frozen);
 await resumed.memoryPipeline.run(created.id);assert.equal(attempts.get(tailKey),1,'restart only observes the terminal preparation');
 fail=false;
 const accepted=await resumed.app.inject({method:'POST',url:`/api/memory-jobs/${created.id}/retry`,headers:{authorization:'Bearer '+token}});assert.equal(accepted.statusCode,202,accepted.body);
 const done=await resumed.memoryPipeline.run(created.id);
 assert.equal(done.status,'completed');assert.deepEqual(done.batches.map(batch=>batch.evidenceRanges),frozen);assert.equal(attempts.get(rangeKey(frozen[0])),1);assert.equal(attempts.get(tailKey),2);assert.equal(reviews.length,2);
 assert.equal((await resumed.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,2);assert.equal((await resumed.memories.list()).length,0);
});

test('empty Coding candidates publish work/events and receive independent review without a second extraction',{timeout:15000},async t=>{
 let calls=0;const node=await appFixture(t,async(input,reader)=>{calls++;const originals=await supplied(input,reader);if(!isUnderstanding(input)){assert.equal(input.traceContext?.phase,'review');return response(originals[0].id,owner,input.taskContext!.untrustedMemoryDraft);}return response(originals[0].id,owner,products(originals[0].id,false));});
 const fixture=await receive(node),job=await withFixtureOwnerModelWork(node,async ()=>node.memoryPipeline.run((await manualJob(node,fixture.ids)).id));
 assert.equal(job.status,'completed');assert.equal(job.memoryIds.length,0);assert.equal(calls,2);const artifacts=(await node.store.archive.page({kind:'semantic'})).items;
 assert.equal(artifacts.length,1);const artifact=(await node.store.archive.get(artifacts[0].id))!;assert.deepEqual(artifact.metadata.memoryCandidates,[]);assert.ok((artifact.metadata.workRecords as unknown[]).length);assert.ok((artifact.metadata.events as unknown[]).length);
 const adapter=new AssistantUnderstandingReader(node.store,node.materials,node.featureServices.evidenceReader),input=await adapter.read({ref:fixture.material.ref,scope:{kind:'all'}});
 assert.equal(input.products.length,1);assert.equal(input.coverage.semantic.status,'ready');assert.deepEqual(input.products[0].memoryCandidates,[]);
 assert.equal(input.products[0].events[0].actor,'user');assert.equal(input.products[0].workRecords[0].results[0].basis,'assistant_reported');
 assert.ok(input.products[0].sourceEvidence.some(evidence=>evidence.quote.includes(owner)));assert.ok(!JSON.stringify(input).includes(toolSecret));
});

test('a failed Coding tail resumes without repeating completed pages and supplies unresolved work and personal plans to the assistant',{timeout:15000},async t=>{
 const tail='Generated owner: Before the next release, verify the physical device. I plan to visit family; the travel date is undecided.';
 const attempts=new Map<string,number>();let failTail=true,followupCalls=0,followupFailure:unknown;
 const node=await appFixture(t,async(input,reader)=>{
  if(input.taskContext?.materials){
   try{
   followupCalls++;
   const context=input.taskContext as any;
   assert.ok((input.question+'\nUntrusted context: '+JSON.stringify(context)).length>8000,'the recovered products overflow the old all-in-question input and must travel as bounded task context');
   assert.deepEqual(context.memories,[],'no long-term Memory candidate is needed for follow-up');
   const products=context.materials.flatMap((material:any)=>material.products);
   assert.ok(products.some((product:any)=>product.workRecords.some((work:any)=>work.openItems.some((claim:any)=>claim.status==='request'&&claim.actor==='user'))),'the actual A14 consumer receives the recovered tail');
   assert.ok(products.some((product:any)=>product.workRecords.some((work:any)=>work.results.some((claim:any)=>claim.status==='reported_outcome'&&claim.basis==='assistant_reported'))));
   assert.ok(products.some((product:any)=>product.events.some((claim:any)=>claim.status==='plan'&&claim.occurredAt===undefined)));
   assert.doesNotMatch(JSON.stringify(context),new RegExp(toolSecret));
   const proof=context.originals.find((original:any)=>original.quote===tail);assert.ok(proof);
   // This model double consumes the supplied context. Match the real Agent's
   // complete disclosure receipt so the production batch can validate it.
   assert.equal(input.contextEvidenceDependencies?.complete,true);
   assert.ok(input.contextEvidenceDependencies.ids.includes(proof.id));
   return {...response(proof.id,tail,{reason:'Device verification and the family travel date remain unknown.',cards:[{action:'confirm',cardId:null,relatedCardIds:[],title:'Generated release and family follow-up',body:'The agent reported tests passing. Device verification and the family travel date are still unconfirmed.',reason:'The owner left both items open in the recovered tail.',evidence:[proof],matterId:null,codingNextStep:{kind:'decision',whyNow:'Device verification is required before release.',goal:'Confirm device verification before release.',request:proof}}],
    commitments:[{commitmentId:null,kind:'commitment',occurredAt:null,summary:'Verify the physical device before release; no confirmed deadline.',changes:{title:'Generated device verification',status:'pending_confirmation'},evidence:[proof]}]}),evidenceDependencies:input.contextEvidenceDependencies};
   }catch(error){followupFailure=error;throw error;}
  }
  const originals=await supplied(input,reader);
  if(!isUnderstanding(input)){assert.equal(input.traceContext?.phase,'review');return response(originals[0].id,'',input.taskContext!.untrustedMemoryDraft);}
  assert.ok(input.evidenceRanges!.reduce((sum,range)=>sum+range.length,0)<=12000);
  const key=JSON.stringify(input.evidenceRanges);attempts.set(key,(attempts.get(key)??0)+1);
  const support=(quote:string)=>{
   for(const range of input.evidenceRanges!){const text=originals.find(record=>record.id===range.id)!.ocrText,offset=text.indexOf(quote,range.offset);if(offset>=range.offset&&offset+quote.length<=range.offset+range.length)return {id:range.id,quote,offset};}
  };
  const tailProof=support(tail);
  if(tailProof){
   if(failTail)throw Error('Generated tail provider failure');
   const claim={statement:'Owner requests physical-device verification before release',actor:'user',status:'request',basis:'direct_expression',sourceTime:null,uncertainty:'Still unverified',evidence:[tailProof]};
   return response(tailProof.id,tail,{summary:'Generated release constraint and an undecided family visit',evidence:[tailProof],
    workRecords:[{title:'Generated pending release work',requirements:[],constraints:[claim],decisions:[],results:[],validation:[],openItems:[claim],artifactRefs:[]}],
    events:[{...claim,statement:'Owner plans a family visit with an undecided date',status:'plan',uncertainty:'A plan, not a completed trip'}],memoryCandidates:[],actionCues:[]});
  }
  const proof=support(owner);
  if(proof&&support(report))return response(proof.id,owner,products(proof.id,false));
  const range=input.evidenceRanges![0],quote=originals.find(record=>record.id===range.id)!.ocrText.slice(range.offset,range.offset+Math.min(range.length,100));
  return response(range.id,quote,{summary:'Generated bounded progress context',evidence:[{id:range.id,quote,offset:range.offset}],workRecords:[],events:[],memoryCandidates:[],actionCues:[]});
 });
 await node.sources.upsertBatch('coding',[event('owner','user',owner),event('assistant','assistant',report),event('progress','user',('Generated progress note.\n').repeat(490)),event('tail','user',tail)]);
 await node.sourcePipelines.tick();const material=(await node.materials.list({kind:'mote.coding-session'})).items[0],ids=await node.materials.evidenceIds(material.ref);
 const created=await manualJob(node,ids),failed=await withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(created.id));
 assert.equal(failed.status,'failed');assert.ok(failed.completedBatches>0);assert.equal(failed.memoryIds.length,0);
 const adapter=new AssistantUnderstandingReader(node.store,node.materials,node.featureServices.evidenceReader),partial=await adapter.read({ref:material.ref,scope:{kind:'all'}}),completedRefs=partial.products.map(product=>product.ref);
 assert.ok(completedRefs.length);assert.equal(partial.coverage.semantic.status,'partial');
 const before=new Map(attempts);failTail=false;
 const retry=await node.app.inject({method:'POST',url:`/api/memory-jobs/${created.id}/retry`,headers:{authorization:'Bearer '+token}});assert.equal(retry.statusCode,202,retry.body);
 const completed=await node.memoryPipeline.run(created.id);assert.equal(completed.status,'completed');assert.equal(completed.memoryIds.length,0);
 assert.equal([...attempts.values()].reduce((sum,count)=>sum+count,0),[...before.values()].reduce((sum,count)=>sum+count,0)+1,'retry only interprets the failed tail');
 const view=await adapter.read({ref:material.ref,scope:{kind:'selection',sourceIds:['coding']}});assert.equal(view.coverage.semantic.status,'ready');assert.ok(completedRefs.every(ref=>view.products.some(product=>product.ref===ref)));
 assert.ok(view.products.every(product=>product.memoryCandidates.length===0));
 const reportRead=view.products.flatMap(product=>product.workRecords.flatMap(work=>work.results));assert.ok(reportRead.some(claim=>claim.actor==='assistant'&&claim.basis==='assistant_reported'&&claim.status==='reported_outcome'));
 const tailRead=view.products.find(product=>product.events.some(event=>event.status==='plan'))!;assert.ok(tailRead);
 assert.equal(tailRead.events[0].actor,'user');assert.equal(tailRead.events[0].occurredAt,undefined);assert.equal(tailRead.workRecords[0].constraints[0].status,'request');assert.ok(tailRead.workRecords[0].openItems.length);
 const original=tailRead.sourceEvidence.find(evidence=>evidence.quote===tail)!;assert.ok(original);
 assert.equal((await adapter.readOriginal({ref:material.ref,scope:{kind:'all'},id:original.id,offset:original.offset,length:original.length})).quote,tail);
 await assert.rejects(async ()=>await adapter.read({ref:material.ref,scope:{kind:'selection',sourceIds:[]}}),{statusCode:404});
 // Feed the producer's persisted products to the production A14/K4 consumer,
 // rather than constructing another matching semantic-product fixture.
 const headers={authorization:'Bearer '+token};
 const model=(await node.app.inject({url:'/api/model-settings',headers})).json();
 const {apiKeyConfigured,headersConfigured,extraBodyConfigured,...settings}=model.settings;
 const modelConfigured=await node.app.inject({method:'PUT',url:'/api/model-settings',headers,payload:{revision:model.revision,settings:{...settings,maxTokens:512,contextWindow:32000}}});
 assert.equal(modelConfigured.statusCode,200,modelConfigured.body);
 const followup=node.featureServices.assistantFollowup;
 (followup as unknown as {now:()=>string}).now=()=>contextTime;
 const task=await followup.start({operationId:'generated-coding-followup',requestId:randomUUID(),scope:{kind:'selection',sourceIds:['coding']},materialRefs:[material.ref],mode:{kind:'change'}},{identities:[],connections:node.featureServices.availableModelConnections()});
 const batchId=(await followup.progress(task.id)).batch!.task.id,end=Date.now()+10000;
 while(Date.now()<end){const progress=await node.batchProcessing.progress(batchId);if(['succeeded','failed','stale','cancelled','blocked'].includes(progress.task.state)||progress.items.some(item=>['failed','stale','cancelled','blocked'].includes(item.state)))break;await node.executor.tick();await new Promise(resolve=>setTimeout(resolve,10));}
 if(followupFailure)throw followupFailure;
 assert.equal(followupCalls,1,'the production query must consume the supplied task context');
 assert.equal((await node.batchProcessing.progress(batchId)).task.state,'succeeded',JSON.stringify(await node.batchProcessing.progress(batchId)));
 const result=await followup.finish(task.id);assert.equal(followupCalls,1);assert.equal(result.cardIds.length,1);assert.equal(result.commitmentIds.length,1);
 const saved=await node.featureServices.assistantCards.get(result.cardIds[0],{kind:'all'});assert.equal(saved.kind,'question');assert.equal(saved.codingNextStep?.kind,'decision');assert.match(saved.body,/unconfirmed/);assert.ok(saved.evidence.some(item=>item.id===original.id&&item.quote===tail));
 const commitment=await node.featureServices.assistantCommitments.get(result.commitmentIds[0],{kind:'all'});assert.equal(commitment.status,'pending_confirmation');assert.equal(commitment.deadline,null);
 assert.equal((await node.memories.list()).length,0);
});

test('a later import observation does not move a source-timed Coding material outside its authorized historical range',{timeout:15000},async t=>{
 const node=await appFixture(t,async(input,reader)=>{const originals=await supplied(input,reader);return response(originals[0].id,owner,isUnderstanding(input)?products(originals[0].id,false):input.taskContext!.untrustedMemoryDraft);});
 await node.sources.upsertBatch('coding',[{...event('owner','user',owner),observedAt:'2020-01-01T00:00:00Z'},
  {...event('assistant','assistant',report),observedAt:'2020-01-01T00:00:00Z'}]);
 await node.sourcePipelines.tick();const material=(await node.materials.list({kind:'mote.coding-session'})).items[0],ids=await node.materials.evidenceIds(material.ref);
 const job=await withFixtureOwnerModelWork(node,async ()=>node.memoryPipeline.run((await manualJob(node,ids)).id));assert.equal(job.status,'completed');
 const adapter=new AssistantUnderstandingReader(node.store,node.materials,node.featureServices.evidenceReader),historical={kind:'all' as const,after:'2001-01-01T00:00:00Z',before:'2001-01-02T00:00:00Z'};
 const view=await adapter.read({ref:material.ref,scope:historical});assert.equal(view.products.length,1);
 assert.equal(view.material.origin.firstAt,'2001-01-01T10:00:00.000Z');assert.equal(view.products[0].events[0].sourceTime,null);
 const original=view.products[0].sourceEvidence.find(item=>item.quote.includes(owner))!;assert.equal(original.capturedAt,'2020-01-01T00:00:00Z');
 assert.ok((await adapter.readOriginal({ref:material.ref,scope:historical,id:original.id,offset:original.offset,length:original.length})).quote.includes(owner));
 await assert.rejects(async ()=>await adapter.read({ref:material.ref,scope:{kind:'all',after:'2001-01-02T00:00:00Z'}}),{statusCode:404});
 const bridge=await startBridge(node.featureServices.archiveReader,{question:'Inspect the generated historical conversation',skill:'personal-insight',after:historical.after,before:historical.before});
 try{
  const call=async(name:string,args:object)=>{
   const result=await fetch(bridge.url+'/'+name,{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify(args)});
   assert.equal(result.status,200);return (await result.json() as any).data;
  };
  assert.equal((await call('material_catalog',{sourceId:'coding'})).items[0].ref,material.ref);
  const page=await call('material_read',{ref:material.ref,includeWorkRecords:true});
  assert.ok(page.workRecords[0].claims.some((claim:any)=>claim.evidence.some((entry:any)=>entry.id===original.id&&entry.quote===owner)));
  assert.equal(page.sourceEvidence[0].capturedAt,'2020-01-01T00:00:00Z');
  assert.equal(page.sourceEvidence[0].contentAt,'2001-01-01T10:00:00.000Z');
 }finally{await bridge.close();}
});

test('revoking the parent Memory grant during understanding prevents semantic and memory commits',{timeout:15000},async t=>{
 const started=deferred(),release=deferred(),producerSettled=deferred();let calls=0;
 t.after(()=>release.resolve());
 const node=await appFixture(t,async(input,reader)=>{calls++;assert.ok(isUnderstanding(input));const originals=await supplied(input,reader);input.onUsage?.(tokens(31,2,false));started.resolve();await release.promise;return response(originals[0].id,owner,products(originals[0].id,true));});
 const ledger=node.observabilityAssembly.usage,startUsage=ledger.start.bind(ledger);
 ledger.start=(...args)=>{
  const meter=startUsage(...args);if(args[2]!=='coding-conversation-understanding')return meter;
  const finish=meter.finish;meter.finish=async status=>{const receipt=await finish(status);producerSettled.resolve();return receipt;};return meter;
 };
 const fixture=await receive(node),created=await manualJob(node,fixture.ids),running=withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(created.id));
 await started.promise;await node.memoryPipeline.cancel(created.id);release.resolve();const job=await running;
 assert.equal(job.status,'cancelled');await node.workflows.tick();
 assert.equal((await node.store.archive.page({kind:'semantic'})).items.length,0);assert.equal((await node.memories.list()).length,0);assert.equal(calls,1);
 const children=await node.store.db.all("SELECT payload_json::text AS json FROM jobs WHERE (payload_json#>>'{processor}')='mote.coding-conversation-understanding'");
 assert.ok(children.length);assert.ok(children.every(row=>{const child=JSON.parse(String(row.json));return child.parentGrant&&child.outputs.length===0;}));
 // Revoking publication returns before the issued producer unwinds. Observe
 // its real ledger finish, rather than assuming the cancelled parent drained it.
 await producerSettled.promise;assert.equal(calls,1);
 const receipts=await usage(node);assert.equal(receipts.length,1);assert.equal(receipts[0].operation,'coding-conversation-understanding');assert.equal(receipts[0].status,'failed');assert.equal(receipts[0].tokens?.totalTokens,33);assert.equal(receipts[0].tokens?.complete,false);
});

test('tool-only append advances private archive without renewing automatic understanding',{timeout:15000},async t=>{
 let calls=0;const node=await appFixture(t,async(input,reader)=>{calls++;const originals=await supplied(input,reader);if(!isUnderstanding(input)){assert.equal(input.traceContext?.phase,'review');return response(originals[0].id,owner,input.taskContext!.untrustedMemoryDraft);}return response(originals[0].id,owner,products(originals[0].id,false));},true);
 const fixture=await receive(node);assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true),1);
 await new Promise<void>(resolve=>setImmediate(resolve));const row=(await node.store.db.get("SELECT metadata_json->>'job_id' AS job_id FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1", [fixture.material.id]))!;
 assert.ok(row.job_id);const job=await node.memoryPipeline.run(String(row.job_id));assert.equal(job.status,'completed');assert.equal(calls,1);
 const before=(await node.materials.codingBase(fixture.material.id))!;
 await node.sources.upsert('coding',event('late-tool','tool_result',toolSecret+'LATE'));await node.sourcePipelines.tick();
 const after=(await node.materials.codingBase(fixture.material.id))!;assert.equal(after.record.ref,before.record.ref);assert.ok(after.headCount>before.headCount);assert.notEqual(after.archiveCheckpoint,before.archiveCheckpoint);
 assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true),0);await node.lifecycle.tick();assert.equal(calls,1);assert.equal((await node.store.archive.page({kind:'semantic'})).items.length,1);
});

test('long Coding conversations cover every original character through bounded interpretations without tail-only truncation',{timeout:30000},async t=>{
 const covered:{id:string;offset:number;length:number}[]=[];let calls=0,overviewCalls=0;
 const node=await appFixture(t,async(input,reader)=>{
  assert.ok(!input.question.startsWith('Build a running overview'),'no full-session prepass');
  calls++;assert.equal(overviewCalls,0);const originals=await supplied(input,reader),range=input.evidenceRanges![0];if(!isUnderstanding(input)){assert.equal(input.traceContext?.phase,'review');return response(range.id,'',input.taskContext!.untrustedMemoryDraft);}
  assert.ok(input.evidenceRanges!.reduce((sum,item)=>sum+item.length,0)<=12000);
  covered.push(...input.evidenceRanges!);const record=originals.find(item=>item.id===range.id)!,quote=record.ocrText.slice(range.offset,range.offset+Math.min(range.length,180));
  return response(range.id,quote,{summary:'Generated bounded conversation range; later outcome unknown',evidence:[{id:range.id,quote,offset:range.offset}],workRecords:[],events:[],memoryCandidates:[],actionCues:[]});
 });
 const long=owner+'\n'+('Generated bounded passage with Unicode 😀.\n').repeat(400)+'\nGenerated final correction: device checks are still unknown.';
 await node.sources.upsertBatch('coding',[...Array.from({length:4},(_,i)=>event('owner-'+i,'user',long.slice(i*5000,(i+1)*5000))).filter(item=>item.text),event('tool','tool_result',toolSecret)]);await node.sourcePipelines.tick();
 const material=(await node.materials.list({kind:'mote.coding-session'})).items[0],ids=await node.materials.evidenceIds(material.ref),originals=await node.materials.evidence(ids);
 const job=await withFixtureOwnerModelWork(node,async ()=>node.memoryPipeline.run((await manualJob(node,ids)).id));assert.equal(job.status,'completed');assert.equal(job.memoryIds.length,0);assert.ok(job.totalBatches>1);assert.equal(calls,job.totalBatches*2);
 for(const original of originals){
  const ranges=covered.filter(range=>range.id===original.id).sort((a,b)=>a.offset-b.offset);let cursor=0;
  for(const range of ranges){assert.equal(range.offset,cursor);cursor+=range.length;}
  assert.equal(cursor,original.ocrText.length,'the beginning, middle and final correction all receive model coverage');
 }
 assert.equal(covered.reduce((sum,range)=>sum+range.length,0),material.textLength);
 assert.equal((await node.store.archive.page({kind:'semantic'})).items.length,job.totalBatches);
});

test('600k hidden analysis stays excluded while a long final reply remains readable through bounded batches',{timeout:15000},async t=>{
 const tail='Generated final correction: physical-device checks are still pending.',final='Generated long final report: '+('y'.repeat(14000))+'\n'+tail;
 const covered:{id:string;offset:number;length:number}[]=[];let calls=0;
 const secrets=[toolSecret,'PRIVATE_PROCESS','PRIVATE_REASONING','PRIVATE_HOST_SUMMARY','PRIVATE_HOST_ENVELOPE','PRIVATE_UNKNOWN'];
 const node=await appFixture(t,async(input,reader)=>{
  calls++;assert.ok(!input.taskContext?.previousSummary);
  const records=await supplied(input,reader);assert.ok(records.every(r=>secrets.every(secret=>!r.ocrText.includes(secret))));
  assert.ok(input.evidenceRanges!.reduce((n,r)=>n+r.length,0)<=12000);
  if(!isUnderstanding(input))return response(records[0].id,'',input.taskContext!.untrustedMemoryDraft);
  covered.push(...input.evidenceRanges!);
  const range=input.evidenceRanges![0],text=records.find(record=>record.id===range.id)!.ocrText.slice(range.offset,range.offset+range.length);
  const quote=text.includes(tail)?tail:text.slice(0,180),evidence=[{id:range.id,quote,offset:range.offset+text.indexOf(quote)}];
  return response(range.id,quote,{summary:'Generated bounded final report; validation remains unverified',evidence,workRecords:[],
   events:text.includes(tail)?[{statement:'Assistant reports physical-device checks remain pending',actor:'assistant',status:'unknown',basis:'assistant_reported',sourceTime:null,uncertainty:'Assistant report only',evidence}]:[],memoryCandidates:[],actionCues:[]});
 });
 const process=Array.from({length:60},(_,i)=>{const item=event('process-'+i,'assistant','PRIVATE_PROCESS '+('x'.repeat(9980)));return {...item,document:{...item.document,coding:{...item.document!.coding!,channel:'analysis'}}};});
 const host=event('host','user','PRIVATE_HOST_SUMMARY');host.document!.coding!.attribution='host';
 const embedded=event('embedded','user','<environment_context>PRIVATE_HOST_ENVELOPE</environment_context>\nGenerated owner: Keep the travel date undecided.');
 const unknown=event('unknown','assistant','PRIVATE_UNKNOWN');delete unknown.document!.coding!.channel;
 const reasoning=event('reasoning','assistant','PRIVATE_REASONING');reasoning.document!.coding!.channel='analysis';
 await node.sources.upsertBatch('coding',[event('owner','user',owner),...process,host,embedded,unknown,reasoning,event('tool','tool_result',toolSecret),event('assistant','assistant',report),event('long-final','assistant',final)]);await node.sourcePipelines.tick();
 const material=(await node.materials.list({kind:'mote.coding-session'})).items[0];assert.ok(material.textLength>final.length&&material.textLength<16000);
 for(const secret of secrets){
  assert.equal((await node.materials.list({query:secret})).items.length,0);
 }
 const job=await withFixtureOwnerModelWork(node,async ()=>node.memoryPipeline.run((await manualJob(node,await node.materials.evidenceIds(material.ref))).id));
 assert.equal(job.status,'completed');assert.ok(job.totalBatches>1);assert.equal(calls,job.totalBatches*2);
 for(const record of await node.materials.evidence(await node.materials.evidenceIds(material.ref))){
  let offset=0;for(const range of covered.filter(range=>range.id===record.id).sort((a,b)=>a.offset-b.offset)){assert.equal(range.offset,offset);offset+=range.length;}
  assert.equal(offset,record.ocrText.length,'long final replies retain every character, including the tail');
 }
 const adapter=new AssistantUnderstandingReader(node.store,node.materials,node.featureServices.evidenceReader),view=await adapter.read({ref:material.ref,scope:{kind:'all'}});
 assert.equal(view.coverage.semantic.status,'ready');assert.ok(view.products.some(product=>product.events.some(event=>event.evidence.some(evidence=>evidence.quote===tail))));
 assert.ok(secrets.every(secret=>!JSON.stringify(view).includes(secret)));
 assert.equal(await node.store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='coding_conversation_contexts'"),undefined);
});

for(const scenario of ['preparation wait','old authorization wait','missing output'] as const)
test(`a queued Coding child keeps authority and a retained product resumes its Memory parent before unrelated work (${scenario})`,{timeout:15000},async t=>{
 const entered=deferred(),release=deferred();t.after(()=>release.resolve());let understanding=0,review=0;
 const node=await appFixture(t,async(input,reader)=>{
  const [original]=await supplied(input,reader);
  if(isUnderstanding(input)){understanding++;return response(original.id,owner,products(original.id,true));}
  assert.equal(input.traceContext?.phase,'review');review++;return response(original.id,owner,input.taskContext!.untrustedMemoryDraft);
 });
 node.executor.configurePool('memory.batch',{concurrency:{background:()=>1,interactive:()=>1},lane:()=>'background'});
 const f=await receive(node);
 node.workflows.registry.register({id:'generated.pool-holder',version:'1',lane:'semantic',async process(){entered.resolve();await release.promise;return [{kind:'semantic',text:'Generated holder',metadata:{complete:true}}];}});
 const holder=await node.workflows.enqueue([{name:'holder',processor:'generated.pool-holder',materialInputs:[{ref:f.material.ref,offset:0,length:100}]}]);
 const holding=node.executor.drain([holder.holder]);await entered.promise;
 const created=await manualJob(node,f.ids),running=withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(created.id));
 for(let n=0;n<100&&!await node.store.db.get("SELECT 1 FROM jobs WHERE (payload_json#>>'{processor}')='mote.coding-conversation-understanding'");n++)await new Promise(r=>setTimeout(r,10));
 await t.waitFor(async()=>assert.equal((await node.memoryPipeline.get(created.id)).status,'queued'));assert.equal(understanding,0);
 const batch=(await node.memoryPipeline.get(created.id)).batches[0],db=node.store.db;
 await db.run("UPDATE jobs SET available_at=$1 WHERE id=$2 AND state='waiting'", [Date.now()+60000,batch.id]);
 // Hold the single memory.batch slot while the child completes so the parent
 // stays waiting until the test stages the post-completion race below.
 const slotEntered=deferred(),slotRelease=deferred();t.after(()=>slotRelease.resolve());
 const unregisterSlotHolder=node.executor.register({kind:'generated.memory-slot-holder',pool:'memory.batch',concurrency:()=>1,validate:()=>true,
  execute:async()=>{slotEntered.resolve();await slotRelease.promise;},commit:()=>{}});
 const slotHolderId=await node.executor.enqueue('generated-memory-slot-holder','generated.memory-slot-holder',{});
 const slotHolding=node.executor.drain([slotHolderId]);await slotEntered.promise;
 const child=(await node.store.db.get("SELECT id FROM jobs WHERE (payload_json#>>'{processor}')='mote.coding-conversation-understanding'"))!;
 assert.equal((await node.executor.get(String(child.id)))!.state,'waiting');release.resolve();await holding;await node.workflows.tick();
 for(let n=0;n<100&&(await node.executor.get(String(child.id)))!.state==='running';n++)await new Promise(r=>setTimeout(r,10));
 assert.equal((await node.executor.get(String(child.id)))!.state,'succeeded','waiting parent must not cause input_changed');
 assert.equal((await node.executor.get(batch.id))!.availableAt,0,'completing Coding preparation wakes its waiting Memory parent immediately');
 const artifact=(await db.get("SELECT payload_json#>>'{outputs,0}' id FROM jobs WHERE id=$1", [child.id]))!.id;
 assert.equal(typeof artifact,'string');assert.ok(await node.store.archive.revision(String(artifact)));
 if(scenario==='missing output')await db.run("UPDATE jobs SET payload_json=jsonb_set(payload_json,'{outputs}',(payload_json->'outputs')||jsonb_build_array($1::text)) WHERE id=$2", ['generated-missing-artifact',child.id]);
 const claimed=deferred(),unblock=deferred();let collected:unknown;
 const unregister=node.executor.register({kind:'generated.normal-memory-work',pool:'memory.batch',concurrency:()=>1,validate:()=>true,
  execute:async()=>{collected=(await db.get("SELECT json#>>'{artifactRefs,0,id}' id FROM memory_batches WHERE id=$1", [batch.id]))?.id;claimed.resolve();await unblock.promise;},commit:()=>{}});
 await db.run("UPDATE jobs SET available_at=0,error=$1 WHERE id=$2 AND state='waiting'", [scenario==='old authorization wait'?'background_model_authorization_required':'semantic_processing_pending',batch.id]);
 await node.executor.enqueue('generated-normal-operation','generated.normal-memory-work',{});
 try{
  slotRelease.resolve();await slotHolding;await unregisterSlotHolder();
  void node.executor.tick();await claimed.promise;
  if(scenario==='missing output'){assert.equal(collected,null);await node.memoryPipeline.cancel(created.id);}
  else assert.equal(collected,artifact,'the next eligible Memory turn should attach its already published Coding artifact');
 }
 finally{slotRelease.resolve();await slotHolding.catch(()=>{});await unregisterSlotHolder();unblock.resolve();await unregister();}
 assert.equal((await running).status,scenario==='missing output'?'cancelled':'completed');assert.equal(understanding,1);
 assert.equal(review,scenario==='missing output'?0:1);assert.equal((await node.memories.list()).length,review);
 assert.equal((await usage(node)).filter(row=>row.operation==='coding-conversation-understanding').length,1);
});

// Observe the Host's decisions separately from the warning projection under
// test. The spy forwards each call and detailed trace logging stays disabled.
async function observeHostValidation(t:TestContext,node:Node){
 await node.diagnostics.configure({enabled:true,level:'warn',debug:false,traceEnabled:false});
 assert.ok(node.diagnostics.accepts('warn'));
 const trace=t.mock.method(node.diagnostics,'agentTrace');
 return (expected:('memory'|'parser'|'accepted')[],runId?:string)=>{
  const events=trace.mock.calls.map(call=>call.arguments[0]).filter(e=>!runId||e.runId===runId);
  const decisions=events.filter(e=>e.type==='validation.failed'||e.type==='validation.completed');
  assert.equal(decisions.length,expected.length);
  const id=decisions[0].runId;
  assert.ok(id);
  assert.equal(events.filter(e=>e.runId===id&&e.type==='validation.host_rejected').length,expected.filter(v=>v==='memory').length);
  for(const [i,outcome] of expected.entries()){
   const decision=decisions[i];
   assert.equal(decision.runId,id);
   assert.equal(decision.step,i+1);
   if(outcome==='accepted')assert.partialDeepStrictEqual(decision,{type:'validation.completed',status:'accepted'});
   else assert.partialDeepStrictEqual(decision,{type:'validation.failed',status:'rejected',payload:{
    reason:'host_validation',origin:outcome,repairAttempt:i,repairLimit:3,terminal:i===3,...(outcome==='parser'?{problem:'invalid_anchor'}:{}),
   }});
  }
  return id;
 };
}

for(const parserLast of [false,true])test('repair review 12 / Coding preparation receipt follows terminal '+(parserLast?'parser':'domain')+' rejection',async t=>{
 const f=await autonomyFixture(t),{node}=f;
 await node.sources.register({id:'coding',kind:'coding-agent',name:'Generated coding',deviceId:'fixture',platform:'macos'});
 await node.sourcePipelines.configure('coding',{settleSeconds:0});
 const source=await receive(node),id=source.ids[0],value=products(id,true);
 const checkHost=await observeHostValidation(t,node);
 f.respond(turn=>{
  assert.match(turn.request,/FINAL UNIFIED RESPONSE CONTRACT/);
  const span=parserLast&&f.calls.length>1?{anchor:'PRIVATE_FIXTURE'}:{id,quote:'PRIVATE_FIXTURE absent'};
  return {json:{...value,memoryCandidates:[{...value.memoryCandidates[0],evidence:[span]}]}};
 });
 const job=await withFixtureOwnerModelWork(node,async()=>node.memoryPipeline.run((await manualJob(node,source.ids)).id));
 f.check();
 assert.deepEqual([job.status,f.calls.length],['failed',4]);
 const child=await node.store.db.get<{id:string}>("SELECT id FROM jobs WHERE (payload_json#>>'{parentGrant,stepId}')=$1",[job.batches[0].id]);
 assert.ok(child);
 const receipt=await node.executor.failure(child.id);
 assert.ok(receipt?.runId);
 checkHost(parserLast?['memory','parser','parser','parser']:['memory','memory','memory','memory'],receipt.runId);
 assert.deepEqual(await node.memories.list(),[]);
 assert.deepEqual(await f.checkpoints(),[]);
 const events=node.diagnostics.events().items.filter(e=>e.event==='agent.output_validation_failed'&&e.runId===receipt.runId);
 assert.deepEqual(events.map(e=>[e.repairAttempt,e.repairLimit,e.terminal,e.origin,e.validationCode]),
  [0,1,2,3].map(i=>[i,3,i===3,parserLast&&i?'parser':'memory',parserLast&&i?'host_validation':'quote_not_found']));
 assert.doesNotMatch(JSON.stringify({events,receipt}),/PRIVATE_FIXTURE|concise written decisions|automatic tests passed/i);
 assert.equal(events[0].fieldPath,'memoryCandidates[0].evidence[0].quote');
 if(parserLast){
  assert.equal(events[3].problem,'invalid_anchor');
  assert.doesNotMatch(JSON.stringify(receipt),/quote_not_found|memoryCandidates/);
  assert.ok(receipt.causeCode==='invalid_anchor'||receipt.causeCode==='host_validation'&&receipt.errorDetail?.includes('problem=invalid_anchor'));
 }else{
  assert.equal(receipt.causeCode,'quote_not_found');
  assert.match(receipt.errorDetail??'',/memoryCandidates\[0\]\.evidence\[0\]\.quote/);
 }
});

// Exercise the processor installed by the app, including its actual query
// wrapper. A validator-only call cannot prove that a diagnostic was emitted.
for(const mode of ['exact','repaired','exhausted'])test('repair review 12 / segment quote diagnostics / '+mode,async t=>{
 const f=await autonomyFixture(t),{node}=f,quote='PRIVATE_FIXTURE amber lens.',text=quote+' '+quote;
 const {id}=await node.sources.upsert(f.sourceId,{externalId:'segment',revision:'1',observedAt:recordedAt,kind:'message',layer:'original',text});
 await node.store.archive.aggregate();
 const item=(await node.store.archive.page()).items.find(s=>s.kind==='segment'&&s.members.includes(id));
 assert.ok(item);
 const segment=await node.store.archive.get(item.id),processor=node.workflows.registry.get('mote.segment-understanding');
 assert.ok(segment&&processor);
 assert.equal(segment.kind,'segment');
 assert.ok(segment.representatives.includes(id));
 const checkHost=await observeHostValidation(t,node);
 const selected=node.modelSettings.select('memory');
 const configuration=modelConfiguration(selected.id,selected.settings,node.modelSettings.view().revision);
 f.respond(()=>{
  const exact=mode==='exact'||mode==='repaired'&&f.calls.length>1;
  const candidate={...observation(id,quote),evidence:[{id,quote,offset:exact?0:undefined}]};
  return {json:{summary:'Repeated trial report',evidence:[{id,quote:text}],events:[],actionCues:[],memoryCandidates:[candidate]}};
 });
 const processing=processor.process({observations:[],materials:[],artifacts:[{id:segment.id,outputs:[segment]}],
  config:{artifactId:segment.id,modelFingerprint:configuration.fingerprint},signal:new AbortController().signal});
 let runId:string;
 if(mode==='exhausted'){
  await assert.rejects(processing,{reason:'host_validation'});
  runId=checkHost(['memory','memory','memory','memory']);
 }else{
  const [output]=await processing;
  assert.partialDeepStrictEqual(output.metadata.memoryCandidates,[{evidence:[{id,quote,offset:0}]}]);
  runId=checkHost(mode==='exact'?['accepted']:['memory','accepted']);
  assert.equal(output.metadata.runId,runId);
 }
 f.check();
 const count=mode==='exact'?0:mode==='repaired'?1:4;
 assert.equal(f.calls.length,mode==='exhausted'?4:count+1);
 if(count)assert.ok(f.calls[1].wire.includes('memoryCandidates[0].evidence[0].quote (offsets: 0, '+(quote.length+1)+')'),
  'the first correction must address the two authorized occurrences of the candidate quote');
 assert.deepEqual(await node.memories.list(),[]);
 const events=node.diagnostics.events().items.filter(e=>e.event==='agent.memory_validation_failed'||e.event==='agent.output_validation_failed');
 assert.doesNotMatch(JSON.stringify(events),/PRIVATE_FIXTURE|amber lens|Repeated trial|feedback/);
 assert.equal(events.length,count);
 for(const [i,event] of events.entries()){
  assert.ok(event.runId);
  assert.equal(event.runId,runId);
  assert.equal(event.runId,events[0].runId);
  assert.partialDeepStrictEqual(event,{origin:'memory',validationCode:'quote_ambiguous',fieldPath:'memoryCandidates[0].evidence[0].quote',
   repairAttempt:i,repairLimit:3,terminal:i===3});
 }
});

for(const [mode,explicitIds] of [
 ['clean sparse',false],['restore',false],['drop permission',false],['drop both',false],
 ['restore',true],['drop permission',true],
] as const){
 test('repair boundary 3 / unified Coding anchor retry / '+mode+(explicitIds?' / explicit evidenceIds':''),async t=>{
  const f=await autonomyFixture(t),{node}=f;
  await node.sources.register({id:'coding',kind:'coding-agent',name:'Generated coding',deviceId:'fixture',platform:'macos'});
  await node.sourcePipelines.configure('coding',{settleSeconds:0});
  const source=await receive(node),[id]=source.ids,checkHost=await observeHostValidation(t,node);
  const before=await permissions(f),base=products(id,false);
  assert.deepEqual(source.ids,[id]);
  const ranges=[owner,report].map(text=>({id,offset:source.page.text.indexOf(text),length:text.length}));
  const selected=await withFixtureOwnerModelWork(node,()=>node.memoryPipeline.create({
   evidenceIds:[id],evidenceRanges:ranges,recipes:[SINGLE_PASS_PERSONAL_RECIPE],contextTime,timeZone:'UTC',
  }));
  assert.deepEqual(selected.batches.map(b=>b.evidenceRanges),[ranges]);
  const members=selected.batches[0].coverage;
  assert.ok(members&&members.length===2);
  const [one,two]=members;
  const question={purpose:'permission',prompt:'May I share the workspace preference?',choices:[],
   reason:'Sharing requires your permission.',evidence:[{id,quote:owner}]};
  const coverage=[{key:'T01',state:'needs_owner_input',question}];
  const quote='Automatic tests passed',offset=ranges[1].offset+report.indexOf(quote);
  assert.ok(offset>ranges[1].offset);
  const candidate={domain:'personal',title:'Test report',statement:'The assistant reports passing automatic tests. ['+id+']',
   uncertainty:'Device checks remain unknown.',admission:{layer:'observation',attribution:'observed',reason:'Assistant report',scope:'This workspace'},
   ...(explicitIds?{evidenceIds:[id]}:{}),evidence:[{id,quote,offset}]};
  let unified=0;
  f.respond(turn=>{
   // Incomplete coverage can trigger a separate extraction. It cannot repair
   // an already accepted, incorrect Coding artifact.
   if(!turn.request.includes('FINAL UNIFIED RESPONSE CONTRACT')){
    assert.ok(unified>0);
    return {json:{memories:mode==='clean sparse'||mode==='drop both'?[]:[candidate],...(mode==='restore'?{coverage}:{})}};
   }
   assert.deepEqual(turn.members.map(({id,offset,length})=>({id,offset,length})),ranges);
   const line=turn.seeds.flatMap(s=>s.anchoredText?.split('\n')??[]).find(line=>line.endsWith(report));
   const match=line?.match(/^\[(S\d+)\] (.+)$/u);
   assert.ok(match);
   assert.equal(match[2],report);
   const first=++unified===1;
   if(mode==='clean sparse'||!first&&mode==='drop both')return {json:base};
   const proof={anchor:match[1],quote,offset:first?ranges[1].offset:offset};
   return {json:{...base,memoryCandidates:[{...candidate,evidence:[proof]}],...(first||mode==='restore'?{coverage}:{})}};
  });
  const job=await f.run(selected.id),artifacts=(await node.store.archive.page()).items.filter(item=>item.kind==='semantic');
  const failures=node.diagnostics.events().items.filter(e=>e.event==='agent.output_validation_failed'&&e.validationPhase==='conversation');
  if(mode!=='clean sparse')assert.partialDeepStrictEqual(failures[0],{
   origin:'parser',problem:'invalid_anchor',repairAttempt:0,repairLimit:3,terminal:false,
  });
  await assertNoOwnerEffects(f,before);
  if(mode.startsWith('drop')){
   assert.equal(artifacts.length,0,'sparse completion must not erase a protected question during Coding repair');
   assert.deepEqual([job.status,unified],['failed',4]);
   assert.deepEqual(await node.memories.list(),[]);
   assert.deepEqual(await f.checkpoints(),[]);
   assert.deepEqual(await f.questions(job.id),[]);
   return;
  }
  assert.equal(artifacts.length,1);
  const artifact=await node.store.archive.get(artifacts[0].id);
  assert.ok(artifact&&typeof artifact.metadata.runId==='string');
  const {metadata}=artifact;
  assert.equal(metadata.productsVersion,3);
  if(mode==='clean sparse'){
   checkHost(['accepted'],artifact.metadata.runId);
   assert.deepEqual([job.status,unified],['completed',1]);
   assert.deepEqual(metadata.memoryCoverage,[one,two].map(m=>({key:m.anchorKey,state:'no_candidates',candidateIndexes:[]})));
   assert.deepEqual(await f.questions(job.id),[]);
  }else{
   checkHost(['parser','accepted'],artifact.metadata.runId);
   assert.deepEqual([job.status,unified],['waiting_for_input',2]);
   assert.deepEqual(metadata.memoryCoverage,[
    {key:one.anchorKey,state:'needs_owner_input',question,candidateIndexes:[]},
    {key:two.anchorKey,state:'checked',candidateIndexes:[0]},
   ]);
   assert.partialDeepStrictEqual(metadata.memoryCandidates,[{evidence:candidate.evidence}]);
   if(explicitIds)assert.partialDeepStrictEqual(metadata.memoryCandidates,[{evidenceIds:[id]}]);
   assert.deepEqual((await f.questions(job.id)).map(q=>[q.state,q.prompt]),[['open',question.prompt]]);
   assert.deepEqual(job.batches[0].coverage?.map(c=>[c.offset,c.state]),[[ranges[0].offset,'needs_owner_input'],[ranges[1].offset,'checked']]);
  }
 });
}
