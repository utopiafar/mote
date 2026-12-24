import {rejectPgWrites} from './fixtures/pg-writer.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId,type MaterialDraft,type MaterialAppendDraft} from '../src/materials.js';
import {MaterialOrganizerRuntime} from '../src/material-organizers.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {Operations} from '../src/operations.js';
import {randomUUID} from 'node:crypto';

async function fixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-material-index-'));
  const store=await openTestStore(directory),materials=new MaterialStore(store),engine=new ExecutionEngine(store);
  const index=materials.bindIndexEngine(engine);
  t.after(async()=>{await index.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  return {directory,store,materials,engine,index};
}
function draft(externalId='generated-document'):MaterialDraft {
  return {id:materialId('generated-index-source',externalId),kind:'mote.message',schemaVersion:1,title:'Generated document',
    origin:{sourceId:'generated-index-source',externalId},members:[{id:'original',kind:'source-item',ref:'generated:original'}],
    blocks:[{id:'body',kind:'text',format:'plain',text:'Generated publication survives a failed search index',memberIds:['original']}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
}
// PostgreSQL maintains the GIN index atomically with the searchable row.
// Reject that row in the real transaction to exercise projection failures.
const failSearch=(store:Store)=>rejectPgWrites(store,'material_state','INSERT','material_searchable');
const searchableCount=async(store:Store)=>(await store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_searchable'"))!.n;

test('an actual organizer commits the readable Material even when FTS fails; index-only retry survives restart',async t=>{
  const {store,materials,engine,index,directory}=await fixture(t),sources=new SourceStore(store);
  const organizers=new MaterialOrganizerRuntime(store,materials,[],engine);t.after(()=>organizers.close());
  await sources.register({id:'generated-index-source',name:'Generated source',kind:'custom',deviceId:'fixture-device',platform:'import',retention:'archive'});
  await sources.upsert('generated-index-source',{externalId:'generated-document',revision:'1',observedAt:'2026-09-20T00:00:00Z',
    text:'Generated publication survives a failed search index',kind:'message',layer:'original'});
  const restore=await failSearch(store);
  await organizers.tick();
  const id=materialId('generated-index-source','generated-document'),first=(await materials.get(id))!;
  assert.ok(first);assert.match((await materials.read(first.ref)).text,/publication survives/);
  assert.equal(first.indexing.state,'failed');assert.equal(first.indexing.reason,'material_index_failed');
  const organizer=(await store.db.get("SELECT id,state,attempts FROM jobs WHERE kind='material.organizer'"))!;
  assert.equal(organizer.state,'succeeded');assert.equal(organizer.attempts,1);
  assert.equal((await new Operations(store).page({kind:'material-index'})).items[0]?.state,'failed');
  assert.equal(await searchableCount(store),0);
  await restore();await index.close();
  const reopened=await openTestStore(directory),restarted=new MaterialStore(reopened),executor=new ExecutionEngine(reopened),retried=restarted.bindIndexEngine(executor);
  try{
    assert.equal((await restarted.get(id))?.indexing.state,'failed');
    await retried.tick();assert.equal((await restarted.get(id))?.indexing.state,'failed','failed indexes await an explicit retry');
    assert.equal((await retried.retry(id)).state,'pending');await retried.tick();
    assert.equal((await restarted.get(id))?.ref,first.ref);assert.equal((await restarted.get(id))?.indexing.state,'indexed');
    assert.equal((await restarted.list({query:'publication survives'})).items[0]?.ref,first.ref);
    assert.deepEqual({...await reopened.db.get('SELECT state,attempts FROM jobs WHERE id=$1', [organizer.id])},{state:'succeeded',attempts:1});
    assert.equal((await new Operations(reopened).page({kind:'material-index'})).items[0]?.state,'succeeded');
  }finally{await retried.close();await executor.close();await reopened.close();}
});

test('pending index requests recover on restart and a new revision withdraws old search matches before indexing',async t=>{
  const {store,materials,index,directory}=await fixture(t),input=draft(),first=await materials.publish(input);
  await materials.setSearchable(input.id,true);assert.equal((await materials.get(input.id))?.indexing.state,'pending');
  assert.equal((await materials.list({query:'publication survives'})).items.length,0);
  await index.close();
  const reopened=await openTestStore(directory),restarted=new MaterialStore(reopened),executor=new ExecutionEngine(reopened),recovered=restarted.bindIndexEngine(executor);
  try{
    await recovered.tick();assert.equal((await restarted.list({query:'publication survives'})).items[0]?.ref,first.ref);
    const second=await restarted.publish({...input,blocks:[{...input.blocks[0]!,text:'Generated replacement contains another searchable phrase'}]},
      {expectedRevision:first.revision});
    assert.equal((await restarted.get(input.id))?.indexing.state,'pending');
    assert.equal((await restarted.list({query:'publication survives'})).items.length,0);
    assert.match((await restarted.read(first.ref)).text,/publication survives/);assert.match((await restarted.read(second.ref)).text,/replacement contains/);
    await recovered.tick();assert.equal((await restarted.list({query:'replacement contains'})).items[0]?.ref,second.ref);
    assert.equal((await restarted.list({query:'publication survives'})).items.length,0);
    assert.equal((await new Operations(reopened).detail('material-index:'+input.id)).steps.filter(s=>s.current).length,1);
  }finally{await recovered.close();await executor.close();await reopened.close();}
  assert.equal((await store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_revision' AND item_id=$1",[input.id]))!.n,2);
});

test('disabling or deleting a material while an index is prepared fences its late search grant',async t=>{
  for(const action of ['disable','forget'] as const){
    const {materials,engine,index,store}=await fixture(t),input=draft('late-'+action);await materials.publish(input);await materials.setSearchable(input.id,true);
    const read=store.db.all.bind(store.db);
    let prepared!:()=>void,release!:()=>void;
    const ready=new Promise<void>(resolve=>prepared=resolve),held=new Promise<void>(resolve=>release=resolve);
    t.mock.method(store.db,'all',async(sql:string,params?:unknown[])=>{
      const rows=await read(sql,params);
      if(sql.includes("b.kind='material_block_version'")&&params?.[0]===input.id){prepared();await held;}
      return rows;
    });
    const indexing=index.tick();
    try{
      await Promise.race([ready,indexing.then(()=>assert.fail('No projection read before commit'))]);
      if(action==='disable')await materials.setSearchable(input.id,false);else await materials.forget(input.id);
    }finally{release();}
    await indexing;await yieldTurn();
    assert.equal(await searchableCount(store),0);
    assert.equal((await engine.list({kind:'material.index'})).items[0]?.state,'superseded');
    assert.equal((await materials.list({query:'publication survives'})).items.length,0);
    if(action==='disable'){assert.equal((await materials.get(input.id))?.indexing.state,'disabled');await assert.rejects(async ()=>await index.retry(input.id),{statusCode:409});}
    else assert.equal(await materials.get(input.id),undefined);
  }
});

test('Coding append survives a failed search write and retry leaves the immutable block prefix intact',async t=>{
  const {materials,store,index}=await fixture(t),base=draft('coding-append');
  const coding:MaterialDraft={...base,kind:'mote.coding-session',members:[{id:'original',kind:'archive',ref:'archive:generated'}],
    blocks:[{id:'section-0',kind:'text',format:'markdown-fragment',text:'Generated immutable prefix ',memberIds:['original']}]};
  const first=await materials.publish(coding,{codingSnapshot:{checkpoint:'first',appendEpoch:0,headCount:1}});
  await materials.setSearchable(coding.id,true);await index.tick();
  // xmin and the stable block ID prove a retry did not rewrite the prefix.
  const prefixRow=()=>store.db.get("SELECT id,xmin::text,content_text FROM material_state WHERE kind='material_block_version' AND item_id=$1 AND (metadata_json->>'idx')::int=0",[coding.id]);
  const prefix=await prefixRow();assert.ok(prefix);
  const blockCount=async()=>(await store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_block_version' AND item_id=$1",[coding.id]))!.n;
  const restore=await failSearch(store);

  const append:MaterialAppendDraft={...coding,mode:'append',baseRevision:first.revision,reuseBlocks:1,
    blocks:[{id:'section-1',kind:'text',format:'markdown-fragment',text:'Generated appended searchable tail',memberIds:['original']}]};
  const second=await materials.publish(append,{expectedRevision:first.revision,codingSnapshot:{checkpoint:'second',appendEpoch:0,headCount:2}});
  await index.tick();assert.equal((await materials.get(coding.id))?.indexing.state,'failed');
  assert.equal((await materials.read(second.ref)).text,'Generated immutable prefix Generated appended searchable tail');
  assert.equal((await materials.read(first.ref)).text,'Generated immutable prefix ');
  await restore();
  await index.retry(coding.id);await index.tick();assert.equal((await materials.list({query:'searchable tail'})).items[0]?.ref,second.ref);
  assert.equal(await blockCount(),2);
  assert.deepEqual(await prefixRow(),prefix);
  const third=await materials.publish({...append,baseRevision:second.revision,reuseBlocks:2,blocks:[{id:'section-2',kind:'text',format:'markdown-fragment',
    text:' Another generated tail',memberIds:['original']}]},{expectedRevision:second.revision,codingSnapshot:{checkpoint:'third',appendEpoch:0,headCount:3}});
  await index.tick();assert.equal(await blockCount(),3);
  assert.equal((await materials.get(coding.id))?.ref,third.ref);assert.deepEqual(await prefixRow(),prefix);
  assert.equal((await materials.list({query:'Another generated tail'})).items[0]?.ref,third.ref);
});

test('privacy deletion erases the projection with GIN unavailable and reindex cannot revive the old content',async t=>{
  const {materials,store,index}=await fixture(t),captureId=randomUUID();
  await store.ingest({id:captureId,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'note',
    capturedAt:'2026-09-20T00:00:00Z',durationMs:0,ocrText:'Generated deletable original'});
  const input=draft('privacy-delete');input.members=[{id:'original',kind:'capture',ref:'capture:'+captureId}];
  const first=await materials.publish(input);await materials.setSearchable(input.id,true);await index.tick();
  assert.equal(await searchableCount(store),1);
  const definition=(await store.db.get("SELECT pg_get_indexdef('material_search_text'::regclass) ddl"))!.ddl;
  await store.db.exec('DROP INDEX material_search_text');
  assert.equal((await store.delete(captureId)).deleted,1);assert.equal(await materials.get(first.ref),undefined);
  assert.equal((await store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_revision'"))!.n,0);
  assert.equal(await searchableCount(store),0);
  assert.equal((await store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='material_index_request' AND item_id=$1",[input.id]))!.n,0);
  const replacement=draft('new-after-delete'),second=await materials.publish({...replacement,blocks:[{...replacement.blocks[0]!,text:'Generated replacement searchable token'}]});
  await materials.setSearchable(replacement.id,true);await store.db.exec(definition);await index.tick();
  assert.equal((await materials.list({query:'replacement searchable'})).items[0]?.ref,second.ref);
  await store.db.exec('REINDEX INDEX material_search_text');assert.equal((await materials.list({query:'replacement searchable'})).items[0]?.ref,second.ref);
  assert.equal((await materials.list({query:'publication survives'})).items.length,0);
  await store.db.exec('DROP INDEX material_search_text');assert.equal(await materials.forget(replacement.id),true);
  assert.equal(await materials.get(second.ref),undefined);
});

test('reusing the same Coding material key cannot expose an obsolete search projection',async t=>{
  const {materials,store,index,engine}=await fixture(t);
  const coding=(externalId:string,text:string):MaterialDraft=>({...draft(externalId),kind:'mote.coding-session',
    members:[{id:'original',kind:'archive',ref:'archive:generated'}],
    blocks:[{id:'section-0',kind:'text',format:'markdown-fragment',text,memberIds:['original']}]});
  const old=coding('old-coding','GeneratedOldSearchToken');
  await materials.publish(old,{codingSnapshot:{checkpoint:'old',appendEpoch:0,headCount:1}});await materials.setSearchable(old.id,true);await index.tick();
  const oldRow=await store.db.get("SELECT id,revision FROM material_state WHERE kind='material_searchable' AND item_id=$1",[old.id]);assert.ok(oldRow);
  // Stable material keys replace SQLite rowid reuse. Test rollback and real
  // deletion against the same key, then pump the next grant independently.
  await assert.rejects(store.db.transaction(async()=>{
    await materials.forget(old.id);assert.equal(await searchableCount(store),0);
    throw Error('Undo generated removal');
  }),/Undo generated removal/);
  assert.equal((await materials.list({query:'GeneratedOldSearchToken'})).items[0]?.id,old.id);
  await store.db.transaction(async()=>{await materials.forget(old.id);});
  assert.equal(await searchableCount(store),0);
  const next=coding('old-coding','GeneratedNewSearchToken');
  await materials.publish(next,{codingSnapshot:{checkpoint:'new',appendEpoch:0,headCount:1}});await materials.setSearchable(next.id,true);
  assert.equal(next.id,old.id);assert.equal(await searchableCount(store),0);
  await index.retry(next.id);
  // The global pump can run the new grant before a projection sweep.

  await engine.drain((await engine.list({kind:'material.index',state:'waiting'})).items.map(step=>step.id));
  assert.equal((await materials.list({query:'GeneratedNewSearchToken'})).items[0]?.id,next.id);
  assert.equal((await materials.list({query:'GeneratedOldSearchToken'})).items.length,0);
  const replacement=await store.db.get("SELECT id,revision FROM material_state WHERE kind='material_searchable' AND item_id=$1",[next.id]);
  assert.equal(replacement?.id,oldRow.id);assert.notEqual(replacement?.revision,oldRow.revision);
  await store.db.exec('REINDEX INDEX material_search_text');
  assert.equal((await materials.list({query:'GeneratedNewSearchToken'})).items[0]?.id,next.id);
});
