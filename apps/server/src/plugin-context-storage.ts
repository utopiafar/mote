import {listShadowedCaptureIds} from './cross-source-dedup.js';
import {browserTopics,footprintCaptureIncluded,preferBrowserReading} from './browser-evidence-storage.js';
import type {PgDatabase} from './pg-database.js';
import {StoreError} from './store-error.js';
import {PgParams} from './pg-evidence.js';
import { moteConversationSourceId, type EventTimeBasis } from '@mote/shared';
import { ContextReadService } from './context-read-service.js';
import {
  type DurationFact,
  type FactDayQuery,
  type FactDayResult,
  type FactRangeSummary,
  type FactStreamQuery,
  type FactStreamReader,
  type FactWindow,
  type NormalizedFact,
} from './fact-stream.js';
import { activeChunks, captureRangeSql, visibleCaptureSql } from './file-access.js';
import { sourceRegisteredSql } from './unified-storage.js';
import { hydrateDerivedCaptureText } from './ingest-adapters.js';
import { projectionFence, LIBRARY_REVISION, ASSISTANT_REVISION, MEMORY_RESULTS_REVISION, CONNECTIONS_REVISION } from './projection-revisions.js';
import { readDailyEvidenceStats, type DailyEvidenceCountRow } from './daily-evidence-stats.js';
import { type AssistantCardSummary, type EvidenceBody, touchesExcluded, visibleCardText } from './plugins/plugin-card-context.js';
import { localDateKey, localDayUtcBounds, normalizeTimeZone } from './plugins/insight-dates.js';

import type {MoteContextPort,VisibleCaptureSummary} from './plugins/plugin-context-service.js';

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

// A capture owns its visibility even when hidden, deleted or excluded.
// Never fall back to disclosing its original turn in that case.
function turnRange(unmirroredOnly=false){
  return `FROM conversation_turns t WHERE (t.json->>'createdAt')::timestamptz>=$1 AND (t.json->>'createdAt')::timestamptz<$2
          AND coalesce(jsonb_array_length(t.json->'supersededBy'),0)=0
          ${unmirroredOnly?'AND NOT EXISTS(SELECT FROM items WHERE id=t.id AND fingerprint IS NOT NULL)':''}`;
}

