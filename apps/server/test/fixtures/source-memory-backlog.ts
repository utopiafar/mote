import assert from 'node:assert/strict';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import type {buildApp} from '../../src/app.js';
import {RANGE_SELECTION_PERSONAL_RECIPE} from '../../src/memory-range-selection-policy.js';

type Central=Awaited<ReturnType<typeof buildApp>>;

/** Real receipt -> Material -> automatic package/claim. Only scheduling is held;
 * originals, selection pins, recipes, frozen ranges and claims are production
 * objects. Each original is too large to share a 12,000-character package. */
export async function seedSourceMemoryBacklog(node:Central,count=540,options:{review?:boolean}={}){
 const sourceId='generated-source-backlog',span='Generated recording range. ',text=span.repeat(261);
 await node.sources.register({id:sourceId,name:'Generated source backlog',kind:'coding-agent',deviceId:'generated-source-device',platform:'import'});
 if(options.review)await node.memoryRecipeSettings.configure({sourceId,recipes:[RANGE_SELECTION_PERSONAL_RECIPE]});
 await node.sourcePipelines.configure(sourceId,{settleSeconds:0});
 const receipts:string[]=[];
 for(let index=0;index<count;index++){
  const receipt=await node.sources.upsert(sourceId,{externalId:'original-'+index,revision:'1',observedAt:'2026-11-01T00:00:00Z',kind:'message',layer:'original',text,document:{contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-backlog',sessionId:'original-'+index,eventId:'event',role:'user',attribution:'human',part:0,parts:1}}});
  receipts.push(receipt.id);
 }
 for(let attempt=0;attempt<100;attempt++){
  await node.materialOrganizer.tick(100);await node.sourcePipelines.tick(100);
  if(Number((await node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request' AND current"))!.n)===count)break;
  await yieldTurn();
 }
 assert.equal(Number((await node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request' AND current"))!.n),count,'every real source receipt must reach its durable Material queue');
 const pipeline=node.memoryPipeline;
 const runner={
  create:async (input:Parameters<typeof pipeline.create>[0])=>await pipeline.create({...input,evidenceRanges:input.evidenceIds.flatMap(id=>Array.from({length:261},(_,index)=>({id,offset:index*span.length,length:span.length})))}),
  state:async (id:string)=>await pipeline.state(id),cancel:async (id:string)=>await pipeline.cancel(id),run:async()=>{},
 };
 while(Number((await node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request' AND current AND metadata_json->>'job_id' IS NULL"))!.n)){
  assert.ok(await node.sourcePipelines.drainMemory(runner,true)>0,'the source queue must claim each independent package');await yieldTurn();
 }
 const rows=await node.store.db.all("SELECT item_id AS material_id,metadata_json->>'scope' AS scope,metadata_json->>'job_id' AS job_id FROM pipeline_work_queue WHERE kind='material_memory_request' ORDER BY material_id,scope");
 assert.equal(rows.length,count);assert.equal(new Set(rows.map(row=>String(row.job_id))).size,count);
 assert.equal(Number((await node.store.db.get('SELECT count(*) n FROM memory_input_authorizations WHERE authorized=true AND revoked_at IS NULL AND job_id IS NOT NULL'))!.n),count);
 assert.equal(Number((await node.store.db.get("SELECT count(*) n FROM connector_sync_state WHERE kind='source_pipeline_binding' AND item_id=$1", [sourceId]))!.n),1);
 return {ids:rows.map(row=>String(row.job_id)),receipts,text,sourceId};
}
