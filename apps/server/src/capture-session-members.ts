import {CAPTURE_SESSION_GAP_MS} from '@mote/shared/capture-sessions';

/** Apply the authorized capture scope before segmentation, then paginate. */
export function captureSessionMembersSql(where:string,scope?:string){return `WITH ${scope?`scoped AS MATERIALIZED (${scope}),`:''} observed AS (
 SELECT i.id,i.device_id,i.occurred_at AS captured_at,coalesce(i.app_id,'') AS app_id,
  coalesce(${scope?'i.app_name':"i.payload_json->>'appName'"},'') AS app_name,i.asset_hash IS NOT NULL AS has_image,
  lag(coalesce(i.app_id,'')) OVER w AS previous_app,lag(i.occurred_at) OVER w AS previous_at
 FROM ${scope?'scoped':'items'} i WHERE ${where}
 WINDOW w AS (PARTITION BY i.device_id ORDER BY i.occurred_at,i.id)
), segmented AS (
 SELECT *,sum(CASE WHEN previous_at IS NULL OR app_id='' OR app_id<>previous_app OR
 (captured_at-previous_at)>interval '${CAPTURE_SESSION_GAP_MS} milliseconds' THEN 1 ELSE 0 END)
 OVER (PARTITION BY device_id ORDER BY captured_at,id) AS segment FROM observed
), members AS (
 SELECT *,first_value(id) OVER (PARTITION BY device_id,segment ORDER BY captured_at,id) AS session_id FROM segmented
)`;}
