import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {canonicalTaskState,isSupersededStatus,type QueryInput,type QueryResult} from '@mote/shared';
import {ActivityProjection} from '../src/activity.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore} from '../src/evidence-store.js';
import {importMemoryProgress} from '../src/import-memory-progress.js';
import {JobQueue} from '../src/job-queue.js';
import {MaterialMemoryWork} from '../src/material-memory-work.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MemoryStore} from '../src/memory.js';
import {DEFAULT_MEMORY_INPUT_SCOPE} from '../src/memory-input-authorization.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {Operations} from '../src/operations.js';
import {SourceStore} from '../src/sources.js';

const token='generated-u2-1-token';
const headers={authorization:'Bearer '+token};

async function createNode(t:test.TestContext,onQuery?:(input:QueryInput)=>Promise<QueryResult>){
  const dir=mkdtempSync(join(tmpdir(),'mote-u2-1-'));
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
    memoryPhases:onQuery?{query:onQuery}:undefined,
  } as Parameters<typeof buildApp>[1]);
  t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
  return node;
}

test('shared taskState helpers map superseded and orthogonal states without false failures',()=>{
  assert.equal(canonicalTaskState({status:'superseded'}),'superseded');
  assert.equal(canonicalTaskState({status:'invalidated'}),'superseded');
  assert.equal(canonicalTaskState({status:'stale'}),'superseded');
  assert.equal(canonicalTaskState({status:'waiting_for_input'}),'waiting');
  assert.equal(canonicalTaskState({status:'paused'}),'waiting');
  assert.equal(canonicalTaskState({status:'pausing'}),'running');
  assert.equal(canonicalTaskState({status:'completed'}),'succeeded');
  assert.equal(canonicalTaskState({status:'failed'}),'failed');
  assert.equal(isSupersededStatus('superseded'),true);
  assert.equal(isSupersededStatus('invalidated'),false);
  assert.equal(isSupersededStatus('failed'),false);
});

test('source revision and item annotation persist superseded directly, reject retry with 409, and keep retry-failed clean',async t=>{
  const node=await createNode(t,async()=>{throw Error('Unexpected model call');});
  await node.sources.register({id:'u21-src',name:'U2-1 source',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  const cap=await node.sources.upsert('u21-src',{
    externalId:'note-1',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    title:'Note 1',kind:'message',layer:'original',text:'Generated synthetic body v1',
  });
  while(await node.materialOrganizer.tick(50));
  const mat=(await node.materials.get(materialId('u21-src','note-1')))!;
  const anchorId=(await node.materials.evidenceIds(mat.ref))[0];
  const job=await node.memoryPipeline.create({evidenceIds:[anchorId]});

  // Formal source context correction supersedes the queued job directly in SQLite.
  await node.materials.correctContext(mat.id,mat.revision,'owner');
  const rawJob=JSON.parse(String((await node.store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]))!.json));
  assert.equal(rawJob.status,'superseded');
  assert.equal('outcome' in rawJob,false);
  const rawBatches=(await node.store.db.all('SELECT json::text AS json FROM memory_batches WHERE job_id=$1', [job.id]) as {json:string}[]).map(r=>JSON.parse(r.json));
  assert.ok(rawBatches.every(b=>b.status==='superseded'));

  const detail=await node.memoryPipeline.get(job.id);
  assert.equal(detail.status,'superseded');
  assert.equal(detail.supersededBatches,rawBatches.length);
  assert.equal(detail.failedBatches,0);
  assert.equal(detail.failureReceipt,undefined);
  assert.equal(detail.execution?.status,'superseded');
  assert.equal(detail.execution?.failure,undefined);

  // HTTP retry on a superseded job returns 409; retry-failed skips it.
  const retryOne=await node.app.inject({method:'POST',url:`/api/memory-jobs/${job.id}/retry`,headers,payload:{}});
  assert.equal(retryOne.statusCode,409);
  const retryFailed=await node.app.inject({method:'POST',url:'/api/memory-jobs/retry-failed',headers,payload:{}});
  assert.equal(retryFailed.statusCode,202);
  const retryFailedBody=retryFailed.json() as {retried?:number;started?:string[];jobIds?:string[]};
  assert.equal((retryFailedBody.retried??retryFailedBody.started?.length??retryFailedBody.jobIds?.length??0),0);

  // Item-level annotation supersedes a second job created against the updated revision.
  const mat2=(await node.materials.get(materialId('u21-src','note-1')))!;
  const anchor2=(await node.materials.evidenceIds(mat2.ref))[0];
  const job2=await node.memoryPipeline.create({evidenceIds:[anchor2]});
  await node.materials.declareContext(mat2.id,mat2.revision,{id:randomUUID(),question:'Who spoke?',answer:'Generated speaker A'});
  const rawJob2=JSON.parse(String((await node.store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job2.id]))!.json));
  assert.equal(rawJob2.status,'superseded');
  void cap;
});

