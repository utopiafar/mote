import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

export const captureReadModelsSchemaInstallation={owner:'capture-read-models',requires:['capture'],install:initializeReadModels} as const satisfies SchemaInstallation;

/** Core chronological indexes and context-time derivation for captures.
 * Counter shadow tables (capture_counts, blob_counts) are retired in favor of direct queries. */
export function initializeReadModels(db:DatabaseSync){
  const existingTrigger=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='captures_context_insert'").get() as {sql?:string}|undefined;
  if(existingTrigger?.sql&&!existingTrigger.sql.includes('event_time_basis')){
    db.exec('DROP TRIGGER IF EXISTS captures_context_insert; DROP TRIGGER IF EXISTS captures_context_update;');
  }
  db.exec(`CREATE INDEX IF NOT EXISTS captures_context ON captures(context_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS captures_context_device ON captures(device_id,context_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS captures_index_status ON captures(index_status);
    DROP TRIGGER IF EXISTS capture_counts_insert;
    DROP TRIGGER IF EXISTS capture_counts_delete;
    DROP TRIGGER IF EXISTS capture_counts_update;
    DROP TRIGGER IF EXISTS blob_counts_insert;
    DROP TRIGGER IF EXISTS blob_counts_delete;
    DROP TRIGGER IF EXISTS blob_counts_update;
    DROP TABLE IF EXISTS capture_counts;
    DROP TABLE IF EXISTS blob_counts;
    CREATE TRIGGER IF NOT EXISTS captures_context_insert AFTER INSERT ON captures BEGIN
      UPDATE captures SET context_at=mote_context_time(new.json),context_end=mote_context_end(new.json),event_time_basis=mote_event_time_basis(new.json) WHERE id=new.id;
    END;
    CREATE TRIGGER IF NOT EXISTS captures_context_update AFTER UPDATE OF json ON captures WHEN new.json!=old.json BEGIN
      UPDATE captures SET context_at=mote_context_time(new.json),context_end=mote_context_end(new.json),event_time_basis=mote_event_time_basis(new.json) WHERE id=new.id;
    END;`);
  if(db.prepare('SELECT 1 FROM captures WHERE event_time_basis IS NULL LIMIT 1').get()){
    db.exec('UPDATE captures SET context_at=mote_context_time(json),context_end=mote_context_end(json),event_time_basis=mote_event_time_basis(json) WHERE event_time_basis IS NULL');
  }
  if(db.prepare("SELECT 1 FROM captures WHERE event_time_basis='unknown' AND mote_event_time_basis(json)!='unknown' LIMIT 1").get()){
    db.exec("UPDATE captures SET context_at=mote_context_time(json),context_end=mote_context_end(json),event_time_basis=mote_event_time_basis(json) WHERE event_time_basis='unknown' AND mote_event_time_basis(json)!='unknown'");
  }
}
