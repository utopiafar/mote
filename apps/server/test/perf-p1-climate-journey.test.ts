import {InsightSchedule} from '../src/insight-runs.js';
import {observeRowWrites} from './fixtures/pg-writer.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import Fastify from 'fastify';
import { Context } from '@deepseek-ai/cordis';
import {
  CLIMATE_MAP_PLUGIN_ID,
  type ClimateDayRecord,
  type ClimateMonthEnsureResponse,
  type ClimateMonthResponse,
} from '@mote/shared/climate-map';
import { EvidenceStore } from '../src/evidence-store.js';
import { ExecutionEngine } from '../src/execution-engine.js';
import { FeatureRoutes } from '../src/features/index.js';
import { insertMemoryRow } from '../src/memory-storage-schema.js';
import { createClimateMapPlugin } from '../src/plugins/climate-map/index.js';
import { InsightAutoAnalyzer } from '../src/plugins/insight-auto-analyzer.js';

const TIME_ZONE = 'UTC';
const DAY_A = '2026-11-10';
const DAY_B = '2026-11-11';
const PENDING_DAY = '2026-11-12';
const FAILED_DAYS = ['2026-11-13', '2026-11-15', '2026-11-16'];
const STEADY_DAY = '2026-11-14';
const QUIET_DAY = '2026-11-30';

async function seedRealisticCleanV2Data(store: EvidenceStore): Promise<void> {
  const dates = Array.from({ length: 60 }, (_, index) => new Date(Date.UTC(2026, 9, 1 + index)).toISOString().slice(0, 10));
  const sources = ['note', 'screen', 'calendar', 'file', 'message', 'note', 'screen', 'file'] as const;
  for (const [dayIndex, date] of dates.entries()) {
    for (let index = 0; index < 32; index++) {
      const id = randomUUID();
      const capturedAt = new Date(Date.parse(`${date}T00:00:00.000Z`) + index * 25 * 60_000).toISOString();
      const source = sources[index % sources.length]!;
      await store.ingest({
        id,
        deviceId: 'perf-fixture-device',
        deviceName: 'Generated performance device',
        platform: 'macos',
        source,
        appName: `Generated app ${index % 5}`,
        windowTitle: `Generated ${source} ${dayIndex}-${index}`,
        ocrText: `Generated evidence body for ${date} item ${index}`,
        capturedAt,
        durationMs: source === 'note' ? 0 : 60_000,
        privacy: { collection: 'content', excluded: false },
      });
      if (index % sources.length === 7) await store.db.run("UPDATE items SET mime = 'audio/ogg' WHERE id = $1", [id]);
      if (index < 4) {
        await store.db.run("UPDATE items SET content_text = '', payload_json = jsonb_set(payload_json,'{ocrText}',to_jsonb(''::text)) WHERE id = $1", [id]);
        await store.db.run(`
          INSERT INTO item_outputs(id, item_id, kind, revision, content_text, metadata_json, current, created_at, updated_at)
          VALUES($1, $2, 'summary', '1', $3, '{}',true, $4, $5)
        `, [`generated-output-${id}`, id, `Derived summary for ${date} item ${index}`, capturedAt, capturedAt]);
      }
    }
    for (let index = 0; index < 4; index++) {
      const id = randomUUID();
      const at = new Date(Date.parse(`${date}T14:00:00.000Z`) + index * 15 * 60_000).toISOString();
      await insertMemoryRow(store.db, id, at, {
        id,
        title: `Generated memory ${dayIndex}-${index}`,
        statement: `Generated durable fact for ${date} memory ${index}`,
        status: 'published',
      } as any);
    }
  }
  const spanningId = randomUUID();
  await store.ingest({
    id: spanningId,
    deviceId: 'perf-fixture-device',
    deviceName: 'Generated performance device',
    platform: 'macos',
    source: 'note',
    windowTitle: 'Generated cross-midnight note',
    ocrText: 'This record starts before midnight and ends on the requested day',
    capturedAt: '2026-11-09T23:30:00.000Z',
    durationMs: 0,
    privacy: { collection: 'content', excluded: false },
  });
  await store.db.run('UPDATE items SET context_end = $1 WHERE id = $2', ['2026-11-10T00:30:00.000Z', spanningId]);

  const records = await store.db.get(`
    SELECT
      (SELECT COUNT(*) FROM items) AS captures,
      (SELECT COUNT(*) FROM memories) AS memories,
      (SELECT COUNT(*) FROM item_outputs) AS outputs
  `) as { captures: number; memories: number; outputs: number };
  assert.equal(records.captures, 1_921);
  assert.equal(records.memories, 240);
  assert.equal(records.outputs, 240);
  assert.ok(records.captures + records.memories + records.outputs >= 2_000);
}

