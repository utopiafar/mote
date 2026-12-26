import {visibleCaptureSql} from '../src/file-access.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {openTestStore} from './helpers/pg-test-harness.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import type {PgDatabase} from '../src/pg-database.js';
import Fastify from 'fastify';
import { Context } from '@deepseek-ai/cordis';
import { FeatureRoutes } from '../src/features/index.js';
import { FactStreamReader } from '../src/fact-stream.js';
import {insertMemoryRow} from '../src/memory-storage-schema.js';
import {readDailyEvidenceStats} from '../src/daily-evidence-stats.js';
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

// Epoch 8 rejects legacy vaults. Exercise the denormalized fields on a populated
// native store, preserving historical privacy, activity and document shapes.
async function seedRows(db: PgDatabase) {
  const captures = [], memories = [];
  const sources = ['note', 'screen', 'message', 'file', 'calendar', 'notification'];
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
    captures.push({id,kind:'capture',source_id:provenance?.sourceId,device_id:payload.deviceId,revision:'1',
      fingerprint:'fp-'+index,title:payload.windowTitle,body_text:payload.ocrText,
      mime:source === 'file' && index % 7 === 0 ? 'audio/ogg' : null,observed_at:at,occurred_at:at,
      context_at:at,context_end:at,event_time_basis:'observed',payload_json:payload,created_at:at,updated_at:at,
      capture_source:source,provenance_source_id:provenance?.sourceId,content_role:provenance?.document.contentRole,
      privacy_excluded:payload.privacy.excluded,privacy_collection:payload.privacy.collection});
    if (captures.length === 100) {
      const columns = Object.keys(captures[0]!).join(',');
      await db.run(`INSERT INTO items(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::items,$1)`,
        [JSON.stringify(captures.splice(0))]);
    }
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
    memories.push({id,created_at:at,json:memory,sort_at:Date.parse(at),event_start:at,event_end:at,event_time_basis:'occurred',
      status,tier:memory.tier,kind:memory.kind,superseded_by:memory.supersededBy,valid_from:memory.validFrom,valid_until:memory.validUntil});
  }
  const columns = Object.keys(memories[0]!).join(',');
  await db.run(`INSERT INTO memories(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::memories,$1)`,[JSON.stringify(memories)]);
}

async function jsonDigest(db: PgDatabase) {
  const hash = createHash('sha256');
  for (const row of await db.all<{id:string,body:string}>(`SELECT id,payload_json::text body FROM items
    UNION ALL SELECT id,json::text FROM memories ORDER BY id`)) hash.update(row.id).update(row.body);
  return hash.digest('hex');
}

async function checkFields(db: PgDatabase) {
  const items = await db.get(`SELECT count(*) n, count(*) FILTER(WHERE
    capture_source IS DISTINCT FROM payload_json->>'source'
    OR provenance_source_id IS DISTINCT FROM payload_json#>>'{provenance,sourceId}'
    OR content_role IS DISTINCT FROM payload_json#>>'{provenance,document,contentRole}'
    OR privacy_collection IS DISTINCT FROM payload_json#>>'{privacy,collection}'
    OR privacy_excluded IS DISTINCT FROM coalesce((payload_json#>>'{privacy,excluded}')::boolean,false)) bad FROM items`);
  const memories = await db.get(`SELECT count(*) n, count(*) FILTER(WHERE status IS DISTINCT FROM json->>'status'
    OR superseded_by IS DISTINCT FROM json->>'supersededBy' OR valid_from IS DISTINCT FROM (json->>'validFrom')::timestamptz
    OR valid_until IS DISTINCT FROM (json->>'validUntil')::timestamptz OR tier IS DISTINCT FROM json->>'tier'
    OR kind IS DISTINCT FROM json->>'kind') bad FROM memories`);
  assert.deepEqual(items,{n:ITEM_COUNT,bad:0});
  assert.deepEqual(memories,{n:MEMORY_COUNT,bad:0});
}

// The former trigger/rebuild comparison is now a full recomputation from
// canonical JSON against the live, column-based aggregate for every dimension.
async function checkDaily(db: PgDatabase) {
  const actual = await readDailyEvidenceStats(db,'2026-10-01','2026-12-31','UTC');
  const expected = await db.all(`SELECT day_key AS "dateKey",kind AS "recordKind",source AS "sourceKind",origin AS "sourceId",
    role AS "contentRole",mime,basis,count(*) AS count FROM (
      SELECT left(payload_json->>'capturedAt',10) AS day_key,'capture' kind,payload_json->>'source' source,
        coalesce(payload_json#>>'{provenance,sourceId}','device:'||(payload_json->>'deviceId')) origin,
        coalesce(payload_json#>>'{provenance,document,contentRole}','') role,coalesce(mime,'') mime,event_time_basis basis
      FROM items WHERE deleted_at IS NULL AND NOT (payload_json#>>'{privacy,excluded}')::boolean
        AND payload_json->>'source' NOT IN ('activity','device_event')
      UNION ALL SELECT left(json#>>'{eventTime,start}',10),'memory','memory','','','','occurred'
      FROM memories WHERE json->>'status'='published' AND json->>'supersededBy' IS NULL
    ) grouped WHERE day_key BETWEEN '2026-10-01' AND '2026-12-31' GROUP BY 1,2,3,4,5,6,7 ORDER BY 1,2,3,4,5,6,7`);
  assert.ok(actual.some(row=>row.recordKind==='capture'));
  assert.deepEqual(actual,expected);
}

