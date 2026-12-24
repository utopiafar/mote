import {randomUUID} from 'node:crypto';
import {allocateSequence,type PgDatabase} from './pg-database.js';

export async function memoryEventWatermark(db:PgDatabase,sequence:'memory_lifecycle_events'|'memory_events'='memory_lifecycle_events'){
  return (await db.get<{n:number}>('SELECT value n FROM change_sequences WHERE name=$1',[sequence]))?.n??0;
}

async function append(db:PgDatabase,id:string,kind:'memory'|'conversation',now:string){
  await db.transaction(async tx=>{
    const seq=await allocateSequence(tx,'memory_lifecycle_events');
    await tx.run(`INSERT INTO memory_lifecycle_events(seq,id,memory_id,kind,json,created_at)
      VALUES($1,$2,$3,$4,'{}',$5)`,[seq,'mev:'+randomUUID().replaceAll('-',''),id,kind,now]);
  });
}
export async function recordMemoryLifecycleEvent(db:PgDatabase,memoryId:string,tier?:string|null,now=new Date().toISOString()){
  if(tier==='episode')await append(db,memoryId,'memory',now);
}
export function recordConversationLifecycleEvent(db:PgDatabase,conversationId:string,now=new Date().toISOString()){
  return append(db,conversationId,'conversation',now);
}
