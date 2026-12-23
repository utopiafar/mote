import type {DatabaseSync} from 'node:sqlite';
import {MEMORY_RESULTS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import type {SchemaInstallation} from './schema-installation.js';
import {EVIDENCE_LINKS_DDL} from './unified-storage.js';
import {installDailyEvidenceStats,memoryDailyProjectionSnapshot,prepareDailyEvidenceStatsForWrites,recordDailyMemoryInserted,recordDailyMemoryUpdated,rebuildAllDailyEvidenceStats} from './daily-evidence-stats.js';

export const MEMORY_CHANGE_TABLE='_mote_op_memory_changes';
const memoryHooked=new WeakSet<DatabaseSync>();
export const isMemoryOperationChangeHookInstalled=(db:DatabaseSync)=>memoryHooked.has(db);

/** Session-local TEMP table capturing committed UPDATE/DELETE on `memories` via
 * explicit application-layer writes (`recordMemoryOperationChange`), without
 * SQLite triggers or disk WAL writes, while respecting savepoints and rollbacks. */
export function ensureMemoryOperationChangeHook(db:DatabaseSync):boolean{
 if(!db.isOpen)return false;
 if(memoryHooked.has(db))return true;
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memories'").get())return false;
 db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${MEMORY_CHANGE_TABLE}(id TEXT PRIMARY KEY);
  DROP TRIGGER IF EXISTS temp._mote_op_memory_updated;
  DROP TRIGGER IF EXISTS temp._mote_op_memory_deleted;`);
 if(!db.isTransaction)memoryHooked.add(db);
 return true;
}

/** Record modified or deleted memory IDs for `OperationChangeLog` drain on commit. */
export function recordMemoryOperationChange(db:DatabaseSync,ids:string|readonly string[]):void{
 if(!db.isOpen)return;
 const list=typeof ids==='string'?[ids]:ids;
 if(!list.length)return;
 if(!memoryHooked.has(db)){
  const exists=db.prepare("SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name=?").get(MEMORY_CHANGE_TABLE);
  if(!exists)return;
 }
 synchronizeMemoryMaterialColumns(db,list);
 rebuildAllDailyEvidenceStats(db);
 const stmt=db.prepare(`INSERT OR IGNORE INTO temp.${MEMORY_CHANGE_TABLE}(id) VALUES(?)`);
 for(const id of list)stmt.run(id);
}

type MemoryEvidenceLike={
 timeBasis?:string|null;
 occurredAt?:string|null;
 recordedAt?:string|null;
 inferredAt?:string|null;
 capturedAt?:string|null;
};
type MemoryTemporalLike={
 tier?:string|null;
 kind?:string|null;
 status?:string|null;
 supersededBy?:string|null;
 supersededAt?:string|null;
 validFrom?:string|null;
 validUntil?:string|null;
 eventTime?:{start?:string|null;end?:string|null;basis?:string|null}|null;
 evidence?:readonly MemoryEvidenceLike[]|null;
};

type MemoryMaterialColumns={
 status:string|null;
 supersededBy:string|null;
 supersededAt:string|null;
 validFrom:string|null;
 validUntil:string|null;
 tier:string|null;
 kind:string|null;
};

function memoryMaterialColumns(memoryOrJson:string|MemoryTemporalLike):MemoryMaterialColumns{
 let parsed:MemoryTemporalLike={};
 if(typeof memoryOrJson==='string'){
  try{const raw=JSON.parse(memoryOrJson);if(raw&&typeof raw==='object')parsed=raw as MemoryTemporalLike;}catch{/* keep empty fallback */}
 }else parsed=memoryOrJson;
 const text=(value:unknown)=>typeof value==='string'&&value?value:null;
 return {status:text(parsed.status),supersededBy:text(parsed.supersededBy),supersededAt:text(parsed.supersededAt),validFrom:text(parsed.validFrom),validUntil:text(parsed.validUntil),tier:text(parsed.tier),kind:text(parsed.kind)};
}

function parseSqliteTimestampMs(value:unknown):number|null{
 if(typeof value!=='string'||!value)return null;
 let normalized=value.trim();
 if(!normalized)return null;
 if(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(normalized))normalized=normalized.replace(' ','T');
 if(/^\d{4}-\d{2}-\d{2}$/.test(normalized))normalized+='T00:00:00.000Z';
 else if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(normalized))normalized+='Z';
 const ms=Date.parse(normalized);
 return Number.isFinite(ms)?Math.round(ms):null;
}

function firstNonEmptyString(...values:unknown[]):string|null{
 for(const value of values)if(typeof value==='string'&&value.length>0)return value;
 return null;
}

function memoryEvidenceScopeAt(entry:MemoryEvidenceLike):string|null{
 if(entry.timeBasis==='occurred')return firstNonEmptyString(entry.occurredAt,entry.recordedAt,entry.inferredAt,entry.capturedAt);
 return firstNonEmptyString(entry.recordedAt,entry.inferredAt,entry.capturedAt);
}

export interface MemoryTemporalColumns {
 readonly sortAt:number|null;
 readonly eventStart:string;
 readonly eventEnd:string;
 readonly eventTimeBasis:string;
 readonly tier:string|null;
}

/** Compute the denormalized `memories` temporal ordering columns in application code,
 * replacing the legacy `memories_sort_at_insert` / `memories_sort_at_update` triggers. */
export function computeMemoryTemporalColumns(createdAt:string,memoryOrJson:string|MemoryTemporalLike):MemoryTemporalColumns{
 let parsed:MemoryTemporalLike={};
 if(typeof memoryOrJson==='string'){
  try{
   const raw=JSON.parse(memoryOrJson);
   if(raw&&typeof raw==='object')parsed=raw as MemoryTemporalLike;
  }catch{/* keep empty fallback */}
 }else if(memoryOrJson&&typeof memoryOrJson==='object'){
  parsed=memoryOrJson;
 }
 const createdMs=parseSqliteTimestampMs(createdAt);
 const createdIso=createdMs!==null?new Date(createdMs).toISOString():createdAt;
 const startMs=parseSqliteTimestampMs(parsed.eventTime?.start);
 const endMs=parseSqliteTimestampMs(parsed.eventTime?.end);
 let minEvidenceMs:number|null=null;
 let maxEvidenceMs:number|null=null;
 let hasOccurred=false;
 let hasRecorded=false;
 let hasInferred=false;
 let hasUnknown=false;
 if(Array.isArray(parsed.evidence)){
  for(const entry of parsed.evidence){
   if(!entry||typeof entry!=='object')continue;
   const ms=parseSqliteTimestampMs(memoryEvidenceScopeAt(entry));
   if(ms!==null){
    if(minEvidenceMs===null||ms<minEvidenceMs)minEvidenceMs=ms;
    if(maxEvidenceMs===null||ms>maxEvidenceMs)maxEvidenceMs=ms;
   }
   if(entry.timeBasis==='occurred'&&entry.occurredAt!=null)hasOccurred=true;
   if(entry.recordedAt!=null)hasRecorded=true;
   if(entry.inferredAt!=null)hasInferred=true;
   if((entry.timeBasis??'')==='unknown')hasUnknown=true;
  }
 }
 const sortAt=startMs??maxEvidenceMs??createdMs;
 const eventStart=startMs!==null?new Date(startMs).toISOString():minEvidenceMs!==null?new Date(minEvidenceMs).toISOString():createdIso;
 const eventEnd=endMs!==null?new Date(endMs).toISOString():startMs!==null?new Date(startMs).toISOString():maxEvidenceMs!==null?new Date(maxEvidenceMs).toISOString():createdIso;
 const explicitBasis=typeof parsed.eventTime?.basis==='string'?parsed.eventTime.basis:null;
 const eventTimeBasis=explicitBasis??(hasOccurred?'occurred':hasRecorded?'recorded':hasInferred?'inferred':hasUnknown?'unknown':'observed');
 const tier=typeof parsed.tier==='string'?parsed.tier:null;
 return {sortAt,eventStart,eventEnd,eventTimeBasis,tier};
}

/** Insert a row into `memories` with precomputed temporal ordering columns. */
export function insertMemoryRow(
 db:DatabaseSync,
 id:string,
 createdAt:string,
 memoryOrJson:string|MemoryTemporalLike,
 options:{ignore?:boolean;replace?:boolean}={},
):{changes:number;tier:string|null}{
 const json=typeof memoryOrJson==='string'?memoryOrJson:JSON.stringify(memoryOrJson);
 const {sortAt,eventStart,eventEnd,eventTimeBasis,tier}=computeMemoryTemporalColumns(createdAt,typeof memoryOrJson==='string'?json:memoryOrJson);
 const verb=options.replace?'INSERT OR REPLACE':options.ignore?'INSERT OR IGNORE':'INSERT';
 const material=memoryMaterialColumns(memoryOrJson);
 // Restores insert stale versions. They cannot add to a published-only bucket.
 // The next projection read or visible write checks the accumulated revision once.
 // A replacement can remove a published version even if its new value is stale.
 const affectsDailyStats=options.replace||material.status==='published';
 if(affectsDailyStats)prepareDailyEvidenceStatsForWrites(db);
 const res=db.prepare(
  `${verb} INTO memories(id,created_at,json,sort_at,event_start,event_end,event_time_basis,status,superseded_by,superseded_at,valid_from,valid_until,tier,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
 ).run(id,createdAt,json,sortAt,eventStart,eventEnd,eventTimeBasis,material.status,material.supersededBy,material.supersededAt,material.validFrom,material.validUntil,material.tier,material.kind);
 const changes=Number(res.changes??0);
 if(changes>0){
  if(options.replace)rebuildAllDailyEvidenceStats(db);
  else if(affectsDailyStats)recordDailyMemoryInserted(db,id);
  bumpProjectionRevision(db,MEMORY_RESULTS_REVISION);
 }
 return {changes,tier};
}

/** Update a row's JSON in `memories` and recompute temporal ordering columns in one statement. */
export function updateMemoryRowJson(
 db:DatabaseSync,
 id:string,
 memoryOrJson:string|MemoryTemporalLike,
 createdAt?:string,
):{changes:number;tier:string|null}{
 prepareDailyEvidenceStatsForWrites(db);
 const json=typeof memoryOrJson==='string'?memoryOrJson:JSON.stringify(memoryOrJson);
 const resolvedCreatedAt=createdAt??String((db.prepare('SELECT created_at FROM memories WHERE id=?').get(id) as {created_at?:string}|undefined)?.created_at??'');
 const {sortAt,eventStart,eventEnd,eventTimeBasis,tier}=computeMemoryTemporalColumns(resolvedCreatedAt,typeof memoryOrJson==='string'?json:memoryOrJson);
 const material=memoryMaterialColumns(memoryOrJson),before=memoryDailyProjectionSnapshot(db,id);
 const res=db.prepare(
  'UPDATE memories SET json=?,sort_at=?,event_start=?,event_end=?,event_time_basis=?,status=?,superseded_by=?,superseded_at=?,valid_from=?,valid_until=?,tier=?,kind=? WHERE id=?',
 ).run(json,sortAt,eventStart,eventEnd,eventTimeBasis,material.status,material.supersededBy,material.supersededAt,material.validFrom,material.validUntil,material.tier,material.kind,id);
 const changes=Number(res.changes??0);
 if(changes>0)recordDailyMemoryUpdated(db,id,before);
 return {changes,tier};
}

export function synchronizeMemoryMaterialColumns(db:DatabaseSync,ids:readonly string[]):number{
 if(!ids.length||!(db.prepare('PRAGMA table_info(memories)').all() as Array<{name:string}>).some(row=>row.name==='superseded_by'))return 0;
 const select=db.prepare('SELECT json FROM memories WHERE id=?');
 const update=db.prepare('UPDATE memories SET status=?,superseded_by=?,superseded_at=?,valid_from=?,valid_until=?,tier=?,kind=? WHERE id=?');
 let updated=0;
 for(const id of new Set(ids)){
  const row=select.get(id) as {json:string}|undefined;
  if(!row)continue;
  const material=memoryMaterialColumns(String(row.json));
  update.run(material.status,material.supersededBy,material.supersededAt,material.validFrom,material.validUntil,material.tier,material.kind,id);
  updated++;
 }
 return updated;
}

export function hasUnmaterializedMemoryRows(db:DatabaseSync):boolean{
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memories'").get())return false;
 if(!(db.prepare('PRAGMA table_info(memories)').all() as Array<{name:string}>).some(row=>row.name==='status'))return true;
 return Boolean(db.prepare("SELECT 1 FROM memories WHERE status IS NULL AND json_extract(json,'$.status') IS NOT NULL LIMIT 1").get());
}

export function backfillMemoryMaterialColumns(db:DatabaseSync,batchSize=500):number{
 const done=db.prepare("SELECT value FROM schema_meta WHERE key='memories_materialized_version'").get();
 if(done?.value==='1')return 0;
 let lastRowId=0,updated=0;
 const update=db.prepare('UPDATE memories SET status=?,superseded_by=?,superseded_at=?,valid_from=?,valid_until=?,tier=?,kind=? WHERE rowid=?');
 while(true){
  const rows=db.prepare('SELECT rowid AS row_id,json FROM memories WHERE rowid>? ORDER BY rowid LIMIT ?').all(lastRowId,batchSize) as Array<{row_id:number;json:string}>;
  if(!rows.length)break;
  for(const row of rows){
   const material=memoryMaterialColumns(String(row.json));
   update.run(material.status,material.supersededBy,material.supersededAt,material.validFrom,material.validUntil,material.tier,material.kind,row.row_id);
   lastRowId=row.row_id;updated++;
  }
  if(rows.length<batchSize)break;
 }
 db.prepare("INSERT INTO schema_meta(key,value,updated_at) VALUES('memories_materialized_version','1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(new Date().toISOString());
 return updated;
}

const memoryScopeAtSql=`CASE json_extract(e.value,'$.timeBasis') WHEN 'occurred' THEN coalesce(json_extract(e.value,'$.occurredAt'),json_extract(e.value,'$.recordedAt'),json_extract(e.value,'$.inferredAt'),json_extract(e.value,'$.capturedAt')) ELSE coalesce(json_extract(e.value,'$.recordedAt'),json_extract(e.value,'$.inferredAt'),json_extract(e.value,'$.capturedAt')) END`;
const memorySortAtExpr=(row:string)=>`CAST(round(coalesce(unixepoch(json_extract(${row}.json,'$.eventTime.start'),'subsec'),(SELECT MAX(unixepoch(${memoryScopeAtSql},'subsec')) FROM json_each(${row}.json,'$.evidence') e),unixepoch(${row}.created_at,'subsec'))*1000) AS INTEGER)`;
const memoryEventStartExpr=(row:string)=>`coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(${row}.json,'$.eventTime.start')),strftime('%Y-%m-%dT%H:%M:%fZ',(SELECT MIN(unixepoch(${memoryScopeAtSql},'subsec')) FROM json_each(${row}.json,'$.evidence') e),'unixepoch'),strftime('%Y-%m-%dT%H:%M:%fZ',${row}.created_at),${row}.created_at)`;
const memoryEventEndExpr=(row:string)=>`coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(${row}.json,'$.eventTime.end')),strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(${row}.json,'$.eventTime.start')),strftime('%Y-%m-%dT%H:%M:%fZ',(SELECT MAX(unixepoch(${memoryScopeAtSql},'subsec')) FROM json_each(${row}.json,'$.evidence') e),'unixepoch'),strftime('%Y-%m-%dT%H:%M:%fZ',${row}.created_at),${row}.created_at)`;
const memoryEventBasisExpr=(row:string)=>`coalesce(json_extract(${row}.json,'$.eventTime.basis'),(SELECT CASE WHEN MAX(CASE WHEN json_extract(e.value,'$.timeBasis')='occurred' AND json_extract(e.value,'$.occurredAt') IS NOT NULL THEN 1 ELSE 0 END)=1 THEN 'occurred' WHEN MAX(CASE WHEN json_extract(e.value,'$.recordedAt') IS NOT NULL THEN 1 ELSE 0 END)=1 THEN 'recorded' WHEN MAX(CASE WHEN json_extract(e.value,'$.inferredAt') IS NOT NULL THEN 1 ELSE 0 END)=1 THEN 'inferred' WHEN MAX(CASE WHEN coalesce(json_extract(e.value,'$.timeBasis'),'')='unknown' THEN 1 ELSE 0 END)=1 THEN 'unknown' ELSE 'observed' END FROM json_each(${row}.json,'$.evidence') e),'observed')`;

export const memoryStorageSchemaInstallation={owner:'memory',requires:[],install:memoryStorageSchema} as const satisfies SchemaInstallation;

/** Memory owns native cards, work/checkpoints and durable provider revocations.
 * Evidence dependencies reside in unified `evidence_links`. */
export function memoryStorageSchema(db:DatabaseSync){
 db.exec(`
 ${EVIDENCE_LINKS_DDL}
 CREATE TABLE IF NOT EXISTS schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL,sort_at INTEGER,event_start TEXT,event_end TEXT,event_time_basis TEXT);`);
 const memoryCols=db.prepare('PRAGMA table_info(memories)').all() as {name:string}[];
 for(const [column,definition] of [
  ['sort_at','INTEGER'],['event_start','TEXT'],['event_end','TEXT'],['event_time_basis','TEXT'],
  ['status','TEXT'],['superseded_by','TEXT'],['superseded_at','TEXT'],['valid_from','TEXT'],['valid_until','TEXT'],['tier','TEXT'],['kind','TEXT'],
 ] as const)if(!memoryCols.some(col=>col.name===column))db.exec(`ALTER TABLE memories ADD COLUMN ${column} ${definition}`);
 db.exec(`
 DROP TRIGGER IF EXISTS memories_sort_at_insert;
 DROP TRIGGER IF EXISTS memories_sort_at_update;
 DROP TRIGGER IF EXISTS memory_phase_dependency_removed;
 DROP TABLE IF EXISTS memory_dependencies;
 DROP TABLE IF EXISTS memory_batch_dependencies;
 DROP TABLE IF EXISTS memory_job_dependencies;
 CREATE INDEX IF NOT EXISTS memories_version ON memories(json_extract(json,'$.version'));
 CREATE INDEX IF NOT EXISTS memories_sort_order ON memories(sort_at DESC,created_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS memories_status_sort_order ON memories(json_extract(json,'$.status'),sort_at DESC,created_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS memories_event_window ON memories(event_start DESC,event_end DESC,id DESC);
 CREATE INDEX IF NOT EXISTS memories_fingerprint ON memories(json_extract(json,'$.fingerprint')) WHERE json_extract(json,'$.fingerprint') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memories_tier ON memories(json_extract(json,'$.tier')) WHERE json_extract(json,'$.tier') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memories_kind ON memories(json_extract(json,'$.kind')) WHERE json_extract(json,'$.kind') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memories_valid_from ON memories(julianday(json_extract(json,'$.validFrom'))) WHERE json_extract(json,'$.validFrom') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memories_valid_until ON memories(julianday(json_extract(json,'$.validUntil'))) WHERE json_extract(json,'$.validUntil') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memories_superseded_at ON memories(julianday(json_extract(json,'$.supersededAt'))) WHERE json_extract(json,'$.supersededBy') IS NOT NULL AND json_extract(json,'$.supersededAt') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memories_materialized_status_sort ON memories(status,superseded_by,sort_at DESC,created_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS memories_materialized_validity ON memories(valid_from,valid_until,status,superseded_by);
 CREATE INDEX IF NOT EXISTS memories_materialized_tier_kind ON memories(tier,kind,status,sort_at DESC);
 CREATE INDEX IF NOT EXISTS memories_materialized_pending ON memories(id) WHERE status IS NULL;
 CREATE TABLE IF NOT EXISTS memory_provider_evidence_revocations(id TEXT PRIMARY KEY,generation INTEGER NOT NULL,json TEXT NOT NULL,state TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS memory_jobs (id TEXT PRIMARY KEY,created_at TEXT NOT NULL,json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS memory_jobs_automatic ON memory_jobs(id) WHERE json_extract(json,'$.automatic')=1;
 CREATE INDEX IF NOT EXISTS memory_jobs_origin_key ON memory_jobs(json_extract(json,'$.originKey')) WHERE json_extract(json,'$.originKey') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memory_jobs_import_job_id ON memory_jobs(json_extract(json,'$.importJobId')) WHERE json_extract(json,'$.importJobId') IS NOT NULL;
 CREATE INDEX IF NOT EXISTS memory_jobs_created ON memory_jobs(created_at DESC,id DESC);
 CREATE TABLE IF NOT EXISTS memory_batches (id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES memory_jobs(id) ON DELETE CASCADE,idx INTEGER NOT NULL,json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS memory_checkpoints (key TEXT PRIMARY KEY,evidence_id TEXT NOT NULL,completed_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS memory_checkpoints_evidence ON memory_checkpoints(evidence_id);
 CREATE INDEX IF NOT EXISTS memory_batches_job ON memory_batches(job_id,idx);
`);
 if(db.prepare('SELECT 1 FROM memories WHERE sort_at IS NULL OR event_start IS NULL LIMIT 1').get()){
  db.exec(`UPDATE memories SET sort_at=${memorySortAtExpr('memories')},event_start=${memoryEventStartExpr('memories')},event_end=${memoryEventEndExpr('memories')},event_time_basis=${memoryEventBasisExpr('memories')} WHERE sort_at IS NULL OR event_start IS NULL`);
 }
 backfillMemoryMaterialColumns(db);
 installDailyEvidenceStats(db);
 ensureMemoryOperationChangeHook(db);
}
