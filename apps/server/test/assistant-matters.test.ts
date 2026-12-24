import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {EvidenceDependencies} from '@mote/shared';
import {ZodError} from 'zod';
import {AssistantMatters,type MatterAuthority} from '../src/assistant-matters.js';
import {EvidenceStore as Store,StoreError} from '../src/evidence-store.js';
import {TaskRecords,type AssertTaskCurrent} from '../src/task-records.js';

const conflict=(error:unknown)=>error instanceof StoreError&&error.statusCode===409;
const invalid=(error:unknown)=>error instanceof ZodError;
const dependencies=(ids:string[]=[]):EvidenceDependencies=>({version:1,complete:true,ids});
const currentOriginals=(store:Store):AssertTaskCurrent=>async ids=>{
  if((await Promise.all(ids.map(async id=>!await store.isCurrentEvidence(id)))).some(Boolean))throw new StoreError('Generated authorization changed',409);
};
async function capture(store:Store,title:string,body:string,sourceId?:string){
  const id=randomUUID();
  await store.ingest({id,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:sourceId?'file':'screen',
    capturedAt:'2026-10-01T00:00:00Z',durationMs:0,windowTitle:title,ocrText:body,
    ...(sourceId?{provenance:{sourceId,externalId:'generated-item',revision:'1',layer:'original' as const}}:{})});
  return id;
}
function authorityFor(store:Store,allowed:Set<string>,tasks?:TaskRecords):MatterAuthority{
  return {
    currentEvidence:async ids=>(await Promise.all(ids.map(async id=>{
      if(!allowed.has(id))return [];
      const record=(await store.evidence([id]))[0];
      if(!record)return [];
      return [{id,title:record.windowTitle||record.appName||'',sourceId:record.provenance?.sourceId,
        deviceId:record.deviceId,at:record.capturedAt}];
    }))).flat(),
    currentTask:async id=>{
      if(!tasks)return undefined;
      try{
        const task=await tasks.get(id);
        return {id:task.id,state:task.state,revision:task.revision,updatedAt:task.updatedAt};
      }catch{return undefined;}
    },
  };
}

test('matter create, edit, pause, resume and archive round trip survives restart',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-roundtrip-'));let store=await openTestStore(directory);
  t.after(async ()=>{try{await store.close();}catch{}rmSync(directory,{recursive:true,force:true});});
  let matters=new AssistantMatters(store),tasks=new TaskRecords(store);
  const a=await capture(store,'Generated A title','Generated A body'),b=await capture(store,'Generated B title','Generated B body');
  const authority=authorityFor(store,new Set([a,b]),tasks);
  const task=await tasks.create({operationId:randomUUID(),kind:'generated.matter',requestId:randomUUID(),
    input:{goal:'Generated linked task'},evidenceDependencies:dependencies([a])},currentOriginals(store));
  const create={type:'create' as const,requestId:randomUUID(),goal:'Generated matter goal',scope:{kind:'all' as const},
    taskIds:[task.id],evidenceIds:[a],correction:'Generated initial owner wording'};
  const created=await matters.command(create,authority);
  assert.equal(created.state,'active');assert.equal(created.revision,1);assert.equal(created.createdAt,created.updatedAt);
  assert.deepEqual(await matters.command(structuredClone(create),authority),created,'a lost create response replays one matter');
  await assert.rejects(async ()=>await matters.command({...create,goal:'Generated different goal'},authority),conflict,'the same request ID cannot change content');

  const edited=await matters.command({type:'edit',matterId:created.id,expectedRevision:1,goal:'Generated corrected goal',
    evidenceIds:[b,a],correction:'Generated explicit owner correction'},authority);
  assert.equal(edited.revision,2);assert.equal(edited.goal,'Generated corrected goal');
  assert.deepEqual(edited.evidenceIds,[a,b].sort());assert.equal(edited.correction,'Generated explicit owner correction');
  const paused=await matters.command({type:'pause',matterId:edited.id,expectedRevision:2},authority);
  assert.equal(paused.state,'paused');assert.equal(paused.revision,3);
  const resumed=await matters.command({type:'resume',matterId:paused.id,expectedRevision:3},authority);
  assert.equal(resumed.state,'active');assert.equal(resumed.revision,4);
  const archived=await matters.command({type:'archive',matterId:resumed.id,expectedRevision:4},authority);
  assert.equal(archived.state,'archived');assert.equal(archived.revision,5);assert.ok(archived.archivedAt);
  assert.equal(await matters.automaticWorkAllowed(archived.id),false);
  assert.deepEqual((await matters.page({state:'archived'})).items.map(item=>item.id),[created.id]);
  assert.deepEqual((await matters.page({state:'active'})).items,[]);
  await assert.rejects(async ()=>await matters.command({type:'edit',matterId:archived.id,expectedRevision:5,goal:'Generated late edit'},authority),conflict);
  await assert.rejects(async ()=>await matters.command({type:'pause',matterId:archived.id,expectedRevision:5},authority),conflict);

  await store.close();store=await openTestStore(directory);matters=new AssistantMatters(store);tasks=new TaskRecords(store);
  assert.deepEqual(await matters.get(created.id),archived,'the archived matter survives restart');
  assert.equal((await matters.get(created.id)).goal,'Generated corrected goal');
  assert.equal((await matters.get(created.id)).correction,'Generated explicit owner correction');
  assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='assistant_matter_revisions'"),undefined);
});

