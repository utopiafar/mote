import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {CODING_DIALOGUE_SCHEMA_VERSION} from '@mote/shared';
import {evidenceRefId} from '@mote/shared';
import {fixtureMemoryPipeline} from './fixtures/memory-result.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import type {MaterialDraft,MaterialAppendDraft} from '../src/materials.js';

const group=JSON.stringify(['codex','generated-project','generated-session']);
const event=(i:number,text=`Generated Coding event ${i}. ${'x'.repeat(200)}`)=>({
  externalId:`event-${i}`,revision:'1',observedAt:new Date(Date.parse('2026-09-24T01:00:00.000Z')+i*1000).toISOString(),
  kind:'message',layer:'original',text,document:{contentRole:'transcript',coding:{version:1,provider:'codex',
    projectKey:'generated-project',sessionId:'generated-session',eventId:`event-${i}`,role:'user',attribution:'human',part:0,parts:1}},
});
async function fixture(t:import('node:test').TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-coding-append-')),store=await openTestStore(directory),materials=new MaterialStore(store);
  const runtime=new SourcePipelineRuntime(store,materials,[],testScope(t));await runtime.ready;
  const sources=new SourceStore(store,runtime);await sources.register({id:'coding',name:'Generated Coding',kind:'coding-agent',deviceId:'fixture-device',platform:'macos'});
  t.after(async()=>{await runtime.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  return {store,materials,runtime,sources};
}

test('OpenCode sessions share the Coding archive and material contract',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  const item=event(0,'Generated OpenCode request');
  await sources.upsert('coding',{...item,externalId:'opencode-0',document:{...item.document,coding:{...item.document.coding,provider:'opencode',projectKey:'opencode-project',sessionId:'opencode-session',eventId:'opencode-0'}}});
  await runtime.tick();
  const record=(await materials.list()).items.find(material=>material.origin.provider==='opencode');
  assert.ok(record);
  assert.match((await materials.read(record.ref,{length:12000})).text,/Generated OpenCode request/);
});

test('the Coding conversation projection excludes tool bodies and host envelopes from catalog, reads and evidence',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  const withRole=(i:number,role:string,text:string,metadata:Record<string,unknown>={})=>{const item=event(i,text);return {...item,document:{...item.document,coding:{...item.document.coding,role,...metadata}}};};
  await sources.upsertBatch('coding',[
    withRole(0,'user','Generated decision: retain the workspace.',{attribution:'human'}),
    withRole(1,'tool_call','PRIVATE_TOOL_CALL_FIXTURE'),withRole(2,'tool_result','PRIVATE_TOOL_RESULT_FIXTURE'),withRole(3,'tool_call_delta','PRIVATE_TOOL_DELTA_FIXTURE'),
    withRole(4,'user','PRIVATE_STRUCTURED_HOST_FIXTURE',{attribution:'host'}),
    withRole(5,'user','# AGENTS.md instructions for /generated/project\n\n<INSTRUCTIONS>PRIVATE_LEGACY_HOST_FIXTURE</INSTRUCTIONS>'),
    withRole(6,'user','<external_codex_apps_open_page>{"page_id":"PRIVATE_PAGE_FIXTURE"}</external_codex_apps_open_page>'),
    withRole(7,'assistant','Generated report: completed; device validation unknown.',{attribution:'agent',channel:'final'}),
    withRole(8,'user','Explain the string tool_call and AGENTS.md.'),
  ]);await runtime.tick();
  const record=(await materials.list()).items[0]!;assert.equal(record.schemaVersion,CODING_DIALOGUE_SCHEMA_VERSION);
  const text=(await materials.read(record.ref,{length:12000})).text;
  for(const secret of ['PRIVATE_TOOL_CALL_FIXTURE','PRIVATE_TOOL_RESULT_FIXTURE','PRIVATE_TOOL_DELTA_FIXTURE','PRIVATE_STRUCTURED_HOST_FIXTURE','PRIVATE_LEGACY_HOST_FIXTURE','PRIVATE_PAGE_FIXTURE']){
    assert.equal((await materials.list({query:secret})).items.length,0);assert.ok(!text.includes(secret));
    assert.ok((await materials.evidence(await materials.evidenceIds(record.ref))).every(evidence=>!evidence.ocrText?.includes(secret)));
  }
  assert.match(text,/Generated decision: retain the workspace/);assert.match(text,/Generated report: completed; device validation unknown/);
  assert.match(text,/Explain the string tool_call and AGENTS.md/);assert.match(text,/Attribution: human/);assert.match(text,/Attribution: agent · Channel: final/);assert.match(text,/Attribution: human/);
  assert.equal(record.origin.firstAt,event(0).observedAt);assert.equal(record.origin.lastAt,event(8).observedAt);
});

