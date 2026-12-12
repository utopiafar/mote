import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { StatementSync } from 'node:sqlite';
import Fastify from 'fastify';
import { FILE_PART_BYTES } from '@mote/shared';
import { buildApp } from '../src/app.js';
import { MediaAssets, MEDIA_CATALOG } from '../src/media-assets.js';
import { mediaModelsFeature } from '../src/features/media.js';
import { FUNASR_PROTOCOL } from '../src/funasr-contract.js';
import { registerModelSettingsRoutes } from '../src/plugins/model-settings-routes.js';
import type { ModelSettingsStore } from '../src/model-settings.js';

const token = 'generated-swr-async-e2e-token-1234567890';
const ownerHeaders = { authorization: `Bearer ${token}`, 'x-mote-ingress-version': '2' };
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-swr-async-e2e-'));
  const runtime = await buildApp(
    {
      path: join(directory, 'mote.yaml'),
      privateCredential: { token, tokenPath: 'fixture-only' },
      initialDocument: {
        version: 1,
        revision: 0,
        storage: { dataDir: directory, maxExportBytes: 16_000_000 },
        server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
        execution: { insightIntervalHours: 0 },
        models: {
          deployment: {
            model: '',
            apiKey: '',
            allowUnauthenticatedLocal: false,
            protocol: 'deepseek',
            reasoningEffort: 'high',
          },
          embedding: { model: '', baseUrl: '', apiKey: '' },
        },
      },
    },
    { backgroundWorker: false, webRoot: join(directory, 'no-web') },
  );
  t.after(async () => {
    await runtime.app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { ...runtime, directory };
}

test('E2E: async multi-part file & archived-file streaming serves exact bytes, supports Range, and aborts on mid-stream deletion', async t => {
  const { app, store, sources, files, archivedFiles } = await fixture(t);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });

  // 1. Multi-part archived file (5 MiB = 3 parts of 2 MiB)
  const payload = randomBytes(FILE_PART_BYTES * 2 + 256 * 1024);
  const expectedHash = sha256(payload);
  const archived = archivedFiles.put({
    name: 'generated-large.bin',
    mimeType: 'application/octet-stream',
    bytes: payload,
  });

  // Stream over real loopback HTTP while issuing concurrent /api/health
  const [archivedRes, healthRes] = await Promise.all([
    fetch(`${address}/api/archived-files/${archived.id}/content`, { headers: ownerHeaders }),
    fetch(`${address}/api/health`),
  ]);
  assert.equal(archivedRes.status, 200);
  assert.equal(healthRes.status, 200);
  const downloaded = Buffer.from(await archivedRes.arrayBuffer());
  assert.equal(downloaded.length, payload.length);
  assert.equal(sha256(downloaded), expectedHash);

  // 2. Multi-part native file (FileStore) over real HTTP with full & Range 206 reads
  sources.register({
    id: 'generated-files-src',
    name: 'Generated files',
    kind: 'custom',
    deviceId: 'generated-mac',
    platform: 'macos',
    retention: 'archive',
  });
  const begin = files.begin(
    {
      sourceId: 'generated-files-src',
      relativePath: 'recordings/sample.bin',
      sizeBytes: payload.length,
      sha256: expectedHash,
      previousRevision: null,
      item: {
        externalId: 'recordings/sample.bin',
        revision: 'r1',
        observedAt: '2026-10-15T10:00:00.000Z',
        kind: 'file',
        layer: 'original',
        title: 'sample.bin',
        mimeType: 'application/octet-stream',
        text: '',
      },
    },
    () => {},
  );
  assert.ok('uploadId' in begin);
  for (let part = 0; part * FILE_PART_BYTES < payload.length; part++) {
    const slice = payload.subarray(part * FILE_PART_BYTES, (part + 1) * FILE_PART_BYTES);
    files.part(begin.uploadId, part, slice, () => {});
  }
  const committed = await files.commit(begin.uploadId, () => {});
  const fileId = committed.id;

  const fullRes = await fetch(`${address}/api/files/${fileId}/content`, { headers: ownerHeaders });
  assert.equal(fullRes.status, 200);
  const fullBytes = Buffer.from(await fullRes.arrayBuffer());
  assert.equal(sha256(fullBytes), expectedHash);

  const rangeStart = FILE_PART_BYTES - 128;
  const rangeEnd = FILE_PART_BYTES + 255;
  const rangeRes = await fetch(`${address}/api/files/${fileId}/content`, {
    headers: { ...ownerHeaders, range: `bytes=${rangeStart}-${rangeEnd}` },
  });
  assert.equal(rangeRes.status, 206);
  const rangeBytes = Buffer.from(await rangeRes.arrayBuffer());
  assert.deepEqual(rangeBytes, payload.subarray(rangeStart, rangeEnd + 1));

  // 3. Mid-stream deletion of multi-part file aborts async generator immediately before yielding subsequent parts
  const iter = files.bytesAsync(fileId);
  const firstChunk = await iter.next();
  assert.equal(firstChunk.done, false);
  assert.equal(firstChunk.value.length, FILE_PART_BYTES);
  files.deleteArchive(fileId);
  await assert.rejects(() => iter.next(), /File not found|404|not found/i);
  assert.equal(store.db.prepare('SELECT 1 FROM file_versions WHERE capture_id=?').get(fileId), undefined);
});

