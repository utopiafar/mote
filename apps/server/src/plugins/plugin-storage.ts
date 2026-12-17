import type { DatabaseSync } from 'node:sqlite';
import { Context, Service } from '@deepseek-ai/cordis';
import { StoreError } from '../evidence-store.js';

export type PluginStorageOp =
  | { readonly type: 'set'; readonly key: string; readonly value: unknown; readonly namespace?: string }
  | { readonly type: 'delete'; readonly key: string; readonly namespace?: string };

export interface PluginStorageListOptions {
  readonly namespace?: string;
  readonly prefix?: string;
  readonly gte?: string;
  readonly lte?: string;
  readonly lt?: string;
  readonly gt?: string;
  readonly limit?: number;
  readonly reverse?: boolean;
}

export interface PluginStorageEntry<T = unknown> {
  readonly key: string;
  readonly value: T;
  readonly updatedAt: string;
}

/** Pure async, JSON-serializable, plugin-isolated key-value/document storage port.
 * Exposes zero SQLite handles so plugins remain portable across process boundaries. */
export interface PluginStorageScope {
  get<T = unknown>(key: string, namespace?: string): Promise<T | null>;
  set(key: string, value: unknown, namespace?: string): Promise<void>;
  delete(key: string, namespace?: string): Promise<boolean>;
  list<T = unknown>(options?: PluginStorageListOptions): Promise<PluginStorageEntry<T>[]>;
  deleteRange(options: Pick<PluginStorageListOptions, 'namespace' | 'prefix' | 'gte' | 'lte' | 'lt' | 'gt'>): Promise<number>;
  clear(namespace?: string): Promise<number>;
  batch(ops: readonly PluginStorageOp[]): Promise<void>;
}

const DEFAULT_NAMESPACE = 'default';
const MAX_KEY_LENGTH = 512;
const MAX_NAMESPACE_LENGTH = 128;
const MAX_VALUE_BYTES = 4 * 1024 * 1024;
const DEFAULT_LIST_LIMIT = 5000;
const MAX_LIST_LIMIT = 20000;

function normalizePluginId(pluginId: string): string {
  const trimmed = pluginId.trim();
  if (!trimmed || trimmed.length > 160) {
    throw new StoreError('Invalid plugin storage scope identifier', 400);
  }
  return trimmed;
}

function normalizeNamespace(namespace?: string): string {
  const value = (namespace ?? DEFAULT_NAMESPACE).trim();
  if (!value || value.length > MAX_NAMESPACE_LENGTH) {
    throw new StoreError('Invalid plugin storage namespace', 400);
  }
  return value;
}

function normalizeKey(key: string): string {
  if (typeof key !== 'string' || !key.length || key.length > MAX_KEY_LENGTH) {
    throw new StoreError('Invalid plugin storage key', 400);
  }
  return key;
}

function encodeValue(value: unknown): string {
  if (value === undefined) {
    throw new StoreError('Plugin storage value must be JSON-serializable (use delete() to remove a key)', 400);
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new StoreError('Plugin storage value must be JSON-serializable', 400);
  }
  if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > MAX_VALUE_BYTES) {
    throw new StoreError('Plugin storage value exceeds maximum size limit', 413);
  }
  return encoded;
}

function buildRangeClauses(
  pluginId: string,
  namespace: string,
  options: Pick<PluginStorageListOptions, 'prefix' | 'gte' | 'lte' | 'lt' | 'gt'>,
): { where: string; params: string[] } {
  const clauses = ['plugin_id = ?', 'namespace = ?'];
  const params = [pluginId, namespace];
  if (options.prefix !== undefined && options.prefix.length > 0) {
    clauses.push("key LIKE ? ESCAPE '\\'");
    params.push(options.prefix.replace(/[\\%_]/g, '\\$&') + '%');
  }
  if (options.gte !== undefined) {
    clauses.push('key >= ?');
    params.push(options.gte);
  }
  if (options.gt !== undefined) {
    clauses.push('key > ?');
    params.push(options.gt);
  }
  if (options.lte !== undefined) {
    clauses.push('key <= ?');
    params.push(options.lte);
  }
  if (options.lt !== undefined) {
    clauses.push('key < ?');
    params.push(options.lt);
  }
  return { where: clauses.join(' AND '), params };
}

/** SQLite-backed implementation of isolated plugin KV storage. */
export class PluginStorageEngine {
  private schemaReady = false;

  constructor(private readonly db: DatabaseSync) {}

