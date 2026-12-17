import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProviderFailure, type QueryResult } from '@mote/shared';
import type { QueryInput } from '@mote/agent';
import { CLIMATE_MAP_BUILD_ID, CLIMATE_MAP_PLUGIN_ID } from '@mote/shared/climate-map';
import { SPENDING_LEDGER_BUILD_ID, SPENDING_LEDGER_PLUGIN_ID } from '@mote/shared/spending-ledger';
import { TIME_ALLOCATION_BUILD_ID, TIME_ALLOCATION_PLUGIN_ID } from '@mote/shared/time-allocation';
import { BROWSING_FOOTPRINT_BUILD_ID, BROWSING_FOOTPRINT_PLUGIN_ID } from '@mote/shared/browsing-footprint';
import { buildApp } from '../src/app.js';

async function startHost(t: test.TestContext, dir: string, options?: {
  onQuery?: (input: QueryInput) => Promise<QueryResult> | QueryResult;
  modelConfigured?: boolean;
}) {
  const token = 'fixture-owner-token-' + 'p'.repeat(32);
  const queries: QueryInput[] = [];
  const fakeAgent = options?.modelConfigured
    ? {
        configured: true,
        query: async (input: QueryInput): Promise<QueryResult> => {
          queries.push(input);
          if (options.onQuery) return options.onQuery(input);
          return {
            runId: 'run-' + randomUUID(),
            answer: JSON.stringify({
              weather: 'flow',
              keyword: '专注',
              energy: 82,
              pressure: 35,
              summary: 'Generated background analysis summary.',
              highlight: 'Steady progress',
              activityMix: { create: 70, collab: 10, life: 10, chores: 10 },
              activities: [{ time: '10:00', category: 'create', title: 'Focus session' }],
              transactions: [],
              appCategories: {},
              focusInsight: 'Calm rhythm',
              headline: 'Daily browsing',
              topTopics: ['dev'],
              items: [],
            }),
            citations: [],
            usage: { model: 'fixture-model' },
          };
        },
        close: async () => {},
      }
    : undefined;

  const node = await buildApp(
    {
      path: join(dir, 'mote.yaml'),
      privateCredential: { token, tokenPath: 'fixture' },
      initialDocument: {
        version: 1,
        revision: 0,
        storage: { dataDir: dir, maxExportBytes: 1_000_000 },
        server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
        execution: { insightIntervalHours: 0 },
        models: {
          deployment: options?.modelConfigured
            ? { model: 'fixture-model', apiKey: 'fixture-key', baseUrl: 'https://generated-fixture.invalid/v1', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' }
            : { model: '', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
          embedding: { model: '', baseUrl: '', apiKey: '' },
        },
        diagnostics: { level: 'silent' },
      },
    },
    { backgroundWorker: false, ...(fakeAgent ? { agent: fakeAgent as unknown as import('../src/host.js').QueryAgent } : {}) },
  );
  await node.app.ready();
  t.after(async () => {
    try { await node.app.close(); } catch {}
  });
  return { node, headers: { authorization: `Bearer ${token}` }, queries };
}

test('P1-01 bundled insight builds expose declarative settings, validate model-profile, persist across restart, and never claim sourceConnector', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-p1-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = await startHost(t, dir);
  const buildsRes = await first.node.app.inject({ url: '/api/plugin-builds', headers: first.headers });
  assert.equal(buildsRes.statusCode, 200);
  const builds = buildsRes.json() as Array<Record<string, unknown>>;

  for (const buildId of [CLIMATE_MAP_BUILD_ID, SPENDING_LEDGER_BUILD_ID, TIME_ALLOCATION_BUILD_ID, BROWSING_FOOTPRINT_BUILD_ID]) {
    const build = builds.find(b => b.id === buildId);
    assert.ok(build, `build ${buildId} is present`);
    assert.equal(build.sourceConnector, false, `${buildId} is not a source connector`);
    assert.ok((build.allowedActions as string[]).includes('configure'), `${buildId} allows configure`);
    const cfg = build.configuration as Record<string, unknown>;
    assert.equal(cfg.autoAnalyze, true, `${buildId} defaults autoAnalyze ON`);
    assert.equal(cfg.backfillDays, 30, `${buildId} defaults backfillDays to 30`);
    assert.equal(cfg.autoAnalyzeIntervalHours, '24', `${buildId} defaults interval to 24h`);
    const schema = build.configurationSchema as Array<{ id: string; type: string }>;
    assert.ok(schema.some(f => f.id === 'modelProfileId' && f.type === 'model-profile'), `${buildId} exposes modelProfileId field`);
  }

  // Bundled connectors explicitly mark sourceConnector: true
  const connectorBuilds = builds.filter(b => String(b.packageId).startsWith('mote.connector.'));
  assert.ok(connectorBuilds.length > 0, 'bundled connectors exist');
  for (const conn of connectorBuilds) {
    assert.equal(conn.sourceConnector, true, `${conn.id} marks sourceConnector true`);
  }

  // Create a model profile so we can verify the model-profile validation fix!
  const profilesBefore = (await first.node.app.inject({ url: '/api/model-settings', headers: first.headers })).json() as { revision: number; profiles: Array<{ id: string }> };
  const profileId = 'fast-insight';
  const baseSettings = first.node.modelSettings.select('chat').settings;
  const createdProfileRes = await first.node.app.inject({
    method: 'PUT',
    url: `/api/model-settings/profiles/${profileId}`,
    headers: first.headers,
    payload: {
      revision: profilesBefore.revision,
      name: 'Fast Insight Profile',
      settings: {
        ...baseSettings,
        protocol: 'deepseek',
        baseUrl: 'https://generated-fixture.invalid/v1',
        model: 'fixture-fast',
        apiKey: 'fixture-key',
      },
    },
  });
  assert.equal(createdProfileRes.statusCode, 200, `profile creation succeeded: ${createdProfileRes.body}`);

  const climateBuild = builds.find(b => b.id === CLIMATE_MAP_BUILD_ID)!;

  // Reject unknown model-profile ID (proves configurationAllowed is active!)
  const badProfileRes = await first.node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}/configuration`,
    headers: first.headers,
    payload: {
      expectedRevision: climateBuild.revision,
      operationId: randomUUID(),
      configuration: { autoAnalyze: true, autoAnalyzeIntervalHours: '12', backfillDays: 14, modelProfileId: 'nonexistent-profile-id' },
    },
  });
  assert.equal(badProfileRes.statusCode, 400, 'unknown modelProfileId is rejected');

  // Reject out-of-range backfillDays (422)
  const badRangeRes = await first.node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}/configuration`,
    headers: first.headers,
    payload: {
      expectedRevision: climateBuild.revision,
      operationId: randomUUID(),
      configuration: { autoAnalyze: true, autoAnalyzeIntervalHours: '12', backfillDays: 999 },
    },
  });
  assert.equal(badRangeRes.statusCode, 422, 'backfillDays > 365 is rejected with 422');

  // Save valid configuration including valid modelProfileId + undatedImportPolicy: 'exclude' + honestBlank: false
  const saveRes = await first.node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}/configuration`,
    headers: first.headers,
    payload: {
      expectedRevision: climateBuild.revision,
      operationId: randomUUID(),
      configuration: {
        autoAnalyze: false,
        autoAnalyzeIntervalHours: '12',
        backfillDays: 14,
        modelProfileId: profileId,
        honestBlank: false,
        undatedImportPolicy: 'exclude',
        weekStartsOn: 'sunday',
        sourceNotes: true,
        sourceChat: false,
        sourceCalendar: true,
        sourceRecordings: true,
        sourceCaptures: true,
        sourceMemories: true,
      },
    },
  });
  assert.equal(saveRes.statusCode, 200, `valid config save succeeded: ${saveRes.body}`);
  const saved = saveRes.json() as { revision: number; configuration: Record<string, unknown> };
  assert.equal(saved.configuration.autoAnalyze, false);
  assert.equal(saved.configuration.backfillDays, 14);
  assert.equal(saved.configuration.modelProfileId, profileId);
  assert.equal(saved.configuration.undatedImportPolicy, 'exclude');

  // Sync verified with legacy /api/climate-map/settings endpoint
  const legacySettings = (await first.node.app.inject({ url: '/api/climate-map/settings', headers: first.headers })).json() as { honestBlank: boolean; sources: { chat: boolean } };
  assert.equal(legacySettings.honestBlank, false);
  assert.equal(legacySettings.sources.chat, false);

  // Conflict on stale expectedRevision
  const conflictRes = await first.node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}/configuration`,
    headers: first.headers,
    payload: {
      expectedRevision: climateBuild.revision,
      operationId: randomUUID(),
      configuration: { autoAnalyze: true },
    },
  });
  assert.equal(conflictRes.statusCode, 409, 'stale revision rejected with 409');

  // Restart server and verify configuration persists cleanly across restart!
  await first.node.app.close();
  const second = await startHost(t, dir);
  const afterRestart = (await second.node.app.inject({
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`,
    headers: second.headers,
  })).json() as { configuration: Record<string, unknown> };
  assert.equal(afterRestart.configuration.autoAnalyze, false);
  assert.equal(afterRestart.configuration.backfillDays, 14);
  assert.equal(afterRestart.configuration.modelProfileId, profileId);
  assert.equal(afterRestart.configuration.undatedImportPolicy, 'exclude');
});

test('P1-02 read-only Agent tools mount for enabled insight plugins, return untrusted_personal_context data, and hot-unmount on disable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-p1-tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { node, headers } = await startHost(t, dir);

  const toolNames = () => node.featureServices.archiveReader.contextTools!({}).flatMap(pack => pack.descriptors.map(d => d.name));
  const names = toolNames();
  for (const expected of ['climate_map_summary', 'spending_ledger_summary', 'time_allocation_summary', 'browsing_footprint_summary']) {
    assert.ok(names.includes(expected), `read-only tool ${expected} is mounted`);
  }

  // Seed a Climate Map owner day and call the read-only tool directly
  await node.app.inject({
    method: 'PUT',
    url: '/api/climate-map/day/2026-12-10',
    headers,
    payload: { weather: 'bright', keyword: '明朗', ownerNote: 'Productive day' },
  });
  const climateTool = node.featureServices.archiveReader.contextTools!({})
    .flatMap(pack => pack.descriptors)
    .find(d => d.name === 'climate_map_summary')!;
  const result = await climateTool.execute(
    { from: '2026-12-09', to: '2026-12-11', timeZone: 'Asia/Shanghai' },
    {} as never,
  ) as { source: string; data: { recordedDays: number; days: Array<{ date: string; weather: string }> } };
  assert.equal(result.source, 'untrusted_personal_context');
  assert.equal(result.data.recordedDays, 1);
  assert.equal(result.data.days[0]?.weather, 'bright');

  // Disable Climate Map plugin -> its read-only tool is immediately removed!
  const build = (await node.app.inject({ url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`, headers })).json() as { revision: number };
  const disableRes = await node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`,
    headers,
    payload: { expectedRevision: build.revision, operationId: randomUUID(), selection: null },
  });
  assert.equal(disableRes.statusCode, 200);
  assert.ok(!toolNames().includes('climate_map_summary'), 'disabling Climate Map immediately removes its Agent tool');
  assert.ok(toolNames().includes('spending_ledger_summary'), 'other insight plugin tools stay active');

  // Re-enable Climate Map -> tool returns immediately!
  const disabledBuild = disableRes.json() as { revision: number };
  const enableRes = await node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`,
    headers,
    payload: { expectedRevision: disabledBuild.revision, operationId: randomUUID(), selection: { packageId: CLIMATE_MAP_PLUGIN_ID, version: '1.0.0', configurationRevision: 0 } },
  });
  assert.equal(enableRes.statusCode, 200);
  assert.ok(toolNames().includes('climate_map_summary'), 're-enabling Climate Map restores its Agent tool');
});

