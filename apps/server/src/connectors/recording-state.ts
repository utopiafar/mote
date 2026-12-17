import type {EvidenceStore as Store} from '../evidence-store.js';
import type {ArchivedFileStore} from '../archived-files.js';
import type {RecordingMetadata} from './recordings.js';

import {installSchemaPlan,type SchemaInstallation} from '../schema-installation.js';
import {installUnifiedStorageSchema} from '../unified-storage.js';

// The manifest's early media-only activation may precede ArchivedFileStore.
// Its original forward foreign key is retained; the full state is activated later.
export const recordingMediaSchemaInstallation={owner:'recording-media',requires:[],install:db=>{installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS recording_media;');}} as const satisfies SchemaInstallation;
export const recordingSyncSchemaInstallation={owner:'recording-sync',requires:['recording-media'],install:db=>{installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS recording_exports; DROP TABLE IF EXISTS recording_cursors;');}} as const satisfies SchemaInstallation;
export const recordingSchemaInstallations=[recordingMediaSchemaInstallation,recordingSyncSchemaInstallation] as const;


export function initializeRecordingMedia(store:Pick<Store,'db'>){
 installSchemaPlan(store.db,[recordingMediaSchemaInstallation]);
}
/** Durable recording receipts and explicit source/file read projections. Callers
 * retain the existing execution-grant transaction around publication methods. */
export function recordingState(store:Pick<Store,'db'|'isCurrentEvidence'>,archives:Pick<ArchivedFileStore,'attach'>){
 const {db}=store,isCurrentEvidence=store.isCurrentEvidence.bind(store);
 installSchemaPlan(db,recordingSchemaInstallations);
 return {
  pipelineConfigured:(sourceId:string)=>Boolean(db.prepare("SELECT 1 FROM connector_sync_state WHERE id=? AND kind='source_pipeline_config'").get(`sp_cfg:${sourceId}`)),
  memoryRecipeConfigured:(sourceId:string)=>Boolean(db.prepare("SELECT 1 FROM memory_control_state WHERE kind='memory_recipe_setting' AND item_id=?").get(sourceId)),
  forgotten:(sourceId:string,id:string)=>Boolean(db.prepare("SELECT 1 FROM connector_sync_state WHERE id=? AND kind='file_forgotten'").get(`ffg:${sourceId}:${id}`)),
  cursor:(sourceId:string,epoch:string)=>{
   const row=db.prepare("SELECT content_text AS scanned_until,CAST(json_extract(metadata_json,'$.full_at') AS INTEGER) AS full_at FROM connector_sync_state WHERE id=? AND kind='recording_cursor' AND revision=?").get(`rec_cur:${sourceId}`,epoch) as {scanned_until:string;full_at:number}|undefined;
   return row;
  },
  advanceCursor:(sourceId:string,epoch:string,scannedUntil:string,fullAt:number)=>{
   const now=new Date().toISOString();
   const prior=db.prepare("SELECT CAST(json_extract(metadata_json,'$.full_at') AS INTEGER) AS full_at FROM connector_sync_state WHERE id=? AND kind='recording_cursor'").get(`rec_cur:${sourceId}`) as {full_at:number}|undefined;
   const nextFullAt=fullAt>0?fullAt:(prior?.full_at??0);
   db.prepare("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'recording_cursor',?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at").run(`rec_cur:${sourceId}`,sourceId,epoch,scannedUntil,JSON.stringify({full_at:nextFullAt}),now,now);
  },
  media:(sourceId:string,id:string)=>{const row=db.prepare("SELECT content_text AS file_id FROM connector_sync_state WHERE id=? AND kind='recording_media'").get(`rec_med:${sourceId}:${id}`);return row?String(row.file_id):undefined;},
  synced:(sourceId:string,id:string,backupAudio:boolean)=>{
   const head=db.prepare("SELECT item_id AS capture_id FROM file_control_state WHERE kind='file_head' AND revision=? AND content_text=?").get(sourceId,id);
   if(!head||!isCurrentEvidence(String(head.capture_id)))return false;
   if(backupAudio&&!db.prepare("SELECT 1 FROM connector_sync_state WHERE id=? AND kind='recording_media'").get(`rec_med:${sourceId}:${id}`))return false;
   return true;
  },
  exportReceipt:(sourceId:string,id:string,fileId:string,metadata:RecordingMetadata,observedAt:string,state:'empty'|'unsupported')=>{
   db.prepare("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'recording_export',?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,created_at=excluded.created_at,updated_at=excluded.updated_at")
    .run(`rec_exp:${sourceId}:${id}`,sourceId,id,state,JSON.stringify({file_id:fileId,metadata:JSON.stringify(metadata)}),observedAt,observedAt);
  },
  dropExport:(sourceId:string,id:string)=>{db.prepare("DELETE FROM connector_sync_state WHERE id=? AND kind='recording_export'").run(`rec_exp:${sourceId}:${id}`);},
  publishMedia:(sourceId:string,id:string,fileId:string)=>{
   const now=new Date().toISOString();
   db.prepare("INSERT OR REPLACE INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'recording_media',?,?,'{}',1,?,?)").run(`rec_med:${sourceId}:${id}`,sourceId,id,fileId,now,now);
   const head=db.prepare("SELECT item_id AS capture_id FROM file_control_state WHERE kind='file_head' AND revision=? AND content_text=?").get(sourceId,id);
   if(head&&isCurrentEvidence(String(head.capture_id))){archives.attach(String(head.capture_id),[fileId]);db.prepare("INSERT INTO changes(id,operation,changed_at) VALUES(?,'upsert',?)").run(String(head.capture_id),now);}
  },
  counts:(sourceId:string)=>({transcripts:Number(db.prepare("SELECT count(*) n FROM file_control_state WHERE kind='file_head' AND revision=?").get(sourceId)!.n),audio:Number(db.prepare("SELECT count(*) n FROM connector_sync_state WHERE kind='recording_media' AND item_id=?").get(sourceId)!.n),empty:Number(db.prepare("SELECT count(*) n FROM connector_sync_state WHERE kind='recording_export' AND item_id=? AND content_text='empty'").get(sourceId)!.n)}),
  transcripts:(sourceId:string)=>db.prepare("SELECT h.content_text AS external_id,h.item_id AS capture_id,m.content_text AS file_id FROM file_control_state h LEFT JOIN connector_sync_state m ON m.id='rec_med:'||h.revision||':'||h.content_text AND m.kind='recording_media' JOIN items c ON c.id=h.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE h.kind='file_head' AND h.revision=? ORDER BY c.created_at DESC LIMIT 30").all(sourceId) as {external_id:string;capture_id:string;file_id:string|null}[],
  exports:(sourceId:string)=>db.prepare("SELECT e.item_id AS source_id,e.revision AS external_id,json_extract(e.metadata_json,'$.file_id') AS file_id,json_extract(e.metadata_json,'$.metadata') AS metadata,e.updated_at AS observed_at,e.content_text AS state,m.content_text AS audio_id FROM connector_sync_state e LEFT JOIN connector_sync_state m ON m.id='rec_med:'||e.item_id||':'||e.revision AND m.kind='recording_media' WHERE e.kind='recording_export' AND e.item_id=? ORDER BY e.updated_at DESC LIMIT 30").all(sourceId) as {external_id:string;file_id:string;metadata:string;observed_at:string;state:'empty'|'unsupported';audio_id:string|null}[],
 };
}
export type RecordingState=ReturnType<typeof recordingState>;

/** Recording-specific projections of execution receipts. This adapter never
 * changes leases, attempts or retry state; ExecutionEngine remains the writer. */
export function recordingWorkReadModel(store:Pick<Store,'db'>){
 const {db}=store;
 return {
  mediaAttempt:(kind:string,epoch:string,account:string,version:string,id:string)=>{const row=db.prepare("SELECT id FROM jobs WHERE kind=? AND json_extract(input,'$.epoch')=? AND json_extract(input,'$.account')=? AND json_extract(input,'$.providerVersion')=? AND json_extract(input,'$.id')=? LIMIT 1").get(kind,epoch,account,version,id);return row?String(row.id):undefined;},
  transcriptAttempt:(kind:string,epoch:string,id:string)=>{const row=db.prepare("SELECT id FROM jobs WHERE kind=? AND state IN ('waiting','running','failed','blocked') AND json_extract(input,'$.epoch')=? AND json_extract(input,'$.id')=? LIMIT 1").get(kind,epoch,id);return row?String(row.id):undefined;},
  activeDiscovery:(kind:string,epoch:string)=>Number(db.prepare("SELECT count(*) n FROM jobs WHERE kind=? AND state IN ('waiting','running','blocked') AND json_extract(input,'$.epoch')=?").get(kind,epoch)!.n),
  failedDiscoveries:(kind:string,epoch:string)=>(db.prepare("SELECT id FROM jobs WHERE kind=? AND state='failed' AND json_extract(input,'$.epoch')=?").all(kind,epoch) as {id:string}[]).map(row=>row.id),
  dueSteps:(kinds:string[],now:number)=>(db.prepare("SELECT id FROM jobs WHERE kind IN (SELECT value FROM json_each(?)) AND state IN ('waiting','running') AND available_at<=? LIMIT 100").all(JSON.stringify(kinds),now) as {id:string}[]).map(row=>row.id),
  hasPage:(operationId:string,kind:string,start:string,cursor:string)=>Boolean(db.prepare("SELECT 1 FROM jobs WHERE operation_id=? AND kind=? AND json_extract(input,'$.start')=? AND json_extract(input,'$.cursor')=?").get(operationId,kind,start,cursor)),
  remainingDiscovery:(operationId:string,kind:string,id:string)=>Number(db.prepare("SELECT count(*) n FROM jobs WHERE operation_id=? AND kind=? AND id!=? AND state!='succeeded'").get(operationId,kind,id)!.n),
  steps:(kinds:string[],epoch:string,args:{cursor?:number;limit:number;problemsFirst?:boolean})=>{
   const clauses=["kind IN (SELECT value FROM json_each(?))","json_extract(input,'$.epoch')=?"],values:(string|number)[]=[JSON.stringify(kinds),epoch];
   if(args.cursor!==undefined){clauses.push('rowid<?');values.push(args.cursor);}
   return db.prepare(`SELECT rowid,id FROM jobs WHERE ${clauses.join(' AND ')} ORDER BY ${args.problemsFirst?"state IN ('failed','blocked') DESC,":''}rowid DESC LIMIT ?`).all(...values,args.limit+1) as {rowid:number;id:string}[];
  },
  count:(kinds:string[],states:string[],epoch:string)=>Number(db.prepare("SELECT count(*) n FROM jobs WHERE kind IN (SELECT value FROM json_each(?)) AND state IN (SELECT value FROM json_each(?)) AND json_extract(input,'$.epoch')=?").get(JSON.stringify(kinds),JSON.stringify(states),epoch)!.n),
  retryableSteps:(kinds:string[],epoch:string)=>(db.prepare("SELECT id FROM jobs WHERE kind IN (SELECT value FROM json_each(?)) AND state IN ('failed','blocked') AND json_extract(input,'$.epoch')=?").all(JSON.stringify(kinds),epoch) as {id:string}[]).map(row=>row.id),
 };
}
export type RecordingWorkReadModel=ReturnType<typeof recordingWorkReadModel>;
