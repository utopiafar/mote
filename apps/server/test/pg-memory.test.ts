import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {captureSchema,formatEvidenceRef} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {SourceStore} from '../src/sources.js';
import {memoryEventWatermark} from '../src/memory-lifecycle-events.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-memory-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  const reader=new EvidenceReader(store,new SourceStore(store));
  const memories=reader.memories;
  const original=async (text:string)=>{
    const id=randomUUID(),capturedAt='2026-09-18T00:00:00Z';
    await store.ingest(captureSchema.parse({id,capturedAt,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',durationMs:0,ocrText:text}));
    const admission={layer:'memory',reason:'Project constraint for future scheduling',scope:'Generated project',attribution:'user'};
    const claim={title:'会议 '+text,statement:text+' ['+id+']',uncertainty:'Project scoped',admission,evidenceIds:[id],evidence:[{id,quote:text}]};
    return {answer:JSON.stringify({memories:[claim]}),citations:[{id,capturedAt,appName:'Generated',excerpt:text}],trace:[],runId:randomUUID()};
  };
  return {memories,reader,store,original};
}

test('concurrent extraction deduplicates, awaits atomic publication and rechecks originals at disclosure',async t=>{
  const {memories,reader,store,original}=await setup(t);
  const result=await original('Afternoon meetings only'),id=result.citations[0].id;
  await assert.rejects(memories.extract(result,'generated',{onSaved:async()=>{await store.db.get('SELECT 1');throw Error('receipt failed');}}),/receipt failed/);
  assert.equal(await memories.count(),0);
  assert.equal(await memoryEventWatermark(store.db),0);
  const cards=await Promise.all(Array.from({length:4},()=>memories.extract(result,'generated')));
  assert.equal(new Set(cards.map(c=>c.items[0].id)).size,1);
  assert.equal(await memories.count(),1);
  const proposal=cards[0].items[0];
  assert.equal(proposal.evidence[0].offset,0);
  const ref=formatEvidenceRef('memory',proposal.id);
  const published=await memories.publish(proposal.id,proposal.version);
  assert.equal(published.status,'published');
  assert.equal((await reader.memory(ref))?.id,proposal.id);
  const detail=(await reader.memoryPageAsync({level:'detail',status:'published'})).items[0];
  assert.ok(detail&&'statement' in detail);
  assert.equal(detail.statement,published.statement);
  const page=await reader.memoryPage({includeTotal:true},true);
  assert.ok('total' in page);
  assert.equal(page.total,1);
  assert.deepEqual(await memories.dependencyIds(id),[id]);
  await store.forget(id);
  assert.equal(await reader.memory(ref),undefined);
  assert.equal(await memories.count(),0);
  await assert.rejects(memories.extract(result,'generated'));
});

test('memory paging, correction, rejection identity, rollback and replay across a deletion',async t=>{
  const {memories,store,original}=await setup(t);
  const drafts=await Promise.all(['First time','Second time','Third time'].map(original));
  const items=[];
  for(const result of drafts)items.push((await memories.extract(result,'generated')).items[0]);
  const page=await memories.page({query:'会议 time',includeTotal:true,limit:2});
  assert.equal(page.total,3);
  assert.ok(page.nextCursor);
  const rest=await memories.page({limit:2,cursor:page.nextCursor,deviceId:'generated',after:'2026-09-17T00:00:00Z'});
  assert.equal(new Set([...page.items,...rest.items].map(m=>m.id)).size,3);
  assert.deepEqual(await memories.list({sourceIds:[]}),[]);
  const prior=await memories.publish(items[0].id,1);
  const corrected=await memories.correct(prior.id,{version:prior.version,title:'Correction',statement:'Corrected generated meetings'});
  assert.equal((await memories.get(prior.id)).supersededBy,corrected.id);
  const before=await memories.deletions.snapshot();
  await assert.rejects(store.db.transaction(async()=>{
    assert.equal((await memories.delete(corrected.id)).deleted,1);
    throw Error('cancel deletion');
  }),/cancel deletion/);
  assert.equal(await memories.deletions.snapshot(),before);
  assert.equal((await memories.delete(corrected.id)).deleted,1);
  const ledger=await memories.deletions.export();
  assert.equal(ledger.length,1);
  assert.ok(ledger[0].dependencies.includes(drafts[0].citations[0].id));
  await memories.deletions.restore(ledger);
  assert.deepEqual(await memories.deletions.export(),ledger);
  await assert.rejects(memories.extract(drafts[0],'generated'),/deletion review/);
  assert.equal((await memories.delete(corrected.id)).deleted,0);
});

test('receive grants preserve denial, serialize competing claims and roll back the whole package',async t=>{
  const {store}=await setup(t);
  const {MemoryInputAuthorization}=await import('../src/memory-input-authorization.js');
  const db=store.db,sources=new SourceStore(store);
  await sources.register({id:'generated',name:'Generated',deviceId:'generated',kind:'upload',platform:'import',retention:'archive',enabled:true});
  let enabled=false;
  const grants=new MemoryInputAuthorization(store,()=>enabled);
  const grant=(inputKey:string)=>({inputKey,sourceId:'generated',scope:'memory.default'});
  await db.transaction(async()=>{await grants.receive(grant('denied'));});
  enabled=true;
  await db.transaction(async()=>{for(const key of ['denied','a','b','c'])await grants.receive(grant(key));});
  assert.equal(await grants.available('generated','denied'),false);
  const outcomes=await Promise.all(['one','two'].map(job=>db.transaction(async()=>grants.claimMany([grant('a'),grant('b')],job))));
  assert.equal(outcomes.filter(Boolean).length,1);
  const winner=outcomes[0]?'one':'two';
  await grants.assertClaimed(grant('b'),winner);
  assert.equal(await db.transaction(async()=>grants.claimMany([grant('c'),grant('a')],'other')),false);
  assert.equal(await grants.available('generated','c'),true);
  await assert.rejects(db.transaction(async()=>{await grants.forgetSource('generated');throw Error('rollback');}),/rollback/);
  await grants.assertClaimed(grant('a'),winner);
  await grants.forgetSource('generated');
  await assert.rejects(grants.assertClaimed(grant('a'),winner),/unavailable/);
});

test('phase output replay never repeats execution and an in-flight retired batch cannot save a draft',async t=>{
  const {store}=await setup(t);
  const {JobQueue}=await import('../src/job-queue.js');
  const {MemoryPhaseOutputs,pruneCompletedMemoryPhaseOutputs}=await import('../src/memory-phase-outputs.js');
  const db=store.db,queue=new JobQueue(store);
  const phases=new MemoryPhaseOutputs(store,queue);
  const jobId=randomUUID(),batchId=randomUUID();
  await db.run('INSERT INTO memory_jobs(id,json) VALUES($1,$2)',[jobId,{status:'running'}]);
  await db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,0,$3)',[batchId,jobId,{status:'running'}]);
  let calls=0;
  const input={jobId,batchId,phase:'extract' as const,inputHash:'hash',generation:'v1',signal:new AbortController().signal,
    validate:async()=>Boolean(await db.get('SELECT 1')),execute:async()=>({n:++calls}),assertCommit:()=>{}};
  try{
    assert.deepEqual(await phases.run(input),{n:1});
    assert.deepEqual(await phases.run(input),{n:1});
    assert.equal(calls,1);
    assert.equal(await phases.hasExtraction(batchId),true);
    assert.deepEqual(await phases.findSharedExtraction('hash'),{n:1});
    await assert.rejects(phases.run({...input,phase:'review',execute:async()=>{
      await db.run('UPDATE memory_batches SET json=$1 WHERE id=$2',[{status:'superseded',privateRetired:true},batchId]);
      return {n:2};
    }}));
    assert.equal(await phases.read(phases.id(batchId,'review','hash'),'hash'),undefined);
    assert.equal(await phases.findSharedExtraction('hash'),undefined);
    await db.run('UPDATE memory_jobs SET json=$1 WHERE id=$2',[{status:'cancelled'},jobId]);
    assert.equal(await pruneCompletedMemoryPhaseOutputs(db),1);
  }finally{await queue.close();}
});

test('pipeline deduplicates concurrent submissions and settles a generated batch with the same receipt',async t=>{
  const {memories,store,original}=await setup(t);
  const result=await original('Generated pipeline fact'),id=result.citations[0].id;
  const {MemoryPipeline}=await import('../src/memory-pipeline.js');
  let calls=0;
  const pipeline=new MemoryPipeline({store,memories,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async input=>{
    assert.deepEqual(input.evidenceIds,[id]);calls++;
    return result;
  }}});
  try{
    await pipeline.initialize();
    const jobs=await Promise.all([1,2].map(()=>pipeline.create({evidenceIds:[id],originKey:'generated'})));
    assert.equal(jobs[0].id,jobs[1].id);
    const settled=await pipeline.run(jobs[0].id);
    assert.equal(settled.status,'completed',JSON.stringify(settled.batches.map(b=>[b.status,b.errorCode])));
    assert.equal(settled.batches.length,1);
    assert.equal(settled.batches[0].memoryIds.length,1);
    assert.equal((await pipeline.get(settled.id)).batches[0].memoryIds[0],settled.batches[0].memoryIds[0]);
    assert.equal((await pipeline.page()).items.length,1);
    assert.equal((await pipeline.state(settled.id)).status,'completed');
    const {ActivityProjection}=await import('../src/activity.js');
    const {Operations}=await import('../src/operations.js');
    const activity=new ActivityProjection(store,new Operations(store));
    const page=await activity.page({kind:'memory',state:'completed'});
    assert.equal(page.items.length,1);
    const card=page.items[0];
    assert.equal(card.state,'completed');
    assert.equal(card.evidence.count,1);
    assert.equal(card.artifacts[0].count,1);
    const detail=await activity.detail(card.id);
    assert.equal(detail.branches.length,1);
    assert.deepEqual((await activity.memoryResults(card.id,undefined,10)).ids,settled.batches[0].memoryIds);
    assert.equal((await activity.page({sourceId:'generated-no-source'})).items.length,0);
    activity.close();
    assert.equal(calls,1);
  }finally{await pipeline.close();}
});