test('large JSONB materialization, indexed hot queries and exact multi-month daily-projection journey', {timeout:120_000}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-perf-p2-materialized-'));
  const store = await openTestStore(directory);
  const {db}=store;
  t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  await seedRows(db);
  await checkFields(db);
  assert.ok(Number((await db.get('SELECT min(length(payload_json::text)) n FROM items'))!.n)>=10_000);
  const beforeDigest = await jsonDigest(db);
  const migrationStarted = performance.now();
  for (let pass=0;pass<2;pass++){
    await installPgEpoch8Schema(db);
    assert.equal(await jsonDigest(db),beforeDigest,'reinstallation preserves canonical JSONB bytes');
    await checkFields(db);
  }
  const migrationMs = performance.now()-migrationStarted;
  assert.equal((await db.get("SELECT count(*) n FROM pg_trigger WHERE NOT tgisinternal AND pg_get_triggerdef(oid) LIKE '%daily_evidence_stats%'"))!.n,0);
  await checkDaily(db);
  await db.exec('ANALYZE items; ANALYZE memories');
  const app = Fastify();
  const root = new Context();
  const routes = new FeatureRoutes(root, app);
  const plugin = createClimateMapPlugin({ store, owner: () => {}, isModelConfigured: () => false, defaultTimeZone: () => 'UTC' });
  const storageContext = new Context();
  const pluginStorage = new MotePluginStorageService(storageContext, store.db);
  const context = createMoteContextPort({ db: store.db, facts: new FactStreamReader(store), defaultTimeZone: () => 'UTC' });
  t.after(async () => {
    await plugin.close();
    await routes.close();
    await app.close();
    await root.fiber.dispose();
    await storageContext.fiber.dispose();
  });
  await routes.install(plugin.route);
  await plugin.build.enable();
  await app.ready();

  const reads = t.mock.method(db, 'all');
  async function plan(match:string) {
    const call=reads.mock.calls.find(({arguments:[sql]})=>sql.includes(match)&&!sql.startsWith('EXPLAIN'));
    assert.ok(call,'missing query '+match);
    const [sql,params]=call.arguments;
    // Authorization inspects reference layers and attachment grants. The
    // fact stream may consult 'kind' only for a row without a capture source.
    const selection=sql.replaceAll(visibleCaptureSql(db),'')
      .replace("coalesce(i.capture_source,i.payload_json->>'kind',","coalesce(i.capture_source,");
    assert.doesNotMatch(selection,/json_extract|payload_json\s*(?:->|#>)|\bjson\s*(?:->|#>)/i);
    return (await db.all('EXPLAIN (ANALYZE, BUFFERS) '+sql,params)).map(row=>row['QUERY PLAN']).join('\n');
  }
  const visible = await context.queryVisibleCaptures({ after: '2026-11-01T00:00:00.000Z', before: '2026-12-01T00:00:00.000Z', includeText: false, limit: 100_000 });
  assert.ok(visible.length > 0);

  const historical = await context.queryHistoricalMemories({ after: '2026-11-01T00:00:00.000Z', before: '2026-12-01T00:00:00.000Z', limit: 50_000 });
  assert.ok(historical.length > 0);

  const spending = new SpendingLedgerStore(pluginStorage.scope('mote.spending-ledger'), context);
  const browsing = new BrowsingFootprintStore(pluginStorage.scope('mote.browsing-footprint'), context);
  const spendingFacts = await spending.gatherDayFacts('2026-11-15', 'UTC');
  const browsingFacts = await browsing.gatherDayFacts('2026-11-15', 'UTC');
  assert.ok(spendingFacts.length > 0);
  assert.ok(browsingFacts.length > 0);

  const coldMonths: Record<string, number> = {};
  for (const month of [10, 11, 12]) {
    const started = performance.now();
    const response = await app.inject(`/api/climate-map/month?year=2026&month=${month}&tz=UTC`);
    const elapsed = performance.now() - started;
    assert.equal(response.statusCode, 200, response.body);
    coldMonths[`2026-${month}`] = elapsed;
    assert.ok(elapsed < 20, `cold month 2026-${month} took ${elapsed.toFixed(2)}ms`);
  }
  // Give the full month a selective range in a longer archive.
  await db.exec(`INSERT INTO items(id,kind,fingerprint,occurred_at,context_at,context_end)
      SELECT 'old-'||i,'capture','old-'||i,at,at,at FROM generate_series(1,18000) i,
      LATERAL (SELECT '2023-01-01'::timestamptz+i*interval '1 hour' AS at) t;
    INSERT INTO memories(id,status,sort_at) SELECT 'old-'||i,'stale',i FROM generate_series(1,18000) i;
    ANALYZE items; ANALYZE memories;`);
  assert.match(await plan('i.capture_source source'), /Index .*items_context/);
  assert.match(await plan('valid_until IS NULL OR valid_until>$1'), /Index .*memories_(status|recent|event_window|validity)/);
  assert.match(await plan('capture FROM items i'), /Index .*items_/);
  const dailyPlan = await plan('WITH bounds AS');
  assert.match(dailyPlan,/Index .*items_(context|device_time)/);
  assert.match(dailyPlan,/Index Cond: .*context_at >= .*context_at </);
  assert.match(dailyPlan,/Index .*memories_(status|tier_kind)/);
  assert.match(dailyPlan,/Index Cond: .*status = 'published'/);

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
  await insertMemoryRow(store.db, newMemoryId, '2026-11-15T13:00:00.000Z', {
    id: newMemoryId, title: 'New materialized memory', statement: 'New memory body', status: 'published', tier: 'episode', kind: 'episodic',
    eventTime: { start: '2026-11-15T13:00:00.000Z', basis: 'occurred' }, evidence: [],
  } as any);
  const removedId = legacyId(1, 1);
  assert.equal((await store.delete(removedId)).deleted,1);
  await checkDaily(db);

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
