import {InsightSchedule} from '../src/insight-runs.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LIFE_PULSE_BUILD_ID } from '@mote/shared/life-pulse';
import { moteConversationSourceId, ProviderFailure, type QueryResult } from '@mote/shared';
import type { QueryInput } from '@mote/agent';
import { CLIMATE_MAP_BUILD_ID, CLIMATE_MAP_PLUGIN_ID } from '@mote/shared/climate-map';
import { SPENDING_LEDGER_BUILD_ID } from '@mote/shared/spending-ledger';
import { TIME_ALLOCATION_BUILD_ID } from '@mote/shared/time-allocation';
import { BROWSING_FOOTPRINT_BUILD_ID } from '@mote/shared/browsing-footprint';
import { buildApp } from '../src/app.js';
import { EvidenceStore } from '../src/evidence-store.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { ExecutionEngine } from '../src/execution-engine.js';
import { InsightAutoAnalyzer } from '../src/plugins/insight-auto-analyzer.js';
import { ClimateMapStore } from '../src/plugins/climate-map/store.js';
import { createMoteContextPort } from '../src/plugins/plugin-context-service.js';
import { PluginStorageEngine } from '../src/plugins/plugin-storage.js';

async function insertCapture(
  store: EvidenceStore,
  capturedAt: string,
  deviceId: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const id = randomUUID();
  // Pre-existing notes can have an origin attached by an importer. Preserve
  // the note modality consumed by the ledger while adding its exclusion key.
  const {provenance,...fields}=payload;
  const input=payload.source==='note'?fields:{...payload};
  if (input.source === 'activity') {
    delete input.ocrText;
    input.durationMs = Math.min(300_000, Number(input.durationMs ?? 0));
    input.privacy = { excluded: false, redacted: false, mode: 'none', collection: 'activity' };
  }
  await store.ingest({
    id,
    deviceId,
    deviceName: deviceId,
    platform: 'macos',
    capturedAt,
    durationMs: 0,
    privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
    ...input,
  });
  if(input.source==='note' && provenance){
    await store.db.run(`UPDATE items SET source_id=$2::jsonb->>'sourceId',provenance_source_id=$2::jsonb->>'sourceId',
      payload_json=jsonb_set(payload_json,'{provenance}',$2::jsonb) WHERE id=$1`,[id,provenance]);
  }
  return id;
}

test('T1-0-01 FactStreamReader filters excludedSourceIds across query, queryDay, durationFacts, windows, and summarizeRange', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-t1-0-facts-'));
  const store = await openTestStore(dir);
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });

  const day = '2026-12-10';
  const at1 = '2026-12-10T04:00:00.000Z';
  const at2 = '2026-12-10T05:00:00.000Z';

  // Source-backed capture (explicit provenance.sourceId)
  const excludedSourceCapture = await insertCapture(store, at1, 'mac-1', {
    source: 'note',
    windowTitle: 'Private Lark Doc',
    ocrText: 'Secret financial note from excluded source',
    provenance: { sourceId: 'lark-private', externalId: 'doc-1', revision: '1', layer: 'snapshot' },
  });
  // Device-backed capture (falls back to 'device:dev-secret')
  const excludedDeviceCapture = await insertCapture(store, at1, 'dev-secret', {
    source: 'activity',
    appId: 'com.secret.app',
    appName: 'SecretApp',
    durationMs: 600_000,
    ocrText: 'Activity on excluded device',
  });
  // Allowed captures
  const allowedNote = await insertCapture(store, at2, 'mac-allowed', {
    source: 'note',
    windowTitle: 'Public Note',
    ocrText: 'Allowed daily note',
  });
  const allowedActivity = await insertCapture(store, at2, 'mac-allowed', {
    source: 'activity',
    appId: 'com.allowed.editor',
    appName: 'Editor',
    durationMs: 300_000,
    ocrText: 'Coding session',
  });

  // Persist background-model-authorization exclusion directly into runtime_state table
  await store.db.run("INSERT INTO runtime_state(key, value) VALUES('background-model-authorization', $1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify({
    revision: 1,
    state: 'on',
    excludedSourceIds: ['lark-private', 'device:dev-secret'],
  })]);

  // Verify default fallback reader (without explicit callback) enforces persisted exclusions
  const reader = new FactStreamReader(store);
  const queried = await reader.query({ after: '2026-12-10T00:00:00.000Z', before: '2026-12-11T00:00:00.000Z' });
  const queriedIds = queried.map(f => f.id);
  assert.ok(!queriedIds.includes(excludedSourceCapture), 'explicit sourceId excluded from query()');
  assert.ok(!queriedIds.includes(excludedDeviceCapture), 'device:<id> source excluded from query()');
  assert.ok(queriedIds.includes(allowedNote), 'allowed note remains visible');
  assert.ok(queriedIds.includes(allowedActivity), 'allowed activity remains visible');

  const dayResult = await reader.queryDay({ date: day, timeZone: 'UTC' });
  const dayIds = [...dayResult.dated, ...dayResult.undated].map(f => f.id);
  assert.ok(!dayIds.includes(excludedSourceCapture), 'excluded source omitted from queryDay()');
  assert.ok(!dayIds.includes(excludedDeviceCapture), 'excluded device omitted from queryDay()');
  assert.ok(dayIds.includes(allowedNote));

  const durations = await Array.fromAsync(reader.durationFactsByDay({ from: day, to: day, timeZone: 'UTC' }));
  assert.equal(durations.length, 1, 'only allowed device duration fact is returned');
  assert.equal(durations[0]?.appId, 'com.allowed.editor');
  assert.equal(durations[0]?.durationMs, 300_000);

  const summary = await reader.summarizeRange({ after: '2026-12-10T00:00:00.000Z', before: '2026-12-11T00:00:00.000Z' });
  assert.equal(summary.totalFacts, 2);
  assert.equal(summary.totalActiveDurationMs, 300_000);
});

