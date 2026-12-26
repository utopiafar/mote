import test from 'node:test';
import { LIFE_PULSE_BUILD_ID, LIFE_PULSE_PLUGIN_ID } from '@mote/shared/life-pulse';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROWSING_FOOTPRINT_BUILD_ID,
  BROWSING_FOOTPRINT_PLUGIN_ID,
  type BrowsingFootprintSummaryResponse,
} from '@mote/shared/browsing-footprint';
import {
  SPENDING_LEDGER_BUILD_ID,
  SPENDING_LEDGER_PLUGIN_ID,
  type SpendingLedgerSummaryResponse,
} from '@mote/shared/spending-ledger';
import {
  TIME_ALLOCATION_BUILD_ID,
  TIME_ALLOCATION_PLUGIN_ID,
  type TimeAllocationSummaryResponse,
} from '@mote/shared/time-allocation';
import { buildApp } from '../src/app.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { BrowsingFootprintStore } from '../src/plugins/browsing-footprint/store.js';
import { createMoteContextPort } from '../src/plugins/plugin-context-service.js';
import { PluginStorageEngine } from '../src/plugins/plugin-storage.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { authorizeFixtureModels } from './fixtures/model-authorization.js';

function fixtureConfig(directory: string, withModel = false): ConfigurationPlatformOptions {
  return {
    path: join(directory, 'mote.yaml'),
    privateCredential: { token: 'generated-insight-plugins-owner-token', tokenPath: 'fixture-only' },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: directory, maxExportBytes: 2_000_000 },
      server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
      execution: { insightIntervalHours: 0 },
      models: {
        deployment: withModel
          ? {
              model: 'generated-insight-model',
              provider: 'custom',
              protocol: 'openai-completions',
              baseUrl: 'http://127.0.0.1:1234/v1',
              apiKey: '',
              allowUnauthenticatedLocal: true,
              reasoningEffort: 'high',
            }
          : { model: '', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
        embedding: { model: '', baseUrl: '', apiKey: '' },
      },
      diagnostics: { level: 'silent' },
    },
  };
}

