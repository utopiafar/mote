import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {ideasViewSchema} from '@mote/shared';
import {all,calendarFixture,instant,reminderPath,scoped} from './fixtures/proactive-calendar.js';

type Session=Awaited<ReturnType<typeof calendarFixture>>;
type Head={id:string;revision:number};
const path=(card:Head,action='')=>'/api/assistant-cards/'+card.id+action+'?'+scoped();
const later=(f:Session,card:Head,until:string,remind=true)=>f.request('POST',path(card,'/feedback'),
 {action:'later',expectedRevision:card.revision,until,...(remind?{remind}:{})});

// Only the quiet idea is seeded through the same domain publisher as Followup.
// All owner decisions and all delivery observations use the HTTP surface.
async function idea(f:Session,mobile=false){
 const evidence=randomUUID(),id=randomUUID();
 const text=mobile?'Generated evidence in a third-party post':'Generated pottery project '+id;
 await f.node.store.ingest({id:evidence,deviceId:'generated-reader',deviceName:'Generated',platform:mobile?'android':'import',
  source:mobile?'screen':'note',capturedAt:new Date().toISOString(),durationMs:0,ocrText:text});
 const saved=await f.node.featureServices.assistantCards.publish({id,kind:'suggestion',matterId:null,version:'v1',state:'open',
  title:mobile?'Reading a post':'Review the pottery project',body:text,evidence:[{id:evidence,quote:text}],
  evidenceDependencies:{version:1,complete:true,ids:[evidence]}},undefined,all,()=>{});
 assert.equal(saved.track,mobile?'browsing':'main');
 const ideas=ideasViewSchema.parse(await f.api('GET','/api/assistant/ideas?'+scoped()+'&refresh=1'));
 assert.ok(ideas.mine.some(item=>item.id===id&&(mobile||item.actions.includes('later'))));
 assert.deepEqual(await f.notices(),[]);
 return saved;
}

for(const read of [false,true]){
 test('CR1.7 | rearming an Idea preserves the first slot'+(read?' after read':''),async t=>{
  const f=await calendarFixture(t);
  f.at('09:00:00');
  const a=await idea(f);
  await f.api('POST',reminderPath,{requestId:randomUUID(),delivery:'reminder',goal:'Generated independent check',
   scope:all,timeZone:'Asia/Shanghai',trigger:{kind:'daily',localTime:'10:30'}});
  assert.equal((await later(f,a,instant('10:00:00'))).statusCode,200);
  f.at('10:00:00');
  const [first]=await f.notices();
  assert.equal(first.id,a.id);assert.equal(first.eligibleAt,instant('10:00:00'));
  const current=read?await f.feedback(first,'read'):first;
  f.at('10:05:00');
  assert.equal((await later(f,current,instant('11:05:00'))).statusCode,200);
  f.at('10:30:00');await f.poll();
  assert.equal((await f.feed()).filter(item=>item.kind==='briefing').length,1,'B is really due');
  const during=await f.notices();
  f.at('11:05:00');
  assert.deepEqual([during,(await f.notices()).map(n=>[n.id,n.eligibleAt])],[[],[[a.id,instant('11:05:00')]]]);
 });
}

for(const mode of ['quiet later','explicit','mobile'] as const){
 test('CR1.8 | '+mode+' | an accepted alarm must be reachable',async t=>{
  const f=await calendarFixture(t),a=await idea(f,mode==='mobile');
  const response=await later(f,a,instant('08:00:00'),mode!=='quiet later');
  if(mode==='mobile'&&[400,409,422].includes(response.statusCode)){
   assert.equal((await f.api('GET',path(a))).revision,a.revision,'a refusal cannot consume the decision');
   return;
  }
  assert.equal(response.statusCode,200,response.body);
  assert.deepEqual(await f.notices(),[]);
  f.at('08:00:00');
  assert.deepEqual((await f.notices()).map(n=>n.id),mode==='quiet later'?[]:[a.id]);
 });
}

for(const mode of ['armed','withdrawn','concurrent'] as const){
 test('CR1.8 | archive sweep crossing a pending alarm | '+mode,async t=>{
  const f=await calendarFixture(t),a=await idea(f),idle=await idea(f);
  const age=Date.now()+30*86_400_000,due=age+30*60_000;
  const sweep=()=>f.node.featureServices.assistantCards.autoArchiveExpired({maxAgeDays:30,timeZone:'UTC'});
  t.mock.timers.setTime(mode==='concurrent'?age+1:age-30*60_000);
  const write=later(f,a,new Date(due).toISOString());
  const response=mode==='concurrent'?(await Promise.all([write,sweep()]))[0]:await write;
  if(mode==='withdrawn'){
   assert.equal(response.statusCode,200,response.body);
   await f.api('POST',path(a,'/feedback'),{action:'correct',expectedRevision:response.json().revision,
    note:'The review is no longer needed. Withdraw my pending reminder.'});
  }
  if(mode!=='concurrent'){
   t.mock.timers.setTime(age+1);await sweep();
  }
  assert.equal((await f.api('GET',path(idle))).state,'resolved');
  const accepted=response.statusCode===200;
  if(!accepted)assert.ok(mode==='concurrent'&&response.statusCode===409,response.body);
  const pending=accepted&&mode!=='withdrawn';
  const {state}=await f.api('GET',path(a));
  t.mock.timers.setTime(due);
  assert.deepEqual([state,(await f.notices()).map(n=>n.id)],pending?['open',[a.id]]:['resolved',[]]);
 });
}