test('tool-only appends advance the private archive checkpoint without changing conversation revision, times or anchors',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  await sources.upsert('coding',event(0,'Generated visible request'));await runtime.tick();
  const before=(await materials.list()).items[0]!,anchors=await materials.evidenceIds(before.ref),checkpoint=(await materials.codingBase(before.id))!;
  const tool=event(1,'PRIVATE_APPENDED_TOOL_FIXTURE');await sources.upsert('coding',{...tool,document:{...tool.document,coding:{...tool.document.coding,role:'tool_result',branch:'tool-only-metadata'}}});await runtime.tick();
  const after=(await materials.list()).items[0]!,current=(await materials.codingBase(after.id))!;
  assert.equal(after.revision,before.revision);assert.equal(after.origin.lastAt,before.origin.lastAt);assert.deepEqual(await materials.evidenceIds(after.ref),anchors);
  assert.equal(current.headCount,checkpoint.headCount+1);assert.notEqual(current.archiveCheckpoint,checkpoint.archiveCheckpoint);
  assert.equal((await materials.list({query:'PRIVATE_APPENDED_TOOL_FIXTURE'})).items.length,0);
  await sources.upsert('coding',event(2,'Generated next visible request'));await runtime.tick();
  const visible=(await materials.list()).items[0]!;assert.notEqual(visible.revision,before.revision);assert.equal(visible.origin.lastAt,event(2).observedAt);
  assert.match((await materials.read(visible.ref,{length:12000})).text,/Generated next visible request/);
});

test('a private tool revision rebuild after visible append preserves the exact conversation and its evidence',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  const rawTool=event(1,'PRIVATE_TOOL_FIRST_REVISION'),tool={...rawTool,document:{...rawTool.document,coding:{...rawTool.document.coding,role:'tool_result'}}};
  await sources.upsertBatch('coding',[event(0,'Generated initial request'),tool]);await runtime.tick();
  await sources.upsert('coding',event(2,'Generated later response'));await runtime.tick();
  const before=(await materials.list()).items[0]!,anchors=await materials.evidenceIds(before.ref),base=(await materials.codingBase(before.id))!;
  await sources.upsert('coding',{...tool,revision:'2',text:'PRIVATE_TOOL_REPLACEMENT',observedAt:'2026-09-25T01:00:00Z'});await runtime.tick();
  const after=(await materials.list()).items[0]!,current=(await materials.codingBase(after.id))!;
  assert.equal(after.revision,before.revision);assert.deepEqual(after.artifacts,before.artifacts);assert.deepEqual(await materials.evidenceIds(after.ref),anchors);
  assert.equal(after.origin.lastAt,before.origin.lastAt);assert.notEqual(current.appendEpoch,base.appendEpoch);
  assert.equal((await materials.list({query:'PRIVATE_TOOL_REPLACEMENT'})).items.length,0);
});

test('multi-part host envelopes and confirmed final replies retain exact provenance',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  const host='<environment_context><cwd>/generated/project</cwd></environment_context>',parts=[host.slice(0,25),host.slice(25)];
  const hostItems=parts.map((text,part)=>{const item=event(part,text);return {...item,document:{...item.document,coding:{...item.document.coding,eventId:'legacy-host',part,parts:2}}};});
  const delta=(i:number,text:string)=>{const item=event(i,text);return {...item,document:{...item.document,recordedAt:`2026-06-01T00:00:0${i}.000Z`,coding:{...item.document.coding,provider:'kimi',projectKey:'kimi-project',sessionId:'streamed-session',role:'assistant',attribution:'agent',channel:'final'}}};};
  await sources.upsertBatch('coding',[...hostItems,delta(2,'Hel'),delta(3,'lo 🌱')]);await runtime.tick();
  const codexRecord=(await materials.list()).items.find(record=>record.origin.provider==='codex')!,kimiRecord=(await materials.list()).items.find(record=>record.origin.provider==='kimi')!;
  assert.doesNotMatch((await materials.read(codexRecord.ref,{length:12000})).text,/<environment_context>|generated\/project/);
  const text=(await materials.read(kimiRecord.ref,{length:12000})).text;
  assert.match(text,/Event: event-2 · Part: 0\/1 · Attribution: agent · Channel: final\n\nHel/);assert.match(text,/Event: event-3 · Part: 0\/1 · Attribution: agent · Channel: final\n\nlo 🌱/);
  assert.match(text,/Recorded: 2026-06-01T00:00:02.000Z/);assert.match(text,/Recorded: 2026-06-01T00:00:03.000Z/);
  assert.equal(kimiRecord.origin.firstAt,'2026-06-01T00:00:02.000Z');assert.equal(kimiRecord.origin.lastAt,'2026-06-01T00:00:03.000Z');
});

