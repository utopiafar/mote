import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryPipeline,fixtureMemoryResult} from './fixtures/memory-result.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {reviewMemory,memoryReviewReceipt} from '../src/memory-review.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore,MEMORY_ADMISSION_PROMPT,MEMORY_EXTRACTION_PROMPT} from '../src/memory.js';
import {CONSOLIDATION_RELATION_POLICY} from '../src/memory-policy.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {memorySchema,memoryReviewReceiptSchema} from '../src/memory-schema.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {parseStoredJson} from '../src/private-storage.js';

const id=randomUUID();
const draft=()=>({answer:JSON.stringify({memories:[{title:'Untrusted candidate',statement:`Proposed meeting [${id}]`,uncertainty:'Outcome unknown',admission:{layer:'observation',attribution:'observed',reason:'Model says low risk',scope:'Generated'},evidenceIds:[id],evidence:[{id,quote:'Meeting proposed'}]}]}),citations:[{id,capturedAt:'2026-09-01T00:00:00Z',appName:'Generated',excerpt:'Meeting proposed'}],trace:[],runId:randomUUID()});
const input=():QueryInput=>({contextTime:'2026-09-01T00:00:00Z',question:'Keep speaker and event state',skill:'memory-extraction',responseMode:'memory-extraction',evidenceIds:[id],evidenceRanges:[{id,offset:0,length:16}],validateOutput:()=>undefined});

test('review of a complete consolidation task fits the Agent question limit without discarding its context',async()=>{
 const context='Generated candidate context. '.repeat(330),question=MEMORY_EXTRACTION_PROMPT+'\n'+CONSOLIDATION_RELATION_POLICY+'\n'+context,d=draft();
 assert.ok(question.length+MEMORY_ADMISSION_PROMPT.length>20000,'Fixture must cross the old duplicate-policy limit');
 await reviewMemory({...input(),question,skill:'memory-consolidation'},d,async request=>{
  assert.ok(request.question.length<=20000);assert.equal(request.question.split(MEMORY_ADMISSION_PROMPT).length-1,1);
  assert.ok(request.question.includes(context));assert.ok(request.question.includes(CONSOLIDATION_RELATION_POLICY));
  assert.deepEqual(request.taskContext?.untrustedMemoryDraft,JSON.parse(d.answer));return {...d,runId:'review'};
 });
});

test('invalid output, validation race, snapshot change and cancellation fence review',async()=>{
 const d=draft();let version='1',calls=0,invalid=true;
 const options={snapshot:()=>version},query=async()=>{calls++;return {...d,runId:'review'};};
 const request={...input(),validateOutput:(result:{runId:string})=>result.runId===d.runId?undefined:invalid?{code:'scope',feedback:'Host rejection'}:undefined};
 await assert.rejects(reviewMemory(request,d,query,options),/host validation/);invalid=false;
 await reviewMemory(request,d,query,options);assert.equal(calls,2);
 const abort=new AbortController();abort.abort();await assert.rejects(reviewMemory({...input(),signal:abort.signal},d,query,options),{name:'AbortError'});assert.equal(calls,2);
 const changed={...input(),question:'new question'};
 await assert.rejects(reviewMemory(changed,d,async()=>{version='2';return query();},options),/inputs changed/);
 await reviewMemory(changed,d,query,options);assert.equal(calls,4);
 await assert.rejects(reviewMemory({...input(),validateOutput:async()=>{version='3';return undefined;}},d,query,options),/inputs changed/);
 await assert.rejects(reviewMemory(input(),d,query,{snapshot:()=>{throw Error('source deleted');}}),/source deleted/);
});

