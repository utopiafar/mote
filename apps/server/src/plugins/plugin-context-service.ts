import {listShadowedCaptureIds} from '../cross-source-dedup.js';
import type {PgDatabase} from '../pg-database.js';
import {StoreError} from '../store-error.js';
import {PgParams} from '../pg-evidence.js';
import { Context, Service } from '@deepseek-ai/cordis';
import { moteConversationSourceId, type EventTimeBasis } from '@mote/shared';
import { ContextReadService } from '../context-read-service.js';
import {
  type DurationFact,
  type FactDayQuery,
  type FactDayResult,
  type FactRangeSummary,
  type FactStreamQuery,
  type FactStreamReader,
  type FactWindow,
  type NormalizedFact,
} from '../fact-stream.js';
import { captureRangeSql } from '../file-access.js';
import { hydrateDerivedCaptureText } from '../ingest-adapters.js';
import { projectionFence } from '../projection-revisions.js';
import { readDailyEvidenceStats, type DailyEvidenceCountRow } from '../daily-evidence-stats.js';
import { hiddenDependencies, readAssistantCards, touchesExcluded, type AssistantCardSummary } from './plugin-card-context.js';
import { localDateKey, localDayUtcBounds } from './insight-dates.js';

export interface VisibleCaptureSummary {
  readonly id: string;
  readonly timestamp: string;
  readonly eventTimeBasis: EventTimeBasis;
  readonly source: string;
  readonly mime: string | null;
  readonly contentRole: string | null;
  readonly appName: string;
  readonly windowTitle: string;
  readonly ocrText: string;
  readonly summary: string | null;
  readonly mood: string;
}

export interface ConversationTurnSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly question: string;
}

export interface HistoricalMemorySummary {
  readonly id: string;
  readonly eventIso: string;
  readonly consolidatedAt?: string;
  readonly eventTimeBasis: EventTimeBasis;
  readonly title: string;
  readonly statement: string;
}

export interface MoteContextServiceDeps {
  readonly db: PgDatabase;
  readonly facts: FactStreamReader;
  readonly defaultTimeZone?: (explicit?: string) => string | Promise<string>;
  readonly getExcludedSourceIds?: () => readonly string[] | Promise<readonly string[]>;
}

function normalizeBasis(raw: string | null | undefined, fallback: EventTimeBasis = 'occurred'): EventTimeBasis {
  if (raw === 'occurred' || raw === 'recorded' || raw === 'scheduled' || raw === 'observed' || raw === 'inferred' || raw === 'unknown') {
    return raw;
  }
  return fallback;
}

export interface MoteContextPort {
  defaultTimeZone(explicit?: string): Promise<string>;
  excludedSourceIds(): Promise<readonly string[]>;
  readRevision?(): Promise<string>;
  queryFacts(query?: FactStreamQuery): Promise<NormalizedFact[]>;
  queryDayFacts(query: FactDayQuery): Promise<FactDayResult>;
  durationFacts(args: { after: string; before: string }): Promise<DurationFact[]>;
  durationFactsByDay(args: { from: string; to: string; timeZone: string }): Promise<Array<DurationFact & { date: string }>>;
  factWindows(args?: { after?: string; before?: string; windowMinutes?: number; deviceId?: string; limit?: number }): Promise<FactWindow[]>;
  summarizeFactRange(args: { after: string; before: string; deviceId?: string; windowMinutes?: number }): Promise<FactRangeSummary>;
  queryAssistantCards(args: { after: string; before: string }): Promise<AssistantCardSummary[]>;
  queryDailyEvidence(args: { startDate: string; endDate: string; timeZone: string }): Promise<DailyEvidenceCountRow[]>;
  queryVisibleCaptures(args: {
    readonly after: string;
    readonly before: string;
    readonly excludeActivityAndDeviceEvents?: boolean;
    readonly includeText?: boolean;
    readonly sampleAcrossRange?: boolean;
    readonly ids?: readonly string[];
    readonly limit?: number;
  }): Promise<VisibleCaptureSummary[]>;
  queryConversationTurns(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
    readonly unmirroredOnly?: boolean;
  }): Promise<ConversationTurnSummary[]>;
  queryHistoricalMemories(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
    /** Count publications, or include them alongside memories dated by their event. */
    readonly consolidations?: 'only' | 'include';
  }): Promise<HistoricalMemorySummary[]>;
}

