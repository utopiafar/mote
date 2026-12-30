import assert from 'node:assert/strict';
import test from 'node:test';
import {calendarFixture,eventName,instant,scheduledRule,scoped} from './fixtures/proactive-calendar.js';

const feedback=(id:string)=>'/api/assistant-cards/'+id+'/feedback?'+scoped();
const until=instant('08:54:00');
const remind=(revision:number)=>({expectedRevision:revision,action:'later',until,remind:true});

test('an event read during quiet hours still gets its first explicit alert before the class starts',async t=>{
 const f=await calendarFixture(t);
 await f.preferences({quietHours:{start:'22:00',end:'08:50'},minIntervalMinutes:60});
 await f.sync('1');
 await f.schedule();
 f.at('08:45:00');await f.poll();
 assert.deepEqual(await f.notices(),[]);
 const [card]=await f.feed();
 assert.equal(card.title,eventName);
 f.at('08:46:00');
 const read=await f.api('POST',feedback(card.id),{expectedRevision:card.revision,action:'read'});
 assert.ok(read.readAt);
 f.at('08:50:00');
 assert.deepEqual(await f.notices(),[],'read before eligibility, so the original alert never reserved the hour');

 f.at('08:51:00');
 const armed=await f.api('POST',feedback(card.id),remind(read.revision));
 assert.equal(armed.readAt,null);
 assert.deepEqual(await f.notices(),[]);
 f.at('08:54:00');
 assert.deepEqual((await f.notices()).map(n=>[n.id,n.eligibleAt,n.expiresAt]),[[card.id,until,instant('09:00:00')]]);
 f.at('09:00:00');
 assert.deepEqual(await f.notices(),[]);
});

test('stopping an already admitted reminder cannot promote another card inside its hour',async t=>{
 const f=await calendarFixture(t);
 await f.sync('1');
 await f.sync('1','09:05:00',{externalId:'second',title:'另一场试课'});
 const rule=await f.schedule();
 await f.schedule(scheduledRule('second'));
 f.at('08:45:00');await f.poll();
 const [first]=await f.notices();
 assert.equal(first.title,eventName);
 assert.equal(first.eligibleAt,instant('08:45:00'));
 assert.equal(first.expiresAt,instant('09:00:00'));
 f.at('08:46:00');
 const conflict=await f.request('POST',feedback(first.id),remind(first.revision));
 assert.equal(conflict.statusCode,409,conflict.body);
 const unchanged=await f.api('GET','/api/assistant-cards/'+first.id+'?'+scoped());
 assert.equal(unchanged.revision,first.revision);
 assert.equal(unchanged.readAt,null);
 assert.deepEqual(unchanged.feedback,[]);
 assert.equal((await f.rule(rule.id)).enabled,true);

 // Keep A unread across B's due time and the rejected time. B must stay
 // out of both response fields, including after A is read and stopped.
 const notices=async()=>{
  const response=await f.request('GET','/api/assistant-notifications?'+scoped());
  assert.equal(response.statusCode,200,response.body);
  assert.match(String(response.headers['cache-control']),/no-store/);
  const {items,intervalItem}=response.json<{items:(typeof first)[];intervalItem?:unknown}>();
  assert.equal(intervalItem,undefined);
  return items;
 };
 f.at('08:50:00');await f.poll();
 const second=(await f.feed()).find(item=>item.title==='另一场试课');
 assert.ok(second&&second.readAt===null);
 assert.deepEqual(await notices(),[first],'the second class is initially rate limited');

 f.at('08:54:00');
 const due=await notices();
 t.diagnostic('08:45 → 08:54 at 60 min, eligible times '+JSON.stringify(due.map(n=>n.eligibleAt)));
 assert.deepEqual(due,[first],'the rejected rearm cannot replace the original 08:45 occurrence');
 f.at('08:55:00');
 const read=await f.feedback(first,'read');
 assert.equal(read.readAt,instant('08:55:00'));
 assert.deepEqual(await notices(),[],'reading the first card still holds the interval');
 await f.feedback(read,'never_remind');
 assert.equal((await f.rule(rule.id)).enabled,false);
 assert.ok((await f.feed()).some(card=>card.id===second.id&&card.readAt===null));
 assert.deepEqual(await notices(),[],'stopping the first rule must not replay the 08:50 alert');
});
