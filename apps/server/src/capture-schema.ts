import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

export const captureSchemaInstallation={owner:'capture',requires:['unified-storage'],install:captureSchema} as const satisfies SchemaInstallation;
export const captureProjectionSchemaInstallation={owner:'capture-projections',requires:['capture','unified-storage'],install:captureProjectionSchema} as const satisfies SchemaInstallation;

/** Capture originals, device identities, change feed and unified items_fts search triggers. */
export function captureSchema(db:DatabaseSync){
 db.exec(`
 CREATE TABLE IF NOT EXISTS captures (
        id TEXT PRIMARY KEY, device_id TEXT NOT NULL, captured_at TEXT NOT NULL, received_at TEXT NOT NULL,
        json TEXT NOT NULL, fingerprint TEXT NOT NULL, blob_hash TEXT, mime TEXT, index_status TEXT NOT NULL, context_at TEXT, context_end TEXT,
        summary TEXT, embedding TEXT, embedding_model TEXT, index_error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        original_fingerprint TEXT, observation_key TEXT, event_time_basis TEXT
      );`);
 const cols=db.prepare('PRAGMA table_info(captures)').all() as {name:string}[];
 if(!cols.some(col=>col.name==='observation_key'))db.exec('ALTER TABLE captures ADD COLUMN observation_key TEXT');
 if(!cols.some(col=>col.name==='event_time_basis'))db.exec('ALTER TABLE captures ADD COLUMN event_time_basis TEXT');
 db.exec(`
 CREATE INDEX IF NOT EXISTS captures_vectors ON captures(embedding_model,captured_at DESC,id) WHERE embedding IS NOT NULL;
 CREATE INDEX IF NOT EXISTS captures_time ON captures(captured_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS captures_effective_time ON captures(COALESCE(context_at,captured_at) DESC,id DESC);
 CREATE INDEX IF NOT EXISTS captures_context_basis ON captures(event_time_basis,context_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS captures_blob_hash ON captures(blob_hash) WHERE blob_hash IS NOT NULL;
 CREATE INDEX IF NOT EXISTS captures_observation_key ON captures(observation_key,captured_at,id);
 CREATE INDEX IF NOT EXISTS captures_state_series ON captures(id) WHERE json_extract(json,'$.stateSeries.samples') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS captures_privacy_excluded ON captures(id) WHERE json_extract(json,'$.privacy.excluded')=1;
 CREATE INDEX IF NOT EXISTS captures_device ON captures(device_id,captured_at DESC);
 CREATE INDEX IF NOT EXISTS captures_device_source_time ON captures(device_id,json_extract(json,'$.source'),captured_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS captures_app ON captures(json_extract(json,'$.appId'),captured_at DESC);
 CREATE INDEX IF NOT EXISTS captures_source ON captures(json_extract(json,'$.source'),captured_at DESC);
 CREATE INDEX IF NOT EXISTS captures_ios_notification_key ON captures(device_id,json_extract(json,'$.metadata.notification.notificationKey')) WHERE json_extract(json,'$.platform')='ios' AND json_extract(json,'$.source')='notification';
 CREATE INDEX IF NOT EXISTS captures_collection ON captures(COALESCE(json_extract(json,'$.privacy.collection'),'content'),captured_at DESC);
 CREATE INDEX IF NOT EXISTS captures_ui_page_scope ON captures(device_id,json_extract(json,'$.appId'),json_extract(json,'$.metadata.uiPage.objects[0].kind'),captured_at DESC,id DESC) WHERE json_extract(json,'$.source')='ui_page' AND json_extract(json,'$.metadata.uiPage.version')=3;
 CREATE INDEX IF NOT EXISTS captures_coding_repository ON captures(json_extract(json,'$.provenance.document.coding.repositoryKey'),captured_at DESC);
 CREATE INDEX IF NOT EXISTS captures_coding_project ON captures(json_extract(json,'$.provenance.document.coding.projectKey'),captured_at DESC);
 CREATE INDEX IF NOT EXISTS captures_coding_session ON captures(json_extract(json,'$.provenance.document.coding.sessionId'),captured_at DESC);
 CREATE INDEX IF NOT EXISTS captures_coding_provider ON captures(json_extract(json,'$.provenance.document.coding.provider'),captured_at DESC);
 CREATE INDEX IF NOT EXISTS captures_pending_received ON captures(received_at,id) WHERE index_status='pending';
 CREATE INDEX IF NOT EXISTS captures_index_status ON captures(index_status);
 CREATE INDEX IF NOT EXISTS captures_source_id ON captures(json_extract(json,'$.provenance.sourceId')) WHERE json_extract(json,'$.provenance.sourceId') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS captures_source_external ON captures(json_extract(json,'$.provenance.sourceId'),json_extract(json,'$.provenance.externalId')) WHERE json_extract(json,'$.provenance.sourceId') IS NOT NULL;
 CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, operation TEXT NOT NULL, changed_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS changes_entity_operation ON changes(id,operation);
 CREATE INDEX IF NOT EXISTS changes_operation_seq ON changes(operation,seq DESC);
 DROP TABLE IF EXISTS blobs;
 DROP TABLE IF EXISTS capture_ocr_receipts;
`);}

/** Capture search sync onto the single unified items_fts index (capture_gallery & captures_trigram retired). */
export function captureProjectionSchema(db:DatabaseSync){
 const existingFts=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='captures_fts_delete'").get() as {sql?:string}|undefined;
 if(existingFts?.sql&&!existingFts.sql.includes('items_fts_keys')){
  db.exec('DROP TRIGGER IF EXISTS captures_fts_insert; DROP TRIGGER IF EXISTS captures_fts_delete; DROP TRIGGER IF EXISTS captures_fts_update;');
 }
 db.exec(`
 DROP TRIGGER IF EXISTS gallery_insert;
 DROP TABLE IF EXISTS capture_gallery;
 DROP TRIGGER IF EXISTS captures_trigram_insert;
 DROP TRIGGER IF EXISTS captures_trigram_delete;
 DROP TRIGGER IF EXISTS captures_trigram_update;
 DROP TABLE IF EXISTS captures_trigram;
 CREATE TRIGGER IF NOT EXISTS captures_fts_insert AFTER INSERT ON captures BEGIN
   INSERT INTO items_fts(item_id,kind,title,body) VALUES(new.id,'capture','',mote_search_text(new.json));
   INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES('capture',new.id,last_insert_rowid());
 END;
 CREATE TRIGGER IF NOT EXISTS captures_fts_delete AFTER DELETE ON captures BEGIN
   DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='capture' AND item_id=old.id);
   DELETE FROM items_fts_keys WHERE kind='capture' AND item_id=old.id;
 END;
 CREATE TRIGGER IF NOT EXISTS captures_fts_update AFTER UPDATE OF json ON captures WHEN new.json!=old.json BEGIN
   DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='capture' AND item_id=old.id);
   DELETE FROM items_fts_keys WHERE kind='capture' AND item_id=old.id;
   INSERT INTO items_fts(item_id,kind,title,body) VALUES(new.id,'capture','',mote_search_text(new.json));
   INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES('capture',new.id,last_insert_rowid());
 END;
`);}
