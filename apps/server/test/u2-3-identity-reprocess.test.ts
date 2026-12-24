import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {parseCallRecordingFilename,type QueryInput,type QueryResult} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {sha256} from '../src/evidence-store.js';
import {materialId} from '../src/materials.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';

const token='generated-u2-3-token';
const headers={authorization:'Bearer '+token};

async function createNode(t:test.TestContext,onQuery:(input:QueryInput)=>Promise<QueryResult>){
  const dir=mkdtempSync(join(tmpdir(),'mote-u2-3-'));
  const config:ConfigurationPlatformOptions={
    path:join(dir,'mote.yaml'),
    privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{
      version:1,revision:0,
      storage:{dataDir:dir,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},
      models:{
        deployment:{model:'generated-model',apiKey:'generated-key',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''},
      },
      diagnostics:{level:'silent'},
    },
  };
  const node=await buildApp(config,{
    backgroundWorker:false,
    agent:{
      configured:true,
      configuredFor:()=>true,
      query:onQuery,
      close:async()=>{},
    },
  });
  await node.app.ready();
  await authorizeFixtureModels(node);
  t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
  return node;
}

async function until(check:()=>boolean|Promise<boolean>,timeoutMs=4000){
  const deadline=Date.now()+timeoutMs;
  while(!await check()){
    if(Date.now()>deadline)throw new Error('Timed out waiting for condition');
    await new Promise(r=>setTimeout(r,20));
  }
}

