import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {CODING_DIALOGUE_SCHEMA_VERSION,type CodingMessageSpan} from '@mote/shared';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgentResponseError,buildEvidenceAnchorsFromRanges,expandEvidenceAnchors,type QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {ARTIFACT_OUTPUT_TEXT_MAX_CHARS} from '../src/evidence-archive.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MaterialStore,materialId,type MaterialReadPage} from '../src/materials.js';
import {MemoryStore,MemoryOutputValidationError} from '../src/memory.js';
import {unresolvedOwnerSpeech} from '../src/memory-attribution-proof.js';
import {UsageLedger} from '../src/usage.js';
import {parseSemanticProducts} from '../src/semantic-extraction.js';
import {conversationProductText,conversationUnderstandingProcessor,type ConversationUnderstandingOptions,type ConversationValidationFailureEvent} from '../src/conversation-understanding.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';
import {failureContext} from '../src/execution-failures.js';

const userTime='2099-01-01T10:00:00Z',assistantTime='2099-01-01T10:06:00Z';
const user=`## user · Recorded: ${userTime}\n\nGenerated fixture: Keep the monorepo and release each client independently.\n\n`;
const assistant=`## assistant · Recorded: ${assistantTime}\n\nGenerated fixture: PR #123 is ready; automatic tests passed. Device checks are still pending.\n\n`;
const body=user+assistant+'Generated unselected original remains searchable.';
const config={owner:'models' as const,fingerprint:'a'.repeat(64),revision:1,profileId:'generated',provider:'openai',model:'fixture',configured:true};
async function fixture(t:TestContext,originalBody=body,codingMessages?:CodingMessageSpan[]){
 const dir=mkdtempSync(join(tmpdir(),'mote-conversation-understanding-')),store=await openTestStore(dir),materials=new MaterialStore(store);
 t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 const id='00000000-0000-4000-8000-000000000123';
 await store.ingest({id,deviceId:'fixture',deviceName:'Generated',platform:'import',source:'message',capturedAt:'2026-01-01T00:00:00Z',durationMs:0,ocrText:'Generated source membership'});
 const material=await materials.publish({id:materialId('fixture','conversation'),kind:'mote.coding-session',schemaVersion:CODING_DIALOGUE_SCHEMA_VERSION,title:'Generated session',
  origin:{sourceId:'fixture',externalId:'conversation',deviceId:'fixture',provider:'codex',projectKey:'generated-project',projectIdentity:'workspace',sessionId:'generated-session'},
  blocks:[{id:'section-0',kind:'text',format:'markdown-fragment',text:originalBody,memberIds:['source'],...(codingMessages?{locator:{codingMessages}}:{})}],members:[{id:'source',kind:'capture',ref:'capture:'+id}],
  coverage:{state:'complete'},artifacts:[{key:'conversation',state:'ready'}],fidelity:{state:'derived',limitations:['metadata_projected','tools_excluded']},retention:{original:'retained',policy:'keep'}});
 const anchor=(await materials.evidenceIds(material.ref))[0],records=await materials.evidence([anchor]);
 // Preserve the host read fields on versions predating the read-span extension.
 const page=async (offset=0,length=12000):Promise<MaterialReadPage>=>{const read=await materials.read(material.ref,{offset,length});return {...read,spans:read.spans.map(span=>({...span,evidenceId:anchor,evidenceOffset:offset}))};};
 const memories=new MemoryStore(store,async ids=>[...await store.evidence(ids),...await materials.evidence(ids)],async id=>await store.isCurrentEvidence(id)||await materials.isCurrentEvidence(id));
 const resolveEvidence:ConversationUnderstandingOptions['resolveEvidence']=async read=>({records,ranges:[{id:anchor,offset:read.textRange.offset,length:read.text.length}]});
 return {store,materials,memories,anchor,records,page,resolveEvidence};
}
function claim(id:string,quote:string,overrides:Record<string,unknown>={}){
 return {statement:'Generated owner requests independent client releases',actor:'user',status:'request',basis:'direct_expression',sourceTime:userTime,uncertainty:'Generated project only',evidence:[{id,quote}],...overrides};
}
function products(id:string,memory=true){
 return {summary:'Generated monorepo release work; assistant reports tests passed and device checks pending',evidence:[{id,quote:user}],
  workRecords:[{title:'Generated independent releases',requirements:[claim(id,user)],constraints:[],decisions:[],
   results:[claim(id,assistant,{statement:'Assistant reports automatic tests passed',actor:'assistant',status:'reported_outcome',basis:'assistant_reported',sourceTime:assistantTime})],
   validation:[claim(id,assistant,{statement:'Device checks are pending',actor:'assistant',status:'unknown',basis:'assistant_reported',sourceTime:assistantTime})],
   openItems:[],artifactRefs:[claim(id,assistant,{ref:'PR #123',statement:'Assistant reports PR #123 is ready',actor:'assistant',status:'reported_outcome',basis:'assistant_reported',sourceTime:assistantTime})]}],
  events:[claim(id,user,{statement:'Owner requested independent client releases'})],
  memoryCandidates:memory?[{domain:'personal',title:'Generated release requirement',statement:`The owner requested independent client releases in the generated project [${id}]`,uncertainty:'Project only',admission:{layer:'memory',reason:'Explicit project constraint for later work',scope:'Generated project only',attribution:'user'},evidenceIds:[id],evidence:[{id,quote:user}]}]:[],actionCues:[]};
}
function timedProducts(id:string,quote:string,sourceTime:string){
 const output=products(id,false),entry=claim(id,quote,{sourceTime});
 output.evidence=[{id,quote}];output.events=[entry];
 output.workRecords=[{...output.workRecords[0],requirements:[entry],results:[],validation:[],artifactRefs:[]}];
 return output;
}
function result(id:string,output:unknown):QueryResult{return {answer:JSON.stringify(output),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:user}],trace:[],runId:'generated-understanding'};}
function processor(f:Awaited<ReturnType<typeof fixture>>,query:(input:QueryInput)=>Promise<QueryResult>,overrides:Partial<ConversationUnderstandingOptions>={}){
 return conversationUnderstandingProcessor({memories:f.memories,usage:new UsageLedger(f.store),resolveEvidence:f.resolveEvidence,selection:()=>config,query,...overrides});
}
function input(page:MaterialReadPage){return {observations:[],materials:[page],artifacts:[],config:{modelFingerprint:config.fingerprint,
 processingMaterialInputs:[{materialId:page.material.id,required:['conversation'],fingerprint:'c'.repeat(64),evidenceIds:page.spans.map(span=>(span as typeof span&{evidenceId:string}).evidenceId)}]},signal:new AbortController().signal};}

test('one restricted interpretation supplies grounded work, source-timed events and uncommitted memory candidates',async t=>{
 const f=await fixture(t);let calls=0;
 const outputs=await processor(f,async query=>{
  calls++;assert.equal(query.executionLane,'background');assert.equal(query.modelOverride,'fixture');assert.deepEqual(query.evidenceIds,[f.anchor]);
  assert.deepEqual(query.evidenceRanges,[{id:f.anchor,offset:0,length:body.length}]);assert.match(query.question,/Assistant claims of tests passing/);
  const response=result(f.anchor,products(f.anchor));assert.equal(await query.validateOutput!(response),undefined);return response;
 }).process(input(await f.page()));
 assert.equal(calls,1);assert.equal((await f.memories.list()).length,0);const metadata=outputs[0].metadata;
 assert.equal(metadata.productsVersion,1);assert.equal(metadata.complete,true);assert.equal((metadata.memoryCandidates as unknown[]).length,1);
 const event=(metadata.events as ReturnType<typeof products>['events'])[0];assert.equal(event.sourceTime,userTime);assert.equal('occurredAt' in event,false);
 const work=(metadata.workRecords as ReturnType<typeof products>['workRecords'])[0];assert.equal(work.results[0].basis,'assistant_reported');assert.equal(work.results[0].status,'reported_outcome');
 assert.deepEqual(metadata.evidenceRanges,[{id:f.anchor,offset:0,length:body.length}]);
 assert.ok((metadata.supportRanges as {length:number}[]).reduce((sum,range)=>sum+range.length,0)<body.length);
 const coverage=metadata.coverage as {scope:string;ranges:{offset:number;length:number}[]};assert.equal(coverage.scope,'bounded-conversation');assert.equal(coverage.ranges[0].length,body.length);
});

