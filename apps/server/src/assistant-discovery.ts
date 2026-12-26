import type {PgDatabase} from './pg-database.js';
import {sourceRegisteredSql} from './unified-storage.js';

export type WorkRow={key:string;root:string;source_id:string;capture_id:string|null;material_id:string|null;previous_revision:string|null;task_id:string;first_at:number;last_at:number;started_batch:string|null;needs_review:number};
export const parseWork=(raw:unknown):WorkRow=>raw as WorkRow;
export type ReadyRow=WorkRow&{blocked:number;content_at:string;ingested_at:string;source_kind:string|null;title_hint:string|null;modified_at:string|null;device_time_zone:string|null};
const contentTimeSql="COALESCE((h.metadata_json->>'last_at')::timestamptz,c.context_at,c.occurred_at)";
const ingestedTimeSql="COALESCE(c.occurred_at,h.created_at)";
export const readyFrom=`FROM pipeline_work_queue w JOIN task_records t ON t.id=w.item_id
 LEFT JOIN material_state h ON h.id='mh:'||(w.metadata_json#>>'{material_id}') AND h.kind='material_head'
 LEFT JOIN items c ON c.id=(w.metadata_json#>>'{capture_id}') AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
 LEFT JOIN sources s ON s.id=w.content_text AND ${sourceRegisteredSql('s')}`;
export const readyOrder=`t.state='blocked' ASC,${contentTimeSql} DESC NULLS LAST,CAST((w.metadata_json#>>'{last_at}') AS BIGINT) DESC,(w.metadata_json#>>'{key}') ASC`;
export type AssistantReadySqlFilter={requireMaterial?:boolean;excludeSourceKinds?:readonly string[];excludeSourceIds?:readonly string[];maxBackfillAgeMs?:number};

export type ReadyQuery={options?:AssistantReadySqlFilter;offset:number;quietBefore:number;forcedBefore:number};
export async function readyCandidates(db:PgDatabase,{options,offset,quietBefore,forcedBefore}:ReadyQuery){
  const clauses:string[]=["w.kind='assistant_change_work'","w.revision=''",'w.current'];
  clauses.push("t.state IN ('waiting','blocked')","(CAST((w.metadata_json#>>'{last_at}') AS BIGINT)<=$1 OR CAST((w.metadata_json#>>'{first_at}') AS BIGINT)<=$2)");
  const filterParams:unknown[]=[quietBefore,forcedBefore];
  if(options?.requireMaterial)clauses.push("(w.metadata_json#>>'{material_id}') IS NOT NULL");
  if(options?.excludeSourceKinds?.length){
   clauses.push(`COALESCE(s.kind,'') <> ALL($${filterParams.push(options.excludeSourceKinds)}::text[])`);
  }
  if(options?.excludeSourceIds?.length){
   clauses.push(`w.content_text <> ALL($${filterParams.push(options.excludeSourceIds)}::text[])`);
  }
  if(options?.maxBackfillAgeMs!==undefined&&Number.isFinite(options.maxBackfillAgeMs)&&options.maxBackfillAgeMs>=0){
   clauses.push(`(${contentTimeSql} IS NULL OR ${ingestedTimeSql} IS NULL OR
     EXTRACT(EPOCH FROM (${ingestedTimeSql}-${contentTimeSql}))*1000 <= $${filterParams.push(options.maxBackfillAgeMs)})`);
  }
  const rows=await db.all(`SELECT w.metadata_json,t.state='blocked' blocked,${contentTimeSql} content_at,${ingestedTimeSql} ingested_at,s.kind source_kind,
   COALESCE((c.payload_json#>>'{windowTitle}'),(h.metadata_json#>>'{external_id}'),'') title_hint,
   COALESCE((c.payload_json#>>'{provenance,modifiedAt}'),'') modified_at,
   COALESCE((c.payload_json#>>'{provenance,metadata,file,deviceTimeZone}'),'') device_time_zone
   ${readyFrom} WHERE ${clauses.join(' AND ')}
   ORDER BY ${readyOrder} LIMIT 64 OFFSET $${filterParams.length+1}`,[...filterParams,offset]);
  return rows.map(r=>({...parseWork(r.metadata_json),blocked:Number(r.blocked),content_at:(r.content_at as Date|null)?.toISOString()??'',ingested_at:(r.ingested_at as Date|null)?.toISOString()??'',source_kind:r.source_kind==null?null:String(r.source_kind),title_hint:r.title_hint==null?null:String(r.title_hint),modified_at:r.modified_at==null?null:String(r.modified_at),device_time_zone:r.device_time_zone==null?null:String(r.device_time_zone)})) as ReadyRow[];
}
