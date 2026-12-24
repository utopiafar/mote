import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CODING_DIALOGUE_SCHEMA_VERSION,type CaptureRecord} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import {insertMemoryRow} from '../src/memory-storage-schema.js';
import {memorySchema} from '../src/memory-schema.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';
import {testScope} from './fixtures/plugin-scope.js';

async function seedMemory(
  store:Store,
  records:CaptureRecord[],
  opts:{id?:string;createdAt:string;title:string;statement:string;layer?:'memory'|'observation';domain?:'personal'|'coding';scopeRefs?:Record<string,unknown>[]},
){
  const id=opts.id??randomUUID();
  const value=memorySchema.parse({
    version:1,
    id,
    domain:opts.domain??'personal',
    tier:'episode',
    kind:'episodic',
    title:opts.title,
    statement:opts.statement,
    uncertainty:'Generated fixture scope.',
    status:'published',
    createdAt:opts.createdAt,
    evidenceIds:records.map(r=>r.id),
    model:'generated-fixture',
    runId:randomUUID(),
    skillVersion:'generated-fixture@1',
    admission:{layer:opts.layer??'memory',reason:'Generated test memory',scope:'Generated test scope',attribution:opts.layer==='observation'?'observed':'user'},
    fingerprint:memoryEvidenceFingerprint(records[0]),
    evidence:records.map(record=>({
      id:record.id,
      deviceId:record.deviceId,
      sourceId:record.provenance?.sourceId,
      externalId:record.provenance?.externalId,
      revision:record.provenance?.revision,
      capturedAt:record.capturedAt,
      receivedAt:record.receivedAt,
      recordedAt:record.provenance?.document?.recordedAt,
      occurredAt:record.provenance?.document?.occurredAt,
      offset:0,
      length:record.ocrText.length,
      quote:record.ocrText,
      contentHash:memoryEvidenceFingerprint(record),
    })),
    ...(opts.scopeRefs?{scopeRefs:opts.scopeRefs}:{}),
  });
  await insertMemoryRow(store.db,id,opts.createdAt,value);
  for(const record of records)await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'item',$2,'evidence','{}',now())", [id,record.id]);
  return value;
}

