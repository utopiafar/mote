import type {QueryInput} from '@mote/agent';
import {
  usageCaptureKinds, type MeasuredCount, type UsageActivity, type UsageActivityKind, type UsageCaptureKind,
  type UsageFailure, type UsageFailureKind, type UsageRetryResult, type UsageStatisticsCounts,
  type UsageStatisticsPage, type UsageStatisticsSummary, type UsageToolResult, type UsageTurnResult,
} from '@mote/shared';
import {dayBuckets, type CivilDay} from './civil-dates.js';
import type {EvidenceStore} from './evidence-store.js';
import {installSchemaPlan, type SchemaInstallation} from './schema-installation.js';

type ToolObservation = Parameters<NonNullable<QueryInput['onHostToolAttempt']>>[0];
type RunObservation = Parameters<NonNullable<QueryInput['onHostRunEvent']>>[0];
type Range = {from:string;to:string;timeZone:string};
export type StatisticsCursor = {at:string;key:string};
type PageQuery = {limit:number;cursor?:StatisticsCursor};
type Window = Pick<CivilDay,'after'|'before'>;
const dayMs = 86_400_000;
const iso = (at:number) => new Date(at).toISOString();

export const usageStatisticsSchemaInstallation = {
  owner:'usage-statistics', requires:[],
  prerequisites:[
    {owner:'conversation-turn-storage',objects:[{type:'table',name:'conversation_turns'}]},
    {owner:'execution',objects:[{type:'table',name:'jobs'}]},
  ],
  install(db) { db.exec(`
    CREATE INDEX IF NOT EXISTS statistics_turn_created ON conversation_turns(json_extract(json,'$.createdAt'),id);
    CREATE INDEX IF NOT EXISTS statistics_failure_at ON jobs(json_extract(failure_json,'$.at'),id) WHERE failure_json IS NOT NULL;
    DROP TABLE IF EXISTS usage_tool_coverage;
    DROP TABLE IF EXISTS usage_tool_attempts;
  `); },
} as const satisfies SchemaInstallation;

const captureKind = `CASE
  WHEN json_extract(items.payload_json,'$.source')='screen' THEN CASE
    WHEN json_extract(items.payload_json,'$.platform')='android' THEN CASE
      WHEN json_extract(items.payload_json,'$.metadata.collector.method')='media_projection' THEN 'projection'
      WHEN json_extract(items.payload_json,'$.metadata.collector.method') IS NULL THEN 'unknownScreen'
      ELSE 'screen' END
    ELSE 'screen' END
  WHEN json_extract(items.payload_json,'$.source')='ui_page' THEN 'page'
  WHEN json_extract(items.payload_json,'$.source') IN ('notification','device_event') THEN 'system'
  ELSE 'other' END`;
// Capture activity covers collected observations and notes. Connector file
// revisions and evidence excerpts belong to their own archive surfaces.
const visibleCapture = `items.fingerprint IS NOT NULL AND items.deleted_at IS NULL
  AND json_extract(items.payload_json,'$.source') IN ('screen','ui_page','notification','device_event','activity','media','note','event')
  AND (NOT EXISTS(SELECT 1 FROM connector_sync_state v WHERE v.kind='source_version' AND v.content_text=items.id)
    OR EXISTS(SELECT 1 FROM connector_sync_state h WHERE h.kind='source_head' AND h.content_text=items.id AND h.current=1))
  AND NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id='fv:'||items.id AND v.kind='file_version')
  AND NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state v ON v.id='fv:'||l.owner_id AND v.kind='file_version' WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=items.id AND l.role='file_evidence')`;
const turnAt = "json_extract(t.json,'$.createdAt')";
const turnState = "coalesce(json_extract(t.json,'$.status'),'completed')";
const processingAt = "json_extract(e.failure_json,'$.at')";
const processingFrom = `FROM jobs e
  JOIN items ON items.id=substr(e.operation_id,7) AND items.fingerprint IS NOT NULL AND items.deleted_at IS NULL
  WHERE e.failure_json IS NOT NULL
  AND e.kind IN ('images.ocr','images.understanding','images.derived')
  AND json_extract(e.failure_json,'$.state') IN ('failed','waiting')
  AND json_extract(e.failure_json,'$.category') IN ('permanent','transient')
  AND coalesce(json_extract(e.failure_json,'$.admissionWaiting'),0)=0
  AND coalesce(json_extract(e.failure_json,'$.executionStarted'),1)=1`;

