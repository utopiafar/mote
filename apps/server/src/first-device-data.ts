import {asyncSome} from './async-collections.js';
import {formatEvidenceRef,type CaptureRecord} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {FileStore} from './files.js';
import type {CaptureRead} from './evidence-read-ports.js';

const DEVICE_LIMIT=8,RECORD_LIMIT=4;
type Candidate={id:string;deviceId:string;deviceName:string;source:string;capturedAt:string;receivedAt:string};
/** A bounded, rebuildable owner view over existing ingress and original identities.
 * It does not attest checksum verification, model readiness or tutorial completion. */
export async function firstDeviceData(store:Store,files:FileStore,reader:Pick<CaptureRead,'evidence'|'archivedEvidence'|'imageReference'>){
 const devices=await store.db.all(`SELECT id,json FROM devices
  WHERE json->>'platform' IN ('android','macos')
  ORDER BY json->>'lastSeenAt' DESC,id DESC LIMIT $1`,[DEVICE_LIMIT+1]);
 let checkedRecords=0,received:Candidate|undefined,windowLimited=devices.length>DEVICE_LIMIT;
 const fileAvailable=async (id:string)=>{
  if(!(await reader.evidence([formatEvidenceRef('capture',id)])).length)return false;
  const version=await files.version(id);
  if(!version.object_hash)return false;
  const manifest=JSON.parse(version.manifest) as {sizeBytes:number};
  return (await store.assets.get(version.object_hash)).bytes===manifest.sizeBytes&&await store.assets.retained(version.object_hash);
 };
 const retained=async (record:CaptureRecord)=>{
  const file=await store.db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_version'",['fv:'+record.id]);
  if(file)return await fileAvailable(record.id);
  if(record.source==='screen'||record.blobHash){
   const image=await reader.imageReference(formatEvidenceRef('capture',record.id));
   return Boolean(image&&record.blobHash&&await store.assets.retained(record.blobHash));
  }
  const attachments=record.metadata?.attachments??[];
  if(await asyncSome(attachments,async id=>!await fileAvailable(id)))return false;
  return Boolean(record.ocrText.trim()||record.metadata?.noteOrigin?.text?.trim()||attachments.length);
 };
 for(const device of devices.slice(0,DEVICE_LIMIT)){
  // Exclude observations without originals before limiting the candidate page,
  // so frequent media or activity records cannot hide an older original.
  const rows=await store.db.all(`SELECT id,created_at AS received_at,platform,
   capture_source AS source,privacy_collection AS collection,
   payload_json->>'appId' app_id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND device_id=$1
   AND COALESCE(capture_source,'') NOT IN ('activity','media')
   AND COALESCE(privacy_collection,'')!='activity'
   ORDER BY occurred_at DESC,id DESC LIMIT $2`,[device.id,RECORD_LIMIT+1]);
  windowLimited ||= rows.length>RECORD_LIMIT;
  for(const row of rows.slice(0,RECORD_LIMIT)){
   checkedRecords++;
   if(!['android','macos'].includes(String(row.platform))||row.source==='activity'||row.collection==='activity'||row.app_id==='dev.mote.web.notes')continue;
   const record=(await reader.archivedEvidence([formatEvidenceRef('capture',String(row.id))]))[0];
   if(!record||record.deviceId!==device.id)continue;
   const candidate:Candidate={id:record.id,deviceId:record.deviceId,deviceName:record.deviceName,source:record.source,capturedAt:record.capturedAt,receivedAt:row.received_at instanceof Date?row.received_at.toISOString():String(row.received_at)};
   received??=candidate;
   try{if(await retained(record))return {state:'ready' as const,originalAvailable:true,candidate,checkedAt:new Date().toISOString(),checkedDevices:Math.min(devices.length,DEVICE_LIMIT),checkedRecords,windowLimited};}
   catch{/* Missing/invalid retained input is a limited state, never success. */}
  }
 }
 return {state:received?'received_unavailable' as const:devices.length?'unverified' as const:'waiting' as const,originalAvailable:false,...(received?{candidate:received}:{}),checkedAt:new Date().toISOString(),checkedDevices:Math.min(devices.length,DEVICE_LIMIT),checkedRecords,windowLimited};
}
