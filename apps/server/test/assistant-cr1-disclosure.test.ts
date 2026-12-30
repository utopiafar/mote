import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {TaskRecords} from '../src/task-records.js';
import {gate,until} from './fixtures/current-owner-instruction.js';
import {activity,followupFixture,mailbox,obligation,proof,scoped} from './fixtures/proactive-followup.js';

const mailOnly={kind:'selection' as const,sourceIds:[mailbox]};
const news='双人试课改到北楼，需要自带围裙。';
const promise='我答应给小余交尺寸表。';
const headline='试课地点变更';
const goal='给小余交尺寸表';

test('CR1.1 control | a review of mail alone reaches the mailbox feed and original reader',async t=>{
 const f=await followupFixture(t,context=>({activities:[activity(headline,news,proof(context,news))]}));
 const mail=await f.mail(news);
 await f.review(mail.id);
 const rows=await f.feed(mailOnly);
 assert.equal(rows.length,1);
 const detail=await f.detail(rows[0].id,mailOnly);
 assert.ok(detail.evidence.some((span:{quote:string})=>span.quote===news));
 assert.ok(detail.evidenceDependencies.ids.includes(mail.id));
 await f.noEffects();
});

for(const source of ['note','memory'] as const){
 test('CR1.1 | an uncited private '+source+' cannot escape into mail or survive withdrawal',async t=>{
  const marker='杏色-'+randomUUID();
  const text=promise+'青铜工坊的个人取件码是'+marker+'。';
  let remembered:string|undefined,mixed=false;
  const f=await followupFixture(t,context=>{
   if(!context.originals.some(span=>span.quote.includes(news)))return {};
   const mail=proof(context,news);
   const disclosed=source==='memory'?context.memories.some(m=>m.id===remembered&&m.statement.includes(marker)):
    context.originals.some(span=>span.quote.includes(text));
   if(!disclosed)return {activities:[activity(headline,news,mail)]};
   mixed=true;
   // Both roots are reviewed. The activity deliberately omits the private citation.
   return {activities:[activity(headline,'改到北楼了，取件码是'+marker+'。',mail)],
    commitments:source==='note'?[obligation(proof(context,promise),goal)]:[]};
  });
  const privateNote=await f.note(text);
  if(source==='memory'){
   await f.review(privateNote.id);
   remembered=(await f.remember(privateNote)).id;
  }
  const mail=await f.mail(news);
  await f.review(mail.id,...(source==='note'?[privateNote.id]:[]));
  if(!mixed){
   // An isolated, mail-only interpretation also satisfies the privacy boundary.
   assert.ok((await f.feed(mailOnly)).some(card=>card.evidence.some(span=>span.quote===news)));
   assert.ok(f.contexts.filter(c=>JSON.stringify(c).includes(news)).every(c=>!JSON.stringify(c).includes(marker)));
   t.diagnostic('Mail was reviewed without disclosing the private marker.');
  }
  const cards=await f.feed();
  const exposures:string[]=[];
  const check=(surface:string,value:unknown)=>{if(JSON.stringify(value).includes(marker))exposures.push(surface);};
  const inspect=async(withdrawn:boolean)=>{
   const scope=withdrawn?undefined:mailOnly,label=withdrawn?'after deletion':'mail only';
   check(label+' feed',await f.feed(scope));
   for(const card of cards){
    const path='/api/assistant-cards/'+card.id;
    for(const part of ['','/history']){
     const response=await f.request('GET',path+part+'?'+scoped(scope));
     assert.ok([200,404].includes(response.statusCode),response.body);
     check(label+(part||' detail'),response.json());
    }
   }
  };
  await inspect(false);
  await f.api('DELETE','/api/notes/'+privateNote.id);
  await inspect(true);
  await f.noEffects();
  assert.deepEqual(exposures,[],'a valid citation to mail cannot declassify other disclosed inputs');
 });
}

for(const repair of ['both','promise only','empty','explicitly quiet mail'] as const){
 test('CR1.10 | a partial review followed by '+repair+' preserves supported independent findings',async t=>{
  const f=await followupFixture(t,(context,round)=>{
   const note=obligation(proof(context,promise),goal);
   if(repair==='empty'&&round>2)return {commitments:[note]};
   const mail=activity(headline,news,proof(context,news));
   if(round===1)return {activities:[mail]};
   if(repair==='empty')return {};
   if(repair==='explicitly quiet mail'){
    const material=(context.materials as {ref:string;origin:{sourceId:string}}[]).find(item=>item.origin.sourceId===mailbox);
    assert.ok(material);
    return {quietRefs:[material.ref],commitments:[note]};
   }
   return {activities:repair==='both'?[mail]:[],commitments:[note]};
  });
  const mail=await f.mail(news),note=await f.note(promise);
  if(repair==='empty')await f.review(mail.id);
  else await f.review(mail.id,note.id);
  assert.equal(f.contexts[0].materials.length,2);
  await f.poll();
  const updates=(await f.feed()).filter(card=>card.evidence.some(span=>span.quote===news));
  const promises=(await f.goals()).flatMap(group=>group.unconfirmed);
  if(repair==='empty'){
   const {followupStatus}=await f.api('GET','/api/assistant-cards?'+scoped());
   const pending=Boolean(followupStatus?.pendingCount||followupStatus?.blockedCount);
   assert.deepEqual({mail:updates.length,note:pending||promises.length===1},{mail:1,note:true},
    'the first finding must survive and the unchecked note must not disappear as successful work');
  }else assert.equal(promises.length,1);
  if(promises.length){
   const [item]=await f.commitments();
   assert.ok(item.timeline.some((event:{evidence:{quote:string}[]})=>event.evidence.some(span=>span.quote===promise)));
  }
  assert.equal(updates.length,repair==='explicitly quiet mail'?0:1,
   'omission does not retract an earlier supported update, and a complete retry must not duplicate it');
  await f.noEffects();
 });
}

test('CR1.10 | withdrawing mail during the second pass fences the first answer too',async t=>{
 const held=gate();
 const f=await followupFixture(t,async(context,round)=>{
  if(round===1)return {activities:[activity(headline,news,proof(context,news))]};
  const item=obligation(proof(context,promise),goal);
  await held.promise;
  return {commitments:[item]};
 });
 const mail=await f.mail(news),note=await f.note(promise),work=await f.ready();
 for(const id of [mail.id,note.id])assert.ok(work.some(change=>change.input.captureId===id));
 let batch:string;
 try{
  await f.poll();
  await until(()=>f.contexts.length>1,'repair with both grants');
  const records=await new TaskRecords(f.node.store).page({limit:100});
  batch=records.items.find(task=>task.kind==='batch')!.id;
  await f.authorize('exclude',[mailbox]);
 }finally{held.release();}
 await until(async()=>(await f.node.batchProcessing.progress(batch)).items.some(item=>
  item.state==='waiting'&&item.error==='background_model_authorization_required'),'fresh authorization needed');
 await f.poll();
 assert.deepEqual(await f.feed(),[]);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});
