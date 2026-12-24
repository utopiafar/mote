import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import type {QueryScope} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {AssistantCardPublication} from '../src/assistant-cards.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import type {OwnerQuestionProvider} from '../src/owner-question-contract.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';

const token='generated-wave-a-owner',headers={authorization:'Bearer '+token};
const all:QueryScope={kind:'all'};

async function appFixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-wave-a-'));
  const config:ConfigurationPlatformOptions={
    path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
      models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}},
  };
  const node=await buildApp(config,{backgroundWorker:false,deferBackgroundStart:true,agent:{
    configured:false,
    query:async()=>{throw Error('Unexpected model call');},
    close:async()=>{},
  }});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.app.ready();
  return node;
}

test('Wave A1: ownerQuestionScope validates only the targeted chunk and deduplicates pinned strategy checks',async t=>{
  const node=await appFixture(t);
  const {store,memories,memoryStrategies:strategies,memoryPipeline:pipeline}=node;

  const extraction={id:'generated.extract',version:'1',input:'memory-evidence@1' as const,output:'memory-candidates@1' as const,permissions:['evidence.read' as const],prompt:'Generated extraction'};
  const recipe={id:'generated.recipe',version:'1',extract:{id:extraction.id,version:extraction.version},review:null,workContract:'range-evaluation@1' as const};
  strategies.registerExtraction(extraction);
  strategies.registerRecipe(recipe);
  const resolved=strategies.resolve({id:recipe.id,version:recipe.version});

  const ids:string[]=[];
  const chunks:Array<{key:string;id:string;offset:number;length:number;fingerprint:string;profile:string;profileVersion:string;strategy:typeof resolved.binding}>=[];
  for(let i=0;i<30;i++){
    const id=randomUUID();
    await store.ingest({id,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-11-20T01:00:00Z',durationMs:0,ocrText:`Generated chunk ${i} body text`});
    const record=(await memories.readEvidence([id]))[0]!;
    const fp=memoryEvidenceFingerprint(record);
    ids.push(id);
    chunks.push({key:`chunk-key-${i}`,id,offset:0,length:record.ocrText.length,fingerprint:fp,profile:'personal',profileVersion:'1',strategy:resolved.binding});
  }
  const jobId=randomUUID(),batchId=randomUUID(),now='2026-11-20T01:00:00.000Z';
  const job={id:jobId,workContract:'range-evaluation@1',activationRequired:false,inputPlanVersion:1,inputPlans:{total:0,waiting:0,blocked:0,stale:0,completed:0},recipeProgress:[],authorizedChunks:chunks,memoryCount:0,materialInputs:[],materialRefs:{},contextTime:now,batchCharacters:10000,language:'zh-CN',status:'waiting_for_input',createdAt:now,updatedAt:now,evidenceIds:ids,skillVersion:'1',totalBatches:1,completedBatches:0,failedBatches:0,skippedChunks:0,memoryIds:[]};
  await store.db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [jobId,now,JSON.stringify(job)]);

  const initialBatch={id:batchId,index:0,status:'completed',attempts:1,memoryIds:[],chunks,evidenceRanges:chunks.map(({id,offset,length})=>({id,offset,length})),strategy:resolved.binding,materialInputs:[],materialRefs:{},workContract:'range-evaluation@1',coverage:[] as unknown[]};
  await store.db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [batchId,jobId,0,JSON.stringify(initialBatch)]);
  const targetMembers=await pipeline['workMembers'](job,initialBatch,chunks);
  initialBatch.coverage=targetMembers;
  await store.db.run('UPDATE memory_batches SET json=$1 WHERE id=$2', [JSON.stringify(initialBatch),batchId]);

  const target=targetMembers[17]!;
  const readEvidenceMock=t.mock.method(memories,'readEvidence');
  const resolvePinnedMock=t.mock.method(strategies,'resolvePinned');

  const scoped=await pipeline.ownerQuestionScope(jobId,batchId,target.key);
  assert.equal(scoped.member.id,target.id);
  assert.equal(scoped.member.key,target.key);
  // Every readEvidence call targets ONLY the single questioned chunk, never all 30 chunks.
  assert.ok(readEvidenceMock.mock.callCount()>=1);
  for(const call of readEvidenceMock.mock.calls){
    assert.deepEqual(call.arguments[0],[target.id],'every readEvidence call targets only the single questioned chunk');
  }
  // Identical pinned strategy across all 30 chunks is resolved once, not 30 times.
  assert.equal(resolvePinnedMock.mock.callCount(),1);

  // Changing the targeted chunk's content still rejects with 409.
  await store.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{ocrText}',to_jsonb('Modified body'::text)) WHERE id=$1", [target.id]);
  await assert.rejects(async ()=>await pipeline.ownerQuestionScope(jobId,batchId,target.key),/changed|409/);
});