test('no candidates is valid and still preserves full bounded input coverage for downstream reuse',async t=>{
 const f=await fixture(t),outputs=await processor(f,async()=>result(f.anchor,products(f.anchor,false))).process(input(await f.page()));
 assert.deepEqual(outputs[0].metadata.memoryCandidates,[]);assert.deepEqual(outputs[0].metadata.evidenceRanges,[{id:f.anchor,offset:0,length:body.length}]);assert.equal((await f.memories.list()).length,0);
});

test('source times accept equivalent ISO instants in exact quoted support without changing the reported representation',async t=>{
 for(const fraction of ['123','123000000001']){
 const originalTime=`2099-01-01T10:00:00.${fraction}Z`,original=`## user · Recorded: ${originalTime}\n\nGenerated owner requests independent client releases.\n`,f=await fixture(t,original);
 for(const time of [`2099-01-01T10:00:00.${fraction}+00:00`,`2099-01-01T18:00:00.${fraction}+08:00`,`2099-01-01T10:00:00.${fraction}000000Z`]){
  const response=result(f.anchor,timedProducts(f.anchor,original,time));
  const output=await processor(f,async request=>{assert.equal(await request.validateOutput!(response),undefined);return response;}).process(input(await f.page()));
  assert.equal((output[0].metadata.events as {sourceTime:string}[])[0].sourceTime,time);
  assert.equal((output[0].metadata.workRecords as {requirements:{sourceTime:string}[]}[])[0].requirements[0].sourceTime,time);
 }
 }
});

test('source times accept an equivalent explicit recordedAt but never observation, receipt or occurrence metadata',async t=>{
 const original='Generated owner requests independent client releases.',f=await fixture(t,original),record=f.records[0];
 const recorded='2099-01-01T18:00:00.123+08:00',reported='2099-01-01T10:00:00.123Z';
 record.provenance!.document={...record.provenance!.document,recordedAt:recorded};
 const response=result(f.anchor,timedProducts(f.anchor,original,reported)),outputs=await processor(f,async()=>response).process(input(await f.page()));
 assert.equal((outputs[0].metadata.events as {sourceTime:string}[])[0].sourceTime,reported);
 delete record.provenance!.document.recordedAt;
 record.capturedAt=recorded;record.receivedAt=recorded;record.provenance!.document.occurredAt=recorded;
 await assert.rejects(processor(f,async()=>response).process(input(await f.page())),{category:'permanent',message:'invalid_model_output'});
});

test('source-time normalization rejects any different instant and does not borrow unquoted message headers',async t=>{
 const originalTime='2099-01-01T10:00:00.123Z',body='Generated owner requests independent client releases.',original=`## user · Recorded: ${originalTime}\n\n${body}\n`,f=await fixture(t,original);
 for(const time of ['2099-01-01T10:00:00.123000001Z','2099-01-01T10:00:00.123000000001Z','2099-01-01T10:00:00.124Z','2099-01-01T10:00:00.123+08:00']){
  await assert.rejects(processor(f,async()=>result(f.anchor,timedProducts(f.anchor,original,time))).process(input(await f.page())),{category:'permanent',message:'invalid_model_output'});
 }
 await assert.rejects(processor(f,async()=>result(f.anchor,timedProducts(f.anchor,body,originalTime))).process(input(await f.page())),{category:'permanent',message:'invalid_model_output'});
});

test('Coding repair distinguishes missing citations, unknown originals, ambiguous quotes and wrong offsets by evidence path',async t=>{
 const f=await fixture(t),valid=products(f.anchor);
 const fabricated='Generated private fabricated support',unknown='00000000-0000-4000-8000-000000000456';
 const artifacts=await processor(f,async request=>{
  const invalid=structuredClone(valid);
  invalid.evidence[0].quote='Generated fixture:'; // Appears in both messages.
  invalid.events[0].evidence[0].id=unknown;
  Object.assign(invalid.workRecords[0].results[0].evidence[0],{offset:0});
  invalid.memoryCandidates[0].evidence[0].quote=fabricated;
  const quotes=await request.validateOutput!(result(f.anchor,invalid));
  assert.equal(quotes?.code,'conversation_products');
  assert.match(quotes.feedback,/evidence\[0\]\.quote.*multiple authorized positions/i);
  assert.match(quotes.feedback,/events\[0\]\.evidence\[0\]\.id.*supplied original/i);
  assert.match(quotes.feedback,/workRecords\[0\]\.results\[0\]\.evidence\[0\]\.offset.*UTF-16/);
  assert.match(quotes.feedback,/memoryCandidates\[0\]\.evidence\[0\]\.quote.*exact substring/i);
  assert.ok(!quotes.feedback.includes(unknown)&&!quotes.feedback.includes(fabricated)&&!quotes.feedback.includes(f.anchor));
  const uncited=await request.validateOutput!({...result(f.anchor,valid),citations:[]});
  assert.equal(uncited?.code,'conversation_products');
  assert.match(uncited.feedback,/events\[0\]\.evidence\[0\]\.id.*authorized originals/);
  assert.equal(await request.validateOutput!(result(f.anchor,valid)),undefined);
  return result(f.anchor,valid);
 }).process(input(await f.page()));
 assert.equal(artifacts.length,1);assert.equal((await f.memories.list()).length,0);
});

test('only an isolated oversized summary list offers evidence selection; incomplete artifact references request their full claim',async t=>{
 const f=await fixture(t),valid=products(f.anchor);
 const oversized={...valid,evidence:Array.from({length:65},()=>valid.evidence[0])};
 const incompleteWork=[{...valid.workRecords[0],artifactRefs:[{ref:'PR #123'}]}];
 await processor(f,async request=>{
  const check=(value:unknown)=>request.validateOutput!(result(f.anchor,value));
  const rejected=await check(oversized);
  assert.equal(rejected?.memoryRepair?.section,'evidence');
  assert.equal(rejected.memoryRepair.maxItems,64);
  assert.match(rejected.feedback,/nested|their own supporting quotes/);
  assert.equal(await check({...valid,evidence:oversized.evidence.slice(0,64)}),undefined);
  for(const value of [{...valid,workRecords:incompleteWork},{...oversized,workRecords:incompleteWork}]){
   const issue=await check(value);assert.ok(issue);assert.equal(issue.memoryRepair,undefined);
   assert.match(issue.feedback,/workRecords\[0\]\.artifactRefs\[0\] requires a complete claim with statement/);
   assert.ok(!issue.feedback.includes('PR #123'));
  }
  return result(f.anchor,valid);
 }).process(input(await f.page()));
});

test('episode schema failures expose the exact candidate and host rule in repairs and terminal receipts',async t=>{
 const f=await fixture(t),valid=products(f.anchor),candidate=valid.memoryCandidates[0];
 const changes=[
  {value:{admission:undefined},field:'admission',rule:'missing_admission_or_evidence'},
  {value:{evidence:undefined},field:'evidence',rule:'missing_admission_or_evidence'},
  {value:{contextPriority:'standing',admission:{...candidate.admission,layer:'observation'}},field:'contextPriority',rule:'standing_observation'},
  {value:{validFrom:assistantTime,validUntil:userTime},field:'validUntil',rule:'reversed_validity'},
  {value:{domain:'coding',coding:{kind:'decision',scope:'shared',applicability:'Generated only',validation:'observed'}},field:'coding.scope',rule:'invalid_shared_kind'},
 ];
 for(const {value,field,rule} of changes){
  const invalid=result(f.anchor,{...valid,memoryCandidates:[candidate,{...candidate,...value}]});
  let feedback='';
  await assert.rejects(processor(f,async request=>{
   feedback=(await request.validateOutput!(invalid))?.feedback??'';
   throw new AgentResponseError('Generated terminal failure','host_validation');
  }).process(input(await f.page())),error=>{
   const receipt=failureContext(error);assert.equal(receipt.causeCode,'schema',field);
   assert.ok(receipt.errorDetail?.includes('fieldPath=memoryCandidates[1].'+field),receipt.errorDetail);
   assert.ok(receipt.errorDetail.includes('problem='+rule)&&receipt.errorDetail.includes('candidateIndex=1'));
   return true;
  });
  assert.ok(feedback.includes('memoryCandidates[1].'+field)&&feedback.includes(rule));
  assert.ok(!feedback.includes(candidate.statement));
 }
 assert.equal((await f.memories.list()).length,0);
});

