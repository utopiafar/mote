import type {DatabaseSync} from 'node:sqlite';
import {availableFileAttachmentSql,readableFileSql} from './file-access.js';
import {localDateKey,normalizeTimeZone} from './plugins/insight-dates.js';

export const DAILY_EVIDENCE_STATS_DDL=`
  CREATE TABLE IF NOT EXISTS daily_evidence_stats(
    time_zone TEXT NOT NULL,
    date_key TEXT NOT NULL,
    record_kind TEXT NOT NULL CHECK(record_kind IN ('capture','memory')),
    source_kind TEXT NOT NULL,
    provenance_source_id TEXT NOT NULL DEFAULT '',
    content_role TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT '',
    event_time_basis TEXT NOT NULL DEFAULT '',
    evidence_count INTEGER NOT NULL CHECK(evidence_count>=0),
    PRIMARY KEY(time_zone,date_key,record_kind,source_kind,provenance_source_id,content_role,mime,event_time_basis)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS daily_evidence_stats_state(
    time_zone TEXT PRIMARY KEY,
    projection_version INTEGER NOT NULL,
    source_revision TEXT NOT NULL DEFAULT '',
    built_at TEXT NOT NULL
  ) WITHOUT ROWID;
`;

// v1 could double-count owner correction notes even with a current source revision.
const PROJECTION_VERSION=2;
const DEFAULT_TIME_ZONE='UTC';

type ProjectionRow={
  dateKey:string;
  recordKind:'capture'|'memory';
  sourceKind:string;
  sourceId:string;
  contentRole:string;
  mime:string;
  basis:string;
};
type CaptureRow={
  id:string;
  at:string|null;
  capture_source:string|null;
  provenance_source_id:string|null;
  content_role:string|null;
  mime:string|null;
  device_id:string|null;
  event_time_basis:string|null;
};
type MemoryRow={
  id:string;
  created_at:string;
  sort_at:number|null;
  event_start:string|null;
  valid_from:string|null;
};

