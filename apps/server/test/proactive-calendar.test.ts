import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {calendarFixture,calendarSource,eventName,instant,reminderPath,routinePath,scheduledRule,scoped,selection} from './fixtures/proactive-calendar.js';

type Calendar=Awaited<ReturnType<typeof calendarFixture>>;

// The owner deliberately selected ONE source event and ONE lead time.
// Neither the event body nor an inferred deadline is a scheduling command.
async function currentReminder(f:Calendar,captureId:string,eligibleAt:string,title=eventName){
 const events=await f.notices();
 assert.equal(events.length,1,'the owner-selected event should reach the online notification projection');
 const [event]=events;
 assert.equal(event.eligibleAt,instant(eligibleAt),'use the due instant, not a delayed poll');
 assert.ok(Date.parse(event.expiresAt)>Date.parse(event.eligibleAt));
 assert.ok(event.title.includes(title));
 assert.ok(event.reason.trim());
 const detail=await f.api('GET','/api/assistant-cards/'+event.id+'?'+scoped());
 assert.equal(detail.id,event.id);
 assert.equal(detail.revision,event.revision);
 assert.equal(detail.state,'open');
 assert.equal(detail.readAt,null);
 assert.equal(detail.acceptedTaskId,null);
 assert.equal(detail.title,event.title);
 assert.equal(detail.reminderReason,event.reason);
 assert.deepEqual(detail.evidenceDependencies.ids,[captureId]);
 assert.ok(detail.evidence.some((proof:{id:string})=>proof.id===captureId),'the reader must be able to open the actual event');
 const original=await f.api('GET','/api/capture-browser/'+captureId);
 assert.equal(original.windowTitle,title);
 assert.equal(original.provenance.sourceId,calendarSource);
 assert.equal(original.provenance.calendar.status,'confirmed');
 assert.equal((await f.feed()).filter(item=>item.id===event.id).length,1,'a real Feed entry, even without an OS notification');
 assert.deepEqual(await f.notices(selection),events);
 assert.deepEqual(await f.notices({kind:'selection',evidenceIds:[]}),[]);
 await f.noPreparation();
 return event;
}

test('control | sync, including historical sync, grants no reminder intent and a narrow scope cannot select another event',async t=>{
 const f=await calendarFixture(t);
 const old='2031-02-02T00:00:00Z';
 await f.sync('1','09:00:00',{observedAt:old});
 await f.sync('1','09:05:00',{externalId:'unselected',title:'Generated unselected event'});
 await f.sync('1','06:00:00',{externalId:'past',observedAt:old,title:'Generated past event'});
 const rejected=await f.request('POST',reminderPath,{...scheduledRule(),scope:{kind:'selection',evidenceIds:[]}});
 assert.equal(rejected.statusCode,409,rejected.body);
 f.at('08:51:00');await f.poll();
 assert.deepEqual((await f.api('GET',routinePath+'?'+scoped())).items,[]);
 assert.deepEqual(await f.feed(),[]);
 assert.deepEqual(await f.notices(),[]);
 await f.noPreparation();
});

test('control | existing before-event preparation rules do not acquire alert authority from words in their goal',async t=>{
 const f=await calendarFixture(t);
 await f.sync('1');
 const rule=await f.api('POST',routinePath,scheduledRule());
 assert.equal(rule.nextDue,instant('08:45:00'));
 f.at('08:45:01');await f.poll();
 assert.deepEqual(await f.feed(),[]);
 assert.deepEqual(await f.notices(),[]);
 await f.noPreparation();
});

test('event clock | intent is part of request identity, including when the owner retries after a lost response',async t=>{
 const f=await calendarFixture(t),command=scheduledRule();
 await f.sync('1');
 const prior=await f.api('POST',routinePath,command);
 const changed=await f.request('POST',reminderPath,command);
 assert.equal(changed.statusCode,409,changed.body);
 assert.deepEqual((await f.api('GET',routinePath+'?'+scoped())).items.map((r:{id:string})=>r.id),[prior.id]);
});

test('event clock | a cancellation between opening the reader and pressing Remind must reject creation',async t=>{
 const f=await calendarFixture(t),original=await f.sync('1');
 const record=await f.api('GET','/api/capture-browser/'+original.id);
 assert.equal(record.provenance.calendar.status,'confirmed');
 const command=scheduledRule(record.provenance.externalId);
 await f.sync('2','09:00:00',{status:'cancelled'});
 const stale=await f.request('POST',reminderPath,command);
 assert.equal(stale.statusCode,409,stale.body);
 assert.deepEqual((await f.api('GET',routinePath+'?'+scoped())).items,[]);
});

test('event clock | turning on background analysis cannot turn a reminder into a model task',async t=>{
 const f=await calendarFixture(t),event=await f.sync('1');
 const auth=f.node.modelAuthorization;
 await auth.command({action:'on',revision:(await auth.view()).revision,operationId:randomUUID()});
 await f.schedule({...scheduledRule(),goal:'护目镜'});
 f.at('08:45:00');await f.poll();
 await f.noPreparation();
 await currentReminder(f,event.id,'08:45:00');
});

