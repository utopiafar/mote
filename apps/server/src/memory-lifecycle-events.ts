import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';

function hasItemArtifacts(db:DatabaseSync):boolean{
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_artifacts'").get());
}

/** Explicit application-layer replacement for `memory_event_insert` / `memory_event_update` triggers. */
export function recordMemoryLifecycleEvent(db:DatabaseSync,memoryId:string,tier?:string|null,now=new Date().toISOString()):void{
  if(tier!=='episode'||!hasItemArtifacts(db))return;
  db.prepare(
    "INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'memory_event','memory','','{}',1,?,?)",
  ).run(`mev:${randomUUID().replaceAll('-','')}`,memoryId,now,now);
}

/** Explicit application-layer replacement for `conversation_event_insert` / `conversation_event_update` triggers. */
export function recordConversationLifecycleEvent(db:DatabaseSync,conversationId:string,now=new Date().toISOString()):void{
  if(!hasItemArtifacts(db))return;
  db.prepare(
    "INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'memory_event','conversation','','{}',1,?,?)",
  ).run(`mev:${randomUUID().replaceAll('-','')}`,conversationId,now,now);
}
