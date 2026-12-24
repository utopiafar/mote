import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryResult,fixtureMemoryPipeline} from './fixtures/memory-result.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {MaterialMemoryWork} from '../src/material-memory-work.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {reviewMemory,memoryReviewReceipt} from '../src/memory-review.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

const sourceId='generated-memory-source',externalId='generated-item';
const body='Generated source item body with a project decision.';
const empty=()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:randomUUID()});

async function fixture(t:TestContext,query:()=>Promise<ReturnType<typeof empty>>=async()=>empty(),evidenceAllowedForMemory?:(id:string)=>boolean){
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-material-gate-'));
  const store=await openTestStore(directory),sources=new SourceStore(store),materials=new MaterialStore(store);
  const work=new MaterialMemoryWork(store,materials);
  await sources.register({id:sourceId,name:'Generated source',kind:'custom',deviceId:'generated-device',platform:'import'});
  const raw=(await sources.upsert(sourceId,{externalId,revision:'1',observedAt:'2026-09-20T00:00:00Z',kind:'message',layer:'original',text:body})).id;
  const memories=new MemoryStore(store,async ids=>[...await store.evidence(ids),...await materials.evidence(ids)],async id=>await materials.isCurrentEvidence(id)||await store.isCurrentEvidence(id));
  const pipeline=fixtureMemoryPipeline({store,memories,admission:{
    materialAllowedForMemory:async ref=>await work.readyForMemory(ref),evidenceAllowedForMemory},models:{configured:()=>true,model:()=> 'fixture'},phases:{query}});
  t.after(async()=>{await pipeline.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  const id=materialId(sourceId,externalId);
  const publish=async (text:string,extracted:'pending'|'failed'|'ready',blockCount=1)=>{
    const prior=await materials.get(id);
    const draft:MaterialDraft={id,kind:'mote.message',schemaVersion:1,title:'Generated item',
      origin:{sourceId,externalId,deviceId:'generated-device'},
      blocks:Array.from({length:blockCount},(_,index)=>({id:index?'body-'+index:'body',kind:'text' as const,format:'plain' as const,text,memberIds:['original']})),
      members:[{id:'original',kind:'capture',ref:`capture:${raw}`}],
      coverage:{state:extracted==='ready'?'complete':'partial',reason:extracted==='ready'?undefined:'processing_pending'},
      artifacts:[{key:'source-body',state:'ready'},{key:'extracted-text',state:extracted}],
      fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}};
    return await materials.publish(draft,{expectedRevision:prior?.revision??null});
  };
  return {store,sources,materials,work,memories,pipeline,raw,publish};
}

test('creating a Memory job resolves shared Material lineage together and pins each batch to its own ranges',async t=>{
  const f=await fixture(t),material=await f.publish(body.repeat(5),'ready',3);
  await f.work.observe(material.id,['source-body'],{inputKey:'generated-raw-input',change:'rebuild'});
  const anchors=await f.materials.evidenceIds(material.ref);
  assert.equal(anchors.length,3);
  const read=t.mock.method(f.memories,'readEvidence');
  const job=await f.pipeline.create({evidenceIds:anchors,batchCharacters:256});
  assert.ok(job.batches.length>1);
  assert.ok(read.mock.calls.some(call=>anchors.every(id=>call.arguments[0].includes(id))));
  assert.ok(!read.mock.calls.some(call=>call.arguments[0].length===1&&anchors.includes(call.arguments[0][0])),'job and batch receipts share the canonical lookup');
  const jobLinks=(id:string)=>f.store.db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='memory_job' AND owner_id=$1 AND role='evidence'",[id]);
  const batchLinks=(id:string)=>f.store.db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='memory_batch' AND owner_id=$1 AND role='evidence'",[id]);
  assert.deepEqual(new Set((await jobLinks(job.id)).map(row=>row.evidence_id)),new Set([...anchors,f.raw]));
  for(const batch of job.batches)assert.deepEqual(new Set((await batchLinks(batch.id)).map(row=>row.evidence_id)),new Set([...batch.evidenceRanges.map(range=>range.id),f.raw]));
});

test('ordinary raw artifact and manual raw job cannot bypass pending or failed named dependencies',async t=>{
  const f=await fixture(t),pending=await f.publish(body,'pending');
  await f.work.observe(pending.id,['extracted-text'],{inputKey:'generated-raw-input',change:'rebuild'});
  await f.store.archive.aggregate();
  const segment=(await f.store.archive.page()).items.find(item=>item.kind==='segment')!;
  assert.deepEqual(await f.pipeline.intakeArtifactIds([segment.id]),[]);
  assert.equal(await f.work.readyForMemory(pending.ref),false);
  await assert.rejects(async ()=>await f.pipeline.create({evidenceIds:[f.raw]}),{statusCode:409});
  await assert.rejects(async ()=>await f.pipeline.create({evidenceIds:await f.materials.evidenceIds(pending.ref)}),{statusCode:409});
  const failed=await f.publish(body+' Failed extraction.','failed');await f.work.observe(failed.id,['extracted-text'],{inputKey:'generated-raw-input',change:'rebuild'});
  assert.equal(await f.work.readyForMemory(failed.ref),false);
  await assert.rejects(async ()=>await f.pipeline.create({evidenceIds:await f.materials.evidenceIds(failed.ref)}),{statusCode:409});
});

test('a ready named source body admits partial Material anchor, then supersession prevents commit and retry',async t=>{
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  const f=await fixture(t,async()=>{entered();await held;return empty();});
  const partial=await f.publish(body,'pending');await f.work.observe(partial.id,['source-body'],{inputKey:'generated-raw-input',change:'rebuild'});
  assert.equal(await f.work.readyForMemory(partial.ref),true);
  const anchor=(await f.materials.evidenceIds(partial.ref))[0];assert.ok(anchor);
  const job=await f.pipeline.create({evidenceIds:[anchor]});
  assert.equal(job.materialRefs?.[anchor],partial.ref);
  const running=f.pipeline.run(job.id);await started;
  const next=await f.publish(body+' New revision.','ready');await f.work.observe(next.id,['source-body'],{inputKey:'generated-raw-input',change:'rebuild'});
  assert.equal(await f.work.readyForMemory(partial.ref),false);
  release();const finished=await running;
  assert.equal(finished.status,'superseded');assert.equal(finished.batches[0].status,'superseded');
  assert.equal((await f.memories.list({includeStale:true})).length,0);
  await assert.rejects(()=>f.pipeline.retry(job.id),{statusCode:409});assert.equal((await f.memories.list()).length,0);
  const currentAnchor=(await f.materials.evidenceIds(next.ref))[0];
  const fresh=await f.pipeline.create({evidenceIds:[currentAnchor]});
  assert.equal((await f.pipeline.run(fresh.id)).status,'completed');
});

test('production manual Memory routes reject raw source items and raw model citations',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-route-gate-'));
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-memory-gate-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',baseUrl:'https://synthetic.invalid',apiKey:'synthetic',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
  let raw='';
  const node=await buildApp(config,{createModelAgent:async()=>({configured:true,close:async()=>{},query:async()=>({
    answer:JSON.stringify({memories:[{title:'Generated decision',statement:`Generated decision [${raw}]`,
      uncertainty:'Fixture only',admission:{layer:'memory',reason:'Generated decision',scope:'Fixture',attribution:'user'},
      evidenceIds:[raw],evidence:[{id:raw,quote:body}]}]}),
    citations:[{id:raw,capturedAt:'2026-09-20T00:00:00Z',appName:'Generated',excerpt:body}],trace:[],runId:randomUUID()})})});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.sources.register({id:sourceId,name:'Generated source',kind:'custom',deviceId:'generated-device',platform:'import'});
  raw=(await node.sources.upsert(sourceId,{externalId,revision:'1',observedAt:'2026-09-20T00:00:00Z',kind:'message',layer:'original',text:body})).id;
  await node.materialOrganizer.tick();
  const headers={authorization:`Bearer ${config.privateCredential!.token}`};
  const manual=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:[raw]}});
  assert.equal(manual.statusCode,409,manual.body);
  const direct=await node.app.inject({method:'POST',url:'/api/memories/extract',headers,payload:{}});
  assert.equal(direct.statusCode,409,direct.body);
  assert.equal((await node.memories.list({includeStale:true})).length,0);
});


