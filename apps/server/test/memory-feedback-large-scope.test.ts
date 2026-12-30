import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import type {QueryInput} from '@mote/agent';
import type {ContentHash,QueryResult} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {materialId} from '../src/materials.js';
import {sha256} from '../src/evidence-store.js';
import {resolveMemoryFeedbackPlan,validMemoryFeedbackGroup,validMemoryFeedbackPlan,type MemoryFeedbackRequest} from '../src/memory-feedback.js';
import {readMemoryWorkCoverage,type MemoryWorkMember} from '../src/memory-work-contract.js';
import {MemoryOutputValidationError} from '../src/memory.js';

const at='2026-10-13T00:00:00Z';
const member=(index:number):MemoryWorkMember=>{const key=sha256('generated-range-'+index);return {key,anchorKey:key as ContentHash,id:randomUUID(),offset:0,length:30,fingerprint:sha256('generated-original-'+index),state:'pending',memoryIds:[]};};

for(const variant of ['exact','duplicate','overflow','unresolved','too large'] as const){
 test('memory repair keeps every distinct requested context reference / '+variant,()=>{
  const target=member(0),context=Array.from({length:8},(_,i)=>member(i+1)),keys=context.map(m=>m.key);
  const contextRefs=variant==='duplicate'?[...keys,keys[0]]:variant==='overflow'?[...keys,member(9).key]:
   variant==='unresolved'?[keys[0],member(9).key]:keys;
  const row={key:'T01',state:'needs_context',reason:'Compare the requested trials',contextRefs};
  const read=()=>readMemoryWorkCoverage({answer:JSON.stringify({memories:[],coverage:[row]}),citations:[],trace:[],runId:'fixture'},[target]);
  if(variant==='overflow'){
   assert.throws(read,MemoryOutputValidationError);
   return;
  }
  const {coverage}=read();
  if(variant==='too large')context[1].length=12000;
  const plan=resolveMemoryFeedbackPlan({jobId:'fixture',batchId:'batch',round:1,contextTime:at,targets:[target],
   authorized:[target,...context],requireNewContext:true,coverage});
  if(variant==='unresolved'||variant==='too large')assert.equal(plan,undefined,'a strict subset cannot stand in for the request');
  else{
   assert.deepEqual(coverage[0].contextRefs,keys);
   assert.deepEqual(plan?.groups.map(g=>[g.memberKeys,g.contextKeys]),[[[target.key],keys]]);
  }
 });
}
test('feedback keeps large exact target/context sets and partitions without a group-count quota',()=>{
 const targets=Array.from({length:80},(_,index)=>member(index)),context=Array.from({length:80},(_,index)=>member(index+80));
 const request:MemoryFeedbackRequest={jobId:'generated-job',batchId:'generated-batch',round:1,contextTime:at,targets,authorized:[...targets,...context],coverage:targets.map(target=>({key:target.key,state:'needs_context',candidateIndexes:[],contextRefs:[context.at(-1)!.key]})),requireNewContext:true};
 const input={memberKeys:targets.map(target=>target.key),contextKeys:context.map(value=>value.key),instruction:'Inspect these exact generated ranges with the authorized context.'};
 assert.equal(validMemoryFeedbackGroup(request,input),true);
 assert.equal(validMemoryFeedbackPlan(request,[{...input,id:'generated-group',goal:'Resolve the specific missing context'}]),true);
 const groups=targets.map((target,index)=>({...input,memberKeys:[target.key],contextKeys:[context[index].key],id:'generated-group-'+index,goal:'Inspect this exact target'}));
 assert.equal(validMemoryFeedbackPlan(request,groups),true,'normal submission pagination does not limit the whole plan to eight groups');
 assert.equal(validMemoryFeedbackGroup(request,{...input,contextKeys:[sha256('generated-ungranted')]}),false);
 assert.equal(validMemoryFeedbackGroup(request,{...input,memberKeys:[...input.memberKeys,input.memberKeys[0]]}),false);
 assert.equal(validMemoryFeedbackPlan(request,groups.slice(1)),false,'every target is still required exactly once');
 assert.equal(validMemoryFeedbackPlan(request,[...groups,groups[0]]),false);
 assert.equal(validMemoryFeedbackGroup({...request,history:[{batchId:'prior',targets,contextMembers:context}]},input),false,'the full catalog cannot manufacture new context from an already inspected combination');
});

