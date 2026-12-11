import {sha256} from './evidence-store.js';

export const ACTIVITY_WINDOW_MS=15*60*1000;
export const uiPageCaptureSource=(deviceId:string)=>'ui-page:'+sha256(JSON.stringify(deviceId));
export const noteCaptureSource=(deviceId:string)=>'authored:'+sha256(JSON.stringify(deviceId));
export const activityWindowCaptureSource=(deviceId:string)=>'activity-window:'+sha256(JSON.stringify(deviceId));

/** Deterministic session-window bucket for aggregating high-frequency observations. */
export function activityWindowBucket(isoTime:string,windowMs=ACTIVITY_WINDOW_MS):{startIso:string;endIso:string;key:string} {
  const parsed=Date.parse(isoTime);
  const ts=Number.isFinite(parsed)?parsed:0;
  const startMs=Math.floor(ts/windowMs)*windowMs;
  const startIso=new Date(startMs).toISOString();
  const endIso=new Date(startMs+windowMs).toISOString();
  return {startIso,endIso,key:`window:${startIso}`};
}

/** Source identity is a transport contract, never a content classifier. */
export function isCaptureMemorySource(sourceId:string,deviceId:unknown){
  if(typeof deviceId!=='string')return false;
  const hash=sha256(JSON.stringify(deviceId));
  return sourceId==='screen:'+hash||sourceId==='ui-page:'+hash||sourceId==='activity-window:'+hash;
}