test('Wave A2: AssistantIdeas.count uses domain-scoped caching, skips taskInput, and invalidates on relevant writes',async t=>{
  const node=await appFixture(t);
  const {app,store,featureServices}=node;
  const {assistantCards:cards,ownerQuestions:questions}=featureServices;
  const provider:OwnerQuestionProvider={
    id:'fixture.wave-a2',version:'1',installationEpoch:'generated',validate:()=>true,
    answer:()=>({kind:'continued',continuationId:'fixture:continued'}),
  };
  await questions.register(provider);

  const originalId=randomUUID();
  await store.ingest({id:originalId,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-11-20T01:00:00Z',durationMs:0,ocrText:'Generated Wave A2 suggestion original'});
  const publish=async (override:Partial<AssistantCardPublication>={})=>await cards.publish({
    id:randomUUID(),kind:'suggestion',matterId:null,version:'v1',state:'open',
    title:'Generated suggestion',body:'Generated body',
    evidence:[{id:originalId,quote:'Generated Wave A2 suggestion original'}],
    evidenceDependencies:{version:1,complete:true,ids:[originalId]},
    ...override,
  },undefined,all,()=>{});

  const card=await publish();
  await questions.create(provider,{
    key:randomUUID(),operationId:'fixture:wave-a2',workId:'fixture:wave-a2',
    title:'Generated question',prompt:'Which generated item?',choices:[],
    evidence:[{id:originalId,quote:'Generated Wave A2 suggestion original'}],dependencyIds:[originalId],
  });

  // Keep the domain-level cache and task-input assertions independently
  // of whether the HTTP route executes in this isolate.
  const candidatesSpy=t.mock.method(cards,'ideaCandidates');
  const counts=async ()=>await featureServices.assistantIdeas.count();
  assert.equal(await counts(),2);
  const firstNav=await app.inject({url:'/api/nav-state',headers});
  assert.equal(firstNav.statusCode,200);
  assert.equal(firstNav.json().badges.ideas,2);
  assert.equal(candidatesSpy.mock.callCount(),1);
  assert.equal(candidatesSpy.mock.calls[0]!.arguments[2]?.includeStartable,false,'count() skips taskInput startable checks');

  // Unrelated DB writes (background cursor/storage/jobs) must NOT invalidate ideas.count() cache.
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('material-organizer-cursor','999') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('physical-storage-snapshot','{}') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  assert.equal(await counts(),2);
  const secondNav=await app.inject({url:'/api/nav-state',headers});
  assert.equal(secondNav.statusCode,200);
  assert.equal(secondNav.json().badges.ideas,2);
  assert.equal(candidatesSpy.mock.callCount(),1,'domain-scoped cache hit despite total_changes() increment');

  // Relevant writes invalidate immediately: publishing another suggestion updates count.
  const secondCard=await publish({title:'Generated suggestion 2'});
  assert.equal(await counts(),3);
  const thirdNav=await app.inject({url:'/api/nav-state',headers});
  assert.equal(thirdNav.json().badges.ideas,3);
  assert.equal(candidatesSpy.mock.callCount(),2);

  // Ignoring a card invalidates immediately.
  await cards.feedback(secondCard.id,{action:'ignore',expectedRevision:secondCard.revision},all);
  const fourthNav=await app.inject({url:'/api/nav-state',headers});
  assert.equal(fourthNav.json().badges.ideas,2);

  // Direct privacy exclusion on captures invalidates immediately through the direct SQL visibility fence (hides the suggestion card).
  await store.db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb) WHERE id=$1", [originalId]);
  const fifthNav=await app.inject({url:'/api/nav-state',headers});
  assert.equal(fifthNav.json().badges.ideas,0,'both the suggestion and question cite the excluded original');

  // Restoring privacy allows view() to still compute startable=true ('start' action).
  await store.db.run("UPDATE items SET privacy_excluded=false,payload_json=jsonb_set(payload_json,'{privacy,excluded}','false'::jsonb) WHERE id=$1", [originalId]);
  const ideasResp=await app.inject({url:'/api/assistant/ideas?'+new URLSearchParams({scope:JSON.stringify(all)}),headers});
  assert.equal(ideasResp.statusCode,200);
  const mine=ideasResp.json().mine as Array<{id:string;actions:string[]}>;
  assert.equal(mine.find(item=>item.id===card.id)?.actions.includes('start'),true);
});

test('Wave A3: GET /api/assistant-cards returns 304 before computing feed and invalidates on read/privacy changes',async t=>{
  const node=await appFixture(t);
  const {app,store,featureServices}=node;
  const {assistantCards:cards}=featureServices;

  const originalId=randomUUID();
  const now=new Date().toISOString(),other=randomUUID();
  await store.ingest({id:other,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'Unrelated generated evidence'});
  await store.ingest({id:originalId,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'Generated Wave A3 feed original'});
  const card=await cards.publish({
    id:randomUUID(),kind:'activity',matterId:null,version:'v1',state:'open',
    title:'Generated activity',body:'Generated activity detail',
    evidence:[{id:originalId,quote:'Generated Wave A3 feed original'}],
    evidenceDependencies:{version:1,complete:true,ids:[originalId]},
  },undefined,all,()=>{});

  const url='/api/assistant-cards?'+new URLSearchParams({scope:JSON.stringify(all),kinds:'activity,briefing,artifact,discovery',window:'3d',limit:'50',tz:'UTC'});
  const feedSpy=t.mock.method(cards,'feed');
  const worker=node.interactiveWorker&&t.mock.method(node.interactiveWorker,'run');
  const assemblies=()=>worker?worker.mock.calls.filter(call=>call.arguments[0].type==='assistant.feed').length:feedSpy.mock.callCount();

  const first=await app.inject({url,headers});
  assert.equal(first.statusCode,200);
  const etag=String(first.headers.etag);
  assert.ok(etag.startsWith('"'));
  assert.equal(assemblies(),1);

  // Matching If-None-Match short-circuits to 304 without calling cards.feed().
  const second=await app.inject({url,headers:{...headers,'if-none-match':etag}});
  assert.equal(second.statusCode,304);
  assert.equal(second.headers.etag,etag);
  assert.equal(assemblies(),1,'pre-computation 304 skipped cards.feed()');

  // Unrelated background writes still hit 304 without calling cards.feed().
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('material-organizer-cursor','42') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  const third=await app.inject({url,headers:{...headers,'if-none-match':etag}});
  assert.equal(third.statusCode,304);
  assert.equal(assemblies(),1);

  // Marking the card read changes read_at/updated_at and invalidates the 304 cache.
  await cards.feedback(card.id,{action:'read',expectedRevision:card.revision},all);
  const fourth=await app.inject({url,headers:{...headers,'if-none-match':etag}});
  assert.equal(fourth.statusCode,200);
  assert.notEqual(fourth.headers.etag,etag);
  assert.equal(assemblies(),2);
  const readEtag=String(fourth.headers.etag);

  // Privacy exclusion on the underlying capture invalidates the 304 cache.
  await store.db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb) WHERE id=$1", [originalId]);
  const fifth=await app.inject({url,headers:{...headers,'if-none-match':readEtag}});
  assert.equal(fifth.statusCode,200);
  assert.equal(fifth.json().items.length,0);
  const hidden=String(fifth.headers.etag);
  assert.notEqual(hidden,readEtag);
  // A change in set membership with an unchanged excluded count also invalidates.
  assert.equal((await store.db.run(`UPDATE items SET privacy_excluded=(id=$1),
    payload_json=jsonb_set(payload_json,'{privacy,excluded}',to_jsonb(id=$1)) WHERE id IN ($1,$2)`,[other,originalId])).changes,2);
  const sixth=await app.inject({url,headers:{...headers,'if-none-match':hidden}});
  assert.equal(sixth.statusCode,200);
  assert.deepEqual(sixth.json().items.map((item:{id:string})=>item.id),[card.id]);
});

