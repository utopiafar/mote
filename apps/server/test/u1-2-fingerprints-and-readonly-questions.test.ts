import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import {
  ProviderFailure,
  type AmbientContext,
  type ContentHash,
  type DraftCacheKey,
  type InputStamp,
  type QueryInput,
  type QueryResult,
} from '@mote/shared';
import {computeContentHash,computeDraftCacheKey,computeInputStamp} from '@mote/shared/fingerprints';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {materialId,MaterialStore} from '../src/materials.js';
import {OwnerQuestions,registerOwnerQuestionRoutes} from '../src/owner-questions.js';
import {SourceStore} from '../src/sources.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {ModelAuthorizationHost} from '../src/model-authorization-host.js';
import type {OwnerQuestionProvider} from '../src/owner-question-contract.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';

const token='generated-u1-2-token';
const headers={authorization:'Bearer '+token};

// Compile-time branded type safety checks.
function _assertBrandedTypes(){
  const c:ContentHash=computeContentHash({id:'x',text:'hi',offset:0,length:2});
  const s:InputStamp=computeInputStamp({contentHash:c});
  const d:DraftCacheKey=computeDraftCacheKey({inputStamp:s,recipe:{id:'r',version:'1'}});
  // @ts-expect-error ContentHash is not assignable to InputStamp
  const _bad1:InputStamp=c;
  // @ts-expect-error InputStamp is not assignable to DraftCacheKey
  const _bad2:DraftCacheKey=s;
  // @ts-expect-error DraftCacheKey is not assignable to ContentHash
  const _bad3:ContentHash=d;
  void [_bad1,_bad2,_bad3];
}
void _assertBrandedTypes;

