import assert from 'node:assert/strict';
import {serveGeneratedFunasr} from './fixtures/funasr.js';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import test,{type TestContext} from 'node:test';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import {funasrDialogueOutput,parseFunasrResponse} from '../src/funasr-contract.js';
import {pruneCompletedMemoryPhaseOutputs} from '../src/memory-phase-outputs.js';
import {onMemoryBatchChanged} from '../src/memory-phase-outputs.js';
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
  await db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [jobId,now,JSON.stringify({id:jobId,status:'running'})]);
  await db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [b1,jobId,0,JSON.stringify({id:b1,index:0,status:'running'})]);
  await db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [b2,jobId,1,JSON.stringify({id:b2,index:1,status:'failed'})]);

  const insertPhase=async (batchId:string,phase:'extract'|'review')=>{
    await db.run("INSERT INTO memory_phase_drafts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'memory_phase_output',$3,'hash','{\"output_hash\":\"h\",\"private\":\"{}\"}',true,$4,$5)", [`mpo:${batchId}:${phase}`,batchId,phase,now,now]);
  };
  await insertPhase(b1,'extract');
  await insertPhase(b1,'review');
  await insertPhase(b2,'extract');

  // Completing b1 while sibling b2 is still failed deletes b1's review immediately,
  // but preserves b1's extract so sibling b2 retry can reuse it via findSharedExtraction.
  await db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('completed'::text)) WHERE id=$1", [b1]);
  await onMemoryBatchChanged(db,b1,jobId,'completed');
  assert.equal((await db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='review'", [b1]))!.n,0);
  assert.equal((await db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='extract'", [b1]))!.n,1);

  // Completing b2 (no pending/running/failed batches left in job) clears all phase outputs for the job.
  await db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('completed'::text)) WHERE id=$1", [b2]);
  await onMemoryBatchChanged(db,b2,jobId,'completed');
  assert.equal((await db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id IN ($1,$2)", [b1,b2]))!.n,0);

  // Test idempotent startup migration on legacy completed + failed jobs.
  const legacyDoneJob=randomUUID(),legacyDoneBatch=randomUUID(),legacyFailedJob=randomUUID(),legacyFailedBatch=randomUUID();
  await db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [legacyDoneJob,now,JSON.stringify({id:legacyDoneJob,status:'running'})]);
  await db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [legacyDoneBatch,legacyDoneJob,0,JSON.stringify({id:legacyDoneBatch,index:0,status:'running'})]);
  await insertPhase(legacyDoneBatch,'extract');
  await db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [legacyFailedJob,now,JSON.stringify({id:legacyFailedJob,status:'failed'})]);
  await db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [legacyFailedBatch,legacyFailedJob,0,JSON.stringify({id:legacyFailedBatch,index:0,status:'failed'})]);
  await insertPhase(legacyFailedBatch,'extract');

  // Simulate pre-existing rows before triggers existed by bypassing update via temp status? Already inserted while running;
  // check waiting_for_input with all batches completed vs failed job!
  await db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('waiting_for_input'::text)) WHERE id=$1", [legacyDoneJob]);
  await db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('completed'::text)) WHERE id=$1", [legacyDoneBatch]);
  await onMemoryBatchChanged(db,legacyDoneBatch,legacyDoneJob,'completed');
  assert.equal((await db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1", [legacyDoneBatch]))!.n,0);
  assert.equal((await db.get("SELECT count(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1", [legacyFailedBatch]))!.n,1,'failed job phase output is preserved for retry');
  assert.equal(await pruneCompletedMemoryPhaseOutputs(db),0);
});

