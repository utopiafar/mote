import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-cards-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}
import {AssistantCards,type AssistantCardPublication} from '../src/assistant-cards.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {SourceStore} from '../src/sources.js';
const scope={kind:'all' as const};
const now=()=> '2026-10-10T12:00:00.000Z';
async function fixture(t:import('node:test').TestContext){
  const store=await setup(t),sources=new SourceStore(store),reader=new EvidenceReader(store,sources);
  const cards=new AssistantCards(store,reader,now),peer=new AssistantCards(store,reader,now);
  const proof=async(quote:string,day:number)=>{
    const id=randomUUID(),at=new Date(Date.UTC(2026,9,day,10)).toISOString();
    await store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:at,durationMs:0,ocrText:quote});
    return {id,quote,at};
  };
  const id=randomUUID(),first=await proof('Generated first',1),later=await proof('Generated later',10);
  const card=(version:string,p:{id:string;quote:string;at:string}=first):AssistantCardPublication=>({id,kind:'question',state:'open',matterId:null,version,
    title:'Generated title',body:p.quote,evidence:[{id:p.id,quote:p.quote}],evidenceDependencies:{version:1,complete:true,ids:[p.id]}});
  return {store,reader,cards,peer,id,first,later,card};
}

test('card replay, racing corrections, scoped history and private erasure use the same version receipts',async t=>{
  const {store,cards,peer,id,first,later,card}=await fixture(t);
  const [a,b]=await Promise.all([cards,peer].map(writer=>writer.publish(card('first'),undefined,scope,async()=>{})));
  assert.equal(a.revision,1);assert.deepEqual(a,b);
  await assert.rejects(cards.publish({...card('first'),body:'Changed'},undefined,scope,()=>{}),/reused/);
  const race=await Promise.allSettled([cards,peer].map((writer,i)=>writer.feedback(id,{expectedRevision:1,action:'correct',note:'Generated private '+i},scope)));
  assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
  const current=await cards.get(id,scope);
  assert.equal(current.feedback.length,1);
  const next=await cards.publish(card('second',later),current.revision,scope,async()=>{});
  assert.equal(next.revision,current.revision+1);
  const page=await cards.history(id,{scope,limit:1});
  assert.equal(page.items[0].version,'second');
  assert.equal((await cards.history(id,{scope,cursor:page.nextCursor!})).items[0].version,'first');
  const narrow=await cards.history(id,{scope:{kind:'selection',evidenceIds:[later.id]}});
  assert.deepEqual(narrow.items.map(x=>x.version),['second']);
  assert.doesNotMatch(JSON.stringify(narrow),/Generated private|Generated first/);
  await store.forget(first.id);
  assert.doesNotMatch(JSON.stringify(await cards.history(id,{scope})),/Generated private|Generated first/);
  for(const table of ['assistant_card_versions','assistant_card_feedback']){
    const rows=await store.db.all('SELECT private_json FROM '+table+' WHERE card_id=$1 AND version=$2',[id,'first']);
    assert.doesNotMatch(JSON.stringify(rows),/Generated first|Generated private/);
  }
});

test('activity milestones, read state, feedback and follow requests survive concurrent replay',async t=>{
  const {cards,peer,id,first,later,card}=await fixture(t);
  const publish=(version:string,event:typeof first,expected?:number)=>cards.publish({...card(version,event),
    kind:'activity',activity:{kind:'milestone',at:event.at}},expected,scope,()=>{});
  let head=await publish('first',first);
  head=await cards.feedback(id,{expectedRevision:head.revision,action:'read'},scope);
  assert.ok(head.readAt);
  const matter={id:randomUUID()};let created=0;
  const followed=await Promise.all([cards,peer].map(writer=>writer.followActivity(id,head.revision,async()=>matter,async()=>{created++;return matter;})));
  assert.equal(created,1);assert.deepEqual(followed,[matter,matter]);
  head=await publish('later',later,(await cards.get(id,scope)).revision);
  assert.equal(head.matterId,matter.id);assert.equal(head.readAt,null);
  const feed=await cards.feed({scope,window:'today',unread:'1',limit:10,kinds:['activity']});
  assert.deepEqual(feed.items.map(x=>x.id),[id]);
  assert.equal((await cards.page({scope})).items[0].id,id);
});

test('publication rechecks asynchronous authority after linking evidence and rolls back the head',async t=>{
  const {cards,store,card}=await fixture(t);
  await assert.rejects(cards.publish(card('blocked'),undefined,scope,async()=>{
    if(await store.db.get('SELECT 1 FROM assistant_card_versions'))throw Error('revoked');
  }),/revoked/);
  assert.deepEqual(await store.db.all('SELECT * FROM assistant_cards'),[]);
  assert.deepEqual(await store.db.all("SELECT * FROM evidence_links WHERE owner_type='assistant_card'"),[]);
});