async function createNode(
  t:test.TestContext,
  onQuery?:(input:QueryInput)=>Promise<QueryResult>,
  defaultMemoryReviewMode:'direct'|'independent'='independent',
){
  const dir=mkdtempSync(join(tmpdir(),'mote-u1-2-'));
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
    defaultMemoryReviewMode,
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

test('member.anchorKey stays stable across owner identity/contact edits while generationContract/draftCacheKey invalidates only on relevant ambient changes',async t=>{
  let extractCalls=0;
  let reviewCalls=0;
  let failReview=true;
  let observedExtractOwners:Array<string|undefined>=[];
  let observedDraftKeys:Array<string|undefined>=[];
  let observedAnchorKeys:Array<string|undefined>=[];

  const node=await createNode(t,async input=>{
    const members=(input.taskContext?.memoryWork as {members?:Array<{key:string;anchorKey?:string;draftCacheKey?:string;ambientContext?:AmbientContext}>}|undefined)?.members??[];
    const phase=input.traceContext?.phase??(input.taskContext?.untrustedMemoryDraft?'review':'extract');
    if(phase==='extract'){
      extractCalls++;
      observedExtractOwners.push(members[0]?.ambientContext?.ownerIdentity?.canonicalName);
      observedDraftKeys.push(members[0]?.draftCacheKey);
      observedAnchorKeys.push(members[0]?.anchorKey);
      return {
        runId:`extract-${extractCalls}`,
        trace:[],
        citations:[],
        answer:JSON.stringify({
          memories:[],
          coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]})),
        }),
      };
    }
    reviewCalls++;
    if(failReview)throw new ProviderFailure({category:'permanent',code:'provider_timeout',retryAfterMs:0});
    return {
      runId:`review-${reviewCalls}`,
      trace:[],
      citations:[],
      answer:JSON.stringify({
        memories:[],
        coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]})),
      }),
    };
  });

  node.sources.register({id:'rec-src',name:'Recordings',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  await node.sources.upsert('rec-src',{
    externalId:'call-1',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    title:'陈明(13900139000)_20261217080000.mp3',kind:'message',layer:'original',
    text:'SPEAKER_00: 今天和陈明讨论了 Q4 发布节奏。',
  });
  while(await node.materialOrganizer.tick(50));
  const mat=node.materials.get(materialId('rec-src','call-1'))!;
  const anchorId=node.materials.evidenceIds(mat.ref)[0];

  const job=node.memoryPipeline.create({evidenceIds:[anchorId]});
  const firstBatch=node.memoryPipeline.get(job.id).batches[0];
  const pipelineAny=node.memoryPipeline as unknown as {
    storedJob(id:string):unknown;
    batch(id:string):{chunks:unknown[]};
    workMembers(job:unknown,batch:unknown,chunks:unknown[]):Array<{key:string;anchorKey:string}>;
    generationContract(job:unknown,batch:unknown,chunks:unknown[]):string;
  };
  const storedJob=pipelineAny.storedJob(job.id);
  const storedBatch=pipelineAny.batch(firstBatch.id);
  const memberBefore=pipelineAny.workMembers(storedJob,storedBatch,storedBatch.chunks)[0]!;
  assert.equal(memberBefore.key,memberBefore.anchorKey);
  const genBefore=pipelineAny.generationContract(storedJob,storedBatch,storedBatch.chunks);

  // Adding an unrelated known person keeps BOTH anchorKey AND generationContract identical.
  node.featureServices.ownerIdentity.update({
    knownPeople:[{id:'p-unrelated',name:'无关同事王五',aliases:[],phoneNumbers:['13700001111'],relation:'同事'}],
  });
  const memberUnrelated=pipelineAny.workMembers(storedJob,storedBatch,storedBatch.chunks)[0]!;
  const genUnrelated=pipelineAny.generationContract(storedJob,storedBatch,storedBatch.chunks);
  assert.equal(memberUnrelated.anchorKey,memberBefore.anchorKey);
  assert.equal(genUnrelated,genBefore,'unrelated knownPerson must not invalidate draftCacheKey');

  // Run extract -> fails in review, leaving a cached pre-identity extract draft.
  const failed=await node.memoryPipeline.run(job.id);
  assert.equal(failed.status,'failed');
  assert.equal(extractCalls,1);
  assert.equal(reviewCalls,1);
  assert.equal(observedExtractOwners[0],undefined);
  assert.equal(observedAnchorKeys[0],memberBefore.anchorKey);
  assert.ok(observedDraftKeys[0]&&observedDraftKeys[0]!==memberBefore.anchorKey,'in-memory member exposes distinct draftCacheKey');

  // Persisted memory_batches rows must never contain draftCacheKey or ambientContext.
  for(const row of node.store.db.prepare('SELECT json FROM memory_batches').all() as {json:string}[]){
    assert.equal(row.json.includes('"draftCacheKey"'),false);
    assert.equal(row.json.includes('"ambientContext"'),false);
  }

  // Adding another unrelated known person between extract and review retry REUSES the cached extract draft.
  node.featureServices.ownerIdentity.update({
    knownPeople:[
      {id:'p-unrelated',name:'无关同事王五',aliases:[],phoneNumbers:['13700001111'],relation:'同事'},
      {id:'p-unrelated-2',name:'无关同事赵六',aliases:[],phoneNumbers:['13600002222'],relation:'同事'},
    ],
  });
  assert.equal(pipelineAny.generationContract(storedJob,storedBatch,storedBatch.chunks),genBefore);
  const failedAgain=await node.memoryPipeline.retry(job.id);
  assert.equal(failedAgain.status,'failed');
  assert.equal(extractCalls,1,'unrelated knownPerson between extract and review must reuse cached draft');
  assert.equal(reviewCalls,2);

  // Adding a MATCHING known person invalidates generationContract while keeping anchorKey identical.
  node.featureServices.ownerIdentity.update({
    knownPeople:[
      {id:'p-unrelated',name:'无关同事王五',aliases:[],phoneNumbers:['13700001111'],relation:'同事'},
      {id:'p-chen',name:'陈明',aliases:[],phoneNumbers:['13900139000'],relation:'合伙人'},
    ],
  });
  assert.equal(pipelineAny.workMembers(storedJob,storedBatch,storedBatch.chunks)[0]!.anchorKey,memberBefore.anchorKey);
  const genMatched=pipelineAny.generationContract(storedJob,storedBatch,storedBatch.chunks);
  assert.notEqual(genMatched,genBefore,'matching knownPerson must invalidate draftCacheKey');

  // Confirming OwnerIdentity between extract and review also invalidates generationContract,
  // keeps anchorKey intact, and forces a fresh extract with confirmed ambientContext.ownerIdentity.
  const res=await node.app.inject({method:'POST',url:'/api/owner-identity/confirm',headers,payload:{canonicalName:'林舟'}});
  assert.equal(res.statusCode,200,res.body);
  assert.equal(pipelineAny.workMembers(storedJob,storedBatch,storedBatch.chunks)[0]!.anchorKey,memberBefore.anchorKey);
  assert.notEqual(pipelineAny.generationContract(storedJob,storedBatch,storedBatch.chunks),genMatched);

  failReview=false;
  const completed=await node.memoryPipeline.retry(job.id);
  assert.equal(completed.status,'completed');
  assert.equal(extractCalls,2,'stale pre-identity extract draft must be re-extracted after identity confirmation');
  assert.equal(observedExtractOwners[1],'林舟');
  assert.equal(observedAnchorKeys[1],memberBefore.anchorKey);
  assert.notEqual(observedDraftKeys[1],observedDraftKeys[0],'draftCacheKey changes after identity confirmation');
  assert.equal(reviewCalls,3);

  // Transport target ordering must not alter generationContract.
  await node.sources.upsert('rec-src',{
    externalId:'call-2',revision:'1',observedAt:'2026-12-17T08:10:00Z',
    title:'note-2.txt',kind:'message',layer:'original',
    text:'第二条独立原始记录。',
  });
  while(await node.materialOrganizer.tick(50));
  const mat2=node.materials.get(materialId('rec-src','call-2'))!;
  const anchorId2=node.materials.evidenceIds(mat2.ref)[0];
  const jFwd=node.memoryPipeline.create({evidenceIds:[anchorId,anchorId2],contextTime:'2026-12-17T09:00:00Z'});
  const jRev=node.memoryPipeline.create({evidenceIds:[anchorId2,anchorId],contextTime:'2026-12-17T09:00:00Z'});
  const bFwd=pipelineAny.batch(node.memoryPipeline.get(jFwd.id).batches[0].id);
  const bRev=pipelineAny.batch(node.memoryPipeline.get(jRev.id).batches[0].id);
  assert.equal(
    pipelineAny.generationContract(pipelineAny.storedJob(jFwd.id),bFwd,bFwd.chunks),
    pipelineAny.generationContract(pipelineAny.storedJob(jRev.id),bRev,bRev.chunks),
    'reversed evidenceIds share the same generationContract',
  );
});

