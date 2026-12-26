import type {EvidenceStore as Store} from '../evidence-store.js';
import type {ArchivedFileStore} from '../archived-files.js';
import type {RecordingMetadata} from './recordings.js';

import {writeChanges} from '../pg-evidence.js';
/** Durable recording receipts and explicit source/file read projections. Callers
 * retain the existing execution-grant transaction around publication methods. */
export function recordingState(store:Pick<Store,'db'|'isCurrentEvidence'>,archives:Pick<ArchivedFileStore,'attach'>){
 const {db}=store,isCurrentEvidence=store.isCurrentEvidence.bind(store);
 return {
  pipelineConfigured:async (sourceId:string)=>Boolean(await db.get("SELECT 1 FROM connector_sync_state WHERE id=$1 AND kind='source_pipeline_config'",[`sp_cfg:${sourceId}`])),
  memoryRecipeConfigured:async (sourceId:string)=>Boolean(await db.get("SELECT 1 FROM memory_control_state WHERE kind='memory_recipe_setting' AND item_id=$1",[sourceId])),
  forgotten:async (sourceId:string,id:string)=>Boolean(await db.get("SELECT 1 FROM connector_sync_state WHERE id=$1 AND kind='file_forgotten'",[`ffg:${sourceId}:${id}`])),
  cursor:async (sourceId:string,epoch:string)=>{
   const row=await db.get("SELECT content_text AS scanned_until,(metadata_json->>'full_at')::bigint AS full_at FROM connector_sync_state WHERE id=$1 AND kind='recording_cursor' AND revision=$2",[`rec_cur:${sourceId}`,epoch]) as {scanned_until:string;full_at:number}|undefined;
   return row;
  },
  advanceCursor:async (sourceId:string,epoch:string,scannedUntil:string,fullAt:number)=>{
   const now=new Date().toISOString();
   return await db.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
     VALUES($1,$2,'recording_cursor',$3,$4,jsonb_build_object('full_at',$5::bigint),true,$6,$6)
     ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,
       content_text=CASE WHEN connector_sync_state.revision=excluded.revision THEN greatest(connector_sync_state.content_text,excluded.content_text) ELSE excluded.content_text END,
       metadata_json=CASE WHEN connector_sync_state.revision=excluded.revision AND $5=0 THEN connector_sync_state.metadata_json ELSE excluded.metadata_json END,
       updated_at=excluded.updated_at`,[`rec_cur:${sourceId}`,sourceId,epoch,scannedUntil,fullAt,now]);
  },
  media:async (sourceId:string,id:string)=>{const row=await db.get("SELECT content_text AS file_id FROM connector_sync_state WHERE id=$1 AND kind='recording_media'",[`rec_med:${sourceId}:${id}`]);return row?String(row.file_id):undefined;},
  synced:async (sourceId:string,id:string,backupAudio:boolean)=>{
   const head=await db.get("SELECT item_id AS capture_id FROM file_control_state WHERE kind='file_head' AND revision=$1 AND content_text=$2",[sourceId,id]);
   if(!head||!await isCurrentEvidence(String(head.capture_id)))return false;
   if(backupAudio&&!await db.get("SELECT 1 FROM connector_sync_state WHERE id=$1 AND kind='recording_media'",[`rec_med:${sourceId}:${id}`]))return false;
   return true;
  },
  exportReceipt:async (sourceId:string,id:string,fileId:string,metadata:RecordingMetadata,observedAt:string,state:'empty'|'unsupported')=>{
   await db.run("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'recording_export',$3,$4,$5,true,$6,$7) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,created_at=excluded.created_at,updated_at=excluded.updated_at",[`rec_exp:${sourceId}:${id}`,sourceId,id,state,JSON.stringify({file_id:fileId,metadata:JSON.stringify(metadata)}),observedAt,observedAt]);
  },
  dropExport:async (sourceId:string,id:string)=>{await db.run("DELETE FROM connector_sync_state WHERE id=$1 AND kind='recording_export'",[`rec_exp:${sourceId}:${id}`]);},
  publishMedia:async (sourceId:string,id:string,fileId:string)=>await db.transaction(async tx=>{
   await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text)
     VALUES($1,$2,'recording_media',$3,$4)
     ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,updated_at=now()`,[`rec_med:${sourceId}:${id}`,sourceId,id,fileId]);
   const head=await tx.get<{item_id:string}>("SELECT item_id FROM file_control_state WHERE kind='file_head' AND revision=$1 AND content_text=$2 FOR UPDATE",[sourceId,id]);
   if(head&&await isCurrentEvidence(head.item_id)){
    await archives.attach(head.item_id,[fileId]);
    await writeChanges(tx,[head.item_id],'upsert');
   }
  }),
  counts:async (sourceId:string)=>({transcripts:Number((await db.get("SELECT count(*) n FROM file_control_state WHERE kind='file_head' AND revision=$1",[sourceId]))!.n),audio:Number((await db.get("SELECT count(*) n FROM connector_sync_state WHERE kind='recording_media' AND item_id=$1",[sourceId]))!.n),empty:Number((await db.get("SELECT count(*) n FROM connector_sync_state WHERE kind='recording_export' AND item_id=$1 AND content_text='empty'",[sourceId]))!.n)}),
  transcripts:async (sourceId:string)=>await db.all("SELECT h.content_text AS external_id,h.item_id AS capture_id,m.content_text AS file_id FROM file_control_state h LEFT JOIN connector_sync_state m ON m.id='rec_med:'||h.revision||':'||h.content_text AND m.kind='recording_media' JOIN items c ON c.id=h.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE h.kind='file_head' AND h.revision=$1 ORDER BY c.created_at DESC LIMIT 30",[sourceId]) as {external_id:string;capture_id:string;file_id:string|null}[],
  exports:async (sourceId:string)=>await db.all("SELECT e.item_id AS source_id,e.revision AS external_id,e.metadata_json->>'file_id' AS file_id,e.metadata_json->>'metadata' AS metadata,to_char(e.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS observed_at,e.content_text AS state,m.content_text AS audio_id FROM connector_sync_state e LEFT JOIN connector_sync_state m ON m.id='rec_med:'||e.item_id||':'||e.revision AND m.kind='recording_media' WHERE e.kind='recording_export' AND e.item_id=$1 ORDER BY e.updated_at DESC LIMIT 30",[sourceId]) as {external_id:string;file_id:string;metadata:string;observed_at:string;state:'empty'|'unsupported';audio_id:string|null}[],
 };
}
export type RecordingState=ReturnType<typeof recordingState>;

