import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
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
  store=await openTestStore(directory);sources=new SourceStore(store);materials=new MaterialStore(store);
  memories=new MemoryStore(store,async ids=>[...await store.evidence(ids),...await materials.evidence(ids)],async id=>await store.isCurrentEvidence(id)||await materials.isCurrentEvidence(id));
  engine=new ExecutionEngine(store);work=new MaterialMemoryWork(store,materials);
  sourcePipelines=new SourcePipelineRuntime(store,materials,[],testScope(t),engine,work);await sourcePipelines.ready;
  pipeline=new MemoryPipeline({store,memories,executor:engine,concurrency:()=>1,batchCharacters:256,admission:{automaticAllowed:async job=>await work.authorized(job),materialInput:async (ref,required)=>await materials.input(ref,required),materialRequirements:()=>['material'],materialAllowedForMemory:()=>true},models:{configured:()=>true,model:()=> 'generated'},phases:{query:input=>runModel(()=>{extraction.push(input);return output(input,'generated-extraction-'+extraction.length);}),review:(input,draft)=>reviewMemory(input,draft,next=>runModel(()=>{reviews.push(next);return output(next,'generated-review-'+reviews.length);}))}});
  const enqueue=engine.enqueue.bind(engine);
  engine.enqueue=async (operationId,kind,input,options)=>{
   if(failNextApply&&kind==='memory.batch'&&Number((await store.db.get("SELECT (json#>>'{replanRound}') round FROM memory_batches WHERE id=$1", [String(input.batchId)]))?.round)>0){failNextApply=false;throw new Error('Generated interruption before feedback children are committed');}
   return await enqueue(operationId,kind,input,options);
  };
 };
 const detach=async()=>{await engine.close();await pipeline.close();await sourcePipelines.close();await store.close();};
 await attach();
 await sources.register({id:'generated',name:'Generated fixture originals',kind:'custom',deviceId:'generated',platform:'import'});
 for(let index=0;index<=targets+1;index++){
  const outside=index===targets+1,text=index===0?'Wholly synthetic. I prefer a blue bowl. '.padEnd(240,'x'):('Wholly synthetic target '+index+'. Refers to a separately authorized earlier plan.').padEnd(100,'x');
  const original=await sources.upsert('generated',{externalId:String(index),revision:'1',text,observedAt,kind:'file',layer:'original'});
  const material=await materials.publish({id:materialId('generated',String(index)),kind:'mote.file',schemaVersion:1,title:'Generated original '+index,origin:{sourceId:'generated',externalId:String(index)},blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:[original.id]}],members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  const ids=(await materials.input(material.ref,['material']))!.evidenceIds;
  if(index===0)backgroundId=ids[0];if(outside){outsideId=ids[0];continue;}
  await store.db.transaction(()=>work.inputs.receive({sourceId:'generated',inputKey:'raw-'+index}));await work.observe(material.id,['material'],{inputKey:'raw-'+index,change:'source'});
 }
 t.after(async()=>{await detach();rmSync(directory,{recursive:true,force:true});});
 return {get store(){return store;},get engine(){return engine;},get pipeline(){return pipeline;},get memories(){return memories;},extraction,reviews,get backgroundId(){return backgroundId;},get outsideId(){return outsideId;},counts:()=>({extraction:extraction.length,reviews:reviews.length,maxActiveModels}),
  async start(){assert.equal(await sourcePipelines.drainMemory(pipeline,true),1);const job=(await pipeline.list())[0];assert.ok(job);return pipeline.run(job.id);},
  interruptNextApply(){failNextApply=true;},
  async restart(){await detach();await attach();},
  async phaseCheckpoints(batchId:string){const outputs=new MemoryPhaseOutputs(store,engine);return await Promise.all((await store.db.all(`SELECT substring(id FROM 5) step_id,revision AS phase,content_text input_hash,metadata_json->>'output_hash' output_hash FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 ORDER BY revision`, [batchId])).map(async row=>({...row,state:(await engine.get(String(row.step_id)))!.state,output:await outputs.read<any>(String(row.step_id),String(row.input_hash))})));},
  async checkpoints(){return await store.db.all('SELECT key,evidence_id FROM memory_checkpoints ORDER BY key');},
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
 assert.equal((await f.checkpoints()).length,3);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_input_authorizations WHERE job_id=$1', [done.id]))!.n,3);
 const checkpointSnapshot=await f.checkpoints(),counts=f.counts();await f.pipeline.run(done.id);assert.deepEqual(f.counts(),counts);assert.deepEqual(await f.checkpoints(),checkpointSnapshot);
});

