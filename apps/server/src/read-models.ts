import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

export const captureReadModelsSchemaInstallation={owner:'capture-read-models',requires:['unified-storage'],install:initializeReadModels} as const satisfies SchemaInstallation;

/** Core chronological indexes and context-time derivation for captures.
 * Counter shadow tables (capture_counts, blob_counts) are retired in favor of direct queries. */
export function initializeReadModels(db:DatabaseSync){
  db.exec(`CREATE INDEX IF NOT EXISTS items_context ON items(context_at DESC,id DESC) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_context_device ON items(device_id,context_at DESC,id DESC) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_index_status ON items(index_status);
    DROP TRIGGER IF EXISTS capture_counts_insert;
    DROP TRIGGER IF EXISTS capture_counts_delete;
    DROP TRIGGER IF EXISTS capture_counts_update;
    DROP TRIGGER IF EXISTS blob_counts_insert;
    DROP TRIGGER IF EXISTS blob_counts_delete;
    DROP TRIGGER IF EXISTS blob_counts_update;
    DROP TRIGGER IF EXISTS captures_context_insert;
    DROP TRIGGER IF EXISTS captures_context_update;
    DROP TABLE IF EXISTS capture_counts;
    DROP TABLE IF EXISTS blob_counts;`);
  if(db.prepare('SELECT 1 FROM items WHERE fingerprint IS NOT NULL AND event_time_basis IS NULL LIMIT 1').get()){
    db.exec('UPDATE items SET context_at=mote_context_time(payload_json),context_end=mote_context_end(payload_json),event_time_basis=mote_event_time_basis(payload_json) WHERE fingerprint IS NOT NULL AND event_time_basis IS NULL');
  }
  if(db.prepare("SELECT 1 FROM items WHERE fingerprint IS NOT NULL AND event_time_basis='unknown' AND mote_event_time_basis(payload_json)!='unknown' LIMIT 1").get()){
    db.exec("UPDATE items SET context_at=mote_context_time(payload_json),context_end=mote_context_end(payload_json),event_time_basis=mote_event_time_basis(payload_json) WHERE fingerprint IS NOT NULL AND event_time_basis='unknown' AND mote_event_time_basis(payload_json)!='unknown'");
  }
}
