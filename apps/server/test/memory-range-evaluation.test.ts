import {asyncFind} from '../src/async-collections.js';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {AgentProviderError,AgentResponseError,type QueryInput} from '@mote/agent';
import {CODING_DIALOGUE_SCHEMA_VERSION,ProviderFailure,type ContentHash,type QueryResult} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore,MemoryOutputValidationError,queryWithMemoryValidationFeedback} from '../src/memory.js';
import {MemoryPipeline,type MemoryPipelineQuery} from '../src/memory-pipeline.js';
import {reviewMemory} from '../src/memory-review.js';
import {readMemoryWorkCoverage,type MemoryWorkMember} from '../src/memory-work-contract.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {fixtureMemoryPlan} from './fixtures/memory-planning.js';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {taskTools,buildContextEnvelope} from '../../../packages/agent/dist/task-context.js';
import {fixtureTopicResult} from './fixtures/model-authorization.js';
import {httpMemoryRequestCapacity,memoryRequestUsage} from '../src/memory-request-budget.js';

const contract='range-evaluation@1';
const at='2026-10-13T00:00:00Z';
const facts=(count:number)=>Array.from({length:count},(_,index)=>`Generated owner choice ${index}: option ${index}.`);
type Work={workContract?:string;maxCandidates?:number;members:MemoryWorkMember[]};
const work=(input:QueryInput)=>input.taskContext!.memoryWork as Work;
type Pick={member:MemoryWorkMember;quote:string;offset?:number;index?:number};
function result(input:QueryInput,picks:Pick[]=[],runId=randomUUID()):QueryResult{
 const memories=picks.map(({member,quote,offset,index},position)=>({domain:'personal',title:'Generated selected choice '+(index??position),statement:`Selected generated choice ${index??position}: ${quote} [${member.id}]`,uncertainty:'This generated source only',admission:{layer:'memory',reason:'A model-selected generated choice',scope:'This generated record',attribution:'user'},evidenceIds:[member.id],evidence:[{id:member.id,quote,...(offset===undefined?{}:{offset})}]}));
 const coverage=work(input).members.map(member=>{const candidateIndexes=picks.flatMap((pick,index)=>pick.member.key===member.key?[index]:[]);return {key:member.key,state:candidateIndexes.length?'checked':'no_candidates',candidateIndexes};});
 return {runId,answer:JSON.stringify({memories,coverage,...(work(input).workContract===contract?{}:{capacity:{saturated:false}})}),citations:[...new Set(picks.map(pick=>pick.member.id))].map(id=>({id,capturedAt:at,appName:'Generated',excerpt:''})),trace:[]};
}
async function fixture(t:TestContext,texts:string[],batchCharacters=12000,reviewEnabled=true,modelCapacity?:NonNullable<ConstructorParameters<typeof MemoryPipeline>[0]['models']['capacity']>){
 const directory=mkdtempSync(join(tmpdir(),'mote-range-evaluation-'));
 let store:Store,sources:SourceStore,memories:MemoryStore,pipeline:MemoryPipeline;
 const extracts:MemoryPipelineQuery[]=[],reviews:MemoryPipelineQuery[]=[];
 let generate:(input:MemoryPipelineQuery)=>Promise<QueryResult>=async input=>result(input),review:(input:MemoryPipelineQuery,draft:QueryResult)=>Promise<QueryResult>=async(_input,draft)=>({...draft,runId:randomUUID()});
 async function open(){store=await openTestStore(directory);sources=new SourceStore(store);const source=memorySource(sources);memories=source.memories;pipeline=new MemoryPipeline({store,memories,admission:source.admission,batchCharacters,models:{configured:()=>true,model:()=> 'generated-range-model',capacity:modelCapacity},phases:{query:async input=>{extracts.push(input);return generate(input);},...(reviewEnabled?{review:(input:MemoryPipelineQuery,draft:QueryResult,strategy:NonNullable<Parameters<typeof reviewMemory>[3]>['strategy'],draftOrigin:NonNullable<Parameters<typeof reviewMemory>[3]>['draftOrigin'])=>reviewMemory(input,draft,async request=>{reviews.push(request as MemoryPipelineQuery);return review(request as MemoryPipelineQuery,draft);},{strategy,draftOrigin})}:{})}});}
 await open();await sources!.register({id:'generated-ranges',name:'Generated ranges',kind:'custom',deviceId:'generated',platform:'import'});
 const ids:string[]=[];for(const [index,text] of texts.entries())ids.push((await publishMemorySource(sources!,'generated-ranges',{externalId:String(index),revision:'1',text,observedAt:at,kind:'file',layer:'original'})).id);
 async function close(){await pipeline.close();await store.close();}
 t.after(async()=>{await close();rmSync(directory,{recursive:true,force:true});});
 return {get store(){return store;},get sources(){return sources;},get memories(){return memories;},get pipeline(){return pipeline;},ids,extracts,reviews,setGenerate(fn:typeof generate){generate=fn;},setReview(fn:typeof review){review=fn;},async create(extra:Partial<Parameters<MemoryPipeline['create']>[0]>={}){return await pipeline.create({evidenceIds:ids,workPackage:{id:'generated-range-package',goal:'Assess every authorized generated range and select useful memories',instruction:'Assessment completeness is separate from the number of selected results'},...extra});},async restart(){await close();reviewEnabled=true;await open();}};
}

test('coverage validation locates an unsupported candidate and an unknown target in extraction and review',async t=>{
 const f=await fixture(t,facts(2));
 const rejections:{code:string;feedback:string;omitted:string[]}[]=[];
 f.setGenerate(async input=>{
  const [supporting,unrelated]=work(input).members;
  const quote=(await f.memories.readEvidence([supporting.id]))[0].ocrText;
  const valid=result(input,[{member:supporting,quote}]);
  const incorrect=JSON.parse(valid.answer);
  assert.equal(incorrect.coverage[1].key,unrelated.key);
  incorrect.coverage[1].state='checked';
  incorrect.coverage[1].candidateIndexes=[0];

  const failure=await input.validateOutput!({...valid,answer:JSON.stringify(incorrect)});
  assert.ok(failure);
  rejections.push({code:failure.code,feedback:failure.feedback,omitted:[quote,unrelated.key]});
  assert.equal((await f.memories.list()).length,0);
  return valid;
 });
 f.setReview(async(input,draft)=>{
  const valid={...draft,runId:randomUUID()};
  const incorrect=JSON.parse(valid.answer);
  const unknownKey='f'.repeat(64);
  incorrect.coverage[1].key=unknownKey;

  const failure=await input.validateOutput!({...valid,answer:JSON.stringify(incorrect)});
  assert.ok(failure);
  rejections.push({code:failure.code,feedback:failure.feedback,omitted:[unknownKey]});
  assert.equal((await f.memories.list()).length,0);
  return valid;
 });
 const done=await f.pipeline.run((await f.create()).id);
 assert.equal(done.status,'completed');
 assert.deepEqual(rejections.map(rejection=>rejection.code),['coverage','coverage']);
 assert.match(rejections[0].feedback,/Host field: coverage\[1\]\.candidateIndexes\[0\]/);
 assert.match(rejections[0].feedback,/unsupported_candidate_for_target/);
 assert.match(rejections[0].feedback,/Candidate index: 0/);
 assert.match(rejections[1].feedback,/Host field: coverage\[1\]\.key/);
 assert.match(rejections[1].feedback,/unknown_target_key/);
 for(const {feedback,omitted} of rejections)for(const value of omitted)assert.ok(!feedback.includes(value));
 assert.equal(done.batches[0].reviewReceipt?.decision,'independent');
 assert.equal(done.memoryIds.length,1);
 assert.deepEqual(done.batches[0].validationFailures?.map(({phase,code,details})=>({phase,code,details})),[
  {phase:'extract',code:'coverage',details:{workContract:contract,fieldPath:'coverage[1].candidateIndexes[0]',problem:'unsupported_candidate_for_target',candidateIndex:0}},
  {phase:'review',code:'coverage',details:{workContract:contract,fieldPath:'coverage[1].key',problem:'unknown_target_key'}}
 ]);
});

