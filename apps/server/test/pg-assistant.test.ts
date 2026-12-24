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
