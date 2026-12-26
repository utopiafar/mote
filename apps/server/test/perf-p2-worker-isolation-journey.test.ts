import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type {PgDatabase} from '../src/pg-database.js';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {blockedDependents} from '../src/job-discovery.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promiseHooks } from 'node:v8';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { ServerDiagnostics } from '../src/diagnostics.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { Indexer } from '../src/indexer.js';
import { insertMemoryRow } from '../src/memory-storage-schema.js';
import { scanVectors, shutdownVectorWorkerPool } from '../src/vector-work.js';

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

async function seedHistory(db:PgDatabase) {
  const dates = Array.from({ length: DAY_COUNT }, (_, i) => dayKey(i));
  const nowIso = '2026-11-30T12:00:00.000Z';

  await db.transaction(async()=>{
    const insertItem = `
      INSERT INTO items(
        id, kind, modality, source_id, source_kind, device_id, device_name, platform,
        external_id, revision, fingerprint, title, body_text, content_text,
        observed_at, occurred_at, context_at, context_end, time_basis, event_time_basis,
        payload_json, index_status, embedding, embedding_model, capture_source, privacy_collection, privacy_excluded, created_at, updated_at
      ) VALUES(
        $1, 'capture', 'document', 'device:perf-p2', 'note', 'perf-p2', 'Perf Device', 'macos',
        $2, '1', $3, $4, $5, $6,
        $7, $8, $9, $10, 'observed', 'observed',
        $11, 'indexed', $12, 'fixture-embed', 'note', 'content', false, $13, $14
      )
    `;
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
      await db.run(insertItem,[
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
      ]);
    }

    for (let i = 0; i < MEMORY_COUNT; i++) {
      const id = memoryId(i);
      const ts = `${dayKey(i)}T14:${String(i % 60).padStart(2, '0')}:00.000Z`;
      await insertMemoryRow(db, id, ts, {
        id,
        title: `Memory ${i}`,
        statement: `Durable insight statement ${i} ${LARGE_PAD.slice(0, 128)}`,
        status: 'published',
      } as never);
    }

    const insertLink = `
      INSERT INTO evidence_links(owner_type, owner_id, target_type, target_id, role, metadata_json, created_at)
      VALUES('memory', $1, 'item', $2, 'evidence', $3, $4)
    `;
    for (let i = 0; i < LINK_COUNT; i++) {
      const ownerIdx = i % MEMORY_COUNT;
      const targetIdx = (ownerIdx + Math.floor(i / MEMORY_COUNT) * 7) % ITEM_COUNT;
      await db.run(insertLink,[
        memoryId(ownerIdx),
        itemId(targetIdx),
        JSON.stringify({ material_id: `mat-${i % 120}`, weight: 1 }),
        nowIso,
      ]);
    }

    const insertPluginKv = 'INSERT INTO plugin_kv(plugin_id, namespace, key, value_json, updated_at) VALUES($1, $2, $3, $4, $5)';
    await db.run(insertPluginKv,[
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
    ]);
    for (let i = 0; i < 60; i++) {
      const id = `bf_${String(i).padStart(6, '0')}`;
      await db.run(insertPluginKv,[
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
      ]);
    }

    // Seed dependency chains for jobs.findBlockedDependents dependency verification.
    const future = Date.now() + 86_400_000;
    const insertJob = `
      INSERT INTO jobs(id, operation_id, kind, pool, input, state, depends_on, available_at, created_at, updated_at)
      VALUES($1, 'perf-op', 'perf.test', 'perf', '{}', $2, $3, $4, $5, $6)
    `;
    await db.run(insertJob,['dep-root-failed', 'failed', '[]', future, future, future]);
    await db.run(insertJob,['dep-child-1', 'waiting', JSON.stringify(['dep-root-failed']), future, future, future]);
    await db.run(insertJob,['dep-grandchild-1', 'waiting', JSON.stringify(['dep-child-1']), future, future, future]);
    await db.run(insertJob,['dep-root-ok', 'succeeded', '[]', future, future, future]);
    await db.run(insertJob,['dep-healthy-wait', 'waiting', JSON.stringify(['dep-root-ok']), future, future, future]);

  });
  await db.exec('ANALYZE');

  const counts = await db.get(`
    SELECT
      (SELECT COUNT(*) FROM items) AS items,
      (SELECT COUNT(*) FROM memories) AS memories,
      (SELECT COUNT(*) FROM evidence_links) AS links
  `) as { items: number; memories: number; links: number };
  assert.ok(counts.items >= 3_000, `expected >= 3000 items, got ${counts.items}`);
  assert.ok(counts.memories >= 3_000, `expected >= 3000 memories, got ${counts.memories}`);
  assert.ok(counts.links >= 10_000, `expected >= 10000 evidence_links, got ${counts.links}`);

  return { dates, expectedBlockedIds: ['dep-child-1', 'dep-grandchild-1'] };
}

