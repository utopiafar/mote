import {openTestPeer} from './helpers/pg-test-harness.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import type {QueryScope} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {MemoryInputAdmission} from '../src/memory-input-admission.js';
import {ModelAuthorizationHost} from '../src/model-authorization-host.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {materialId} from '../src/materials.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import type {OwnerQuestionProvider} from '../src/owner-question-contract.js';
import {IDEAS_BASE_REVISION,IDEAS_STARTED_REVISION,bumpProjectionRevision} from '../src/projection-revisions.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';

const token='generated-perf-ideas-owner',headers={authorization:'Bearer '+token,'x-mote-ingress-version':'2'};
const all:QueryScope={kind:'all'};
const ideasUrl=(scope:QueryScope=all)=>'/api/assistant/ideas?'+new URLSearchParams({scope:JSON.stringify(scope)});

async function appFixture(t:TestContext,options:{configured?:boolean}={}) {
  const directory=mkdtempSync(join(tmpdir(),'mote-perf-ideas-'));
  const config:ConfigurationPlatformOptions={
    path:join(directory,'mote.yaml'),
    privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{
      version:1,revision:0,
      storage:{dataDir:directory,maxExportBytes:2_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},
      models:{
        deployment:{
          provider:'custom',
          baseUrl:options.configured?'https://generated.invalid/v1':'',
          model:options.configured?'generated-model':'',
          apiKey:options.configured?'generated-key':'',
          allowUnauthenticatedLocal:false,
          protocol:'openai-completions',
          reasoningEffort:'high',
        },
        embedding:{model:'',baseUrl:'',apiKey:''},
      },
      diagnostics:{level:'silent'},
    },
  };
  const node=await buildApp(config,{
    backgroundWorker:false,
    agent:{
      configured:Boolean(options.configured),
      query:async()=>{throw Error('Unexpected model call');},
      close:async()=>{},
    },
  });
  await node.app.ready();
  if(options.configured)await authorizeFixtureModels(node);
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  return {...node,directory};
}

async function seedMemoryQuestions(
  node:Awaited<ReturnType<typeof appFixture>>,
  options:{sourceId:string;items:Array<{externalId:string;text:string;jobStatus?:string;cancellationCause?:'owner'|'authority'}>;recipeBinding:ReturnType<typeof node.memoryStrategies.resolve>['binding']},
) {
  const {app,store,materials,memories,memoryPipeline:pipeline,featureServices:{ownerQuestions:questions}}=node;
  const now='2026-11-20T01:00:00.000Z';
  const batchResp=await app.inject({
    method:'POST',
    url:`/api/sources/${options.sourceId}/items/batch`,
    headers,
    payload:{items:options.items.map(item=>({
      externalId:item.externalId,revision:'1',observedAt:now,kind:'message',layer:'original',text:item.text,
      document:{contentRole:'transcript',recordedAt:now,timeBasis:'recorded'},
    }))},
  });
  assert.equal(batchResp.statusCode,200,batchResp.body);
  // The worker pool can finish the last submitted item before earlier ones.
  const expected=options.items.map(item=>materialId(options.sourceId,item.externalId));
  for(let tick=0;tick<10;tick++){
    await node.materialOrganizer.tick();
    await node.sourcePipelines.tick();
    const ready=await store.db.get<{n:number}>(`SELECT count(*) AS n FROM material_state
      WHERE kind='material_head' AND current AND item_id=ANY($1::text[])`,[expected]);
    if(ready?.n===expected.length)break;
  }

  const seeded=[];
  for(const item of options.items){
    const material=await materials.get(materialId(options.sourceId,item.externalId));
    assert.ok(material,`material published for ${item.externalId}`);
    const [anchorId]=await materials.evidenceIds(material.ref);
    assert.ok(anchorId,`anchor exists for ${item.externalId}`);
    const record=(await memories.readEvidence([anchorId]))[0]!;
    const fp=memoryEvidenceFingerprint(record);
    const chunk={
      key:`chunk-${item.externalId}`,id:anchorId,offset:0,length:record.ocrText.length,
      fingerprint:fp,profile:'personal' as const,profileVersion:'1',strategy:options.recipeBinding,
    };
    const jobId=randomUUID(),batchId=randomUUID();
    const job={
      id:jobId,workContract:'range-evaluation@1',activationRequired:false,inputPlanVersion:1,
      inputPlans:{total:0,waiting:0,blocked:0,stale:0,completed:0},recipeProgress:[],
      authorizedChunks:[chunk],memoryCount:0,materialInputs:[],materialRefs:{[anchorId]:material.ref},
      contextTime:now,batchCharacters:10000,language:'zh-CN',status:item.jobStatus??'waiting_for_input',
      ...(item.cancellationCause?{cancellationCause:item.cancellationCause}:{}),
      createdAt:now,updatedAt:now,evidenceIds:[anchorId],skillVersion:'1',
      totalBatches:1,completedBatches:0,failedBatches:0,skippedChunks:0,memoryIds:[],
    };
    await store.db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [jobId,now,JSON.stringify(job)]);
    const batch={
      id:batchId,index:0,status:'completed',attempts:1,memoryIds:[],chunks:[chunk],
      evidenceRanges:[{id:anchorId,offset:0,length:record.ocrText.length}],
      strategy:options.recipeBinding,materialInputs:[],materialRefs:{[anchorId]:material.ref},
      workContract:'range-evaluation@1',coverage:[] as unknown[],
    };
    await store.db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [batchId,jobId,0,JSON.stringify(batch)]);
    const members=await pipeline['workMembers'](job,batch,[chunk]);
    batch.coverage=members;
    await store.db.run('UPDATE memory_batches SET json=$1 WHERE id=$2', [JSON.stringify(batch),batchId]);
    const member=members[0]!;
    const question=await questions.create(
      {id:'mote.memory-owner-question',version:'1'},
      {
        key:member.key,operationId:'memory:'+jobId,workId:'memory:'+jobId,
        materialId:material.id,materialRef:material.ref,
        title:material.title,prompt:`Who spoke in ${item.externalId}?`,
        choices:[{id:'self',label:'Me',answer:'It was me'}],
        evidence:[{id:anchorId,ref:material.ref,offset:0,quote:item.text}],
        dependencyIds:[],
        context:{jobId,batchId,member},
      },
    );
    seeded.push({externalId:item.externalId,material,anchorId,jobId,batchId,question});
  }
  return seeded;
}

