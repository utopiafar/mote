import {writeChanges} from '../src/pg-evidence.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryInputAuthorization} from '../src/memory-input-authorization.js';
import {MemoryAutomation} from '../src/memory-automation.js';
import {recordMemoryLifecycleEvent,recordConversationLifecycleEvent} from '../src/memory-lifecycle-events.js';
import {MemoryLifecycle} from '../src/memory-lifecycle.js';

async function fixture(t:import('node:test').TestContext){const directory=mkdtempSync(join(tmpdir(),'mote-automation-')),store=await openTestStore(directory);await new MemoryAutomation(store).initialize();t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});return store;}
const command=async (control:MemoryAutomation)=>({expectedRevision:(await control.state()).revision,operationId:randomUUID()});

test('real source receipts survive ordinary pause; denied gap never acquires permission on resume, duplicate delivery or restart',async t=>{
  const store=await fixture(t);let control=new MemoryAutomation(store);
  const grants=new MemoryInputAuthorization(store,async ()=>await control.accepting()),sources=new SourceStore(store,undefined,grants);
  await sources.register({id:'fixture',name:'Generated',kind:'custom',deviceId:'fixture',platform:'import'});
  const receive=(externalId:string)=>sources.upsert('fixture',{externalId,revision:'1',observedAt:'2020-01-01T00:00:00Z',text:'Generated original '+externalId,kind:'message',layer:'original'});
  const old=await receive('before-pause');control.counts=()=>({queued:1,running:0,checkpointed:0,resultUnknown:0});
  const pause=await command(control);assert.equal((await control.command('pause',pause)).state,'draining');assert.equal(await grants.available('fixture',old.id),true);
  const gap=await receive('during-pause');assert.equal(await grants.available('fixture',gap.id),false);
  control=new MemoryAutomation(store);assert.equal(await control.accepting(),false);
  await control.command('resume',await command(control));assert.equal((await control.state()).generation,2);
  assert.equal(await grants.available('fixture',gap.id),false);assert.equal((await receive('during-pause')).id,gap.id);assert.equal(await grants.available('fixture',gap.id),false);
  const next=await receive('after-resume');assert.equal(await grants.available('fixture',next.id),true);
  control.onStop=async ()=>{await store.db.run('UPDATE memory_input_authorizations SET revoked_at=now() WHERE authorized=true AND revoked_at IS NULL');};
  await control.command('stop',await command(control));assert.equal(await grants.available('fixture',old.id),false);assert.equal(await grants.available('fixture',next.id),false);
});

test('command retry is idempotent, stale revisions and reused intent IDs cannot change admission, and failed stop rolls back',async t=>{
  const control=new MemoryAutomation(await fixture(t)),pause=await command(control);
  await control.command('pause',pause);const revision=(await control.state()).revision;
  await control.command('pause',pause);assert.equal((await control.state()).revision,revision);
  await assert.rejects(async ()=>await control.command('resume',pause),/identity conflict/);
  await assert.rejects(async ()=>await control.command('resume',{...await command(control),expectedRevision:1}),/changed/);
  await control.command('resume',await command(control));control.onStop=()=>{throw Error('Generated failure');};
  await assert.rejects(async ()=>await control.command('stop',await command(control)),/Generated failure/);assert.equal(await control.accepting(),true);
});

test('paused integration drains an admitted window, resume skips the gap without resetting the frozen task, independent lanes continue',async t=>{
  const store=await fixture(t),control=new MemoryAutomation(store);const lifecycle=new MemoryLifecycle(store,()=>true);
  t.after(()=>lifecycle.close());lifecycle.automaticAdmission=async id=>!['extraction','consolidation'].includes(id)||await control.accepting();control.onResume=async ()=>await lifecycle.resumeAutomaticBacklog();
  let calls=0,working=0,release!:()=>void,entered!:()=>void;const ready=new Promise<void>(r=>entered=r);
  await lifecycle.register({id:'consolidation',version:'fixture',stream:'memory',async run(){calls++;if(calls===1){entered();await new Promise<void>(r=>release=r);}}});
  await lifecycle.register({id:'working',version:'fixture',stream:'conversation',async run(){working++;}});
  await lifecycle.configure({...lifecycle.settings(),consolidation:{...lifecycle.settings().consolidation,minChanges:1},working:{...lifecycle.settings().working,minChanges:1}});
  const event=async (stream:'memory'|'conversation')=>stream==='memory'?await recordMemoryLifecycleEvent(store.db,randomUUID(),'episode'):await recordConversationLifecycleEvent(store.db,randomUUID());
  await event('memory');const draining=lifecycle.tick();await ready;await control.command('pause',await command(control));await event('memory');await event('conversation');
  await control.command('resume',await command(control));release();await draining;
  await lifecycle.tick();assert.equal(calls,1,'resume did not create integration for the paused gap');assert.equal(working,1,'independent working lane is preserved');
  await event('memory');await lifecycle.tick();assert.equal(calls,2,'later authorized increment is handled');
});

