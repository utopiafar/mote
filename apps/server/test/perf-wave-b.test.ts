import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore} from '../src/evidence-store.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';

const token='generated-wave-b-owner',headers={authorization:'Bearer '+token};

async function appFixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-wave-b-'));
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

test('Wave B1: ownerMemoryPage skips iterateOverview on page 1, caches total across unrelated writes, and invalidates on memory changes',async t=>{
  const node=await appFixture(t);
  const {app,store,featureServices}=node;
  const memories=featureServices.evidenceReader.memories;

  const now=new Date().toISOString();
  const originalId=randomUUID();
  await store.ingest({id:originalId,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'Generated Wave B1 memory source text'});
  const original=memories.readEvidence([originalId])[0]!;

  const publishOne=async(index:number)=>{
    const extracted=memories.extract(fixtureMemoryResult(memories,{
      answer:JSON.stringify({memories:[{
        title:`Generated memory ${index}`,
        statement:`Generated durable fact number ${index} from original [${originalId}]`,
        uncertainty:'Generated uncertainty.',
        evidenceIds:[originalId],
      }]}),
      citations:[{id:originalId,capturedAt:original.capturedAt,appName:original.appName,excerpt:original.ocrText}],
      runId:randomUUID(),trace:[],
    }),'generated-model');
    const draft=extracted.items[0]!;
    const pub=await app.inject({method:'POST',url:'/api/memories/'+draft.id+'/publish',headers,payload:{version:draft.version}});
    assert.equal(pub.statusCode,200,pub.body);
    return pub.json() as {id:string};
  };

  for(let i=0;i<12;i++)await publishOne(i);

  const overviewSpy=t.mock.method(memories,'iterateOverview');
  const metaSpy=t.mock.method(memories,'iterateVisibilityMeta');

  // First page-1 read uses fast limit+1 page and lightweight iterateVisibilityMeta (never iterateOverview).
  const first=await app.inject({url:'/api/memories?limit=5',headers});
  assert.equal(first.statusCode,200,first.body);
  const firstBody=first.json() as {items:unknown[];total:number;nextCursor:string|null};
  assert.equal(firstBody.items.length,5);
  assert.equal(firstBody.total,12);
  assert.ok(firstBody.nextCursor);
  assert.equal(overviewSpy.mock.callCount(),0,'page 1 must not iterate full overview projections across all memories');
  assert.equal(metaSpy.mock.callCount(),1);

  // Unrelated background writes must hit the domain-versioned total cache without re-scanning memories.
  store.db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('material-organizer-cursor','12345')").run();
  const second=await app.inject({url:'/api/memories?limit=5',headers});
  assert.equal(second.statusCode,200);
  assert.equal((second.json() as {total:number}).total,12);
  assert.equal(metaSpy.mock.callCount(),1,'domain-scoped total cache hit across unrelated write');

  // Publishing another memory invalidates total cache immediately.
  const extra=await publishOne(12);
  const third=await app.inject({url:'/api/memories?limit=5',headers});
  assert.equal(third.statusCode,200);
  assert.equal((third.json() as {total:number}).total,13);
  assert.equal(metaSpy.mock.callCount(),2);

  // Deleting that memory invalidates total cache immediately.
  const del=await app.inject({method:'DELETE',url:'/api/memories/'+extra.id,headers});
  assert.equal(del.statusCode,200);
  const fourth=await app.inject({url:'/api/memories?limit=5',headers});
  assert.equal(fourth.statusCode,200);
  assert.equal((fourth.json() as {total:number}).total,12);
});

