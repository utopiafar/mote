import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {TaskRecords} from '../src/task-records.js';
import {activity,followupFixture,mailbox,obligation,offer,proof,scoped} from './fixtures/proactive-followup.js';
import {currentInstructionFixture,gate,until} from './fixtures/current-owner-instruction.js';

const plan='今晚打算报名青铜工坊，先核对材料费。';
const promise='我已经答应小余，周五把双人试课的尺寸表交给她。';
const goal='把双人试课的尺寸表交给小余';
const changed='双人试课改到北楼，需要自带围裙。';
const headline='双人试课改到北楼';
const summary='上课地点改到北楼，出门前可以把围裙放进包里。';

const observedAt=new Date().toISOString();
const archive='generated-studio-archive';
async function message(f:Pick<Awaited<ReturnType<typeof followupFixture>>,'node'>,text:string,kind:'upload'|'gmail'='upload'){
 await f.node.sources.register({id:archive,name:'Generated studio',kind,deviceId:'generated-studio',platform:'import',retention:'archive'});
 const put=()=>f.node.sources.upsert(archive,{externalId:'studio',revision:'1',observedAt,kind:'message',layer:'original',text});
 return {id:(await put()).id,repeat:put};
}

for(const via of ['upload','gmail','web','android','text import'] as const)test('same update and offer reach Feed and Ideas via '+via,async t=>{
 const text=changed+'\n'+plan;
 const f=await followupFixture(t,context=>({
  activities:[activity(headline,summary,proof(context,changed))],cards:[offer(proof(context,plan))],
 }));
 let id:string,at=observedAt;
 if(via==='web'||via==='android'){
  id=randomUUID();
  await f.api('POST','/api/notes',{id,text,capturedAt:at,deviceName:'Generated studio',deviceId:'generated-studio',
   ...(via==='web'?{client:'web',platform:'import'}:{platform:'android'})});
 }else if(via==='text import'){
  const created=await f.request('POST','/api/imports',{processing:'automatic',files:[{name:'studio.txt',dataBase64:Buffer.from(text).toString('base64')}]});
  assert.equal(created.statusCode,202,created.body);
  const job=await until(async()=>{
   const result=await f.node.imports.get(created.json().id);
   if(result.status==='awaiting_confirmation')return result.reviewGate?.decision==='confirmation'?result:undefined;
   return ['completed','failed','needs_configuration','cancelled','unsupported'].includes(result.status)?result:undefined;
  },'generated text import');
  assert.equal(job.status,'completed',job.error);
  assert.equal(job.reviewGate?.decision,'automatic');
  assert.equal(job.captureIds.length,1);
  id=job.captureIds[0];at=job.createdAt;
  assert.equal((await f.node.store.evidence([id]))[0]?.ocrText,text);
 }else{
  const saved=await message(f,text,via);
  id=saved.id;
  assert.equal((await saved.repeat()).duplicate,true);
 }
 await f.review(id);
 await f.poll();
 assert.equal(f.contexts.length,1);
 const feed=await f.feed(),ideas=await f.ideas();
 assert.deepEqual(feed.map(item=>[item.kind,item.title,item.activity?.at]),[['activity',headline,at]]);
 assert.ok(feed[0].evidenceDependencies.ids.includes(id)&&feed[0].evidence.some(span=>span.quote===changed));
 assert.equal(ideas.mine.length,1);
 const card=await f.detail(ideas.mine[0].id);
 assert.equal(card.kind,'suggestion');
 assert.ok(card.evidenceDependencies.ids.includes(id)&&card.evidence.some((span:{quote:string})=>span.quote===plan));
 const outside={kind:'selection' as const,evidenceIds:[]};
 assert.deepEqual(await f.feed(outside),[]);
 assert.deepEqual((await f.ideas(outside)).mine,[]);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('blocked upload appears in Feed and retries only while background access permits it',async t=>{
 const f=await followupFixture(t,context=>({cards:[offer(proof(context,plan))]}));
 const {id}=await message(f,plan),work=(await f.ready()).find(item=>item.input.captureId===id);
 assert.ok(work?.input.material);
 const status=async()=>(await f.api('GET','/api/assistant-cards?'+scoped())).followupStatus;
 const retry='/api/assistant/followup/retry-blocked';
 assert.deepEqual(await status(),{pendingCount:1,blockedCount:0,canRetry:false});
 await f.node.assistantChanges.defer(work.task.id);
 assert.deepEqual(await status(),{pendingCount:0,blockedCount:1,canRetry:true});
 await f.authorize('exclude',[archive]);
 assert.equal(await status(),undefined);
 assert.equal((await f.api('POST',retry)).retried,0);
 await f.authorize('off');
 await f.authorize('exclude',[]);
 await f.poll();
 assert.equal((await f.request('POST',retry)).statusCode,409);
 assert.equal(f.requests.length,0);
 await f.authorize('on');
 assert.equal((await f.api('POST',retry)).retried,1);
 assert.equal((await f.finished(work.task.id)).state,'succeeded');
 assert.equal((await f.ideas()).mine.length,1);
 assert.equal(await status(),undefined);
});

test('interruption | an exact quote about intent supports an offer, never a model-invented deadline',async t=>{
 const falseReason='今晚截止，逾期名额失效。';
 const f=await followupFixture(t,context=>({cards:[offer(proof(context,plan),{reminderReason:falseReason})]}));
 const note=await f.note(plan);
 await f.review(note.id);
 const ideas=await f.ideas();
 assert.equal(ideas.mine.length,1,'keep the useful preparation offer in Ideas');
 const card=await f.detail(ideas.mine[0].id);
 assert.equal(card.kind,'suggestion');
 assert.ok(card.evidence.some((span:{quote:string})=>span.quote===plan));
 assert.ok(card.evidenceDependencies.ids.includes(note.id));
 assert.equal(card.acceptedTaskId,null);
 assert.deepEqual(await f.commitments(),[]);
 await f.noEffects();
 assert.deepEqual(await f.notices(),[],'a proposed reason and a matching substring are insufficient authority');
 assert.equal(card.reminderReason,undefined);
 assert.ok(!JSON.stringify([ideas,card,await f.feed()]).includes(falseReason));
});

test('interruption | even an exact date copied from a personal plan is not a confirmed due date',async t=>{
 const at=new Date(Date.now()+3_600_000).toISOString();
 const intention='I might try to enrol at '+at+' if the fee works for me.';
 const f=await followupFixture(t,context=>({commitments:[obligation(proof(context,intention),'Enrol in the studio class',
  {status:'confirmed',deadline:{text:at,at}})]}));
 const note=await f.note(intention);
 await f.review(note.id);
 const commitments=await f.commitments();
 for(const item of commitments){
  assert.equal(item.status,'pending_confirmation');
  assert.equal(item.deadline,null,'do not turn a time mentioned in the evidence into a deadline');
 }
 for(const group of await f.goals()){
  assert.deepEqual(group.mine,[]);
  assert.ok(group.unconfirmed.every(item=>!item.due&&!item.dueState));
 }
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('control | an explicit promise reaches Goals with original evidence, owner follow is idempotent and rejection pauses it',async t=>{
 const f=await followupFixture(t,context=>({commitments:[obligation(proof(context,promise),goal)]}));
 const note=await f.note(promise);
 await f.review(note.id);
 const pending=(await f.goals()).flatMap(group=>group.unconfirmed);
 assert.equal(pending.length,1);
 const [item]=pending;
 assert.equal(item.title,goal);
 assert.equal(item.inferred,true);
 assert.equal(item.direction,'mine');
 assert.equal(item.due,undefined);
 assert.ok(item.actions.includes('reject')&&item.actions.includes('follow'));
 const [entry]=await f.commitments();
 assert.equal(entry.id,item.id);
 assert.equal(entry.timeline.length,1);
 assert.equal(entry.timeline[0].evidence[0].quote,promise);
 assert.ok(entry.evidenceDependencies.ids.includes(note.id));
 assert.deepEqual(await f.commitments({kind:'selection',evidenceIds:[]}),[]);
 assert.deepEqual(await f.notices(),[]);
 const path='/api/assistant/goals/'+item.id,command={expectedRevision:item.revision};
 const followed=await f.api('POST',path+'/follow',command);
 assert.ok(followed.followed);
 assert.deepEqual(await f.api('POST',path+'/follow',command),followed);
 const rule=()=>f.api('GET','/api/assistant/routines/'+followed.routineId+'?'+scoped());
 const active=await rule();
 assert.equal(active.enabled,true);
 assert.equal(active.scope.kind,'selection');
 assert.deepEqual(new Set(active.scope.evidenceIds),new Set(entry.evidenceDependencies.ids));
 await f.api('POST',path+'/action',{...command,kind:'commitment',action:'reject'});
 assert.equal((await rule()).enabled,false);
 assert.deepEqual((await f.goals()).flatMap(group=>group.unconfirmed),[]);
 await f.noEffects();
});

test('coverage | a valid mail update cannot silently settle a separate, unexamined promise in the same batch',async t=>{
 const f=await followupFixture(t,(context,round)=>{
  const mail=proof(context,changed),note=proof(context,promise);
  // The first output is valid and grounded but covers only the mail. A
  // bounded repair can account for both inputs before anything is published.
  return {activities:[activity(headline,summary,mail)],commitments:round===1?[]:[obligation(note,goal)]};
 });
 const mail=await f.mail(changed),note=await f.note(promise);
 await f.review(mail.id,note.id);
 assert.equal(f.contexts[0].materials.length,2,'one actual review with both new originals');
 assert.deepEqual((await f.feed()).map(item=>item.title),[headline]);
 assert.deepEqual((await f.goals()).flatMap(group=>group.unconfirmed.map(item=>item.title)),[goal]);
 assert.equal(f.contexts.length,2,'one bounded repair, no independent second Agent');
 const [entry]=await f.commitments();
 assert.equal(entry.timeline[0].evidence[0].quote,promise);
 assert.ok(entry.evidenceDependencies.ids.includes(note.id));
 assert.ok(!entry.evidenceDependencies.ids.includes(mail.id),'avoid cross-item disclosure');
 await f.poll();
 assert.equal((await f.commitments()).length,1);
 assert.equal((await f.feed()).length,1);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

for(const scenario of ['partial','explicitly quiet upload','previously quiet note'] as const)
test('semantic coverage | '+scenario+' with a product citing only the note',async t=>{
 const settled=scenario==='previously quiet note',quiet=scenario==='explicitly quiet upload';
 const product='报名计划尚待核对材料费。';
 let noteId:string;
 const f=await followupFixture(t,(context,round)=>{
  if(settled&&round===1){proof(context,plan);return {};}
  const materials=context.materials as {ref:string;changed:boolean;origin:{sourceId:string};products:{summary:string}[]}[];
  const upload=materials.find(item=>item.origin.sourceId===archive);
  assert.equal(materials.length,2);
  assert.ok(upload?.changed);
  assert.equal(materials.find(item=>item!==upload)?.changed,!settled);
  assert.ok(materials.every(item=>item.products.some(value=>value.summary===product)));
  // Cite the semantic product's exact capture span, never the note's
  // separate Material anchor. Only the former occurs in both views.
  const original=context.originals.find(span=>span.id===noteId&&span.quote===plan);
  assert.ok(original);
  const update=activity(headline,summary,proof(context,changed));
  return {cards:[offer(original)],activities:settled||round>1?[update]:[],quietRefs:quiet?[upload.ref]:[]};
 },({wire})=>{
  assert.ok(wire.includes(plan)&&!wire.includes(changed));
  return {summary:product,evidence:[{id:noteId,quote:plan}],events:[],memoryCandidates:[],actionCues:[]};
 });
 noteId=(await f.note(plan)).id;
 if(settled)await f.review(noteId);
 const upload=await message(f,changed);
 // Authored records aggregate separately. The workflow keeps its direct
 // input (upload) and its segment parent (note) in the persisted lineage.
 await f.node.store.archive.aggregate();
 const segment=(await f.node.store.archive.page()).items.find(item=>item.kind==='segment'&&item.members.includes(noteId));
 assert.ok(segment);
 assert.deepEqual(segment.members,[noteId]);
 const submitted=await f.request('POST','/api/processing/workflows',{steps:[{name:'mixed',processor:'mote.segment-understanding',
  inputs:[upload.id],config:{artifactId:segment.id}}]});
 assert.equal(submitted.statusCode,202,submitted.body);
 const job=submitted.json().mixed;
 await f.node.executor.drain([job]);
 assert.equal((await f.node.executor.get(job))?.state,'succeeded');
 assert.equal(f.preparations.length,1);
 await f.review(upload.id,...(settled?[]:[noteId]));
 await f.poll();
 assert.equal(f.contexts.length,quiet?1:2,'repair the co-claimed upload only when it lacks proof or an explicit quiet decision');
 assert.deepEqual((await f.feed()).map(row=>row.title),quiet?[]:[headline]);
 const ideas=(await f.ideas()).mine;
 assert.equal(ideas.length,settled?0:1,'a settled note cannot originate a new offer through the upload');
 if(!settled){
  const card=await f.detail(ideas[0].id);
  assert.deepEqual(card.evidence.map((span:{id:string})=>span.id),[noteId]);
  assert.ok(card.evidenceDependencies.ids.includes(upload.id),'retain the uncited disclosure dependency');
 }
 assert.deepEqual(await f.notices(),[]);
});

test('control | a review can be quiet without manufacturing work for an ordinary observation',async t=>{
 const observation='课室窗台上摆着一盆薄荷。';
 const f=await followupFixture(t,context=>{proof(context,observation);return {};});
 const note=await f.note(observation);
 await f.review(note.id);
 await f.poll();
 assert.equal(f.contexts.length,1);
 assert.deepEqual(await f.feed(),[]);
 assert.deepEqual((await f.ideas()).mine,[]);
 assert.deepEqual(await f.commitments(),[]);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

for(const via of ['mail','upload'])test('feedback | a renamed offer may not sidestep a refusal or suppress a separate change via '+via,async t=>{
 let declined:string;
 const f=await followupFixture(t,(context,round)=>{
  if(round===1)return {cards:[offer(proof(context,plan))]};
  const current=context.cards.find(card=>card.id===declined);
  assert.ok(current?.feedback.some(value=>value.action==='never_remind'));
  const evidence=proof(context,changed);
  return {cards:[offer(evidence,{title:'我可以核对这次申请的材料成本',relatedCardIds:[declined],reminderReason:'名额很紧。'})],
   activities:[activity(headline,summary,evidence)]};
 });
 const note=await f.note(plan);
 await f.review(note.id);
 const [idea]=(await f.ideas()).mine;
 assert.ok(idea);
 declined=idea.id;
 await f.api('POST','/api/assistant-cards/'+declined+'/feedback?'+scoped(),{action:'never_remind',expectedRevision:idea.revision});
 const update=via==='mail'?await f.mail(changed):await message(f,changed);
 await f.review(update.id);
 assert.deepEqual((await f.ideas()).mine,[]);
 assert.deepEqual((await f.feed()).map(item=>item.title),[headline]);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('quiet preparation | mail plus a recurring interest uses current Memory, links the originals and withdraws on deletion',async t=>{
 const earlier='青铜工坊是我一直想去的地方，偏好两人一起上课。';
 const again='又想起青铜工坊了，这次想和小余一起去。';
 const result='两人试课清单：和小余确认北楼路线，再各带一条围裙。';
 const f=await followupFixture(t,(context,round)=>{
  if(round===1){proof(context,earlier);return {};}
  return {activities:[activity('青铜工坊双人试课准备',result,proof(context,changed),proof(context,again),proof(context,earlier))]};
 });
 const old=await f.note(earlier);
 await f.review(old.id);
 const memory=await f.remember(old);
 const newMail=await f.mail(changed),newNote=await f.note(again);
 await f.review(newMail.id,newNote.id);
 assert.ok(f.contexts[1].memories.some(value=>value.id===memory.id&&value.statement.includes(earlier)));
 const cards=await f.feed();
 assert.equal(cards.length,1);
 const [item]=cards;
 assert.equal(item.kind,'activity');
 assert.equal(item.body,result);
 assert.deepEqual(new Set(item.evidence.map(value=>value.quote)),new Set([changed,again,earlier]));
 for(const id of [old.id,newMail.id,newNote.id,memory.id])assert.ok(item.evidenceDependencies.ids.includes(id),'missing dependency '+id);
 const mailOnly={kind:'selection' as const,sourceIds:[mailbox]};
 assert.deepEqual(await f.feed(mailOnly),[]);
 assert.equal((await f.request('GET','/api/assistant-cards/'+item.id+'?'+scoped(mailOnly))).statusCode,404);
 assert.deepEqual(await f.notices(),[]);
 assert.equal((await newMail.repeat()).duplicate,true);
 await f.ready();await f.poll();
 assert.equal(f.contexts.length,2);
 assert.deepEqual((await f.feed()).map(card=>card.id),[item.id]);
 await f.api('DELETE','/api/notes/'+old.id);
 assert.equal((await f.request('GET','/api/assistant-cards/'+item.id+'?'+scoped())).statusCode,404);
 assert.ok(!JSON.stringify(await f.feed()).includes(result));
 await f.noEffects();
});

test('backfill | an old project can support a durable offer without reviving an unmet requirement as an alert',async t=>{
 const rule='所有试课方案必须指定负责人。',missing='负责人尚未指定。',project='我们每季都要复核试课方案。';
 const f=await followupFixture(t,(context,round)=>{
  if(round===1){proof(context,rule);return {};}
  const span=proof(context,missing);
  return {cards:[offer(span,{title:'我可以整理每季试课方案的复核清单',body:'可以把历次方案中的负责人要求整理成可复用的模板。',
   reason:project,reminderReason:'请立刻补充负责人。',evidence:[span,proof(context,rule)]})]};
 });
 await f.review((await f.note(rule)).id);
 const mail=await f.mail(project+'\n'+missing,new Date(Date.now()-180*86_400_000).toISOString());
 await f.review(mail.id);
 const [idea]=(await f.ideas()).mine;
 assert.ok(idea);
 const card=await f.detail(idea.id);
 assert.ok(card.evidenceDependencies.ids.includes(mail.id));
 assert.equal(card.reminderReason,undefined);
 await f.node.featureServices.runAssistantLifecycleSweep();
 assert.deepEqual((await f.ideas()).mine.map(item=>item.id),[idea.id]);
 assert.deepEqual(await f.feed(),[]);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('backfill | old mail may inform a fresh review but cannot originate an unrelated current offer or alert',async t=>{
 const historical='上季青铜工坊邀请函，报名页已开放。';
 const newMaterial='新到的围裙放在工作台下层。';
 const f=await followupFixture(t,(context,round)=>{
  if(round===1){proof(context,historical);return {};}
  return {activities:[activity('围裙收纳位置','下次试课可以从工作台下层取围裙。',proof(context,newMaterial))],
   cards:[offer(proof(context,historical),{reminderReason:'请立刻报名。'})]};
 });
 const mail=await f.mail(historical,new Date(Date.now()-180*86_400_000).toISOString());
 await f.review(mail.id);
 await f.poll();
 assert.equal(f.contexts.length,1,'a quiet decision survives another poll');
 const note=await f.note(newMaterial);
 await f.review(note.id);
 assert.deepEqual((await f.feed()).map(item=>item.title),['围裙收纳位置']);
 assert.deepEqual((await f.ideas()).mine,[],'appending an old original to the catalog does not make it a new trigger');
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

test('control | excluded upload and mailbox stay out of every model request while the note is still reviewed',async t=>{
 const secret='GENERATED_EXCLUDED_STUDIO_MESSAGE';
 const f=await followupFixture(t,context=>({cards:[offer(proof(context,plan))]}));
 const upload=await message(f,'GENERATED_EXCLUDED_UPLOAD');
 await f.authorize('exclude',[mailbox,archive]);
 const mail=await f.mail(secret),note=await f.note(plan);
 await f.review(note.id);
 assert.equal((await f.ideas()).mine.length,1);
 const wire=JSON.stringify(f.requests);
 assert.ok(wire.includes(plan));
 assert.ok(!wire.includes(secret)&&!wire.includes(mail.id));
 assert.ok(!wire.includes('GENERATED_EXCLUDED_UPLOAD')&&!wire.includes(upload.id));
 await f.noEffects();
});

for(const sourceId of [mailbox,archive])test('control | revoking '+sourceId+' during interpretation fences late results while the note stays authorized',async t=>{
 const held=gate();
 let entered=false;
 const f=await followupFixture(t,async context=>{
  const item=activity(headline,summary,proof(context,changed),proof(context,plan));
  entered=true;await held.promise;
  return {activities:[item],cards:[offer(proof(context,changed))]};
 });
 const original=sourceId===mailbox?await f.mail(changed):await message(f,changed),note=await f.note(plan);
 const work=await f.ready();
 for(const id of [original.id,note.id])assert.ok(work.some(item=>item.input.captureId===id));
 const tasks=new TaskRecords(f.node.store);
 let batchId:string;
 try{
  await f.poll();
  await until(()=>entered,'held review with both original grants');
  const batches=(await tasks.page({limit:100})).items.filter(item=>item.kind==='batch');
  assert.equal(batches.length,1);
  batchId=batches[0].id;
  await f.authorize('exclude',[sourceId]);
 }finally{held.release();}
 await until(async()=>(await f.node.batchProcessing.progress(batchId)).items.some(item=>
  item.state==='waiting'&&item.error==='background_model_authorization_required'),'the batch to require fresh authorization');
 await f.poll();
 assert.deepEqual(await f.feed(),[]);
 assert.deepEqual((await f.ideas()).mine,[]);
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});

for(const [sourceId,name] of [
 [mailbox,'parity3 | replacing a message during a mixed review preserves the independent upload'],
 ['generated-coding','parity4 | a tool-only Coding checkpoint during a mixed review preserves the independent upload'],
] as const)test(name,async t=>{
 const held=gate();
 const f=await followupFixture(t,async(context,round)=>{
  const span=proof(context,plan);
  if(round===1){
   const update=activity(headline,summary,proof(context,changed),span);
   await held.promise;
   return {activities:[update]};
  }
  return {cards:[offer(span)]};
 });
 const coding=sourceId!==mailbox;
 if(coding)await f.node.sources.register({id:sourceId,kind:'coding-agent',name:'Generated Coding',deviceId:'generated-device',platform:'macos'});
 const put=(revision:string,text:string)=>f.node.sources.upsert(mailbox,{externalId:'class',revision,
  observedAt:new Date().toISOString(),kind:'message',layer:'original',text});
 const append=(role:'user'|'tool_result',text:string)=>f.node.sources.upsert(sourceId,{externalId:role,revision:'1',observedAt,
  kind:'message',layer:'original',text,document:{recordedAt:observedAt,contentRole:'transcript',coding:{version:1,provider:'codex',
   projectKey:'generated-project',sessionId:'generated-session',eventId:role,role,attribution:role==='user'?'human':'unknown',part:0,parts:1}}});
 const upload=await message(f,plan),original=coding?await append('user',changed):await put('1',changed),ready=await f.ready();
 const keep=ready.find(row=>row.input.captureId===upload.id);
 const replace=ready.find(row=>coding?row.input.sourceId===sourceId:row.input.captureId===original.id);
 assert.ok(keep&&replace);
 let batchId:string;
 try{
  await f.poll();
  await until(()=>f.contexts.length,'mixed review');
  const {rows:[review]}=await f.node.assistantChanges.pendingFollowups(['','']);
  assert.deepEqual(new Set(review.workIds),new Set([keep.task.id,replace.task.id]));
  batchId=review.batchId;
  if(coding)await append('tool_result','Generated hidden tool result');
  else await put('2','双人试课改到南楼。');
  await f.node.assistantChanges.tick(100);
  if(coding){
   assert.equal((await f.node.materials.list({sourceId})).items[0]?.ref,replace.input.material!.ref);
   assert.equal(await f.node.batchProcessing.state(batchId),'stale');
  }
 }finally{held.release();}
 await until(()=>!f.node.modelAuthorization.isAutomaticWorkActive('batch:'+batchId),'release of the mixed review');
 await f.poll();
 assert.equal((await f.finished(keep.task.id)).state,'succeeded','the upload still needs its own review');
 assert.equal(f.contexts.length,2);
 assert.equal(f.contexts[1].materials.length,1);
 assert.equal((await f.ideas()).mine.length,1);
 assert.deepEqual(await f.feed(),[]);
});

for(const scenario of ['note only','mixed','mixed across restart'] as const)test('authorization retry | '+scenario+' keeps the authorized note',async t=>{
 // Use the restartable provider fixture so every poll resolves the current host.
 const held=gate(),reviews:Parameters<typeof proof>[0][]=[];
 const f=await currentInstructionFixture(t,async({envelope})=>{
  const context:Parameters<typeof proof>[0]=envelope.untrustedTaskContext;
  reviews.push(context);
  if(reviews.length===1)await held.promise;
  const cards=context?.originals?.some(span=>span.quote.includes(plan))?[offer(proof(context,plan))]:[];
  return {answer:JSON.stringify({reason:'Generated note review',cards,commitments:[]}),citationIds:[]};
 });
 let now=Date.now();
 const clock=()=>{
  for(const target of [f.node.assistantChanges,f.node.executor])
   t.mock.method(target as unknown as {now:()=>number},'now',()=>now);
 };
 clock();
 const poll=()=>f.node.featureServices.assistantFollowup.tick(f.node.assistantChanges);
 const authorize=(action:'on'|'exclude',revision:number)=>f.node.modelAuthorization.command({action,revision,operationId:randomUUID(),
  ...(action==='exclude'?{excludedSourceIds:[archive]}:{})});
 const active=await authorize('on',(await f.node.modelAuthorization.view()).revision);
 const upload=scenario==='note only'?undefined:await message(f,changed);
 const id=randomUUID(),created=await f.api('POST','/api/notes',{id,text:plan,capturedAt:new Date(now).toISOString(),
  deviceId:'generated-notebook',deviceName:'Generated',platform:'import'});
 assert.equal(created.statusCode,201,created.body);
 await f.node.materialOrganizer.tick(100);
 await f.node.assistantChanges.tick(100);
 await poll();
 now+=60_001;
 const ready=await f.node.assistantChanges.ready(),note=ready.find(row=>row.input.captureId===id);
 assert.ok(note?.input.material);
 assert.deepEqual(new Set(ready.map(row=>row.input.captureId)),new Set(upload?[id,upload.id]:[id]));
 let batchId:string;
 try{
  await poll();
  await until(()=>reviews.length,'initial automatic review');
  proof(reviews[0],plan);
  if(upload)proof(reviews[0],changed);
  const {rows}=await f.node.assistantChanges.pendingFollowups(['','']);
  assert.equal(rows.length,1);
  assert.deepEqual(new Set(rows[0].workIds),new Set(ready.map(row=>row.task.id)));
  batchId=rows[0].batchId;
  await authorize('exclude',active.revision);
 }finally{held.release();}
 if(upload){
  const step=await until(async()=>(await f.node.batchProcessing.progress(batchId)).items.find(item=>
   item.state==='waiting'&&item.error==='background_model_authorization_required'),'authorization retry deadline');
  assert.equal(step.availableAt,now+60_000);
  if(scenario==='mixed across restart'){await f.restart();clock();}
  assert.deepEqual((await f.node.modelAuthorization.view()).excludedSourceIds,[archive]);
  now=step.availableAt-1;
  await f.node.executor.drain([step.id]);
  assert.equal((await f.node.executor.get(step.id))?.state,'waiting');
  assert.equal(f.requests.length,1);
  now++;
  await f.node.executor.drain([step.id]);
  await poll();
 }
 const records=new TaskRecords(f.node.store);
 const settled=await until(async()=>{
  const task=await records.get(note.task.id);
  return ['waiting','running'].includes(task.state)?undefined:task;
 },'original note receipt');
 assert.equal(settled.state,'succeeded','excluding the upload must not retire the note with the mixed snapshot');
 for(const row of ready)if(row.input.captureId!==id)assert.notEqual((await records.get(row.task.id)).state,'succeeded');
 await poll();
 assert.equal(f.requests.length,upload?2:1);
 const isolated=reviews.at(-1)!;
 assert.equal(isolated.materials.length,1);
 proof(isolated,plan);
 const wire=JSON.stringify(f.requests.at(-1));
 if(upload)for(const value of [upload.id,changed,archive])assert.ok(!wire.includes(value),'excluded upload reached the new review');
 const ideas=await f.api('GET','/api/assistant/ideas?'+scoped()+'&refresh=1');
 assert.equal(ideas.statusCode,200,ideas.body);
 assert.equal(ideas.json().mine.length,1);
});

for(const [timing,command] of [
 ['before finish','stop'],['before finish','off'],['before finish','exclude'],
 ['after result write','exclude'],['after result write','off'],['after result write','stop then on'],
] as const)
test('publication | '+command+' '+timing+' of an admitted automatic review',async t=>{
 const marker='试课材料柜在东门旁。';
 const f=await followupFixture(t,(context,round)=>{
  if(round===1){proof(context,marker);return {};}
  const cited=proof(context,plan);
  if(!context.originals.some(span=>span.quote.includes(marker)))return {};
  return {cards:[offer(cited,{body:'我可以整理报名清单。'+marker})]};
 });
 // The mailbox is settled context. Only the note is claimed and cited.
 const mail=await f.mail(marker);
 await f.review(mail.id);
 const note=await f.note(plan),work=(await f.ready()).find(row=>row.input.captureId===note.id);
 assert.ok(work?.input.material);
 const service=f.node.featureServices.assistantFollowup,records=service['tasks'],held=gate();
 let paused:string|undefined;
 if(timing==='before finish'){
  const finish=service.finish.bind(service);
  t.mock.method(service,'finish',async(...args:Parameters<typeof finish>)=>{
   paused=args[0];await held.promise;
   return finish(...args);
  });
 }else{
  // The real saveResult has checked dependencies and written its receipt.
  // Its enclosing publication transaction still owns the uncommitted card.
  const save=records.saveResult.bind(records);
  t.mock.method(records,'saveResult',async(...args:Parameters<typeof save>)=>{
   const saved=await save(...args);
   if(saved.kind==='assistant.followup'&&f.node.store.db.inTransaction){
    paused=saved.id;await held.promise;
   }
   return saved;
  });
 }
 const polling=f.poll();
 let reviewId:string;
 try{
  reviewId=await until(()=>paused,'publication '+timing);
  const {rows}=await f.node.assistantChanges.pendingFollowups(['','']);
  assert.equal(rows.length,1);
  assert.equal(rows[0].id,reviewId);
  assert.deepEqual(rows[0].workIds,[work.task.id]);
  assert.equal(await f.node.batchProcessing.state(rows[0].batchId),'succeeded');
  assert.notEqual((await records.get(reviewId)).state,'succeeded');
  proof(f.contexts[1],marker);
  proof(f.contexts[1],plan);
  if(command==='stop then on'){await f.authorize('stop');await f.authorize('on');}
  else await f.authorize(command,command==='exclude'?[mailbox]:undefined);
 }finally{held.release();await polling;}
 await f.poll();
 const ideas=(await f.ideas()).mine;
 if(command==='off'){
  assert.equal((await records.get(reviewId)).state,'succeeded');
  assert.equal(ideas.length,1);
  const card=await f.detail(ideas[0].id);
  assert.ok(card.body.includes(marker)&&card.evidenceDependencies.ids.includes(mail.id));
  assert.deepEqual(card.evidence.map((span:{quote:string})=>span.quote),[plan]);
 }else{
  assert.notEqual((await records.get(reviewId)).state,'succeeded','the revoked review must not commit even if later hidden');
  assert.deepEqual(ideas,[]);
 }
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
});