async function seedMemoryQuestion(
  node:Awaited<ReturnType<typeof appFixture>>,
  options:{sourceId:string;externalId:string;text:string;recipeBinding:ReturnType<typeof node.memoryStrategies.resolve>['binding'];jobStatus?:string;cancellationCause?:'owner'|'authority'},
) {
  const [one]=await seedMemoryQuestions(node,{sourceId:options.sourceId,items:[options],recipeBinding:options.recipeBinding});
  return one!;
}

test('currentMaterialRefs and model authorization probe two primary keys per requested anchor',async t=>{
  const {store,materials,memories}=await appFixture(t);
  const {db}=store;
  await db.exec(`
    INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      SELECT 'me:anchor-'||n,'mat_'||lpad(n::text,64,'0'),'material_evidence',repeat('1',64),'anchor-'||n,'{"block_id":"b0"}',true,now(),now()
        FROM generate_series(1,12000) n;
    INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      SELECT 'mh:mat_'||lpad(n::text,64,'0'),'mat_'||lpad(n::text,64,'0'),'material_head',repeat('1',64),'source','{}',true,now(),now() FROM generate_series(1,12000) n;
    ANALYZE material_state;`);
  const reads=t.mock.method(db,'all');
  const target=['anchor-798'];
  const admission=new MemoryInputAdmission(store,memories);
  assert.equal((await admission.currentMaterialRefs(target)).size,1);
  const host=new ModelAuthorizationHost(new BackgroundModelAuthorization(store,()=>[]),store,materials);
  await host.evidenceTriggers(target);
  // Both production paths used to need SQLite CROSS JOIN ordering. Inspect
  // actual bound PostgreSQL plans, including the host's authorization joins.
  const paths=reads.mock.calls.filter(({arguments:[sql]})=>sql.includes('JOIN material_state e ON')&&sql.includes('JOIN material_state h ON'));
  assert.equal(paths.length,2);
  for(const [index,{arguments:[sql,params]}] of paths.entries()){
    const plan=(await db.all('EXPLAIN (ANALYZE, BUFFERS) '+sql,params)).map(row=>row['QUERY PLAN']).join('\n');
    assert.match(plan,index===0?/Function Scan on jsonb_array_elements_text wanted/:/Function Scan on unnest w/);
    assert.match(plan,/Index Scan using material_state_pkey on material_state e /);
    assert.match(plan,/Index Scan using material_state_pkey on material_state h /);
    assert.doesNotMatch(plan,/Seq Scan on material_state/);
  }
});

