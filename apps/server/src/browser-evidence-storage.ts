import type {BrowserFootprintTopic} from '@mote/shared/browsing-footprint';
import {browserEvidenceSchema,isBrowserEvidenceUrl,type CaptureRecord} from '@mote/shared';
import type {Range} from './evidence-store.js';
import type {PgDatabase} from './pg-database.js';
import {PgParams} from './pg-evidence.js';
import {MATERIAL_ANCHOR_OWNER,MATERIAL_ANCHOR_ROLE,sourceRegisteredSql} from './unified-storage.js';
import {captureRangeSql,historicalCaptureSql} from './file-access.js';
import {ContextReadService} from './context-read-service.js';

// A block ID is not a capture ID. Resolve the host's actual single-input
// dependency, including for direct Memory reads that don't use a search card.
// Classify retained anchors under the history grant. An edit must not turn a
// Browser anchor into unmarked text before Context checks its currentness.
export async function browserOrigins(db:PgDatabase,anchors:string[]){
  // Null means a Browser dependency exists but cannot be disclosed. Missing
  // keys are ordinary source records and keep their existing archive rules.
  const result=new Map<string,NonNullable<CaptureRecord['browserOrigin']>|null>();
  if(!anchors.length)return result;
  const rows=await db.all<{anchor:string;id:string;uri:string;evidence:unknown;available:boolean}>(`
    SELECT l.owner_id anchor,i.id,i.uri,i.provider_meta_json->'browser' evidence,
      (i.canonical_item_id IS NULL AND ${historicalCaptureSql(db)}) AS available
    FROM evidence_links l
    JOIN items i ON l.target_id=i.id AND i.provider_meta_json ? 'browser'
    JOIN material_state e ON e.id='me:'||l.owner_id AND e.kind='material_evidence'
    JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' AND h.content_text=i.source_id
    WHERE l.owner_id=ANY($1) AND l.owner_type='${MATERIAL_ANCHOR_OWNER}' AND l.target_type='item' AND l.role='${MATERIAL_ANCHOR_ROLE}'
      AND NOT EXISTS(SELECT FROM evidence_links x WHERE x.owner_type=l.owner_type AND x.owner_id=l.owner_id
        AND x.target_type=l.target_type AND x.role=l.role AND x.target_id<>l.target_id)`,[anchors]);
  for(const row of rows){
    const parsed=browserEvidenceSchema.safeParse(row.evidence);
    if(!row.available||!parsed.success||!isBrowserEvidenceUrl(row.uri)){result.set(row.anchor,null);continue;}
    result.set(row.anchor,{originalId:row.id,uri:row.uri,evidence:parsed.data,
      ...(parsed.data.kind==='message'?{roleBasis:'unverified_page_label' as const}:{})});
  }
  return result;
}

// A label, a URL or a device name alone does not establish Browser provenance.
// Read only receipted, current snapshots of registered import sources.
const reading=(a:string)=>`${a}.provider_meta_json#>>'{browser,kind}' IN ('article','answer')
  AND ${a}.fingerprint IS NOT NULL AND ${a}.platform='import' AND ${a}.capture_source='event'
  AND ${a}.deleted_at IS NULL AND NOT ${a}.privacy_excluded AND ${a}.canonical_item_id IS NULL
  AND ${a}.payload_json#>'{provenance,providerMeta,browser}'=${a}.provider_meta_json->'browser'
  AND EXISTS(SELECT FROM connector_sync_state sh JOIN sources src ON src.id=sh.item_id
    WHERE sh.kind='source_head' AND sh.current AND sh.content_text=${a}.id AND sh.item_id=${a}.source_id
      AND src.kind='custom' AND src.platform='import' AND ${sourceRegisteredSql('src')}
      AND src.enabled AND NOT src.excluded AND src.config_json->>'retention' IS DISTINCT FROM 'reference')`;
const topic=(a:string)=>`coalesce(nullif(lower(regexp_replace(btrim(${a}.title),'[[:space:]]+',' ','g')),''),${a}.uri)`;
const permitted=(a:string,excluded:string)=>`(${a}.source_id<>ALL(${excluded}::text[]) AND ('device:'||${a}.device_id)<>ALL(${excluded}::text[]))`;
function includedByApp(identity:string,p:PgParams,ignore?:readonly string[]){
  const tokens=ignore?.map(token=>token.trim()).filter(Boolean);
  if(!tokens?.length)return;
  return `NOT EXISTS(SELECT FROM unnest(${p.bind(tokens)}::text[]) x(token)
    WHERE strpos(lower(${identity}),lower(x.token))>0)`;
}
const matchesApps=(a:string,p:PgParams,ignore?:readonly string[])=>
  includedByApp(`'mote.browser Mote Browser '||${a}.uri`,p,ignore);