function dates({from,to,timeZone}:Range) {
  return dayBuckets(iso(Date.parse(from)-dayMs),iso(Date.parse(to)+2*dayMs),timeZone).filter(day=>day.day>=from&&day.day<=to);
}
function emptyCaptureCounts():UsageStatisticsCounts['captures'] {
  return Object.fromEntries(usageCaptureKinds.map(kind=>[kind,0])) as UsageStatisticsCounts['captures'];
}
function safeCode(value:unknown) {return typeof value==='string'&&/^[a-z][a-z0-9_.:-]{0,99}$/.test(value)?value:null;}
const keyOf = (item:{kind:string;id:string}) => `${item.kind}:${item.id}`;
function seek(cursor?:StatisticsCursor) {return [cursor?.at??null,cursor?.at??null,cursor?.at??null,cursor?.key??null];}
function page<T extends {at:string;kind:string;id:string}>(rows:T[],limit:number):UsageStatisticsPage<T> {
  rows.sort((a,b)=>a.at===b.at?(keyOf(a)<keyOf(b)?1:-1):a.at<b.at?1:-1);
  const items=rows.slice(0,limit),last=items.at(-1);
  return {items,nextCursor:last&&rows.length>limit?Buffer.from(JSON.stringify({at:last.at,key:keyOf(last)})).toString('base64url'):null};
}

/** Owner-only read model. Captures and turns retain their domain deletion and
 * visibility rules; tool measurements store only Host execution metadata. */
export class UsageStatistics {
  private readonly startedAt:string;
  private missingSince:string|null;
  private missingUntil:string|null;
  private pendingCoverage=false;
  constructor(private readonly store:EvidenceStore,private readonly now=Date.now) {
    installSchemaPlan(store.db,[usageStatisticsSchemaInstallation]);
    store.db.prepare("INSERT OR IGNORE INTO runtime_state(key,value) VALUES('usage-tool-coverage',?)").run(JSON.stringify({started_at:iso(now()),missing_since:null,missing_until:null}));
    const coverage=JSON.parse(String(store.db.prepare("SELECT value FROM runtime_state WHERE key='usage-tool-coverage'").get()!.value)) as {started_at:string;missing_since:string|null;missing_until:string|null};
    this.startedAt=String(coverage.started_at);
    this.missingSince=typeof coverage.missing_since==='string'?coverage.missing_since:null;
    this.missingUntil=typeof coverage.missing_until==='string'?coverage.missing_until:null;
    // Interrupted deliveries have a measured start and an unknown outcome.
    store.db.prepare("UPDATE plugin_control_state SET revision='unknown' WHERE kind='usage_tool_attempt' AND revision='running'").run();
  }

  private record(write:()=>void) {
    try {write();}
    catch {
      // A full vault must not fail the owner action or turn lost observations
      // into exact zeroes. Preserve the first coverage gap when writing resumes.
      this.missingUntil=iso(this.now());
      this.missingSince??=this.missingUntil;
      this.pendingCoverage=true;
    }
    if(!this.pendingCoverage)return;
    try {
      this.store.db.prepare("UPDATE runtime_state SET value=? WHERE key='usage-tool-coverage'").run(JSON.stringify({started_at:this.startedAt,missing_since:this.missingSince,missing_until:this.missingUntil}));
      this.pendingCoverage=false;
    }catch {/* The live view reports the gap until the vault can write it. */}
  }

  observeTool(event:ToolObservation) {
    this.record(()=>{
      if(event.kind==='started'){
        const tool=/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(event.tool)?event.tool:'unknown_tool';
        const at=iso(this.now());
        this.store.db.prepare("INSERT OR IGNORE INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'usage_tool_attempt','running',?,?,1,?,?)")
          .run(`uta:${event.id}`,event.runId,tool,JSON.stringify({id:event.id,attempt_id:event.attemptId,duration_ms:null,reason:null,retry:null}),at,at);
      }else this.store.db.prepare("UPDATE plugin_control_state SET revision=?,metadata_json=json_set(metadata_json,'$.duration_ms',?,'$.reason',?) WHERE id=? AND kind='usage_tool_attempt' AND revision='running'")
        .run(event.result,event.durationMs,safeCode(event.reason),`uta:${event.id}`);
    });
  }