test('all 4 downstream insight plugins toggle independently via PluginCenter, persist state across restart, and enforce owner auth', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-downstream-toggle-'));

  const config = fixtureConfig(directory, false);
  const ownerHeaders = { authorization: `Bearer ${config.privateCredential!.token}`, 'x-mote-ingress-version': '2' };

  const node = await buildApp(config, { backgroundWorker: false });
  let closed = false;
  t.after(async () => { if (!closed) { await node.app.close(); rmSync(directory, { recursive: true, force: true }); } });

  const buildsRes = await node.app.inject({ url: '/api/plugin-builds', headers: ownerHeaders });
  assert.equal(buildsRes.statusCode, 200);
  const builds = buildsRes.json() as Array<{ id: string; packageId: string; observed: string; revision: number; allowedActions: string[] }>;

  for (const [buildId, pkgId] of [
    [BROWSING_FOOTPRINT_BUILD_ID, BROWSING_FOOTPRINT_PLUGIN_ID],
    [SPENDING_LEDGER_BUILD_ID, SPENDING_LEDGER_PLUGIN_ID],
    [TIME_ALLOCATION_BUILD_ID, TIME_ALLOCATION_PLUGIN_ID],
    [LIFE_PULSE_BUILD_ID, LIFE_PULSE_PLUGIN_ID],
  ] as const) {
    const entry = builds.find(b => b.id === buildId);
    assert.ok(entry, `${buildId} must be registered`);
    assert.equal(entry.packageId, pkgId);
    assert.equal(entry.observed, 'active');
    assert.ok(entry.allowedActions.includes('disable'));
  }

  // Unauthenticated and collector requests are denied
  const invited = node.connections.invite({ serverUrl: 'http://127.0.0.1:47832', label: 'phone', deviceId: 'dev-1' }, 'collector');
  const redeemed = await node.connections.redeem({ code: invited.invitation.code, deviceId: 'dev-1', deviceName: 'Phone', platform: 'android' });
  const collectorHeaders = { authorization: `Bearer ${redeemed.token}` };

  for (const url of [
    '/api/plugins/browsing-footprint/summary',
    '/api/plugins/spending-ledger/summary',
    '/api/plugins/time-allocation/summary',
    '/api/plugins/life-pulse/summary',
  ]) {
    assert.equal((await node.app.inject({ url })).statusCode, 401);
    assert.equal((await node.app.inject({ url, headers: collectorHeaders })).statusCode, 403);
    assert.equal((await node.app.inject({ url, headers: ownerHeaders })).statusCode, 200);
  }

  // Disable spending-ledger ONLY -> returns 503 immediately while browsing-footprint, time-allocation, and core routes remain 200
  const spendingBuild = builds.find(b => b.id === SPENDING_LEDGER_BUILD_ID)!;
  const disableRes = await node.app.inject({
    url: `/api/plugin-builds/${encodeURIComponent(SPENDING_LEDGER_BUILD_ID)}`,
    method: 'PATCH',
    headers: ownerHeaders,
    payload: { expectedRevision: spendingBuild.revision, operationId: randomUUID(), selection: null },
  });
  assert.equal(disableRes.statusCode, 200, disableRes.body);
  assert.equal(disableRes.json().observed, 'stopped');

  assert.equal((await node.app.inject({ url: '/api/plugins/spending-ledger/summary', headers: ownerHeaders })).statusCode, 503);
  assert.equal((await node.app.inject({ url: '/api/plugins/browsing-footprint/summary', headers: ownerHeaders })).statusCode, 200);
  assert.equal((await node.app.inject({ url: '/api/plugins/time-allocation/summary', headers: ownerHeaders })).statusCode, 200);
  assert.equal((await node.app.inject({ url: '/api/health' })).statusCode, 200);

  // Restart -> disabled state persists for spending-ledger while siblings stay active
  await node.app.close();
  closed = true;

  const restarted = await buildApp(config, { backgroundWorker: false });
  t.after(async () => { await restarted.app.close(); rmSync(directory, { recursive: true, force: true }); });

  assert.equal((await restarted.app.inject({ url: '/api/plugins/spending-ledger/summary', headers: ownerHeaders })).statusCode, 503);
  assert.equal((await restarted.app.inject({ url: '/api/plugins/browsing-footprint/summary', headers: ownerHeaders })).statusCode, 200);
  assert.equal((await restarted.app.inject({ url: '/api/plugins/time-allocation/summary', headers: ownerHeaders })).statusCode, 200);

  // Re-enable spending-ledger -> recovers immediately
  const currentSpending = (await restarted.app.inject({
    url: `/api/plugin-builds/${encodeURIComponent(SPENDING_LEDGER_BUILD_ID)}`,
    headers: ownerHeaders,
  })).json();
  const enableRes = await restarted.app.inject({
    url: `/api/plugin-builds/${encodeURIComponent(SPENDING_LEDGER_BUILD_ID)}`,
    method: 'PATCH',
    headers: ownerHeaders,
    payload: {
      expectedRevision: currentSpending.revision,
      operationId: randomUUID(),
      selection: { packageId: SPENDING_LEDGER_PLUGIN_ID, version: currentSpending.version, configurationRevision: 0 },
    },
  });
  assert.equal(enableRes.statusCode, 200, enableRes.body);
  assert.equal((await restarted.app.inject({ url: '/api/plugins/spending-ledger/summary', headers: ownerHeaders })).statusCode, 200);
});

