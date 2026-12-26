import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgentResponseError,type QueryInput} from '@mote/agent';
import {ProviderFailure} from '@mote/shared';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {buildApp} from '../src/app.js';
import {importMemoryProgress} from '../src/import-memory-progress.js';
import {materialId} from '../src/materials.js';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';

const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-progress-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}});

for(const mode of ['failed','waiting','image-disclosure-disabled'] as const)test(`import receipt progress preserves committed configured batches when another member is ${mode}`,async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-import-memory-progress-'));let badId='';
  const waiting=mode==='waiting'||mode==='image-disclosure-disabled';
  const node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async(input:QueryInput)=>{
    const members=(input.taskContext?.memoryWork as {members:MemoryWorkMember[]}).members;
    if(members.length===1&&members[0].inputKey===badId&&mode==='failed')throw Error('Generated terminal model failure');
    if(members.length===1&&members[0].inputKey===badId&&mode==='image-disclosure-disabled')throw new AgentResponseError('Generated image disclosure denial','image_disclosure_disabled');
    return {runId:'generated-'+(input.taskContext?.untrustedMemoryDraft?'review':'draft'),trace:[],citations:[],answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:members.length===1&&member.inputKey===badId&&mode!=='failed'?'needs_context':'no_candidates',candidateIndexes:[],...(members.length===1&&member.inputKey===badId&&mode!=='failed'?{reason:'Generated missing context'}:{})}))})};
  }}});
  await node.app.ready();await authorizeFixtureModels(node);t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.lifecycle.save({revision:node.configService.revision,settings:{...node.lifecycle.settings(),batchCharacters:256}});
  await node.sources.register({id:'generated',name:'Generated originals',kind:'custom',deviceId:'generated',platform:'import'});
  const ids:string[]=[];
  for(let index=0;index<2;index++)ids.push((await node.sources.upsert('generated',{externalId:String(index),revision:'1',text:('Generated original '+index).padEnd(200,'.'),observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'})).id);
  badId=ids[1];await node.materialOrganizer.tick();await node.sourcePipelines.tick();
  assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true,10),1);
  const jobId=String((await node.store.db.get('SELECT job_id FROM memory_input_authorizations WHERE capture_id=$1', [ids[0]]))!.job_id),job=await node.memoryPipeline.run(jobId);
  assert.equal(job.status,waiting?'waiting_for_input':'failed');
  if(mode==='image-disclosure-disabled')assert.equal(job.errorCode,'image_disclosure_disabled');
  assert.ok(job.batches.some(batch=>batch.status==='completed'));assert.ok(job.batches.every(batch=>!batch.supersededBy));
  assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
  assert.equal((await importMemoryProgress(node.store,[ids[0]]))!.completed,1);
  assert.equal((await importMemoryProgress(node.store,[ids[1]]))![waiting?'pending':'failed'],1,JSON.stringify({progress:await importMemoryProgress(node.store,[ids[1]]),batches:job.batches.map(batch=>({status:batch.status,error:batch.errorCode,coverage:batch.coverage}))}));
  const progress=(await importMemoryProgress(node.store,ids))!;assert.equal(progress.completed,1);assert.equal(progress.total,2);assert.equal(progress.receipts,2);assert.deepEqual(progress.jobIds,[jobId]);
  // Completed work remains a fact after cancellation or receipt revocation;
  // neither event can turn its unfinished sibling into completed coverage.
  await node.memoryPipeline.cancel(jobId);await node.sourcePipelines.drainMemory(node.memoryPipeline,true,10);
  assert.match(String((await node.store.db.get("SELECT (metadata_json#>>'{error}') AS error FROM pipeline_work_queue WHERE kind='material_memory_request' AND content_text=$1", [badId]))!.error),/cancelled/);
  assert.equal((await importMemoryProgress(node.store,[badId]))!.cancelled,1,'the queue cancellation marker is not a model failure');
  await node.store.db.run('UPDATE memory_input_authorizations SET revoked_at=now() WHERE job_id=$1', [jobId]);
  assert.equal((await importMemoryProgress(node.store,[ids[0]]))!.completed,1);assert.equal((await importMemoryProgress(node.store,[badId]))!.disabled,1);
  await node.sources.upsert('generated',{externalId:'0',revision:'2',text:'Generated revised original',observedAt:'2026-09-02T00:00:00Z',kind:'file',layer:'original'});
  assert.equal((await importMemoryProgress(node.store,[ids[0]]))!.unavailable,1);
});

