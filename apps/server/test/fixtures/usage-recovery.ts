import type {EvidenceStore} from '../../src/evidence-store.js';

/** Statement triggers count recovery even on an empty generated vault. */
export async function observeUsageRecovery(store:EvidenceStore){
  await store.db.exec(`CREATE SEQUENCE recovery_attempts;
    CREATE FUNCTION recovery_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM nextval('recovery_attempts'); RETURN NULL; END $$;
    CREATE TRIGGER recovery_attempt AFTER UPDATE ON model_usage FOR EACH STATEMENT EXECUTE FUNCTION recovery_attempt()`);
  return async()=>await store.db.get<{last_value:number;is_called:boolean}>('SELECT last_value,is_called FROM recovery_attempts');
}

/** The borrowed store must still be live after its service or owner stops. */
export function usageStorageCounts(store:EvidenceStore){
  return store.db.get<{receipts:number;prices:number}>(`SELECT
    (SELECT count(*) FROM model_usage) AS receipts,
    (SELECT count(*) FROM model_prices) AS prices`);
}
