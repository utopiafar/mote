import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

export const perceptionSchemaInstallation={owner:'perception',requires:['capture','unified-storage'],install:perceptionSchema} as const satisfies SchemaInstallation;

/** Perception OCR jobs and results live in unified item_artifacts. */
export function perceptionSchema(db:DatabaseSync){
 installUnifiedStorageSchema(db);
 db.exec(`
  DROP TRIGGER IF EXISTS perception_ingest;
  DROP TRIGGER IF EXISTS perception_capture_delete;
  DROP TABLE IF EXISTS perception_jobs;
  DROP TABLE IF EXISTS perception_results;
  CREATE TRIGGER perception_ingest AFTER INSERT ON captures WHEN new.blob_hash IS NOT NULL AND json_extract(new.json,'$.source')='screen' BEGIN
   INSERT OR IGNORE INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES('pjob:'||new.id||':ocr',new.id,'perception_job','ocr','waiting',
     json_object('error',NULL,'attempts',0,'available_at',0,'requested',0,'auto_eligible',1,'created_at',CAST(strftime('%s','now') AS INTEGER)*1000),
     1,printf('%016d',CAST(strftime('%s','now') AS INTEGER)*1000),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  END;
  CREATE TRIGGER perception_capture_delete AFTER DELETE ON captures BEGIN
   DELETE FROM item_artifacts WHERE item_id=old.id AND kind IN ('perception_job','perception_result','image_input','image_product','image_intake_override','image_attachment_intent','image_exclusion','media_model_intent','file_config_snapshot');
  END;
 `);
}
