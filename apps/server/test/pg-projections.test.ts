import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {readDailyEvidenceStats} from '../src/daily-evidence-stats.js';
import {InvalidationCoordinator} from '../src/invalidation-coordinator.js';
import {memoryEventWatermark} from '../src/memory-lifecycle-events.js';
import {insertMemoryRow,updateMemoryRowJson} from '../src/memory-storage-schema.js';
import {currentOperationChangeCursor,readOperationChanges,linkOperationParent,linkOperation,readOperationProgress,
  hasOperationParent,removeOperationMembership} from '../src/operation-projection.js';
import {bumpProjectionRevision, projectionRevisionSource, readProjectionRevision} from '../src/projection-revisions.js';
import {createTestPgDatabase} from './helpers/pg-test-harness.js';

test('projection changes are visible locally but only published after the outer commit', async t => {
  const {db, close} = await createTestPgDatabase({max: 1});
  t.after(close);
  const source = projectionRevisionSource(db);
  const seen: string[] = [];
  t.after(source.subscribe((name, revision) => seen.push(name + '=' + revision)));
  const bus = new InvalidationCoordinator(db);
  bus.subscribe('itemsDeleted', () => seen.push('delete'));
  await db.transaction(async () => {
    await bumpProjectionRevision(db, 'library', 'library');
    assert.equal(await readProjectionRevision(db, 'library'), 1);
    await assert.rejects(db.transaction(async () => {
      await bus.onItemsDeleted({});
      assert.equal((await source.snapshot()).library, 2);
      throw Error('abort child');
    }), /abort child/);
    assert.deepEqual(seen, []);
  });
  assert.equal(bus.authorityVersion(), 0);
  assert.deepEqual(seen.sort(), ['assistant-followup=1','library=1','nav=1']);
  await assert.rejects(db.transaction(async () => {
    await bus.onItemsDeleted({});
    throw Error('abort parent');
  }), /abort parent/);
  assert.equal(seen.length, 3);
  await Promise.all(Array.from({length: 5}, () => bus.onItemsDeleted({})));
  assert.equal((await source.snapshot()).library, 6);
  assert.equal(bus.authorityVersion(), 5);
  assert.equal(seen.filter(event => event === 'delete').length, 5);
});

test('memory mutations publish exactly committed events and derive daily counts without bucket writes',async t=>{
  const {db,close}=await createTestPgDatabase({max:1});
  t.after(close);
  const id=randomUUID(),created='2026-12-01T18:00:00.000Z';
  const memory={id,kind:'fact',domain:'personal',tier:'episode',title:'生成',statement:'记忆',status:'published',createdAt:created};
  await db.transaction(async()=>{
    await insertMemoryRow(db,id,created,memory);
    assert.equal((await insertMemoryRow(db,id,created,memory,{ignore:true})).changes,0);
    assert.equal(await memoryEventWatermark(db),1);
    await assert.rejects(db.transaction(async()=>{
      await updateMemoryRowJson(db,id,{...memory,statement:'撤销'});
      assert.equal(await memoryEventWatermark(db),2);
      throw Error('rollback');
    }),/rollback/);
  });
  const days=()=>readDailyEvidenceStats(db,'2026-12-02','2026-12-02','Asia/Shanghai');
  assert.equal((await days())[0].count,1);
  assert.equal(await memoryEventWatermark(db),1);
  assert.equal((await db.get('SELECT statement FROM memories WHERE id=$1',[id]))?.statement,'记忆');
  await updateMemoryRowJson(db,id,{...memory,status:'stale'});
  assert.deepEqual(await days(),[]);
  assert.equal(await memoryEventWatermark(db),2);
  assert.equal(await readProjectionRevision(db,'memory-results'),2);
  assert.equal((await db.get('SELECT count(*) n FROM daily_evidence_stats'))?.n,0);
});

test('operation membership is transactional and its journal orders only committed parent and step changes',async t=>{
  const {db,close}=await createTestPgDatabase({max:2});
  t.after(close);
  const store={db};
  await db.run("INSERT INTO jobs(id,operation_id,kind,state) VALUES('sample','file:child','file-step.text','running')");
  await assert.rejects(db.transaction(async()=>{
    await linkOperationParent(store,'source:root','file:child');
    assert.equal(await hasOperationParent(store,'source:root','file:child'),true);
    throw Error('abort');
  }),/abort/);
  assert.equal(await currentOperationChangeCursor(store),0);
  assert.equal(await hasOperationParent(store,'source:root','file:child'),false);
  await linkOperationParent(store,'source:root','file:child');
  await assert.rejects(linkOperationParent(store,'file:child','source:root'),/cycle/);
  await linkOperation(store,'file:child','sample');
  assert.equal((await readOperationProgress(store,'source:root'))?.state,'running');
  const cursor=await currentOperationChangeCursor(store);
  const changes=await readOperationChanges(store,0);
  assert.deepEqual(new Set(changes.ids),new Set(['file:child','source:root']));
  assert.equal(changes.cursor,cursor);
  await removeOperationMembership(store,'source:root');
  assert.equal(await readOperationProgress(store,'source:root'),undefined);
  assert.deepEqual((await readOperationChanges(store,cursor)).ids,['source:root']);
});

test('projection publication and journal allocation cannot deadlock across opposing writer orders',async t=>{
  const {db,close}=await createTestPgDatabase({max:2});
  t.after(close);
  const {allocateSequence}=await import('../src/pg-database.js');
  const left=Promise.withResolvers<void>(),right=Promise.withResolvers<void>();
  const source=projectionRevisionSource(db),seen:number[]=[];
  t.after(source.subscribe((name,revision)=>{if(name==='library')seen.push(revision);}));
  await Promise.all([
    db.transaction(async tx=>{
      await bumpProjectionRevision(db,'library');
      left.resolve();await right.promise;
      await allocateSequence(tx,'changes');
      await db.transaction(async()=>{await bumpProjectionRevision(db,'library');});
      assert.equal(await readProjectionRevision(db,'library'),3);
    },{maxRetries:0}),
    db.transaction(async tx=>{
      await allocateSequence(tx,'changes');
      right.resolve();await left.promise;
      await bumpProjectionRevision(db,'library');
    },{maxRetries:0}),
  ]);
  assert.equal(await readProjectionRevision(db,'library'),3);
  assert.equal((await source.snapshot()).nav,3);
  assert.deepEqual(seen.sort(),[1,3]);
});
