import { BROWSING_FOOTPRINT_PLUGIN_ID } from '@mote/shared/browsing-footprint';
import { BrowsingFootprintStore } from '../src/plugins/browsing-footprint/store.js';
import { createMoteContextPort } from '../src/plugins/plugin-context-service.js';
import { PluginStorageEngine } from '../src/plugins/plugin-storage.js';
import { FactStreamReader } from '../src/fact-stream.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CLIMATE_MAP_BUILD_ID } from '@mote/shared/climate-map';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/configuration.js';
import { EvidenceStore } from '../src/evidence-store.js';

function makeConfig(dir: string, token: string): ConfigurationPlatformOptions {
  return {
    path: join(dir, 'mote.yaml'),
    privateCredential: { token, tokenPath: join(dir, 'owner-token') },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: dir, maxExportBytes: 1024 * 1024 },
      server: { host: '127.0.0.1', port: 0, profile: 'test', allowedOrigins: [] },
      execution: { insightIntervalHours: 0 },
      models: {
        deployment: { model: '', baseUrl: 'https://api.deepseek.com', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
        embedding: { model: '', baseUrl: '', apiKey: '' },
      },
      diagnostics: { level: 'silent' },
      connectors: { directory: join(dir, 'connectors') },
    },
  };
}

async function tableExists(store: EvidenceStore, name: string): Promise<boolean> {
  return Boolean(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname=$1", [name]));
}

// Epoch 8 never imports or drops a legacy vault on open. Exercise all
// eight old relations in an isolated SQLite archive, then independently
// verify the equivalent owner-visible data through native plugin storage.
test('a synthetic insight archive is refused repeatedly without migrating or disclosing its rows', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-insight-refusal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'mote.sqlite');
  const { DatabaseSync } = await import('node:sqlite');
  const legacy = new DatabaseSync(path);
  const now = '2026-12-10T08:00:00.000Z';
  try {
    legacy.exec(`
      CREATE TABLE climate_map_days (
        date TEXT PRIMARY KEY, weather TEXT NOT NULL, keyword TEXT NOT NULL, energy INTEGER, pressure INTEGER,
        summary TEXT NOT NULL, highlight TEXT, owner_note TEXT NOT NULL, source TEXT NOT NULL,
        activity_mix_json TEXT NOT NULL, activities_json TEXT NOT NULL, analyzed_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE climate_map_settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE plugin_browsing_footprint_items (
        id TEXT PRIMARY KEY, date TEXT NOT NULL, captured_at TEXT NOT NULL, platform TEXT NOT NULL, device_id TEXT NOT NULL,
        app_id TEXT NOT NULL, app_name TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
        url TEXT, topic TEXT NOT NULL, evidence_id TEXT, source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE plugin_browsing_footprint_digests (
        date TEXT PRIMARY KEY, time_zone TEXT NOT NULL, headline TEXT NOT NULL, summary TEXT NOT NULL,
        top_topics_json TEXT NOT NULL, analyzed_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE plugin_spending_ledger_entries (
        id TEXT PRIMARY KEY, date TEXT NOT NULL, occurred_at TEXT NOT NULL, merchant TEXT NOT NULL, item_summary TEXT NOT NULL,
        amount REAL NOT NULL, currency TEXT NOT NULL, category TEXT NOT NULL, channel TEXT NOT NULL, status TEXT NOT NULL,
        evidence_id TEXT, evidence_excerpt TEXT NOT NULL, source TEXT NOT NULL, owner_note TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE plugin_spending_ledger_days (date TEXT PRIMARY KEY, time_zone TEXT NOT NULL, analyzed_at TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE plugin_time_allocation_days (
        date TEXT PRIMARY KEY, time_zone TEXT NOT NULL, total_measured_ms INTEGER NOT NULL, media_ms INTEGER NOT NULL,
        categories_json TEXT NOT NULL, apps_json TEXT NOT NULL, summary TEXT NOT NULL, focus_insight TEXT NOT NULL,
        source TEXT NOT NULL, analyzed_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE plugin_time_allocation_overrides (app_id TEXT PRIMARY KEY, category TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);
    legacy.prepare(
      `INSERT INTO climate_map_days VALUES ('2026-12-08','flow','专注',88,35,'Legacy summary','Legacy highlight','Keep note','owner','{"create":70,"collab":10,"life":10,"chores":10}','[]',?,?)`,
    ).run(now, now);
    legacy.prepare(
      `INSERT INTO climate_map_settings VALUES (1, ?, ?)`,
    ).run(JSON.stringify({ honestBlank: false, timeZone: 'Asia/Tokyo', sources: { notes: true, chat: false, calendar: true, recordings: true, captures: true, memories: false } }), now);
    legacy.prepare(
      `INSERT INTO plugin_browsing_footprint_items VALUES ('bf_legacy1','2026-12-08',?,'macos','mac-1','com.apple.Safari','Safari','article','Legacy Article','Body','https://example.com','tech',NULL,'heuristic',?,?)`,
    ).run(now, now, now);
    legacy.prepare(
      `INSERT INTO plugin_browsing_footprint_digests VALUES ('2026-12-08','UTC','Legacy headline','Digest','["tech"]',?,?)`,
    ).run(now, now);
    legacy.prepare(
      `INSERT INTO plugin_spending_ledger_entries VALUES ('sp_legacy1','2026-12-08',?,'Legacy Cafe','Coffee',32.5,'CNY','dining','manual','confirmed',NULL,'','owner','',?,?)`,
    ).run(now, now, now);
    legacy.prepare(
      `INSERT INTO plugin_time_allocation_overrides VALUES ('com.legacy.ide','work',?)`,
    ).run(now);
  } finally { legacy.close(); }
  const original = readFileSync(path);
  assert.ok(original.includes('Keep note'));
  for (let i = 0; i < 2; i++) {
    await assert.rejects(EvidenceStore.open(dir, { databaseUrl: '' }), (error: any) => {
      assert.equal(error.code, 'MOTE_EPOCH8_SQLITE_ARCHIVE_REQUIRED');
      assert.equal(error.statusCode, 409);
      assert.doesNotMatch(String(error), /Keep note|Legacy Article|Legacy Cafe/);
      return true;
    });
    assert.deepEqual(readFileSync(path), original);
  }
});

test('native plugin records and PluginCenter settings survive two reopens without creating legacy insight tables', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-insight-reopen-'));
  const token = 'generated-insight-owner-' + randomUUID();
  const headers = { authorization: 'Bearer ' + token };
  const setup = await buildApp(makeConfig(dir, token), { backgroundWorker: false });
  let running = setup;
  t.after(async () => { await running.app.close(); rmSync(dir, { recursive: true, force: true }); });
  const date = '2026-12-08';
  const seed = async (url: string, payload: object, method: 'PUT'|'POST' = 'PUT') => {
    const response = await setup.app.inject({ method, url, headers, payload });
    assert.equal(response.statusCode, method === 'POST' ? 201 : 200, response.body);
  };
  await seed('/api/climate-map/settings', { honestBlank: false, timeZone: 'Asia/Tokyo', sources: { notes: true, chat: false, calendar: true, recordings: true, captures: true, memories: false } });
  await seed('/api/climate-map/day/' + date, { weather: 'flow', energy: 88, pressure: 35, ownerNote: 'Keep note', timeZone: 'Asia/Tokyo' });
  await seed('/api/plugins/spending-ledger/entries', { date, merchant: 'Legacy Cafe', amount: 32.5, currency: 'CNY', category: 'dining' }, 'POST');
  await seed('/api/plugins/time-allocation/overrides', { appId: 'com.legacy.ide', category: 'work' });
  const storage = new PluginStorageEngine(setup.store.db).scope(BROWSING_FOOTPRINT_PLUGIN_ID);
  const footprints = new BrowsingFootprintStore(storage, createMoteContextPort({ db: setup.store.db, facts: new FactStreamReader(setup.store) }));
  await footprints.replaceDayAnalysis(date, 'UTC', [{
    capturedAt: date + 'T08:00:00Z', platform: 'macos', deviceId: 'mac-1', appId: 'com.apple.Safari', appName: 'Safari',
    kind: 'article', title: 'Legacy Article', summary: 'Body', url: 'https://example.com', topic: 'tech', source: 'heuristic',
  }], { headline: 'Legacy headline', summary: 'Digest', topTopics: ['tech'] });
  await setup.app.close();

  const first = await buildApp(makeConfig(dir, token), { backgroundWorker: false });
  running = first;
  await first.app.ready();

  // None of the eight retired tables should exist in PostgreSQL
  for (const name of [
    'climate_map_days',
    'climate_map_settings',
    'plugin_browsing_footprint_items',
    'plugin_browsing_footprint_digests',
    'plugin_spending_ledger_entries',
    'plugin_spending_ledger_days',
    'plugin_time_allocation_days',
    'plugin_time_allocation_overrides',
  ]) {
    assert.equal(await tableExists(first.store, name), false, `legacy table ${name} must remain absent`);
  }

  // Persisted Climate Map day & settings are served via both legacy endpoint and PluginCenter
  const dayRes = await first.app.inject({ url: '/api/climate-map/day/2026-12-08?tz=UTC', headers });
  assert.equal(dayRes.statusCode, 200);
  assert.equal(dayRes.json().ownerNote, 'Keep note');
  assert.equal(dayRes.json().weather, 'flow');

  const settingsRes = await first.app.inject({ url: '/api/climate-map/settings', headers });
  assert.equal(settingsRes.statusCode, 200);
  const settings = settingsRes.json();
  assert.equal(settings.honestBlank, false);
  assert.equal(settings.timeZone, 'Asia/Tokyo');
  assert.equal(settings.sources.chat, false);
  assert.equal(settings.sources.memories, false);

  const buildRes = await first.app.inject({ url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`, headers });
  assert.equal(buildRes.json().configuration.honestBlank, false);
  assert.equal(buildRes.json().configuration.sourceChat, false);
  assert.equal(buildRes.json().configuration.sourceMemories, false);

  // Persisted Browsing / Spending / Time Allocation data are intact
  const browsingRes = await first.app.inject({ url: '/api/plugins/browsing-footprint/items?from=2026-12-08&to=2026-12-08', headers });
  assert.equal(browsingRes.json().items.length, 1);
  assert.equal(browsingRes.json().items[0].title, 'Legacy Article');

  const spendingRes = await first.app.inject({ url: '/api/plugins/spending-ledger/summary?from=2026-12-08&to=2026-12-08', headers });
  assert.equal(spendingRes.json().entries.length, 1);
  assert.equal(spendingRes.json().entries[0].merchant, 'Legacy Cafe');

  const timeRes = await first.app.inject({ url: '/api/plugins/time-allocation/summary?from=2026-12-08&to=2026-12-08', headers });
  assert.ok(timeRes.json().overrides.some((o: { appId: string; category: string }) => o.appId === 'com.legacy.ide' && o.category === 'work'));

  // PUT /api/climate-map/settings updates PluginCenter config directly without recreating climate_map_settings
  const putRes = await first.app.inject({
    method: 'PUT',
    url: '/api/climate-map/settings',
    headers,
    payload: { honestBlank: true, sources: { chat: true } },
  });
  assert.equal(putRes.statusCode, 200);
  assert.equal(putRes.json().honestBlank, true);
  assert.equal(putRes.json().sources.chat, true);
  assert.equal(await tableExists(first.store, 'climate_map_settings'), false, 'climate_map_settings must never be recreated');
  await first.app.close();

  // Second boot is idempotent and preserves the PUT /api/climate-map/settings update
  const second = await buildApp(makeConfig(dir, token), { backgroundWorker: false });
  await second.app.ready();
  running = second;
  const settingsAfter = (await second.app.inject({ url: '/api/climate-map/settings', headers })).json();
  assert.equal(settingsAfter.honestBlank, true);
  assert.equal(settingsAfter.sources.chat, true);
  assert.equal(settingsAfter.timeZone, 'Asia/Tokyo');
  assert.equal(await tableExists(second.store, 'climate_map_settings'), false);
});