  observeRun(envelope:RunObservation) {
    if(envelope.event.type!=='run.terminal'||envelope.attemptId===null)return;
    const {kind}=envelope.event.terminal;
    if(kind==='yielded')return;
    const result=kind==='completed'?'completed':kind==='cancelled'?'cancelled':'failed';
    // The same Host run issued a different attempt. This records the run's
    // retry outcome, independent of which tools a later attempt invoked.
    this.record(()=>{this.store.db.prepare("UPDATE plugin_control_state SET metadata_json=json_set(metadata_json,'$.retry',?) WHERE kind='usage_tool_attempt' AND item_id=? AND json_extract(metadata_json,'$.attempt_id')<>? AND revision='failed'")
      .run(result,envelope.identity.runId,envelope.attemptId);});
  }

  summary(range:Range):UsageStatisticsSummary {
    const days=dates(range),window=days.length?{after:days[0].after,before:days.at(-1)!.before}:undefined;
    const unknown:MeasuredCount={value:null,partial:true};
    if(!window){
      return {total:{captures:emptyCaptureCounts(),turns:0,turnFailures:0,processingFailures:0,toolCalls:unknown,toolFailures:unknown},days:[],tools:[]};
    }
    const db=this.store.db;
    const tools=db.prepare(`SELECT content_text AS name,count(*) AS calls,sum(revision='failed') AS failures FROM plugin_control_state
      WHERE kind='usage_tool_attempt' AND created_at>=? AND created_at<? GROUP BY content_text ORDER BY calls DESC,content_text LIMIT 10`).all(window.after,window.before)
      .map(row=>({name:String(row.name),calls:Number(row.calls),failures:Number(row.failures)}));
    const bucketParam=JSON.stringify(days.map((d,idx)=>({idx,after:d.after,before:d.before})));
    const bucketCte="WITH b(idx,after_at,before_at) AS (SELECT CAST(json_extract(value,'$.idx') AS INTEGER),json_extract(value,'$.after'),json_extract(value,'$.before') FROM json_each(?))";
    const daily=days.map(d=>({
      day:d.day,after:d.after,before:d.before,captures:emptyCaptureCounts(),
      turns:0,turnFailures:0,processingFailures:0,toolTotal:0,toolFailed:0,toolUnknown:0,
    }));
    for(const row of db.prepare(`${bucketCte} SELECT b.idx,${captureKind} AS capture_kind,count(*) AS total
      FROM b CROSS JOIN items ON items.occurred_at>=b.after_at AND items.occurred_at<b.before_at
      WHERE ${visibleCapture} GROUP BY b.idx,capture_kind`).all(bucketParam)){
      daily[Number(row.idx)]!.captures[row.capture_kind as UsageCaptureKind]=Number(row.total);
    }
    for(const row of db.prepare(`${bucketCte} SELECT b.idx,count(*) AS total,sum(${turnState}='failed') AS failed
      FROM b CROSS JOIN conversation_turns t ON ${turnAt}>=b.after_at AND ${turnAt}<b.before_at
      GROUP BY b.idx`).all(bucketParam)){
      const entry=daily[Number(row.idx)]!;
      entry.turns=Number(row.total);
      entry.turnFailures=Number(row.failed??0);
    }
    for(const row of db.prepare(`${bucketCte} SELECT b.idx,count(*) AS n
      FROM b CROSS JOIN jobs e ON e.failure_json IS NOT NULL AND ${processingAt}>=b.after_at AND ${processingAt}<b.before_at
      JOIN items ON items.id=substr(e.operation_id,7) AND items.fingerprint IS NOT NULL AND items.deleted_at IS NULL
      WHERE e.kind IN ('images.ocr','images.understanding','images.derived')
        AND json_extract(e.failure_json,'$.state') IN ('failed','waiting')
        AND json_extract(e.failure_json,'$.category') IN ('permanent','transient')
        AND coalesce(json_extract(e.failure_json,'$.admissionWaiting'),0)=0
        AND coalesce(json_extract(e.failure_json,'$.executionStarted'),1)=1
      GROUP BY b.idx`).all(bucketParam)){
      daily[Number(row.idx)]!.processingFailures=Number(row.n);
    }
    const windowBeforeCoverage=window.before<=this.startedAt;
    if(!windowBeforeCoverage){
      for(const row of db.prepare(`${bucketCte} SELECT b.idx,count(*) AS total,sum(a.revision='failed') AS failed,
        sum(a.revision IN ('running','unknown')) AS unknown
        FROM b CROSS JOIN plugin_control_state a ON a.kind='usage_tool_attempt' AND a.created_at>=b.after_at AND a.created_at<b.before_at
        GROUP BY b.idx`).all(bucketParam)){
        const entry=daily[Number(row.idx)]!;
        entry.toolTotal=Number(row.total);
        entry.toolFailed=Number(row.failed??0);
        entry.toolUnknown=Number(row.unknown??0);
      }
    }
    const totalCaptures=emptyCaptureCounts();
    let totalTurns=0,totalTurnFailures=0,totalProcessingFailures=0,totalToolCalls=0,totalToolFailures=0,totalToolUnknown=0;
    const hasGap=(w:Window)=>w.after<this.startedAt||Boolean(this.missingSince&&this.missingUntil&&w.before>this.missingSince&&w.after<=this.missingUntil);
    const daySummaries=daily.map(entry=>{
      for(const kind of usageCaptureKinds)totalCaptures[kind]+=entry.captures[kind];
      totalTurns+=entry.turns;totalTurnFailures+=entry.turnFailures;totalProcessingFailures+=entry.processingFailures;
      totalToolCalls+=entry.toolTotal;totalToolFailures+=entry.toolFailed;totalToolUnknown+=entry.toolUnknown;
      const beforeCoverage=entry.before<=this.startedAt;
      const gap=hasGap(entry);
      return {
        day:entry.day,captures:entry.captures,turns:entry.turns,turnFailures:entry.turnFailures,processingFailures:entry.processingFailures,
        toolCalls:beforeCoverage?unknown:{value:entry.toolTotal,partial:gap},
        toolFailures:beforeCoverage?unknown:{value:entry.toolFailed,partial:gap||entry.toolUnknown>0},
      };
    });
    const windowGap=hasGap(window);
    const total:UsageStatisticsCounts={
      captures:totalCaptures,turns:totalTurns,turnFailures:totalTurnFailures,processingFailures:totalProcessingFailures,
      toolCalls:windowBeforeCoverage?unknown:{value:totalToolCalls,partial:windowGap},
      toolFailures:windowBeforeCoverage?unknown:{value:totalToolFailures,partial:windowGap||totalToolUnknown>0},
    };
    return {total,days:daySummaries,tools};
  }