test('pipeline refuses a late model response after withdrawal of the underlying original',async t=>{
  const {memories,store,original}=await setup(t);
  const result=await original('Revoked during inference'),id=result.citations[0].id;
  const {MemoryPipeline}=await import('../src/memory-pipeline.js');
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const pipeline=new MemoryPipeline({store,memories,models:{configured:()=>true,model:()=> 'generated'},phases:{query:async()=>{
    entered.resolve();
    await release.promise;
    return result;
  }}});
  try{
    await pipeline.initialize();
    const job=await pipeline.create({evidenceIds:[id]});
    const running=pipeline.run(job.id);
    await entered.promise;
    await store.forget(id);
    release.resolve();
    const finished=await running;
    assert.equal(finished.status,'superseded');
    assert.equal(await memories.count(),0);
    assert.equal(await store.db.get('SELECT 1 FROM memory_phase_drafts WHERE item_id=$1',[job.batches[0].id]),undefined);
  }finally{release.resolve();await pipeline.close();}
});

test('identity reprocessing marks are transactional and merged across independent batches',async t=>{
  const {store}=await setup(t);
  const {finalizeIdentityReprocessBatch}=await import('../src/owner-identity-reprocess.js');
  const origin='identity-reprocess:'+'a'.repeat(64)+':fixture';
  const ids=[randomUUID(),randomUUID()];
  await assert.rejects(store.db.transaction(async()=>{
    await finalizeIdentityReprocessBatch(store.db,[],['discard'],origin);
    throw Error('rollback');
  }),/rollback/);
  await Promise.all(ids.map(id=>store.db.transaction(()=>finalizeIdentityReprocessBatch(store.db,[],[id],origin))));
  const row=await store.db.get<{value:string}>("SELECT value FROM runtime_state WHERE key='owner-identity-reprocess-v1'");
  assert.deepEqual(new Set(JSON.parse(row!.value).completedKeys),new Set(ids.flatMap(id=>[id,'evidence:'+id])));
});