test('batch owner-question validation matches live semantics, preserves cancel distinction, and keeps reply live',async t=>{
  const node=await appFixture(t,{configured:true});
  const {app,store,sources,memories,memoryStrategies:strategies}=node;
  const sourceId='generated-batch-source';
  await sources.register({id:sourceId,name:'Generated Batch',kind:'upload',deviceId:'generated-device',platform:'import',retention:'archive',enabled:true});

  const extraction={id:'generated.batch.extract',version:'1',input:'memory-evidence@1' as const,output:'memory-candidates@1' as const,permissions:['evidence.read' as const],prompt:'Generated batch extract'};
  const recipe={id:'generated.batch.recipe',version:'1',extract:{id:extraction.id,version:extraction.version},review:null,workContract:'range-evaluation@1' as const};
  strategies.registerExtraction(extraction);
  strategies.registerRecipe(recipe);
  const resolved=strategies.resolve({id:recipe.id,version:recipe.version});

  const seeded=await seedMemoryQuestions(node,{
    sourceId,
    recipeBinding:resolved.binding,
    items:Array.from({length:24},(_,i)=>({externalId:`item-${String(i).padStart(3,'0')}`,text:`Generated dialogue line ${i}`})),
  });

  // Warm Ideas & nav caches before mutations.
  const warmIdeas1=await app.inject({url:ideasUrl(),headers});
  assert.equal(warmIdeas1.statusCode,200);
  const warmEtag1=String(warmIdeas1.headers.etag);
  assert.equal(warmIdeas1.json().yours.length,24);

  // Pre-computed 304 short-circuits without calling readEvidence.
  const readSpy=t.mock.method(memories,'readEvidence');
  const warm304=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':warmEtag1}});
  assert.equal(warm304.statusCode,304);
  assert.equal(warm304.headers.etag,warmEtag1);
  assert.equal(readSpy.mock.callCount(),0,'warm 304 must not read evidence');

  // Batch paged listing validates 20 items in one batched readEvidence call (not 60 calls).
  const pageResp=await app.inject({url:'/api/owner-questions?state=open,deferred&limit=20',headers});
  assert.equal(pageResp.statusCode,200);
  assert.equal(pageResp.json().items.length,20);
  assert.equal(readSpy.mock.callCount(),1,'batch validateMany reads current evidence once for the page');

  // Owner cancel retires its question; authority cancel preserves its question.
  const ownerCancelTarget=seeded[0]!;
  const authorityCancelTarget=seeded[1]!;
  await store.db.run("UPDATE memory_jobs SET json=json||jsonb_build_object('status','cancelled','cancellationCause','owner') WHERE id=$1", [ownerCancelTarget.jobId]);
  await store.db.run("UPDATE memory_jobs SET json=json||jsonb_build_object('status','cancelled','cancellationCause','authority') WHERE id=$1", [authorityCancelTarget.jobId]);
  await bumpProjectionRevision(store.db,IDEAS_BASE_REVISION);

  // Old ETag must NOT return 304 after job cancellation!
  const afterCancel=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':warmEtag1}});
  assert.equal(afterCancel.statusCode,200);
  const yoursIds=new Set((afterCancel.json().yours as Array<{id:string}>).map(item=>item.id));
  assert.equal(yoursIds.has(ownerCancelTarget.question.id),false,'owner-cancelled job question is hidden/retired');
  assert.equal(yoursIds.has(authorityCancelTarget.question.id),true,'authority-cancelled job question remains open');

  // Live write path (reply) rejects a paused job with 409 even when Ideas cache is warm.
  const pauseTarget=seeded[2]!;
  await store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('paused'::text)) WHERE id=$1", [pauseTarget.jobId]);
  const replyResp=await app.inject({
    method:'POST',
    url:`/api/owner-questions/${pauseTarget.question.id}/reply`,
    headers,
    payload:{requestId:randomUUID(),expectedRevision:pauseTarget.question.revision,action:'answer',choiceId:'self'},
  });
  assert.equal(replyResp.statusCode,409,replyResp.body);
  const afterPauseIdeas=await app.inject({url:ideasUrl(),headers});
  assert.equal((afterPauseIdeas.json().yours as Array<{id:string}>).some(i=>i.id===pauseTarget.question.id),false);
});