  day(date:string,timeZone:string,query:PageQuery&{kind?:UsageActivityKind}):UsageStatisticsPage<UsageActivity> {
    const window=dates({from:date,to:date,timeZone})[0];
    if(!window)return page([],query.limit);
    const db=this.store.db,rows:UsageActivity[]=[],{kind,limit,cursor}=query,{after,before}=window;
    const params=[after,before,...seek(cursor),limit+1];
    if(!kind||kind==='capture'){
      for(const row of db.prepare(`SELECT id,occurred_at AS at,${captureKind} AS kind,asset_hash IS NOT NULL AS image,
        json_extract(payload_json,'$.appName') AS app,json_extract(payload_json,'$.deviceName') AS device
        FROM items WHERE occurred_at>=? AND occurred_at<? AND ${visibleCapture}
        AND (? IS NULL OR occurred_at<? OR (occurred_at=? AND 'capture:' || items.id<?))
        ORDER BY occurred_at DESC,id DESC LIMIT ?`).all(...params)){
        rows.push({kind:'capture',id:String(row.id),at:String(row.at),captureKind:row.kind as UsageCaptureKind,
          hasImage:Boolean(row.image),appName:String(row.app??''),deviceName:String(row.device??'')});
      }
    }
    if(!kind||kind==='turn'){
      for(const row of db.prepare(`SELECT t.id,${turnAt} AS at,${turnState} AS state FROM conversation_turns t
        WHERE ${turnAt}>=? AND ${turnAt}<? AND (? IS NULL OR ${turnAt}<? OR (${turnAt}=? AND 'turn:' || t.id<?))
        ORDER BY at DESC,t.id DESC LIMIT ?`).all(...params)){
        rows.push({kind:'turn',id:String(row.id),at:String(row.at),state:row.state as UsageTurnResult});
      }
    }
    if(!kind||kind==='tool'){
      for(const row of db.prepare(`SELECT json_extract(metadata_json,'$.id') AS id,created_at AS at,content_text AS tool,revision AS result,json_extract(metadata_json,'$.duration_ms') AS duration_ms FROM plugin_control_state
        WHERE kind='usage_tool_attempt' AND created_at>=? AND created_at<? AND (? IS NULL OR created_at<? OR (created_at=? AND 'tool:' || json_extract(metadata_json,'$.id')<?))
        ORDER BY created_at DESC,json_extract(metadata_json,'$.id') DESC LIMIT ?`).all(...params)){
        rows.push({kind:'tool',id:String(row.id),at:String(row.at),name:String(row.tool),state:row.result as UsageToolResult,
          durationMs:typeof row.duration_ms==='number'?row.duration_ms:null});
      }
    }
    return page(rows,limit);
  }