import {assertQueryAuthority} from '../src/query-authority.js';
import {BatchProcessing} from '../src/batch-processing.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {JobQueue} from '../src/job-queue.js';

test('batch tasks, evidence pins and job admission race once and project a verified reducer result',async t=>{
 const {store,memories,original}=await setup(t);
 const result=await original('Generated batch evidence'),id=result.citations[0].id;
 const authority=new BackgroundModelAuthorization(store,()=>[]),queue=new JobQueue(store);
 queue.bindModelAuthority(authority);
 let calls=0;
 const check=async(ids:readonly string[])=>{if((await memories.readCurrentEvidence(ids)).length!==ids.length)throw Error('withdrawn');};
 const batches=new BatchProcessing(store,queue,authority,async input=>{
   calls++;assert.deepEqual(input.evidenceIds,[id]);
   input.assertContextAuthority?.();
   return {...result,answer:input.question,evidenceDependencies:{version:1,complete:true,ids:[id]}};
 },check,check,async answer=>check(answer.evidenceDependencies?.ids??[]),()=>undefined,()=>2,true,memories);
 try{
   await batches.start();
   const request={requestId:randomUUID(),operationId:randomUUID(),items:['first','second'].map(question=>({question,evidenceIds:[id]})),reduce:'sum'};
   const submit=()=>batches.submit(request,{kind:'manual',identities:[],connections:[]});
   const [a,b]=await Promise.all([submit(),submit()]);
   assert.equal(a.id,b.id);
   const progress=await batches.progress(a.id);
   assert.equal(progress.total,2);
   await queue.drain([...progress.items.map(step=>step.id),progress.reduce!.id]);
   assert.equal((await batches.progress(a.id)).completed,2);
   assert.equal((await batches.result(a.id))?.answer,'sum');
   assert.equal(calls,3);
   // A nested claim cannot promote its outer transaction to repeatable read.
   // A sibling may update a different item, but not this parent mid-validation.
   let enter!:()=>void,release!:()=>void;
   const entered=new Promise<void>(done=>{enter=done;}),held=new Promise<void>(done=>{release=done;});
   const claim=store.db.transaction(()=>queue.readBatch(a.id,async()=>{enter();await held;}));
   try{
     await Promise.race([entered,claim]);
     const free=await store.db.all("SELECT id FROM task_records WHERE kind IN ('batch','batch.item') FOR UPDATE SKIP LOCKED");
     assert.equal(free.length,2);
     assert.equal(free.some(row=>row.id===a.id),false);
   }finally{release();await claim;}
   assert.equal((await store.db.all("SELECT id FROM task_records WHERE kind IN ('batch','batch.item')")).length,3);
   assert.equal((await store.db.all("SELECT id FROM jobs WHERE kind LIKE 'batch.%'")).length,3);
 }finally{await batches.close();await queue.close();authority.close();}
});

