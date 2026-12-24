import type {PgDatabase} from './pg-database.js';
import type { EventTimeBasis, IngestModality, IngestOwnerRole, IngestParticipant } from '@mote/shared';
import {PgParams,substringPattern} from './pg-evidence.js';
import {visibleCaptureSql} from './file-access.js';
import { localDayUtcBounds, normalizeTimeZone } from './plugins/insight-dates.js';

export interface ContextItemView {
  readonly id: string;
  readonly modality: IngestModality;
  readonly sourceId: string;
  readonly sourceKind: string;
  readonly externalId: string;
  readonly revision: string;
  readonly canonicalItemId: string | null;
  readonly semanticFingerprint: string | null;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly platform: string;
  readonly observedAt: string;
  readonly modifiedAt: string | null;
  readonly occurredAt: string;
  readonly occurredEnd: string | null;
  readonly timeBasis: EventTimeBasis;
  readonly timeSource: string;
  readonly participants: readonly IngestParticipant[];
  readonly ownerRole: IngestOwnerRole;
  readonly title: string;
  readonly bodyText: string;
  /** Fused text: `body_text` plus all current derived outputs (`item_outputs`). */
  readonly contentText: string;
  readonly summary: string | null;
  readonly uri: string | null;
  readonly mime: string | null;
  readonly assetHash: string | null;
  readonly payload: Record<string, unknown>;
  readonly outputs?: readonly ContextItemOutputView[];
  readonly providerMeta: Record<string, unknown>;
  readonly privacyExcluded: boolean;
  readonly deletedAt: string | null;
}

export interface ContextItemOutputView {
  readonly id: string;
  readonly itemId: string;
  readonly kind: string;
  readonly revision: string;
  readonly contentText: string;
  readonly metadata: Record<string, unknown>;
  readonly current: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ContextEvidenceLinkView {
  readonly ownerType: string;
  readonly ownerId: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly role: string;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: string;
}

export interface ContextQueryOptions {
  /** `'background'` enforces the global background-model authorization switch (fail-closed). */
  readonly mode?: 'interactive' | 'background';
  readonly modalities?: readonly IngestModality[];
  readonly sourceIds?: readonly string[];
  readonly sourceKinds?: readonly string[];
  readonly excludedSourceIds?: readonly string[];
  readonly after?: string;
  readonly before?: string;
  readonly includeShadowed?: boolean;
  readonly includeDeleted?: boolean;
  readonly includePrivacyExcluded?: boolean;
  readonly includeText?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ContextReadServiceOptions {
  readonly getExcludedSourceIds?: () => readonly string[] | Promise<readonly string[]>;
  readonly isBackgroundAuthorized?: () => boolean;
}

type RawItemRow = {
  id: string;
  modality: string;
  source_id: string;
  source_kind: string;
  external_id: string;
  revision: string;
  canonical_item_id: string | null;
  semantic_fingerprint: string | null;
  device_id: string | null;
  device_name: string | null;
  platform: string | null;
  observed_at: Date | null;
  modified_at: Date | null;
  occurred_at: Date;
  occurred_end: Date | null;
  time_basis: string | null;
  time_source: string | null;
  participants_json: IngestParticipant[];
  owner_role: string | null;
  title: string;
  body_text: string;
  content_text: string | null;
  summary: string | null;
  uri: string | null;
  mime: string | null;
  asset_hash: string | null;
  payload_json: Record<string, unknown>;
  provider_meta_json: Record<string, unknown>;
  privacy_excluded: boolean | null;
  row_version: string;
  deleted_at: Date | null;
};

function mapRow(row: RawItemRow, includeText: boolean): ContextItemView {
  const fused = includeText ? (row.content_text || row.body_text || '') : '';
  return {
    id: row.id,
    modality: (row.modality as IngestModality) || 'document',
    sourceId: row.source_id,
    sourceKind: row.source_kind || 'unknown',
    externalId: row.external_id,
    revision: row.revision,
    canonicalItemId: row.canonical_item_id,
    semanticFingerprint: row.semantic_fingerprint,
    deviceId: row.device_id ?? '',
    deviceName: row.device_name ?? '',
    platform: row.platform ?? 'other',
    observedAt: (row.observed_at ?? row.occurred_at).toISOString(),
    modifiedAt: row.modified_at?.toISOString()??null,
    occurredAt: row.occurred_at.toISOString(),
    occurredEnd: row.occurred_end?.toISOString()??null,
    timeBasis: (row.time_basis as EventTimeBasis) || 'unknown',
    timeSource: row.time_source || 'legacy',
    participants: row.participants_json,
    ownerRole: (row.owner_role as IngestOwnerRole) || 'unknown',
    title: row.title,
    bodyText: includeText ? row.body_text : '',
    contentText: fused,
    summary: row.summary,
    uri: row.uri,
    mime: row.mime,
    assetHash: row.asset_hash,
    payload: row.payload_json,
    providerMeta: row.provider_meta_json,
    privacyExcluded: Boolean(row.privacy_excluded),
    deletedAt: row.deleted_at?.toISOString()??null,
  };
}

const ITEM_COLUMNS = `
  i.id,i.modality,i.source_id,i.source_kind,i.external_id,i.revision,
  i.canonical_item_id,i.semantic_fingerprint,i.device_id,i.device_name,i.platform,
  i.observed_at,i.modified_at,i.occurred_at,i.occurred_end,i.time_basis,i.time_source,
  i.participants_json,i.owner_role,i.title,i.body_text,i.content_text,i.summary,
  i.uri,i.mime,i.asset_hash,i.payload_json,i.provider_meta_json,i.privacy_excluded,i.xmin::text AS row_version,i.deleted_at
`;

const ITEM_COLUMNS_NO_TEXT = `
  i.id,i.modality,i.source_id,i.source_kind,i.external_id,i.revision,
  i.canonical_item_id,i.semantic_fingerprint,i.device_id,i.device_name,i.platform,
  i.observed_at,i.modified_at,i.occurred_at,i.occurred_end,i.time_basis,i.time_source,
  i.participants_json,i.owner_role,i.title,'' AS body_text,'' AS content_text,i.summary,
  i.uri,i.mime,i.asset_hash,i.payload_json,i.provider_meta_json,i.privacy_excluded,i.xmin::text AS row_version,i.deleted_at
`;

type Auth={state?:string;excludedSourceIds?:string[]};
type OutputRow=Omit<ContextItemOutputView,'createdAt'|'updatedAt'>&{createdAt:Date;updatedAt:Date};
export class ContextReadService {
  constructor(private readonly db:PgDatabase,private readonly options:ContextReadServiceOptions={}){}

