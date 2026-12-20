import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {EvidenceStore} from '../src/evidence-store.js';

function tempStore(t:test.TestContext){
 const dir=mkdtempSync(join(tmpdir(),'mote-batch-perf-'));
 const store=new EvidenceStore(dir);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return store;
}

test('EvidenceStore applies tuned SQLite PRAGMAs on open',t=>{
 const store=tempStore(t);
 assert.equal(String(store.db.prepare('PRAGMA journal_mode').get()!.journal_mode).toLowerCase(),'wal');
 assert.equal(Number(store.db.prepare('PRAGMA synchronous').get()!.synchronous),1);
 assert.equal(Number(store.db.prepare('PRAGMA cache_size').get()!.cache_size),-65536);
 assert.equal(Number(store.db.prepare('PRAGMA temp_store').get()!.temp_store),2);
 assert.equal(Number(store.db.prepare('PRAGMA foreign_keys').get()!.foreign_keys),1);
});

test('EvidenceStore batches record hydration and preview blob sizes in O(1) SQL queries',async t=>{
 const store=tempStore(t);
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
   ocrText:i%2===0?`Generated text ${i}`:'',
   imageMime:'image/png',
   imageBase64,
  });
 }
 await store.ingestBatch(batch);

 // Attach central OCR result to even records and pending OCR jobs to odd records.
 const blobHash=String(store.db.prepare('SELECT blob_hash FROM captures WHERE id=?').get(ids[0])!.blob_hash);
 for(let i=0;i<ids.length;i++){
  if(i%3===0){
   store.db.prepare('INSERT INTO perception_results(id,capture_id,kind,fingerprint,json,current) VALUES(?,?,?,?,?,1)').run(
    randomUUID(),
    ids[i],
    'ocr',
    'a'.repeat(64),
    JSON.stringify({id:randomUUID(),fingerprint:'a'.repeat(64),text:`Central OCR ${i}`,inputHash:blobHash,engine:'fixture',engineVersion:'1',configRevision:'1',generatedAt:'2026-09-21T02:00:00Z',transcript:null}),
   );
  }
  if(i%2===1){
   store.db.prepare("UPDATE perception_jobs SET state='failed',error=? WHERE capture_id=? AND kind='ocr'").run('fixture-error-'+i,ids[i]);
  }
 }

 const countPrepares=(fn:()=>void)=>{
  const seen:string[]=[];
  const original=store.db.prepare.bind(store.db);
  store.db.prepare=((sql:string)=>{seen.push(sql);return original(sql);}) as typeof store.db.prepare;
  try{fn();}finally{store.db.prepare=original;}
  return seen;
 };

 // 1. list(30) should hydrate all 30 items with constant SQL calls, matching single-item reads.
 let listed!:ReturnType<EvidenceStore['list']>;
 const listSql=countPrepares(()=>{listed=store.list({limit:30});});
 assert.equal(listed.items.length,30);
 const perRowTables=listSql.filter(sql=>/perception_results|perception_jobs|file_snapshot_index|perception-effective/.test(sql));
 assert.ok(perRowTables.length<=5,`expected O(1) hydration queries for 30 rows, got ${perRowTables.length}`);
 for(const item of listed.items){
  const single=store.evidence([item.id])[0];
  assert.deepEqual(item,single,'batched list record must match single-row record');
 }

 // 2. evidenceMetadata(30) strips ocrText and keeps perception metadata in O(1) queries.
 let meta!:ReturnType<EvidenceStore['evidenceMetadata']>;
 const metaSql=countPrepares(()=>{meta=store.evidenceMetadata(ids);});
 assert.equal(meta.length,30);
 assert.ok(metaSql.filter(sql=>/perception_results|perception_jobs|file_snapshot_index|perception-effective/.test(sql)).length<=5);
 for(const item of meta)assert.equal(item.ocrText,'');
 assert.equal(meta[0].ocr?.status,'completed');
 assert.equal(meta[0].perception?.results[0]?.engine,'fixture');
 assert.deepEqual(meta[0],store.evidenceMetadata([ids[0]])[0]);

 // 3. previews(30) fetches blob sizes in a single batched query.
 let previews!:ReturnType<EvidenceStore['previews']>;
 const previewSql=countPrepares(()=>{previews=store.previews({limit:30});});
 assert.equal(previews.items.length,30);
 const blobLookups=previewSql.filter(sql=>/FROM blobs WHERE hash/.test(sql));
 assert.equal(blobLookups.length,1,'blob sizes should be fetched in one batched query');
 for(const item of previews.items){
  const single=store.preview(store.evidence([item.id])[0]);
  assert.deepEqual(item,single,'batched preview must match single-row preview');
  assert.ok(item.sizeBytes>=png.length);
 }
});

test('large ingest uses 25-record transactions, yields and remains idempotent',async t=>{
 const store=tempStore(t);
 const inputs=Array.from({length:51},(_,index)=>({
  id:randomUUID(),deviceId:'fixture-device',deviceName:'Fixture',platform:'import',source:'note',
  capturedAt:new Date(Date.UTC(2026,8,21,1,0,index)).toISOString(),durationMs:0,ocrText:`Generated chunked note ${index}`,
 }));
 const exec=store.db.exec.bind(store.db);
 let transactions=0;
 store.db.exec=((sql:string)=>{if(sql==='BEGIN IMMEDIATE')transactions++;return exec(sql);}) as typeof store.db.exec;
 let yielded=false;
 const immediate=setImmediate(()=>{yielded=true;});
 const first=await store.ingestBatch(inputs);
 assert.equal(first.every(result=>!result.duplicate),true);
 assert.equal(transactions,3);
 assert.equal(yielded,true,'a scheduled callback runs during ingest');
 assert.equal(store.stats().captures,51);
 const replay=await store.ingestBatch(inputs);
 assert.equal(replay.every(result=>result.duplicate),true);
 assert.equal(store.stats().captures,51);
 clearImmediate(immediate);
});