test('unresolved feedback stops once no new authorized context exists without repeating identical pairs',{timeout:20000},async t=>{
 const f=await fixture(t,'unresolved'),done=await f.start();
 assert.equal(done.status,'waiting_for_input');assert.equal(done.errorCode,'memory_context_required');
 const target=done.batches.find(batch=>!batch.supersededBy&&batch.replanRound===1);assert.equal(target?.coverage?.[0].state,'needs_context');assert.equal(target?.errorCode,'memory_context_required');
 assert.equal((await f.checkpoints()).length,1);assert.equal((await f.checkpoints())[0].evidence_id,f.backgroundId);assert.equal(f.extraction.filter(input=>modelWork(input).members.some(member=>member.id===f.backgroundId)).length,1);
 const counts=f.counts(),checkpoints=await f.checkpoints();await f.pipeline.run(done.id);await f.pipeline.retry(done.id);assert.deepEqual(f.counts(),counts);assert.deepEqual(await f.checkpoints(),checkpoints);
});

test('outside background references wait for input without granting or reading another original',{timeout:20000},async t=>{
 const f=await fixture(t,'outside'),done=await f.start();
 assert.equal(done.status,'waiting_for_input');assert.equal(done.errorCode,'memory_context_required');assert.equal(done.batches.filter(batch=>batch.replanRound).length,0);
 const unresolved=done.batches.find(batch=>batch.coverage?.some(member=>member.state==='needs_context'));assert.deepEqual(unresolved?.coverage?.[0].contextRefs,['capture:'+f.outsideId]);
 assert.ok([...f.extraction,...f.reviews].every(input=>!input.evidenceIds?.includes(f.outsideId)));assert.equal((await f.checkpoints()).length,1);assert.equal((await f.memories.list()).length,0);
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_input_authorizations'))!.n,2,'feedback cannot mint an authorization for the third original');
 const counts=f.counts(),checkpoints=await f.checkpoints();await f.restart();assert.equal((await f.pipeline.get(done.id)).status,'waiting_for_input');assert.equal((await f.pipeline.get(done.id)).errorCode,'memory_context_required');assert.deepEqual(f.counts(),counts);assert.deepEqual(await f.checkpoints(),checkpoints);
});

test('background-only candidates cannot be committed as new target memories',{timeout:20000},async t=>{
 const f=await fixture(t,'context-candidate'),done=await f.start();
 assert.equal(done.status,'failed');assert.ok(f.extraction.some(input=>Boolean(modelWork(input).contextMembers?.length)));assert.equal((await f.memories.list()).length,0);assert.equal((await f.checkpoints()).length,1);assert.equal((await f.checkpoints())[0].evidence_id,f.backgroundId);
});

test('a restart preserves extraction and review phase checkpoints across an atomic feedback handoff interruption',{timeout:20000},async t=>{
 const f=await fixture(t);f.interruptNextApply();const interrupted=await f.start();
 assert.equal(interrupted.status,'failed');assert.equal((await f.checkpoints()).length,1);assert.equal(interrupted.batches.filter(batch=>batch.replanRound).length,0,'partial child inserts must roll back');
 assert.deepEqual(f.counts(),{extraction:2,reviews:2,maxActiveModels:1});
 const failedParent=interrupted.batches.find(batch=>batch.status==='failed')!;assert.equal(failedParent.reviewReceipt,undefined);assert.equal(failedParent.evaluation?.workContract,'range-evaluation@1');
 const phases=await f.phaseCheckpoints(failedParent.id);assert.deepEqual(phases.map(row=>[row.phase,row.state]),[['extract','succeeded'],['review','succeeded']]);
 assert.equal(phases[0].output.draftOrigin,'mote');
 assert.equal(phases[1].output.reviewReceipt.decision,'independent');assert.equal(phases[1].output.reviewReceipt.reviewRunId,phases[1].output.result.runId);
 // PG retains the execution receipts after publication and erases private
 // phase bodies. Verify both receipts survive unchanged, including attempts.
 const receipts=()=>f.store.db.all('SELECT id,state,attempts,generation,input,updated_at FROM jobs WHERE id=ANY($1) ORDER BY id',[phases.map(row=>row.step_id)]);
 const committed=await receipts();assert.equal(committed.length,2);
 const checkpoints=await f.checkpoints();await f.restart();assert.deepEqual(await f.phaseCheckpoints(failedParent.id),phases,'restart retains exact extraction, independent verdict and private checkpoint hashes');
 const done=await f.pipeline.retry(interrupted.id);
 assert.equal(done.status,'completed');assert.equal((await f.checkpoints()).length,2);assert.deepEqual((await f.checkpoints()).filter(row=>row.evidence_id===f.backgroundId),checkpoints);
 assert.equal(done.batches.filter(batch=>batch.replanRound===1).length,1);
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_input_authorizations WHERE job_id=$1', [done.id]))!.n,2);
 assert.deepEqual(await receipts(),committed,'feedback handoff does not replace successful executions');
 assert.deepEqual(await f.phaseCheckpoints(failedParent.id),[],'completion erases private drafts');
 assert.deepEqual(f.counts(),{extraction:3,reviews:3,maxActiveModels:1},'the committed extraction and independent review are reused; only the new feedback child calls models');
});