test('GO3-01 a model-supplied travel template is kept while an omitted template defaults to project',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-template-')),store=await openTestStore(directory),matters=new AssistantMatters(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store,'Generated template title','Generated template body'),authority=authorityFor(store,new Set([a]));
  const travel=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated travel matter',template:'travel',
    scope:{kind:'all'},evidenceIds:[a]},authority);
  assert.equal(travel.template,'travel');
  const plain=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated default matter',scope:{kind:'all'},evidenceIds:[a]},authority);
  assert.equal(plain.template,'project','an omitted model template is stored as project');
  assert.equal((await matters.get(plain.id)).template,'project');
});

test('GO3-02 a model template outside the list is stored as project instead of failing',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-template-fallback-')),store=await openTestStore(directory),matters=new AssistantMatters(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store,'Generated fallback title','Generated fallback body'),authority=authorityFor(store,new Set([a]));
  const outside=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated outside matter',template:'person',
    scope:{kind:'all'},evidenceIds:[a]},authority);
  assert.equal(outside.template,'project','person is a Memory identity, not a matter template');
  const arbitrary=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated arbitrary matter',template:'someday',
    scope:{kind:'all'},evidenceIds:[a]},authority);
  assert.equal(arbitrary.template,'project');
  const reloaded=new AssistantMatters(store);
  assert.equal((await reloaded.get(arbitrary.id)).template,'project','the fallback value is what is stored');
});

test('GO3-03 editing a matter template advances the revision and persists across reload',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-template-edit-')),store=await openTestStore(directory),matters=new AssistantMatters(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store,'Generated reading title','Generated reading body'),authority=authorityFor(store,new Set([a]));
  const created=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated reading matter',scope:{kind:'all'},evidenceIds:[a]},authority);
  const edited=await matters.command({type:'edit',matterId:created.id,expectedRevision:created.revision,template:'reading'},authority);
  assert.equal(edited.revision,created.revision+1);
  assert.equal(edited.template,'reading');
  assert.equal(edited.goal,created.goal,'the template edit leaves the owner goal unchanged');
  const reloaded=await new AssistantMatters(store).get(created.id);
  assert.equal(reloaded.revision,2);
  assert.equal(reloaded.template,'reading');
  await assert.rejects(async ()=>await matters.command({type:'edit',matterId:edited.id,expectedRevision:edited.revision,template:'reading'},authority),
    error=>error instanceof StoreError&&error.statusCode===400,'repeating the same template is not a change');
  assert.equal((await matters.get(edited.id)).revision,2,'a refused no-op template edit writes nothing');
});

test('two clients see a revision conflict instead of overwriting the other end',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-conflict-')),store=await openTestStore(directory),matters=new AssistantMatters(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store,'Generated conflict title','Generated conflict body'),authority=authorityFor(store,new Set([a]));
  const created=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated shared goal',scope:{kind:'all'},evidenceIds:[a]},authority);
  const left=new AssistantMatters(store),right=new AssistantMatters(store);
  const paused=await left.command({type:'pause',matterId:created.id,expectedRevision:1},authority);
  await assert.rejects(async ()=>await right.command({type:'edit',matterId:created.id,expectedRevision:1,goal:'Generated stale client goal'},authority),conflict);
  assert.equal((await right.get(created.id)).state,'paused');assert.equal((await right.get(created.id)).revision,paused.revision);
  assert.equal((await right.get(created.id)).goal,'Generated shared goal','the losing client did not overwrite the winner');
  const archived=await right.command({type:'archive',matterId:created.id,expectedRevision:2},authority);
  assert.equal(archived.state,'archived');assert.equal((await left.get(created.id)).revision,3);
});

