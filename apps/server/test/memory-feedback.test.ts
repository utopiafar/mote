import {testScope} from './fixtures/plugin-scope.js';
import {fixtureMemoryCapacity} from './fixtures/memory-planning.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {Operations} from '../src/operations.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MemoryStore} from '../src/memory.js';
import {MaterialMemoryWork} from '../src/material-memory-work.js';
import {MemoryPipeline,type MemoryPipelineQuery} from '../src/memory-pipeline.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {DelegationRuntime} from '../src/delegation-runtime.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';
import {reviewMemory} from '../src/memory-review.js';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';
import {MemoryPhaseOutputs} from '../src/memory-phase-outputs.js';

type ModelWork={members:MemoryWorkMember[];contextMembers?:MemoryWorkMember[]};
const modelWork=(input:Pick<QueryInput,'taskContext'>)=>input.taskContext!.memoryWork as ModelWork;
type FixtureMode='resolved'|'unresolved'|'outside'|'context-candidate';
const observedAt='2026-09-01T00:00:00Z';

async function fixture(t:TestContext,mode:FixtureMode='resolved',targets=1){
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-feedback-'));
 const extraction:MemoryPipelineQuery[]=[],reviews:QueryInput[]=[];
 let activeModels=0,maxActiveModels=0,backgroundId='',outsideId='',failNextApply=false;
 let store!:Store,sources!:SourceStore,materials!:MaterialStore,memories!:MemoryStore,engine!:ExecutionEngine,work!:MaterialMemoryWork,sourcePipelines!:SourcePipelineRuntime,pipeline!:MemoryPipeline;
 const runModel=async<T>(action:()=>Promise<T>|T)=>{activeModels++;maxActiveModels=Math.max(maxActiveModels,activeModels);try{return await action();}finally{activeModels--;}};
 const output=(input:Pick<QueryInput,'taskContext'>,runId:string):QueryResult=>{
  const current=modelWork(input),hasContext=Boolean(current.contextMembers?.length),needs=current.members.some(member=>member.id!==backgroundId)&&(mode==='unresolved'||mode==='outside'||!hasContext);
  const coverage=current.members.map(member=>({key:member.key,state:needs?'needs_context':'no_candidates',candidateIndexes:[],...(needs?{reason:'Generated target requires the separately authorized background.',contextRefs:[mode==='outside'?'capture:'+outsideId:backgroundId]}:{})}));
  const memories=mode==='context-candidate'&&hasContext?[{title:'Generated background preference',statement:`The owner prefers a blue bowl [${backgroundId}]`,uncertainty:'Synthetic fixture only',admission:{layer:'memory',reason:'Explicit generated preference',scope:'Fixture only',attribution:'user'},evidenceIds:[backgroundId],evidence:[{id:backgroundId,quote:'I prefer a blue bowl.'}]}]:[];
  return {runId,trace:[],citations:memories.length?[{id:backgroundId,capturedAt:observedAt,appName:'Generated',excerpt:'I prefer a blue bowl.'}]:[],answer:JSON.stringify({memories,coverage,...fixtureMemoryCapacity(input)})};
 };
 const attach=async()=>{
  store=new Store(directory);sources=new SourceStore(store);materials=new MaterialStore(store);
  memories=new MemoryStore(store,ids=>[...store.evidence(ids),...materials.evidence(ids)],id=>store.isCurrentEvidence(id)||materials.isCurrentEvidence(id));
  engine=new ExecutionEngine(store);work=new MaterialMemoryWork(store,materials);
  sourcePipelines=new SourcePipelineRuntime(store,materials,[],testScope(t),engine,work);await sourcePipelines.ready;
  pipeline=new MemoryPipeline({store,memories,executor:engine,concurrency:()=>1,batchCharacters:256,requireAdmission:true,admission:{automaticAllowed:job=>work.authorized(job),materialInput:(ref,required)=>materials.input(ref,required),materialRequirements:()=>['material'],materialAllowedForMemory:()=>true},models:{configured:()=>true,model:()=> 'generated'},phases:{query:input=>runModel(()=>{extraction.push(input);return output(input,'generated-extraction-'+extraction.length);}),review:(input,draft)=>reviewMemory(input,draft,next=>runModel(()=>{reviews.push(next);return output(next,'generated-review-'+reviews.length);}))}});
  const enqueue=engine.enqueue.bind(engine);
  engine.enqueue=(operationId,kind,input,options)=>{
   if(failNextApply&&kind==='memory.batch'&&Number(store.db.prepare("SELECT json_extract(json,'$.replanRound') round FROM memory_batches WHERE id=?").get(String(input.batchId))?.round)>0){failNextApply=false;throw new Error('Generated interruption before feedback children are committed');}
   return enqueue(operationId,kind,input,options);
  };
 };
 const detach=async()=>{await engine.close();await pipeline.close();await sourcePipelines.close();store.close();};
 await attach();
 sources.register({id:'generated',name:'Generated fixture originals',kind:'custom',deviceId:'generated',platform:'import'});
 for(let index=0;index<=targets+1;index++){
  const outside=index===targets+1,text=index===0?'Wholly synthetic. I prefer a blue bowl. '.padEnd(240,'x'):('Wholly synthetic target '+index+'. Refers to a separately authorized earlier plan.').padEnd(100,'x');
  const original=await sources.upsert('generated',{externalId:String(index),revision:'1',text,observedAt,kind:'file',layer:'original'});
  const material=materials.publish({id:materialId('generated',String(index)),kind:'mote.file',schemaVersion:1,title:'Generated original '+index,origin:{sourceId:'generated',externalId:String(index)},blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:[original.id]}],members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  const ids=materials.input(material.ref,['material'])!.evidenceIds;
  if(index===0)backgroundId=ids[0];if(outside){outsideId=ids[0];continue;}
  store.db.exec('BEGIN IMMEDIATE');work.inputs.receive({sourceId:'generated',inputKey:'raw-'+index});store.db.exec('COMMIT');work.observe(material.id,['material'],{inputKey:'raw-'+index,change:'source'});
 }
 t.after(async()=>{await detach();rmSync(directory,{recursive:true,force:true});});
 return {get store(){return store;},get engine(){return engine;},get pipeline(){return pipeline;},get memories(){return memories;},extraction,reviews,get backgroundId(){return backgroundId;},get outsideId(){return outsideId;},counts:()=>({extraction:extraction.length,reviews:reviews.length,maxActiveModels}),
  async start(){assert.equal(await sourcePipelines.drainMemory(pipeline,true),1);const job=pipeline.list()[0];assert.ok(job);return pipeline.run(job.id);},
  interruptNextApply(){failNextApply=true;},
  async restart(){await detach();await attach();},
  phaseCheckpoints(batchId:string){const outputs=new MemoryPhaseOutputs(store,engine);return store.db.prepare('SELECT step_id,phase,input_hash,output_hash FROM memory_phase_outputs WHERE batch_id=? ORDER BY phase').all(batchId).map(row=>({...row,state:engine.get(String(row.step_id))!.state,output:outputs.read<any>(String(row.step_id),String(row.input_hash))}));},
  checkpoints(){return store.db.prepare('SELECT key,evidence_id FROM memory_checkpoints ORDER BY key').all();},
 };
}