test('downstream insight plugins consume unified Android+macOS FactStream end-to-end with evidence grounding and owner overrides', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-downstream-e2e-'));

  const config = fixtureConfig(directory, true);
  const ownerHeaders = { authorization: `Bearer ${config.privateCredential!.token}`, 'x-mote-ingress-version': '2' };

  const xhsId = randomUUID();
  const taobaoBrowseId = randomUUID();
  const chromeId = randomUUID();
  const meituanPayId = randomUUID();
  const taobaoPayId = randomUUID();

  const node = await buildApp(config, {
    backgroundWorker: false,
    createModelAgent: async () => ({
      configured: true,
      close: async () => {},
      query: async input => {
        const q = input.question;
        if (q.includes('browsing footprint')) {
          return {
            answer: JSON.stringify({
              headline: 'Tech shopping, coffee notes, and Mote repo review',
              summary: 'Browsed Sony headphones on Taobao, a pour-over coffee post on Xiaohongshu, and Mote on GitHub.',
              topTopics: ['Headphones', 'Coffee', 'Mote'],
              items: [
                { evidenceId: taobaoBrowseId, kind: 'product', title: 'Sony WH-1000XM5 Wireless Headphones', summary: 'Listed at ¥1899 on Taobao', topic: 'Headphones', url: null },
                { evidenceId: xhsId, kind: 'post', title: 'Home pour-over coffee guide', summary: 'V60 brew ratio 1:15 review on Xiaohongshu', topic: 'Coffee', url: null },
                { evidenceId: chromeId, kind: 'webpage', title: 'utopiafar/mote GitHub Repository', summary: 'Reviewed Mote architecture docs', topic: 'Mote', url: 'https://github.com/utopiafar/mote' },
                // Hallucinated evidence ID MUST be dropped by host grounding check!
                { evidenceId: '00000000-0000-4000-8000-000000000000', kind: 'product', title: 'Hallucinated Item', summary: 'Should be filtered out', topic: 'Fake', url: null },
              ],
            }),
            citations: [],
            trace: [],
            runId: randomUUID(),
          };
        }
        if (q.includes('personal spending transactions')) {
          return {
            answer: JSON.stringify({
              transactions: [
                { evidenceId: meituanPayId, merchant: 'Meituan Waimai', itemSummary: 'Lunch bento box', amount: 48.5, currency: 'CNY', category: 'dining', channel: 'Meituan' },
                { evidenceId: taobaoPayId, merchant: 'Sony Official Flagship', itemSummary: 'Sony WH-1000XM5 Wireless Headphones', amount: 1899, currency: 'CNY', category: 'digital', channel: 'Taobao' },
                // Hallucinated evidence ID MUST be dropped
                { evidenceId: '11111111-1111-4111-8111-111111111111', merchant: 'Fake Store', itemSummary: 'Ghost', amount: 999, currency: 'CNY', category: 'other', channel: 'Fake' },
              ],
            }),
            citations: [],
            trace: [],
            runId: randomUUID(),
          };
        }
        if (q.includes('measured daily time allocation')) {
          return {
            answer: JSON.stringify({
              appCategories: {
                'com.google.Chrome': 'work',
                'com.microsoft.VSCode': 'work',
                'com.xingin.xhs': 'entertainment',
              },
              summary: 'Spent 2h 15m focused on coding and GitHub documentation, plus 45m across Xiaohongshu and Taobao.',
              focusInsight: 'Desktop work stayed consolidated in VS Code and Chrome while mobile browsing remained brief.',
            }),
            citations: [],
            trace: [],
            runId: randomUUID(),
          };
        }
        return { answer: '{}', citations: [], trace: [], runId: randomUUID() };
      },
    }),
  });
  t.after(async () => { await node.app.close(); rmSync(directory, { recursive: true, force: true }); });
  await node.app.ready();
  await authorizeFixtureModels(node);

  const postCapture = async (payload: Record<string, unknown>) => {
    const res = await node.app.inject({ method: 'POST', url: '/api/captures', headers: ownerHeaders, payload });
    assert.equal(res.statusCode, 201, res.body);
  };

  const sessionId = randomUUID();
  // 1. Android Xiaohongshu ui_page post
  const xhsText = 'Home pour-over coffee guide: V60 15g beans, 225ml water at 92C';
  await postCapture({
    id: xhsId, deviceId: 'android-e2e', deviceName: 'Pixel', platform: 'android', source: 'ui_page',
    capturedAt: '2026-11-05T02:10:00Z', durationMs: 0, appId: 'com.xingin.xhs', appName: 'Xiaohongshu',
    ocrText: xhsText, privacy: { excluded: false, redacted: true, mode: 'local', collection: 'content' },
    metadata: {
      version: 1, observedAt: '2026-11-05T02:10:00Z', collector: { method: 'accessibility' },
      uiPage: {
        version: 3, scope: 'visible_window', adapterId: 'mote.starter.android.xhs-post', adapterVersion: '1.0.0', appVersion: '8.0', activity: 'NoteDetailActivity',
        status: 'ok', truncated: false, observations: { firstAt: '2026-11-05T02:10:00Z', lastAt: '2026-11-05T02:10:00Z', count: 1 },
        objects: [{ kind: 'social_post', fields: [{ name: 'body', values: [{ text: xhsText, source: 'text' }] }] }],
      },
    },
  });

  // 2. Android Taobao ui_page product browse
  const tbText = 'Sony WH-1000XM5 Wireless Headphones ¥1899 Add to Cart';
  await postCapture({
    id: taobaoBrowseId, deviceId: 'android-e2e', deviceName: 'Pixel', platform: 'android', source: 'ui_page',
    capturedAt: '2026-11-05T03:00:00Z', durationMs: 0, appId: 'com.taobao.taobao', appName: 'Taobao',
    ocrText: tbText, privacy: { excluded: false, redacted: true, mode: 'local', collection: 'content' },
    metadata: {
      version: 1, observedAt: '2026-11-05T03:00:00Z', collector: { method: 'accessibility' },
      uiPage: {
        version: 3, scope: 'visible_window', adapterId: 'mote.starter.android.taobao-page', adapterVersion: '1.0.0', appVersion: '10.30', activity: 'DetailActivity',
        status: 'ok', truncated: false, observations: { firstAt: '2026-11-05T03:00:00Z', lastAt: '2026-11-05T03:00:00Z', count: 1 },
        objects: [{ kind: 'ecommerce_page', fields: [{ name: 'page_text', values: [{ text: tbText, source: 'text' }] }] }],
      },
    },
  });

  // 3. macOS Chrome ui_page with URL
  const chromeUrl = 'https://github.com/utopiafar/mote';
  const chromeText = `Mote Personal Context Center\n${chromeUrl}`;
  await postCapture({
    id: chromeId, deviceId: 'mac-e2e', deviceName: 'MacBook', platform: 'macos', source: 'ui_page',
    capturedAt: '2026-11-05T04:00:00Z', durationMs: 0, appId: 'com.google.Chrome', appName: 'Google Chrome',
    ocrText: chromeText, privacy: { excluded: false, redacted: true, mode: 'local', collection: 'content' },
    metadata: {
      version: 1, observedAt: '2026-11-05T04:00:00Z', collector: { method: 'accessibility' },
      uiPage: {
        version: 3, scope: 'visible_window', adapterId: 'mote.starter.macos.browser-page', adapterVersion: '1.0.0', appVersion: '130', activity: 'AXWindow',
        status: 'ok', truncated: false, observations: { firstAt: '2026-11-05T04:00:00Z', lastAt: '2026-11-05T04:00:00Z', count: 1 },
        objects: [{ kind: 'browser_page', fields: [{ name: 'title', values: [{ text: 'Mote Personal Context Center', source: 'text' }] }, { name: 'url', values: [{ text: chromeUrl, source: 'state' }] }] }],
      },
    },
  });

  // 4. Android Payment notifications (Meituan + Taobao)
  await postCapture({
    id: meituanPayId, deviceId: 'android-e2e', deviceName: 'Pixel', platform: 'android', source: 'notification',
    capturedAt: '2026-11-05T04:20:00Z', durationMs: 0, appId: 'com.sankuai.meituan', appName: 'Meituan',
    ocrText: '', privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
    metadata: {
      version: 1, observedAt: '2026-11-05T04:20:00Z', collector: { method: 'notification_listener' },
      observation: { sessionId, elapsedRealtimeMs: 1000 },
      notification: { action: 'posted', notificationKey: 'c'.repeat(64), postedAt: '2026-11-05T04:20:00Z', ongoing: false, groupSummary: false, title: 'Meituan Order Paid', text: 'Paid ¥48.50 for Lunch bento box' },
    },
  });
  await postCapture({
    id: taobaoPayId, deviceId: 'android-e2e', deviceName: 'Pixel', platform: 'android', source: 'notification',
    capturedAt: '2026-11-05T03:05:00Z', durationMs: 0, appId: 'com.taobao.taobao', appName: 'Taobao',
    ocrText: '', privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
    metadata: {
      version: 1, observedAt: '2026-11-05T03:05:00Z', collector: { method: 'notification_listener' },
      observation: { sessionId, elapsedRealtimeMs: 2000 },
      notification: { action: 'posted', notificationKey: 'd'.repeat(64), postedAt: '2026-11-05T03:05:00Z', ongoing: false, groupSummary: false, title: 'Taobao Payment Confirmed', text: 'Paid ¥1899.00 at Sony Official Flagship for Sony WH-1000XM5' },
    },
  });

  // 5. Measured Android + macOS app durations (using realistic 5-min stateSeries samples) & media playback
  const makeSamples = (count: number, startMs: number) => Array.from({ length: count }, (_, i) => ({
    at: new Date(startMs + i * 300_000).toISOString(),
    durationMs: 300_000,
  }));
  // These four sessions make up three consecutive hours of categorized activity.
  let baseMs = Date.parse('2026-11-05T05:00:00.000Z');
  for (const [dev, plat, appId, appName, sampleCount] of [
    ['mac-e2e', 'macos', 'com.microsoft.VSCode', 'VS Code', 18],      // 90m = 5_400_000ms
    ['mac-e2e', 'macos', 'com.google.Chrome', 'Google Chrome', 9],    // 45m = 2_700_000ms
    ['android-e2e', 'android', 'com.xingin.xhs', 'Xiaohongshu', 6],   // 30m = 1_800_000ms
    ['android-e2e', 'android', 'com.taobao.taobao', 'Taobao', 3],     // 15m = 900_000ms
  ] as const) {
    const samples = makeSamples(sampleCount, baseMs);
    baseMs += sampleCount * 300_000;
    await postCapture({
      id: randomUUID(), deviceId: dev, deviceName: dev, platform: plat, source: 'activity',
      capturedAt: samples[0].at, durationMs: 300_000, appId, appName, ocrText: '',
      privacy: { excluded: false, redacted: false, mode: 'none', collection: 'activity' },
      stateSeries: { version: 1, samples },
    });
  }
  for (let i = 0; i < 5; i++) {
    const mediaAt = new Date(Date.parse('2026-11-05T05:10:00.000Z') + i * 60_000).toISOString();
    await postCapture({
      id: randomUUID(), deviceId: 'android-e2e', deviceName: 'Pixel', platform: 'android', source: 'media',
      capturedAt: mediaAt, durationMs: 60_000, appId: 'com.spotify.music', appName: 'Spotify', ocrText: '',
      privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
      metadata: {
        version: 1, observedAt: mediaAt,
        media: {
          status: 'available', observedAt: mediaAt,
          sessions: [{ appId: 'com.spotify.music', appName: 'Spotify', sessionId: 'sp-e2e', playbackState: 'playing', appVisibility: 'background', playbackType: 'local', title: 'Lo-Fi Beats', artist: 'Focus FM' }],
        },
      },
    });
  }

  // --- A. Browsing Footprint E2E ---
  const bfAnalyze = await node.app.inject({
    method: 'POST', url: '/api/plugins/browsing-footprint/analyze', headers: ownerHeaders,
    payload: { date: '2026-11-05', timeZone: 'Asia/Shanghai' },
  });
  assert.equal(bfAnalyze.statusCode, 200, bfAnalyze.body);
  assert.deepEqual(bfAnalyze.json().analyzedDates, ['2026-11-05']);
  assert.equal(bfAnalyze.json().itemsSaved, 3, 'hallucinated evidenceId must be dropped');

  const bfSummary = (await node.app.inject({
    url: '/api/plugins/browsing-footprint/summary?from=2026-11-05&to=2026-11-05&tz=Asia/Shanghai',
    headers: ownerHeaders,
  })).json() as BrowsingFootprintSummaryResponse;
  assert.equal(bfSummary.totalItems, 3);
  assert.equal(bfSummary.byKind.product, 1);
  assert.equal(bfSummary.byKind.post, 1);
  assert.equal(bfSummary.byKind.webpage, 1);
  assert.equal(bfSummary.digests.length, 1);

  // --- B. Spending Ledger E2E ---
  const spAnalyze = await node.app.inject({
    method: 'POST', url: '/api/plugins/spending-ledger/analyze', headers: ownerHeaders,
    payload: { date: '2026-11-05', timeZone: 'Asia/Shanghai' },
  });
  assert.equal(spAnalyze.statusCode, 200, spAnalyze.body);
  assert.equal(spAnalyze.json().entriesAdded, 2, 'hallucinated evidenceId dropped; 2 real payments added');

  let spSummary = (await node.app.inject({
    url: '/api/plugins/spending-ledger/summary?from=2026-11-05&to=2026-11-05&tz=Asia/Shanghai',
    headers: ownerHeaders,
  })).json() as SpendingLedgerSummaryResponse;
  assert.equal(spSummary.totalsByCurrency[0]?.currency, 'CNY');
  assert.equal(spSummary.totalsByCurrency[0]?.total, 1947.5);

  // Owner confirms Meituan entry & adds a manual coffee entry -> force re-analyze preserves both!
  const meituanEntry = spSummary.entries.find(e => e.merchant === 'Meituan Waimai')!;
  const patchRes = await node.app.inject({
    method: 'PATCH', url: `/api/plugins/spending-ledger/entries/${meituanEntry.id}`, headers: ownerHeaders,
    payload: { status: 'confirmed', ownerNote: 'Team lunch' },
  });
  assert.equal(patchRes.statusCode, 200);
  const manualRes = await node.app.inject({
    method: 'POST', url: '/api/plugins/spending-ledger/entries', headers: ownerHeaders,
    payload: { date: '2026-11-05', merchant: 'Manner Coffee', amount: 20, currency: 'CNY', category: 'dining' },
  });
  assert.equal(manualRes.statusCode, 201);

  await node.app.inject({
    method: 'POST', url: '/api/plugins/spending-ledger/analyze', headers: ownerHeaders,
    payload: { date: '2026-11-05', timeZone: 'Asia/Shanghai', force: true },
  });
  spSummary = (await node.app.inject({
    url: '/api/plugins/spending-ledger/summary?from=2026-11-05&to=2026-11-05&tz=Asia/Shanghai',
    headers: ownerHeaders,
  })).json() as SpendingLedgerSummaryResponse;
  assert.equal(spSummary.entries.length, 3);
  assert.equal(spSummary.totalsByCurrency[0]?.total, 1967.5);
  assert.equal(spSummary.entries.find(e => e.id === meituanEntry.id)?.status, 'confirmed');
  assert.equal(spSummary.entries.find(e => e.id === meituanEntry.id)?.ownerNote, 'Team lunch');

  // --- C. Time Allocation E2E ---
  // Before LLM analysis, measured durations already show accurately!
  const taBefore = (await node.app.inject({
    url: '/api/plugins/time-allocation/summary?from=2026-11-05&to=2026-11-05&tz=Asia/Shanghai',
    headers: ownerHeaders,
  })).json() as TimeAllocationSummaryResponse;
  assert.equal(taBefore.totalMeasuredMs, 10_800_000);
  assert.equal(taBefore.totalMediaPlaybackMs, 300_000);
  assert.equal(taBefore.categories.other, 2_700_000, 'Chrome defaults to other before context-aware analysis');

  // Run AI analysis -> Chrome reclassified to work via GitHub URL context while measured total stays exact!
  const taAnalyze = await node.app.inject({
    method: 'POST', url: '/api/plugins/time-allocation/analyze', headers: ownerHeaders,
    payload: { date: '2026-11-05', timeZone: 'Asia/Shanghai' },
  });
  assert.equal(taAnalyze.statusCode, 200, taAnalyze.body);
  assert.deepEqual(taAnalyze.json().analyzedDates, ['2026-11-05']);

  const taAfter = (await node.app.inject({
    url: '/api/plugins/time-allocation/summary?from=2026-11-05&to=2026-11-05&tz=Asia/Shanghai',
    headers: ownerHeaders,
  })).json() as TimeAllocationSummaryResponse;
  assert.equal(taAfter.totalMeasuredMs, 10_800_000);
  assert.equal(taAfter.categories.work, 8_100_000, 'VS Code (5.4M) + Chrome on GitHub (2.7M) = 8.1M work');
  assert.equal(taAfter.categories.entertainment, 1_800_000);
  assert.equal(taAfter.categories.shopping, 900_000);
  assert.ok(taAfter.days[0]?.summary.includes('2h 15m'));

  // Owner override for Xiaohongshu -> learning takes precedence immediately!
  const overrideRes = await node.app.inject({
    method: 'PUT', url: '/api/plugins/time-allocation/overrides', headers: ownerHeaders,
    payload: { appId: 'com.xingin.xhs', category: 'learning' },
  });
  assert.equal(overrideRes.statusCode, 200);
  const taOverride = (await node.app.inject({
    url: '/api/plugins/time-allocation/summary?from=2026-11-05&to=2026-11-05&tz=Asia/Shanghai',
    headers: ownerHeaders,
  })).json() as TimeAllocationSummaryResponse;
  assert.equal(taOverride.categories.learning, 1_800_000);
  assert.equal(taOverride.categories.entertainment, 0);

  // --- D. Trailing 31-day cap keeps the newest dates (never silently drops `to`) ---
  const capRes = await node.app.inject({
    method: 'POST', url: '/api/plugins/browsing-footprint/analyze', headers: ownerHeaders,
    payload: { from: '2026-09-20', to: '2026-11-05', timeZone: 'Asia/Shanghai', force: false },
  });
  assert.equal(capRes.statusCode, 200, capRes.body);
  const capJson = capRes.json() as { analyzedDates: string[]; skippedDates: string[]; cappedFrom?: string; truncatedDays?: number };
  assert.equal(capJson.cappedFrom, '2026-10-06');
  assert.equal(capJson.truncatedDays, 16);
  assert.ok(capJson.skippedDates.includes('2026-11-05'), 'newest day in the 47-day range is included, not dropped');
});

