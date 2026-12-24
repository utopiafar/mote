import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import {bumpProjectionRevision, projectionRevisionSource, readProjectionRevision} from '../src/projection-revisions.js';
import {InvalidationCoordinator} from '../src/invalidation-coordinator.js';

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