test('Memory deletion review reads authorized historical roots without admitting raw roots as candidate inputs',async t=>{
 let allowed=true;const f=await fixture(t,undefined,()=>allowed),material=await f.publish(body,'ready');await f.work.observe(material.id,['source-body'],{inputKey:'generated-raw-input',change:'rebuild'});
 const anchor=(await f.materials.evidenceIds(material.ref))[0],record=(await f.memories.readEvidence([anchor]))[0];
 const draft={answer:JSON.stringify({memories:[{title:'Generated decision',statement:`Generated conclusion [${anchor}]`,uncertainty:'Fixture',admission:{layer:'memory',reason:'Generated decision',scope:'Fixture',attribution:'user'},evidenceIds:[anchor],evidence:[{id:anchor,quote:body}]}]}),citations:[{id:anchor,capturedAt:record.capturedAt,appName:'Fixture',excerpt:body}],trace:[],runId:randomUUID()};
 const card=(await f.memories.extract(await fixtureMemoryResult(f.memories,draft),'fixture')).items[0];await f.memories.delete(card.id);
 await assert.rejects(async ()=>await f.pipeline.inputs.assert([f.raw]),{statusCode:409});await assert.doesNotReject(async ()=>await f.pipeline.inputs.assert([anchor]));await assert.doesNotReject(async ()=>await f.pipeline.inputs.assertDeletion([f.raw]));
 let comparisons=0;const result=await reviewMemory({question:'Generated extraction',skill:'memory-extraction'},draft,async input=>{if(input.question.startsWith('Host Memory deletion review.'))comparisons++;return draft;},{deletions:f.memories.deletions});
 assert.equal(comparisons,0);assert.equal((await f.memories.extract(await fixtureMemoryResult(f.memories,result),'fixture',{reviewReceipt:memoryReviewReceipt(result)})).items.length,0);
 allowed=false;await assert.rejects(async ()=>await f.pipeline.inputs.assertDeletion([f.raw]),{statusCode:409});await assert.rejects(async ()=>await f.pipeline.inputs.assert([anchor]),{statusCode:409});
});


test('derived deletion context follows source tombstone revocation without expanding raw model seeds',async t=>{
 const f=await fixture(t),material=await f.publish(body,'ready'),reader=new EvidenceReader(f.store,f.sources,undefined,undefined,undefined,f.materials);
 assert.equal(await reader.deletionContextAllowed(f.raw),true);
 await f.sources.upsert(sourceId,{externalId,revision:'deleted',observedAt:'2026-09-21T00:00:00Z',kind:'message',layer:'original',text:'',deleted:true});
 assert.equal((await f.store.ownerArchiveEvidence([f.raw])).length,1,'Owner retains the historical original');assert.equal(await reader.deletionContextAllowed(f.raw),false);
 assert.equal(await reader.deletionContextAllowed(randomUUID()),false);
});