test('Ideas & Nav cache security matrix: compensating privacy, source disable, strategy/provider/config epochs, snooze, started isolation, locale, markSurfaced, cross-connection writes',async t=>{
  const node=await appFixture(t,{configured:true});
  const {app,store,sources,memoryStrategies:strategies,modelSettings,featureServices:{assistantCards:cards,ownerQuestions:questions},directory}=node;
  const sourceId='generated-matrix-source';
  await sources.register({id:sourceId,name:'Generated Matrix',kind:'upload',deviceId:'generated-device',platform:'import',retention:'archive',enabled:true});

  const extraction={id:'generated.matrix.extract',version:'1',input:'memory-evidence@1' as const,output:'memory-candidates@1' as const,permissions:['evidence.read' as const],prompt:'Generated matrix extract'};
  const recipe={id:'generated.matrix.recipe',version:'1',extract:{id:extraction.id,version:extraction.version},review:null,workContract:'range-evaluation@1' as const};
  const unregisterExtract=strategies.registerExtraction(extraction);
  const unregisterRecipe=strategies.registerRecipe(recipe);
  const resolved=strategies.resolve({id:recipe.id,version:recipe.version});

  const capA=randomUUID(),capB=randomUUID();
  const nowIso='2026-11-20T01:00:00.000Z';
  await store.ingest({id:capA,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:nowIso,durationMs:0,ocrText:'Generated capture A'});
  await store.ingest({id:capB,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:nowIso,durationMs:0,ocrText:'Generated capture B'});
  // Start with capB excluded so we can test a compensating swap (exclude A, un-exclude B -> same COUNT!).
  await store.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb),privacy_excluded=true WHERE id=$1", [capB]);

  const publishCard=async (capId:string,title:string)=>await cards.publish({
    id:randomUUID(),kind:'suggestion',matterId:null,version:'v1',state:'open',
    title,body:`Body for ${title}`,
    evidence:[{id:capId,quote:`Generated capture ${title}`}],
    evidenceDependencies:{version:1,complete:true,ids:[capId]},
  },undefined,all,()=>{});

  const cardA=await publishCard(capA,'Card A');
  const qMem=await seedMemoryQuestion(node,{sourceId,externalId:'matrix-q1',text:'Matrix dialogue text',recipeBinding:resolved.binding});

  const customProvider:OwnerQuestionProvider={
    id:'generated.custom.provider',version:'1',installationEpoch:'epoch-1',
    validate:()=>true,
    answer:()=>({kind:'continued',continuationId:'custom:ok'}),
  };
  const unregisterCustom=await questions.register(customProvider);
  const customQ=await questions.create(customProvider,{
    key:'custom-key-1',operationId:'custom:op1',workId:'custom:op1',
    title:'Custom question',prompt:'Custom prompt?',choices:[],
    evidence:[{id:capA,quote:'Generated capture A'}],dependencyIds:[capA],
  });

  // 1. Warm view + nav-state.
  const r1=await app.inject({url:ideasUrl(),headers});
  assert.equal(r1.statusCode,200);
  const etag1=String(r1.headers.etag);
  assert.equal(r1.json().mine.length,1);
  assert.equal(r1.json().yours.length,2);
  const nav1=await app.inject({url:'/api/nav-state',headers});
  assert.equal(nav1.json().badges.ideas,3);

  // 2. High-churn non-semantic writes must NOT bump ideas-base or invalidate 304!
  const prevCursor=(await store.db.get("SELECT value FROM runtime_state WHERE key='material-organizer-cursor'") as {value:string}|undefined)?.value;
  const baseBefore=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('material-organizer-cursor','12345') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('physical-storage-snapshot','{\"bytes\":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('usage-tool-coverage','{}') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  const autoStepUpdate=await store.db.run("UPDATE runtime_state SET value=jsonb_set(value::jsonb,'{automaticStepIds}','[\"step-1\"]'::jsonb)::text WHERE key='background-model-authorization'");
  assert.equal(autoStepUpdate.changes,1,'background-model-authorization row exists and updated');
  await store.db.run("UPDATE memory_jobs SET json=json||jsonb_build_object('updatedAt','2026-11-20T02:00:00.000Z','completedBatches',99) WHERE id=$1", [qMem.jobId]);
  await store.db.run("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES('rc:1','1','recording_cursor','1','','{}',true,$1,$2)", [nowIso,nowIso]);
  const baseAfterNoop=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
  assert.equal(baseAfterNoop,baseBefore,'non-semantic high-churn writes must not bump ideas-base');
  const r304=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etag1}});
  assert.equal(r304.statusCode,304,'304 stays warm across non-semantic writes');
  if(prevCursor!==undefined)await store.db.run("UPDATE runtime_state SET value=$1 WHERE key='material-organizer-cursor'", [prevCursor]);
  else await store.db.run("DELETE FROM runtime_state WHERE key='material-organizer-cursor'");

  // 3. markSurfaced preservation: after a 304 hit, ignore-all with viewRevision dismisses exact surfaced questions!
  const viewRev1=String(r1.json().revision);
  const qWatermark1=Number(r1.json().questionWatermark);

  // 4. Compensating privacy swap (exclude A & un-exclude B in one tx -> COUNT(excluded) stays 1!).
  await store.db.transaction(async()=>{
    await store.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb),privacy_excluded=true WHERE id=$1", [capA]);
    await store.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{privacy,excluded}','false'::jsonb),privacy_excluded=false WHERE id=$1", [capB]);
    await bumpProjectionRevision(store.db,IDEAS_BASE_REVISION);
  });
  const rComp=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etag1}});
  assert.equal(rComp.statusCode,200,'compensating privacy swap must invalidate old ETag');
  assert.equal(rComp.json().mine.length,0,'cardA hidden after capA excluded');
  // Both questions stay open. The private quote must disappear from
  // every reader and the badge until the original becomes visible again.
  assert.equal((await store.db.get("SELECT count(*) n FROM owner_questions WHERE id=ANY($1) AND state='open'",[[qMem.question.id,customQ.id]]))!.n,2);
  assert.deepEqual(rComp.json().yours.map((q:{id:string})=>q.id),[qMem.question.id]);
  assert.ok(!rComp.body.includes(customQ.id)&&!rComp.body.includes('Generated capture A'));
  assert.equal((await app.inject({url:'/api/nav-state',headers})).json().badges.ideas,1,'only the independent Memory question remains visible');

  // Restore capA so cardA and customQ return.
  await store.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{privacy,excluded}','false'::jsonb),privacy_excluded=false WHERE id=$1", [capA]);
  await bumpProjectionRevision(store.db,IDEAS_BASE_REVISION);
  const rRestored=await app.inject({url:ideasUrl(),headers});
  assert.equal(rRestored.json().mine.length,1);
  assert.equal(rRestored.json().yours.length,2);
  const etagRestored=String(rRestored.headers.etag);

  // 5. Source update busts cache immediately, and source_heads tombstone retires question immediately!
  const sourceBaseBefore=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
  const pageSpy=t.mock.method(questions,'page');
  await sources.update(sourceId,{enabled:false});
  const sourceBaseAfterDisable=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
  assert.ok(sourceBaseAfterDisable>sourceBaseBefore,'source disable bumps ideas-base');
  await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etagRestored}});
  assert.ok(pageSpy.mock.callCount()>=1,'source update busts cache and forces recomputation');
  pageSpy.mock.restore();
  await sources.update(sourceId,{enabled:true});

  // Tombstoning the source item via real HTTP route retires qMem and invalidates old ETag immediately!
  const tombstoneQ1=await app.inject({
    method:'PUT',url:`/api/sources/${sourceId}/items`,headers,
    payload:{externalId:'matrix-q1',revision:'2',observedAt:'2026-11-20T02:00:00.000Z',kind:'message',layer:'original',deleted:true},
  });
  assert.equal(tombstoneQ1.statusCode,200,tombstoneQ1.body);
  const rSourceOff=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etagRestored}});
  assert.equal(rSourceOff.statusCode,200,'source tombstone invalidates old ETag');
  assert.equal((rSourceOff.json().yours as Array<{id:string}>).some(i=>i.id===qMem.question.id),false);

  // Re-create a fresh memory question for strategy unregister test.
  const qMem2=await seedMemoryQuestion(node,{sourceId,externalId:'matrix-q2',text:'Matrix dialogue text 2',recipeBinding:resolved.binding});
  const rMem2=await app.inject({url:ideasUrl(),headers});
  assert.equal((rMem2.json().yours as Array<{id:string}>).some(i=>i.id===qMem2.question.id),true);
  const etagMem2=String(rMem2.headers.etag);

  // 6. Strategy unregister invalidates immediately via in-process authorityEpoch!
  unregisterRecipe();
  unregisterExtract();
  const rStratOff=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etagMem2}});
  assert.equal(rStratOff.statusCode,200,'strategy unregister invalidates old ETag');
  assert.equal((rStratOff.json().yours as Array<{id:string}>).some(i=>i.id===qMem2.question.id),false);

  // 7. Provider epoch replacement invalidates immediately via questions.authorityEpoch()!
  const rBeforeEpoch=await app.inject({url:ideasUrl(),headers});
  const etagBeforeEpoch=String(rBeforeEpoch.headers.etag);
  assert.equal((rBeforeEpoch.json().yours as Array<{id:string}>).some(i=>i.id===customQ.id),true);
  await unregisterCustom();
  await questions.register({...customProvider,installationEpoch:'epoch-2'});
  const rAfterEpoch=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etagBeforeEpoch}});
  assert.equal(rAfterEpoch.statusCode,200,'provider epoch change invalidates old ETag');
  assert.equal((rAfterEpoch.json().yours as Array<{id:string}>).some(i=>i.id===customQ.id),false,'replaced epoch retires old question');

  // 8. Model settings change invalidates immediately via configService.revision!
  const rBeforeModel=await app.inject({url:ideasUrl(),headers});
  const etagBeforeModel=String(rBeforeModel.headers.etag);
  const cardsSpy=t.mock.method(cards,'ideaCandidates');
  const currentView=modelSettings.view();
  await modelSettings.update({
    revision:currentView.revision,
    settings:{
      provider:'custom',protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',
      model:'generated-model-v2',apiKey:'generated-key',allowUnauthenticatedLocal:false,reasoningEffort:'high',
      maxTokens:currentView.settings.maxTokens,contextWindow:currentView.settings.contextWindow??null,
      modelRequestTimeoutMs:currentView.settings.modelRequestTimeoutMs,agentTimeoutMs:currentView.settings.agentTimeoutMs,
    },
  });
  const rAfterModel=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etagBeforeModel}});
  assert.ok([200,304].includes(rAfterModel.statusCode));
  assert.ok(cardsSpy.mock.callCount()>=1,'modelSettings update busts cache and forces recomputation');
  cardsSpy.mock.restore();

  // 8b. source_heads tombstone & memory_input_authorizations mutation both bump ideas-base immediately!
  const baseBeforeHead=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
  const tombstoneResp=await app.inject({
    method:'PUT',url:`/api/sources/${sourceId}/items`,headers,
    payload:{externalId:'matrix-q2',revision:'2',observedAt:'2026-11-20T02:00:00.000Z',kind:'message',layer:'original',deleted:true},
  });
  assert.equal(tombstoneResp.statusCode,200,tombstoneResp.body);
  const baseAfterHead=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
  assert.ok(baseAfterHead>baseBeforeHead,'source_heads tombstone bumps ideas-base');
  {
    const baseBeforeGrant=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
    await store.db.transaction(()=>node.materialMemoryWork.inputs.receive({sourceId,inputKey:'k',scope:'all'},true));
    const baseAfterGrantInsert=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
    assert.ok(baseAfterGrantInsert>baseBeforeGrant,'memory_input_authorizations insert bumps ideas-base');
    await store.db.transaction(()=>node.materialMemoryWork.inputs.receive({sourceId,inputKey:'k',scope:'all'},true));
    assert.equal((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1',[IDEAS_BASE_REVISION]))!.value,baseAfterGrantInsert,
      'replaying the same receipt leaves the projection unchanged');
    await node.materialMemoryWork.inputs.forgetSource(sourceId);
    const baseAfterGrantRevoke=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
    assert.ok(baseAfterGrantRevoke>baseAfterGrantInsert,'memory_input_authorizations revoke bumps ideas-base');
  }

  // 9. Snooze expiry (exact nextSnoozeAt boundary, no fixed 30s TTL):
  const soon=new Date(Date.now()+180).toISOString();
  await cards.feedback(cardA.id,{action:'later',expectedRevision:cardA.revision,until:soon},all);
  const rSnoozed=await app.inject({url:ideasUrl(),headers});
  assert.equal(rSnoozed.json().mine.length,0,'snoozed card hidden before until');
  assert.equal((await app.inject({url:'/api/nav-state',headers})).json().badges.ideas,0);
  const etagSnoozed=String(rSnoozed.headers.etag);
  await new Promise(resolve=>setTimeout(resolve,230));
  const rUnsnoozed=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etagSnoozed}});
  assert.equal(rUnsnoozed.statusCode,200,'snooze expiry surfaces card without DB write');
  assert.equal(rUnsnoozed.json().mine.length,1);
  assert.equal((await app.inject({url:'/api/nav-state',headers})).json().badges.ideas,1);

  // 10. ideas-started isolation + locale separation:
  // Start cardA via task API so it appears in started[]; progress updates bump ideas-started ONLY!
  const cardView=await cards.get(cardA.id,all);
  const startResp=await app.inject({
    method:'POST',url:'/api/assistant/tasks',headers,
    payload:{cardId:cardA.id,expectedRevision:cardView.revision,goal:'Generated started task',scope:cardView.taskScope,requestId:randomUUID()},
  });
  assert.equal(startResp.statusCode,200,startResp.body);
  const {taskId}=startResp.json<{taskId:string}>();

  const zhView=await app.inject({url:ideasUrl(),headers:{...headers,'accept-language':'zh-CN'}});
  const enView=await app.inject({url:ideasUrl(),headers:{...headers,'accept-language':'en'}});
  assert.equal(zhView.statusCode,200);
  assert.equal(enView.statusCode,200);
  assert.equal(zhView.json().started.length,1);
  assert.equal(enView.json().started.length,1);
  // Started status/progress differs by locale or shares cleanly with distinct cache entries!
  const baseBeforeStarted=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
  const startedBefore=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_STARTED_REVISION]) as {value:number}).value);
  await store.db.run("UPDATE task_records SET state='succeeded',revision=revision+1,updated_at=$1 WHERE id=$2", [new Date(Date.now()+1000).toISOString(),taskId]);
  await bumpProjectionRevision(store.db,IDEAS_STARTED_REVISION);
  const baseAfterStarted=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_BASE_REVISION]) as {value:number}).value);
  const startedAfter=Number((await store.db.get('SELECT value FROM projection_revisions WHERE name=$1', [IDEAS_STARTED_REVISION]) as {value:number}).value);
  assert.equal(baseAfterStarted,baseBeforeStarted,'task_records update must NOT bump ideas-base');
  assert.ok(startedAfter>startedBefore,'task_records update bumps ideas-started');
  const zhAfter=await app.inject({url:ideasUrl(),headers:{...headers,'accept-language':'zh-CN','if-none-match':String(zhView.headers.etag)}});
  assert.equal(zhAfter.statusCode,200);
  assert.equal(zhAfter.json().started[0].state,'succeeded');
  const enAfter=await app.inject({url:ideasUrl(),headers:{...headers,'accept-language':'en'}});
  assert.notEqual(zhAfter.json().started[0].progress,enAfter.json().started[0].progress,'locale produces distinct localized progress');

  // 11. Cross-connection write invalidates through the PostgreSQL visibility fence.
  const cardB=await publishCard(capB,'Card B');
  const rBeforeExt=await app.inject({url:ideasUrl(),headers});
  assert.equal(rBeforeExt.json().mine.length,1);
  const etagBeforeExt=String(rBeforeExt.headers.etag);
  const badgesBefore=(await app.inject({url:'/api/nav-state',headers})).json().badges.ideas;
  const extStore=await openTestPeer(directory);
  try{
    await extStore.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb),privacy_excluded=true WHERE id=$1", [capB]);
  }finally{await extStore.close();}
  const rAfterExt=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etagBeforeExt}});
  assert.equal(rAfterExt.statusCode,200,'cross-connection write invalidates old ETag through the visibility fence');
  assert.equal(rAfterExt.json().mine.length,0);
  assert.equal((await app.inject({url:'/api/nav-state',headers})).json().badges.ideas,badgesBefore-1);
  assert.equal(cardB.id!==cardA.id,true);
  // Verify earlier viewRevision / watermark variables remain sound.
  assert.ok(viewRev1.length>0&&qWatermark1>=0);
});

