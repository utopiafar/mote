import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test,{type TestContext} from 'node:test';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {slimFunasrFileArtifacts} from '../src/file-processing.js';
import {funasrDialogueOutput,funasrTranscriptOutput,parseFunasrResponse} from '../src/funasr-contract.js';
import {pruneCompletedMemoryPhaseOutputs} from '../src/memory-phase-outputs.js';
import {onMemoryBatchChanged} from '../src/retirement-hooks.js';
import {sha256} from '../src/evidence-store.js';

const token='generated-wave-c-owner';

async function appFixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-wave-c-'));
  const config:ConfigurationPlatformOptions={
    path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
      models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}},
  };
  const node=await buildApp(config,{backgroundWorker:false,agent:{
    configured:false,
    query:async()=>{throw Error('Unexpected model call');},
    close:async()=>{},
  }});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  return node;
}

test('Wave C3: memory_phase_output prunes on completed jobs while preserving sibling extract during failed retry',async t=>{
  const node=await appFixture(t);
  const {store}=node;
  const db=store.db;
  const now='2026-11-20T03:00:00.000Z';

  const jobId=randomUUID(),b1=randomUUID(),b2=randomUUID();
  db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run(jobId,now,JSON.stringify({id:jobId,status:'running'}));
  db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(b1,jobId,0,JSON.stringify({id:b1,index:0,status:'running'}));
  db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(b2,jobId,1,JSON.stringify({id:b2,index:1,status:'failed'}));

  const insertPhase=(batchId:string,phase:'extract'|'review')=>{
    db.prepare("INSERT INTO memory_phase_drafts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'memory_phase_output',?,'hash','{\"output_hash\":\"h\",\"private\":\"{}\"}',1,?,?)")
      .run(`mpo:${batchId}:${phase}`,batchId,phase,now,now);
  };
  insertPhase(b1,'extract');
  insertPhase(b1,'review');
  insertPhase(b2,'extract');

  // Completing b1 while sibling b2 is still failed deletes b1's review immediately,
  // but preserves b1's extract so sibling b2 retry can reuse it via findSharedExtraction.
  db.prepare("UPDATE memory_batches SET json=json_set(json,'$.status','completed') WHERE id=?").run(b1);
  onMemoryBatchChanged(db,b1,jobId,'completed');
  assert.equal(db.prepare("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=? AND revision='review'").get(b1)!.n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=? AND revision='extract'").get(b1)!.n,1);

  // Completing b2 (no pending/running/failed batches left in job) clears all phase outputs for the job.
  db.prepare("UPDATE memory_batches SET json=json_set(json,'$.status','completed') WHERE id=?").run(b2);
  onMemoryBatchChanged(db,b2,jobId,'completed');
  assert.equal(db.prepare("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id IN (?,?)").get(b1,b2)!.n,0);

  // Test idempotent startup migration on legacy completed + failed jobs.
  const legacyDoneJob=randomUUID(),legacyDoneBatch=randomUUID(),legacyFailedJob=randomUUID(),legacyFailedBatch=randomUUID();
  db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run(legacyDoneJob,now,JSON.stringify({id:legacyDoneJob,status:'running'}));
  db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(legacyDoneBatch,legacyDoneJob,0,JSON.stringify({id:legacyDoneBatch,index:0,status:'running'}));
  insertPhase(legacyDoneBatch,'extract');
  db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run(legacyFailedJob,now,JSON.stringify({id:legacyFailedJob,status:'failed'}));
  db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(legacyFailedBatch,legacyFailedJob,0,JSON.stringify({id:legacyFailedBatch,index:0,status:'failed'}));
  insertPhase(legacyFailedBatch,'extract');

  // Simulate pre-existing rows before triggers existed by bypassing update via temp status? Already inserted while running;
  // check waiting_for_input with all batches completed vs failed job!
  db.prepare("UPDATE memory_jobs SET json=json_set(json,'$.status','waiting_for_input') WHERE id=?").run(legacyDoneJob);
  db.prepare("UPDATE memory_batches SET json=json_set(json,'$.status','completed') WHERE id=?").run(legacyDoneBatch);
  onMemoryBatchChanged(db,legacyDoneBatch,legacyDoneJob,'completed');
  assert.equal(db.prepare("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=?").get(legacyDoneBatch)!.n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=?").get(legacyFailedBatch)!.n,1,'failed job phase output is preserved for retry');
  assert.equal(pruneCompletedMemoryPhaseOutputs(db),0);
});

test('Wave C1: slimFunasrFileArtifacts strips duplicate checkpoint/wavBase64 and artifact() re-hydrates transparently',async t=>{
  const producer=spawnSync('python3',[fileURLToPath(new URL('../../../workers/test_mote_asr_contract.py',import.meta.url)),'--emit'],
    {encoding:'utf8',maxBuffer:4*1024*1024,timeout:30_000});
  assert.equal(producer.status,0,producer.stderr||String(producer.error));
  const bundle=JSON.parse(producer.stdout);
  const recognizePayload=parseFunasrResponse(bundle.response);
  const diarizePayload=parseFunasrResponse(bundle.diarizeResponse);
  assert.equal(recognizePayload.status,'succeeded');
  assert.equal(diarizePayload.status,'succeeded');
  assert.equal(diarizePayload.operation,'diarize');
  assert.ok(diarizePayload.diarization.samples.length>0,'fixture diarization includes wavBase64 samples');

  const node=await appFixture(t);
  const {store,processing}=node;
  const db=store.db;
  const now='2026-11-20T03:00:00.000Z';

  const captureId=randomUUID();
  await store.ingest({id:captureId,deviceId:'generated',deviceName:'Generated',platform:'import',source:'file',capturedAt:now,durationMs:0,ocrText:'Generated audio placeholder'});
  db.prepare('INSERT INTO file_versions(capture_id,source_id,external_id,revision,manifest,object_hash) VALUES(?,?,?,?,?,?)')
    .run(captureId,'generated-src','audio-1','1','{}',sha256('audio'));

  const extractId=randomUUID(),diarizeId=randomUUID(),alignId=randomUUID();
  const transcript=funasrDialogueOutput.project(diarizePayload);

  db.prepare('INSERT INTO file_artifacts(id,capture_id,kind,created_at,config_revision,json,current) VALUES(?,?,?,?,?,?,?)')
    .run(extractId,captureId,'transcript',now,'r1',JSON.stringify({transcript,output:{type:funasrTranscriptOutput,payload:recognizePayload},complete:true}),1);
  db.prepare('INSERT INTO file_artifacts(id,capture_id,kind,created_at,config_revision,json,current) VALUES(?,?,?,?,?,?,?)')
    .run(diarizeId,captureId,'diarization',now,'r1',JSON.stringify({durationMs:transcript.durationMs,engine:'test',expectedSpeakers:null,observedSpeakers:2,overlapDetection:'unknown',segments:[],samples:[],warnings:[],complete:true,output:{type:{id:funasrDialogueOutput.id,version:funasrDialogueOutput.version},payload:diarizePayload},inputArtifacts:[extractId]}),1);
  db.prepare('INSERT INTO file_artifacts(id,capture_id,kind,created_at,config_revision,json,current) VALUES(?,?,?,?,?,?,?)')
    .run(alignId,captureId,'dialogue',now,'r1',JSON.stringify({transcript,output:{type:{id:funasrDialogueOutput.id,version:funasrDialogueOutput.version},payload:diarizePayload},complete:true,uncorrected:true,semanticGrouping:false,inputArtifacts:[extractId,diarizeId]}),0);

  // Reset migration marker so slimFunasrFileArtifacts runs against our legacy rows.
  db.prepare("DELETE FROM settings WHERE key='file-artifacts-funasr-slim-v1'").run();
  const changed=slimFunasrFileArtifacts(db);
  assert.equal(changed,2);

  // Verify raw disk JSON is slimmed.
  const rawDiarize=JSON.parse(String(db.prepare('SELECT json FROM file_artifacts WHERE id=?').get(diarizeId)!.json));
  assert.equal(rawDiarize.output.payload.checkpoint,undefined,'duplicate checkpoint stripped from diarization row');
  assert.equal(rawDiarize.output.payload.checkpointSha256,recognizePayload.checkpoint.sha256);
  assert.deepEqual(rawDiarize.output.payload.diarization.samples,[],'duplicate wavBase64 stripped from diarization row');

  const rawAlign=JSON.parse(String(db.prepare('SELECT json FROM file_artifacts WHERE id=?').get(alignId)!.json));
  assert.equal(rawAlign.output,undefined,'duplicate output payload stripped from align dialogue row');
  assert.deepEqual(rawAlign.transcript,transcript);

  // Verify transparent runtime re-hydration via processing.artifact().
  const hydrated=processing.artifact(diarizeId);
  assert.deepEqual(hydrated.output.payload.checkpoint,recognizePayload.checkpoint,'artifact() transparently re-hydrates checkpoint from extract');
  const validated=parseFunasrResponse(hydrated.output.payload);
  assert.equal(validated.status,'succeeded');
  assert.equal(validated.operation,'diarize');
  assert.deepEqual(funasrDialogueOutput.project(validated),transcript,'re-hydrated diarization projects identical dialogue');

  // Re-running migration is idempotent.
  assert.equal(slimFunasrFileArtifacts(db),0);
});

test('Wave C2: settled automatic assistant-followup pruning slims payloads/task_evidence without touching manual, blocked, or assistant.task rows',async t=>{
  const node=await appFixture(t);
  const {store,featureServices}=node;
  const db=store.db;
  const now='2026-11-20T03:00:00.000Z';

  const evId=randomUUID();
  await store.ingest({id:evId,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'Generated evidence'});

  const makeTask=(id:string,opId:string,kind:string,state:string,inputObj:unknown,resultObj:unknown)=>{
    db.prepare('INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash,input_json,result_json,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?,?,?,?)')
      .run(id,opId,kind,state,'req-'+id,'hash-'+id,inputObj===null?null:JSON.stringify(inputObj),resultObj===null?null:JSON.stringify(resultObj),now,now);
    db.prepare("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('task',?,'item',?,'evidence','{}',?)").run(id,evId,now);
  };

  // 1. Settled automatic assistant.followup + batch + batch.item (SHOULD be pruned)
  const autoOp='assistant-followup:'+randomUUID();
  const autoFollowupId=randomUUID(),autoBatchId=randomUUID(),autoItemId=randomUUID();
  const autoInput={input:{operationId:'op1',requestId:'r1',materialRefs:[],scope:{kind:'all'},mode:{kind:'change'}},admission:{kind:'automatic',identities:[],connections:[]},batchId:autoBatchId,queryContext:{huge:'X'.repeat(50_000)},dependencies:[evId]};
  const autoResult={reason:'Generated summary',cardIds:[],commitmentIds:[]};
  makeTask(autoFollowupId,autoOp,'assistant.followup','succeeded',autoInput,autoResult);
  makeTask(autoBatchId,autoOp,'batch','succeeded',{batch:true},{answer:'Y'.repeat(20_000)});
  makeTask(autoItemId,autoOp,'batch.item','succeeded',{prompt:'Z'.repeat(30_000)},{answer:'Y'.repeat(20_000)});

  // 2. Manual assistant.followup (MUST NOT be pruned)
  const manualOp='assistant-followup:'+randomUUID();
  const manualId=randomUUID();
  const manualInput={input:{operationId:'op2',requestId:'r2',materialRefs:[],scope:{kind:'all'},mode:{kind:'change'}},admission:{kind:'manual',identities:[],connections:[]},batchId:randomUUID(),queryContext:{keep:'yes'},dependencies:[evId]};
  makeTask(manualId,manualOp,'assistant.followup','succeeded',manualInput,autoResult);

  // 3. Blocked automatic assistant.followup (MUST NOT be pruned)
  const blockedOp='assistant-followup:'+randomUUID();
  const blockedId=randomUUID();
  makeTask(blockedId,blockedOp,'assistant.followup','blocked',autoInput,null);

  // 4. User assistant.task (MUST NOT be pruned)
  const userOp='assistant-task:'+randomUUID();
  const userTaskId=randomUUID();
  makeTask(userTaskId,userOp,'assistant.task','succeeded',{goal:'User goal'},{answer:'User answer'});

  // Trigger startup migration on the existing AssistantFollowup instance.
  db.prepare("DELETE FROM settings WHERE key='assistant-followup-prune-v1'").run();
  (featureServices.assistantFollowup as unknown as {pruneSettledAutomaticFollowups:()=>void}).pruneSettledAutomaticFollowups();

  // Verify settled automatic followup was pruned cleanly while preserving compact result & replay.
  const autoRow=db.prepare('SELECT input_json,result_json FROM task_records WHERE id=?').get(autoFollowupId) as {input_json:string;result_json:string};
  assert.ok(autoRow.input_json.length<1000,'settled automatic followup input_json slimmed from >50KB to <1KB');
  assert.equal(JSON.parse(autoRow.input_json).settled,true);
  assert.deepEqual(JSON.parse(autoRow.result_json),autoResult,'tiny summary result preserved');
  assert.equal(db.prepare('SELECT input_json,result_json FROM task_records WHERE id=?').get(autoBatchId)!.result_json,null);
  assert.equal(db.prepare('SELECT input_json,result_json FROM task_records WHERE id=?').get(autoItemId)!.input_json,null);
  assert.equal(db.prepare("SELECT count(*) n FROM evidence_links WHERE owner_type='task' AND owner_id IN (?,?,?)").get(autoFollowupId,autoBatchId,autoItemId)!.n,0,'settled automatic task evidence removed');

  // Verify finish() & result() still work on the pruned settled automatic followup!
  assert.deepEqual(await featureServices.assistantFollowup.finish(autoFollowupId),autoResult);
  assert.deepEqual(featureServices.assistantFollowup.result(autoFollowupId,{kind:'all'}),autoResult);

  // Verify manual, blocked, and assistant.task rows are completely untouched!
  assert.ok(String(db.prepare('SELECT input_json FROM task_records WHERE id=?').get(manualId)!.input_json).includes('"keep":"yes"'));
  assert.equal(db.prepare("SELECT count(*) n FROM evidence_links WHERE owner_type='task' AND owner_id=?").get(manualId)!.n,1);
  assert.ok(String(db.prepare('SELECT input_json FROM task_records WHERE id=?').get(blockedId)!.input_json).includes('XXXXX'));
  assert.equal(db.prepare("SELECT count(*) n FROM evidence_links WHERE owner_type='task' AND owner_id=?").get(blockedId)!.n,1);
  assert.ok(String(db.prepare('SELECT result_json FROM task_records WHERE id=?').get(userTaskId)!.result_json).includes('User answer'));
  assert.equal(db.prepare("SELECT count(*) n FROM evidence_links WHERE owner_type='task' AND owner_id=?").get(userTaskId)!.n,1);
});
