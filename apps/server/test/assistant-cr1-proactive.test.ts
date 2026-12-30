import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {sha256} from '../src/evidence-store.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {followupFixture,offer,proof} from './fixtures/proactive-followup.js';
import {calendarFixture,all,instant,scoped} from './fixtures/proactive-calendar.js';

const requirement='GENERATED REQUIREMENT: every plan needs a named owner.';
const missing='GENERATED DRAFT: the owner is not named.';
const complete='GENERATED DRAFT: Alex is the named owner.';
const decision='Generated review file: the release still needs an owner decision.';
const sourceId='generated-review-files';

async function files(f:Awaited<ReturnType<typeof followupFixture>>){
 const node=f.node,processing=node.processing.view(),settings={...processing.settings,enabled:true,summarize:false};
 await node.processing.save({revision:processing.revision,settings,policy:fixtureFilePolicy(settings,node.processing.runtime.registry)});
 await f.api('POST','/api/sources',{id:sourceId,name:'Generated drafts',kind:'local-files',
  deviceId:'generated-review-device',platform:'macos',retention:'archive'});
 return async(revision:number,text:string)=>{
  const bytes=Buffer.from(text),path='/api/file-sync/v1/uploads';
  const start=await f.api('POST',path,{sourceId,relativePath:'plan.txt',previousRevision:revision?String(revision-1):null,
   item:{externalId:'plan.txt',revision:String(revision),observedAt:new Date().toISOString(),title:'Generated plan',
    kind:'file',layer:'original',text:'',mimeType:'text/plain',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)});
  const url=path+'/'+start.uploadId;
  const part=await node.app.inject({method:'PUT',url:url+'/parts/0',headers:{
   authorization:'Bearer generated-current-instruction-owner','content-type':'application/octet-stream'},payload:bytes});
  assert.equal(part.statusCode,200,part.body);
  const file=await f.api('POST',url+'/commit',{});
  await node.processing.tick();await node.materialOrganizer.tick(100);await node.assistantChanges.tick();
  return file.id as string;
 };
}

for(const unmet of [true,false])test('CR1.4 | the same rationale with '+(unmet?'a missing owner, later resolved':'an owner already named'),async t=>{
 const f=await followupFixture(t,context=>{
  if(unmet&&context.originals.some(span=>span.quote.includes(complete))){
   const id=context.cards[0].id;
   return {cards:[offer(proof(context,complete),{action:'resolve',cardId:id,relatedCardIds:[id],
    title:'Generated owner assigned',body:'Alex is the named owner.',reason:'The updated draft names an owner.'})]};
  }
  const span=proof(context,unmet?missing:complete);
  return {cards:[offer(span,{evidence:[proof(context,requirement),span],title:'Generated owner missing',
   body:'The draft needs a named owner.',reason:'The requirement asks for an owner.',reminderReason:'The owner has not been named.'})]};
 });
 const upload=await files(f);
 await f.note(requirement);
 await upload(0,'GENERATED DRAFT: planning has started.');
 await f.review(await upload(1,unmet?missing:complete));
 if(!unmet){
  assert.deepEqual(await f.notices(),[],'a model rationale cannot override a draft that already names Alex');
  await f.noEffects();
  return;
 }
 const {items}=await f.api('GET','/api/assistant-cards?'+scoped());
 const first=items.find((card:{state:string})=>card.state==='open');
 assert.ok(first,'the new file produced a current suggestion');
 for(const quote of [requirement,missing])assert.ok(first.evidence.some((span:{quote:string})=>span.quote===quote));
 const proactive=await f.notices();
 await f.review(await upload(2,complete));
 const resolved=await f.detail(first.id);
 assert.equal(resolved.state,'resolved');
 assert.ok(resolved.evidence.some((span:{quote:string})=>span.quote===complete));
 assert.deepEqual(await f.notices(),[]);
 await f.noEffects();
 assert.deepEqual(proactive.map((item:{id:string})=>item.id),[first.id],'the condition was true before any owner interaction');
});

test('CR1.4 | scoped review of a current release decision reaches the owner without manual scheduling',async t=>{
 const f=await followupFixture(t,context=>({cards:[offer(proof(context,decision),{title:'Generated owner review',
  body:'Review the release owner.',reason:'The owner is undecided.',reminderReason:'An owner decision remains open.'})]}));
 const upload=await files(f);
 await upload(0,decision);
 const material=(await f.node.materials.list({limit:100})).items.find(item=>item.origin.externalId==='plan.txt');
 assert.ok(material);
 const service=f.node.featureServices.assistantFollowup,scope={kind:'selection' as const,sourceIds:[sourceId]};
 const job=await service.start({operationId:'generated-release-review',requestId:randomUUID(),scope,
  materialRefs:[material.ref],mode:{kind:'change'}},{identities:[],connections:f.node.featureServices.availableModelConnections()});
 const batch=(await service.progress(job.id)).batch!;
 assert.equal((await f.finished(batch.task.id)).state,'succeeded');
 const {cardIds}=await service.finish(job.id);
 assert.equal(cardIds.length,1);
 assert.ok((await f.detail(cardIds[0],scope)).evidence.some((span:{quote:string})=>span.quote===decision));
 assert.deepEqual((await f.notices(scope)).map((item:{id:string})=>item.id),cardIds);
});

// Persist the previous producer's payload through the card domain. An old
// Android deferral did not include the new remind field. A plan stays quiet.
for(const actionable of [false,true]){
 test('CR1.4 | previous follow-up and Android Later | '+(actionable?'unmet requirement':'intent only'),async t=>{
  const f=await calendarFixture(t),id=randomUUID();
  const evidence=(actionable?[requirement,missing]:['I plan to enrol tonight.']).map(quote=>({id:randomUUID(),quote}));
  for(const item of evidence)await f.node.store.ingest({id:item.id,deviceId:'generated-note',deviceName:'Generated',
   platform:'import',source:'note',capturedAt:new Date().toISOString(),durationMs:0,ocrText:item.quote});
  const card=await f.node.featureServices.assistantCards.publish({id,version:'followup:'+randomUUID()+':0',state:'open',
   matterId:null,kind:'suggestion',title:'Generated review',body:evidence.at(-1)!.quote,evidence,
   reminderReason:actionable?'A required owner is missing.':'Registration ends tonight.',
   evidenceDependencies:{version:1,complete:true,ids:evidence.map(item=>item.id)}},undefined,all,()=>{});
  await f.restart();
  await f.api('POST','/api/assistant-cards/'+id+'/feedback?'+scoped(),
   {expectedRevision:card.revision,action:'later',until:instant('09:00:00')});
  assert.deepEqual(await f.notices(),[]);
  f.at('09:00:00');
  assert.deepEqual((await f.notices()).map(item=>item.id),actionable?[id]:[]);
 });
}