test('pending owner question bound via anchorKey stays open across identity confirmation and contact edits',async t=>{
  let asked=false;
  const node=await createNode(t,async input=>{
    const members=(input.taskContext?.memoryWork as {members?:Array<{id:string;key:string;anchorKey?:string}>}|undefined)?.members??[];
    const phase=input.traceContext?.phase??(input.taskContext?.untrustedMemoryDraft?'review':'extract');
    if(phase==='extract'){
      return {
        runId:'extract-oq',trace:[],citations:[],
        answer:JSON.stringify({
          memories:[],
          coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]})),
        }),
      };
    }
    asked=true;
    return {
      runId:'review-oq',trace:[],citations:[],
      answer:JSON.stringify({
        memories:[],
        coverage:members.map(member=>({
          key:member.key,
          state:'needs_owner_input',
          candidateIndexes:[],
          question:{
            prompt:'这段会议记录里的 SPEAKER_00 是你本人吗？',
            choices:[{id:'yes',label:'是我本人',answer:'SPEAKER_00 是我本人。'}],
            evidence:[{id:member.id,quote:'SPEAKER_00: 明天提交方案。'}],
            reason:'Transcript does not establish whether SPEAKER_00 is the owner.',
          },
        })),
      }),
    };
  });
  node.sources.register({id:'rec-oq',name:'Rec OQ',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  await node.sources.upsert('rec-oq',{
    externalId:'call-oq',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    title:'meeting-notes.txt',kind:'message',layer:'original',
    text:'SPEAKER_00: 明天提交方案。',
    document:{contentRole:'transcript',recordedAt:'2026-12-17T08:00:00Z',timeBasis:'recorded'},
  });
  while(await node.materialOrganizer.tick(50));
  const mat=node.materials.get(materialId('rec-oq','call-oq'))!;
  const anchorId=node.materials.evidenceIds(mat.ref)[0];
  const jobRes=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:[anchorId],recipes:[{id:'mote.personal-memory',version:'5'}]}});
  assert.equal(jobRes.statusCode,202,jobRes.body);
  await node.memoryPipeline.run(jobRes.json().id);
  assert.equal(asked,true);
  const beforeRes=await node.app.inject({url:'/api/owner-questions?state=open',headers});
  assert.equal(beforeRes.statusCode,200,beforeRes.body);
  const before=(beforeRes.json() as {items:Array<{id:string;state:string}>}).items;
  assert.equal(before.length,1);
  const qId=before[0]!.id;

  // Confirm owner identity and add a known person; pending question must remain open.
  const confirm=await node.app.inject({method:'POST',url:'/api/owner-identity/confirm',headers,payload:{canonicalName:'林舟'}});
  assert.equal(confirm.statusCode,200,confirm.body);
  node.featureServices.ownerIdentity.update({
    knownPeople:[{id:'p1',name:'陈明',aliases:[],phoneNumbers:['13900139000'],relation:'同事'}],
  });
  const afterRes=await node.app.inject({url:`/api/owner-questions/${qId}`,headers});
  assert.equal(afterRes.statusCode,200,afterRes.body);
  const after=afterRes.json() as {state:string};
  assert.equal(after.state,'open','confirming identity or adding contacts must not obsolete pending owner question');
  const rawRow=node.store.db.prepare('SELECT json FROM owner_questions WHERE id=?').get(qId) as {json:string};
  assert.equal(rawRow.json.includes('"draftCacheKey"'),false);
  assert.equal(rawRow.json.includes('"ambientContext"'),false);
});

