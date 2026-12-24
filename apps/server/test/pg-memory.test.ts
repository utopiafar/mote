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
  assert.equal((await reader.memoryPageAsync({level:'detail',status:'published'})).items[0]?.statement,published.statement);
  assert.equal((await reader.memoryPage({includeTotal:true},true)).total,1);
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
