import type { DatabaseSync } from 'node:sqlite';
import { BROWSING_FOOTPRINT_PLUGIN_ID } from '@mote/shared/browsing-footprint';
import { CLIMATE_MAP_BUILD_ID, CLIMATE_MAP_PLUGIN_ID } from '@mote/shared/climate-map';
import { SPENDING_LEDGER_PLUGIN_ID } from '@mote/shared/spending-ledger';
import { TIME_ALLOCATION_PLUGIN_ID } from '@mote/shared/time-allocation';
import type { PluginCenter } from '../plugin-center.js';
import { PluginStorageEngine } from './plugin-storage.js';

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** One-time, idempotent host-side migration moving legacy insight plugin SQLite
 * tables (`climate_map_days`, `climate_map_settings`, `plugin_browsing_footprint_*`,
 * `plugin_spending_ledger_*`, `plugin_time_allocation_*`) into isolated `plugin_kv`
 * and `PluginCenter` build configuration, then dropping the legacy tables. */
export function migrateLegacyInsightTables(db: DatabaseSync, pluginCenter?: Pick<PluginCenter, 'seedBundledConfigurationIfUnset'>): void {
  const legacyTables = [
    'climate_map_days',
    'climate_map_settings',
    'plugin_browsing_footprint_items',
    'plugin_browsing_footprint_digests',
    'plugin_spending_ledger_entries',
    'plugin_spending_ledger_days',
    'plugin_time_allocation_days',
    'plugin_time_allocation_overrides',
  ];
  if (!legacyTables.some(name => hasTable(db, name))) return;

  new PluginStorageEngine(db).ensureSchema();
  const insertKv = db.prepare(`
    INSERT OR IGNORE INTO plugin_kv (plugin_id, namespace, key, value_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const now = new Date().toISOString();
  const ownTx = !db.isTransaction;
  if (ownTx) db.exec('BEGIN IMMEDIATE');
  try {
    if (hasTable(db, 'climate_map_days')) {
      const rows = db.prepare('SELECT * FROM climate_map_days').all() as Record<string, unknown>[];
      for (const row of rows) {
        const date = String(row.date ?? '');
        if (!date) continue;
        const payload = {
          date,
          weather: String(row.weather ?? 'blank'),
          keyword: String(row.keyword ?? ''),
          energy: row.energy === null || row.energy === undefined ? null : Number(row.energy),
          pressure: row.pressure === null || row.pressure === undefined ? null : Number(row.pressure),
          summary: String(row.summary ?? ''),
          highlight: row.highlight ? String(row.highlight) : null,
          ownerNote: String(row.owner_note ?? ''),
          source: String(row.source ?? 'empty'),
          activityMix: safeJson(row.activity_mix_json, {}),
          activities: safeJson(row.activities_json, []),
          analyzedAt: row.analyzed_at ? String(row.analyzed_at) : null,
          updatedAt: String(row.updated_at ?? now),
        };
        insertKv.run(CLIMATE_MAP_PLUGIN_ID, 'days', date, JSON.stringify(payload), payload.updatedAt);
      }
      db.exec('DROP TABLE climate_map_days');
    }

    if (hasTable(db, 'climate_map_settings')) {
      const row = db.prepare('SELECT json FROM climate_map_settings WHERE id = 1').get() as { json?: string } | undefined;
      if (row?.json) {
        const parsed = safeJson<{
          honestBlank?: boolean;
          timeZone?: string;
          sources?: Partial<Record<'notes' | 'chat' | 'calendar' | 'recordings' | 'captures' | 'memories', boolean>>;
        }>(row.json, {});
        const patch: Record<string, string | number | boolean> = {};
        if (typeof parsed.honestBlank === 'boolean') patch.honestBlank = parsed.honestBlank;
        if (typeof parsed.sources?.notes === 'boolean') patch.sourceNotes = parsed.sources.notes;
        if (typeof parsed.sources?.chat === 'boolean') patch.sourceChat = parsed.sources.chat;
        if (typeof parsed.sources?.calendar === 'boolean') patch.sourceCalendar = parsed.sources.calendar;
        if (typeof parsed.sources?.recordings === 'boolean') patch.sourceRecordings = parsed.sources.recordings;
        if (typeof parsed.sources?.captures === 'boolean') patch.sourceCaptures = parsed.sources.captures;
        if (typeof parsed.sources?.memories === 'boolean') patch.sourceMemories = parsed.sources.memories;
        if (Object.keys(patch).length) {
          pluginCenter?.seedBundledConfigurationIfUnset(CLIMATE_MAP_BUILD_ID, patch);
        }
        if (typeof parsed.timeZone === 'string' && parsed.timeZone.trim()) {
          insertKv.run(CLIMATE_MAP_PLUGIN_ID, 'meta', 'timeZone', JSON.stringify(parsed.timeZone.trim()), now);
        }
      }
      db.exec('DROP TABLE climate_map_settings');
    }

    if (hasTable(db, 'plugin_browsing_footprint_items')) {
      const rows = db.prepare('SELECT * FROM plugin_browsing_footprint_items').all() as Record<string, unknown>[];
      for (const row of rows) {
        const id = String(row.id ?? '');
        const date = String(row.date ?? '');
        if (!id || !date) continue;
        const payload = {
          id,
          date,
          capturedAt: String(row.captured_at ?? now),
          platform: String(row.platform ?? ''),
          deviceId: String(row.device_id ?? ''),
          appId: String(row.app_id ?? ''),
          appName: String(row.app_name ?? ''),
          kind: String(row.kind ?? 'other'),
          title: String(row.title ?? ''),
          summary: String(row.summary ?? ''),
          url: row.url ? String(row.url) : null,
          topic: String(row.topic ?? ''),
          evidenceId: row.evidence_id ? String(row.evidence_id) : null,
          source: row.source === 'heuristic' ? 'heuristic' : 'inferred',
          createdAt: String(row.created_at ?? now),
          updatedAt: String(row.updated_at ?? now),
        };
        insertKv.run(BROWSING_FOOTPRINT_PLUGIN_ID, 'items', `${date}/${id}`, JSON.stringify(payload), payload.updatedAt);
        insertKv.run(BROWSING_FOOTPRINT_PLUGIN_ID, 'item_index', id, JSON.stringify(date), payload.updatedAt);
      }
      db.exec('DROP TABLE plugin_browsing_footprint_items');
    }

    if (hasTable(db, 'plugin_browsing_footprint_digests')) {
      const rows = db.prepare('SELECT * FROM plugin_browsing_footprint_digests').all() as Record<string, unknown>[];
      for (const row of rows) {
        const date = String(row.date ?? '');
        if (!date) continue;
        const payload = {
          date,
          timeZone: String(row.time_zone ?? 'UTC'),
          headline: String(row.headline ?? ''),
          summary: String(row.summary ?? ''),
          topTopics: safeJson<string[]>(row.top_topics_json, []),
          analyzedAt: row.analyzed_at ? String(row.analyzed_at) : null,
          updatedAt: String(row.updated_at ?? now),
        };
        insertKv.run(BROWSING_FOOTPRINT_PLUGIN_ID, 'digests', date, JSON.stringify(payload), payload.updatedAt);
      }
      db.exec('DROP TABLE plugin_browsing_footprint_digests');
    }

    if (hasTable(db, 'plugin_spending_ledger_entries')) {
      const rows = db.prepare('SELECT * FROM plugin_spending_ledger_entries').all() as Record<string, unknown>[];
      for (const row of rows) {
        const id = String(row.id ?? '');
        const date = String(row.date ?? '');
        if (!id || !date) continue;
        const payload = {
          id,
          date,
          occurredAt: String(row.occurred_at ?? `${date}T12:00:00.000Z`),
          merchant: String(row.merchant ?? ''),
          itemSummary: String(row.item_summary ?? ''),
          amount: Number(row.amount ?? 0),
          currency: String(row.currency ?? 'CNY'),
          category: String(row.category ?? 'other'),
          channel: String(row.channel ?? ''),
          status: String(row.status ?? 'detected'),
          evidenceId: row.evidence_id ? String(row.evidence_id) : null,
          evidenceExcerpt: String(row.evidence_excerpt ?? ''),
          source: row.source === 'owner' ? 'owner' : 'inferred',
          ownerNote: String(row.owner_note ?? ''),
          createdAt: String(row.created_at ?? now),
          updatedAt: String(row.updated_at ?? now),
        };
        insertKv.run(SPENDING_LEDGER_PLUGIN_ID, 'entries', `${date}/${id}`, JSON.stringify(payload), payload.updatedAt);
        insertKv.run(SPENDING_LEDGER_PLUGIN_ID, 'entry_index', id, JSON.stringify(date), payload.updatedAt);
      }
      db.exec('DROP TABLE plugin_spending_ledger_entries');
    }

    if (hasTable(db, 'plugin_spending_ledger_days')) {
      const rows = db.prepare('SELECT * FROM plugin_spending_ledger_days').all() as Record<string, unknown>[];
      for (const row of rows) {
        const date = String(row.date ?? '');
        if (!date) continue;
        const payload = {
          date,
          timeZone: String(row.time_zone ?? 'UTC'),
          analyzedAt: row.analyzed_at ? String(row.analyzed_at) : null,
          updatedAt: String(row.updated_at ?? now),
        };
        insertKv.run(SPENDING_LEDGER_PLUGIN_ID, 'days', date, JSON.stringify(payload), payload.updatedAt);
      }
      db.exec('DROP TABLE plugin_spending_ledger_days');
    }

    if (hasTable(db, 'plugin_time_allocation_days')) {
      const rows = db.prepare('SELECT * FROM plugin_time_allocation_days').all() as Record<string, unknown>[];
      for (const row of rows) {
        const date = String(row.date ?? '');
        if (!date) continue;
        const payload = {
          date,
          timeZone: String(row.time_zone ?? 'UTC'),
          totalMeasuredMs: Number(row.total_measured_ms ?? 0),
          mediaPlaybackMs: Number(row.media_ms ?? 0),
          categories: safeJson(row.categories_json, {}),
          apps: safeJson(row.apps_json, []),
          summary: String(row.summary ?? ''),
          focusInsight: String(row.focus_insight ?? ''),
          source: row.source === 'inferred' ? 'inferred' : 'measured',
          analyzedAt: row.analyzed_at ? String(row.analyzed_at) : null,
          updatedAt: String(row.updated_at ?? now),
        };
        insertKv.run(TIME_ALLOCATION_PLUGIN_ID, 'days', date, JSON.stringify(payload), payload.updatedAt);
      }
      db.exec('DROP TABLE plugin_time_allocation_days');
    }

    if (hasTable(db, 'plugin_time_allocation_overrides')) {
      const rows = db.prepare('SELECT * FROM plugin_time_allocation_overrides').all() as Record<string, unknown>[];
      for (const row of rows) {
        const appId = String(row.app_id ?? '');
        if (!appId) continue;
        const payload = {
          appId,
          category: String(row.category ?? 'other'),
          updatedAt: String(row.updated_at ?? now),
        };
        insertKv.run(TIME_ALLOCATION_PLUGIN_ID, 'overrides', appId, JSON.stringify(payload), payload.updatedAt);
      }
      db.exec('DROP TABLE plugin_time_allocation_overrides');
    }

    if (ownTx) db.exec('COMMIT');
  } catch (error) {
    if (ownTx && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
