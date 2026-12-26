import type {PgDatabase} from './pg-database.js';
import {PgParams} from './pg-evidence.js';
import {visibleCaptureSql} from './file-access.js';
import {listShadowedCaptureIds} from './cross-source-dedup.js';
import {readProjectionRevision} from './projection-revisions.js';
import {StoreError} from './store-error.js';
import { resolveCaptureEventTime, structuredMobileFactSchema, type CaptureInput, type CaptureRecord, type EventTimeBasis, type StructuredMobileFact } from '@mote/shared';
import type { EvidenceStore as Store } from './evidence-store.js';
import { localDayUtcBounds, normalizeTimeZone, splitIntervalByLocalDay } from './plugins/insight-dates.js';
import { ContextReadService, type ContextItemView } from './context-read-service.js';
import { hydrateDerivedCaptureText } from './ingest-adapters.js';

export async function readExcludedSourceIds(db:PgDatabase){
  return [...await new ContextReadService(db).excludedSourceIds()];
}

export function readBackgroundModelAuthorized(db:PgDatabase){
  return new ContextReadService(db).isBackgroundAuthorized();
}

export interface FactStreamReaderOptions {
  readonly getExcludedSourceIds?: () => readonly string[] | Promise<readonly string[]>;
}

export type FactSource = CaptureInput['source'];

export interface NormalizedNotificationFact {
  readonly action?: string;
  readonly title?: string;
  readonly text?: string;
  readonly bigText?: string;
  readonly subText?: string;
  readonly textLines?: readonly string[];
}

export interface NormalizedMediaSessionFact {
  readonly appId?: string;
  readonly appName?: string;
  readonly title?: string;
  readonly artist?: string;
  readonly album?: string;
  readonly playbackState?: string;
  readonly durationMs?: number;
}

export interface NormalizedFact {
  readonly id: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly platform: string;
  readonly source: FactSource;
  readonly capturedAt: string;
  readonly occurredAt: string;
  readonly eventEnd: string;
  readonly eventTimeBasis: EventTimeBasis;
  readonly eventTimeSource: string;
  readonly durationMs: number;
  readonly appId: string;
  readonly appName: string;
  readonly windowTitle: string;
  readonly url?: string;
  readonly pageKind?: string;
  readonly adapterId?: string;
  readonly appVersion?: string;
  readonly structuredKind?: StructuredMobileFact['kind'];
  readonly structuredConfidence?: number;
  readonly structuredFact?: StructuredMobileFact;
  readonly text: string;
  readonly fields?: Record<string, readonly string[]>;
  readonly notification?: NormalizedNotificationFact;
  readonly media?: readonly NormalizedMediaSessionFact[];
  readonly deviceAction?: string;
}

export type FactTimeMode = 'event' | 'event_or_added' | 'added';

export interface FactStreamQuery {
  readonly after?: string;
  readonly before?: string;
  readonly sources?: readonly FactSource[];
  readonly appIds?: readonly string[];
  readonly deviceId?: string;
  readonly platform?: string;
  readonly sourceIds?: readonly string[];
  readonly timeMode?: FactTimeMode;
  readonly limit?: number;
}

export interface FactDayQuery {
  readonly date: string;
  readonly timeZone: string;
  readonly sources?: readonly FactSource[];
  readonly timeMode?: FactTimeMode;
  readonly maxDated?: number;
  readonly maxUndated?: number;
  readonly dedupeWindowMs?: number;
}

export interface FactDayResult {
  readonly dated: NormalizedFact[];
  readonly undated: NormalizedFact[];
  readonly totalMatched: number;
}

export interface FactAppDuration {
  readonly appId: string;
  readonly appName: string;
  readonly durationMs: number;
  readonly samples: number;
}

export interface FactWindow {
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly deviceId: string;
  readonly countsBySource: Record<string, number>;
  readonly appDurations: readonly FactAppDuration[];
  readonly mediaPlaybackMs: number;
  readonly facts: readonly NormalizedFact[];
}

export interface DurationFact {
  readonly capturedAt: string;
  readonly startAt: string;
  readonly deviceId: string;
  readonly source: 'activity' | 'media';
  readonly platform: string;
  readonly appId: string;
  readonly appName: string;
  readonly durationMs: number;
}