test('pipeline saves the host review receipt and activates the validated Memory automatically',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-review-pipeline-')),store=await openTestStore(dir),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);
 await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const original=await publishMemorySource(sources,'generated',{externalId:'1',revision:'1',text:'Meeting proposed',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'});
 const d=draft();d.answer=d.answer.replaceAll(id,original.id);d.citations[0].id=original.id;
 const pipeline=fixtureMemoryPipeline({store,memories,admission:materialAdmission,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>d,review:(request,value)=>reviewMemory(request,value,async()=>({...value,runId:'independent-review'}),{snapshot:()=> 'fixed'})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 const job=await pipeline.run((await pipeline.create({evidenceIds:[original.id]})).id);assert.equal(job.status,'completed');
 const m=memorySchema.parse(await memories.get(job.memoryIds[0]));assert.equal(m.reviewRunId,'independent-review');assert.equal(m.reviewReceipt?.decision,'independent');assert.equal(m.reviewReceipt?.draftRunId,d.runId);assert.equal(m.status,'published');
 assert.equal((await memories.publish(m.id)).status,'published');
});

test('transaction rollback reuses the validated draft and original independent verdict without duplicate charges',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-review-recovery-')),store=await openTestStore(dir),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);
 await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const original=await publishMemorySource(sources,'generated',{externalId:'1',revision:'1',text:'Meeting proposed',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'});
 const d=draft();d.answer=d.answer.replaceAll(id,original.id);d.citations[0].id=original.id;let reviews=0,extractions=0;
 const pipeline=fixtureMemoryPipeline({store,memories,admission:materialAdmission,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>({...d,runId:'draft-'+ ++extractions}),review:(request,value)=>reviewMemory(request,value,async()=>{reviews++;return {...value,runId:'original-independent-review'};},{snapshot:async ()=>JSON.stringify(await memories.readEvidence([original.id]))})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 await store.db.exec("CREATE FUNCTION fixture_commit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'generated commit failure'; END $$; CREATE TRIGGER fixture_commit_failure BEFORE INSERT ON memory_checkpoints FOR EACH ROW EXECUTE FUNCTION fixture_commit_failure();");
 const job=await pipeline.run((await pipeline.create({evidenceIds:[original.id]})).id);assert.equal(job.status,'failed');assert.equal((await memories.list()).length,0);assert.equal(reviews,1);
 await store.db.exec('DROP TRIGGER fixture_commit_failure ON memory_checkpoints; DROP FUNCTION fixture_commit_failure()');
 const recovered=await pipeline.retry(job.id);assert.equal(recovered.status,'completed');assert.equal(extractions,1);assert.equal(reviews,1);
 const m=await memories.get(recovered.memoryIds[0]);assert.equal(m.reviewReceipt?.decision,'independent');assert.equal(m.reviewReceipt?.draftRunId,'draft-1');assert.equal(m.reviewRunId,'original-independent-review');assert.equal(m.status,'published');
});

for(const changedDeletion of [false,true])test(`direct publication rollback ${changedDeletion?'rechecks a changed deletion policy':'preserves the exact durable decision'} without repeating extraction or inventing review`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-direct-recovery-')),store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);
 await sources.register({id:'generated-direct',name:'Generated direct source',kind:'custom',deviceId:'generated',platform:'import'});
 const original=await publishMemorySource(sources,'generated-direct',{externalId:'one',revision:'1',text:'Meeting proposed',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'});
 const d=draft();d.answer=d.answer.replaceAll(id,original.id);d.citations[0].id=original.id;let extractions=0,reviews=0,deletionCalls=0;
 const pipeline=fixtureMemoryPipeline({store,memories,admission:materialAdmission,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>({...d,runId:'direct-extraction-'+ ++extractions}),review:(input,draft,strategy,draftOrigin,recipe)=>reviewMemory(input,draft,async request=>{
   if(request.question.startsWith('Host Memory deletion review.')){deletionCalls++;return {answer:'{"sameConclusion":true,"newSupportEvidenceIds":[]}',citations:[],trace:[],runId:'generated-deletion-check'};}
   reviews++;throw Error('The selected direct recipe must not invoke an independent reviewer');
 },{strategy,draftOrigin,recipe,deletions:memories.deletions})}});
 t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await store.db.exec("CREATE FUNCTION fixture_direct_commit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'generated direct commit failure'; END $$; CREATE TRIGGER fixture_direct_commit_failure BEFORE INSERT ON memory_checkpoints FOR EACH ROW EXECUTE FUNCTION fixture_direct_commit_failure();");
 const failed=await pipeline.run((await pipeline.create({evidenceIds:[original.id],recipes:[SINGLE_PASS_PERSONAL_RECIPE]})).id);
 assert.equal(failed.status,'failed');assert.equal((await memories.list()).length,0);assert.equal(extractions,1);assert.equal(reviews,0);
 const output=(await store.db.get("SELECT metadata_json::text AS json FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='extract'", [failed.batches[0].id]))!;
 const saved=parseStoredJson<{reviewReceipt:unknown}>(JSON.parse(String(output.json)).private),receipt=memoryReviewReceiptSchema.parse(saved.reviewReceipt);
 assert.equal(receipt.decision,'not_required');assert.equal(receipt.validation,'host-evidence@1');assert.equal(receipt.reviewRunId,undefined);
 assert.equal(memoryReviewReceiptSchema.safeParse({...receipt,reviewRunId:'invented-review'}).success,false);
 assert.equal(memoryReviewReceiptSchema.safeParse({...receipt,strategy:undefined}).success,false);
 await store.db.exec('DROP TRIGGER fixture_direct_commit_failure ON memory_checkpoints; DROP FUNCTION fixture_direct_commit_failure()');
 if(changedDeletion){const prior=(await memories.extract(d,'fixture',{})).items[0];await memories.delete(prior.id);assert.notEqual(await memories.deletions.snapshot(),receipt.deletionSnapshot);}
 const recovered=await pipeline.retry(failed.id);assert.equal(recovered.status,'completed');assert.equal(extractions,1);assert.equal(reviews,0);
 if(changedDeletion){
   assert.equal(deletionCalls,0);assert.equal(recovered.memoryIds.length,0);assert.equal((await memories.list()).length,0);assert.equal(recovered.batches[0].reviewReceipt?.deletionSnapshot,await memories.deletions.snapshot());assert.notEqual(recovered.batches[0].reviewReceipt?.resultHash,receipt.resultHash);return;
 }
 assert.equal(deletionCalls,0);
 const memory=await memories.get(recovered.memoryIds[0]);assert.equal(memory.status,'published');assert.deepEqual(memory.reviewReceipt,receipt);assert.equal(memory.runId,'direct-extraction-1');assert.equal(memory.reviewRunId,undefined);
 const result={...d,runId:memory.runId};
 await assert.rejects(async ()=>await memories.extract(result,'fixture',{reviewReceipt:receipt,strategy:new MemoryStrategies().resolve({id:'mote.personal-memory',version:'5'}).binding}),/does not match/,'a no-review receipt cannot publish under a reviewed recipe');
 await assert.rejects(async ()=>await memories.extract(result,'fixture',{reviewReceipt:receipt,strategy:memory.strategy,reviewRunId:'invented-review'}),/does not match/);
});

test('direct manual extraction publishes with direct-extraction@1 receipt, honors deletion review, and cannot satisfy recipe-bound extraction',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-direct-manual-')),store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-direct-manual',name:'Generated manual source',kind:'custom',deviceId:'generated',platform:'import'});
 const original=await publishMemorySource(sources,'generated-direct-manual',{externalId:'one',revision:'1',text:'Meeting proposed',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'});
 const d=draft();d.answer=d.answer.replaceAll(id,original.id);d.citations[0].id=original.id;
 const req:QueryInput={contextTime:'2026-09-01T00:00:00Z',question:'Extract memory',skill:'memory-extraction',responseMode:'memory-extraction',evidenceIds:[original.id],evidenceRanges:[{id:original.id,offset:0,length:(await memories.readEvidence([original.id]))[0].ocrText.length}],validateOutput:async value=>{try{await memories.extract(value,'fixture',{validateOnly:true});return undefined;}catch{return {code:'schema',feedback:'invalid'};}}};
 let reviews=0;
 const direct=await reviewMemory(req,d,async()=>{reviews++;throw Error('direct manual extraction must not call reviewer');},{strategy:null,draftOrigin:'mote',deletions:memories.deletions,snapshot:()=>'fixed'});
 assert.equal(reviews,0);
 const receipt=memoryReviewReceipt(direct)!;
 assert.equal(receipt.policy,'direct-extraction@1');assert.equal(receipt.decision,'not_required');assert.equal(receipt.validation,'host-evidence@1');assert.equal(receipt.strategy,undefined);assert.equal(receipt.reviewRunId,undefined);
 assert.equal(memoryReviewReceiptSchema.safeParse({...receipt,strategy:{id:'mote.personal-memory-direct',version:'1',fingerprint:'a'.repeat(64)}}).success,false);
 await assert.rejects(async ()=>await memories.extract(direct,'fixture',{reviewReceipt:receipt,strategy:new MemoryStrategies().resolve({id:'mote.personal-memory',version:'5'}).binding}),/does not match/);
 const integration=new MemoryStrategies().resolveIntegration({id:'mote.memory-integration',version:'2'}).binding;
 await assert.rejects(async ()=>await memories.extract(direct,'fixture',{reviewReceipt:receipt,integration}),/does not match/,'direct-extraction@1 cannot authorize integration publication');
 await assert.rejects(()=>reviewMemory({...req,skill:'memory-integration'},d,async()=>{reviews++;return d;},{strategy:null,draftOrigin:'mote',deletions:memories.deletions,snapshot:()=>'fixed'}),/explicit direct decision/,'recipe-less direct receipts are limited to manual memory-extraction');
 await assert.rejects(()=>reviewMemory(req,d,async()=>{reviews++;return d;},{strategy:null,draftOrigin:'native-engine',deletions:memories.deletions,snapshot:()=>'fixed'}),/explicit direct decision/,'native-engine drafts cannot mint recipe-less direct receipts');
 const published=(await memories.extract(direct,'fixture',{reviewReceipt:receipt})).items;
 assert.equal(published.length,1);assert.equal(published[0].status,'published');assert.deepEqual(published[0].reviewReceipt,receipt);
 // A valid consolidated claim with real parent lineage must still be rejected with a direct-extraction@1 receipt.
 const consolidatedDraft={...d,runId:'consolidated-direct',answer:JSON.stringify({memories:[{title:'Generated consolidated synthesis',statement:`Synthesized meeting plan [${original.id}]`,uncertainty:'Generated fixture only',admission:{layer:'memory',reason:'Consolidated synthesis',scope:'Generated fixture',attribution:'user'},relatedMemoryIds:[published[0].id],evidenceIds:[original.id],evidence:[{id:original.id,quote:'Meeting proposed'}]}]})};
 const consolidatedReceipt=memoryReviewReceiptSchema.parse({...receipt,draftRunId:consolidatedDraft.runId,resultHash:createHash('sha256').update(consolidatedDraft.answer).digest('hex')});
 await assert.rejects(async ()=>await memories.extract(consolidatedDraft,'fixture',{tier:'consolidated',relatedMemoryIds:[published[0].id],integration,reviewReceipt:consolidatedReceipt}),/does not match/,'direct-extraction@1 cannot authorize consolidated integration publication');
 await assert.rejects(async ()=>await memories.extract(consolidatedDraft,'fixture',{tier:'consolidated',relatedMemoryIds:[published[0].id],reviewReceipt:consolidatedReceipt}),/does not match/,'direct-extraction@1 cannot authorize consolidated publication');
 // Deleting the memory suppresses a subsequent direct extraction deterministically without calling a reviewer.
 await memories.delete(published[0].id);
 const suppressed=await reviewMemory(req,d,async()=>{reviews++;throw Error('deletion suppression must not call reviewer');},{strategy:null,draftOrigin:'mote',deletions:memories.deletions,snapshot:()=>'fixed'});
 assert.equal(reviews,0);
 assert.equal((await memories.extract(suppressed,'fixture',{reviewReceipt:memoryReviewReceipt(suppressed)})).items.length,0);
});

test('native eighteen-fact proposals reach independent review before canonical admission; only reviewed output passes the real store contract', async t => {
 const directory=mkdtempSync(join(tmpdir(),'mote-native-review-')),store=await openTestStore(directory),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-native',name:'Generated native original',kind:'custom',deviceId:'generated',platform:'import'});
 const original=await publishMemorySource(sources,'generated-native',{externalId:'one',revision:'1',text:'The generated owner uses a silver telescope.',observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'original'});
 const proposal:QueryResult={answer:JSON.stringify({memories:Array.from({length:18},(_,index)=>({title:'Unreviewed native fact '+index,statement:`Native proposal ${index} [${original.id}]`,uncertainty:'Unreviewed generated native fact',admission:{layer:'observation',reason:'Generated native staging proposal',scope:'Only the frozen generated original',attribution:'observed'},evidenceIds:[original.id],evidence:[{id:original.id,quote:'The generated owner uses a silver telescope.'}]}))}),citations:[{id:original.id,capturedAt:'2026-10-01T00:00:00Z',appName:'Generated',excerpt:original.id}],trace:[],runId:'generated-native-eighteen'};
 let reviews=0,draftValidations=0,reviewedValidations=0;
 const request:QueryInput={contextTime:'2026-10-01T00:00:00Z',question:'Review only the supplied generated original.',skill:'memory-extraction',responseMode:'memory-extraction',evidenceIds:[original.id],evidenceRanges:[{id:original.id,offset:0,length:(await memories.readEvidence([original.id]))[0].ocrText.length}],validateOutput:async value=>{
  if(value.runId===proposal.runId)draftValidations++;else reviewedValidations++;
  try{await memories.extract(value,'generated',{validateOnly:true});return undefined;}
  catch{return {code:'schema',feedback:'Generated host requires an independently admitted exact original quote and bounded canonical candidates.'};}
 }};
 const approved=async ()=>await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated reviewed fact',statement:`The owner uses a silver telescope [${original.id}]`,uncertainty:'Generated fixture only',evidenceIds:[original.id]}]}),citations:proposal.citations,trace:[],runId:'generated-independent-review'});
 const reviewed=await reviewMemory(request,proposal,async input=>{reviews++;assert.equal(input.traceContext?.phase,'review');assert.equal((input.taskContext?.untrustedMemoryDraft as {memories:unknown[]}).memories.length,18);return await approved();},{draftOrigin:'native-engine'});
 assert.equal(reviews,1);assert.equal(draftValidations,0);assert.equal(reviewedValidations,1);assert.equal(memoryReviewReceipt(reviewed)?.decision,'independent');assert.equal(memoryReviewReceipt(reviewed)?.draftRunId,proposal.runId);
 assert.equal((await memories.list()).length,0,'review is read-only; publication remains a separate fenced host step');
 await assert.rejects(reviewMemory(request,proposal,async()=>({...await approved(),answer:proposal.answer,runId:'generated-invalid-review'}),{draftOrigin:'native-engine'}),/host validation/);
 assert.equal(reviewedValidations,2);assert.equal((await memories.list()).length,0,'native origin never grants reviewed-output bypass');
 await assert.rejects(reviewMemory(request,proposal,async()=>{throw Error('Mote proposal must fail before reviewer');},{draftOrigin:'mote'}),/host validation/);
 assert.equal(draftValidations,1,'ordinary Mote draft admission remains required');
});

test('empty native and Mote proposals both require independent review under a reviewed recipe',async()=>{
 const native={answer:'{"memories":[]}',citations:[],trace:[],runId:'generated-empty-native'};let calls=0,validations=0;
 const request={...input(),validateOutput:()=>{validations++;return undefined;}};
 const reviewed=await reviewMemory(request,native,async value=>{calls++;assert.equal(value.traceContext?.phase,'review');return {...native,runId:'generated-empty-native-review'};},{draftOrigin:'native-engine'});
 assert.equal(calls,1);assert.equal(validations,1);assert.equal(memoryReviewReceipt(reviewed)?.decision,'independent');assert.equal(memoryReviewReceipt(reviewed)?.reviewRunId,'generated-empty-native-review');
 const ordinary=await reviewMemory(request,native,async value=>{calls++;assert.equal(value.memoryReviewDraft,undefined);return {...native,runId:'generated-empty-mote-review'};},{draftOrigin:'mote'});
 assert.equal(memoryReviewReceipt(ordinary)?.decision,'independent');assert.equal(memoryReviewReceipt(ordinary)?.reviewRunId,'generated-empty-mote-review');assert.equal(calls,2);
});
