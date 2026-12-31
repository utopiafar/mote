import type {ReleasedMemoryOriginal} from './memory-original-retention.js';
import {resolveCaptureEventTime,type CaptureRecord} from '@mote/shared';
import type {EvidenceStore as Store,Range} from './evidence-store.js';

// Read scope metadata only: expanding a derived artifact must not materialize all original text/images.
const projection=`jsonb_strip_nulls(jsonb_build_object(
 'id',i.id,'deviceId',i.device_id,'capturedAt',i.occurred_at,
 'deviceName',payload_json->'deviceName','platform',payload_json->'platform','durationMs',payload_json->'durationMs',
 'source',i.capture_source,'appId',i.app_id,'appName',payload_json->'appName',
 'privacy',payload_json->'privacy','ocr',jsonb_build_object('status',payload_json#>'{ocr,status}'),
 'stateSeries',jsonb_build_object('samples',jsonb_build_array(jsonb_build_object('at',payload_json#>'{stateSeries,samples,-1,at}'))),
 'provenance',jsonb_build_object('sourceId',payload_json#>'{provenance,sourceId}','externalId',payload_json#>'{provenance,externalId}',
  'revision',payload_json#>'{provenance,revision}','calendar',payload_json#>'{provenance,calendar}',
  'providerMeta',CASE WHEN i.provider_meta_json ? 'browser' THEN jsonb_build_object('browser',i.provider_meta_json->'browser') END,
  'document',jsonb_build_object('timeBasis',payload_json#>'{provenance,document,timeBasis}',
   'occurredAt',payload_json#>'{provenance,document,occurredAt}','recordedAt',payload_json#>'{provenance,document,recordedAt}',
   'inferredAt',payload_json#>'{provenance,document,inferredAt}','coding',payload_json#>'{provenance,document,coding}')),
 'metadata',jsonb_build_object('memoryCorrection',payload_json#>'{metadata,memoryCorrection}',
  'media',jsonb_build_object('sessions',coalesce((SELECT jsonb_agg(jsonb_build_object('appId',v->'appId'))
    FROM jsonb_array_elements(payload_json#>'{metadata,media,sessions}') v),'[]'::jsonb)))
))`;

export async function scopeRecord(store:Store,id:string,fullProvenance=false){
 return (await scopeRecords(store,[id],fullProvenance))[0];
}
export async function scopeRecords(store:Store,ids:readonly string[],fullProvenance=false){
 if(!ids.length)return [];
 const selected=fullProvenance?`${projection}||jsonb_build_object('provenance',payload_json->'provenance')`:projection;
 const rows=await store.db.all<{scope:CaptureRecord}>(`SELECT ${selected} AS scope FROM items i
    WHERE i.id=ANY($1) AND i.fingerprint IS NOT NULL AND i.deleted_at IS NULL AND NOT i.privacy_excluded`,[ids]);
 return rows.map(row=>row.scope);
}

export function withinEvidenceScope(record:CaptureRecord|ReleasedMemoryOriginal["record"],scope:Range={}) {
  const p=record.provenance,coding=p?.document?.coding,basis=p?.document?.timeBasis;
  const eventTime=resolveCaptureEventTime('ocrText' in record?record:{
    capturedAt:record.capturedAt,source:record.source,durationMs:record.durationMs,
    stateSeries:{samples:record.stateSeries?.samples.map(sample=>({at:sample.at??undefined}))},
    provenance:{
      calendar:p?.calendar?{start:p.calendar.start??undefined,end:p.calendar.end??undefined,allDay:p.calendar.allDay??undefined}:undefined,
      document:{timeBasis:basis==null?undefined:basis==='occurred'||basis==='recorded'?basis:'unknown',
        occurredAt:p?.document?.occurredAt??undefined,recordedAt:p?.document?.recordedAt??undefined,inferredAt:p?.document?.inferredAt??undefined}
    }
  });
  if(scope.deviceId&&record.deviceId!==scope.deviceId||scope.source&&record.source!==scope.source||scope.sourceId&&p?.sourceId!==scope.sourceId)return false;
  if(scope.sourceIds!==undefined&&!scope.sourceIds.includes(p?.sourceId??''))return false;
  const correction=record.source==='note'?record.metadata?.memoryCorrection:undefined;
  const browser='ocrText' in record?record.provenance?.providerMeta?.browser??record.browserOrigin?.evidence:
    (p as CaptureRecord['provenance'])?.providerMeta?.browser;
  for(const key of ['projectKey','repositoryKey','provider','sessionId'] as const){
    const actual=key==='sessionId'&&browser?.kind==='message'?browser.sessionId:coding?.[key];
    if(scope[key]&&(correction?.scopeRefs.length?correction.scopeRefs.some(ref=>ref[key]!==scope[key]):actual!==scope[key]))return false;
  }
  if(scope.after&&Date.parse(eventTime.effectiveEnd)<Date.parse(scope.after)||scope.before&&Date.parse(eventTime.effectiveAt)>=Date.parse(scope.before))return false;
  if(scope.appId!==undefined&&(record.source==='media'?!record.metadata?.media?.sessions.some(s=>s.appId===scope.appId):record.appId!==scope.appId))return false;
  if(scope.collection==='activity'&&record.privacy.collection!=='activity'||scope.collection==='content'&&(record.source==='activity'||record.privacy.collection==='activity'))return false;
  return !scope.ocrStatus||record.ocr?.status===scope.ocrStatus;
}