  failures(range:Range,query:PageQuery&{kind:UsageFailureKind}):UsageStatisticsPage<UsageFailure> {
    const days=dates(range),window=days.length?{after:days[0].after,before:days.at(-1)!.before}:undefined;
    if(!window)return page([],query.limit);
    const {kind,cursor,limit}=query,db=this.store.db;
    const params=[window.after,window.before,...seek(cursor),limit+1];
    if(kind==='tool'){
      const rows=db.prepare(`SELECT json_extract(metadata_json,'$.id') AS id,created_at AS at,content_text AS tool,json_extract(metadata_json,'$.reason') AS reason,json_extract(metadata_json,'$.retry') AS retry FROM plugin_control_state
        WHERE kind='usage_tool_attempt' AND revision='failed' AND created_at>=? AND created_at<? AND (? IS NULL OR created_at<? OR (created_at=? AND 'tool:' || json_extract(metadata_json,'$.id')<?))
        ORDER BY created_at DESC,json_extract(metadata_json,'$.id') DESC LIMIT ?`).all(...params);
      return page(rows.map(row=>({kind,id:String(row.id),at:String(row.at),tool:String(row.tool),reason:safeCode(row.reason),retry:(row.retry??'unrecorded') as UsageRetryResult})),limit);
    }
    if(kind==='turn'){
      const rows=db.prepare(`SELECT t.id,${turnAt} AS at,coalesce(json_extract(t.json,'$.error.code'),json_extract(r.json,'$.error.code')) AS reason
        FROM conversation_turns t LEFT JOIN query_runs r ON r.id=json_extract(t.json,'$.runId')
        WHERE ${turnState}='failed' AND ${turnAt}>=? AND ${turnAt}<? AND (? IS NULL OR ${turnAt}<? OR (${turnAt}=? AND 'turn:' || t.id<?))
        ORDER BY at DESC,t.id DESC LIMIT ?`).all(...params);
      // A retained failed turn has no persisted link to a later owner resend.
      return page(rows.map(row=>({kind,id:String(row.id),at:String(row.at),reason:safeCode(row.reason),retry:'unrecorded'})),limit);
    }
    const rows=db.prepare(`SELECT e.id AS id,${processingAt} AS at,json_extract(e.failure_json,'$.code') AS reason,e.state,e.attempts,
      json_extract(e.failure_json,'$.attempt') AS failed_attempt ${processingFrom}
      AND ${processingAt}>=? AND ${processingAt}<? AND (? IS NULL OR ${processingAt}<? OR (${processingAt}=? AND 'processing:' || e.id<?))
      ORDER BY at DESC,e.id DESC LIMIT ?`).all(...params);
    return page(rows.map(row=>({kind,id:String(row.id),at:String(row.at),reason:safeCode(row.reason),retry:processingRetry(row)})),limit);
  }
}

function processingRetry(row:{[key:string]:unknown}):UsageRetryResult {
  if(row.state==='succeeded')return 'completed';
  if(row.state==='waiting'||row.state==='running'||row.state==='cancelled')return row.state;
  return row.state==='failed'&&Number(row.attempts)>1&&row.failed_attempt===row.attempts?'failed':'unrecorded';
}