test('E2E: SWR caches /api/storage-statistics and /api/model-settings/codex-models with explicit refresh bypass', async t => {
  const { app, directory } = await fixture(t);

  // 1. /api/storage-statistics caches filesystem walk while keeping logical breakdown fresh
  const firstStats = await app.inject({ url: '/api/storage-statistics', headers: ownerHeaders });
  assert.equal(firstStats.statusCode, 200, firstStats.body);
  const s1 = firstStats.json();
  assert.ok(typeof s1.bytes === 'number');
  assert.ok(typeof s1.logical?.bytes === 'number');

  // Create a marker file on disk; immediate warm GET uses cached physical report, while ?refresh=1 sees the new file
  const markerPath = join(directory, 'generated-swr-marker.bin');
  writeFileSync(markerPath, Buffer.alloc(64 * 1024, 0x41));
  const warmStats = await app.inject({ url: '/api/storage-statistics', headers: ownerHeaders });
  assert.equal(warmStats.statusCode, 200);
  assert.equal(warmStats.json().bytes, s1.bytes, 'warm SWR request must reuse cached filesystem walk');

  const refreshedStats = await app.inject({ url: '/api/storage-statistics?refresh=1', headers: ownerHeaders });
  assert.equal(refreshedStats.statusCode, 200);
  assert.ok(
    refreshedStats.json().bytes >= s1.bytes + 64 * 1024,
    'explicit refresh=1 must bypass SWR cache and observe newly created file',
  );

  // 2. /api/model-settings/codex-models SWR caches subprocess catalog and supports ?refresh=1
  const fakeBinDir = mkdtempSync(join(tmpdir(), 'mote-fake-codex-'));
  t.after(() => rmSync(fakeBinDir, { recursive: true, force: true }));
  const countFile = join(fakeBinDir, 'spawns.txt');
  writeFileSync(countFile, '0', 'utf8');
  const fakeCodex = join(fakeBinDir, 'codex.mjs');
  writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const c = Number(readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1;
writeFileSync(${JSON.stringify(countFile)}, String(c), 'utf8');
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === 0) process.stdout.write(JSON.stringify({ id: 0, result: {} }) + '\\n');
    else if (msg.method === 'model/list') {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ model: 'generated-codex-' + c, displayName: 'Generated Codex ' + c }] } }) + '\\n');
    }
  }
});
`,
    'utf8',
  );
  chmodSync(fakeCodex, 0o755);

  const codexApp = Fastify();
  t.after(() => codexApp.close());
  registerModelSettingsRoutes(codexApp, {} as ModelSettingsStore, { executable: fakeCodex });

  const c1 = await codexApp.inject({ url: '/api/model-settings/codex-models' });
  assert.equal(c1.statusCode, 200, c1.body);
  assert.equal(c1.json().items[0].id, 'generated-codex-1');
  assert.equal(Number(readFileSync(countFile, 'utf8')), 1);

  const c2 = await codexApp.inject({ url: '/api/model-settings/codex-models' });
  assert.equal(c2.statusCode, 200, c2.body);
  assert.equal(c2.json().items[0].id, 'generated-codex-1');
  assert.equal(Number(readFileSync(countFile, 'utf8')), 1, 'warm SWR hit must not re-spawn codex app-server');

  const c3 = await codexApp.inject({ url: '/api/model-settings/codex-models?refresh=1' });
  assert.equal(c3.statusCode, 200, c3.body);
  assert.equal(c3.json().items[0].id, 'generated-codex-2');
  assert.equal(Number(readFileSync(countFile, 'utf8')), 2, 'refresh=1 must spawn fresh codex app-server');
});

test('E2E: GET /api/nav-state caches ideas.count() across unchanged polls and invalidates immediately on DB writes or snooze expiry', async t => {
  const { app, store, featureServices } = await fixture(t);
  const captureId = randomUUID();
  await store.ingest({
    id: captureId,
    deviceId: 'generated-mac',
    deviceName: 'Generated Mac',
    platform: 'macos',
    source: 'note',
    capturedAt: '2026-10-15T09:00:00.000Z',
    durationMs: 0,
    ocrText: 'Generated explicit action note for ideas badge test.',
  });
  const card = featureServices.assistantCards.publish(
    {
      id: randomUUID(),
      kind: 'suggestion',
      matterId: null,
      version: 'v1',
      state: 'open',
      title: 'Generated idea card',
      body: 'Follow up on generated note.',
      evidence: [{ id: captureId, quote: 'Generated explicit action note for ideas badge test.' }],
      evidenceDependencies: { version: 1, complete: true, ids: [captureId] },
    },
    undefined,
    { kind: 'all' },
    () => {},
  );

  // Warm poll populates ideas.count() cache
  const first = await app.inject({ url: '/api/nav-state', headers: ownerHeaders });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().badges.ideas, 1);
  const firstEtag = first.headers.etag;

  // Spy on SQLite prepares: unchanged second poll must NOT re-scan assistant_card_versions
  const sqls: string[] = [];
  const originalPrepare = store.db.prepare.bind(store.db);
  (store.db as unknown as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const stmt = originalPrepare(sql);
    for (const m of ['get', 'all'] as const) {
      const orig = stmt[m].bind(stmt) as (...args: unknown[]) => unknown;
      (stmt as unknown as Record<string, unknown>)[m] = (...args: unknown[]) => {
        sqls.push(sql);
        return orig(...args);
      };
    }
    return stmt;
  };
  t.after(() => {
    (store.db as unknown as { prepare: typeof originalPrepare }).prepare = originalPrepare;
  });

  const second = await app.inject({
    url: '/api/nav-state',
    headers: { ...ownerHeaders, 'if-none-match': String(firstEtag) },
  });
  assert.equal(second.statusCode, 304);
  assert.equal(
    sqls.some(sql => sql.includes('assistant_card_versions')),
    false,
    'unchanged nav-state poll must hit ideas.count() cache without scanning assistant_card_versions',
  );

  // Snooze the card for 150ms -> DB write immediately invalidates cache (ideas drops to 0)
  const untilIso = new Date(Date.now() + 150).toISOString();
  featureServices.assistantCards.feedback(
    card.id,
    { action: 'later', until: untilIso, expectedRevision: card.revision },
    { kind: 'all' },
  );
  const snoozed = await app.inject({ url: '/api/nav-state', headers: ownerHeaders });
  assert.equal(snoozed.statusCode, 200);
  assert.equal(snoozed.json().badges.ideas, 0, 'DB feedback write must invalidate ideas badge immediately');

  // After snooze expires with ZERO DB writes, ideas.count() must wake up and return 1
  await new Promise(resolve => setTimeout(resolve, 180));
  const woke = await app.inject({ url: '/api/nav-state', headers: ownerHeaders });
  assert.equal(woke.statusCode, 200);
  assert.equal(woke.json().badges.ideas, 1, 'snooze expiry must invalidate ideas badge without any DB write');
});

test('E2E: GET /api/media-models coalesces concurrent health probes into a single request', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mote-media-coalesce-'));
  const prior = MEDIA_CATALOG['local-image'];
  const weights = Buffer.from('Generated image model bytes');
  MEDIA_CATALOG['local-image'] = {
    version: 'generated-coalesce-test',
    files: [{ name: 'model.bin', size: weights.length, sha256: sha256(weights), official: 'https://fixture.invalid/model' }],
  };
  const assets = new MediaAssets(root);
  const healthServer = Fastify();
  const app = Fastify();
  let probes = 0;
  healthServer.get('/health', async () => {
    probes++;
    await new Promise(resolve => setTimeout(resolve, 60));
    return { protocol: FUNASR_PROTOCOL, runtimeReady: true, missingDependencies: [] };
  });
  const healthUrl = await healthServer.listen({ host: '127.0.0.1', port: 0 });
  mediaModelsFeature({
    mediaAssets: assets,
    runtimeStatus: async role => {
      if (role !== 'local-image') return { runtimeReady: false };
      const res = await fetch(`${healthUrl}/health`);
      const body = (await res.json()) as { runtimeReady: boolean; missingDependencies: string[] };
      return { runtimeReady: body.runtimeReady, missingDependencies: body.missingDependencies };
    },
  }).mount(app, {} as never);
  t.after(async () => {
    await app.close();
    await healthServer.close();
    await assets.close();
    MEDIA_CATALOG['local-image'] = prior;
    rmSync(root, { recursive: true, force: true });
  });

  // Publish complete receipt via installAsync with a fake local server
  const fileServer = Fastify();
  fileServer.get('/model', (_req, reply) => reply.send(weights));
  const fileUrl = await fileServer.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => fileServer.close());
  MEDIA_CATALOG['local-image'].files[0]!.official = `${fileUrl}/model`;
  await assets.installAsync('local-image', 'official');

  const results = await Promise.all(Array.from({ length: 4 }, () => app.inject({ url: '/api/media-models' })));
  for (const res of results) {
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json()['local-image'].runtimeReady, true);
  }
  assert.equal(probes, 1, `Expected 4 concurrent /api/media-models requests to coalesce into 1 health probe, got ${probes}`);
});