test('owner clock | an explicit daily reminder needs neither a calendar nor searchable evidence',async t=>{
 const f=await calendarFixture(t);
 const goal='给阳台的薄荷浇水';
 const rule=await f.api('POST',reminderPath,{requestId:randomUUID(),goal,scope:{kind:'all'},timeZone:'Asia/Shanghai',
  trigger:{kind:'daily',localTime:'08:10'}});
 assert.equal(rule.nextDue,instant('08:10:00'));
 f.at('08:09:59');await f.poll();
 assert.deepEqual(await f.notices(),[]);
 f.at('08:10:01');await f.poll();
 const events=await f.notices();
 assert.equal(events.length,1);
 const [alert]=events;
 assert.ok(alert.title.includes(goal));
 assert.equal(alert.eligibleAt,rule.nextDue);
 const card=await f.api('GET','/api/assistant-cards/'+alert.id+'?'+scoped());
 assert.deepEqual(card.evidence,[],'a rule is owner intent, never a fabricated capture');
 assert.deepEqual(card.evidenceDependencies.ids,[]);
 assert.equal((await f.rule(rule.id)).nextDue,'2032-04-10T00:10:00.000Z');
 await f.feedback(alert,'read');await f.poll();
 assert.deepEqual(await f.notices(),[]);
 await f.noPreparation();
});

test('event clock | notification opt-out keeps the entry available in Feed',async t=>{
 const f=await calendarFixture(t);
 await f.sync('1');await f.schedule();
 await f.preferences({enabled:false,timeZone:'Asia/Shanghai'});
 f.at('08:45:00');await f.poll();
 assert.deepEqual(await f.notices(),[]);
 assert.deepEqual((await f.feed()).map(item=>item.title.includes(eventName)),[true]);
 await f.noPreparation();
});

test('event clock | reading the first alert must not free its interval for the next event',async t=>{
 const f=await calendarFixture(t),first=await f.sync('1');
 await f.sync('1','09:05:00',{externalId:'second',title:'另一场试课'});
 await f.schedule();await f.schedule(scheduledRule('second'));
 f.at('08:45:00');await f.poll();
 await f.feedback(await currentReminder(f,first.id,'08:45:00'),'read');
 f.at('08:50:00');await f.poll();
 assert.equal((await f.feed()).length,2,'the second result remains available');
 assert.deepEqual(await f.notices(),[],'the hour-long reservation survives reading');
 f.at('09:46:00');await f.poll();
 assert.deepEqual(await f.notices(),[],'do not replay after either class has begun');
 await f.noPreparation();
});

test('event clock | pausing a live rule withdraws its notification before the next poll',async t=>{
 const f=await calendarFixture(t),original=await f.sync('1'),rule=await f.schedule();
 f.at('08:45:00');await f.poll();
 await currentReminder(f,original.id,'08:45:00');
 await f.api('POST',routinePath+'/'+rule.id,{expectedRevision:rule.revision,enabled:false});
 assert.deepEqual(await f.notices(),[]);
 await f.restart();await f.poll();
 assert.deepEqual(await f.notices(),[]);
 await f.noPreparation();
});

test('event clock | the selected empty-body event fires once with background models off, survives restart and respects reading it',async t=>{
 const f=await calendarFixture(t);
 const original=await f.sync('1');
 assert.equal((await f.sync('1')).duplicate,true);
 await f.sync('1','09:00:00',{externalId:'other',title:'Generated unrelated lesson'});
 const command=scheduledRule(),rule=await f.schedule(command);
 assert.equal((await f.schedule(command)).id,rule.id);
 assert.equal(rule.nextDue,instant('08:45:00'));
 assert.equal((await f.node.modelAuthorization.view()).state,'off');
 f.at('08:44:59');await f.poll();
 assert.deepEqual(await f.feed(),[]);
 assert.deepEqual(await f.notices(),[]);
 f.at('08:45:07');await f.poll();
 const event=await currentReminder(f,original.id,'08:45:00');
 const detail=await f.api('GET','/api/assistant-cards/'+event.id+'?'+scoped());
 assert.match(detail.body,/护目镜/,'preserve the owner’s instruction');
 assert.match(detail.body,/09:00|9:00/,'show event-local time, not observedAt');
 assert.equal((await f.rule(rule.id)).nextDue,null);
 await f.restart();await f.poll();
 assert.deepEqual(await f.notices(),[event]);
 assert.deepEqual((await f.feed()).map(item=>item.id),[event.id]);
 const read=await f.feedback(event,'read');
 assert.ok(read.readAt);
 assert.deepEqual(await f.notices(),[]);
 await f.poll();
 assert.deepEqual((await f.feed()).map(item=>[item.id,item.readAt]),[[event.id,read.readAt]]);
 await f.noPreparation();
});