test('owner resume preserves the already frozen extraction round while retiring the unadmitted gap',async t=>{
 const store=await fixture(t),control=new MemoryAutomation(store),lifecycle=new MemoryLifecycle(store,()=>true);
 let release!:()=>void,entered!:()=>void;const held=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve),seen:string[]=[];
 t.after(()=>lifecycle.close());
 lifecycle.automaticAdmission=async ()=>await control.accepting();control.onResume=async ()=>await lifecycle.resumeAutomaticBacklog();
 await lifecycle.register({id:'extraction',version:'generated-admitted-round',stream:'evidence',async run(window,checkpoint){seen.push(...window.ids);if(seen.length===1){entered();await held;await checkpoint('generated-first-window');}}});
 await lifecycle.configure({...lifecycle.settings(),drainWindows:2,extraction:{...lifecycle.settings().extraction,minChanges:1,maxItems:1}});
 const emit=async ()=>{const id=randomUUID();await store.db.transaction(tx=>writeChanges(tx,[id],'upsert'));return id;};
 const first=await emit(),second=await emit();await emit();await emit();
 const running=lifecycle.tick();await started;const approved=(await lifecycle.view()).extensions[0].drainThrough!;assert.ok(approved);
 await control.command('pause',await command(control));await emit();
 try{
  await control.command('resume',await command(control));
  assert.equal((await lifecycle.view()).extensions[0].drainThrough,approved,'resume must retain the durable bounded admission rather than ACK its unprocessed tail');
 }finally{release();await running;}
 await lifecycle.tick();await lifecycle.tick();
 assert.deepEqual(seen,[first,second],'only the frozen round is recovered; neither unregistered history nor the paused gap is newly authorized');
 assert.equal((await lifecycle.view()).extensions[0].lastRun!.through,approved,'the completion receipt records the processed boundary, not the retired gap');
 const after=await emit();await lifecycle.tick();await lifecycle.tick();assert.deepEqual(seen,[first,second,after]);
});