test('Wave B2: ActivityProjection single-pass cardStats matches detail and invalidates on direct batch updates',async t=>{
  const node=await appFixture(t);
  const {store,activity}=node;

  const now='2026-11-20T02:00:00.000Z';
  const sourceId='generated-wave-b2-source';
  node.sources.register({id:sourceId,name:'Generated B2 source',kind:'custom',deviceId:'generated',platform:'import'});

  const ev1=randomUUID(),ev2=randomUUID(),memId=randomUUID();
  await store.ingest({id:ev1,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'Generated evidence 1'});
  await store.ingest({id:ev2,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'Generated evidence 2'});
  const original=node.featureServices.evidenceReader.memories.readEvidence([ev1])[0]!;
  const draft=node.featureServices.evidenceReader.memories.extract(fixtureMemoryResult(node.featureServices.evidenceReader.memories,{
    answer:JSON.stringify({memories:[{title:'Generated activity mem',statement:`Fact from [${ev1}]`,uncertainty:'Low',evidenceIds:[ev1]}]}),
    citations:[{id:ev1,capturedAt:original.capturedAt,appName:original.appName,excerpt:original.ocrText}],
    runId:randomUUID(),trace:[],
  }),'generated-model').items[0]!;
  void memId;

  const jobId=randomUUID(),supersededBatchId=randomUUID(),leafBatchId=randomUUID(),childBatchId=randomUUID();
  const job={
    id:jobId,workContract:'range-evaluation@1',activationRequired:false,inputPlanVersion:1,
    inputPlans:{total:0,waiting:0,blocked:0,stale:0,completed:0},recipeProgress:[],authorizedChunks:[],
    memoryCount:1,materialInputs:[],materialRefs:{},contextTime:now,batchCharacters:10000,language:'zh-CN',
    status:'waiting_for_input',createdAt:now,updatedAt:now,evidenceIds:[ev1,ev2],skillVersion:'1',
    totalBatches:2,completedBatches:2,failedBatches:0,skippedChunks:0,memoryIds:[draft.id],
    automaticGrants:[{sourceId,inputKey:'k1',scope:'s1'},{sourceId,inputKey:'k2',scope:'s1'}],
    workPackage:{goal:'Generated',instruction:'Generated',inputs:[
      {ref:'mat:1',materialId:'m1',sourceId,inputKey:'k1',scope:'s1',contextTime:now},
      {ref:'mat:2',materialId:'m2',sourceId,inputKey:'k2',scope:'s1',contextTime:now},
    ]},
  };
  job.materialRefs={[ev1]:'mat:1',[ev2]:'mat:2'};
  store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run(jobId,now,JSON.stringify(job));

  // Superseded batch retains a memoryId output; leaf batch has needs_owner_input on ev2 and needs_context resolved via child.
  store.db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(
    supersededBatchId,jobId,0,JSON.stringify({id:supersededBatchId,index:0,status:'completed',attempts:1,memoryIds:[draft.id],chunks:[],evidenceRanges:[{id:ev1,offset:0,length:10}],supersededBy:[leafBatchId]}),
  );
  store.db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(
    leafBatchId,jobId,1,JSON.stringify({
      id:leafBatchId,index:1,status:'completed',attempts:1,memoryIds:[],chunks:[],
      evidenceRanges:[{id:ev1,offset:0,length:10},{id:ev2,offset:0,length:10}],
      contextFeedbackChildId:childBatchId,
      coverage:[
        {key:'k-1',id:ev1,offset:0,length:10,fingerprint:'f1',state:'needs_context',memoryIds:[]},
        {key:'k-2',id:ev2,offset:0,length:10,fingerprint:'f2',state:'needs_owner_input',memoryIds:[]},
      ],
    }),
  );
  store.db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(
    childBatchId,jobId,2,JSON.stringify({
      id:childBatchId,index:2,status:'completed',attempts:1,memoryIds:[],chunks:[],
      evidenceRanges:[{id:ev1,offset:0,length:10}],
      coverage:[{key:'k-1',id:ev1,offset:0,length:10,fingerprint:'f1',state:'checked',memoryIds:[draft.id]}],
    }),
  );

  const page1=activity.page({limit:20});
  const card=page1.items.find(item=>item.id==='memory-source:'+sourceId);
  assert.ok(card,'memory group card is projected');
  assert.equal(card.state,'needs_input');
  assert.equal(card.progress.mode,'determinate');
  if(card.progress.mode==='determinate'){
    assert.equal(card.progress.total,2);
    assert.equal(card.progress.completed,1);
    assert.equal(card.progress.needsInput,1);
  }
  assert.equal(card.branchCounts?.total,2);
  assert.equal(card.branchCounts?.completed,1);

  const detail=activity.detail('memory-source:'+sourceId);
  assert.deepEqual(card.progress,detail.progress,'single-pass cardStats matches detail projection');

  // Direct SQL update on memory_batches invalidates cached snapshot immediately.
  store.db.prepare("UPDATE memory_batches SET json=json_set(json,'$.coverage[1].state','no_candidates') WHERE id=?").run(leafBatchId);
  store.db.prepare("UPDATE memory_jobs SET json=json_set(json,'$.status','completed') WHERE id=?").run(jobId);
  const page2=activity.page({limit:20});
  const updated=page2.items.find(item=>item.id==='memory-source:'+sourceId);
  assert.ok(updated);
  assert.equal(updated.state,'completed');
  if(updated.progress.mode==='determinate'){
    assert.equal(updated.progress.completed,2);
    assert.equal(updated.progress.needsInput,0);
  }
});

test('Wave B3: StorageLedger maxAgeMs serves stale cache without blocking and refreshes asynchronously',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-wave-b3-'));
  const store=new EvidenceStore(directory);
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});

  const now=new Date().toISOString();
  await store.ingest({id:randomUUID(),deviceId:'d1',deviceName:'D1',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'Initial payload'});
  const initialBytes=store.logicalBytes({maxAgeMs:20});
  assert.ok(initialBytes>0);

  // Add much larger content so logicalBytes will increase once refreshed.
  await store.ingest({id:randomUUID(),deviceId:'d1',deviceName:'D1',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'X'.repeat(20_000)});
  await new Promise(resolve=>setTimeout(resolve,35));

  // Stale maxAgeMs read must perform ZERO synchronous SUM scans and return the cached snapshot immediately.
  const originalPrepare=store.db.prepare.bind(store.db);
  let syncSumScans=0;
  (store.db as unknown as {prepare:(sql:string)=>ReturnType<typeof originalPrepare>}).prepare=(sql:string)=>{
    if(/SELECT COALESCE\(SUM\(/i.test(sql))syncSumScans++;
    return originalPrepare(sql);
  };
  const staleBytes=store.logicalBytes({maxAgeMs:20});
  const staleAssets=store.tableBytes('assets',{maxAgeMs:20});
  assert.equal(syncSumScans,0,'stale maxAgeMs read must not run synchronous full-table SUM scans');
  assert.equal(staleBytes,initialBytes,'stale SWR read serves prior cached snapshot immediately');
  assert.equal(typeof staleAssets,'number');

  // Restore prepare and wait for the background async refresh triggered by SWR to finish.
  (store.db as unknown as {prepare:typeof originalPrepare}).prepare=originalPrepare;
  await store.measureLogicalStorageAsync();
  const refreshedBytes=store.logicalBytes({maxAgeMs:60000});
  assert.ok(refreshedBytes>initialBytes+15_000,'background async refresh updated cached logicalBytes');

  // Exact read without maxAgeMs still computes synchronously on demand.
  await store.ingest({id:randomUUID(),deviceId:'d1',deviceName:'D1',platform:'import',source:'note',capturedAt:now,durationMs:0,ocrText:'Y'.repeat(10_000)});
  const exactBytes=store.logicalBytes();
  assert.ok(exactBytes>refreshedBytes+8_000,'exact logicalBytes() without maxAgeMs stays synchronously fresh');
});
