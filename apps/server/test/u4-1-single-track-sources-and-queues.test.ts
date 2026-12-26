import {setFixtureModelProcessing} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { RETIRED_U4_1_TABLES } from './fixtures/retired-tables.js';

const inactive = {
  configured: false,
  query: async () => { throw Error('No fixture model call authorized'); },
  close: async () => {},
};

const config = (dataDir: string): ConfigurationPlatformOptions => ({
  path: join(dataDir, 'mote.yaml'),
  privateCredential: { token: 'generated-u4-1-owner-token', tokenPath: 'generated' },
  initialDocument: {
    version: 1,
    revision: 0,
    storage: { dataDir, maxExportBytes: 20_000_000 },
    server: { profile: 'test', host: '127.0.0.1', port: 0, allowedOrigins: [] },
    execution: { insightIntervalHours: 0 },
    models: {
      deployment: {
        model: '',
        baseUrl: 'https://generated.invalid',
        apiKey: '',
        allowUnauthenticatedLocal: false,
        protocol: 'deepseek',
        reasoningEffort: 'high',
      },
      embedding: { model: '', baseUrl: '', apiKey: '' },
    },
    diagnostics: { level: 'silent' },
  },
});

test('U4-1: retires 8 source/settings/sub-queue tables, preserves /api/sources DTOs and keeps lazy v2 sources isolated', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-u4-1-'));
  const node = await buildApp(config(dir), { agent: inactive, backgroundWorker: false });
  t.after(async () => {
    await node.app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = node.store.db;
  const headers = { authorization: 'Bearer generated-u4-1-owner-token' };

  for (const table of RETIRED_U4_1_TABLES) {
    assert.equal(
      await db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname=$1", [table]),
      undefined,
      `retired table ${table} must not exist`,
    );
  }
  assert.equal((await db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value, '8');
  // The setting is now materialized at the first owner command.
  await setFixtureModelProcessing(node,'off');
  assert.ok(await db.get("SELECT value FROM runtime_state WHERE key='background-model-authorization'"));

  // Lazy IngestPipeline placeholder sources (config_json='{}') must not leak into /api/sources.
  const capRes = await node.app.inject({
    method: 'POST',
    url: '/api/captures',
    headers,
    payload: {
      id: randomUUID(),
      deviceId: 'generated-dev',
      deviceName: 'Generated Dev',
      platform: 'macos',
      capturedAt: '2026-12-18T00:00:00.000Z',
      durationMs: 0,
      source: 'note',
      ocrText: 'Hello Clean v2',
      privacy: { excluded: false, redacted: false, mode: 'none' },
    },
  });
  assert.ok(capRes.statusCode >= 200 && capRes.statusCode < 300, `capture ingest failed: ${capRes.statusCode} ${capRes.body}`);
  const beforeList = await node.app.inject({ url: '/api/sources', headers });
  assert.equal(beforeList.statusCode, 200);
  const beforeIds = (beforeList.json() as { items?: Array<{ id: string }>; sources?: Array<{ id: string }> }).items?.map(s => s.id)
    ?? (beforeList.json() as { sources?: Array<{ id: string }> }).sources?.map(s => s.id)
    ?? [];
  assert.ok(!beforeIds.some(id => id.startsWith('device:')), `lazy source leaked into /api/sources: ${beforeIds.join(',')}`);

  // Register source, upsert 2 revisions, verify history/head, tombstone deletion, and 410 on deleted revision.
  const registered = await node.sources.register({
    id: 'u4-1-src',
    name: 'U4-1 Source',
    kind: 'custom',
    deviceId: 'generated-dev',
    platform: 'import',
  });
  assert.equal(registered.id, 'u4-1-src');
  assert.equal((await db.get('SELECT kind, enabled FROM sources WHERE id=$1', ['u4-1-src']))?.kind, 'custom');

  const r1 = await node.sources.upsert('u4-1-src', {
    externalId: 'doc-1',
    revision: 'rev-1',
    observedAt: '2026-12-18T01:00:00.000Z',
    kind: 'message',
    layer: 'original',
    title: 'First',
    text: 'Body v1',
  });
  const r2 = await node.sources.upsert('u4-1-src', {
    externalId: 'doc-1',
    revision: 'rev-2',
    observedAt: '2026-12-18T02:00:00.000Z',
    kind: 'message',
    layer: 'original',
    title: 'Second',
    text: 'Body v2',
  });
  assert.equal((await node.sources.getItem('u4-1-src', 'doc-1'))?.captureId, r2.id);
  assert.equal((await node.sources.history('u4-1-src', 'doc-1')).length, 2);

  // Soft delete via Store keeps source_version tombstone -> 410 on duplicate re-ingest.
  await node.store.delete(r1.id);
  await assert.rejects(
    () => node.sources.upsert('u4-1-src', {
      externalId: 'doc-1',
      revision: 'rev-1',
      observedAt: '2026-12-18T01:00:00.000Z',
      kind: 'message',
      layer: 'original',
      title: 'First',
      text: 'Body v1',
    }),
    { statusCode: 410 },
  );

  // Update owner account & context & toggle enabled.
  const updated = await node.sources.update('u4-1-src', { enabled: false, ownerRelation: 'owner' });
  assert.equal(updated.enabled, false);
  assert.equal((await db.get('SELECT enabled FROM sources WHERE id=$1', ['u4-1-src']))?.enabled, false);

  // Delete source removes it cleanly without FK errors.
  assert.equal(await node.sources.deleteSource('u4-1-src'), true);
  await assert.rejects(async () => await node.sources.getSource('u4-1-src'), { statusCode: 404 });
  assert.deepEqual(await db.all('SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND contype=\'f\' AND NOT convalidated'), []);
});