test('source suspension during origin hydration denies the pending private answer and scopes its feedback',async t=>{
  const {store,reader,cards,id,card}=await fixture(t);
  const sources=reader.sources,other=new SourceStore(store);
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  const row=await sources.upsert('generated',{externalId:'generated',revision:'1',observedAt:now(),kind:'message',layer:'original',text:'Generated protected'});
  const view=await cards.publish(card('source',{id:row.id,quote:'Generated protected',at:now()}),undefined,scope,()=>{});
  await cards.feedback(id,{expectedRevision:view.revision,action:'correct',note:'Generated private'},scope);
  const list=sources.listSources.bind(sources);
  let suspended=false;
  sources.listSources=async()=>{
    const rows=await list();
    if(!suspended){suspended=true;await other.update('generated',{enabled:false});}
    return rows;
  };
  await assert.rejects(cards.get(id,scope));
  assert.equal(suspended,true);
  assert.deepEqual((await cards.page({scope})).items,[]);
  await other.deleteSource('generated');
  assert.doesNotMatch(JSON.stringify(await store.db.all('SELECT private_json FROM assistant_card_versions WHERE card_id=$1',[id])),/Generated protected/);
});

test('idea, reminder and review readers obey the same scoped version and feedback history',async t=>{
  const {cards,card,id}=await fixture(t);
  const view=await cards.publish({...card('first'),reminderReason:'Generated reminder'},undefined,scope,()=>{});
  const nowMs=Date.parse(now());
  assert.equal((await cards.ideaCandidates(scope,nowMs))[0].id,id);
  assert.equal((await cards.review(scope)).items[0].id,id);
  assert.equal((await cards.notificationCandidates(scope))[0].id,id);
  await cards.feedback(id,{expectedRevision:view.revision,action:'ignore'},scope);
  assert.deepEqual(await cards.ideaCandidates(scope,nowMs),[]);
  assert.equal((await cards.notificationCandidates(scope))[0].feedback[0]?.action,'ignore');
});

import Fastify from 'fastify';
import {registerAssistantCardRoutes} from '../src/assistant-card-routes.js';
import {AssistantNotifications} from '../src/assistant-notifications.js';
import {notificationSettingsSchema} from '../src/notification-configuration.js';

test('feed HTTP snapshots, conditional reads and reminder output expire with the original',async t=>{
  const {store,cards,card,first}=await fixture(t);
  const app=Fastify();
  const notifications=new AssistantNotifications(cards,()=>notificationSettingsSchema.parse({timeZone:'UTC'}),()=>Date.parse(now()));
  registerAssistantCardRoutes(app,cards,{notifications,credential:()=>undefined,assertRequestActive:()=>{}});
  try{
    await cards.publish({...card('first'),reminderReason:'Generated reminder'},undefined,scope,()=>{});
    const query='?scope='+encodeURIComponent(JSON.stringify(scope)),url='/api/assistant-cards'+query;
    const result=await app.inject({url});
    assert.equal(result.statusCode,200,result.body);
    assert.match(result.body,/Generated first/);
    const headers={'if-none-match':String(result.headers.etag)};
    assert.equal((await app.inject({url,headers})).statusCode,304);
    const reminders=await app.inject({url:'/api/assistant-notifications'+query});
    assert.equal(reminders.statusCode,200,reminders.body);
    assert.ok(Array.isArray(reminders.json().items));
    await store.delete(first.id);
    const after=await app.inject({url,headers});
    assert.equal(after.statusCode,200,after.body);
    assert.doesNotMatch(after.body,/Generated first/);
    assert.deepEqual((await app.inject({url:'/api/assistant-notifications'+query})).json().items,[]);
  }finally{await app.close();}
});

import {AssistantCommitments,type CommitmentProposal} from '../src/assistant-commitments.js';
test('concurrent commitment replay, targeted owner correction and erasure of the dependent timeline',async t=>{
  const {store,first,later,reader}=await fixture(t);
  const commitments=new AssistantCommitments(store,reader,now),peer=new AssistantCommitments(store,reader,now);
  const event:CommitmentProposal={commitmentId:randomUUID(),eventId:randomUUID(),kind:'commitment',occurredAt:null,
    summary:first.quote,changes:{title:'Generated commitment',status:'confirmed'},evidence:[{id:first.id,quote:first.quote,offset:0}],
    evidenceDependencies:{version:1,complete:true,ids:[first.id]}};
  const [one,two]=await Promise.all([commitments,peer].map(writer=>writer.publish(event,undefined,scope,async()=>{})));
  assert.deepEqual(one,two);
  const correction={commitmentId:one.id,eventId:randomUUID(),targetEventId:event.eventId,occurredAt:null,summary:later.quote,
    changes:{deadline:{text:'Friday',at:'2026-10-16T10:00:00Z'}},evidence:[{id:later.id,quote:later.quote,offset:0}],
    evidenceDependencies:{version:1 as const,complete:true,ids:[later.id]}};
  await assert.rejects(peer.correct(correction,one.revision,scope,async()=>{
    if(await store.db.get('SELECT 1 FROM assistant_commitment_events WHERE target_event_id=$1',[event.eventId]))throw Error('revoked');
  }),/revoked/);
  const updated=await commitments.correct(correction,one.revision,scope,async()=>{});
  assert.equal(updated.timeline.length,2);
  assert.equal((await peer.get(one.id,scope)).deadline?.text,'Friday');
  assert.deepEqual((await commitments.page({scope:{kind:'selection',evidenceIds:[later.id]}})).items,[]);
  await store.delete(first.id);
  assert.deepEqual((await commitments.page({scope})).items,[]);
  assert.doesNotMatch(JSON.stringify(await store.db.all('SELECT private_json FROM assistant_commitment_events')),/Generated (first|later)/);
});

