import type {QueryInput} from '@mote/agent';
import {
  usageCaptureKinds, type MeasuredCount, type UsageActivity, type UsageActivityKind, type UsageCaptureKind,
  type UsageFailure, type UsageFailureKind, type UsageRetryResult, type UsageStatisticsCounts,
  type UsageStatisticsPage, type UsageStatisticsSummary, type UsageToolResult, type UsageTurnResult,
} from '@mote/shared';
import {dayBuckets, type CivilDay} from './civil-dates.js';
import type {EvidenceStore} from './evidence-store.js';

type ToolObservation = Parameters<NonNullable<QueryInput['onHostToolAttempt']>>[0];
type RunObservation = Parameters<NonNullable<QueryInput['onHostRunEvent']>>[0];
type Range = {from:string;to:string;timeZone:string};
export type StatisticsCursor = {at:string;key:string};
type PageQuery = {limit:number;cursor?:StatisticsCursor};
type Window = Pick<CivilDay,'after'|'before'>;
const dayMs = 86_400_000;
const iso = (at:number) => new Date(at).toISOString();

const captureKind = `CASE
  WHEN (items.payload_json#>>'{source}')='screen' THEN CASE
    WHEN (items.payload_json#>>'{platform}')='android' THEN CASE
      WHEN (items.payload_json#>>'{metadata,collector,method}')='media_projection' THEN 'projection'
      WHEN (items.payload_json#>>'{metadata,collector,method}') IS NULL THEN 'unknownScreen'
      ELSE 'screen' END
    ELSE 'screen' END
  WHEN (items.payload_json#>>'{source}')='ui_page' THEN 'page'
  WHEN (items.payload_json#>>'{source}') IN ('notification','device_event') THEN 'system'
  ELSE 'other' END`;
// Capture activity covers collected observations and notes. Connector file
// revisions and evidence excerpts belong to their own archive surfaces.
const visibleCapture = `items.fingerprint IS NOT NULL AND items.deleted_at IS NULL AND NOT items.privacy_excluded
  AND (items.payload_json#>>'{source}') IN ('screen','ui_page','notification','device_event','activity','media','note','event')
  AND (NOT EXISTS(SELECT 1 FROM connector_sync_state v WHERE v.kind='source_version' AND v.content_text=items.id)
    OR EXISTS(SELECT 1 FROM connector_sync_state h WHERE h.kind='source_head' AND h.content_text=items.id AND h.current))
  AND NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id='fv:'||items.id AND v.kind='file_version')
  AND NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state v ON v.id='fv:'||l.owner_id AND v.kind='file_version' WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=items.id AND l.role='file_evidence')`;
const turnAt = "(t.json->>'createdAt')::timestamptz";
const turnState = "coalesce((t.json#>>'{status}'),'completed')";
const processingAt = "(e.failure_json->>'at')::timestamptz";
const processingFrom = `FROM jobs e
  JOIN items ON items.id=substr(e.operation_id,7) AND items.fingerprint IS NOT NULL AND items.deleted_at IS NULL AND NOT items.privacy_excluded
  WHERE e.failure_json IS NOT NULL
  AND e.kind IN ('images.ocr','images.understanding','images.derived')
  AND (e.failure_json#>>'{state}') IN ('failed','waiting')
  AND (e.failure_json#>>'{category}') IN ('permanent','transient')
  AND coalesce((e.failure_json->>'admissionWaiting')::boolean,false)=false
  AND coalesce((e.failure_json->>'executionStarted')::boolean,true)=true`;

