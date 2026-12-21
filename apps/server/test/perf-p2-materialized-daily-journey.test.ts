import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { Context } from '@deepseek-ai/cordis';
import { EvidenceStore } from '../src/evidence-store.js';
import { FeatureRoutes } from '../src/features/index.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { memoryStorageSchemaInstallation, insertMemoryRow } from '../src/memory-storage-schema.js';
import { unifiedStorageSchemaInstallation } from '../src/unified-storage.js';
import { installSchemaPlan } from '../src/schema-installation.js';
import { rebuildAllDailyEvidenceStats } from '../src/daily-evidence-stats.js';
import { createMoteContextPort } from '../src/plugins/plugin-context-service.js';
import { createClimateMapPlugin } from '../src/plugins/climate-map/index.js';
import { MotePluginStorageService } from '../src/plugins/plugin-storage.js';
import { SpendingLedgerStore } from '../src/plugins/spending-ledger/store.js';
import { BrowsingFootprintStore } from '../src/plugins/browsing-footprint/store.js';
import type { ClimateMonthResponse } from '@mote/shared/climate-map';

const START = Date.UTC(2026, 9, 1);
const ITEM_COUNT = 2_500;
const MEMORY_COUNT = 3_000;
const ALL_ON = { notes: true, chat: true, calendar: true, recordings: true, captures: true, memories: true };

function legacyId(prefix: number, index: number): string {
  return `${String(prefix).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function legacySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE items(
      id TEXT PRIMARY KEY,kind TEXT NOT NULL,source_id TEXT,device_id TEXT,external_id TEXT,revision TEXT NOT NULL DEFAULT '1',
      fingerprint TEXT,title TEXT NOT NULL DEFAULT '',body_text TEXT NOT NULL DEFAULT '',asset_hash TEXT,mime TEXT,
      observed_at TEXT NOT NULL DEFAULT '',occurred_at TEXT NOT NULL,context_at TEXT,context_end TEXT,event_time_basis TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',metadata_json TEXT NOT NULL DEFAULT '{}',embedding BLOB,
      index_status TEXT NOT NULL DEFAULT 'ready',privacy_excluded INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT
    );
    CREATE TABLE memories(
      id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL,sort_at INTEGER,
      event_start TEXT,event_end TEXT,event_time_basis TEXT
    );
  `);
}

