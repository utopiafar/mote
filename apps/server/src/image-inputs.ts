import {fileAttachmentAvailable,fileProcessingObjectHash,FileAttachments} from './file-attachments.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {FileStore} from './files.js';

export type ImageInputRow={capture_id:string;adapter:string;source_id:string;hash:string|null;mime:string;revision:string;override_id:string|null;app_id:string;platform:string;screen_mode:string|null;auto_eligible:number;generation:number;policy_json:string|null;created_at:number;understanding_enabled:number;reuse_allowed:number;semantic_withdrawn:number};
export type ImageOriginal={hash:string;mimeType:string;sizeBytes:number;read():AsyncIterable<Buffer>};
export type ImageInputAdapter={id:string;version:string;resolve(row:ImageInputRow):ImageOriginal|undefined};
/** Trusted adapters read accepted originals. Thumbnail/region outputs never enter
 * this registry. The durable host row is the scheduling authority. */
export class ImageInputRegistry {
 private adapters=new Map<string,ImageInputAdapter>();
 register(adapter:ImageInputAdapter){if(!/^[a-z][a-z0-9.-]{2,127}$/.test(adapter.id)||!adapter.version||this.adapters.has(adapter.id))throw Error('Invalid image input adapter');this.adapters.set(adapter.id,adapter);return ()=>{if(this.adapters.get(adapter.id)===adapter)this.adapters.delete(adapter.id);};}
 get(id:string){return this.adapters.get(id);}
 list(){return [...this.adapters.values()].map(({resolve,...metadata})=>metadata);}
}
export function screenImageSource(deviceId:string,hash:(text:string)=>string){return 'screen:'+hash(JSON.stringify(deviceId));}
export function installImageInputs(store:Store,files:FileStore,registry:ImageInputRegistry){
 const disposers=[registry.register({id:'mote.capture-image',version:'1',resolve:row=>{
  const image=store.db.prepare('SELECT blob_hash,mime FROM captures WHERE id=?').get(row.capture_id);
  if(image?.blob_hash!==row.hash||!store.isCurrentEvidence(row.capture_id))return;
  const bytes=store.assets.get(row.hash!).bytes;return {hash:row.hash!,mimeType:String(image.mime),sizeBytes:bytes,read:async function*(){yield store.image(row.capture_id).bytes;}};
 }}),registry.register({id:'mote.file-image',version:'1',resolve:row=>{
  if(!store.isCurrentEvidence(row.capture_id)||!fileAttachmentAvailable(store,row.capture_id))return;
  const version=files.version(row.capture_id),manifest=JSON.parse(version.manifest);
  const hash=fileProcessingObjectHash(store,row.capture_id);
  if(!hash||hash!==row.hash)return;
  return {hash,mimeType:manifest.item.mimeType,sizeBytes:manifest.sizeBytes,read:async function*(){yield* files.processingBytes(row.capture_id);}};
 }})];
 return ()=>disposers.reverse().forEach(dispose=>dispose());
}
export function installImageSchema(store:Store){
 const db=store.db;
 db.exec(`
  DROP TRIGGER IF EXISTS image_policy_intake;
  DROP TRIGGER IF EXISTS image_capture_intake;
  DROP TRIGGER IF EXISTS image_file_intake;
  DROP TRIGGER IF EXISTS image_attachment_intake;
  DROP TRIGGER IF EXISTS image_attachment_revoke;
  DROP TRIGGER IF EXISTS image_product_publish;
  DROP TRIGGER IF EXISTS image_product_retire;
  DROP TABLE IF EXISTS image_exclusions;
  DROP TABLE IF EXISTS image_backfill_items;
  DROP TABLE IF EXISTS image_backfills;
  DROP TABLE IF EXISTS image_attachment_intents;
  DROP TABLE IF EXISTS image_intake_overrides;
  DROP TABLE IF EXISTS image_products;
  DROP TABLE IF EXISTS image_inputs;

  CREATE TRIGGER image_capture_intake AFTER INSERT ON captures WHEN new.blob_hash IS NOT NULL BEGIN
   INSERT OR IGNORE INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES('img_in:'||new.id,new.id,'image_input','screen:'||mote_image_device_hash(new.device_id),new.blob_hash,
     json_object(
      'capture_id',new.id,'adapter','mote.capture-image','source_id','screen:'||mote_image_device_hash(new.device_id),
      'hash',new.blob_hash,'mime',new.mime,'revision',new.fingerprint,'override_id',NULL,
      'app_id',coalesce(json_extract(new.json,'$.appId'),''),
      'platform',coalesce(json_extract(new.json,'$.platform'),''),
      'screen_mode',mote_screen_image_mode((SELECT value FROM settings WHERE key='capture-policy-effective'),coalesce(json_extract(new.json,'$.platform'),''),coalesce(json_extract(new.json,'$.appId'),'')),
      'auto_eligible',1,
      'generation',0,'reuse_allowed',1,
      'understanding_enabled',CASE
       WHEN mote_screen_image_mode((SELECT value FROM settings WHERE key='capture-policy-effective'),coalesce(json_extract(new.json,'$.platform'),''),coalesce(json_extract(new.json,'$.appId'),''))='ocr_and_vlm'
       THEN coalesce((SELECT json_extract(value,'$.understandingEnabled') FROM settings WHERE key='perception-effective'),1)
       ELSE 0
      END,
      'semantic_withdrawn',0,
      'policy_json',mote_image_policy((SELECT value FROM settings WHERE key='image-file-policy-effective'),'screen:'||mote_image_device_hash(new.device_id),new.mime,NULL),
      'created_at',CAST(strftime('%s','now') AS INTEGER)*1000
     ),1,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  END;
  CREATE TRIGGER image_file_intake AFTER INSERT ON file_versions
   WHEN json_extract(new.manifest,'$.item.mimeType') LIKE 'image/%' AND coalesce(json_extract(new.manifest,'$.item.deleted'),0)=0 BEGIN
   INSERT OR IGNORE INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES('img_in:'||new.capture_id,new.capture_id,'image_input',new.source_id,coalesce(new.object_hash,json_extract(new.manifest,'$.sha256'),''),
     json_object(
      'capture_id',new.capture_id,'adapter','mote.file-image','source_id',new.source_id,
      'hash',coalesce(new.object_hash,json_extract(new.manifest,'$.sha256')),
      'mime',json_extract(new.manifest,'$.item.mimeType'),'revision',new.revision,
      'override_id',json_extract(new.manifest,'$.processingProfileId'),
      'app_id','','platform','','screen_mode',NULL,'auto_eligible',1,
      'generation',0,'reuse_allowed',1,
      'understanding_enabled',coalesce((SELECT json_extract(value,'$.understandingEnabled') FROM settings WHERE key='perception-effective'),1),
      'semantic_withdrawn',0,
      'policy_json',mote_image_policy((SELECT value FROM settings WHERE key='image-file-policy-effective'),new.source_id,json_extract(new.manifest,'$.item.mimeType'),json_extract(new.manifest,'$.processingProfileId')),
      'created_at',CAST(strftime('%s','now') AS INTEGER)*1000
     ),1,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  END;
  CREATE TRIGGER image_product_publish AFTER INSERT ON item_artifacts WHEN new.kind='image_product' BEGIN
   INSERT INTO changes(id,operation,changed_at) VALUES(new.item_id,'upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  END;
  CREATE TRIGGER image_product_retire AFTER UPDATE OF current ON item_artifacts WHEN new.kind='image_product' AND new.current!=old.current BEGIN
   INSERT INTO changes(id,operation,changed_at) VALUES(new.item_id,'supersede',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  END;
 `);
}
/** Persisted attachment intents are replayable; a stopped/missing OCR plugin has
 * no effect on attachment admission or the parent retention policy. */