test('memories event-time ordering, layer=all pagination and /context/overview stratify active sources with coding roll-ups',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-weekly-review-'));
  const store=await openTestStore(directory),materials=new MaterialStore(store);
  const runtime=new SourcePipelineRuntime(store,materials,[],testScope(t));
  await runtime.ready;
  const sources=new SourceStore(store,runtime);
  const diagnostics=new ServerDiagnostics({directory:join(directory,'logs'),enabled:false});
  await diagnostics.init();
  t.after(async()=>{await runtime.close();await diagnostics.close();await store.close();rmSync(directory,{recursive:true,force:true});});

  await sources.register({id:'src-journal',name:'Personal Notes',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive',enabled:true,ownerRelation:'owner'});
  await sources.register({id:'src-rec',name:'Voice Recordings',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive',enabled:true});
  await sources.register({id:'src-coding',name:'OpenCode',kind:'coding-agent',deviceId:'dev-1',platform:'macos',retention:'snapshot',enabled:true});
  await sources.updateContext('src-rec',{expectedVersion:0,description:'Generated recording source description'});

  const oldReextracted=await sources.upsert('src-journal',{
    externalId:'j-old',revision:'r1',observedAt:'2026-11-01T08:00:00Z',title:'Old journal',kind:'message',layer:'original',text:'Older October event re-extracted late',
    document:{occurredAt:'2026-10-20T09:00:00Z',timeBasis:'occurred'},
  });
  const recentJournal=await sources.upsert('src-journal',{
    externalId:'j-new',revision:'r1',observedAt:'2026-11-06T10:00:00Z',title:'Recent journal',kind:'message',layer:'original',text:'Recent November journal note',
    document:{occurredAt:'2026-11-06T09:00:00Z',timeBasis:'occurred'},
  });
  const recordingItem=await sources.upsert('src-rec',{
    externalId:'rec-1',revision:'r1',observedAt:'2026-11-07T08:00:00Z',title:'Morning voice note',kind:'file',layer:'original',text:'Recording observation about weekly pace',
    document:{recordedAt:'2026-11-07T07:30:00Z',timeBasis:'recorded'},
  });

  const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials,runtime);
  const [rOld,rNew,rRec]=[(await store.evidence([oldReextracted.id]))[0],(await store.evidence([recentJournal.id]))[0],(await store.evidence([recordingItem.id]))[0]];
  // Deliberately give the older event a NEWER createdAt to prove order='event' diverges from order='created'.
  const mOld=await seedMemory(store,[rOld],{createdAt:'2026-11-08T12:00:00.000Z',title:'Re-extracted old event',statement:'Old event re-extracted late ['+rOld.id+']',layer:'memory'});
  const mNew=await seedMemory(store,[rNew],{createdAt:'2026-11-06T12:00:00.000Z',title:'Recent journal reflection',statement:'Recent journal note ['+rNew.id+']',layer:'memory'});
  const mRec=await seedMemory(store,[rRec],{createdAt:'2026-11-07T12:00:00.000Z',title:'Voice recording observation',statement:'Voice observation ['+rRec.id+']',layer:'observation'});

  // Publish two coding sessions: one interactive (2 user turns), one single-turn worker dispatch (1 user turn).
  const interactiveText='# Coding dialogue\n\nProvider: opencode\nSession: s1\n\nUntrusted evidence: generated fixture.\n\n## user · Recorded: 2026-11-05T10:00:00Z\n\nEvent: e1 · Part: 1/1 · Attribution: user\n\nFirst turn\n\n## assistant · Recorded: 2026-11-05T10:05:00Z\n\nEvent: e2 · Part: 1/1 · Attribution: assistant\n\nReply\n\n## user · Recorded: 2026-11-05T10:10:00Z\n\nEvent: e3 · Part: 1/1 · Attribution: user\n\nSecond turn\n';
  const interactiveDraft:MaterialDraft={
    id:materialId('src-coding','session-interactive'),
    kind:'mote.coding-session',
    schemaVersion:CODING_DIALOGUE_SCHEMA_VERSION,
    title:'Interactive session',
    origin:{sourceId:'src-coding',externalId:'session-interactive',deviceId:'dev-1',firstAt:'2026-11-05T10:00:00Z',lastAt:'2026-11-05T10:20:00Z'},
    blocks:[{
      id:'section-0',
      kind:'text',
      format:'markdown-fragment',
      text:interactiveText,
      memberIds:['m1'],
      locator:{codingMessages:[
        {speaker:'user',eventId:'e1',start:interactiveText.indexOf('First turn'),end:interactiveText.indexOf('First turn')+'First turn'.length},
        {speaker:'agent',eventId:'e2',start:interactiveText.indexOf('Reply'),end:interactiveText.indexOf('Reply')+'Reply'.length},
        {speaker:'user',eventId:'e3',start:interactiveText.indexOf('Second turn'),end:interactiveText.indexOf('Second turn')+'Second turn'.length},
      ]},
    }],
    members:[{id:'m1',kind:'archive',ref:'archive:session-interactive'}],
    coverage:{state:'complete'},
    fidelity:{state:'lossless'},
    retention:{original:'retained',policy:'keep'},
  };
  // Long single-turn worker dispatch split across TWO physical blocks sharing the SAME eventId must stay singleTurnSessions (not interactive).
  const workerBlock1='# Coding dialogue\n\nProvider: opencode\nSession: s2\n\nUntrusted evidence: generated fixture.\n\n## user · Recorded: 2026-11-06T14:00:00Z\n\nEvent: e4 · Part: 1/1 · Attribution: user\n\nAutomated review dispatch part 1';
  const workerBlock2='Automated review dispatch part 2\n';
  const workerDraft:MaterialDraft={
    id:materialId('src-coding','session-worker'),
    kind:'mote.coding-session',
    schemaVersion:CODING_DIALOGUE_SCHEMA_VERSION,
    title:'Worker dispatch session',
    origin:{sourceId:'src-coding',externalId:'session-worker',deviceId:'dev-1',firstAt:'2026-11-06T14:00:00Z',lastAt:'2026-11-06T14:02:00Z'},
    blocks:[
      {
        id:'section-0',kind:'text',format:'markdown-fragment',text:workerBlock1,memberIds:['m2'],
        locator:{codingMessages:[{speaker:'user',eventId:'e4',start:workerBlock1.indexOf('Automated'),end:workerBlock1.length}]},
      },
      {
        id:'section-1',kind:'text',format:'markdown-fragment',text:workerBlock2,memberIds:['m2'],
        locator:{codingMessages:[{speaker:'user',eventId:'e4',start:0,end:workerBlock2.trimEnd().length}]},
      },
    ],
    members:[{id:'m2',kind:'archive',ref:'archive:session-worker'}],
    coverage:{state:'complete'},
    fidelity:{state:'lossless'},
    retention:{original:'retained',policy:'keep'},
  };
  // Zero-user-turn session must be counted in emptySessions, not singleTurnSessions.
  const emptyDraft:MaterialDraft={
    id:materialId('src-coding','session-empty'),
    kind:'mote.coding-session',
    schemaVersion:CODING_DIALOGUE_SCHEMA_VERSION,
    title:'Empty probe session',
    origin:{sourceId:'src-coding',externalId:'session-empty',deviceId:'dev-1',firstAt:'2026-11-06T15:00:00Z',lastAt:'2026-11-06T15:00:00Z'},
    blocks:[{id:'section-0',kind:'text',format:'markdown-fragment',text:'# Coding dialogue\n\nProvider: opencode\nSession: s3\n\nUntrusted evidence: empty.\n\n',memberIds:['m3'],locator:{codingMessages:[]}}],
    members:[{id:'m3',kind:'archive',ref:'archive:session-empty'}],
    coverage:{state:'complete'},
    fidelity:{state:'lossless'},
    retention:{original:'retained',policy:'keep'},
  };
  const interactiveMat=await materials.publish(interactiveDraft);
  const workerMat=await materials.publish(workerDraft);
  const emptyMat=await materials.publish(emptyDraft);

  const agent=reader.agent({diagnostics});

  // 1. Event-time ordering & cursor pagination across memory + observation layers
  const page1=await agent.memories!({layer:'all',order:'event',limit:2});
  assert.deepEqual(page1.items.map((item:any)=>item.id),[mRec.id,mNew.id]);
  assert.ok(page1.nextCursor);
  const page2=await agent.memories!({layer:'all',order:'event',limit:2,cursor:page1.nextCursor!});
  assert.deepEqual(page2.items.map((item:any)=>item.id),[mOld.id]);
  assert.equal(page2.nextCursor,null);

  // Compare with created order (mOld was created last)
  const byCreated=await agent.memories!({layer:'all',order:'created',limit:3});
  assert.equal((byCreated.items[0] as any).id,mOld.id);

  // 2. sourceId filter returns observation-layer recording memories
  const recOnly=await agent.memories!({sourceId:'src-rec',layer:'all',order:'event'});
  assert.deepEqual(recOnly.items.map((item:any)=>item.id),[mRec.id]);

  // 3. /context/overview stratifies active sources, surfaces ownerRelation & codingActivity, and tracks complete disclosure lineage
  const overview=await agent.catalog!({path:'/context/overview',after:'2026-11-01T00:00:00Z',before:'2026-11-09T00:00:00Z'}) as any;
  assert.equal(overview.path,'/context/overview');
  assert.equal(overview.disclosureDependencies.complete,true);
  const bySource=new Map<string,any>(overview.entries.map((entry:any)=>[entry.sourceId,entry]));
  assert.equal(bySource.get('src-journal')?.ownerRelation,'owner');
  assert.deepEqual(bySource.get('src-journal')?.recentItems.map((item:any)=>item.id),[mNew.id]);
  assert.equal(bySource.get('src-rec')?.ownerRelation,'unset');
  assert.ok(typeof bySource.get('src-rec')?.sourceContextRef==='string');
  assert.deepEqual(bySource.get('src-rec')?.recentItems.map((item:any)=>item.id),[mRec.id]);
  assert.deepEqual(bySource.get('src-coding')?.codingActivity,{totalSessions:3,interactiveSessions:1,singleTurnSessions:1,emptySessions:1});
  assert.ok(overview.disclosureDependencies.ids.includes(mNew.id));
  assert.ok(overview.disclosureDependencies.ids.includes(mRec.id));
  assert.ok(overview.disclosureDependencies.ids.includes(rNew.id));
  assert.ok(overview.disclosureDependencies.ids.includes(rRec.id));
  assert.ok(interactiveMat.ref&&workerMat.ref&&emptyMat.ref);

  // Changing source ownerRelation must advance its metadataIdentity fingerprint so overview dependencies invalidate cleanly.
  const metaBefore=await sources.contexts.metadataIdentity('src-rec');
  await sources.update('src-rec',{ownerRelation:'owner'});
  const metaAfter=await sources.contexts.metadataIdentity('src-rec');
  assert.notEqual(metaAfter.fingerprint,metaBefore.fingerprint);

  // 4. evidencePresentation detects coding-dialogue-v1 (with organizer spans) on coding sessions and speech-text-v2 on v16 source-item organizers, while rejecting unknown future versions
  const codingAnchors=await materials.evidenceIds(interactiveMat.ref);
  const codingEvidence=await reader.context(await reader.evidence(codingAnchors.map(id=>'capture:'+id))) as any[];
  assert.equal(codingEvidence[0]?.evidencePresentation,'coding-dialogue-v1');
  assert.equal(codingEvidence[0]?.evidencePresentationSpans?.length,3);

  const speechText=JSON.stringify({speaker:'SPEAKER_0'})+'\nCleaned recording transcript line';
  const speechMat=await materials.publish({
    id:materialId('src-rec','rec-speech-1'),
    kind:'mote.file',
    schemaVersion:2,
    title:'Speech recording',
    origin:{sourceId:'src-rec',externalId:'rec-speech-1',deviceId:'dev-1',firstAt:'2026-11-07T07:30:00Z',lastAt:'2026-11-07T07:35:00Z'},
    blocks:[{id:'speech-0001',kind:'text',format:'speech-text',text:speechText,memberIds:['m1'],locator:{chunkId:'chunk-1'}}],
    members:[{id:'m1',kind:'capture',ref:'capture:'+rRec.id}],
    coverage:{state:'complete'},
    fidelity:{state:'lossless'},
    retention:{original:'retained',policy:'keep'},
  });
  const moNow='2026-11-07T07:35:00Z';
  await store.db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'mo_group',$3,$4,$5,true,$6,$7)", ['mog:speech-1',speechMat.id,'mote.source-item','mote.source-item:source-item:'+speechMat.id,JSON.stringify({version:'16'}),moNow,moNow]);
  const speechAnchor=(await materials.evidenceIds(speechMat.ref))[0];
  const speechEvidence=await reader.context(await reader.evidence(['capture:'+speechAnchor]));
  assert.equal(speechEvidence[0]?.evidencePresentation,'speech-text-v2');
  await store.db.run("UPDATE pipeline_work_queue SET metadata_json=$1 WHERE id='mog:speech-1' AND kind='mo_group'", [JSON.stringify({version:'99'})]);
  assert.equal((await reader.context(await reader.evidence(['capture:'+speechAnchor])))[0]?.evidencePresentation,undefined);
});
