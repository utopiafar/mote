import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {ideasViewSchema,goalsViewSchema,type QueryScope} from '@mote/shared';
import {buildApp} from '../src/app.js';
import {assistantCardActionabilityIssue} from '../src/assistant-card-output.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {OwnerQuestionProvider} from '../src/owner-question-contract.js';

const token='generated-v3-lifecycle-token';
const headers={authorization:'Bearer '+token};
const all:QueryScope={kind:'all'};

async function createNode(t:import('node:test').TestContext){
  const dir=mkdtempSync(join(tmpdir(),'mote-v3-life-'));
  const config:ConfigurationPlatformOptions={
    path:join(dir,'mote.yaml'),
    privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{
      version:1,revision:0,
      storage:{dataDir:dir,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},
      models:{
        deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''},
      },
      diagnostics:{level:'silent'},
    },
  };
  const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('Unexpected model call');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
  return node;
}

test('assistantCardActionabilityIssue rejects non-actionable recap cards and allows concrete offers',()=>{
  const recapCategory=assistantCardActionabilityIssue([{
    action:'new',title:'今天沟通情况',body:'记录了今天的电话沟通',
    feed:{category:'回顾',action:'无'},
  }]);
  assert.ok(recapCategory);

  const recapPrefix=assistantCardActionabilityIssue([{
    action:'new',title:'回顾：本周会议记录',body:'本周开了两次项目同步会。',
  }]);
  assert.ok(recapPrefix);

  const actionableOffer=assistantCardActionabilityIssue([{
    action:'new',title:'我可以帮你整理会议纪要草稿',body:'根据今天录音整理一份要点清单。',
    feed:{category:'工作',action:'起草'},
  }]);
  assert.equal(actionableOffer,undefined);
});