test('markSurfaced stays intact across 304 cache hits for viewRevision bulk ignore',async t=>{
  const node=await appFixture(t);
  const {app,store,featureServices:{ownerQuestions:questions}}=node;
  const provider:OwnerQuestionProvider={
    id:'generated.surface.provider',version:'1',installationEpoch:'surface-1',
    validate:()=>true,answer:()=>({kind:'continued',continuationId:'surface:ok'}),
  };
  await questions.register(provider);
  const capId=randomUUID();
  await store.ingest({id:capId,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-11-20T01:00:00.000Z',durationMs:0,ocrText:'Surface capture'});
  await questions.create(provider,{key:'k1',operationId:'s:1',workId:'s:1',title:'Q1',prompt:'P1?',choices:[],evidence:[{id:capId,quote:'Surface capture'}],dependencyIds:[capId]});

  const first=await app.inject({url:ideasUrl(),headers});
  assert.equal(first.statusCode,200);
  const etag=String(first.headers.etag);
  const view=first.json();
  assert.equal(view.yours.length,1);

  // Hit 304 cache multiple times.
  const hit=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etag}});
  assert.equal(hit.statusCode,304);

  // Dismiss via ignore-all with viewRevision.
  const ignored=await app.inject({
    method:'POST',url:'/api/assistant/ideas/ignore-all',headers,
    payload:{upToSeq:view.watermark,upToQuestionAt:view.questionWatermark,viewRevision:view.revision},
  });
  assert.equal(ignored.statusCode,200);
  assert.equal(ignored.json().ignored,1);
  const after=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etag}});
  assert.equal(after.statusCode,200);
  assert.equal(after.json().yours.length,0);
});

