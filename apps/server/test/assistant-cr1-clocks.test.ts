import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {all,calendarFixture,calendarSource,instant,reminderPath,scoped,selection} from './fixtures/proactive-calendar.js';

for(const phase of ['before due','unseen','quiet','shown','read','later'] as const){
 test('CR1.5 | same start, corrected room | '+phase,async t=>{
  const f=await calendarFixture(t);
  if(phase==='quiet'||phase==='later')await f.preferences({timeZone:'Asia/Shanghai',minIntervalMinutes:5,
   quietHours:phase==='quiet'?{start:'08:00',end:'08:50'}:null});
  const old=await f.sync('1');
  await f.schedule();
  const delivered=['shown','read','later'].includes(phase);
  if(phase!=='before due'){
   f.at('08:45:00');await f.poll();
   if(phase==='quiet')assert.deepEqual(await f.notices(),[]);
  }
  const first=delivered?(await f.notices())[0]:undefined;
  if(delivered)assert.ok(first);
  if(phase==='read')await f.feedback(first!,'read');
  if(phase==='later')await f.feedback(first!,'later',instant('08:54:00'));
  f.at(phase==='before due'?'08:44:00':'08:46:00');
  const room='Generated studio B',fresh=await f.sync('2','09:00:00',{title:room});
  assert.notEqual(old.id,fresh.id);
  await f.poll();
  if(phase==='later'||phase==='quiet')assert.deepEqual(await f.notices(),[]);
  const due=phase==='later'?'08:54:00':phase==='quiet'?'08:50:00':'08:45:00';
  f.at(due==='08:45:00'?'08:47:00':due);await f.poll();
  const alerts=await f.notices(),feed=await f.feed();
  assert.equal(feed.length,1,'one current reminder for the same occurrence');
  const id=feed[0].id,detail=await f.api('GET','/api/assistant-cards/'+id+'?'+scoped());
  if(first)assert.equal(id,first.id);
  assert.deepEqual(detail.evidenceDependencies.ids,[fresh.id]);
  assert.ok(detail.title.includes(room));
  assert.equal(Boolean(detail.readAt),phase==='read');
  assert.deepEqual(alerts.map(a=>[a.id,a.eligibleAt]),phase==='read'?[]:[[id,instant(due)]]);
  if(alerts.length)assert.ok(alerts[0].title.includes(room));
  await f.noPreparation();
 });
}

test('CR1.6 control | continuously authorized across a delayed poll and restart',async t=>{
 const f=await calendarFixture(t);
 await f.sync('1');await f.schedule();
 f.at('08:45:05');await f.restart();await f.poll();
 assert.deepEqual((await f.notices()).map(n=>n.eligibleAt),[instant('08:45:00')]);
});

for(const restore of ['08:44:59','08:45:02'] as const){
 for(const polls of [0,1,2]){
  test('CR1.6 | restore at '+restore+' with '+polls+' polls while disabled',async t=>{
   const f=await calendarFixture(t),path='/api/sources/'+calendarSource;
   await f.sync('1');const rule=await f.schedule();
   f.at('08:44:50');await f.api('PATCH',path,{enabled:false});
   for(let n=0;n<polls;n++)await f.poll();
   if(polls===2)await f.restart();
   f.at(restore);await f.api('PATCH',path,{enabled:true});
   f.at('08:45:05');await f.poll();await f.poll();
   const active=restore==='08:44:59';
   assert.deepEqual((await f.notices()).map(n=>n.eligibleAt),active?[instant('08:45:00')]:[]);
   assert.equal((await f.feed()).length,Number(active));
   assert.equal((await f.rule(rule.id)).nextDue,null);
   await f.noPreparation();
  });
 }
}

for(const type of ['pause','archive','edit'] as const){
 test('CR1.12 | a matter change reaches cached and conditional readers | '+type,async t=>{
  const f=await calendarFixture(t),path='/api/assistant/matter-commands',goal='Generated kiln check';
  const matter=await f.api('POST',path,{type:'create',requestId:randomUUID(),goal,scope:all});
  await f.api('POST',reminderPath,{delivery:'reminder',requestId:randomUUID(),goal,scope:all,matterId:matter.id,
   timeZone:'Asia/Shanghai',trigger:{kind:'daily',localTime:'08:45'}});
  f.at('08:45:01');await f.poll();
  const [notice]=await f.notices();assert.ok(notice);
  const url='/api/assistant-cards?'+scoped()+'&kinds=briefing&window=today&tz=Asia%2FShanghai';
  const detail='/api/assistant-cards/'+notice.id+'?'+scoped();
  const warm=await f.request('GET',url),etag=warm.headers.etag;
  assert.equal(warm.statusCode,200,warm.body);
  assert.equal(warm.json().items[0].id,notice.id);
  assert.ok(typeof etag==='string'&&etag);
  const conditional=()=>f.node.app.inject({method:'GET',url,headers:{
   authorization:'Bearer generated-calendar-reminders','if-none-match':etag}});
  assert.equal((await conditional()).statusCode,304);
  const command={type,matterId:matter.id,expectedRevision:matter.revision,...(type==='edit'?{scope:selection}:{})};
  const [changed]=await Promise.all([f.api('POST',path,command),f.request('GET',url)]);
  // The overlapping read can linearize on either side. Every subsequent one must agree.
  const cached=await conditional(),hot=await f.api('GET',url),cold=await f.api('GET',url+'&limit=7');
  assert.deepEqual(await f.notices(),[]);
  assert.equal((await f.request('GET',detail)).statusCode,404);
  assert.deepEqual(cold.items,[]);
  if(type==='pause'){
   await f.api('POST',path,{type:'resume',matterId:matter.id,expectedRevision:changed.revision});
   assert.deepEqual((await f.api('GET',url)).items,(await f.api('GET',url+'&limit=8')).items);
  }
  assert.deepEqual({status:cached.statusCode,items:hot.items},{status:200,items:[]});
  assert.deepEqual(cached.json().items,[]);
 });
}
