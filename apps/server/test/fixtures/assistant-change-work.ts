/** Read the persisted work linked to the Assistant task, including settled batches. */
export const assistantChangeWork = `(SELECT item_id AS task_id,NULLIF(revision,'') AS started_batch,
 metadata_json->>'capture_id' AS capture_id,
 (metadata_json->>'needs_review')::int AS needs_review
 FROM pipeline_work_queue WHERE kind='assistant_change_work')`;
