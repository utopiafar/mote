import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {QueryResult} from '@mote/shared';
import {ProviderFailure} from '@mote/shared';
import {SourceStore} from '../src/sources.js';
import {MemoryOutputValidationError} from '../src/memory.js';
import {MemoryPipeline,type MemoryPipelineQuery,type ConversationPreparation} from '../src/memory-pipeline.js';
import {reviewMemory} from '../src/memory-review.js';
import {buildContextEnvelope,createAgent,prepareTaskContext} from '@mote/agent';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';

function members(input:MemoryPipelineQuery){return (input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members;}
function output(input:MemoryPipelineQuery,runId:string,withCandidate=false,coverage=members(input)):QueryResult{
 const first=members(input)[0],memories=withCandidate?[{title:'Generated preference',statement:`The owner prefers a blue bowl [${first.id}]`,uncertainty:'One synthetic statement',admission:{layer:'memory',reason:'An explicit generated preference',scope:'Fixture only',attribution:'user'},evidenceIds:[first.id],evidence:[{id:first.id,quote:'I prefer a blue bowl.'}]}]:[];
 return {runId,trace:[],citations:withCandidate?[{id:first.id,capturedAt:'2026-09-01T00:00:00Z',appName:'Generated',excerpt:''}]:[],answer:JSON.stringify({memories,coverage:coverage.map(member=>({key:member.key,state:withCandidate&&member.key===first.key?'checked':'no_candidates',candidateIndexes:withCandidate&&member.key===first.key?[0]:[]}))})};
}
async function fixture(t:TestContext,count=4,concurrency=1){
 const dir=mkdtempSync(join(tmpdir(),'mote-memory-package-')),store=await openTestStore(dir),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);
 await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const ids:string[]=[],originals:string[]=[];
 for(let i=0;i<count;i++){
  const published=await publishMemorySource(sources,'generated',{externalId:String(i),revision:'1',text:'I prefer a blue bowl.',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'});
  ids.push(published.id);originals.push(published.originalId);
 }
 const fingerprints=await store.archive.fingerprints(originals);
 const inputs=originals.map(id=>({id,fingerprint:fingerprints.get(id)!}));
 const seen:MemoryPipelineQuery[]=[],reviews:MemoryPipelineQuery[]=[];let generate:(input:MemoryPipelineQuery)=>QueryResult|Promise<QueryResult>=input=>output(input,'extract',false),review=(input:MemoryPipelineQuery,draft:QueryResult)=>Promise.resolve({...draft,runId:'review'});
 let understand:((input:ConversationPreparation)=>Promise<{id:string;revision:string}[]|undefined>)|undefined;
 const pipeline=new MemoryPipeline({store,memories,concurrency:()=>concurrency,admission:materialAdmission,models:{configured:()=>true,model:()=> 'generated-model'},phases:{understand:input=>understand?.(input)??Promise.resolve(undefined),query:async input=>{seen.push(input);return generate(input);},review:(input,draft)=>reviewMemory(input,draft,async reviewed=>{reviews.push(reviewed as MemoryPipelineQuery);return review(reviewed as MemoryPipelineQuery,draft);})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 // These retained scenarios characterize the old contract under its immutable
 // recipe. New range-evaluation journeys live in memory-range-evaluation.test.ts.
 return {directory:dir,store,sources,memories,pipeline,ids,inputs,seen,reviews,setUnderstand(fn:NonNullable<typeof understand>){understand=fn;},setGenerate(fn:typeof generate){generate=fn;},setReview(fn:typeof review){review=fn;},async create(){return await pipeline.create({evidenceIds:ids,recipes:[{id:'mote.personal-memory',version:'5'}],workPackage:{id:'synthetic-package',goal:'Inspect the authorized originals',instruction:'Preserve independent provenance'}});}};
}

test('wide packages use short exact coverage identities through Codex extraction, repair and independent review',async t=>{
 const f=await fixture(t,20),executable=join(f.directory,'generated-codex.mjs'),delivered=join(f.directory,'delivered.ndjson');
 const summary='Generated derived context. '.repeat(500).slice(0,12000),artifact=await f.store.archive.save('3'.repeat(64),'generated-group','1'.repeat(64),{kind:'semantic',text:summary,metadata:{evidenceRanges:f.ids.map(id=>({id,offset:0,length:20}))}},f.inputs,'generated-only','1','2'.repeat(64));
 writeFileSync(join(f.directory,'auth.json'),JSON.stringify({OPENAI_API_KEY:'synthetic-unused-key'}),{mode:0o600});
 writeFileSync(executable,`#!${process.execPath}
// Protocol fixture only; the real native send gate has separate coverage.
if(process.argv[2]==='--mote-context-budget-version'){process.stdout.write('mote-context-budget-v1\\n');process.exit(0);}
import readline from 'node:readline';
import {appendFileSync} from 'node:fs';
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
let context,turns=0;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 else if(m.method==='account/read')send({id:m.id,result:{account:{type:'apiKey'}}});
 else if(m.method==='thread/start')send({id:m.id,result:{thread:{id:'generated-thread',model:null},model:m.params.model,serviceTier:m.params.serviceTier,approvalPolicy:'never',sandbox:{type:'readOnly'}}});
 else if(m.method==='turn/start'){
  const incoming=JSON.parse(m.params.input[0].text);if(incoming.untrustedTaskContext)context=incoming;const work=context.untrustedTaskContext.memoryWork;turns++;
  appendFileSync(${JSON.stringify(delivered)},JSON.stringify({request:context.request,work,repair:Boolean(incoming.validationError),interpretations:context.untrustedTaskContext.untrustedInterpretations,evidenceIds:context.untrustedEvidence.map(r=>r.id),review:Boolean(context.untrustedTaskContext.untrustedMemoryDraft)})+'\\n');
  const value={memories:[],coverage:work.members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]})),...(work.workContract==='range-evaluation@1'?{}:{capacity:{saturated:false}})};
  if(turns===1&&!context.untrustedTaskContext.untrustedMemoryDraft)value.coverage[18].key='member_999';
  send({id:m.id,result:{turn:{id:'generated-turn'}}});
  send({method:'item/completed',params:{threadId:'generated-thread',item:{id:'generated-answer',type:'agentMessage',text:JSON.stringify({answer:JSON.stringify(value),citationIds:[]})}}});
  send({method:'turn/completed',params:{threadId:'generated-thread',turn:{status:'completed'}}});
 }
});
`,{mode:0o700});chmodSync(executable,0o700);
 const agent=createAgent({reader:{search:async()=>[],timeline:async()=>({items:[],nextCursor:null}),evidence:async({ids})=>await f.memories.readEvidence(ids),devices:async()=>[],activity:async()=>({})},protocol:'codex-app-server',model:'generated-only',codex:{executable,home:f.directory},agentTimeoutMs:10000});t.after(()=>agent.close());
 f.setGenerate(input=>agent.query(input));f.setReview(async input=>agent.query(input));
 const job=await f.pipeline.create({evidenceIds:f.ids,artifactRefs:[{id:artifact.id,revision:artifact.revision}],workPackage:{id:'synthetic-package',goal:'Inspect the authorized originals',instruction:'Preserve generated provenance and original scope. '.repeat(70)}}),done=await f.pipeline.run(job.id);
 assert.equal(done.status,'completed',`the real adapter must accept both calls (extract=${f.seen[0]?.question.length}, review=${f.reviews[0]?.question.length}, error=${done.errorCode})`);
 const calls=readFileSync(delivered,'utf8').trim().split('\n').map(line=>JSON.parse(line));assert.equal(calls.length,3);
 assert.deepEqual(calls.map(call=>call.review),[false,false,true]);assert.deepEqual(calls.map(call=>call.repair),[false,true,false]);
 for(const call of calls){assert.equal(call.work.members.length,20);assert.ok(call.work.members.every((m:{key:string},i:number)=>m.key==='member_'+i));assert.deepEqual(new Set(call.evidenceIds),new Set(f.ids));assert.ok(call.request.length<=20000);assert.ok(call.interpretations.includes(summary.slice(0,11000)));assert.equal(call.work.package.instruction,job.workPackage!.instruction);}
 assert.equal(done.batches[0].validationFailures?.length,1,'a foreign alias must be rejected and repaired, never inferred');
 assert.ok(done.batches[0].coverage!.every(m=>/^[a-f0-9]{64}$/.test(m.key)),'publication preserves canonical range identities');
 assert.equal(done.batches[0].reviewReceipt?.decision,'independent');assert.notEqual(done.batches[0].reviewReceipt?.draftRunId,done.batches[0].reviewReceipt?.reviewRunId);
 assert.equal(calls[0].interpretations,calls[1].interpretations);
 assert.ok(calls[0].request.length+calls[0].work.instruction.length+calls[0].work.package.instruction.length+calls[0].interpretations.length>20000,'putting the complete task in question reproduces the former adapter limit');
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,20);
 assert.ok(done.batches[0].coverage!.every(member=>member.state==='no_candidates'));
});

test('a real Central Memory input enters the Memory pack and the runtime keeps its exact host coverage contract',async t=>{
 const f=await fixture(t,2),executable=join(f.directory,'generated-memory-pack-codex.mjs'),delivered=join(f.directory,'memory-pack-context.ndjson');
 writeFileSync(join(f.directory,'auth.json'),JSON.stringify({OPENAI_API_KEY:'synthetic-unused-key'}),{mode:0o600});
 writeFileSync(executable,`#!${process.execPath}
// Protocol fixture only; the real native send gate has separate coverage.
if(process.argv[2]==='--mote-context-budget-version'){process.stdout.write('mote-context-budget-v1\\n');process.exit(0);}
import readline from 'node:readline';
import {appendFileSync} from 'node:fs';
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
let context;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 else if(m.method==='account/read')send({id:m.id,result:{account:{type:'apiKey'}}});
 else if(m.method==='thread/start')send({id:m.id,result:{thread:{id:'generated-memory-pack',model:null},model:m.params.model,serviceTier:m.params.serviceTier,approvalPolicy:'never',sandbox:{type:'readOnly'}}});
 else if(m.method==='turn/start'){
  const incoming=JSON.parse(m.params.input[0].text);context??=incoming;
  const work=context.untrustedTaskContext.memoryWork;
  appendFileSync(${JSON.stringify(delivered)},JSON.stringify({request:context.request,taskId:context.taskId,taskProfile:context.taskProfile,requiredSkill:context.requiredSkill,procedure:context.procedure,work,evidenceIds:context.untrustedEvidence.map(record=>record.id),authorizedContextRanges:context.authorizedContextRanges})+'\\n');
  const value={memories:[],coverage:work.members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))};
  send({id:m.id,result:{turn:{id:'generated-turn'}}});
  send({method:'item/completed',params:{threadId:'generated-memory-pack',item:{id:'generated-answer',type:'agentMessage',text:JSON.stringify({answer:JSON.stringify(value),citationIds:[]})}}});
  send({method:'turn/completed',params:{threadId:'generated-memory-pack',turn:{status:'completed'}}});
 }
});
`,{mode:0o700});chmodSync(executable,0o700);
 const agent=createAgent({reader:{search:async()=>[],timeline:async()=>({items:[],nextCursor:null}),evidence:async({ids})=>await f.memories.readEvidence(ids),devices:async()=>[],activity:async()=>({})},protocol:'codex-app-server',model:'generated-only',codex:{executable,home:f.directory},agentTimeoutMs:10000});t.after(()=>agent.close());
 let seen:MemoryPipelineQuery|undefined;f.setGenerate(input=>{seen=input;return agent.query(input);});
 const done=await f.pipeline.run((await f.create()).id);assert.equal(done.status,'completed');assert.ok(seen);
 const prepared=prepareTaskContext(seen),envelope=buildContextEnvelope(seen,await f.memories.readEvidence(seen.evidenceIds));
 assert.equal(prepared.id,'extraction');assert.equal(prepared.version,'1');assert.deepEqual(prepared.profile,{output:'memory-extraction',retrieval:'evidence'});
 assert.equal(prepared.responseMode,'memory-extraction');assert.equal(prepared.skill?.id,'memory-strategy');assert.equal(prepared.skill?.version,'1.0.0');
 assert.equal(envelope.untrustedEvidence.length,seen.evidenceIds.length,'the pack adds no original target');
 const call=JSON.parse(readFileSync(delivered,'utf8').trim());
 assert.equal(call.request,seen.question);assert.equal(call.taskId,'extraction');assert.deepEqual(call.taskProfile,{output:'memory-extraction',retrieval:'evidence'});
 assert.equal(call.requiredSkill,'memory-strategy');assert.equal(call.procedure,prepared.skill.content);
 assert.equal(call.work.members.length,members(seen).length);assert.deepEqual(call.work.members.map((member:{key:string})=>member.key),['member_0','member_1']);
 assert.deepEqual(new Set(call.evidenceIds),new Set(seen.evidenceIds));assert.deepEqual(call.authorizedContextRanges.ranges.map((range:{memberRef?:string})=>range.memberRef),['member_0','member_1'],'the read catalog reuses exact target identities without adding targets');
 assert.deepEqual(done.batches[0].coverage!.map(member=>member.key),members(seen).map(member=>member.key),'the host validator restores and consumes the exact canonical target keys');
 assert.ok(done.batches[0].coverage!.every(member=>member.state==='no_candidates'&&member.memoryIds.length===0));
 assert.equal(f.reviews.length,1,'the pack cannot bypass independent review');assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,2);
});

test('a work package independently reviews every zero-candidate input and checkpoints exact ranges',async t=>{
 const f=await fixture(t),job=await f.create(),done=await f.pipeline.run(job.id);
 assert.equal(done.status,'completed');assert.equal(f.seen.length,1);assert.equal(f.reviews.length,1,'zero candidates require a fresh reviewer');
 assert.deepEqual(f.reviews[0].evidenceRanges,f.seen[0].evidenceRanges);
 assert.equal(done.batches[0].coverage!.length,4);assert.ok(done.batches[0].coverage!.every(member=>member.state==='no_candidates'&&member.memoryIds.length===0));
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,4);assert.equal((await f.memories.list()).length,0);
 await f.pipeline.run(job.id);assert.equal(f.reviews.length,1,'completed work never repeats reviewer or commit');
});

for(const phase of ['extract','review'] as const)test(`${phase} reports an inexact quote before coverage ownership and repairs only that phase`,async t=>{
 const f=await fixture(t,1);
 const generate=async(input:MemoryPipelineQuery)=>{
  const result=output(input,'generated-'+phase,true),invalid=JSON.parse(result.answer);
  invalid.memories[0].evidence[0].quote='I prefer the blue bowl.';
  const issue=await input.validateOutput!({...result,answer:JSON.stringify(invalid)});
  assert.equal(issue?.code,'quote_not_found');assert.match(issue!.feedback,/exact substring/);
  assert.match(issue!.feedback,/Candidate index: 0/);
  assert.equal((await f.memories.list()).length,0,'the rejected generation never publishes a memory');
  return result;
 };
 if(phase==='extract')f.setGenerate(generate);
 else {f.setGenerate(input=>output(input,'extract',true));f.setReview(async input=>generate(input));}
 const done=await f.pipeline.run((await f.create()).id);
 assert.equal(done.status,'completed');assert.equal(f.seen.length,1);assert.equal(f.reviews.length,1);
 assert.deepEqual(done.batches[0].validationFailures?.map(failure=>({code:failure.code,phase:failure.phase})),[{code:'quote_not_found',phase}]);
 assert.equal((await f.memories.list()).length,1);
});

test('a malformed package coverage envelope still receives coverage repair feedback while omitted coverage succeeds via sparse derivation',async t=>{
 const f=await fixture(t,1);
 f.setGenerate(async input=>{
  const result=output(input,'generated-coverage'),omitted=JSON.parse(result.answer);delete omitted.coverage;
  assert.equal(await input.validateOutput!({...result,answer:JSON.stringify(omitted)}),undefined);
  const invalid={...omitted,coverage:'not-an-array'};
  const issue=await input.validateOutput!({...result,answer:JSON.stringify(invalid)});
  assert.equal(issue?.code,'coverage');assert.match(issue!.feedback,/coverage/);
  return {...result,answer:JSON.stringify(omitted)};
 });
 const done=await f.pipeline.run((await f.create()).id);
 assert.equal(done.status,'completed');assert.equal(done.batches[0].validationFailures![0].code,'coverage');
});

for(const count of [1,4])test(`the Codex package path corrects ${count} rejected quotes in one repair before independent review`,async t=>{
 const f=await fixture(t,count),executable=join(f.directory,'generated-quote-codex.mjs'),delivered=join(f.directory,'quote-turns.ndjson');
 writeFileSync(join(f.directory,'auth.json'),JSON.stringify({OPENAI_API_KEY:'synthetic-unused-key'}),{mode:0o600});
 writeFileSync(executable,`#!${process.execPath}
// Protocol fixture only; the real native send gate has separate coverage.
if(process.argv[2]==='--mote-context-budget-version'){process.stdout.write('mote-context-budget-v1\\n');process.exit(0);}
import readline from 'node:readline';import {appendFileSync} from 'node:fs';
const threadId='generated-'+process.pid,send=value=>process.stdout.write(JSON.stringify(value)+'\\n'),corrected=new Set();let original;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 else if(m.method==='account/read')send({id:m.id,result:{account:{type:'apiKey'}}});
 else if(m.method==='thread/start')send({id:m.id,result:{thread:{id:threadId,model:null},model:m.params.model,serviceTier:m.params.serviceTier,approvalPolicy:'never',sandbox:{type:'readOnly'}}});
 else if(m.method==='turn/start'){
  const context=JSON.parse(m.params.input[0].text),repair=Boolean(context.validationError);original??=context;
  const work=original.untrustedTaskContext.memoryWork,review=Boolean(original.untrustedTaskContext.untrustedMemoryDraft);
  appendFileSync(${JSON.stringify(delivered)},JSON.stringify({threadId,repair,review,feedback:context.validationError})+'\\n');
  const memories=work.members.map((member,index)=>{
   if(review||context.location?.index===index||context.validationError?.includes('memories['+index+'].evidence[0]'))corrected.add(index);
   return {title:'Generated preference',statement:'The owner prefers a blue bowl ['+member.id+']',uncertainty:'One synthetic statement',admission:{layer:'memory',reason:'Explicit generated preference',scope:'Fixture only',attribution:'user'},evidenceIds:[member.id],evidence:[{id:member.id,quote:corrected.has(index)?'I prefer a blue bowl.':'I prefer the blue bowl.'}]};
  });
  const value={memories,coverage:work.members.map((member,index)=>({key:member.key,state:'checked',candidateIndexes:[index]})),...(work.workContract==='range-evaluation@1'?{}:{capacity:{saturated:false}})};
  send({id:m.id,result:{turn:{id:'generated-turn'}}});
  send({method:'item/completed',params:{threadId,item:{id:'generated-answer',type:'agentMessage',text:JSON.stringify({answer:JSON.stringify(value),citationIds:work.members.map(member=>member.id)})}}});
  send({method:'turn/completed',params:{threadId,turn:{status:'completed'}}});
 }
});
`,{mode:0o700});
 const agent=createAgent({reader:{search:async()=>[],timeline:async()=>({items:[],nextCursor:null}),evidence:async({ids})=>await f.memories.readEvidence(ids),devices:async()=>[],activity:async()=>({})},protocol:'codex-app-server',model:'generated-only',codex:{executable,home:f.directory},agentTimeoutMs:10000});t.after(()=>agent.close());
 f.setGenerate(input=>agent.query(input));f.setReview(async input=>agent.query(input));
 const done=await f.pipeline.run((await f.create()).id);assert.equal(done.status,'completed');
 const calls=readFileSync(delivered,'utf8').trim().split('\n').map(line=>JSON.parse(line));
 assert.equal(calls.length,3);assert.equal(calls[0].threadId,calls[1].threadId);assert.notEqual(calls[1].threadId,calls[2].threadId);
 assert.deepEqual(calls.map(call=>[call.repair,call.review]),[[false,false],[true,false],[false,true]]);
 assert.match(calls[1].feedback,/not an exact substring of the original evidence/);
 if(count===1)assert.match(calls[1].feedback,/Candidate index: 0/);
 else for(let index=0;index<count;index++)assert.ok(calls[1].feedback.includes('memories['+index+'].evidence[0]'));
 assert.equal(f.seen.length,1);assert.equal(f.reviews.length,1);assert.equal((await f.memories.list()).length,count);
 assert.deepEqual(done.batches[0].validationFailures?.map(failure=>failure.code),['quote_not_found']);
});

test('checked member links only its independently reviewed memories while other members have explicit zero results',async t=>{
 const f=await fixture(t);f.setGenerate(input=>output(input,'extract-candidate',true));const done=await f.pipeline.run((await f.create()).id);
 assert.equal(done.status,'completed');assert.equal((await f.memories.list()).length,1);assert.equal((await f.memories.get(done.memoryIds[0])).reviewReceipt?.decision,'independent');
 assert.deepEqual(done.batches[0].coverage!.find(member=>member.state==='checked')!.memoryIds,done.memoryIds);assert.equal(done.batches[0].coverage!.filter(member=>member.state==='no_candidates').length,3);
});

test('incomplete coverage remains unfinished without creating recursive packages',async t=>{
 const f=await fixture(t);f.setGenerate(input=>{const draft=output(input,'large',false,members(input).slice(0,2)),parsed=JSON.parse(draft.answer);parsed.coverage.push({key:'T03',state:'incomplete',reason:'Unread third target range'});return {...draft,answer:JSON.stringify(parsed)};});
 const done=await f.pipeline.run((await f.create()).id);assert.equal(done.status,'failed');assert.equal(done.batches.length,1);assert.ok(!done.batches[0].supersededBy);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);assert.equal((await f.memories.list()).length,0);
});

test('review timeout preserves the private package draft and retries only fresh independent review',async t=>{
 const f=await fixture(t);f.setReview(async()=>{throw new ProviderFailure({category:'permanent',code:'provider_timeout',retryAfterMs:0});});const job=await f.create(),failed=await f.pipeline.run(job.id);
 assert.equal(failed.status,'failed');assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);assert.equal((await f.store.db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND revision='extract'"))!.n,1);
 f.setReview(async(_input,draft)=>({...draft,runId:'new-review'}));const done=await f.pipeline.retry(job.id);assert.equal(done.status,'completed');assert.equal(f.seen.length,1);assert.equal(f.reviews.length,2);
});

test('unresolved context stays visible without granting another original or publishing a candidate',async t=>{
 const f=await fixture(t,1);f.setGenerate(input=>{const result=output(input,'needs-context');const parsed=JSON.parse(result.answer);parsed.coverage[0]={key:members(input)[0].key,state:'needs_context',candidateIndexes:[],reason:'Requires explicitly authorized earlier context',contextRefs:['material:unread']};return {...result,answer:JSON.stringify(parsed)};});
 const done=await f.pipeline.run((await f.create()).id);assert.equal(done.status,'waiting_for_input');assert.equal(done.errorCode,'memory_context_required');assert.equal(done.batches[0].coverage![0].state,'needs_context');assert.deepEqual(done.batches[0].coverage![0].contextRefs,['material:unread']);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);assert.equal((await f.memories.list()).length,0);assert.deepEqual(f.reviews[0].evidenceIds,f.ids);
});

test('a revised input fences the entire old package without a candidate capacity',async t=>{
 const f=await fixture(t);const job=await f.create();assert.equal(((await f.pipeline.get(job.id)).workPackage?.id),'synthetic-package');
 f.setGenerate(input=>{assert.equal((input.taskContext!.memoryWork as {maxCandidates?:number}).maxCandidates,undefined);return output(input,'old',false);});
 f.setReview(async(_input,draft)=>{await f.sources.upsert('generated',{externalId:'1',revision:'2',text:'A corrected generated preference.',observedAt:'2026-09-02T00:00:00Z',kind:'file',layer:'original'});return {...draft,runId:'changed-review'};});
 const done=await f.pipeline.run(job.id);assert.equal(done.status,'superseded');assert.equal(done.batches[0].status,'superseded');assert.equal(done.batches[0].errorCode,'evidence_changed');assert.ok(done.batches[0].coverage!.every(member=>member.state==='stale'));assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});

for(const broken of ['json','coverage','quote'] as const)test(`invalid ${broken} reviewer output repairs only review and preserves the validated draft`,async t=>{
 const f=await fixture(t);let attempts=0;
 f.setReview(async(input,draft)=>{
  attempts++;
  if(attempts>1){
   assert.ok(input.memoryReviewRepair);
   assert.equal(draft.runId,'extract');
   return {...draft,runId:'repaired-review'};
  }
  const invalid={...(broken==='quote'?output(input,'invalid-review',true):draft),runId:'invalid-review'};
  if(broken==='json')invalid.answer='invalid json';
  else{
   const value=JSON.parse(invalid.answer);
   if(broken==='coverage')value.coverage[0].key='foreign-member';
   else value.memories[0].evidence[0].quote='Invented quote';
   invalid.answer=JSON.stringify(value);
  }
  const issue=await input.validateOutput!(invalid);
  assert.ok(issue instanceof MemoryOutputValidationError);
  // The agent normally repairs in-session. A capacity rejection of that
  // repair grants one fresh review of the same validated extraction.
  issue.cause=new ProviderFailure({category:'permanent',code:'processing_limit'});
  throw issue;
 });
 const done=await f.pipeline.run((await f.create()).id);assert.equal(done.status,'completed');assert.equal(f.seen.length,1);assert.equal(f.reviews.length,2);assert.equal(done.batches[0].reviewReceipt?.draftRunId,'extract');assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,4);
 assert.deepEqual(done.batches[0].validationFailures?.map(failure=>({phase:failure.phase,runId:failure.runId})),[{phase:'review',runId:'invalid-review'}],'one invalid reviewer response records one reviewer failure, never a failure on the valid draft');
});