function dates({from,to,timeZone}:Range) {
  return dayBuckets(iso(Date.parse(from)-dayMs),iso(Date.parse(to)+2*dayMs),timeZone).filter(day=>day.day>=from&&day.day<=to);
}
function emptyCaptureCounts():UsageStatisticsCounts['captures'] {
  return Object.fromEntries(usageCaptureKinds.map(kind=>[kind,0])) as UsageStatisticsCounts['captures'];
}
function safeCode(value:unknown) {return typeof value==='string'&&/^[a-z][a-z0-9_.:-]{0,99}$/.test(value)?value:null;}
const keyOf = (item:{kind:string;id:string}) => `${item.kind}:${item.id}`;
function seek(cursor?:StatisticsCursor){return [cursor?.at??null,cursor?.key??null];}
function timestamp(value:unknown){
  if(!(value instanceof Date))throw Error('Invalid activity timestamp');
  return value.toISOString();
}
function page<T extends {at:string;kind:string;id:string}>(rows:T[],limit:number):UsageStatisticsPage<T> {
  rows.sort((a,b)=>a.at===b.at?(keyOf(a)<keyOf(b)?1:-1):a.at<b.at?1:-1);
  const items=rows.slice(0,limit),last=items.at(-1);
  return {items,nextCursor:last&&rows.length>limit?Buffer.from(JSON.stringify({at:last.at,key:keyOf(last)})).toString('base64url'):null};
}

/** Owner-only read model. Captures and turns retain their domain deletion and
 * visibility rules; tool measurements store only Host execution metadata. */
export class UsageStatistics {
  private startedAt:string;
  private missingSince:string|null=null;
  private missingUntil:string|null=null;
  private pendingCoverage=false;
  private pending=Promise.resolve();
  constructor(private readonly store:EvidenceStore,private readonly now=Date.now) {
    this.startedAt=iso(now());
  }
  async initialize(){
    const coverage=await this.store.db.transaction(async tx=>{
      await tx.run(`INSERT INTO runtime_state(key,value) VALUES('usage-tool-coverage',$1) ON CONFLICT DO NOTHING`,
        [JSON.stringify({started_at:this.startedAt,missing_since:null,missing_until:null})]);
      const row=await tx.get<{value:string}>("SELECT value FROM runtime_state WHERE key='usage-tool-coverage' FOR UPDATE");
      await tx.run("UPDATE plugin_control_state SET revision='unknown',updated_at=now() WHERE kind='usage_tool_attempt' AND revision='running'");
      return JSON.parse(row!.value) as {started_at:string;missing_since:string|null;missing_until:string|null};
    });
    this.startedAt=coverage.started_at;
    this.missingSince=coverage.missing_since;
    this.missingUntil=coverage.missing_until;
  }

  async drain(){await this.pending;}

  private record(write:()=>Promise<unknown>){
    // Host observers cannot await I/O. Preserve their order across terminal
    // events and wait for every accepted write on reads and shutdown.
    this.store.db.afterCommit(()=>{
      this.pending=this.pending.then(()=>this.persist(write));
    });
  }
  private async persist(write:()=>Promise<unknown>){
    try {await write();}
    catch {
      // A full vault must not fail the owner action or turn lost observations
      // into exact zeroes. Preserve the first coverage gap when writing resumes.
      this.missingUntil=iso(this.now());
      this.missingSince??=this.missingUntil;
      this.pendingCoverage=true;
    }
    if(!this.pendingCoverage)return;
    try {
      await this.store.db.run("UPDATE runtime_state SET value=$1,updated_at=now() WHERE key='usage-tool-coverage'",
        [JSON.stringify({started_at:this.startedAt,missing_since:this.missingSince,missing_until:this.missingUntil})]);
      this.pendingCoverage=false;
    }catch {/* The live view reports the gap until the vault can write it. */}
  }