test('deterministic feedback regroups unfinished targets and reads authorized completed background without extra planning models',{timeout:20000},async t=>{
 const f=await fixture(t,'resolved',2),done=await f.start();
 assert.equal(done.status,'completed');assert.deepEqual(f.counts(),{extraction:3,reviews:3,maxActiveModels:1});
 const background=done.batches.find(batch=>!batch.supersededBy&&batch.coverage?.some(member=>member.id===f.backgroundId));assert.equal(background?.attempts,1);
 const parent=done.batches.find(batch=>batch.supersededBy);assert.equal(parent?.supersededBy?.length,1);
 const children=done.batches.filter(batch=>batch.replanRound===1);assert.equal(children.length,1);
 assert.equal(children[0].coverage?.length,2);assert.ok(children[0].coverage!.every(member=>member.id!==f.backgroundId));assert.equal(children[0].contextRanges?.length,1);assert.equal(children[0].contextRanges![0].id,f.backgroundId);assert.ok(children[0].reviewReceipt?.reviewRunId);
 const withBackground=f.extraction.filter(input=>Boolean(modelWork(input).contextMembers?.length));assert.equal(withBackground.length,1);
 assert.equal(withBackground[0].evidenceRanges.length,3);assert.equal(modelWork(withBackground[0]).members.length,2);assert.equal(modelWork(withBackground[0]).contextMembers?.length,1);
 const reviewed=f.reviews.find(review=>review.traceContext?.batchId===withBackground[0].traceContext?.batchId);assert.deepEqual(reviewed?.evidenceRanges,withBackground[0].evidenceRanges);
 assert.equal(f.checkpoints().length,3);assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_input_authorizations WHERE job_id=?').get(done.id)!.n,3);
 const checkpointSnapshot=f.checkpoints(),counts=f.counts();await f.pipeline.run(done.id);assert.deepEqual(f.counts(),counts);assert.deepEqual(f.checkpoints(),checkpointSnapshot);
});