for(const variant of ['valid','sparse','incomplete'] as const)test(`Coding candidate reuse consumes complete and sparse artifacts while skipping incomplete: ${variant}`,async t=>{
 const f=await fixture(t,1);
 f.setUnderstand(async preparation=>{
  const member=preparation.memoryWork!.members[0];
  const coverage=variant==='sparse'?[]:variant==='incomplete'?[{key:'T01',state:'incomplete',candidateIndexes:[],reason:'Unread range'}]:[{key:member.key,state:'no_candidates',candidateIndexes:[]}];
  const artifact=await f.store.archive.save('3'.repeat(64),'generated-coding-'+variant,'1'.repeat(64),{kind:'semantic',text:'Generated interpretation',metadata:{productsVersion:3,workContract:'range-evaluation@1',generationContract:preparation.generationContract,complete:true,runId:'authentic-understanding-run',memoryCandidates:[],memoryCoverage:coverage,evidenceRanges:preparation.ranges}},f.inputs,'generated-only','1','2'.repeat(64));
  return [{id:artifact.id,revision:artifact.revision}];
 });
 const done=await f.pipeline.run((await f.create()).id);assert.equal(done.status,'completed');assert.equal(f.seen.length,variant==='incomplete'?1:0);assert.equal(f.reviews.length,1);assert.equal(done.batches[0].reviewReceipt?.draftRunId,variant==='incomplete'?'extract':'authentic-understanding-run');
});