  observeTool(event:ToolObservation) {
    if(event.kind==='started'){
      const tool=/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(event.tool)?event.tool:'unknown_tool';
      const at=iso(this.now());
      const args=['uta:'+event.id,event.runId,tool,{id:event.id,attempt_id:event.attemptId,duration_ms:null,reason:null,retry:null},at];
      this.record(()=>this.store.db.run(`INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,created_at,updated_at)
        VALUES($1,$2,'usage_tool_attempt','running',$3,$4,$5,$5) ON CONFLICT(id) DO NOTHING`,args));
    }else{
      const args=[event.result,event.durationMs,safeCode(event.reason),'uta:'+event.id];
      this.record(()=>this.store.db.run(`UPDATE plugin_control_state SET revision=$1,updated_at=now(),
        metadata_json=metadata_json||jsonb_build_object('duration_ms',$2::bigint,'reason',$3::text)
        WHERE id=$4 AND kind='usage_tool_attempt' AND revision='running'`,args));
    }
  }

  observeRun(envelope:RunObservation) {
    if(envelope.event.type!=='run.terminal'||envelope.attemptId===null)return;
    const {kind}=envelope.event.terminal;
    if(kind==='yielded')return;
    const result=kind==='completed'?'completed':kind==='cancelled'?'cancelled':'failed';
    // The same Host run issued a different attempt. This records the run's
    // retry outcome, independent of which tools a later attempt invoked.
    const args=[result,envelope.identity.runId,envelope.attemptId];
    this.record(()=>this.store.db.run(`UPDATE plugin_control_state SET
      metadata_json=jsonb_set(metadata_json,'{retry}',to_jsonb($1::text)),updated_at=now()
      WHERE kind='usage_tool_attempt' AND item_id=$2 AND metadata_json->>'attempt_id'<>$3 AND revision='failed'`,args));
  }