test('Wave C1: native FunASR commits compact checkpoints and rehydrates identical dialogue',async t=>{
  // A new epoch has no SQLite rewrite step. Verify the same two reductions
  // on the first real commit, then prove an idle retry rewrites neither row.
  const audio=Buffer.from('Generated compact dialogue fixture');
  const native=await serveGeneratedFunasr(t,{audio,durationMs:3000,includeSample:true,
    segments:[{startMs:0,endMs:1000,text:'Generated transcript.',speaker:0}]});
  const {recognition:recognizePayload,diarization:diarizePayload}=native;
  assert.ok(diarizePayload.diarization.samples.length>0,'fixture diarization includes wavBase64 samples');
  const node=await appFixture(t);
  const {store,processing,files}=node,db=store.db;
  await authorizeFixtureModels(node);
  const settings={...processing.view().settings,enabled:true,audioProcessor:'audio.local-dialogue',diarizationProcessor:'audio.diarize',
    localEndpoint:native.endpoint,localWorkerApiKey:native.token,speakerCount:null,semanticTurns:false,summarize:false};
  const policy=fixtureFilePolicy(settings,processing.runtime.registry);
  policy.profiles.find(profile=>profile.processorId==='audio.local-dialogue')!.parameters.deduplicate=false;
  await processing.save({revision:processing.view().revision,settings,policy});
  await node.sources.register({id:'generated',name:'Generated',deviceId:'generated',kind:'upload',platform:'import',retention:'archive'});
  const upload=await files.begin({sourceId:'generated',item:{externalId:'dialogue',revision:'1',observedAt:new Date().toISOString(),title:'Generated dialogue',kind:'file',layer:'original',text:'',mimeType:'audio/wav'},sha256:sha256(audio),sizeBytes:audio.length},()=>{});
  await files.part(upload.uploadId,0,audio,()=>{});
  const {id:captureId}=await files.commit(upload.uploadId,()=>{});
  await processing.tick();
  assert.deepEqual(native.originals.map(item=>item.path),['/transcribe','/diarize']);
  const transcript=funasrDialogueOutput.project(diarizePayload);
  const versions=()=>db.all("SELECT id,revision,xmin::text AS version FROM item_outputs WHERE kind='file_artifact' AND item_id=$1 AND current AND revision IN ('diarization','dialogue') ORDER BY revision",[captureId]);
  const compact=await versions();
  assert.deepEqual(compact.map(row=>row.revision),['dialogue','diarization']);
  const [{id:alignId},{id:diarizeId}]=compact;
  // Verify raw disk JSON is slimmed.
  const rawDiarize=JSON.parse(String((await db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE kind='file_artifact' AND id=$1", [diarizeId]))!.json));
  assert.equal(rawDiarize.output.payload.checkpoint,undefined,'duplicate checkpoint stripped from diarization row');
  assert.equal(rawDiarize.output.payload.checkpointSha256,recognizePayload.checkpoint.sha256);
  assert.deepEqual(rawDiarize.output.payload.diarization.samples,[],'duplicate wavBase64 stripped from diarization row');

  const rawAlign=JSON.parse(String((await db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE kind='file_artifact' AND id=$1", [alignId]))!.json));
  assert.equal(rawAlign.output,undefined,'duplicate output payload stripped from align dialogue row');
  assert.deepEqual(rawAlign.transcript,JSON.parse(JSON.stringify(transcript)),'persisted JSON omits undefined optional fields');

  // Verify transparent runtime re-hydration via processing.artifact().
  const hydrated=await processing.artifact(diarizeId);
  assert.deepEqual(hydrated.output.payload.checkpoint,recognizePayload.checkpoint,'artifact() transparently re-hydrates checkpoint from extract');
  const validated=parseFunasrResponse(hydrated.output.payload);
  assert.equal(validated.status,'succeeded');
  assert.equal(validated.operation,'diarize');
  assert.deepEqual(funasrDialogueOutput.project(validated),transcript,'re-hydrated diarization projects identical dialogue');

  await processing.tick();
  assert.deepEqual(await versions(),compact);
});

test('Wave C2: settled automatic assistant-followup pruning slims payloads/task_evidence without touching manual, blocked, or assistant.task rows',async t=>{
  const node=await appFixture(t);
  const {store,featureServices}=node;
  const db=store.db;
  const now='2026-11-20T03:00:00.000Z';

  const evId=randomUUID();
  await store.ingest({id:evId,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'Generated evidence'});

  const makeTask=async (id:string,opId:string,kind:string,state:string,inputObj:unknown,resultObj:unknown)=>{
    await db.run('INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash,input_json,result_json,created_at,updated_at) VALUES($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10)', [id,opId,kind,state,'req-'+id,'hash-'+id,inputObj===null?null:JSON.stringify(inputObj),resultObj===null?null:JSON.stringify(resultObj),now,now]);
    await db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('task',$1,'item',$2,'evidence','{}',$3)", [id,evId,now]);
  };

  // 1. Settled automatic assistant.followup + batch + batch.item (SHOULD be pruned)
  const autoOp='assistant-followup:'+randomUUID();
  const autoFollowupId=randomUUID(),autoBatchId=randomUUID(),autoItemId=randomUUID();
  const autoInput={input:{operationId:'op1',requestId:'r1',materialRefs:[],scope:{kind:'all'},mode:{kind:'change'}},admission:{kind:'automatic',identities:[],connections:[]},batchId:autoBatchId,queryContext:{huge:'X'.repeat(50_000)},dependencies:[evId]};
  const autoResult={reason:'Generated summary',cardIds:[],commitmentIds:[]};
  await makeTask(autoFollowupId,autoOp,'assistant.followup','succeeded',autoInput,autoResult);
  await makeTask(autoBatchId,autoOp,'batch','succeeded',{batch:true},{answer:'Y'.repeat(20_000)});
  await makeTask(autoItemId,autoOp,'batch.item','succeeded',{prompt:'Z'.repeat(30_000)},{answer:'Y'.repeat(20_000)});

  // 2. Manual assistant.followup (MUST NOT be pruned)
  const manualOp='assistant-followup:'+randomUUID();
  const manualId=randomUUID();
  const manualInput={input:{operationId:'op2',requestId:'r2',materialRefs:[],scope:{kind:'all'},mode:{kind:'change'}},admission:{kind:'manual',identities:[],connections:[]},batchId:randomUUID(),queryContext:{keep:'yes'},dependencies:[evId]};
  await makeTask(manualId,manualOp,'assistant.followup','succeeded',manualInput,autoResult);

  // 3. Blocked automatic assistant.followup (MUST NOT be pruned)
  const blockedOp='assistant-followup:'+randomUUID();
  const blockedId=randomUUID();
  await makeTask(blockedId,blockedOp,'assistant.followup','blocked',autoInput,null);

  // 4. User assistant.task (MUST NOT be pruned)
  const userOp='assistant-task:'+randomUUID();
  const userTaskId=randomUUID();
  await makeTask(userTaskId,userOp,'assistant.task','succeeded',{goal:'User goal'},{answer:'User answer'});

  // Trigger startup migration on the existing AssistantFollowup instance.
  await db.run("DELETE FROM runtime_state WHERE key='assistant-followup-prune-v1'");
  await featureServices.assistantFollowup.initialize();

  // Verify settled automatic followup was pruned cleanly while preserving compact result & replay.
  const autoRow=await db.get('SELECT input_json::text AS input_json,result_json::text AS result_json FROM task_records WHERE id=$1', [autoFollowupId]) as {input_json:string;result_json:string};
  assert.ok(autoRow.input_json.length<1000,'settled automatic followup input_json slimmed from >50KB to <1KB');
  assert.equal(JSON.parse(autoRow.input_json).settled,true);
  assert.deepEqual(JSON.parse(autoRow.result_json),autoResult,'tiny summary result preserved');
  assert.equal((await db.get('SELECT input_json::text AS input_json,result_json::text AS result_json FROM task_records WHERE id=$1', [autoBatchId]))!.result_json,null);
  assert.equal((await db.get('SELECT input_json::text AS input_json,result_json::text AS result_json FROM task_records WHERE id=$1', [autoItemId]))!.input_json,null);
  assert.equal((await db.get("SELECT count(*) n FROM evidence_links WHERE owner_type='task' AND owner_id IN ($1,$2,$3)", [autoFollowupId,autoBatchId,autoItemId]))!.n,0,'settled automatic task evidence removed');

  // Verify finish() & result() still work on the pruned settled automatic followup!
  assert.deepEqual(await featureServices.assistantFollowup.finish(autoFollowupId),autoResult);
  assert.deepEqual(await featureServices.assistantFollowup.result(autoFollowupId,{kind:'all'}),autoResult);

  // Verify manual, blocked, and assistant.task rows are completely untouched!
  assert.ok(JSON.stringify((await db.get('SELECT input_json FROM task_records WHERE id=$1', [manualId]))!.input_json).includes('"keep":"yes"'));
  assert.equal((await db.get("SELECT count(*) n FROM evidence_links WHERE owner_type='task' AND owner_id=$1", [manualId]))!.n,1);
  assert.ok(JSON.stringify((await db.get('SELECT input_json FROM task_records WHERE id=$1', [blockedId]))!.input_json).includes('XXXXX'));
  assert.equal((await db.get("SELECT count(*) n FROM evidence_links WHERE owner_type='task' AND owner_id=$1", [blockedId]))!.n,1);
  assert.ok(JSON.stringify((await db.get('SELECT result_json FROM task_records WHERE id=$1', [userTaskId]))!.result_json).includes('User answer'));
  assert.equal((await db.get("SELECT count(*) n FROM evidence_links WHERE owner_type='task' AND owner_id=$1", [userTaskId]))!.n,1);
});