export class ImageAttachmentIntake {
 private active?:Promise<void>;private closed=false;private attachments:FileAttachments;
 constructor(private store:Store,files:FileStore){this.attachments=new FileAttachments(files);}
 prepare(){if(!this.active&&!this.closed)this.active=this.drain().finally(()=>{this.active=undefined;});return this.active??Promise.resolve();}
 private async drain(){
  for(const row of this.store.db.prepare("SELECT id,item_id AS parent_id,revision AS file_id FROM item_artifacts WHERE kind='image_attachment_intent' AND content_text='waiting' AND coalesce(CAST(json_extract(metadata_json,'$.available_at') AS INTEGER),0)<=? LIMIT 100").all(Date.now())){
   if(this.closed)return;
   const parent=String(row.parent_id),file=String(row.file_id),intentId=String(row.id);
   try{const override=this.store.db.prepare("SELECT content_text AS profile_id FROM item_artifacts WHERE id=? AND kind='image_intake_override'").get(`img_ovr:${parent}`),declared=this.store.evidence([parent])[0]?.provenance?.document?.attachments?.find(a=>a.id===file)?.mimeType;await this.attachments.prepare(parent,file,{...(override?{processingProfileId:String(override.profile_id)}:{}),...(declared?.startsWith('image/')?{mimeType:declared}:{})},()=>{});if(this.closed)return;this.store.db.prepare("UPDATE item_artifacts SET content_text='succeeded',metadata_json='{\"error\":null,\"available_at\":0}',updated_at=? WHERE id=?").run(new Date().toISOString(),intentId);}
   catch{if(this.closed)return;this.store.db.prepare("UPDATE item_artifacts SET metadata_json=?,updated_at=? WHERE id=?").run(JSON.stringify({error:'attachment_unavailable',available_at:Date.now()+60000}),new Date().toISOString(),intentId);}
  }
 }
 async close(){this.closed=true;await this.active;}
}
declare module '@deepseek-ai/cordis' {interface Context {moteImageInputs:ImageInputRegistry;}}