  async summary(range:Range):Promise<UsageStatisticsSummary>{
    await this.drain();
    return this.store.db.transaction(()=>this.readSummary(range),{isolation:'repeatable read'});
  }
  private async readSummary(range:Range):Promise<UsageStatisticsSummary> {
    const days=dates(range),window=days.length?{after:days[0].after,before:days.at(-1)!.before}:undefined;
    const unknown:MeasuredCount={value:null,partial:true};
    if(!window){
      return {total:{captures:emptyCaptureCounts(),turns:0,turnFailures:0,processingFailures:0,toolCalls:unknown,toolFailures:unknown},days:[],tools:[]};
    }
    const db=this.store.db;
    const tools=(await db.all(`SELECT content_text AS name,count(*) AS calls,count(*) FILTER (WHERE revision='failed') AS failures FROM plugin_control_state
      WHERE kind='usage_tool_attempt' AND created_at>=$1 AND created_at<$2 GROUP BY content_text ORDER BY calls DESC,content_text LIMIT 10`,[window.after,window.before]))
      .map(row=>({name:String(row.name),calls:Number(row.calls),failures:Number(row.failures)}));
    const bucketParam=JSON.stringify(days.map((d,idx)=>({idx,after:d.after,before:d.before})));
    const bucketCte=`WITH b(idx,after_at,before_at) AS (
      SELECT idx,"after","before" FROM jsonb_to_recordset($1::jsonb)
      AS buckets(idx integer,"after" timestamptz,"before" timestamptz))`;
    const daily=days.map(d=>({
      day:d.day,after:d.after,before:d.before,captures:emptyCaptureCounts(),
      turns:0,turnFailures:0,processingFailures:0,toolTotal:0,toolFailed:0,toolUnknown:0,
    }));
    for(const row of await db.all(`${bucketCte} SELECT b.idx,${captureKind} AS capture_kind,count(*) AS total
      FROM b JOIN items ON items.occurred_at>=b.after_at AND items.occurred_at<b.before_at
      WHERE ${visibleCapture} GROUP BY b.idx,capture_kind`,[bucketParam])){
      daily[Number(row.idx)]!.captures[row.capture_kind as UsageCaptureKind]=Number(row.total);
    }
    for(const row of await db.all(`${bucketCte} SELECT b.idx,count(*) AS total,count(*) FILTER (WHERE ${turnState}='failed') AS failed
      FROM b JOIN conversation_turns t ON ${turnAt}>=b.after_at AND ${turnAt}<b.before_at
      GROUP BY b.idx`,[bucketParam])){
      const entry=daily[Number(row.idx)]!;
      entry.turns=Number(row.total);
      entry.turnFailures=Number(row.failed??0);
    }
    for(const row of await db.all(`${bucketCte} SELECT b.idx,count(*) AS n
      FROM b JOIN jobs e ON e.failure_json IS NOT NULL AND ${processingAt}>=b.after_at AND ${processingAt}<b.before_at
      JOIN items ON items.id=substr(e.operation_id,7) AND items.fingerprint IS NOT NULL AND items.deleted_at IS NULL AND NOT items.privacy_excluded
      WHERE e.kind IN ('images.ocr','images.understanding','images.derived')
        AND (e.failure_json#>>'{state}') IN ('failed','waiting')
        AND (e.failure_json#>>'{category}') IN ('permanent','transient')
        AND coalesce((e.failure_json->>'admissionWaiting')::boolean,false)=false
        AND coalesce((e.failure_json->>'executionStarted')::boolean,true)=true
      GROUP BY b.idx`,[bucketParam])){
      daily[Number(row.idx)]!.processingFailures=Number(row.n);
    }
    const windowBeforeCoverage=window.before<=this.startedAt;
    if(!windowBeforeCoverage){
      for(const row of await db.all(`${bucketCte} SELECT b.idx,count(*) AS total,count(*) FILTER (WHERE a.revision='failed') AS failed,
        count(*) FILTER (WHERE a.revision IN ('running','unknown')) AS unknown
        FROM b JOIN plugin_control_state a ON a.kind='usage_tool_attempt' AND a.created_at>=b.after_at AND a.created_at<b.before_at
        GROUP BY b.idx`,[bucketParam])){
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

  async day(date:string,timeZone:string,query:PageQuery&{kind?:UsageActivityKind}):Promise<UsageStatisticsPage<UsageActivity>> {
    await this.drain();
    const window=dates({from:date,to:date,timeZone})[0];
    if(!window)return page([],query.limit);
    const db=this.store.db,rows:UsageActivity[]=[],{kind,limit,cursor}=query,{after,before}=window;
    const params=[after,before,...seek(cursor),limit+1];
    if(!kind||kind==='capture'){
      for(const row of await db.all(`SELECT id,occurred_at AS at,${captureKind} AS kind,asset_hash IS NOT NULL AS image,
        (payload_json#>>'{appName}') AS app,(payload_json#>>'{deviceName}') AS device
        FROM items WHERE occurred_at>=$1 AND occurred_at<$2 AND ${visibleCapture}
        AND ($3::timestamptz IS NULL OR occurred_at<$3 OR (occurred_at=$3 AND 'capture:' || items.id<$4))
        ORDER BY occurred_at DESC,id DESC LIMIT $5`,params)){
        rows.push({kind:'capture',id:String(row.id),at:timestamp(row.at),captureKind:row.kind as UsageCaptureKind,
          hasImage:Boolean(row.image),appName:String(row.app??''),deviceName:String(row.device??'')});
      }
    }
    if(!kind||kind==='turn'){
      for(const row of await db.all(`SELECT t.id,${turnAt} AS at,${turnState} AS state FROM conversation_turns t
        WHERE ${turnAt}>=$1 AND ${turnAt}<$2 AND ($3::timestamptz IS NULL OR ${turnAt}<$3 OR (${turnAt}=$3 AND 'turn:' || t.id<$4))
        ORDER BY at DESC,t.id DESC LIMIT $5`,params)){
        rows.push({kind:'turn',id:String(row.id),at:timestamp(row.at),state:row.state as UsageTurnResult});
      }
    }
    if(!kind||kind==='tool'){
      for(const row of await db.all(`SELECT (metadata_json#>>'{id}') AS id,created_at AS at,content_text AS tool,revision AS result,(metadata_json->>'duration_ms')::bigint AS duration_ms FROM plugin_control_state
        WHERE kind='usage_tool_attempt' AND created_at>=$1 AND created_at<$2 AND ($3::timestamptz IS NULL OR created_at<$3 OR (created_at=$3 AND 'tool:' || (metadata_json#>>'{id}')<$4))
        ORDER BY created_at DESC,(metadata_json#>>'{id}') DESC LIMIT $5`,params)){
        rows.push({kind:'tool',id:String(row.id),at:timestamp(row.at),name:String(row.tool),state:row.result as UsageToolResult,
          durationMs:typeof row.duration_ms==='number'?row.duration_ms:null});
      }
    }
    return page(rows,limit);
  }

  async failures(range:Range,query:PageQuery&{kind:UsageFailureKind}):Promise<UsageStatisticsPage<UsageFailure>> {
    await this.drain();
    const days=dates(range),window=days.length?{after:days[0].after,before:days.at(-1)!.before}:undefined;
    if(!window)return page([],query.limit);
    const {kind,cursor,limit}=query,db=this.store.db;
    const params=[window.after,window.before,...seek(cursor),limit+1];
    if(kind==='tool'){
      const rows=await db.all(`SELECT (metadata_json#>>'{id}') AS id,created_at AS at,content_text AS tool,(metadata_json#>>'{reason}') AS reason,(metadata_json#>>'{retry}') AS retry FROM plugin_control_state
        WHERE kind='usage_tool_attempt' AND revision='failed' AND created_at>=$1 AND created_at<$2 AND ($3::timestamptz IS NULL OR created_at<$3 OR (created_at=$3 AND 'tool:' || (metadata_json#>>'{id}')<$4))
        ORDER BY created_at DESC,(metadata_json#>>'{id}') DESC LIMIT $5`,params);
      return page(rows.map(row=>({kind,id:String(row.id),at:timestamp(row.at),tool:String(row.tool),reason:safeCode(row.reason),retry:(row.retry??'unrecorded') as UsageRetryResult})),limit);
    }
    if(kind==='turn'){
      const rows=await db.all(`SELECT t.id,${turnAt} AS at,coalesce((t.json#>>'{error,code}'),(r.json#>>'{error,code}')) AS reason
        FROM conversation_turns t LEFT JOIN query_runs r ON r.id=(t.json#>>'{runId}')
        WHERE ${turnState}='failed' AND ${turnAt}>=$1 AND ${turnAt}<$2 AND ($3::timestamptz IS NULL OR ${turnAt}<$3 OR (${turnAt}=$3 AND 'turn:' || t.id<$4))
        ORDER BY at DESC,t.id DESC LIMIT $5`,params);
      // A retained failed turn has no persisted link to a later owner resend.
      return page(rows.map(row=>({kind,id:String(row.id),at:timestamp(row.at),reason:safeCode(row.reason),retry:'unrecorded'})),limit);
    }
    const rows=await db.all(`SELECT e.id AS id,${processingAt} AS at,(e.failure_json#>>'{code}') AS reason,e.state,e.attempts,
      (e.failure_json->>'attempt')::int AS failed_attempt ${processingFrom}
      AND ${processingAt}>=$1 AND ${processingAt}<$2 AND ($3::timestamptz IS NULL OR ${processingAt}<$3 OR (${processingAt}=$3 AND 'processing:' || e.id<$4))
      ORDER BY at DESC,e.id DESC LIMIT $5`,params);
    return page(rows.map(row=>({kind,id:String(row.id),at:timestamp(row.at),reason:safeCode(row.reason),retry:processingRetry(row)})),limit);
  }
}

function processingRetry(row:{[key:string]:unknown}):UsageRetryResult {
  if(row.state==='succeeded')return 'completed';
  if(row.state==='waiting'||row.state==='running'||row.state==='cancelled')return row.state;
  return row.state==='failed'&&Number(row.attempts)>1&&row.failed_attempt===row.attempts?'failed':'unrecorded';
}