test('GET/POST /api/owner-identity/reprocess-candidates: 0 auto-rerun, read-only preview, explicit reprocess & supersession',async t=>{
  let speakerAnchorId='';
  const modelCalls:QueryInput[]=[];
  const node=await createNode(t,async input=>{
    modelCalls.push(input);
    const hasSpeaker=input.evidenceIds?.includes(speakerAnchorId);
    if(hasSpeaker){
      const quote='SPEAKER_00 决定周五发布新版本。';
      const raw=(await node.memories.readEvidence([speakerAnchorId]))[0]!;
      const offset=raw.ocrText.indexOf(quote);
      const members=(input.taskContext?.memoryWork as {members?:Array<{anchorKey?:string;key:string;id:string}>}|undefined)?.members??[];
      return {
        answer:JSON.stringify({
          memories:[{
            title:'林舟的发布计划',
            statement:'林舟决定周五发布新版本。',
            uncertainty:'已按最新本人身份确认归属。',
            kind:'episodic',
            evidenceIds:[speakerAnchorId],
            evidence:[{id:speakerAnchorId,quote,offset,length:quote.length,contentHash:sha256(raw.ocrText)}],
            admission:{layer:'memory',reason:'Confirmed owner identity identifies SPEAKER_00 as 林舟.',scope:'personal',attribution:'user'},
          }],
          ...(members.length?{coverage:members.map(m=>({key:m.anchorKey??m.key,state:m.id===speakerAnchorId?'checked':'no_candidates',candidateIndexes:m.id===speakerAnchorId?[0]:[]}))}:{}),
        }),
        citations:[{id:speakerAnchorId,capturedAt:raw.capturedAt,appName:raw.appName,excerpt:quote}],trace:[],runId:randomUUID(),
      };
    }
    const members=(input.taskContext?.memoryWork as {members?:Array<{anchorKey?:string;key:string}>}|undefined)?.members??[];
    return {
      answer:JSON.stringify({
        memories:[],
        ...(members.length?{coverage:members.map(m=>({key:m.anchorKey??m.key,state:'no_candidates',candidateIndexes:[]}))}:{}),
      }),
      citations:[],trace:[],runId:randomUUID(),
    };
  });

  // Unauthenticated GET/POST rejected.
  assert.equal((await node.app.inject({method:'GET',url:'/api/owner-identity/reprocess-candidates'})).statusCode,401);
  assert.equal((await node.app.inject({method:'POST',url:'/api/owner-identity/reprocess-candidates',payload:{}})).statusCode,401);

  await node.sources.register({id:'src-rec',name:'录音',kind:'custom',deviceId:'d1',platform:'import',retention:'archive'});
  await node.sources.register({id:'src-note',name:'笔记',kind:'custom',deviceId:'d1',platform:'import',retention:'archive'});

  const addItem=async(sourceId:string,extId:string,title:string,text:string)=>{
    await node.sources.upsert(sourceId,{externalId:extId,revision:'1',observedAt:'2026-12-01T10:00:00Z',title,kind:'message',layer:'original',text});
    while(await node.materialOrganizer.tick(50));
    const mat=(await node.materials.get(materialId(sourceId,extId)))!;
    const anchorId=(await node.materials.evidenceIds(mat.ref))[0]!;
    return {mat,anchorId};
  };

  const insertOldMemory=async (anchorId:string,text:string,opts:{title:string;statement:string;layer:'memory'|'observation';attribution:'user'|'observed';reason:string;createdAt?:string})=>{
    const id=randomUUID(),createdAt=opts.createdAt??'2026-12-01T10:05:00.000Z';
    const raw=(await node.memories.readEvidence([anchorId]))[0]!;
    const offset=Math.max(0,raw.ocrText.indexOf(text));
    const mem={
      id,version:1,domain:'personal',tier:'episode',kind:'episodic',status:'published',
      title:opts.title,statement:opts.statement,uncertainty:'',
      evidenceIds:[anchorId],
      evidence:[{id:anchorId,quote:text,offset,length:text.length,contentHash:sha256(raw.ocrText),capturedAt:raw.capturedAt,receivedAt:raw.receivedAt??createdAt}],
      admission:{layer:opts.layer,attribution:opts.attribution,reason:opts.reason,scope:'personal'},
      createdAt,model:'old-model',runId:'old-run',skillVersion:'1',fingerprint:sha256(id),
    };
    await node.store.db.run('INSERT INTO memories(id,created_at,json) VALUES($1,$2,$3)', [id,createdAt,JSON.stringify(mem)]);
    await node.store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'item',$2,'evidence','{}',now())", [id,anchorId]);
    await node.store.db.run('INSERT INTO memory_checkpoints(key,evidence_id,completed_at) VALUES($1,$2,$3) ON CONFLICT(key) DO NOTHING', ['old-ck:'+id,anchorId,createdAt]);
    return id;
  };

  // A: unresolved SPEAKER_00 in memory & transcript
  const itemA=await addItem('src-rec','a','例会录音','SPEAKER_00 决定周五发布新版本。');
  speakerAnchorId=itemA.anchorId;
  const oldMemA=await insertOldMemory(itemA.anchorId,'SPEAKER_00 决定周五发布新版本。',{
    title:'SPEAKER_00 的发言',statement:'SPEAKER_00 决定周五发布新版本。',
    layer:'memory',attribution:'observed',reason:'Speaker unresolved',
  });

  // B: downgraded observation due to unclear attribution
  const itemB=await addItem('src-note','b','零散记录','有人提到下周要去杭州出差。');
  await insertOldMemory(itemB.anchorId,'有人提到下周要去杭州出差。',{
    title:'出差提及',statement:'有人提到下周要去杭州出差。',
    layer:'observation',attribution:'observed',reason:'归属未明，暂降级为客观观察',
  });

  // C: call recording matching known contact/owner, old memory predates identity confirm
  const callTitle='张三(13800138000)_20261201100000.mp3';
  assert.equal(parseCallRecordingFilename(callTitle).isCallRecording,true,'fixture call title parses as call recording');
  const itemC=await addItem('src-rec','c',callTitle,'对方确认下周二上午签合同。');
  await insertOldMemory(itemC.anchorId,'对方确认下周二上午签合同。',{
    title:'合同确认',statement:'对方确认下周二上午签合同。',
    layer:'memory',attribution:'user',reason:'Early call note',createdAt:'2026-12-01T10:05:00.000Z',
  });

  // D: clean non-doubtful personal memory (must NOT be selected)
  const itemD=await addItem('src-note','d','个人日记','今天去公园跑了五公里，心情很好。');
  const oldMemD=await insertOldMemory(itemD.anchorId,'今天去公园跑了五公里，心情很好。',{
    title:'公园跑步',statement:'我今天去公园跑了五公里。',
    layer:'memory',attribution:'user',reason:'Authored personal diary',
  });

  // E: unprocessed item with SPEAKER_01 (no memory -> must NOT be selected)
  await addItem('src-rec','e','未处理录音','SPEAKER_01 说了几句测试内容。');

  // Before identity confirmation -> count is 0.
  const beforeConfirm=await node.app.inject({method:'GET',url:'/api/owner-identity/reprocess-candidates',headers});
  assert.equal(beforeConfirm.statusCode,200);
  assert.equal(beforeConfirm.json().count,0);

  // Confirm OwnerIdentity & add contact -> 0 automatic background memory jobs created!
  const jobsBeforeConfirm=(await node.memoryPipeline.list()).length;
  const confirmRes=await node.app.inject({
    method:'POST',url:'/api/owner-identity/confirm',headers,
    payload:{
      canonicalName:'林舟',
      knownPeople:[{id:'p-zs',name:'张三',aliases:[],phoneNumbers:['13800138000'],relation:'同事'}],
    },
  });
  assert.equal(confirmRes.statusCode,200,confirmRes.body);
  assert.equal((await node.memoryPipeline.list()).length,jobsBeforeConfirm,'confirming identity triggers 0 automatic historical reprocess jobs');
  assert.equal(modelCalls.length,0);

  // Replace connection-local total_changes() with PG DML statistics and
  // reject even attempted writes during the complete HTTP request.
  const previewRes=await node.store.db.transaction(async tx=>{
    await tx.run('SET TRANSACTION READ ONLY');
    const changes=async()=>(await tx.get('SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0)::bigint n FROM pg_stat_xact_user_tables'))!.n;
    const before=await changes();
    const response=await node.app.inject({method:'GET',url:'/api/owner-identity/reprocess-candidates',headers});
    assert.equal(await changes(),before);
    return response;
  });
  assert.equal(previewRes.statusCode,200,previewRes.body);
  const preview=previewRes.json();
  assert.equal(preview.count,3);
  assert.equal(preview.estimatedBatches,1);
  assert.equal(preview.identityConfirmed,true);
  assert.deepEqual(preview.bySource,[
    {sourceId:'src-rec',sourceName:'录音',count:2},
    {sourceId:'src-note',sourceName:'笔记',count:1},
  ]);

  // Explicit POST triggers targeted reprocess job.
  const triggerRes=await node.app.inject({method:'POST',url:'/api/owner-identity/reprocess-candidates',headers,payload:{}});
  assert.equal(triggerRes.statusCode,200,triggerRes.body);
  const triggered=triggerRes.json() as {queued:number;jobIds:string[];identityFingerprint:string};
  assert.equal(triggered.queued,3);
  assert.equal(triggered.jobIds.length,1);
  assert.equal(triggered.identityFingerprint,preview.identityFingerprint);

  // Wait for the job to complete.
  await until(async ()=>(await node.memoryPipeline.get(triggered.jobIds[0]!)).status==='completed');
  assert.ok(modelCalls.length>=1);

  // Item A's old SPEAKER_00 memory is superseded by the new memory without duplication!
  const refreshedOldA=await node.memories.get(oldMemA);
  assert.ok(refreshedOldA.supersededBy,'old doubtful memory is superseded');
  assert.ok(refreshedOldA.supersededAt);
  const activeForA=(await Promise.all((await node.memories.list()).map(async m=>await node.memories.get(m.id)))).filter(m=>m.evidenceIds.includes(itemA.anchorId));
  assert.equal(activeForA.length,1,'no duplicate active memories for item A');
  assert.equal(activeForA[0]!.id,refreshedOldA.supersededBy);
  assert.equal(activeForA[0]!.title,'林舟的发布计划');

  // Item D (clean) remains untouched.
  assert.equal((await node.memories.get(oldMemD)).supersededBy,undefined);

  // After completion, candidate count drops to 0 and repeated POST is a no-op.
  const afterRes=await node.app.inject({method:'GET',url:'/api/owner-identity/reprocess-candidates',headers});
  assert.equal(afterRes.statusCode,200);
  assert.equal(afterRes.json().count,0);
  const repeatRes=await node.app.inject({method:'POST',url:'/api/owner-identity/reprocess-candidates',headers,payload:{}});
  assert.equal(repeatRes.statusCode,200);
  assert.equal(repeatRes.json().queued,0);
  assert.deepEqual(repeatRes.json().jobIds,[]);
});
