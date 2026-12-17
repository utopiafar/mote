import {resolveCaptureEventTime,type CaptureRecord} from '@mote/shared';
import type {EvidenceStore as Store,Range} from './evidence-store.js';

// Read scope metadata only: expanding a derived artifact must not materialize all original text/images.
const field=(path:string)=>`json_extract(payload_json,'$.${path}')`;
const projection=`json_object(
 'id',id,'deviceId',device_id,'capturedAt',occurred_at,
 'deviceName',${field('deviceName')},'platform',${field('platform')},'durationMs',${field('durationMs')},
 'source',${field('source')},'appId',${field('appId')},'appName',${field('appName')},
 'privacy',json(${field('privacy')}),
 'ocr',json_object('status',${field('ocr.status')}),
 'stateSeries',json_object('samples',json_array(json_object('at',${field('stateSeries.samples[#-1].at')}))),
 'provenance',json_object('sourceId',${field('provenance.sourceId')},'externalId',${field('provenance.externalId')},'revision',${field('provenance.revision')},'calendar',json(${field('provenance.calendar')}),'document',json_object(
  'timeBasis',${field('provenance.document.timeBasis')},'occurredAt',${field('provenance.document.occurredAt')},'recordedAt',${field('provenance.document.recordedAt')},'inferredAt',${field('provenance.document.inferredAt')},'coding',${field('provenance.document.coding')})),
 'metadata',json_object('memoryCorrection',${field('metadata.memoryCorrection')},'media',json_object('sessions',json(coalesce((SELECT json_group_array(json_object('appId',json_extract(value,'$.appId'))) FROM json_each(items.payload_json,'$.metadata.media.sessions')),'[]'))))
)`;
export function scopeRecord(store:Store,id:string,fullProvenance=false):CaptureRecord|undefined {
 // Selected source presentation needs its complete declared dates and
 // attachments, but still must not load the potentially large source body.
 const selected=fullProvenance?`json_set(${projection},'$.provenance',json(${field('provenance')}))`:projection;
 const row=store.db.prepare(`SELECT ${selected} AS scope FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL`).get(id);
 return row?JSON.parse(String(row.scope)) as CaptureRecord:undefined;
}
export function scopeRecords(store:Store,ids:readonly string[]):CaptureRecord[] {
 if(!ids.length)return [];
 const rows=store.db.prepare(`SELECT ${projection} AS scope FROM items WHERE id IN (SELECT value FROM json_each(?)) AND fingerprint IS NOT NULL AND deleted_at IS NULL`).all(JSON.stringify([...new Set(ids)])) as {scope:string}[];
 return rows.map(row=>JSON.parse(row.scope) as CaptureRecord);
}

export function withinEvidenceScope(record:CaptureRecord,scope:Range={}) {
  const p=record.provenance,coding=p?.document?.coding,eventTime=resolveCaptureEventTime(record);
  if(scope.deviceId&&record.deviceId!==scope.deviceId||scope.source&&record.source!==scope.source||scope.sourceId&&p?.sourceId!==scope.sourceId)return false;
  if(scope.sourceIds!==undefined&&!scope.sourceIds.includes(p?.sourceId??''))return false;
  const correction=record.source==='note'?record.metadata?.memoryCorrection:undefined;
  for(const key of ['projectKey','repositoryKey','provider','sessionId'] as const)if(scope[key]&&(correction?.scopeRefs.length?correction.scopeRefs.some(ref=>ref[key]!==scope[key]):coding?.[key]!==scope[key]))return false;
  if(scope.after&&Date.parse(eventTime.effectiveEnd)<Date.parse(scope.after)||scope.before&&Date.parse(eventTime.effectiveAt)>=Date.parse(scope.before))return false;
  if(scope.appId!==undefined&&(record.source==='media'?!record.metadata?.media?.sessions.some(s=>s.appId===scope.appId):record.appId!==scope.appId))return false;
  if(scope.collection==='activity'&&record.privacy.collection!=='activity'||scope.collection==='content'&&(record.source==='activity'||record.privacy.collection==='activity'))return false;
  return !scope.ocrStatus||record.ocr?.status===scope.ocrStatus;
}
