import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { defaultCapturePolicy } from '@mote/shared';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { EvidenceStore } from '../src/evidence-store.js';
import { SourceStore } from '../src/sources.js';
import { FileStore } from '../src/files.js';
import { ArchivedFileStore } from '../src/archived-files.js';
import { installImageSchema } from '../src/image-inputs.js';
import { onCaptureInserted } from '../src/retirement-hooks.js';
import { imageMaterialProjection } from '../src/image-materials.js';
import { authorizeFixtureModels } from './fixtures/model-authorization.js';

async function fixture(t: import('node:test').TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-capture-policy-routing-'));
  const ownerToken = 'generated-capture-policy-owner-token-0123456789';
  const config: ConfigurationPlatformOptions = {
    path: join(directory, 'mote.yaml'),
    privateCredential: { token: ownerToken, tokenPath: 'fixture' },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: directory, maxExportBytes: 1_000_000 },
      server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
      execution: { insightIntervalHours: 0 },
      models: {
        deployment: {
          model: 'generated-vlm-model',
          provider: 'custom',
          protocol: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1234/v1',
          apiKey: '',
          allowUnauthenticatedLocal: true,
          reasoningEffort: 'high',
        },
        embedding: { model: '', baseUrl: '', apiKey: '' },
      },
      diagnostics: { enabled: false },
    },
  };
  let ocrCalls = 0;
  let vlmCalls = 0;
  const vlmCaptureIds: string[] = [];
  const node = await buildApp(config, {
    backgroundWorker: false,
    createModelAgent: async (_settings, reader) => ({
      configured: true,
      close: async () => {},
      query: async input => {
        vlmCalls++;
        const directId = input.directImages?.[0]?.id;
        if (directId) {
          vlmCaptureIds.push(directId);
          await reader.readImage!({ id: directId });
        }
        return {
          answer: JSON.stringify({ text: 'Generated VLM screen description', regions: [] }),
          citations: [],
          trace: [],
          runId: randomUUID(),
        };
      },
    }),
  });
  t.after(async () => {
    await node.app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await node.app.ready();
  await node.processing.saveImageDefault({ endpoint: 'http://127.0.0.1:9011/ocr' });
  node.processing.runtime.registry.get('image.http').process = async () => {
    ocrCalls++;
    return { durationMs: 0, segments: [{ startMs: 0, endMs: 0, text: `Central PP-OCRv5 text #${ocrCalls}` }] };
  };
  await authorizeFixtureModels(node);
  const ownerHeaders = { authorization: `Bearer ${ownerToken}` };

  const mintCollector = async (platform: 'android' | 'macos' | 'ios', deviceId: string) => {
    const invited = node.connections.invite({ serverUrl: 'http://127.0.0.1:47832', label: `${platform} device`, deviceId }, 'collector');
    const redeemed = await node.connections.redeem({
      code: invited.invitation.code,
      deviceId,
      deviceName: `${platform} fixture`,
      platform,
    });
    return { authorization: `Bearer ${redeemed.token}` };
  };

  return {
    node,
    ownerHeaders,
    mintCollector,
    counts: () => ({ ocr: ocrCalls, vlm: vlmCalls, vlmCaptureIds: [...vlmCaptureIds] }),
  };
}

test('capture-policy API enforces owner/collector auth, platform filtering, ETag 304, updates and reset', async t => {
  const f = await fixture(t);
  const androidHeaders = await f.mintCollector('android', 'android-collector-1');
  const macHeaders = await f.mintCollector('macos', 'macos-collector-1');

  // Unauthenticated access denied
  assert.equal((await f.node.app.inject({ method: 'GET', url: '/api/capture-policy' })).statusCode, 401);

  // Owner fetches full policy and receives ETag + 304 on conditional revalidation
  const ownerGet = await f.node.app.inject({ method: 'GET', url: '/api/capture-policy', headers: f.ownerHeaders });
  assert.equal(ownerGet.statusCode, 200, ownerGet.body);
  const ownerBody = ownerGet.json();
  assert.equal(ownerBody.policy.defaultScreenProcessing, 'ocr');
  assert.ok(ownerBody.etag);
  assert.ok(ownerBody.policy.rulePacks.some((r: { platform: string }) => r.platform === 'android'));
  assert.ok(ownerBody.policy.rulePacks.some((r: { platform: string }) => r.platform === 'macos'));

  const notModified = await f.node.app.inject({
    method: 'GET',
    url: '/api/capture-policy',
    headers: { ...f.ownerHeaders, 'if-none-match': ownerBody.etag },
  });
  assert.equal(notModified.statusCode, 304);

  // Android collector automatically gets android-scoped policy and cannot request macos
  const androidGet = await f.node.app.inject({ method: 'GET', url: '/api/capture-policy', headers: androidHeaders });
  assert.equal(androidGet.statusCode, 200, androidGet.body);
  const androidBody = androidGet.json();
  assert.ok(androidBody.policy.rulePacks.length > 0);
  assert.ok(androidBody.policy.rulePacks.every((r: { platform: string }) => r.platform === 'android'));
  assert.deepEqual(androidBody.policy.excludedApps.macos, []);

  const mismatch = await f.node.app.inject({ method: 'GET', url: '/api/capture-policy?platform=macos', headers: androidHeaders });
  assert.equal(mismatch.statusCode, 403);

  // iOS collector receives ios-scoped policy and cannot request android
  const iosHeaders = await f.mintCollector('ios', 'ios-collector-1');
  const iosGet = await f.node.app.inject({ method: 'GET', url: '/api/capture-policy?platform=ios', headers: iosHeaders });
  assert.equal(iosGet.statusCode, 200, iosGet.body);
  const iosBody = iosGet.json();
  assert.deepEqual(iosBody.policy.excludedApps.android, []);
  assert.deepEqual(iosBody.policy.excludedApps.macos, []);
  assert.deepEqual(iosBody.policy.rulePacks, []);
  const iosMismatch = await f.node.app.inject({ method: 'GET', url: '/api/capture-policy?platform=android', headers: iosHeaders });
  assert.equal(iosMismatch.statusCode, 403);

  // Collectors cannot mutate or reset policy
  const collectorPut = await f.node.app.inject({
    method: 'PUT',
    url: '/api/capture-policy',
    headers: macHeaders,
    payload: { revision: ownerBody.revision, policy: ownerBody.policy },
  });
  assert.equal(collectorPut.statusCode, 403);

  const collectorReset = await f.node.app.inject({
    method: 'POST',
    url: '/api/capture-policy/reset',
    headers: androidHeaders,
    payload: {},
  });
  assert.equal(collectorReset.statusCode, 403);

  // Stale revision conflicts cleanly
  const stale = await f.node.app.inject({
    method: 'PUT',
    url: '/api/capture-policy',
    headers: f.ownerHeaders,
    payload: { revision: ownerBody.revision + 99, policy: ownerBody.policy },
  });
  assert.equal(stale.statusCode, 409);

  // Valid owner PUT updates rules and changes ETag
  const updatedPolicy = {
    ...defaultCapturePolicy(),
    appProcessingRules: [
      { platform: 'android' as const, appId: 'com.example.archive', mode: 'archive' as const },
      { platform: 'android' as const, appId: 'com.example.vlm', mode: 'ocr_and_vlm' as const },
    ],
  };
  const ownerPut = await f.node.app.inject({
    method: 'PUT',
    url: '/api/capture-policy',
    headers: f.ownerHeaders,
    payload: { revision: ownerBody.revision, policy: updatedPolicy },
  });
  assert.equal(ownerPut.statusCode, 200, ownerPut.body);
  const putBody = ownerPut.json();
  assert.notEqual(putBody.etag, ownerBody.etag);
  assert.equal(putBody.policy.appProcessingRules.length, 2);

  // Reset restores defaults
  const reset = await f.node.app.inject({
    method: 'POST',
    url: '/api/capture-policy/reset',
    headers: f.ownerHeaders,
    payload: { revision: putBody.revision },
  });
  assert.equal(reset.statusCode, 200, reset.body);
  assert.deepEqual(reset.json().policy.appProcessingRules, []);
});

test('Central routes screen captures per appId: archive skips OCR/VLM, default runs OCR only, ocr_and_vlm runs OCR+VLM, mac client OCR skips PP-OCRv5', async t => {
  const f = await fixture(t);

  // Configure app-level processing rules via HTTP API
  const current = (await f.node.app.inject({ method: 'GET', url: '/api/capture-policy', headers: f.ownerHeaders })).json();
  const save = await f.node.app.inject({
    method: 'PUT',
    url: '/api/capture-policy',
    headers: f.ownerHeaders,
    payload: {
      revision: current.revision,
      policy: {
        ...defaultCapturePolicy(),
        defaultScreenProcessing: 'ocr',
        appProcessingRules: [
          { platform: 'android', appId: 'com.example.archive', mode: 'archive' },
          { platform: 'android', appId: 'com.example.vlm', mode: 'ocr_and_vlm' },
        ],
      },
    },
  });
  assert.equal(save.statusCode, 200, save.body);

  const makePng = (bg: string) => sharp({ create: { width: 24, height: 24, channels: 3, background: bg } }).png().toBuffer();

  // 1. Archive-only Android app -> skip both OCR and VLM
  const archiveId = randomUUID();
  const archivePng = await makePng('#112233');
  const rArchive = await f.node.app.inject({
    method: 'POST',
    url: '/api/captures',
    headers: f.ownerHeaders,
    payload: {
      id: archiveId,
      deviceId: 'android-routing-1',
      deviceName: 'Pixel Test',
      platform: 'android',
      source: 'screen',
      capturedAt: '2026-11-02T09:00:00Z',
      durationMs: 0,
      appId: 'com.example.archive',
      appName: 'Archive App',
      ocrText: '',
      ocr: { status: 'disabled' },
      privacy: { excluded: false, redacted: false, mode: 'local' },
      imageMime: 'image/png',
      imageBase64: archivePng.toString('base64'),
    },
  });
  assert.equal(rArchive.statusCode, 201, rArchive.body);

  // 2. Default OCR-only Android app -> run PP-OCRv5 only, zero VLM
  const ocrOnlyId = randomUUID();
  const ocrPng = await makePng('#223344');
  const rOcr = await f.node.app.inject({
    method: 'POST',
    url: '/api/captures',
    headers: f.ownerHeaders,
    payload: {
      id: ocrOnlyId,
      deviceId: 'android-routing-1',
      deviceName: 'Pixel Test',
      platform: 'android',
      source: 'screen',
      capturedAt: '2026-11-02T09:01:00Z',
      durationMs: 0,
      appId: 'com.xingin.xhs',
      appName: 'Xiaohongshu',
      ocrText: '',
      ocr: { status: 'disabled' },
      privacy: { excluded: false, redacted: false, mode: 'local' },
      imageMime: 'image/png',
      imageBase64: ocrPng.toString('base64'),
    },
  });
  assert.equal(rOcr.statusCode, 201, rOcr.body);

  // 3. Explicit ocr_and_vlm Android app -> run PP-OCRv5 AND VLM
  const vlmId = randomUUID();
  const vlmPng = await makePng('#334455');
  const rVlm = await f.node.app.inject({
    method: 'POST',
    url: '/api/captures',
    headers: f.ownerHeaders,
    payload: {
      id: vlmId,
      deviceId: 'android-routing-1',
      deviceName: 'Pixel Test',
      platform: 'android',
      source: 'screen',
      capturedAt: '2026-11-02T09:02:00Z',
      durationMs: 0,
      appId: 'com.example.vlm',
      appName: 'Visual Design App',
      ocrText: '',
      ocr: { status: 'disabled' },
      privacy: { excluded: false, redacted: false, mode: 'local' },
      imageMime: 'image/png',
      imageBase64: vlmPng.toString('base64'),
    },
  });
  assert.equal(rVlm.statusCode, 201, rVlm.body);

  // 4. macOS screen with Apple Vision OCR already completed -> reuse client OCR, zero PP-OCRv5, zero VLM
  const macId = randomUUID();
  const macPng = await makePng('#445566');
  const rMac = await f.node.app.inject({
    method: 'POST',
    url: '/api/captures',
    headers: f.ownerHeaders,
    payload: {
      id: macId,
      deviceId: 'macos-routing-1',
      deviceName: 'MacBook Test',
      platform: 'macos',
      source: 'screen',
      capturedAt: '2026-11-02T09:03:00Z',
      durationMs: 0,
      appId: 'com.apple.Safari',
      appName: 'Safari',
      ocrText: 'Apple Vision on-device OCR text',
      ocr: { status: 'completed', updatedAt: '2026-11-02T09:03:00Z' },
      privacy: { excluded: false, redacted: false, mode: 'local' },
      imageMime: 'image/png',
      imageBase64: macPng.toString('base64'),
    },
  });
  assert.equal(rMac.statusCode, 201, rMac.body);

  await f.node.perception.tick();

  // Verify exact invocation counts: PP-OCRv5 ran twice (ocrOnlyId + vlmId), VLM ran once (vlmId only)
  const counts = f.counts();
  assert.equal(counts.ocr, 2, 'PP-OCRv5 should run only for ocrOnlyId and vlmId');
  assert.equal(counts.vlm, 1, 'VLM should run ONLY for the explicit ocr_and_vlm app');
  assert.deepEqual(counts.vlmCaptureIds, [vlmId]);

  // Verify archive-only projection
  const archiveDetail = f.node.perception.detail(archiveId);
  assert.equal(archiveDetail.products.length, 0);
  assert.equal(archiveDetail.understandingEnabled, false);
  assert.equal(archiveDetail.jobs.find(j => j.name === 'ocr')?.state, 'cancelled');
  assert.equal(imageMaterialProjection(f.node.store, archiveId)?.archiveOnly, true);

  // Verify default ocr-only projection
  const ocrDetail = f.node.perception.detail(ocrOnlyId);
  assert.equal(ocrDetail.understandingEnabled, false);
  assert.equal(ocrDetail.products.length, 1);
  assert.equal(ocrDetail.products[0].kind, 'ocr');
  assert.match(ocrDetail.products[0].text, /Central PP-OCRv5 text/);

  // Verify ocr_and_vlm projection
  const vlmDetail = f.node.perception.detail(vlmId);
  assert.equal(vlmDetail.understandingEnabled, true);
  assert.equal(vlmDetail.products.length, 2);
  assert.ok(vlmDetail.products.some(p => p.kind === 'ocr'));
  assert.ok(vlmDetail.products.some(p => p.kind === 'understanding' && p.text === 'Generated VLM screen description'));

  // Verify macOS client OCR reuse without calling PP-OCRv5
  const macDetail = f.node.perception.detail(macId);
  assert.equal(macDetail.understandingEnabled, false);
  assert.equal(macDetail.products.length, 1);
  assert.equal(macDetail.products[0].kind, 'ocr');
  assert.equal(macDetail.products[0].text, 'Apple Vision on-device OCR text');
});

test('installImageSchema drops legacy image_inputs table and records app_id/platform/screen_mode in pipeline_work_queue', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-image-schema-upgrade-'));
  const store = new EvidenceStore(directory);
  const sources = new SourceStore(store);
  const files = new FileStore(store, sources);
  new ArchivedFileStore(store);
  t.after(async () => {
    await files.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.db.exec(`CREATE TABLE image_inputs(
    capture_id TEXT PRIMARY KEY REFERENCES captures(id) ON DELETE CASCADE,
    adapter TEXT NOT NULL, source_id TEXT NOT NULL, hash TEXT, mime TEXT NOT NULL,
    revision TEXT NOT NULL, override_id TEXT, auto_eligible INTEGER NOT NULL DEFAULT 1,
    generation INTEGER NOT NULL DEFAULT 0, reuse_allowed INTEGER NOT NULL DEFAULT 1,
    understanding_enabled INTEGER NOT NULL DEFAULT 1, semantic_withdrawn INTEGER NOT NULL DEFAULT 0,
    policy_json TEXT, created_at INTEGER NOT NULL
  );`);
  installImageSchema(store);
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='image_inputs'").get(), undefined);
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO items(id, device_id, kind, modality, occurred_at, created_at, updated_at, payload_json, fingerprint, asset_hash, mime, index_status)
    VALUES(?, ?, 'capture', 'blob', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'cap-image-upgrade-1', 'dev-upgrade-1', now, now, now,
    JSON.stringify({ appId: 'com.example.App', platform: 'macos' }),
    'fp-image-upgrade-1', 'hash-image-upgrade-1', 'image/png', 'pending',
  );
  onCaptureInserted(store.db, 'cap-image-upgrade-1');
  const row = store.db.prepare("SELECT metadata_json FROM pipeline_work_queue WHERE id='img_in:cap-image-upgrade-1' AND kind='image_input'").get() as { metadata_json: string } | undefined;
  assert.ok(row, 'onCaptureInserted should populate image_input in pipeline_work_queue');
  const meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
  assert.equal(meta.app_id, 'com.example.App');
  assert.equal(meta.platform, 'macos');
  assert.ok(Object.hasOwn(meta, 'screen_mode'));
});