test('human and final assistant messages longer than the former 12000-character budget remain in the Coding material',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  const humanText='Generated long human request '+ 'h'.repeat(13000)+' HUMAN_END';
  const assistantText='Generated long final answer '+ 'a'.repeat(13000)+' ASSISTANT_END';
  const reply=event(1,assistantText);
  await sources.upsertBatch('coding',[event(0,humanText),{...reply,document:{...reply.document,coding:{...reply.document.coding,role:'assistant',attribution:'agent',channel:'final'}}}]);
  await runtime.tick();
  const record=(await materials.list()).items[0]!;
  assert.ok(record);assert.ok(record.blockCount>1,'long dialogue remains losslessly split across blocks');
  assert.ok(!record.fidelity.limitations?.includes('oversized_messages_omitted'));
  let text='',offset=0;for(;;){const page=await materials.read(record.ref,{offset,length:12000});text+=page.text;if(page.textRange.nextOffset===null)break;offset=page.textRange.nextOffset;}
  assert.match(text,/Generated long human request/);assert.match(text,/HUMAN_END/);
  assert.match(text,/Generated long final answer/);assert.match(text,/ASSISTANT_END/);
});

test('append reads only new refs, reuses prefix blocks and anchors, and keeps the pinned old revision',async t=>{
  const {store,materials,runtime,sources}=await fixture(t);
  await sources.upsertBatch('coding',Array.from({length:301},(_,i)=>event(i)));
  await runtime.tick();
  const before=(await materials.list()).items[0]!;assert.ok(before.blockCount>2);
  const base=(await materials.codingBase(materialId('coding',group)))!;assert.ok(base.lastBlock!.text.length<11999);
  const oldIds=await materials.evidenceIds(before.ref),oldTail=(await materials.read(before.ref,{offset:before.textLength-200,length:200})).text;
  const blockRows=Number((await store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_block_version'"))!.n);
  await sources.upsertBatch('coding',Array.from({length:10},(_,i)=>event(301+i,`New append marker ${i}`)));await runtime.tick();
  const after=(await materials.list()).items[0]!;assert.notEqual(after.revision,before.revision);
  assert.ok(Number((await store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_block_version'"))!.n)-blockRows<=2);
  assert.equal((await materials.read(before.ref,{offset:before.textLength-200,length:200})).text,oldTail);
  assert.equal((await materials.evidenceIds(after.ref))[0],oldIds[0]);assert.equal(await materials.isCurrentEvidence(oldIds[0]!),true);
  assert.equal(await materials.isCurrentEvidence(oldIds.at(-1)!),false);
  assert.equal((await materials.list({query:'New append marker 9'})).items[0]?.revision,after.revision);
  const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials,runtime);
  const currentIds=await materials.evidenceIds(after.ref);
  assert.equal(await reader.memories.isCurrentEvidence(oldIds[0]!),true,'reused prefix stays admissible to Memory');
  assert.equal(await reader.memories.isCurrentEvidence(oldIds.at(-1)!),false,'replaced tail cannot support Memory');
  const pipeline=fixtureMemoryPipeline({store,memories:reader.memories,admission:{
    materialAllowedForMemory:async ref=>await reader.materialAllowedForMemory(ref)},models:{model:()=> 'fixture-model',configured:()=>true},phases:{query:async()=>{throw Error('No model request expected');}}});
  t.after(()=>pipeline.close());
  const job=await pipeline.create({evidenceIds:[oldIds[0]!,currentIds.at(-1)!],originKey:after.ref});
  assert.equal(job.evidenceIds.length,2);
  await assert.rejects(async ()=>await pipeline.create({evidenceIds:[oldIds.at(-1)!]}),/superseded|changed|ready/i);
});

test('Coding blocks retain observation context through append without assigning one event date to the conversation',async t=>{
  const {store,materials,runtime,sources}=await fixture(t);
  const original=event(0,'Generated multi-block conversation. '.repeat(280));
  await sources.upsertBatch('coding',[0,1,2].map(i=>({...original,externalId:'bounded-'+i,document:{...original.document,recordedAt:'2026-05-01T08:00:00+08:00',timeBasis:'recorded',coding:{...original.document.coding,eventId:'bounded-'+i}}})));
  await runtime.tick();
  const before=(await materials.list()).items[0]!,old=await materials.evidence(await materials.evidenceIds(before.ref));
  assert.ok(old.length>2);
  for(const record of old){
    assert.equal(record.capturedAt,original.observedAt);
    assert.equal(record.provenance?.document?.contentRole,'transcript');
    assert.equal(record.provenance?.document?.recordedAt,undefined);
    assert.equal(record.provenance?.document?.timeBasis,'unknown');
  }
  assert.match(old[0]!.ocrText!,/Recorded: 2026-05-01T08:00:00\+08:00/,'event-specific dates stay in the labeled event text');
  const oldTailContext=(await materials.codingBase(before.id))!.lastBlock!.evidenceContext;
  const added=event(3,'Generated appended message. '.repeat(300));
  await sources.upsert('coding',{...added,document:{...added.document,recordedAt:'2026-05-02T08:00:00+08:00',timeBasis:'recorded'}});
  await runtime.tick();
  const after=(await materials.list()).items[0]!,current=await materials.evidence(await materials.evidenceIds(after.ref));
  assert.equal(current[0]!.id,old[0]!.id,'unchanged prefix keeps its evidence and context');
  assert.deepEqual((await materials.evidence([old.at(-1)!.id]))[0],old.at(-1),'the replaced tail keeps its historical context');
  assert.equal(current[old.length-1]!.capturedAt,oldTailContext!.observedAt,'a reused tail keeps the earlier observation');
  assert.equal(current.at(-1)!.capturedAt,added.observedAt,'new-only blocks use the appended event observation');
  assert.equal(current.at(-1)!.provenance?.document?.recordedAt,undefined);
  assert.equal((await materials.codingBase(after.id))!.lastBlock!.evidenceContext?.observedAt,added.observedAt);
  await materials.forget(after.id);
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM material_state WHERE kind='material_evidence_ctx'"))!.n,0);
});

test('one thousand generated Coding events form one complete searchable Material for model reads',async t=>{
  const {store,materials,runtime,sources}=await fixture(t);
  for(let first=0;first<1000;first+=500)
    await sources.upsertBatch('coding',Array.from({length:500},(_,i)=>event(first+i)));
  await runtime.tick();
  const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials,runtime);
  const initial=(await reader.materialCatalog({query:'Generated Coding event 999'})).items;
  assert.equal(initial.length,1);
  assert.equal((await materials.list({sourceId:'coding'})).items.length,1);
  assert.equal((await store.db.get('SELECT count(*) n FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL'))!.n,0);
  const readAll=async (ref:string)=>{let text='',offset=0;
    for(;;){const page=await reader.materialRead({ref,offset,length:12000});text+=page.text;
      if(page.textRange.nextOffset===null)return text;offset=page.textRange.nextOffset;}
  };
  const first=initial[0]!;
  const initialText=await readAll(first.ref);
  assert.equal((initialText.match(/Event: event-\d+/g)??[]).length,1000);
  for(let i=0;i<1000;i++)assert.ok(initialText.includes(`Generated Coding event ${i}. ${'x'.repeat(200)}`));
  await sources.upsertBatch('coding',Array.from({length:50},(_,i)=>event(1000+i,`Added final marker ${i}`)));
  await runtime.tick();
  const current=(await reader.materialCatalog({query:'Added final marker 49'})).items;
  assert.equal(current.length,1);assert.equal(current[0]!.id,first.id);
  assert.notEqual(current[0]!.revision,first.revision);
  const currentText=await readAll(current[0]!.ref);
  assert.equal((currentText.match(/Event: event-\d+/g)??[]).length,1050);
  assert.ok(currentText.startsWith(initialText));
  for(let i=0;i<50;i++)assert.ok(currentText.includes(`Added final marker ${i}`));
  assert.equal((await materials.list({sourceId:'coding'})).items.length,1);
  assert.equal((await store.db.get('SELECT count(*) n FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL'))!.n,0);
  const prefix=await reader.materialRead({ref:current[0]!.ref,offset:0,length:4000});
  assert.ok(prefix.originalRefs.length>0);
  const originalId=evidenceRefId(prefix.originalRefs[0]!,'capture');assert.ok(originalId,'material originals carry an explicit capture namespace');
  assert.equal(await materials.isCurrentEvidence(originalId),true);
});

test('a second append after restart keeps pinned revisions and reuses the stable prefix',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-coding-reopen-'));
  let store=await openTestStore(directory),materials=new MaterialStore(store),runtime=new SourcePipelineRuntime(store,materials,[],testScope(t));
  await runtime.ready;
  let sources=new SourceStore(store,runtime);
  await sources.register({id:'coding',name:'Generated Coding',kind:'coding-agent',deviceId:'fixture-device',platform:'macos'});
  t.after(async()=>{await runtime.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  await sources.upsertBatch('coding',Array.from({length:301},(_,i)=>event(i)));
  await runtime.tick();
  await sources.upsertBatch('coding',Array.from({length:10},(_,i)=>event(301+i,`First append marker ${i}`)));
  await runtime.tick();
  const first=(await materials.list()).items[0]!,firstText=(await materials.read(first.ref,{offset:first.textLength-300,length:300})).text;
  const firstAnchors=await materials.evidenceIds(first.ref);
  const prefix=firstAnchors[0]!,tail=firstAnchors.at(-1)!;
  await runtime.close();await store.close();
  store=await openTestStore(directory);materials=new MaterialStore(store);runtime=new SourcePipelineRuntime(store,materials,[],testScope(t));
  await runtime.ready;sources=new SourceStore(store,runtime);
  await sources.upsertBatch('coding',Array.from({length:10},(_,i)=>event(311+i,`Second append marker ${i}`)));await runtime.tick();
  const second=(await materials.list()).items[0]!;
  assert.equal((await materials.read(first.ref,{offset:first.textLength-300,length:300})).text,firstText);
  assert.equal(await materials.isCurrentEvidence(prefix),true);
  assert.equal(await materials.isCurrentEvidence(tail),false);
  assert.equal((await materials.list({query:'First append marker 9'})).items[0]?.revision,second.revision);
  assert.equal((await materials.list({query:'Second append marker 9'})).items[0]?.revision,second.revision);
});

test('revision replacement rejects the append epoch and rebuilds the current text',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  await sources.upsertBatch('coding',Array.from({length:120},(_,i)=>i===0?event(0,'OLD_BODY_MARKER_0'):event(i)));
  await runtime.tick();const before=(await materials.list()).items[0]!;
  await sources.upsert('coding',{...event(0,'Replaced original event'),revision:'2',observedAt:'2026-09-25T01:00:00.000Z'});await runtime.tick();
  const after=(await materials.list()).items[0]!;assert.notEqual(after.revision,before.revision);
  assert.equal((await materials.list({query:'Replaced original event'})).items[0]?.revision,after.revision);
  assert.equal((await materials.list({query:'OLD_BODY_MARKER_0'})).items.length,0);
  assert.match((await materials.read(before.ref,{length:12000})).text,/OLD_BODY_MARKER_0/);
});

test('a tombstone revokes stale Material and Memory anchors before reorganization',async t=>{
  const {materials,runtime,sources,store}=await fixture(t);
  await sources.upsertBatch('coding',[event(0,'SECRET_DELETE_ME'),event(1,'Surviving generated event')]);await runtime.tick();
  const before=(await materials.list()).items[0]!,anchor=(await materials.evidenceIds(before.ref))[0]!,reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials);
  assert.equal(await reader.memories.isCurrentEvidence(anchor),true);
  await sources.upsert('coding',{...event(0,''),revision:'2',observedAt:'2026-09-25T01:00:00.000Z',deleted:true});
  assert.equal(await materials.get(before.ref),undefined);assert.equal((await materials.list({query:'SECRET_DELETE_ME'})).items.length,0);
  assert.equal((await materials.evidence([anchor])).length,0);assert.equal(await reader.memories.isCurrentEvidence(anchor),false);
  await assert.rejects(async ()=>await reader.materialRead({ref:before.ref}),{statusCode:404});
  await runtime.tick();
  assert.equal((await materials.list({query:'SECRET_DELETE_ME'})).items.length,0);
  assert.equal((await materials.list({query:'Surviving generated event'})).items.length,1);
  assert.equal(await materials.get(before.ref),undefined);
});

test('repeated tombstone republishes an unchanged visible projection at a fresh privacy sequence',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  await sources.upsertBatch('coding',[{...event(0,''),deleted:true},event(1,'Surviving event')]);await runtime.tick();
  const before=(await materials.list()).items[0]!;
  await sources.upsert('coding',{...event(0,''),revision:'2',observedAt:'2026-09-25T01:00:00.000Z',deleted:true});
  assert.equal(await materials.get(before.ref),undefined);
  await runtime.tick();const after=(await materials.list()).items[0]!;
  assert.ok(after);assert.notEqual(after.revision,before.revision);
  assert.equal(await materials.get(before.ref),undefined);
  assert.equal((await materials.list({query:'Surviving event'})).items[0]?.revision,after.revision);
});

test('an exact tombstone replay keeps the rebuilt Material visible while a mixed new deletion revokes its own group',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  const other=(i:number,text:string)=>{const item=event(i,text);return {...item,externalId:'other-'+i,document:{...item.document,coding:{...item.document.coding,sessionId:'other-generated-session',eventId:'other-'+i}}};};
  await sources.upsertBatch('coding',[event(0,'FIRST_DELETED_BODY'),event(1,'First surviving event'),other(0,'SECOND_DELETED_BODY'),other(1,'Second surviving event')]);await runtime.tick();
  const firstId=materialId('coding',group),secondId=materialId('coding',JSON.stringify(['codex','generated-project','other-generated-session']));
  const firstBefore=(await materials.get(firstId))!;
  const deletion={...event(0,''),revision:'2',observedAt:'2026-09-25T01:00:00.000Z',deleted:true};await sources.upsert('coding',deletion);assert.equal(await materials.get(firstBefore.ref),undefined);await runtime.tick();
  const first=(await materials.get(firstId))!,second=(await materials.get(secondId))!;assert.ok(first&&second);assert.notEqual(first.revision,firstBefore.revision);
  assert.equal((await sources.upsert('coding',deletion)).duplicate,true);assert.equal((await materials.get(firstId))?.revision,first.revision);await runtime.tick();
  assert.equal((await materials.get(firstId))?.revision,first.revision);assert.match((await materials.read(first.ref,{length:12000})).text,/First surviving event/);
  const nextDeletion={...other(0,''),revision:'2',observedAt:'2026-09-25T01:00:00.000Z',deleted:true};const mixed=await sources.upsertBatch('coding',[deletion,nextDeletion]);assert.deepEqual(mixed.receipts.map(receipt=>receipt.duplicate),[true,false]);
  assert.equal((await materials.get(firstId))?.revision,first.revision,'the already processed tombstone does not re-redact an unrelated unchanged group');assert.equal(await materials.get(second.ref),undefined);
  await runtime.tick();assert.equal((await materials.get(firstId))?.revision,first.revision);const current=(await materials.get(secondId))!;assert.ok(current);assert.notEqual(current.revision,second.revision);assert.match((await materials.read(current.ref,{length:12000})).text,/Second surviving event/);assert.equal((await materials.list({query:'SECOND_DELETED_BODY'})).items.length,0);
});

