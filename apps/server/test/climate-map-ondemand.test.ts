import {observeRowWrites} from './fixtures/pg-writer.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Context } from '@deepseek-ai/cordis';
import { CLIMATE_MAP_PLUGIN_ID, type ClimateMonthEnsureResponse, type ClimateMonthResponse } from '@mote/shared/climate-map';
import type { QueryResult } from '@mote/shared';
import { EvidenceStore } from '../src/evidence-store.js';
import { ExecutionEngine, ExecutionFailure } from '../src/execution-engine.js';
import { FeatureRoutes } from '../src/features/index.js';
import { InsightAutoAnalyzer } from '../src/plugins/insight-auto-analyzer.js';
import { createQueryAgentClimateRunner } from '../src/plugins/climate-map/analyzer.js';
import { createClimateMapPlugin } from '../src/plugins/climate-map/index.js';

async function until<T>(read: () => T | undefined|Promise<T | undefined>, label: string): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function insertCapture(store: EvidenceStore, date: string, text: string): Promise<string> {
  const id = randomUUID();
  const at = `${date}T06:00:00.000Z`;
  await store.ingest({
    id,
    deviceId: 'fixture-device',
    deviceName: 'Generated device',
    platform: 'macos',
    source: 'note',
    capturedAt: at,
    durationMs: 0,
    windowTitle: 'Generated daily note',
    ocrText: text,
    privacy: { collection: 'content', excluded: false },
  });
  return id;
}

