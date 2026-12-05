import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

export const MEMORY_CHANGE_TABLE='_mote_op_memory_changes';
const memoryHooked=new WeakSet<DatabaseSync>();
export const isMemoryOperationChangeHookInstalled=(db:DatabaseSync)=>memoryHooked.has(db);

/** Session-local TEMP table/triggers capture every committed UPDATE/DELETE on
 * `memories` — including SQLite trigger-driven cascades from captures,
 * context_artifacts, and material_heads — without persistent schema objects or
 * disk WAL writes, while automatically respecting SQLite statement, savepoint,
 * and transaction rollbacks. */
export function ensureMemoryOperationChangeHook(db:DatabaseSync):boolean{
 if(!db.isOpen)return false;
 if(memoryHooked.has(db))return true;
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memories'").get())return false;
 db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${MEMORY_CHANGE_TABLE}(id TEXT PRIMARY KEY);
  CREATE TEMP TRIGGER IF NOT EXISTS _mote_op_memory_updated AFTER UPDATE ON main.memories BEGIN
   INSERT OR IGNORE INTO temp.${MEMORY_CHANGE_TABLE}(id) VALUES(new.id);
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS _mote_op_memory_deleted AFTER DELETE ON main.memories BEGIN
   INSERT OR IGNORE INTO temp.${MEMORY_CHANGE_TABLE}(id) VALUES(old.id);
  END;`);
 if(!db.isTransaction)memoryHooked.add(db);
 return true;
}

export const memoryStorageSchemaInstallation={owner:'memory',requires:[],install:memoryStorageSchema} as const satisfies SchemaInstallation;

/** Memory owns native cards, work/checkpoints, evidence dependencies and durable provider revocations. */
export function memoryStorageSchema(db:DatabaseSync){db.exec(`
 CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS memories_version ON memories(json_extract(json,'$.version'));
 CREATE TABLE IF NOT EXISTS memory_provider_evidence_revocations(id TEXT PRIMARY KEY,generation INTEGER NOT NULL,json TEXT NOT NULL,state TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS memory_dependencies (memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,evidence_id TEXT NOT NULL,PRIMARY KEY(memory_id,evidence_id));
 CREATE INDEX IF NOT EXISTS memory_dependencies_evidence ON memory_dependencies(evidence_id);
 CREATE TABLE IF NOT EXISTS memory_jobs (id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS memory_jobs_automatic ON memory_jobs(id) WHERE json_extract(json,'$.automatic')=1;
 CREATE TABLE IF NOT EXISTS memory_batches (id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES memory_jobs(id) ON DELETE CASCADE,idx INTEGER NOT NULL,json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS memory_batch_dependencies (batch_id TEXT NOT NULL REFERENCES memory_batches(id) ON DELETE CASCADE,evidence_id TEXT NOT NULL,PRIMARY KEY(batch_id,evidence_id));
 CREATE INDEX IF NOT EXISTS memory_batch_dependencies_evidence ON memory_batch_dependencies(evidence_id);
 CREATE TABLE IF NOT EXISTS memory_checkpoints (key TEXT PRIMARY KEY,evidence_id TEXT NOT NULL,completed_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS memory_checkpoints_evidence ON memory_checkpoints(evidence_id);
 CREATE INDEX IF NOT EXISTS memory_batches_job ON memory_batches(job_id,idx);
`);
 ensureMemoryOperationChangeHook(db);
}