test('repairing an overlong candidate evidence list also repairs its linked coverage rows',async t=>{
 const f=await fixture(t,facts(66));
 const read=async (member:MemoryWorkMember)=>(await f.memories.readEvidence([member.id]))[0].ocrText;
 let limitIssue:MemoryOutputValidationError|undefined;
 f.setGenerate(async input=>{
  const members=work(input).members;
  assert.equal(members.length,66);
  return result(input,[{member:members[0],quote:await read(members[0])},{member:members[65],quote:await read(members[65])}]);
 });
 f.setReview(async(input,draft)=>{
  const members=work(input).members,prepared=JSON.parse(draft.answer);
  const excessive=structuredClone(prepared),support=members.slice(0,65);
  excessive.memories[0].evidenceIds=support.map(member=>member.id);
  excessive.memories[0].evidence=await Promise.all(support.map(async member=>({id:member.id,quote:await read(member)})));
  support.forEach((_,index)=>{excessive.coverage[index].state='checked';excessive.coverage[index].candidateIndexes=[0];});
  const overLimit=await input.validateOutput!({...draft,runId:randomUUID(),answer:JSON.stringify(excessive)});
  assert.ok(overLimit instanceof MemoryOutputValidationError);
  assert.equal(overLimit.code,'schema');
  assert.equal(overLimit.details.fieldPath,'memories[0].evidenceIds');
  assert.equal(overLimit.details.maxItems,64);
  limitIssue=overLimit;

  excessive.memories[0]=prepared.memories[0];
  const staleLinks=await input.validateOutput!({...draft,runId:randomUUID(),answer:JSON.stringify(excessive)});
  assert.ok(staleLinks instanceof MemoryOutputValidationError);
  assert.equal(staleLinks.details.problem,'unsupported_candidate_for_target');
  assert.equal(staleLinks.memoryRepair,undefined,'sixty-four incorrect rows need a correction that can update them together');
  assert.equal(staleLinks.details.coverageLinks?.length,32);
  assert.match(staleLinks.feedback,/coverage\[32\] remove candidate 0/);
  assert.equal((await f.memories.list()).length,0);

  const repaired={...draft,runId:randomUUID()};
  assert.equal(await input.validateOutput!(repaired),undefined);
  return repaired;
 });
 const done=await f.pipeline.run((await f.create()).id);
 assert.ok(limitIssue);
 assert.equal(limitIssue.memoryRepair,undefined,'a candidate-only replacement leaves invalid coverage links');
 assert.match(limitIssue.feedback,/every coverage row that references this candidate/);
 assert.match(limitIssue.feedback,/Use at most 64 entries/);
 assert.equal(done.status,'completed');
 assert.equal(done.batches[0].evaluation?.assessedTargets,66);
 assert.equal(done.batches[0].reviewReceipt?.decision,'independent');
 assert.equal(done.memoryIds.length,2);
 assert.equal(f.reviews.length,1);
});

test('one repair identifies all four incorrect coverage links and the remaining single row stays scoped',async t=>{
 const f=await fixture(t,facts(5));
 f.setGenerate(async input=>{
  const [first,shared,unrelated]=work(input).members;
  const read=async (member:MemoryWorkMember)=>(await f.memories.readEvidence([member.id]))[0].ocrText;
  const valid=result(input,[{member:first,quote:await read(first)},{member:shared,quote:await read(shared)}]);
  const body=JSON.parse(valid.answer);
  body.memories[0].statement+=' '+await read(shared)+' ['+shared.id+']';
  body.memories[0].evidenceIds.push(shared.id);
  body.memories[0].evidence.push({id:shared.id,quote:await read(shared)});
  assert.equal(body.coverage[2].key,unrelated.key);
  const originals=body.coverage.slice(2);
  for(const [i,row] of originals.entries())body.coverage[i+2]={...row,state:'checked',candidateIndexes:[i===2?1:0]};
  const wrongLink=await input.validateOutput!({...valid,answer:JSON.stringify(body)});
  assert.ok(wrongLink instanceof MemoryOutputValidationError);
  assert.equal(wrongLink.memoryRepair,undefined,'a single-row patch cannot repair four different rows');
  assert.deepEqual(wrongLink.details.coverageLinks,[
   {rowIndex:2,action:'remove',candidateIndex:0},{rowIndex:3,action:'remove',candidateIndex:0},
   {rowIndex:4,action:'remove',candidateIndex:1},{rowIndex:1,action:'add',candidateIndex:0},
  ]);
  for(const [row,action,index] of [[2,'remove',0],[3,'remove',0],[4,'remove',1],[1,'add',0]]){
   assert.ok(wrongLink.feedback.includes('coverage['+row+'] '+action+' candidate '+index));
  }
  assert.ok((await Promise.all(work(input).members.map(async member=>!wrongLink.feedback.includes(member.key)&&!wrongLink.feedback.includes(await read(member))))).every(Boolean));
  assert.equal((await f.memories.list()).length,0);
  body.coverage.splice(2,originals.length,...originals);

  const missingLink=await input.validateOutput!({...valid,answer:JSON.stringify(body)});
  assert.ok(missingLink instanceof MemoryOutputValidationError);
  assert.deepEqual(missingLink.details,{workContract:contract,fieldPath:'coverage[1].candidateIndexes',
   problem:'missing_candidate_for_supporting_target',candidateIndex:0});
  assert.equal(missingLink.memoryRepair?.section,'coverage');
  assert.equal(missingLink.memoryRepair?.index,1);
  assert.match(missingLink.repairInstruction,/Candidate index: 0/);
  assert.ok(!missingLink.repairInstruction.includes(await read(shared))&&!missingLink.repairInstruction.includes(shared.key));
  await input.validateOutput!({...valid,answer:JSON.stringify(body)});
  assert.equal((await f.memories.list()).length,0);

  body.coverage[1].candidateIndexes=[0,1];
  return {...valid,answer:JSON.stringify(body)};
 });
 const done=await f.pipeline.run((await f.create()).id);
 assert.equal(done.status,'completed');
 assert.equal(done.memoryIds.length,2);
 assert.equal(done.batches[0].reviewReceipt?.decision,'independent');
 assert.deepEqual(done.batches[0].validationFailures?.map(failure=>failure.details?.fieldPath),[
  'coverage[2].candidateIndexes[0]','coverage[1].candidateIndexes',
 ]);
});

test('ownership repair stays scoped to a single affected row and bounds diagnostics for many rows',()=>{
 const targets:MemoryWorkMember[]=facts(40).map((_,index)=>{const key=index.toString(16).padStart(64,'0');return {key,anchorKey:key as ContentHash,id:randomUUID(),offset:0,length:5,fingerprint:'a'.repeat(64),state:'pending',memoryIds:[]};});
 const proof={evidenceIds:[targets[0].id],evidence:[{id:targets[0].id,quote:'proof'}]};
 const validate=(badRows:number[])=>{
  const coverage=targets.map((m,i)=>({key:m.key,state:i===0||badRows.includes(i)?'checked':'no_candidates',candidateIndexes:i===0||badRows.includes(i)?[0,1]:[]}));
  return readMemoryWorkCoverage({answer:JSON.stringify({memories:[proof,proof],coverage}),citations:[],runId:'generated-coverage',trace:[]},targets,()=> 'proof');
 };
 assert.throws(()=>validate([1]),error=>{
  assert.ok(error instanceof MemoryOutputValidationError);
  assert.equal(error.memoryRepair?.index,1);assert.match(error.memoryRepair.feedback,/coverage\[1\] remove candidate 1/);
  return true;
 });
 assert.throws(()=>validate(targets.map((_,i)=>i)),error=>{
  assert.ok(error instanceof MemoryOutputValidationError);
  assert.equal(error.memoryRepair,undefined);
  assert.equal(error.details.coverageLinks?.length,32);assert.equal(error.details.omittedCoverageLinks,46);
  assert.match(error.feedback,/46 additional incorrect links/);
  return true;
 });
 assert.equal(validate([]).incomplete,false);
});

