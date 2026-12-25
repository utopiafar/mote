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

export async function rejectInvalidUsage(store:EvidenceStore){
  await store.db.exec("ALTER TABLE model_usage ADD CONSTRAINT reject_generated CHECK (json->>'operation' <> 'invalid')");
}

/** Observe only rows already durable at the boundary being tested.
 * A UsageLedger read drains pending operations and would conceal a race. */
export async function durableUsage(store:EvidenceStore){
  return (await store.db.all<{json:import('@mote/shared').UsageReceipt}>(
    'SELECT json FROM model_usage ORDER BY created_at,id'
  )).map(row=>row.json);
}

export async function foregroundPublications(store:EvidenceStore){
  return (await store.db.get<{conversations:number;turns:number;insights:number}>(`SELECT
    (SELECT count(*) FROM conversations) AS conversations,
    (SELECT count(*) FROM conversation_turns) AS turns,
    (SELECT count(*) FROM insights) AS insights`))!;
}

export async function succeededJobs(store:EvidenceStore,operationId:string){
  return (await store.db.get<{n:number}>("SELECT count(*) n FROM jobs WHERE operation_id=$1 AND state='succeeded'",[operationId]))!.n;
}
