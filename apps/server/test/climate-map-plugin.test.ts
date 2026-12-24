import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Context } from '@deepseek-ai/cordis';
import { CLIMATE_MAP_BUILD_ID, CLIMATE_MAP_PLUGIN_ID } from '@mote/shared/climate-map';
import type { QueryInput } from '@mote/agent';
import type { QueryResult } from '@mote/shared';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { EvidenceStore } from '../src/evidence-store.js';
import { insertMemoryRow } from '../src/memory-storage-schema.js';
import { FeatureRoutes } from '../src/features/index.js';
import { createQueryAgentClimateRunner } from '../src/plugins/climate-map/analyzer.js';
import { createClimateMapPlugin } from '../src/plugins/climate-map/index.js';

function fixtureConfig(directory: string): ConfigurationPlatformOptions {
  return {
    path: join(directory, 'mote.yaml'),
    privateCredential: { token: 'generated-climate-token', tokenPath: 'fixture-only' },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: directory, maxExportBytes: 1_000_000 },
      server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
      execution: { insightIntervalHours: 0 },
      models: {
        deployment: { model: '', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
        embedding: { model: '', baseUrl: '', apiKey: '' },
      },
      diagnostics: { level: 'silent' },
    },
  };
}

test('climate-map plugin toggles on/off cleanly via PluginCenter without affecting core routes and persists across restart', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-climate-toggle-'));

  const config = fixtureConfig(directory);
  const headers = { authorization: `Bearer ${config.privateCredential!.token}`, 'x-mote-ingress-version': '2' };

  const node = await buildApp(config, { backgroundWorker: false });
  let closed = false;
  t.after(async () => { if (!closed) { await node.app.close(); rmSync(directory, { recursive: true, force: true }); } });

  // 1. Registered as a toggleable bundled build and active by default
  const buildsRes = await node.app.inject({ url: '/api/plugin-builds', headers });
  assert.equal(buildsRes.statusCode, 200);
  const builds = buildsRes.json() as Array<{ id: string; packageId: string; desired: unknown; observed: string; revision: number; allowedActions: string[] }>;
  const climateBuild = builds.find(b => b.id === CLIMATE_MAP_BUILD_ID);
  assert.ok(climateBuild, 'bundled:climate-map build is registered');
  assert.equal(climateBuild.packageId, CLIMATE_MAP_PLUGIN_ID);
  assert.equal(climateBuild.observed, 'active');
  assert.ok(climateBuild.allowedActions.includes('disable'));

  // 2. Requires owner auth
  assert.equal((await node.app.inject('/api/climate-map/month?year=2026&month=11')).statusCode, 401);

  // 3. Active endpoints work and persist owner check-in
  const putRes = await node.app.inject({
    url: '/api/climate-map/day/2026-11-24',
    method: 'PUT',
    headers,
    payload: { weather: 'flow', energy: 92, ownerNote: 'Generated clear flow note', timeZone: 'Asia/Shanghai' },
  });
  assert.equal(putRes.statusCode, 200, putRes.body);
  assert.equal(putRes.json().weather, 'flow');
  assert.equal(putRes.json().energy, 92);
  assert.equal(putRes.json().source, 'owner');

  const featBefore = (await node.app.inject({ url: '/api/features', headers })).json();
  assert.ok(
    featBefore.capabilities.some((c: { featureId: string; id: string; state: string }) =>
      c.featureId === CLIMATE_MAP_PLUGIN_ID && c.id === 'http:GET:/api/climate-map/month' && c.state === 'active',
    ),
    '/api/features reports climate-map active when enabled',
  );

  // 4. Disable the plugin via standard /api/plugin-builds PATCH
  const disableRes = await node.app.inject({
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`,
    method: 'PATCH',
    headers,
    payload: { expectedRevision: climateBuild.revision, operationId: randomUUID(), selection: null },
  });
  assert.equal(disableRes.statusCode, 200, disableRes.body);
  assert.equal(disableRes.json().observed, 'stopped');
  assert.equal(disableRes.json().desired, null);

  // 5. All climate-map routes return 503 immediately and /api/features flips to unavailable
  for (const url of ['/api/climate-map/month?year=2026&month=11', '/api/climate-map/year?year=2026', '/api/climate-map/day/2026-11-24']) {
    const res = await node.app.inject({ url, headers });
    assert.equal(res.statusCode, 503, `${url} should return 503 while disabled`);
    assert.equal(res.json().error, 'feature_unavailable');
  }
  const featDisabled = (await node.app.inject({ url: '/api/features', headers })).json();
  assert.ok(
    featDisabled.capabilities.every((c: { featureId: string; state: string }) =>
      c.featureId !== CLIMATE_MAP_PLUGIN_ID || c.state === 'unavailable',
    ),
    '/api/features marks climate-map capabilities unavailable when disabled',
  );

  // 6. Core Mote routes remain completely unaffected
  assert.equal((await node.app.inject({ url: '/api/health' })).statusCode, 200);
  assert.equal((await node.app.inject({ url: '/api/status', headers })).statusCode, 200);
  assert.equal((await node.app.inject({ url: '/api/sources', headers })).statusCode, 200);

  // 7. Restart while disabled -> stays disabled, core unaffected
  await node.app.close();
  closed = true;

  const restarted = await buildApp(config, { backgroundWorker: false });
  t.after(async () => { await restarted.app.close(); rmSync(directory, { recursive: true, force: true }); });

  assert.equal((await restarted.app.inject({ url: '/api/climate-map/month?year=2026&month=11', headers })).statusCode, 503);
  assert.equal((await restarted.app.inject({ url: '/api/health' })).statusCode, 200);

  // 8. Re-enable after restart -> routes recover and saved data is intact
  const currentBuild = (await restarted.app.inject({ url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`, headers })).json();
  const enableRes = await restarted.app.inject({
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`,
    method: 'PATCH',
    headers,
    payload: {
      expectedRevision: currentBuild.revision,
      operationId: randomUUID(),
      selection: { packageId: CLIMATE_MAP_PLUGIN_ID, version: currentBuild.version, configurationRevision: 0 },
    },
  });
  assert.equal(enableRes.statusCode, 200, enableRes.body);
  assert.equal(enableRes.json().observed, 'active');

  const dayAfter = await restarted.app.inject({ url: '/api/climate-map/day/2026-11-24?tz=Asia/Shanghai', headers });
  assert.equal(dayAfter.statusCode, 200);
  assert.equal(dayAfter.json().weather, 'flow');
  assert.equal(dayAfter.json().ownerNote, 'Generated clear flow note');
});

test('climate-map analyzer uses model for days with evidence, keeps empty days honestly blank, and maps local timezone dates accurately', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-climate-analyzer-'));
  const store = await openTestStore(directory);
  const app = Fastify();
  const root = new Context();
  const routes = new FeatureRoutes(root, app);

  let modelCalls = 0;
  let configured = true;
  const plugin = createClimateMapPlugin({
    store,
    owner: () => {},
    isModelConfigured: () => configured,
    analyzeDayModel: async ({ date, context }) => {
      modelCalls++;
      assert.ok(context.promptLines.length > 0, 'model only invoked when day has context');
      return {
        weather: 'bright',
        keyword: '突破',
        energy: 88,
        pressure: 35,
        summary: `Generated summary for ${date}`,
        highlight: 'Generated milestone',
        activityMix: { create: 70, collab: 10, life: 20, chores: 0 },
        activities: [{ time: '01:15', category: 'create', title: 'Generated note work' }],
      };
    },
  });

  await routes.install(plugin.route);
  await app.ready();
  t.after(async () => {
    await plugin.close();
    await routes.close();
    await app.close();
    await root.fiber.dispose();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  // Plugin starts inactive until PluginCenter enables it (failed startup cannot expose routes)
  assert.equal((await app.inject('/api/climate-map/month?year=2026&month=12&tz=Asia/Shanghai')).statusCode, 503);
  await plugin.build.enable();

  // Insert a real capture at 2026-12-10T17:15:00.000Z -> local 2026-12-11 01:15 in Asia/Shanghai!
  const capId = randomUUID();
  const capTs = '2026-12-10T17:15:00.000Z';
  await store.ingest({
    id: capId, deviceId: 'fixture-device', deviceName: 'Generated device', platform: 'macos',
    source: 'note', appName: 'Notes', windowTitle: 'Late note', ocrText: 'Generated midnight note text',
    capturedAt: capTs, durationMs: 0, privacy: { collection: 'content' },
  });

  // Verify Asia/Shanghai date bucketing puts capture on 2026-12-11, NOT 2026-12-10
  const dec10 = (await app.inject('/api/climate-map/day/2026-12-10?tz=Asia/Shanghai')).json();
  const dec11 = (await app.inject('/api/climate-map/day/2026-12-11?tz=Asia/Shanghai')).json();
  assert.equal(dec10.evidenceCount, 0);
  assert.equal(dec11.evidenceCount, 1);
  assert.equal(dec11.evidence[0].kind, 'note');
  assert.equal(dec11.evidence[0].time, '01:15');

  // Analyze empty day (2026-12-10) -> stays honestly blank, ZERO model calls!
  const emptyAnalyze = (await app.inject({
    url: '/api/climate-map/analyze',
    method: 'POST',
    payload: { date: '2026-12-10', timeZone: 'Asia/Shanghai' },
  })).json();
  assert.equal(modelCalls, 0);
  assert.equal(emptyAnalyze.analyzed[0].weather, 'blank');
  assert.equal(emptyAnalyze.analyzed[0].source, 'empty');

  // Analyze day with real evidence (2026-12-11) -> calls model, saves inferred
  const filledAnalyze = (await app.inject({
    url: '/api/climate-map/analyze',
    method: 'POST',
    payload: { date: '2026-12-11', timeZone: 'Asia/Shanghai' },
  })).json();
  assert.equal(modelCalls, 1);
  assert.equal(filledAnalyze.analyzed[0].weather, 'bright');
  assert.equal(filledAnalyze.analyzed[0].source, 'inferred');

  // Confirm inferred day -> promotes to owner
  const confirmed = (await app.inject({
    url: '/api/climate-map/day/2026-12-11/confirm?tz=Asia/Shanghai',
    method: 'POST',
  })).json();
  assert.equal(confirmed.source, 'owner');

  // Re-analyzing without force skips owner-confirmed day
  const skippedRes = (await app.inject({
    url: '/api/climate-map/analyze',
    method: 'POST',
    payload: { date: '2026-12-11', timeZone: 'Asia/Shanghai' },
  })).json();
  assert.equal(modelCalls, 1);
  assert.deepEqual(skippedRes.skipped, ['2026-12-11']);

  // Year projection returns 365 days with 2026-12-11 populated
  const yearRes = (await app.inject('/api/climate-map/year?year=2026&tz=Asia/Shanghai')).json();
  assert.equal(yearRes.days.length, 365);
  assert.equal(yearRes.days.find((d: { date: string }) => d.date === '2026-12-11').weather, 'bright');

  // Unconfigured model returns clean 409 without keyword guessing
  configured = false;
  const unconf = await app.inject({
    url: '/api/climate-map/analyze',
    method: 'POST',
    payload: { date: '2026-12-11', force: true, timeZone: 'Asia/Shanghai' },
  });
  assert.equal(unconf.statusCode, 409);
});

test('late climate analysis skips edited and confirmed days, including forced refreshes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-climate-race-'));
  const store = await openTestStore(directory), app = Fastify(), root = new Context();
  const routes = new FeatureRoutes(root, app);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let calls = 0;
  const plugin = createClimateMapPlugin({
    store, owner: () => {}, isModelConfigured: () => true,
    analyzeDayModel: async () => {
      calls++;
      entered.resolve();
      await release.promise;
      return {
        weather: 'bright', keyword: 'Generated', energy: 10, pressure: 90, summary: 'Late analysis', highlight: null,
        activityMix: { create: 70, collab: 10, life: 20, chores: 0 }, activities: [],
      };
    },
  });
  t.after(async () => {
    release.resolve();
    await plugin.close();
    await routes.close();
    await app.close();
    await root.fiber.dispose();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await routes.install(plugin.route);
  await app.ready();
  await plugin.build.enable();
  const date = '2026-12-11', timeZone = 'UTC';
  await store.ingest({
    id: randomUUID(), deviceId: 'fixture', deviceName: 'Generated', platform: 'macos', source: 'note',
    capturedAt: date + 'T12:00:00Z', durationMs: 0, ocrText: 'Generated climate context',
  });
  const analyze = () => app.inject({ method: 'POST', url: '/api/climate-map/analyze', payload: { date, timeZone, force: true } });
  const pending = analyze().then(response => response.json());
  await entered.promise;
  const patch = { weather: 'flow', energy: 95, pressure: 5, ownerNote: 'Keep this edit', timeZone };
  const edited = await app.inject({ method: 'PUT', url: '/api/climate-map/day/' + date, payload: patch });
  assert.equal(edited.statusCode, 200);
  const confirmed = await app.inject({ method: 'POST', url: '/api/climate-map/day/' + date + '/confirm?tz=UTC' });
  assert.equal(confirmed.json().source, 'owner');
  const before = await plugin.store.getStoredDay(date);
  release.resolve();
  assert.deepEqual(await pending, { analyzed: [], skipped: [date], failed: [] });
  assert.deepEqual((await analyze()).json().skipped, [date]);
  assert.equal(calls, 1);
  assert.deepEqual(await plugin.store.getStoredDay(date), before);
  assert.equal(before?.weather, 'flow');

  const other = '2026-12-12';
  const inferred = { weather: 'bright' as const, keyword: '', energy: 12, pressure: 30, summary: '', highlight: null,
    activityMix: { create: 100, collab: 0, life: 0, chores: 0 }, activities: [] };
  await plugin.store.saveInferredDay(other, inferred, timeZone);
  const mixed = await plugin.store.upsertOwnerDay(other, { weather: 'calm', ownerNote: 'Unconfirmed edit' }, timeZone);
  assert.equal(mixed.source, 'mixed');
  assert.equal(await plugin.store.saveInferredDay(other, inferred, timeZone), null);
  assert.equal((await plugin.store.getStoredDay(other))?.weather, 'calm');
});

test('climate-map store enforces privacy/currentness, recording transcripts, context_at window, memories toggle, chat dedupe and ownerNote retention', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-climate-rules-'));
  const store = await openTestStore(directory);

  const plugin = createClimateMapPlugin({
    store,
    owner: () => {},
    isModelConfigured: () => false,
  });
  await plugin.build.enable();
  t.after(async () => { await plugin.close(); await store.close(); rmSync(directory, { recursive: true, force: true }); });

  const insertCapture = async (args: {
    id?: string;
    capturedAt: string;
    contextAt?: string;
    json: Record<string, unknown>;
    mime?: string | null;
  }) => {
    const id = args.id ?? randomUUID();
    const { provenance, ...json } = args.json;
    await store.ingest({
      id,
      deviceId: 'fixture-device',
      deviceName: 'Generated device',
      platform: 'macos',
      capturedAt: args.capturedAt,
      durationMs: 0,
      ...(args.mime ? { mime: args.mime } : {}),
      ...json,
    });
    if (provenance || args.contextAt) {
      await store.db.run("UPDATE items SET context_at=coalesce($1,context_at),payload_json=CASE WHEN $2::jsonb IS NULL THEN payload_json ELSE jsonb_set(payload_json,'{provenance}',$2::jsonb) END,provenance_source_id=coalesce($2::jsonb->>'sourceId',provenance_source_id),content_role=coalesce($2::jsonb#>>'{document,contentRole}',content_role) WHERE id=$3", [args.contextAt ?? null, provenance ? JSON.stringify(provenance) : null, id]);
    }
    return id;
  };

  // 1. Privacy-excluded capture must never be counted or returned
  const excludedId = await insertCapture({
    capturedAt: '2026-12-05T04:00:00.000Z',
    json: { source: 'note', windowTitle: 'Private excluded', ocrText: 'Secret excluded text', privacy: { collection: 'content', excluded: false } },
  });
  await store.db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb) WHERE id=$1", [excludedId]);

  // 2. Tombstoned source capture must never be counted or returned
  const tombstonedId = await insertCapture({
    capturedAt: '2026-12-05T04:05:00.000Z',
    json: { source: 'note', windowTitle: 'Deleted note', ocrText: 'Deleted source body', privacy: { collection: 'content', excluded: false } },
  });
  await store.db.run("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'source_version',$3,$4,$5,true,$6,$7)", ['sv:' + JSON.stringify(['src-1', 'ext-1', 'r1']), 'src-1', 'ext-1', tombstonedId, JSON.stringify({ revision: 'r1', hash: 'hash-1' }), '2026-12-05T04:06:00.000Z', '2026-12-05T04:06:00.000Z']);
  await store.db.run("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'source_head',$3,$4,'{}',false,$5,$6)", ['sh:' + JSON.stringify(['src-1', 'ext-1']), 'src-1', 'ext-1', tombstonedId, '2026-12-05T04:06:00.000Z', '2026-12-05T04:06:00.000Z']);

  // 3. Recording transcript imported on Dec 12 with recordedAt/context_at on Dec 5
  await insertCapture({
    capturedAt: '2026-12-12T03:00:00.000Z',
    contextAt: '2026-12-05T05:00:00.000Z',
    json: {
      source: 'file',
      windowTitle: 'Design sync recording',
      ocrText: 'Discussed roadmap milestones',
      privacy: { collection: 'content', excluded: false },
      provenance: { document: { contentRole: 'transcript', recordedAt: '2026-12-05T05:00:00.000Z' } },
    },
  });

  // 4. Duplicate chat capture + conversation_turns row sharing the same turn ID
  const sharedTurnId = randomUUID();
  await insertCapture({
    id: sharedTurnId,
    capturedAt: '2026-12-05T06:00:00.000Z',
    json: { source: 'message', appName: 'Mote', ocrText: 'Owner chat question once', privacy: { collection: 'content', excluded: false } },
  });
  await store.db.run('INSERT INTO conversations(id, title, created_at, updated_at, json) VALUES($1,$2,$3,$4,$5)', ['conv-1', 'Chat', '2026-12-05T06:00:00.000Z', '2026-12-05T06:00:00.000Z', JSON.stringify({ id: 'conv-1', title: 'Chat' })]);
  await store.db.run('INSERT INTO conversation_turns(conversation_id, idx, id, json) VALUES($1,$2,$3,$4)', ['conv-1', 1, sharedTurnId, JSON.stringify({ id: sharedTurnId, seq: 1, question: 'Owner chat question once', createdAt: '2026-12-05T06:00:00.000Z' })]);

  // 5. Memories: one published valid, one proposed, one stale, one superseded
  const insertMemory = async (status: string, extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await insertMemoryRow(store.db, id, '2026-12-05T07:00:00.000Z', { id, title: `Mem ${status}`, statement: `Statement ${status}`, status, ...extra } as any);
  };
  await insertMemory('published');
  await insertMemory('proposed');
  await insertMemory('stale');
  await insertMemory('published', { supersededBy: randomUUID() });

  const allOn = { notes: true, chat: true, calendar: true, recordings: true, captures: true, memories: true };
  const ctxAll = await plugin.store.gatherDayContext('2026-12-05', 'Asia/Shanghai', allOn);
  // Expect exactly 3 items: recording transcript + deduplicated chat capture + 1 published valid memory
  assert.equal(ctxAll.evidence.length, 3);
  assert.equal(ctxAll.evidence.filter(e => e.kind === 'recording').length, 1);
  assert.equal(ctxAll.evidence.filter(e => e.kind === 'chat').length, 1);
  assert.equal(ctxAll.evidence.filter(e => e.kind === 'memory').length, 1);
  assert.equal((await plugin.store.countEvidenceByDate('2026-12-05', '2026-12-05', 'Asia/Shanghai', allOn)).get('2026-12-05'), 3);
  // Recording with context_at on Dec 5 must NOT show up on import day Dec 12
  assert.equal((await plugin.store.countEvidenceByDate('2026-12-12', '2026-12-12', 'Asia/Shanghai', allOn)).get('2026-12-12') ?? 0, 0);

  // Recordings toggle recognizes transcript (recordings ON + captures OFF includes it; recordings OFF + captures ON excludes it)
  const recOnly = { notes: false, chat: false, calendar: false, recordings: true, captures: false, memories: false };
  const capOnly = { notes: false, chat: false, calendar: false, recordings: false, captures: true, memories: false };
  assert.equal((await plugin.store.gatherDayContext('2026-12-05', 'Asia/Shanghai', recOnly)).evidence.length, 1);
  assert.equal((await plugin.store.gatherDayContext('2026-12-05', 'Asia/Shanghai', capOnly)).evidence.length, 0);

  // Turning all source toggles off excludes memories too
  const allOff = { notes: false, chat: false, calendar: false, recordings: false, captures: false, memories: false };
  assert.equal((await plugin.store.gatherDayContext('2026-12-05', 'Asia/Shanghai', allOff)).evidence.length, 0);
  assert.equal((await plugin.store.countEvidenceByDate('2026-12-05', '2026-12-05', 'Asia/Shanghai', allOff)).get('2026-12-05') ?? 0, 0);

  // Changing a day to blank preserves its existing ownerNote
  await plugin.store.upsertOwnerDay('2026-12-05', { weather: 'flow', ownerNote: 'Keep this personal note' }, 'Asia/Shanghai');
  const cleared = await plugin.store.upsertOwnerDay('2026-12-05', { weather: 'blank' }, 'Asia/Shanghai');
  assert.equal(cleared.weather, 'blank');
  assert.equal(cleared.ownerNote, 'Keep this personal note');
});

test('createQueryAgentClimateRunner disables host tools and validates bare JSON output', async () => {
  let capturedInput: QueryInput | undefined;
  let capturedOperation: 'query' | 'insight' | undefined;
  let capturedModule: string | undefined;

  const validJson = JSON.stringify({
    weather: 'flow',
    keyword: '专注推进',
    energy: 82,
    pressure: 34,
    summary: '今天专注推进了核心任务。',
    highlight: '完成关键模块',
    activityMix: { create: 65, collab: 20, life: 10, chores: 5 },
    activities: [{ time: '10:30', category: 'create', title: '编写核心逻辑' }],
  });

  const runner = createQueryAgentClimateRunner(async (input, operation, moduleId) => {
    capturedInput = input;
    capturedOperation = operation;
    capturedModule = moduleId;
    return {
      answer: validJson,
      evidence: [],
      confidence: 'high',
      mode: 'other',
      followUps: [],
    } as QueryResult;
  });

  const synthesis = await runner({
    date: '2026-12-04',
    timeZone: 'Asia/Shanghai',
    locale: 'zh-CN',
    context: {
      date: '2026-12-04',
      evidence: [{ ref: 'capture:ev-1', kind: 'note', time: '10:30', label: 'Notes', excerpt: 'Core work' }],
      totalEvidenceCount: 1,
      promptLines: ['[10:30] [note] Notes: Core work'],
    },
    signal: new AbortController().signal,
  });

  assert.equal(capturedOperation, 'insight');
  assert.equal(capturedModule, 'insights');
  assert.ok(capturedInput);
  assert.equal(capturedInput.executionLane, 'interactive');
  assert.equal(capturedInput.hostRetrieval, 'none');
  assert.deepEqual(capturedInput.hostToolSelection, []);
  assert.equal(capturedInput.responseMode, 'other');
  assert.equal(capturedInput.structuredAnswer?.allowBare, true);
  assert.equal(typeof capturedInput.validateOutput, 'function');

  const invalidProse = capturedInput.validateOutput!({
    answer: 'Here is a plain markdown summary without JSON.',
    evidence: [],
    confidence: 'medium',
    mode: 'other',
    followUps: [],
  } as QueryResult);
  assert.equal(invalidProse?.code, 'climate_map_invalid_json');

  const invalidSchema = capturedInput.validateOutput!({
    answer: JSON.stringify({ weather: 'stormy', keyword: 'oops', energy: 50, pressure: 50, summary: 'bad' }),
    evidence: [],
    confidence: 'medium',
    mode: 'other',
    followUps: [],
  } as QueryResult);
  assert.equal(invalidSchema?.code, 'climate_map_invalid_json');

  const validCheck = capturedInput.validateOutput!({
    answer: validJson,
    evidence: [],
    confidence: 'high',
    mode: 'other',
    followUps: [],
  } as QueryResult);
  assert.equal(validCheck, undefined);

  assert.equal(synthesis.weather, 'flow');
  assert.equal(synthesis.keyword, '专注推进');
  assert.equal(synthesis.energy, 82);
  assert.equal(synthesis.pressure, 34);
  assert.equal(synthesis.highlight, '完成关键模块');
  assert.deepEqual(synthesis.activityMix, { create: 65, collab: 20, life: 10, chores: 5 });
  assert.equal(synthesis.activities.length, 1);
});

test('climate-map keeps blank weather on note-only update and preserves true evidenceCount above 40', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-climate-count-'));
  const store = await openTestStore(directory);

  const plugin = createClimateMapPlugin({
    store,
    owner: () => {},
    isModelConfigured: () => false,
  });
  await plugin.build.enable();
  t.after(async () => { await plugin.close(); await store.close(); rmSync(directory, { recursive: true, force: true }); });

  for (let i = 0; i < 45; i++) {
    const id = randomUUID();
    const at = new Date(Date.parse('2026-12-06T02:00:00.000Z') + i * 60_000).toISOString();
    await store.ingest({
      id, deviceId: 'fixture-device', deviceName: 'Generated device', platform: 'macos',
      capturedAt: at, source: 'note', windowTitle: `Note ${i}`, ocrText: `Generated note body ${i}`,
      durationMs: 0, privacy: { collection: 'content', excluded: false },
    });
  }

  const day = await plugin.store.getDay('2026-12-06', 'Asia/Shanghai');
  const month = await plugin.store.getMonth(2026, 12, 'Asia/Shanghai');
  const monthDay = month.days.find(d => d.date === '2026-12-06')!;
  assert.equal(day.evidence.length, 40, 'drawer caps preview items at 40');
  assert.equal(day.evidenceCount, 45, 'drawer reports full un-truncated count');
  assert.equal(monthDay.evidenceCount, 45, 'month cell matches drawer count');

  // Saving ownerNote alone on a blank day must keep weather as blank (not coerce to steady)
  const noted = await plugin.store.upsertOwnerDay('2026-12-06', { ownerNote: 'Just jotting a quick reflection' }, 'Asia/Shanghai');
  assert.equal(noted.weather, 'blank');
  assert.equal(noted.ownerNote, 'Just jotting a quick reflection');
  assert.equal(noted.evidenceCount, 45);
});
