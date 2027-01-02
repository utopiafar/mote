import assert from 'node:assert/strict';
import test from 'node:test';
import type {Commitment} from '@mote/shared';
import {sha256} from '../src/evidence-store.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {activity,followupFixture,mailbox,obligation,offer,proof} from './fixtures/proactive-followup.js';

test('first-person offers stay actionable alongside a dated update and a promise awaiting confirmation',async t=>{
 const roster='我想核对方案里的负责人。',move='周五 14:00 的试课改到北楼 202 室。',kit='周五试课请自带围裙和手套。';
 const promise='我答应周五前把试课尺寸表交给小余。';
 const f=await followupFixture(t,context=>({
  cards:[
   offer(proof(context,roster),{title:'我来核对负责人',body:'可以列出方案里的负责人供你核对。',reason:'方案需要复核。'}),
   offer(proof(context,kit),{title:'我可以帮你准备周五试课清单',body:'可以整理随身物品清单。',reason:'来信列出自备物品。'}),
  ],
  activities:[activity('周五试课改到北楼','新教室在北楼 202 室。',proof(context,move))],
  commitments:[obligation(proof(context,promise),'周五前给小余交尺寸表')],
 }));
 const note=await f.note(roster),mail=await f.mail(move+kit),pledge=await f.note(promise);
 await f.review(note.id,mail.id,pledge.id);
 const {mine}=await f.ideas();
 assert.equal(mine.length,2);
 const cards=await Promise.all(mine.map(item=>f.detail(item.id)));
 for(const quote of [roster,kit])assert.ok(cards.some(card=>card.taskScope&&card.evidence.some((e:{quote:string})=>e.quote===quote)));
 assert.ok((await f.feed()).some(card=>card.kind==='activity'&&card.evidence.some(e=>e.quote===move)));
 const goals=(await f.goals()).flatMap(group=>group.unconfirmed);
 assert.equal(goals.length,1);
 assert.equal(goals[0].due,undefined,'mentioning Friday does not authorize a deadline');
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

async function planRevisions(f:Awaited<ReturnType<typeof followupFixture>>){
 const {files,processing}=f.node,sourceId='generated-plans',config=processing.view();
 const settings={...config.settings,enabled:true,summarize:false};
 await processing.save({revision:config.revision,settings,policy:fixtureFilePolicy(settings,processing.runtime.registry)});
 await f.api('POST','/api/sources',{id:sourceId,name:'Generated plans',kind:'local-files',deviceId:'generated-mac',platform:'macos',retention:'archive'});
 let revision=0;
 const upload=async(text:string)=>{
  const bytes=Buffer.from(text),previousRevision=revision?String(revision):null;
  const {uploadId}=await files.begin({sourceId,previousRevision,relativePath:'plan.txt',sizeBytes:bytes.length,sha256:sha256(bytes),
   item:{externalId:'plan.txt',revision:String(++revision),observedAt:new Date().toISOString(),title:'Generated plan',
    kind:'file',layer:'original',mimeType:'text/plain',text:'',deleted:false}},()=>{});
  await files.part(uploadId,0,bytes,()=>{});
  const file=await files.commit(uploadId,()=>{});
  await processing.tick();await f.node.materialOrganizer.tick(100);await f.node.assistantChanges.tick();
  return file;
 };
 await upload('青铜工坊试课方案初稿。');
 return upload;
}

for(const source of ['email','revised document'])test('an unmet requirement in a multi-line '+source+' alerts until the owner is named',async t=>{
 const rule='所有试课方案必须指定负责人。',missing='负责人尚未指定。',assigned='试课负责人是小余。';
 const f=await followupFixture(t,context=>{
  if(context.originals.some(e=>e.quote.includes(assigned))){
   const {id}=context.cards[0];
   return {cards:[offer(proof(context,assigned),{action:'resolve',cardId:id,relatedCardIds:[id],
    title:'试课负责人确定',body:assigned,reason:'新版本明确人选。'})]};
  }
  const span=proof(context,missing);
  return {cards:[offer(span,{title:'我可以核对负责人',body:'可以按要求列出方案的缺项。',reason:'试课方案缺少负责人。',
   evidence:[proof(context,rule),span]})]};
 },undefined,source==='revised document'?30_000:undefined);
 const note=await f.note(rule),capture=source==='email'?f.mail:await planRevisions(f);
 const draft=await capture('青铜工坊试课方案第二版\n'+missing+'\n课程内容不变。');
 await f.review(note.id,draft.id);
 const [idea]=(await f.ideas()).mine;
 assert.ok(idea);
 const alerts=await f.notices();
 const card=await f.detail(idea.id);
 for(const quote of [rule,missing])assert.ok(card.evidence.some((e:{quote:string})=>e.quote===quote));
 if(source==='email')assert.deepEqual(await f.notices({kind:'selection',sourceIds:[mailbox]}),[],'the rule is outside the mailbox');
 await f.review((await capture(assigned)).id);
 assert.equal((await f.detail(idea.id)).state,'resolved');
 assert.deepEqual(await f.notices(),[]);
 assert.deepEqual(alerts.map((item:{id:string})=>item.id),[idea.id]);
 await f.noEffects();
});

test('an owner assignment closes only the matching project even when both requests name the same role',async t=>{
 const a='Project A: Name an owner.',b='Project B: Name an owner.',report='Project B: Alex is the owner.';
 let pending:Commitment[]=[];
 const f=await followupFixture(t,context=>{
  if(!pending.length)return {commitments:[obligation(proof(context,a),'Assign an owner for A'),obligation(proof(context,b),'Assign an owner for B')]};
  // The model proposes the very same evidence for both goals.
  return {commitments:pending.map(({id})=>({commitmentId:id,kind:'progress',occurredAt:null,direction:'mine',
   summary:'Alex is the owner.',changes:{status:'completed'},evidence:[proof(context,report)]}))};
 });
 const first=await f.note(a),second=await f.note(b);
 await f.review(first.id,second.id);
 pending=await f.commitments();
 const project=(quote:string)=>{
  const item=pending.find(item=>item.timeline.some(event=>event.evidence.some(e=>e.quote===quote)));
  assert.ok(item,quote);
  return item.id;
 };
 const projectA=project(a),projectB=project(b);
 assert.notEqual(projectA,projectB);
 await f.review((await f.note(report)).id);
 const current:Commitment[]=await f.commitments();
 assert.equal(current.find(item=>item.id===projectB)?.status,'completed');
 assert.equal(current.find(item=>item.id===projectA)?.status,'pending_confirmation');
 assert.deepEqual((await f.goals()).flatMap(group=>group.unconfirmed.map(item=>item.id)),[projectA]);
 await f.noEffects();
});

test('a second pass using another passage from the same mail retains the location update and the joint promise once each',async t=>{
 const move='双人试课改到北楼。',request='请把尺寸表交给小余。',promise='我答应给小余交尺寸表。';
 const f=await followupFixture(t,(context,round)=>{
  const goal=obligation(proof(context,promise),'给小余交尺寸表');
  goal.evidence.push(proof(context,request));
  if(round===1)return {activities:[activity('试课地点变更',move,proof(context,move))]};
  return {commitments:[goal]};
 });
 const mail=await f.mail(move+request),note=await f.note(promise);
 await f.review(mail.id,note.id);
 await f.poll();
 const [entry]:Commitment[]=await f.commitments();
 assert.ok(entry);
 assert.deepEqual((await f.goals()).flatMap(group=>group.unconfirmed.map(item=>item.id)),[entry.id]);
 assert.deepEqual(entry.timeline.flatMap(event=>event.evidence.map(e=>e.quote)).sort(),[promise,request].sort());
 assert.equal((await f.feed()).filter(card=>card.kind==='activity'&&card.evidence.some(e=>e.quote===move)).length,1);
 await f.noEffects();
});

test('a Feed update can summarize a completed room change and keep the original notice',async t=>{
 const move='因场地维修，周五下午的试课已经改到了北楼 202 室。';
 const f=await followupFixture(t,context=>({activities:[activity('周五试课已改到北楼 202 室','原场地维修。',proof(context,move))]}));
 await f.review((await f.mail(move)).id);
 const card=(await f.feed()).find(item=>item.kind==='activity'&&item.evidence.some(e=>e.quote===move));
 assert.ok(card);
 assert.match(card.title,/北楼.*202/);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('a supported resolution withdraws the original alert even when the title summarizes the new state',async t=>{
 const rule='所有试课方案必须指定负责人。',missing='负责人尚未指定。',assigned='试课负责人是小余。';
 const f=await followupFixture(t,context=>{
  if(context.originals.some(e=>e.quote.includes(assigned))){
   const {id}=context.cards[0];
   return {cards:[offer(proof(context,assigned),{action:'resolve',cardId:id,relatedCardIds:[id],
    title:'试课负责人已确定',body:assigned,reason:'来信明确了人选。'})]};
  }
  const span=proof(context,missing);
  return {cards:[offer(span,{title:'我来核对负责人',body:'可以列出方案的缺项。',reason:missing,evidence:[proof(context,rule),span]})]};
 });
 await f.review((await f.note(rule)).id,(await f.mail(missing)).id);
 const [alert]=await f.notices();
 assert.ok(alert);
 await f.review((await f.mail(assigned)).id);
 assert.deepEqual(await f.notices(),[]);
 const card=await f.detail(alert.id);
 assert.equal(card.state,'resolved');
 assert.ok(card.evidence.some((e:{quote:string})=>e.quote===assigned));
 await f.noEffects();
});

test('both offers are actionable but only the unmet requirement warrants an alert',async t=>{
 const rule='所有试课方案必须指定负责人。',missing='负责人尚未指定。',kit='试课请自带围裙。';
 const f=await followupFixture(t,context=>{
  const span=proof(context,missing);
  return {cards:[
   offer(span,{title:'帮你核对负责人',body:'可以列出方案的缺项。',reason:missing,evidence:[proof(context,rule),span]}),
   offer(proof(context,kit),{title:'为你准备试课清单',body:'可以整理随身物品。',reason:kit}),
  ]};
 });
 await f.review((await f.note(rule)).id,(await f.mail(missing+'\n'+kit)).id);
 const cards=await Promise.all((await f.ideas()).mine.map(item=>f.detail(item.id)));
 const byQuote=(quote:string)=>cards.find(card=>card.evidence.some((e:{quote:string})=>e.quote===quote));
 const owner=byQuote(missing),supplies=byQuote(kit);
 assert.ok(owner?.taskScope&&supplies?.taskScope);
 assert.notEqual(owner.id,supplies.id);
 assert.deepEqual((await f.notices()).map((n:{id:string})=>n.id),[owner.id]);
 await f.noEffects();
});