test('pausing a source preserves previously published Material',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  await sources.upsert('coding',event(0));await runtime.tick();const before=(await materials.list()).items[0]!;
  await sources.update('coding',{enabled:false});
  assert.equal((await materials.get(before.ref))?.revision,before.revision);
  assert.equal((await materials.list({query:'Generated Coding event 0'})).items[0]?.revision,before.revision);
  await assert.rejects(sources.upsert('coding',event(1)),/paused/i);
});

test('a paused coding source keeps already accepted conversation published',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  await sources.upsert('coding',event(0));
  await sources.update('coding',{enabled:false});
  await runtime.tick();
  assert.equal((await materials.list({query:'Generated Coding event 0'})).items.length,1);
  await assert.rejects(sources.upsert('coding',event(1)),/paused/i);
  await sources.update('coding',{enabled:true});
  await runtime.tick();
  assert.equal((await materials.list({query:'Generated Coding event 0'})).items.length,1);
});

test('changing intake retention preserves interpretation of an already accepted coding receipt',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  await sources.upsert('coding',event(0,'Original body accepted before retention changed'));
  await sources.update('coding',{retention:'reference'});
  await runtime.tick();
  const material=(await materials.list({query:'Original body accepted'})).items[0]!;
  assert.match((await materials.read(material.ref)).text,/Original body accepted before retention changed/);
  await assert.rejects(sources.upsert('coding',event(1)),/references only/i);
});

