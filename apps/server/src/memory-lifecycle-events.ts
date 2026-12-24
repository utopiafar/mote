import {randomUUID} from 'node:crypto';
import {allocateSequence,type PgDatabase} from './pg-database.js';

export async function memoryEventWatermark(db:PgDatabase,sequence:'memory_lifecycle_events'|'memory_events'='memory_lifecycle_events'){
  return (await db.get<{n:number}>('SELECT value n FROM change_sequences WHERE name=$1',[sequence]))?.n??0;
}

async function append(db:PgDatabase,ids:readonly string[],kind:'memory'|'conversation',now:string){
  await db.transaction(async tx=>{
    const seq=await allocateSequence(tx,'memory_lifecycle_events',ids.length);
    await tx.run(`INSERT INTO memory_lifecycle_events(seq,id,memory_id,kind,json,created_at)
      SELECT $1::bigint+n,event_id,entity,$4,'{}',$5 FROM unnest($2::text[],$3::text[]) WITH ORDINALITY row(event_id,entity,n)`,
      [seq-ids.length,ids.map(()=>'mev:'+randomUUID().replaceAll('-','')),ids,kind,now]);
  });
}
export async function recordMemoryLifecycleEvents(db:PgDatabase,ids:readonly string[],now=new Date().toISOString()){
  if(ids.length)await append(db,ids,'memory',now);
}
export async function recordMemoryLifecycleEvent(db:PgDatabase,memoryId:string,tier?:string|null,now=new Date().toISOString()){
  if(tier==='episode')await recordMemoryLifecycleEvents(db,[memoryId],now);
}
export function recordConversationLifecycleEvent(db:PgDatabase,conversationId:string,now=new Date().toISOString()){
  return append(db,[conversationId],'conversation',now);
}