for(const variant of ['selected','legacy-products','legacy-contract','incomplete'] as const)test(`range evaluation reuses only a product carrying its frozen assessment contract: ${variant}`,async t=>{
 const f=await fixture(t,1);
 f.setUnderstand(async preparation=>{
  assert.equal(preparation.memoryWork!.workContract,'range-evaluation@1');const member=preparation.memoryWork!.members[0],coverage=[{key:member.key,state:variant==='incomplete'?'incomplete':'no_candidates',candidateIndexes:[],...(variant==='incomplete'?{reason:'Generated producer did not assess all supplied input'}:{})}];
  const metadata={productsVersion:variant==='legacy-products'?2:3,...(variant==='legacy-contract'?{}:{workContract:'range-evaluation@1'}),generationContract:preparation.generationContract,complete:true,runId:'generated-selected-understanding',memoryCandidates:[],memoryCoverage:coverage,evidenceRanges:preparation.ranges};
  const artifact=await f.store.archive.save('3'.repeat(64),'generated-selected-'+variant,'1'.repeat(64),{kind:'semantic',text:'Generated navigation',metadata},f.inputs,'generated-only','1','2'.repeat(64));return [{id:artifact.id,revision:artifact.revision}];
 });
 const job=await f.pipeline.create({evidenceIds:f.ids,workPackage:{id:'generated-selected-reuse',goal:'Assess the generated target',instruction:'Select useful context after complete range assessment'}}),done=await f.pipeline.run(job.id);
 assert.equal(done.status,'completed');assert.equal(f.seen.length,variant==='selected'?0:1);assert.equal(f.reviews.length,1);assert.equal(done.batches[0].reviewReceipt?.draftRunId,variant==='selected'?'generated-selected-understanding':'extract');
});