test('unresolved feedback stops once no new authorized context exists without repeating identical pairs',{timeout:20000},async t=>{
 const f=await fixture(t,'unresolved'),done=await f.start();
 assert.equal(done.status,'waiting_for_input');assert.equal(done.errorCode,'memory_context_required');
 const target=done.batches.find(batch=>!batch.supersededBy&&batch.replanRound===1);assert.equal(target?.coverage?.[0].state,'needs_context');assert.equal(target?.errorCode,'memory_context_required');
 assert.equal(f.checkpoints().length,1);assert.equal(f.checkpoints()[0].evidence_id,f.backgroundId);assert.equal(f.extraction.filter(input=>modelWork(input).members.some(member=>member.id===f.backgroundId)).length,1);
 const counts=f.counts(),checkpoints=f.checkpoints();await f.pipeline.run(done.id);await f.pipeline.retry(done.id);assert.deepEqual(f.counts(),counts);assert.deepEqual(f.checkpoints(),checkpoints);
});

test('outside background references wait for input without granting or reading another original',{timeout:20000},async t=>{
 const f=await fixture(t,'outside'),done=await f.start();
 assert.equal(done.status,'waiting_for_input');assert.equal(done.errorCode,'memory_context_required');assert.equal(done.batches.filter(batch=>batch.replanRound).length,0);
 const unresolved=done.batches.find(batch=>batch.coverage?.some(member=>member.state==='needs_context'));assert.deepEqual(unresolved?.coverage?.[0].contextRefs,['capture:'+f.outsideId]);
 assert.ok([...f.extraction,...f.reviews].every(input=>!input.evidenceIds?.includes(f.outsideId)));assert.equal(f.checkpoints().length,1);assert.equal(f.memories.list().length,0);
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_input_authorizations').get()!.n,2,'feedback cannot mint an authorization for the third original');
 const counts=f.counts(),checkpoints=f.checkpoints();await f.restart();assert.equal(f.pipeline.get(done.id).status,'waiting_for_input');assert.equal(f.pipeline.get(done.id).errorCode,'memory_context_required');assert.deepEqual(f.counts(),counts);assert.deepEqual(f.checkpoints(),checkpoints);
});

test('background-only candidates cannot be committed as new target memories',{timeout:20000},async t=>{
 const f=await fixture(t,'context-candidate'),done=await f.start();
 assert.equal(done.status,'failed');assert.ok(f.extraction.some(input=>Boolean(modelWork(input).contextMembers?.length)));assert.equal(f.memories.list().length,0);assert.equal(f.checkpoints().length,1);assert.equal(f.checkpoints()[0].evidence_id,f.backgroundId);
});

test('a restart preserves extraction and review phase checkpoints across an atomic feedback handoff interruption',{timeout:20000},async t=>{
 const f=await fixture(t);f.interruptNextApply();const interrupted=await f.start();
 assert.equal(interrupted.status,'failed');assert.equal(f.checkpoints().length,1);assert.equal(interrupted.batches.filter(batch=>batch.replanRound).length,0,'partial child inserts must roll back');
 assert.deepEqual(f.counts(),{extraction:2,reviews:2,maxActiveModels:1});
 const failedParent=interrupted.batches.find(batch=>batch.status==='failed')!;assert.equal(failedParent.reviewReceipt,undefined);assert.equal(failedParent.evaluation?.workContract,'range-evaluation@1');
 const phases=f.phaseCheckpoints(failedParent.id);assert.deepEqual(phases.map(row=>[row.phase,row.state]),[['extract','succeeded'],['review','succeeded']]);
 assert.equal(phases[0].output.draftOrigin,'mote');
 assert.equal(phases[1].output.reviewReceipt.decision,'independent');assert.equal(phases[1].output.reviewReceipt.reviewRunId,phases[1].output.result.runId);
 const checkpoints=f.checkpoints();await f.restart();assert.deepEqual(f.phaseCheckpoints(failedParent.id),phases,'restart retains exact extraction, independent verdict and private checkpoint hashes');
 const done=await f.pipeline.retry(interrupted.id);
 assert.equal(done.status,'completed');assert.equal(f.checkpoints().length,2);assert.deepEqual(f.checkpoints().filter(row=>row.evidence_id===f.backgroundId),checkpoints);
 assert.equal(done.batches.filter(batch=>batch.replanRound===1).length,1);
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_input_authorizations WHERE job_id=?').get(done.id)!.n,2);
 assert.deepEqual(f.phaseCheckpoints(failedParent.id),phases,'feedback handoff does not replace successful phase checkpoints');
 assert.deepEqual(f.counts(),{extraction:3,reviews:3,maxActiveModels:1},'the committed extraction and independent review are reused; only the new feedback child calls models');
});