test('dirty dates bypass the 24h scan gate with debounce and only scan the dirty day', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-climate-dirty-'));
  const store = await openTestStore(directory);
  const executor = new ExecutionEngine(store);
  let now = Date.parse('2026-12-19T06:00:00.000Z');
  let hasEvidence = false;
  const plannedDates: string[] = [];
  const analyzer = new InsightAutoAnalyzer({
    db: store.db,
    executor,
    now: () => now,
    isModelConfigured: () => true,
    isBackgroundAuthorized: () => true,
    dirtyDebounceMs: 0,
    startupDelayMs: 60_000,
    tickIntervalMs: 60_000,
  });
  t.after(async () => {
    await analyzer.close();
    await executor.close();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  analyzer.register({
    pluginId: 'test.dirty',
    isActive: () => true,
    getAutoConfig: () => ({ autoAnalyze: true, autoAnalyzeIntervalHours: 24, backfillDays: 30 }),
    resolveTimeZone: () => 'UTC',
    planDay: date => {
      plannedDates.push(date);
      return { hasEvidence, inputHash: `hash-${date}`, evidenceIds: [] };
    },
    runAutoDay: async () => {},
  });

  assert.equal(await analyzer.scanPlugin('test.dirty', false), 0);
  assert.ok(plannedDates.includes('2026-12-18'));
  plannedDates.length = 0;
  assert.equal(await analyzer.scanPlugin('test.dirty', false), 0, 'ordinary scan remains gated');
  assert.deepEqual(plannedDates, []);

  hasEvidence = true;
  analyzer.markDirtyDates(['2026-12-18', '2025-01-01']);
  await until(async () => (await executor.list({ kind: 'plugin.insight.analyze' })).items[0], 'dirty-day enqueue');
  assert.deepEqual([...new Set(plannedDates)], ['2026-12-18']);
  assert.equal((await executor.list({ kind: 'plugin.insight.analyze' })).items[0]?.input.date, '2026-12-18');

  now += 60_000;
  assert.equal(await analyzer.scanPlugin('test.dirty', false), 0, 'dirty scan does not advance the full-scan clock');
});

test('failed insight steps retry with exponential backoff at most three times and then project failed', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-climate-retry-'));
  const store = await openTestStore(directory);
  const executor = new ExecutionEngine(store);
  let now = Date.parse('2026-12-19T06:00:00.000Z');
  let runs = 0;
  const analyzer = new InsightAutoAnalyzer({
    db: store.db,
    executor,
    now: () => now,
    isModelConfigured: () => true,
    isBackgroundAuthorized: () => true,
    enabled: false,
    retryBackoffMs: 60_000,
  });
  t.after(async () => {
    await analyzer.close();
    await executor.close();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  // This case advances the analyzer clock by hand. Keep its 1 ms wakeup
  // from racing the explicit scan at the deadline while PostgreSQL yields.
  // The next case exercises independent retries with real timers.
  t.mock.timers.enable({apis:['setTimeout']});
  const pluginId = 'test.retry';
  const date = '2026-12-18';
  analyzer.register({
    pluginId,
    isActive: () => true,
    getAutoConfig: () => ({ autoAnalyze: true, autoAnalyzeIntervalHours: 24, backfillDays: 30 }),
    resolveTimeZone: () => 'UTC',
    planDay: () => ({ hasEvidence: true, inputHash: 'same-hash', evidenceIds: [] }),
    runAutoDay: async () => {
      runs++;
      throw new Error('generated transient failure');
    },
  });
  const digest = createHash('sha256').update(`${pluginId}:${date}:same-hash`).digest('hex').slice(0, 24);
  const stepId = `insight-auto:${digest}`;
  await executor.enqueue('generated-retry', 'plugin.insight.analyze', { pluginId, date, timeZone: 'UTC', inputHash: 'same-hash' }, { id: stepId });
  await executor.fail(stepId, 'generated_failure');

  for (let retry = 1; retry <= 3; retry++) {
    const scheduled = await analyzer.ensureDates(pluginId, [date]);
    assert.deepEqual(scheduled.queuedDates, [], `retry ${retry} first waits for backoff`);
    const deadline = now + 60_000 * 2 ** (retry - 1);
    assert.deepEqual(await store.db.get('SELECT retry_count, next_retry_at FROM plugin_insight_auto_retries WHERE step_id=$1',[stepId]),
      {retry_count:retry - 1,next_retry_at:deadline});
    now = deadline - 1;
    assert.deepEqual((await analyzer.ensureDates(pluginId, [date])).queuedDates, [], 'retry cannot run before its deadline');
    now += 1;
    assert.deepEqual((await analyzer.ensureDates(pluginId, [date])).queuedDates, [date], `retry ${retry} requeues the same step`);
    assert.deepEqual(await store.db.get('SELECT retry_count, next_retry_at FROM plugin_insight_auto_retries WHERE step_id=$1',[stepId]),
      {retry_count:retry,next_retry_at:0});
    await executor.drain([stepId]);
    assert.equal(runs, retry);
    await executor.fail(stepId, 'generated_failure');
  }

  const exhausted = await analyzer.ensureDates(pluginId, [date]);
  assert.deepEqual(exhausted.queuedDates, []);
  assert.equal(runs, 3, 'no fourth automatic retry');
  assert.equal((await analyzer.getDateStates(pluginId, [date])).get(date), 'failed');
  await executor.retry(stepId, true);
  assert.equal((await executor.get(stepId))?.state, 'waiting', 'manual queue retry remains available');
});

test('terminal execution failures schedule their own bounded retries without another full scan', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-climate-retry-wake-'));
  const store = await openTestStore(directory);
  const executor = new ExecutionEngine(store);
  let runs = 0;
  const analyzer = new InsightAutoAnalyzer({
    db: store.db,
    executor,
    isModelConfigured: () => true,
    isBackgroundAuthorized: () => true,
    enabled: false,
    retryBackoffMs: 10,
  });
  t.after(async () => {
    await analyzer.close();
    await executor.close();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  analyzer.register({
    pluginId: 'test.retry-wake',
    isActive: () => true,
    getAutoConfig: () => ({ autoAnalyze: true, autoAnalyzeIntervalHours: 24, backfillDays: 30 }),
    resolveTimeZone: () => 'UTC',
    planDay: () => ({ hasEvidence: true, inputHash: 'wake-hash', evidenceIds: [] }),
    runAutoDay: async () => {
      runs++;
      throw new ExecutionFailure('permanent', 'generated_terminal_attempt_failure');
    },
  });
  const digest = createHash('sha256').update('test.retry-wake:2026-12-18:wake-hash').digest('hex').slice(0, 24);
  const stepId = `insight-auto:${digest}`;
  await executor.enqueue('generated-retry-wake', 'plugin.insight.analyze', {
    pluginId: 'test.retry-wake', date: '2026-12-18', timeZone: 'UTC', inputHash: 'wake-hash',
  }, { id: stepId, initial: { state: 'waiting', attempts: 2, availableAt: 0 } });
  await executor.drain([stepId]);
  assert.equal((await executor.get(stepId))?.state, 'failed');
  assert.equal(runs, 1);
  await until(() => runs === 4 ? true : undefined, 'three timer-driven retries');
  await until(async () => (await analyzer.getDateStates('test.retry-wake', ['2026-12-18'])).get('2026-12-18') === 'failed' ? true : undefined, 'exhausted state');
  const runsAtExhaustion = runs;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(runs, runsAtExhaustion, 'no retry is scheduled after the third retry fails');
});

test('month GET is read-only with five analysis states and ensure is idempotent and authorization-safe', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-climate-month-'));
  const store = await openTestStore(directory);
  const executor = new ExecutionEngine(store);
  let authorized = true;
  let configured = true;
  const analyzer = new InsightAutoAnalyzer({
    db: store.db,
    executor,
    isModelConfigured: () => configured,
    isBackgroundAuthorized: () => authorized,
    enabled: false,
  });
  const app = Fastify();
  const root = new Context();
  const routes = new FeatureRoutes(root, app);
  const plugin = createClimateMapPlugin({
    store,
    owner: () => {},
    isModelConfigured: () => configured,
    autoAnalyzer: analyzer,
    analyzeDayModel: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('generated test shutdown')), { once: true });
    }),
  });
  t.after(async () => {
    await plugin.close();
    await analyzer.close();
    await routes.close();
    await app.close();
    await root.fiber.dispose();
    await executor.close();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await routes.install(plugin.route);
  await plugin.build.enable();
  await app.ready();
  t.mock.method(executor, 'tick', async () => {});
  const retries = t.mock.method(executor, 'retry');

  for (const date of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08']) {
    await insertCapture(store, date, `Generated evidence for ${date}`);
  }
  await plugin.store.saveInferredDay('2026-11-01', {
    weather: 'steady', keyword: '平稳', energy: 60, pressure: 30,
    summary: '专注推进代码与会议，节奏平稳', highlight: null,
    activityMix: { create: 60, collab: 40, life: 0, chores: 0 }, activities: [],
  }, 'UTC');
  await plugin.store.upsertOwnerDay('2026-11-06', { weather: 'calm', ownerNote: 'Generated owner lock' }, 'UTC');

  const inputFor = (date: string) => ({ pluginId: CLIMATE_MAP_PLUGIN_ID, date, timeZone: 'UTC', inputHash: `fixture-${date}` });
  const terminalStepIds = new Map<string, string>();
  await executor.enqueue('generated-pending', 'plugin.insight.analyze', inputFor('2026-11-02'), { id: 'generated-pending-02' });
  await executor.enqueue('generated-failed', 'plugin.insight.analyze', inputFor('2026-11-05'), { id: 'generated-failed-05' });
  await executor.fail('generated-failed-05', 'generated_failure');
  const terminalDates = ['2026-11-07', '2026-11-08'];
  assert.deepEqual((await analyzer.ensureDates(CLIMATE_MAP_PLUGIN_ID, terminalDates)).queuedDates, terminalDates);
  const autoJobs = (await executor.list({ kind: 'plugin.insight.analyze', limit: 100 })).items;
  for (const [date, state] of [['2026-11-07', 'superseded'], ['2026-11-08', 'cancelled']] as const) {
    const stepId = autoJobs.find(step => step.input.date === date)!.id;
    terminalStepIds.set(date, stepId);
    if (state === 'cancelled') await executor.cancel(stepId);
    else await store.db.run("UPDATE jobs SET state='superseded' WHERE id=$1", [stepId]);
  }
  await analyzer.ensureDates(CLIMATE_MAP_PLUGIN_ID, ['2026-11-04']);
  await store.db.run('INSERT INTO plugin_insight_auto_retries(step_id, retry_count, next_retry_at) VALUES($1,$2,0)', ['generated-failed-05', 3]);

  authorized = false;
  const wrote = await observeRowWrites(store);
  const monthResponse = await app.inject('/api/climate-map/month?year=2026&month=11&tz=UTC');
  assert.equal(monthResponse.statusCode, 200, monthResponse.body);
  const month = monthResponse.json() as ClimateMonthResponse;
  const byDate = new Map(month.days.map(day => [day.date, day]));
  assert.equal(byDate.get('2026-11-01')?.analysisState, 'analyzed');
  assert.equal(byDate.get('2026-11-01')?.weather, 'steady');
  assert.equal(byDate.get('2026-11-02')?.analysisState, 'pending');
  assert.equal(byDate.get('2026-11-03')?.analysisState, 'unscanned');
  assert.equal(byDate.get('2026-11-04')?.analysisState, 'quiet');
  assert.equal(byDate.get('2026-11-05')?.analysisState, 'failed');
  assert.equal(byDate.get('2026-11-06')?.analysisState, 'analyzed');
  assert.equal(await wrote(), false, 'GET performs zero database writes');

  const jobsBeforeUnauthorizedEnsure = await store.db.all('SELECT * FROM jobs ORDER BY id');
  const unauthorized = await app.inject({ method: 'POST', url: '/api/climate-map/month/ensure', payload: { year: 2026, month: 11 } });
  assert.equal(unauthorized.statusCode, 200, unauthorized.body);
  assert.deepEqual(unauthorized.json(), { queuedDates: [], pendingDates: [], alreadyAnalyzed: 0, modelAuthorized: false });
  assert.deepEqual(await store.db.all('SELECT * FROM jobs ORDER BY id'), jobsBeforeUnauthorizedEnsure);

  authorized = true;
  configured = false;
  const unconfigured = await app.inject({ method: 'POST', url: '/api/climate-map/month/ensure', payload: { year: 2026, month: 11 } });
  assert.deepEqual(unconfigured.json(), { queuedDates: [], pendingDates: [], alreadyAnalyzed: 0, modelAuthorized: false });
  assert.deepEqual(await store.db.all('SELECT * FROM jobs ORDER BY id'), jobsBeforeUnauthorizedEnsure);

  configured = true;
  const first = (await app.inject({ method: 'POST', url: '/api/climate-map/month/ensure', payload: { year: 2026, month: 11 } })).json() as ClimateMonthEnsureResponse;
  assert.deepEqual(first.queuedDates, ['2026-11-03', '2026-11-07', '2026-11-08']);
  assert.deepEqual(first.pendingDates, ['2026-11-02']);
  assert.equal(first.alreadyAnalyzed, 2, 'analyzed and owner-locked days are not requeued');
  assert.equal(first.modelAuthorized, true);
  for (const date of ['2026-11-07', '2026-11-08']) {
    const stepId = terminalStepIds.get(date)!;
    assert.ok(retries.mock.calls.some(call => call.arguments[0] === stepId && call.arguments[1] === false), `${date} retries ${stepId}`);
    assert.equal((await executor.get(stepId))?.state, 'waiting');
  }
  const jobCount = (await store.db.get('SELECT COUNT(*) AS count FROM jobs'))?.count;
  const second = (await app.inject({ method: 'POST', url: '/api/climate-map/month/ensure', payload: { year: 2026, month: 11 } })).json() as ClimateMonthEnsureResponse;
  assert.deepEqual(second.queuedDates, []);
  for (const date of ['2026-11-02', '2026-11-03', '2026-11-07', '2026-11-08']) assert.ok(second.pendingDates.includes(date));
  assert.equal((await store.db.get('SELECT COUNT(*) AS count FROM jobs'))?.count, jobCount, 'repeated ensure never duplicates jobs');
});

