import type {EvidenceStore} from '../../src/evidence-store.js';

// Generated historical states that the public API cannot backdate.
export async function backdateDevice(store:EvidenceStore,id:string,lastSeenAt:string){
  await store.db.run("UPDATE devices SET json=jsonb_set(json,'{lastSeenAt}',to_jsonb($1::text)) WHERE id=$2",[lastSeenAt,id]);
}
export async function backdateOperation(store:EvidenceStore,id:string,times:{created:number;updated:number}){
  await store.db.run('UPDATE jobs SET created_at=$1,updated_at=$2 WHERE operation_id=$3',[times.created,times.updated,id]);
}
export async function selectMainConversation(store:EvidenceStore,id:string){
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('main-conversation-id',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[id]);
}
export async function originalCaptureRow(store:EvidenceStore,id:string){
  return JSON.stringify(await store.db.get('SELECT content_text,metadata_json,revision,updated_at FROM items WHERE id=$1',[id]));
}
export async function generatedArtifact(store:EvidenceStore,artifact:string,id:string,kind:string,value:object,when:string){
  await store.db.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES($1,$2,'file_artifact',$3,'generated-controlled-ASR',$4,true,$5,$5)`,[artifact,id,kind,value,when]);
}
export async function finishGeneratedFile(store:EvidenceStore,id:string){
  await store.db.run(`UPDATE pipeline_work_queue SET revision='succeeded',content_text='skipped',
    metadata_json=jsonb_set(metadata_json,'{error}','null') WHERE item_id=$1 AND kind='file_job'`,[id]);
}