/** Read-only, serializable Cordis service. The database stays inside the host. */
class PgContextReader implements MoteContextPort {
  private readonly db: PgDatabase;
  private readonly facts: FactStreamReader;
  private readonly resolveTz: (explicit?: string) => string | Promise<string>;
  private readonly reader: ContextReadService;

  constructor(deps: MoteContextServiceDeps) {
    this.db = deps.db;
    this.facts = deps.facts.withExclusions(deps.getExcludedSourceIds);
    this.resolveTz = deps.defaultTimeZone ?? (explicit => explicit?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    this.reader = new ContextReadService(this.db, { getExcludedSourceIds: deps.getExcludedSourceIds });
  }

  async defaultTimeZone(explicit?:string){return this.resolveTz(explicit);}
  async excludedSourceIds(){return [...await this.reader.excludedSourceIds()];}
  private async snapshot(){
    const revisions=await projectionFence(this.db,['library','assistant','memory-results','connections']);
    const denied=await this.reader.excludedSourceIds();
    return {denied,revision:JSON.stringify([revisions,[...denied].sort()])};
  }
  async readRevision(){return (await this.snapshot()).revision;}
  private async read<T>(fn:(denied:ReadonlySet<string>)=>Promise<T>){
    for(let attempt=0;attempt<3;attempt++){
      const result=await this.db.transaction(async()=>{
        // Bind the exact permission set used by the read to its revision.
        // A second authority lookup here can observe a transient grant.
        const {revision,denied}=await this.snapshot();
        return {revision,value:await fn(denied)};
      },{isolation:'repeatable read'});
      if(result.revision===await this.readRevision())return result.value;
    }
    throw new StoreError('Context changed during retrieval',409);
  }

  queryFacts(query:FactStreamQuery={}){return this.facts.query(query);}
  queryDayFacts(query:FactDayQuery){return this.facts.queryDay(query);}
  async durationFacts(args:{after:string;before:string}){
    const values:DurationFact[]=[];
    for await(const fact of this.facts.durationFacts(args))values.push(fact);
    return values;
  }
  async durationFactsByDay(args:{from:string;to:string;timeZone:string}){
    const values:Array<DurationFact&{date:string}>=[];
    for await(const fact of this.facts.durationFactsByDay(args))values.push(fact);
    return values;
  }
  async factWindows(args: { after?: string; before?: string; windowMinutes?: number; deviceId?: string; limit?: number } = {}): Promise<FactWindow[]> {
    return this.facts.windows(args);
  }

  async summarizeFactRange(args: { after: string; before: string; deviceId?: string; windowMinutes?: number }): Promise<FactRangeSummary> {
    return this.facts.summarizeRange(args);
  }

  queryAssistantCards(args:{after:string;before:string}){
    return this.read(denied=>readAssistantCards(this.db,args,denied));
  }
  queryDailyEvidence(args:{startDate:string;endDate:string;timeZone:string}){
    return this.read(async denied=>{
      if(!denied.size)return readDailyEvidenceStats(this.db,args.startDate,args.endDate,args.timeZone);
      const bounds=localDayUtcBounds(args.startDate,args.endDate,args.timeZone);
      const captures=await this.captures({...bounds,includeText:false},null,denied);
      const memories=await this.memories(bounds,null,denied);
      const counts=new Map<string,DailyEvidenceCountRow>();
      const add=(row:DailyEvidenceCountRow)=>{
        if(row.dateKey<args.startDate||row.dateKey>args.endDate)return;
        const key=JSON.stringify(row);
        counts.set(key,{...row,count:(counts.get(key)?.count??0)+1});
      };
      for(const item of captures)add({dateKey:localDateKey(item.timestamp,args.timeZone),recordKind:'capture',
        sourceKind:item.source,sourceId:'',contentRole:item.contentRole??'',mime:item.mime??'',basis:item.eventTimeBasis,count:1});
      for(const item of memories)add({dateKey:localDateKey(item.eventIso,args.timeZone),recordKind:'memory',
        sourceKind:'memory',sourceId:'',contentRole:'',mime:'',basis:item.eventTimeBasis,count:1});
      return [...counts.values()];
    });
  }

  queryVisibleCaptures(args:Parameters<MoteContextPort['queryVisibleCaptures']>[0]){
    return this.read(denied=>this.captures(args,Math.max(1,Math.min(100000,args.limit??10000)),denied));
  }
  private async captures(args:Parameters<MoteContextPort['queryVisibleCaptures']>[0],limit:number|null,denied:ReadonlySet<string>){
    const p=new PgParams(),{where}=captureRangeSql(this.db,{after:args.after,before:args.before},p);
    const excluded=p.bind([...denied]),clauses=[where,`coalesce(i.source_id,'')<>ALL(${excluded}::text[])`,
      `coalesce(i.provenance_source_id,'')<>ALL(${excluded})`,`('device:'||i.device_id)<>ALL(${excluded})`];
    if(args.excludeActivityAndDeviceEvents!==false)clauses.push("i.privacy_collection IS DISTINCT FROM 'activity' AND i.capture_source NOT IN ('activity','device_event')");
    if(args.ids)clauses.push('i.id=ANY('+p.bind(args.ids)+')');
    const count=p.bind(limit);
    if(args.sampleAcrossRange)clauses.push('i.context_at>='+p.bind(args.after));
    const selection=clauses.join(' AND ');
    const sample=`i.id IN (SELECT max(id) FROM (SELECT i.id,ntile(${count}::int) OVER(ORDER BY i.context_at,i.id) bucket
      FROM items i WHERE ${selection}) ranked GROUP BY bucket)`;
    const text=args.includeText!==false;
    type Row=Omit<VisibleCaptureSummary,'timestamp'|'eventTimeBasis'>&{at:Date;basis:string};
    const rows=await this.db.all<Row>(`SELECT i.id,i.context_at at,i.event_time_basis basis,i.capture_source source,i.mime,
      i.content_role AS "contentRole",${text?`coalesce(i.payload_json->>'appName','') AS "appName",i.title AS "windowTitle",
        coalesce(i.payload_json->>'ocrText','') AS "ocrText",i.summary,coalesce(i.payload_json->>'mood','') mood`:
        `'' AS "appName",'' AS "windowTitle",'' AS "ocrText",NULL AS summary,'' AS mood`}
      FROM items i WHERE ${args.sampleAcrossRange?sample:selection} ORDER BY i.context_at,i.id LIMIT ${count}`,p.values);
    const files=rows.filter(row=>row.source==='file').map(row=>row.id);
    const shadowed=files.length?await listShadowedCaptureIds({db:this.db},files):new Set<string>();
    const visible=rows.filter(row=>!shadowed.has(row.id));
    const empty=text?visible.filter(row=>!row.ocrText.trim()).map(row=>row.id):[];
    const extra=empty.length?await hydrateDerivedCaptureText(this.db,empty):new Map<string,string>();
    return visible.map(({at,basis,...row})=>({...row,timestamp:at.toISOString(),eventTimeBasis:normalizeBasis(basis,'observed'),
      ocrText:extra.get(row.id)??row.ocrText}));
  }
  queryConversationTurns(args:Parameters<MoteContextPort['queryConversationTurns']>[0]){
    return this.read(async denied=>{
      if(denied.has(moteConversationSourceId))return [];
      const limit=args.unmirroredOnly&&args.limit===undefined?null:Math.max(1,Math.min(50000,args.limit??2000));
      const rows=await this.db.all<{id:string;at:Date;question:string}>(`SELECT t.id,(t.json->>'createdAt')::timestamptz at,
        CASE WHEN jsonb_typeof(t.json->'question')='string' THEN ${args.unmirroredOnly?
          "left(t.json->>'question',220)":"t.json->>'question'"} ELSE '' END question
        FROM conversation_turns t WHERE (t.json->>'createdAt')::timestamptz>=$1 AND (t.json->>'createdAt')::timestamptz<$2
          AND coalesce(jsonb_array_length(t.json->'supersededBy'),0)=0
          ${args.unmirroredOnly?'AND NOT EXISTS(SELECT FROM items WHERE id=t.id AND fingerprint IS NOT NULL)':''}
        ORDER BY at,t.id LIMIT $3`,[args.after,args.before,limit]);
      return rows.map(({id,at,question})=>({id,createdAt:at.toISOString(),question}));
    });
  }

  queryHistoricalMemories(args:Parameters<MoteContextPort['queryHistoricalMemories']>[0]){
    const limit=args.consolidations&&args.limit===undefined?null:Math.max(1,Math.min(50000,args.limit??2000));
    return this.read(denied=>this.memories(args,limit,denied));
  }
  private async memories(args:Parameters<MoteContextPort['queryHistoricalMemories']>[0],limit:number|null,denied:ReadonlySet<string>){
    type Row={id:string;created_at:Date;at:Date;tier:string;event_time_basis:string;body:Parameters<typeof touchesExcluded>[0]&
      {title?:string;statement?:string;status?:string;supersededBy?:string}};
    const rows=await this.db.all<Row>(`SELECT id,created_at,tier,event_time_basis,json body,
      coalesce(event_start,valid_from,CASE WHEN sort_at>0 THEN to_timestamp(sort_at/1000.0) END,created_at) at
      FROM memories WHERE status='published' AND superseded_by IS NULL AND (valid_until IS NULL OR valid_until>$1)
        AND (($3::boolean AND ((event_start>=$1 AND event_start<$2) OR (valid_from>=$1 AND valid_from<$2)
          OR (sort_at>=$4 AND sort_at<$5) OR (sort_at=0 AND event_start IS NULL AND created_at>=$1 AND created_at<$2)))
          OR ($6::boolean AND tier='consolidated' AND created_at>=$1 AND created_at<$2))
      ORDER BY sort_at,created_at,id LIMIT $7`,[args.after,args.before,args.consolidations!=='only',
        Date.parse(args.after),Date.parse(args.before),!!args.consolidations,limit]);
    const candidates=rows.filter(({body})=>body.status==='published'&&!body.supersededBy&&!touchesExcluded(body,denied));
    const hidden=await hiddenDependencies(this.db,candidates,denied);
    return candidates.flatMap(({id,body,at,tier,created_at,event_time_basis})=>hidden.has(id)?[]:[{
      id,eventIso:at.toISOString(),...(tier==='consolidated'?{consolidatedAt:created_at.toISOString()}:{}),
      eventTimeBasis:normalizeBasis(event_time_basis),title:typeof body.title==='string'?body.title:'',
      statement:typeof body.statement==='string'?body.statement:'',
    }]);
  }
}

// Bound methods keep Cordis proxy receivers independent of host-only state.
export class MoteContextService extends Service implements MoteContextPort {
  readonly defaultTimeZone:MoteContextPort['defaultTimeZone'];
  readonly excludedSourceIds:MoteContextPort['excludedSourceIds'];
  readonly readRevision:MoteContextPort['readRevision'];
  readonly queryFacts:MoteContextPort['queryFacts'];
  readonly queryDayFacts:MoteContextPort['queryDayFacts'];
  readonly durationFacts:MoteContextPort['durationFacts'];
  readonly durationFactsByDay:MoteContextPort['durationFactsByDay'];
  readonly factWindows:MoteContextPort['factWindows'];
  readonly summarizeFactRange:MoteContextPort['summarizeFactRange'];
  readonly queryAssistantCards:MoteContextPort['queryAssistantCards'];
  readonly queryDailyEvidence:MoteContextPort['queryDailyEvidence'];
  readonly queryVisibleCaptures:MoteContextPort['queryVisibleCaptures'];
  readonly queryConversationTurns:MoteContextPort['queryConversationTurns'];
  readonly queryHistoricalMemories:MoteContextPort['queryHistoricalMemories'];

