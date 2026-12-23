import type {DatabaseSync} from 'node:sqlite';
import {isHistoricalContentBackfill,type FeedFollowupStatus} from '@mote/shared';

export type FollowupPolicy={
  autoOn:boolean;
  excludedSourceIds:readonly string[];
  timeZone?:string;
  maxAgeMs:number;
};

const initialized=new WeakSet<DatabaseSync>();

/** Only active work is visited. Bound each WAL read to a keyset page, with
 * one row per task and just the aggregate counters crossing into JS. */
export function readFollowupStatus(db:DatabaseSync,policy:FollowupPolicy):FeedFollowupStatus{
  if(!initialized.has(db)){
    db.function('mote_historical_followup',{deterministic:true},(content,ingested,title,modified,zone,maxAge)=>
      Number(isHistoricalContentBackfill({contentAt:String(content),ingestedAt:String(ingested),
        title:typeof title==='string'?title:undefined,modifiedAt:typeof modified==='string'?modified:undefined,
        timeZone:typeof zone==='string'?zone:undefined},Number(maxAge))));
    initialized.add(db);
  }
  const read=db.prepare(`
    WITH active AS MATERIALIZED (
      SELECT id,state FROM task_records
       WHERE kind='assistant.change' AND state IN ('waiting','running','blocked') AND id>?
       ORDER BY id LIMIT 256
    ), work AS MATERIALIZED (
      SELECT t.state,w.item_id,w.content_text AS source_id,w.revision,
       json_extract(w.metadata_json,'$.capture_id') AS capture_id,
       json_extract(w.metadata_json,'$.material_id') AS material_id
      FROM active t CROSS JOIN pipeline_work_queue w ON w.item_id=t.id
      WHERE w.kind='assistant_change_work' AND w.current=1 GROUP BY w.item_id
    ), eligible AS MATERIALIZED (
      SELECT w.item_id,w.state,
       (SELECT f.state FROM task_records f WHERE f.kind='assistant.followup'
         AND f.operation_id=b.operation_id ORDER BY f.created_at DESC,f.id DESC LIMIT 1) AS followup
      FROM work w
      CROSS JOIN material_state h ON h.id='mh:'||w.material_id AND h.kind='material_head'
      LEFT JOIN items c ON c.id=w.capture_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
      LEFT JOIN sources s ON s.id=w.source_id AND json_extract(s.config_json,'$.id') IS NOT NULL
      LEFT JOIN task_records b ON b.id=w.revision AND w.revision!=''
      WHERE w.material_id!='' AND h.current=1
       AND CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER)
       AND (w.capture_id IS NULL OR (c.id IS NOT NULL AND c.privacy_excluded=0
         AND COALESCE(json_extract(c.payload_json,'$.privacy.excluded'),0)=0))
       AND w.source_id NOT IN (SELECT value FROM json_each(?)) AND s.kind IS NOT 'upload'
       AND NOT mote_historical_followup(
         COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(json_extract(h.metadata_json,'$.last_at'),c.context_at,c.occurred_at)),''),
         COALESCE(c.occurred_at,h.created_at,''),
         COALESCE(json_extract(c.payload_json,'$.windowTitle'),json_extract(h.metadata_json,'$.external_id')),
         json_extract(c.payload_json,'$.provenance.modifiedAt'),COALESCE(json_extract(c.payload_json,'$.metadata.deviceTimeZone'),?),?)
    )
    SELECT (SELECT max(id) FROM active) AS last,(SELECT count(*) FROM active) AS size,
     count(*) FILTER (WHERE state='blocked' OR followup='blocked') AS blocked,
     count(*) FILTER (WHERE (state='running' OR (state='waiting' AND ?))
       AND coalesce(followup,'') NOT IN ('blocked','stale','cancelled','succeeded')) AS pending FROM eligible`);
  const excluded=JSON.stringify(policy.excludedSourceIds);
  let after='',pendingCount=0,blockedCount=0;
  for(;;){
    const row=read.get(after,excluded,policy.timeZone??null,policy.maxAgeMs,Number(policy.autoOn))!;
    pendingCount+=Number(row.pending);
    blockedCount+=Number(row.blocked);
    if(Number(row.size)<256)break;
    after=String(row.last);
  }
  return {pendingCount,blockedCount,canRetry:policy.autoOn&&blockedCount>0};
}