function hasTable(db:DatabaseSync,name:string):boolean{
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function hasColumn(db:DatabaseSync,table:string,column:string):boolean{
  return hasTable(db,table)&&(db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).some(row=>row.name===column);
}

function projectionRevision(db:DatabaseSync):string{
  const parts:Record<string,unknown>={};
  if(hasColumn(db,'items','capture_source')){
    const canonical=hasColumn(db,'items','canonical_item_id')?' WHERE canonical_item_id IS NULL':'';
    // Keep both sums integral: adding one chunk must give the same revision
    // as scanning the entire vault, even after years of millisecond timestamps.
    parts.items=db.prepare(`SELECT COUNT(*) AS n,COALESCE(SUM(privacy_excluded),0) AS excluded,
      COALESCE(SUM(deleted_at IS NOT NULL),0) AS deleted,
      COALESCE(SUM(unixepoch(COALESCE(context_at,occurred_at))),0) AS seconds,
      COALESCE(SUM(round(unixepoch(COALESCE(context_at,occurred_at),'subsec')*1000)%1000),0) AS millis
      FROM items`+canonical).get();
  }
  if(hasTable(db,'connector_sync_state')){
    parts.sync=db.prepare('SELECT COUNT(*) AS n,COALESCE(SUM(current),0) AS current FROM connector_sync_state').get();
  }
  if(hasTable(db,'file_control_state')){
    // Only visibility and attachment lineage participate. Pins, processing
    // receipts, policies and temporary inputs do not change evidence counts.
    parts.files=db.prepare("SELECT COUNT(*) AS n,COALESCE(SUM(current),0) AS current FROM file_control_state WHERE kind IN ('file_head','file_version','capture_file')").get();
  }
  if(hasColumn(db,'memories','status')){
    parts.memories=db.prepare("SELECT COUNT(*) AS n,COALESCE(SUM(status='published'),0) AS published,COALESCE(SUM(superseded_by IS NOT NULL),0) AS superseded FROM memories").get();
  }
  return JSON.stringify(parts);
}

function timeZones(db:DatabaseSync):string[]{
  if(!hasTable(db,'daily_evidence_stats_state'))return [];
  return (db.prepare('SELECT time_zone FROM daily_evidence_stats_state ORDER BY time_zone').all() as Array<{time_zone:string}>).map(row=>row.time_zone);
}

function captureSelection(db:DatabaseSync):string{
  const clauses=[
    'items.fingerprint IS NOT NULL',
    'items.deleted_at IS NULL',
    'items.privacy_excluded=0',
    "COALESCE(items.privacy_collection,'content')!='activity'",
    "COALESCE(items.capture_source,'screen') NOT IN ('activity','device_event')",
  ];
  if(hasColumn(db,'items','canonical_item_id'))clauses.push('items.canonical_item_id IS NULL');
  if(hasTable(db,'connector_sync_state')){
    const fileHead=hasTable(db,'file_control_state')?" OR items.id IN (SELECT item_id FROM file_control_state WHERE kind='file_head')":'';
    clauses.push(`(NOT EXISTS(SELECT 1 FROM connector_sync_state v WHERE v.kind='source_version' AND v.content_text=items.id) OR EXISTS(SELECT 1 FROM connector_sync_state h WHERE h.kind='source_head' AND h.content_text=items.id AND h.current=1)${fileHead})`);
  }
  if(hasTable(db,'file_control_state')&&hasTable(db,'sources')&&hasTable(db,'connector_sync_state')&&db.prepare("SELECT 1 FROM file_control_state WHERE kind='file_version' LIMIT 1").get()){
    clauses.push(`(NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id='fv:'||items.id AND v.kind='file_version') OR ${readableFileSql('items.id')})`);
    clauses.push(availableFileAttachmentSql(db,'items.id'));
    if(hasTable(db,'evidence_links'))clauses.push("(EXISTS(SELECT 1 FROM file_control_state own WHERE own.id='fv:'||items.id AND own.kind='file_version') OR NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state parent ON parent.id='fv:'||l.owner_id AND parent.kind='file_version' WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=items.id AND l.role='file_evidence'))");
  }
  return clauses.join(' AND ');
}

function captureProjection(row:CaptureRow,timeZone:string):ProjectionRow|null{
  if(!row.at||!Number.isFinite(Date.parse(row.at)))return null;
  return {
    dateKey:localDateKey(row.at,timeZone),
    recordKind:'capture',
    sourceKind:row.capture_source??'screen',
    sourceId:row.provenance_source_id??`device:${row.device_id??''}`,
    contentRole:row.content_role??'',
    mime:row.mime??'',
    basis:row.event_time_basis??'observed',
  };
}

function readCapture(db:DatabaseSync,id:string):CaptureRow|undefined{
  if(!hasColumn(db,'items','capture_source'))return undefined;
  return db.prepare(`SELECT id,COALESCE(context_at,occurred_at) AS at,capture_source,provenance_source_id,content_role,mime,device_id,event_time_basis
    FROM items WHERE id=? AND ${captureSelection(db)}`).get(id) as CaptureRow|undefined;
}

function memoryProjection(row:MemoryRow,timeZone:string):ProjectionRow|null{
  const eventIso=row.event_start&&Number.isFinite(Date.parse(row.event_start))
    ?new Date(row.event_start).toISOString()
    :row.valid_from&&Number.isFinite(Date.parse(row.valid_from))
      ?new Date(row.valid_from).toISOString()
      :typeof row.sort_at==='number'&&Number.isFinite(row.sort_at)&&row.sort_at>0
        ?new Date(row.sort_at).toISOString()
        :row.created_at;
  if(!Number.isFinite(Date.parse(eventIso)))return null;
  return {dateKey:localDateKey(eventIso,timeZone),recordKind:'memory',sourceKind:'memory',sourceId:'',contentRole:'',mime:'',basis:'occurred'};
}

function memoryEventStartColumn(db:DatabaseSync):string{
  return hasColumn(db,'memories','event_time_start')?'event_time_start':'event_start';
}

function applyDelta(db:DatabaseSync,timeZone:string,row:ProjectionRow,delta:number):void{
  if(delta<0){
    db.prepare(`UPDATE daily_evidence_stats SET evidence_count=evidence_count+? WHERE time_zone=? AND date_key=? AND record_kind=?
      AND source_kind=? AND provenance_source_id=? AND content_role=? AND mime=? AND event_time_basis=?`).run(
      delta,timeZone,row.dateKey,row.recordKind,row.sourceKind,row.sourceId,row.contentRole,row.mime,row.basis,
    );
  }else{
    db.prepare(`INSERT INTO daily_evidence_stats(time_zone,date_key,record_kind,source_kind,provenance_source_id,content_role,mime,event_time_basis,evidence_count)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(time_zone,date_key,record_kind,source_kind,provenance_source_id,content_role,mime,event_time_basis)
      DO UPDATE SET evidence_count=evidence_count+excluded.evidence_count`).run(
      timeZone,row.dateKey,row.recordKind,row.sourceKind,row.sourceId,row.contentRole,row.mime,row.basis,delta,
    );
  }
  if(delta<0)db.prepare('DELETE FROM daily_evidence_stats WHERE time_zone=? AND evidence_count<=0').run(timeZone);
}

function finishIncremental(db:DatabaseSync,timeZone:string):void{
  db.prepare(`INSERT INTO daily_evidence_stats_state(time_zone,projection_version,source_revision,built_at) VALUES(?,?,?,?)
    ON CONFLICT(time_zone) DO UPDATE SET projection_version=excluded.projection_version,source_revision=excluded.source_revision`).run(
    timeZone,PROJECTION_VERSION,projectionRevision(db),new Date().toISOString(),
  );
}

function changeCapture(db:DatabaseSync,before:CaptureRow|undefined,after:CaptureRow|undefined):void{
  for(const timeZone of timeZones(db)){
    const previous=before?captureProjection(before,timeZone):null;
    const next=after?captureProjection(after,timeZone):null;
    if(previous&&next&&JSON.stringify(previous)===JSON.stringify(next))continue;
    if(previous)applyDelta(db,timeZone,previous,-1);
    if(next)applyDelta(db,timeZone,next,1);
    finishIncremental(db,timeZone);
  }
}

function changeMemory(db:DatabaseSync,before:MemoryRow|undefined,after:MemoryRow|undefined):void{
  for(const timeZone of timeZones(db)){
    const previous=before?memoryProjection(before,timeZone):null;
    const next=after?memoryProjection(after,timeZone):null;
    if(previous&&next&&JSON.stringify(previous)===JSON.stringify(next))continue;
    if(previous)applyDelta(db,timeZone,previous,-1);
    if(next)applyDelta(db,timeZone,next,1);
    finishIncremental(db,timeZone);
  }
}

function readMemory(db:DatabaseSync,id:string):MemoryRow|undefined{
  if(!hasColumn(db,'memories','status'))return undefined;
  const eventStart=memoryEventStartColumn(db);
  return db.prepare(`SELECT id,created_at,sort_at,${eventStart} AS event_start,valid_from FROM memories
    WHERE id=? AND status='published' AND superseded_by IS NULL AND (valid_until IS NULL OR julianday(valid_until)>julianday(?))`).get(id,new Date().toISOString()) as MemoryRow|undefined;
}

/** Fresh captures start visible to the owner, undeleted and canonical. Count
 * every inserted row in the revision, including activity-only observations,
 * but project only eligible evidence. Never certify unrelated changes by
 * replacing the whole source revision. Old or stale states heal on read. */
export function recordDailyCapturesInserted(db:DatabaseSync,ids:Iterable<string>):void{
  const zones=timeZones(db);
  if(!zones.length)return;
  const rows=db.prepare(`SELECT id,COALESCE(context_at,occurred_at) AS at,capture_source,provenance_source_id,
    content_role,mime,device_id,event_time_basis,(${captureSelection(db)}) AS eligible
    FROM items WHERE id IN (SELECT value FROM json_each(?)) AND canonical_item_id IS NULL`)
    .all(JSON.stringify([...ids])) as (CaptureRow&{eligible:number})[];
  if(!rows.length)return;
  let seconds=0,millis=0;
  for(const row of rows){
    const ms=Date.parse(row.at!);
    if(Number.isFinite(ms)){seconds+=Math.floor(ms/1000);millis+=ms%1000;}
  }
  for(const timeZone of zones){
    const deltas=new Map<string,{row:ProjectionRow;count:number}>();
    for(const row of rows){
      if(!row.eligible)continue;
      const projection=captureProjection(row,timeZone);
      if(!projection)continue;
      const key=JSON.stringify(projection),prior=deltas.get(key);
      if(prior)prior.count++;
      else deltas.set(key,{row:projection,count:1});
    }
    for(const {row,count} of deltas.values())applyDelta(db,timeZone,row,count);
  }
  db.prepare(`UPDATE daily_evidence_stats_state SET source_revision=json_set(source_revision,
    '$.items.n',json_extract(source_revision,'$.items.n')+?,
    '$.items.seconds',json_extract(source_revision,'$.items.seconds')+?,
    '$.items.millis',json_extract(source_revision,'$.items.millis')+?)
    WHERE projection_version=? AND json_valid(source_revision)`).run(BigInt(rows.length),BigInt(seconds),BigInt(millis),PROJECTION_VERSION);
}

export function recordDailyCaptureUpdated(db:DatabaseSync,id:string,before:CaptureRow|undefined):void{
  const after=readCapture(db,id);
  // Extending an activity-only state series affects neither daily counts
  // nor the original event time. Leave unrelated stale revisions intact.
  if(before||after)changeCapture(db,before,after);
}

export function captureDailyProjectionSnapshot(db:DatabaseSync,id:string):CaptureRow|undefined{
  return readCapture(db,id);
}

export function recordDailyCaptureRemoved(db:DatabaseSync,before:CaptureRow|undefined):void{
  changeCapture(db,before,undefined);
}

export function recordDailyMemoryInserted(db:DatabaseSync,id:string):void{
  changeMemory(db,undefined,readMemory(db,id));
}

export function recordDailyMemoryUpdated(db:DatabaseSync,id:string,before:MemoryRow|undefined):void{
  changeMemory(db,before,readMemory(db,id));
}

export function memoryDailyProjectionSnapshot(db:DatabaseSync,id:string):MemoryRow|undefined{
  return readMemory(db,id);
}

export function recordDailyMemoryRemoved(db:DatabaseSync,before:MemoryRow|undefined):void{
  changeMemory(db,before,undefined);
}

export function rebuildDailyEvidenceStats(db:DatabaseSync,requestedTimeZone=DEFAULT_TIME_ZONE):number{
  const timeZone=normalizeTimeZone(requestedTimeZone);
  const own=!db.isTransaction;
  if(own)db.exec('BEGIN IMMEDIATE');
  try{
    db.exec(DAILY_EVIDENCE_STATS_DDL);
    const grouped=new Map<string,{row:ProjectionRow;count:number}>();
    const add=(row:ProjectionRow|null)=>{
      if(!row)return;
      const key=JSON.stringify(row);
      const current=grouped.get(key);
      if(current)current.count++;
      else grouped.set(key,{row,count:1});
    };
    if(hasColumn(db,'items','capture_source')){
      const rows=db.prepare(`SELECT id,COALESCE(context_at,occurred_at) AS at,capture_source,provenance_source_id,content_role,mime,device_id,event_time_basis
        FROM items WHERE ${captureSelection(db)}`).iterate() as Iterable<CaptureRow>;
      for(const row of rows)add(captureProjection(row,timeZone));
    }
    if(hasColumn(db,'memories','status')){
      const eventStart=memoryEventStartColumn(db);
      const rows=db.prepare(`SELECT id,created_at,sort_at,${eventStart} AS event_start,valid_from FROM memories
        WHERE status='published' AND superseded_by IS NULL AND (valid_until IS NULL OR julianday(valid_until)>julianday(?))`).iterate(new Date().toISOString()) as Iterable<MemoryRow>;
      for(const row of rows)add(memoryProjection(row,timeZone));
    }
    db.prepare('DELETE FROM daily_evidence_stats WHERE time_zone=?').run(timeZone);
    // A first request for a new time zone can build a full year of buckets.
    // Write the projection in one statement, independent of the number of dates.
    db.prepare(`INSERT INTO daily_evidence_stats(time_zone,date_key,record_kind,source_kind,provenance_source_id,content_role,mime,event_time_basis,evidence_count)
      SELECT ?,value->>'$.row.dateKey',value->>'$.row.recordKind',value->>'$.row.sourceKind',value->>'$.row.sourceId',
        value->>'$.row.contentRole',value->>'$.row.mime',value->>'$.row.basis',value->>'count'
      FROM json_each(?)`).run(timeZone,JSON.stringify([...grouped.values()]));
    finishIncremental(db,timeZone);
    if(own)db.exec('COMMIT');
    return grouped.size;
  }catch(error){
    if(own&&db.isTransaction)db.exec('ROLLBACK');
    throw error;
  }
}

export function rebuildAllDailyEvidenceStats(db:DatabaseSync):void{
  for(const timeZone of timeZones(db))rebuildDailyEvidenceStats(db,timeZone);
}

export function installDailyEvidenceStats(db:DatabaseSync):void{
  db.exec(DAILY_EVIDENCE_STATS_DDL);
  const zones=new Set([DEFAULT_TIME_ZONE,normalizeTimeZone()]);
  for(const timeZone of zones){
    const state=db.prepare('SELECT projection_version FROM daily_evidence_stats_state WHERE time_zone=?').get(timeZone) as {projection_version:number}|undefined;
    if(state?.projection_version!==PROJECTION_VERSION)rebuildDailyEvidenceStats(db,timeZone);
  }
}

export function ensureDailyEvidenceStats(db:DatabaseSync,timeZone:string):void{
  if(!hasTable(db,'daily_evidence_stats_state'))installDailyEvidenceStats(db);
  const normalized=normalizeTimeZone(timeZone);
  const state=db.prepare('SELECT projection_version,source_revision FROM daily_evidence_stats_state WHERE time_zone=?').get(normalized) as {projection_version:number;source_revision:string}|undefined;
  if(state?.projection_version!==PROJECTION_VERSION||state.source_revision!==projectionRevision(db))rebuildDailyEvidenceStats(db,normalized);
}

export function prepareDailyEvidenceStatsForWrites(db:DatabaseSync):void{
  for(const timeZone of timeZones(db))ensureDailyEvidenceStats(db,timeZone);
}

export interface DailyEvidenceCountRow{
  readonly dateKey:string;
  readonly recordKind:'capture'|'memory';
  readonly sourceKind:string;
  readonly sourceId:string;
  readonly contentRole:string;
  readonly mime:string;
  readonly basis:string;
  readonly count:number;
}

export function readDailyEvidenceStats(db:DatabaseSync,startDate:string,endDate:string,timeZone:string):DailyEvidenceCountRow[]{
  ensureDailyEvidenceStats(db,timeZone);
  return db.prepare(`SELECT date_key AS dateKey,record_kind AS recordKind,source_kind AS sourceKind,provenance_source_id AS sourceId,
    content_role AS contentRole,mime,event_time_basis AS basis,evidence_count AS count
    FROM daily_evidence_stats WHERE time_zone=? AND date_key>=? AND date_key<=? ORDER BY date_key,record_kind,source_kind`).all(timeZone,startDate,endDate) as unknown as DailyEvidenceCountRow[];
}
