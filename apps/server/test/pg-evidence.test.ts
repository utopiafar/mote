import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {captureSchema} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {readDailyEvidenceStats} from '../src/daily-evidence-stats.js';
import {readProjectionRevision} from '../src/projection-revisions.js';

const note=(ocrText='生成资料')=>captureSchema.parse({id:randomUUID(),deviceId:'generated',deviceName:'Generated',
  platform:'import',source:'note',capturedAt:'2026-09-20T20:00:00Z',durationMs:0,ocrText});
async function fixture(t:import('node:test').TestContext){
  const directory=mkdtempSync('/tmp/mote-pg-core-');
  const stores:EvidenceStore[]=[];
  t.after(async()=>{for(const s of stores)await s.close();rmSync(directory,{recursive:true,force:true});});
  const store=await EvidenceStore.open(directory,{databaseUrl:'',embeddingEnabled:true});
  stores.push(store);
  return {store,stores};
}

test('capture replay, per-member rollback, durable callbacks and committed cursors survive restart',async t=>{
  const {store,stores}=await fixture(t);
  const inputs=Array.from({length:10},()=>note());
  const acks=await Promise.all(inputs.map(item=>store.ingest(item)));
  assert.ok(acks.every(a=>!a.duplicate));
  assert.deepEqual((await store.updates(0)).items.map(i=>i.seq),inputs.map((_,i)=>i+1));
  assert.equal((await store.ingest(inputs[0])).duplicate,true);
  await assert.rejects(store.ingest({...inputs[0],ocrText:'conflict'}),{statusCode:409});
  const revision=await readProjectionRevision(store.db,'library');
  await assert.rejects(store.ingest(note(),async()=>{await store.db.query('SELECT 1');throw Error('denied');}),/denied/);
  assert.equal(await readProjectionRevision(store.db,'library'),revision);
  const members=[note(),note(),note()];
  const settled=await store.ingestSettled(members,undefined,async(_,i)=>{if(i===1)throw Error('denied');});
  assert.deepEqual(settled.map(r=>!!r.result),[true,false,true]);
  assert.equal(await store.changeCursor(),12);
  assert.equal((await store.list({limit:3})).totalCount,12);
  await store.close();
  const reopened=await EvidenceStore.open(store.directory,{databaseUrl:''});
  stores.push(reopened);
  assert.equal((await reopened.search({query:'资料'})).length,12);
  assert.equal((await reopened.evidence([members[1].id])).length,0);
  const counts=await readDailyEvidenceStats(reopened.db,'2026-09-21','2026-09-21','Asia/Shanghai');
  assert.equal(counts[0].count,12);
});

test('archive, stale vectors, delete rollback, revocation and tombstones',async t=>{
  const {store,stores}=await fixture(t);
  const n=note();
  await store.ingest(n);
  await store.archive.aggregate();
  assert.equal(await store.archive.artifactCount(),1);
  const fingerprint=await store.archive.fingerprint(n.id);
  assert.ok(fingerprint);
  await store.db.run("INSERT INTO memories(id,status) VALUES('memory-a','published')");
  await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id) VALUES('memory','memory-a','item',$1)",[n.id]);
  await assert.rejects(store.db.transaction(async()=>{
    await store.forget(n.id);
    throw Error('abort');
  }),/abort/);
  assert.equal(await store.archive.artifactCount(),1);
  assert.equal((await store.evidence([n.id])).length,1);
  const committed=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const deletion=store.db.transaction(async()=>{
    await store.forget(n.id);
    committed.resolve();
    await resume.promise;
  });
  await committed.promise;
  const stale=store.indexed(n.id,[1,0],'model');
  resume.resolve();
  await deletion;
  assert.equal(await stale,false);
  await assert.rejects(store.archive.save('stale','group','r',{kind:'segment',text:'stale',metadata:{}},
    [{id:n.id,fingerprint}],'parser','1','test'),/evidence_changed/);
  assert.equal(await store.archive.artifactCount(),0);
  assert.equal((await store.search({query:'资料'})).length,0);
  assert.equal(await store.db.get("SELECT id FROM memories WHERE id='memory-a'"),undefined);
  assert.ok(await store.db.get("SELECT id FROM memory_provider_evidence_revocations WHERE id=$1 AND state='submitted'",[n.id]));
  await assert.rejects(store.ingest(n),{statusCode:410});
});

import {scanVectors,revalidateCandidates} from '../src/vector-work.js';

test('pgvector ranks only matching dimensions and models and rechecks a raced delete',async t=>{
  const {store}=await fixture(t);
  const records=[note(),note(),note(),note()];
  await store.ingestBatch(records);
  for(const [i,v] of [[0,1],[1,0],[1,0,0],[1,0]].entries())await store.indexed(records[i].id,v,i===3?'other':'model');
  const scope=store.vectorQuery('model');
  const [scan]=await scanVectors({db:store.db,queries:[scope],vector:[1,0],limit:10},new AbortController().signal);
  assert.deepEqual(scan.candidates.map(c=>c.id),[records[1].id,records[0].id]);
  assert.equal(scan.coverage.invalid,1);
  await store.forget(records[1].id);
  assert.deepEqual((await revalidateCandidates(store.db,scope,scan)).map(c=>c.id),[records[0].id]);
});
