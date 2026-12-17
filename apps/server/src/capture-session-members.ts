import {CAPTURE_SESSION_GAP_MS} from '@mote/shared/capture-sessions';

/** Segment observed screens before app/processing filters or pagination. */
export function captureSessionMembersSql(deviceId?:string){return `WITH observed AS (
 SELECT id,device_id,occurred_at AS captured_at,COALESCE(json_extract(payload_json,'$.appId'),'') AS app_id,COALESCE(json_extract(payload_json,'$.appName'),'') AS app_name,asset_hash IS NOT NULL AS has_image,
  LAG(COALESCE(json_extract(payload_json,'$.appId'),'')) OVER w AS previous_app,LAG(occurred_at) OVER w AS previous_at
 FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND json_extract(payload_json,'$.source')='screen' AND occurred_at>=? AND occurred_at<? ${deviceId?'AND device_id=?':''}
 WINDOW w AS (PARTITION BY device_id ORDER BY occurred_at,id)
), segmented AS (
 SELECT *,SUM(CASE WHEN previous_at IS NULL OR app_id='' OR app_id!=previous_app OR
 (julianday(captured_at)-julianday(previous_at))*86400000>${CAPTURE_SESSION_GAP_MS+0.1} THEN 1 ELSE 0 END)
 OVER (PARTITION BY device_id ORDER BY captured_at,id) AS segment FROM observed
), members AS (
 SELECT *,FIRST_VALUE(id) OVER (PARTITION BY device_id,segment ORDER BY captured_at,id) AS session_id FROM segmented
)`;}