test('opening an upgraded vault idempotently retires legacy drafts, feedback plans, and memory delegation rows without losing memory jobs',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-upgrade-'));
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const sentinel='GENERATED_PRIVATE_LEGACY_DRAFT_SENTINEL_98765';
 const store=new Store(directory),sources=new SourceStore(store),memories=new MemoryStore(store),engine=new ExecutionEngine(store),delegation=new DelegationRuntime(store,engine,{autoPump:false});
 sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const record=await sources.upsert('generated',{externalId:'one',revision:'1',observedAt,title:'Generated',kind:'file',layer:'original',text:'Generated upgrade original.'});
 const initial=new MemoryPipeline({store,memories,executor:engine,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:'r1'})}});
 const job=initial.create({evidenceIds:[record.id]});
 await initial.close();
 // Seed legacy epoch-7 staging tables, triggers, blocked coordinators, semantic stop, and observer membership.
 store.db.exec(`
  CREATE TABLE memory_extraction_drafts(batch_id TEXT PRIMARY KEY REFERENCES memory_batches(id) ON DELETE CASCADE,input_hash TEXT NOT NULL,json TEXT NOT NULL,created_at INTEGER NOT NULL,shared INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX memory_drafts_shared ON memory_extraction_drafts(input_hash) WHERE shared=1;
  CREATE TRIGGER memory_draft_batch_terminal AFTER UPDATE OF json ON memory_batches BEGIN DELETE FROM memory_extraction_drafts WHERE batch_id=new.id; END;
  CREATE TABLE memory_feedback_plans(work_id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES memory_jobs(id) ON DELETE CASCADE,batch_id TEXT NOT NULL,round INTEGER NOT NULL);
  CREATE INDEX memory_feedback_jobs ON memory_feedback_plans(job_id,work_id);
  INSERT INTO memory_extraction_drafts VALUES('${job.batches[0].id}','h','{"answer":"${sentinel}"}',1,0);
  INSERT INTO memory_feedback_plans VALUES('legacy-fb','${job.id}','${job.batches[0].id}',1);
 `);
 store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
 assert.ok(readFileSync(join(directory,'mote.sqlite')).includes(sentinel),'legacy draft sentinel is present in SQLite pages before retirement');
 store.db.prepare('INSERT INTO delegation_works(id,json) VALUES(?,?)').run('legacy-plan',JSON.stringify({id:'legacy-plan',operationId:'legacy-plan',profileId:'memory.plan',goal:'legacy',status:'blocked',createdAt:observedAt,updatedAt:observedAt,revision:1,requestHash:'h',scope:{},allowedCapabilities:['memory.package'],evidenceRevision:0,units:[],events:[]}));
 store.db.prepare('INSERT INTO delegation_units(id,work_id,json) VALUES(?,?,?)').run('legacy-plan:unit:0','legacy-plan',JSON.stringify({id:'legacy-plan:unit:0',workId:'legacy-plan',stepId:'memory-package-status:'+job.id,capabilityId:'memory.package',capabilityVersion:'1',title:'legacy',goal:'legacy',input:{},status:'blocked',external:true}));
 store.db.prepare('INSERT INTO delegation_works(id,json) VALUES(?,?)').run('legacy-fb',JSON.stringify({id:'legacy-fb',operationId:'legacy-fb',profileId:'memory.feedback',goal:'legacy stop',status:'blocked',createdAt:observedAt,updatedAt:observedAt,revision:1,requestHash:'h2',scope:{},allowedCapabilities:['memory.feedback-stop'],evidenceRevision:0,units:[],events:[]}));
 store.db.prepare('INSERT INTO delegation_units(id,work_id,json) VALUES(?,?,?)').run('legacy-fb:unit:stop','legacy-fb',JSON.stringify({id:'legacy-fb:unit:stop',workId:'legacy-fb',stepId:'legacy-fb:unit:stop',capabilityId:'memory.feedback-stop',capabilityVersion:'1',title:'stop',goal:'stop',input:{reason:'outside'},status:'blocked',external:true}));
 const now=Date.now(),observerId='memory-package-status:'+job.id,coordId='legacy-plan:coordinator:1',stopStepId='legacy-fb:unit:stop';
 store.db.prepare("INSERT INTO execution_steps(id,operation_id,kind,pool,state,input,attempts,available_at,created_at,updated_at) VALUES(?,?,?,'memory.package-status','waiting',?,0,0,?,?)").run(observerId,'memory:'+job.id,'memory.package-status',JSON.stringify({jobId:job.id,workId:'legacy-plan',unitId:'legacy-plan:unit:0'}),now,now);
 store.db.prepare("INSERT INTO execution_steps(id,operation_id,kind,pool,state,input,attempts,available_at,created_at,updated_at) VALUES(?,?,?,'delegation.coordinator','blocked',?,1,0,?,?)").run(coordId,'legacy-plan','delegation.coordinator.memory.plan',JSON.stringify({workId:'legacy-plan',revision:1}),now,now);
 store.db.prepare("INSERT INTO execution_steps(id,operation_id,kind,pool,state,input,attempts,available_at,created_at,updated_at) VALUES(?,?,?,'delegation.unit','blocked',?,0,0,?,?)").run(stopStepId,'legacy-fb','delegation.unit.memory.feedback-stop',JSON.stringify({unitId:stopStepId}),now,now);
 // Attach the observer step to both the real Memory job operation and the legacy parent operation.
 store.db.prepare("INSERT OR REPLACE INTO execution_operation_steps(operation_id,step_id,slot,generation,active,optional) VALUES(?,?,NULL,NULL,1,0)").run('memory:'+job.id,observerId);
 store.db.prepare("INSERT OR REPLACE INTO execution_operation_steps(operation_id,step_id,slot,generation,active,optional) VALUES(?,?,NULL,NULL,1,0)").run('legacy-plan',observerId);
 const upgraded=new MemoryPipeline({store,memories,executor:engine,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:'r2'})}});
 t.after(async()=>{await upgraded.close();await delegation.close();await engine.close();store.close();});
 assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('memory_extraction_drafts','memory_feedback_plans','memory_drafts_shared','memory_feedback_jobs','memory_draft_batch_terminal')").get(),undefined);
 assert.equal(Number((store.db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}).secure_delete),0,'secure_delete is restored after retirement');
 store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
 assert.equal(readFileSync(join(directory,'mote.sqlite')).includes(sentinel),false,'secure_delete zeroes retired private draft pages on disk');
 assert.equal(JSON.parse(String(store.db.prepare('SELECT json FROM delegation_works WHERE id=?').get('legacy-plan')!.json)).status,'cancelled');
 assert.equal(JSON.parse(String(store.db.prepare('SELECT json FROM delegation_units WHERE id=?').get('legacy-plan:unit:0')!.json)).status,'cancelled');
 assert.equal(JSON.parse(String(store.db.prepare('SELECT json FROM delegation_works WHERE id=?').get('legacy-fb')!.json)).status,'failed','semantic feedback stops retain a terminal non-cancelled parent so delegation.tick preserves the stop step');
 assert.equal(JSON.parse(String(store.db.prepare('SELECT json FROM delegation_units WHERE id=?').get('legacy-fb:unit:stop')!.json)).status,'blocked','intentional semantic feedback stops keep their blocked record');
 assert.equal(engine.get(observerId)?.state,'cancelled');
 assert.equal(engine.get(coordId)?.state,'cancelled');
 assert.equal(engine.get(stopStepId)?.state,'blocked');
 await delegation.tick();
 assert.equal(JSON.parse(String(store.db.prepare('SELECT json FROM delegation_works WHERE id=?').get('legacy-fb')!.json)).status,'failed');
 assert.equal(JSON.parse(String(store.db.prepare('SELECT json FROM delegation_units WHERE id=?').get('legacy-fb:unit:stop')!.json)).status,'blocked');
 assert.equal(engine.get(stopStepId)?.state,'blocked','subsequent delegation.tick preserves the blocked semantic stop step');
 assert.equal(store.db.prepare('SELECT active FROM execution_operation_steps WHERE operation_id=? AND step_id=?').get('memory:'+job.id,observerId)?.active,0,'observer membership is deactivated on the surviving real Memory job operation');
 assert.equal(store.db.prepare('SELECT active FROM execution_operation_steps WHERE operation_id=? AND step_id=?').get('legacy-plan',observerId)?.active,1,'legacy parent history membership is preserved');
 assert.equal(upgraded.get(job.id).status,'queued','retiring legacy delegation state never cancels or deletes real memory jobs');
 const completed=await upgraded.run(job.id);
 assert.equal(completed.status,'completed');
 assert.equal(new Operations(store).detail('memory:'+job.id).operation.state,'succeeded','retired observer steps never mark a completed Memory job operation as cancelled');
});