test('T1-0-02 FactStreamReader.windows() buckets records by occurredAt rather than capturedAt', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-t1-0-windows-'));
  const store = await openTestStore(dir);
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });

  // Calendar event synced on Dec 16, actually occurred on Dec 10 06:00–07:00 UTC
  const historicalId = await insertCapture(store, '2026-12-16T02:00:00.000Z', 'mac-1', {
    source: 'calendar',
    windowTitle: 'Architecture Review',
    ocrText: 'Reviewed milestones',
    provenance: {
      sourceId: 'cal-sync',
      externalId: 'evt-1',
      revision: '1',
      layer: 'snapshot',
      calendar: { start: '2026-12-10T06:00:00.000Z', end: '2026-12-10T07:00:00.000Z', allDay: false },
    },
  });

  const reader = new FactStreamReader(store);
  const windows = await reader.windows({
    after: '2026-12-10T00:00:00.000Z',
    before: '2026-12-11T00:00:00.000Z',
    windowMinutes: 60,
  });

  assert.equal(windows.length, 1);
  assert.equal(windows[0]?.windowStart, '2026-12-10T06:00:00.000Z', 'windowStart uses occurredAt (Dec 10), not capturedAt (Dec 16)');
  assert.equal(windows[0]?.windowEnd, '2026-12-10T07:00:00.000Z');
  assert.equal(windows[0]?.facts[0]?.id, historicalId);
});

