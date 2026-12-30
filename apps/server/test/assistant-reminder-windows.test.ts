import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {all,calendarFixture,instant,reminderPath,routinePath,scheduledRule,scoped} from './fixtures/proactive-calendar.js';

type Session=Awaited<ReturnType<typeof calendarFixture>>;
const notifications=(f:Session)=>f.api('GET','/api/assistant-notifications?'+scoped());

test('a source selected only through evidence IDs must be authorized at the due instant, even between polls',async t=>{
 const f=await calendarFixture(t),sourceId='generated-ticket-mail',path='/api/sources/'+sourceId;
 await f.api('POST','/api/sources',{id:sourceId,name:'Generated tickets',kind:'custom',
  deviceId:'generated-mail-device',platform:'import',retention:'snapshot'});
 const mail=await f.api('PUT',path+'/items',{externalId:'ticket',revision:'1',observedAt:instant('07:00:00'),
  kind:'message',layer:'snapshot',text:'Generated workshop ticket'});
 const schedule=async(externalId:string,start:string)=>{
  const event=await f.sync('1',start,{externalId,title:'Generated lesson '+externalId});
  const scope={kind:'selection',evidenceIds:[event.id,mail.id]};
  const rule=await f.api('POST',reminderPath,{...scheduledRule(externalId),delivery:'reminder',scope,expectedCaptureId:event.id});
  return {event,rule};
 };
 const missed=await schedule('during-pause','09:00:00'),valid=await schedule('after-resume','09:00:04');
 assert.equal(missed.rule.nextDue,instant('08:45:00'));
 assert.equal(valid.rule.nextDue,instant('08:45:04'));
 f.at('08:44:59');
 assert.equal((await f.api('PATCH',path,{enabled:false})).enabled,false);
 f.at('08:45:02');
 assert.equal((await f.api('PATCH',path,{enabled:true})).enabled,true);
 // Both instants precede the first poll. Only the second is inside the restored grant.
 f.at('08:45:05');await f.poll();
 const feed=await f.feed(),snapshot=await notifications(f);
 assert.equal(feed.length,1);
 assert.ok(feed[0].evidence.some(span=>span.id===valid.event.id));
 assert.deepEqual(snapshot.items.map((item:{id:string;eligibleAt:string})=>[item.id,item.eligibleAt]),
  [[feed[0].id,valid.rule.nextDue]]);
 assert.equal(snapshot.intervalItem,undefined);
});

test('resuming a paused rule keeps its previous display in the interval for six-field clients',async t=>{
 const f=await calendarFixture(t),goal='Generated studio opening '+randomUUID();
 const rule=await f.api('POST',reminderPath,{requestId:randomUUID(),delivery:'reminder',goal,scope:all,
  timeZone:'Asia/Shanghai',trigger:{kind:'daily',localTime:'10:00'}});
 const event=await f.sync('1','11:15:00');
 await f.schedule();
 f.at('10:00:00');await f.poll();
 f.at('10:10:00');
 const [first]=await f.notices(),shownAt=Date.now();
 assert.ok(first?.reason.includes(goal));
 assert.equal(first.eligibleAt,instant('10:00:00'));
 const path=routinePath+'/'+rule.id;
 f.at('10:20:00');
 const paused=await f.api('POST',path,{expectedRevision:rule.revision,enabled:false});
 assert.equal(paused.enabled,false);
 f.at('10:21:00');
 const resumed=await f.api('POST',path,{expectedRevision:paused.revision,enabled:true});
 assert.equal(resumed.enabled,true);
 assert.deepEqual(await notifications(f),{items:[]});
 assert.equal((await f.request('GET','/api/assistant-cards/'+first.id+'/history?'+scoped())).statusCode,404);

 f.at('11:00:00');await f.poll();
 const feed=await f.feed(),snapshot=await notifications(f);
 assert.equal(feed.length,1);
 assert.ok(feed[0].evidence.some(span=>span.id===event.id));
 assert.ok(!JSON.stringify([feed,snapshot]).includes(goal));
 assert.deepEqual(snapshot.items,[],'a legacy client infers 15 minutes from the event window and would alert after only 50');
 const next=snapshot.intervalItem;
 assert.equal(next?.id,feed[0].id);
 assert.equal(next.eligibleAt,instant('11:00:00'));
 assert.equal(next.expiresAt,instant('11:15:00'));
 assert.equal(next.minIntervalMinutes,60);
 assert.equal(shownAt+next.minIntervalMinutes*60_000,Date.parse(instant('11:10:00')));
 f.at('11:10:00');assert.equal((await notifications(f)).intervalItem?.id,next.id);
 f.at('11:15:00');assert.deepEqual(await notifications(f),{items:[]});
});

async function expectIntervalOnly(f:Session,eventId:string,due:string,start:string){
 f.at(due);await f.poll();
 const card=(await f.feed()).find(item=>item.kind==='briefing'&&item.evidence.some(span=>span.id===eventId));
 assert.ok(card,'the new event reminder reached Feed');
 const {items,intervalItem}=await notifications(f);
 assert.deepEqual(items,[],'a six-field client would infer a 15-minute display interval');
 assert.equal(intervalItem?.id,card.id);
 assert.equal(intervalItem.eligibleAt,instant(due));
 assert.equal(intervalItem.expiresAt,instant(start));
 assert.equal(intervalItem.minIntervalMinutes,60);
}