// Native PostgreSQL sessions replace disk SQLite handles and worker IDs.
// Verify independent server processes for the concurrent scans, then keep
// the original real HTTP duration, concurrency and latency limits.
test('parallel PostgreSQL scans keep foreground HTTP P95 < 40ms and max < 150ms', {timeout:120_000}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-perf-p2-worker-'));
  const node = await buildApp(makeConfig(directory));
  t.after(async () => {
    await node.app.close();
    await shutdownVectorWorkerPool();
    rmSync(directory, { recursive: true, force: true });
  });

  const {db}=node.store;
  const durable=await db.get(`SELECT current_setting('fsync') fsync,current_setting('synchronous_commit') AS sync,
    inet_server_addr() IS NULL AS local,pg_current_wal_lsn() IS NOT NULL AS wal`);
  assert.deepEqual(durable,{fsync:'on',sync:'on',local:true,wal:true});
  const { dates, expectedBlockedIds }=await seedHistory(db);

  const address = await node.app.listen({ host: '127.0.0.1', port: 0 });
  const baseUrl = typeof address === 'string' ? address : `http://127.0.0.1:${node.app.server.address() && typeof node.app.server.address() === 'object' ? (node.app.server.address() as { port: number }).port : 0}`;

  const observedBackends=new Set<number>();
  const session=<T>(run:()=>Promise<T>)=>db.transaction(async tx=>{
    await tx.exec('SET TRANSACTION READ ONLY');
    const pid=(await tx.get<{pid:number}>('SELECT pg_backend_pid() pid'))!.pid;
    assert.ok(pid>0&&pid!==process.pid);
    observedBackends.add(pid);
    return {pid,result:await run()};
  });

  const inlineReader = new FactStreamReader(node.store);
  const inlineDay = await inlineReader.queryDay({
    date: TARGET_DATE,
    timeZone: TIME_ZONE,
    sources: ['notification', 'ui_page', 'screen', 'note', 'file'],
    timeMode: 'event_or_added',
    maxDated: 200,
    maxUndated: 8,
  });
  const expectedFacts = [...inlineDay.dated, ...inlineDay.undated].filter(fact => Boolean(fact.text.trim()));
  const spending=node.insightAutoAnalyzer['targets'].get('mote.spending-ledger');
  assert.ok(spending?.isActive());
  const planBatch=async()=>{
    const plans=[];
    for(const date of dates)plans.push(await spending.planDay(date,TIME_ZONE));
    return plans;
  };
  const {result:initialBatch}=await session(planBatch);
  assert.equal(initialBatch.length,DAY_COUNT);
  const targetPlan=initialBatch[dates.indexOf(TARGET_DATE)]!;
  assert.ok(targetPlan.hasEvidence);
  assert.deepEqual(targetPlan.evidenceIds,expectedFacts.map(f=>f.id));
  assert.deepEqual(targetPlan.planData,expectedFacts);

  const expectedHash = createHash('sha256')
    .update(JSON.stringify(['annotated', 0, expectedFacts.map(f => [f.id, f.occurredAt, f.text.slice(0, 160)])]))
    .digest('hex');
  assert.equal(targetPlan.inputHash, expectedHash);

  // Probe a fresh chain in one transaction before a concurrent scheduler
  // can mark its members blocked. The original chain is visible across pools.
  const blockedIds=await db.transaction(async tx=>{
    await tx.exec(`INSERT INTO jobs(id,operation_id,kind,pool,state,depends_on,available_at)
      VALUES ('dep-probe-root','probe','perf.test','perf','failed','[]',9007199254740991),
      ('dep-probe-child','probe','perf.test','perf','waiting','["dep-probe-root"]',9007199254740991),
      ('dep-probe-grandchild','probe','perf.test','perf','waiting','["dep-probe-child"]',9007199254740991)`);
    return blockedDependents(tx);
  });
  for (const id of ['dep-probe-child', 'dep-probe-grandchild']) {
    assert.ok(blockedIds.includes(id), `expected ${id} in blockedIds: ${blockedIds.join(',')}`);
  }
  assert.ok(!blockedIds.includes('dep-healthy-wait'), 'healthy waiting job must not be marked blocked');
  // Also confirm startup executor.tick() already blocked the initially seeded chain or our check covers it.
  const initialChainStates = await db.all("SELECT id, state FROM jobs WHERE id IN ('dep-child-1','dep-grandchild-1') ORDER BY id") as Array<{ id: string; state: string }>;
  assert.ok(
    expectedBlockedIds.every(id => blockedIds.includes(id) || initialChainStates.some(row => row.id === id && row.state === 'blocked')),
    `expected initial chain blocked: ${JSON.stringify(initialChainStates)} / ${JSON.stringify(blockedIds)}`,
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
  let backgroundIterations = 0;
  let vectorScansCompleted = 0;

  const backgroundLoop = async () => {
    while (performance.now() < deadline) {
      const [batch,vector,deps]=await Promise.all([
        session(planBatch),
        session(()=>scanVectors({db,queries:[vectorQuery],vector:[1,0,0,0],limit:10},AbortSignal.timeout(15000))),
        session(()=>blockedDependents(db)),
      ]);
      assert.equal(new Set([batch.pid,vector.pid,deps.pid]).size,3);
      assert.equal(batch.result.length,DAY_COUNT);
      assert.equal(batch.result[dates.indexOf(TARGET_DATE)]!.inputHash,expectedHash);
      assert.equal(vector.result[0]?.candidates[0]?.id,itemId(0));
      assert.equal(vector.result[0]?.coverage.scanned,ITEM_COUNT);
      assert.ok(!deps.result.includes('dep-healthy-wait'));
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
  assert.ok(observedBackends.size>=3);

  const breakdown = Object.fromEntries(
    [...perEndpoint.entries()].map(([url, vals]) => [url, {
      n: vals.length,
      p95: Number(percentile(vals, 95).toFixed(2)),
      max: Number(Math.max(...vals).toFixed(2)),
    }]),
  );
  t.diagnostic(`PostgreSQL isolation metrics ${JSON.stringify({
    elapsedMs: Number(totalElapsedMs.toFixed(0)),
    httpRequests: latencies.length,
    p50Ms: Number(p50.toFixed(2)),
    p95Ms: Number(p95.toFixed(2)),
    maxMs: Number(max.toFixed(2)),
    backgroundIterations,
    postgresBackends: [...observedBackends],
    breakdown,
  })}`);

  assert.ok(p95 < 40, `foreground HTTP P95 ${p95.toFixed(2)}ms exceeded 40ms threshold`);
  assert.ok(max < 150, `foreground HTTP max ${max.toFixed(2)}ms exceeded 150ms threshold`);
});

test('PostgreSQL success, error, abort and timeout settle in the submitting request context', { timeout: 30_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-worker-context-'));
  const diagnostics = new ServerDiagnostics({ directory: join(directory, 'logs') });
  const caller = new AsyncLocalStorage<{ requestId: string }>();
  const {db,close}=await createTestPgDatabase({max:1});
  t.after(async () => {
    await close();
    await diagnostics.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await diagnostics.init();
  // Reuse one session outside either caller's context.
  const ping=async()=> (await db.get<{pid:number}>('SELECT pg_backend_pid() AS pid'))!.pid;
  const warm=await ping();
  const check=(index:number,run:()=>Promise<unknown>,error?:RegExp)=>{
    const owner = { requestId: itemId(index) };
    return caller.run(owner, () => diagnostics.run(owner.requestId, async () => {
      const pending = run();
      // An await continuation can retain its own context even if the database driver
      // settled the underlying promise in the wrong one. Check both points.
      let settledOwner: typeof owner | undefined, settledRequest: string | undefined;
      const stop = promiseHooks.onSettled(promise => {
        if (promise !== pending) return;
        settledOwner = caller.getStore();
        settledRequest = diagnostics.requestId();
      });
      try {
        if (error) await assert.rejects(pending, error);
        else assert.equal(await pending,warm);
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
    check(1,ping),
    check(2,()=>db.get('SELECT * FROM generated_missing_relation'),/relation .* does not exist/i),
  ]);
  const controller=new AbortController();
  const aborted=check(3,()=>db.cancellableGet('SELECT pg_sleep(5)',[],controller.signal),/cancelled by caller/);
  controller.abort(new Error('cancelled by caller'));
  await aborted;
  await check(4,()=>db.transaction(async tx=>{
    await tx.exec("SET LOCAL statement_timeout='10ms'");
    await tx.get('SELECT pg_sleep(5)');
  }),/statement timeout/);
  assert.deepEqual(diagnostics.events().items.map(event => [event.event, event.requestId]), [
    ['queue.snapshot', itemId(1)], ['index.failed', itemId(2)], ['index.failed', itemId(3)], ['index.failed', itemId(4)],
  ]);
  assert.equal(caller.getStore(), undefined);
  assert.equal(diagnostics.requestId(), undefined);
});

test('an in-flight background dependency scan cannot take over the indexing request ID', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-index-worker-context-'));
  const diagnostics = new ServerDiagnostics({ directory: join(directory, 'logs'), level: 'debug' });
  const store=await openTestStore(directory,{embeddingEnabled:true});
  const indexer = new Indexer(store, { baseUrl: 'http://127.0.0.1:9', model: 'generated', apiKey: '' }, diagnostics);
  t.after(async () => {
    await indexer.close();
    await diagnostics.close();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await diagnostics.init();
  t.mock.method(globalThis, 'fetch', async () => new Response('unavailable', { status: 503 }));
  await store.ingest({
    id: itemId(10), deviceId: 'generated', deviceName: 'Generated device', platform: 'macos', source: 'note',
    capturedAt: '2026-11-15T12:00:00.000Z', durationMs: 0, ocrText: 'Generated indexing request correlation',
    privacy: { excluded: false, redacted: false, mode: 'local' },
  });
  // Keep the dependency query genuinely in flight on another backend
  // until the indexer has started its own request.
  const held=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const lock=store.db.transaction(async tx=>{
    await tx.exec('LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE');
    held.resolve();await release.promise;
  });
  await held.promise;
  const scan=diagnostics.run(itemId(11),()=>blockedDependents(store.db));
  try{
    await t.waitFor(async()=>assert.ok(await store.db.get(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
      AND state='active' AND wait_event_type='Lock' AND query LIKE '%depends_on%'`)));
    const indexing=indexer.tick();
    release.resolve();
    await Promise.all([lock,scan,indexing]);
  }finally{release.resolve();await lock;}
  const events = diagnostics.events().items;
  const requestId = events.find(event => event.event === 'queue.snapshot')?.requestId;
  assert.ok(requestId);
  assert.notEqual(requestId, itemId(11));
  assert.deepEqual(events.filter(event => event.event.startsWith('index.')).map(event => [event.event, event.requestId]),
    [['index.started', requestId], ['index.failed', requestId]]);
});

test('an exited PostgreSQL backend is replaced, the pool closes and disabled background work retains native vector search',async t=>{
  const {db,close}=await createTestPgDatabase({max:1});
  t.after(close);
  const ping=async()=> (await db.get<{pid:number}>('SELECT pg_backend_pid() AS pid'))!.pid;
  const first=await ping();
  assert.ok(first>0);
  await assert.rejects(db.get('SELECT pg_terminate_backend(pg_backend_pid())'),{code:'57P01'});
  const recovered=await ping();
  assert.notEqual(recovered,first);
  assert.equal(await ping(),recovered);
  await close();
  await assert.rejects(ping(),/closed|end/i);

  // The retired SQLite worker flag maps to the host's backgroundWorker
  // option. Foreground vector search still uses the local PostgreSQL pool.
  const directory=mkdtempSync(join(tmpdir(),'mote-perf-p2-recover-'));
  const node=await buildApp(makeConfig(directory),{backgroundWorker:false});
  t.after(async()=>{await node.app.close();await shutdownVectorWorkerPool();rmSync(directory,{recursive:true,force:true});});
  const [scan]=await scanVectors({db:node.store.db,
    queries:[{sql:"SELECT 'inline-ok' AS id, '[1,0]'::vector AS embedding",values:[]}],
    vector:[1,0],limit:1},AbortSignal.timeout(5000));
  assert.equal(scan.candidates[0]?.id,'inline-ok');
  assert.equal(scan.coverage.selection,'pgvector_cosine');
});