/** Read-only, serializable Cordis service. The database stays inside the host. */
export class PluginContextStorage implements MoteContextPort {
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
  private async visibility(){
    const versions=await projectionFence(this.db,[LIBRARY_REVISION,ASSISTANT_REVISION,MEMORY_RESULTS_REVISION,CONNECTIONS_REVISION]);
    const denied=await this.reader.excludedSourceIds();
    return {denied,revision:JSON.stringify([versions,[...denied].sort()])};
  }
  async readRevision(){return (await this.visibility()).revision;}
  private async read<T>(fn:(denied:ReadonlySet<string>)=>Promise<T>){
    for(let attempt=0;attempt<3;attempt++){
      const result=await this.db.transaction(async()=>{
        const {revision,denied}=await this.visibility();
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
    return this.read(denied=>this.cards(args,denied));
  }
  /** Resolve dependencies on items and memories in one statement, then verify source pins in bulk.
   * Card links are versioned. Retired versions must neither disclose nor veto a new one. */
  private async hiddenDependencies(
    owners:Array<{id:string;version?:string;body:EvidenceBody}>,
    excluded:ReadonlySet<string>,
    lineage?:Map<string,Set<string>>,
  ){
    const hidden=new Set<string>();
    if(!owners.length)return hidden;
    const roots=owners.map(({id,version,body})=>({
      id,version,refs:[...(body.evidenceIds??[]),...(body.evidence??[]).flatMap(e=>e.id?[e.id]:[])],
      sources:body.sourceContextDependencies?.map(pin=>pin.sourceId)??[],
    }));
    // One recursive term walks explicit links, nested memory receipts and
    // material anchors. UNION eliminates cycles even for malformed graphs.
    const rows=await this.db.all<{owner:string;target:string;type:string;visible:boolean;memory:EvidenceBody|null}>(`
      WITH RECURSIVE roots AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb) r(id text,version text,refs jsonb,sources jsonb)
      ), deps(owner,type,target) AS (
        SELECT r.id,'item',jsonb_array_elements_text(r.refs) FROM roots r
        UNION SELECT r.id,'source',jsonb_array_elements_text(r.sources) FROM roots r
        UNION SELECT r.id,e.target_type,e.target_id FROM roots r JOIN evidence_links e ON e.owner_id=r.id
          AND e.owner_type=CASE WHEN r.version IS NULL THEN 'memory' ELSE 'assistant_card' END
          AND (r.version IS NULL OR e.role IN ('evidence:'||r.version,'context:'||r.version,'evidence','context'))
        UNION SELECT d.owner,child.kind,child.id FROM deps d
          LEFT JOIN memories m ON m.id=d.target
          JOIN LATERAL (
            SELECT e.target_type kind,e.target_id id FROM evidence_links e WHERE e.owner_type='memory' AND e.owner_id=d.target
            UNION ALL SELECT 'item',jsonb_array_elements_text(m.json->'evidenceIds')
            UNION ALL SELECT 'item',j->>'id' FROM jsonb_array_elements(m.json->'evidence') j
            UNION ALL SELECT 'memory',jsonb_array_elements_text(m.json->'relatedMemoryIds')
            UNION ALL SELECT 'source',j->>'sourceId' FROM jsonb_array_elements(m.json->'sourceContextDependencies') j
            UNION ALL SELECT 'item',e.target_id FROM evidence_links e
              WHERE e.owner_type='material_anchor' AND e.owner_id=d.target AND e.role='evidence' AND e.target_type='item'
          ) child ON child.id IS NOT NULL WHERE d.type IN ('item','capture','memory')
      )
      SELECT d.owner,d.target,d.type,m.json memory,
        CASE WHEN d.type='source' THEN EXISTS(SELECT FROM sources s WHERE s.id=d.target AND s.enabled AND NOT s.excluded
          AND ${sourceRegisteredSql('s')} AND s.config_json->>'enabled' IS DISTINCT FROM 'false' AND s.id<>ALL($2))
        WHEN m.id IS NOT NULL THEN m.status='published' AND m.superseded_by IS NULL
          AND (m.valid_until IS NULL OR m.valid_until>now())
        WHEN anchor.id IS NOT NULL THEN anchor.current AND EXISTS(SELECT FROM evidence_links l
          WHERE l.owner_type='material_anchor' AND l.owner_id=d.target AND l.target_type='item' AND l.role='evidence')
        ELSE i.id IS NOT NULL AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.canonical_item_id IS NULL
          AND coalesce(i.source_id,'')<>ALL($2) AND coalesce(i.provenance_source_id,'')<>ALL($2)
          AND ('device:'||coalesce(i.device_id,''))<>ALL($2) AND ${visibleCaptureSql(this.db)}
          AND (c.id IS NULL OR a.id IS NOT NULL AND ${activeChunks}) END visible
      FROM deps d LEFT JOIN memories m ON m.id=d.target AND d.type IN ('item','memory')
      LEFT JOIN material_state anchor ON d.type='item' AND anchor.id='me:'||d.target AND anchor.kind='material_evidence'
      LEFT JOIN item_chunks c ON d.type='item' AND c.id=d.target
      LEFT JOIN item_outputs a ON a.id=c.artifact_id AND a.item_id=c.item_id AND a.kind='file_artifact'
      LEFT JOIN items i ON i.id=coalesce(c.item_id,d.target) AND d.type IN ('item','capture')`,
      [JSON.stringify(roots),[...excluded]]);
    for(const row of rows){
      if(lineage&&row.type!=='source'){
        const ids=lineage.get(row.owner)??new Set<string>();
        ids.add(row.target);
        lineage.set(row.owner,ids);
      }
      if(!row.visible||row.memory&&touchesExcluded(row.memory,excluded))hidden.add(row.owner);
    }
    return hidden;
  }

  private async cards({after,before}:{after:string;before:string},excluded:ReadonlySet<string>){
    type Row=Pick<AssistantCardSummary,'id'|'kind'|'state'>&{
      version:string;created:Date;resolved:Date|null;body:EvidenceBody&{title?:string;gist?:string;body?:string}};
    const rows=await this.db.all<Row>(`WITH current AS (
      SELECT c.id,c.kind,c.state,c.created_at AS created,c.current_version AS version,
        CASE WHEN c.state='resolved' THEN CASE WHEN v.state='resolved' THEN v.created_at ELSE c.updated_at END END AS resolved,
        v.private_json AS body
      FROM assistant_cards c JOIN assistant_card_versions v ON v.card_id=c.id AND v.version=c.current_version
      WHERE c.state IN ('open','resolved') AND v.private_json IS NOT NULL AND NOT v.stale
        -- As in AssistantCards.review, automatic context has no grant
        -- for a saved routine goal, even when all citations are visible.
        AND NOT starts_with(c.current_version,'reminder:')
        AND NOT starts_with(c.current_version,'routine-result:')
    ) SELECT * FROM current WHERE (created>=$1 AND created<$2) OR (resolved>=$1 AND resolved<$2)
      ORDER BY created,id`,[after,before]);
    const candidates=rows.flatMap(row=>{
      const preview=visibleCardText(row.body,excluded);
      return preview?[{...row,preview}]:[];
    });
    const lineage=new Map<string,Set<string>>();
    const hidden=await this.hiddenDependencies(candidates,excluded,lineage);
    return candidates.flatMap(({id,kind,state,created,resolved,preview})=>hidden.has(id)?[]:[{
      id,kind,state,createdAt:created.toISOString(),resolvedAt:resolved?.toISOString()??null,
      ...preview,evidenceIds:[...(lineage.get(id)??[])],
    }]);
  }

  queryDailyEvidence(args:Parameters<MoteContextPort['queryDailyEvidence']>[0]){
    return this.read(async denied=>{
      const zone=normalizeTimeZone(args.timeZone);
      const bounds=localDayUtcBounds(args.startDate,args.endDate,zone);
      const counts=denied.size?await this.visibleCounts({...args,timeZone:zone},bounds,denied)
        :await readDailyEvidenceStats(this.db,args.startDate,args.endDate,zone);
      if(args.includeUnmirroredTurns&&!denied.has(moteConversationSourceId)){
        const turns=await this.db.all<{dateKey:string;count:number}>(`
          SELECT to_char((t.json->>'createdAt')::timestamptz AT TIME ZONE $3,'YYYY-MM-DD') AS "dateKey",count(*) AS count
          ${turnRange(true)} GROUP BY 1`,[bounds.after,bounds.before,zone]);
        for(const {dateKey,count} of turns)counts.push({dateKey,count,recordKind:'capture',sourceKind:'message',
          sourceId:moteConversationSourceId,contentRole:'',mime:'',basis:'observed'});
      }
      return counts;
    });
  }
  private async visibleCounts(args:Parameters<MoteContextPort['queryDailyEvidence']>[0],bounds:{after:string;before:string},denied:ReadonlySet<string>){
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
  }

  queryBrowserTopics(args:Parameters<NonNullable<MoteContextPort['queryBrowserTopics']>>[0]){
    return this.read(async denied=>(await browserTopics(this.db,args,denied)).items);
  }
  queryVisibleCaptures(args:Parameters<MoteContextPort['queryVisibleCaptures']>[0]){
    return this.read(denied=>this.captures(args,Math.max(1,Math.min(100000,args.limit??10000)),denied));
  }
  private async captures(args:Parameters<MoteContextPort['queryVisibleCaptures']>[0],limit:number|null,denied:ReadonlySet<string>){
    const p=new PgParams(),{where}=captureRangeSql(this.db,{after:args.after,before:args.before},p);
    const excluded=p.bind([...denied]),clauses=[where,`coalesce(i.source_id,'')<>ALL(${excluded}::text[])`,
      `coalesce(i.provenance_source_id,'')<>ALL(${excluded})`,`('device:'||coalesce(i.device_id,''))<>ALL(${excluded})`];
    if(args.excludeActivityAndDeviceEvents!==false)clauses.push("i.privacy_collection IS DISTINCT FROM 'activity' AND i.capture_source NOT IN ('activity','device_event')");
    if(args.footprint){
      const {excludedApps,preferBrowser}=args.footprint;
      const included=footprintCaptureIncluded(p,excludedApps);
      if(included)clauses.push(included);
      if(preferBrowser)clauses.push(preferBrowserReading(preferBrowser,p,{excluded,excludedApps}));
    }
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
        ${turnRange(args.unmirroredOnly)}
        ORDER BY at,t.id LIMIT $3`,[args.after,args.before,limit]);
      return rows.map(({id,at,question})=>({id,createdAt:at.toISOString(),question}));
    });
  }

  queryHistoricalMemories(args:Parameters<MoteContextPort['queryHistoricalMemories']>[0]){
    const limit=args.consolidations&&args.limit===undefined?null:Math.max(1,Math.min(50000,args.limit??2000));
    return this.read(denied=>this.memories(args,limit,denied));
  }
  private async memories(args:Parameters<MoteContextPort['queryHistoricalMemories']>[0],limit:number|null,denied:ReadonlySet<string>){
    type Row={id:string;created_at:Date;at:Date;tier:string;event_time_basis:string;body:EvidenceBody&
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
    const hidden=await this.hiddenDependencies(candidates,denied);
    return candidates.flatMap(({id,body,at,tier,created_at,event_time_basis})=>hidden.has(id)?[]:[{
      id,eventIso:at.toISOString(),...(tier==='consolidated'?{consolidatedAt:created_at.toISOString()}:{}),
      eventTimeBasis:normalizeBasis(event_time_basis),title:typeof body.title==='string'?body.title:'',
      statement:typeof body.statement==='string'?body.statement:'',
    }]);
  }
}