test('a restored Matter can offer an earlier reminder that expires later than the phone’s event',async t=>{
 const f=await calendarFixture(t),path='/api/assistant/matter-commands',goal='Generated kiln check';
 const matter=await f.api('POST',path,{type:'create',requestId:randomUUID(),goal,scope:all});
 const change=(type:'pause'|'resume',expectedRevision:number)=>f.api('POST',path,{type,matterId:matter.id,expectedRevision});
 await f.api('POST',reminderPath,{requestId:randomUUID(),delivery:'reminder',goal,scope:all,matterId:matter.id,
  timeZone:'Asia/Shanghai',trigger:{kind:'daily',localTime:'10:00'}});
 await f.sync('1','10:20:00',{externalId:'pickup',title:'Generated pickup'});
 await f.schedule(scheduledRule('pickup'));
 const next=await f.sync('1','11:40:00');await f.schedule();

 f.at('10:00:00');await f.poll();
 const daily=(await f.feed()).find(card=>card.matterId===matter.id);
 assert.ok(daily);
 const paused=await change('pause',matter.revision);
 f.at('10:05:00');await f.poll();
 const [phone]=await f.notices();
 assert.equal(phone?.eligibleAt,instant('10:05:00'));
 assert.equal(phone.expiresAt,instant('10:20:00'));

 f.at('10:40:00');const resumed=await change('resume',paused.revision);
 f.at('10:50:00');
 const [desktop]=await f.notices();
 assert.equal(desktop?.id,daily.id);
 assert.equal(desktop.eligibleAt,instant('10:00:00'));
 assert.equal(desktop.expiresAt,instant('11:00:00'));
 f.at('10:55:00');await change('pause',resumed.revision);
 // The phone's window ended 65 minutes ago, but the desktop polled only 35 minutes ago.
 await expectIntervalOnly(f,next.id,'11:25:00','11:40:00');
});

test('a server upgrade keeps a possible legacy follow-up display in the interval even when the card goes quiet',async t=>{
 const f=await calendarFixture(t),id=randomUUID(),proof={id:randomUUID(),quote:'I plan to enrol tonight.'};
 f.at('10:10:00');
 await f.node.store.ingest({id:proof.id,deviceId:'generated-note',deviceName:'Generated',platform:'import',
  source:'note',capturedAt:instant('10:10:00'),durationMs:0,ocrText:proof.quote});
 await f.node.featureServices.assistantCards.publish({id,version:'followup:'+randomUUID()+':0',state:'open',
  matterId:null,kind:'suggestion',title:'Generated review',body:proof.quote,evidence:[proof],
  reminderReason:'Registration ends tonight.',evidenceDependencies:{version:1,complete:true,ids:[proof.id]}},undefined,all,()=>{});
 // A 10:10 display on the old server left no poll record. Reopen that card without a pre-upgrade snapshot.
 f.at('10:20:00');await f.restart();
 assert.equal((await f.api('GET','/api/assistant-cards/'+id+'?'+scoped())).state,'open');
 assert.deepEqual(await notifications(f),{items:[]},'the old plan must stay quiet');
 const next=await f.sync('1','11:15:00');await f.schedule();
 await expectIntervalOnly(f,next.id,'11:00:00','11:15:00');
});

async function legacyFollowup(f:Session,time:string){
 const id=randomUUID(),proof={id:randomUUID(),quote:'I plan to enrol tonight.'};
 f.at(time);
 await f.node.store.ingest({id:proof.id,deviceId:'generated-note',deviceName:'Generated',platform:'import',
  source:'note',capturedAt:instant(time),durationMs:0,ocrText:proof.quote});
 const publish=(reminderReason?:string,revision?:number)=>f.node.featureServices.assistantCards.publish({
  id,version:'followup:'+randomUUID()+':0',state:'open',matterId:null,kind:'suggestion',
  title:'Generated review',body:proof.quote,evidence:[proof],...(reminderReason?{reminderReason}:{}),
  evidenceDependencies:{version:1,complete:true,ids:[proof.id]},
 },revision,all,()=>{});
 return {id,proof,publish};
}

test('an empty upgrade poll protects the next short window after the legacy evidence is deleted',async t=>{
 const f=await calendarFixture(t),{id,proof,publish}=await legacyFollowup(f,'10:10:00');
 await publish('Registration ends tonight.');
 f.at('10:20:00');await f.restart();
 assert.equal((await f.api('GET','/api/assistant-cards/'+id+'?'+scoped())).state,'open');
 assert.deepEqual(await notifications(f),{items:[]});
 f.at('10:30:00');await f.node.store.delete(proof.id);
 const next=await f.sync('1','11:15:00');await f.schedule();
 await expectIntervalOnly(f,next.id,'11:00:00','11:15:00');
});

test('a legacy Later can defer a reminder first proposed on a subsequent version of the same card',async t=>{
 const f=await calendarFixture(t),{id,publish}=await legacyFollowup(f,'08:00:00');
 const first=await publish();
 f.at('08:05:00');
 const later=await f.api('POST','/api/assistant-cards/'+id+'/feedback?'+scoped(),{
  expectedRevision:first.revision,action:'later',until:instant('10:10:00'),
 });
 f.at('08:15:00');
 const updated=await publish('Registration ends tonight.',later.revision);
 assert.equal(updated.feedback[0]?.until,instant('10:10:00'));
 // The old server could offer this at 10:10 without leaving a poll record.
 f.at('10:20:00');await f.restart();
 assert.deepEqual(await notifications(f),{items:[]});
 const next=await f.sync('1','11:15:00');await f.schedule();
 await expectIntervalOnly(f,next.id,'11:00:00','11:15:00');
});
