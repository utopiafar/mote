import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {all,calendarFixture,instant,reminderPath,routinePath,scheduledRule,scoped} from './fixtures/proactive-calendar.js';

type Session=Awaited<ReturnType<typeof calendarFixture>>;
const daily=(f:Session,localTime:string,goal:string)=>f.api('POST',reminderPath,{
 requestId:randomUUID(),delivery:'reminder',scope:all,timeZone:'Asia/Shanghai',goal,trigger:{kind:'daily',localTime},
});
const notifications=(f:Session)=>f.api('GET','/api/assistant-notifications?'+scoped());

for(const changedAt of ['10:05:00','09:55:00']){
 test('a quiet Idea revised at '+changedAt+' retains only an already due 10:00 reservation',async t=>{
  const f=await calendarFixture(t),id=randomUUID(),evidence=randomUUID(),text='Generated clay samples';
  f.at('09:00:00');
  // Both publications use the same original. Only the suggestion changes.
  await f.node.store.ingest({id:evidence,deviceId:'generated-studio',deviceName:'Generated',platform:'import',
   source:'note',capturedAt:instant('09:00:00'),durationMs:0,ocrText:text});
  const publish=(version:string,title:string,revision?:number)=>f.node.featureServices.assistantCards.publish({
   id,kind:'suggestion',matterId:null,version,state:'open',title,body:text,evidence:[{id:evidence,quote:text}],
   evidenceDependencies:{version:1,complete:true,ids:[evidence]},
  },revision,all,()=>{});
  const first=await publish('v1','Review samples');
  const path='/api/assistant-cards/'+id;
  const armed=await f.api('POST',path+'/feedback?'+scoped(),{
   action:'later',until:instant('10:00:00'),remind:true,expectedRevision:first.revision,
  });
  await daily(f,'10:30','Generated glaze check');
  const admitted=changedAt==='10:05:00';
  if(admitted){
   f.at('10:00:00');
   assert.deepEqual((await f.notices()).map(n=>[n.id,n.eligibleAt]),[[id,instant('10:00:00')]]);
  }
  f.at(changedAt);await publish('v2','Sort samples by colour',armed.revision);
  if(!admitted)f.at('10:00:00');
  assert.equal((await f.api('GET',path+'?'+scoped())).version,'v2');
  assert.deepEqual(await notifications(f),{items:[]},'the new Idea has no alarm of its own');
  f.at('10:30:00');await f.poll();
  const next=(await f.feed()).find(card=>card.kind==='briefing');
  assert.ok(next&&next.readAt===null,'the independent reminder reached Feed');
  for(const time of ['10:30:00','10:59:59']){
   f.at(time);
   const {items,intervalItem}=await notifications(f);
   assert.equal(intervalItem,undefined);
   assert.deepEqual(items.map((n:{id:string})=>n.id),admitted?[]:[next.id]);
  }
 });
}

test('pausing a displayed rule keeps a short event window safe for six-field clients',async t=>{
 const f=await calendarFixture(t),goal='Generated studio opening '+randomUUID();
 const rule=await daily(f,'10:00',goal);
 await f.sync('1','11:15:00');await f.api('POST',reminderPath,{...scheduledRule(),delivery:'reminder'});
 f.at('10:00:00');await f.poll();
 f.at('10:10:00');
 const [first]=await f.notices();
 assert.ok(first?.reason.includes(goal));
 const shownAt=Date.now();
 f.at('10:20:00');
 await f.api('POST',routinePath+'/'+rule.id,{expectedRevision:rule.revision,enabled:false});
 assert.deepEqual(await notifications(f),{items:[]});
 assert.equal((await f.request('GET','/api/assistant-cards/'+first.id+'/history?'+scoped())).statusCode,404);
 f.at('11:00:00');await f.poll();
 const feed=await f.feed();
 assert.equal(feed.length,1);
 assert.notEqual(feed[0].id,first.id);
 const snapshot=await notifications(f);
 assert.ok(!JSON.stringify([feed,snapshot]).includes(goal));
 assert.deepEqual(snapshot.items,[],'a six-field client would infer 15 minutes after a display only 50 minutes ago');
 const event=snapshot.intervalItem;
 assert.equal(event?.id,feed[0].id);
 assert.equal(event.eligibleAt,instant('11:00:00'));
 assert.equal(event.expiresAt,instant('11:15:00'));
 assert.equal(shownAt+event.minIntervalMinutes*60_000,Date.parse(instant('11:10:00')));
 f.at('11:10:00');assert.equal((await notifications(f)).intervalItem?.id,event.id);
 f.at('11:15:00');assert.deepEqual(await notifications(f),{items:[]});
});

for(const change of ['edit rule','delete event','pause source']){
 test(change+' after display keeps the next short window safe for six-field clients',async t=>{
  const f=await calendarFixture(t),prior=scheduledRule('pickup',90);
  await f.sync('1','11:30:00',{externalId:'pickup',title:'Generated pickup'});
  const rule=await f.schedule({...prior,goal:'Bring the pickup ticket'});
  // The class stays available even when the pickup calendar is paused.
  const sourceId='generated-classes',externalId='class';
  await f.api('POST','/api/sources',{id:sourceId,name:'Generated classes',kind:'custom',
   deviceId:'generated-class-device',platform:'import',retention:'snapshot'});
  const lesson=await f.api('PUT','/api/sources/'+sourceId+'/items',{externalId,revision:'1',observedAt:instant('07:00:00'),
   kind:'calendar',layer:'snapshot',title:'Generated class',text:'',deleted:false,
   calendar:{start:instant('11:15:00'),end:instant('12:15:00'),timeZone:'Asia/Shanghai',allDay:false,status:'confirmed'}});
  await f.schedule({...scheduledRule(externalId),event:{sourceId,externalId},scope:{kind:'selection',sourceIds:[sourceId]}});
  f.at('10:00:00');await f.poll();
  f.at('10:10:00');
  const [first]=await f.notices();
  assert.equal(first?.eligibleAt,instant('10:00:00'));
  const shownAt=Date.now();
  f.at('10:20:00');
  if(change==='edit rule')await f.api('POST',routinePath+'/'+rule.id,{expectedRevision:rule.revision,trigger:{kind:'before-event',leadMinutes:5}});
  if(change==='delete event')await f.sync('2','11:30:00',{externalId:'pickup',deleted:true});
  if(change==='pause source')await f.api('PATCH','/api/sources/'+prior.event.sourceId,{enabled:false});
  assert.deepEqual(await notifications(f),{items:[]});
  f.at('11:00:00');await f.poll();
  const card=(await f.feed()).find(item=>item.evidence.some(e=>e.id===lesson.id));
  assert.ok(card&&card.id!==first.id);
  const {items,intervalItem}=await notifications(f);
  assert.deepEqual(items,[],'a legacy client would wait just 15 minutes after the 10:10 display');
  assert.equal(intervalItem?.id,card.id);
  assert.equal(intervalItem.eligibleAt,instant('11:00:00'));
  assert.equal(intervalItem.expiresAt,instant('11:15:00'));
  assert.equal(shownAt+intervalItem.minIntervalMinutes*60_000,Date.parse(instant('11:10:00')));
 });
}
