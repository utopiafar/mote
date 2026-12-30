import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {all,calendarFixture,instant,reminderPath,scheduledRule,scoped} from './fixtures/proactive-calendar.js';

type Session=Awaited<ReturnType<typeof calendarFixture>>;
type Notice=Awaited<ReturnType<Session['notices']>>[number]&{minIntervalMinutes?:number};
async function daily(f:Session){
 await f.api('POST',reminderPath,{requestId:randomUUID(),delivery:'reminder',goal:'Generated reading break',
  scope:all,timeZone:'Asia/Shanghai',trigger:{kind:'daily',localTime:'10:00'}});
}

// Check the actual HTTP projection here. The Desktop tests drive the native
// presenter and its acknowledgement cursor at the same display instants.
async function notices(f:Session,legacy=false):Promise<Notice[]>{
 if(legacy)return (await f.notices()).map(({id,revision,title,reason,eligibleAt,expiresAt})=>
  ({id,revision,title,reason,eligibleAt,expiresAt}));
 const response=await f.request('GET','/api/assistant-notifications?'+scoped());
 assert.equal(response.statusCode,200,response.body);
 assert.match(String(response.headers['cache-control']),/no-store/);
 const {items,intervalItem}=response.json<{items:Notice[];intervalItem?:Notice}>();
 assert.ok(items.length<=1);
 if(intervalItem===undefined)return items;
 assert.deepEqual(items,[]);
 assert.ok(intervalItem.minIntervalMinutes);
 return [intervalItem];
}

for(const legacy of [false,true]){
 test('CR1.11 | delayed presentation then a short event slot | '+(legacy?'six fields':'current'),async t=>{
  const f=await calendarFixture(t);
  await daily(f);await f.sync('1','11:15:00');await f.schedule();
  f.at('10:00:00');await f.poll();
  f.at('10:10:00');
  const [first]=await notices(f,legacy);
  assert.equal(first.eligibleAt,instant('10:00:00'));
  assert.equal(first.expiresAt,instant('11:00:00'));
  const shownAt=Date.now();
  f.at('11:00:00');await f.poll();
  if(legacy){
   assert.deepEqual(await notices(f,true),[],'50 minutes between actual displays is too soon');
   const [current]=await notices(f);
   assert.notEqual(current.id,first.id);
   assert.ok((await f.feed()).some(card=>card.kind==='briefing'&&card.id===current.id));
   f.at('11:10:00');assert.deepEqual(await notices(f,true),[]);
   f.at('11:15:00');assert.deepEqual(await notices(f,true),[]);
   return;
  }
  const [second]=await notices(f);
  assert.notEqual(second.id,first.id);
  assert.equal(second.eligibleAt,instant('11:00:00'));
  assert.equal(second.expiresAt,instant('11:15:00'));
  assert.ok(second.minIntervalMinutes===60);
  assert.equal(shownAt+second.minIntervalMinutes*60_000,Date.parse(instant('11:10:00')));
  f.at('11:10:00');assert.deepEqual(await notices(f),[second]);
  f.at('11:15:00');assert.deepEqual(await notices(f),[]);
 });
}

for(const [initial,interval] of [[1440,1440],[2880,2880],[1440,2880]] as const){
 test('CR1.11 | age cap and actual display gap are independent | '+initial+' to '+interval+' minutes',async t=>{
  const f=await calendarFixture(t),hour=3600_000,start=Date.parse(instant('10:00:00'));
  await f.preferences({minIntervalMinutes:initial,timeZone:'Asia/Shanghai',quietHours:null});
  await daily(f);
  f.at('10:00:00');await f.poll();
  t.mock.timers.setTime(start+23*hour);
  const [first]=await notices(f);
  assert.equal(Date.parse(first.eligibleAt),start);
  assert.equal(Date.parse(first.expiresAt),start+24*hour);
  if(initial>1440)assert.equal(first.minIntervalMinutes,initial);
  const shownAt=Date.now();
  if(initial!==interval)await f.preferences({minIntervalMinutes:interval,timeZone:'Asia/Shanghai',quietHours:null});
  t.mock.timers.setTime(start+24*hour);assert.deepEqual(await notices(f),[]);
  const next=start+interval*60_000;
  t.mock.timers.setTime(next);await f.poll();
  const [second]=await notices(f);
  assert.equal(Date.parse(second.eligibleAt),next);assert.notEqual(first.id,second.id);
  assert.equal(Date.parse(second.expiresAt),next+24*hour);
  if(interval>1440){
   assert.equal(second.minIntervalMinutes,interval);
   assert.deepEqual(await notices(f,true),[]);
  }
  const gap=second.minIntervalMinutes===undefined?Date.parse(second.expiresAt)-next:second.minIntervalMinutes*60_000;
  assert.equal(shownAt+gap,next+23*hour);
  t.mock.timers.setTime(next+23*hour);assert.deepEqual(await notices(f),[second]);
  t.mock.timers.setTime(next+24*hour);assert.deepEqual(await notices(f),[]);
 });
}

test('an impossible rearm rolls back and stopping the clock retains its admitted interval',async t=>{
 const f=await calendarFixture(t);
 await f.sync('1');
 await f.sync('1','09:05:00',{externalId:'second',title:'Generated second class'});
 const rule=await f.schedule();
 await f.schedule(scheduledRule('second'));
 f.at('08:45:00');await f.poll();
 const [first]=await notices(f);
 assert.equal(first.eligibleAt,instant('08:45:00'));
 f.at('08:46:00');
 const path='/api/assistant-cards/'+first.id;
 const rearm=(expectedRevision:number)=>f.request('POST',path+'/feedback?'+scoped(),{
  expectedRevision,action:'later',remind:true,until:instant('08:54:00')});
 const conflict=await rearm(first.revision);
 assert.equal(conflict.statusCode,409,conflict.body);
 assert.deepEqual(await notices(f),[first]);
 const read=await f.feedback(first,'read');
 const afterRead=await rearm(read.revision);
 assert.equal(afterRead.statusCode,409,afterRead.body);
 const current=await f.api('GET',path+'?'+scoped());
 assert.equal(current.revision,read.revision);
 assert.equal(current.readAt,instant('08:46:00'));
 assert.deepEqual(current.feedback,[]);
 f.at('08:50:00');await f.poll();
 const other=(await f.feed()).find(card=>card.id!==first.id);
 assert.ok(other&&other.readAt===null);
 assert.deepEqual(await notices(f),[]);
 f.at('08:55:00');
 const stopped=await f.feedback(read,'never_remind');
 assert.ok(!JSON.stringify(stopped.feedback).includes('stoppedReminder'));
 assert.equal((await f.rule(rule.id)).enabled,false);
 await f.restart();
 assert.ok((await f.feed()).some(card=>card.id===other.id&&card.readAt===null));
 assert.deepEqual(await notices(f),[]);
 f.at('09:01:00');assert.deepEqual(await notices(f),[]);
});
