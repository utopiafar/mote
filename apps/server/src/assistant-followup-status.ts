import type {PgDatabase} from './pg-database.js';
import {isHistoricalContentBackfill,type FeedFollowupStatus} from '@mote/shared';
import {readyFrom} from './assistant-discovery.js';

export type FollowupPolicy={
  autoOn:boolean;
  excludedSourceIds:readonly string[];
  timeZone?:string;
  maxAgeMs:number;
};

type Work={
  id:string;state:string;followup:string|null;content_at:Date|null;ingested_at:Date;
  title:string|null;modified_at:string|null;zone:string|null;
};

/** Filter on live material and capture state before disclosing counts or
 * retrying work. Use the shared owner-local date rules for history. */
async function eligible(db:PgDatabase,policy:FollowupPolicy,selection:{tasks:string[]}|{batch:string}|{deferred:string[]}){
  const filter='batch' in selection?'w.revision=$1':"t.id=ANY($1::text[])"+('deferred' in selection?" AND w.revision=''":'');
  const rows=await db.all<Work>(`SELECT DISTINCT ON(t.id) t.id,t.state,
    (SELECT f.state FROM task_records f WHERE f.kind='assistant.followup' AND f.operation_id=b.operation_id
      ORDER BY f.created_at DESC,f.id DESC LIMIT 1) followup,
    COALESCE((h.metadata_json->>'last_at')::timestamptz,c.context_at,c.occurred_at) content_at,
    COALESCE(c.occurred_at,h.created_at) ingested_at,
    COALESCE(c.payload_json->>'windowTitle',h.metadata_json->>'external_id') title,
    c.payload_json#>>'{provenance,modifiedAt}' modified_at,
    COALESCE(c.payload_json#>>'{metadata,deviceTimeZone}',c.payload_json#>>'{provenance,metadata,file,deviceTimeZone}') zone
    ${readyFrom} LEFT JOIN task_records b ON b.id=w.revision AND w.revision<>''
    WHERE ${filter} AND w.kind='assistant_change_work' AND w.current
      AND t.kind='assistant.change' AND t.state IN ('waiting','running','blocked')
      AND h.current AND (h.metadata_json->>'sequence')::bigint >= COALESCE((h.metadata_json->>'min_visible_sequence')::bigint,1)
      AND (w.metadata_json->>'capture_id' IS NULL OR (c.id IS NOT NULL AND NOT c.privacy_excluded
        AND NOT COALESCE((c.payload_json#>>'{privacy,excluded}')::boolean,false)))
      AND w.content_text<>ALL($2::text[]) AND s.kind IS DISTINCT FROM 'upload'
    ORDER BY t.id,w.id`,['batch' in selection?selection.batch:'tasks' in selection?selection.tasks:selection.deferred,policy.excludedSourceIds]);
  return rows.filter(row=>!isHistoricalContentBackfill({contentAt:row.content_at?.toISOString(),ingestedAt:row.ingested_at.toISOString(),
    title:row.title??undefined,modifiedAt:row.modified_at??undefined,timeZone:row.zone??policy.timeZone},policy.maxAgeMs));
}

export async function retryableChanges(db:PgDatabase,policy:FollowupPolicy,selection:{batch:string}|{deferred:string[]}){
  return new Set((await eligible(db,policy,selection)).filter(row=>row.state==='blocked'||row.followup==='blocked').map(row=>row.id));
}

export async function readFollowupStatus(db:PgDatabase,policy:FollowupPolicy):Promise<FeedFollowupStatus>{
  let after='',pendingCount=0,blockedCount=0;
  for(;;){
    const page=await db.all<{id:string}>(`SELECT id FROM task_records WHERE kind='assistant.change'
      AND state IN ('waiting','running','blocked') AND id>$1 ORDER BY id LIMIT 256`,[after]);
    if(!page.length)break;
    for(const row of await eligible(db,policy,{tasks:page.map(task=>task.id)})){
      if(row.state==='blocked'||row.followup==='blocked')blockedCount++;
      else if((row.state==='running'||policy.autoOn)&&!['stale','cancelled','succeeded'].includes(row.followup??''))pendingCount++;
    }
    if(page.length<256)break;
    after=page.at(-1)!.id;
  }
  return {pendingCount,blockedCount,canRetry:policy.autoOn&&blockedCount>0};
}
