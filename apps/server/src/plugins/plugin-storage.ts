import type {PgDatabase} from '../pg-database.js';
import {PgParams} from '../pg-evidence.js';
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
 * Only JSON values cross the plugin boundary. */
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

function buildRangeClauses(pluginId:string,options:PluginStorageListOptions){
  const p=new PgParams();
  const clauses=['plugin_id='+p.bind(pluginId),'namespace='+p.bind(normalizeNamespace(options.namespace))];
  if(options.prefix)clauses.push(`starts_with(key,${p.bind(options.prefix)})`);
  for(const [name,operator] of [['gte','>='],['gt','>'],['lte','<='],['lt','<']] as const){
    if(options[name]!==undefined)clauses.push(`key ${operator} ${p.bind(options[name])}`);
  }
  return {where:clauses.join(' AND '),p};
}

export class PluginStorageEngine {
  constructor(private readonly db:PgDatabase){}
  scope(rawPluginId:string):PluginStorageScope {
    const pluginId=normalizePluginId(rawPluginId),db=this.db;
    const identity=(key:string,namespace?:string)=>[pluginId,normalizeNamespace(namespace),normalizeKey(key)];
    return Object.freeze<PluginStorageScope>({
      async get<T>(key:string,namespace?:string){
        const row=await db.get<{value_json:T}>('SELECT value_json FROM plugin_kv WHERE plugin_id=$1 AND namespace=$2 AND key=$3',
          identity(key,namespace));
        return row?.value_json??null;
      },
      async set(key,value,namespace){
        await db.run(`INSERT INTO plugin_kv(plugin_id,namespace,key,value_json) VALUES($1,$2,$3,$4)
          ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json,updated_at=clock_timestamp()`,
          [...identity(key,namespace),encodeValue(value)]);
      },
      async delete(key,namespace){
        return (await db.run('DELETE FROM plugin_kv WHERE plugin_id=$1 AND namespace=$2 AND key=$3',identity(key,namespace))).changes>0;
      },
      async list<T>(options:PluginStorageListOptions={}){
        const {where,p}=buildRangeClauses(pluginId,options);
        const limit=Math.max(1,Math.min(MAX_LIST_LIMIT,options.limit??DEFAULT_LIST_LIMIT));
        const rows=await db.all<{key:string;value_json:T;updated_at:Date}>(`SELECT key,value_json,updated_at FROM plugin_kv
          WHERE ${where} ORDER BY key ${options.reverse?'DESC':'ASC'} LIMIT ${p.bind(limit)}`,p.values);
        return rows.map(row=>({key:row.key,value:row.value_json,updatedAt:row.updated_at.toISOString()}));
      },
      async deleteRange(options){
        const {where,p}=buildRangeClauses(pluginId,options);
        return (await db.run(`DELETE FROM plugin_kv WHERE ${where}`,p.values)).changes;
      },
      async clear(namespace){
        return (await db.run('DELETE FROM plugin_kv WHERE plugin_id=$1 AND ($2::text IS NULL OR namespace=$2)',
          [pluginId,namespace===undefined?null:normalizeNamespace(namespace)])).changes;
      },
      async batch(ops){
        if(!ops.length)return;
        // Preserve last-write-wins within a batch, validate even superseded
        // values, and execute both sets of mutations as one atomic statement.
        const entries=new Map<string,{namespace:string;key:string;value?:string}>();
        for(const op of ops){
          const namespace=normalizeNamespace(op.namespace),key=normalizeKey(op.key);
          entries.set(JSON.stringify([namespace,key]),{namespace,key,value:op.type==='set'?encodeValue(op.value):undefined});
        }
        await db.run(`WITH changes AS MATERIALIZED (
          SELECT * FROM jsonb_to_recordset($2::jsonb) r(namespace text,key text,value text)
        ), removed AS (
          DELETE FROM plugin_kv k USING changes c WHERE k.plugin_id=$1 AND k.namespace=c.namespace AND k.key=c.key AND c.value IS NULL
        ) INSERT INTO plugin_kv(plugin_id,namespace,key,value_json)
          SELECT $1,namespace,key,value::jsonb FROM changes WHERE value IS NOT NULL ORDER BY namespace,key
          ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`,
          [pluginId,JSON.stringify([...entries.values()])]);
      },
    });
  }
}

/** Cordis host service exposing isolated async storage scopes to plugins.
 * Never exposes the underlying PostgreSQL connection. */
export class MotePluginStorageService extends Service {
  private readonly engine: PluginStorageEngine;

  constructor(ctx: Context, db: PgDatabase) {
    super(ctx, 'moteStorage');
    this.engine = new PluginStorageEngine(db);
  }

  scope(pluginId: string): PluginStorageScope {
    return this.engine.scope(pluginId);
  }
}