test('oversized candidate evidence receives the actual schema limit while retaining complete range accounting',async t=>{
 const texts=facts(65),f=await fixture(t,texts);
 f.setGenerate(async input=>{
  const members=work(input).members;
  assert.equal(members.length,65);
  const valid=result(input,[{member:members[0],quote:texts[0]}]);
  const body=JSON.parse(valid.answer);
  body.memories[0].evidenceIds=members.map(member=>member.id);
  const feedback=await input.validateOutput!({...valid,answer:JSON.stringify(body)});
  assert.ok(feedback instanceof MemoryOutputValidationError);
  assert.equal(feedback.code,'schema');
  assert.deepEqual(feedback.details,{workContract:contract,fieldPath:'memories[0].evidenceIds',problem:'too_big',candidateIndex:0,maxItems:64});
  assert.match(feedback.repairInstruction,/Use at most 64 entries in this field\./);
  assert.ok(!feedback.repairInstruction.includes(texts[0])&&members.every(member=>!feedback.repairInstruction.includes(member.id)));
  assert.equal((await f.memories.list()).length,0);
  return valid;
 });
 const complete=await f.pipeline.run((await f.create()).id);
 assert.equal(complete.status,'completed');
 assert.equal(complete.batches[0].evaluation?.assessedTargets,65);
 assert.equal(complete.batches[0].reviewReceipt?.decision,'independent');
 assert.equal(complete.batches[0].validationFailures?.[0].details?.maxItems,64);
 assert.equal(complete.memoryIds.length,1);
});

for(const count of [8,32,80])test(`${count} selected exact-quoted candidates complete one fully assessed range without count-driven subdivision`,async t=>{
 const lines=facts(count),f=await fixture(t,[lines.join('\n')]);
 f.setGenerate(async input=>{assert.equal(work(input).workContract,contract);assert.equal(work(input).maxCandidates,undefined);return result(input,lines.map((quote,index)=>({member:work(input).members[0],quote,index})));});
 const done=await f.pipeline.run((await f.create()).id);
 assert.equal(done.status,'completed');assert.equal(done.batches.length,1);assert.equal(done.memoryIds.length,count);
 assert.equal(f.extracts.length,1);assert.equal(f.reviews.length,1);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
 assert.equal(done.batches[0].coverage![0].state,'checked');assert.equal(done.batches[0].coverage![0].memoryIds.length,count);
 assert.equal(done.batches.length,1);assert.equal((f.reviews[0].taskContext!.untrustedMemoryDraft as {capacity?:unknown}).capacity,undefined,'new independent review receives selected candidates and coverage, without semantic saturation');
});

for(const changeDuringReview of [false,true])test(`240 short targets form one initial range-evaluation batch and ${changeDuringReview?'fence an original correction during review':'receive one complete extraction and independent review'}`,async t=>{
 const texts=Array.from({length:240},(_,index)=>`Generated paragraph ${index}.`),f=await fixture(t,texts);
 const read=async(input:QueryInput,answer:QueryResult)=>{
  const bridge=await startBridge({search:async()=>[],timeline:async()=>({items:[],nextCursor:null}),evidence:async({ids})=>await f.memories.readEvidence(ids),activity:async()=>({}),devices:async()=>[]},input);
  try{assert.equal(bridge.seedEvidence.length,240);assert.equal(bridge.deliveredRanges.length,240);assert.deepEqual(new Set(bridge.seedEvidence.map(record=>record.id)),new Set(f.ids));return {...answer,evidenceReadRanges:bridge.deliveredRanges,evidenceDependencies:bridge.evidenceDependencies};}finally{await bridge.close();}
 };
 let extractionError:unknown;
 f.setGenerate(async input=>{try{assert.equal(work(input).members.length,240);assert.equal(input.evidenceReadRanges!.length,240);assert.equal(Object.keys(input.processingEvidence!).length,240);return await read(input,result(input,[{member:work(input).members[0],quote:texts[0]},{member:work(input).members[239],quote:texts[239]}]));}catch(error){extractionError=error;throw error;}});
 f.setReview(async(input,draft)=>{assert.equal(work(input).members.length,240);const reviewed=await read(input,{...draft,runId:randomUUID()});if(changeDuringReview)await f.sources.upsert('generated-ranges',{externalId:'239',revision:'2',observedAt:at,kind:'file',layer:'original',text:'Generated corrected last paragraph.'});return reviewed;});
 const job=await f.create();assert.equal(job.totalBatches,1);const before=job.batches[0].evidenceRanges;
 const done=await f.pipeline.run(job.id);if(extractionError)throw extractionError;assert.equal(f.extracts.length,1);assert.equal(f.reviews.length,1,JSON.stringify(done));assert.equal(done.batches.length,1);assert.deepEqual(done.batches[0].evidenceRanges,before);
 if(changeDuringReview){assert.notEqual(done.status,'completed');assert.equal(done.memoryCount,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);return;}
 assert.equal(done.status,'completed');assert.equal(done.batches[0].coverage!.length,240);assert.equal(done.batches[0].coverage!.filter(row=>row.state==='checked').length,2);assert.equal(done.batches[0].coverage!.filter(row=>row.state==='no_candidates').length,238);assert.equal(done.memoryCount,2);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,240);
 for(const memoryId of done.memoryIds){const memory=await f.memories.get(memoryId);assert.equal(memory.reviewReceipt!.decision,'independent');for(const span of memory.evidence!)assert.equal((await f.memories.readEvidence([span.id]))[0].ocrText.slice(span.offset!,span.offset!+span.length!),span.quote);}
});

test('a wide saved range batch resumes only its independent review after restart without repartitioning targets',async t=>{
 const texts=Array.from({length:150},(_,index)=>`Generated restart paragraph ${index}.`),f=await fixture(t,texts);let entered!:()=>void,hold=true;const reviewEntered=new Promise<void>(resolve=>entered=resolve);
 f.setGenerate(async input=>result(input,[{member:work(input).members[149],quote:texts[149]}]));
 f.setReview(async(input,draft)=>{assert.equal(work(input).members.length,150);if(hold){entered();return new Promise((_,reject)=>input.signal!.addEventListener('abort',()=>reject(input.signal!.reason),{once:true}));}return {...draft,runId:randomUUID()};});
 const job=await f.create(),initial=job.batches[0].evidenceRanges,first=f.pipeline.run(job.id);await reviewEntered;hold=false;await f.restart();await first;
 const done=await f.pipeline.run(job.id);assert.equal(done.status,'completed');assert.equal(done.totalBatches,1);assert.deepEqual(done.batches[0].evidenceRanges,initial);assert.equal(f.extracts.length,1);assert.equal(f.reviews.length,2);assert.equal(done.batches[0].coverage!.length,150);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,150);
});

