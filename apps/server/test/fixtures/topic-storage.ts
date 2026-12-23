import type {EvidenceStore} from '../../src/evidence-store.js';

/** Keep the original topic safety probes against the live unified rows, even
 * across a fixture restart. No extra stored copies or production views. */
export function installTopicProbes(store:EvidenceStore){
  store.db.exec(`
    CREATE TEMP VIEW context_topic_batches AS
      SELECT item_id AS operation_id,metadata_json AS json FROM pipeline_work_queue WHERE kind='topic_batch';
    CREATE TEMP VIEW context_topic_heads AS
      SELECT item_id AS snapshot_key,content_text AS operation_id FROM memory_control_state WHERE kind='topic_head';
    CREATE TEMP VIEW captures AS
      SELECT id,payload_json AS json FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
    CREATE TEMP TRIGGER topic_capture_exclusion INSTEAD OF UPDATE OF json ON captures BEGIN
      UPDATE items SET payload_json=NEW.json,privacy_excluded=json_extract(NEW.json,'$.privacy.excluded') WHERE id=OLD.id;
    END;
  `);
}
