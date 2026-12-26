import {openTestStore} from './helpers/pg-test-harness.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {InvalidationCoordinator} from '../src/invalidation-coordinator.js';
import {materialId} from '../src/materials.js';
import {OwnerQuestions} from '../src/owner-questions.js';
import {
  ASSISTANT_REVISION,
  IDEAS_BASE_REVISION,
  IDEAS_STARTED_REVISION,
  IdeasProjectionRevisions,
  LIBRARY_REVISION,
  readProjectionRevision,
} from '../src/projection-revisions.js';

const token='generated-u2-2-token';
const headers={authorization:'Bearer '+token};

async function createNode(t:test.TestContext,onQuery?:()=>Promise<{answer:string;citations:never[];trace:never[];runId:string}>){
  const dir=mkdtempSync(join(tmpdir(),'mote-u2-2-'));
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
    memoryPhases:onQuery?{query:onQuery}:undefined,
  } as Parameters<typeof buildApp>[1]);
  await node.app.ready();
  t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
  return {node,dir};
}

test('InvalidationCoordinator dispatches all 7 typed events to multiple subscribers and bumps projection scopes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-u2-2-bus-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=await openTestStore(dir);
  t.after(async ()=>await store.close());

  const bus=new InvalidationCoordinator(store.db);
  const seenA:string[]=[];
  const seenB:string[]=[];
  const offA=bus.subscribeAll(ev=>seenA.push(ev.kind));
  const offB=bus.subscribe('itemUpdated',ev=>seenB.push(ev.materialId??''));

  const base0=await readProjectionRevision(store.db,IDEAS_BASE_REVISION);
  const lib0=await readProjectionRevision(store.db,LIBRARY_REVISION);
  const asst0=await readProjectionRevision(store.db,ASSISTANT_REVISION);
  const started0=await readProjectionRevision(store.db,IDEAS_STARTED_REVISION);

  await bus.onItemUpdated({materialId:'m1',cause:'attribution'});
  await bus.onItemAnnotated({targetId:'m1',materialId:'m1',changed:true});
  await bus.onSourceAnnotated({sourceId:'s1',materialIds:['m1']});
  await bus.onIdentityUpdated({profile:{version:1,attributionVersion:1,canonicalName:'Test',aliases:[],phoneNumbers:[],knownPeople:[],rules:{callRecordingOwnerAlwaysPresent:true,personalRecordingMonologueIsOwner:true,autoEnrollVoiceprint:false},confirmed:true,updatedAt:new Date().toISOString(),fingerprint:'0'.repeat(64)}});
  await bus.onQuestionResolved({question:{id:randomUUID(),provider:{id:'p',version:'1'},operationId:'memory:j1',workId:'memory:j1',title:'t',prompt:'p',evidence:[],choices:[],state:'ignored',revision:2,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),messages:[]},resolution:'ignored'});
  await bus.onItemsDeleted({captureIds:['c1']});
  await bus.onItemsForgotten({materialIds:['m1']});
  await bus.onStartedTaskChanged();

  assert.deepEqual(seenA,['itemUpdated','itemAnnotated','sourceAnnotated','identityUpdated','questionResolved','itemsDeleted','itemsForgotten']);
  assert.deepEqual(seenB,['m1']);
  assert.equal(await readProjectionRevision(store.db,IDEAS_BASE_REVISION),base0+7);
  assert.equal(await readProjectionRevision(store.db,LIBRARY_REVISION),lib0+5);
  assert.equal(await readProjectionRevision(store.db,ASSISTANT_REVISION),asst0+5);
  assert.equal(await readProjectionRevision(store.db,IDEAS_STARTED_REVISION),started0+1);

  offA();offB();
  await bus.onItemUpdated({materialId:'m2'});
  assert.deepEqual(seenB,['m1']);
});