test('the formal Memory job API coalesces 270 authorized paragraphs across Materials once under concurrent drains',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-wide-memory-http-')),calls:QueryInput[]=[];
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-wide-memory-token',tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{contextWindow:262144,model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated-unused',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 let node:Awaited<ReturnType<typeof buildApp>>,outsideId:string,selected:string[]=[];
 const failures:unknown[]=[];
 node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
  calls.push(input);const bridge=await startBridge(reader,input);
  try{
   assert.equal(work(input).members.length,270);assert.equal(bridge.seedEvidence.length,270);assert.equal(input.processingMaterialInputs!.length,2);
   assert.deepEqual(new Set(bridge.seedEvidence.map(record=>record.id)),new Set(selected));
   const denied=await fetch(bridge.url+'/context_evidence',{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify({id:outsideId,offset:0,length:1})});assert.equal(denied.status,400,'unselected Material receives no context or target authority');
   const members=work(input).members,picks=[members[0],members[269]].map(member=>({member,quote:bridge.records.get(member.id)!.ocrText}));
   return {...result(input,picks),evidenceReadRanges:bridge.deliveredRanges,evidenceDependencies:bridge.evidenceDependencies,sourceContextDependencies:bridge.sourceContextDependencies};
  }catch(error){failures.push(error);throw error;}finally{await bridge.close();}
 }})});await node.app.ready();t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 for(const [index,count] of [135,135,1].entries()){
  const sourceId='generated-wide-'+index,texts=Array.from({length:count},(_,line)=>`Generated ${index} paragraph ${line}.`);
  await node.sources.register({id:sourceId,name:sourceId,kind:'custom',deviceId:'generated',platform:'import'});
  const original=await node.sources.upsert(sourceId,{externalId:'body',revision:'1',observedAt:at,kind:'message',layer:'original',text:texts.join('\n')});
  const material=await node.materials.publish({id:materialId(sourceId,'generated-paragraphs'),kind:'mote.note',schemaVersion:1,title:'Generated paragraphs',origin:{sourceId,externalId:'generated-paragraphs',deviceId:'generated',firstAt:at,lastAt:at},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],blocks:texts.map((text,line)=>({id:'line-'+line,kind:'text' as const,format:'plain',text,memberIds:[original.id]})),artifacts:[{key:'source-body',state:'ready',blockIds:texts.map((_,line)=>'line-'+line)}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  const ids=(await node.materials.input(material.ref,['source-body']))!.evidenceIds;if(index<2)selected.push(...ids);else outsideId=ids[0];
 }
 const created=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers:{authorization:'Bearer '+config.privateCredential!.token},payload:{evidenceIds:selected,recipes:[{id:'mote.personal-memory',version:'5'}]}});assert.equal(created.statusCode,202,created.body);
 const drains=await Promise.all(Array.from({length:3},()=>node.memoryPipeline.run(created.json().id)));if(failures.length)throw failures[0];
 for(const done of drains){assert.equal(done.status,'completed',JSON.stringify({status:done.status,errorCode:done.errorCode,batches:done.batches.map(batch=>({status:batch.status,errorCode:batch.errorCode,validationFailures:batch.validationFailures})),calls:calls.map(input=>input.traceContext?.phase)}));assert.equal(done.batches.length,1);assert.equal(done.memoryCount,2);assert.equal(done.batches[0].coverage!.length,270);assert.deepEqual(new Set(done.batches[0].evidenceRanges.map(range=>range.id)),new Set(selected));}
 assert.deepEqual(calls.map(input=>input.traceContext?.phase),['extract','review']);assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,270);
 const read=await node.app.inject({url:'/api/memory-jobs/'+created.json().id,headers:{authorization:'Bearer '+config.privateCredential!.token}});assert.equal(read.statusCode,200);assert.equal(read.json().completedBatches,1);
});

test('model selection may retain one useful claim while independent review assesses every other target',async t=>{
 const f=await fixture(t,[facts(40).join('\n'),facts(20).join('\n'),'Generated neutral source.']);
 f.setGenerate(async input=>result(input,[{member:work(input).members[0],quote:facts(40)[0]}]));
 const done=await f.pipeline.run((await f.create()).id);
 assert.equal(done.status,'completed');assert.equal(done.batches.length,1);assert.equal(done.memoryIds.length,1);
 assert.equal(f.reviews.length,1);assert.equal(work(f.reviews[0]).members.length,3);
 assert.deepEqual(done.batches[0].coverage!.map(member=>member.state),['checked','no_candidates','no_candidates']);
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,3);
 assert.ok(!done.batches[0].supersededBy);
});

test('explicit incomplete assessment remains unfinished until an owner retries its exact scope with the prior outcome',async t=>{
 const f=await fixture(t,[facts(12).join('\n')]);
 f.setGenerate(async input=>{const draft=result(input,[{member:work(input).members[0],quote:facts(12)[0]}]),value=JSON.parse(draft.answer);value.coverage[0]={...value.coverage[0],state:'incomplete',reason:'Generated fixture did not assess the final supplied passages'};return {...draft,answer:JSON.stringify(value)};});
 const job=await f.create(),blocked=await f.pipeline.run(job.id);
 assert.notEqual(blocked.status,'completed');assert.equal(blocked.errorCode,'memory_evaluation_incomplete');assert.equal(blocked.batches.length,1);
 assert.equal(blocked.batches[0].coverage![0].state,'incomplete');assert.ok(blocked.batches[0].coverage![0].reason);assert.ok(!blocked.batches[0].supersededBy);
 assert.equal(f.reviews.length,2,'a still-incomplete text verdict exhausts only the existing review repair budget');assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 const calls=f.reviews.length;await f.pipeline.run(job.id);assert.equal(f.reviews.length,calls,'incomplete work never loops automatically');
 await f.restart();assert.equal((await f.pipeline.get(job.id)).errorCode,'memory_evaluation_incomplete');assert.equal((await f.memories.list()).length,0);
 f.setReview(async input=>result(input,[{member:work(input).members[0],quote:facts(12)[0]}],'generated-owner-retried-review'));
 const recovered=await f.pipeline.retry(job.id);assert.equal(recovered.status,'completed');assert.equal(recovered.memoryIds.length,1);assert.equal(f.extracts.length,1,'review retry reuses the validated extraction');assert.deepEqual(f.reviews.at(-1)!.evidenceRanges,f.extracts[0].evidenceRanges);assert.ok((f.reviews.at(-1)!.taskContext!.memoryWork as {history:{targets:MemoryWorkMember[]}[]}).history.some(inspection=>inspection.targets.some(target=>target.state==='incomplete')));assert.equal(f.reviews.length,calls+1);assert.equal(recovered.batches[0].reviewReceipt?.reviewRunId,'generated-owner-retried-review');assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
});

test('direct single-pass incomplete assessment discards its saved extract verdict and re-runs on owner retry',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-range-direct-incomplete-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission}=memorySource(sources);
 const extracts:MemoryPipelineQuery[]=[];
 let attempt=0;
 const pipeline=new MemoryPipeline({
  store,memories,admission,batchCharacters:12000,
  models:{configured:()=>true,model:()=>'generated-direct-model'},
  phases:{
   defaultReviewMode:'direct',
   query:async input=>{
    extracts.push(input);
    attempt++;
    const draft=result(input,[{member:work(input).members[0],quote:facts(12)[0]}],`generated-direct-run-${attempt}`);
    if(attempt===1){
     const value=JSON.parse(draft.answer);
     value.coverage[0]={...value.coverage[0],state:'incomplete',reason:'Generated single-pass incomplete evaluation'};
     return {...draft,answer:JSON.stringify(value)};
    }
    return draft;
   },
   review:(input,draft,strategy,_origin,recipe)=>reviewMemory(input,draft,async()=>{throw new Error('direct single-pass mode must not call review LLM');},{strategy,recipe}),
  },
 });
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-direct',name:'Generated direct',kind:'custom',deviceId:'generated',platform:'import'});
 const capture=await publishMemorySource(sources,'generated-direct',{externalId:'0',revision:'1',text:facts(12).join('\n'),observedAt:at,kind:'file',layer:'original'});
 const job=await pipeline.create({evidenceIds:[capture.id],workPackage:{id:'generated-direct-pkg',goal:'Assess generated range in single-pass mode',instruction:'Complete evaluation on retry'}});
 const blocked=await pipeline.run(job.id);
 assert.equal(blocked.status,'failed');
 assert.equal(blocked.errorCode,'memory_evaluation_incomplete');
 assert.equal(extracts.length,1);
 assert.equal((await memories.list()).length,0);
 // Re-running without an owner retry must not automatically loop.
 await pipeline.run(job.id);
 assert.equal(extracts.length,1);
 // Owner retry must discard the saved incomplete extract phase output and re-run extract.
 const recovered=await pipeline.retry(job.id);
 assert.equal(recovered.status,'completed');
 assert.equal(recovered.memoryIds.length,1);
 assert.equal(extracts.length,2,'owner retry must invoke extract again rather than replaying cached incomplete output');
 assert.ok((extracts[1].taskContext!.memoryWork as {history:{targets:MemoryWorkMember[]}[]}).history.some(inspection=>inspection.targets.some(target=>target.state==='incomplete')));
 assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
});