// A digest can mention any input, even one without a saved visit. Test the
// capture itself before deciding whether a Browser competitor is eligible.
export function footprintCaptureIncluded(p:PgParams,ignore?:readonly string[]){
  return includedByApp(`concat_ws(' ',i.app_id,i.payload_json->>'appName',
    coalesce(i.payload_json#>>'{metadata,capture,browserUrl}',
      jsonb_path_query_first(i.payload_json,'$.metadata.uiPage.objects[0].fields[*] ? (@.name == "url")')#>>'{values,0,text}',
      i.payload_json#>>'{metadata,noteOrigin,url}',i.uri))`,p,ignore);
}

/** Keep original lookups independent. Only suppress an exact, contemporaneous
 * Mac accessibility copy when its preferred page is in this retrieval scope. */
export function preferBrowserReading(range:Range,p:PgParams,{excluded,match,excludedApps,candidates}:{excluded?:string;match?:string;excludedApps?:readonly string[];candidates?:readonly string[]}={}){
  if(range.source||range.sources||range.sourceId||range.sourceIds||range.deviceId||range.appId!==undefined||
     range.collection==='activity'||range.ocrStatus||range.sessionId||range.provider||range.projectKey||range.repositoryKey)return 'TRUE';
  const scope=[
    range.after&&'b.context_at>='+p.bind(range.after),
    range.before&&'b.context_at<'+p.bind(range.before),
    excluded&&permitted('b',excluded),
    candidates&&'b.id=ANY('+p.bind(candidates)+'::text[])',
    matchesApps('b',p,excludedApps),
    match&&'('+match+')',
  ].filter(Boolean);
  return `(CASE WHEN i.capture_source='screen' AND i.platform='macos' AND i.body_text<>''
    AND i.payload_json#>>'{metadata,collector,method}'='accessibility'
    AND i.payload_json#>>'{metadata,capture,browserUrl}' IS NOT NULL THEN NOT EXISTS(
      SELECT FROM items b WHERE b.context_at BETWEEN i.context_at-interval '10 seconds' AND i.context_at+interval '10 seconds'
        AND b.uri=split_part(split_part(i.payload_json#>>'{metadata,capture,browserUrl}','?',1),'#',1)
        AND b.body_text=i.body_text AND ${reading('b')}${scope.map(filter=>' AND '+filter).join('')})
    ELSE true END)`;
}

/** Apply to unclaimed requests (r) before paging. A hidden singleton keeps
 * its own grant and becomes eligible immediately if the other grant goes
 * away. No queue rewrites, repeating retries or transfer to another source. */
export async function browserMemoryEligible(db:PgDatabase,p:PgParams){
  const excluded=p.bind([...await new ContextReadService(db).excludedSourceIds()]);
  const visible=preferBrowserReading({},p,{excluded,match:`EXISTS(SELECT FROM memory_input_authorizations a
    WHERE a.source_id=b.source_id AND a.capture_id=b.id AND a.scope=r.revision AND a.authorized AND a.revoked_at IS NULL)`});
  return `NOT EXISTS(SELECT FROM material_state head
    JOIN material_state rev ON rev.id='mr:'||head.item_id||'@'||head.revision AND rev.kind='material_revision'
    JOIN items i ON i.id=r.content_text AND i.asset_hash IS NULL AND i.deleted_at IS NULL
    WHERE head.id='mh:'||r.item_id AND head.kind='material_head' AND head.current
      AND head.metadata_json->>'kind'='mote.screen-segment' AND rev.metadata_json->>'member_count'='1'
      AND NOT ${visible})`;
}

