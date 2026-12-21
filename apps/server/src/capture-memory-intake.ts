import type {CaptureInput} from '@mote/shared';
import {screenImageSource} from './image-inputs.js';
import type {MaterialMemoryWork} from './material-memory-work.js';
import {sha256,type EvidenceStore as Store} from './evidence-store.js';
import {SOURCE_REGISTERED_SQL,upsertRegisteredSource} from './unified-storage.js';
import {activityWindowCaptureSource,noteCaptureSource,uiPageCaptureSource} from './capture-memory-source.js';
import {createCaptureMemoryFunnel,type CaptureMemoryFunnel,type CaptureMemoryFunnelInput} from './capture-memory-funnel.js';

export {ACTIVITY_WINDOW_MS,activityWindowBucket,activityWindowCaptureSource,noteCaptureSource,uiPageCaptureSource} from './capture-memory-source.js';

export function isActivityWindowEligible(input:Pick<CaptureInput,'source'|'durationMs'|'privacy'|'stateSeries'|'metadata'>):boolean {
  if(input.source==='notification'){
    const n=input.metadata?.notification;
    if(!n||n.action==='removed'||input.privacy?.collection==='activity')return false;
    return Boolean([n.title,n.text,n.bigText,n.subText,...(n.textLines??[])].some(v=>typeof v==='string'&&v.trim().length>0));
  }
  if(input.source==='media'){
    return Boolean(input.metadata?.media?.sessions?.length);
  }
  if(input.source==='activity'){
    return input.durationMs>0||Boolean(input.stateSeries?.samples?.length);
  }
  if(input.source==='device_event'){
    return Boolean(input.metadata?.deviceEvent);
  }
  return false;
}

/** Capture receipts share the source Memory queue. Only fresh durable intake
 * grants work; retries, portable restore and organizer rebuilds never do. */
function funnelInput(input:CaptureInput):CaptureMemoryFunnelInput {
  const notification=input.metadata?.notification;
  const media=input.metadata?.media?.sessions;
  const page=input.metadata?.uiPage;
  const observedDuration=page ? Math.max(0,Date.parse(page.observations.lastAt)-Date.parse(page.observations.firstAt)) : input.durationMs;
  const text=input.ocrText||[
    notification?.title,notification?.text,notification?.bigText,notification?.subText,...(notification?.textLines??[]),
    ...(media??[]).flatMap(session=>[session.title,session.artist,session.album]),
  ].filter(Boolean).join('\n');
  return {
    source:input.source,deviceId:input.deviceId,appId:input.appId,observedAt:input.capturedAt,
    durationMs:observedDuration,text,title:input.windowTitle,ocrText:input.ocrText,imageBase64:input.imageBase64,
    stateSeries:input.stateSeries?.samples,objectType:page?.objects[0]?.kind,
  };
}

export function installCaptureMemoryIntake(store:Store,work:MaterialMemoryWork,onOriginal?:(input:CaptureInput)=>void,funnel:CaptureMemoryFunnel=createCaptureMemoryFunnel()){
  const ensureSource=(sourceId:string,input:CaptureInput)=>{
    const db=store.db,now=new Date().toISOString();
    if(!db.prepare(`SELECT 1 FROM sources WHERE id=? AND ${SOURCE_REGISTERED_SQL}`).get(sourceId)){
      const source={id:sourceId,name:input.deviceName||input.deviceId,kind:'custom',deviceId:input.deviceId,platform:input.platform,retention:'archive',enabled:true,createdAt:now,updatedAt:now};
      upsertRegisteredSource(db,source);
    }
  };
  const receive=(input:CaptureInput)=>{
    onOriginal?.(input);
    if(!funnel.evaluate(funnelInput(input)).admit)return;
    const directSourceId=(input.imageBase64||(input.source==='screen'&&Boolean(input.ocrText.trim())))?screenImageSource(input.deviceId,sha256):
      input.source==='ui_page'&&input.metadata?.uiPage?.version===3?uiPageCaptureSource(input.deviceId):
      input.source==='note'&&!input.provenance?noteCaptureSource(input.deviceId):undefined;
    if(directSourceId){
      ensureSource(directSourceId,input);
      work.inputs.receive({sourceId:directSourceId,inputKey:input.id,captureId:input.id});
      return;
    }
    if(isActivityWindowEligible(input)){
      const windowSourceId=activityWindowCaptureSource(input.deviceId);
      ensureSource(windowSourceId,input);
      work.inputs.receive({sourceId:windowSourceId,inputKey:input.id,captureId:input.id});
    }
  };
  if(store.captureInputReceived)throw Error('Capture Memory intake is already installed');
  store.captureInputReceived=receive;
  return ()=>{if(store.captureInputReceived===receive)store.captureInputReceived=undefined;};
}