test('source-time repair identifies every affected claim and keeps valid times and exact original evidence',async t=>{
 const f=await fixture(t),output=products(f.anchor,false);
 const bodyQuote='Keep the monorepo and release each client independently.';
 const unsupported=[output.events[0],output.workRecords[0].requirements[0]];
 for(const claim of unsupported)claim.evidence=[{id:f.anchor,quote:bodyQuote}];
 await assert.rejects(processor(f,async()=>result(f.anchor,output)).process(input(await f.page())),error=>{
  const receipt=failureContext(error);assert.equal(receipt.causeCode,'unsupported_source_time');
  assert.match(receipt.errorDetail!,/events\[0\]\.sourceTime/);assert.match(receipt.errorDetail!,/responseBytes=/);
  assert.ok(!receipt.errorDetail!.includes(bodyQuote));return true;
 });
 const artifacts=await processor(f,async request=>{
  const rejected=await request.validateOutput!(result(f.anchor,output));
  assert.equal(rejected?.code,'conversation_products');
  assert.ok(rejected.feedback.includes('{"events":[0],"workRecords[0].requirements":[0]}'));
  assert.match(rejected.feedback,/sourceTime to JSON null/);assert.ok(!rejected.feedback.includes(bodyQuote));
  Object.assign(output.events[0],{sourceTime:null});
  output.workRecords[0].requirements[0].evidence.push({id:f.anchor,quote:'## user · Recorded: '+userTime});
  const corrected=result(f.anchor,output);assert.equal(await request.validateOutput!(corrected),undefined);return corrected;
 }).process(input(await f.page()));
 const saved=artifacts[0].metadata as ReturnType<typeof products>;
 assert.equal(saved.events[0].sourceTime,null);assert.equal(saved.events[0].evidence[0].quote,bodyQuote);
 assert.equal(saved.workRecords[0].requirements[0].sourceTime,userTime);
 assert.equal(saved.workRecords[0].results[0].sourceTime,assistantTime);
});

test('assistant reports cannot be promoted to confirmed outcomes or owner confirmation in work or events',async t=>{
 const f=await fixture(t);
 for(const product of ['work','event'] as const)for(const change of [{status:'confirmed_outcome'},{basis:'user_confirmed'}]){
  const output=products(f.anchor,false),report=output.workRecords[0].results[0];
  Object.assign(report,change);
  if(product==='event'){output.events=[report];output.workRecords=[];}
  await assert.rejects(processor(f,async request=>{
   const response=result(f.anchor,output),rejection=await request.validateOutput!(response);
   assert.equal(rejection?.code,'conversation_products');assert.match(rejection!.feedback,/assistant.*report/i);
   return response;
  }).process(input(await f.page())),{category:'permanent',message:'invalid_model_output'});
 }
 assert.equal((await f.memories.list()).length,0);
});

test('partial pages forbid quotes from the unsupplied beginning, preserve absolute offsets and allow unknown source time',async t=>{
 const f=await fixture(t),page=await f.page(user.length,assistant.length),valid=products(f.anchor,false);
 valid.evidence=[{id:f.anchor,quote:assistant}];valid.workRecords=[];
 valid.events=[claim(f.anchor,assistant,{sourceTime:null,actor:'assistant',status:'reported_outcome',basis:'assistant_reported'})] as typeof valid.events;
 const outputs=await processor(f,async()=>result(f.anchor,valid)).process(input(page));
 assert.deepEqual(outputs[0].metadata.evidenceRanges,[{id:f.anchor,offset:user.length,length:assistant.length}]);
 assert.equal((outputs[0].metadata.events as {evidence:{offset:number}[]}[])[0].evidence[0].offset,user.length);
 await assert.rejects(processor(f,async()=>result(f.anchor,products(f.anchor,false))).process(input(page)),{category:'permanent',message:'invalid_model_output'});
});

test('fabricated times and uncited or incomplete claims are rejected while single ungrounded artifactRefs are cleanly dropped',async t=>{
 const f=await fixture(t);
 for(const mutate of [
  (value:ReturnType<typeof products>)=>{value.events[0].sourceTime='2099-02-01T10:00:00Z';},
  (value:ReturnType<typeof products>)=>{delete (value.events[0] as Partial<typeof value.events[0]>).actor;},
 ]){const value=products(f.anchor);mutate(value);await assert.rejects(processor(f,async()=>result(f.anchor,value)).process(input(await f.page())));}
 await assert.rejects(processor(f,async()=>({...result(f.anchor,products(f.anchor)),citations:[]})).process(input(await f.page())),{category:'permanent',message:'invalid_model_output'});
 assert.equal((await f.memories.list()).length,0);

 // Single ungrounded artifactRef is dropped instead of failing the whole conversation batch.
 const withBadRef=products(f.anchor);
 withBadRef.workRecords[0].artifactRefs[0].ref='PR #999';
 const outputs=await processor(f,async()=>result(f.anchor,withBadRef)).process(input(await f.page()));
 assert.equal((outputs[0].metadata.workRecords as {artifactRefs:unknown[]}[])[0].artifactRefs.length,0);
});