// Group before seeking the page. Every shadowed member has a currently
// published representative in the same filter, independent of the cursor.
export function browserFeedPredicate(p:PgParams,filter:Pick<Range,'after'|'before'|'deviceId'|'sourceId'|'sourceIds'>&{query?:string;kind?:string;type?:string},representativeMatch?:string){
  const {after,before,deviceId,query,kind}=filter;
  const span=[after&&`(g.metadata_json->>'first_epoch')::float8>=extract(epoch from ${p.bind(after)}::timestamptz)`,
    before&&`(g.metadata_json->>'last_epoch')::float8<extract(epoch from ${p.bind(before)}::timestamptz)`].filter(Boolean);
  const inRange=(alias:string)=>span.map(clause=>String(clause).replaceAll('g.metadata_json',alias+'.metadata_json')).join(' AND ')||'TRUE';
  const primary=`FROM evidence_links m JOIN items c ON c.id=substr(m.target_id,9)
    WHERE m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision AND m.target_type='capture'
      AND m.metadata_json->>'idx'='0'`;
  const representative=(source:string)=>`FROM evidence_links member JOIN material_state g
    ON g.id='mh:'||(member.metadata_json->>'material_id') AND g.kind='material_head'
      AND g.current AND g.revision=member.metadata_json->>'revision' AND g.content_text=${source}
    WHERE member.owner_type='material_rev' AND member.target_type='capture'
      AND (g.metadata_json->>'sequence')::int>=coalesce((g.metadata_json->>'min_visible_sequence')::int,1)
      AND ${inRange('g')} AND ${representativeMatch??'TRUE'}`;
  const collapseVisits=!query?.trim()&&!kind&&!filter.type;
  const sameDevice=deviceId&&collapseVisits?' AND newer.device_id='+p.bind(deviceId):'';
  // A mixed desktop segment has additional evidence and remains visible.
  // Never use a page outside a narrowed Library view to hide a segment.
  const screen=collapseVisits&&!filter.sourceId&&!filter.sourceIds&&!deviceId?
    `WHEN h.metadata_json->>'kind' IN ('mote.screen-segment','mote.capture-event') THEN (r.metadata_json->>'member_count'<>'1' OR NOT EXISTS(
      SELECT FROM evidence_links m JOIN items i ON i.id=substr(m.target_id,9)
      WHERE m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision AND m.target_type='capture'
        AND i.asset_hash IS NULL
        AND NOT ${preferBrowserReading(filter,p,{match:`EXISTS(SELECT 1 ${representative('b.source_id')}
          AND g.metadata_json->>'kind'='mote.event' AND member.target_id='capture:'||b.id)`})}))`:'';
  return `(CASE
    ${screen}
    WHEN h.metadata_json->>'kind'='mote.browser-conversation' THEN (${inRange('h')})
    WHEN h.metadata_json->>'kind'='mote.message' THEN ${kind?'TRUE':`NOT EXISTS(SELECT 1 ${primary}
      AND c.provider_meta_json#>>'{browser,kind}'='message' AND EXISTS(SELECT 1 ${representative('h.content_text')}
        AND g.metadata_json->>'kind'='mote.browser-conversation' AND member.target_id=m.target_id))`}
    ${collapseVisits?`WHEN h.metadata_json->>'kind'='mote.event' THEN NOT EXISTS(SELECT 1 ${primary} AND ${reading('c')}
      AND EXISTS(SELECT FROM items newer WHERE newer.source_id=c.source_id${sameDevice}
        AND (newer.context_at,newer.id)>(c.context_at,c.id) AND md5(${topic('newer')})=md5(${topic('c')})
        AND ${topic('newer')}=${topic('c')}
        AND ${reading('newer')} AND EXISTS(SELECT 1 ${representative('h.content_text')}
          AND g.metadata_json->>'kind'='mote.event' AND member.target_id='capture:'||newer.id)))`:''}
    ELSE true END)`;
}

export type FootprintRange={after:string;before:string;sourceId?:string;deviceId?:string;limit?:number;offset?:number;excludedApps?:readonly string[]};
export async function browserTopics(db:PgDatabase,range:FootprintRange,denied:ReadonlySet<string>=new Set()){
  const p=new PgParams(),{where}=captureRangeSql(db,range,p);
  const excluded=p.bind([...denied]),limit=Math.max(1,Math.min(range.limit??100,500));
  const included=matchesApps('i',p,range.excludedApps)??'TRUE';
  // Bound the returned references per topic separately from exact totals.
  // No original bodies, model calls or second copy of the history are needed.
  const rows=await db.all<BrowserFootprintTopic>(`WITH visits AS (
    SELECT i.id,i.context_at,i.source_id,i.device_id,i.uri,coalesce(nullif(i.title,''),i.uri) AS title,
      ${topic('i')} AS topic,(i.provider_meta_json#>>'{browser,foregroundMs}')::bigint AS ms
    FROM items i WHERE ${where} AND i.context_at>=${p.bind(range.after)}
      AND ${reading('i')} AND ${permitted('i',excluded)} AND ${included}
  ), ranked AS (
    SELECT *,row_number() OVER(PARTITION BY source_id,device_id,topic ORDER BY context_at DESC,id DESC) AS position FROM visits
  ) SELECT source_id AS "sourceId",device_id AS "deviceId",
      max(title) FILTER(WHERE position=1) AS title,max(uri) FILTER(WHERE position=1) AS uri,
      max(context_at) AS "capturedAt",count(*)::integer AS visits,sum(ms)::bigint AS "foregroundMs",
      array_agg('capture:'||id ORDER BY position) FILTER(WHERE position<=100) AS "evidenceRefs",
      count(*)>100 AS "evidenceRefsTruncated"
    FROM ranked GROUP BY source_id,device_id,topic
    ORDER BY max(context_at) DESC,source_id,device_id,topic LIMIT ${p.bind(limit+1)} OFFSET ${p.bind(range.offset??0)}`,p.values);
  return {items:rows.slice(0,limit).map(row=>({...row,capturedAt:new Date(row.capturedAt).toISOString(),foregroundMs:Number(row.foregroundMs)})),
    nextOffset:rows.length>limit?(range.offset??0)+limit:null};
}
