import type {PgExecutor} from '../../src/pg-database.js';

/** A generated completed file artifact with one readable chunk. */
export async function seedFileChunk(db:PgExecutor,itemId:string,artifact:string,chunk:string,text:string,kind:'text'|'transcript',at='2026-10-01T00:00:00Z'){
 const end=kind==='transcript'?1000:0;
 await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact',$3,'fixture',$4,true,$5,$6)", [artifact,itemId,kind,JSON.stringify({complete:true,coverage:'full'}),at,at]);
 await db.run('INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,metadata_json,created_at) VALUES($1,$2,0,0,$3,$4,$5,$6)', [chunk,itemId,end,text,JSON.stringify({artifact_id:artifact,metadata:{}}),at]);
}