test('compatible reviewers reuse a complete draft when transport target ordering changes',async t=>{
 const f=await fixture(t,2,2),common={contextTime:'2026-10-01T00:00:00Z',workPackage:{id:'generated-order',goal:'Inspect each selected original independently',instruction:'Preserve each original context and attribution'}},current=f.pipeline.strategies.resolve({id:'mote.personal-memory',version:'5'}).binding,review={id:'generated.order-review',version:'1'};
 f.pipeline.strategies.registerReview({...review,input:'memory-candidates@1',output:'memory-candidates@1',permissions:['evidence.read'],policy:'Generated independent ordering reviewer'});
 const sibling={id:'generated.order-memory',version:'1'};
 f.pipeline.strategies.registerRecipe({...sibling,workContract:'range-evaluation@1',extract:{id:current.extract.id,version:current.extract.version},review:{id:review.id,version:review.version}});
 // Active reviewers hold exclusive evidence grants and completed jobs
 // purge their drafts. Queue the second reviewer during the first, then
 // release its grant with a retryable review failure, retaining extraction.
 const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 f.setReview(async(_input,draft)=>{
  const reviewer=f.reviews.length;
  if(reviewer===1){
   entered.resolve();await release.promise;
   throw new ProviderFailure({category:'permanent',code:'provider_timeout',retryAfterMs:0});
  }
  return {...draft,runId:'independent-review-'+reviewer};
 });
 const first=await f.pipeline.create({...common,evidenceIds:f.ids,recipes:[{id:'mote.personal-memory',version:'5'}]});
 const running=f.pipeline.run(first.id);
 await Promise.race([entered.promise,running.then(()=>assert.fail('First review never entered'))]);
 const second=await f.pipeline.create({...common,evidenceIds:[...f.ids].reverse(),recipes:[sibling]});
 const reviewing=f.pipeline.run(second.id);
 try{
  const deadline=Date.now()+5000;
  let queued;
  do{
   queued=await f.store.db.get("SELECT state,attempts FROM jobs WHERE kind='memory.batch' AND operation_id=$1",['memory:'+second.id]);
   if(!queued)await new Promise<void>(resolve=>setImmediate(resolve));
  }while(!queued&&Date.now()<deadline);
  assert.deepEqual(queued,{state:'waiting',attempts:0});
  assert.equal(f.reviews.length,1);
 }finally{release.resolve();}
 const failed=await running;
 assert.equal(failed.status,'failed');
 assert.equal(failed.batches[0].phase,'review');
 const done=await reviewing;
 assert.equal(done.status,'completed');
 assert.equal(done.batches[0].reviewReceipt?.reviewRunId,'independent-review-2');
 const completed=await f.pipeline.retry(first.id);
 assert.equal(completed.status,'completed');
 assert.equal(completed.batches[0].reviewReceipt?.reviewRunId,'independent-review-3');
 assert.equal(f.seen.length,1,'transport order does not change an otherwise exact generation contract');
 assert.equal(f.reviews.length,3,'one interrupted and two independent completed reviews');
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_phase_drafts'))!.n,0);
});

