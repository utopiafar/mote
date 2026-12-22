import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promiseHooks } from 'node:v8';
import { buildApp } from '../src/app.js';
import { isBackgroundWorkerEnabled, resolveDiskSqlitePath } from '../src/background-worker-protocol.js';
import { BackgroundWorkerRunner } from '../src/background-worker-runner.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { ServerDiagnostics } from '../src/diagnostics.js';
import { EvidenceStore } from '../src/evidence-store.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { Indexer } from '../src/indexer.js';
import { insertMemoryRow } from '../src/memory-storage-schema.js';
import { gatherSpendingDayOffThread, planSpendingBatchOffThread } from '../src/plugins/spending-ledger/analyzer.js';
import { getVectorWorkerDiagnostics, scanVectors, shutdownVectorWorkerPool } from '../src/vector-work.js';

const TOKEN = 'generated-perf-p2-worker-isolation-token-1234567890';
const OWNER_HEADERS = { authorization: `Bearer ${TOKEN}` };
const TIME_ZONE = 'UTC';
const ITEM_COUNT = 3_000;
const MEMORY_COUNT = 3_000;
const LINK_COUNT = 10_200;
const DAY_COUNT = 30;
const TARGET_DATE = '2026-11-15';
const LARGE_PAD = 'x'.repeat(4_096);

const itemId = (i: number) => `30000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const memoryId = (i: number) => `40000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const dayKey = (dayOffset: number) => `2026-11-${String((dayOffset % DAY_COUNT) + 1).padStart(2, '0')}`;