export interface FactRangeSummary {
  readonly after: string;
  readonly before: string;
  readonly totalFacts: number;
  readonly countsBySource: Record<string, number>;
  readonly appDurations: readonly FactAppDuration[];
  readonly totalActiveDurationMs: number;
  readonly totalMediaPlaybackMs: number;
  readonly windowCount: number;
}

function measuredDurationMs(record: CaptureRecord): number {
  if (record.stateSeries?.samples?.length) {
    return record.stateSeries.samples.reduce((sum, sample) => sum + Math.max(0, sample.durationMs), 0);
  }
  return Math.max(0, record.durationMs ?? 0);
}

function extractUrl(record: CaptureRecord, fields?: Record<string, readonly string[]>): string | undefined {
  const captureUrl = record.metadata?.capture?.browserUrl;
  if (typeof captureUrl === 'string' && /^https?:\/\//i.test(captureUrl)) return captureUrl;
  const fieldUrl = fields?.url?.[0];
  if (typeof fieldUrl === 'string' && /^https?:\/\//i.test(fieldUrl)) return fieldUrl;
  const noteUrl = record.metadata?.noteOrigin?.url;
  if (typeof noteUrl === 'string' && /^https?:\/\//i.test(noteUrl)) return noteUrl;
  const uri = record.provenance?.uri;
  if (typeof uri === 'string' && /^https?:\/\//i.test(uri)) return uri;
  return undefined;
}

function notificationReadableText(n: NonNullable<NonNullable<CaptureRecord['metadata']>['notification']>): string {
  return [n.title, n.text, n.bigText, n.subText, ...(n.textLines ?? [])]
    .map(v => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean)
    .join('\n');
}

/** Pure projection from an immutable CaptureRecord into a uniform read-only fact. */
export function normalizeCaptureFact(record: CaptureRecord): NormalizedFact {
  const page = record.metadata?.uiPage?.version === 3 ? record.metadata.uiPage : undefined;
  let fields: Record<string, readonly string[]> | undefined;
  let pageKind: string | undefined;
  let adapterId: string | undefined;
  if (page) {
    pageKind = page.objects[0]?.kind;
    adapterId = page.adapterId;
    fields = {};
    for (const field of page.objects[0]?.fields ?? []) {
      fields[field.name] = field.values.map(v => v.text);
    }
  }

  const url = extractUrl(record, fields);
  const rawNotif = record.metadata?.notification;
  const notification: NormalizedNotificationFact | undefined = rawNotif
    ? {
        action: rawNotif.action,
        title: rawNotif.title,
        text: rawNotif.text,
        bigText: rawNotif.bigText,
        subText: rawNotif.subText,
        textLines: rawNotif.textLines,
      }
    : undefined;

  const rawMedia = record.metadata?.media?.sessions;
  const media: NormalizedMediaSessionFact[] | undefined = rawMedia?.length
    ? rawMedia.map(session => ({
        appId: session.appId,
        appName: session.appName,
        title: session.title,
        artist: session.artist,
        album: session.album,
        playbackState: session.playbackState,
        durationMs: session.durationMs,
      }))
    : undefined;

  const deviceAction = record.metadata?.deviceEvent?.action;

  let text = (record.ocrText ?? '').trim();
  if (!text && rawNotif) text = notificationReadableText(rawNotif);
  if (!text && media?.length) {
    text = media
      .map(s => [s.title, s.artist, s.album].filter(Boolean).join(' - '))
      .filter(Boolean)
      .join('\n');
  }
  if (!text && deviceAction) text = deviceAction;

  const resolvedTime = resolveCaptureEventTime(record);

  return {
    id: record.id,
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    platform: record.platform,
    source: record.source,
    capturedAt: record.capturedAt,
    occurredAt: resolvedTime.effectiveAt,
    eventEnd: resolvedTime.effectiveEnd,
    eventTimeBasis: resolvedTime.basis,
    eventTimeSource: resolvedTime.source,
    durationMs: measuredDurationMs(record),
    appId: record.appId ?? '',
    appName: record.appName ?? '',
    windowTitle: record.windowTitle ?? '',
    ...(url ? { url } : {}),
    ...(pageKind ? { pageKind } : {}),
    ...(adapterId ? { adapterId } : {}),
    text,
    ...(fields ? { fields } : {}),
    ...(notification ? { notification } : {}),
    ...(media ? { media } : {}),
    ...(deviceAction ? { deviceAction } : {}),
  };
}

/**
 * Shared read-only fact layer reader over EvidenceStore.
 * Downstream insight plugins consume normalized cross-source facts through this port
 * rather than duplicating raw capture SQL or mutating core tables.
 */
/** Spread-sample an ordered list to `cap` items while preserving high-signal
 * notes/notifications and covering morning, afternoon, and evening evenly. */
function spreadSampleFacts(facts: readonly NormalizedFact[], cap: number): NormalizedFact[] {
  if (facts.length <= cap) return [...facts];
  if (cap <= 0) return [];
  const highPriority: NormalizedFact[] = [];
  const regular: NormalizedFact[] = [];
  for (const fact of facts) {
    if (fact.source === 'notification' || fact.source === 'note') highPriority.push(fact);
    else regular.push(fact);
  }
  const selected: NormalizedFact[] = [];
  if (highPriority.length <= cap) {
    selected.push(...highPriority);
    const remaining = cap - selected.length;
    if (remaining > 0 && regular.length > 0) {
      const step = regular.length / remaining;
      for (let i = 0; i < remaining; i++) {
        selected.push(regular[Math.min(regular.length - 1, Math.floor(i * step))]!);
      }
    }
  } else {
    const step = highPriority.length / cap;
    for (let i = 0; i < cap; i++) {
      selected.push(highPriority[Math.min(highPriority.length - 1, Math.floor(i * step))]!);
    }
  }
  return selected.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
}

/** Both day readers supply hydrated facts in scan order. Preserve the
 * dedupe window across batches and apply each quota only after the scan. */
export function createDayFactCollector(args: FactDayQuery) {
  const dedupeWindowMs = args.dedupeWindowMs ?? 5 * 60_000;
  const datedAll: NormalizedFact[] = [];
  const undatedAll: NormalizedFact[] = [];
  const lastSeenKey = new Map<string, number>();
  let totalMatched = 0;
  return {
    add(fact: NormalizedFact) {
      totalMatched++;
      if (dedupeWindowMs > 0 && fact.source !== 'notification' && fact.source !== 'note') {
        const ts = Date.parse(fact.occurredAt);
        const key = `${fact.source}|${fact.appId}|${fact.url ?? ''}|${fact.windowTitle.slice(0, 80)}|${fact.text.replace(/\s+/g, ' ').slice(0, 120)}`;
        const prev = lastSeenKey.get(key);
        if (prev !== undefined && Number.isFinite(ts) && ts - prev < dedupeWindowMs) return;
        if (Number.isFinite(ts)) lastSeenKey.set(key, ts);
      }
      if (fact.eventTimeBasis === 'unknown') undatedAll.push(fact);
      else datedAll.push(fact);
    },
    result(): FactDayResult {
      return {
        dated: spreadSampleFacts(datedAll, args.maxDated ?? 400),
        undated: spreadSampleFacts(undatedAll, args.maxUndated ?? 8),
        totalMatched,
      };
    },
  };
}

type StructuredProjectionInput = Pick<ContextItemView, 'uri' | 'payload' | 'outputs'>;

function structuredProjection(item: StructuredProjectionInput) {
  const payload = item.payload as {
    fields?: unknown;
    pageKind?: unknown;
    url?: unknown;
    appVersion?: unknown;
    appVersionName?: unknown;
    structuredKind?: unknown;
    structuredConfidence?: unknown;
    structuredFact?: unknown;
    metadata?: {appVersionName?:unknown};
  };
  const output = item.outputs?.find(candidate => candidate.kind === 'structured_fact');
  const metadata = output?.metadata ?? {};
  const rawFact = metadata.fact ?? payload.structuredFact;
  const parsedFact=rawFact === undefined ? undefined : structuredMobileFactSchema.safeParse(rawFact);
  const structuredFact:StructuredMobileFact|undefined=parsedFact?.success?parsedFact.data:undefined;
  const readFields = (raw:unknown):Record<string,readonly string[]>|undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const entries = Object.entries(raw as Record<string,unknown>).flatMap(([key,value]) => Array.isArray(value) && value.every(entry => typeof entry === 'string') ? [[key,[...value]] as const] : []);
    return entries.length ? Object.fromEntries(entries) : undefined;
  };
  const fields = readFields(metadata.fields) ?? readFields(payload.fields);
  const stringValue = (...values:unknown[]) => values.find((value):value is string => typeof value === 'string' && value.length > 0);
  const structuredKind = stringValue(metadata.structuredKind,payload.structuredKind,structuredFact?.kind) as StructuredMobileFact['kind']|undefined;
  const pageKind = stringValue(metadata.pageKind,payload.pageKind,structuredFact&&['content_view','content_feed','media_view'].includes(structuredFact.kind) ? (structuredFact as Extract<StructuredMobileFact,{kind:'content_view'|'content_feed'|'media_view'}>).pageKind : undefined);
  const url = stringValue(item.uri,metadata.url,payload.url,structuredFact?.kind === 'content_view' ? structuredFact.url : undefined);
  const appVersion = stringValue(metadata.appVersion,payload.appVersion,payload.appVersionName,payload.metadata?.appVersionName);
  const confidence = typeof metadata.confidence === 'number' && Number.isFinite(metadata.confidence) ? metadata.confidence : typeof payload.structuredConfidence === 'number' ? payload.structuredConfidence : undefined;
  return {
    ...(url ? {url} : {}),
    ...(pageKind ? {pageKind} : {}),
    ...(appVersion ? {appVersion} : {}),
    ...(structuredKind ? {structuredKind} : {}),
    ...(confidence !== undefined ? {structuredConfidence:confidence} : {}),
    ...(structuredFact ? {structuredFact} : {}),
    ...(fields ? {fields} : {}),
  };
}

export function mergeStructuredProjection(base: NormalizedFact, item: StructuredProjectionInput | undefined): NormalizedFact {
  return item ? { ...base, ...structuredProjection(item) } : base;
}

export function contextItemToNormalizedFact(item: ContextItemView): NormalizedFact {
  const payload = item.payload as { kind?: string; durationMs?: number; appId?: string; appName?: string };
  const sourceRaw = payload.kind ?? (item.modality === 'blob' ? 'file' : item.sourceKind === 'note' ? 'note' : 'screen');
  const durationMs = typeof payload.durationMs === 'number' && Number.isFinite(payload.durationMs) ? Math.max(0, payload.durationMs) : 0;
  const eventEnd = item.occurredEnd ?? (durationMs > 0 ? new Date(Date.parse(item.occurredAt) + durationMs).toISOString() : item.occurredAt);
  return {
    id: item.id,
    deviceId: item.deviceId,
    deviceName: item.deviceName,
    platform: item.platform,
    source: sourceRaw as FactSource,
    capturedAt: item.observedAt,
    occurredAt: item.occurredAt,
    eventEnd,
    eventTimeBasis: item.timeBasis,
    eventTimeSource: item.timeSource,
    durationMs,
    appId: typeof payload.appId === 'string' ? payload.appId : '',
    appName: typeof payload.appName === 'string' ? payload.appName : '',
    windowTitle: item.title,
    ...structuredProjection(item),
    text: item.contentText,
  };
}

export class FactStreamReader {
  private readonly contextReader: ContextReadService;
  constructor(
    private readonly store: Pick<Store, 'db' | 'currentEvidenceIds' | 'evidence'>,
    private readonly options?: FactStreamReaderOptions,
    private readonly additionalExclusions?:()=>readonly string[]|Promise<readonly string[]>,
  ) {
    this.contextReader = new ContextReadService(store.db, {
      getExcludedSourceIds: options?.getExcludedSourceIds,
    });
  }

  withExclusions(extra?:()=>readonly string[]|Promise<readonly string[]>){
    if(!extra||extra===this.options?.getExcludedSourceIds)return this;
    return new FactStreamReader(this.store,this.options,async()=>[...(await this.additionalExclusions?.()??[]),...await extra()]);
  }
  private async excluded(){
    return this.contextReader.excludedSourceIds(await this.additionalExclusions?.());
  }

  /** Hydrate a bounded keyset window at a time. The same policy and event
   * timestamps govern single queries and whole civil days. */
  private async scan(args:FactStreamQuery,accept:(fact:NormalizedFact)=>void,limit?:number){
    const db=this.store.db;
    const p=new PgParams(),excluded=p.bind([...await this.excluded()]);
    const order=args.timeMode==='added'?'i.occurred_at':'i.context_at';
    const source=`coalesce(i.capture_source,i.payload_json->>'kind',CASE WHEN i.modality='blob' THEN 'file'
      WHEN i.source_kind='note' THEN 'note' ELSE 'screen' END)`;
    const clauses=[visibleCaptureSql(db),'i.deleted_at IS NULL','NOT i.privacy_excluded','i.canonical_item_id IS NULL',
      "i.kind<>'archived_file'",`${order} IS NOT NULL`,`coalesce(i.source_id,'')<>ALL(${excluded}::text[])`,
      `('device:'||coalesce(i.device_id,''))<>ALL(${excluded}::text[])`];
    if(args.timeMode==='event')clauses.push("i.event_time_basis<>'unknown'");
    if(args.after)clauses.push((args.timeMode==='added'?order:'i.context_end')+'>='+p.bind(args.after));
    if(args.before)clauses.push(order+'<'+p.bind(args.before));
    if(args.deviceId)clauses.push('i.device_id='+p.bind(args.deviceId));
    if(args.platform)clauses.push('i.platform='+p.bind(args.platform));
    if(args.appIds?.length)clauses.push('i.app_id=ANY('+p.bind(args.appIds)+')');
    if(args.sources?.length)clauses.push(source+'=ANY('+p.bind(args.sources)+')');
    if(args.sourceIds)clauses.push("coalesce(i.source_id,'device:'||i.device_id)=ANY("+p.bind(args.sourceIds)+')');
    type Member={id:string;at:Date;capture:boolean};
    let last:Member|undefined,count=0;
    while(limit===undefined||count<limit){
      const window=Math.min(250,limit===undefined?250:limit-count);
      const batch=new PgParams();
      batch.values.push(...p.values);
      const seek=last?` AND (${order},i.id)>(${batch.bind(last.at)},${batch.bind(last.id)})`:'';
      const rows:Member[]=await db.all<Member>(`SELECT i.id,${order} at,i.fingerprint IS NOT NULL capture FROM items i
        WHERE ${clauses.join(' AND ')}${seek} ORDER BY ${order},i.id LIMIT ${batch.bind(window)}`,batch.values);
      if(!rows.length)break;
      last=rows.at(-1);
      const ids=rows.map(r=>r.id);
      const shadowed=await listShadowedCaptureIds(this.store,ids);
      const contexts=new Map((await this.contextReader.getByIds(ids,{excludedSourceIds:await this.additionalExclusions?.()})).map(c=>[c.id,c]));
      const originals=await this.store.evidence(rows.filter(r=>r.capture).map(r=>r.id));
      const captures=new Map(originals.map(c=>[c.id,c]));
      const empty=originals.filter(r=>!r.ocrText.trim()).map(r=>r.id);
      const extras=empty.length?await hydrateDerivedCaptureText(db,empty):new Map<string,string>();
      for(const {id,capture} of rows){
        const item=contexts.get(id),record=captures.get(id);
        if(!item||shadowed.has(id)||capture&&!record)continue;
        const fact=record?mergeStructuredProjection(normalizeCaptureFact(record),item):contextItemToNormalizedFact(item);
        const text=!fact.text?extras.get(id):undefined;
        accept(text?{...fact,text}:fact);
        count++;
      }
      if(rows.length<window)break;
    }
  }

  private async snapshot<T>(read:()=>Promise<T>){
    const state=async()=>JSON.stringify([await readProjectionRevision(this.store.db,'library'),
      [...await this.excluded()].sort()]);
    for(let attempt=0;attempt<3;attempt++){
      const result=await this.store.db.transaction(async()=>({revision:await state(),value:await read()}),
        {isolation:'repeatable read'});
      if(await state()===result.revision)return result.value;
    }
    throw new StoreError('Fact visibility changed during retrieval',409);
  }

  query(args:FactStreamQuery={}){
    return this.snapshot(async()=>{
      const facts:NormalizedFact[]=[];
      await this.scan(args,fact=>facts.push(fact),Math.max(1,Math.min(2000,args.limit??500)));
      return facts;
    });
  }

  queryDay(args:FactDayQuery){
    return this.snapshot(async()=>{
      const bounds=localDayUtcBounds(args.date,args.date,normalizeTimeZone(args.timeZone));
      const day=createDayFactCollector(args);
      await this.scan({...bounds,sources:args.sources,timeMode:args.timeMode},day.add);
      return day.result();
    });
  }

  /** Samples end at their observation time. A series can straddle midnight. */
  async *durationFacts(args:{after:string;before:string;sourceIds?:readonly string[]}):AsyncGenerator<DurationFact>{
    const afterMs=Date.parse(args.after),beforeMs=Date.parse(args.before);
    if(!Number.isFinite(afterMs)||!Number.isFinite(beforeMs)||afterMs>=beforeMs)return;
    type Interval={deviceId:string;source:'media'|'activity';platform:string;appId:string;appName:string;at:Date;duration:number};
    const rows=await this.snapshot(async()=>this.store.db.all<Interval>(`SELECT i.device_id "deviceId",i.capture_source source,
      i.platform,coalesce(i.app_id,'') "appId",coalesce(i.payload_json->>'appName','') "appName",
      coalesce((v.sample->>'at')::timestamptz,i.occurred_at) at,
      coalesce((v.sample->>'durationMs')::int,(i.payload_json->>'durationMs')::int,0) duration
      FROM items i LEFT JOIN LATERAL jsonb_array_elements(i.payload_json#>'{stateSeries,samples}') WITH ORDINALITY v(sample,n) ON true
      WHERE i.fingerprint IS NOT NULL AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.canonical_item_id IS NULL
        AND i.capture_source IN ('activity','media') AND i.occurred_at>=$1::timestamptz-interval '6 hours'
        AND i.occurred_at<$2::timestamptz+interval '5 minutes' AND ${visibleCaptureSql(this.store.db)}
        AND coalesce(i.source_id,'')<>ALL($3::text[]) AND ('device:'||i.device_id)<>ALL($3)
        AND ($4::text[] IS NULL OR coalesce(i.source_id,'device:'||i.device_id)=ANY($4))
      ORDER BY i.occurred_at,i.id,v.n`,[args.after,args.before,[...await this.excluded()],args.sourceIds]));
    for(const {duration,at,...base} of rows){
      const end=at.getTime(),lo=Math.max(afterMs,end-duration),hi=Math.min(beforeMs,end);
      if(hi>lo||duration===0&&end>=afterMs&&end<beforeMs)
        yield {...base,startAt:new Date(lo).toISOString(),capturedAt:new Date(hi).toISOString(),durationMs:hi-lo};
    }
  }

  /** Split duration facts by local civil day across `[from, to]` in `timeZone`. */
  async *durationFactsByDay(args: { from: string; to: string; timeZone: string; sourceIds?: readonly string[] }): AsyncGenerator<DurationFact & { date: string }> {
    const tz = normalizeTimeZone(args.timeZone);
    const { after, before } = localDayUtcBounds(args.from, args.to, tz);
    for await (const fact of this.durationFacts({ after, before, ...(args.sourceIds !== undefined ? { sourceIds: args.sourceIds } : {}) })) {
      const startMs = Date.parse(fact.startAt);
      const endMs = startMs + fact.durationMs;
      if (fact.durationMs <= 0 || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        continue;
      }
      // Carry the clipped endpoints too. Otherwise a second-day slice
      // appears to start before midnight when compared with other intervals.
      let cursor = startMs;
      for (const slice of splitIntervalByLocalDay(startMs, endMs, tz)) {
        const sliceStart = cursor;
        cursor += slice.durationMs;
        if (slice.date < args.from || slice.date > args.to) continue;
        yield { ...fact, date: slice.date, durationMs: slice.durationMs,
          startAt: new Date(sliceStart).toISOString(), capturedAt: new Date(cursor).toISOString() };
      }
    }
  }

  async windows(args: { after?: string; before?: string; windowMinutes?: number; deviceId?: string; limit?: number } = {}): Promise<FactWindow[]> {
    const windowMinutes = Math.max(5, Math.min(120, args.windowMinutes ?? 15));
    const windowMs = windowMinutes * 60 * 1000;
    const facts = await this.query({
      after: args.after,
      before: args.before,
      deviceId: args.deviceId,
      limit: Math.max(1, Math.min(2000, args.limit ?? 1000)),
    });
    const buckets = new Map<string, {
      windowStart: string;
      windowEnd: string;
      deviceId: string;
      countsBySource: Record<string, number>;
      appMap: Map<string, { appId: string; appName: string; durationMs: number; samples: number }>;
      mediaPlaybackMs: number;
      facts: NormalizedFact[];
    }>();

    for (const fact of facts) {
      const ts = Date.parse(fact.occurredAt || fact.capturedAt);
      const startMs = Math.floor((Number.isFinite(ts) ? ts : 0) / windowMs) * windowMs;
      const windowStart = new Date(startMs).toISOString();
      const windowEnd = new Date(startMs + windowMs).toISOString();
      const key = `${fact.deviceId}|${windowStart}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          windowStart,
          windowEnd,
          deviceId: fact.deviceId,
          countsBySource: {},
          appMap: new Map(),
          mediaPlaybackMs: 0,
          facts: [],
        };
        buckets.set(key, bucket);
      }
      bucket.facts.push(fact);
      bucket.countsBySource[fact.source] = (bucket.countsBySource[fact.source] ?? 0) + 1;
      if (fact.source === 'activity' && fact.durationMs > 0) {
        const appKey = fact.appId || fact.appName || 'unknown';
        const entry = bucket.appMap.get(appKey) ?? { appId: fact.appId, appName: fact.appName || fact.appId, durationMs: 0, samples: 0 };
        entry.durationMs += fact.durationMs;
        entry.samples += 1;
        bucket.appMap.set(appKey, entry);
      } else if (fact.source === 'media' && fact.durationMs > 0) {
        bucket.mediaPlaybackMs += fact.durationMs;
      }
    }

    return [...buckets.values()]
      .sort((a, b) => a.windowStart.localeCompare(b.windowStart) || a.deviceId.localeCompare(b.deviceId))
      .map(bucket => ({
        windowStart: bucket.windowStart,
        windowEnd: bucket.windowEnd,
        deviceId: bucket.deviceId,
        countsBySource: bucket.countsBySource,
        appDurations: [...bucket.appMap.values()].sort((a, b) => b.durationMs - a.durationMs || a.appId.localeCompare(b.appId)),
        mediaPlaybackMs: bucket.mediaPlaybackMs,
        facts: bucket.facts,
      }));
  }

  async summarizeRange(args: { after: string; before: string; deviceId?: string; windowMinutes?: number }): Promise<FactRangeSummary> {
    const windows = await this.windows({ after: args.after, before: args.before, deviceId: args.deviceId, windowMinutes: args.windowMinutes, limit: 2000 });
    const countsBySource: Record<string, number> = {};
    const appMap = new Map<string, { appId: string; appName: string; durationMs: number; samples: number }>();
    let totalFacts = 0;
    let totalActiveDurationMs = 0;
    let totalMediaPlaybackMs = 0;

    for (const w of windows) {
      totalFacts += w.facts.length;
      totalMediaPlaybackMs += w.mediaPlaybackMs;
      for (const [source, count] of Object.entries(w.countsBySource)) {
        countsBySource[source] = (countsBySource[source] ?? 0) + count;
      }
      for (const app of w.appDurations) {
        totalActiveDurationMs += app.durationMs;
        const key = app.appId || app.appName || 'unknown';
        const entry = appMap.get(key) ?? { appId: app.appId, appName: app.appName, durationMs: 0, samples: 0 };
        entry.durationMs += app.durationMs;
        entry.samples += app.samples;
        appMap.set(key, entry);
      }
    }

    return {
      after: args.after,
      before: args.before,
      totalFacts,
      countsBySource,
      appDurations: [...appMap.values()].sort((a, b) => b.durationMs - a.durationMs || a.appId.localeCompare(b.appId)),
      totalActiveDurationMs,
      totalMediaPlaybackMs,
      windowCount: windows.length,
    };
  }
}