test('generationContract stays stable across prompt wording, model overrides and minor strategy versions while isolating major versions',async t=>{
 const f=await fixture(t,1),review={id:'generated.contract-review',version:'1'};
 f.pipeline.strategies.registerReview({...review,input:'memory-candidates@1',output:'memory-candidates@1',permissions:['evidence.read'],policy:'Generated contract reviewer'});
 for(const [version,prompt] of [['1.0','Extract owner facts v1.0'],['1.1','Extract owner facts v1.1 with tweaked wording'],['2.0','Extract owner facts v2.0 breaking contract']] as const){
  f.pipeline.strategies.registerExtraction({id:'generated.contract-extract',version,input:'memory-evidence@1',output:'memory-candidates@1',permissions:['evidence.read'],prompt});
  f.pipeline.strategies.registerRecipe({id:'generated.contract-recipe',version,workContract:'range-evaluation@1',extract:{id:'generated.contract-extract',version},review});
 }
 const seenContracts:string[]=[];
 f.setUnderstand(async preparation=>{seenContracts.push(preparation.generationContract);return undefined;});
 const first=await f.pipeline.create({evidenceIds:f.ids,contextTime:'2026-10-01T00:00:00Z',recipes:[{id:'generated.contract-recipe',version:'1.0'}],modelOverride:'model-alpha',timeZone:'UTC',workPackage:{id:'pkg-1',goal:'Goal A',instruction:'Instruction A'}});
 const second=await f.pipeline.create({evidenceIds:f.ids,contextTime:'2026-10-01T00:00:00Z',recipes:[{id:'generated.contract-recipe',version:'1.1'}],modelOverride:'model-beta',timeZone:'Asia/Tokyo',workPackage:{id:'pkg-2',goal:'Goal B',instruction:'Instruction B'}});
 const major=await f.pipeline.create({evidenceIds:f.ids,contextTime:'2026-10-01T00:00:00Z',recipes:[{id:'generated.contract-recipe',version:'2.0'}],modelOverride:'model-beta'});
 for(const job of [first,second,major])assert.equal((await f.pipeline.run(job.id)).status,'completed');
 assert.equal(seenContracts.length,3);
 assert.equal(seenContracts[0],seenContracts[1],'minor prompt tweaks, model switches and workPackage wording share the same generationContract');
 assert.notEqual(seenContracts[0],seenContracts[2],'a major extraction strategy version bump isolates generationContract');
});

