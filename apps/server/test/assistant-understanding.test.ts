import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {CODING_DIALOGUE_SCHEMA_VERSION,type CodingMessageSpan,type SourceItem} from '@mote/shared';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {formatArtifactRef,type QueryResult} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';
import {MaterialStore,materialId,type MaterialDraft,type MaterialReadPage} from '../src/materials.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {MemoryStore} from '../src/memory.js';
import {UsageLedger} from '../src/usage.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';
import {conversationUnderstandingProcessor} from '../src/conversation-understanding.js';
import {buildEvidenceAnchorsFromRanges} from '@mote/agent';
import {failureContext} from '../src/execution-failures.js';
import {MAX_EXPANDED_SEMANTIC_BYTES,MAX_RAW_SEMANTIC_BYTES,parseSemanticProducts,semanticProcessor} from '../src/semantic-extraction.js';
import {AssistantUnderstandingReader} from '../src/assistant-understanding.js';

const model={owner:'models' as const,fingerprint:'a'.repeat(64),revision:1,profileId:'fixture',provider:'openai',model:'generated',configured:true};
const pieces=['Generated owner 2001-01-01T10:00:00Z requests a written plan.\n','Generated middle section remains unread.\n','Generated assistant reports checks passed, but device checks are pending.\n'];
const recordedAt='2001-01-01T10:00:00Z';
const scope={kind:'all' as const};
function result(id:string,answer:unknown):QueryResult{return {answer:JSON.stringify(answer),citations:[{id,capturedAt:recordedAt,appName:'Generated',excerpt:''}],trace:[],runId:'generated-understanding'};}