for(const disposition of ['no_candidates','needs_context','needs_owner_input'] as const)test(`attachment-link text gets bounded independent reassessment into ${disposition} without losing assessed siblings`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-link-text-')),calls:QueryInput[]=[],failures:unknown[]=[];
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-link-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated-unused',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 const texts=[...Array.from({length:6},(_,i)=>`Generated owner preference ${i}: I prefer option ${i}.`),'Generated neutral record.','![](attachments/generated-photo.png)'];
 let reviews=0,node:Awaited<ReturnType<typeof buildApp>>;
 node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
  const topic=fixtureTopicResult(input);if(topic)return topic;
  calls.push(input);const bridge=await startBridge(reader,input);
  try{
   assert.equal(input.archiveImagesEnabled,false);assert.ok(!taskTools(input).includes('read_image'));
   assert.ok(!taskTools(input).includes('material_catalog'),'a link does not open discovery outside the frozen job');
   assert.equal(buildContextEnvelope(input,bridge.seedEvidence).authorizedImages,undefined);
   const members=work(input).members;assert.equal(members.length,8);assert.ok(members.every(member=>!member.imageTarget));
   assert.equal(bridge.seedEvidence.length,8);assert.equal(bridge.imageReadReceipts.length,0);
   const link=members.find(member=>bridge.records.get(member.id)?.ocrText===texts[7])!;assert.ok(link);
   const picks=members.flatMap(member=>{const quote=bridge.records.get(member.id)!.ocrText;return texts.slice(0,6).includes(quote)?[{member,quote}]:[];});
   const output=result(input,picks),value=JSON.parse(output.answer),isReview=input.traceContext?.phase==='review';
   if(isReview)reviews++;
   const revised=isReview&&reviews===2;
   const row=value.coverage.find((row:{key:string})=>row.key===link.key);
   Object.assign(row,{state:revised?disposition:'incomplete',reason:revised?'The complete text is an attachment reference; its unseen contents remain unknown.':'Only an attachment link was supplied; original contents are unavailable.',contextRefs:[]});
   if(revised){
    const repair=(input as QueryInput&{memoryReviewRepair?:string}).memoryReviewRepair;
    assert.ok(repair,'reassessment must use the existing independent-review repair budget');assert.ok(input.question.includes(repair));
    assert.deepEqual(input.evidenceRanges,calls[0].evidenceRanges,'repair cannot widen the target or pixel scope');
    assert.deepEqual((input.taskContext!.untrustedMemoryDraft as {memories:unknown[]}).memories,value.memories,'the same six supported candidates remain available for independent review');
    if(disposition==='needs_owner_input')row.question={prompt:'Can you supply a textual caption for this attachment if it records something you want remembered?',choices:[],evidence:[{id:link.id,quote:texts[7]}]};
   }
   return {...output,answer:JSON.stringify(value),evidenceReadRanges:bridge.deliveredRanges,evidenceDependencies:bridge.evidenceDependencies};
  }catch(error){failures.push(error);throw error;}finally{await bridge.close();}
 }})});await node.app.ready();
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const lifecycle=node.lifecycle.settings();for(const id of ['working','consolidation','insights'] as const)lifecycle[id].enabled=false;await node.lifecycle.save({revision:node.configService.revision,settings:lifecycle});
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 assert.equal(node.perception.settings().allowQueryImages,false);
 await node.sources.register({id:'generated-links',name:'Generated linked notes',kind:'custom',deviceId:'generated',platform:'import'});
 const selected:string[]=[],originals:string[]=[];
 for(const [i,text] of texts.entries()){
  const original=await node.sources.upsert('generated-links',{externalId:String(i),revision:'1',text,observedAt:at,kind:'message',layer:'original'});originals.push(original.id);
 }
 for(let i=0;i<30;i++)if(await node.materialOrganizer.tick(100)===0)break;
 for(let i=0;i<texts.length;i++){const material=(await node.materials.get(materialId('generated-links',String(i))))!;assert.ok(material);selected.push(...(await node.materials.input(material.ref,['source-body']))!.evidenceIds);}
 const originalSnapshot=await node.store.evidence(originals);
 const created=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:selected,recipes:[{id:'mote.personal-memory',version:'5'}]}});assert.equal(created.statusCode,202,created.body);
 const done=await node.memoryPipeline.run(created.json().id);if(failures.length)throw failures[0];
 assert.equal(done.status,disposition==='no_candidates'?'completed':'waiting_for_input',JSON.stringify({status:done.status,error:done.errorCode}));
 assert.deepEqual(calls.map(input=>input.traceContext?.phase),['extract','review','review']);assert.equal(done.memoryIds.length,6);
 const parent=done.batches.find(batch=>batch.coverage?.length===8)!;assert.ok(parent.reviewReceipt?.reviewRunId);assert.equal(parent.coverage!.filter(row=>row.state==='checked').length,6);assert.equal(parent.coverage!.filter(row=>row.state===disposition).length,disposition==='no_candidates'?2:1);
 assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,disposition==='no_candidates'?8:7);
 assert.ok((await Promise.all(selected.map(async id=>(await node.memories.readEvidence([id])).length===1))).every(Boolean));assert.ok((await Promise.all(originals.map(async id=>await node.store.isCurrentEvidence(id)))).every(Boolean));
 assert.deepEqual(await node.store.evidence(originals),originalSnapshot,'assessment preserves every original and its metadata');
 assert.equal(node.perception.settings().allowQueryImages,false);assert.ok(!done.batches.some(batch=>batch.supersededBy?.length));
 const before=calls.length,ids=done.memoryIds;
 await node.memoryPipeline.run(done.id);await node.memoryPipeline.retry(done.id);assert.equal(calls.length,before,'completed and owner/context waiting work stays dormant');assert.deepEqual((await node.memoryPipeline.get(done.id)).memoryIds,ids);
});

test('sparse coverage derives omitted targets automatically and accepts short target anchors (T01, T02) while stripping legacy host keys',async t=>{
 const firstQuote='Generated first independent input.';
 const f=await fixture(t,[firstQuote,'Generated second independent input.','Generated third independent input.']);
 f.setGenerate(async input=>{
  const members=work(input).members;
  assert.deepEqual(members.map(member=>member.anchor),['T01','T02','T03']);
  const draft=result(input,[{member:members[0],quote:firstQuote}]);
  // Omit coverage completely and include legacy capacity key: T01 derives checked, T02 & T03 derive no_candidates.
  return {...draft,answer:JSON.stringify({memories:JSON.parse(draft.answer).memories,capacity:{saturated:false}})};
 });
 f.setReview(async(input,draft)=>{
  // Reviewer emits only a partial coverage entry using short anchor T02; T01 and T03 still derive automatically.
  const value=JSON.parse(draft.answer);
  return {...draft,runId:randomUUID(),answer:JSON.stringify({memories:value.memories,coverage:[{key:'T02',state:'no_candidates'}]})};
 });
 const done=await f.pipeline.run((await f.create()).id);
 assert.equal(done.status,'completed');
 assert.equal(done.memoryIds.length,1);
 assert.deepEqual(done.batches[0].coverage?.map(member=>member.state),['checked','no_candidates','no_candidates']);
 assert.deepEqual(done.batches[0].coverage?.[0].memoryIds,[done.memoryIds[0]]);
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,3);
});

test('new work rejects incomplete-without-reason without completing its supplied range',async t=>{
 const f=await fixture(t,['Generated fully supplied source.']);
 f.setGenerate(async input=>{const draft=result(input),value=JSON.parse(draft.answer);value.coverage=[{key:'T01',state:'incomplete'}];return {...draft,answer:JSON.stringify(value)};});
 const failed=await f.pipeline.run((await f.create()).id);assert.notEqual(failed.status,'completed');assert.equal(f.extracts.length,1);assert.equal(f.reviews.length,0);
 assert.ok(failed.batches.every(batch=>!batch.supersededBy));assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});

