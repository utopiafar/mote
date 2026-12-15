import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {TaskRecords} from '../src/task-records.js';
import {materialId} from '../src/materials.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';

const headers={authorization:'Bearer generated-bulk-retry-owner'};
const BACKFILL_MAX_AGE_MS=14*86_400_000;

async function until(check:()=>boolean,timeoutMs=10_000){
  const end=Date.now()+timeoutMs;
  while(Date.now()<end){
    if(check())return;
    await new Promise(resolve=>setTimeout(resolve,15));
  }
  throw Error('Timed out waiting for condition');
}

async function createNode(t:TestContext,queryImpl:(input:QueryInput)=>Promise<QueryResult>){
  const dataDir=mkdtempSync(join(tmpdir(),'mote-bulk-retry-'));
  const config:ConfigurationPlatformOptions={
    path:join(dataDir,'mote.yaml'),
    privateCredential:{token:'generated-bulk-retry-owner',tokenPath:'fixture'},
    initialDocument:{
      version:1,
      revision:0,
      storage:{dataDir,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},
      models:{
        deployment:{
          model:'generated-efficient',
          baseUrl:'https://generated.invalid',
          apiKey:'generated-key',
          allowUnauthenticatedLocal:false,
          protocol:'deepseek',
          reasoningEffort:'high',
        },
        embedding:{model:'',baseUrl:'',apiKey:''},
      },
      diagnostics:{level:'silent'},
    },
  };
  const node=await buildApp(config,{
    backgroundWorker:false,
    agent:{configured:true,query:queryImpl,close:async()=>{}},
  });
  await node.app.ready();
  t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
  return node;
}