async function fixture(t:TestContext,coverage:MaterialDraft['coverage']={state:'complete'},sourceTime=(time:string)=>time,codingEvents?:SourceItem[]){
  const directory=mkdtempSync(join(tmpdir(),'mote-assistant-understanding-'));
  const store=await openTestStore(directory),materials=new MaterialStore(store);
  const pipelines=codingEvents?new SourcePipelineRuntime(store,materials,[],testScope(t)):undefined;
  const sources=new SourceStore(store,pipelines);
  const runtime=new ProcessingRuntime(store,[],{},Date.now,pipelines?.engine,materials,testScope(t));
  const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials,pipelines);
  const adapter=new AssistantUnderstandingReader(store,materials,reader);
  const memories=new MemoryStore(store,async ids=>[...await store.evidence(ids),...await materials.evidence(ids)],async id=>await store.isCurrentEvidence(id)||await materials.isCurrentEvidence(id));
  t.after(async()=>{await runtime.close();await pipelines?.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  await pipelines?.ready;
  await sources.register({id:'generated-a',kind:codingEvents?'coding-agent':'custom',name:'Generated A',deviceId:'device-a',platform:'import'});
  await sources.register({id:'generated-b',kind:'custom',name:'Generated B',deviceId:'device-b',platform:'import'});
  const a=codingEvents?(await sources.upsertBatch('generated-a',codingEvents)).receipts[0]:
    await sources.upsert('generated-a',{externalId:'session',revision:'1',observedAt:recordedAt,kind:'message',layer:'original',text:'Generated source membership'});
  const b=await sources.upsert('generated-b',{externalId:'private',revision:'1',observedAt:recordedAt,kind:'message',layer:'original',text:'PRIVATE_GENERATED_OTHER_SOURCE'});
  const draft:MaterialDraft={id:materialId('generated-a','session'),kind:'mote.coding-session',schemaVersion:CODING_DIALOGUE_SCHEMA_VERSION,title:'Generated session',
    origin:{sourceId:'generated-a',externalId:'session',deviceId:'device-a',provider:'codex',projectKey:'generated-project',projectIdentity:'workspace',sessionId:'generated-session',firstAt:recordedAt,lastAt:recordedAt},
    blocks:[{id:'section-0',kind:'text',format:'markdown-fragment',text:pieces.join(''),memberIds:['source']}],
    members:[{id:'source',kind:'capture',ref:'capture:'+a.id}],coverage,artifacts:[{key:'conversation',state:'ready'}],
    fidelity:{state:'derived',limitations:['metadata_projected','tools_excluded']},retention:{original:'retained',policy:'keep'}};
  // The Coding pipeline owns the archive member, transcript and message locators.
  const material=codingEvents?(await materials.list({kind:'mote.coding-session'})).items[0]:await materials.publish(draft);
  assert.ok(material);
  const body=codingEvents?(await materials.read(material.ref,{length:12000})).text:pieces.join('');
  const anchor=(await materials.evidenceIds(material.ref))[0];
  const pin=codingEvents?await materials.input(material.ref,['conversation']):undefined;
  if(codingEvents){
    assert.ok(pin?.ready);
    assert.deepEqual(pin.evidenceIds,[anchor]);
  }
  const resolveEvidence=async (page:MaterialReadPage)=>{
    const ranges=page.spans.map(span=>({id:span.evidenceId!,offset:span.evidenceOffset!,length:span.pageRange.end-span.pageRange.start}));
    return {records:await materials.evidence([...new Set(ranges.map(range=>range.id))]),ranges};
  };
  runtime.registry.register(conversationUnderstandingProcessor({memories,usage:new UsageLedger(store),resolveEvidence,selection:()=>model,query:async input=>{
    const range=input.evidenceRanges![0],quote=body.slice(range.offset,range.offset+range.length),isAssistant=range.offset>=body.indexOf(pieces[2]);
    const evidence=[{id:anchor,quote,offset:range.offset}],claim={statement:isAssistant?'Assistant reports checks passed, with device checks pending':'Owner requests a written plan',actor:isAssistant?'assistant':'user',status:isAssistant?'reported_outcome':'request',basis:isAssistant?'assistant_reported':'direct_expression',sourceTime:range.offset===0?sourceTime(recordedAt):null,uncertainty:isAssistant?'Assistant report only':'Generated request',evidence};
    return result(anchor,{summary:isAssistant?'Generated report':'Generated request',evidence,workRecords:[{title:'Generated work',requirements:isAssistant?[]:[claim],constraints:[],decisions:[],results:isAssistant?[claim]:[],validation:[],openItems:[],artifactRefs:[]}],events:[claim],memoryCandidates:[],actionCues:[]});
  }}));
  async function produce(offset:number,length:number){
    const job=(await runtime.enqueue([{name:'understand',processor:'mote.coding-conversation-understanding',materialInputs:[{ref:material.ref,offset,length}],
      config:{modelFingerprint:model.fingerprint,processingMaterialInputs:[{materialId:material.id,required:['conversation'],fingerprint:pin?.fingerprint??'c'.repeat(64),evidenceIds:[anchor]}]}}])).understand;
    await runtime.tick();assert.equal((await runtime.engine.get(job))?.state,'succeeded');
    const row=(await store.db.get('SELECT payload_json::text AS json FROM jobs WHERE id=$1', [job]))!;
    const ids=JSON.parse(String(row.json)).outputs as string[];assert.equal(ids.length,1);
    const artifact=(await store.archive.get(ids[0]))!;return {artifact,ref:formatArtifactRef(artifact.id,artifact.revision)};
  }
  return {store,sources,materials,runtime,reader,adapter,memories,a,b,body,draft,material,anchor,produce};
}

test('batched original windows preserve exact reads, omit unavailable ranges and recheck source authority on the next call',async t=>{
 const f=await fixture(t),first={id:f.anchor,offset:0,length:pieces[0].length},tail={id:f.anchor,offset:pieces[0].length+pieces[1].length,length:pieces[2].length};
 const expected=[await f.adapter.readOriginal({ref:f.material.ref,scope,...first}),await f.adapter.readOriginal({ref:f.material.ref,scope,...tail})];
 let unrelatedRead=false;const read=f.reader.evidence.bind(f.reader);
 const spy=t.mock.method(f.reader,'evidence',async (...args:Parameters<typeof read>)=>{if(args[0].includes('capture:'+f.b.id))unrelatedRead=true;return await read(...args);});
 const actual=await f.adapter.readOriginals({ref:f.material.ref,scope,ranges:[first,tail,{id:f.b.id,offset:0,length:1},{id:f.anchor,offset:f.body.length,length:1}]});
 assert.deepEqual(actual,[...expected,undefined,undefined]);assert.equal(unrelatedRead,false,'an out-of-lineage original must not be loaded');spy.mock.restore();
 await f.store.delete(f.a.id);
 await assert.rejects(async ()=>await f.adapter.readOriginals({ref:f.material.ref,scope,ranges:[first]}),{statusCode:404});
});

test('real persisted conversation products retain original role, reported status and exact sources with no Memory candidates',async t=>{
  const f=await fixture(t);const first=await f.produce(0,pieces[0].length),tailOffset=pieces[0].length+pieces[1].length,tail=await f.produce(tailOffset,pieces[2].length);
  const view=await f.adapter.read({ref:f.material.ref,scope});
  assert.equal(view.coverage.extraction.status,'ready');assert.equal(view.coverage.semantic.status,'partial');
  assert.deepEqual(view.coverage.semanticRanges.map(item=>[item.offset,item.length,item.total]),[[0,pieces[0].length,f.body.length],[tailOffset,pieces[2].length,f.body.length]]);
  assert.equal(view.products.length,2);assert.ok(view.products.every(product=>product.memoryCandidates.length===0));
  const firstRead=view.products.find(product=>product.ref===first.ref)!,tailRead=view.products.find(product=>product.ref===tail.ref)!;
  assert.equal(firstRead.events[0].actor,'user');assert.equal(firstRead.events[0].status,'request');assert.equal(firstRead.events[0].sourceTime,recordedAt);
  assert.equal(tailRead.workRecords[0].results[0].actor,'assistant');assert.equal(tailRead.workRecords[0].results[0].basis,'assistant_reported');
  assert.equal(tailRead.workRecords[0].results[0].status,'reported_outcome');assert.equal(tailRead.events[0].sourceTime,null);
  assert.deepEqual(tailRead.sourceEvidence.map(source=>[source.id,source.offset,source.quote]),[[f.anchor,tailOffset,pieces[2]]]);
  assert.equal((await f.adapter.readOriginal({ref:f.material.ref,scope,id:f.anchor,offset:pieces[0].length,length:pieces[1].length})).quote,pieces[1]);
  assert.equal((await f.memories.list()).length,0);
  await f.produce(pieces[0].length,pieces[1].length);
  const complete=await f.adapter.read({ref:f.material.ref,scope});assert.equal(complete.coverage.semantic.status,'ready');
  assert.equal(complete.coverage.semanticRanges.length,3);
  const page=await f.adapter.read({ref:f.material.ref,scope,limit:1});assert.equal(page.products.length,1);assert.ok(page.nextCursor);assert.equal(page.coverage.semantic.status,'partial');
  const next=await f.adapter.read({ref:f.material.ref,scope,limit:1,cursor:page.nextCursor!});assert.notEqual(next.products[0].ref,page.products[0].ref);assert.equal(next.coverage.semantic.status,'partial');
});

test('equivalent source-time offsets survive real product publication and assistant revalidation while altered instants remain rejected',async t=>{
 const reported='2001-01-01T18:00:00.000+08:00',f=await fixture(t,{state:'complete'},()=>reported),product=await f.produce(0,pieces[0].length);
 const read=await f.adapter.readProduct({ref:f.material.ref,scope,artifactRef:product.ref});
 assert.equal(read.events[0].sourceTime,reported);assert.equal(read.workRecords[0].requirements[0].sourceTime,reported);
 assert.deepEqual(read.sourceEvidence.map(item=>item.quote),[pieces[0]]);assert.equal((await f.memories.list()).length,0);
 const saved=(await f.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE id=$1 AND kind='ctx_artifact'", [product.artifact.id]))!,data=JSON.parse(String(saved.json));
 data.metadata.events[0].sourceTime='2001-01-01T10:00:00.000000001Z';
 await f.store.db.run("UPDATE item_outputs SET metadata_json=$1 WHERE id=$2 AND kind='ctx_artifact'", [JSON.stringify(data),product.artifact.id]);
 await assert.rejects(async ()=>await f.adapter.readProduct({ref:f.material.ref,scope,artifactRef:product.ref}),{statusCode:409});
});

test('pending and partial extraction are independent of semantic coverage, and a late body is readable only at its new revision',async t=>{
  const f=await fixture(t);
  const pending=await f.materials.publish({...f.draft,blocks:[],coverage:{state:'pending',reason:'processing_pending'},artifacts:[{key:'conversation',state:'pending'}]},{expectedRevision:f.material.revision});
  const before=await f.adapter.read({ref:pending.ref,scope});assert.equal(before.coverage.extraction.status,'pending');assert.equal(before.coverage.semantic.status,'pending');assert.deepEqual(before.products,[]);
  const partial=await f.materials.publish({...f.draft,coverage:{state:'partial',reason:'missing_page'}},{expectedRevision:pending.revision});
  const partialRead=await f.adapter.read({ref:partial.ref,scope});assert.equal(partialRead.coverage.extraction.status,'partial');assert.equal(partialRead.coverage.extraction.reason,'missing_page');assert.equal(partialRead.coverage.semantic.status,'pending');
  const ready=await f.materials.publish({...f.draft,title:'Generated completed session'},{expectedRevision:partial.revision});const id=(await f.materials.evidenceIds(ready.ref))[0];
  await assert.rejects(async ()=>await f.adapter.read({ref:pending.ref,scope}),{statusCode:404});
  assert.equal((await f.adapter.read({ref:ready.ref,scope})).coverage.extraction.status,'ready');
  assert.equal((await f.adapter.readOriginal({ref:ready.ref,scope,id,offset:0,length:pieces[0].length})).quote,pieces[0]);
});

test('persisted Coding reports with contradictory confirmation are rejected again before assistant disclosure',async t=>{
  const f=await fixture(t),offset=pieces[0].length+pieces[1].length,product=await f.produce(offset,pieces[2].length);
  const saved=(await f.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE id=$1 AND kind='ctx_artifact'", [product.artifact.id]))!;
  for(const change of [{status:'confirmed_outcome'},{basis:'user_confirmed'}]){
    const data=JSON.parse(String(saved.json));Object.assign(data.metadata.workRecords[0].results[0],change);
    await f.store.db.run("UPDATE item_outputs SET metadata_json=$1 WHERE id=$2 AND kind='ctx_artifact'", [JSON.stringify(data),product.artifact.id]);
    await assert.rejects(async ()=>await f.adapter.readProduct({ref:f.material.ref,scope,artifactRef:product.ref}),{statusCode:409});
  }
});

test('understanding all available text does not fill a missing source page, and reference materials never become original proof',async t=>{
  const f=await fixture(t,{state:'partial',reason:'missing_page'});await f.produce(0,f.body.length);
  const view=await f.adapter.read({ref:f.material.ref,scope});
  assert.equal(view.coverage.extraction.status,'partial');assert.equal(view.coverage.extraction.reason,'missing_page');
  assert.equal(view.coverage.semantic.status,'ready');assert.equal(view.coverage.semantic.reason,'available_material_text_only');
  const reference=await f.materials.publish({...f.draft,id:materialId('generated-a','reference'),kind:'mote.file',
    origin:{sourceId:'generated-a',externalId:'reference',deviceId:'device-a',firstAt:recordedAt,lastAt:recordedAt},
    blocks:[{id:'metadata',kind:'text',format:'plain',text:'Generated path metadata',memberIds:['source']}],
    coverage:{state:'complete'},artifacts:[{key:'source-body',state:'unavailable',reason:'original_body_not_collected'}],
    fidelity:{state:'derived',limitations:['original_body_not_collected']}});
  assert.equal((await f.adapter.read({ref:reference.ref,scope})).coverage.extraction.status,'unsupported');
  await assert.rejects(async ()=>await f.adapter.readOriginal({ref:reference.ref,scope,id:(await f.materials.evidenceIds(reference.ref))[0],offset:0,length:5}),{statusCode:404});
  const metadataOnly=await f.materials.publish({...f.draft,id:materialId('generated-a','metadata-only'),kind:'mote.file',
    origin:{sourceId:'generated-a',externalId:'metadata-only',deviceId:'device-a',firstAt:recordedAt,lastAt:recordedAt},
    blocks:[{id:'source-metadata',kind:'text',format:'json',text:'Generated path metadata',memberIds:['source']}],
    coverage:{state:'pending',reason:'processing_pending'},artifacts:[{key:'source-body',state:'unavailable',blockIds:[]},{key:'extracted-text',state:'pending',blockIds:[]}],
    fidelity:{state:'derived'}});
  assert.equal((await f.adapter.read({ref:metadataOnly.ref,scope})).coverage.extraction.status,'pending');
  await assert.rejects(async ()=>await f.adapter.readOriginal({ref:metadataOnly.ref,scope,id:(await f.materials.evidenceIds(metadataOnly.ref))[0],offset:0,length:5}),{statusCode:404});
  const unavailableConversation=await f.materials.publish({...f.draft,id:materialId('generated-a','unavailable-conversation'),
    origin:{...f.draft.origin,externalId:'unavailable-conversation'},coverage:{state:'partial',reason:'original_body_not_collected'},
    artifacts:[{key:'conversation',state:'unavailable',reason:'original_body_not_collected'}]});
  assert.equal((await f.adapter.read({ref:unavailableConversation.ref,scope})).coverage.extraction.status,'unsupported');
  await assert.rejects(async ()=>await f.adapter.readOriginal({ref:unavailableConversation.ref,scope,id:(await f.materials.evidenceIds(unavailableConversation.ref))[0],offset:0,length:5}),{statusCode:404});
});

test('attribution context pins accompany inputs so downstream consumers can recheck corrections',async t=>{
  const f=await fixture(t);await f.sources.updateContext('generated-a',{expectedVersion:0,description:'Generated source context'});
  const material=await f.materials.publish({...f.draft,id:materialId('generated-a','context'),origin:{...f.draft.origin,externalId:'context'}});
  const view=await f.adapter.read({ref:material.ref,scope}),pin=await f.sources.contexts.identity('generated-a');
  assert.deepEqual(view.sourceContextDependencies,[pin]);
  const id=(await f.materials.evidenceIds(material.ref))[0],original=await f.adapter.readOriginal({ref:material.ref,scope,id,offset:0,length:5});
  assert.deepEqual(original.sourceContextDependencies,[pin]);assert.ok(original.disclosureDependencies.ids.includes(f.a.id));
});

test('source, evidence, time and current authorization restrict products and original re-reads',async t=>{
  const f=await fixture(t),product=await f.produce(0,pieces[0].length);
  const selected={kind:'selection' as const,sourceIds:['generated-a'],evidenceIds:[f.a.id]};
  assert.equal((await f.adapter.read({ref:f.material.ref,scope:selected})).products.length,1);
  assert.equal((await f.adapter.readProduct({ref:f.material.ref,scope:selected,artifactRef:product.ref}))?.events.length,1);
  for(const denied of [
    {kind:'selection' as const,sourceIds:[]},
    {kind:'selection' as const,sourceIds:['generated-b']},
    {kind:'selection' as const,evidenceIds:[]},
    {kind:'selection' as const,sourceIds:['generated-a'],evidenceIds:[f.b.id]},
    {kind:'all' as const,deviceId:'device-b'},
    {kind:'all' as const,after:'2001-01-02T00:00:00Z'},
  ]){
    await assert.rejects(async ()=>await f.adapter.read({ref:f.material.ref,scope:denied}),{statusCode:404});
    await assert.rejects(async ()=>await f.adapter.readProduct({ref:f.material.ref,scope:denied,artifactRef:product.ref}),{statusCode:404});
  }
  await assert.rejects(async ()=>await f.adapter.readOriginal({ref:f.material.ref,scope,id:f.b.id,offset:0,length:1}),{statusCode:404});
  const blocked=new AssistantUnderstandingReader(f.store,f.materials,f.reader,new EvidenceExposurePolicy([{sourceId:'generated-a',representation:'material',allow:false}]));
  await assert.rejects(async ()=>await blocked.read({ref:f.material.ref,scope}),{statusCode:404});
  await f.store.delete(f.a.id);
  await assert.rejects(async ()=>await f.adapter.read({ref:f.material.ref,scope}),{statusCode:404});
  await assert.rejects(async ()=>await f.adapter.readOriginal({ref:f.material.ref,scope,id:f.anchor,offset:0,length:1}),{statusCode:404});
});

test('a newer source revision prevents reusing an old Material before its replacement arrives',async t=>{
  const f=await fixture(t);await f.produce(0,pieces[0].length);
  await f.sources.upsert('generated-a',{externalId:'session',revision:'2',observedAt:recordedAt,kind:'message',layer:'original',text:'Generated updated source'});
  await assert.rejects(async ()=>await f.adapter.read({ref:f.material.ref,scope}),{statusCode:404});
  await assert.rejects(async ()=>await f.adapter.readOriginal({ref:f.material.ref,scope,id:f.anchor,offset:0,length:1}),{statusCode:404});
});

test('malformed, wrong-version, out-of-lineage and out-of-range references are rejected',async t=>{
  const f=await fixture(t),product=await f.produce(0,pieces[0].length);
  await assert.rejects(async ()=>await f.adapter.readProduct({ref:f.material.ref,scope,artifactRef:formatArtifactRef(product.artifact.id,'wrong')}),{statusCode:404});
  await assert.rejects(async ()=>await f.adapter.readProduct({ref:f.material.ref,scope,artifactRef:'not-an-artifact'}),{statusCode:404});
  await assert.rejects(async ()=>await f.adapter.readOriginal({ref:f.material.ref,scope,id:f.anchor,offset:f.body.length-1,length:2}),{statusCode:416});
  const saved=(await f.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE id=$1 AND kind='ctx_artifact'", [product.artifact.id]))!;
  const data=JSON.parse(String(saved.json));data.metadata.events[0].evidence[0].offset=pieces[0].length;
  await f.store.db.run("UPDATE item_outputs SET metadata_json=$1 WHERE id=$2 AND kind='ctx_artifact'", [JSON.stringify(data),product.artifact.id]);
  await assert.rejects(async ()=>await f.adapter.readProduct({ref:f.material.ref,scope,artifactRef:product.ref}),{statusCode:409});
  const forged=JSON.parse(String(saved.json));forged.metadata.events[0].evidence[0].id=f.b.id;
  await f.store.db.run("UPDATE item_outputs SET metadata_json=$1 WHERE id=$2 AND kind='ctx_artifact'", [JSON.stringify(forged),product.artifact.id]);
  await assert.rejects(async ()=>await f.adapter.read({ref:f.material.ref,scope}),{statusCode:409});
  const incorrectCoverage=JSON.parse(String(saved.json));incorrectCoverage.metadata.coverage.ranges[0].length++;
  await f.store.db.run("UPDATE item_outputs SET metadata_json=$1 WHERE id=$2 AND kind='ctx_artifact'", [JSON.stringify(incorrectCoverage),product.artifact.id]);
  await assert.rejects(async ()=>await f.adapter.readProduct({ref:f.material.ref,scope,artifactRef:product.ref}),{statusCode:409});
});

test('the real segment-understanding producer is readable without mistaking citations for complete semantic coverage',async t=>{
  const f=await fixture(t),text='Generated ordinary source text with an event.';
  const source=await f.sources.upsert('generated-a',{externalId:'note',revision:'1',observedAt:recordedAt,kind:'message',layer:'original',text});
  const material=await f.materials.publish({id:materialId('generated-a','note'),kind:'mote.message',schemaVersion:1,title:'Generated note',origin:{sourceId:'generated-a',externalId:'note',deviceId:'device-a',firstAt:recordedAt,lastAt:recordedAt},
    blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:['source']}],members:[{id:'source',kind:'capture',ref:'capture:'+source.id}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
  await f.store.archive.aggregate();const segment=(await f.store.archive.page({kind:'segment'})).items.find(item=>item.members.includes(source.id))!;
  const proof=[{id:source.id,quote:text}],output={summary:'Generated source summary',evidence:proof,events:[{statement:'Generated event',uncertainty:'Only this source',evidence:proof}],memoryCandidates:[],actionCues:[]};
  f.runtime.registry.register(semanticProcessor({store:f.store,memories:f.memories,records:async ids=>await f.store.evidence(ids),selection:()=>model,usage:new UsageLedger(f.store),query:async()=>result(source.id,output)}));
  const job=(await f.runtime.enqueue([{name:'segment',processor:'mote.segment-understanding',artifactInputs:[{id:segment.id,revision:segment.revision}],config:{artifactId:segment.id,modelFingerprint:model.fingerprint}}])).segment;
  await f.runtime.tick();assert.equal((await f.runtime.engine.get(job))?.state,'succeeded');
  const view=await f.adapter.read({ref:material.ref,scope});assert.equal(view.products.length,1);assert.equal(view.products[0].events[0].statement,'Generated event');
  assert.deepEqual(view.products[0].memoryCandidates,[]);assert.equal(view.products[0].sourceEvidence[0].quote,text);
  assert.equal(view.coverage.extraction.status,'ready');assert.equal(view.coverage.semantic.status,'partial');assert.deepEqual(view.coverage.semanticRanges,[]);
});

test('a mixed-source interpretation retains uncited dependencies and cannot disclose them in a narrower scope',async t=>{
  const f=await fixture(t),members=[f.a.id,f.b.id],parentId='d'.repeat(64);
  await f.sources.updateContext('generated-b',{expectedVersion:0,description:'Generated uncited context'});
  const parent=await f.store.archive.save(parentId,parentId,parentId,{kind:'segment',text:'Generated mixed source segment',metadata:{complete:true}},
    await Promise.all(members.map(async id=>({id,fingerprint:(await f.store.archive.fingerprint(id))!}))),'mote.exact-segment','1','generated',members);
  const proof=[{id:f.a.id,quote:'Generated source membership'}];
  f.runtime.registry.register(semanticProcessor({store:f.store,memories:f.memories,records:async ids=>await f.store.evidence(ids),selection:()=>model,usage:new UsageLedger(f.store),query:async()=>result(f.a.id,
    {summary:'PRIVATE_GENERATED_OTHER_SOURCE was read as context',evidence:proof,events:[{statement:'Generated event',uncertainty:'Generated only',evidence:proof}],memoryCandidates:[],actionCues:[]})}));
  const job=(await f.runtime.enqueue([{name:'mixed',processor:'mote.segment-understanding',artifactInputs:[{id:parent.id,revision:parent.revision}],config:{artifactId:parent.id,modelFingerprint:model.fingerprint}}])).mixed;
  await f.runtime.tick();assert.equal((await f.runtime.engine.get(job))?.state,'succeeded');
  const full=await f.adapter.read({ref:f.material.ref,scope});assert.equal(full.products.length,1);
  assert.ok(full.disclosureDependencies.ids.includes(f.b.id));assert.ok(full.products[0].disclosureDependencies.ids.includes(f.b.id));
  assert.deepEqual(full.products[0].sourceContextDependencies,[await f.sources.contexts.identity('generated-b')]);
  assert.deepEqual(full.products[0].sourceEvidence.map(source=>source.id),[f.a.id],'uncited context is a dependency, not supporting proof');
  const restricted={kind:'selection' as const,sourceIds:['generated-a']},narrow=await f.adapter.read({ref:f.material.ref,scope:restricted});
  assert.deepEqual(narrow.products,[]);assert.equal(narrow.nextCursor,null);assert.ok(!JSON.stringify(narrow).includes('PRIVATE_GENERATED_OTHER_SOURCE'));
  assert.deepEqual(narrow.sourceContextDependencies,[]);
  await assert.rejects(async ()=>await f.adapter.readProduct({ref:f.material.ref,scope:restricted,artifactRef:full.products[0].ref}),{statusCode:404});
  assert.deepEqual((await f.adapter.read({ref:f.material.ref,scope:{kind:'selection',evidenceIds:[f.a.id]}})).products,[]);
  await f.store.delete(f.b.id);assert.equal((await f.adapter.read({ref:f.material.ref,scope})).products.length,0);
});

test('candidates query uses PK index lookup on item_outputs without full-table scan',async t=>{
  const f=await fixture(t);
  await f.produce(0,pieces[0].length);
  // Include matching kinds and unrelated edges so PostgreSQL must choose
  // between the selective id lookup and scanning many semantic candidates.
  await f.store.db.exec(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json)
    SELECT 'unrelated:'||i,'item:'||i,'ctx_artifact','1','unrelated','{"kind":"semantic"}' FROM generate_series(1,5000) i;
    INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role)
    SELECT 'ctx_artifact','unrelated:'||i,'item','item:'||i,'input' FROM generate_series(1,5000) i;
    ANALYZE item_outputs; ANALYZE evidence_links`);
  const spy=t.mock.method(f.store.db,'all');
  const view=await f.adapter.read({ref:f.material.ref,scope});
  spy.mock.restore();
  assert.equal(view.products.length,1);
  const query=spy.mock.calls.find(({arguments:[sql]})=>sql.includes('WITH RECURSIVE related(id)')&&sql.includes('item_outputs a'));
  assert.ok(query,'expected candidates CTE query to execute');
  const [sql,params]=query.arguments;
  const plan=(await f.store.db.all(`EXPLAIN ${sql}`,params)).map(row=>row['QUERY PLAN']).join('\n');
  assert.match(plan,/Index Scan using item_outputs_pkey on item_outputs a/);
  assert.doesNotMatch(plan,/Seq Scan on item_outputs/);
  assert.match(plan,/Index (?:Only )?Scan using evidence_links_target|Bitmap Index Scan on evidence_links_target/);
});

test('persisted anchor-expanded conversation products exceeding 64 KB remain readable within the 256 KB expanded budget',async t=>{
  const f=await fixture(t);
  // Build a coding transcript with 12 distinct 500-char lines so anchor expansion
  // across summary, events and workRecords grows past MAX_RAW_SEMANTIC_BYTES (64 KB)
  // while the raw anchor-cited model response stays well under 64 KB.
  const lines=Array.from({length:12},(_,i)=>`User turn ${String(i+1).padStart(2,'0')}: `+'detail-'.repeat(70)+`end-${i}.\n`);
  const longBody=lines.join('');
  const longMaterial=await f.materials.publish({
    ...f.draft,
    id:materialId('generated-a','expanded-budget'),
    origin:{...f.draft.origin,externalId:'expanded-budget'},
    blocks:[{id:'section-0',kind:'text',format:'markdown-fragment',text:longBody,memberIds:['source']}],
  });
  const anchor=(await f.materials.evidenceIds(longMaterial.ref))[0];
  const resolveEvidence=async (page:MaterialReadPage)=>{
    const ranges=page.spans.map(span=>({id:span.evidenceId!,offset:span.evidenceOffset!,length:span.pageRange.end-span.pageRange.start}));
    return {records:await f.materials.evidence([...new Set(ranges.map(range=>range.id))]),ranges};
  };
  const anchorList=(start:number,count:number)=>Array.from({length:count},(_,i)=>({anchor:`S${String(start+i).padStart(2,'0')}`}));
  const expandedRuntime=new ProcessingRuntime(f.store,[],{},Date.now,undefined,f.materials,testScope(t));
  t.after(async()=>{await expandedRuntime.close();});
  let rawBytes=0;
  expandedRuntime.registry.register(conversationUnderstandingProcessor({memories:f.memories,usage:new UsageLedger(f.store),resolveEvidence,selection:()=>model,query:async()=>{
    const makeClaim=(index:number)=>({
      statement:`Owner requirement ${index}`,
      actor:'user' as const,
      status:'request' as const,
      basis:'direct_expression' as const,
      sourceTime:null,
      uncertainty:'Generated test requirement',
      evidence:anchorList(1,12),
    });
    const raw=JSON.stringify({
      summary:'Generated expanded anchor summary.',
      evidence:anchorList(1,12),
      workRecords:[{
        title:'Generated large anchor work record',
        requirements:Array.from({length:6},(_,i)=>makeClaim(i+1)),
        constraints:Array.from({length:6},(_,i)=>makeClaim(i+7)),
        decisions:[],results:[],validation:[],openItems:[],artifactRefs:[],
      }],
      events:Array.from({length:6},(_,i)=>makeClaim(i+13)),
      memoryCandidates:[],
      actionCues:[],
    });
    rawBytes=Buffer.byteLength(raw);
    return {answer:raw,citations:[{id:anchor,capturedAt:recordedAt,appName:'Generated',excerpt:''}],trace:[],runId:'generated-expanded-budget'};
  }}));
  const job=(await expandedRuntime.enqueue([{name:'understand',processor:'mote.coding-conversation-understanding',materialInputs:[{ref:longMaterial.ref,offset:0,length:longBody.length}],
    config:{modelFingerprint:model.fingerprint,processingMaterialInputs:[{materialId:longMaterial.id,required:['conversation'],fingerprint:'d'.repeat(64),evidenceIds:[anchor]}]}}])).understand;
  await expandedRuntime.tick();
  assert.equal((await expandedRuntime.engine.get(job))?.state,'succeeded');
  assert.ok(rawBytes<MAX_RAW_SEMANTIC_BYTES,`raw anchor response (${rawBytes}) should be under ${MAX_RAW_SEMANTIC_BYTES}`);
  const outputId=(JSON.parse(String((await f.store.db.get('SELECT payload_json::text AS json FROM jobs WHERE id=$1', [job]))!.json)).outputs as string[])[0];
  const savedArtifact=(await f.store.archive.get(outputId))!;
  const serializedForParse=JSON.stringify({
    summary:savedArtifact.metadata.summary??savedArtifact.text,
    evidence:[],
    events:savedArtifact.metadata.events,
    workRecords:savedArtifact.metadata.workRecords,
    memoryCandidates:savedArtifact.metadata.memoryCandidates,
    actionCues:savedArtifact.metadata.actionCues,
  });
  const expandedBytes=Buffer.byteLength(serializedForParse);
  assert.ok(expandedBytes>MAX_RAW_SEMANTIC_BYTES,`expected expanded persisted payload (${expandedBytes}) > ${MAX_RAW_SEMANTIC_BYTES}`);
  assert.ok(expandedBytes<=MAX_EXPANDED_SEMANTIC_BYTES,`expected expanded persisted payload (${expandedBytes}) <= ${MAX_EXPANDED_SEMANTIC_BYTES}`);

  const view=await f.adapter.read({ref:longMaterial.ref,scope});
  assert.equal(view.products.length,1);
  assert.equal(view.products[0].events.length,6);
  assert.equal(view.products[0].workRecords[0].requirements.length,6);
  const single=await f.adapter.readProduct({ref:longMaterial.ref,scope,artifactRef:formatArtifactRef(savedArtifact.id,savedArtifact.revision)});
  assert.equal(single.events.length,6);

  // An artifact tampered beyond MAX_EXPANDED_SEMANTIC_BYTES must still be rejected with 409.
  const rawRow=(await f.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE id=$1 AND kind='ctx_artifact'", [outputId]))!;
  const tampered=JSON.parse(String(rawRow.json));
  tampered.metadata.summary='x'.repeat(MAX_EXPANDED_SEMANTIC_BYTES+1024);
  await f.store.db.run("UPDATE item_outputs SET metadata_json=$1 WHERE id=$2 AND kind='ctx_artifact'", [JSON.stringify(tampered),outputId]);
  await assert.rejects(async ()=>await f.adapter.readProduct({ref:longMaterial.ref,scope,artifactRef:formatArtifactRef(savedArtifact.id,savedArtifact.revision)}),{statusCode:409});
});

async function archivedCodingTurns(t:TestContext){
  const turns:{eventId:string;speaker:CodingMessageSpan['speaker'];text:string}[]=[
    {eventId:'user-a',speaker:'user',text:pieces[0]},{eventId:'user-b',speaker:'user',text:pieces[1]},{eventId:'agent-c',speaker:'agent',text:pieces[2]},
  ];
  const events=turns.map(({eventId,speaker,text},entry):SourceItem=>({
    externalId:eventId,revision:'1',observedAt:recordedAt,kind:'message',layer:'original',title:'',deleted:false,text,
    document:{contentRole:'transcript',recordedAt,timeBasis:'recorded',coding:{
      version:1,provider:'codex',projectKey:'generated-project',projectIdentity:'workspace',sessionId:'generated-session',
      eventId,order:{entry,event:0},part:0,parts:1,role:speaker==='agent'?'assistant':'user',attribution:speaker==='agent'?'agent':'human',
      ...(speaker==='agent'?{channel:'final'}:{}),
    }},
  }));
  const f=await fixture(t,{state:'complete'},undefined,events);
  const messages=turns.map(({eventId,speaker,text},entry):CodingMessageSpan=>{
    const start=f.body.indexOf(text);
    assert.ok(start>=0);
    return {eventId,entry,recordedAt,speaker,start,end:start+text.length};
  });
  assert.equal((await f.materials.members(f.material.ref)).items[0].kind,'archive');
  assert.deepEqual((await f.materials.evidence([f.anchor]))[0].provenance?.document?.codingMessages,messages);
  const [record]=await f.reader.evidence(['capture:'+f.anchor],{...scope,after:undefined,before:undefined});
  assert.equal(record.id,f.anchor);
  assert.equal(record.ocrText,f.body);
  assert.deepEqual(record.provenance?.document?.codingMessages,messages);
  return {f,messages,record};
}

for(const adjacent of [false,true])test('repair review 11 / persisted neutral quote spans '+(adjacent?'two user messages':'one user message'),async t=>{
  const {f,messages,record}=await archivedCodingTurns(t);
  // Keep the transcript and both stored products identical. Only the end of
  // the historical proof changes, including any intervening transcript header.
  const [user,next,agent]=messages,offset=user.start;
  assert.ok(user.end<=next.start&&next.end<=agent.start);
  const quote=record.ocrText.slice(offset,adjacent?next.end:user.end);
  const first=await f.produce(offset,next.end-offset),other=await f.produce(agent.start,agent.end-agent.start);
  assert.equal(first.artifact.metadata.productsVersion,1);
  const detail=()=>f.adapter.readProduct({ref:f.material.ref,scope,artifactRef:first.ref});
  const original=await detail();
  assert.ok(original);
  assert.deepEqual(original.memoryCandidates,[]);
  assert.deepEqual(original.sourceEvidence[0].provenance?.document?.codingMessages,messages);
  // Simulate the earlier producer's accepted product without passing its
  // candidate through today's stricter generation path.
  const storeCandidate=async(text:string)=>{
    const candidate={domain:'personal',title:'Written plan',statement:'The text mentions a written plan. ['+f.anchor+']',
      uncertainty:'Only the selected entries',admission:{layer:'observation',attribution:'observed',reason:'Recorded request',scope:'This session'},
      evidenceIds:[f.anchor],evidence:[{id:f.anchor,offset,quote:text}]};
    await f.store.db.run("UPDATE item_outputs SET metadata_json=jsonb_set(metadata_json,'{metadata,memoryCandidates}',$1::jsonb) WHERE id=$2 AND kind='ctx_artifact'",
      [JSON.stringify([candidate]),first.artifact.id]);
  };
  await storeCandidate(quote);
  const page=await f.adapter.read({ref:f.material.ref,scope});
  assert.deepEqual(page.products.map(p=>p.ref).sort(),[first.ref,other.ref].sort());
  const saved=page.products.find(p=>p.ref===first.ref)!;
  assert.equal(saved.summary,'Generated request');
  assert.equal(saved.events[0].statement,'Owner requests a written plan');
  assert.deepEqual(saved.memoryCandidates.map(c=>c.evidence),[[{id:f.anchor,offset,quote}]]);
  assert.equal(saved.memoryCandidates[0].admission?.attribution,'observed');
  const product=await detail();
  assert.ok(product);
  assert.deepEqual(product.memoryCandidates,saved.memoryCandidates);
  assert.deepEqual(await f.memories.list(),[]);
  await storeCandidate('PRIVATE_FIXTURE forged words');
  await assert.rejects(detail,{statusCode:409});
});

for(const [combined,includeHeader,subquote] of [
  [false,false],[false,true],[true,false],[true,true],
  [true,true,'Event line'],[true,true,'Event fragment'],
] as const)
test('repair boundary 7 / historical Coding message with separate header '+includeHeader+(combined?' / combined header':'')+(subquote?' / '+subquote:''),async t=>{
  const {f,messages,record}=await archivedCodingTurns(t),[user,,agent]=messages,id=f.anchor;
  const eventOffset=f.body.indexOf('Event: '+user.eventId+' · Part: ');
  const offset=combined?f.body.indexOf('## user · Recorded: '+user.recordedAt):eventOffset;
  assert.ok(offset>=0&&offset<user.start);
  const range={id,offset,length:user.end-offset};
  const spans=buildEvidenceAnchorsFromRanges([record],[range]).anchors.map(({id,offset,quote})=>({id,offset,quote}));
  assert.deepEqual(spans,[
    {id,offset,quote:f.body.slice(offset,user.start).trimEnd()},
    {id,offset:user.start,quote:pieces[0].trimEnd()},
  ]);
  const [anchor,body]=spans;
  if(subquote)assert.ok(offset<eventOffset&&eventOffset<user.start);
  const eventQuote=f.body.slice(eventOffset,user.start).trimEnd();
  const header=subquote?{id,offset:eventOffset,quote:subquote==='Event line'?eventQuote:eventQuote.slice(0,-1)}:anchor;
  const evidence=includeHeader?[header,body]:[body];
  const candidate={domain:'personal',title:'Written plan',statement:'The text mentions a written plan. ['+id+']',
    uncertainty:'This session only',admission:{layer:'observation',attribution:'observed',reason:'Recorded request',scope:'This session'},
    evidenceIds:[id],evidence};
  const fresh=()=>parseSemanticProducts(JSON.stringify({summary:'Generated request',evidence:[body],
    events:[],memoryCandidates:[candidate],actionCues:[]}),[record],[id],[range]);
  if(includeHeader)assert.throws(fresh,error=>failureContext(error).causeCode==='quote_range');
  else assert.deepEqual(fresh().memoryCandidates[0].evidence,evidence);

  const first=await f.produce(offset,range.length),other=await f.produce(agent.start,agent.end-agent.start);
  assert.equal(first.artifact.metadata.productsVersion,1);
  assert.deepEqual(first.artifact.metadata.supportRanges,[range]);
  const detail=()=>f.adapter.readProduct({ref:f.material.ref,scope,artifactRef:first.ref});
  const original=await detail();
  assert.ok(original);
  assert.deepEqual(original.memoryCandidates,[]);
  // Change only the historical candidate. The archive, authorized window and
  // complete support for the header and message come from the real producer.
  const store=async(proofs:typeof spans)=>f.store.db.run(
    "UPDATE item_outputs SET metadata_json=jsonb_set(metadata_json,'{metadata,memoryCandidates}',$1::jsonb) WHERE id=$2 AND kind='ctx_artifact'",
    [JSON.stringify([{...candidate,evidence:proofs}]),first.artifact.id]);
  if(subquote==='Event fragment'){
    await store(evidence);
    await assert.rejects(detail,{statusCode:409});
    await assert.rejects(()=>f.adapter.read({ref:f.material.ref,scope}),{statusCode:409});
    return;
  }
  await store([{...header,offset:header.offset+1},body]);
  await assert.rejects(detail,{statusCode:409});
  await store([header]);
  await assert.rejects(detail,{statusCode:409});
  await store(evidence);
  const page=await f.adapter.read({ref:f.material.ref,scope});
  assert.deepEqual(page.products.map(p=>p.ref).sort(),[first.ref,other.ref].sort());
  const saved=page.products.find(p=>p.ref===first.ref);
  assert.ok(saved);
  assert.equal(saved.summary,original.summary);
  assert.deepEqual(saved.events,original.events);
  assert.deepEqual(saved.sourceEvidence,original.sourceEvidence);
  assert.deepEqual(saved.memoryCandidates.map(c=>[c.admission?.attribution,c.evidence]),[['observed',evidence]]);
  assert.deepEqual((await detail())?.memoryCandidates,saved.memoryCandidates);
  assert.deepEqual(await f.memories.list(),[]);
});