test('every supporting target range declares cross-range ownership, including two windows of one evidence record',async t=>{
 const text='Generated first option.\nGenerated second option.',f=await fixture(t,[text]);
 const firstLength=text.indexOf('\n'),secondOffset=firstLength+1;
 f.setGenerate(async input=>{const members=work(input).members,draft=result(input,[{member:members[0],quote:'Generated first option.',offset:0}]),value=JSON.parse(draft.answer);value.memories[0].statement=`The owner selected both generated options [${f.ids[0]}]`;value.memories[0].evidence.push({id:f.ids[0],quote:'Generated second option.',offset:secondOffset});value.coverage[1]={key:members[1].key,state:'checked',candidateIndexes:[0]};return {...draft,answer:JSON.stringify(value)};});
 f.setReview(async(input,draft)=>{
  const value=JSON.parse(draft.answer);value.coverage[1]={...value.coverage[1],state:'no_candidates',candidateIndexes:[]};
  const rejected=await input.validateOutput!({...draft,runId:'generated-missing-context-owner',answer:JSON.stringify(value)});
  assert.equal(rejected?.code,'coverage');
  return {...draft,runId:'generated-repaired-review'};
 });
 const done=await f.pipeline.run((await f.create({evidenceRanges:[{id:f.ids[0],offset:0,length:firstLength},{id:f.ids[0],offset:secondOffset,length:text.length-secondOffset}]})).id);
 assert.equal(done.status,'completed');assert.equal(done.memoryIds.length,1);assert.equal(f.extracts.length,1);assert.equal(f.reviews.length,1);
 assert.equal(done.batches[0].validationFailures![0].code,'coverage');assert.ok(done.batches[0].coverage!.every(member=>member.state==='checked'&&member.memoryIds[0]===done.memoryIds[0]));
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,2);
});

test('a source replacement during independent review fences all selected candidates and checkpoints',async t=>{
 const lines=facts(40),f=await fixture(t,[lines.join('\n')]);
 f.setGenerate(async input=>result(input,lines.map((quote,index)=>({member:work(input).members[0],quote,index}))));
 f.setReview(async(_input,draft)=>{await f.sources.upsert('generated-ranges',{externalId:'0',revision:'2',text:'Generated corrected source.',observedAt:'2026-10-13T01:00:00Z',kind:'file',layer:'original'});return {...draft,runId:'generated-obsolete-review'};});
 const failed=await f.pipeline.run((await f.create()).id);assert.equal(failed.status,'superseded');assert.equal(failed.batches[0].errorCode,'evidence_changed');assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});

test('a pinned policy reviewer receives host repair after a capacity-limited inner validation failure without repeating extraction',async t=>{
 const lines=facts(2),f=await fixture(t,[lines.join('\n')]);let attempts=0,originalDraft:unknown;
 f.setGenerate(async input=>result(input,lines.map((quote,index)=>({member:work(input).members[0],quote,index}))));
 f.setReview(async(input,draft)=>{
  const supplied=input.taskContext!.untrustedMemoryDraft;
  if(++attempts===1){originalDraft=structuredClone(supplied);throw new MemoryOutputValidationError('quote_not_found','Generated reviewer could not verify an exact quote',{workContract:contract,candidateIndex:0,evidenceId:f.ids[0]},{cause:new ProviderFailure({category:'permanent',code:'processing_limit'})});}
  const repair=input.memoryReviewRepair;
  assert.ok(repair);assert.match(repair,/quote|exact/i);assert.match(input.question,/Host review repair:/);assert.ok(input.question.includes(repair));
  assert.deepEqual(supplied,originalDraft,'repair retains the same valid draft for independent review');assert.deepEqual(input.evidenceRanges,f.extracts[0].evidenceRanges);assert.equal(work(input).workContract,contract);
  return {...draft,runId:'generated-repaired-pinned-review'};
 });
 const done=await f.pipeline.run((await f.create({recipes:[{id:'mote.personal-memory',version:'5'}]})).id);
 assert.equal(done.status,'completed');assert.equal(f.extracts.length,1);assert.equal(f.reviews.length,2);assert.equal(done.memoryIds.length,2);
 assert.equal(done.batches[0].validationFailures![0].code,'quote_not_found');assert.equal(done.batches[0].reviewReceipt!.reviewRunId,'generated-repaired-pinned-review');
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
});

test('raw extraction and independent review capacity-recovery repairs retain exact scope within the existing Agent question budget',async t=>{
 const quote='Generated owner choice: retain explicit transaction boundaries.',f=await fixture(t,[quote]);let generation=0,reviewAttempt=0;
 const capacity=httpMemoryRequestCapacity({contextWindow:32_768,maxTokens:4_096});
 const assertRequestFits=async (input:MemoryPipelineQuery)=>assert.ok(memoryRequestUsage(input,await f.memories.readEvidence(input.evidenceIds),capacity).fits);
 f.setGenerate(async input=>{await assertRequestFits(input);const draft=result(input,[{member:work(input).members[0],quote}]);if(++generation===1){const value=JSON.parse(draft.answer);value.memories[0].admission.attribution='generated-invalid-enum';const rejected=await input.validateOutput!({...draft,answer:JSON.stringify(value)});assert.equal(rejected?.code,'schema');throw new MemoryOutputValidationError('schema','Generated extraction schema failure',{workContract:contract,fieldPath:'memories[0].admission.attribution',problem:'invalid_enum_value'},{cause:new ProviderFailure({category:'permanent',code:'processing_limit'})});}assert.match(input.question,/Host validation rejected the previous output/);return draft;});
 f.setReview(async(input,draft)=>{await assertRequestFits(input);assert.doesNotMatch(input.question,/Host validation rejected the previous output/,'extraction repair does not become repeated independent-review policy');
  if(++reviewAttempt===1)throw new MemoryOutputValidationError('schema','Generated reviewer schema failure',{workContract:contract,fieldPath:'memories[0].admission.attribution',problem:'invalid_enum_value'},{cause:new ProviderFailure({category:'permanent',code:'processing_limit'})});
  assert.ok(input.memoryReviewRepair);assert.match(input.memoryReviewRepair,/attribution user\|third_party\|observed\|inferred/);assert.ok(input.question.includes(input.memoryReviewRepair));assert.deepEqual(input.evidenceRanges,f.extracts[0].evidenceRanges);return {...draft,runId:'generated-two-stage-repaired-review'};
 });
 const done=await f.pipeline.run((await f.pipeline.create({evidenceIds:f.ids})).id);assert.equal(done.status,'completed');assert.equal(f.extracts.length,2);assert.equal(f.reviews.length,2);assert.equal(done.memoryIds.length,1);
 assert.deepEqual(done.batches[0].validationFailures!.map(failure=>failure.phase),['extract','review']);assert.equal((await f.memories.get(done.memoryIds[0])).evidence![0].quote,quote);
});

