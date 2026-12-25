import {materialMemoryRequestId} from '../src/unified-storage.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
  ambientContextSchema,
  attributionContextSchema,
  formatEvidenceRef,
  ownerIdentityConfigSchema,
  type AmbientContext,
  type AttributionContext,
  type QueryInput,
  type QueryResult,
} from '@mote/shared';
import {hasMeaningfulAttribution} from '@mote/shared/fingerprints';
import {buildApp} from '../src/app.js';
import {identityConfigSchema,type ConfigurationPlatformOptions} from '../src/config.js';
import {importMemoryProgress} from '../src/import-memory-progress.js';
import {materialId} from '../src/materials.js';
import {DEFAULT_MEMORY_INPUT_SCOPE} from '../src/memory-input-authorization.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';

const token='generated-read-time-attr-token';
const headers={authorization:'Bearer '+token};

async function createNode(t:test.TestContext,onQuery?:(input:QueryInput)=>Promise<QueryResult>){
  const dir=mkdtempSync(join(tmpdir(),'mote-rt-attr-'));
  const config:ConfigurationPlatformOptions={
    path:join(dir,'mote.yaml'),
    privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{
      version:1,revision:0,
      storage:{dataDir:dir,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},
      models:{
        deployment:{model:onQuery?'generated-model':'',apiKey:onQuery?'generated-key':'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''},
      },
      diagnostics:{level:'silent'},
    },
  };
  const node=await buildApp(config,{
    backgroundWorker:false,
    agent:{
      configured:Boolean(onQuery),
      configuredFor:()=>Boolean(onQuery),
      query:onQuery??(async()=>{throw Error('Unexpected model call');}),
      close:async()=>{},
    },
  });
  await node.app.ready();
  if(onQuery)await authorizeFixtureModels(node);
  t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
  return node;
}

test('attributionContextSchema rejects read-time ambient fields while ambientContextSchema accepts them separately',()=>{
  const replyId=randomUUID();
  const base:AttributionContext={
    version:1,
    ownerRelation:'unknown',
    basis:'owner_material',
    correction:{version:1,ownerRelation:'unknown'},
    itemAnnotations:[{targetId:replyId,revision:1,fingerprint:'b'.repeat(64),note:'The owner.'}],
  };
  const ambient:AmbientContext={
    ownerIdentity:{version:1,fingerprint:'a'.repeat(64),canonicalName:'林舟',confirmed:true,personalMonologueIsOwner:true},
    voiceprintSpeakers:[{speakerLabel:'SPEAKER_00',name:'林舟',role:'owner',confidence:0.97,matchBasis:'anchor'}],
    callParticipantContext:{isCallRecording:true,contactName:'陈明',isServiceNumber:false,ownerAlwaysPresent:true},
  };
  assert.equal(attributionContextSchema.safeParse(base).success,true);
  assert.equal(ambientContextSchema.safeParse(ambient).success,true);
  for(const key of ['ownerIdentity','voiceprintSpeakers','callParticipantContext'] as const){
    assert.equal(attributionContextSchema.safeParse({...base,[key]:ambient[key]}).success,false,`AttributionContext must reject ${key}`);
  }
  assert.equal(ambientContextSchema.safeParse({...ambient,ownerRelation:'owner'}).success,false);
  assert.equal(hasMeaningfulAttribution({version:1,ownerRelation:'unknown',basis:'default'}),false);
  assert.equal(hasMeaningfulAttribution(base),true);
  assert.equal(identityConfigSchema,ownerIdentityConfigSchema);
});

test('identityConfigSchema matches shared ownerIdentityProfileSchema bounds and accepts offset datetimes',()=>{
  const valid=identityConfigSchema.safeParse({
    version:1,
    attributionVersion:1,
    canonicalName:'林舟',
    aliases:['阿舟'],
    phoneNumbers:['13900139000'],
    knownPeople:[{id:'p-1',name:'陈明',aliases:[],phoneNumbers:['13800138000']}],
    confirmed:true,
    confirmedAt:'2026-12-17T18:00:00+08:00',
    updatedAt:'2026-12-17T18:00:00+08:00',
    fingerprint:'a'.repeat(64),
  });
  assert.equal(valid.success,true);
  assert.equal(identityConfigSchema.safeParse({canonicalName:'x'.repeat(101)}).success,false);
  assert.equal(identityConfigSchema.safeParse({fingerprint:'not-a-sha256'}).success,false);
  assert.equal(identityConfigSchema.safeParse({fingerprint:''}).success,true);
  assert.equal(identityConfigSchema.safeParse({
    knownPeople:Array.from({length:201},(_,i)=>({id:`p-${i}`,name:`人${i}`,aliases:[],phoneNumbers:[]})),
  }).success,false);
});

test('confirming OwnerIdentity preserves MaterialStore.input, conflict digest, catalog receipt, and queued memory jobs while still invalidating on formal declaration changes',async t=>{
  let observedCalls=0;
  let observedOwnerIdentity:unknown;
  let observedCallContext:unknown;
  let observedTopLevelAmbient:unknown;
  let observedAttribution:Record<string,unknown>|undefined;
  const node=await createNode(t,async input=>{
    observedCalls++;
    const members=(input.taskContext?.memoryWork as {members?:Array<{key:string;attributionContext?:Record<string,unknown>;ambientContext?:AmbientContext}>}|undefined)?.members??[];
    observedAttribution=members[0]?.attributionContext;
    observedOwnerIdentity=members[0]?.ambientContext?.ownerIdentity;
    observedCallContext=members[0]?.ambientContext?.callParticipantContext;
    observedTopLevelAmbient=(input as QueryInput&{ambientContext?:AmbientContext}).ambientContext;
    return {
      runId:'generated-rt-run',
      trace:[],
      citations:[],
      answer:JSON.stringify({
        memories:[],
        coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]})),
      }),
    };
  });
  await node.sources.register({id:'generated-notes',name:'Generated notes',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  await node.sources.register({id:'generated-notes-2',name:'Generated notes 2',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  const capture=await node.sources.upsert('generated-notes',{
    externalId:'note-1',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    title:'陈明(13900139000)_20261217080000.mp3',kind:'message',layer:'original',
    text:'Generated transcript body for queued memory check.',
  });
  while(await node.materialOrganizer.tick(50));
  const matA=(await node.materials.get(materialId('generated-notes','note-1')))!;
  // Second conflicting Material on the same capture to exercise materialDeclarations.digest.
  const matB=await node.materials.publish({
    id:materialId('generated-notes-2','note-1-alt'),kind:'mote.message',schemaVersion:1,title:'Alt projection',
    origin:{sourceId:'generated-notes-2',externalId:'note-1-alt'},
    members:[{id:capture.id,kind:'capture',ref:'capture:'+capture.id,revision:'1'}],
    blocks:[{id:'body',kind:'text',format:'plain',text:'Alt body',memberIds:[capture.id]}],
    coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'},
  });
  await node.materials.correctContext(matB.id,matB.revision,'third_party');

  const inputBefore=(await node.materials.input(matA.ref,['material']))!;
  const conflictBefore=(await node.materials.contextForEvidence((await node.store.evidence([capture.id]))[0])).materialDeclarations?.digest;
  assert.ok(conflictBefore);

  // Capture a MemoryCatalogMetadataReceipt before confirming identity.
  const anchorId=(await node.materials.evidenceIds(matA.ref))[0];
  const evidenceRecord=(await node.materials.evidence([anchorId]))[0];
  const receipt=(await node.evidenceReader.memoryCatalogMetadata({
    memoryWork:{members:[{id:anchorId,materialId:matA.id,sourceId:'generated-notes',attributionContext:evidenceRecord.attributionContext}]},
  }))!;
  assert.equal(await node.evidenceReader.memoryCatalogMetadataAllowed(receipt),true);

  // Enqueue a queued memory job BEFORE confirming OwnerIdentity.
  const queued=await node.memoryPipeline.create({evidenceIds:[anchorId]});
  assert.equal(queued.status,'queued');

  // Confirm OwnerIdentity AND add a known person matching the call-recording filename.
  const res=await node.app.inject({
    method:'POST',url:'/api/owner-identity/confirm',headers,
    payload:{
      canonicalName:'林舟',aliases:['阿舟'],
      knownPeople:[{id:'p-1',name:'陈明',aliases:[],phoneNumbers:['13900139000'],relation:'同事'}],
    },
  });
  assert.equal(res.statusCode,200,res.body);

  // All 3 fingerprints/digests/receipts must stay identical after confirming identity.
  const inputAfter=(await node.materials.input(matA.ref,['material']))!;
  assert.equal(inputAfter.fingerprint,inputBefore.fingerprint);
  assert.equal((await node.materials.contextForEvidence((await node.store.evidence([capture.id]))[0])).materialDeclarations?.digest,conflictBefore);
  assert.equal(await node.evidenceReader.memoryCatalogMetadataAllowed(receipt),true);
  // MaterialStore & EvidenceReader stay completely free of AmbientContext fields.
  const openMat=(await node.materials.get(matA.ref))! as unknown as {attributionContext?:Record<string,unknown>;ambientContext?:unknown};
  assert.equal(openMat.ambientContext,undefined);
  assert.equal(openMat.attributionContext?.ownerIdentity,undefined);
  assert.equal(openMat.attributionContext?.voiceprintSpeakers,undefined);
  assert.equal(openMat.attributionContext?.callParticipantContext,undefined);
  const rawEvidence=(await node.evidenceReader.evidence([formatEvidenceRef('capture',anchorId)]))[0] as unknown as {attributionContext?:Record<string,unknown>;ambientContext?:unknown};
  assert.ok(rawEvidence);
  assert.equal(rawEvidence.ambientContext,undefined);
  assert.equal(rawEvidence.attributionContext?.ownerIdentity,undefined);
  const rawMaterialRead=await node.evidenceReader.materialRead({ref:matA.ref}) as unknown as {material:{attributionContext?:Record<string,unknown>;ambientContext?:unknown}};
  assert.equal(rawMaterialRead.material.ambientContext,undefined);
  assert.equal(rawMaterialRead.material.attributionContext?.ownerIdentity,undefined);

  // AmbientContextResolver and the wrapped archiveReader expose live ambientContext separately.
  const resolvedAmbient=await node.featureServices.ambientContext.resolveForMaterial(matA.ref,matA.title);
  assert.equal(resolvedAmbient?.ownerIdentity?.confirmed,true);
  assert.equal(resolvedAmbient?.callParticipantContext?.knownPersonName,'陈明');
  const readerRecords=await node.featureServices.archiveReader.evidence({ids:[anchorId]});
  assert.equal(readerRecords[0]?.ambientContext?.ownerIdentity?.confirmed,true);
  assert.equal(readerRecords[0]?.ambientContext?.callParticipantContext?.knownPersonName,'陈明');
  assert.equal((readerRecords[0]?.attributionContext as Record<string,unknown>|undefined)?.ownerIdentity,undefined);
  const readerMat=await node.featureServices.archiveReader.materialRead!({ref:matA.ref,offset:0,length:50});
  assert.equal(readerMat.material.ambientContext?.ownerIdentity?.confirmed,true);
  assert.equal(readerMat.material.ambientContext?.callParticipantContext?.knownPersonName,'陈明');

  // The pre-existing queued job must run cleanly and receive the confirmed ownerIdentity
  // strictly via the ambientContext side-channel (never inside attributionContext).
  const completed=await node.memoryPipeline.run(queued.id);
  assert.equal(completed.status,'completed');
  assert.equal(observedCalls,1);
  assert.equal(observedAttribution?.ownerIdentity,undefined);
  assert.equal((observedOwnerIdentity as {canonicalName?:string}|undefined)?.canonicalName,'林舟');
  assert.equal((observedCallContext as {knownPersonName?:string}|undefined)?.knownPersonName,'陈明');
  assert.equal((observedTopLevelAmbient as AmbientContext|undefined)?.ownerIdentity?.canonicalName,'林舟');

  // Persisted memory_batches rows must never store ambientContext or read-time identity fields.
  const batchRows=await node.store.db.all('SELECT json::text AS json FROM memory_batches WHERE job_id=$1', [queued.id]) as {json:string}[];
  assert.ok(batchRows.length>=1);
  for(const row of batchRows){
    assert.equal(row.json.includes('"ambientContext"'),false);
    assert.equal(row.json.includes('"ownerIdentity"'),false);
  }

  // Formal owner annotation (itemAnnotations) MUST still change the input fingerprint.
  const latestA=(await node.materials.get(matA.id))!;
  const declared=await node.materials.declareContext(latestA.id,latestA.revision,{id:randomUUID(),question:'Who spoke?',answer:'Only 林舟.'});
  assert.notEqual((await node.materials.input(declared.ref,['material']))!.fingerprint,inputAfter.fingerprint);
});

test('superseded jobs persist superseded directly across DB, state(), material-memory-work, memoryControl, and importMemoryProgress',async t=>{
  const node=await createNode(t,async()=>{throw Error('Unexpected model call');});
  await node.sources.register({id:'generated-src',name:'Generated src',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  const cap=await node.sources.upsert('generated-src',{
    externalId:'doc-1',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    title:'Doc 1',kind:'message',layer:'original',text:'Initial body',
  });
  while(await node.materialOrganizer.tick(50));
  const mat=(await node.materials.get(materialId('generated-src','doc-1')))!;
  const anchorId=(await node.materials.evidenceIds(mat.ref))[0];
  const job=await node.memoryPipeline.create({evidenceIds:[anchorId]});

  // Simulate formal source correction that invalidates the queued batch before execution.
  await node.materials.correctContext(mat.id,mat.revision,'owner');
  const done=await node.memoryPipeline.run(job.id);
  assert.equal(done.status,'superseded');
  assert.equal('outcome' in done,false);
  assert.equal(done.execution?.status,'superseded');
  assert.equal(done.execution?.failure,undefined);
  assert.equal(JSON.parse(String((await node.store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]))!.json)).status,'superseded');
  assert.equal((await node.memoryPipeline.state(job.id)).status,'superseded');

  // Terminal superseded job is excluded from pendingTail and counted under superseded (not failed).
  assert.equal(await node.memoryBindingControl.port.pendingTail(),0);

  // importMemoryProgress classifies superseded non-workPackage jobs under superseded, not failed.
  await node.store.db.run('INSERT INTO memory_input_authorizations(source_id,input_key,scope,capture_id,authorized,received_at,job_id,binding_json,revoked_at) VALUES($1,$2,$3,$4,true,$5,$6,NULL,NULL) ON CONFLICT(source_id,input_key,scope) DO UPDATE SET authorized=true,job_id=excluded.job_id,revoked_at=NULL', ['generated-src',cap.id,DEFAULT_MEMORY_INPUT_SCOPE,cap.id,new Date(),job.id]);
  const progressWithPending=(await importMemoryProgress(node.store,[cap.id]))!;
  assert.equal(progressWithPending.failed,0);
  assert.equal(progressWithPending.pending,1);
  // Once no newer pending authorization remains, the superseded job reports under superseded, not failed.
  await node.store.db.run('DELETE FROM memory_input_authorizations WHERE capture_id=$1 AND scope!=$2', [cap.id,DEFAULT_MEMORY_INPUT_SCOPE]);
  const progress=(await importMemoryProgress(node.store,[cap.id]))!;
  assert.equal(progress.failed,0);
  assert.equal(progress.superseded,1);

  // MaterialMemoryWork parks superseded under memory_job_superseded (not memory_job_failed).
  const requestId=materialMemoryRequestId(mat.id,DEFAULT_MEMORY_INPUT_SCOPE);
  const request={material_id:mat.id,scope:DEFAULT_MEMORY_INPUT_SCOPE,revision:(await node.materials.get(mat.id))!.revision,required_json:'["material"]',
    ready_at:0,job_id:job.id,error:null,input_key:cap.id,auto_authorized:1,binding_json:null,context_time:new Date().toISOString(),
    source_required_json:'["material"]',input_fingerprint:null};
  await node.store.db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES($1,$2,'material_memory_request',$3,$4,$5,true,now(),now()) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,
    content_text=excluded.content_text,current=true`,[requestId,mat.id,request.scope,cap.id,request]);
  await node.materialMemoryWork.drainBounded(node.memoryPipeline,true,10);
  const req=(await node.store.db.get('SELECT metadata_json FROM pipeline_work_queue WHERE id=$1',[requestId]))!.metadata_json;
  assert.equal(req.ready_at,Number.MAX_SAFE_INTEGER);
  assert.equal(req.error,'memory_job_superseded');
});

test('ignoring or obsoleting memory owner questions unblocks waiting_for_input without masking remaining active questions',async t=>{
  const node=await createNode(t);
  const questions=node.featureServices.ownerQuestions;
  const provider={
    id:'mote.memory-owner-question',version:'99',installationEpoch:'test-ignore-refresh',
    validate:()=>true,
    answer:async()=>({kind:'continued' as const,continuationId:'test'}),
  };
  await questions.register(provider);

  await node.sources.register({id:'generated-rec',name:'Generated rec',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  const cap=await node.sources.upsert('generated-rec',{
    externalId:'rec-1',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    title:'Rec 1',kind:'message',layer:'original',text:'林舟 and another speaker discussed the release.',
  });
  while(await node.materialOrganizer.tick(50));
  const mat=(await node.materials.get(materialId('generated-rec','rec-1')))!;
  const anchorId=(await node.materials.evidenceIds(mat.ref))[0];
  const jobId=randomUUID();
  const now=new Date().toISOString();
  await node.store.db.run('INSERT INTO memory_jobs(id,created_at,json) VALUES($1,$2,$3)', [jobId,now,JSON.stringify({
    id:jobId,status:'waiting_for_input',errorCode:'memory_owner_input_required',activationRequired:false,
    inputPlanVersion:1,inputPlans:{total:0,waiting:0,blocked:0,stale:0,completed:0},recipeProgress:[],
    authorizedChunks:[],materialInputs:[],materialRefs:{[anchorId]:mat.ref},batchCharacters:12000,
    contextTime:now,language:'zh-CN',createdAt:now,updatedAt:now,evidenceIds:[anchorId],
    skillVersion:'memory-extraction@1',totalBatches:0,completedBatches:0,failedBatches:0,skippedChunks:0,memoryIds:[],memoryCount:0,
  })]);

  // First question matches 林舟 (auto-ignored on confirm); second does NOT (must remain pending!).
  await questions.create(provider,{
    key:'q-owner',operationId:'memory:'+jobId,workId:'memory:'+jobId,
    materialId:mat.id,title:'请确认「林舟」是否为本人',prompt:'林舟是你本人吗？',
    choices:[],evidence:[{id:cap.id,quote:'林舟'}],dependencyIds:[cap.id],
  });
  const qOther=await questions.create(provider,{
    key:'q-other',operationId:'memory:'+jobId,workId:'memory:'+jobId,
    materialId:mat.id,title:'另一位发言人归属',prompt:'第二位发言人是谁？',
    choices:[],evidence:[{id:cap.id,quote:'another speaker'}],dependencyIds:[cap.id],
  });

  const confirmRes=await node.app.inject({method:'POST',url:'/api/owner-identity/confirm',headers,payload:{canonicalName:'林舟'}});
  assert.equal(confirmRes.statusCode,200,confirmRes.body);
  // Ignored first question must NOT mask the second still-open question.
  assert.equal((await node.memoryPipeline.get(jobId)).status,'waiting_for_input');

  // Once the remaining question is obsoleted, tickInputs clears the stale waiting_for_input status.
  await questions.supersede(qOther.id);
  await node.memoryPipeline.tickInputs();
  assert.equal((await node.memoryPipeline.get(jobId)).status,'completed');

  // When confirming identity ignores the ONLY open question on a job, host refreshes it immediately.
  const job2=randomUUID();
  await node.store.db.run('INSERT INTO memory_jobs(id,created_at,json) VALUES($1,$2,$3)', [job2,now,JSON.stringify({
    id:job2,status:'waiting_for_input',errorCode:'memory_owner_input_required',activationRequired:false,
    inputPlanVersion:1,inputPlans:{total:0,waiting:0,blocked:0,stale:0,completed:0},recipeProgress:[],
    authorizedChunks:[],materialInputs:[],materialRefs:{[anchorId]:mat.ref},batchCharacters:12000,
    contextTime:now,language:'zh-CN',createdAt:now,updatedAt:now,evidenceIds:[anchorId],
    skillVersion:'memory-extraction@1',totalBatches:0,completedBatches:0,failedBatches:0,skippedChunks:0,memoryIds:[],memoryCount:0,
  })]);
  await questions.create(provider,{
    key:'q-owner-2',operationId:'memory:'+job2,workId:'memory:'+job2,
    materialId:mat.id,title:'请确认「阿舟」是否为本人',prompt:'阿舟是你本人吗？',
    choices:[],evidence:[{id:cap.id,quote:'林舟'}],dependencyIds:[cap.id],
  });
  const confirm2=await node.app.inject({method:'POST',url:'/api/owner-identity/confirm',headers,payload:{canonicalName:'林舟',aliases:['阿舟']}});
  assert.equal(confirm2.statusCode,200,confirm2.body);
  assert.equal((await node.memoryPipeline.get(job2)).status,'completed');
});

test('ProcessingRuntime attributionFingerprint stays stable across OwnerIdentity confirm when meaningful source context exists',async t=>{
  const node=await createNode(t);
  await node.sources.register({id:'generated-ctx',name:'Generated ctx',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  await node.store.db.transaction(async()=>{
      await node.sources.contexts.set('generated-ctx',{expectedVersion:0,description:'Generated owner source context'});
  });
  const cap=await node.sources.upsert('generated-ctx',{
    externalId:'c-1',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    title:'C1',kind:'message',layer:'original',text:'Generated content with source context.',
  });
  while(await node.materialOrganizer.tick(50));
  const mat=(await node.materials.get(materialId('generated-ctx','c-1')))!;
  assert.ok(hasMeaningfulAttribution(await node.materials.contextForEvidence((await node.store.evidence([cap.id]))[0])));
  const runtime=node.workflows as unknown as {attributionFingerprints(ids:string[]):Promise<{fingerprint:string}[]>};
  const before=(await runtime.attributionFingerprints([cap.id]))[0].fingerprint;
  await node.featureServices.ownerIdentity.update({canonicalName:'林舟',confirmed:true});
  const after=(await runtime.attributionFingerprints([cap.id]))[0].fingerprint;
  assert.equal(after,before);
  // Formal Material correction must still change ProcessingRuntime.attributionFingerprint.
  await node.materials.correctContext(mat.id,mat.revision,'owner');
  assert.notEqual((await runtime.attributionFingerprints([cap.id]))[0].fingerprint,before);
});

test('ambient lookup batches transcript anchors, chunks and direct IDs while retaining capture order',async t=>{
  const node=await createNode(t),sourceId='generated-calls';
  await node.sources.register({id:sourceId,name:'Generated',kind:'custom',deviceId:'fixture',platform:'import',retention:'archive'});
  for(const externalId of ['first','second']){
    const segments=Array.from({length:24},(_,i)=>({startMs:i*1000,endMs:(i+1)*1000,text:externalId+' generated segment '+i}));
    await node.files.transcriptRevision(sourceId,{externalId,kind:'file',deleted:false,title:externalId,observedAt:'2026-10-01T00:00:00Z',document:{contentRole:'transcript'}},
      segments.map(s=>s.text).join('\n'),{durationMs:24000,coverage:'full',engine:'generated',segments},()=>{});
  }
  while(await node.materialOrganizer.tick(50)){}
  const [first,second]=await Promise.all(['first','second'].map(async id=>(await node.materials.input(materialId(sourceId,id),['extracted-text']))!.evidenceIds));
  assert.equal(first.length,24);assert.equal(second.length,24);
  const chunks=await node.store.db.all<{id:string;item_id:string}>('SELECT id,item_id FROM item_chunks ORDER BY id');
  const ids=[first[1],...second,...first,chunks[0].id,chunks[0].item_id,randomUUID()];
  const {AmbientContextResolver}=await import('../src/ambient-context.js');
  let revision='first';
  const resolver=new AmbientContextResolver({store:node.store,voiceprints:{getCallAttributions:async id=>[{
    speakerLabel:'generated',profileId:id,name:revision+'-'+id,role:'contact',confidence:1,matchBasis:'open_set_voiceprint',
  }]}});
  const expected=new Map();
  for(const id of ids)expected.set(id,await resolver.resolveForEvidence(id));
  assert.notDeepEqual(expected.get(first[1]),expected.get(second[1]));
  assert.deepEqual(expected.get(chunks[0].id),expected.get(chunks[0].item_id));
  const queries=t.mock.method(node.store.db,'query');
  const result=await resolver.resolveMapForEvidenceIds(ids);
  assert.deepEqual([...result],[...expected]);
  const lineage=queries.mock.calls.filter(call=>/material_state|item_chunks|evidence_links/.test(call.arguments[0]));
  assert.equal(lineage.length,1,'one lineage query for the whole selection');
  revision='changed';
  assert.notDeepEqual((await resolver.resolveMapForEvidenceIds(ids)).get(first[0]),expected.get(first[0]));
});
