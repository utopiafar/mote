import test from 'node:test';
import assert from 'node:assert/strict';
import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import {IngestPipeline} from '../src/ingest-pipeline.js';

const note = {modality:'document',sourceId:'src-notes',sourceKind:'notes',externalId:'n1',
  revision:'1',deviceId:'dev-1',platform:'macos',observedAt:'2026-10-10T10:00:00.000Z',
  title:'Note',text:'生成测试'} as const;

test('canonical ingest serializes replay and precedence, rejects stale output and rolls back cursors',async t=>{
  const {db,close}=await createTestPgDatabase();
  t.after(close);
  const ingest=new IngestPipeline(db);
  const results=await Promise.all(Array.from({length:10},()=>ingest.ingest(note)));
  assert.equal(results.filter(item=>item.created).length,1);
  const id=results[0].id;
  assert.ok(results.every(item=>item.id===id));
  await assert.rejects(ingest.ingest({...note,text:'different'}),{statusCode:409});
  await assert.rejects(db.transaction(async()=>{
    await ingest.ingest({...note,revision:'2'});
    throw Error('rollback');
  }), /rollback/);
  await ingest.recordOutput({itemId:id,kind:'ocr',contentText:'文字'});
  assert.ok(await db.get("SELECT id FROM items WHERE search_text ILIKE '%文字%' AND context_at=occurred_at"));
  await ingest.ingest({...note,revision:'3'});
  await assert.rejects(ingest.recordOutput({itemId:id,kind:'ocr',expectedRevision:'1',contentText:'stale'}),{statusCode:409});
  assert.equal((await db.get('SELECT search_text FROM items WHERE id=$1',[id]))?.search_text,'Note\n生成测试');
  const siblings=await Promise.all(['upload','local-files','import'].map(sourceKind=>ingest.ingest({
    ...note,sourceKind,sourceId:sourceKind,semanticFingerprint:'a'.repeat(64)
  })));
  assert.deepEqual(await db.all('SELECT id FROM items WHERE semantic_fingerprint IS NOT NULL AND canonical_item_id IS NULL'),[{id:siblings[1].id}]);
  const changes=await db.all('SELECT seq FROM changes ORDER BY seq');
  assert.ok(changes.length>=5);
  assert.deepEqual(changes,changes.map((_,i)=>({seq:i+1})));
});

import {ContextReadService} from '../src/context-read-service.js';

test('scoped substring retrieval handles short CJK, literal wildcards and revoked authorization',async t=>{
  const {db,close}=await createTestPgDatabase();
  t.after(close);
  const ingest=new IngestPipeline(db);
  const reader=new ContextReadService(db);
  const {id}=await ingest.ingest(note);
  await ingest.recordOutput({itemId:id,kind:'structured_fact',contentText:'derived'});
  assert.equal((await reader.searchFts('测试'))[0]?.outputs?.[0].contentText,'derived');
  assert.equal((await reader.searchFts('%')).length,0);
  assert.equal((await reader.searchFts('生成测',{excludedSourceIds:['device:dev-1']})).length,0);
  await db.run("INSERT INTO runtime_state(key,value) VALUES('background-model-authorization',$1)",[{state:'off'}]);
  assert.equal((await reader.query({mode:'background'})).length,0);
  await ingest.upsertSource({id:note.sourceId,kind:'notes',excluded:true});
  assert.equal(await reader.getById(id),undefined);
  assert.deepEqual(await reader.getOutputs(id),[]);
});

import {hydrateDerivedCaptureText} from '../src/ingest-adapters.js';

test('replacement promotes the old dedup group, revokes stale facts and refuses outputs on excluded sources',async t=>{
  const {db,close}=await createTestPgDatabase();
  t.after(close);
  const ingest=new IngestPipeline(db),reader=new ContextReadService(db);
  const fp='a'.repeat(64);
  const a={...note,sourceKind:'local-files',semanticFingerprint:fp};
  const {id}=await ingest.ingest(a);
  const peer=await ingest.ingest({...note,sourceId:'upload',sourceKind:'upload',semanticFingerprint:fp});
  assert.equal(peer.canonicalItemId,id);
  await db.run("INSERT INTO memories(id,status) VALUES('old-memory','published')");
  await db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id) VALUES('memory','old-memory','item',$1)",[id]);
  await ingest.ingest({...a,revision:'2',text:'移动记录',semanticFingerprint:'b'.repeat(64)});
  assert.equal((await reader.query()).length,2);
  assert.equal((await db.get("SELECT status FROM memories WHERE id='old-memory'"))?.status,'stale');
  assert.equal((await hydrateDerivedCaptureText(db,[id])).get(id),'移动记录');
  await ingest.upsertSource({id:note.sourceId,kind:'local-files',excluded:true});
  await assert.rejects(ingest.recordOutput({itemId:id,kind:'ocr',contentText:'late'}),{statusCode:404});
  assert.equal((await hydrateDerivedCaptureText(db,[id])).size,0);
  await ingest.ingest({...a,deleted:true,revision:'3'});
  assert.equal(await db.get("SELECT id FROM memories WHERE id='old-memory'"),undefined);
});