test('AssistantChangeFeed.selectReady pushes upload, missing-material, excluded-source and historical-backfill filters into SQL',async t=>{
  const node=await createNode(t,async()=>{throw Error('Unexpected model call');});
  const db=node.store.db;
  const idx=db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='assistant_change_work_unstarted'").get();
  assert.ok(idx,'partial index assistant_change_work_unstarted should be installed');

  // Enable background authorization so readyInput accepts eligible work rows.
  const firstView=node.modelAuthorizationHost.control.command({action:'on',operationId:randomUUID(),revision:node.modelAuthorizationHost.control.view().revision});
  node.modelAuthorizationHost.control.command({action:'exclude',excludedSourceIds:['excluded-src'],operationId:randomUUID(),revision:firstView.revision});

  const uploadSource=node.sources.register({id:'upload-src',name:'Generated Upload',kind:'upload',deviceId:'fixture',platform:'import'});
  const liveSource=node.sources.register({id:'live-src',name:'Generated Live',kind:'custom',deviceId:'fixture',platform:'import'});
  const excludedSource=node.sources.register({id:'excluded-src',name:'Generated Excluded',kind:'custom',deviceId:'fixture',platform:'import'});

  const nowMs=Date.now();
  const nowIso=new Date(nowMs).toISOString();
  const tasks=new TaskRecords(node.store);
  const insertWork=(opts:{
    sourceId:string;
    externalId:string;
    contentAt:string;
    ingestedAt:string;
    withMaterial:boolean;
  })=>{
    const captureId=randomUUID();
    const matId=opts.withMaterial?materialId(opts.sourceId,opts.externalId):null;
    db.prepare(`INSERT INTO captures(id,device_id,captured_at,received_at,json,fingerprint,index_status,context_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(
      captureId,'fixture',opts.ingestedAt,opts.ingestedAt,
      JSON.stringify({id:captureId,deviceId:'fixture',deviceName:'Fixture',platform:'import',source:'file',capturedAt:opts.ingestedAt,durationMs:0,ocrText:'Generated evidence',provenance:{sourceId:opts.sourceId,externalId:opts.externalId,revision:'1',layer:'original'}}),
      'fp-'+captureId,'ready',opts.contentAt,
    );
    if(matId){
      db.prepare(`INSERT OR IGNORE INTO material_heads(id,source_id,external_id,kind,revision,sequence,retired,device_id,first_at,last_at,created_at,updated_at,min_visible_sequence)
        VALUES(?,?,?,'mote.note','rev-1',1,0,'fixture',?,?,?,?,1)`).run(
        matId,opts.sourceId,opts.externalId,opts.contentAt,opts.contentAt,opts.ingestedAt,opts.ingestedAt,
      );
    }
    const task=tasks.create({
      operationId:'assistant-change:'+captureId,
      kind:'assistant.change',
      requestId:'req:'+captureId,
      input:{root:'capture:'+captureId,sourceId:opts.sourceId,captureId,readiness:'ready',evidenceIds:[captureId]},
      evidenceDependencies:{version:1,complete:true,ids:[captureId]},
    },()=>{});
    db.prepare(`INSERT INTO assistant_change_work(key,root,source_id,capture_id,material_id,previous_revision,task_id,first_at,last_at,started_batch,needs_review)
      VALUES(?,?,?,?,?,NULL,?,?,?,NULL,0)`).run(
      'key:'+captureId,'capture:'+captureId,opts.sourceId,captureId,matId,task.id,nowMs-120_000,nowMs-120_000,
    );
    return {captureId,taskId:task.id};
  };

  // Seed 1,000 upload rows + 1,000 old historical backfill rows (30d old) + 10 missing-material rows + 10 excluded-source rows.
  const oldContentAt=new Date(nowMs-30*86_400_000).toISOString();
  db.exec('BEGIN IMMEDIATE');
  try{
    for(let i=0;i<1000;i++){
      insertWork({sourceId:uploadSource.id,externalId:`u-${i}`,contentAt:nowIso,ingestedAt:nowIso,withMaterial:true});
      insertWork({sourceId:liveSource.id,externalId:`old-${i}`,contentAt:oldContentAt,ingestedAt:nowIso,withMaterial:true});
    }
    for(let i=0;i<10;i++){
      insertWork({sourceId:liveSource.id,externalId:`nomat-${i}`,contentAt:nowIso,ingestedAt:nowIso,withMaterial:false});
      insertWork({sourceId:excludedSource.id,externalId:`excl-${i}`,contentAt:nowIso,ingestedAt:nowIso,withMaterial:true});
    }
    // Boundary rows around exact 14-day threshold:
    // 1) 14d + 10s old (within SQL +0.001d tolerance, must be caught by JS acceptRow)
    insertWork({sourceId:liveSource.id,externalId:'boundary-too-old',contentAt:new Date(nowMs-BACKFILL_MAX_AGE_MS-10_000).toISOString(),ingestedAt:nowIso,withMaterial:true});
    // 2) 14d - 10s old (eligible)
    insertWork({sourceId:liveSource.id,externalId:'boundary-fresh',contentAt:new Date(nowMs-BACKFILL_MAX_AGE_MS+10_000).toISOString(),ingestedAt:nowIso,withMaterial:true});
    db.exec('COMMIT');
  }catch(error){
    db.exec('ROLLBACK');
    throw error;
  }

  // Also add one truly fresh note through the real pipeline so readyInput's snapshot matches completely.
  const freshId=randomUUID();
  const noteRes=await node.app.inject({
    method:'POST',
    url:'/api/notes',
    headers,
    payload:{id:freshId,deviceId:'fixture',deviceName:'Fixture',platform:'import',capturedAt:nowIso,text:'Fresh real-time note for idle poll verification'},
  });
  assert.equal(noteRes.statusCode,201,noteRes.body);
  await node.materialOrganizer.tick(100);
  node.assistantChanges.tick(100);
  // Make the fresh work row settled immediately.
  db.prepare('UPDATE assistant_change_work SET first_at=?,last_at=? WHERE capture_id=?').run(nowMs-120_000,nowMs-120_000,freshId);

  const isHistoricalBackfill=(contentAt:string,ingestedAt:string)=>{
    if(!contentAt||!ingestedAt)return false;
    const c=Date.parse(contentAt),i=Date.parse(ingestedAt);
    return Number.isFinite(c)&&Number.isFinite(i)&&i-c>BACKFILL_MAX_AGE_MS;
  };
  const seenInAcceptRow:string[]=[];
  const started=performance.now();
  const ready=await node.assistantChanges.selectReady(
    5,
    input=>Boolean(input.material),
    ()=>{},
    row=>{
      seenInAcceptRow.push(row.taskId);
      if(row.sourceKind==='upload'||isHistoricalBackfill(row.contentAt,row.ingestedAt))return false;
      return true;
    },
    {
      requireMaterial:true,
      excludeSourceKinds:['upload'],
      excludeSourceIds:['excluded-src'],
      maxBackfillAgeMs:BACKFILL_MAX_AGE_MS,
    },
  );
  const elapsedMs=performance.now()-started;

  // Out of 2,023 unstarted rows, SQL pushdown should eliminate all 2,020 ineligible rows,
  // leaving only the 2 boundary rows + 1 fresh note to touch JS acceptRow.
  assert.ok(seenInAcceptRow.length<=3,`Expected <= 3 rows to reach JS acceptRow, got ${seenInAcceptRow.length}`);
  assert.equal(ready.length,1);
  assert.equal(ready[0].input.captureId,freshId);
  assert.ok(elapsedMs<250,`Expected fast SQL-filtered poll, took ${elapsedMs.toFixed(1)}ms`);

  // Mark the fresh + boundary-fresh rows started and verify empty idle poll runs cleanly and fast.
  db.prepare("UPDATE assistant_change_work SET started_batch='done' WHERE capture_id=? OR key IN (SELECT key FROM assistant_change_work w JOIN material_heads h ON h.id=w.material_id WHERE h.external_id='boundary-fresh')").run(freshId);
  seenInAcceptRow.length=0;
  const idleStart=performance.now();
  const idleReady=await node.assistantChanges.selectReady(
    5,
    input=>Boolean(input.material),
    ()=>{},
    row=>{
      seenInAcceptRow.push(row.taskId);
      return !(row.sourceKind==='upload'||isHistoricalBackfill(row.contentAt,row.ingestedAt));
    },
    {
      requireMaterial:true,
      excludeSourceKinds:['upload'],
      excludeSourceIds:['excluded-src'],
      maxBackfillAgeMs:BACKFILL_MAX_AGE_MS,
    },
  );
  const idleMs=performance.now()-idleStart;
  assert.equal(idleReady.length,0);
  assert.ok(seenInAcceptRow.length<=1,`Expected at most the +10s boundary row in idle poll, saw ${seenInAcceptRow.length}`);
  assert.ok(idleMs<150,`Expected fast idle poll, took ${idleMs.toFixed(1)}ms`);
});

test('POST /api/memory-jobs/retry-failed retries eligible failed jobs on same model, honors errorCodes/limit, and reports skippedReasons',async t=>{
  let allowSuccess=false;
  const node=await createNode(t,async input=>{
    const id=input.evidenceIds?.[0];
    assert.ok(id,'expected evidence id in memory extraction query');
    if(!allowSuccess){
      return {answer:'not valid json at all',citations:[],trace:[],runId:randomUUID()};
    }
    const record=node.store.evidence([id])[0];
    const quote=record?.ocrText??'Generated memory statement';
    return fixtureMemoryResult(node.memories,{
      answer:JSON.stringify({
        memories:[{
          title:'Generated verified memory',
          statement:`Verified preference: ${quote} [${id}]`,
          uncertainty:'',
          admission:{layer:'memory',reason:'Explicit user preference',scope:'Generated project',attribution:'user'},
          evidenceIds:[id],
          evidence:[{id,quote}],
        }],
      }),
      citations:[{id,capturedAt:record!.capturedAt,appName:'Generated',excerpt:quote}],
      trace:[],
      runId:randomUUID(),
    },input.evidenceRanges,input);
  });

  // Strict schema rejects unknown fields such as modelProfileId (no automatic model escalation).
  const badField=await node.app.inject({
    method:'POST',
    url:'/api/memory-jobs/retry-failed',
    headers,
    payload:{modelProfileId:'other-profile'},
  });
  assert.equal(badField.statusCode,400);

  const badLimit=await node.app.inject({
    method:'POST',
    url:'/api/memory-jobs/retry-failed',
    headers,
    payload:{limit:0},
  });
  assert.equal(badLimit.statusCode,400);

  // Empty queue returns 202 with zero counts.
  const emptyRes=await node.app.inject({method:'POST',url:'/api/memory-jobs/retry-failed',headers,payload:{}});
  assert.equal(emptyRes.statusCode,202,emptyRes.body);
  assert.deepEqual(emptyRes.json(),{retried:0,skipped:0,jobIds:[],skippedReasons:{}});

  // Seed 5 notes and create 5 memory jobs that fail under controlled conditions.
  const createNote=async(label:string)=>{
    const id=randomUUID();
    const res=await node.app.inject({
      method:'POST',
      url:'/api/notes',
      headers,
      payload:{id,deviceId:'fixture',deviceName:'Fixture',platform:'import',capturedAt:'2026-12-14T10:00:00.000Z',text:`Generated note content for ${label}`},
    });
    assert.equal(res.statusCode,201,res.body);
    return id;
  };
  const createFailedJob=async(label:string)=>{
    const evidenceId=await createNote(label);
    const res=await node.app.inject({
      method:'POST',
      url:'/api/memory-jobs',
      headers,
      payload:{evidenceIds:[evidenceId],recipes:[{id:'mote.personal-memory-direct',version:'1'}]},
    });
    assert.equal(res.statusCode,202,res.body);
    const job=res.json() as {id:string};
    await until(()=>node.memoryPipeline.get(job.id).status==='failed');
    return {jobId:job.id,evidenceId};
  };

  const jobA=await createFailedJob('job-A');
  const jobB=await createFailedJob('job-B');
  const jobC=await createFailedJob('job-C-context-required');
  const jobD=await createFailedJob('job-D-cancelled');
  const jobE=await createFailedJob('job-E-cooldown');

  // Customize batch error states deterministically in SQLite so we test every branch cleanly:
  // - jobA: invalid_model_output (default from non-JSON answer above)
  // - jobB: processing_limit
  // - jobC: memory_context_required (must be skipped)
  // - jobD: cancelled (must be ignored)
  // - jobE: cooling down with availableAt in the future (must be skipped)
  const db=node.store.db;
  const setBatchError=(jobId:string,errorCode:string,availableAt?:number)=>{
    const row=db.prepare('SELECT id,json FROM memory_batches WHERE job_id=?').get(jobId) as {id:string;json:string};
    const batch=JSON.parse(row.json) as Record<string,unknown>;
    batch.status='failed';
    batch.errorCode=errorCode;
    if(availableAt!==undefined)batch.availableAt=availableAt;
    db.prepare('UPDATE memory_batches SET json=? WHERE id=?').run(JSON.stringify(batch),row.id);
    const jobRow=db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(jobId) as {json:string};
    const job=JSON.parse(jobRow.json) as Record<string,unknown>;
    job.status='failed';
    job.errorCode=errorCode;
    if(availableAt!==undefined)job.availableAt=availableAt;
    db.prepare('UPDATE memory_jobs SET json=? WHERE id=?').run(JSON.stringify(job),jobId);
  };
  setBatchError(jobA.jobId,'invalid_model_output');
  setBatchError(jobB.jobId,'processing_limit');
  setBatchError(jobC.jobId,'memory_context_required');
  const cancelRes=await node.app.inject({method:'POST',url:`/api/memory-jobs/${jobD.jobId}/cancel`,headers});
  assert.equal(cancelRes.statusCode,200,cancelRes.body);
  setBatchError(jobE.jobId,'provider_rate_limited',Date.now()+120_000);

  const jobABefore=node.memoryPipeline.get(jobA.jobId);
  allowSuccess=true;

  // 1) Filtered retry: only invalid_model_output
  const filteredRes=await node.app.inject({
    method:'POST',
    url:'/api/memory-jobs/retry-failed',
    headers,
    payload:{errorCodes:['invalid_model_output'],limit:10},
  });
  assert.equal(filteredRes.statusCode,202,filteredRes.body);
  const filtered=filteredRes.json() as {retried:number;skipped:number;jobIds:string[];skippedReasons:Record<string,number>};
  assert.equal(filtered.retried,1);
  assert.equal(filtered.skipped,0);
  assert.deepEqual(filtered.jobIds,[jobA.jobId]);

  await until(()=>node.memoryPipeline.get(jobA.jobId).status==='completed');
  const jobAAfter=node.memoryPipeline.get(jobA.jobId);
  assert.equal(jobAAfter.modelProfileId,jobABefore.modelProfileId);
  assert.equal(jobAAfter.configuration?.fingerprint,jobABefore.configuration?.fingerprint);
  assert.equal(jobAAfter.memoryCount,1);
  // Job B must still be failed because it did not match the errorCodes filter.
  assert.equal(node.memoryPipeline.get(jobB.jobId).status,'failed');

  // 2) Unfiltered bulk retry: retries Job B, skips Job C (memory_context_required) & Job E (cooldown), ignores Job D (cancelled)
  const bulkRes=await node.app.inject({
    method:'POST',
    url:'/api/memory-jobs/retry-failed',
    headers,
    payload:{},
  });
  assert.equal(bulkRes.statusCode,202,bulkRes.body);
  const bulk=bulkRes.json() as {retried:number;skipped:number;jobIds:string[];skippedReasons:Record<string,number>};
  assert.equal(bulk.retried,1);
  assert.deepEqual(bulk.jobIds,[jobB.jobId]);
  assert.equal(bulk.skipped,2);
  assert.equal(bulk.skippedReasons.memory_context_required,1);
  assert.equal(bulk.skippedReasons.provider_rate_limited,1);

  await until(()=>node.memoryPipeline.get(jobB.jobId).status==='completed');
  assert.equal(node.memoryPipeline.get(jobC.jobId).status,'failed');
  assert.equal(node.memoryPipeline.get(jobD.jobId).status,'cancelled');
  assert.equal(node.memoryPipeline.get(jobE.jobId).status,'failed');

  // 3) Limit enforcement: create 2 more failed jobs and retry with limit=1
  allowSuccess=false;
  const lim1=await createFailedJob('lim-1');
  const lim2=await createFailedJob('lim-2');
  allowSuccess=true;

  const limitedRes=await node.app.inject({
    method:'POST',
    url:'/api/memory-jobs/retry-failed',
    headers,
    payload:{errorCodes:['invalid_model_output'],limit:1},
  });
  assert.equal(limitedRes.statusCode,202,limitedRes.body);
  const limited=limitedRes.json() as {retried:number;jobIds:string[]};
  assert.equal(limited.retried,1);
  assert.equal(limited.jobIds.length,1);
  const retriedOne=limited.jobIds[0];
  const remainingOne=retriedOne===lim1.jobId?lim2.jobId:lim1.jobId;
  await until(()=>node.memoryPipeline.get(retriedOne).status==='completed');
  assert.equal(node.memoryPipeline.get(remainingOne).status,'failed');

  // 4) Queued multi-batch job with a failed batch is also picked up by retry-failed
  const queuedJson=JSON.parse(String(node.store.db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(remainingOne)!.json));
  queuedJson.status='queued';
  node.store.db.prepare('UPDATE memory_jobs SET json=? WHERE id=?').run(JSON.stringify(queuedJson),remainingOne);
  const queuedRetryRes=await node.app.inject({
    method:'POST',
    url:'/api/memory-jobs/retry-failed',
    headers,
    payload:{errorCodes:['invalid_model_output'],limit:10},
  });
  assert.equal(queuedRetryRes.statusCode,202,queuedRetryRes.body);
  const queuedRetry=queuedRetryRes.json() as {retried:number;jobIds:string[]};
  assert.equal(queuedRetry.retried,1);
  assert.deepEqual(queuedRetry.jobIds,[remainingOne]);
  await until(()=>node.memoryPipeline.get(remainingOne).status==='completed');
});

test('recoverableMemoryJobs excludes MaterialMemoryWork-owned material:* and memory-package:* jobs',async t=>{
  const {recoverableMemoryJobs}=await import('../src/lifecycle-extensions.js');
  const node=await createNode(t,async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:randomUUID()}));
  const now=new Date().toISOString();
  const insert=(id:string,row:Record<string,unknown>)=>{
    node.store.db.prepare('INSERT INTO memory_jobs(id,created_at,json) VALUES(?,?,?)').run(id,now,JSON.stringify({id,activationRequired:false,...row}));
  };
  insert('manual-1',{status:'queued',originKey:null});
  insert('material-1',{status:'queued',originKey:'material:mat-1@1'});
  insert('package-1',{status:'queued',originKey:'memory-package:pkg-1'});
  insert('lifecycle-1',{status:'queued',importJobId:'lifecycle:win-1'});
  insert('config-wait',{status:'waiting_for_model',errorCode:'configuration_changed',originKey:null});
  assert.deepEqual(recoverableMemoryJobs(node.store,{} as never),['manual-1']);
});

test('POST /api/memory-jobs/retry-failed supports explicit configuration_changed model-wait bulk retry without affecting default failed-only mode',async t=>{
  const node=await createNode(t,async input=>{
    const members=(input.taskContext?.memoryWork as {members?:Array<{key:string}>}|undefined)?.members??[];
    return {answer:JSON.stringify({memories:[],coverage:members.map(m=>({key:m.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],runId:randomUUID()};
  });
  const noteId=randomUUID();
  const noteRes=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id:noteId,deviceId:'d',deviceName:'D',platform:'import',capturedAt:new Date().toISOString(),text:'Config changed bulk retry fixture note'}});
  assert.equal(noteRes.statusCode,201,noteRes.body);
  const startRes=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:[noteId]}});
  assert.equal(startRes.statusCode,202,startRes.body);
  const jobId=(startRes.json() as {id:string}).id;
  await until(()=>node.memoryPipeline.get(jobId).status==='completed');

  // Simulate a waiting_for_model (configuration_changed) job with 1 pending blocked batch.
  const jobRow=JSON.parse(String(node.store.db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(jobId)!.json));
  const batchRow=node.store.db.prepare('SELECT id,json FROM memory_batches WHERE job_id=?').get(jobId) as {id:string;json:string};
  const batchJson=JSON.parse(batchRow.json);
  batchJson.status='pending';batchJson.errorCode='configuration_changed';
  jobRow.status='waiting_for_model';jobRow.errorCode='configuration_changed';jobRow.completedBatches=0;jobRow.pendingBatches=1;
  jobRow.configuration={owner:'models',fingerprint:'old-fp',revision:0,profileId:'env:deployment',provider:'deepseek',model:'fixture-model'};
  node.store.db.prepare('DELETE FROM memory_checkpoints').run();
  node.store.db.prepare('UPDATE memory_batches SET json=? WHERE id=?').run(JSON.stringify(batchJson),batchRow.id);
  node.store.db.prepare('UPDATE memory_jobs SET json=? WHERE id=?').run(JSON.stringify(jobRow),jobId);
  node.store.db.prepare("UPDATE jobs SET state='blocked',error='configuration_changed' WHERE id=?").run(batchRow.id);

  // Default retry-failed (no errorCodes) leaves waiting_for_model untouched.
  const defaultRes=await node.app.inject({method:'POST',url:'/api/memory-jobs/retry-failed',headers,payload:{}});
  assert.equal(defaultRes.statusCode,202,defaultRes.body);
  assert.equal((defaultRes.json() as {retried:number}).retried,0);
  assert.equal(node.memoryPipeline.get(jobId).status,'waiting_for_model');

  // Explicit errorCodes:['configuration_changed'] rebases and completes the job.
  const configRes=await node.app.inject({method:'POST',url:'/api/memory-jobs/retry-failed',headers,payload:{errorCodes:['configuration_changed'],limit:10}});
  assert.equal(configRes.statusCode,202,configRes.body);
  const body=configRes.json() as {retried:number;jobIds:string[]};
  assert.equal(body.retried,1);
  assert.deepEqual(body.jobIds,[jobId]);
  await until(()=>node.memoryPipeline.get(jobId).status==='completed');
});