  private async setting(){
    const row=await this.db.get<{value:string}>("SELECT value FROM runtime_state WHERE key='background-model-authorization'");
    return row?JSON.parse(row.value) as Auth:undefined;
  }
  async isBackgroundAuthorized(){
    if(this.options.isBackgroundAuthorized)return this.options.isBackgroundAuthorized();
    const setting=await this.setting();
    return !setting||setting.state==='on';
  }
  async excludedSourceIds(extra:readonly string[]=[]){
    const configured=this.options.getExcludedSourceIds?await this.options.getExcludedSourceIds():undefined;
    // Read both persisted exclusion sources from one PostgreSQL snapshot.
    const row=await this.db.get<{setting:string|null;disabled:string[]}>(`SELECT
      CASE WHEN $1 THEN (SELECT value FROM runtime_state WHERE key='background-model-authorization') END AS setting,
      ARRAY(SELECT id FROM sources WHERE excluded OR NOT enabled) AS disabled`,[configured==null]);
    if(!row)throw new Error('Missing source visibility snapshot');
    const ids=configured??(row.setting===null?[]:(JSON.parse(row.setting) as Auth)?.excludedSourceIds??[]);
    return new Set([...ids,...extra,...row.disabled]);
  }
  isExcluded(sourceId:string,deviceId:string|null,excluded:ReadonlySet<string>){
    return excluded.has(sourceId)||Boolean(deviceId&&excluded.has('device:'+deviceId));
  }
  private async select(options:ContextQueryOptions,filter:{id?:string;ids?:readonly string[];term?:string;root?:string}={}){
    if(options.mode==='background'&&!await this.isBackgroundAuthorized())return [];
    const p=new PgParams();
    const excluded=p.bind([...await this.excludedSourceIds(options.excludedSourceIds)]);
    const clauses=[visibleCaptureSql(this.db),`coalesce(i.source_id,'')<>ALL(${excluded}::text[])`,
      `('device:'||coalesce(i.device_id,''))<>ALL(${excluded}::text[])`];
    if(!options.includeDeleted||options.mode==='background')clauses.push('i.deleted_at IS NULL');
    if(!options.includePrivacyExcluded||options.mode==='background')clauses.push('NOT i.privacy_excluded');
    if(!options.includeShadowed)clauses.push('i.canonical_item_id IS NULL');
    for(const [field,values] of [['source_id',options.sourceIds],['source_kind',options.sourceKinds],['modality',options.modalities]] as const)
      if(values)clauses.push(`i.${field}=ANY(${p.bind(values)}::text[])`);
    if(options.after)clauses.push('i.occurred_at>='+p.bind(options.after));
    if(options.before)clauses.push('i.occurred_at<'+p.bind(options.before));
    if(filter.ids)clauses.push('i.id=ANY('+p.bind(filter.ids)+')');
    if(filter.id!==undefined)clauses.push('i.id='+p.bind(filter.id));
    if(filter.root)clauses.push('coalesce(i.canonical_item_id,i.id)='+p.bind(filter.root));
    if(filter.term)clauses.push('i.search_text ILIKE '+p.bind(substringPattern(filter.term)));
    const text=options.includeText!==false;
    const rows=await this.db.all<RawItemRow>(`SELECT ${text?ITEM_COLUMNS:ITEM_COLUMNS_NO_TEXT} FROM items i
      WHERE ${clauses.join(' AND ')} ORDER BY i.occurred_at DESC,i.id DESC
      LIMIT ${p.bind(Math.min(10000,Math.max(1,options.limit??200)))} OFFSET ${p.bind(Math.max(0,options.offset??0))}`,p.values);
    if(!rows.length)return [];
    const ids=rows.map(r=>r.id);
    const facts=text?await this.getStructuredFactOutputs(ids):new Map<string,ContextItemOutputView[]>();
    // Recheck after hydration, including callbacks that may have changed during the awaits.
    const denied=await this.excludedSourceIds(options.excludedSourceIds);
    if(options.mode==='background'&&!await this.isBackgroundAuthorized())return [];
    const current=new Map((await this.db.all<{id:string;row_version:string}>(`SELECT i.id,i.xmin::text AS row_version FROM items i
      WHERE i.id=ANY($1) AND ${visibleCaptureSql(this.db)}
      ${options.includeDeleted&&options.mode!=='background'?'':'AND i.deleted_at IS NULL'}
      ${options.includePrivacyExcluded&&options.mode!=='background'?'':'AND NOT i.privacy_excluded'}
      ${options.includeShadowed?'':'AND i.canonical_item_id IS NULL'}`,[ids])).map(r=>[r.id,r.row_version]));
    return rows.filter(r=>current.get(r.id)===r.row_version&&!this.isExcluded(r.source_id,r.device_id,denied))
      .map(r=>({...mapRow(r,text),...(facts.has(r.id)?{outputs:facts.get(r.id)}:{})}));
  }

