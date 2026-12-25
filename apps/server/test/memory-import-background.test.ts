import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout} from 'node:timers/promises';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';
import {generatedMemoryOutput} from './fixtures/memory-planning.js';

// Real startup, HTTP preparation/confirmation, receipt ingestion and periodic
// publication/Memory workers. All source content and model responses are generated.
test('HTTP import of a thousand generated originals rolls through bounded background packages without planning',{timeout:780000},async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-background-import-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-background-import-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let extracts=0,reviews=0,planning=0,importId='',reviewBeforeImportComplete=false,releasePrefix!:()=>void,releaseTail!:()=>void;
 const prefixReviewed=new Promise<void>(resolve=>releasePrefix=resolve),priorCommitted=new Promise<void>(resolve=>releaseTail=resolve);
 const node=await buildApp(config,{backgroundWorker:true,prepareImport:async input=>{
  writeFileSync(join(input.workspace,'records.jsonl'),Array.from({length:1000},(_,index)=>JSON.stringify({item:{externalId:'generated-'+index,revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',title:'Generated reference '+index,text:'Generated reference '+index+' has no durable candidate.'},evidencePaths:input.inputPaths})).join('\n')+'\n');
  return {summary:'A thousand generated independent originals'};
 },agent:{configured:true,close:async()=>{},query:async input=>{
  const work=input.taskContext?.memoryWork as {members?:MemoryWorkMember[];catalog?:unknown[]}|undefined;
  if(work?.catalog){planning++;throw Error('Ordinary ready input must not call the planner');}
  assert.ok(work?.members?.length);assert.ok(work.members.length<=8);assert.ok(work.members.reduce((sum,member)=>sum+member.length,0)<=12000);
  assert.ok(work.members.every(member=>member.contextTime&&member.inputKey&&member.attributionContext));
  if(input.traceContext?.phase==='review')reviews++;else{extracts++;if(extracts===1){reviewBeforeImportComplete=(await node.imports.get(importId)).status==='importing';releasePrefix();}}
  return {answer:generatedMemoryOutput(input),citations:[],trace:[],runId:'generated-background-'+extracts+'-'+reviews};
 }}});await node.app.ready();await authorizeFixtureModels(node);
 t.after(async()=>{releasePrefix();releaseTail();await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const created=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{files:[{name:'generated.custom',dataBase64:Buffer.from('Generated parser input').toString('base64')}]}});assert.equal(created.statusCode,202,created.body);
 const id=created.json().id;importId=id;
 for(let attempt=0;attempt<100;attempt++){if((await node.imports.get(id)).status==='awaiting_confirmation')break;await setTimeout(20);}
 assert.equal((await node.imports.get(id)).status,'awaiting_confirmation');
 // Pause the validated input stream before grant.commit locks the job.
 // The ordinary workers must review the seven-record prefix while the
 // lease is renewable, then finish all earlier checkpoints before the tail.
 const pauses:string[]=[],records=node.imports['validatedRecords'].bind(node.imports);
 node.imports['validatedRecords']=async function*(...args){
  for await(const record of records(...args)){
   const {externalId}=record.item;
   if(externalId==='generated-7'||externalId==='generated-999'){
    assert.equal(node.store.db.inTransaction,false,'the transport pause must leave the import lease free to renew');
    pauses.push(externalId);
    await (externalId==='generated-7'?prefixReviewed:priorCommitted);
   }
   yield record;
  }
 };
 const confirmed=await node.app.inject({method:'POST',url:`/api/imports/${id}/confirm`,headers});assert.equal(confirmed.statusCode,202,confirmed.body);
 // Each phase waits for ordinary background scheduling. The tail cannot
 // consume a deadline that nearly expired while its receipt was still gated.
 // Fixture-only budgets accommodate CI scheduling; completeness has no wall-clock SLO.
 // Product leases, renewal and operation deadlines remain unchanged.
 const waitForPhase=async(phase:string,timeoutMs:number,ready:(imported:Awaited<ReturnType<typeof node.imports.get>>,checkpoints:number)=>boolean)=>{
  const started=Date.now(),deadline=started+timeoutMs;
  const snapshot=async ()=>{const imported=await node.imports.get(id),checkpoints=Number((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n);return {imported,checkpoints};};
  const fail=async ()=>{const {imported,checkpoints}=await snapshot();assert.fail(JSON.stringify({phase,elapsedMs:Date.now()-started,importStatus:imported.status,progress:imported.progress,error:imported.error,execution:imported.execution,checkpoints,extracts,reviews,
   importState:await node.store.db.get("SELECT (json#>>'{failurePhase}') failurePhase,(json#>>'{resourceWait}') resourceWait,(json#>>'{recordsProcessed}') recordsProcessed,(json#>>'{memoryNotified}') memoryNotified FROM (SELECT value::jsonb AS json FROM runtime_state WHERE key='import_job:'||$1) imported", [id]),
   steps:await node.store.db.all("SELECT id,kind,state,attempts,error,created_at,updated_at,lease_until,available_at,fence IS NOT NULL has_fence FROM jobs WHERE kind IN ('imports.prepare','imports.commit') AND (input#>>'{jobId}')=$1 ORDER BY kind", [id]),
   failures:(await node.store.db.all("SELECT failure_json::text AS json FROM jobs WHERE kind IN ('imports.prepare','imports.commit') AND (input#>>'{jobId}')=$1 AND failure_json IS NOT NULL", [id])).map(row=>JSON.parse(String(row.json))),
   failureReceiptWrites:node.executor.failureDiagnostics(),storage:{logicalBytes:await node.store.logicalBytes()},
   eventLoop:{maxMs:node.observabilityAssembly.eventLoop.max/1e6,meanMs:node.observabilityAssembly.eventLoop.mean/1e6},
   materials:await node.store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_head' AND current"),
   requests:await node.store.db.all("SELECT (metadata_json->>'auto_authorized')::int AS auto_authorized,metadata_json->>'error' AS error,count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request' GROUP BY 1,2"),
   jobs:await node.store.db.all("SELECT (json#>>'{status}') status,(json#>>'{errorCode}') error,count(*) n FROM memory_jobs GROUP BY 1,2")}));};
  // A busy event loop may resume after its timer deadline even though the
  // final checkpoint committed first. Inspect terminal state before expiry.
  for(;;){const {imported,checkpoints}=await snapshot();if(ready(imported,checkpoints))return;if(imported.status==='failed'||Date.now()>=deadline)await fail();await setTimeout(250);}
 };
 const prefixStarted=Date.now();
 await waitForPhase('prior 999 receipts committed',600000,(_imported,checkpoints)=>checkpoints===999);
 assert.equal((await node.imports.get(id)).progress.imported,999,'the final receipt remains gated until earlier checkpoints commit');
 const tailStarted=Date.now();releaseTail();
 await waitForPhase('released tail imported and committed',120000,(imported,checkpoints)=>imported.status==='completed'&&checkpoints===1000);
 t.diagnostic(JSON.stringify({prefixMs:tailStarted-prefixStarted,tailMs:Date.now()-tailStarted}));
 assert.equal((await node.imports.get(id)).progress.imported,1000);
 assert.deepEqual(pauses,['generated-7','generated-999']);
 assert.deepEqual(await node.store.db.all("SELECT state,attempts FROM jobs WHERE kind='imports.commit' AND input->>'jobId'=$1",[id]),[{state:'succeeded',attempts:1}]);
 const receipts=await node.store.db.all('SELECT input_key,scope,job_id FROM memory_input_authorizations WHERE authorized=true');assert.equal(receipts.length,1000);assert.ok(receipts.every(receipt=>receipt.job_id),JSON.stringify({claimed:receipts.filter(receipt=>receipt.job_id).length,materials:await node.store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_head' AND current"),requests:await node.store.db.all("SELECT (metadata_json->>'auto_authorized')::int AS auto_authorized,metadata_json->>'error' AS error,count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request' GROUP BY 1,2"),jobs:await node.store.db.all("SELECT status,count(*) n FROM memory_jobs GROUP BY status"),checkpoints:await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'),extracts,reviews}));
 const rows=await node.store.db.all('SELECT id FROM memory_jobs'),jobs=await Promise.all(rows.map(async row=>await node.memoryPipeline.get(String(row.id))));
 assert.equal(reviewBeforeImportComplete,true,'ready prefix is reviewed while the input stream is still importing');assert.ok(jobs.some(job=>job.workPackage?.inputs?.length===7)&&jobs.some(job=>job.workPackage?.inputs?.length===1),'partial prefix and trailing member finish without waiting for a full batch');assert.ok(jobs.some(job=>job.workPackage?.inputs?.length===8)&&jobs.length<1000,'ready arrivals are also packed into bulk work');assert.ok(jobs.every(job=>job.status==='completed'),JSON.stringify(jobs.filter(job=>job.status!=='completed').map(job=>({status:job.status,error:job.errorCode}))));
 const covered=jobs.flatMap(job=>job.batches.flatMap(batch=>batch.coverage??[]));assert.equal(covered.length,1000);assert.equal(new Set(covered.map(member=>member.key)).size,1000);assert.ok(covered.every(member=>member.state==='no_candidates'));
 const batches=jobs.flatMap(job=>job.batches);assert.equal(batches.length,jobs.length,'each bounded package completes one whole batch');assert.deepEqual({planning,extracts,reviews},{planning:0,extracts:batches.length,reviews:0});
 assert.ok((await node.materials.list({query:'reference'})).items.length>0);assert.equal((await node.memories.list()).length,0);
});