function seedLegacy(db: DatabaseSync): void {
  const insertItem = db.prepare(`INSERT INTO items(id,kind,source_id,device_id,revision,fingerprint,title,body_text,mime,observed_at,occurred_at,
    context_at,context_end,event_time_basis,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertMemory = db.prepare('INSERT INTO memories(id,created_at,json,sort_at,event_start,event_end,event_time_basis) VALUES(?,?,?,?,?,?,?)');
  const sources = ['note', 'screen', 'message', 'file', 'calendar', 'notification'];
  db.exec('BEGIN IMMEDIATE');
  for (let index = 0; index < ITEM_COUNT; index++) {
    const id = legacyId(1, index);
    const at = new Date(START + (index % 90) * 86_400_000 + (index % 20) * 3_600_000).toISOString();
    const source = index % 31 === 0 ? 'activity' : sources[(index + Math.floor(index / 90)) % sources.length]!;
    const provenance = index % 5 === 0
      ? { sourceId: `legacy-source-${index % 4}`, document: { contentRole: index % 7 === 0 ? 'transcript' : 'original' } }
      : undefined;
    const payload = {
      id,
      deviceId: 'legacy-device',
      deviceName: 'Generated legacy device',
      platform: 'macos',
      capturedAt: at,
      source,
      appId: `legacy-app-${index % 8}`,
      appName: `Legacy app ${index % 8}`,
      windowTitle: `Legacy ${source} ${index}`,
      ocrText: `Generated legacy evidence ${index}`,
      durationMs: 0,
      privacy: { collection: source === 'activity' ? 'activity' : 'content', excluded: index % 29 === 0 },
      provenance,
      padding: 'x'.repeat(10_000 + (index % 11) * 1_000),
    };
    insertItem.run(id, 'capture', provenance?.sourceId ?? null, 'legacy-device', '1', `fp-${index}`, payload.windowTitle, payload.ocrText,
      source === 'file' && index % 7 === 0 ? 'audio/ogg' : null, at, at, at, at, 'observed', JSON.stringify(payload), at, at);
  }
  for (let index = 0; index < MEMORY_COUNT; index++) {
    const id = legacyId(2, index);
    const at = new Date(START + (index % 90) * 86_400_000 + (index % 18) * 3_600_000).toISOString();
    const status = index % 11 === 0 ? 'stale' : index % 13 === 0 ? 'proposed' : 'published';
    const memory = {
      id,
      version: 1,
      title: `Legacy memory ${index}`,
      statement: `Generated durable legacy statement ${index}`,
      uncertainty: '',
      status,
      tier: index % 2 ? 'episode' : 'consolidated',
      kind: index % 3 ? 'episodic' : 'semantic',
      validFrom: index % 6 === 0 ? at : undefined,
      validUntil: '2099-01-01T00:00:00.000Z',
      supersededBy: index % 17 === 0 ? legacyId(2, (index + 1) % MEMORY_COUNT) : undefined,
      supersededAt: index % 17 === 0 ? at : undefined,
      eventTime: { start: at, basis: 'occurred' },
      evidence: [],
      padding: 'm'.repeat(512 + index % 256),
    };
    insertMemory.run(id, at, JSON.stringify(memory), Date.parse(at), at, at, 'occurred');
  }
  db.exec('COMMIT');
}

function jsonDigest(db: DatabaseSync): string {
  const hash = createHash('sha256');
  for (const row of db.prepare('SELECT id,payload_json FROM items ORDER BY id').iterate() as Iterable<{ id: string; payload_json: string }>) {
    hash.update(row.id).update(row.payload_json);
  }
  for (const row of db.prepare('SELECT id,json FROM memories ORDER BY id').iterate() as Iterable<{ id: string; json: string }>) {
    hash.update(row.id).update(row.json);
  }
  return hash.digest('hex');
}

function plan(db: DatabaseSync, sql: string): string[] {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map(row => row.detail);
}

function dailyRows(db: DatabaseSync): unknown[] {
  return db.prepare(`SELECT time_zone,date_key,record_kind,source_kind,provenance_source_id,content_role,mime,event_time_basis,evidence_count
    FROM daily_evidence_stats ORDER BY time_zone,date_key,record_kind,source_kind,provenance_source_id,content_role,mime,event_time_basis`).all();
}

test('legacy large-blob materialization, indexed hot queries and exact multi-month daily-projection journey', { timeout: 120_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-perf-p2-materialized-'));
  const filename = join(directory, 'mote.sqlite');
  const legacy = new DatabaseSync(filename);
  legacySchema(legacy);
  seedLegacy(legacy);
  assert.equal(legacy.prepare('SELECT COUNT(*) AS n FROM items').get()!.n, ITEM_COUNT);
  assert.equal(legacy.prepare('SELECT COUNT(*) AS n FROM memories').get()!.n, MEMORY_COUNT);
  assert.ok(Number(legacy.prepare('SELECT MIN(length(payload_json)) AS n FROM items').get()!.n) >= 10_000);
  const beforeDigest = jsonDigest(legacy);

  const migrationStarted = performance.now();
  installSchemaPlan(legacy, [unifiedStorageSchemaInstallation, memoryStorageSchemaInstallation]);
  const migrationMs = performance.now() - migrationStarted;
  assert.equal(jsonDigest(legacy), beforeDigest, 'migration preserves every canonical JSON blob byte-for-byte');
  assert.equal(legacy.prepare('SELECT COUNT(*) AS n FROM items').get()!.n, ITEM_COUNT);
  assert.equal(legacy.prepare('SELECT COUNT(*) AS n FROM memories').get()!.n, MEMORY_COUNT);
  const itemMismatch = legacy.prepare(`SELECT COUNT(*) AS n FROM items WHERE capture_source IS NOT json_extract(payload_json,'$.source')
    OR provenance_source_id IS NOT json_extract(payload_json,'$.provenance.sourceId')
    OR content_role IS NOT json_extract(payload_json,'$.provenance.document.contentRole')
    OR privacy_collection IS NOT json_extract(payload_json,'$.privacy.collection')
    OR privacy_excluded!=COALESCE(json_extract(payload_json,'$.privacy.excluded'),0)`).get()!.n;
  const memoryMismatch = legacy.prepare(`SELECT COUNT(*) AS n FROM memories WHERE status IS NOT json_extract(json,'$.status')
    OR superseded_by IS NOT json_extract(json,'$.supersededBy') OR valid_from IS NOT json_extract(json,'$.validFrom')
    OR valid_until IS NOT json_extract(json,'$.validUntil') OR tier IS NOT json_extract(json,'$.tier') OR kind IS NOT json_extract(json,'$.kind')`).get()!.n;
  assert.equal(itemMismatch, 0);
  assert.equal(memoryMismatch, 0);

  installSchemaPlan(legacy, [unifiedStorageSchemaInstallation, memoryStorageSchemaInstallation]);
  assert.equal(jsonDigest(legacy), beforeDigest, 'repeated migration is idempotent and lossless');
  assert.equal(legacy.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND sql LIKE '%daily_evidence_stats%'").get()!.n, 0);
  assert.equal(legacy.prepare("SELECT COUNT(*) AS n FROM daily_evidence_stats WHERE record_kind='capture'").get()!.n > 0, true);
  legacy.prepare("INSERT INTO runtime_state(key,value) VALUES('backend_epoch','7')").run();
  legacy.close();

  const store = new EvidenceStore(directory);
  const app = Fastify();
  const root = new Context();
  const routes = new FeatureRoutes(root, app);
  const plugin = createClimateMapPlugin({ store, owner: () => {}, isModelConfigured: () => false, defaultTimeZone: () => 'UTC' });
  const storageContext = new Context();
  const pluginStorage = new MotePluginStorageService(storageContext, store.db);
  const context = createMoteContextPort({ db: store.db, facts: new FactStreamReader(store), defaultTimeZone: () => 'UTC' });
  t.after(async () => {
    plugin.close();
    await routes.close();
    await app.close();
    await root.fiber.dispose();
    await storageContext.fiber.dispose();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await routes.install(plugin.route);
  await plugin.build.enable();
  await app.ready();

  const prepareSpy = t.mock.method(store.db, 'prepare');
  const visible = await context.queryVisibleCaptures({ after: '2026-11-01T00:00:00.000Z', before: '2026-12-01T00:00:00.000Z', includeText: false, limit: 100_000 });
  assert.ok(visible.length > 0);
  const captureCall = prepareSpy.mock.calls.find(call => String(call.arguments[0]).includes('capture_source AS src'));
  assert.ok(captureCall, 'captured materialized queryVisibleCaptures SQL');
  const captureSql = String(captureCall.arguments[0]);
  assert.doesNotMatch(captureSql, /json_extract/i);
  const capturePlan = plan(store.db, captureSql);
  assert.ok(capturePlan.some(detail => detail.startsWith('SEARCH items') && detail.includes('items_cap_effective_time')), capturePlan.join('\n'));

  const historical = await context.queryHistoricalMemories({ after: '2026-11-01T00:00:00.000Z', before: '2026-12-01T00:00:00.000Z', limit: 50_000 });
  assert.ok(historical.length > 0);
  const memoryCall = prepareSpy.mock.calls.find(call => String(call.arguments[0]).includes('valid_until IS NULL OR julianday(valid_until)'));
  assert.ok(memoryCall, 'captured materialized queryHistoricalMemories SQL');
  const memorySql = String(memoryCall.arguments[0]);
  assert.doesNotMatch(memorySql, /json_extract/i);
  const memoryPlan = plan(store.db, memorySql);
  assert.ok(memoryPlan.some(detail => detail.includes('memories_materialized_')), memoryPlan.join('\n'));

  const spending = new SpendingLedgerStore(pluginStorage.scope('mote.spending-ledger'), context);
  const browsing = new BrowsingFootprintStore(pluginStorage.scope('mote.browsing-footprint'), context);
  const spendingFacts = await spending.gatherDayFacts('2026-11-15', 'UTC');
  const browsingFacts = await browsing.gatherDayFacts('2026-11-15', 'UTC');
  assert.ok(spendingFacts.length > 0);
  assert.ok(browsingFacts.length > 0);
  const dayFactCall = prepareSpy.mock.calls.find(call => String(call.arguments[0]).includes('FROM items items WHERE'));
  assert.ok(dayFactCall, 'captured materialized spending/browsing day-fact SQL');
  assert.doesNotMatch(String(dayFactCall.arguments[0]), /json_extract/i);
  const dayFactPlan = plan(store.db, String(dayFactCall.arguments[0]));
  assert.ok(dayFactPlan.some(detail => detail.startsWith('SEARCH items USING INDEX')), dayFactPlan.join('\n'));

  const coldMonths: Record<string, number> = {};
  for (const month of [10, 11, 12]) {
    const started = performance.now();
    const response = await app.inject(`/api/climate-map/month?year=2026&month=${month}&tz=UTC`);
    const elapsed = performance.now() - started;
    assert.equal(response.statusCode, 200, response.body);
    coldMonths[`2026-${month}`] = elapsed;
    assert.ok(elapsed < 20, `cold month 2026-${month} took ${elapsed.toFixed(2)}ms`);
  }
  const dailyCall = prepareSpy.mock.calls.find(call => String(call.arguments[0]).includes('FROM daily_evidence_stats WHERE time_zone=?'));
  assert.ok(dailyCall, 'month reads the aggregate table directly');
  assert.doesNotMatch(String(dailyCall.arguments[0]), /json_extract/i);
  const dailyPlan = plan(store.db, String(dailyCall.arguments[0]));
  assert.ok(dailyPlan.some(detail => detail.startsWith('SEARCH daily_evidence_stats USING PRIMARY KEY') || detail.startsWith('SEARCH daily_evidence_stats USING INDEX')), dailyPlan.join('\n'));

  for (let day = 0; day < 90; day++) {
    const date = new Date(START + day * 86_400_000).toISOString().slice(0, 10);
    await spending.saveInferredDay(date, 'UTC', Array.from({ length: 5 }, (_, index) => ({
      occurredAt: `${date}T08:00:00.000Z`, merchant: `Merchant ${index}`, itemSummary: `Generated ${day}-${index}`,
      amount: 10 + day + index, currency: 'CNY', category: 'other', channel: 'generated', evidenceId: null, evidenceExcerpt: '',
    })));
    await browsing.replaceDayAnalysis(date, 'UTC', Array.from({ length: 6 }, (_, index) => ({
      capturedAt: `${date}T09:00:00.000Z`, platform: 'macos', deviceId: 'generated', appId: `browser-${index % 2}`,
      appName: `Browser ${index % 2}`, kind: 'article', title: `Generated article ${day}-${index}`, summary: 'Generated browsing summary',
      url: `https://example.test/${day}/${index}`, topic: `topic-${index % 3}`, evidenceId: null, source: 'heuristic',
    })), { headline: 'Generated', summary: 'Generated digest', topTopics: ['topic-0'] });
  }
  const spendingStarted = performance.now();
  const spendingSummary = await spending.getSummary('2026-10-01', '2026-12-29', 'UTC');
  const spendingMs = performance.now() - spendingStarted;
  assert.equal(spendingSummary.entries.length, 450);
  assert.equal(spendingSummary.totalsByCurrency[0]?.count, 450);
  assert.ok(spendingMs < 30, `spending summary took ${spendingMs.toFixed(2)}ms`);
  const browsingStarted = performance.now();
  const browsingSummary = await browsing.getSummary('2026-10-01', '2026-12-29', 'UTC');
  const browsingMs = performance.now() - browsingStarted;
  assert.equal(browsingSummary.totalItems, 500);
  assert.equal(browsingSummary.byKind.article, 500);
  assert.ok(browsingMs < 30, `browsing summary took ${browsingMs.toFixed(2)}ms`);

  const novemberBefore = (await app.inject('/api/climate-map/month?year=2026&month=11&tz=UTC')).json() as ClimateMonthResponse;
  const beforeCount = novemberBefore.days.find(day => day.date === '2026-11-15')!.evidenceCount;
  const newCaptureId = randomUUID();
  await store.ingest({
    id: newCaptureId, deviceId: 'new-device', deviceName: 'Generated new device', platform: 'macos', source: 'note',
    capturedAt: '2026-11-15T12:00:00.000Z', durationMs: 0, windowTitle: 'New materialized capture', ocrText: 'New capture body',
    privacy: { collection: 'content', excluded: false },
  });
  const newMemoryId = randomUUID();
  insertMemoryRow(store.db, newMemoryId, '2026-11-15T13:00:00.000Z', {
    id: newMemoryId, title: 'New materialized memory', statement: 'New memory body', status: 'published', tier: 'episode', kind: 'episodic',
    eventTime: { start: '2026-11-15T13:00:00.000Z', basis: 'occurred' }, evidence: [],
  } as any);
  const removedId = legacyId(1, 1);
  assert.equal(store.delete(removedId).deleted, 1);
  const incremental = dailyRows(store.db);
  rebuildAllDailyEvidenceStats(store.db);
  assert.deepEqual(dailyRows(store.db), incremental, 'incremental capture/memory/delete maintenance exactly equals full recomputation');

  const novemberAfter = (await app.inject('/api/climate-map/month?year=2026&month=11&tz=UTC')).json() as ClimateMonthResponse;
  assert.equal(novemberAfter.days.find(day => day.date === '2026-11-15')!.evidenceCount, beforeCount + 2);
  assert.equal((await plugin.store.countEvidenceByDate('2026-10-01', '2026-10-01', 'UTC', ALL_ON)).get('2026-10-01')! > 0, true);

  t.diagnostic(`materialized daily journey ${JSON.stringify({
    items: ITEM_COUNT,
    memories: MEMORY_COUNT,
    migrationMs: Number(migrationMs.toFixed(2)),
    coldMonths: Object.fromEntries(Object.entries(coldMonths).map(([key, value]) => [key, Number(value.toFixed(2))])),
    spendingMs: Number(spendingMs.toFixed(2)),
    browsingMs: Number(browsingMs.toFixed(2)),
  })}`);
});