test('event clock | a move before the old due instant refreshes the rule even with no model and no owner message',async t=>{
 const f=await calendarFixture(t);
 await f.sync('1','11:00:00');
 const rule=await f.schedule();
 assert.equal(rule.nextDue,instant('10:45:00'));
 f.at('07:20:00');
 const changed=await f.sync('2','09:30:00',{title:'改到小教室'});
 await f.poll();
 assert.equal((await f.rule(rule.id)).nextDue,instant('09:15:00'));
 f.at('09:15:00');await f.poll();
 await currentReminder(f,changed.id,'09:15:00','改到小教室');
 f.at('10:45:00');await f.poll();
 assert.deepEqual(await f.notices(),[]);
 await f.noPreparation();
});

test('event clock | a displayed reminder is withdrawn immediately on reschedule, then cancellation fences the new occurrence',async t=>{
 const f=await calendarFixture(t),first=await f.sync('1'),rule=await f.schedule();
 f.at('08:45:00');await f.poll();
 const prior=await currentReminder(f,first.id,'08:45:00');
 f.at('08:46:00');
 const next=await f.sync('2','11:00:00',{title:'改期后的工坊'});
 assert.deepEqual(await f.notices(),[],'a client may revalidate before another scheduler tick');
 await f.poll();
 assert.equal((await f.rule(rule.id)).nextDue,instant('10:45:00'));
 f.at('10:45:00');await f.poll();
 const moved=await currentReminder(f,next.id,'10:45:00','改期后的工坊');
 assert.notEqual(moved.eligibleAt,prior.eligibleAt);
 assert.equal((await f.feed()).filter(item=>item.state==='open').length,1);
 f.at('10:46:00');await f.sync('3','11:00:00',{status:'cancelled'});
 assert.deepEqual(await f.notices(),[]);
 await f.restart();await f.poll();
 assert.equal((await f.rule(rule.id)).nextDue,null);
 assert.deepEqual(await f.notices(),[]);
 assert.ok(!(await f.feed()).some(item=>item.state==='open'));
});

for(const change of ['cancel','tombstone','pause source','pause rule'] as const){
 test('event clock | '+change+' before due clears the pending time without waking a model',async t=>{
  const f=await calendarFixture(t);
  await f.sync('1');const rule=await f.schedule();
  f.at('08:44:00');
  if(change==='cancel')await f.sync('2','09:00:00',{status:'cancelled'});
  if(change==='tombstone')await f.sync('2','09:00:00',{deleted:true});
  if(change==='pause source')await f.api('PATCH','/api/sources/'+calendarSource,{enabled:false});
  if(change==='pause rule')await f.api('POST',routinePath+'/'+rule.id,{expectedRevision:rule.revision,enabled:false});
  f.at('08:45:00');await f.poll();
  assert.deepEqual(await f.notices(),[]);
  assert.deepEqual(await f.feed(),[]);
  await f.noPreparation();
  assert.equal((await f.rule(rule.id)).nextDue,null,'Goals must not keep displaying a stale nextDue');
 });
}

test('event clock | quiet hours delay only a still-useful alert, preserve the card and honor a timed deferral and opt-out',async t=>{
 const f=await calendarFixture(t),source=await f.sync('1');
 await f.preferences({quietHours:{start:'22:00',end:'08:50'},minIntervalMinutes:1});
 await f.schedule();
 f.at('08:45:00');await f.poll();
 assert.deepEqual(await f.notices(),[]);
 const cards=await f.feed();
 assert.equal(cards.length,1,'quiet hours govern interruption, not preparation');
 f.at('08:50:00');
 const event=await currentReminder(f,source.id,'08:50:00');
 assert.equal(event.id,cards[0].id);
 await f.feedback(event,'later',instant('08:54:00'));
 assert.deepEqual(await f.notices(),[]);
 f.at('08:54:00');
 const later=await currentReminder(f,source.id,'08:54:00');
 assert.equal(later.id,event.id);
 await f.feedback(later,'never_remind');
 assert.deepEqual(await f.notices(),[]);
 f.at('08:55:00');await f.sync('2','09:30:00');
 f.at('09:15:00');await f.poll();
 assert.deepEqual(await f.notices(),[],'a move must not defeat an opt-out for the same event');
});

test('event clock | quiet hours ending after start cannot resurrect a pre-event alert',async t=>{
 const f=await calendarFixture(t);
 await f.sync('1');await f.schedule();await f.preferences({quietHours:{start:'22:00',end:'09:05'}});
 f.at('08:45:00');await f.poll();
 assert.equal((await f.feed()).length,1);
 assert.deepEqual(await f.notices(),[]);
 f.at('09:05:00');
 assert.deepEqual(await f.notices(),[],'expiry must also hold between polls');
});
