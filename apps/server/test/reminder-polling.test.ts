import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {PgTransaction} from '../src/pg-database.js';
import {all,calendarFixture,reminderPath} from './fixtures/proactive-calendar.js';

test('polling one current daily alert does not cost a round trip per expired occurrence',async t=>{
 const f=await calendarFixture(t),goal='浇灌温室幼苗';
 const rule=await f.api('POST',reminderPath,{requestId:randomUUID(),delivery:'reminder',goal,scope:all,
  timeZone:'Asia/Shanghai',trigger:{kind:'daily',localTime:'08:00'}});
 const deliver=async(day:number)=>{
  t.mock.timers.setTime(Date.parse(rule.nextDue)+day*86_400_000);
  assert.equal(await f.node.assistantRoutines.tick(),1);
 };
 // Observe only the request, including pinned queries. No SQL shape or elapsed-time budget.
 const measurePoll=async()=>{
  const pool=t.mock.method(f.node.store.db,'query'),transaction=t.mock.method(PgTransaction.prototype,'query');
  try{
   const items=await f.notices();
   assert.deepEqual(items.map(n=>[n.title,n.eligibleAt]),[[goal,new Date().toISOString()]]);
   return pool.mock.callCount()+transaction.mock.callCount();
  }finally{
   transaction.mock.restore();
   pool.mock.restore();
  }
 };
 await deliver(0);
 const fresh=await measurePoll();
 const days=100;
 for(let day=1;day<=days;day++)await deliver(day);
 const withHistory=await measurePoll();
 assert.ok(withHistory-fresh<days,
  `one current alert took ${fresh} queries initially and ${withHistory} with ${days} expired alerts`);
});
