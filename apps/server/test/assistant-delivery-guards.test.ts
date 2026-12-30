import assert from 'node:assert/strict';
import test from 'node:test';
import {calendarFixture,calendarSource,instant,reminderPath,scheduledRule,scoped} from './fixtures/proactive-calendar.js';
import {currentOwnerCalendarFixture} from './fixtures/current-owner-calendar.js';

test('a stale reader cannot silently set an alert for a different revision',async t=>{
 const f=await calendarFixture(t),prior=await f.sync('1'),latest=await f.sync('2','10:00:00');
 const request={...scheduledRule(),delivery:'reminder'};
 const stale=await f.request('POST',reminderPath,{...request,expectedCaptureId:prior.id});
 assert.equal(stale.statusCode,409,stale.body);
 const rule=await f.api('POST',reminderPath,{...request,expectedCaptureId:latest.id});
 assert.equal(rule.nextDue,instant('09:45:00'));
 assert.equal(rule.delivery,'reminder');
 await f.noPreparation();
});

test('concurrent polls share a card, clipping at event start preserves the frequency limit, refusal pauses the rule',async t=>{
 const f=await calendarFixture(t);
 await f.sync('1');
 const rule=await f.schedule();
 f.at('08:45:01');
 const routines=f.node.assistantRoutines;
 assert.equal((await Promise.all([routines.tick(),routines.tick()])).reduce((n,value)=>n+value,0),1);
 const {items}=await f.api('GET','/api/assistant-notifications?'+scoped());
 assert.equal(items.length,1);
 assert.equal(items[0].expiresAt,instant('09:00:00'));
 assert.equal(items[0].minIntervalMinutes,60);
 assert.deepEqual((await f.feed()).map(item=>item.id),[items[0].id]);
 const stale=await f.request('POST','/api/assistant-cards/'+items[0].id+'/feedback?'+scoped(),
  {action:'never_remind',expectedRevision:items[0].revision+1});
 assert.equal(stale.statusCode,409,stale.body);
 assert.equal((await f.rule(rule.id)).enabled,true);
 await f.feedback(items[0],'never_remind');
 await f.restart();
 assert.equal((await f.rule(rule.id)).enabled,false);
 await f.noPreparation();
});

test('restoring a source cannot replay the missed window while the event is still ahead',async t=>{
 const f=await calendarFixture(t);
 await f.sync('1');
 const rule=await f.schedule(),path='/api/sources/'+calendarSource;
 await f.api('PATCH',path,{enabled:false});
 await f.poll();
 f.at('08:48:00');
 await f.api('PATCH',path,{enabled:true});
 await f.poll();
 assert.equal((await f.rule(rule.id)).nextDue,null);
 assert.deepEqual(await f.notices(),[]);
 await f.sync('2','10:00:00');
 await f.poll();
 assert.equal((await f.rule(rule.id)).nextDue,instant('09:45:00'));
 await f.noPreparation();
});

test('a writable calendar does not replace ordinary conversation about an interval',async t=>{
 const answer='The two times are one hour apart.';
 const f=await currentOwnerCalendarFixture(t,()=>({answer,citationIds:[],draft:null}));
 const {message}=await f.post('In Generated owner calendar, how far apart are 15:00 and 16:00 UTC?');
 const turn=await f.settled(message.id);
 assert.equal(turn.result?.answer,answer);
 assert.equal(turn.result?.currentAction,undefined);
 assert.equal(f.calls.length,0);
 assert.deepEqual(await f.node.actions.list(),[]);
});