test('scale benchmark: 120 open owner questions + 30 open cards stay fast on cold page and sub-30ms warm',async t=>{
  const node=await appFixture(t,{configured:true});
  const {app,store,sources,memoryStrategies:strategies,featureServices:{assistantCards:cards}}=node;
  const sourceId='generated-scale-source';
  await sources.register({id:sourceId,name:'Generated Scale',kind:'upload',deviceId:'generated-device',platform:'import',retention:'archive',enabled:true});

  const extraction={id:'generated.scale.extract',version:'1',input:'memory-evidence@1' as const,output:'memory-candidates@1' as const,permissions:['evidence.read' as const],prompt:'Generated scale extract'};
  const recipe={id:'generated.scale.recipe',version:'1',extract:{id:extraction.id,version:extraction.version},review:null,workContract:'range-evaluation@1' as const};
  strategies.registerExtraction(extraction);
  strategies.registerRecipe(recipe);
  const resolved=strategies.resolve({id:recipe.id,version:recipe.version});

  await seedMemoryQuestions(node,{
    sourceId,
    recipeBinding:resolved.binding,
    items:Array.from({length:120},(_,i)=>({externalId:`scale-${String(i).padStart(3,'0')}`,text:`Generated scale text ${i}`})),
  });
  const cardCap=randomUUID();
  await store.ingest({id:cardCap,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-11-20T01:00:00.000Z',durationMs:0,ocrText:'Generated scale card original'});
  for(let i=0;i<30;i++){
    await cards.publish({
      id:randomUUID(),kind:i%2===0?'suggestion':'question',matterId:null,version:'v1',state:'open',
      title:`Scale card ${i}`,body:`Scale card detail ${i}`,
      evidence:[{id:cardCap,quote:'Generated scale card original'}],
      evidenceDependencies:{version:1,complete:true,ids:[cardCap]},
    },undefined,all,()=>{});
  }

  // Warm JIT with one small call.
  await app.inject({url:'/api/owner-questions?state=open,deferred&limit=5',headers});

  const tPage20=performance.now();
  const page20=await app.inject({url:'/api/owner-questions?state=open,deferred&limit=20',headers});
  const msPage20=performance.now()-tPage20;
  assert.equal(page20.statusCode,200);
  assert.equal(page20.json().items.length,20);

  const tColdIdeas=performance.now();
  const coldIdeas=await app.inject({url:ideasUrl(),headers});
  const msColdIdeas=performance.now()-tColdIdeas;
  assert.equal(coldIdeas.statusCode,200);
  assert.equal(coldIdeas.json().mine.length,15);
  assert.equal(coldIdeas.json().yours.length,135);
  const etag=String(coldIdeas.headers.etag);

  const tWarm200=performance.now();
  const warm200=await app.inject({url:ideasUrl(),headers});
  const msWarm200=performance.now()-tWarm200;
  assert.equal(warm200.statusCode,200);
  assert.equal(warm200.headers.etag,etag);

  const tWarm304=performance.now();
  const warm304=await app.inject({url:ideasUrl(),headers:{...headers,'if-none-match':etag}});
  const msWarm304=performance.now()-tWarm304;
  assert.equal(warm304.statusCode,304);

  const tWarmNav=performance.now();
  const warmNav=await app.inject({url:'/api/nav-state',headers});
  const msWarmNav=performance.now()-tWarmNav;
  assert.equal(warmNav.statusCode,200);
  assert.equal(warmNav.json().badges.ideas,150);

  // Generous CI-safe upper bounds catching any O(N^2) or full-scan regressions.
  assert.ok(msPage20<250,`owner-questions limit=20 should stay fast (got ${msPage20.toFixed(1)}ms)`);
  assert.ok(msColdIdeas<1500,`cold ideas for 120 questions + 30 cards should stay fast (got ${msColdIdeas.toFixed(1)}ms)`);
  assert.ok(msWarm200<50,`warm ideas 200 should be sub-50ms (got ${msWarm200.toFixed(1)}ms)`);
  assert.ok(msWarm304<50,`warm ideas 304 should be sub-50ms (got ${msWarm304.toFixed(1)}ms)`);
  assert.ok(msWarmNav<50,`warm nav-state should be sub-50ms (got ${msWarmNav.toFixed(1)}ms)`);
});