test('chunk search finds boundary text and excludes superseded tails while pinned reads remain exact',async t=>{
  const {materials,store}=await fixture(t),id=materialId('coding','boundary-session');
  const draft:MaterialDraft={id,kind:'mote.coding-session',schemaVersion:2,title:'Generated boundary',
    origin:{sourceId:'coding',externalId:'boundary-session'},members:[{id:'archive',kind:'archive',ref:'archive:generated'}],
    blocks:[{id:'section-0',kind:'text',format:'markdown-fragment',text:'abc',memberIds:['archive']},
      {id:'section-1',kind:'text',format:'markdown-fragment',text:'def',memberIds:['archive']}],
    coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}};
  const first=await materials.publish(draft,{codingSnapshot:{checkpoint:'first',appendEpoch:0,headCount:2}});
  await materials.setSearchable(id,true);
  await materials.index!.tick();
  assert.equal((await materials.list({query:'cde'})).items[0]?.revision,first.revision);
  const append:MaterialAppendDraft={...draft,mode:'append',baseRevision:first.revision,reuseBlocks:1,
    blocks:[{id:'section-1',kind:'text',format:'markdown-fragment',text:'xyz',memberIds:['archive']}]};
  const second=await materials.publish(append,{expectedRevision:first.revision,codingSnapshot:{checkpoint:'second',appendEpoch:0,headCount:3}});
  await materials.index!.tick();
  await assert.rejects(async ()=>await materials.publish(append,{expectedRevision:first.revision,
    codingSnapshot:{checkpoint:'stale',appendEpoch:0,headCount:4}}),{statusCode:409});
  assert.equal((await materials.read(first.ref)).text,'abcdef');assert.equal((await materials.read(second.ref)).text,'abcxyz');
  assert.equal((await materials.list({query:'cde'})).items.length,0);
  assert.equal((await materials.list({query:'cxy'})).items[0]?.revision,second.revision);
  // The partial GIN index is maintained directly on the search projection.
  assert.ok(await store.db.get("SELECT 1 FROM material_state WHERE kind='material_searchable' AND current"));
  await materials.forget(id);
  assert.deepEqual((await materials.list({query:'cxy'})).items,[]);
  assert.equal((await store.db.get("SELECT count(*) n FROM material_state WHERE kind IN ('material_searchable','material_block','material_block_version')"))!.n,0);
  assert.equal((await store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_payload'"))!.n,0);
});


test('owner context correction survives Coding append without exposing raw tool bodies',async t=>{
  const {materials,runtime,sources}=await fixture(t);
  await sources.upsert('coding',event(0,'Generated visible request'));await runtime.tick();
  const first=(await materials.list()).items[0]!,corrected=await materials.correctContext(first.id,first.revision,'mixed');
  assert.equal(await materials.get(first.ref),undefined);
  const tool=event(1,'PRIVATE_CONTEXT_TOOL_FIXTURE');await sources.upsert('coding',{...tool,document:{...tool.document,coding:{...tool.document.coding,role:'tool_result'}}});await runtime.tick();
  assert.equal((await materials.get(first.id))?.attributionContext?.ownerRelation,'mixed');
  await sources.upsert('coding',event(2,'Generated appended owner request'));await runtime.tick();
  const current=(await materials.get(first.id))!,page=await materials.read(current.ref,{length:12000});
  assert.equal(current.attributionContext?.correction?.version,corrected.attributionContext?.correction?.version);
  assert.ok(page.spans.every(span=>span.attributionContext.ownerRelation==='mixed'));
  assert.match(page.text,/Generated appended owner request/);assert.doesNotMatch(page.text,/PRIVATE_CONTEXT_TOOL_FIXTURE/);
});