test('resume rollback retains the admitted round and a command replay never moves its deferred gap boundary',async t=>{
 const store=await fixture(t),control=new MemoryAutomation(store),lifecycle=new MemoryLifecycle(store,()=>true);
 t.after(()=>lifecycle.close());lifecycle.automaticAdmission=async ()=>await control.accepting();
 await lifecycle.register({id:'extraction',version:'generated',stream:'evidence',async run(){}});
 await lifecycle.configure({...lifecycle.settings(),drainWindows:2,extraction:{...lifecycle.settings().extraction,minChanges:1,maxItems:1}});
 const emit=async ()=>await store.db.transaction(tx=>writeChanges(tx,[randomUUID()],'upsert'));
 await emit();await emit();await lifecycle.tick();await control.command('pause',await command(control));await emit();
 const before=String((await store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id='mls:extraction'"))!.json),resume=await command(control);
 control.onResume=async ()=>{await lifecycle.resumeAutomaticBacklog();throw Error('Generated participant failure');};
 await assert.rejects(async ()=>await control.command('resume',resume),/Generated participant failure/);
 assert.equal(await control.accepting(),false);assert.equal((await control.state()).revision,resume.expectedRevision);
 assert.equal((await store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id='mls:extraction'"))!.json,before);
 assert.equal(await store.db.get("SELECT 1 FROM memory_control_state WHERE kind='mem_ctrl_cmd' AND item_id=$1", [resume.operationId]),undefined);
 control.onResume=async ()=>await lifecycle.resumeAutomaticBacklog();await control.command('resume',resume);
 const committed=String((await store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id='mls:extraction'"))!.json);
 await emit();await control.command('resume',resume);
 assert.equal((await store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id='mls:extraction'"))!.json,committed,'replaying a command cannot retire later arrivals');
});

test('a failing post-commit cleanup preserves the command receipt and retry cannot repeat its effects',async t=>{
  const control=new MemoryAutomation(await fixture(t)),stop=await command(control);let cleanups=0;
  control.onStop=()=>()=>{cleanups++;assert.equal(control.store.db.inTransaction,false);throw Error('Generated local cleanup failure');};
  await assert.rejects(async ()=>await control.command('stop',stop),error=>error instanceof AggregateError&&
    error.message==='PostgreSQL afterCommit hook failed'&&error.errors.length===1&&
    error.errors[0] instanceof Error&&error.errors[0].message==='Generated local cleanup failure');
  assert.equal(await control.accepting(),false);assert.equal((await control.state()).revision,2);assert.equal(cleanups,1);
  assert.equal((await control.command('stop',stop)).state,'paused');assert.equal((await control.state()).revision,2);assert.equal(cleanups,1);
});

test('replayed pause, freeze and release keep the revision and fence holder, and a foreign release cannot clear it',async t=>{
  const control=new MemoryAutomation(await fixture(t));
  const pause=await command(control);await control.command('pause',pause);const paused=(await control.state()).revision;
  await control.command('pause',pause);assert.equal((await control.state()).revision,paused);
  await control.command('resume',await command(control));assert.equal(await control.accepting(),true);
  const holder=randomUUID(),foreign=randomUUID();
  await control.freeze(holder);const frozen=await control.state(),frozenRevision=frozen.revision;
  assert.equal(frozen.barrier,holder);
  await control.freeze(holder);assert.equal((await control.state()).revision,frozenRevision);assert.equal((await control.state()).barrier,holder);
  await assert.rejects(async ()=>await control.freeze(foreign),/Another Memory switch/);
  await assert.rejects(async ()=>await control.release(foreign),/Memory switch fence changed/);
  assert.equal((await control.state()).revision,frozenRevision);assert.equal((await control.state()).barrier,holder);
  await control.release(holder);const released=await control.state();
  assert.equal(released.barrier,undefined);assert.ok(released.generation>frozen.generation);
  await control.release(holder);assert.equal((await control.state()).revision,released.revision);assert.equal((await control.state()).generation,released.generation);
  await control.freeze(holder);assert.equal((await control.state()).barrier,undefined,'a stale freeze replay must not re-acquire the released fence');
  assert.equal((await control.state()).revision,released.revision);
  const later=randomUUID();await control.freeze(later);await control.freeze(holder);await control.release(holder);
  assert.equal((await control.state()).barrier,later,'replayed old freeze and release commands never clear another holder');
  await control.release(later);assert.equal((await control.state()).barrier,undefined);
});

test('a persisted freeze survives restart and the recorded holder releases it without hanging admission',async t=>{
  const store=await fixture(t),holder=randomUUID();
  let control=new MemoryAutomation(store);await control.freeze(holder);assert.equal(await control.accepting(),false);
  control=new MemoryAutomation(store);
  assert.equal((await control.state()).barrier,holder);assert.equal(await control.accepting(),false);
  await assert.rejects(async ()=>await control.release(randomUUID()),/Memory switch fence changed/);
  assert.equal(await control.accepting(),false);
  await control.release(holder);assert.equal((await control.state()).barrier,undefined);assert.equal(await control.accepting(),true);
});

test('the candidate ledger refuses new automatic work while frozen and resumes according to the durable setting after release',async t=>{
  const store=await fixture(t),control=new MemoryAutomation(store);
  const grants=new MemoryInputAuthorization(store,async ()=>await control.accepting()),sources=new SourceStore(store,undefined,grants);
  await sources.register({id:'generated',name:'Generated admission',kind:'custom',deviceId:'generated',platform:'import'});
  const receive=(externalId:string)=>sources.upsert('generated',{externalId,revision:'1',observedAt:'2020-01-01T00:00:00Z',text:'Generated original '+externalId,kind:'message',layer:'original'});
  const holder=randomUUID();await control.freeze(holder);
  const frozen=await receive('frozen');assert.equal(await grants.available('generated',frozen.id),false,'frozen admission must not authorize a new automatic receipt');
  await control.release(holder);
  const resumed=await receive('resumed');assert.equal(await grants.available('generated',resumed.id),true,'release restores automatic admission while enabled');
  assert.equal(await grants.available('generated',frozen.id),false,'release never retroactively authorizes the frozen gap');
  await control.command('pause',await command(control));const pausedHolder=randomUUID();await control.freeze(pausedHolder);await control.release(pausedHolder);
  const paused=await receive('paused');assert.equal(await grants.available('generated',paused.id),false,'release preserves a paused desired setting');
  await control.command('resume',await command(control));
  const after=await receive('after-resume');assert.equal(await grants.available('generated',after.id),true);
});
