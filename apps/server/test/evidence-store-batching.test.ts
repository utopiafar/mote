import {openTestStore} from './helpers/pg-test-harness.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {EvidenceStore} from '../src/evidence-store.js';

async function tempStore(t:test.TestContext){
 const dir=mkdtempSync(join(tmpdir(),'mote-batch-perf-'));
 const store=await openTestStore(dir);
 t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 return store;
}

// The managed cluster owns durability and memory tuning. Exercise a normal
// start here because the shared disposable test template disables fsync.
test('EvidenceStore opens a durable bounded PostgreSQL cluster on a private socket',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-batch-settings-'));
 const store=await EvidenceStore.open(dir,{databaseUrl:''});
 t.after(async()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 assert.deepEqual(await store.db.get(`SELECT current_setting('fsync') fsync,
  current_setting('synchronous_commit') commit_mode,current_setting('full_page_writes') full_page_writes,
  current_setting('shared_buffers') buffers,current_setting('max_connections') connections,
  current_setting('session_replication_role') triggers,current_setting('timezone') zone,
  current_setting('listen_addresses') addresses,inet_server_addr() server_ip`),
 {fsync:'on',commit_mode:'on',full_page_writes:'on',buffers:'64MB',connections:'48',triggers:'origin',zone:'UTC',addresses:'',server_ip:null});
});

test('EvidenceStore batches record hydration and preview blob sizes in O(1) SQL queries',async t=>{
 const store=await tempStore(t);
 const png=await sharp({create:{width:8,height:8,channels:3,background:{r:12,g:34,b:56}}}).png().toBuffer();
 const imageBase64=png.toString('base64');
 const ids:string[]=[];
 const batch=[];
 for(let i=0;i<30;i++){
  const id=randomUUID();
  ids.push(id);
  batch.push({
   id,
   deviceId:'fixture-device',
   deviceName:'Fixture',
   platform:'macos',
   source:'screen',
   appId:'com.fixture.app',
   appName:'Fixture',
   windowTitle:`Window ${i}`,
   capturedAt:new Date(Date.UTC(2026,8,21,1,0,i)).toISOString(),
   durationMs:1000,
   ocr:{status:i%2===0?'completed':'disabled'},
   ocrText:i%2===0?`Generated text ${i}`:'',
   imageMime:'image/png',
   imageBase64,
  });
 }
 await store.ingestBatch(batch);

 // Give every third record a central OCR result and mark odd records' OCR jobs as failed.
 const blobHash=(await store.db.get('SELECT asset_hash FROM items WHERE id=$1', [ids[0]]))!.asset_hash;
 assert.equal(typeof blobHash,'string');
 for(let i=0;i<ids.length;i++){
  if(i%3===0){
   await store.savePerception(ids[i],'ocr',{
    id:randomUUID(),fingerprint:'a'.repeat(64),text:`Central OCR ${i}`,inputHash:blobHash,
    engine:'fixture',engineVersion:'1',configRevision:'1',generatedAt:'2026-09-21T02:00:00Z',transcript:null,
   });
  }
  if(i%2===1){
   await store.db.run("UPDATE pipeline_work_queue SET content_text='failed',metadata_json=jsonb_set(metadata_json,'{error}',to_jsonb($1::text)) WHERE item_id=$2 AND kind='perception_job' AND revision='ocr'", ['fixture-error-'+i,ids[i]]);
  }
 }

 const queries=t.mock.method(store.db,'query');
 const countQueries=async(fn:()=>Promise<void>)=>{
  queries.mock.resetCalls();
  await fn();
  return queries.mock.calls.map(call=>call.arguments[0]);
 };
 const assertBatchedHydration=(queries:string[])=>{
  const count=queries.filter(sql=>/perception_result|perception_job|file_snapshot_index|perception-effective/.test(sql)).length;
  assert.ok(count>0&&count<=5,`expected 1–5 hydration queries for 30 rows, got ${count}`);
 };

 // 1. list(30) should hydrate all 30 items with constant SQL calls, matching single-item reads.
 let listed!:Awaited<ReturnType<EvidenceStore['list']>>;
 const listSql=await countQueries(async ()=>{listed=await store.list({limit:30});});
 assert.equal(listed.items.length,30);
 assertBatchedHydration(listSql);
 for(const item of listed.items){
  const single=(await store.evidence([item.id]))[0];
  assert.deepEqual(item,single,'batched list record must match single-row record');
 }

 // 2. evidenceMetadata(30) strips ocrText and keeps perception metadata in O(1) queries.
 let meta!:Awaited<ReturnType<EvidenceStore['evidenceMetadata']>>;
 const metaSql=await countQueries(async ()=>{meta=await store.evidenceMetadata(ids);});
 assert.equal(meta.length,30);
 assertBatchedHydration(metaSql);
 for(const item of meta)assert.equal(item.ocrText,'');
 assert.equal(meta[0].ocr?.status,'completed');
 assert.equal(meta[0].perception?.results[0]?.engine,'fixture');
 assert.equal(meta[1].ocr?.status,'failed');
 assert.deepEqual(meta[0],(await store.evidenceMetadata([ids[0]]))[0]);

 // 3. previews(30) fetches blob sizes in a single batched query.
 let previews!:Awaited<ReturnType<EvidenceStore['previews']>>;
 const previewSql=await countQueries(async ()=>{previews=await store.previews({limit:30});});
 assert.equal(previews.items.length,30);
 const blobLookups=previewSql.filter(sql=>/FROM assets WHERE hash/.test(sql));
 assert.equal(blobLookups.length,1,'blob sizes should be fetched in one batched query');
 for(const item of previews.items){
  const single=await store.preview((await store.evidence([item.id]))[0]);
  assert.deepEqual(item,single,'batched preview must match single-row preview');
  assert.ok(item.sizeBytes>=png.length);
 }
});

test('large ingest uses 25-record transactions, yields and remains idempotent',async t=>{
 const store=await tempStore(t);
 const inputs=Array.from({length:51},(_,index)=>({
  id:randomUUID(),deviceId:'fixture-device',deviceName:'Fixture',platform:'import',source:'note',
  capturedAt:new Date(Date.UTC(2026,8,21,1,0,index)).toISOString(),durationMs:0,ocrText:`Generated chunked note ${index}`,
 }));
 let yielded=false;
 const immediate=setImmediate(()=>{yielded=true;});
 const first=await store.ingestBatch(inputs);
 assert.equal(first.every(result=>!result.duplicate),true);
 // xmin records the inserting transaction, independent of driver calls.
 const chunks=await store.db.all('SELECT count(*) n FROM items GROUP BY xmin ORDER BY min(occurred_at)');
 assert.deepEqual(chunks,[{n:25},{n:25},{n:1}]);
 assert.equal(yielded,true,'a scheduled callback runs during ingest');
 assert.equal((await store.stats()).captures,51);
 const replay=await store.ingestBatch(inputs);
 assert.equal(replay.every(result=>result.duplicate),true);
 assert.equal((await store.stats()).captures,51);
 clearImmediate(immediate);
});
