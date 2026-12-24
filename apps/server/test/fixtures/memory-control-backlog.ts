import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {EvidenceStore as Store} from '../../src/evidence-store.js';
import type {SourceStore} from '../../src/sources.js';
import type {MemoryPipeline} from '../../src/memory-pipeline.js';
import type {MemoryInputAuthorization} from '../../src/memory-input-authorization.js';

/** Valid, unactivated persisted receipts with a realistic frozen-range payload.
 * Clone only the generated domain rows. PostgreSQL derives status
 * columns from JSONB and control reads count the live rows. No model work or real profile participates in this fixture. */
export async function seedMemoryControlBacklog({store,sources,pipeline,grants}:{store:Store;sources:SourceStore;pipeline:MemoryPipeline;grants:MemoryInputAuthorization}){
 await sources.register({id:'generated',name:'Generated backlog',kind:'custom',deviceId:'generated-device',platform:'import'});
 const text='Generated recording range. '.repeat(261),receipt=await store.ingest({id:randomUUID(),deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-11-01T00:00:00Z',durationMs:0,ocrText:text});
 const evidenceRanges=Array.from({length:261},(_,index)=>({id:receipt.id,offset:index*27,length:27}));
 const template=await pipeline.create({evidenceIds:[receipt.id],evidenceRanges});
 const originalJob=(await store.db.get('SELECT json FROM memory_jobs WHERE id=$1',[template.id]))!.json;
 const originalBatches=(await store.db.all('SELECT json FROM memory_batches WHERE job_id=$1 ORDER BY idx',[template.id])).map(row=>row.json);
 assert.ok(originalBatches.length>0);
 const ids:string[]=[];
 await store.db.transaction(async tx=>{
  for(let index=0;index<540;index++){
   const id=index===0?template.id:randomUUID(),inputKey='generated-claim-'+index;ids.push(id);
   await grants.receive({sourceId:'generated',inputKey});
   const selected=(await grants.list('generated',inputKey)).filter(grant=>grant.authorized);assert.equal(selected.length,1);
   const scope=selected[0].scope;
   assert.equal(await grants.claim('generated',inputKey,id,scope),true);
   const job={...originalJob,id,automaticGrant:{sourceId:'generated',inputKey,scope}};
   if(index===0)await tx.run('UPDATE memory_jobs SET json=$1 WHERE id=$2',[job,id]);
   else{
    await tx.run('INSERT INTO memory_jobs(id,created_at,json) VALUES($1,$2,$3)',[id,job.createdAt,job]);
    for(const batch of originalBatches){
     const batchId=randomUUID();
     await tx.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)',[batchId,id,batch.index,{...batch,id:batchId}]);
    }
   }
  }
  // Only the generated queue's explicit claims participate in its count.
  await tx.run("UPDATE memory_input_authorizations SET revoked_at=now() WHERE input_key NOT LIKE 'generated-claim-%'");
 });
 return {ids,receipt,text,evidenceRanges};
}
