import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {QueryScope} from '@mote/shared';
import {all,calendarFixture,calendarSource,eventName,instant,reminderPath,routinePath,scheduledRule,scoped,selection} from './fixtures/proactive-calendar.js';

type Session=Awaited<ReturnType<typeof calendarFixture>>;
const lockers='generated-lockers';
const both:QueryScope={kind:'selection',sourceIds:[calendarSource,lockers]};
const marker='pickup-'+randomUUID();
const notifications=(f:Session,scope:QueryScope)=>f.api('GET','/api/assistant-notifications?'+scoped(scope));

async function dueReminder(f:Session){
 await f.api('POST','/api/sources',{id:lockers,name:'Generated lockers',kind:'custom',
  deviceId:'generated-locker-device',platform:'import',retention:'snapshot'});
 await f.api('PUT','/api/sources/'+lockers+'/items',{externalId:'ticket',revision:'1',observedAt:instant('07:00:00'),
  kind:'message',layer:'snapshot',text:'Generated pickup ticket '+marker});
 const event=await f.sync('1');
 const rule=await f.api('POST',reminderPath,{...scheduledRule(),delivery:'reminder',scope:both,
  expectedCaptureId:event.id,goal:'Bring the locker ticket '+marker});
 f.at('08:45:00');await f.poll();
 return {rule,event};
}

async function visible(f:Session,scope:QueryScope){
 const [notice]=await f.notices(scope);
 assert.ok(notice?.reason.includes(marker));
 const path='/api/assistant-cards/'+notice.id;
 const card=await f.api('GET',path+'?'+scoped(scope));
 const history=await f.api('GET',path+'/history?'+scoped(scope));
 assert.ok((await f.feed(scope)).some(item=>item.id===notice.id&&item.body.includes(marker)));
 assert.ok(card.body.includes(marker));
 assert.ok(history.items.some((item:{body:string})=>item.body.includes(marker)));
 return {notice,history};
}

// Reuse the last authorized revision, as a client with an already open card would.
async function hidden(f:Session,scope:QueryScope,card:{id:string;revision:number}){
 const path='/api/assistant-cards/'+card.id,query='?'+scoped(scope);
 const feed=await f.feed(scope),alerts=await notifications(f,scope);
 const detail=await f.request('GET',path+query),history=await f.request('GET',path+'/history'+query);
 const feedback=await f.request('POST',path+'/feedback'+query,{action:'never_remind',expectedRevision:card.revision});
 const surfaces={feed,alerts,detail:detail.body,history:history.body,feedback:feedback.body};
 const leaks=Object.entries(surfaces).filter(([,value])=>JSON.stringify(value).includes(marker)).map(([name])=>name);
 assert.deepEqual({leaks,feed:feed.length,items:alerts.items.length,interval:alerts.intervalItem,
  detail:detail.statusCode,history:history.statusCode,feedback:feedback.statusCode},
  {leaks:[],feed:0,items:0,interval:undefined,detail:404,history:404,feedback:404});
}

test('an event alone cannot disclose or stop a reminder whose goal spans two sources',async t=>{
 const f=await calendarFixture(t),{rule,event}=await dueReminder(f);
 const path=routinePath+'/'+rule.id+'?';
 assert.ok((await f.api('GET',path+scoped(both))).goal.includes(marker));
 const {notice}=await visible(f,both);
 for(const scope of [selection,{...both,evidenceIds:[event.id]}]){
  assert.equal((await f.request('GET',path+scoped(scope))).statusCode,404);
  await hidden(f,scope,notice);
 }
 assert.equal((await f.rule(rule.id)).enabled,true);
 const read=await f.api('POST','/api/assistant-cards/'+notice.id+'/feedback?'+scoped(both),
  {action:'read',expectedRevision:notice.revision});
 assert.ok(read.readAt);
 assert.deepEqual(await notifications(f,both),{items:[]});
 await f.api('PATCH','/api/sources/'+calendarSource,{retention:'reference'});
 await hidden(f,both,read);
});

test('a corrected reminder loses its current and historical content when the other source is paused',async t=>{
 const f=await calendarFixture(t);
 const {event}=await dueReminder(f);
 const first=await visible(f,all);
 assert.ok(JSON.stringify(first.history).includes(eventName));
 f.at('08:46:00');await f.sync('2','09:00:00',{title:'Generated new room'});await f.poll();
 const {notice,history}=await visible(f,all);
 assert.equal(notice.id,first.notice.id);
 for(const old of [eventName,event.id])assert.ok(!JSON.stringify(history).includes(old),'the superseded event must stay retired');
 await f.api('PATCH','/api/sources/'+lockers,{enabled:false});
 await hidden(f,all,notice);
 await hidden(f,both,notice);
});

for(const [restore,pollDuring] of [['08:45:02',false],['08:45:02',true],['08:44:59',true]] as const){
 test('snapshot access restored at '+restore+(pollDuring?' after a poll':' without a poll'),async t=>{
  const f=await calendarFixture(t),path='/api/sources/'+calendarSource;
  await f.sync('1');await f.api('POST',reminderPath,{...scheduledRule(),delivery:'reminder'});
  const beforeDue=restore==='08:44:59';
  f.at(beforeDue?'08:44:57':'08:44:59');await f.api('PATCH',path,{retention:'reference'});
  if(pollDuring){
   f.at(beforeDue?'08:44:58':'08:45:01');await f.poll();
   assert.deepEqual(await f.feed(),[]);
   assert.deepEqual(await notifications(f,all),{items:[]});
  }
  f.at(restore);await f.api('PATCH',path,{retention:'snapshot'});
  f.at('08:45:05');await f.poll();
  const feed=await f.feed(),alerts=await notifications(f,all);
  assert.equal(feed.length,Number(beforeDue));
  assert.equal(alerts.intervalItem,undefined);
  assert.deepEqual(alerts.items.map((n:{id:string;eligibleAt:string})=>[n.id,n.eligibleAt]),
   beforeDue?[[feed[0].id,instant('08:45:00')]]:[]);
 });
}
