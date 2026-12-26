import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scanVectors} from '../src/vector-work.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';

test('read-only vector scan covers older evidence, bounds results, preserves scope and skips corrupt vectors',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-vector-scan-')),store=await openTestStore(directory);
 try{
  const records=Array.from({length:4200},(_,n)=>({id:randomUUID(),deviceId:n===4199?'outside':'persona',deviceName:'Generated',platform:'import',capturedAt:new Date(Date.parse('2026-07-01')+Math.floor(n/100)*86400000+n%100*60000).toISOString(),durationMs:0,source:'note',ocrText:`Generated vector fixture ${n}`}));
  for(let offset=0;offset<records.length;offset+=100)await store.ingestBatch(records.slice(offset,offset+100));
  await store.db.exec("UPDATE items SET embedding='[0,1]',embedding_model='fixture'");
  await store.db.run("UPDATE items SET embedding='[1,0]' WHERE id IN ($1,$2)", [records[0].id,records[4199].id]);
  // pgvector rejects malformed text. A stored wrong-dimensional
  // vector must likewise count as invalid and never enter Top K.
  await assert.rejects(store.db.run("UPDATE items SET embedding='invalid' WHERE id=$1",[records[1].id]),{code:'22P02'});
  await store.db.run("UPDATE items SET embedding='[0,1,0]' WHERE id=$1",[records[1].id]);
  const scan=(await scanVectors({db:store.db,queries:[store.vectorQuery('fixture',{deviceId:'persona'})],vector:[1,0],limit:3},AbortSignal.timeout(5000)))[0];
  assert.equal(scan.candidates[0].id,records[0].id);assert.equal(scan.candidates.length,3);assert.equal(scan.coverage.scanned,4199);assert.equal(scan.coverage.invalid,1);assert.equal(scan.coverage.bounded,false);
  assert.ok(scan.candidates.every(c=>c.id!==records[4199].id));assert.ok(JSON.stringify(scan).length<1000,'only Top-K identities return');
 }finally{await store.close();rmSync(directory,{recursive:true,force:true});}
});

test('cancellation aborts an in-flight vector scan cooperatively and leaves the API thread responsive',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-vector-cancel-')),store=await openTestStore(directory);
 try{
  const controller=new AbortController(),started=performance.now();
  const task=scanVectors({db:store.db,queries:[{sql:"SELECT 'generated' id,'[1,0]'::vector embedding FROM pg_sleep(2) /* generated_cancel_scan */",values:[]}],vector:[1,0],limit:1},controller.signal);
  const rejected=assert.rejects(task,/generated cancellation/);setTimeout(()=>controller.abort(new Error('generated cancellation')),100);await rejected;
  assert.ok(performance.now()-started<1000,'CPU work blocked cancellation on the host');
  assert.equal(await store.db.get("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND state='active' AND query LIKE '%generated_cancel_scan%'"),undefined);
 }finally{await store.close();rmSync(directory,{recursive:true,force:true});}
});

test('vector scan bounds concurrent scans to two and frees capacity after cancellation',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-vector-capacity-')),store=await openTestStore(directory);
 try{
  const db=store.db,longSql="SELECT 'busy' id,'[1,0]'::vector embedding FROM pg_sleep(2)";
  const a=new AbortController(),b=new AbortController();
  const first=scanVectors({db,queries:[{sql:longSql,values:[]}],vector:[1,0],limit:1},a.signal);
  const second=scanVectors({db,queries:[{sql:longSql,values:[]}],vector:[1,0],limit:1},b.signal);
  await assert.rejects(scanVectors({db,queries:[{sql:"SELECT 'x' id,'[1,0]'::vector embedding",values:[]}],vector:[1,0],limit:1},AbortSignal.timeout(5000)),/vector_capacity/);
  a.abort(new Error('stop a'));b.abort(new Error('stop b'));
  await Promise.all([assert.rejects(first,/stop a/),assert.rejects(second,/stop b/)]);
  const [ok]=await scanVectors({db,queries:[{sql:"SELECT 'ok' id,'[1,0]'::vector embedding",values:[]}],vector:[1,0],limit:1},AbortSignal.timeout(5000));
  assert.equal(ok.candidates[0]?.id,'ok');
 }finally{await store.close();rmSync(directory,{recursive:true,force:true});}
});