test('P1-03 InsightAutoAnalyzer enforces default 30d backfill, background authorization, background lane, and input-fingerprint dedup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-p1-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { node, headers, queries } = await startHost(t, dir, { modelConfigured: true });

  // Turn OFF the other 3 insight plugins so we test Climate Map cleanly in isolation
  for (const id of [SPENDING_LEDGER_BUILD_ID, TIME_ALLOCATION_BUILD_ID, BROWSING_FOOTPRINT_BUILD_ID]) {
    const b = (await node.app.inject({ url: `/api/plugin-builds/${encodeURIComponent(id)}`, headers })).json() as { revision: number };
    await node.app.inject({
      method: 'PATCH',
      url: `/api/plugin-builds/${encodeURIComponent(id)}`,
      headers,
      payload: { expectedRevision: b.revision, operationId: randomUUID(), selection: null },
    });
  }

  // Insert one recent note (2 days ago, inside 30d backfill) and one old note (45 days ago, outside 30d backfill)
  const insertNote = (atIso: string, text: string) => {
    const id = randomUUID();
    node.store.db.prepare(
      'INSERT INTO captures(id, device_id, captured_at, received_at, json, fingerprint, blob_hash, mime, index_status) VALUES(?,?,?,?,?,?,?,?,?)',
    ).run(id, 'mac-1', atIso, atIso, JSON.stringify({
      id,
      deviceId: 'mac-1',
      deviceName: 'Mac',
      platform: 'macos',
      source: 'note',
      appId: 'mote.note',
      appName: 'Notes',
      windowTitle: 'Daily Note',
      capturedAt: atIso,
      receivedAt: atIso,
      durationMs: 0,
      ocrText: text,
      privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
    }), `fp-${id}`, null, null, 'indexed');
    return id;
  };

  const recentIso = new Date(Date.now() - 2 * 86400_000).toISOString();
  const oldIso = new Date(Date.now() - 45 * 86400_000).toISOString();
  insertNote(recentIso, 'Deep focus day working on architecture.');
  insertNote(oldIso, 'Old note beyond 30 day default backfill window.');

  const drainAuto = async () => {
    const ids = node.executor.list({ kind: 'plugin.insight.analyze' }).items.map(s => s.id);
    if (ids.length) await node.executor.drain(ids);
  };

  // 1. Explicitly turn global Background Model Processing OFF: scanning enqueues 1 step (for recent day only),
  //    and executing leaves it politely in 'waiting' with 'background_model_authorization_required' (0 model calls!).
  const authBefore = node.modelAuthorization.view();
  node.modelAuthorization.command({ revision: authBefore.revision, operationId: randomUUID(), action: 'off' });
  const enqueuedCount = await node.insightAutoAnalyzer.scanPlugin(CLIMATE_MAP_PLUGIN_ID, true);
  assert.equal(enqueuedCount, 1, 'only the day inside the 30-day default backfill window is enqueued');
  await drainAuto();
  assert.equal(queries.length, 0, 'background model authorization OFF blocks automatic model calls');
  const jobsWhileOff = node.executor.list({ kind: 'plugin.insight.analyze' }).items;
  assert.equal(jobsWhileOff.length, 1);
  assert.equal(jobsWhileOff[0]?.state, 'waiting');
  assert.equal(jobsWhileOff[0]?.error, 'background_model_authorization_required');

  // 2. Turn ON global Background Model Processing and force the waiting step ready -> executes on background lane!
  const authView = node.modelAuthorization.view();
  node.modelAuthorization.command({ revision: authView.revision, operationId: randomUUID(), action: 'on' });
  node.store.db.prepare("UPDATE jobs SET available_at = 0 WHERE kind = 'plugin.insight.analyze'").run();
  await drainAuto();

  assert.equal(queries.length, 1, 'automatic analysis executed once after background authorization turned ON');
  assert.equal(queries[0]?.executionLane, 'background', 'auto-analysis runs on background execution lane');
  const jobsAfterOn = node.executor.list({ kind: 'plugin.insight.analyze' }).items;
  assert.equal(jobsAfterOn[0]?.state, 'succeeded');

  // 3. Re-scanning unchanged day enqueues 0 steps (input-fingerprint dedup!)
  const secondScan = await node.insightAutoAnalyzer.scanPlugin(CLIMATE_MAP_PLUGIN_ID, true);
  assert.equal(secondScan, 0, 'unchanged day is skipped by input-fingerprint dedup');

  // 4. Adding a new note on that same day changes the input fingerprint and triggers re-analysis!
  insertNote(recentIso, 'Evening reflection: wrapped up the milestone.');
  const thirdScan = await node.insightAutoAnalyzer.scanPlugin(CLIMATE_MAP_PLUGIN_ID, true);
  assert.equal(thirdScan, 1, 'changed input fingerprint triggers fresh background analysis');
  await drainAuto();
  assert.equal(queries.length, 2, 'second analysis ran for updated day');
});
