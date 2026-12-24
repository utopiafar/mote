import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { activityWindowBucket, activityWindowCaptureSource } from '../src/capture-memory-source.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { materialId } from '../src/materials.js';
import { authorizeFixtureModels, fixtureTopicResult } from './fixtures/model-authorization.js';
import { generatedMemoryOutput } from './fixtures/memory-planning.js';

async function fixture(t: import('node:test').TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-unified-fact-layer-'));
  const ownerToken = 'generated-unified-fact-owner-token-0123456789';
  const config: ConfigurationPlatformOptions = {
    path: join(directory, 'mote.yaml'),
    privateCredential: { token: ownerToken, tokenPath: 'fixture' },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: directory, maxExportBytes: 2_000_000 },
      server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
      execution: { insightIntervalHours: 0 },
      models: {
        deployment: {
          model: 'generated-memory-model',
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

  let memoryExtractions = 0;
  const seenWindowTexts: string[] = [];

  const node = await buildApp(config, {
    backgroundWorker: false,
    createModelAgent: async (_settings, reader) => ({
      configured: true,
      close: async () => {},
      query: async input => {
        const topic = fixtureTopicResult(input);
        if (topic) return topic;
        memoryExtractions++;
        const evidenceIds = input.evidenceIds ?? [];
        const loaded = evidenceIds.length ? await reader.evidence({ ids: evidenceIds }) : [];
        const combined = loaded.map(e => e.ocrText ?? '').join('\n');
        seenWindowTexts.push(combined);
        const notificationRecord = loaded.find(e => (e.ocrText ?? '').includes('1899.00')) ?? loaded[0];
        const candidates = notificationRecord ? (() => {
          const range = input.evidenceRanges?.find(span => span.id === notificationRecord.id) ?? { id: notificationRecord.id, offset: 0, length: notificationRecord.ocrText.length };
          const quote = notificationRecord.ocrText.slice(range.offset, range.offset + range.length);
          return [{
            domain: 'personal',
            kind: 'episodic',
            title: 'Purchased Sony WH-1000XM5 on Taobao',
            statement: `Browsed Sony WH-1000XM5 on Taobao and observed ¥1,899.00 order alert while listening to Acquired Podcast [${notificationRecord.id}]`,
            uncertainty: 'Observed within the 15-minute device activity window.',
            admission: {
              layer: 'observation',
              reason: 'Daily recall of this observed purchase and listening window',
              scope: notificationRecord.capturedAt,
              attribution: 'observed',
            },
            evidenceIds: [notificationRecord.id],
            evidence: [{ id: notificationRecord.id, quote, offset: range.offset }],
          }];
        })() : [];
        return {
          answer: generatedMemoryOutput(input, candidates),
          citations: notificationRecord ? [{ id: notificationRecord.id, capturedAt: notificationRecord.capturedAt, appName: notificationRecord.appName, excerpt: '' }] : [],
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

  const lifecycleSettings = node.lifecycle.settings();
  lifecycleSettings.extraction.enabled = true;
  await node.lifecycle.save({ revision: node.configService.revision, settings: lifecycleSettings });
  await authorizeFixtureModels(node);

  const ownerHeaders = { authorization: `Bearer ${ownerToken}` };
  const settle = async () => {
    for (let i = 0; i < 30; i++) {
      if (await node.materialOrganizer.tick(200) === 0) return;
    }
    assert.fail('Material organizer did not settle');
  };

  return {
    node,
    ownerHeaders,
    settle,
    stats: () => ({ memoryExtractions, seenWindowTexts: [...seenWindowTexts] }),
  };
}

test('first-class notifications, durations, media, and device events aggregate into one 15-minute activity-window Material and enter Memory', async t => {
  const f = await fixture(t);
  const deviceId = 'android-fact-device-1';

  const postCapture = async (payload: Record<string, unknown>) => {
    const res = await f.node.app.inject({
      method: 'POST',
      url: '/api/captures',
      headers: f.ownerHeaders,
      payload,
    });
    assert.equal(res.statusCode, 201, res.body);
    return res.json();
  };

  // 1. Taobao product browsing (ui_page v3)
  const uiPageId = randomUUID();
  const taobaoText = 'Sony WH-1000XM5 Wireless Headphones ¥1899';
  await postCapture({
    id: uiPageId,
    deviceId,
    deviceName: 'Pixel Fact Phone',
    platform: 'android',
    source: 'ui_page',
    capturedAt: '2026-11-02T10:02:00Z',
    durationMs: 0,
    appId: 'com.taobao.taobao',
    appName: 'Taobao',
    ocrText: taobaoText,
    privacy: { excluded: false, redacted: true, mode: 'local', collection: 'content' },
    metadata: {
      version: 1,
      observedAt: '2026-11-02T10:02:00Z',
      collector: { method: 'accessibility' },
      uiPage: {
        version: 3,
        scope: 'visible_window',
        adapterId: 'mote.starter.android.taobao-page',
        adapterVersion: '1.0.0',
        appVersion: '10.30.0',
        activity: 'com.taobao.tao.detail.activity.DetailActivity',
        status: 'ok',
        truncated: false,
        observations: { firstAt: '2026-11-02T10:02:00Z', lastAt: '2026-11-02T10:02:00Z', count: 1 },
        objects: [{
          kind: 'ecommerce_page',
          fields: [{ name: 'page_text', values: [{ text: taobaoText, source: 'text' }] }],
        }],
      },
    },
  });

  // 2. Measured app durations (activity) in the same 15-minute window
  const actTaobaoId = randomUUID();
  await postCapture({
    id: actTaobaoId,
    deviceId,
    deviceName: 'Pixel Fact Phone',
    platform: 'android',
    source: 'activity',
    capturedAt: '2026-11-02T10:04:00Z',
    durationMs: 180_000,
    appId: 'com.taobao.taobao',
    appName: 'Taobao',
    ocrText: '',
    privacy: { excluded: false, redacted: false, mode: 'none', collection: 'activity' },
  });

  const actXhsId = randomUUID();
  await postCapture({
    id: actXhsId,
    deviceId,
    deviceName: 'Pixel Fact Phone',
    platform: 'android',
    source: 'activity',
    capturedAt: '2026-11-02T10:09:00Z',
    durationMs: 120_000,
    appId: 'com.xingin.xhs',
    appName: 'Xiaohongshu',
    ocrText: '',
    privacy: { excluded: false, redacted: false, mode: 'none', collection: 'activity' },
  });

  const sessionId = randomUUID();
  // 3. Payment confirmation notification (notification)
  const notifId = randomUUID();
  await postCapture({
    id: notifId,
    deviceId,
    deviceName: 'Pixel Fact Phone',
    platform: 'android',
    source: 'notification',
    capturedAt: '2026-11-02T10:05:00Z',
    durationMs: 0,
    appId: 'com.merchant.notify',
    appName: 'Order Alerts',
    ocrText: '',
    privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
    metadata: {
      version: 1,
      observedAt: '2026-11-02T10:05:00Z',
      collector: { method: 'notification_listener' },
      observation: { sessionId, elapsedRealtimeMs: 5000 },
      notification: {
        action: 'posted',
        notificationKey: 'a'.repeat(64),
        postedAt: '2026-11-02T10:05:00Z',
        ongoing: false,
        groupSummary: false,
        title: 'Order Confirmed',
        text: 'Paid ¥1899.00 for Sony WH-1000XM5 at Taobao Flagship Store',
      },
    },
  });

  // 4. Media playback (media)
  const mediaId = randomUUID();
  await postCapture({
    id: mediaId,
    deviceId,
    deviceName: 'Pixel Fact Phone',
    platform: 'android',
    source: 'media',
    capturedAt: '2026-11-02T10:06:00Z',
    durationMs: 60_000,
    appId: 'com.spotify.music',
    appName: 'Spotify',
    ocrText: '',
    privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
    metadata: {
      version: 1,
      observedAt: '2026-11-02T10:06:00Z',
      media: {
        status: 'available',
        observedAt: '2026-11-02T10:06:00Z',
        sessions: [{
          appId: 'com.spotify.music',
          appName: 'Spotify',
          sessionId: 'sp-1',
          playbackState: 'playing',
          appVisibility: 'background',
          playbackType: 'local',
          title: 'Acquired Episode 142',
          artist: 'Ben Gilbert & David Rosenthal',
        }],
      },
    },
  });

  // 5. Device unlock event (device_event)
  const devEvtId = randomUUID();
  await postCapture({
    id: devEvtId,
    deviceId,
    deviceName: 'Pixel Fact Phone',
    platform: 'android',
    source: 'device_event',
    capturedAt: '2026-11-02T10:01:00Z',
    durationMs: 0,
    appId: '',
    appName: '',
    ocrText: '',
    privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
    metadata: {
      version: 1,
      observedAt: '2026-11-02T10:01:00Z',
      collector: { method: 'notification_listener' },
      observation: { sessionId, elapsedRealtimeMs: 1000 },
      deviceEvent: {
        action: 'user_present',
        keyguardLocked: false,
        screenInteractive: true,
      },
    },
  });

  await f.settle();

  // Verify ONE unified 15-minute activity-window Material was created covering all 6 observations
  const bucket = activityWindowBucket('2026-11-02T10:05:00Z');
  const windowSourceId = activityWindowCaptureSource(deviceId);
  const windowMaterialId = materialId(windowSourceId, bucket.key);
  const windowMat = await f.node.materials.get(windowMaterialId);
  assert.ok(windowMat, 'mote.activity-window Material must be published for the 15-minute bucket');
  assert.equal(windowMat.kind, 'mote.activity-window');
  assert.equal(windowMat.artifacts?.find(a => a.key === 'daily-events')?.state, 'ready');

  const memberIds = (await f.node.materials.members(windowMat.ref, { limit: 100 })).items.map(m => m.id);
  for (const id of [uiPageId, actTaobaoId, actXhsId, notifId, mediaId, devEvtId]) {
    assert.ok(memberIds.includes(id), `window Material must correlate member ${id}`);
  }

  const matText = (await f.node.materials.read(windowMat.ref)).text;
  assert.ok(matText.includes('Sony WH-1000XM5'));
  assert.ok(matText.includes('1899.00'));
  assert.ok(matText.includes('Acquired Episode 142'));
  assert.ok(matText.includes('180000'));

  // Verify ONLY ONE material_memory_requests entry for the 15-minute window, pointing at the latest eligible capture!
  const workRows = await f.node.store.db.all("SELECT item_id AS material_id,content_text AS input_key,(metadata_json->>'auto_authorized')::int AS auto_authorized FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1", [windowMaterialId]);
  assert.equal(workRows.length, 1);
  assert.equal(workRows[0].input_key, actXhsId);
  assert.equal(workRows[0].auto_authorized, 1);

  // Drain Memory queue for the activity-window Material and run the job through the shared Memory pipeline!
  await f.node.store.db.run(`UPDATE pipeline_work_queue SET metadata_json=metadata_json||'{"ready_at":0}'::jsonb WHERE kind='material_memory_request' AND item_id=$1`, [windowMaterialId]);
  // Park unrelated per-capture requests so this test isolates the activity-window Memory job cleanly
  await f.node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{ready_at}',to_jsonb($1::bigint)) WHERE kind='material_memory_request' AND item_id!=$2", [Date.now() + 86_400_000, windowMaterialId]);
  await f.node.sourcePipelines.drainMemory(f.node.memoryPipeline, true, 10);

  const jobs = await f.node.memoryPipeline.list();
  assert.equal(jobs.length, 1, 'activity-window Material should enqueue exactly one Memory job');
  const runResult = await f.node.memoryPipeline.run(jobs[0].id);
  assert.equal(runResult.status, 'completed', JSON.stringify(runResult));
  assert.equal(f.stats().memoryExtractions, 1);
  assert.ok(f.stats().seenWindowTexts[0].includes('1899.00'));
  const memories = await f.node.memories.list({ layer: 'observation', level: 'detail' });
  assert.equal(memories.length, 1);
  assert.equal(memories[0].title, 'Purchased Sony WH-1000XM5 on Taobao');
});

test('FactStreamReader and /api/facts HTTP API expose normalized cross-source facts and enforce owner auth', async t => {
  const f = await fixture(t);

  // Mint collector token and confirm /api/facts/* rejects collector access (403)
  const invited = f.node.connections.invite({ serverUrl: 'http://127.0.0.1:47832', label: 'mac', deviceId: 'mac-fact-1' }, 'collector');
  const redeemed = await f.node.connections.redeem({ code: invited.invitation.code, deviceId: 'mac-fact-1', deviceName: 'Mac Fact', platform: 'macos' });
  const collectorHeaders = { authorization: `Bearer ${redeemed.token}` };

  assert.equal((await f.node.app.inject({ method: 'GET', url: '/api/facts/stream', headers: collectorHeaders })).statusCode, 403);
  assert.equal((await f.node.app.inject({ method: 'GET', url: '/api/facts/windows', headers: collectorHeaders })).statusCode, 403);

  // Ingest a macOS Chrome ui_page + activity duration
  const chromeId = randomUUID();
  const chromeUrl = 'https://github.com/utopiafar/mote';
  const chromeText = `Mote Personal Context Center\n${chromeUrl}`;
  const chromePost = await f.node.app.inject({
    method: 'POST',
    url: '/api/captures',
    headers: f.ownerHeaders,
    payload: {
      id: chromeId,
      deviceId: 'mac-fact-1',
      deviceName: 'Mac Fact',
      platform: 'macos',
      source: 'ui_page',
      capturedAt: '2026-11-02T14:05:00Z',
      durationMs: 0,
      appId: 'com.google.Chrome',
      appName: 'Google Chrome',
      ocrText: chromeText,
      privacy: { excluded: false, redacted: false, mode: 'local', collection: 'content' },
      metadata: {
        version: 1,
        observedAt: '2026-11-02T14:05:00Z',
        collector: { method: 'accessibility' },
        uiPage: {
          version: 3,
          scope: 'visible_window',
          adapterId: 'mote.starter.macos.chrome-page',
          adapterVersion: '1.0.0',
          appVersion: '131.0',
          activity: 'GitHub',
          status: 'ok',
          truncated: false,
          observations: { firstAt: '2026-11-02T14:05:00Z', lastAt: '2026-11-02T14:05:00Z', count: 1 },
          objects: [{
            kind: 'web_page',
            fields: [
              { name: 'content', values: [{ text: 'Mote Personal Context Center', source: 'text' }] },
              { name: 'url', values: [{ text: chromeUrl, source: 'text' }] },
            ],
          }],
        },
      },
    },
  });
  assert.equal(chromePost.statusCode, 201, chromePost.body);

  const codeActId = randomUUID();
  const actPost = await f.node.app.inject({
    method: 'POST',
    url: '/api/captures',
    headers: f.ownerHeaders,
    payload: {
      id: codeActId,
      deviceId: 'mac-fact-1',
      deviceName: 'Mac Fact',
      platform: 'macos',
      source: 'activity',
      capturedAt: '2026-11-02T14:08:00Z',
      durationMs: 240_000,
      appId: 'com.microsoft.VSCode',
      appName: 'VS Code',
      ocrText: '',
      privacy: { excluded: false, redacted: false, mode: 'none', collection: 'activity' },
    },
  });
  assert.equal(actPost.statusCode, 201, actPost.body);

  const streamRes = await f.node.app.inject({
    method: 'GET',
    url: '/api/facts/stream?after=2026-11-02T14:00:00Z&before=2026-11-02T15:00:00Z',
    headers: f.ownerHeaders,
  });
  assert.equal(streamRes.statusCode, 200, streamRes.body);
  const items = streamRes.json().items;
  assert.equal(items.length, 2);
  const webFact = items.find((item: { id: string }) => item.id === chromeId);
  assert.equal(webFact.url, chromeUrl);
  assert.equal(webFact.pageKind, 'web_page');
  assert.deepEqual(webFact.fields.url, [chromeUrl]);

  const winRes = await f.node.app.inject({
    method: 'GET',
    url: '/api/facts/windows?after=2026-11-02T14:00:00Z&before=2026-11-02T15:00:00Z&windowMinutes=15',
    headers: f.ownerHeaders,
  });
  assert.equal(winRes.statusCode, 200, winRes.body);
  const windows = winRes.json().windows;
  assert.equal(windows.length, 1);
  assert.equal(windows[0].appDurations[0].appId, 'com.microsoft.VSCode');
  assert.equal(windows[0].appDurations[0].durationMs, 240_000);

  // Deleting a capture immediately removes it from FactStreamReader
  await f.node.store.delete(chromeId);
  const reader = new FactStreamReader(f.node.store);
  const summary = await reader.summarizeRange({ after: '2026-11-02T14:00:00Z', before: '2026-11-02T15:00:00Z' });
  assert.equal(summary.totalFacts, 1);
  assert.equal(summary.totalActiveDurationMs, 240_000);
});
