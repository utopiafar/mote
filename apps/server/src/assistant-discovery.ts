import type {DatabaseSync} from 'node:sqlite';
import {sourceRegisteredSql} from './unified-storage.js';

export type WorkRow={key:string;root:string;source_id:string;capture_id:string|null;material_id:string|null;previous_revision:string|null;task_id:string;first_at:number;last_at:number;started_batch:string|null;needs_review:number};
export const parseWork=(raw:unknown):WorkRow=>JSON.parse(String(raw)) as WorkRow;
export type ReadyRow=WorkRow&{blocked:number;content_at:string;ingested_at:string;source_kind:string|null;title_hint:string|null;modified_at:string|null;device_time_zone:string|null};
const contentTimeSql="COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(json_extract(h.metadata_json,'$.last_at'),c.context_at,c.occurred_at)),'')";
const ingestedTimeSql="COALESCE(c.occurred_at,h.created_at,'')";
export const readyFrom=`FROM pipeline_work_queue w JOIN task_records t ON t.id=w.item_id
 LEFT JOIN material_state h ON h.id='mh:'||json_extract(w.metadata_json,'$.material_id') AND h.kind='material_head'
 LEFT JOIN items c ON c.id=json_extract(w.metadata_json,'$.capture_id') AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
 LEFT JOIN sources s ON s.id=w.content_text AND ${sourceRegisteredSql('s')}`;
export const readyOrder=`t.state='blocked' ASC,${contentTimeSql} DESC,CAST(json_extract(w.metadata_json,'$.last_at') AS INTEGER) DESC,json_extract(w.metadata_json,'$.key') ASC`;
export type AssistantReadySqlFilter={requireMaterial?:boolean;excludeSourceKinds?:readonly string[];excludeSourceIds?:readonly string[];maxBackfillAgeMs?:number};

export type ReadyQuery={options?:AssistantReadySqlFilter;offset:number;quietBefore:number;forcedBefore:number};
export function readyCandidates(db:DatabaseSync,{options,offset,quietBefore,forcedBefore}:ReadyQuery){
  const clauses:string[]=["w.kind='assistant_change_work'","w.revision=''",'w.current=1'];
  clauses.push("t.state IN ('waiting','blocked')","(CAST(json_extract(w.metadata_json,'$.last_at') AS INTEGER)<=? OR CAST(json_extract(w.metadata_json,'$.first_at') AS INTEGER)<=?)");
  const filterParams:(string|number)[]=[quietBefore,forcedBefore];
  if(options?.requireMaterial)clauses.push("json_extract(w.metadata_json,'$.material_id') IS NOT NULL");
  if(options?.excludeSourceKinds?.length){
   clauses.push("COALESCE(s.kind,'') NOT IN (SELECT value FROM json_each(?))");
   filterParams.push(JSON.stringify([...new Set(options.excludeSourceKinds)]));
  }
  if(options?.excludeSourceIds?.length){
   clauses.push('w.content_text NOT IN (SELECT value FROM json_each(?))');
   filterParams.push(JSON.stringify([...new Set(options.excludeSourceIds)]));
  }
  if(options?.maxBackfillAgeMs!==undefined&&Number.isFinite(options.maxBackfillAgeMs)&&options.maxBackfillAgeMs>=0){
   // Conservative SQL pushdown (+0.001 day ≈ 86s) skips obvious historical backfills
   // inside SQLite while leaving exact millisecond boundary checks to acceptRow.
   clauses.push(`(${contentTimeSql}='' OR ${ingestedTimeSql}='' OR julianday(${ingestedTimeSql}) IS NULL OR julianday(${contentTimeSql}) IS NULL OR (julianday(${ingestedTimeSql})-julianday(${contentTimeSql}))<=?)`);
   filterParams.push(options.maxBackfillAgeMs/86_400_000+0.001);
  }
  return db.prepare(`SELECT w.metadata_json,t.state='blocked' blocked,${contentTimeSql} content_at,${ingestedTimeSql} ingested_at,s.kind source_kind,
   COALESCE(json_extract(c.payload_json,'$.windowTitle'),json_extract(h.metadata_json,'$.external_id'),'') title_hint,
   COALESCE(json_extract(c.payload_json,'$.provenance.modifiedAt'),'') modified_at,
   COALESCE(json_extract(c.payload_json,'$.provenance.metadata.file.deviceTimeZone'),'') device_time_zone
   ${readyFrom} WHERE ${clauses.join(' AND ')}
   ORDER BY ${readyOrder} LIMIT 64 OFFSET ?`)
   .all(...filterParams,offset).map(r=>({...parseWork(r.metadata_json),blocked:Number(r.blocked),content_at:String(r.content_at),ingested_at:String(r.ingested_at),source_kind:r.source_kind==null?null:String(r.source_kind),title_hint:r.title_hint==null?null:String(r.title_hint),modified_at:r.modified_at==null?null:String(r.modified_at),device_time_zone:r.device_time_zone==null?null:String(r.device_time_zone)})) as ReadyRow[];
}

export function pendingFollowups(db:DatabaseSync,after:[string,string]){
  return db.prepare(`SELECT f.id,b.id batch_id,COUNT(DISTINCT w.item_id) work_count
   FROM pipeline_work_queue w JOIN task_records c ON c.id=w.item_id
   JOIN task_records b ON b.id=w.revision AND w.revision!='' JOIN task_records f ON f.operation_id=b.operation_id
   WHERE w.kind='assistant_change_work' AND c.state IN ('running','blocked') AND f.kind='assistant.followup'
    AND (f.id,b.id)>(?,?)
   GROUP BY f.id,b.id ORDER BY f.id,b.id LIMIT 64`).all(...after) as {id:string;batch_id:string;work_count:number}[];
}

export type RetryQuery={claimed:boolean;after:string};
export function retryCandidates(db:DatabaseSync,{claimed,after}:RetryQuery){
 const sql=claimed?`SELECT b.id,f.id AS followup FROM pipeline_work_queue w
   JOIN task_records c ON c.id=w.item_id
   JOIN task_records b ON b.id=w.revision AND w.revision!=''
   JOIN task_records f ON f.operation_id=b.operation_id
   WHERE w.kind='assistant_change_work' AND w.current=1 AND f.kind='assistant.followup'
    AND (c.state='blocked' OR f.state='blocked') AND b.id>?
   GROUP BY b.id ORDER BY b.id LIMIT 64`:
   `SELECT t.id,NULL AS followup FROM task_records t CROSS JOIN pipeline_work_queue w ON w.item_id=t.id
     WHERE t.kind='assistant.change' AND t.state IN ('waiting','running','blocked') AND t.state='blocked'
       AND t.id>? AND w.kind='assistant_change_work' AND w.revision='' AND w.current=1
     ORDER BY t.id LIMIT 64`;
 return db.prepare(sql).all(after) as {id:string;followup:string|null}[];
}