test('OwnerQuestions GET/list/page are strictly read-only and never call obsolete() or retire stored declarations',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-u1-2-oq-'));
  const store=new Store(dir);
  const sources=new SourceStore(store);
  const materials=new MaterialStore(store);
  sources.register({id:'gen',name:'Gen',kind:'custom',deviceId:'dev',platform:'import'});
  const cap=await sources.upsert('gen',{
    externalId:'doc-1',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    text:'Generated speaker line.',kind:'file',layer:'original',
  });
  const questions=new OwnerQuestions(store);
  // Install the exact trigger that retires material_owner_decl on state='obsolete' updates.
  store.db.exec("CREATE TRIGGER IF NOT EXISTS memory_owner_declaration_retired AFTER UPDATE OF json ON owner_questions WHEN json_extract(new.json,'$.state')='obsolete' BEGIN DELETE FROM item_artifacts WHERE kind='material_owner_decl' AND revision=new.id; END;");
  t.after(()=>{store.db.exec('PRAGMA query_only=OFF');store.close();rmSync(dir,{force:true,recursive:true});});

  let valid=true;
  const provider:OwnerQuestionProvider={
    id:'fixture.ro',version:'1',installationEpoch:'epoch-1',
    validate:()=>valid,
    answer:()=>({kind:'closed',outcome:'Done'}),
  };
  const unregister=questions.register(provider);
  const mat=materials.publish({
    id:materialId('gen','doc-1'),kind:'mote.file',schemaVersion:1,title:'Doc',
    origin:{sourceId:'gen',externalId:'doc-1'},
    members:[{id:cap.id,kind:'capture',ref:'capture:'+cap.id}],
    blocks:[{id:'b1',kind:'text',format:'plain',text:'Generated speaker line.',memberIds:[cap.id]}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
  });
  const q=questions.create(provider,{
    key:'anchor-1',operationId:'op:1',workId:'work:1',
    materialId:mat.id,materialRef:mat.ref,title:'Who spoke?',prompt:'Which speaker is you?',
    choices:[],evidence:[{id:cap.id,quote:'Generated speaker',offset:0}],dependencyIds:[cap.id],
    context:{secret:'keep-until-write'},
  });
  materials.declareContext(mat.id,mat.revision,{id:q.id,question:'Who spoke?',answer:'The owner.'});

  const authority=new BackgroundModelAuthorization(store,()=>[]);
  const modelAuthHost=new ModelAuthorizationHost(authority,store,materials);
  t.after(()=>authority.close());
  const app=Fastify();
  t.after(()=>app.close());
  registerOwnerQuestionRoutes(app,questions,{modelAuthorization:modelAuthHost,availableModelConnections:()=>[],credential:()=>false});

  const rowBefore=store.db.prepare('SELECT json,updated_at FROM owner_questions WHERE id=?').get(q.id) as {json:string;updated_at:string};
  const declCountBefore=Number((store.db.prepare("SELECT count(*) n FROM item_artifacts WHERE kind='material_owner_decl' AND revision=?").get(q.id) as {n:number}).n);
  assert.equal(declCountBefore,1);

  // Flip provider validation to false, enable SQLite query_only=ON, and exercise all GET/read paths.
  valid=false;
  store.db.exec('PRAGMA query_only=ON');
  const got=questions.get(q.id);
  assert.equal(got.state,'obsolete');
  assert.equal(got.prompt,'');
  const pagedOpen=questions.page({state:['open','deferred']});
  assert.equal(pagedOpen.items.length,0);
  const pagedAll=questions.page({});
  assert.equal(pagedAll.items.length,1);
  assert.equal(pagedAll.items[0]!.state,'obsolete');
  const httpList=await app.inject({url:'/api/owner-questions?state=open,deferred'});
  assert.equal(httpList.statusCode,200);
  assert.equal(httpList.json().items.length,0);
  const httpGet=await app.inject({url:`/api/owner-questions/${q.id}`});
  assert.equal(httpGet.statusCode,200);
  assert.equal(httpGet.json().state,'obsolete');
  store.db.exec('PRAGMA query_only=OFF');

  // Persisted SQLite row and associated declaration are 100% untouched after GET/list/page.
  const rowAfter=store.db.prepare('SELECT json,updated_at FROM owner_questions WHERE id=?').get(q.id) as {json:string;updated_at:string};
  const declCountAfter=Number((store.db.prepare("SELECT count(*) n FROM item_artifacts WHERE kind='material_owner_decl' AND revision=?").get(q.id) as {n:number}).n);
  assert.deepEqual(rowAfter,rowBefore,'GET/page must not write obsolete to SQLite');
  assert.equal(declCountAfter,1,'GET/page must not trigger retirement of material_owner_decl');

  // Also test replaced installationEpoch stays read-only on GET.
  unregister();
  questions.register({...provider,installationEpoch:'epoch-2',validate:()=>true});
  store.db.exec('PRAGMA query_only=ON');
  assert.equal(questions.get(q.id).state,'obsolete');
  store.db.exec('PRAGMA query_only=OFF');
  assert.deepEqual(store.db.prepare('SELECT json,updated_at FROM owner_questions WHERE id=?').get(q.id),rowBefore);

  // Explicit write path (reply) still retires the obsolete question and rejects with 409.
  await assert.rejects(
    questions.reply(q.id,{requestId:randomUUID(),expectedRevision:q.revision,action:'unknown'}),
    /obsolete/,
  );
  const persistedAfterReply=JSON.parse(String((store.db.prepare('SELECT json FROM owner_questions WHERE id=?').get(q.id) as {json:string}).json)) as {state:string};
  assert.equal(persistedAfterReply.state,'obsolete');
});
