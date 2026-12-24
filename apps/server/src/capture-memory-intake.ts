import type {CaptureInput} from '@mote/shared';
import {screenImageSource} from './image-inputs.js';
import type {MaterialMemoryWork} from './material-memory-work.js';
import {sha256,type EvidenceStore as Store} from './evidence-store.js';
import {bumpProjectionRevision} from './projection-revisions.js';
import {activityWindowCaptureSource,noteCaptureSource,uiPageCaptureSource} from './capture-memory-source.js';
import {captureMemoryFunnelInput,createCaptureMemoryFunnel,type CaptureMemoryFunnel} from './capture-memory-funnel.js';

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
export function installCaptureMemoryIntake(store:Store,work:MaterialMemoryWork,onOriginal?:(input:CaptureInput)=>unknown,funnel:CaptureMemoryFunnel=createCaptureMemoryFunnel()){
  const ensureSource=async(sourceId:string,input:CaptureInput)=>{
    const now=new Date().toISOString();
    const source={id:sourceId,name:input.deviceName||input.deviceId,kind:'custom',deviceId:input.deviceId,platform:input.platform,retention:'archive',enabled:true,createdAt:now,updatedAt:now};
    const result=await store.db.run(`INSERT INTO sources(id,kind,name,device_id,platform,config_json)
      VALUES($1,'custom',$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET
        kind=excluded.kind,name=excluded.name,device_id=excluded.device_id,platform=excluded.platform,
        config_json=excluded.config_json,updated_at=now()
      WHERE sources.config_json->>'id' IS NULL`,[sourceId,source.name,input.deviceId,input.platform,source]);
    // The enclosing intake already publishes the library revision once per commit.
    if(result.changes)await bumpProjectionRevision(store.db,'connections','ideas-base');
  };
  const receive=async(input:CaptureInput)=>{
    await onOriginal?.(input);
    if(!funnel.evaluate(captureMemoryFunnelInput(input)).admit)return;
    const directSourceId=(input.imageMime||(input.source==='screen'&&Boolean(input.ocrText.trim())))?screenImageSource(input.deviceId,sha256):
      input.source==='ui_page'&&input.metadata?.uiPage?.version===3?uiPageCaptureSource(input.deviceId):
      input.source==='note'&&!input.provenance?noteCaptureSource(input.deviceId):undefined;
    if(directSourceId){
      await ensureSource(directSourceId,input);
      await work.inputs.receive({sourceId:directSourceId,inputKey:input.id,captureId:input.id});
      return;
    }
    if(isActivityWindowEligible(input)){
      const windowSourceId=activityWindowCaptureSource(input.deviceId);
      await ensureSource(windowSourceId,input);
      await work.inputs.receive({sourceId:windowSourceId,inputKey:input.id,captureId:input.id});
    }
  };
  if(store.captureInputReceived)throw Error('Capture Memory intake is already installed');
  store.captureInputReceived=receive;
  return ()=>{if(store.captureInputReceived===receive)store.captureInputReceived=undefined;};
}
