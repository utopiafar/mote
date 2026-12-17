import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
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

function tableExists(store: EvidenceStore, name: string): boolean {
  return Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

test('T2-2 legacy insight tables migrate once into plugin_kv and PluginCenter, drop legacy tables, and PUT /api/climate-map/settings never recreates climate_map_settings', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-t2-2-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = 'generated-t2-2-owner-' + randomUUID();
  const headers = { authorization: 'Bearer ' + token };

  // Seed legacy pre-T2-2 SQLite tables in the vault DB before booting Central
  const preStore = new EvidenceStore(dir);
  const now = '2026-12-10T08:00:00.000Z';
  preStore.db.exec(`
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
  preStore.db.prepare(
    `INSERT INTO climate_map_days VALUES ('2026-12-08','flow','专注',88,35,'Legacy summary','Legacy highlight','Keep note','owner','{"create":70,"collab":10,"life":10,"chores":10}','[]',?,?)`,
  ).run(now, now);
  preStore.db.prepare(
    `INSERT INTO climate_map_settings VALUES (1, ?, ?)`,
  ).run(JSON.stringify({ honestBlank: false, timeZone: 'Asia/Tokyo', sources: { notes: true, chat: false, calendar: true, recordings: true, captures: true, memories: false } }), now);
  preStore.db.prepare(
    `INSERT INTO plugin_browsing_footprint_items VALUES ('bf_legacy1','2026-12-08',?,'macos','mac-1','com.apple.Safari','Safari','article','Legacy Article','Body','https://example.com','tech',NULL,'heuristic',?,?)`,
  ).run(now, now, now);
  preStore.db.prepare(
    `INSERT INTO plugin_browsing_footprint_digests VALUES ('2026-12-08','UTC','Legacy headline','Digest','["tech"]',?,?)`,
  ).run(now, now);
  preStore.db.prepare(
    `INSERT INTO plugin_spending_ledger_entries VALUES ('sp_legacy1','2026-12-08',?,'Legacy Cafe','Coffee',32.5,'CNY','dining','manual','confirmed',NULL,'','owner','',?,?)`,
  ).run(now, now, now);
  preStore.db.prepare(
    `INSERT INTO plugin_time_allocation_overrides VALUES ('com.legacy.ide','work',?)`,
  ).run(now);
  preStore.close();

  const first = await buildApp(makeConfig(dir, token), { backgroundWorker: false });
  await first.app.ready();

  // All 8 legacy tables are dropped after migration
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
    assert.equal(tableExists(first.store, name), false, `legacy table ${name} must be dropped`);
  }

  // Migrated Climate Map day & settings are served via both legacy endpoint and PluginCenter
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

  // Migrated Browsing / Spending / Time Allocation data are intact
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
  assert.equal(tableExists(first.store, 'climate_map_settings'), false, 'climate_map_settings must never be recreated');
  await first.app.close();

  // Second boot is idempotent and preserves the PUT /api/climate-map/settings update
  const second = await buildApp(makeConfig(dir, token), { backgroundWorker: false });
  await second.app.ready();
  t.after(() => second.app.close());
  const settingsAfter = (await second.app.inject({ url: '/api/climate-map/settings', headers })).json();
  assert.equal(settingsAfter.honestBlank, true);
  assert.equal(settingsAfter.sources.chat, true);
  assert.equal(settingsAfter.timeZone, 'Asia/Tokyo');
  assert.equal(tableExists(second.store, 'climate_map_settings'), false);
});
