import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

/**
 * Unified MVP Storage Schema (Option C — Storage Grand Unification).
 *
 * Replaces 5 overlapping asset/document/artifact/search storage layers with
 * 4 core normalized tables + 1 unified FTS5 trigram index:
 *  - assets: single content-addressed binary store
 *  - items: unified documents (captures, files, notes, source items, materials)
 *  - item_artifacts: unified derived outputs (OCR, visual, ASR, summaries, context artifacts)
 *  - item_chunks: unified indexed chunks/segments
 *  - items_fts: single FTS5 trigram full-text search index across all kinds
 */
export const unifiedStorageSchemaInstallation={
  owner:'unified-storage',
  requires:[],
  install:installUnifiedStorageSchema,
} as const satisfies SchemaInstallation;

export function installUnifiedStorageSchema(db:DatabaseSync){
  db.exec(`
    CREATE TABLE IF NOT EXISTS assets(
      hash TEXT PRIMARY KEY,
      bytes INTEGER NOT NULL,
      parts INTEGER NOT NULL DEFAULT 1,
      format TEXT NOT NULL DEFAULT 'chunks',
      mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS items(
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      source_id TEXT,
      device_id TEXT,
      external_id TEXT,
      revision TEXT NOT NULL DEFAULT '1',
      title TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '',
      asset_hash TEXT,
      mime TEXT,
      occurred_at TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      embedding BLOB,
      index_status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS items_occurred ON items(occurred_at DESC,id DESC) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_kind_occurred ON items(kind,occurred_at DESC,id DESC) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_source_ext ON items(source_id,external_id) WHERE source_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_asset ON items(asset_hash) WHERE asset_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_kind_source ON items(kind,source_id,revision);
    CREATE INDEX IF NOT EXISTS items_archive_group_heads ON items(source_id,body_text) WHERE kind='source_archive_head';

    CREATE TABLE IF NOT EXISTS item_artifacts(
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      revision TEXT NOT NULL DEFAULT '1',
      content_text TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      current INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS item_artifacts_item ON item_artifacts(item_id,kind,current);
    CREATE INDEX IF NOT EXISTS item_artifacts_kind ON item_artifacts(kind,updated_at DESC);
    CREATE INDEX IF NOT EXISTS item_artifacts_kind_created ON item_artifacts(kind,created_at DESC);

    CREATE TABLE IF NOT EXISTS item_chunks(
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      start_offset INTEGER,
      end_offset INTEGER,
      text TEXT NOT NULL,
      embedding BLOB,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS item_chunks_item ON item_chunks(item_id,seq);

    CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
      item_id UNINDEXED,
      kind UNINDEXED,
      title,
      body,
      tokenize='trigram'
    );
  `);
}

export function ftsQuote(term:string):string{
  return '"'+term.replaceAll('"','""')+'"';
}

export function upsertItemFts(db:DatabaseSync,itemId:string,kind:string,title:string,body:string){
  db.prepare('DELETE FROM items_fts WHERE item_id=? AND kind=?').run(itemId,kind);
  if(title||body)db.prepare('INSERT INTO items_fts(item_id,kind,title,body) VALUES(?,?,?,?)').run(itemId,kind,title,body);
}

export function deleteItemFts(db:DatabaseSync,itemId:string,kind?:string){
  if(kind)db.prepare('DELETE FROM items_fts WHERE item_id=? AND kind=?').run(itemId,kind);
  else db.prepare('DELETE FROM items_fts WHERE item_id=?').run(itemId);
}