test('browsing forget purges the item and whole-day digest across restart and rejects a stale analysis', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-footprint-withdrawal-'));
  const config = fixtureConfig(directory), headers = { authorization: 'Bearer ' + config.privateCredential!.token };
  let node = await buildApp(config, { backgroundWorker: false });
  t.after(async () => { await node.app.close(); rmSync(directory, { recursive: true, force: true }); });
  const [a,b] = [randomUUID(),randomUUID()], date = '2026-11-05', root = '/api/plugins/browsing-footprint';
  const read = async (path:string) => {
    const response = await node.app.inject({ url: root + '/' + path + '?from=' + date + '&to=' + date + '&tz=UTC', headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  for (const id of [a,b]) await node.store.ingest({ id, appId: id, appName: id, deviceId: id, deviceName: 'Generated',
    capturedAt: date + 'T03:00:00Z', platform: 'macos', source: 'screen', durationMs: 0, ocrText: 'Generated title ' + id });
  const analyzed = await node.app.inject({ method: 'POST', url: root + '/analyze', headers, payload: { date, timeZone:'UTC' } });
  assert.equal(analyzed.json().itemsSaved, 2, analyzed.body);
  assert.equal((await read('summary')).digests.length, 1);
  const old = await node.store.db.all('SELECT * FROM plugin_kv WHERE plugin_id=$1', [BROWSING_FOOTPRINT_PLUGIN_ID]);
  assert.ok(JSON.stringify(old).includes(a));
  await node.store.forget(a);
  assert.ok(!JSON.stringify(await node.store.db.all('SELECT * FROM plugin_kv WHERE plugin_id=$1', [BROWSING_FOOTPRINT_PLUGIN_ID])).includes(a));
  const storage = new PluginStorageEngine(node.store.db).scope(BROWSING_FOOTPRINT_PLUGIN_ID);
  const footprints = new BrowsingFootprintStore(storage, createMoteContextPort({db:node.store.db,facts:new FactStreamReader(node.store)}));
  // An uncited input can still appear in the narrative produced by a late model.
  await assert.rejects(footprints.replaceDayAnalysis(date, 'UTC', [], {headline:a,summary:a,topTopics:[]}, [a,b]), /evidence changed/);
  const check = async () => {
    const summary = await read('summary'), items = await read('items');
    assert.equal(summary.totalItems, 1);
    assert.deepEqual(summary.byApp.map((app:{appId:string})=>app.appId), [b]);
    assert.deepEqual(summary.digests, []);
    assert.deepEqual(items.items.map((item:{evidenceId:string})=>item.evidenceId), [b]);
    assert.ok(!JSON.stringify([summary,items]).includes(a));
  };
  await check();
  // Simulate a pre-fix backup containing old plugin rows with no live original.
  for (const row of old) await node.store.db.run('INSERT INTO plugin_kv(plugin_id,namespace,key,value_json,updated_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at', [row.plugin_id,row.namespace,row.key,JSON.stringify(row.value_json),row.updated_at]);
  await node.app.close();
  node = await buildApp(config, { backgroundWorker: false });
  await check();
  const fresh = await node.app.inject({ method:'POST',url:root+'/analyze',headers,payload:{date,timeZone:'UTC'} });
  assert.equal(fresh.json().itemsSaved,1,fresh.body);
  const rebuilt=await read('summary');
  assert.equal(rebuilt.digests.length,1);
  assert.ok(!JSON.stringify(rebuilt).includes(a));
});
