import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {buildApp} from '../../src/app.js';
import {materialId} from '../../src/materials.js';

// A generated 2 h 16 min recording, exported as 4,097 two-second segments.
// The only profile is the parent's temporary directory; the model is disabled.
const directory=process.argv[2],total=4097,sourceId='generated-batch-recording';
const transcript={durationMs:total*2000,coverage:'full' as const,engine:'generated',segments:Array.from({length:total},(_,index)=>({
  startMs:index*2000,endMs:(index+1)*2000,speaker:'Generated speaker',text:'Generated exact recording segment '+index+' with original provenance and timing.',
}))};
const config={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-batch-recovery-owner-only',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1e6},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
const build=()=>buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>assert.fail('An unconfigured model must never execute'),close:async()=>{}}});
let node=await build(),batchId:string,ids:string[],captureId:string;
try{
  await node.app.ready();
  await node.sources.register({id:sourceId,name:'Generated recording export',kind:'custom',deviceId:'generated-device',platform:'import',retention:'archive'});
  const receipt=await node.files.transcriptRevision(sourceId,{externalId:'recording',kind:'file',title:'Generated recording',observedAt:'2026-10-01T00:00:00.000Z',document:{recordedAt:'2026-09-30T23:00:00.000Z',occurredAt:'2026-09-30T22:00:00.000Z',timeBasis:'occurred',contentRole:'transcript'}},
    transcript.segments.map(segment=>segment.text).join('\n'),transcript,()=>{});
  captureId=receipt.id;
  while(await node.materialOrganizer.tick(500)){}
  const material=(await node.materials.get(materialId(sourceId,'recording')))!;
  ids=(await node.materials.input(material.ref,['extracted-text']))!.evidenceIds;
  assert.equal(ids.length,total);
  const batch=await node.batchProcessing.submit({operationId:'generated-recording:'+randomUUID(),requestId:randomUUID(),items:[{question:'Review the complete generated recording',evidenceIds:ids}]},{kind:'manual',identities:[],connections:[]});
  batchId=batch.id;
  // Persist work before its first attempt, then recover it after a real reopen.
  await node.store.db.run("UPDATE jobs SET available_at=$1 WHERE kind='batch.item'", [Date.now()+60000]);
}finally{await node.app.close();}

node=await build();
try{
  await node.app.listen({host:'127.0.0.1',port:0});
  const state=async ()=>await node.batchProcessing.progress(batchId),queued=await state(),step=queued.items[0];
  assert.equal(step.state,'waiting');assert.equal(step.attempts,0);
  const executionIdentity=async ()=>await node.store.db.get('SELECT id,operation_id,input,attempts,fence,lease_until,created_at,recovery_deadline FROM jobs WHERE id=$1', [step.id]);
  const queuedExecution=await executionIdentity();
  const originals=async ()=>({
    source:await node.sources.getSource(sourceId),capture:await node.store.evidence([captureId]),
    bytes:Buffer.concat(await Array.fromAsync(node.files.bytes(captureId))),
    artifacts:await node.store.db.all("SELECT * FROM item_outputs WHERE kind='file_artifact' AND item_id=$1 ORDER BY id", [captureId]),
    chunks:await node.store.db.all('SELECT * FROM item_chunks WHERE item_id=$1 ORDER BY seq,id', [captureId]),
    material:await node.materials.get(materialId(sourceId,'recording')),
    anchors:await node.materials.evidence(ids),
  });
  const saved=await originals(),privateTasks=await node.store.db.all('SELECT * FROM task_records WHERE operation_id=$1 ORDER BY created_at,id', [step.operationId]);
  process.send!({type:'ready',port:(node.app.server.address() as {port:number}).port});
  await new Promise<void>(resolve=>process.once('message',()=>resolve()));
  process.send!({type:'recovering'});
  let timerMs:number|undefined,transactionDuring:boolean|undefined;
  const began=performance.now(),timer=setTimeout(()=>{timerMs=performance.now()-began;transactionDuring=node.store.db.inTransaction;},0);
  await node.store.db.run("UPDATE jobs SET available_at=0 WHERE kind='batch.item'");
  await node.executor.tick();
  const durationMs=performance.now()-began;
  // Allow the already-scheduled timer and the parent's pending socket to run
  // even when the admission's final setImmediate wins the first loop turn.
  await delay(10);clearTimeout(timer);
  const completed=await state();
  assert.equal(completed.task.state,'blocked');assert.equal(completed.task.revision,queued.task.revision+1);
  assert.equal(completed.items.length,1);assert.equal(completed.items[0].state,'blocked');
  assert.equal(completed.items[0].error,'model_not_configured');assert.equal(completed.items[0].attempts,0);
  assert.deepEqual(completed.items[0].input,step.input);assert.equal(completed.items[0].operationId,step.operationId);
  assert.deepEqual(await executionIdentity(),queuedExecution,'admission must not spend attempts, claim a lease or rewrite the execution identity and recovery window');
  const projectedTasks=await node.store.db.all('SELECT * FROM task_records WHERE operation_id=$1 ORDER BY created_at,id', [step.operationId]);
  assert.equal(projectedTasks.length,privateTasks.length);
  const identity=({state:_state,revision:_revision,updated_at:_updatedAt,...row}:typeof privateTasks[number])=>row;
  for(const [index,row] of projectedTasks.entries()){
    assert.equal(row.state,'blocked');assert.equal(row.revision,Number(privateTasks[index].revision)+1);
    assert.deepEqual(identity(row),identity(privateTasks[index]),'unavailable-model recovery must preserve private inputs, original fingerprints and request identities');
  }
  assert.deepEqual(await originals(),saved,'recovery must preserve original bytes/text, segment timing, source declarations and Material revision');
  process.send!({type:'done',durationMs,timerMs,transactionDuring,total});
}finally{await node.app.close();}
process.disconnect();
