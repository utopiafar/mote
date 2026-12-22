import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';

function hasMemoryEvents(db:DatabaseSync):boolean{
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_events'").get());
}

/** All streams share one append-only rowid sequence. An empty journal has
 * watermark zero, while an uninstalled journal cannot establish a reset. */
export function memoryEventWatermark(db:DatabaseSync):number|undefined {
  if(!hasMemoryEvents(db))return;
  return Number(db.prepare('SELECT coalesce(max(rowid),0) AS n FROM memory_events').get()!.n);
}

/** Explicit application-layer replacement for `memory_event_insert` / `memory_event_update` triggers. */
export function recordMemoryLifecycleEvent(db:DatabaseSync,memoryId:string,tier?:string|null,now=new Date().toISOString()):void{
  if(tier!=='episode'||!hasMemoryEvents(db))return;
  db.prepare(
    "INSERT INTO memory_events(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'memory_event','memory','','{}',1,?,?)",
  ).run(`mev:${randomUUID().replaceAll('-','')}`,memoryId,now,now);
}

/** Explicit application-layer replacement for `conversation_event_insert` / `conversation_event_update` triggers. */
export function recordConversationLifecycleEvent(db:DatabaseSync,conversationId:string,now=new Date().toISOString()):void{
  if(!hasMemoryEvents(db))return;
  db.prepare(
    "INSERT INTO memory_events(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'memory_event','conversation','','{}',1,?,?)",
  ).run(`mev:${randomUUID().replaceAll('-','')}`,conversationId,now,now);
}
