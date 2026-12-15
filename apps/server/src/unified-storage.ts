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
    CREATE INDEX IF NOT EXISTS item_artifacts_mem_dep_rev ON item_artifacts(revision,item_id) WHERE kind='mem_artifact_dep';
    CREATE INDEX IF NOT EXISTS item_artifacts_ctx_event_seq ON item_artifacts(kind) WHERE kind='ctx_artifact_event';
    CREATE INDEX IF NOT EXISTS item_artifacts_mem_event_seq ON item_artifacts(revision) WHERE kind='memory_event';
    CREATE INDEX IF NOT EXISTS item_artifacts_kind_rev_content ON item_artifacts(kind,revision,content_text);
    CREATE INDEX IF NOT EXISTS item_artifacts_mat_idx_active ON item_artifacts(kind,current,content_text,updated_at,item_id) WHERE kind='material_index_request' AND current=1 AND content_text IN ('pending','running');
    CREATE INDEX IF NOT EXISTS item_artifacts_image_input_active ON item_artifacts(kind,current) WHERE kind='image_input' AND current=1;
    CREATE INDEX IF NOT EXISTS item_artifacts_pjob_active ON item_artifacts(item_id,kind,content_text) WHERE kind='perception_job' AND content_text IN ('waiting','blocked','failed','stale');
    CREATE INDEX IF NOT EXISTS item_artifacts_image_product_content ON item_artifacts(kind,content_text,item_id) WHERE kind='image_product' AND current=1;
    CREATE INDEX IF NOT EXISTS item_artifacts_spw_active ON item_artifacts(kind,revision,updated_at) WHERE kind='source_pipeline_work' AND revision IN ('pending','blocked','failed');
    CREATE INDEX IF NOT EXISTS item_artifacts_spw_pipeline ON item_artifacts(json_extract(metadata_json,'$.pipeline_id')) WHERE kind='source_pipeline_work';
    CREATE INDEX IF NOT EXISTS item_artifacts_ctx_dirty_pending ON item_artifacts(kind,content_text,updated_at) WHERE kind='ctx_dirty' AND content_text='';

    CREATE TABLE IF NOT EXISTS ctx_artifact_edges(
      artifact_id TEXT NOT NULL,
      edge_kind TEXT NOT NULL CHECK(edge_kind IN ('input','parent','material')),
      target_id TEXT NOT NULL,
      target_revision TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(artifact_id,edge_kind,target_id,target_revision)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS ctx_artifact_edges_target ON ctx_artifact_edges(edge_kind,target_id,target_revision,artifact_id);

    CREATE TRIGGER IF NOT EXISTS ctx_artifact_edges_insert AFTER INSERT ON item_artifacts WHEN new.kind='ctx_artifact' BEGIN
      INSERT OR IGNORE INTO ctx_artifact_edges(artifact_id,edge_kind,target_id,target_revision)
        SELECT new.id,'input',json_extract(i.value,'$.id'),''
          FROM json_each(new.metadata_json,'$._inputs') i
          WHERE json_extract(i.value,'$.id') IS NOT NULL
        UNION ALL
        SELECT new.id,'parent',json_extract(p.value,'$.id'),''
          FROM json_each(new.metadata_json,'$.parents') p
          WHERE json_extract(p.value,'$.id') IS NOT NULL
        UNION ALL
        SELECT new.id,'material',json_extract(m.value,'$.materialId'),COALESCE(json_extract(m.value,'$.revision'),'')
          FROM json_each(new.metadata_json,'$._materialDeps') m
          WHERE json_extract(m.value,'$.materialId') IS NOT NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS ctx_artifact_edges_update AFTER UPDATE OF metadata_json,kind ON item_artifacts WHEN old.kind='ctx_artifact' OR new.kind='ctx_artifact' BEGIN
      DELETE FROM ctx_artifact_edges WHERE artifact_id=old.id;
      INSERT OR IGNORE INTO ctx_artifact_edges(artifact_id,edge_kind,target_id,target_revision)
        SELECT new.id,'input',json_extract(i.value,'$.id'),''
          FROM json_each(new.metadata_json,'$._inputs') i
          WHERE new.kind='ctx_artifact' AND json_extract(i.value,'$.id') IS NOT NULL
        UNION ALL
        SELECT new.id,'parent',json_extract(p.value,'$.id'),''
          FROM json_each(new.metadata_json,'$.parents') p
          WHERE new.kind='ctx_artifact' AND json_extract(p.value,'$.id') IS NOT NULL
        UNION ALL
        SELECT new.id,'material',json_extract(m.value,'$.materialId'),COALESCE(json_extract(m.value,'$.revision'),'')
          FROM json_each(new.metadata_json,'$._materialDeps') m
          WHERE new.kind='ctx_artifact' AND json_extract(m.value,'$.materialId') IS NOT NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS ctx_artifact_edges_delete AFTER DELETE ON item_artifacts WHEN old.kind='ctx_artifact' BEGIN
      DELETE FROM ctx_artifact_edges WHERE artifact_id=old.id;
    END;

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

    CREATE TABLE IF NOT EXISTS items_fts_keys(
      kind TEXT NOT NULL,
      item_id TEXT NOT NULL,
      fts_rowid INTEGER NOT NULL,
      PRIMARY KEY(kind, item_id, fts_rowid)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS items_fts_keys_item ON items_fts_keys(item_id, kind);
  `);
  // One-time backfill for existing vaults that populated items_fts before items_fts_keys existed.
  if(!db.prepare('SELECT 1 FROM items_fts_keys LIMIT 1').get()&&db.prepare('SELECT 1 FROM items_fts LIMIT 1').get()){
    db.exec('INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) SELECT kind,item_id,rowid FROM items_fts');
  }
}

export function ftsQuote(term:string):string{
  return '"'+term.replaceAll('"','""')+'"';
}

export function insertItemFts(db:DatabaseSync,itemId:string,kind:string,title:string,body:string){
  const res=db.prepare('INSERT INTO items_fts(item_id,kind,title,body) VALUES(?,?,?,?)').run(itemId,kind,title,body);
  db.prepare('INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES(?,?,?)').run(kind,itemId,Number(res.lastInsertRowid));
}

export function upsertItemFts(db:DatabaseSync,itemId:string,kind:string,title:string,body:string){
  deleteItemFts(db,itemId,kind);
  if(title||body)insertItemFts(db,itemId,kind,title,body);
}

export function deleteItemFts(db:DatabaseSync,itemId:string,kind?:string){
  if(kind){
    db.prepare('DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind=? AND item_id=?)').run(kind,itemId);
    db.prepare('DELETE FROM items_fts_keys WHERE kind=? AND item_id=?').run(kind,itemId);
  }else{
    db.prepare('DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE item_id=?)').run(itemId);
    db.prepare('DELETE FROM items_fts_keys WHERE item_id=?').run(itemId);
  }
}