import {AssistantIdeas} from '../src/assistant-ideas.js';
import {OwnerQuestions} from '../src/owner-questions.js';
import {NavStateReader} from '../src/nav-state.js';
test('ideas and navigation share a live revision fence and withdraw a cached card after evidence erasure',async t=>{
  const {store,reader,cards,card,first}=await fixture(t);
  const ideas=new AssistantIdeas(store,cards,new OwnerQuestions(store),{get:async()=>{throw Error('Unexpected task');}},reader,store.invalidation);
  const nav=new NavStateReader({store});
  const unregister=ideas.registerBadge();
  try{
    const before=await nav.read();
    assert.equal(JSON.parse(before.body).badges.ideas,0);
    await cards.publish(card('first'),undefined,scope,()=>{});
    const fresh=await nav.read();
    assert.notEqual(fresh.etag,before.etag);
    assert.equal(JSON.parse(fresh.body).badges.ideas,1);
    const view=await ideas.viewResponseSwr(scope);
    assert.equal(JSON.parse(view.body).yours.length,1);
    assert.equal((await ideas.viewResponseSwr(scope)).etag,view.etag);
    await store.forget(first.id);
    assert.equal(JSON.parse((await nav.read()).body).badges.ideas,0);
    const withdrawn=await ideas.viewResponseSwr(scope);
    assert.equal(JSON.parse(withdrawn.body).yours.length,0);
    assert.doesNotMatch(withdrawn.body,/Generated first/);
  }finally{unregister();}
});

import {AssistantGoals} from '../src/assistant-goals.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {AssistantRoutines} from '../src/assistant-routines.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
test('goals join current commitments and todos, serialize auto-archive and restore and follow once',async t=>{
  const {store,reader,cards,first}=await fixture(t);
  const control=new BackgroundModelAuthorization(store,()=>[]);
  t.after(()=>control.close());
  const clock=()=>Date.parse('2026-12-14T01:00:00Z');
  const routines=new AssistantRoutines(store,control,async()=>{throw Error('Unexpected task');},()=>undefined,()=>true,clock);
  const commitments=new AssistantCommitments(store,reader,now);
  const goals=new AssistantGoals(store,commitments,new AssistantMatters(store),routines,reader,()=>undefined,clock,cards);
  const event:CommitmentProposal={commitmentId:randomUUID(),eventId:randomUUID(),kind:'commitment',occurredAt:null,
    summary:first.quote,changes:{title:'Generated commitment',status:'pending_confirmation'},evidence:[{id:first.id,quote:first.quote,offset:0}],
    evidenceDependencies:{version:1,complete:true,ids:[first.id]}};
  const item=await commitments.publish(event,undefined,scope,async()=>{});
  const manual=await goals.create({title:'Generated goal'});
  assert.equal((await goals.todoReference(manual.id)).title,'Generated goal');
  const page=()=>goals.view({group:'matter',scope});
  assert.equal((await page()).groups.flatMap(group=>group.unconfirmed).length,1);
  const sweep=()=>goals.autoArchiveExpiredCommitments({maxAgeDays:10,nowIso:new Date(clock()).toISOString()});
  const results=await Promise.all([sweep(),sweep()]);
  assert.deepEqual(results.flatMap(result=>result.archivedCommitmentIds),[item.id]);
  assert.equal((await page()).groups.flatMap(group=>group.unconfirmed).length,0);
  await goals.restoreAutoArchived(item.id);
  assert.deepEqual((await sweep()).archivedCommitmentIds,[]);
  const follow=()=>goals.follow({id:item.id,expectedRevision:item.revision});
  const [one,two]=await Promise.all([follow(),follow()]);
  assert.deepEqual(one,two);
  assert.equal((await store.db.all('SELECT id FROM assistant_routines')).length,1);
  await store.forget(first.id);
  assert.doesNotMatch(JSON.stringify(await page()),/Generated commitment/);
});