test('Wave A3: hasMemory cards share direct dependency cache without leaking released originals',async t=>{
  const node=await appFixture(t);
  const {app,store,featureServices}=node;
  const {assistantCards:cards,evidenceReader:reader}=featureServices;
  const memories=reader.memories;

  const now=new Date().toISOString();
  const directIds=[randomUUID(),randomUUID(),randomUUID()];
  for(const [i,id] of directIds.entries()){
    await store.ingest({id,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:`Generated shared direct original ${i}`});
  }
  const original0=(await memories.readEvidence([directIds[0]!]))[0]!;
  const extracted=await memories.extract(await fixtureMemoryResult(memories,{
    answer:JSON.stringify({memories:[{
      title:'Generated memory',statement:`Generated statement from direct original 0 [${directIds[0]!}]`,
      uncertainty:'Generated uncertainty.',evidenceIds:[directIds[0]!],
    }]}),
    citations:[{id:directIds[0]!,capturedAt:original0.capturedAt,appName:original0.appName,excerpt:original0.ocrText}],
    runId:randomUUID(),trace:[],
  }),'generated-model');
  const draft=extracted.items[0]!;
  assert.ok(draft);
  const pub=await app.inject({method:'POST',url:'/api/memories/'+draft.id+'/publish',headers,payload:{version:draft.version}});
  assert.equal(pub.statusCode,200,pub.body);
  const mem=pub.json() as {id:string};

  for(let i=0;i<3;i++){
    await cards.publish({
      id:randomUUID(),kind:'activity',matterId:null,version:'v1',state:'open',
      title:`Generated memory-backed card ${i}`,body:'Generated body',
      evidence:[{id:directIds[0]!,quote:'Generated shared direct original 0'}],
      evidenceDependencies:{version:1,complete:true,ids:[...directIds,mem.id]},
    },undefined,all,()=>{});
  }

  const spy=t.mock.method(reader,'contextDependenciesAllowed');
  const page=await cards.feed({scope:all,window:'3d',limit:50,tz:'UTC'});
  assert.equal(page.items.length,3);
  const scanCalls=spy.mock.calls.filter(call=>call.arguments[0].length>0);
  // Card 1 checks directIds batch + memId batch (2 calls); cards 2 & 3 reuse both caches.
  assert.ok(scanCalls.length<=2,`expected shared direct/memory cache across 3 cards, got ${scanCalls.length} calls`);
});
