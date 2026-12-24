import type {PgDatabase} from './pg-database.js';
import {visibleCaptureSql} from './file-access.js';
import {normalizeTimeZone} from './plugins/insight-dates.js';

export interface DailyEvidenceCountRow{
  readonly dateKey:string;
  readonly recordKind:'capture'|'memory';
  readonly sourceKind:string;
  readonly sourceId:string;
  readonly contentRole:string;
  readonly mime:string;
  readonly basis:string;
  readonly count:number;
}

/** Live range aggregation keeps expiry, head changes and retractions visible
 * without scanning all memories on every publish or rewriting every time zone. */
export async function readDailyEvidenceStats(db:PgDatabase,startDate:string,endDate:string,timeZone:string){
  return db.all<DailyEvidenceCountRow>(`WITH bounds AS (
    SELECT $1::date::timestamp AT TIME ZONE $3 AS start_at,($2::date+1)::timestamp AT TIME ZONE $3 AS end_at
  ), evidence AS (
    SELECT i.context_at AS at,'capture' AS kind,coalesce(i.capture_source,'screen') AS source,
      coalesce(i.provenance_source_id,'device:'||coalesce(i.device_id,'')) AS origin,
      coalesce(i.content_role,'') AS role,coalesce(i.mime,'') AS mime,i.event_time_basis AS basis
    FROM items i,bounds WHERE i.context_at>=start_at AND i.context_at<end_at
      AND i.fingerprint IS NOT NULL AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.canonical_item_id IS NULL
      AND i.privacy_collection IS DISTINCT FROM 'activity' AND i.capture_source NOT IN ('activity','device_event')
      AND ${visibleCaptureSql(db)}
    UNION ALL
    SELECT stamp.at,'memory','memory','','','','occurred'
    FROM memories m CROSS JOIN bounds CROSS JOIN LATERAL (SELECT coalesce(m.event_start,m.valid_from,
      CASE WHEN m.sort_at>0 THEN to_timestamp(m.sort_at/1000.0) END,m.created_at) AS at) stamp
    WHERE m.status='published' AND m.superseded_by IS NULL AND (m.valid_until IS NULL OR m.valid_until>now())
      AND stamp.at>=start_at AND stamp.at<end_at
  ) SELECT to_char(at AT TIME ZONE $3,'YYYY-MM-DD') AS "dateKey",kind AS "recordKind",source AS "sourceKind",
    origin AS "sourceId",role AS "contentRole",mime,basis,count(*) AS count FROM evidence
    GROUP BY 1,2,3,4,5,6,7 ORDER BY 1,2,3,4,5,6,7`,[startDate,endDate,normalizeTimeZone(timeZone)]);
}