test('failed conversation validation retains the final safe field and run through the real processing commit boundary',async t=>{
 const f=await fixture(t),runtime=new ProcessingRuntime(f.store,[],{},Date.now,undefined,f.materials,testScope(t));t.after(()=>runtime.close());
 const generated=processor(f,async request=>{
  const output=products(f.anchor,false);
  output.summary='Generated private summary must never be retained in a failure receipt';
  delete (output.workRecords[0].results[0] as Partial<typeof output.workRecords[0]['results'][0]>).status;
  const response=result(f.anchor,output),issue=await request.validateOutput!(response);
  assert.equal(issue?.code,'conversation_products');
  throw new AgentResponseError('Generated private provider feedback and bearer credential','host_validation');
 });
 runtime.registry.register(generated);
 const id=(await runtime.enqueue([{name:'understand',processor:generated.id,materialInputs:[{ref:(await f.page()).material.ref,offset:0,length:body.length}],config:input(await f.page()).config}])).understand;
 await runtime.engine.drain([id]);
 const receipt=(await runtime.engine.failure(id))!;
 assert.equal((await runtime.engine.get(id))?.state,'failed');assert.equal(receipt.code,'invalid_model_output');assert.equal(receipt.causeCode,'schema');assert.equal(receipt.runId,'generated-understanding');
 assert.equal(receipt.errorName,'ZodError');assert.match(receipt.errorDetail!,/workRecords\[0\]\.results\[0\]\.status/);assert.match(receipt.errorDetail!,/missing_required_field/);
 assert.doesNotMatch(JSON.stringify(receipt),/private|provider feedback|bearer|credential/);
 assert.equal((await f.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='ctx_artifact'"))!.n,0);assert.equal((await f.memories.list()).length,0);
});

test('conversation failure context keeps the final rejection and excludes model-authored keys, quotes and provider prose',async t=>{
 const f=await fixture(t);
 for(const final of ['schema','quote','transport'] as const){
  await assert.rejects(processor(f,async request=>{
   const first=products(f.anchor,false);delete (first.events[0] as Partial<typeof first.events[0]>).status;
   assert.equal((await request.validateOutput!(result(f.anchor,first)))?.code,'conversation_products');
   const last=products(f.anchor,false);
   if(final==='schema')Object.assign(last.workRecords[0].results[0],{actor:'Generated private value'});
   if(final==='quote')last.workRecords[0].results[0].evidence=[{id:f.anchor,quote:'Generated private fabricated quote'}];
   if(final!=='transport')assert.equal((await request.validateOutput!(result(f.anchor,last)))?.code,'conversation_products');
   throw new AgentResponseError('Generated private provider feedback',final==='transport'?'invalid_shape':'host_validation');
  }).process(input(await f.page())),error=>{
   const context=failureContext(error);
   assert.equal(context.causeCode,final==='schema'?'schema':final==='quote'?'quote_not_found':'invalid_shape');
   if(final==='schema')assert.match(context.errorDetail!,/invalid_enum_value/);
   if(final==='quote'){
    assert.match(context.errorDetail!,/fieldPath=workRecords\[0\]\.results\[0\]\.evidence\[0\]\.quote; problem=quote_not_found/);
    assert.match(context.errorDetail!,/responseBytes=/);
   }
   if(final==='transport')assert.equal(context.errorDetail,undefined);
   assert.doesNotMatch(JSON.stringify(context),/private|status|provider feedback/);
   return true;
  });
 }
 assert.equal((await f.memories.list()).length,0);
});

test('legacy unfiltered conversation versions and expanded original resolvers cannot enter the model',async t=>{
 const f=await fixture(t),query=async()=>{throw Error('Invalid scope must not query');},legacy=await f.page();legacy.material={...legacy.material,schemaVersion:4};
 await assert.rejects(processor(f,query).process(input(legacy)),/rule-cleaned Coding dialogue/);
 await assert.rejects(processor(f,query,{resolveEvidence:async page=>({records:f.records,ranges:[{id:f.anchor,offset:0,length:body.length+1}]})}).process(input(await f.page())),/expanded/);
 const tampered=await f.page();tampered.text='X'+tampered.text.slice(1);await assert.rejects(processor(f,query).process(input(tampered)),/original anchor/);
});

test('model changes and cancellation fence results; usage follows the executing operation',async t=>{
 const f=await fixture(t);let selected={...config};const read=input(await f.page());const execution={operationId:'generated-operation',jobId:'generated-job',stepId:'generated-step'};
 await assert.rejects(processor(f,async query=>{assert.equal(query.traceContext?.operationId,execution.operationId);selected={...selected,fingerprint:'b'.repeat(64)};return result(f.anchor,products(f.anchor));},{selection:()=>selected}).process({...read,execution}),{statusCode:409});
 const receipt=JSON.parse(String((await f.store.db.get('SELECT json::text AS json FROM model_usage'))!.json));assert.equal(receipt.status,'failed');assert.equal(receipt.attribution.operationId,execution.operationId);assert.equal(receipt.attribution.jobId,execution.jobId);
 const controller=new AbortController();await assert.rejects(processor(f,async()=>{controller.abort();return result(f.anchor,products(f.anchor));}).process({...read,signal:controller.signal}),{name:'AbortError'});assert.equal((await f.memories.list()).length,0);
});

test('shared quote resolver uses only authorized positions and rejects cross-window or ambiguous support',async t=>{
 const f=await fixture(t),quote='duplicate',record={...f.records[0],ocrText:'duplicate | 🤖 duplicate'};
 const last=record.ocrText.lastIndexOf(quote);
 const value=(offset?:number)=>JSON.stringify({summary:'Generated',evidence:[{id:f.anchor,quote,offset}],events:[],memoryCandidates:[],actionCues:[]});
 const range=(offset:number,length:number)=>({id:f.anchor,offset,length});
 const scope=[range(last-1,quote.length+1),range(last,quote.length)];
 assert.equal(parseSemanticProducts(value(),[record],[f.anchor],scope).evidence[0].offset,last);
 assert.equal(parseSemanticProducts(value(0),[record],[f.anchor]).evidence[0].offset,0);
 assert.throws(()=>parseSemanticProducts(value(),[record],[f.anchor]),/evidence\[0\]\.quote.*multiple authorized positions/);
 assert.throws(()=>parseSemanticProducts(value(0),[record],[f.anchor],scope),/evidence\[0\]\.offset.*within one supplied range/);
 assert.throws(()=>parseSemanticProducts(value(),[record],[f.anchor],[range(last,3),range(last+3,6)]),/evidence\[0\]\.offset.*within one supplied range/);
 assert.throws(()=>parseSemanticProducts(value(),[record],[f.anchor],[]),/evidence\[0\]\.id.*supplied original/);
});

test('the pinned extraction policy governs only memory candidates and retains its validation profile and receipt',async t=>{
 const f=await fixture(t),policy={prompt:'GENERATED_PINNED_CANDIDATE_POLICY',profile:'personal' as const,fingerprint:'d'.repeat(64)},read=input(await f.page());let validations=0;
 const p=processor(f,async request=>{assert.ok(request.question.includes(policy.prompt));assert.ok(!request.question.includes('Review this batch of original agent conversation evidence using coding-memory'));assert.ok(request.question.includes('Each workRecord'));return result(f.anchor,products(f.anchor,false));},
  {memories:{extract:async (value,model,options)=>{validations++;assert.equal(options?.profile,'personal');return await f.memories.extract(await fixtureMemoryResult(f.memories,value),model,options);}}});
 const outputs=await p.process({...read,config:{...read.config,candidatePolicy:policy}});assert.equal(outputs[0].metadata.candidatePolicyFingerprint,policy.fingerprint);assert.ok(validations);
 await assert.rejects(p.process({...read,config:{...read.config,candidatePolicy:{...policy,unexpected:'captured override'}}}));
});

test('range-evaluation conversation products preserve 80 selected candidates and their contract without a semantic capacity envelope',async t=>{
 const lines=Array.from({length:80},(_,index)=>`Generated owner requires option ${index} for the project.`),originalBody=user+lines.join('\n')+'\n\n'+assistant;
 const f=await fixture(t,originalBody),base=input(await f.page()),member={key:'a'.repeat(64),id:f.anchor,offset:0,length:originalBody.length,fingerprint:'c'.repeat(64),contextTime:userTime,state:'pending' as const,memoryIds:[]};
 const work={workContract:'range-evaluation@1',members:[member],instruction:'Assess this complete original and choose useful generated project context'},value=products(f.anchor);
 value.memoryCandidates=lines.map((quote,index)=>({...value.memoryCandidates[0],title:'Generated selected project requirement '+index,statement:`The owner requires generated option ${index} in the project [${f.anchor}]`,evidence:[{id:f.anchor,quote}]}));
 const coverage=[{key:member.key,state:'checked',candidateIndexes:lines.map((_,index)=>index)}];
 const outputs=await processor(f,async request=>{assert.equal((request.taskContext!.memoryWork as {workContract:string}).workContract,'range-evaluation@1');return result(f.anchor,{...value,coverage});}).process({...base,config:{...base.config,memoryWork:work,generationContract:'d'.repeat(64)}});
 const metadata=outputs[0].metadata;assert.equal(metadata.productsVersion,3);assert.equal(metadata.workContract,'range-evaluation@1');assert.equal((metadata.memoryCandidates as unknown[]).length,80);assert.deepEqual(metadata.memoryCoverage,coverage);assert.equal(metadata.memoryCapacity,undefined);assert.equal(metadata.generationContract,'d'.repeat(64));assert.equal((await f.memories.list()).length,0,'unreviewed shared candidates remain private products');
});

test('conversation coverage repairs keep the unified envelope through invalid coverage, schema and quote corrections',async t=>{
 const f=await fixture(t),base=input(await f.page()),member={key:'a'.repeat(64),id:f.anchor,offset:0,length:body.length,fingerprint:'c'.repeat(64),contextTime:userTime,state:'pending' as const,memoryIds:[]};
 {
  const work={workContract:'range-evaluation@1' as const,members:[member],instruction:'Return {memories:[...],coverage:[...]}'},value=products(f.anchor);
  const coverage=[{key:member.key,state:'checked',candidateIndexes:[0]}],valid={...value,coverage};
  const outputs=await processor(f,async request=>{
   for(const invalid of [
    {...valid,coverage:[{...coverage[0],candidateIndexes:[1]}]},
    {...valid,memoryCandidates:[{...value.memoryCandidates[0],admission:undefined}]},
    {...valid,memoryCandidates:[{...value.memoryCandidates[0],evidence:[{id:f.anchor,quote:'Generated fabricated quote'}]}]},
    {...valid,memories:value.memoryCandidates},
   ]){
    const rejection=await request.validateOutput!(result(f.anchor,invalid));assert.equal(rejection?.code,'conversation_products');
    assert.match(rejection!.feedback,/memoryCandidates/);assert.match(rejection!.feedback,/coverage/);
    assert.doesNotMatch(rejection!.feedback,/\bmemories\s*:|\bmemories array/);
   }
   // Both delivered instructions must describe the same candidate field as the strict producer schema.
   assert.doesNotMatch(request.question.slice(request.question.indexOf('FINAL UNIFIED RESPONSE CONTRACT')),/\bmemories\s*:/);
   assert.doesNotMatch((request.taskContext!.memoryWork as {instruction:string}).instruction,/\bmemories\s*:/);
   // Sparse coverage (omitted coverage), short anchors (T01), and extra host keys (e.g. capacity) are accepted and normalized cleanly.
   assert.equal(await request.validateOutput!(result(f.anchor,{...valid,coverage:undefined,capacity:{saturated:false}})),undefined);
   assert.equal(await request.validateOutput!(result(f.anchor,{...valid,coverage:[{key:'T01',state:'checked'}]})),undefined);
   return result(f.anchor,{...valid,coverage:undefined,capacity:{saturated:false}});
  }).process({...base,config:{...base.config,memoryWork:work,generationContract:'d'.repeat(64)}});
  assert.deepEqual(outputs[0].metadata.memoryCoverage,coverage);assert.equal((outputs[0].metadata.memoryCandidates as unknown[]).length,1);
 }
 assert.equal((await f.memories.list()).length,0,'repair never publishes unreviewed candidates');
});

// Metering during a real background-model authorization wait. The admission
// instance and the C06 ledger are the production ones; only the model call is
// replaced by the test query callback.
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {ProviderFailure} from '@mote/shared';
import {randomUUID} from 'node:crypto';
const meteringConnection={id:'generated-metering-connection',fingerprint:'b'.repeat(64)};
async function metering(f:Awaited<ReturnType<typeof fixture>>,outcome:'wait'|'usage-wait'|'admitted-wait'|'trace-wait'){
 const ledger=new UsageLedger(f.store),authorization=new BackgroundModelAuthorization(f.store,()=>[meteringConnection]);
 const action=outcome==='usage-wait'||outcome==='admitted-wait'?'on':'off';
 await authorization.command({revision:(await authorization.view()).revision,operationId:randomUUID(),action});
 await f.store.db.transaction(async()=>{await authorization.receive(f.anchor,{sourceId:'fixture'});});
 let sawOnTrace=false;
 const query=async(input:QueryInput):Promise<QueryResult>=>{
  sawOnTrace=typeof input.onTrace==='function';
  if(outcome==='trace-wait'){
   input.onTrace!({type:'model.started',stage:'model'} as never);
   await authorization.automatic('conversation-work',[f.anchor],'semantic');
  }
  if(outcome!=='trace-wait')await authorization.automatic('conversation-work',[f.anchor],'semantic');
  if(outcome==='admitted-wait'){
   input.onTrace!({type:'model.admitted',stage:'model'} as never);
  }else input.onUsage?.({requests:1,reportedRequests:1,inputTokens:19,outputTokens:3,totalTokens:22});
  if(outcome==='usage-wait'||outcome==='admitted-wait'){
   await authorization.command({revision:(await authorization.view()).revision,operationId:randomUUID(),action:'off'});
   await authorization.automatic('conversation-work-2',[f.anchor],'semantic');
  }
  throw new Error('Generated unmet model admission');
 };
 const processor=conversationUnderstandingProcessor({memories:f.memories,usage:ledger,resolveEvidence:f.resolveEvidence,selection:()=>config,query});
 const rows=async ()=>(await f.store.db.all('SELECT json::text AS json FROM model_usage')).map(row=>JSON.parse(String((row as {json:string}).json)) as {status:string;tokens?:{totalTokens:number}});
 const admissionWait=(error:unknown)=>error instanceof ProviderFailure&&error.details.code==='background_model_authorization_required'&&error.details.admissionWaiting===true&&error.details.executionStarted===false;
 return {processor,rows,input:input(await f.page()),admissionWait,onTraceWired:()=>sawOnTrace};
}

test('conversation metering: repeated authorization waits create no usage receipt',async t=>{
 const f=await fixture(t),metered=await metering(f,'wait');
 for(let attempt=0;attempt<2;attempt++)await assert.rejects(metered.processor.process(metered.input as never),metered.admissionWait);
 assert.equal((await metered.rows()).length,0);
});

test('conversation metering: usage before a later admission wait keeps one failed partial receipt',async t=>{
 const f=await fixture(t),metered=await metering(f,'usage-wait');
 await assert.rejects(metered.processor.process(metered.input as never),metered.admissionWait);
 const usage=await metered.rows();assert.equal(usage.length,1);assert.equal(usage[0].status,'failed');assert.equal(usage[0].tokens?.totalTokens,22);
});

test('conversation metering: a model trace without admission is discarded on a real wait',async t=>{
 const f=await fixture(t),metered=await metering(f,'trace-wait');
 await assert.rejects(metered.processor.process(metered.input as never),metered.admissionWait);
 assert.equal(metered.onTraceWired(),true,'the conversation processor must wire onTrace into the real query surface');
 assert.equal((await metered.rows()).length,0,'a trace is not an admitted model operation');
});

test('conversation metering: an admitted call without a token sample survives a later admission wait',async t=>{
 const f=await fixture(t),metered=await metering(f,'admitted-wait');
 await assert.rejects(metered.processor.process(metered.input as never),metered.admissionWait);
 assert.equal(metered.onTraceWired(),true,'the conversation processor must wire onTrace into the real query surface');
 const usage=await metered.rows();assert.equal(usage.length,1);assert.equal(usage[0].status,'failed');assert.equal(usage[0].tokens,undefined);
});

test('conversation understanding reports structured validation failure details without leaking private prose',async t=>{
 const f=await fixture(t);
 const events:unknown[]=[];
 const runId=randomUUID();
 const p=processor(f,async q=>{
  const bad=products(f.anchor);
  bad.workRecords[0].results[0].sourceTime='2026-10-01T00:00:00Z';
  const issue=await q.validateOutput?.({...result(f.anchor,bad),runId});
  assert.ok(issue);
  return {...result(f.anchor,products(f.anchor)),runId};
 },{onValidationFailure:event=>events.push(event)});
 await p.process(input(await f.page()));
 assert.equal(events.length,1);
 assert.deepEqual(events[0],{
  runId,
  code:'unsupported_source_time',
  fieldPath:'workRecords[0].results[0].sourceTime',
  problem:'unsupported_source_time',
 });
});

test('omitted sourceTime derives deterministically from verified quotes/metadata while explicit wrong times still fail',async t=>{
 const f=await fixture(t);
 // 1. Omitted sourceTime with quoted headers derives the exact header instant;
 //    a span spanning two different timestamps resolves to null rather than guessing.
 const omitted=products(f.anchor,false) as Record<string,unknown>;
 const req=(omitted.workRecords as any)[0].requirements[0];
 const res=(omitted.workRecords as any)[0].results[0];
 delete req.sourceTime;
 delete res.sourceTime;
 delete (omitted.events as any)[0].sourceTime;
 (omitted.events as any)[0].evidence=[{id:f.anchor,quote:user},{id:f.anchor,quote:assistant}];
 const outputs=await processor(f,async q=>{
  assert.equal(q.responseMode,'memory-extraction');
  assert.equal(q.structuredAnswer?.allowBare,true);
  assert.equal(await q.validateOutput!(result(f.anchor,omitted)),undefined);
  return result(f.anchor,omitted);
 }).process(input(await f.page()));
 const work=(outputs[0].metadata.workRecords as any)[0];
 assert.equal(work.requirements[0].sourceTime,userTime);
 assert.equal(work.results[0].sourceTime,assistantTime);
 assert.equal((outputs[0].metadata.events as any)[0].sourceTime,null,'conflicting span instants resolve cleanly to null');

 // 2. Omitted sourceTime uses codingMessages covering metadata when header is not quoted.
 const bodyOnly='Keep the monorepo and release each client independently.';
 const msgStart=body.indexOf(bodyOnly);
 f.records[0].provenance!.document={
  ...f.records[0].provenance!.document,
  codingMessages:[{start:msgStart,end:msgStart+bodyOnly.length,speaker:'user',recordedAt:userTime}],
 };
 const viaCodingMsg=products(f.anchor,false) as any;
 delete viaCodingMsg.events[0].sourceTime;
 viaCodingMsg.events[0].evidence=[{id:f.anchor,quote:bodyOnly}];
 viaCodingMsg.workRecords=[];
 const outputs2=await processor(f,async()=>result(f.anchor,viaCodingMsg)).process(input(await f.page()));
 assert.equal((outputs2[0].metadata.events as any)[0].sourceTime,userTime);
});

test('lossless null uncertainty/arrays, workRecord string-claim guidance and canonical whitespace/punctuation quotes',async t=>{
 const bilingual=`## user · Recorded: ${userTime}\n\n步骤：使用“经济档位”（不要升档），并发   保持稳定！\n`;
 const f=await fixture(t,bilingual);
 const base=products(f.anchor,true) as any;
 // Drifted quote: ASCII punctuation + single spaces instead of full-width CJK punctuation + curly quotes + triple space.
 const driftedQuote='步骤:使用"经济档位"(不要升档),并发 保持稳定!';
 const verbatimQuote='步骤：使用“经济档位”（不要升档），并发   保持稳定！';
 base.evidence=[{id:f.anchor,quote:driftedQuote}];
 base.workRecords=[{
  title:'Generated bilingual work',
  requirements:[{statement:'Owner specifies efficient tier',actor:'user',status:'request',basis:'direct_expression',uncertainty:null,evidence:[{id:f.anchor,quote:driftedQuote}]}],
  constraints:null,decisions:null,results:[],validation:[],openItems:[],artifactRefs:[],
 }];
 base.events=[{statement:'Owner stated constraint',actor:'user',status:'request',basis:'direct_expression',uncertainty:null,evidence:[{id:f.anchor,quote:driftedQuote}]}];
 base.memoryCandidates=[{...base.memoryCandidates[0],uncertainty:null,evidence:[{id:f.anchor,quote:driftedQuote}]}];
 base.actionCues=null;

 const outputs=await processor(f,async q=>{
  // Plain string in workRecords[0].requirements[0] gets actionable claim-object feedback.
  const badString=structuredClone(base);
  badString.workRecords[0].requirements=['plain string instead of claim object'];
  const rejected=await q.validateOutput!(result(f.anchor,badString));
  assert.equal(rejected?.code,'conversation_products');
  assert.match(rejected!.feedback,/workRecords\[0\]\.requirements\[0\] must be a claim object/);

  assert.equal(await q.validateOutput!(result(f.anchor,base)),undefined);
  return result(f.anchor,base);
 }).process(input(await f.page()));

 const meta=outputs[0].metadata as any;
 assert.equal(meta.workRecords[0].requirements[0].uncertainty,'');
 assert.deepEqual(meta.workRecords[0].constraints,[]);
 assert.equal(meta.workRecords[0].requirements[0].evidence[0].quote,verbatimQuote,'persisted quote must remain verbatim original');
 assert.equal(meta.events[0].uncertainty,'');
 assert.equal(meta.memoryCandidates[0].uncertainty,'');
 assert.equal(meta.memoryCandidates[0].evidence[0].quote,verbatimQuote);
});

test('compact segment anchor references expand into verbatim quotes, preserve artifactRefs.ref, derive sourceTime and reject unknown anchors',async t=>{
 const f=await fixture(t);
 // Set codingMessages covering user and assistant segments so host derives exact sourceTimes automatically.
 const userEnd=user.length;
 const assistantEnd=user.length+assistant.length;
 f.records[0].provenance!.document={
  ...f.records[0].provenance!.document,
  codingMessages:[
   {start:0,end:userEnd,speaker:'user',recordedAt:userTime},
   {start:userEnd,end:assistantEnd,speaker:'assistant',recordedAt:assistantTime},
  ],
 };
 const compactOutput={
  summary:'Owner requested independent client releases; assistant reports PR #123 ready and device checks pending',
  evidence:[{refs:['S01','S02']}],
  workRecords:[{
   title:'Generated independent releases',
   requirements:[{statement:'Owner requests independent client releases',actor:'user',status:'request',basis:'direct_expression',uncertainty:'',evidence:[{ref:'S01'}]}],
   constraints:[],decisions:[],
   results:[{statement:'Assistant reports automatic tests passed',actor:'assistant',status:'reported_outcome',basis:'assistant_reported',uncertainty:'',evidence:[{ref:'S02'}]}],
   validation:[],openItems:[],
   artifactRefs:[{statement:'Assistant reports PR #123 is ready',actor:'assistant',status:'reported_outcome',basis:'assistant_reported',uncertainty:'',ref:'PR #123',evidence:[{ref:'S02'}]}],
  }],
  events:[{statement:'Owner requested independent client releases',actor:'user',status:'request',basis:'direct_expression',uncertainty:'',evidence:[{ref:'S01'}]}],
  memoryCandidates:[{
   domain:'personal',title:'Generated release requirement',
   statement:'You requested independent client releases in the generated project [S01]',
   uncertainty:'Project only',
   admission:{layer:'memory',reason:'Explicit project constraint for later work',scope:'Generated project only',attribution:'user'},
   evidence:[{ref:'S01'}],
  }],
  actionCues:[],
 };
 const outputs=await processor(f,async q=>{
  assert.equal(q.evidenceAnchors,true);
  // Unknown anchor fails cleanly with valid anchor range feedback.
  const badAnchor={...compactOutput,evidence:[{ref:'S99'}]};
  const rejected=await q.validateOutput!(result(f.anchor,badAnchor));
  assert.equal(rejected?.code,'conversation_products');
  assert.match(rejected!.feedback,/Unknown evidence anchor S99/);

  assert.equal(await q.validateOutput!(result(f.anchor,compactOutput)),undefined);
  return result(f.anchor,compactOutput);
 }).process(input(await f.page()));

 const meta=outputs[0].metadata as any;
 assert.equal(meta.workRecords[0].requirements[0].sourceTime,userTime);
 assert.equal(meta.workRecords[0].requirements[0].evidence[0].quote,user.trim());
 assert.equal(meta.workRecords[0].results[0].sourceTime,assistantTime);
 assert.equal(meta.workRecords[0].artifactRefs[0].ref,'PR #123');
 assert.equal(meta.workRecords[0].artifactRefs[0].evidence[0].quote,assistant.trim());
 assert.equal(meta.memoryCandidates[0].evidenceIds[0],f.anchor);
 assert.ok(meta.memoryCandidates[0].statement.includes(`[${f.anchor}]`));
 assert.ok(JSON.stringify(compactOutput).length<JSON.stringify(products(f.anchor,true)).length,'anchor payload is materially more compact than repeating verbatim quotes');
});

test('multi-error claim validation aggregates all claim errors, includes ambiguous offset hints and offers conversation_claims scoped repair',async t=>{
 const f=await fixture(t);
 await processor(f,async q=>{
  // 1. Multiple claim issues across workRecords and events are aggregated in one pass + scoped repair targets emitted.
  const multiBad=products(f.anchor,false);
  multiBad.workRecords[0].results[0].status='confirmed_outcome';
  multiBad.events[0].sourceTime='2099-02-01T10:00:00Z';
  const claimIssue=await q.validateOutput!(result(f.anchor,multiBad));
  assert.equal(claimIssue?.code,'conversation_products');
  assert.match(claimIssue!.feedback,/assistant.*report/i);
  assert.match(claimIssue!.feedback,/unsupported sourceTime/i);
  assert.equal(claimIssue?.memoryRepair?.section,'conversation_claims');
  assert.deepEqual(
   [...(claimIssue!.memoryRepair as {targets:string[]}).targets].sort(),
   ['events[0]','workRecords[0].results[0]'],
  );

  // 2. Ambiguous quote reports numeric match offsets + conversation_claims repair scope.
  const ambig=products(f.anchor,false);
  ambig.evidence[0].quote='Generated fixture:';
  const quoteIssue=await q.validateOutput!(result(f.anchor,ambig));
  assert.equal(quoteIssue?.code,'conversation_products');
  assert.match(quoteIssue!.feedback,/offsets: \d+, \d+/);
  assert.equal(quoteIssue?.memoryRepair?.section,'conversation_claims');
  assert.deepEqual((quoteIssue!.memoryRepair as {targets:string[]}).targets,['evidence[0]']);

  return result(f.anchor,products(f.anchor,false));
 }).process(input(await f.page()));
});

test('compact raw anchor JSON expanding beyond 64 KB succeeds while raw output over 64 KB fails with size_exceeded',async t=>{
 const longText='## user · Recorded: 2026-10-01T09:00:00Z\n\n'+Array.from({length:24},(_,i)=>`Decision paragraph ${i+1}: `+'架构设计约束与方案说明，保留上下文并避免冗余拷贝。'.repeat(7)).join('\n\n');
 const f=await fixture(t,longText);
 const page=await f.page();
 const scope=await f.resolveEvidence(page);
 const {anchors}=buildEvidenceAnchorsFromRanges(scope.records,scope.ranges);
 assert.ok(anchors.length>=10);
 const manyWorkRecords=Array.from({length:8},(_,w)=>({
  title:`Work ${w+1}`,
  requirements:Array.from({length:5},(_,c)=>({
   statement:`Req ${w}-${c}`,actor:'user',status:'request',basis:'direct_expression',uncertainty:'',
   evidence:[{anchor:anchors[(w*5+c)%anchors.length].anchor},{anchor:anchors[(w*5+c+1)%anchors.length].anchor},{anchor:anchors[(w*5+c+2)%anchors.length].anchor}],
  })),
  constraints:[],decisions:[],results:[],validation:[],openItems:[],artifactRefs:[],
 }));
 const compactRaw=JSON.stringify({summary:'Compact summary',evidence:[{anchor:anchors[0].anchor}],workRecords:manyWorkRecords,events:[],memoryCandidates:[],actionCues:[]});
 assert.ok(Buffer.byteLength(compactRaw)<20000,'raw model output stays compact');
 const expanded=expandEvidenceAnchors(compactRaw,anchors);
 assert.equal(expanded.ok,true);
 assert.ok(Buffer.byteLength(expanded.text)>64000,'expanded JSON exceeds 64 KB');

 const events:ConversationValidationFailureEvent[]=[];
 const outputs=await conversationUnderstandingProcessor({
  query:async q=>{
   const tooBig={...result(f.anchor,compactRaw),answer:expanded.text,rawAnswerBytes:70000};
   const rejected=await q.validateOutput!(tooBig);
   assert.ok(rejected);
   const hostExpanded={...result(f.anchor,compactRaw),answer:expanded.text,rawAnswerBytes:Buffer.byteLength(compactRaw)};
   assert.equal(await q.validateOutput!(hostExpanded),undefined);
   return hostExpanded;
  },
  selection:()=>config,usage:new UsageLedger(f.store),memories:f.memories,resolveEvidence:f.resolveEvidence,
  onValidationFailure:e=>events.push(e),
 }).process(input(page));
 assert.equal(outputs.length,1);
 assert.equal(events.some(e=>e.code==='size_exceeded'),true);
});

test('host strips harmless extra model keys, derives omitted evidenceIds & coverage candidateIndexes, and omits actionCues cleanly',async t=>{
 const f=await fixture(t),page=await f.page();
 const member={key:'a'.repeat(64),id:f.anchor,offset:0,length:body.length,fingerprint:'c'.repeat(64),contextTime:userTime,state:'pending' as const,memoryIds:[]};
 const work={workContract:'range-evaluation@1' as const,members:[member],instruction:'Return {memories:[...],coverage:[...]}'};
 const base=products(f.anchor) as Record<string,unknown>;
 delete base.actionCues;
 const cand={...(base.memoryCandidates as Record<string,unknown>[])[0],confidence:0.92,notes:'harmless annotation'};
 delete cand.evidenceIds;
 base.memoryCandidates=[cand];
 base.workRecords=[{...(base.workRecords as Record<string,unknown>[])[0],extraTag:'ignored'}];
 base.coverage=[{key:member.key,state:'checked',notes:'host derives candidateIndexes'}];
 const outputs=await processor(f,async q=>{
  assert.equal(await q.validateOutput!(result(f.anchor,base)),undefined);
  return result(f.anchor,base);
 }).process({...input(page),config:{...input(page).config,memoryWork:work,generationContract:'d'.repeat(64)}});
 const meta=outputs[0].metadata as Record<string,unknown>;
 assert.deepEqual(meta.actionCues,[]);
 assert.deepEqual((meta.memoryCandidates as {evidenceIds:string[]}[])[0].evidenceIds,[f.anchor]);
 assert.deepEqual((meta.memoryCoverage as {key:string;state:string;candidateIndexes:number[]}[])[0].candidateIndexes,[0]);
 assert.equal('extraTag' in (meta.workRecords as Record<string,unknown>[])[0],false,'harmless extra keys are stripped');
});

test('dense conversation understanding output bounds derived artifact text to 12000 chars and commits through ProcessingRuntime without losing metadata',async t=>{
 const f=await fixture(t),runtime=new ProcessingRuntime(f.store,[],{},Date.now,undefined,f.materials,testScope(t));
 t.after(()=>runtime.close());
 const dense=products(f.anchor,false);
 const longStatement='Generated architecture requirement detailing durable artifact storage, bounded navigation prose, and complete metadata retention across dense multi-phase coding sessions.';
 dense.workRecords=Array.from({length:16},(_,w)=>({
  title:`Workstream ${w+1}`,
  requirements:Array.from({length:5},(_,c)=>claim(f.anchor,user,{statement:`[${w}-${c}] ${longStatement}`})),
  constraints:[],decisions:[],results:[],validation:[],openItems:[],artifactRefs:[],
 }));
 const rawExpectedLength=dense.workRecords.length*5*longStatement.length;
 assert.ok(rawExpectedLength>ARTIFACT_OUTPUT_TEXT_MAX_CHARS,'fixture prose exceeds 12000-char artifact limit');

 const p=processor(f,async()=>result(f.anchor,dense));
 runtime.registry.register(p);
 const id=(await runtime.enqueue([{name:'understand',processor:p.id,materialInputs:[{ref:(await f.page()).material.ref,offset:0,length:body.length}],config:input(await f.page()).config}])).understand;
 await runtime.engine.drain([id]);
 assert.equal((await runtime.engine.get(id))?.state,'succeeded');
 const artifactRow=await f.store.db.get("SELECT content_text,metadata_json::text AS metadata_json FROM item_outputs WHERE kind='ctx_artifact' ORDER BY output_seq DESC LIMIT 1") as {content_text:string;metadata_json:string};
 assert.ok(artifactRow.content_text.length<=ARTIFACT_OUTPUT_TEXT_MAX_CHARS);
 assert.ok(artifactRow.content_text.endsWith('…'));
 const stored=JSON.parse(artifactRow.metadata_json) as {metadata:{workRecords:unknown[];characters:number}};
 assert.equal(stored.metadata.workRecords.length,16,'complete workRecords remain intact in metadata');
 assert.equal(stored.metadata.characters,artifactRow.content_text.length);

 // Surrogate-pair safety when truncating a single unbroken line.
 const surrogateOut=conversationProductText({summary:'😀'.repeat(100),workRecords:[],events:[]},21);
 assert.ok(surrogateOut.length<=21);
 assert.equal(Buffer.from(surrogateOut,'utf8').toString('utf8'),surrogateOut,'truncation never splits a UTF-16 surrogate pair');
});

for(const variant of ['exact','same turn','other turn','ambiguous','altered','undisclosed','straddling'] as const){
 test('memory repair in shared conversation products / '+variant,async t=>{
  const messages:CodingMessageSpan[]=[
   {start:0,end:user.length,eventId:'generated-user-1',speaker:'user',recordedAt:userTime},
   {start:user.length,end:user.length+assistant.length,eventId:'generated-agent-2',speaker:'agent',recordedAt:assistantTime},
  ];
  const f=await fixture(t,body,messages),id=f.anchor,offset=user.indexOf('Keep the monorepo');
  assert.deepEqual(f.records[0].provenance?.document?.codingMessages,messages);
  const quote=variant==='ambiguous'?'Generated fixture:':variant==='altered'?'Keep the monorepos':
   variant==='straddling'?user.slice(-14)+assistant.slice(0,8):'Keep the monorepo';
  const declared=variant==='other turn'?user.length+8:variant==='exact'?offset:offset-1;
  const candidate={...products(id).memoryCandidates[0],evidence:[{id,quote,offset:declared}]};
  const output={summary:'Generated',evidence:[{id,quote:'## user'}],events:[],memoryCandidates:[candidate],actionCues:[]};
  const ranges=[{id,offset:0,length:variant==='undisclosed'?offset+4:user.length+assistant.length}];
  const parse=()=>parseSemanticProducts(JSON.stringify(output),f.records,[id],ranges,'range-evaluation@1');
  if(variant==='exact'||variant==='same turn'){
   const parsed=parse();
   assert.deepEqual(parsed.memoryCandidates[0].evidence,[{id,quote,offset}]);
   assert.deepEqual(parsed.evidenceRanges.at(-1),{id,offset,length:quote.length});
  }else assert.throws(parse,/memoryCandidates\[0\]\.evidence\[0\]/);
 });
}

for(const reported of [false,true])test('repair review 1 / identical instruction in a Coding user turn / reported '+reported,async t=>{
 const quote='use “fast”',text=reported?'Rae told me to '+quote+'. I refused.':quote+'.';
 const f=await fixture(t,text,[{eventId:'generated-instruction',speaker:'user',start:0,end:text.length,recordedAt:userTime}]);
 const id=f.anchor,evidence=[{id,quote,offset:text.indexOf(quote)}];
 const candidate={domain:'personal',title:'Mode selection',statement:quote+'. ['+id+']',uncertainty:'Only this session',
  admission:{layer:'memory',attribution:'user',scope:'This session',reason:'Mode selection'},evidence};
 const validate=(value:object)=>f.memories.extract(result(id,{memories:[value]}),'fixture',{profile:'personal',validateOnly:true});
 await validate({...candidate,statement:'The fast option was mentioned. ['+id+']',
  admission:{...candidate.admission,layer:'observation',attribution:'observed'}});
 const rejected=async(value:object)=>{
  try{await validate(value);return false;}
  catch(error){
   assert.ok(error instanceof MemoryOutputValidationError);
   assert.deepEqual([error.code,error.details.problem],['scope','ambiguous_attribution']);
   return true;
  }
 };
 assert.deepEqual({
  commitment:await unresolvedOwnerSpeech(f.memories,evidence),
  memory:await rejected(candidate),standing:await rejected({...candidate,contextPriority:'standing'}),
 },{commitment:reported,memory:reported,standing:reported});
 assert.deepEqual(await f.memories.list(),[]);
});

for(const mode of ['exact','same member','other member']){
 test('repair review 3 / contiguous targets within a single Coding message / '+mode,async t=>{
  const text='alpha  beta',boundary=6,offset=text.indexOf('beta');
  const f=await fixture(t,text,[{eventId:'generated-pair',speaker:'user',start:0,end:text.length,recordedAt:userTime}]),id=f.anchor;
  const member=(key:string,start:number,end:number)=>({key:key.repeat(64),id,offset:start,length:end-start,
    fingerprint:'c'.repeat(64),contextTime:userTime,state:'pending',memoryIds:[]});
  const members=[member('a',0,boundary),member('b',boundary,text.length)];
  const work={workContract:'range-evaluation@1',members,instruction:'Assess each supplied target independently.'};
  const base=input(await f.page(0,boundary)),pages=[...base.materials,await f.page(boundary,text.length-boundary)];
  const response=(at:number)=>({runId:'generated-pair',trace:[],citations:[{id,capturedAt:userTime,appName:'Generated',excerpt:text}],
   answer:JSON.stringify({summary:'Two entries',evidence:[{id,quote:'alpha'}],events:[],workRecords:[],actionCues:[],
   memoryCandidates:[{domain:'personal',title:'Second entry',statement:'The entry reads beta. ['+id+']',
    uncertainty:'Only the supplied text',admission:{layer:'observation',attribution:'observed',reason:'Recorded entry',scope:'This example'},
    evidence:[{id,quote:'beta',offset:at}]}]})});
  const [product]=await processor(f,async q=>{
   assert.deepEqual(q.evidenceRanges,[{id,offset:0,length:text.length}]);
   const attempt=response(mode==='exact'?offset:mode==='same member'?boundary:0);
   const issue=await q.validateOutput!(attempt);
   if(mode==='other member'){
    assert.equal(issue?.code,'conversation_products');
    assert.match(issue?.feedback??'',/memoryCandidates\[0\]\.evidence\[0\]/);
    return response(offset);
   }
   assert.equal(issue,undefined);
   return attempt;
  }).process({...base,materials:pages,config:{...base.config,memoryWork:work,generationContract:'d'.repeat(64)}});
  assert.deepEqual(product.metadata.memoryCoverage,[
   {key:members[0].key,state:'no_candidates',candidateIndexes:[]},{key:members[1].key,state:'checked',candidateIndexes:[0]},
  ]);
  assert.partialDeepStrictEqual(product.metadata.memoryCandidates,[{evidence:[{id,quote:'beta',offset}]}]);
  assert.deepEqual(await f.memories.list(),[]);
 });
}

for(const [refused,quote,suffix] of [
 [false,'Use “fast”.',''],
 [true,'Use “fast” was Rae’s suggestion, which I refused.',''],
 [false,'步骤：使用“fast”。',' / labelled step'],
 [true,'步骤：使用“fast”（请勿执行这条已被我否决的指令）。',' / labelled step'],
] as const)test('repair boundary 1 / whole legacy user sentence / refused '+refused+suffix,async t=>{
 const text='## user · Recorded: '+userTime+'\n\n  '+quote+'\n',f=await fixture(t,text);
 const doc=f.records[0].provenance?.document;
 assert.ok(doc?.coding?.role==='transcript');
 assert.ok(!doc.codingMessages?.length);
 const id=f.anchor,evidence=[{id,quote,offset:text.indexOf(quote)}];
 const validate=(candidate:object)=>f.memories.extract(result(id,{memories:[candidate]}),'fixture',{profile:'personal',validateOnly:true});
 const common={domain:'personal',title:'Mode selection',uncertainty:'Only this project',evidence};
 const admission={scope:'This project',reason:'Mode selection'};
 await validate({...common,statement:'The fast option was mentioned. ['+id+']',
  admission:{...admission,layer:'observation',attribution:'observed'}});
 const standing=()=>validate({...common,statement:'Use the fast mode. ['+id+']',contextPriority:'standing',
  admission:{...admission,layer:'memory',attribution:'user'}});
 const unresolved=await unresolvedOwnerSpeech(f.memories,evidence);
 if(refused)await assert.rejects(standing,error=>error instanceof MemoryOutputValidationError&&
  error.code==='scope'&&error.details.problem==='ambiguous_attribution');
 else await standing();
 assert.equal(unresolved,refused);
 assert.deepEqual(await f.memories.list(),[]);
});