  async getByIds(ids:readonly string[],options:ContextQueryOptions={}){
    if(!ids.length)return [];
    return this.select({...options,limit:ids.length},{ids});
  }
  async getById(id:string,options:ContextQueryOptions={}){
    return (await this.select({...options,includeShadowed:true},{id}))[0];
  }
  query(options:ContextQueryOptions={}){return this.select(options);}
  queryDay(date:string,timeZone?:string,options:ContextQueryOptions={}){
    return this.query({...options,...localDayUtcBounds(date,date,normalizeTimeZone(timeZone))});
  }
  async searchFts(query:string,options:ContextQueryOptions={}){
    if(!query.trim())return [];
    return this.select({...options,limit:Math.min(2000,options.limit??50)},{term:query.trim()});
  }
  async listProvenance(itemId:string){
    const item=await this.getById(itemId);
    return item?this.select({includeShadowed:true},{root:item.canonicalItemId??item.id}):[];
  }
  private async outputs(ids:readonly string[],kind?:string,currentOnly=true){
    const denied=await this.excludedSourceIds();
    const rows=await this.db.all<OutputRow>(`SELECT o.id,o.item_id AS "itemId",o.kind,o.revision,o.content_text AS "contentText",
      o.metadata_json AS metadata,o.current,o.created_at AS "createdAt",o.updated_at AS "updatedAt"
      FROM item_outputs o JOIN items i ON i.id=o.item_id WHERE o.item_id=ANY($1) AND ($2::text IS NULL OR o.kind=$2)
      AND (NOT $3 OR o.current) AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND ${visibleCaptureSql(this.db)}
      AND coalesce(i.source_id,'')<>ALL($4) AND ('device:'||coalesce(i.device_id,''))<>ALL($4)
      ORDER BY o.created_at,o.id`,[ids,kind,currentOnly,[...denied]]);
    return rows.map(r=>({...r,createdAt:r.createdAt.toISOString(),updatedAt:r.updatedAt.toISOString()}));
  }
  getOutputs(itemId:string,options:{currentOnly?:boolean;kind?:string}={}){
    return this.outputs([itemId],options.kind,options.currentOnly);
  }
  async getStructuredFactOutputs(ids:readonly string[]){
    const byItem=new Map<string,ContextItemOutputView[]>();
    if(ids.length)for(const output of await this.outputs(ids,'structured_fact')){
      const list=byItem.get(output.itemId)??[];
      list.push(output);
      byItem.set(output.itemId,list);
    }
    return byItem;
  }
  async queryEvidenceLinks(filter:Partial<Omit<ContextEvidenceLinkView,'metadata'|'createdAt'>>){
    const p=new PgParams(),clauses:string[]=[];
    for(const [key,col] of Object.entries({ownerType:'owner_type',ownerId:'owner_id',targetType:'target_type',targetId:'target_id',role:'role'}) as [keyof typeof filter,string][])
      if(filter[key])clauses.push(col+'='+p.bind(filter[key]));
    const rows=await this.db.all<Omit<ContextEvidenceLinkView,'createdAt'>&{createdAt:Date}>(`SELECT owner_type AS "ownerType",
      owner_id AS "ownerId",target_type AS "targetType",target_id AS "targetId",role,metadata_json AS metadata,created_at AS "createdAt"
      FROM evidence_links ${clauses.length?'WHERE '+clauses.join(' AND '):''} ORDER BY created_at`,p.values);
    return rows.map(r=>({...r,createdAt:r.createdAt.toISOString()}));
  }
}