test('auto-archive sweep archives stale cards and unconfirmed commitments, preserves future deadlines & recent items, and supports one-click restore',async t=>{
  const node=await createNode(t);
  const {app,store,featureServices}=node;
  const {assistantCards:cards,assistantCommitments:commitments,runAssistantLifecycleSweep}=featureServices;

  const oldCapId=randomUUID();
  const freshCapId=randomUUID();
  const futureCapId=randomUUID();
  await store.ingest({id:oldCapId,deviceId:'dev',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-10-01T08:00:00Z',durationMs:0,ocrText:'Generated old note from October'});
  await store.ingest({id:freshCapId,deviceId:'dev',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-12T08:00:00Z',durationMs:0,ocrText:'Generated fresh note from December'});
  await store.ingest({id:futureCapId,deviceId:'dev',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-10-01T08:00:00Z',durationMs:0,ocrText:'Generated old note with explicit 2027-02-01 deadline'});

  const oldSuggestion=cards.publish({
    id:randomUUID(),kind:'suggestion',matterId:null,version:'v1',state:'open',
    title:'我可以整理十月份旧方案',body:'一份很久以前的建议。',
    evidence:[{id:oldCapId,offset:0,quote:'Generated old note from October'}],
    evidenceDependencies:{version:1,complete:true,ids:[oldCapId]},
  },undefined,all,()=>{});
  const freshSuggestion=cards.publish({
    id:randomUUID(),kind:'suggestion',matterId:null,version:'v1',state:'open',
    title:'我可以整理十二月新方案',body:'一份近期建议。',
    evidence:[{id:freshCapId,offset:0,quote:'Generated fresh note from December'}],
    evidenceDependencies:{version:1,complete:true,ids:[freshCapId]},
  },undefined,all,()=>{});
  const oldTopic=cards.publish({
    id:randomUUID(),kind:'topic',matterId:null,version:'v1',state:'open',
    title:'十月份旧议题',body:'没有后续进展的旧想法。',
    evidence:[{id:oldCapId,offset:0,quote:'Generated old note from October',ref:`capture:${oldCapId}`}],
    recording:{kind:'topic',recordedAt:'2026-10-01T08:00:00Z'},
    evidenceDependencies:{version:1,complete:true,ids:[oldCapId]},
  },undefined,all,()=>{});
  const futureTopic=cards.publish({
    id:randomUUID(),kind:'topic',matterId:null,version:'v1',state:'open',
    title:'带未来截止日期的计划',body:'明确写着明年二月。',
    evidence:[{id:futureCapId,offset:0,quote:'Generated old note with explicit 2027-02-01 deadline',ref:`capture:${futureCapId}`}],
    recording:{kind:'plan',recordedAt:'2026-10-01T08:00:00Z',dueText:'2027-02-01'},
    evidenceDependencies:{version:1,complete:true,ids:[futureCapId]},
  },undefined,all,()=>{});

  // Backdate updated_at on the old rows so age-based decay applies cleanly.
  store.db.prepare('UPDATE assistant_cards SET created_at=?,updated_at=? WHERE id IN (?,?)').run(
    '2026-10-01T08:00:00Z','2026-10-01T08:00:00Z',oldSuggestion.id,oldTopic.id,
  );

  // Publish one stale pending_confirmation commitment and one confirmed commitment.
  const staleCommitmentId=randomUUID();
  const confirmedCommitmentId=randomUUID();
  commitments.publish({
    commitmentId:staleCommitmentId,eventId:randomUUID(),kind:'commitment',occurredAt:'2026-10-01T08:00:00Z',
    summary:'Old inferred promise',
    changes:{title:'十月待确认承诺',status:'pending_confirmation'},
    direction:'mine',
    evidence:[{id:oldCapId,offset:0,quote:'Generated old note from October'}],
    evidenceDependencies:{version:1,complete:true,ids:[oldCapId]},
  },undefined,all,()=>{});
  commitments.publish({
    commitmentId:confirmedCommitmentId,eventId:randomUUID(),kind:'commitment',occurredAt:'2026-10-01T08:00:00Z',
    summary:'Confirmed promise',
    changes:{title:'已确认长期承诺',status:'confirmed'},
    direction:'mine',
    evidence:[{id:oldCapId,offset:0,quote:'Generated old note from October'}],
    evidenceDependencies:{version:1,complete:true,ids:[oldCapId]},
  },undefined,all,()=>{});
  store.db.prepare('UPDATE assistant_commitments SET created_at=?,updated_at=? WHERE id IN (?,?)').run(
    '2026-10-01T08:00:00Z','2026-10-01T08:00:00Z',staleCommitmentId,confirmedCommitmentId,
  );

  // Run lifecycle sweep as of 2026-12-16 (30-day default autoArchiveDays).
  const swept=runAssistantLifecycleSweep('2026-12-16T08:00:00Z');
  assert.ok(swept.archivedCardIds.includes(oldSuggestion.id));
  assert.ok(swept.archivedCardIds.includes(oldTopic.id));
  assert.ok(!swept.archivedCardIds.includes(freshSuggestion.id));
  assert.ok(!swept.archivedCardIds.includes(futureTopic.id));
  assert.deepEqual(swept.archivedCommitmentIds,[staleCommitmentId]);

  // Ensure Fastify onReady hooks (including projection revision triggers) have run before measuring read-only GET writes.
  await app.ready();
  // Verify Ideas view hides oldSuggestion, keeps freshSuggestion, exposes autoArchived, and does ZERO SQLite writes!
  const changesBefore=Number(store.db.prepare('SELECT total_changes() n').get()!.n);
  const ideasRes=await app.inject({url:'/api/assistant/ideas?'+new URLSearchParams({scope:JSON.stringify(all)}),headers});
  assert.equal(ideasRes.statusCode,200,ideasRes.body);
  assert.equal(Number(store.db.prepare('SELECT total_changes() n').get()!.n),changesBefore,'GET /api/assistant/ideas must perform zero SQLite writes');
  const ideas=ideasViewSchema.parse(ideasRes.json());
  assert.deepEqual(ideas.mine.map(i=>i.id),[freshSuggestion.id]);
  assert.deepEqual(ideas.autoArchived?.map(i=>i.id),[oldSuggestion.id]);

  // Verify Goals view hides oldTopic & staleCommitmentId, keeps futureTopic & confirmedCommitmentId, exposes both in autoArchived.
  const goalsRes=await app.inject({url:'/api/assistant/goals?'+new URLSearchParams({group:'matter',scope:JSON.stringify(all)}),headers});
  assert.equal(goalsRes.statusCode,200,goalsRes.body);
  const goals=goalsViewSchema.parse(goalsRes.json());
  const visibleTopics=goals.groups.flatMap(g=>g.recordingItems??[]).map(i=>i.id);
  const visibleCommitments=goals.groups.flatMap(g=>[...g.mine,...g.theirs,...g.unconfirmed]).map(i=>i.id);
  assert.deepEqual(visibleTopics,[futureTopic.id]);
  assert.deepEqual(visibleCommitments,[confirmedCommitmentId]);
  assert.equal(goals.autoArchived?.length,2);

  // Restore oldSuggestion via Ideas restore route, and verify subsequent sweep does NOT immediately re-archive it!
  const restoreIdea=await app.inject({method:'POST',url:`/api/assistant/ideas/auto-archived/${oldSuggestion.id}/restore`,headers,payload:{}});
  assert.equal(restoreIdea.statusCode,200,restoreIdea.body);
  const ideasAfter=ideasViewSchema.parse((await app.inject({url:'/api/assistant/ideas?'+new URLSearchParams({scope:JSON.stringify(all)}),headers})).json());
  assert.equal(ideasAfter.mine.length,2);
  assert.equal(ideasAfter.autoArchived,undefined);

  // Restore staleCommitmentId via Goals restore route.
  const restoreCommit=await app.inject({method:'POST',url:`/api/assistant/goals/auto-archived/${staleCommitmentId}/restore`,headers,payload:{}});
  assert.equal(restoreCommit.statusCode,200,restoreCommit.body);
  const goalsAfter=goalsViewSchema.parse((await app.inject({url:'/api/assistant/goals?'+new URLSearchParams({group:'matter',scope:JSON.stringify(all)}),headers})).json());
  const restoredCommitIds=goalsAfter.groups.flatMap(g=>g.unconfirmed).map(i=>i.id);
  assert.deepEqual(restoredCommitIds,[staleCommitmentId]);

  // Re-running sweep right after restore must respect restoredAt and leave restored items alone.
  const sweptAgain=runAssistantLifecycleSweep('2026-12-16T09:00:00Z');
  assert.deepEqual(sweptAgain.archivedCardIds,[]);
  assert.deepEqual(sweptAgain.archivedCommitmentIds,[]);
});

test('Ideas collapses duplicate legacy owner questions per material and dismissing via owner-identity confirm updates Ideas immediately',async t=>{
  const node=await createNode(t);
  const {app,store,featureServices}=node;
  const {ownerQuestions:questions}=featureServices;

  const provider:OwnerQuestionProvider={
    id:'mote.memory-owner-question',version:'99',installationEpoch:'test-dup',
    validate:()=>true,
    answer:()=>({kind:'continued',continuationId:'test'}),
  };
  questions.register(provider);

  const capId=randomUUID();
  await store.ingest({id:capId,deviceId:'dev',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-15T08:00:00Z',durationMs:0,ocrText:'林舟和陈明讨论项目进度'});
  const sharedMaterialId='mat-shared-001';
  for(let i=0;i<3;i++){
    questions.create(provider,{
      key:`dup-chunk-${i}`,operationId:'op:test',workId:'work:test',
      materialId:sharedMaterialId,
      title:`请确认「林舟」是否为本人 (${i})`,
      prompt:'这段记录中的林舟是你本人吗？',
      choices:[],
      evidence:[{id:capId,quote:'林舟和陈明讨论项目进度'}],
      dependencyIds:[capId],
    });
  }

  const beforeRes=await app.inject({url:'/api/assistant/ideas?'+new URLSearchParams({scope:JSON.stringify(all)}),headers});
  const before=ideasViewSchema.parse(beforeRes.json());
  assert.equal(before.yours.length,1,'multiple open questions on the same materialId collapse to 1 displayed item');
  assert.equal(before.ownerIdentityNotice?.confirmed,false);

  // Confirming owner identity auto-dismisses matching memory attribution questions and clears the banner.
  const confirmRes=await app.inject({method:'POST',url:'/api/owner-identity/confirm',headers,payload:{canonicalName:'林舟'}});
  assert.equal(confirmRes.statusCode,200,confirmRes.body);
  // Note: host onChange specifically matches provider.id==='mote.memory-owner-question'.
  const afterRes=await app.inject({url:'/api/assistant/ideas?'+new URLSearchParams({scope:JSON.stringify(all)}),headers});
  const after=ideasViewSchema.parse(afterRes.json());
  assert.equal(after.yours.length,0);
  assert.equal(after.ownerIdentityNotice,undefined);
});

test('assistant configuration domain validates and applies live updates via /api/configuration/assistant',async t=>{
  const node=await createNode(t);
  const cfg=await node.app.inject({method:'GET',url:'/api/configuration',headers});
  assert.equal(cfg.statusCode,200);
  const body=cfg.json();
  const domain=body.domains.find((d:{id:string})=>d.id==='assistant');
  assert.ok(domain);
  assert.equal(domain.effective.backfillDays,30);
  assert.equal(domain.effective.autoArchiveDays,30);
  assert.equal(domain.effective.codingReviewIdeas,'unresolved_only');
  assert.equal(domain.effective.codingMaxOpenPerRepo,2);
  assert.equal(domain.effective.dedupCrossSourceContent,true);

  const put=await node.app.inject({
    method:'PUT',url:'/api/configuration/assistant',headers,
    payload:{
      revision:body.revision,
      value:{backfillDays:14,autoArchiveDays:45,codingReviewIdeas:'off',codingMaxOpenPerRepo:1,dedupCrossSourceContent:false},
    },
  });
  assert.equal(put.statusCode,200,put.body);
  const updated=put.json().domains.find((d:{id:string})=>d.id==='assistant');
  assert.equal(updated.effective.backfillDays,14);
  assert.equal(updated.effective.autoArchiveDays,45);
  assert.equal(updated.effective.codingReviewIdeas,'off');
  assert.equal(updated.effective.codingMaxOpenPerRepo,1);
  assert.equal(updated.effective.dedupCrossSourceContent,false);
});