test('PostgreSQL projection revisions need no dynamic triggers or DDL on initialization or reload',async t=>{
  const {node}=await createNode(t);
  const res=await node.app.inject({method:'GET',url:'/api/assistant/ideas?scope='+encodeURIComponent(JSON.stringify({kind:'all'})),headers});
  assert.equal(res.statusCode,200);
  // SQLite cleaned up two generations of dynamic triggers. A fresh PG
  // epoch must have neither family and must be usable under READ ONLY.
  const {db}=node.store;
  const triggers=()=>db.all(`SELECT tgname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    WHERE c.relnamespace=current_schema()::regnamespace AND NOT t.tgisinternal
    AND (tgname LIKE 'proj_rev_%' OR tgname LIKE 'projection_revision_%')`);
  assert.deepEqual(await triggers(),[]);
  const first=await new IdeasProjectionRevisions(db).read();
  for(const revision of Object.values(first))assert.ok(Number.isSafeInteger(revision));
  await db.transaction(async tx=>{
    await tx.exec('SET TRANSACTION READ ONLY');
    assert.deepEqual(await new IdeasProjectionRevisions(db).read(),first);
  });
  await assert.rejects(db.transaction(async()=>{
    await node.store.invalidation.onItemUpdated({materialId:'rollback',cause:'attribution'});
    assert.equal((await new IdeasProjectionRevisions(db).read()).baseRevision,first.baseRevision+1);
    throw Error('generated projection rollback');
  }),/generated projection rollback/);
  assert.deepEqual(await new IdeasProjectionRevisions(db).read(),first);
  assert.deepEqual(await triggers(),[]);

  // MaterialStore no longer exposes single-slot onContextChanged.
  assert.equal('onContextChanged' in node.materials,false);
  const sub1:string[]=[],sub2:string[]=[];
  const u1=node.store.invalidation.subscribe('itemUpdated',e=>{if(e.materialId)sub1.push(e.materialId);});
  const u2=node.store.invalidation.subscribe('itemUpdated',e=>{if(e.materialId)sub2.push(e.materialId);});
  t.after(()=>{u1();u2();});
  await node.sources.register({id:'u22-src',name:'S',kind:'custom',deviceId:'d',platform:'import',retention:'archive'});
  await node.sources.upsert('u22-src',{externalId:'e1',revision:'1',observedAt:'2026-12-17T08:00:00Z',title:'T1',kind:'message',layer:'original',text:'Body'});
  while(await node.materialOrganizer.tick(50));
  const mat=(await node.materials.get(materialId('u22-src','e1')))!;
  await node.materials.correctContext(mat.id,mat.revision,'owner');
  assert.deepEqual(sub1,[mat.id]);
  assert.deepEqual(sub2,[mat.id]);
});

test('OwnerQuestions migrates legacy obsolete/ignoredAt rows and drops ignoredAt field',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-u2-2-oq-mig-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=await openTestStore(dir);
  t.after(async ()=>await store.close());
  const now=new Date().toISOString();
  const idObs=randomUUID(),idIgn=randomUUID();
  const makeRow=(id:string,extra:Record<string,unknown>)=>JSON.stringify({
    id,provider:{id:'fixture.p',version:'1'},operationId:'memory:j',workId:'memory:j',
    title:'T',prompt:'P',evidence:[],choices:[],revision:1,createdAt:now,updatedAt:now,
    messages:[],installationEpoch:'e1',...extra,
  });
  await store.db.run('INSERT INTO owner_questions VALUES($1,$2,$3,$4,$5)', [idObs,'id-obs',now,now,makeRow(idObs,{state:'obsolete'})]);
  await store.db.run('INSERT INTO owner_questions VALUES($1,$2,$3,$4,$5)', [idIgn,'id-ign',now,now,makeRow(idIgn,{state:'open',ignoredAt:now})]);
  await installPgEpoch8Schema(store.db);
  const canonical=await store.db.all('SELECT id,json,xmin FROM owner_questions ORDER BY id');
  await installPgEpoch8Schema(store.db);
  assert.deepEqual(await store.db.all('SELECT id,json,xmin FROM owner_questions ORDER BY id'),canonical);

  const reopened=new OwnerQuestions(store);
  const obs=await reopened.get(idObs);
  const ign=await reopened.get(idIgn);
  assert.equal(obs.state,'superseded');
  assert.equal(ign.state,'ignored');
  assert.equal('ignoredAt' in ign,false);
  const rawIgn=JSON.parse(String((await store.db.get('SELECT json::text AS json FROM owner_questions WHERE id=$1', [idIgn]))!.json));
  assert.equal(rawIgn.state,'ignored');
  assert.equal('ignoredAt' in rawIgn,false);
});