test('T1-0-03 ClimateMapStore filters excludedSourceIds across captures, conversation_turns, and memories', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-t1-0-climate-'));
  const store = await openTestStore(dir);
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });

  const at = '2026-12-10T06:00:00.000Z';
  const excludedCapId = await insertCapture(store, at, 'mac-1', {
    source: 'note',
    windowTitle: 'Excluded Private Note',
    ocrText: 'Must not appear in climate map',
    provenance: { sourceId: 'excluded-src', externalId: 'n1', revision: '1', layer: 'snapshot' },
  });
  const allowedCapId = await insertCapture(store, at, 'mac-1', {
    source: 'note',
    windowTitle: 'Allowed Note',
    ocrText: 'Visible reflection',
    provenance: { sourceId: 'allowed-src', externalId: 'n2', revision: '1', layer: 'snapshot' },
  });

  // Conversation turn (belongs to moteConversationSourceId)
  const turnId = randomUUID();
  await store.db.run('INSERT INTO conversations(id) VALUES($1)', [turnId]);
  await store.db.run('INSERT INTO conversation_turns(conversation_id,idx,id,json) VALUES($1,1,$1,$2)', [
    turnId,
    JSON.stringify({ id: turnId, createdAt: at, question: 'Private owner chat question' }),
  ]);

  // Memory 1: excluded via inline evidence[].sourceId
  const memExcludedInline = randomUUID();
  await store.db.run('INSERT INTO memories(id, created_at, json, event_start, event_end, event_time_basis,status) VALUES($1,$2,$3,$4,$4,$5,$3::jsonb->>\'status\')', [
    memExcludedInline,
    at,
    JSON.stringify({
      id: memExcludedInline,
      title: 'Excluded Inline Memory',
      statement: 'Backed by excluded-src',
      status: 'published',
      evidence: [{ id: excludedCapId, sourceId: 'excluded-src', capturedAt: at }],
    }),
    at,
    'occurred',
  ]);

  // Memory 2: excluded via evidence_links -> excluded capture
  const memExcludedDep = randomUUID();
  await store.db.run('INSERT INTO memories(id, created_at, json, event_start, event_end, event_time_basis,status) VALUES($1,$2,$3,$4,$4,$5,$3::jsonb->>\'status\')', [
    memExcludedDep,
    at,
    JSON.stringify({
      id: memExcludedDep,
      title: 'Excluded Dep Memory',
      statement: 'Backed by excluded capture dependency',
      status: 'published',
      evidence: [],
    }),
    at,
    'occurred',
  ]);
  await store.db.run("INSERT INTO evidence_links(owner_type, owner_id, target_type, target_id, role, metadata_json, created_at) VALUES('memory', $1, 'item', $2, 'evidence', '{}', $3)", [memExcludedDep, excludedCapId, at]);

  // Memory 3: allowed memory
  const memAllowed = randomUUID();
  await store.db.run('INSERT INTO memories(id, created_at, json, event_start, event_end, event_time_basis,status) VALUES($1,$2,$3,$4,$4,$5,$3::jsonb->>\'status\')', [
    memAllowed,
    at,
    JSON.stringify({
      id: memAllowed,
      title: 'Allowed Memory',
      statement: 'Backed by allowed-src',
      status: 'published',
      evidence: [{ id: allowedCapId, sourceId: 'allowed-src', capturedAt: at }],
    }),
    at,
    'occurred',
  ]);

  let excludedIds: string[] = ['excluded-src', moteConversationSourceId];
  const climateStore = new ClimateMapStore(
    new PluginStorageEngine(store.db).scope('mote.climate-map'),
    createMoteContextPort({
      db: store.db,
      facts: new FactStreamReader(store, { getExcludedSourceIds: () => excludedIds }),
      defaultTimeZone: () => 'UTC',
      getExcludedSourceIds: () => excludedIds,
    }),
  );
  const allOn = { notes: true, chat: true, calendar: true, recordings: true, captures: true, memories: true };

  const counts = await climateStore.countEvidenceByDate('2026-12-10', '2026-12-10', 'UTC', allOn);
  assert.equal(counts.get('2026-12-10'), 2, 'only allowed capture + allowed memory are counted');

  const snapshot = await climateStore.gatherDayContext('2026-12-10', 'UTC', allOn);
  const refs = snapshot.evidence.map(e => e.ref);
  assert.equal(refs.length, 2);
  assert.ok(refs.includes(`capture:${allowedCapId}`));
  assert.ok(refs.includes(`memory:${memAllowed}`));
  assert.ok(!refs.includes(`capture:${excludedCapId}`), 'excluded capture never enters climate context');
  assert.ok(!refs.includes(`turn:${turnId}`), 'excluded conversation turn never enters climate context');
  assert.ok(!refs.includes(`memory:${memExcludedInline}`), 'memory with excluded inline evidence is omitted');
  assert.ok(!refs.includes(`memory:${memExcludedDep}`), 'memory linked to excluded capture is omitted');
  assert.ok(!snapshot.promptLines.some(l => l.includes('Must not appear') || l.includes('Private owner chat')));

  // Clearing exclusions makes all 6 items visible again (2 captures + 1 turn + 3 memories)
  excludedIds = [];
  const unfiltered = await climateStore.gatherDayContext('2026-12-10', 'UTC', allOn);
  assert.equal(unfiltered.evidence.length, 6);
  // Revoking a mirrored capture must not surface it again as a standalone turn.
  await store.db.run('INSERT INTO conversation_turns(conversation_id,idx,id,json) VALUES($1,2,$2,$3)', [
    turnId, excludedCapId, {id:excludedCapId,createdAt:at,question:'Hidden mirrored turn'},
  ]);
  excludedIds = ['excluded-src'];
  const visible = await climateStore.gatherDayContext('2026-12-10', 'UTC', allOn);
  assert.ok(visible.evidence.some(item=>item.ref==='turn:'+turnId));
  assert.ok(!visible.promptLines.some(line=>line.includes('Hidden mirrored turn')));
  assert.equal((await climateStore.countEvidenceByDate('2026-12-10','2026-12-10','UTC',allOn)).get('2026-12-10'),3);
});