for(const count of [1,4])test(`actual provider context rejection for ${count} target members stays terminal without splitting`,async t=>{
 const f=await fixture(t,count);f.setGenerate(()=>{throw new ProviderFailure({category:'permanent',code:'processing_limit'});});
 const done=await f.pipeline.run((await f.create()).id);assert.equal(done.status,'failed');assert.equal(done.batches.length,1);assert.equal(done.batches[0].errorCode,'processing_limit');assert.equal(done.batches[0].attempts,1);assert.equal(f.reviews.length,0);assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});

test('schema and coverage repair identify exact host fields without leaking rejected values',async t=>{
 const f=await fixture(t,2);f.setGenerate(async input=>{
  const valid=output(input,'generated-contract',true),draft=JSON.parse(valid.answer);draft.memories[0].evidence[0].id='generated-invalid-id-do-not-echo';
  let issue=await input.validateOutput!({...valid,answer:JSON.stringify(draft)});assert.equal(issue?.code,'schema');assert.match(issue!.feedback,/memories\[0\]\.evidence\[0\]\.id/);assert.match(issue!.feedback,/coverage/i);assert.ok(!issue!.feedback.includes('generated-invalid-id-do-not-echo'));
  draft.memories[0].evidence[0].id=members(input)[0].id;draft.coverage='not-an-array';issue=await input.validateOutput!({...valid,answer:JSON.stringify(draft)});assert.equal(issue?.code,'coverage');assert.match(issue!.feedback,/Host field: coverage/);assert.match(issue!.feedback,/needs_owner_input/);
  const bad=JSON.parse(valid.answer);bad.coverage[1].key+='a';issue=await input.validateOutput!({...valid,answer:JSON.stringify(bad)});assert.match(issue!.feedback,/coverage\[1\]\.key/);return valid;
 });const done=await f.pipeline.run((await f.create()).id);assert.equal(done.status,'completed');assert.equal(f.reviews.length,1);
});