test('ignore, OwnerIdentity auto-resolve, answer, and supersede synchronously wake waiting(owner_question) jobs',async t=>{
  const {node}=await createNode(t,async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:'r'}));
  await node.sources.register({id:'u22-w',name:'Wake',kind:'custom',deviceId:'d',platform:'import',retention:'archive'});
  const now=new Date().toISOString();
  const provider={id:'mote.memory-owner-question',version:'1'};

  const makeQuestion=async(extId:string,title:string,prompt:string)=>{
    const text='林舟 and SPEAKER_01 discussed the plan.';
    await node.sources.upsert('u22-w',{externalId:extId,revision:'1',observedAt:'2026-12-17T08:00:00Z',title,kind:'message',layer:'original',text});
    while(await node.materialOrganizer.tick(50));
    const mat=(await node.materials.get(materialId('u22-w',extId)))!;
    const anchorId=(await node.materials.evidenceIds(mat.ref))[0]!;
    const created=await node.memoryPipeline.create({evidenceIds:[anchorId]});
    const jobId=created.id,batchId=created.batches[0]!.id;
    const rawJob=JSON.parse(String((await node.store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [jobId]))!.json));
    const rawBatch=JSON.parse(String((await node.store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [batchId]))!.json));
    rawJob.status='waiting_for_input';rawJob.waitReason='owner_question';rawJob.errorCode='memory_owner_input_required';
    rawJob.workContract='range-evaluation@1';
    rawBatch.status='completed';rawBatch.workContract='range-evaluation@1';
    const members=await node.memoryPipeline['workMembers'](rawJob,rawBatch,rawBatch.chunks);
    const member={...members[0]!,state:'needs_owner_input',memoryIds:[]};
    rawBatch.coverage=[member];
    await node.store.db.run('UPDATE memory_jobs SET json=$1 WHERE id=$2', [JSON.stringify(rawJob),jobId]);
    await node.store.db.run('UPDATE memory_batches SET json=$1 WHERE id=$2', [JSON.stringify(rawBatch),batchId]);
    const question=await node.featureServices.ownerQuestions.create(provider,{
      key:String(member.anchorKey??member.key),operationId:'memory:'+jobId,workId:'memory:'+jobId,
      materialId:mat.id,materialRef:mat.ref,title,prompt,
      choices:[{id:'self',label:'Yes',answer:'林舟 is the owner.'}],
      evidence:[{id:anchorId,quote:'林舟',offset:0,ref:mat.ref}],dependencyIds:[],
      context:{jobId,batchId,member},
    });
    return {jobId,batchId,chunkKey:String(rawBatch.chunks[0].key),question};
  };

  // Observe all questionResolved events emitted through InvalidationCoordinator.
  const resolutions:Array<{id:string;resolution:string}>=[];
  node.store.invalidation.subscribe('questionResolved',ev=>resolutions.push({id:ev.question.id,resolution:ev.resolution}));

  // 1) Ignore path: synchronously resolves to `ignored`, closes gap as observation, wakes job to `completed`!
  const jIgn=await makeQuestion('ign','Unknown speaker','Who is SPEAKER_01?');
  const ignRes=await node.app.inject({method:'POST',url:`/api/owner-questions/${jIgn.question.id}/ignore`,headers,payload:{expectedRevision:1}});
  assert.equal(ignRes.statusCode,200,ignRes.body);
  assert.equal(ignRes.json().state,'ignored');
  assert.equal('ignoredAt' in ignRes.json(),false);
  const afterIgnJob=await node.memoryPipeline.get(jIgn.jobId);
  assert.equal(afterIgnJob.status,'completed');
  assert.equal(afterIgnJob.waitReason,undefined);
  assert.equal(afterIgnJob.execution?.status,'succeeded');
  const afterIgnBatch=JSON.parse(String((await node.store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [jIgn.batchId]))!.json));
  assert.equal(afterIgnBatch.coverage[0].state,'no_candidates');
  assert.match(afterIgnBatch.coverage[0].reason,/objective observation/i);
  assert.ok(await node.store.db.get('SELECT 1 FROM memory_checkpoints WHERE key=$1', [jIgn.chunkKey]));

  // 2) Answer path: synchronously sets `answered`, creates continuation job, wakes parent job out of `waiting_for_input`!
  const jAns=await makeQuestion('ans','Clarify speaker','Is SPEAKER_01 林舟?');
  const ansRes=await node.app.inject({method:'POST',url:`/api/owner-questions/${jAns.question.id}/reply`,headers,payload:{requestId:randomUUID(),expectedRevision:1,action:'answer',choiceId:'self'}});
  assert.equal(ansRes.statusCode,200,ansRes.body);
  assert.equal(ansRes.json().state,'answered');
  assert.ok(String(ansRes.json().continuationId??'').startsWith('memory:'));
  assert.notEqual((await node.memoryPipeline.get(jAns.jobId)).status,'waiting_for_input');

  // 3) OwnerIdentity confirm auto-resolve path: synchronously sets `auto_resolved_by_identity` and wakes job to `completed`!
  const jId=await makeQuestion('id-match','请确认「林舟」是否为本人','林舟是你本人吗？');
  const jUnrel=await makeQuestion('id-other','另一位参与者','第二位发言人是谁？');
  const confirmRes=await node.app.inject({method:'POST',url:'/api/owner-identity/confirm',headers,payload:{canonicalName:'林舟'}});
  assert.equal(confirmRes.statusCode,200,confirmRes.body);
  assert.equal((await node.featureServices.ownerQuestions.get(jId.question.id)).state,'auto_resolved_by_identity');
  assert.equal((await node.memoryPipeline.get(jId.jobId)).status,'completed');
  assert.equal((await node.featureServices.ownerQuestions.get(jUnrel.question.id)).state,'open');
  assert.equal((await node.memoryPipeline.get(jUnrel.jobId)).status,'waiting_for_input');

  // 4) Supersede path: synchronously sets `superseded` and wakes the remaining waiting job!
  await node.featureServices.ownerQuestions.supersede(jUnrel.question.id);
  assert.equal((await node.featureServices.ownerQuestions.get(jUnrel.question.id)).state,'superseded');
  assert.equal((await node.memoryPipeline.get(jUnrel.jobId)).status,'completed');

  // Verify coordinator recorded all 4 resolution kinds cleanly.
  assert.ok(resolutions.some(r=>r.id===jIgn.question.id&&r.resolution==='ignored'));
  assert.ok(resolutions.some(r=>r.id===jAns.question.id&&r.resolution==='answered'));
  assert.ok(resolutions.some(r=>r.id===jId.question.id&&r.resolution==='auto_resolved_by_identity'));
  assert.ok(resolutions.some(r=>r.id===jUnrel.question.id&&r.resolution==='superseded'));
  void now;
});
