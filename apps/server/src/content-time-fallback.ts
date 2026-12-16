import {Temporal} from '@js-temporal/polyfill';
import {parseCallRecordingFilename} from './call-recording-metadata.js';

export interface ContentTimeFallbackInput {
  readonly contentAt?:string;
  readonly ingestedAt?:string;
  readonly title?:string;
  readonly modifiedAt?:string;
  readonly timeZone?:string;
}

const SAME_INSTANT_TOLERANCE_MS=5_000;
const MODIFIED_EARLIER_THRESHOLD_MS=60_000;

function parseLocalTimestampMs(localTimestamp:string,timeZone?:string):number|undefined {
  const tz=timeZone?.trim()||'UTC';
  try{
    const plain=Temporal.PlainDateTime.from(localTimestamp);
    return plain.toZonedDateTime(tz).epochMilliseconds;
  }catch{
    const fallback=Date.parse(localTimestamp+'Z');
    return Number.isFinite(fallback)?fallback:undefined;
  }
}

/** Resolve the effective content timestamp (epoch ms) for historical-backfill
 * and age-decay checks. Prefers explicit contentAt whenever it differs from
 * ingestedAt (e.g. once Event Time E1/E2 populates document.recordedAt or
 * inferred timestamps). Only falls back to call-recording filename timestamps
 * and file modifiedAt when contentAt fell back to ingestedAt/capturedAt. */
export function effectiveContentTimeMs(input:ContentTimeFallbackInput):number|undefined {
  const contentMs=input.contentAt?Date.parse(input.contentAt):NaN;
  const ingestedMs=input.ingestedAt?Date.parse(input.ingestedAt):NaN;
  const fellBackToIngested=!Number.isFinite(contentMs)
    ||(Number.isFinite(ingestedMs)&&Math.abs(contentMs-ingestedMs)<=SAME_INSTANT_TOLERANCE_MS);

  if(!fellBackToIngested)return contentMs;

  if(input.title){
    const meta=parseCallRecordingFilename(input.title);
    if(meta.localTimestamp){
      const parsed=parseLocalTimestampMs(meta.localTimestamp,input.timeZone);
      if(parsed!==undefined&&(!Number.isFinite(ingestedMs)||parsed<=ingestedMs+86_400_000)){
        return parsed;
      }
    }
  }

  if(input.modifiedAt){
    const modMs=Date.parse(input.modifiedAt);
    if(Number.isFinite(modMs)&&(!Number.isFinite(ingestedMs)||ingestedMs-modMs>=MODIFIED_EARLIER_THRESHOLD_MS)){
      return modMs;
    }
  }

  return Number.isFinite(contentMs)?contentMs:(Number.isFinite(ingestedMs)?ingestedMs:undefined);
}

export function isHistoricalContentBackfill(input:ContentTimeFallbackInput,maxAgeMs:number):boolean {
  if(!Number.isFinite(maxAgeMs)||maxAgeMs<0)return false;
  const ingestedMs=input.ingestedAt?Date.parse(input.ingestedAt):NaN;
  if(!Number.isFinite(ingestedMs))return false;
  const contentMs=effectiveContentTimeMs(input);
  if(contentMs===undefined)return false;
  return ingestedMs-contentMs>maxAgeMs;
}