test('steady passes model schema validation and evidence-backed blank is rejected', async () => {
  const answer = JSON.stringify({
    weather: 'steady', keyword: '平稳', energy: 62, pressure: 35,
    summary: '专注推进代码与会议，节奏平稳', highlight: null,
    activityMix: { create: 70, collab: 30, life: 0, chores: 0 }, activities: [],
  });
  let capturedValidate: ((result: QueryResult) => unknown) | undefined;
  let prompt = '';
  const runner = createQueryAgentClimateRunner(async input => {
    prompt = input.question;
    capturedValidate = input.validateOutput;
    return { answer, evidence: [], confidence: 'high', mode: 'other', followUps: [] } as QueryResult;
  });
  const context = { date: '2026-12-18', evidence: [], totalEvidenceCount: 1, promptLines: ['[09:00] (note) Generated work'] };
  const result = await runner({ date: context.date, timeZone: 'UTC', locale: 'zh-CN', context, signal: new AbortController().signal });
  assert.equal(result.weather, 'steady');
  assert.match(prompt, /HONESTY RULE/);
  assert.match(prompt, /never use blank for a day with evidence/);
  assert.ok(capturedValidate);
  assert.equal(capturedValidate({ answer, evidence: [], confidence: 'high', mode: 'other', followUps: [] } as QueryResult), undefined);
  const invalid = capturedValidate({ answer: JSON.stringify({ ...JSON.parse(answer), weather: 'blank' }), evidence: [], confidence: 'high', mode: 'other', followUps: [] } as QueryResult) as { code?: string };
  assert.equal(invalid.code, 'climate_map_invalid_json');
});