/** Recording-specific projections of execution receipts. This adapter never
 * changes leases, attempts or retry state; ExecutionEngine remains the writer. */
export function recordingWorkReadModel(store:Pick<Store,'db'>){
 const {db}=store;
 return {
  mediaAttempt:async (kind:string,epoch:string,account:string,version:string,id:string)=>{const row=await db.get("SELECT id FROM jobs WHERE kind=$1 AND input->>'epoch'=$2 AND input->>'account'=$3 AND input->>'providerVersion'=$4 AND input->>'id'=$5 LIMIT 1",[kind,epoch,account,version,id]);return row?String(row.id):undefined;},
  transcriptAttempt:async (kind:string,epoch:string,id:string)=>{const row=await db.get("SELECT id FROM jobs WHERE kind=$1 AND state IN ('waiting','running','failed','blocked') AND input->>'epoch'=$2 AND input->>'id'=$3 LIMIT 1",[kind,epoch,id]);return row?String(row.id):undefined;},
  activeDiscovery:async (kind:string,epoch:string)=>Number((await db.get("SELECT count(*) n FROM jobs WHERE kind=$1 AND state IN ('waiting','running','blocked') AND input->>'epoch'=$2",[kind,epoch]))!.n),
  failedDiscoveries:async (kind:string,epoch:string)=>(await db.all("SELECT id FROM jobs WHERE kind=$1 AND state='failed' AND input->>'epoch'=$2",[kind,epoch]) as {id:string}[]).map(row=>row.id),
  dueSteps:async (kinds:string[],now:number)=>(await db.all("SELECT id FROM jobs WHERE kind=ANY($1) AND state IN ('waiting','running') AND available_at<=$2 LIMIT 100",[kinds,now]) as {id:string}[]).map(row=>row.id),
  hasPage:async (operationId:string,kind:string,start:string,cursor:string)=>Boolean(await db.get("SELECT 1 FROM jobs WHERE operation_id=$1 AND kind=$2 AND input->>'start'=$3 AND input->>'cursor'=$4",[operationId,kind,start,cursor])),
  remainingDiscovery:async (operationId:string,kind:string,id:string)=>Number((await db.get("SELECT count(*) n FROM jobs WHERE operation_id=$1 AND kind=$2 AND id!=$3 AND state!='succeeded'",[operationId,kind,id]))!.n),
  steps:async (kinds:string[],epoch:string,args:{cursor?:number;limit:number;problemsFirst?:boolean})=>{
   return await db.all<{rowid:number;id:string}>(`SELECT queue_seq AS rowid,id FROM jobs
    WHERE kind=ANY($1) AND input->>'epoch'=$2 AND ($3::bigint IS NULL OR queue_seq<$3)
    ORDER BY ${args.problemsFirst?"state IN ('failed','blocked') DESC,":''}queue_seq DESC LIMIT $4`,
    [kinds,epoch,args.cursor??null,args.limit+1]);
  },
  count:async (kinds:string[],states:string[],epoch:string)=>Number((await db.get("SELECT count(*) n FROM jobs WHERE kind=ANY($1) AND state=ANY($2) AND input->>'epoch'=$3",[kinds,states,epoch]))!.n),
  retryableSteps:async (kinds:string[],epoch:string)=>(await db.all("SELECT id FROM jobs WHERE kind=ANY($1) AND state IN ('failed','blocked') AND input->>'epoch'=$2",[kinds,epoch]) as {id:string}[]).map(row=>row.id),
 };
}
export type RecordingWorkReadModel=ReturnType<typeof recordingWorkReadModel>;