test('pause blocks new automatic work while existing tasks keep their own lifecycle',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-pause-')),store=await openTestStore(directory),matters=new AssistantMatters(store),tasks=new TaskRecords(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store,'Generated pause title','Generated pause body'),authority=authorityFor(store,new Set([a]),tasks);
  const task=await tasks.create({operationId:randomUUID(),kind:'generated.matter',requestId:randomUUID(),
    input:{goal:'Generated existing task'},evidenceDependencies:dependencies([a])},currentOriginals(store));
  const created=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated pause goal',scope:{kind:'all'},taskIds:[task.id]},authority);
  assert.equal(await matters.automaticWorkAllowed(created.id),true);
  const paused=await matters.command({type:'pause',matterId:created.id,expectedRevision:1},authority);
  assert.equal(paused.state,'paused');
  assert.equal(await matters.automaticWorkAllowed(created.id),false);
  await assert.rejects(async ()=>await matters.assertAutomaticWorkAllowed(created.id),conflict);
  assert.deepEqual(await tasks.get(task.id),task,'pausing a matter does not cancel or rewrite existing work');
  assert.equal((await tasks.setState(task.id,task.revision,'running')).state,'running','existing work keeps its own rules');
  const resumed=await matters.command({type:'resume',matterId:created.id,expectedRevision:2},authority);
  assert.equal(await matters.automaticWorkAllowed(created.id),true);
  const archived=await matters.command({type:'archive',matterId:resumed.id,expectedRevision:3},authority);
  assert.equal(archived.state,'archived');assert.equal(await matters.automaticWorkAllowed(created.id),false);
});

test('deleting linked evidence removes its title and task answer without hiding the matter goal',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-delete-')),store=await openTestStore(directory),matters=new AssistantMatters(store),tasks=new TaskRecords(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const deleted=await capture(store,'Generated deleted title','Generated deleted body'),visible=await capture(store,'Generated visible title','Generated visible body');
  const authority=authorityFor(store,new Set([deleted,visible]),tasks),authorize=currentOriginals(store);
  const task=await tasks.create({operationId:randomUUID(),kind:'generated.matter',requestId:randomUUID(),
    input:{goal:'Generated linked task'},evidenceDependencies:dependencies([deleted])},authorize);
  const result=await tasks.saveResult(task.id,task.revision,{answer:'Generated linked task answer body'},dependencies([deleted]),authorize);
  const created=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated durable goal',scope:{kind:'all'},
    taskIds:[task.id],evidenceIds:[deleted,visible]},authority);
  const before=await matters.detail(created.id,authority);
  assert.deepEqual(new Set(before.linkedEvidence.map(item=>item.id)),new Set([deleted,visible]));
  assert.match(JSON.stringify(before),/Generated deleted title/);assert.equal(before.coverage.evidence,'complete');

  await store.delete(deleted);
  const after=await matters.detail(created.id,authority);
  assert.deepEqual(after.linkedEvidence.map(item=>item.id),[visible],'deleted evidence is not shown as current');
  assert.equal(after.coverage.evidence,'partial');assert.equal(after.coverage.tasks,'complete');
  assert.equal(after.matter.goal,'Generated durable goal','owner-authored matter content remains');
  assert.equal((await tasks.get(task.id)).state,'stale');
  assert.equal(after.linkedTasks[0].state,'stale','the stale task link stays visible as metadata only');
  await assert.rejects(async ()=>await tasks.result(task.id,result.revision,authorize),conflict);
  assert.doesNotMatch(JSON.stringify(after),/Generated deleted title|Generated deleted body|Generated linked task answer body/);
});