  constructor(ctx:Context,deps:MoteContextServiceDeps){
    super(ctx,'moteContext');
    const reader=new PgContextReader(deps);
    this.defaultTimeZone=reader.defaultTimeZone.bind(reader);
    this.excludedSourceIds=reader.excludedSourceIds.bind(reader);
    this.readRevision=reader.readRevision.bind(reader);
    this.queryFacts=reader.queryFacts.bind(reader);
    this.queryDayFacts=reader.queryDayFacts.bind(reader);
    this.durationFacts=reader.durationFacts.bind(reader);
    this.durationFactsByDay=reader.durationFactsByDay.bind(reader);
    this.factWindows=reader.factWindows.bind(reader);
    this.summarizeFactRange=reader.summarizeFactRange.bind(reader);
    this.queryAssistantCards=reader.queryAssistantCards.bind(reader);
    this.queryDailyEvidence=reader.queryDailyEvidence.bind(reader);
    this.queryVisibleCaptures=reader.queryVisibleCaptures.bind(reader);
    this.queryConversationTurns=reader.queryConversationTurns.bind(reader);
    this.queryHistoricalMemories=reader.queryHistoricalMemories.bind(reader);
  }
}

export function createMoteContextPort(deps:MoteContextServiceDeps):MoteContextPort {
  return new MoteContextService(new Context(),deps);
}