test('native invalidation supersedes waiting work and recovery reconciles the parked request without reporting failure',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-u2-1-mig-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=await openTestStore(dir);
  const sources=new SourceStore(store);
  const {memories,admission}=memorySource(sources);
  const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>true,model:()=>'generated'},phases:{query:async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:'r'})}});

  await sources.register({id:'mig-src',name:'Mig',kind:'custom',deviceId:'d',platform:'import'});
  const cap=await publishMemorySource(sources,'mig-src',{externalId:'m1',revision:'1',observedAt:'2026-12-17T08:00:00Z',title:'M1',kind:'message',layer:'original',text:'Generated body'});
  const job=await pipeline.create({evidenceIds:[cap.id]});
  const materials=new MaterialStore(store);
  const work=new MaterialMemoryWork(store,materials);
  const batchId=job.batches[0].id;

  // Epoch 8 has no legacy SQLite state migration. Drive the corresponding invalidation through the native owner.
  await pipeline.engine.enqueue('memory:'+job.id,'memory.batch',{jobId:job.id,batchId},{id:batchId});
  await store.invalidateMemoryEvidence(cap.id);


  await store.db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES($1,'mat-mig','material_memory_request',$2,'k1',$3,true,'2026-12-17T08:00:00Z','2026-12-17T08:00:00Z')`, [`mmr:${JSON.stringify(['mat-mig',DEFAULT_MEMORY_INPUT_SCOPE])}`,DEFAULT_MEMORY_INPUT_SCOPE,JSON.stringify({material_id:'mat-mig',scope:DEFAULT_MEMORY_INPUT_SCOPE,revision:'1',required_json:'["material"]',ready_at:Number.MAX_SAFE_INTEGER,job_id:job.id,error:'memory_job_input_invalidated',input_key:'k1',auto_authorized:1,binding_json:null,context_time:'2026-12-17T08:00:00Z',source_required_json:'["material"]',input_fingerprint:null})]);
  await pipeline.close();
  void work;

  // Restart the queue and reconcile persisted work after the evidence change.
  const queue2=new JobQueue(store);
  const work2=new MaterialMemoryWork(store,materials);
  const pipeline2=new MemoryPipeline({store,memories,admission,executor:queue2,models:{configured:()=>true,model:()=>'generated'},phases:{query:async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:'r'})}});
  t.after(async()=>{await pipeline2.close();await queue2.close();await store.close();});
  await work2.drainBounded(pipeline2,true,10);

  assert.equal((await queue2.get(batchId))?.state,'superseded');
  assert.equal(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [batchId]))!.json)).status,'superseded');
  assert.equal(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]))!.json)).status,'superseded');
  assert.equal((await store.db.get("SELECT (metadata_json#>>'{error}') AS error FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id='mat-mig'"))!.error,'memory_job_superseded');

  // ActivityProjection & Operations exclude superseded from attention/failed counts.
  const activity=new ActivityProjection(store,pipeline2,undefined,new Operations(store));
  const attention=await activity.page({state:'attention',limit:10});
  assert.equal(attention.counts.attention,0);
  const ops=await new Operations(store).detail('memory:'+job.id);
  assert.equal(ops.operation.counts.superseded>=1,true);
  assert.equal(ops.operation.counts.failed,0);

  // importMemoryProgress counts superseded and shadowed_duplicate under superseded, never failed.
  await store.db.run('INSERT INTO memory_input_authorizations(source_id,input_key,scope,capture_id,authorized,received_at,job_id,binding_json,revoked_at) VALUES($1,$2,$3,$4,true,$5,$6,NULL,NULL)', ['mig-src',cap.originalId,DEFAULT_MEMORY_INPUT_SCOPE,cap.originalId,new Date(),job.id]);
  const prog=(await importMemoryProgress(store,[cap.originalId]))!;
  assert.equal(prog.superseded,1);
  assert.equal(prog.failed,0);
});

test('waitReason persists structured reasons for model_config, paused_auth, and owner_question',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-u2-1-wait-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=await openTestStore(dir);
  const sources=new SourceStore(store);
  const {memories,admission}=memorySource(sources);
  const pipeline=new MemoryPipeline({store,memories,admission,models:{configured:()=>false,model:()=>''},phases:{query:async()=>{throw Error('no model');}}});
  t.after(async()=>{await pipeline.close();await store.close();});

  await sources.register({id:'w-src',name:'W',kind:'custom',deviceId:'d',platform:'import'});
  const cap=await publishMemorySource(sources,'w-src',{externalId:'w1',revision:'1',observedAt:'2026-12-17T08:00:00Z',title:'W1',kind:'message',layer:'original',text:'Generated waiting item'});
  const job=await pipeline.create({evidenceIds:[cap.id]});
  await pipeline.run(job.id);
  const waitingModel=await pipeline.get(job.id);
  assert.equal(waitingModel.status,'waiting_for_model');
  assert.equal(waitingModel.waitReason,'model_config');
  assert.equal(waitingModel.execution?.waiting?.reason,'model_config');
  assert.equal(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [job.id]))!.json)).waitReason,'model_config');

  const jobQueued=await pipeline.create({evidenceIds:[cap.id]});
  const paused=await pipeline.pause(jobQueued.id);
  assert.equal(paused.status,'paused');
  assert.equal(paused.waitReason,'paused_auth');
  assert.equal(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [jobQueued.id]))!.json)).waitReason,'paused_auth');

  // Verify waiting_for_input backfill & save mapping for both dependency and owner_question.
  await store.db.run("UPDATE memory_jobs SET json=jsonb_set(jsonb_set((json #- '{waitReason}'),'{status}',to_jsonb('waiting_for_input'::text)),'{errorCode}',to_jsonb('memory_owner_input_required'::text)) WHERE id=$1", [job.id]);
  const jobDep=await pipeline.create({evidenceIds:[cap.id]});
  await store.db.run("UPDATE memory_jobs SET json=jsonb_set(jsonb_set((json #- '{waitReason}'),'{status}',to_jsonb('waiting_for_input'::text)),'{errorCode}',to_jsonb('memory_context_required'::text)) WHERE id=$1", [jobDep.id]);
  await pipeline.close();
  const pipeline2=new MemoryPipeline({store,memories,admission,models:{configured:()=>false,model:()=>''},phases:{query:async()=>{throw Error('no model');}}});
  t.after(()=>pipeline2.close());
  const waitingInput=await pipeline2.get(job.id);
  assert.equal(waitingInput.waitReason,'owner_question');
  assert.equal(waitingInput.execution?.waiting?.reason,'owner_question');
  const waitingDep=await pipeline2.get(jobDep.id);
  assert.equal(waitingDep.waitReason,'dependency');
  assert.equal(waitingDep.execution?.waiting?.reason,'dependency');
});