function makeConfig(directory: string): ConfigurationPlatformOptions {
  return {
    path: join(directory, 'mote.yaml'),
    privateCredential: { token: TOKEN, tokenPath: 'fixture-only' },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: directory, maxExportBytes: 2_000_000 },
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

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function seedHeavyWalDatabase(db: DatabaseSync): { dates: string[]; expectedBlockedIds: string[] } {
  const dates = Array.from({ length: DAY_COUNT }, (_, i) => dayKey(i));
  const nowIso = '2026-11-30T12:00:00.000Z';

  db.exec('BEGIN IMMEDIATE');
  try {
    const insertItem = db.prepare(`
      INSERT INTO items(
        id, kind, modality, source_id, source_kind, device_id, device_name, platform,
        external_id, revision, fingerprint, title, body_text, content_text,
        observed_at, occurred_at, context_at, context_end, time_basis, event_time_basis,
        payload_json, index_status, embedding, embedding_model, privacy_excluded, created_at, updated_at
      ) VALUES(
        ?, 'capture', 'document', 'device:perf-p2', 'note', 'perf-p2', 'Perf Device', 'macos',
        ?, '1', ?, ?, ?, ?,
        ?, ?, ?, ?, 'observed', 'observed',
        ?, 'indexed', ?, 'fixture-embed', 0, ?, ?
      )
    `);
    for (let i = 0; i < ITEM_COUNT; i++) {
      const date = dayKey(i);
      const slot = Math.floor(i / DAY_COUNT);
      const hour = String(slot % 24).padStart(2, '0');
      const minute = String((slot * 7) % 60).padStart(2, '0');
      const ts = `${date}T${hour}:${minute}:00.000Z`;
      const id = itemId(i);
      const text = i % 10 === 0
        ? `Alipay payment receipt Merchant-${i} CNY ${(i % 90) + 12}.50 on ${date}`
        : `Daily work capture ${i} on ${date} reviewing architecture docs`;
      const payload = JSON.stringify({
        id,
        deviceId: 'perf-p2',
        deviceName: 'Perf Device',
        platform: 'macos',
        source: 'note',
        capturedAt: ts,
        durationMs: 0,
        appId: 'app.notes',
        appName: 'Notes',
        windowTitle: `Capture ${i}`,
        ocrText: text,
        privacy: { collection: 'content', excluded: false },
        perfPadding: LARGE_PAD,
      });
      const embedding = i === 0 ? '[1,0,0,0]' : i === 1 ? '[0.95,0.31,0,0]' : `[${(i % 10) / 100},${0.9},${((i % 7) / 20)},0]`;
      insertItem.run(
        id,
        `ext-${i}`,
        String(i).padStart(64, '0'),
        `Capture ${i}`,
        text,
        text,
        ts,
        ts,
        ts,
        ts,
        payload,
        embedding,
        ts,
        ts,
      );
    }

    for (let i = 0; i < MEMORY_COUNT; i++) {
      const id = memoryId(i);
      const ts = `${dayKey(i)}T14:${String(i % 60).padStart(2, '0')}:00.000Z`;
      insertMemoryRow(db, id, ts, {
        id,
        title: `Memory ${i}`,
        statement: `Durable insight statement ${i} ${LARGE_PAD.slice(0, 128)}`,
        status: 'published',
      } as never);
    }

    const insertLink = db.prepare(`
      INSERT INTO evidence_links(owner_type, owner_id, target_type, target_id, role, metadata_json, created_at)
      VALUES('memory', ?, 'item', ?, 'evidence', ?, ?)
    `);
    for (let i = 0; i < LINK_COUNT; i++) {
      const ownerIdx = i % MEMORY_COUNT;
      const targetIdx = (ownerIdx + Math.floor(i / MEMORY_COUNT) * 7) % ITEM_COUNT;
      insertLink.run(
        memoryId(ownerIdx),
        itemId(targetIdx),
        JSON.stringify({ material_id: `mat-${i % 120}`, weight: 1 }),
        nowIso,
      );
    }

    const insertPluginKv = db.prepare(
      'INSERT INTO plugin_kv(plugin_id, namespace, key, value_json, updated_at) VALUES(?, ?, ?, ?, ?)',
    );
    insertPluginKv.run(
      'mote.climate-map',
      'days',
      TARGET_DATE,
      JSON.stringify({
        date: TARGET_DATE,
        weather: 'steady',
        keyword: '聚焦',
        energy: 72,
        pressure: 34,
        summary: 'Seeded climate day for worker isolation test',
        highlight: null,
        ownerNote: '',
        source: 'inferred',
        activityMix: { create: 65, collab: 20, life: 15, chores: 0 },
        activities: [],
        analyzedAt: nowIso,
        updatedAt: nowIso,
      }),
      nowIso,
    );
    for (let i = 0; i < 60; i++) {
      const id = `bf_${String(i).padStart(6, '0')}`;
      insertPluginKv.run(
        'mote.browsing-footprint',
        'items',
        `${TARGET_DATE}/${id}`,
        JSON.stringify({
          id,
          date: TARGET_DATE,
          capturedAt: `${TARGET_DATE}T${String(i % 24).padStart(2, '0')}:10:00.000Z`,
          platform: 'macos',
          deviceId: 'perf-p2',
          appId: 'app.browser',
          appName: 'Browser',
          kind: 'article',
          title: `Article ${i}`,
          summary: `Seeded summary ${i}`,
          url: `https://example.test/${i}`,
          topic: 'systems',
          evidenceId: itemId(i),
          source: 'inferred',
          createdAt: nowIso,
          updatedAt: nowIso,
        }),
        nowIso,
      );
    }

    // Seed dependency chains for jobs.findBlockedDependents off-thread verification.
    const future = Date.now() + 86_400_000;
    const insertJob = db.prepare(`
      INSERT INTO jobs(id, operation_id, kind, pool, input, state, depends_on, available_at, created_at, updated_at)
      VALUES(?, 'perf-op', 'perf.test', 'perf', '{}', ?, ?, ?, ?, ?)
    `);
    insertJob.run('dep-root-failed', 'failed', '[]', future, future, future);
    insertJob.run('dep-child-1', 'waiting', JSON.stringify(['dep-root-failed']), future, future, future);
    insertJob.run('dep-grandchild-1', 'waiting', JSON.stringify(['dep-child-1']), future, future, future);
    insertJob.run('dep-root-ok', 'succeeded', '[]', future, future, future);
    insertJob.run('dep-healthy-wait', 'waiting', JSON.stringify(['dep-root-ok']), future, future, future);

    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }

  const counts = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM items) AS items,
      (SELECT COUNT(*) FROM memories) AS memories,
      (SELECT COUNT(*) FROM evidence_links) AS links
  `).get() as { items: number; memories: number; links: number };
  assert.ok(counts.items >= 3_000, `expected >= 3000 items, got ${counts.items}`);
  assert.ok(counts.memories >= 3_000, `expected >= 3000 memories, got ${counts.memories}`);
  assert.ok(counts.links >= 10_000, `expected >= 10000 evidence_links, got ${counts.links}`);

  return { dates, expectedBlockedIds: ['dep-child-1', 'dep-grandchild-1'] };
}

test('worker isolation keeps foreground HTTP P95 < 40ms and max < 150ms during heavy WAL SQLite scans', { timeout: 120_000 }, async t => {
  const prevEnv = process.env.MOTE_BG_WORKER;
  delete process.env.MOTE_BG_WORKER;
  const directory = mkdtempSync(join(tmpdir(), 'mote-perf-p2-worker-'));
  const node = await buildApp(makeConfig(directory));
  t.after(async () => {
    await node.app.close();
    await shutdownVectorWorkerPool();
    if (prevEnv === undefined) delete process.env.MOTE_BG_WORKER;
    else process.env.MOTE_BG_WORKER = prevEnv;
    rmSync(directory, { recursive: true, force: true });
  });

  const journalRow = node.store.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
  assert.equal(journalRow?.journal_mode?.toLowerCase(), 'wal', 'fixture must run on real disk WAL SQLite');
  const dbPath = resolveDiskSqlitePath(node.store.db);
  assert.ok(dbPath && dbPath.endsWith('mote.sqlite'), `expected disk sqlite path, got ${String(dbPath)}`);
  assert.ok(node.backgroundWorker, 'buildApp must attach an isolated BackgroundWorkerRunner on disk WAL vault');

  const { dates, expectedBlockedIds } = seedHeavyWalDatabase(node.store.db);

  const address = await node.app.listen({ host: '127.0.0.1', port: 0 });
  const baseUrl = typeof address === 'string' ? address : `http://127.0.0.1:${node.app.server.address() && typeof node.app.server.address() === 'object' ? (node.app.server.address() as { port: number }).port : 0}`;

  // Confirm worker health and separate threadId before running load.
  const health = await node.backgroundWorker.healthCheck();
  assert.equal(health.ok, true);
  assert.notEqual(health.threadId, 0, 'background worker must run in a separate worker thread');

  // Verify off-thread spending day gather matches main-thread FactStreamReader exactly.
  const inlineReader = new FactStreamReader(node.store);
  const inlineDay = inlineReader.queryDay({
    date: TARGET_DATE,
    timeZone: TIME_ZONE,
    sources: ['notification', 'ui_page', 'screen', 'note', 'file'],
    timeMode: 'event_or_added',
    maxDated: 200,
    maxUndated: 8,
  });
  const expectedFacts = [...inlineDay.dated, ...inlineDay.undated].filter(fact => Boolean(fact.text.trim()));
  const offThreadDay = await gatherSpendingDayOffThread({
    date: TARGET_DATE,
    timeZone: TIME_ZONE,
    undatedImportPolicy: 'annotated',
    workerOptions: { dbPath, worker: node.backgroundWorker },
    fallback: async () => {
      throw new Error('inline fallback must not be used when worker is enabled on disk SQLite');
    },
  });
  assert.notEqual(offThreadDay.threadId, 0, 'gatherSpendingDay must run in worker thread');
  assert.deepEqual(
    offThreadDay.facts.map(f => f.id),
    expectedFacts.map(f => f.id),
    'off-thread spending facts must match inline FactStreamReader exactly',
  );

  // Verify off-thread batch spending plan matches expected hash formula for TARGET_DATE.
  const expectedHash = createHash('sha256')
    .update(JSON.stringify(['annotated', 0, expectedFacts.map(f => [f.id, f.occurredAt, f.text.slice(0, 160)])]))
    .digest('hex');
  const initialBatch = await planSpendingBatchOffThread({
    pluginId: 'mote.spending-ledger',
    dates,
    timeZone: TIME_ZONE,
    undatedImportPolicy: 'annotated',
    minAmount: 0,
    onlyUnscanned: false,
    maxAutomaticRetries: 3,
    workerOptions: { dbPath, worker: node.backgroundWorker },
  });
  assert.ok(initialBatch, 'planSpendingBatchOffThread must execute on worker');
  assert.notEqual(initialBatch.threadId, 0);
  assert.equal(initialBatch.plans.length, DAY_COUNT);
  const targetPlan = initialBatch.plans.find(p => p.date === TARGET_DATE);
  assert.ok(targetPlan?.hasEvidence);
  assert.equal(targetPlan.inputHash, expectedHash);

  // Seed a fresh dependency chain right before the probe so startup executor.tick()
  // hasn't already transitioned it to 'blocked'.
  const probeNow = Date.now() + 86_400_000;
  node.store.db.prepare(`
    INSERT OR REPLACE INTO jobs(id, operation_id, kind, pool, input, state, depends_on, available_at, created_at, updated_at)
    VALUES(?, 'perf-op-probe', 'perf.test', 'perf', '{}', ?, ?, ?, ?, ?)
  `).run('dep-probe-root', 'failed', '[]', probeNow, probeNow, probeNow);
  node.store.db.prepare(`
    INSERT OR REPLACE INTO jobs(id, operation_id, kind, pool, input, state, depends_on, available_at, created_at, updated_at)
    VALUES(?, 'perf-op-probe', 'perf.test', 'perf', '{}', ?, ?, ?, ?, ?)
  `).run('dep-probe-child', 'waiting', JSON.stringify(['dep-probe-root']), probeNow, probeNow, probeNow);
  node.store.db.prepare(`
    INSERT OR REPLACE INTO jobs(id, operation_id, kind, pool, input, state, depends_on, available_at, created_at, updated_at)
    VALUES(?, 'perf-op-probe', 'perf.test', 'perf', '{}', ?, ?, ?, ?, ?)
  `).run('dep-probe-grandchild', 'waiting', JSON.stringify(['dep-probe-child']), probeNow, probeNow, probeNow);
  const blockedRes = await node.backgroundWorker.run({ type: 'jobs.findBlockedDependents', dbPath });
  assert.notEqual(blockedRes.threadId, 0);
  for (const id of ['dep-probe-child', 'dep-probe-grandchild']) {
    assert.ok(blockedRes.blockedIds.includes(id), `expected ${id} in blockedIds: ${blockedRes.blockedIds.join(',')}`);
  }
  assert.ok(!blockedRes.blockedIds.includes('dep-healthy-wait'), 'healthy waiting job must not be marked blocked');
  // Also confirm startup executor.tick() already blocked the initially seeded chain or our check covers it.
  const initialChainStates = node.store.db
    .prepare("SELECT id, state FROM jobs WHERE id IN ('dep-child-1','dep-grandchild-1') ORDER BY id")
    .all() as Array<{ id: string; state: string }>;
  assert.ok(
    expectedBlockedIds.every(id => blockedRes.blockedIds.includes(id) || initialChainStates.some(row => row.id === id && row.state === 'blocked')),
    `expected initial chain blocked: ${JSON.stringify(initialChainStates)} / ${JSON.stringify(blockedRes.blockedIds)}`,
  );

  // Warm up hot HTTP endpoints once before the concurrent load window.
  const endpoints = [
    { url: '/api/health', headers: undefined },
    { url: '/api/climate-map/month?year=2026&month=11&tz=UTC', headers: OWNER_HEADERS },
    { url: `/api/climate-map/day/${TARGET_DATE}?tz=UTC`, headers: OWNER_HEADERS },
    { url: `/api/plugins/browsing-footprint/summary?from=${TARGET_DATE}&to=${TARGET_DATE}&tz=UTC`, headers: OWNER_HEADERS },
  ] as const;
  for (const ep of endpoints) {
    const res = await fetch(`${baseUrl}${ep.url}`, ep.headers ? { headers: ep.headers } : undefined);
    assert.equal(res.status, 200, `${ep.url} warmup failed: ${res.status}`);
    await res.arrayBuffer();
  }

  // Launch sustained heavy background worker load + high-frequency foreground HTTP journey for >= 2.2s.
  const durationMs = 2_200;
  const deadline = performance.now() + durationMs;
  const vectorQuery = { sql: 'SELECT id, embedding FROM items WHERE embedding IS NOT NULL', values: [] };
  const observedWorkerThreads = new Set<number>([health.threadId, offThreadDay.threadId, initialBatch.threadId, blockedRes.threadId]);
  let backgroundIterations = 0;
  let vectorScansCompleted = 0;

  const backgroundLoop = async () => {
    while (performance.now() < deadline) {
      const [batchRes, vectorRes, depRes] = await Promise.all([
        planSpendingBatchOffThread({
          pluginId: 'mote.spending-ledger',
          dates,
          timeZone: TIME_ZONE,
          undatedImportPolicy: 'annotated',
          minAmount: 0,
          onlyUnscanned: false,
          maxAutomaticRetries: 3,
          workerOptions: { dbPath, worker: node.backgroundWorker },
        }),
        scanVectors(
          { path: dbPath, queries: [vectorQuery], vector: [1, 0, 0, 0], limit: 10 },
          AbortSignal.timeout(15_000),
        ),
        node.backgroundWorker!.run({ type: 'jobs.findBlockedDependents', dbPath }),
      ]);
      assert.ok(batchRes && batchRes.threadId !== 0);
      assert.equal(vectorRes[0]?.candidates[0]?.id, itemId(0));
      assert.equal(vectorRes[0]?.coverage.scanned, ITEM_COUNT);
      const vectorDiag = getVectorWorkerDiagnostics();
      assert.ok(vectorDiag.lastThreadId && vectorDiag.lastThreadId !== 0, 'vector scan must run in worker thread');
      observedWorkerThreads.add(batchRes.threadId);
      observedWorkerThreads.add(vectorDiag.lastThreadId);
      observedWorkerThreads.add(depRes.threadId);
      backgroundIterations++;
      vectorScansCompleted++;
    }
  };

  const latencies: number[] = [];
  const perEndpoint = new Map<string, number[]>();
  for (const ep of endpoints) perEndpoint.set(ep.url, []);

  const foregroundWorker = async (workerIndex: number) => {
    let seq = workerIndex;
    while (performance.now() < deadline) {
      const ep = endpoints[seq++ % endpoints.length]!;
      const started = performance.now();
      const res = await fetch(`${baseUrl}${ep.url}`, ep.headers ? { headers: ep.headers } : undefined);
      await res.arrayBuffer();
      const elapsed = performance.now() - started;
      assert.equal(res.status, 200, `${ep.url} failed under load: ${res.status}`);
      latencies.push(elapsed);
      perEndpoint.get(ep.url)!.push(elapsed);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };

  const startedAt = performance.now();
  await Promise.all([
    backgroundLoop(),
    foregroundWorker(0),
    foregroundWorker(1),
    foregroundWorker(2),
  ]);
  const totalElapsedMs = performance.now() - startedAt;

  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const max = Math.max(...latencies);
  assert.ok(totalElapsedMs >= 2_000, `journey ran only ${totalElapsedMs.toFixed(0)}ms`);
  assert.ok(backgroundIterations >= 2, `expected multiple heavy worker iterations, got ${backgroundIterations}`);
  assert.ok(vectorScansCompleted >= 2);
  assert.ok(observedWorkerThreads.size >= 2, 'expected separate worker thread IDs for background & vector workers');
  assert.ok(!observedWorkerThreads.has(0), 'zero tasks may run on main threadId 0');

  const breakdown = Object.fromEntries(
    [...perEndpoint.entries()].map(([url, vals]) => [url, {
      n: vals.length,
      p95: Number(percentile(vals, 95).toFixed(2)),
      max: Number(Math.max(...vals).toFixed(2)),
    }]),
  );
  t.diagnostic(`P2 worker isolation metrics ${JSON.stringify({
    elapsedMs: Number(totalElapsedMs.toFixed(0)),
    httpRequests: latencies.length,
    p50Ms: Number(p50.toFixed(2)),
    p95Ms: Number(p95.toFixed(2)),
    maxMs: Number(max.toFixed(2)),
    backgroundIterations,
    workerThreads: [...observedWorkerThreads],
    breakdown,
  })}`);

  assert.ok(p95 < 40, `foreground HTTP P95 ${p95.toFixed(2)}ms exceeded 40ms threshold`);
  assert.ok(max < 150, `foreground HTTP max ${max.toFixed(2)}ms exceeded 150ms threshold`);
});