  ensureSchema(): void {
    if (this.schemaReady) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_kv (
        plugin_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (plugin_id, namespace, key)
      );
    `);
    this.schemaReady = true;
  }

  scope(rawPluginId: string): PluginStorageScope {
    const pluginId = normalizePluginId(rawPluginId);
    const db = this.db;
    const ensure = () => this.ensureSchema();

    return Object.freeze<PluginStorageScope>({
      async get<T = unknown>(key: string, namespace?: string): Promise<T | null> {
        ensure();
        const row = db
          .prepare('SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND namespace = ? AND key = ?')
          .get(pluginId, normalizeNamespace(namespace), normalizeKey(key)) as { value_json: string } | undefined;
        if (!row) return null;
        return JSON.parse(row.value_json) as T;
      },

      async set(key: string, value: unknown, namespace?: string): Promise<void> {
        ensure();
        const now = new Date().toISOString();
        db.prepare(`
          INSERT INTO plugin_kv (plugin_id, namespace, key, value_json, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(plugin_id, namespace, key) DO UPDATE SET
            value_json = excluded.value_json,
            updated_at = excluded.updated_at
        `).run(pluginId, normalizeNamespace(namespace), normalizeKey(key), encodeValue(value), now);
      },

      async delete(key: string, namespace?: string): Promise<boolean> {
        ensure();
        const res = db
          .prepare('DELETE FROM plugin_kv WHERE plugin_id = ? AND namespace = ? AND key = ?')
          .run(pluginId, normalizeNamespace(namespace), normalizeKey(key));
        return Number(res.changes) > 0;
      },

      async list<T = unknown>(options: PluginStorageListOptions = {}): Promise<PluginStorageEntry<T>[]> {
        ensure();
        const ns = normalizeNamespace(options.namespace);
        const { where, params } = buildRangeClauses(pluginId, ns, options);
        const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, options.limit ?? DEFAULT_LIST_LIMIT));
        const order = options.reverse ? 'DESC' : 'ASC';
        const rows = db
          .prepare(`SELECT key, value_json, updated_at FROM plugin_kv WHERE ${where} ORDER BY key ${order} LIMIT ?`)
          .all(...params, limit) as Array<{ key: string; value_json: string; updated_at: string }>;
        return rows.map(row => ({
          key: row.key,
          value: JSON.parse(row.value_json) as T,
          updatedAt: row.updated_at,
        }));
      },

      async deleteRange(options): Promise<number> {
        ensure();
        const ns = normalizeNamespace(options.namespace);
        const { where, params } = buildRangeClauses(pluginId, ns, options);
        const res = db.prepare(`DELETE FROM plugin_kv WHERE ${where}`).run(...params);
        return Number(res.changes);
      },

      async clear(namespace?: string): Promise<number> {
        ensure();
        if (namespace !== undefined) {
          const res = db
            .prepare('DELETE FROM plugin_kv WHERE plugin_id = ? AND namespace = ?')
            .run(pluginId, normalizeNamespace(namespace));
          return Number(res.changes);
        }
        const res = db.prepare('DELETE FROM plugin_kv WHERE plugin_id = ?').run(pluginId);
        return Number(res.changes);
      },

      async batch(ops: readonly PluginStorageOp[]): Promise<void> {
        if (!ops.length) return;
        ensure();
        const now = new Date().toISOString();
        const own = !db.isTransaction;
        if (own) db.exec('BEGIN IMMEDIATE');
        try {
          const upsert = db.prepare(`
            INSERT INTO plugin_kv (plugin_id, namespace, key, value_json, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(plugin_id, namespace, key) DO UPDATE SET
              value_json = excluded.value_json,
              updated_at = excluded.updated_at
          `);
          const remove = db.prepare('DELETE FROM plugin_kv WHERE plugin_id = ? AND namespace = ? AND key = ?');
          for (const op of ops) {
            const ns = normalizeNamespace(op.namespace);
            const key = normalizeKey(op.key);
            if (op.type === 'set') {
              upsert.run(pluginId, ns, key, encodeValue(op.value), now);
            } else {
              remove.run(pluginId, ns, key);
            }
          }
          if (own) db.exec('COMMIT');
        } catch (error) {
          if (own && db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
      },
    });
  }
}

/** Cordis host service exposing isolated async storage scopes to plugins.
 * Never exposes the underlying SQLite connection. */
export class MotePluginStorageService extends Service {
  private readonly engine: PluginStorageEngine;

  constructor(ctx: Context, db: DatabaseSync) {
    super(ctx, 'moteStorage');
    this.engine = new PluginStorageEngine(db);
  }

  scope(pluginId: string): PluginStorageScope {
    return this.engine.scope(pluginId);
  }
}
