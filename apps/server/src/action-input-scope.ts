import type {ActionGrant,CaptureRecord} from '@mote/shared';
import {sha256,type EvidenceStore as Store} from './evidence-store.js';
import type {SourceStore} from './sources.js';

type Identity=ActionGrant['inputs']['sources'][number];
/** Structural transport identity, never intent classification or fuzzy source matching. */
export class ActionInputScope {
 constructor(private store:Store,private sources:SourceStore){}
 private capture(source:string,deviceId:string,platform:Identity['platform']):Identity{return {sourceId:'capture:'+sha256(JSON.stringify([deviceId,platform,source])),kind:'capture:'+source,deviceId,platform};}
 async identity(record:CaptureRecord):Promise<Identity>{
  if(record.provenance?.sourceId){const source=await this.sources.getSource(record.provenance.sourceId);return {sourceId:source.id,kind:source.kind,deviceId:source.deviceId,platform:source.platform};}
  return this.capture(record.source,record.deviceId,record.platform);
 }
 async valid(identity:Identity){
  if(identity.kind.startsWith('capture:'))return identity.sourceId===this.capture(identity.kind.slice(8),identity.deviceId,identity.platform).sourceId;
  try{const source=await this.sources.getSource(identity.sourceId);return source.enabled&&source.kind===identity.kind&&source.deviceId===identity.deviceId&&source.platform===identity.platform;}catch{return false;}
 }
 async catalog(){
  const sources=(await this.sources.listSources()).map(source=>({sourceId:source.id,kind:source.kind,deviceId:source.deviceId,platform:source.platform,name:source.name}));
  const raw=await this.store.db.all("SELECT DISTINCT device_id,platform,capture_source AS source FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND source_id IS NULL LIMIT 500");
  return [...sources,...raw.map(row=>({...this.capture(String(row.source),String(row.device_id),String(row.platform) as Identity['platform']),name:String(row.source)+' · '+String(row.device_id)}))];
 }
 async allows(grant:ActionGrant,record:CaptureRecord){
  if(record.privacy.excluded||record.provenance?.layer==='reference')return false;
  let identity:Identity;try{identity=await this.identity(record);}catch{return false;}
  if(!grant.inputs.sources.some(source=>source.sourceId===identity.sourceId&&source.kind===identity.kind&&source.deviceId===identity.deviceId&&source.platform===identity.platform))return false;
  const captureId=(record as CaptureRecord&{fileEvidence?:{captureId:string}}).fileEvidence?.captureId??record.id;
  // The first durable Central intake, including imports, determines the range.
  // OCR/transcript updates cannot turn an old original into a future input.
  const first=(await this.store.db.get("SELECT MIN(seq) seq FROM changes WHERE id=$1 AND operation='upsert'",[captureId]))?.seq;
  if(first===null||first===undefined)return false;
  return Number(first)<=grant.inputCursor?grant.inputs.existingArchived:grant.inputs.futureInputs;
 }
}
