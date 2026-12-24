import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {openTestStore} from './helpers/pg-test-harness.js';

test('generated stores use private databases and reopen committed state only in the same directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mote-store-fixture-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const dir = join(root, 'one');
  const [a, b] = await Promise.all([openTestStore(dir), openTestStore(join(root, 'two'))]);
  const read = (store: typeof a) => store.db.get("SELECT value FROM runtime_state WHERE key='probe'");
  try {
    assert.deepEqual(await a.db.get('SELECT inet_server_addr() AS address'), {address:null});
    await a.db.run("INSERT INTO runtime_state(key,value) VALUES('probe','generated')");
    assert.equal(await read(b), undefined);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
  const reopened = await openTestStore(dir);
  try {
    assert.deepEqual(await read(reopened), {value:'generated'});
  } finally {
    await reopened.close();
  }
});

test('server suite starts without an inherited external database target', () => {
  // Never print a URL or a password in an assertion message.
  assert.equal(Boolean(process.env.MOTE_DATABASE_URL?.trim()), false);
  assert.equal(Boolean(process.env.PGHOSTADDR?.trim()), false);
});
