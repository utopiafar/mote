import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {StoreError} from '../src/evidence-store.js';
import {all,calendarFixture,instant,routinePath} from './fixtures/proactive-calendar.js';

// Keep the real discovery bound in its own group. No mocked exception, provider,
// direct table write or worker draining the 1,001 unrelated material changes.
test('CR1.9 | a permanently oversized preparation cannot starve the next clock',async t=>{
 const f=await calendarFixture(t),auth=f.node.modelAuthorization,routines=f.node.assistantRoutines;
 await auth.command({action:'on',revision:(await auth.view()).revision,operationId:randomUUID()});
 await f.sync('1');const clock=await f.schedule();
 const notes=Array.from({length:1001},(_,i)=>({id:randomUUID(),deviceId:'generated-library',deviceName:'Generated',
  platform:'import',source:'note',capturedAt:new Date(Date.now()-i*1000).toISOString(),durationMs:0,
  ocrText:'Generated independent project '+i+' with a distinct reading list.'}));
 for(let i=0;i<notes.length;i+=100)await f.node.store.ingestBatch(notes.slice(i,i+100));
 const large=await f.api('POST',routinePath,{requestId:randomUUID(),goal:'Review all reading lists',
  scope:all,timeZone:'Asia/Shanghai',trigger:{kind:'daily',localTime:'08:40'}});
 assert.equal(large.nextDue,instant('08:40:00'));assert.equal(clock.nextDue,instant('08:45:00'));
 f.at('08:45:01');
 let observed=false;
 try{await routines.tick();}
 catch(error){
  if(!(error instanceof StoreError&&error.statusCode===413))throw error;
  observed=true;
 }
 const alerts=await f.notices();
 if(!observed)await assert.rejects(routines.admit({ruleId:large.id,revision:large.revision,scheduledAt:large.nextDue}),
  {statusCode:413},'the oversized request must actually exceed discovery, not silently truncate or report success');
 assert.equal((await f.rule(large.id)).nextDue,large.nextDue);
 assert.deepEqual(alerts.map(n=>n.eligibleAt),[clock.nextDue],'the independent later rule must get a turn in the same poll');
 assert.equal((await f.rule(clock.id)).nextDue,null);
 assert.deepEqual(await f.node.actions.list(),[]);
});