test('a saved scope never authorizes links or disclosure after current access is revoked',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-scope-')),store=await openTestStore(directory),matters=new AssistantMatters(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store,'Generated scoped A','Generated scoped A body','generated-source-a');
  const b=await capture(store,'Generated scoped B','Generated scoped B body','generated-source-b');
  const allowed=new Set([a,b]),authority=authorityFor(store,allowed);
  const scope={kind:'selection' as const,sourceIds:['generated-source-a']};
  await assert.rejects(async ()=>await matters.command({type:'create',requestId:randomUUID(),goal:'Generated invalid scope',scope,evidenceIds:[b]},authority),conflict,
    'a link outside the saved selection is refused');
  const created=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated scoped goal',scope,evidenceIds:[a]},authority);
  assert.deepEqual((await matters.detail(created.id,authority)).linkedEvidence.map(item=>item.id),[a]);

  allowed.delete(a);
  const after=await matters.detail(created.id,authority);
  assert.deepEqual(after.linkedEvidence,[],'the stored scope snapshot is not a current grant');
  assert.equal(after.coverage.evidence,'partial');
  assert.equal(after.matter.goal,'Generated scoped goal');
  await assert.rejects(async ()=>await matters.command({type:'edit',matterId:created.id,expectedRevision:1,evidenceIds:[a]},authority),conflict,
    'an edit rechecks current access instead of trusting creation-time scope');
});

test('typed commands reject model-injected state and keyword completion',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-commands-')),store=await openTestStore(directory),matters=new AssistantMatters(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store,'Generated command title','Generated command body'),authority=authorityFor(store,new Set([a]));
  await assert.rejects(async ()=>await matters.command({type:'create',requestId:randomUUID(),goal:'Generated goal',scope:{kind:'all'},state:'completed'},authority),invalid);
  await assert.rejects(async ()=>await matters.command({type:'create',requestId:randomUUID(),goal:'   ',scope:{kind:'all'}},authority),invalid);
  const created=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated goal',scope:{kind:'all'},evidenceIds:[a]},authority);
  await assert.rejects(async ()=>await matters.command({type:'edit',matterId:created.id,expectedRevision:1,goal:'Generated goal'},authority),
    error=>error instanceof StoreError&&error.statusCode===400,'an edit that repeats every value is refused');
  assert.equal((await matters.get(created.id)).revision,1,'a refused no-op edit writes nothing');
  await assert.rejects(async ()=>await matters.command({type:'edit',matterId:created.id,expectedRevision:1},authority),invalid);
  await assert.rejects(async ()=>await matters.command({type:'edit',matterId:created.id,expectedRevision:1,status:'completed'},authority),invalid);
  await assert.rejects(async ()=>await matters.command({type:'complete',matterId:created.id,expectedRevision:1},authority),invalid);
  assert.equal((await matters.get(created.id)).revision,1,'refused commands write nothing');
});

test('matter goals and corrections survive restart',async t=>{
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'mote-matters-private-')));
  let store=await openTestStore(directory),matters=new AssistantMatters(store);
  t.after(async ()=>{try{await store.close();}catch{}rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store,'Generated private title','Generated private body'),authority=authorityFor(store,new Set([a]));
  const created=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated private matter goal',scope:{kind:'all'},
    evidenceIds:[a],correction:'Generated private correction'},authority);
  await store.close();store=await openTestStore(directory);matters=new AssistantMatters(store);
  assert.deepEqual(await matters.get(created.id),created);
  assert.equal((await matters.get(created.id)).correction,'Generated private correction');
});

test('reinstalling the Epoch 8 schema keeps live matters without recreating retired revision history',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-matters-upgrade-')),store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const matters=new AssistantMatters(store);
  const a=await capture(store,'Generated upgrade title','Generated upgrade body'),authority=authorityFor(store,new Set([a]));
  const created=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated upgrade matter',scope:{kind:'all'},evidenceIds:[a]},authority);
  const {installPgEpoch8Schema}=await import('../src/pg-schema.js');
  await installPgEpoch8Schema(store.db);
  const reopened=new AssistantMatters(store);
  assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='assistant_matter_revisions'"),undefined);
  assert.deepEqual(await reopened.get(created.id),created);
  await installPgEpoch8Schema(store.db);
  assert.equal((await store.db.get("SELECT to_regclass('assistant_matter_revisions') AS retired"))?.retired,null);
  assert.deepEqual(await new AssistantMatters(store).get(created.id),created);
});