for(const {phase,persistent} of [
 {phase:'extract',persistent:false},
 {phase:'review',persistent:false},
 {phase:'extract',persistent:true},
] as const)test(`a context limit during ${phase==='extract'?'extraction':'review'} correction ${persistent?'remains failed after one fresh attempt':'allows one fresh attempt with the same originals'}`,async t=>{
 const quote='Generated preference with exact source punctuation.',f=await fixture(t,[quote,'Generated neutral original.']);
 const valid=(input:MemoryPipelineQuery)=>result(input,[{member:work(input).members[0],quote}]);
 const rejectCorrection=async(input:MemoryPipelineQuery):Promise<never>=>{
  const rejected=result(input,[{member:work(input).members[0],quote:'Generated altered wording.'}]);
  assert.equal((await input.validateOutput!(rejected))?.code,'quote_not_found');
  assert.equal((await f.memories.list()).length,0);
  assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
  throw new ProviderFailure({category:'permanent',code:'processing_limit'});
 };
 f.setGenerate(input=>queryWithMemoryValidationFeedback(input,async request=>{
  if(phase==='extract'){
   if(f.extracts.length===1)return rejectCorrection(request);
   assert.match(request.question,/not an exact substring/);
   assert.deepEqual(request.evidenceRanges,f.extracts[0].evidenceRanges);
   assert.deepEqual(request.processingEvidence,f.extracts[0].processingEvidence);
   if(persistent)return rejectCorrection(request);
  }
  return valid(request);
 }));
 f.setReview((input,draft)=>queryWithMemoryValidationFeedback(input,async request=>{
  if(phase==='review'){
   if(f.reviews.length===1)return rejectCorrection(request);
   assert.match(request.question,/Host review repair:.*not an exact substring/s);
   assert.deepEqual(request.evidenceRanges,f.reviews[0].evidenceRanges);
   assert.deepEqual(request.taskContext!.untrustedMemoryDraft,f.reviews[0].taskContext!.untrustedMemoryDraft);
  }
  return {...draft,runId:randomUUID()};
 }));
 const job=await f.create(),done=await f.pipeline.run(job.id);
 assert.equal(f.extracts.length,phase==='extract'?2:1);
 assert.equal(f.reviews.length,persistent?0:phase==='review'?2:1);
 assert.equal(done.batches.length,1);
 assert.deepEqual(done.batches[0].evidenceRanges,job.batches[0].evidenceRanges);
 assert.equal(done.batches[0].validationFailures?.[0].phase,phase);
 assert.equal(done.batches[0].validationFailures?.[0].code,'quote_not_found');
 if(persistent){
  assert.equal(done.status,'failed');
  assert.equal(done.batches[0].errorCode,'processing_limit');
  assert.equal(done.memoryIds.length,0);
  assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 }else{
  assert.equal(done.status,'completed');
  assert.equal(done.batches[0].reviewReceipt?.decision,'independent');
  assert.equal(done.memoryIds.length,1);
  assert.equal((await f.memories.get(done.memoryIds[0])).evidence![0].quote,quote);
  assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,2);
 }
});

for(const mode of ['recovered','still-limited','initial-context-limit'] as const)test(`range review after an output repair capacity failure: ${mode}`,async t=>{
 const quote='Generated preference with exact evidence.',f=await fixture(t,[quote,'Generated neutral range.','Another generated neutral range.']);
 const capacityFailure=new AgentProviderError({category:'permanent',code:'processing_limit'},{source:'http',stage:'model',httpStatus:413},mode==='initial-context-limit'?undefined:'output_limit');
 f.setGenerate(async input=>result(input,[{member:work(input).members[0],quote}]));
 f.setReview(async (input,draft)=>{
  if(f.reviews.length===1)throw capacityFailure;
  const first=f.reviews[0];
  assert.deepEqual(input.evidenceRanges,first.evidenceRanges);
  assert.deepEqual(input.evidenceReadRanges,first.evidenceReadRanges);
  assert.deepEqual(input.processingEvidence,first.processingEvidence);
  assert.deepEqual(work(input).members,work(first).members);
  assert.deepEqual(input.taskContext!.untrustedMemoryDraft,first.taskContext!.untrustedMemoryDraft);
  assert.match(input.question,/required coverage entry for every target/);
  assert.match(input.question,/exact supporting quotes/);
  if(mode==='still-limited')throw capacityFailure;
  return {...draft,runId:randomUUID()};
 });
 const job=await f.create(),done=await f.pipeline.run(job.id);
 assert.equal(f.extracts.length,1);
 assert.equal(f.reviews.length,mode==='initial-context-limit'?1:2);
 assert.deepEqual(done.batches[0].evidenceRanges,job.batches[0].evidenceRanges);
 if(mode==='recovered'){
  assert.equal(done.status,'completed');
  assert.equal(done.batches[0].reviewReceipt?.decision,'independent');
  assert.equal(done.batches[0].coverage?.length,3);
  assert.equal(done.memoryIds.length,1);
  assert.equal((await f.memories.get(done.memoryIds[0])).evidence![0].quote,quote);
 }else{
  assert.equal(done.status,'failed');
  assert.equal(done.batches[0].errorCode,mode==='initial-context-limit'?'processing_limit':'model_output_capacity');
  assert.deepEqual(done.memoryIds,[]);
  assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='extract'", [done.batches[0].id]))!.n,1);
 }
});

