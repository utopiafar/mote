import type {DatabaseSync} from 'node:sqlite';

/** A generated completed file artifact with one readable chunk. */
export function seedFileChunk(db:DatabaseSync,itemId:string,artifact:string,chunk:string,text:string,kind:'text'|'transcript',at='2026-10-01T00:00:00Z'){
 const end=kind==='transcript'?1000:0;
 db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_artifact',?,'fixture',?,1,?,?)")
  .run(artifact,itemId,kind,JSON.stringify({complete:true,coverage:'full'}),at,at);
 db.prepare('INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,text,metadata_json,created_at) VALUES(?,?,0,0,?,?,?,?)')
  .run(chunk,itemId,end,text,JSON.stringify({artifact_id:artifact,metadata:{}}),at);
}