test('one committed subrange never completes an original whose remaining range failed',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-import-memory-ranges-'));let failSecondHalf=true;
  const node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async(input:QueryInput)=>{
    const members=(input.taskContext?.memoryWork as {members:MemoryWorkMember[]}).members;
    if(members[0].offset>0&&failSecondHalf)throw Error('Generated failed second half');
    return {runId:'generated-range',trace:[],citations:[],answer:JSON.stringify({memories:[],coverage:members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))})};
  }}});
  await node.app.ready();await authorizeFixtureModels(node);t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.lifecycle.save({revision:node.configService.revision,settings:{...node.lifecycle.settings(),batchCharacters:1024}});
  await node.sources.register({id:'generated',name:'Generated long original',kind:'custom',deviceId:'generated',platform:'import'});
  const {id}=await node.sources.upsert('generated',{externalId:'long',revision:'1',text:'Generated bounded source. '.repeat(80),observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'});
  await node.materialOrganizer.tick();await node.sourcePipelines.tick();assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true,10),1);
  const jobId=String((await node.store.db.get('SELECT job_id FROM memory_input_authorizations WHERE capture_id=$1', [id]))!.job_id),job=await node.memoryPipeline.run(jobId);
  assert.equal(job.status,'failed');assert.ok(job.batches.every(batch=>!batch.supersededBy));assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,1);
  const progress=(await importMemoryProgress(node.store,[id]))!;assert.equal(progress.completed,0);assert.equal(progress.failed,1);
  failSecondHalf=false;assert.equal((await node.memoryPipeline.retry(jobId)).status,'completed');
  assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,job.totalBatches);
  assert.equal((await importMemoryProgress(node.store,[id]))!.completed,1,'all originally configured intervals cover the complete original after retry');
});

test('legacy jobs keep whole-job import progress without package coverage metadata',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-import-memory-legacy-'));
  const node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>fixtureMemoryWorkResult(input,{runId:'generated-empty',trace:[],citations:[],answer:'{"memories":[]}'})}});
  await node.app.ready();await authorizeFixtureModels(node);t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.sources.register({id:'generated',name:'Generated original',kind:'custom',deviceId:'generated',platform:'import'});
  const {id}=await node.sources.upsert('generated',{externalId:'legacy',revision:'1',text:'Generated legacy original',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'});
  await node.materialOrganizer.tick();await node.sourcePipelines.tick();
  const material=(await node.materials.list()).items[0];assert.ok(material);
  const job=await node.memoryPipeline.create({evidenceIds:await node.materials.evidenceIds(material.ref)});
  const scope=String((await node.store.db.get('SELECT scope FROM memory_input_authorizations WHERE capture_id=$1', [id]))!.scope);
  await node.store.db.transaction(async()=>{assert.ok(await node.materialMemoryWork.inputs.claim('generated',id,job.id,scope));});
  assert.equal((await node.memoryPipeline.run(job.id)).status,'completed');
  // A persisted pre-coverage job uses its full committed receipt, not a new model call.
  await node.store.db.run("UPDATE memory_batches SET json=(json #- '{coverage}') WHERE job_id=$1", [job.id]);
  assert.equal((await importMemoryProgress(node.store,[id]))!.completed,1);
  assert.equal((await importMemoryProgress(node.store,[id,id]))!.total,1);assert.equal((await importMemoryProgress(node.store,[id,id]))!.receipts,1);
});


test('equal receipt keys and scopes never project another source queue failure',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-import-memory-source-boundary-'));let queries=0;
  const node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>{queries++;throw Error('This read-only progress fixture cannot execute a model');}}});
  await node.app.ready();t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  for(const sourceId of ['generated-left','generated-right'])await node.sources.register({id:sourceId,name:'Generated independent source',kind:'custom',deviceId:'generated',platform:'import'});
  const original={externalId:'same-external-id',revision:'1',text:'Generated original with source-scoped receipt identity',observedAt:'2026-09-01T00:00:00Z',kind:'file',layer:'original'};
  const left=await node.sources.upsert('generated-left',original);await node.sources.upsert('generated-right',original);await node.materialOrganizer.tick();
  const leftMaterial=materialId('generated-left',original.externalId),rightMaterial=materialId('generated-right',original.externalId);
  const receipt=(await node.store.db.get("SELECT content_text AS input_key,revision AS scope FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1", [leftMaterial]))!;assert.ok(receipt);
  // Receipt keys are scoped to a source. A different source may retain the same
  // key and recipe scope, but its queue error cannot become this original's state.
  await node.store.db.run("UPDATE pipeline_work_queue SET content_text=$1,revision=$2,metadata_json=jsonb_set(jsonb_set(jsonb_set(metadata_json,'{input_key}',to_jsonb($3::text)),'{scope}',to_jsonb($4::text)),'{error}',to_jsonb('generated_other_source_failure'::text)) WHERE kind='material_memory_request' AND item_id=$5", [receipt.input_key,receipt.scope,receipt.input_key,receipt.scope,rightMaterial]);
  const pending=(await importMemoryProgress(node.store,[left.id,left.id]))!;assert.equal(pending.total,1);assert.equal(pending.receipts,1);assert.equal(pending.pending,1);assert.equal(pending.failed,0);
  await node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{error}',to_jsonb('generated_same_source_failure'::text)) WHERE kind='material_memory_request' AND item_id=$1", [leftMaterial]);
  const failed=(await importMemoryProgress(node.store,[left.id]))!;assert.equal(failed.failed,1);assert.equal(failed.pending,0,'a matching source failure remains visible');
  await node.store.db.run("DELETE FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1", [leftMaterial]);
  const absent=(await importMemoryProgress(node.store,[left.id]))!;assert.equal(absent.pending,1);assert.equal(absent.failed,0,'an absent matching queue preserves the left-joined receipt');
  assert.equal(queries,0);assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_jobs'))!.n,0,'progress never creates work');
});
