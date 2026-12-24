import {openTestStore} from './helpers/pg-test-harness.js';
import { testScope } from './fixtures/plugin-scope.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Context } from '@deepseek-ai/cordis';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { MaterialStore } from '../src/materials.js';
import { SourcePipelineRuntime } from '../src/source-pipelines.js';
import { SourceStore } from '../src/sources.js';
import { FeatureRoutes, installFeatureRoutes } from '../src/features/index.js';
import { mountCodingRoutes } from '../src/coding-conversation.js';

const codingEvent = (id: string) => ({
  externalId: id,
  revision: '1',
  observedAt: '2026-11-03T01:00:00.000Z',
  kind: 'message',
  layer: 'snapshot',
  text: 'Generated coding requirement ' + id,
  document: {
    contentRole: 'transcript',
    coding: {
      version: 1,
      provider: 'codex',
      sessionId: 'generated-session',
      projectKey: 'generated-project',
      eventId: id,
      role: 'user',
      attribution: 'human',
      part: 0,
      parts: 1,
    },
  },
});

const otherEvent = (id: string) => ({
  externalId: id,
  revision: '1',
  observedAt: '2026-11-03T01:00:00.000Z',
  kind: 'message',
  layer: 'original',
  text: 'Generated unrelated source ' + id,
});

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-coding-source-'));
  const open = async () => {
    const store = await openTestStore(directory);
    const materials = new MaterialStore(store);
    const runtime = new SourcePipelineRuntime(store, materials, [], testScope(t));
    await runtime.ready;
    const sources = new SourceStore(store, runtime);
    const app = Fastify();
    const root = new Context();
    const featureRoutes = new FeatureRoutes(root, app);
    await installFeatureRoutes(featureRoutes, [
      { id: 'mote.coding', mount: a => mountCodingRoutes(a, { runtime, sources, store, isAvailable: () => runtime.isAccepting() }) },
    ]);
    await app.ready();
    return { store, materials, runtime, sources, app, root, featureRoutes };
  };
  let current = await open();
  const close = async () => {
    const s = current;
    await s.featureRoutes.close();
    await s.app.close();
    await s.runtime.close();
    await s.materials.index?.close();
    await s.store.close();
    await s.root.fiber.dispose();
  };
  t.after(async () => {
    await close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    get state() {
      return current;
    },
    async restart() {
      await close();
      current = await open();
    },
  };
}

test('coding conversation pipeline fences routes/intake on quiesce and retains conversation across restart', async t => {
  const f = await fixture(t);
  const s = f.state;
  await s.sources.register({ id: 'coding', name: 'Generated Coding', kind: 'coding-agent', deviceId: 'generated-device', platform: 'macos' });
  await s.sources.register({ id: 'other', name: 'Generated other source', kind: 'custom', deviceId: 'generated-device', platform: 'import' });

  await s.sources.upsert('coding', codingEvent('one'));
  const initial = await s.app.inject('/api/coding/uploads');
  assert.equal(initial.statusCode, 200, initial.body);
  assert.equal(initial.json().items[0].received.events, 1);
  assert.match((await s.materials.read((await s.materials.list()).items[0]!.ref, { length: 12000 })).text, /Generated coding requirement one/);

  // Stored directly as 1 conversation item in `items` (no legacy archive heads).
  const convRows = await s.store.db
    .all("SELECT id, modality, content_text FROM items WHERE source_id='coding' AND modality='conversation'") as Array<{ id: string; modality: string; content_text: string }>;
  assert.equal(convRows.length, 1);
  assert.match(convRows[0]!.content_text, /Generated coding requirement one/);

  s.runtime.quiesce();
  assert.equal((await s.app.inject('/api/coding/uploads')).statusCode, 503);
  assert.equal((await s.app.inject({ method: 'PUT', url: '/api/source-pipelines/coding', payload: { settleSeconds: 0 } })).statusCode, 503);
  await assert.rejects(s.sources.upsert('coding', codingEvent('quiesced')), { statusCode: 409 });

  s.runtime.start();
  const restored = await s.app.inject('/api/coding/uploads');
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.json().items[0].received.events, 1);
  await s.sources.upsert('coding', codingEvent('two'));
  assert.equal((await s.app.inject('/api/coding/uploads')).json().items[0].received.events, 2);
  assert.match((await s.materials.read((await s.materials.list()).items[0]!.ref, { length: 12000 })).text, /Generated coding requirement two/);

  await f.restart();
  const restarted = f.state;
  const afterRestart = await restarted.app.inject('/api/coding/uploads');
  assert.equal(afterRestart.statusCode, 200, afterRestart.body);
  assert.equal(afterRestart.json().items[0].received.events, 2);
  const text = (await restarted.materials.read((await restarted.materials.list()).items[0]!.ref, { length: 12000 })).text;
  assert.match(text, /Generated coding requirement one/);
  assert.match(text, /Generated coding requirement two/);

  // Forget erases both material and conversation item and pauses the source.
  const forgotten = await restarted.app.inject({ method: 'DELETE', url: '/api/source-pipelines/coding' });
  assert.equal(forgotten.statusCode, 200, forgotten.body);
  assert.equal((await restarted.sources.getSource('coding')).enabled, false);
  assert.equal((await restarted.materials.list()).items.length, 0);
  assert.equal(
    Number((await restarted.store.db.get("SELECT count(*) n FROM items WHERE source_id='coding' AND modality='conversation'") as { n: number }).n),
    0,
  );
  await restarted.sources.upsert('other', otherEvent('after-forget'));
});

test('coding conversation ingest rejects items without explicit session identity without corrupting store', async t => {
  const f = await fixture(t);
  const s = f.state;
  await s.sources.register({ id: 'coding', name: 'Generated Coding', kind: 'coding-agent', deviceId: 'generated-device', platform: 'macos' });
  await s.sources.register({ id: 'other', name: 'Generated other source', kind: 'custom', deviceId: 'generated-device', platform: 'import' });

  const invalid = { ...codingEvent('invalid'), document: { contentRole: 'transcript' } };
  await assert.rejects(s.sources.upsert('coding', invalid), /Coding source requires explicit session identity/);
  assert.equal(
    Number((await s.store.db.get("SELECT count(*) n FROM items WHERE source_id='coding'") as { n: number }).n),
    0,
  );
  await s.sources.upsert('other', otherEvent('after-invalid'));
  assert.equal((await s.store.db.get('SELECT 1 AS ok'))?.ok,1);
});