test('T1-0-04 InsightAutoAnalyzer admit gate and host pluginQueryAutomatic block OFF switch and excluded sources with 0 model calls', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-t1-0-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Part A: standalone InsightAutoAnalyzer blocks BEFORE invoking target.runAutoDay when OFF
  const isolatedDir = mkdtempSync(join(tmpdir(), 'mote-t1-0-isolated-'));
  t.after(() => rmSync(isolatedDir, { recursive: true, force: true }));
  const isolatedStore = await openTestStore(isolatedDir);
  t.after(async () => await isolatedStore.close());
  const executor = new ExecutionEngine(isolatedStore);
  t.after(async () => { await executor.close(); });

  let backgroundOn = false;
  let runAutoDayCalls = 0;
  const analyzer = new InsightAutoAnalyzer({
    schedule:new InsightSchedule(isolatedStore,executor),
    isModelConfigured: () => true,
    isBackgroundAuthorized: () => backgroundOn,
    enabled: false,
  });
  t.after(async () => { await analyzer.close(); });
  analyzer.register({
    pluginId: 'test.insight.guard',
    isActive: () => true,
    getAutoConfig: () => ({ autoAnalyze: true, autoAnalyzeIntervalHours: 24, backfillDays: 1 }),
    resolveTimeZone: () => 'UTC',
    planDay: () => ({ hasEvidence: true, inputHash: 'hash-1', evidenceIds: ['ev-1'] }),
    runAutoDay: async () => { runAutoDayCalls++; },
  });

  const queued = await analyzer.scanPlugin('test.insight.guard', true);
  assert.equal(queued, 1);
  const stepIds = (await executor.list({ kind: 'plugin.insight.analyze' })).items.map(s => s.id);
  await executor.drain(stepIds);
  assert.equal(runAutoDayCalls, 0, 'runAutoDay is never invoked while background authorization is OFF');
  const waitingStep = (await executor.list({ kind: 'plugin.insight.analyze' })).items[0];
  assert.equal(waitingStep?.state, 'waiting');
  assert.equal(waitingStep?.error, 'background_model_authorization_required');

  backgroundOn = true;
  await isolatedStore.db.run("UPDATE jobs SET available_at = 0 WHERE kind = 'plugin.insight.analyze'");
  await executor.drain(stepIds);
  assert.equal(runAutoDayCalls, 1, 'runAutoDay executes once background authorization is ON');

  // Part B: full buildApp host enforces excludedSourceIds and OFF switch in pluginQueryAutomatic + insight routes
  const token = 'fixture-t1-0-owner-token-' + 'x'.repeat(24);
  const headers = { authorization: `Bearer ${token}` };
  const queries: QueryInput[] = [];
  const fakeAgent = {
    configured: true,
    query: async (input: QueryInput): Promise<QueryResult> => {
      queries.push(input);
      return {
        runId: 'run-' + randomUUID(),
        answer: JSON.stringify({
          weather: 'calm',
          keyword: '平稳',
          energy: 70,
          pressure: 20,
          summary: 'Summary from allowed evidence only.',
          highlight: null,
          activityMix: { create: 100, collab: 0, life: 0, chores: 0 },
          activities: [],
          transactions: [],
        }),
        citations: [],
        usage: { model: 'fixture-model' },
      };
    },
    close: async () => {},
  };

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
          deployment: { model: 'fixture-model', apiKey: 'fixture-key', baseUrl: 'https://generated-fixture.invalid/v1', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
          embedding: { model: '', baseUrl: '', apiKey: '' },
        },
        diagnostics: { level: 'silent' },
      },
    },
    { backgroundWorker: false, agent: fakeAgent as unknown as import('../src/host.js').QueryAgent },
  );
  await node.app.ready();
  t.after(async () => { try { await node.app.close(); } catch {} });

  // Disable unrelated insight plugins to focus cleanly on Climate Map + Spending Ledger
  for (const id of [TIME_ALLOCATION_BUILD_ID, BROWSING_FOOTPRINT_BUILD_ID, LIFE_PULSE_BUILD_ID]) {
    const b = (await node.app.inject({ url: `/api/plugin-builds/${encodeURIComponent(id)}`, headers })).json() as { revision: number };
    await node.app.inject({
      method: 'PATCH',
      url: `/api/plugin-builds/${encodeURIComponent(id)}`,
      headers,
      payload: { expectedRevision: b.revision, operationId: randomUUID(), selection: null },
    });
  }

  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const dayIso = `${day}T06:00:00.000Z`;
  const excludedCaptureId = await insertCapture(node.store, dayIso, 'mac-1', {
    source: 'note',
    windowTitle: 'Confidential Excluded Source',
    ocrText: 'CONFIDENTIAL_EXCLUDED_TOKEN_999 Paid ¥888 at SecretStore',
    provenance: { sourceId: 'secret-vault-src', externalId: 's1', revision: '1', layer: 'snapshot' },
  });
  const allowedCaptureId = await insertCapture(node.store, dayIso, 'mac-1', {
    source: 'note',
    windowTitle: 'Ordinary Allowed Note',
    ocrText: 'ALLOWED_PUBLIC_TOKEN_111 Bought coffee ¥28',
    provenance: { sourceId: 'daily-notes-src', externalId: 'a1', revision: '1', layer: 'snapshot' },
  });

  // Exclude 'secret-vault-src' via ModelAuthorization command
  const auth0 = await node.modelAuthorization.view();
  await node.modelAuthorization.command({
    revision: auth0.revision,
    operationId: randomUUID(),
    action: 'exclude',
    excludedSourceIds: ['secret-vault-src'],
  });

  // Direct pluginQueryAutomatic with excluded evidenceId must fail closed with 0 model calls
  const pluginModel = node.backendContext.get('motePluginModel');
  assert.ok(pluginModel, 'motePluginModel Cordis service is mounted');
  await assert.rejects(
    pluginModel.queryAutomatic({
      question: 'Should be blocked',
      evidenceIds: [excludedCaptureId],
    }),
    (err: unknown) => err instanceof ProviderFailure && err.details.code === 'background_model_authorization_required',
  );
  assert.equal(queries.length, 0);

  // Turning global switch OFF blocks pluginQueryAutomatic even for allowed evidenceId
  const auth1 = await node.modelAuthorization.view();
  await node.modelAuthorization.command({ revision: auth1.revision, operationId: randomUUID(), action: 'off' });
  await assert.rejects(
    pluginModel.queryAutomatic({
      question: 'Should be blocked while OFF',
      evidenceIds: [allowedCaptureId],
    }),
    (err: unknown) => err instanceof ProviderFailure && err.details.code === 'background_model_authorization_required',
  );
  assert.equal(queries.length, 0);

  // Turn switch back ON (exclusion still active) -> manual & automatic Climate Map + Spending Ledger never see excluded source!
  const auth2 = await node.modelAuthorization.view();
  await node.modelAuthorization.command({ revision: auth2.revision, operationId: randomUUID(), action: 'on' });

  const analyzeRes = await node.app.inject({
    method: 'POST',
    url: '/api/climate-map/analyze',
    headers,
    payload: { date: day, timeZone: 'UTC' },
  });
  assert.equal(analyzeRes.statusCode, 200, `climate map analyze failed: ${analyzeRes.body}`);
  assert.equal(queries.length, 1);
  assert.ok(queries[0]!.question.includes('ALLOWED_PUBLIC_TOKEN_111'), 'allowed source reaches prompt');
  assert.ok(!queries[0]!.question.includes('CONFIDENTIAL_EXCLUDED_TOKEN_999'), 'excluded source never reaches Climate Map prompt');

  const spendingRes = await node.app.inject({
    method: 'POST',
    url: '/api/plugins/spending-ledger/analyze',
    headers,
    payload: { date: day, timeZone: 'UTC' },
  });
  assert.equal(spendingRes.statusCode, 200, `spending ledger analyze failed: ${spendingRes.body}`);
  assert.equal(queries.length, 2);
  assert.ok(queries[1]!.question.includes('ALLOWED_PUBLIC_TOKEN_111'), 'allowed source reaches Spending Ledger prompt');
  assert.ok(!queries[1]!.question.includes('CONFIDENTIAL_EXCLUDED_TOKEN_999'), 'excluded source never reaches Spending Ledger prompt');

  // Also ensure SPENDING_LEDGER_BUILD_ID stays clean and unused imports aren't an issue
  assert.ok(SPENDING_LEDGER_BUILD_ID && CLIMATE_MAP_BUILD_ID && CLIMATE_MAP_PLUGIN_ID);
});