// The old in-place secure-delete migration is forbidden in Epoch 8. Refusal
// must preserve the only copy of every legacy draft without exposing it.
test('a legacy draft and feedback database is refused twice without changing its bytes',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-feedback-legacy-'));
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const sentinel='GENERATED_PRIVATE_LEGACY_DRAFT_SENTINEL_98765',path=join(directory,'mote.sqlite');
 const {DatabaseSync}=await import('node:sqlite');
 const legacy=new DatabaseSync(path);
 try{legacy.exec(`
  CREATE TABLE memory_jobs(id TEXT PRIMARY KEY);
  CREATE TABLE memory_batches(id TEXT PRIMARY KEY,json TEXT);
  INSERT INTO memory_jobs VALUES('one');
  INSERT INTO memory_batches VALUES('batch','{}');
  CREATE TABLE memory_extraction_drafts(batch_id TEXT PRIMARY KEY REFERENCES memory_batches(id) ON DELETE CASCADE,input_hash TEXT NOT NULL,json TEXT NOT NULL,created_at INTEGER NOT NULL,shared INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX memory_drafts_shared ON memory_extraction_drafts(input_hash) WHERE shared=1;
  CREATE TRIGGER memory_draft_batch_terminal AFTER UPDATE OF json ON memory_batches BEGIN DELETE FROM memory_extraction_drafts WHERE batch_id=new.id; END;
  CREATE TABLE memory_feedback_plans(work_id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES memory_jobs(id) ON DELETE CASCADE,batch_id TEXT NOT NULL,round INTEGER NOT NULL);
  CREATE INDEX memory_feedback_jobs ON memory_feedback_plans(job_id,work_id);
  INSERT INTO memory_extraction_drafts VALUES('batch','h','{"answer":"${sentinel}"}',1,0);
  INSERT INTO memory_feedback_plans VALUES('legacy-fb','one','batch',1);
 `);
 }finally{legacy.close();}
 const original=readFileSync(path);
 assert.ok(original.includes(sentinel));
 for(let i=0;i<2;i++){
  await assert.rejects(Store.open(directory,{databaseUrl:''}),(error:any)=>{
   assert.equal(error.code,'MOTE_EPOCH8_SQLITE_ARCHIVE_REQUIRED');
   assert.equal(error.statusCode,409);assert.ok(!String(error).includes(sentinel));return true;
  });
  assert.deepEqual(readFileSync(path),original);
 }
});

test('recovery supersedes an orphaned phase and cancels an expired optional query without losing the real Memory job',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-feedback-recovery-'));
 const store=await openTestStore(directory),sources=new SourceStore(store),engine=new ExecutionEngine(store);
 t.after(async()=>{await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const record=await publishMemorySource(sources,'generated',{externalId:'one',revision:'1',observedAt,title:'Generated',kind:'file',layer:'original',text:'Generated upgrade original.'});
 const pipeline=()=>new MemoryPipeline({store,...memorySource(sources),executor:engine,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:'r1'})}});
 const initial=pipeline();
 const job=await initial.create({evidenceIds:[record.id]});
 await initial.close();
 const operation='memory:'+job.id,phaseId='orphan:'+job.id,queryId='expired:'+job.id;
 await store.db.run(`INSERT INTO jobs(id,operation_id,kind,input,recovery_deadline,optional) VALUES
   ($1,$2,'memory.phase',$3,0,false),($4,$2,'embedding.query.generated','{}',1,true)`,
   [phaseId,operation,{jobId:job.id,batchId:'missing-generated-batch'},queryId]);
 const upgraded=pipeline();t.after(()=>upgraded.close());
 await upgraded.initialize();await upgraded.initialize();
 assert.equal((await engine.get(phaseId))?.state,'superseded');
 assert.equal((await engine.get(phaseId))?.error,'orphaned');
 assert.equal((await upgraded.get(job.id)).status,'queued');
 await engine.tick();
 assert.equal((await engine.get(queryId))?.state,'cancelled');
 assert.equal((await store.db.get('SELECT count(*) n FROM jobs WHERE id=ANY($1) AND NOT active',[[phaseId,queryId]]))!.n,2);
 assert.equal((await upgraded.run(job.id)).status,'completed');
 assert.equal((await new Operations(store).detail(operation)).operation.state,'succeeded');
 assert.equal(await store.db.get("SELECT 1 FROM memory_phase_drafts WHERE kind='memory_phase_output'"),undefined);
 assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN ('memory_extraction_drafts','memory_feedback_plans','memory_drafts_shared','memory_feedback_jobs')"),undefined);
 assert.equal(await store.db.get("SELECT 1 FROM pg_trigger WHERE tgname='memory_draft_batch_terminal'"),undefined);
});