test('mock big-data climate map user journey is read-only, cached, immediately fresh and index-backed', { timeout: 120_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-perf-p1-climate-'));
  const store = await openTestStore(directory);
  await seedRealisticCleanV2Data(store);
  const executor = new ExecutionEngine(store);
  let configured = false;
  let modelCalls = 0;
  const analyzer = new InsightAutoAnalyzer({
    schedule:new InsightSchedule(store,executor),
    isModelConfigured: () => configured,
    isBackgroundAuthorized: () => true,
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
    analyzeDayModel: async ({ date }) => {
      modelCalls++;
      return {
        weather: 'steady',
        keyword: '平稳',
        energy: 62,
        pressure: 35,
        summary: `Generated local mock analysis for ${date}`,
        highlight: null,
        activityMix: { create: 60, collab: 20, life: 20, chores: 0 },
        activities: [],
      };
    },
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

  await plugin.store.saveInferredDay(DAY_A, {
    weather: 'bright', keyword: '推进', energy: 82, pressure: 30,
    summary: 'Generated analyzed day', highlight: null,
    activityMix: { create: 70, collab: 20, life: 10, chores: 0 }, activities: [],
  }, TIME_ZONE);
  await plugin.store.saveInferredDay(STEADY_DAY, {
    weather: 'steady', keyword: '日常', energy: 60, pressure: 40,
    summary: 'Generated steady day', highlight: null,
    activityMix: { create: 50, collab: 20, life: 30, chores: 0 }, activities: [],
  }, TIME_ZONE);
  const jobInput = (date: string) => ({ pluginId: CLIMATE_MAP_PLUGIN_ID, date, timeZone: TIME_ZONE, inputHash: `generated-${date}` });
  await executor.enqueue('generated-pending', 'plugin.insight.analyze', jobInput(PENDING_DAY), { id: 'generated-pending-day' });
  for (const date of FAILED_DAYS) {
    const id = `generated-failed-${date}`;
    await executor.enqueue('generated-failed', 'plugin.insight.analyze', jobInput(date), { id });
    await executor.fail(id, 'generated_failure');
    await store.db.run('INSERT INTO plugin_insight_auto_retries(step_id, retry_count, next_retry_at) VALUES($1, 3, 0)', [id]);
  }
  const spanningDay = await plugin.store.getDay('2026-11-09', TIME_ZONE);
  assert.equal(spanningDay.evidenceCount, 37, 'cross-midnight evidence remains on its start day');

  const countSpy = t.mock.method(plugin.store, 'countEvidenceByDate');
  const gatherSpy = t.mock.method(plugin.store, 'gatherDayContext');
  // Replace total_changes with a database-wide count, including rolled-back
  // writes and writes through other pool sessions during a request.
  await observeRowWrites(store);
  const totalChanges = async ()=>(await store.db.get('SELECT CASE WHEN is_called THEN last_value ELSE 0 END n FROM generated_reads'))!.n;
  await store.db.exec('ANALYZE items');
  const prepareSpy = t.mock.method(store.db,'all');
  async function plan(match:string) {
    const call=prepareSpy.mock.calls.find(({arguments:[sql]})=>sql.includes(match));
    assert.ok(call,'missing query '+match);
    const [sql,params]=call.arguments;
    return (await store.db.all('EXPLAIN (ANALYZE, BUFFERS) '+sql,params)).map(row=>row['QUERY PLAN']).join('\n');
  }

  const monthStarted = performance.now();
  const writesBeforeMonth = await totalChanges();
  const monthResponse = await app.inject('/api/climate-map/month?year=2026&month=11&tz=UTC');
  const coldMonthMs = performance.now() - monthStarted;
  assert.equal(monthResponse.statusCode, 200, monthResponse.body);
  assert.equal(await totalChanges(), writesBeforeMonth, 'month GET performs zero PostgreSQL writes');
  const month = monthResponse.json() as ClimateMonthResponse;
  const november = new Map(month.days.map(day => [day.date, day]));
  assert.equal(november.get(DAY_A)?.analysisState, 'analyzed');
  assert.equal(november.get(PENDING_DAY)?.analysisState, 'pending');
  assert.equal(november.get(DAY_B)?.analysisState, 'unscanned');
  assert.equal(november.get(QUIET_DAY)?.analysisState, 'quiet');
  for (const date of FAILED_DAYS) assert.equal(november.get(date)?.analysisState, 'failed');
  assert.equal(november.get(STEADY_DAY)?.weather, 'steady');
  countSpy.mock.resetCalls();

  const readDay = async (date: string) => {
    const started = performance.now();
    const writesBefore = await totalChanges();
    const response = await app.inject(`/api/climate-map/day/${date}?tz=UTC`);
    const elapsed = performance.now() - started;
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(await totalChanges(), writesBefore, `day ${date} GET performs zero PostgreSQL writes`);
    return { day: response.json() as ClimateDayRecord, elapsed };
  };
  const coldA = await readDay(DAY_A);
  const coldB = await readDay(DAY_B);
  const warmA = await readDay(DAY_A);
  assert.ok(coldA.elapsed < 200, `cold day A took ${coldA.elapsed.toFixed(2)}ms`);
  assert.ok(coldB.elapsed < 200, `cold day B took ${coldB.elapsed.toFixed(2)}ms`);
  assert.ok(warmA.elapsed < 15, `cached day A took ${warmA.elapsed.toFixed(2)}ms`);
  assert.equal(coldA.day.evidenceCount, 36, 'cross-midnight evidence is not duplicated on its end day');
  assert.equal(coldB.day.evidenceCount, 36);
  assert.deepEqual(warmA.day, coldA.day);
  assert.equal(countSpy.mock.calls.length, 0, 'day reads never launch a second countEvidenceByDate scan');
  assert.equal(gatherSpy.mock.calls.length, 2, 'A/B are cold and repeated A is served from cache');
  await store.ingest({
    id: randomUUID(), deviceId: 'perf-fixture-device', deviceName: 'Generated performance device', platform: 'macos',
    source: 'note', windowTitle: 'Generated newly ingested note', ocrText: 'New evidence must invalidate a warm day immediately',
    capturedAt: `${DAY_A}T18:00:00.000Z`, durationMs: 0, privacy: { collection: 'content', excluded: false },
  });
  const externallyRefreshedA = await readDay(DAY_A);
  assert.equal(externallyRefreshedA.day.evidenceCount, 37, 'the revision token invalidates a warm day after ingest');

  const capturePlan = await plan('i.capture_source source');
  assert.match(capturePlan,/Index .*items_context/);
  assert.doesNotMatch(capturePlan,/Seq Scan on items i\b/);

  const octoberBefore = (await app.inject('/api/climate-map/month?year=2026&month=10&tz=UTC')).json() as ClimateMonthResponse;
  assert.ok(octoberBefore.days.every(day => day.analysisState === 'unscanned'));
  configured = true;
  const ensureResponse = await app.inject({
    method: 'POST',
    url: '/api/climate-map/month/ensure',
    payload: { year: 2026, month: 10 },
  });
  assert.equal(ensureResponse.statusCode, 200, ensureResponse.body);
  const ensured = ensureResponse.json() as ClimateMonthEnsureResponse;
  assert.equal(ensured.queuedDates.length, 31);
  assert.equal(ensured.modelAuthorized, true);
  const octoberAfter = (await app.inject('/api/climate-map/month?year=2026&month=10&tz=UTC')).json() as ClimateMonthResponse;
  assert.ok(octoberAfter.days.every(day => day.analysisState === 'pending'));
  assert.equal(modelCalls, 0, 'ensure only queues work and never calls an external model');

  const getDaySpy = t.mock.method(plugin.store, 'getDay');
  const putResponse = await app.inject({
    method: 'PUT',
    url: `/api/climate-map/day/${DAY_B}`,
    payload: { weather: 'calm', energy: 55, ownerNote: 'Generated owner reflection', timeZone: TIME_ZONE },
  });
  assert.equal(putResponse.statusCode, 200, putResponse.body);
  assert.equal(putResponse.json().weather, 'calm');
  const confirmResponse = await app.inject({ method: 'POST', url: `/api/climate-map/day/${DAY_B}/confirm?tz=UTC` });
  assert.equal(confirmResponse.statusCode, 200, confirmResponse.body);
  assert.equal(confirmResponse.json().source, 'owner');
  assert.equal(getDaySpy.mock.calls.length, 0, 'PUT and confirm construct their responses without a post-write getDay');

  const freshB = await readDay(DAY_B);
  assert.equal(freshB.day.weather, 'calm');
  assert.equal(freshB.day.energy, 55);
  assert.equal(freshB.day.ownerNote, 'Generated owner reflection');
  assert.equal(freshB.day.source, 'owner');
  const writesBeforeFreshMonth = await totalChanges();
  const freshMonthResponse = await app.inject('/api/climate-map/month?year=2026&month=11&tz=UTC');
  assert.equal(await totalChanges(), writesBeforeFreshMonth, 'fresh month GET performs zero PostgreSQL writes');
  const freshMonth = freshMonthResponse.json() as ClimateMonthResponse;
  const freshMonthB = freshMonth.days.find(day => day.date === DAY_B);
  assert.equal(freshMonthB?.weather, 'calm');
  assert.equal(freshMonthB?.source, 'owner');
  assert.equal(freshMonthB?.analysisState, 'analyzed');

  // Older dates for the same plugin distinguish date-key lookup from a
  // scan of every job of this kind.
  await store.db.run(`INSERT INTO jobs(id,operation_id,kind,state,input)
    SELECT 'past-'||i,'archive','plugin.insight.analyze','succeeded',
      jsonb_build_object('pluginId',$1::text,'date',date '2025-01-01'-i) FROM generate_series(1,5000) i`,[CLIMATE_MAP_PLUGIN_ID]);
  await store.db.exec('ANALYZE jobs');
  prepareSpy.mock.resetCalls();
  const states = await analyzer.getDateStates(CLIMATE_MAP_PLUGIN_ID, [PENDING_DAY, ...FAILED_DAYS]);
  assert.equal(states.get(PENDING_DAY), 'pending');
  for (const date of FAILED_DAYS) assert.equal(states.get(date), 'failed');
  assert.equal(prepareSpy.mock.calls.filter(({arguments:[sql]})=>sql.includes('plugin_insight_auto_retries')).length,1,
    'one joined lookup supplies all exhausted retry states');
  const jobsPlan=await plan('FROM jobs j LEFT JOIN plugin_insight_auto_retries');
  assert.match(jobsPlan,/Index .*jobs_insight_auto_lookup/);
  assert.doesNotMatch(jobsPlan,/Seq Scan on jobs/);

  t.diagnostic(`climate journey timings ${JSON.stringify({
    records: 2_401,
    coldMonthMs: Number(coldMonthMs.toFixed(2)),
    coldDayAms: Number(coldA.elapsed.toFixed(2)),
    coldDayBms: Number(coldB.elapsed.toFixed(2)),
    warmDayAms: Number(warmA.elapsed.toFixed(2)),
  })}`);
});


test('auto analysis reuses the execution plan snapshot instead of gathering the day four times', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-perf-p1-auto-snapshot-'));
  const store = await openTestStore(directory);
  const executor = new ExecutionEngine(store);
  const analyzer = new InsightAutoAnalyzer({
    schedule:new InsightSchedule(store,executor),
    isModelConfigured: () => true,
    isBackgroundAuthorized: () => true,
    enabled: false,
  });
  let modelCalls = 0;
  const plugin = createClimateMapPlugin({
    store,
    owner: () => {},
    isModelConfigured: () => true,
    autoAnalyzer: analyzer,
    analyzeDayModel: async ({ context }) => {
      modelCalls++;
      assert.equal(context.date, '2026-12-01');
      return {
        weather: 'steady', keyword: '复用', energy: 60, pressure: 35,
        summary: 'Generated snapshot reuse', highlight: null,
        activityMix: { create: 60, collab: 20, life: 20, chores: 0 }, activities: [],
      };
    },
  });
  t.after(async () => {
    await plugin.close();
    await analyzer.close();
    await executor.close();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await plugin.build.enable();
  await store.ingest({
    id: randomUUID(), deviceId: 'perf-fixture-device', deviceName: 'Generated performance device', platform: 'macos',
    source: 'note', windowTitle: 'Generated snapshot note', ocrText: 'Evidence for snapshot reuse',
    capturedAt: '2026-12-01T08:00:00.000Z', durationMs: 0, privacy: { collection: 'content', excluded: false },
  });
  const gatherSpy = t.mock.method(plugin.store, 'gatherDayContext');
  const ensured = await analyzer.ensureDates(CLIMATE_MAP_PLUGIN_ID, ['2026-12-01']);
  assert.deepEqual(ensured.queuedDates, ['2026-12-01']);
  const job = (await executor.list({ kind: 'plugin.insight.analyze' })).items[0];
  assert.ok(job);
  await executor.drain([job.id]);
  assert.equal(modelCalls, 1);
  assert.equal(gatherSpy.mock.calls.length, 2, 'scan plan + execution plan; runAutoDay and save reuse the snapshot');
  assert.equal((await plugin.store.getStoredDay('2026-12-01'))?.weather, 'steady');
});
