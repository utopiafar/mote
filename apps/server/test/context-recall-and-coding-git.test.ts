import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,unlinkSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {buildApp} from '../src/app.js';
import {clearCodingGitStatusCache,extractMentionedRepoPaths,inspectCodingRepoGitStatus} from '../src/coding-git-status.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {extractRecallTerms} from '../src/context-recall.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';

const token='generated-recall-token';

async function createNode(t:import('node:test').TestContext){
  const dir=mkdtempSync(join(tmpdir(),'mote-recall-'));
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

test('extractRecallTerms expands known-person aliases from call recording filenames and skips stopwords',async t=>{
  const node=await createNode(t);
  const {ownerIdentity}=node.featureServices;
  await ownerIdentity.update({
    canonicalName:'林舟',
    knownPeople:[{id:'kp-1',name:'陈明',aliases:['陈铭'],phoneNumbers:['13800001111']}],
    confirmed:true,
  });

  const terms=extractRecallTerms({
    titles:['陈明(13800001111)_20261210093000.mp3'],
    excerpts:['今天讨论了「星云引擎」发布节奏和复盘'],
    ownerIdentity,
  });

  assert.ok(terms.includes('陈明'));
  assert.ok(terms.includes('陈铭'),'should expand known-person aliases for ASR homophone recall');
  assert.ok(terms.includes('星云引擎'));
  assert.ok(!terms.includes('复盘'),'should skip CJK stopwords');
});

test('ContextRecallService Stage-1 recalls BOTH memory and observation layer memories plus matching open cards',async t=>{
  const node=await createNode(t);
  const {store,memories,featureServices}=node;
  const {ownerIdentity,contextRecall,assistantCards}=featureServices;
  await ownerIdentity.update({
    canonicalName:'林舟',
    knownPeople:[{id:'kp-1',name:'陈明',aliases:['陈铭'],phoneNumbers:['13800001111']}],
    confirmed:true,
  });

  const capObsId=randomUUID();
  const capMemId=randomUUID();
  const obsText='陈铭已经确认星云引擎在周三完成部署上线。';
  const memText='陈明负责星云引擎发布窗口协调。';
  await store.ingest({id:capObsId,deviceId:'dev-1',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-12T01:00:00Z',durationMs:0,ocrText:obsText});
  await store.ingest({id:capMemId,deviceId:'dev-1',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-11T01:00:00Z',durationMs:0,ocrText:memText});

  // Publish one 'observation' layer memory (with alias 陈铭) and one 'memory' layer memory.
  const obsDraft=(await memories.extract(await fixtureMemoryResult(memories,{
    answer:JSON.stringify({memories:[{
      title:'陈铭确认星云引擎上线',
      statement:`${obsText} [${capObsId}]`,
      uncertainty:'Generated observation fixture',
      evidenceIds:[capObsId],
      admission:{layer:'observation',reason:'Generated observation fixture',scope:'Single recording observation',attribution:'observed'},
    }]}),
    citations:[{id:capObsId,capturedAt:'2026-12-12T01:00:00Z',appName:'Generated',excerpt:obsText}],
    trace:[],runId:randomUUID(),
  }),'generated')).items[0]!;
  const obsPublished=await memories.publish(obsDraft.id,obsDraft.version);
  assert.equal(obsPublished.admission.layer,'observation');

  const memDraft=(await memories.extract(await fixtureMemoryResult(memories,{
    answer:JSON.stringify({memories:[{
      title:'陈明负责星云引擎发布',
      statement:`${memText} [${capMemId}]`,
      uncertainty:'Generated memory fixture',
      evidenceIds:[capMemId],
    }]}),
    citations:[{id:capMemId,capturedAt:'2026-12-11T01:00:00Z',appName:'Generated',excerpt:memText}],
    trace:[],runId:randomUUID(),
  }),'generated')).items[0]!;
  const memPublished=await memories.publish(memDraft.id,memDraft.version);

  const openCard=await assistantCards.publish({
    id:randomUUID(),kind:'suggestion',matterId:null,version:'v1',state:'open',
    title:'我来整理星云引擎发布清单',body:'协助确认陈明负责的发布事项。',
    evidence:[{id:capMemId,offset:0,quote:memText}],
    evidenceDependencies:{version:1,complete:true,ids:[capMemId]},
  },undefined,{kind:'all'},()=>{});

  const recalled=await contextRecall.recall({
    titles:['陈明(13800001111)_20261210093000.mp3'],
    excerpts:['询问星云引擎什么时候能上线'],
    asOf:'2026-12-16T00:00:00Z',
  },()=>true);

  const recalledIds=new Set(recalled.memories.map(m=>m.id));
  assert.ok(recalledIds.has(obsPublished.id),'must recall observation-layer memories matched via alias');
  const observation=recalled.memories.find(m=>m.id===obsPublished.id)!;
  assert.deepEqual(observation.admission,obsPublished.admission);
  assert.equal(observation.uncertainty,obsPublished.uncertainty);
  assert.ok(recalledIds.has(memPublished.id),'must recall memory-layer memories');
  assert.ok(recalled.matchedCardIds.includes(openCard.id),'must recall matching open cards for lifecycle updates');
  assert.equal(recalled.stage2MaxToolCalls,3);

  // Respects allowsAutomatic: disallowing everything returns empty recall.
  const denied=await contextRecall.recall({
    titles:['陈明(13800001111)_20261210093000.mp3'],
    excerpts:['询问星云引擎什么时候能上线'],
    asOf:'2026-12-16T00:00:00Z',
  },()=>false);
  assert.equal(denied.memories.length,0);
  assert.equal(denied.matchedCardIds.length,0);
});

test('inspectCodingRepoGitStatus detects commits since session, modified files, and deleted files in a temp git repo',async t=>{
  clearCodingGitStatusCache();
  const repoDir=mkdtempSync(join(tmpdir(),'mote-git-check-'));
  t.after(()=>{clearCodingGitStatusCache();rmSync(repoDir,{recursive:true,force:true});});

  const runGit=(args:string[],env?:Record<string,string>)=>execFileSync('git',args,{
    cwd:repoDir,
    env:{...process.env,GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.com',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.com',...env},
    encoding:'utf8',
  });

  runGit(['init']);
  mkdirSync(join(repoDir,'apps','server','src'),{recursive:true});
  writeFileSync(join(repoDir,'apps','server','src','keep.ts'),'export const a = 1;\n');
  writeFileSync(join(repoDir,'apps','server','src','removed.ts'),'export const b = 2;\n');
  runGit(['add','.']);
  runGit(['commit','-m','initial baseline'],{
    GIT_AUTHOR_DATE:'2026-12-01T10:00:00Z',
    GIT_COMMITTER_DATE:'2026-12-01T10:00:00Z',
  });

  // Later commit modifies keep.ts and removes removed.ts.
  writeFileSync(join(repoDir,'apps','server','src','keep.ts'),'export const a = 2;\n');
  unlinkSync(join(repoDir,'apps','server','src','removed.ts'));
  runGit(['add','-A']);
  runGit(['commit','-m','fix(server): resolve review issue #999'],{
    GIT_AUTHOR_DATE:'2026-12-10T10:00:00Z',
    GIT_COMMITTER_DATE:'2026-12-10T10:00:00Z',
  });

  const paths=extractMentionedRepoPaths('Check apps/server/src/keep.ts and apps/server/src/removed.ts for follow-up.');
  assert.deepEqual(paths,['apps/server/src/keep.ts','apps/server/src/removed.ts']);

  const status=await inspectCodingRepoGitStatus({
    cwd:repoDir,
    sinceIso:'2026-12-05T00:00:00Z',
    mentionedPaths:paths,
  });
  assert.equal(status.available,true);
  assert.equal(status.commitsSinceSessionCount,1);
  assert.ok(status.recentCommitsSinceSession[0]?.includes('resolve review issue #999'));
  assert.deepEqual(status.modifiedMentionedFiles,['apps/server/src/keep.ts']);
  assert.deepEqual(status.deletedMentionedFiles,['apps/server/src/removed.ts']);

  // Non-repo directory gracefully returns available:false.
  const nonRepo=mkdtempSync(join(tmpdir(),'mote-non-repo-'));
  t.after(()=>rmSync(nonRepo,{recursive:true,force:true}));
  const missing=await inspectCodingRepoGitStatus({cwd:nonRepo,sinceIso:'2026-12-05T00:00:00Z'});
  assert.equal(missing.available,false);
});
