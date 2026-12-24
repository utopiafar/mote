import type {PgDatabase} from '../pg-database.js';
import {activeChunks,visibleCaptureSql} from '../file-access.js';
import {sourceRegisteredSql} from '../unified-storage.js';

export interface AssistantCardSummary {
  id: string;
  kind: string;
  state: 'open' | 'resolved';
  title: string;
  excerpt: string;
  createdAt: string;
  resolvedAt: string | null;
  evidenceIds?: string[];
}

interface EvidenceBody {
  evidence?: Array<{ id?: string; sourceId?: string; deviceId?: string }>;
  evidenceIds?: string[];
  sourceContextDependencies?: Array<{ sourceId: string }>;
}

export function touchesExcluded(body: EvidenceBody, excluded: ReadonlySet<string>): boolean {
  return Boolean(body.sourceContextDependencies?.some(pin => excluded.has(pin.sourceId)) ||
    body.evidence?.some(item => (item.sourceId && excluded.has(item.sourceId)) ||
      (item.deviceId && excluded.has(`device:${item.deviceId}`))));
}

/** Resolve dependencies on items and memories in one statement, then verify source pins in bulk.
 * Card links are versioned. Retired versions must neither disclose nor veto a new one. */
export async function hiddenDependencies(
  db:PgDatabase,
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
  const rows=await db.all<{owner:string;target:string;type:string;visible:boolean;memory:EvidenceBody|null}>(`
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
        AND ('device:'||coalesce(i.device_id,''))<>ALL($2) AND ${visibleCaptureSql(db)}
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

export async function readAssistantCards(db:PgDatabase,{after,before}:{after:string;before:string},excluded:ReadonlySet<string>){
  type Row=Pick<AssistantCardSummary,'id'|'kind'|'state'>&{
    version:string;created:Date;resolved:Date|null;body:EvidenceBody&{title?:string;gist?:string;body?:string}};
  const rows=await db.all<Row>(`WITH current AS (
    SELECT c.id,c.kind,c.state,c.created_at AS created,c.current_version AS version,
      CASE WHEN c.state='resolved' THEN CASE WHEN v.state='resolved' THEN v.created_at ELSE c.updated_at END END AS resolved,
      v.private_json AS body
    FROM assistant_cards c JOIN assistant_card_versions v ON v.card_id=c.id AND v.version=c.current_version
    WHERE c.state IN ('open','resolved') AND v.private_json IS NOT NULL AND NOT v.stale
  ) SELECT * FROM current WHERE (created>=$1 AND created<$2) OR (resolved>=$1 AND resolved<$2)
    ORDER BY created,id`,[after,before]);
  const candidates=rows.filter(({body})=>typeof body.title==='string'&&body.title.trim()&&!touchesExcluded(body,excluded));
  const lineage=new Map<string,Set<string>>();
  const hidden=await hiddenDependencies(db,candidates,excluded,lineage);
  return candidates.flatMap(({id,kind,state,created,resolved,body})=>{
    const text=body.gist||body.body;
    return hidden.has(id)?[]:[{id,kind,state,createdAt:created.toISOString(),resolvedAt:resolved?.toISOString()??null,
      title:body.title!.slice(0,160),excerpt:typeof text==='string'?text.slice(0,400):'',evidenceIds:[...(lineage.get(id)??[])]}];
  });
}
