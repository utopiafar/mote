import type {EvidenceStore} from '../../src/evidence-store.js';
/** Read the persisted work linked to the Assistant task, including settled batches. */
export const assistantChangeWork = `(SELECT item_id AS task_id,NULLIF(revision,'') AS started_batch,
 metadata_json->>'capture_id' AS capture_id,
 (metadata_json->>'needs_review')::int AS needs_review
 FROM pipeline_work_queue WHERE kind='assistant_change_work')`;

export function linkedChange(store:EvidenceStore,captureId:string){
  return store.db.get<{state:string}>(`SELECT t.state FROM ${assistantChangeWork} w
    JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`,[captureId]);
}
