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
  CREATE TEMP TRIGGER IF NOT EXISTS _mote_op_memory_updated AFTER UPDATE OF id,created_at,json ON main.memories BEGIN
   INSERT OR IGNORE INTO temp.${MEMORY_CHANGE_TABLE}(id) VALUES(new.id);
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS _mote_op_memory_deleted AFTER DELETE ON main.memories BEGIN
   INSERT OR IGNORE INTO temp.${MEMORY_CHANGE_TABLE}(id) VALUES(old.id);
  END;`);
 if(!db.isTransaction)memoryHooked.add(db);
 return true;
}

const memoryScopeAtSql=`CASE json_extract(e.value,'$.timeBasis') WHEN 'occurred' THEN coalesce(json_extract(e.value,'$.occurredAt'),json_extract(e.value,'$.recordedAt'),json_extract(e.value,'$.inferredAt'),json_extract(e.value,'$.capturedAt')) ELSE coalesce(json_extract(e.value,'$.recordedAt'),json_extract(e.value,'$.inferredAt'),json_extract(e.value,'$.capturedAt')) END`;
const memorySortAtExpr=(row:string)=>`CAST(round(coalesce(unixepoch(json_extract(${row}.json,'$.eventTime.start'),'subsec'),(SELECT MAX(unixepoch(${memoryScopeAtSql},'subsec')) FROM json_each(${row}.json,'$.evidence') e),unixepoch(${row}.created_at,'subsec'))*1000) AS INTEGER)`;
const memoryEventStartExpr=(row:string)=>`coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(${row}.json,'$.eventTime.start')),strftime('%Y-%m-%dT%H:%M:%fZ',(SELECT MIN(unixepoch(${memoryScopeAtSql},'subsec')) FROM json_each(${row}.json,'$.evidence') e),'unixepoch'),strftime('%Y-%m-%dT%H:%M:%fZ',${row}.created_at),${row}.created_at)`;
const memoryEventEndExpr=(row:string)=>`coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(${row}.json,'$.eventTime.end')),strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(${row}.json,'$.eventTime.start')),strftime('%Y-%m-%dT%H:%M:%fZ',(SELECT MAX(unixepoch(${memoryScopeAtSql},'subsec')) FROM json_each(${row}.json,'$.evidence') e),'unixepoch'),strftime('%Y-%m-%dT%H:%M:%fZ',${row}.created_at),${row}.created_at)`;
const memoryEventBasisExpr=(row:string)=>`coalesce(json_extract(${row}.json,'$.eventTime.basis'),(SELECT CASE WHEN MAX(CASE WHEN json_extract(e.value,'$.timeBasis')='occurred' AND json_extract(e.value,'$.occurredAt') IS NOT NULL THEN 1 ELSE 0 END)=1 THEN 'occurred' WHEN MAX(CASE WHEN json_extract(e.value,'$.recordedAt') IS NOT NULL THEN 1 ELSE 0 END)=1 THEN 'recorded' WHEN MAX(CASE WHEN json_extract(e.value,'$.inferredAt') IS NOT NULL THEN 1 ELSE 0 END)=1 THEN 'inferred' WHEN MAX(CASE WHEN coalesce(json_extract(e.value,'$.timeBasis'),'')='unknown' THEN 1 ELSE 0 END)=1 THEN 'unknown' ELSE 'observed' END FROM json_each(${row}.json,'$.evidence') e),'observed')`;

export const memoryStorageSchemaInstallation={owner:'memory',requires:[],install:memoryStorageSchema} as const satisfies SchemaInstallation;

/** Memory owns native cards, work/checkpoints, evidence dependencies and durable provider revocations. */
export function memoryStorageSchema(db:DatabaseSync){
 db.exec(`
 CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL,sort_at INTEGER,event_start TEXT,event_end TEXT,event_time_basis TEXT);`);
 const memoryCols=db.prepare('PRAGMA table_info(memories)').all() as {name:string}[];
 if(!memoryCols.some(col=>col.name==='sort_at'))db.exec('ALTER TABLE memories ADD COLUMN sort_at INTEGER');
 if(!memoryCols.some(col=>col.name==='event_start'))db.exec('ALTER TABLE memories ADD COLUMN event_start TEXT');
 if(!memoryCols.some(col=>col.name==='event_end'))db.exec('ALTER TABLE memories ADD COLUMN event_end TEXT');
 if(!memoryCols.some(col=>col.name==='event_time_basis'))db.exec('ALTER TABLE memories ADD COLUMN event_time_basis TEXT');
 const existingSortTrigger=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='memories_sort_at_insert'").get() as {sql?:string}|undefined;
 if(existingSortTrigger?.sql&&!existingSortTrigger.sql.includes('event_start')){
  db.exec('DROP TRIGGER IF EXISTS memories_sort_at_insert; DROP TRIGGER IF EXISTS memories_sort_at_update;');
 }
 db.exec(`
 CREATE INDEX IF NOT EXISTS memories_version ON memories(json_extract(json,'$.version'));
 CREATE INDEX IF NOT EXISTS memories_sort_order ON memories(sort_at DESC,created_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS memories_status_sort_order ON memories(json_extract(json,'$.status'),sort_at DESC,created_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS memories_event_window ON memories(event_start DESC,event_end DESC,id DESC);
 CREATE INDEX IF NOT EXISTS memories_fingerprint ON memories(json_extract(json,'$.fingerprint')) WHERE json_extract(json,'$.fingerprint') IS NOT NULL;
 CREATE TRIGGER IF NOT EXISTS memories_sort_at_insert AFTER INSERT ON memories BEGIN
  UPDATE memories SET sort_at=${memorySortAtExpr('new')},event_start=${memoryEventStartExpr('new')},event_end=${memoryEventEndExpr('new')},event_time_basis=${memoryEventBasisExpr('new')} WHERE id=new.id;
 END;
 CREATE TRIGGER IF NOT EXISTS memories_sort_at_update AFTER UPDATE OF created_at,json ON memories WHEN new.json!=old.json OR new.created_at!=old.created_at BEGIN
  UPDATE memories SET sort_at=${memorySortAtExpr('new')},event_start=${memoryEventStartExpr('new')},event_end=${memoryEventEndExpr('new')},event_time_basis=${memoryEventBasisExpr('new')} WHERE id=new.id;
 END;
 CREATE TABLE IF NOT EXISTS memory_provider_evidence_revocations(id TEXT PRIMARY KEY,generation INTEGER NOT NULL,json TEXT NOT NULL,state TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS memory_dependencies (memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,evidence_id TEXT NOT NULL,PRIMARY KEY(memory_id,evidence_id));
 CREATE INDEX IF NOT EXISTS memory_dependencies_evidence ON memory_dependencies(evidence_id);
 CREATE TABLE IF NOT EXISTS memory_jobs (id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS memory_jobs_automatic ON memory_jobs(id) WHERE json_extract(json,'$.automatic')=1;
 CREATE INDEX IF NOT EXISTS memory_jobs_origin_key ON memory_jobs(json_extract(json,'$.originKey')) WHERE json_extract(json,'$.originKey') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memory_jobs_import_job_id ON memory_jobs(json_extract(json,'$.importJobId')) WHERE json_extract(json,'$.importJobId') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memory_jobs_created ON memory_jobs(created_at DESC,id DESC);
 CREATE TABLE IF NOT EXISTS memory_batches (id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES memory_jobs(id) ON DELETE CASCADE,idx INTEGER NOT NULL,json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS memory_batch_dependencies (batch_id TEXT NOT NULL REFERENCES memory_batches(id) ON DELETE CASCADE,evidence_id TEXT NOT NULL,PRIMARY KEY(batch_id,evidence_id));
 CREATE INDEX IF NOT EXISTS memory_batch_dependencies_evidence ON memory_batch_dependencies(evidence_id);
 CREATE TABLE IF NOT EXISTS memory_checkpoints (key TEXT PRIMARY KEY,evidence_id TEXT NOT NULL,completed_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS memory_checkpoints_evidence ON memory_checkpoints(evidence_id);
 CREATE INDEX IF NOT EXISTS memory_batches_job ON memory_batches(job_id,idx);
`);
 if(db.prepare('SELECT 1 FROM memories WHERE sort_at IS NULL OR event_start IS NULL LIMIT 1').get()){
  db.exec(`UPDATE memories SET sort_at=${memorySortAtExpr('memories')},event_start=${memoryEventStartExpr('memories')},event_end=${memoryEventEndExpr('memories')},event_time_basis=${memoryEventBasisExpr('memories')} WHERE sort_at IS NULL OR event_start IS NULL`);
 }
 ensureMemoryOperationChangeHook(db);
}