test('batch settlement rejects an asynchronous disclosure withdrawal during an outstanding model response',async t=>{
 const {store,memories,original}=await setup(t);
 const result=await original('Generated withdrawal'),id=result.citations[0].id;
 const authority=new BackgroundModelAuthorization(store,()=>[]),queue=new JobQueue(store);
 queue.bindModelAuthority(authority);
 const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
 let permitted=true;
 let rejectedAtBoundary=false;
 const check=async()=>{await store.db.get('SELECT 1');if(!permitted)throw Error('withdrawn');};
 const batches=new BatchProcessing(store,queue,authority,async()=>{
   entered.resolve();await resume.promise;
   await assert.rejects(assertQueryAuthority(),/withdrawn/);rejectedAtBoundary=true;
   return {...result,evidenceDependencies:{version:1,complete:true,ids:[id]}};
 },check,check,check,()=>undefined,()=>1,true,memories);
 try{
   await batches.start();
   const task=await batches.submit({operationId:randomUUID(),requestId:randomUUID(),items:[{question:'Generated',evidenceIds:[id]}]},
     {kind:'manual',identities:[],connections:[]});
   const [step]=(await batches.progress(task.id)).items;
   const drained=queue.drain([step.id]);
   await Promise.race([entered.promise,drained.then(()=>{throw Error('task did not run');})]);
   permitted=false;resume.resolve();await drained;
   assert.equal(rejectedAtBoundary,true);
   assert.notEqual(await batches.state(task.id),'succeeded');
   assert.deepEqual(await store.db.all('SELECT id FROM task_records WHERE result_json IS NOT NULL'),[]);
 }finally{resume.resolve();await batches.close();await queue.close();authority.close();}
});

test('topic replay checks all original pins, committed heads, classifier lifetime and disclosure after asynchronous reads',async t=>{
  const {AutomaticTopics}=await import('../src/automatic-topics.js');
  const {memories,reader,store,original}=await setup(t);
  const {createContextTrees}=await import('../src/context-trees.js');
  const registry=createContextTrees();
  const topics=new AutomaticTopics(store,reader);
  registry.attachAutomatic(topics,{store});
  const pins:string[]=[],ids:string[]=[];
  for(const text of ['Generated topic input','Another unassigned input']){
    const result=await original(text),card=(await memories.extract(result,'generated')).items[0];
    pins.push(result.citations[0].id);
    ids.push((await memories.publish(card.id,card.version)).id);
  }
  const input={operationId:randomUUID(),classifierId:'generated',memoryIds:ids};
  const authority={admissionId:randomUUID(),signal:new AbortController().signal,assertCurrent:async()=>{await store.db.get('SELECT 1');}};
  let calls=0;
  const dispose=topics.register({id:'generated',version:'1',classify:async()=>{
    calls++;
    return {trees:[{id:'one',label:'Generated topic',nodes:[{id:'leaf',label:'First',memoryIds:ids.slice(0,1)}]}]};
  }});
  await assert.rejects(topics.classify(input,{...authority,assertCurrent:async()=>{
    await authority.assertCurrent();
    if(await store.db.get("SELECT 1 FROM memory_control_state WHERE kind='topic_head'"))throw Error('grant revoked');
  }}),/grant revoked/);
  assert.equal(await store.db.get("SELECT 1 FROM pipeline_work_queue WHERE kind='topic_batch'"),undefined);
  await topics.classify(input,authority);
  await topics.classify(input,authority);
  assert.equal(calls,2);
  const [tree]=await topics.trees({});
  assert.equal(tree.label,'Generated topic');
  assert.deepEqual(await topics.trees({},tree.id),[tree]);
  const page=await registry.page(reader,tree.id,'leaf',{});
  assert.deepEqual(page.items.map(item=>item.id),ids.slice(0,1));
  assert.equal('statement' in page.items[0],false);
  assert.ok('revision' in page.items[0]&&page.items[0].revision);
  assert.deepEqual(await topics.trees(async(_,pass)=>{
    if(pass==='confirm')await store.forget(pins[1]);
    return true;
  }),[]);
  assert.deepEqual(await topics.trees(),[]);
  dispose();
  await registry.flush();
  topics.close();
});