test('worker success, error, abort and timeout settle in the submitting request context', { timeout: 30_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-worker-context-'));
  const diagnostics = new ServerDiagnostics({ directory: join(directory, 'logs') });
  const caller = new AsyncLocalStorage<{ requestId: string }>();
  const runner = new BackgroundWorkerRunner({ maxWorkers: 1, terminateOnAbort: true });
  t.after(async () => {
    await runner.close();
    await diagnostics.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await diagnostics.init();
  // Spawn the reusable worker outside either caller's context.
  const warm = await runner.healthCheck();
  const check = (index: number, run: () => Promise<{ threadId: number }>, error?: RegExp) => {
    const owner = { requestId: itemId(index) };
    return caller.run(owner, () => diagnostics.run(owner.requestId, async () => {
      const pending = run();
      // An await continuation can retain its own context even if the worker
      // settled the underlying promise in the wrong one. Check both points.
      let settledOwner: typeof owner | undefined, settledRequest: string | undefined;
      const stop = promiseHooks.onSettled(promise => {
        if (promise !== pending) return;
        settledOwner = caller.getStore();
        settledRequest = diagnostics.requestId();
      });
      try {
        if (error) await assert.rejects(pending, error);
        else assert.equal((await pending).threadId, warm.threadId);
      } finally {
        stop();
      }
      assert.equal(settledOwner, owner);
      assert.equal(settledRequest, owner.requestId);
      assert.equal(caller.getStore(), owner);
      assert.equal(diagnostics.requestId(), owner.requestId);
      diagnostics.record(error ? 'index.failed' : 'queue.snapshot');
    }));
  };
  await Promise.all([
    check(1, () => runner.run({ type: 'ping' })),
    check(2, () => runner.run({ type: 'jobs.findBlockedDependents', dbPath: join(directory, 'missing.sqlite') }), /unable to open database/i),
  ]);
  const controller = new AbortController();
  const aborted = check(3, () => runner.run({ type: 'ping' }, { signal: controller.signal }), /cancelled by caller/);
  controller.abort(new Error('cancelled by caller'));
  await aborted;
  // Abort terminated the worker, so this deadline elapses during a cold start.
  await check(4, () => runner.run({ type: 'ping' }, { timeoutMs: 1 }), /background_worker_timeout_1ms/);
  assert.deepEqual(diagnostics.events().items.map(event => [event.event, event.requestId]), [
    ['queue.snapshot', itemId(1)], ['index.failed', itemId(2)], ['index.failed', itemId(3)], ['index.failed', itemId(4)],
  ]);
  assert.equal(caller.getStore(), undefined);
  assert.equal(diagnostics.requestId(), undefined);
});

test('an in-flight background dependency scan cannot take over the indexing request ID', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-index-worker-context-'));
  const diagnostics = new ServerDiagnostics({ directory: join(directory, 'logs'), level: 'debug' });
  const store = new EvidenceStore(directory, { embeddingEnabled: true });
  const runner = new BackgroundWorkerRunner();
  const indexer = new Indexer(store, { baseUrl: 'http://127.0.0.1:9', model: 'generated', apiKey: '' }, diagnostics);
  indexer.engine.attachBackgroundWorker(runner);
  t.after(async () => {
    await indexer.close();
    await runner.close();
    await diagnostics.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await diagnostics.init();
  t.mock.method(globalThis, 'fetch', async () => new Response('unavailable', { status: 503 }));
  await store.ingest({
    id: itemId(10), deviceId: 'generated', deviceName: 'Generated device', platform: 'macos', source: 'note',
    capturedAt: '2026-11-15T12:00:00.000Z', durationMs: 0, ocrText: 'Generated indexing request correlation',
    privacy: { excluded: false, redacted: false, mode: 'local' },
  });
  const scan = diagnostics.run(itemId(11), () => indexer.engine.tick());
  assert.equal(runner.stats().inFlight, 1);
  await Promise.all([scan, indexer.tick()]);
  const events = diagnostics.events().items;
  const requestId = events.find(event => event.event === 'queue.snapshot')?.requestId;
  assert.ok(requestId);
  assert.notEqual(requestId, itemId(11));
  assert.deepEqual(events.filter(event => event.event.startsWith('index.')).map(event => [event.event, event.requestId]),
    [['index.started', requestId], ['index.failed', requestId]]);
});

test('background worker auto-recovers from unexpected exit, supports MOTE_BG_WORKER=0 fallback, and closes cleanly', { timeout: 30_000 }, async t => {
  const prevEnv = process.env.MOTE_BG_WORKER;
  delete process.env.MOTE_BG_WORKER;
  const directory = mkdtempSync(join(tmpdir(), 'mote-perf-p2-recover-'));
  const runner = new BackgroundWorkerRunner({
    name: 'recovery-test-worker',
    maxWorkers: 1,
    baseRestartBackoffMs: 15,
    maxRestartBackoffMs: 100,
    maxConsecutiveCrashes: 3,
  });
  t.after(async () => {
    await runner.close();
    await shutdownVectorWorkerPool();
    if (prevEnv === undefined) delete process.env.MOTE_BG_WORKER;
    else process.env.MOTE_BG_WORKER = prevEnv;
    rmSync(directory, { recursive: true, force: true });
  });

  const first = await runner.healthCheck();
  assert.equal(first.ok, true);
  assert.notEqual(first.threadId, 0);

  const crashed = await runner.simulateCrashForTest();
  assert.equal(crashed, true);
  assert.ok(runner.stats().restartCount >= 1, 'unexpected exit must record restart count');

  // Next request waits out finite backoff, spawns a fresh worker thread, and resets consecutiveCrashes.
  const recovered = await runner.healthCheck();
  assert.equal(recovered.ok, true);
  assert.notEqual(recovered.threadId, 0);
  assert.notEqual(recovered.threadId, first.threadId, 'recovered worker must be a new worker thread');
  assert.equal(recovered.consecutiveCrashes, 0, 'successful response must reset consecutiveCrashes');

  await runner.close();
  assert.equal(runner.stats().closed, true);
  assert.equal(runner.stats().activeWorkers, 0);

  // Verify MOTE_BG_WORKER=0 smoothly falls back to inline main-thread execution.
  process.env.MOTE_BG_WORKER = '0';
  assert.equal(isBackgroundWorkerEnabled(), false);
  const inlineNode = await buildApp(makeConfig(directory));
  t.after(async () => {
    await inlineNode.app.close();
  });
  assert.equal(resolveDiskSqlitePath(inlineNode.store.db), undefined);
  assert.equal(inlineNode.backgroundWorker, undefined);
  const [inlineScan] = await scanVectors(
    {
      path: join(directory, 'mote.sqlite'),
      queries: [{ sql: "SELECT 'inline-ok' AS id, '[1,0]' AS embedding", values: [] }],
      vector: [1, 0],
      limit: 1,
    },
    AbortSignal.timeout(5_000),
  );
  assert.equal(inlineScan?.candidates[0]?.id, 'inline-ok');
  assert.equal(getVectorWorkerDiagnostics().lastThreadId, 0);
});
