import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

export const perceptionSchemaInstallation={owner:'perception',requires:['capture','unified-storage'],install:perceptionSchema} as const satisfies SchemaInstallation;

/** Perception OCR jobs live in `pipeline_work_queue` and derived results in `item_outputs`. */
export function perceptionSchema(db:DatabaseSync){
 installUnifiedStorageSchema(db);
 db.exec(`
  DROP TRIGGER IF EXISTS perception_ingest;
  DROP TRIGGER IF EXISTS perception_capture_delete;
  DROP TABLE IF EXISTS perception_jobs;
  DROP TABLE IF EXISTS perception_results;
 `);
}
