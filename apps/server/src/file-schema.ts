import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

export const fileSchemaInstallation={owner:'file',requires:['capture','source','unified-storage'],install:fileSchema} as const satisfies SchemaInstallation;

/** Files own immutable versions, processing state and links to their evidence. */
export function fileSchema(db:DatabaseSync){db.exec(`
 CREATE TABLE IF NOT EXISTS file_evidence_links(parent_id TEXT NOT NULL,capture_id TEXT NOT NULL,PRIMARY KEY(parent_id,capture_id));
      CREATE INDEX IF NOT EXISTS file_evidence_links_capture ON file_evidence_links(capture_id,parent_id);
 DROP TABLE IF EXISTS file_objects;
 CREATE TABLE IF NOT EXISTS file_versions(capture_id TEXT PRIMARY KEY REFERENCES captures(id) ON DELETE CASCADE,source_id TEXT NOT NULL,external_id TEXT NOT NULL,revision TEXT NOT NULL,manifest TEXT NOT NULL,object_hash TEXT);
 DROP TABLE IF EXISTS file_snapshot_inputs;
 DROP TABLE IF EXISTS file_snapshot_text;
 DROP TABLE IF EXISTS file_snapshot_index;
 CREATE TABLE IF NOT EXISTS file_heads(source_id TEXT NOT NULL,external_id TEXT NOT NULL,capture_id TEXT NOT NULL REFERENCES file_versions(capture_id) ON DELETE CASCADE,origin_missing INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(source_id,external_id));
 CREATE UNIQUE INDEX IF NOT EXISTS file_revision_identity ON file_versions(source_id,external_id,revision);
 CREATE INDEX IF NOT EXISTS file_versions_object_hash ON file_versions(object_hash) WHERE object_hash IS NOT NULL;
 CREATE INDEX IF NOT EXISTS file_head_capture ON file_heads(capture_id);
 DROP TABLE IF EXISTS file_forgotten;
 DROP TABLE IF EXISTS file_parts;
 DROP TABLE IF EXISTS file_upload_scopes;
 DROP TABLE IF EXISTS file_uploads;
 CREATE TABLE IF NOT EXISTS file_jobs(capture_id TEXT PRIMARY KEY REFERENCES file_versions(capture_id) ON DELETE CASCADE,state TEXT NOT NULL DEFAULT 'waiting',stage TEXT NOT NULL DEFAULT 'transcribe',attempts INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL DEFAULT 0,error TEXT,config_revision TEXT,summary_state TEXT NOT NULL DEFAULT 'waiting',policy_json TEXT,auto_eligible INTEGER NOT NULL DEFAULT 1,reuse_allowed INTEGER NOT NULL DEFAULT 1);
 CREATE INDEX IF NOT EXISTS file_jobs_pending ON file_jobs(available_at,capture_id) WHERE auto_eligible=1 AND state='waiting';
 CREATE INDEX IF NOT EXISTS file_jobs_summary_waiting ON file_jobs(available_at,capture_id) WHERE auto_eligible=1 AND state='succeeded' AND summary_state='waiting';
 CREATE INDEX IF NOT EXISTS file_jobs_wait_errors ON file_jobs(capture_id) WHERE error IN ('processor_still_running','processor_response_unknown','model_missing');
 CREATE INDEX IF NOT EXISTS file_jobs_policy_active ON file_jobs(capture_id) WHERE auto_eligible=1 AND state NOT IN ('succeeded','cancelled','skipped') AND policy_json IS NOT NULL;
 CREATE TABLE IF NOT EXISTS file_artifacts(id TEXT PRIMARY KEY,capture_id TEXT NOT NULL REFERENCES file_versions(capture_id) ON DELETE CASCADE,kind TEXT NOT NULL,created_at TEXT NOT NULL,config_revision TEXT NOT NULL,json TEXT NOT NULL,current INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE IF NOT EXISTS file_chunks(id TEXT PRIMARY KEY,artifact_id TEXT NOT NULL REFERENCES file_artifacts(id) ON DELETE CASCADE,capture_id TEXT NOT NULL REFERENCES file_versions(capture_id) ON DELETE CASCADE,start_ms REAL,end_ms REAL,text TEXT NOT NULL,embedding TEXT,embedding_model TEXT,index_error TEXT,metadata TEXT NOT NULL DEFAULT '{}',ordinal INTEGER);
 CREATE INDEX IF NOT EXISTS file_chunk_capture ON file_chunks(capture_id);
 CREATE INDEX IF NOT EXISTS file_chunks_artifact ON file_chunks(artifact_id);
 CREATE INDEX IF NOT EXISTS file_chunks_unembedded ON file_chunks(artifact_id,capture_id) WHERE index_error IS NULL AND embedding IS NULL;
 CREATE INDEX IF NOT EXISTS file_chunks_embed_model ON file_chunks(embedding_model,artifact_id,capture_id) WHERE index_error IS NULL AND embedding IS NOT NULL;
 DROP TRIGGER IF EXISTS file_chunk_trigram_insert;
 DROP TRIGGER IF EXISTS file_chunk_trigram_delete;
 DROP TRIGGER IF EXISTS file_chunk_trigram_update;
 DROP TABLE IF EXISTS file_chunks_trigram;
 `);
 const existingChunkFts=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='file_chunk_fts_unified_delete'").get() as {sql?:string}|undefined;
 if(existingChunkFts?.sql&&!existingChunkFts.sql.includes('items_fts_keys')){
  db.exec('DROP TRIGGER IF EXISTS file_chunk_fts_unified_insert; DROP TRIGGER IF EXISTS file_chunk_fts_unified_delete; DROP TRIGGER IF EXISTS file_chunk_fts_unified_update;');
 }
 db.exec(`
 CREATE TRIGGER IF NOT EXISTS file_chunk_fts_unified_insert AFTER INSERT ON file_chunks BEGIN
  INSERT INTO items_fts(item_id,kind,title,body) VALUES(NEW.id,'file_chunk','',NEW.text);
  INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES('file_chunk',NEW.id,last_insert_rowid());
 END;
 CREATE TRIGGER IF NOT EXISTS file_chunk_fts_unified_delete AFTER DELETE ON file_chunks BEGIN
  DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='file_chunk' AND item_id=OLD.id);
  DELETE FROM items_fts_keys WHERE kind='file_chunk' AND item_id=OLD.id;
 END;
 CREATE TRIGGER IF NOT EXISTS file_chunk_fts_unified_update AFTER UPDATE OF text ON file_chunks WHEN NEW.text!=OLD.text BEGIN
  DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='file_chunk' AND item_id=OLD.id);
  DELETE FROM items_fts_keys WHERE kind='file_chunk' AND item_id=OLD.id;
  INSERT INTO items_fts(item_id,kind,title,body) VALUES(NEW.id,'file_chunk','',NEW.text);
  INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES('file_chunk',NEW.id,last_insert_rowid());
 END;
 CREATE INDEX IF NOT EXISTS file_artifact_capture_kind ON file_artifacts(capture_id,kind,current);
 CREATE INDEX IF NOT EXISTS file_artifacts_kind_current ON file_artifacts(kind,current,capture_id);
 DROP TABLE IF EXISTS file_steps;
 DROP TABLE IF EXISTS file_assets;
 DROP TABLE IF EXISTS file_reviews;
 CREATE TRIGGER IF NOT EXISTS file_version_artifacts_cascade AFTER DELETE ON file_versions BEGIN
  DELETE FROM item_artifacts WHERE item_id=old.capture_id AND kind IN ('file_diarization_override','file_config_snapshot','file_summary_page','file_semantic_withdrawal','file_semantic_call','file_snapshot_input','file_snapshot_text','file_snapshot_index','file_step','file_review','media_model_intent','file_coverage');
 END;
 CREATE TRIGGER IF NOT EXISTS file_artifact_reviews_cascade AFTER DELETE ON file_artifacts BEGIN
  DELETE FROM item_artifacts WHERE kind='file_review' AND revision=old.id;
 END;
 `);
}
