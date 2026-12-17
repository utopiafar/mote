import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { SourceStore } from '../src/sources.js';
import { MaterialStore, materialId } from '../src/materials.js';
import { SourcePipelineRuntime } from '../src/source-pipelines.js';
import { EvidenceReader } from '../src/evidence-reader.js';
import { testScope } from './fixtures/plugin-scope.js';

const item = (i: number, session = 'session-a', text = 'Generated user requirement and reply.') => ({
  externalId: 'event-' + i,
  revision: '1',
  observedAt: '2026-09-24T01:00:00.000Z',
  kind: 'message',
  layer: 'snapshot',
  text,
  document: {
    contentRole: 'transcript',
    coding: {
      version: 1,
      provider: 'codex',
      sessionId: session,
      projectKey: 'generated-project',
      eventId: String(i).padStart(6, '0'),
      role: 'user',
      attribution: 'human',
      part: 0,
      parts: 1,
    },
  },
});

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-source-pipeline-'));
  const store = new Store(directory);
  const materials = new MaterialStore(store);
  const runtime = new SourcePipelineRuntime(store, materials, [], testScope(t));
  await runtime.ready;
  const sources = new SourceStore(store, runtime);
  sources.register({ id: 'coding', name: 'Generated Coding', kind: 'coding-agent', deviceId: 'generated-device', platform: 'macos' });
  const reader = new EvidenceReader(store, sources, undefined, undefined, undefined, materials, runtime);
  t.after(async () => {
    await runtime.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, store, materials, runtime, sources, reader };
}

test('1,000 raw coding events fold into 1 canonical conversation item and 1 searchable Material without polluting captures', async t => {
  const { store, materials, runtime, sources } = await fixture(t);
  await sources.upsertBatch('coding', Array.from({ length: 1000 }, (_, i) => item(i, 'session-a', `Generated turn ${i} token-${i}`)));
  await runtime.tick();
  assert.equal(Number((store.db.prepare('SELECT count(*) n FROM captures').get() as { n: number }).n), 0);
  assert.equal(Number((store.db.prepare("SELECT count(*) n FROM items WHERE source_id='coding' AND modality='conversation'").get() as { n: number }).n), 1);
  const list = materials.list();
  assert.equal(list.items.length, 1);
  assert.equal(materials.list({ query: 'token-999' }).items.length, 1);
});

test('duplicate replay is idempotent, conflicting revision is rejected with 409, and restart preserves state', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-source-pipeline-replay-'));
  let store = new Store(directory);
  let materials = new MaterialStore(store);
  let runtime = new SourcePipelineRuntime(store, materials, [], testScope(t));
  await runtime.ready;
  let sources = new SourceStore(store, runtime);
  sources.register({ id: 'coding', name: 'Generated Coding', kind: 'coding-agent', deviceId: 'dev', platform: 'macos' });
  t.after(async () => {
    await runtime.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const first = await sources.upsert('coding', item(1, 's1', 'Stable coding text'));
  assert.equal(first.duplicate, false);
  const rev1 = materials.list().items[0]!.revision;

  const replay = await sources.upsert('coding', item(1, 's1', 'Stable coding text'));
  assert.equal(replay.id, first.id);
  assert.equal(replay.duplicate, true);
  assert.equal(materials.list().items[0]!.revision, rev1);

  await assert.rejects(sources.upsert('coding', item(1, 's1', 'Mutated coding text')), { statusCode: 409 });

  await runtime.close();
  store.close();
  store = new Store(directory);
  materials = new MaterialStore(store);
  runtime = new SourcePipelineRuntime(store, materials, [], testScope(t));
  await runtime.ready;
  sources = new SourceStore(store, runtime);
  assert.equal((await sources.upsert('coding', item(1, 's1', 'Stable coding text'))).duplicate, true);
  assert.match(materials.read(materials.list().items[0]!.ref, { length: 12000 }).text, /Stable coding text/);
});

test('multi-part events wait until complete and index can be disabled per source', async t => {
  const { materials, runtime, sources } = await fixture(t);
  runtime.configure('coding', { index: false });
  const base = item(0, 's-part');
  await sources.upsert('coding', {
    ...base,
    externalId: 'p0',
    text: 'FIRST_HALF_',
    document: { ...base.document, coding: { ...base.document.coding, eventId: 'evt-split', part: 0, parts: 2 } },
  });
  const pending = materials.get(materialId('coding', JSON.stringify(['codex', 'generated-project', 's-part'])))!;
  assert.equal(pending.coverage.state, 'partial');
  assert.equal(pending.artifacts?.find(a => a.key === 'conversation')?.state, 'pending');

  await sources.upsert('coding', {
    ...base,
    externalId: 'p1',
    text: 'SECOND_HALF',
    document: { ...base.document, coding: { ...base.document.coding, eventId: 'evt-split', part: 1, parts: 2 } },
  });
  const ready = materials.get(materialId('coding', JSON.stringify(['codex', 'generated-project', 's-part'])))!;
  assert.equal(ready.coverage.state, 'complete');
  assert.equal(ready.artifacts?.find(a => a.key === 'conversation')?.state, 'ready');
  assert.match(materials.read(ready.ref, { length: 12000 }).text, /FIRST_HALF_/);
  assert.equal(materials.list({ query: 'FIRST_HALF_' }).items.length, 0);
});

test('short Chinese search, revision move, forget erasure, and quiesce/close memory authority', async t => {
  const { store, materials, runtime, sources } = await fixture(t);
  await sources.upsert('coding', item(1, 'session-a', '需要核对架构收口方案'));
  await runtime.tick();
  assert.equal(materials.list({ query: '收口方案' }).items.length, 1);

  // Move event-1 to session-b via newer revision
  await sources.upsert('coding', {
    ...item(1, 'session-b', '已迁移到新会话'),
    revision: '2',
    observedAt: '2026-09-25T01:00:00.000Z',
  });
  await runtime.tick();
  assert.equal(materials.list({ query: '已迁移到新会话' }).items.length, 1);
  assert.equal(materials.list({ query: '收口方案' }).items.length, 0);

  // Quiesce preserves memoryAllowed; close revokes it.
  runtime.quiesce();
  assert.equal(runtime.memoryAllowed('coding'), true);
  runtime.start();

  const res = runtime.forget('coding');
  assert.equal(res.erased, true);
  assert.equal(res.sourcePaused, true);
  assert.equal(sources.getSource('coding').enabled, false);
  assert.equal(materials.list().items.length, 0);
  assert.equal(Number((store.db.prepare("SELECT count(*) n FROM items WHERE source_id='coding'").get() as { n: number }).n), 0);

  await runtime.close();
  assert.equal(runtime.memoryAllowed('coding'), false);
});
