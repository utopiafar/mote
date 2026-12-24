import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-assistant-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}

import {AssistantMatters} from '../src/assistant-matters.js';

test('matter requests converge, compare revisions and resolve links through current grants',async t=>{
 const store=await setup(t),at=new Date().toISOString(),matters=new AssistantMatters(store,()=>at);
 const id=randomUUID(),input={type:'create',requestId:randomUUID(),goal:'Generated',scope:{kind:'all'},evidenceIds:[id]};
 let allowed=true;
 const auth={currentTask:()=>undefined,currentEvidence:async()=>allowed?[{id,title:'Restricted',at}]:[]};
 const [a,b]=await Promise.all([matters.command(input,auth),matters.command(input,auth)]);
 assert.deepEqual(a,b);
 await assert.rejects(matters.command({...input,goal:'Another'},auth),/reused/);
 const outcomes=await Promise.allSettled(['pause','archive'].map(type=>matters.command({type,matterId:a.id,expectedRevision:1},auth)));
 assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);
 assert.equal((await matters.get(a.id)).revision,2);
 assert.equal((await matters.detail(a.id,auth)).linkedEvidence[0].title,'Restricted');
 allowed=false;
 const detail=await matters.detail(a.id,auth);
 assert.deepEqual(detail.linkedEvidence,[]);
 assert.equal(detail.coverage.evidence,'partial');
 await assert.rejects(matters.command({...input,requestId:randomUUID()},auth),/currently readable/);
 const other=await matters.command({...input,requestId:randomUUID(),evidenceIds:[]},auth);
 const page=await matters.page({limit:1});
 assert.ok(page.nextCursor);
 const next=await matters.page({limit:1,cursor:page.nextCursor});
 assert.deepEqual([page.items[0].id,next.items[0].id],[other.id,a.id].sort().reverse());
 assert.equal(next.nextCursor,null);
});

import {AssistantRoutines,type RoutineRef} from '../src/assistant-routines.js';
import {TaskRecords} from '../src/task-records.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';

test('routine admission and the task share a transaction, a race admits once and a pause revokes the receipt',async t=>{
 const store=await setup(t),control=new BackgroundModelAuthorization(store,()=>[]),tasks=new TaskRecords(store);
 t.after(()=>control.close());
 let now=Date.parse('2026-01-01T09:00:00Z'),reject=true,started=0;
 const start=async(ref:RoutineRef)=>{
   const input=await routines.input(ref);
   const task=await tasks.create({kind:'assistant.task',operationId:randomUUID(),requestId:input.requestId,input,
     evidenceDependencies:{version:1,complete:true,ids:[]}},()=>{});
   if(reject)throw Error('rejected admission');
   started++;
   return task;
 };
 const routines:AssistantRoutines=new AssistantRoutines(store,control,start,()=>undefined,async()=>true,()=>now);
 const rule=await routines.create({requestId:randomUUID(),goal:'Summary',scope:{kind:'all'},timeZone:'UTC',trigger:{kind:'daily',localTime:'10:00'}});
 assert.equal(rule.nextDue,'2026-01-01T10:00:00.000Z');
 const ref={ruleId:rule.id,revision:1,scheduledAt:rule.nextDue};
 now+=3600001;
 await assert.rejects(routines.tick(),/rejected admission/);
 assert.equal((await store.db.all('SELECT id FROM task_records')).length,0);
 assert.equal((await store.db.all('SELECT rule_id FROM assistant_routine_occurrences')).length,0);
 assert.equal((await routines.get(rule.id)).nextDue,rule.nextDue);
 reject=false;
 const [one,two]=await Promise.all([routines.admit(ref),routines.admit(ref)]);
 assert.deepEqual(one,two);
 assert.equal(started,1);
 assert.equal(await routines.current(ref),true);
 assert.equal((await routines.page()).items[0].nextDue,'2026-01-02T10:00:00.000Z');
 await routines.update({ruleId:rule.id,expectedRevision:1,enabled:false});
 assert.equal(await routines.current(ref),false);
 await assert.rejects(routines.admit(ref),/paused/);
});

import {OwnerQuestions} from '../src/owner-questions.js';
import {retireOwnerQuestionsForEvidence} from '../src/owner-questions-schema.js';