test('a large reviewed needs-context batch recovers deterministically without clipping targets or grants or calling a planning model',{timeout:30000},async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'mote-large-feedback-'));
 const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-feedback-owner',tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const calls:QueryInput[]=[];let targetIds:string[]=[],contextIds:string[]=[],node!:Awaited<ReturnType<typeof buildApp>>,fixtureMaterial:{id:string;ref:string}|undefined,checkedOrganizer=false;
 const settleOrganizer=async()=>{
  for(let turn=0;turn<20;turn++){await node.materialOrganizer.tick(200);const status=await node.materialOrganizer.status();if(status.pendingChanges===0&&status.pendingSteps===0&&status.backfills.every(backfill=>backfill.complete))return status;await new Promise<void>(resolve=>setImmediate(resolve));}
  assert.fail('Generated organizer did not finish its source changes and startup backfills: '+JSON.stringify(await node.materialOrganizer.status()));
 };
 const generate=async(input:QueryInput):Promise<QueryResult>=>{
  if(input.traceContext?.phase==='extract'&&!checkedOrganizer){checkedOrganizer=true;await settleOrganizer();assert.equal((await node.materials.get(fixtureMaterial!.id))!.ref,fixtureMaterial!.ref,'a real organizer turn cannot replace the fixture head after source intake and startup backfills are drained');}
  calls.push(input);
  assert.notEqual(input.traceContext?.phase,'feedback-planning','feedback resolution does not invoke an extra planning model');
  const work=input.taskContext!.memoryWork as {members:MemoryWorkMember[];contextMembers:MemoryWorkMember[]};
  assert.equal(work.members.length,80);assert.deepEqual(new Set(work.members.map(value=>value.id)),new Set(targetIds));
  const restored=Boolean(work.contextMembers?.length);
  if(restored){assert.equal(work.contextMembers.length,80);assert.deepEqual(new Set(work.contextMembers.map(value=>value.id)),new Set(contextIds));}
  return {answer:JSON.stringify({memories:[],coverage:work.members.map((value,index)=>({key:value.key,state:restored?'no_candidates':'needs_context',candidateIndexes:[],...(restored?{}:{reason:'The generated referent is explained by a separately authorized original.',contextRefs:[contextIds[index]]})}))}),citations:[],trace:[],runId:randomUUID()};
 };
 node=await buildApp(config,{backgroundWorker:false,createModelAgent:async()=>({configured:true,close:async()=>{},query:generate})});await node.app.ready();
 t.after(async()=>{await node.app.close();await rm(dataDir,{recursive:true,force:true});});
 await node.sources.register({id:'generated-feedback-source',name:'Generated originals',kind:'custom',deviceId:'generated',platform:'import'});
 const texts=Array.from({length:160},(_,index)=>'Generated original '+index+' records an exact scoped referent.');
 const original=await node.sources.upsert('generated-feedback-source',{externalId:'original',revision:'1',observedAt:at,kind:'message',layer:'original',text:texts.join('\n')});
 // backgroundWorker:false leaves the real five-second Material producer enabled.
 // Consume original intake and startup backfills before installing the generated
 // 160-block head; otherwise a later producer turn correctly invalidates it.
 const sourceSequence=Number((await node.store.db.get('SELECT max(seq) seq FROM changes'))!.seq),organized=await settleOrganizer();
 assert.ok(organized.cursor>=sourceSequence);assert.equal(organized.stepCounts.running,0);assert.equal(organized.stepCounts.waiting,0);
 const material=await node.materials.publish({id:materialId('generated-feedback-source','original'),kind:'mote.note',schemaVersion:1,title:'Generated large dialogue',origin:{sourceId:'generated-feedback-source',externalId:'original',deviceId:'generated'},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],blocks:texts.map((text,index)=>({id:'paragraph-'+index,kind:'text',format:'plain',text,memberIds:[original.id]})),artifacts:[{key:'source-body',state:'ready',blockIds:texts.map((_,index)=>'paragraph-'+index)}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}},{expectedRevision:(await node.materials.get(materialId('generated-feedback-source','original')))!.revision});
 fixtureMaterial={id:material.id,ref:material.ref};
 const ids=(await node.materials.input(material.ref,['source-body']))!.evidenceIds;targetIds=ids.slice(0,80);contextIds=ids.slice(80);
 const job=await node.memoryPipeline.create({evidenceIds:ids,evidenceRanges:targetIds.map((id,index)=>({id,offset:0,length:texts[index].length})),contextEvidenceRanges:contextIds.map((id,index)=>({id,offset:0,length:texts[index+80].length})),recipes:[{id:'mote.personal-memory',version:'5'}]});
 assert.equal(job.totalBatches,1);assert.equal(job.authorizedChunks!.length,160);
 const done=await withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(job.id));
 assert.equal(done.status,'completed',JSON.stringify({jobId:done.id,errorCode:done.errorCode,failureReceipt:done.failureReceipt,batches:done.batches.map(batch=>({id:batch.id,status:batch.status,errorCode:batch.errorCode,failureReceipt:batch.failureReceipt}))}));
 assert.equal(calls.filter(input=>input.traceContext?.phase==='extract').length,2);assert.equal(calls.filter(input=>input.traceContext?.phase==='review').length,2);
 const restored=done.batches.filter(batch=>batch.replanRound===1);assert.equal(restored.length,1,'the deterministic context handoff does not introduce automatic subdivisions');
 assert.equal(restored[0].coverage!.length,80);assert.equal(restored[0].contextRanges!.length,80);assert.ok(restored[0].reviewReceipt);
 assert.deepEqual(new Set((await node.store.db.all('SELECT evidence_id FROM memory_checkpoints')).map(value=>String(value.evidence_id))),new Set(targetIds),'context-only reads never complete additional targets');
 assert.equal((await node.memories.list()).length,0);
 assert.equal(resolveMemoryFeedbackPlan({jobId:job.id,batchId:restored[0].id,round:1,contextTime:at,targets:[member(0)],authorized:[member(0)],coverage:[{key:member(0).key,state:'needs_context',candidateIndexes:[],contextRefs:[member(999).key]}],requireNewContext:true}),undefined,'outside context references are rejected deterministically');
});