for(const variant of ['coding-original','personal-correction','coding-correction'] as const)test(`new raw range assessment preserves the ${variant} provenance procedure`,async t=>{
 const text='Generated owner uses explicit transaction boundaries.',f=await fixture(t,[text]);let id=f.ids[0];
 if(variant!=='personal-correction'){
  const materials=new MaterialStore(f.store);
  const original=await f.sources.upsert('generated-ranges',{externalId:'coding',revision:'1',text,observedAt:at,kind:'message',layer:'original',document:{contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-project',sessionId:'generated-session',eventId:'generated-event',role:'user',part:0,parts:1}}});
  id=original.id;
  if(variant==='coding-original'){
   const externalId=JSON.stringify(['codex','generated-project','generated-session']);
   const session=await materials.publish({
    id:materialId('generated-ranges',externalId),kind:'mote.coding-session',schemaVersion:CODING_DIALOGUE_SCHEMA_VERSION,title:'Generated dialogue',
    origin:{sourceId:'generated-ranges',externalId,provider:'codex',projectKey:'generated-project',sessionId:'generated-session'},
    members:[{id:'source',kind:'capture',ref:'capture:'+original.id}],
    blocks:[{id:'section-0',kind:'text',format:'markdown-fragment',text:`## user · Recorded: ${at}\n\n${text}\n\n`,memberIds:['source']}],
    coverage:{state:'complete'},artifacts:[{key:'conversation',state:'ready'}],
    fidelity:{state:'derived',limitations:['metadata_projected','tools_excluded']},retention:{original:'retained',policy:'keep'},
   });
   const selected=await materials.evidenceIds(session.ref);
   assert.equal(selected.length,1);id=selected[0];
  }
 }
 if(variant!=='coding-original'){
  const coding=variant==='coding-correction',candidate={domain:coding?'coding':'personal',title:'Generated source decision',statement:`Generated owner decision [${id}]`,uncertainty:'Generated project only',admission:{layer:'memory',reason:'Generated owner expression',scope:'This project only',attribution:'user'},evidenceIds:[id],evidence:[{id,quote:text}],...(coding?{coding:{kind:'decision',scope:'session',applicability:'Generated transaction work',validation:'observed'}}:{})};
  const saved=(await f.memories.extract({answer:JSON.stringify({memories:[candidate]}),citations:[{id,capturedAt:at,appName:'Generated',excerpt:''}],trace:[],runId:'generated-original-memory'},'generated',{profile:coding?'coding':'personal'})).items[0];
  const corrected=await f.memories.correct(saved.id,{version:saved.version,title:'Generated owner correction',statement:'Generated owner correction: transactions apply only to batched writes.'});id=corrected.evidenceIds[0];
 }
 f.setGenerate(async input=>{assert.equal(work(input).workContract,contract);assert.equal(input.skill,'memory-strategy');assert.doesNotMatch(input.question,/at most (?:3|8)|at most eight/i);if(variant!=='personal-correction')assert.match(input.question,/speaker\/tool role|provenance-specific input procedure/);if(variant!=='coding-original')assert.match(input.question,/explicit owner correction already saved/);return result(input);});
 const before=(await f.memories.list()).length,done=await f.pipeline.run((await f.pipeline.create({evidenceIds:[id]})).id);assert.equal(done.status,'completed');assert.equal(done.memoryIds.length,0);assert.equal((await f.memories.list()).length,before,'reassessment does not restate a confirmed owner correction');assert.equal(f.reviews.length,1);
});

test('actual provider context capacity leaves exact target ranges unfinished without recursion',async t=>{
 const text=facts(8).join('\n')+'\n'+'🌱'.repeat(2000),f=await fixture(t,[text,...Array.from({length:6},()=> 'Generated short neutral input.')]);
 f.setGenerate(async()=>{throw new ProviderFailure({category:'permanent',code:'processing_limit'});});
 const job=await f.create(),failed=await f.pipeline.run(job.id);assert.equal(failed.status,'failed');assert.equal(failed.batches.length,job.batches.length);assert.equal(f.extracts.length,job.batches.length);assert.equal(f.reviews.length,0);
 assert.ok(failed.batches.every(batch=>batch.errorCode==='processing_limit'&&!batch.supersededBy));assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});

test('an actual output-limit error remains failed and one explicit retry preserves completed siblings across restart',async t=>{
 const f=await fixture(t,['Generated completed sibling.'.padEnd(300,'.'),'Generated failed sibling.'.padEnd(300,'.')],300);let fail=true;
 f.setGenerate(async input=>{if(input.evidenceIds[0]===f.ids[1]&&fail)throw new AgentResponseError('Generated provider exhausted output tokens','output_limit');return result(input);});
 const job=await f.create(),failed=await f.pipeline.run(job.id);assert.equal(failed.status,'failed');assert.equal(failed.completedBatches,1);assert.equal(failed.failedBatches,1);
 const completed=failed.batches.find(batch=>batch.status==='completed')!,checkpoint=await f.store.db.all('SELECT key FROM memory_checkpoints'),before=f.extracts.length;
 await f.restart();fail=false;const done=await f.pipeline.retry(job.id);
 assert.equal(done.status,'completed');assert.equal(f.extracts.length,before+1);assert.equal(done.batches.find(batch=>batch.id===completed.id)!.attempts,completed.attempts);
 assert.ok((await Promise.all(checkpoint.map(async row=>await f.store.db.get('SELECT key FROM memory_checkpoints WHERE key=$1', [row.key])))).every(Boolean));assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,2);
});

test('an output budget increase resumes independent review from the saved extraction',async t=>{
 const quote='Generated preference with exact evidence.';
 let maxOutputTokens=16384,reviewFailed=true;
 const f=await fixture(t,[quote,'Generated neutral range.'],12000,true,()=>({contextWindow:1_000_000,maxOutputTokens,draftTokens:maxOutputTokens}));
 f.setGenerate(async input=>result(input,[{member:work(input).members[0],quote}]));
 f.setReview(async(_input,draft)=>{
  if(reviewFailed)throw new AgentResponseError('Generated review exhausted its output tokens','output_limit');
  return {...draft,runId:'generated-budget-verified-review'};
 });
 const job=await f.create(),failed=await f.pipeline.run(job.id),batch=failed.batches[0];
 assert.equal(batch.errorCode,'model_output_capacity');
 const extraction=async ()=>await f.store.db.all("SELECT content_text AS input_hash,(metadata_json#>>'{output_hash}') AS output_hash FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='extract'", [batch.id]);
 const checkpoint=await extraction();
 assert.equal(checkpoint.length,1);
 const previousReview=f.reviews[0];
 await f.restart();
 assert.deepEqual(await extraction(),checkpoint,'an interrupted review retains the validated extraction across restart');
 maxOutputTokens=128000;
 reviewFailed=false;
 const completed=await f.pipeline.retry(job.id);
 assert.equal(completed.status,'completed');
 assert.equal(completed.batches[0].reviewReceipt?.decision,'independent');
 assert.deepEqual(completed.batches[0].evidenceRanges,batch.evidenceRanges);
 assert.equal(f.extracts.length,1,'a budget change must not run extraction again');
 assert.deepEqual(await extraction(),[],'successful publication retires the private draft');
 assert.deepEqual(f.reviews.at(-1)?.evidenceReadRanges,previousReview.evidenceReadRanges);
 assert.equal(completed.batches[0].evaluation?.assessedTargets,2);
 assert.equal((await f.memories.get(completed.memoryIds[0])).evidence![0].quote,quote);
});

test('an oversized adapter answer is rejected rather than trimmed into apparent complete evaluation',async t=>{
 const f=await fixture(t,['Generated bounded original.']);
 f.setGenerate(async input=>({...result(input),answer:' '.repeat(1_000_001)}));
 const job=await f.create(),failed=await f.pipeline.run(job.id);
 assert.equal(failed.status,'failed');assert.equal(failed.batches.length,1);assert.ok(f.extracts.length<=2,'resource rejection cannot create an unbounded regeneration loop');
 assert.equal(f.reviews.length,0);assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
 f.setGenerate(async input=>result(input));const done=await f.pipeline.retry(job.id);assert.equal(done.status,'completed');assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
});

test('actual oversized response fails once with no partial proposal or checkpoint',async t=>{
 const f=await fixture(t,['Generated large original.'.padEnd(8192,'.')]);f.setGenerate(async()=>{throw new AgentResponseError('Generated actual transport response capacity','response_too_large');});
 const failed=await f.pipeline.run((await f.create()).id);assert.equal(failed.status,'failed');assert.equal(failed.batches.length,1);assert.equal(f.extracts.length,1);assert.equal(f.reviews.length,0);assert.equal(failed.batches[0].errorCode,'model_output_capacity');assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});

for(const explicitRecipe of [false,true])test(`public source and Memory job API complete 40 selected results and retain the new frozen policy through app restart${explicitRecipe?' with personal-v5 selection':' with omitted recipes'}`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-range-evaluation-http-')),lines=facts(40),calls:QueryInput[]=[];
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-range-evaluation-token',tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated-unused',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 let node:Awaited<ReturnType<typeof buildApp>>;
 const generate=async(input:QueryInput):Promise<QueryResult>=>{calls.push(input);const plan=await fixtureMemoryPlan(input);if(plan)return plan;assert.equal(work(input).workContract,contract);const member=await asyncFind(work(input).members,async member=>(await node.memories.readEvidence([member.id]))[0].ocrText.includes(lines[0]));return result(input,member?lines.map((quote,index)=>({member,quote,index})):[]);};
 const dependencies={backgroundWorker:false,agent:{configured:true,close:async()=>{},query:generate},createModelAgent:async()=>({configured:true,close:async()=>{},query:generate})};
 const open=async()=>{node=await buildApp(config,dependencies);await node.app.ready();};await open();
 const api=(method:'GET'|'POST'|'PUT',url:string,payload?:unknown)=>node.app.inject({method,url,payload,headers:{authorization:'Bearer '+config.privateCredential!.token,'x-mote-ingress-version':'2'}});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 assert.equal((await api('POST','/api/sources',{id:'generated-selection',name:'Generated selection',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'})).statusCode,200);
 const inserted=await api('PUT','/api/sources/generated-selection/items',{externalId:'choices',revision:'1',observedAt:at,kind:'message',layer:'original',text:lines.join('\n'),document:{contentRole:'authored',recordedAt:at,timeBasis:'recorded'}});assert.equal(inserted.statusCode,200,inserted.body);
 await node.materialOrganizer.tick();await node.sourcePipelines.tick();
 const material=(await node.materials.list({sourceId:'generated-selection'})).items[0];assert.ok(material);
 const created=await api('POST','/api/memory-jobs',{evidenceIds:await node.materials.evidenceIds(material.ref),...(explicitRecipe?{recipes:[{id:'mote.personal-memory',version:'5'}]}:{})});assert.equal(created.statusCode,202,created.body);
 const done=await node.memoryPipeline.run(created.json().id);assert.equal(done.status,'completed');assert.equal(done.memoryIds.length,40);assert.ok(done.batches.every(batch=>batch.evaluation?.workContract===contract));if(explicitRecipe)assert.ok(done.batches.every(batch=>batch.strategy?.workContract===contract));else assert.equal(done.workContract,contract);
 const read=await api('GET','/api/memory-jobs/'+done.id);assert.equal(read.statusCode,200);assert.equal(read.json().memoryCount,40);
 const before=calls.length,memoryIds=[...done.memoryIds];await node.app.close();await open();
 const restored=await api('GET','/api/memory-jobs/'+done.id);assert.equal(restored.statusCode,200);assert.deepEqual(restored.json().memoryIds,memoryIds);
 assert.equal((await api('POST','/api/memory-jobs/'+done.id+'/retry')).statusCode,202);await node.memoryPipeline.run(done.id);assert.equal(calls.length,before,'completed API work never repeats generation or review after restart');
 assert.equal((await node.memories.list({limit:100})).length,40);
});