test('owner reply and continuation share a receipt, failed validation rolls back and redelivery is idempotent',async t=>{
 const store=await setup(t),questions=new OwnerQuestions(store);
 let valid=true,attempts=0;
 const provider={id:'fixture.questions',version:'1',installationEpoch:'generated',validate:async()=>valid,
  answer:async()=>({kind:'continued' as const,continuationId:'generated'}),
  commit:async()=>{
    await store.db.run("INSERT INTO runtime_state(key,value) VALUES('test:continuation','1')");
    if(++attempts===1)valid=false;
  }};
 const remove=await questions.register(provider);
 const input={operationId:'task',workId:'work',title:'Generated',prompt:'Which note?',key:'one',dependencyIds:['generated'],evidence:[]};
 const [a,b]=await Promise.all([questions.create(provider,input),questions.create(provider,input)]);
 assert.deepEqual(a,b);
 const reply={action:'answer' as const,answer:'This note',requestId:randomUUID(),expectedRevision:1};
 await assert.rejects(questions.reply(a.id,reply),/validation/);
 assert.equal((await store.db.all("SELECT key FROM runtime_state WHERE key='test:continuation'")).length,0);
 assert.equal((await store.db.all("SELECT * FROM owner_question_replies")).length,0);
 assert.equal((await questions.get(a.id)).prompt,'');
 valid=true;
 const [one,two]=await Promise.all([questions.reply(a.id,reply),questions.reply(a.id,reply)]);
 assert.deepEqual(one,two);
 assert.equal(one.state,'answered');
 assert.equal((await questions.reply(a.id,reply)).revision,2);
 assert.equal(attempts,2);
 await assert.rejects(questions.reply(a.id,{...reply,answer:'Different'}),/reused/);
 await remove();
});

test('owner question pages recheck an asynchronously retired dependency before exposing private text',async t=>{
 const store=await setup(t),questions=new OwnerQuestions(store,()=>new Date(0).toISOString());
 const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
 let hold=false;
 const provider={id:'fixture.questions',version:'1',installationEpoch:'generated',validate:async()=>true,
   validateMany:async(records:readonly unknown[])=>{if(hold){entered.resolve();await resume.promise;}return records.map(()=>true);},
   answer:()=>({kind:'closed' as const})};
 const remove=await questions.register(provider);
 const input={operationId:'task',workId:'work',title:'Generated',prompt:'Private question',key:'one',dependencyIds:['generated'],evidence:[]};
 const first=await questions.create(provider,input);
 await questions.create(provider,{...input,key:'two',dependencyIds:[]});
 const page=await questions.page({limit:1,state:'open',operationIds:['task']});
 assert.ok(page.nextCursor);
 assert.notEqual((await questions.page({cursor:page.nextCursor})).items[0].id,page.items[0].id);
 hold=true;
 const pending=questions.page({state:'open'});
 try{
   await entered.promise;
   assert.deepEqual(await retireOwnerQuestionsForEvidence(store.db,['generated']),[first.id]);
 }finally{resume.resolve();}
 const visible=await pending;
 assert.equal(visible.items.length,1);
 assert.notEqual(visible.items[0].id,first.id);
 const hidden=await questions.get(first.id);
 assert.equal(hidden.state,'superseded');
 assert.equal(hidden.prompt,'');
 assert.equal((await store.db.get("SELECT json->>'private' AS payload FROM owner_questions WHERE id=$1",[first.id]))?.payload,null);
 await remove();
});

import {OwnerIdentityService} from '../src/owner-identity.js';
test('owner attribution publishes only committed changes and survives restart and revocation',async t=>{
  const store=await setup(t),identity=new OwnerIdentityService(store);
  await identity.initialize();
  const changes:number[]=[];
  identity.onChange(profile=>changes.push(profile.version));
  await assert.rejects(store.db.transaction(async()=>{
    await identity.update({canonicalName:'Withdrawn',confirmed:true});
    assert.equal(identity.get().confirmed,true);
    throw Error('withdraw');
  }),/withdraw/);
  assert.deepEqual(changes,[]);
  assert.equal(identity.get().version,0);
  const [a,b]=await Promise.all([identity.update({canonicalName:'Generated',confirmed:true}),identity.update({aliases:['Fixture']})]);
  assert.deepEqual([a.profile.version,b.profile.version].sort(),[1,2]);
  assert.equal(identity.matchesOwnerName('Fixture'),true);
  const restarted=new OwnerIdentityService(store);
  await restarted.initialize();
  assert.deepEqual((await restarted.view()).profile,identity.get());
  const revoked=await identity.revoke();
  assert.equal(revoked.confirmed,false);
  assert.equal(identity.matchesOwnerName('Generated'),false);
  assert.deepEqual(changes,[1,2,3]);
});
