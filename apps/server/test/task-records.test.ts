import {openTestStore} from './helpers/pg-test-harness.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {openManagedPostgres} from '../src/pg-runtime.js';
import type {EvidenceDependencies} from '@mote/shared';
import {EvidenceStore as Store,StoreError} from '../src/evidence-store.js';
import {TaskRecords,type AssertTaskCurrent} from '../src/task-records.js';
import {invalidateTaskEvidence} from '../src/task-evidence.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId} from '../src/materials.js';

const dependencies=(ids:string[]=[]):EvidenceDependencies=>({version:1,complete:true,ids});
const request=(ids:string[]=[])=>({operationId:randomUUID(),kind:'generated.task',requestId:randomUUID(),input:{instruction:'Generated private request'},evidenceDependencies:dependencies(ids)});
const conflict=(error:unknown)=>error instanceof StoreError&&error.statusCode===409;
const ownerInputOnly:AssertTaskCurrent=ids=>assert.deepEqual(ids,[]);
const currentOriginals=(store:Store):AssertTaskCurrent=>async ids=>{if((await Promise.all(ids.map(async id=>!await store.isCurrentEvidence(id)))).some(Boolean))throw new StoreError('Generated scope or version changed',409);};
async function capture(store:Store,text='Generated original'){
  const id=randomUUID();await store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:text});return id;
}

test('lost task responses replay one immutable request after restart and conflicting content is rejected',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-idempotency-'));let store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  let tasks=new TaskRecords(store);const input=request();input.input={instruction:'Generated private request'};
  const initial=await tasks.create(input,ownerInputOnly);
  assert.deepEqual(await tasks.create(structuredClone(input),()=>assert.fail('a replay grants no new work')),initial);
  await assert.rejects(async ()=>await tasks.create({...input,input:{instruction:'Different request'}},ownerInputOnly),conflict);
  assert.equal((await tasks.page()).items.length,1);
  const running=await tasks.setState(initial.id,initial.revision,'running');
  assert.equal(running.revision,2);
  await assert.rejects(async ()=>await tasks.saveResult(initial.id,initial.revision,{answer:'Old worker'},dependencies(),ownerInputOnly),conflict);
  await store.close();store=await openTestStore(directory);tasks=new TaskRecords(store);
  assert.deepEqual(await tasks.create(input,()=>assert.fail('restart replay must not re-admit')),running);
  assert.deepEqual(await tasks.input(initial.id,running.revision,ownerInputOnly),input.input);
  const result={answer:'Generated completed task',citations:[],trace:[],runId:randomUUID()};
  const completed=await tasks.saveResult(initial.id,running.revision,result,dependencies(),ownerInputOnly);
  assert.equal(completed.state,'succeeded');assert.equal(completed.revision,3);
  assert.deepEqual(await tasks.result(initial.id,completed.revision,ownerInputOnly),result);
  await assert.rejects(async ()=>await tasks.saveResult(initial.id,running.revision,{answer:'Second writer'},dependencies(),ownerInputOnly),conflict);
  await assert.rejects(async ()=>await tasks.setState(initial.id,completed.revision,'running'),conflict);
});

test('a competing process cannot invalidate a task write, and private reads leave other writers available',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-contention-')),store=await openTestStore(directory),tasks=new TaskRecords(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  // Target the same request lock in another PostgreSQL backend. A write
  // to an unrelated row would not exercise admission serialization.
  const other=await openTestStore(directory);
  const input=request(),key='task:request:'+input.requestId;
  const contend=async (stage:string)=>other.db.transaction(async tx=>{
    const row=await tx.get('SELECT pg_backend_pid() pid,pg_try_advisory_xact_lock(hashtextextended($1,8)) acquired',[key]);
    assert.notEqual(row!.pid,(await store.db.get('SELECT pg_backend_pid() pid'))!.pid);
    if(!row!.acquired)return false;
    await tx.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)',[stage,key]);
    return true;
  });
  try{
    const task=await tasks.create(input,async ids=>{
      await ownerInputOnly(ids);assert.equal(await contend('during-task'),false);
    });
    assert.equal(store.db.inTransaction,false);
    assert.equal(await contend('after-task'),true);
    assert.deepEqual(await tasks.input(task.id,task.revision,async ids=>{
      await ownerInputOnly(ids);assert.equal(await contend('during-read'),true);
    }),input.input);
    assert.deepEqual(await store.db.all('SELECT key FROM runtime_state WHERE value=$1 ORDER BY key',[key]),[{key:'after-task'},{key:'during-read'}]);
    assert.deepEqual(await tasks.create(input,()=>assert.fail('replay cannot re-authorize')),task);
    assert.equal((await tasks.page()).items.length,1);
  }finally{await other.close();}
});

test('task pages keep stable creation ordering while state changes and newer tasks arrive',async t=>{
  let clock=0;
  const directory=mkdtempSync(join(tmpdir(),'mote-task-pages-')),store=await openTestStore(directory),tasks=new TaskRecords(store,()=>new Date(Date.UTC(2026,9,1)+clock++).toISOString());
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const operationId=randomUUID();
  const records=[];
  for(let i=0;i<5;i++)records.push(await tasks.create({...request(),operationId},ownerInputOnly));
  await tasks.create(request(),ownerInputOnly);
  const first=await tasks.page({operationId,limit:2});
  const changed=first.items[0];await tasks.setState(changed.id,changed.revision,'running');
  await tasks.create({...request(),operationId},ownerInputOnly);
  const second=await tasks.page({operationId,limit:2,cursor:first.nextCursor!}),third=await tasks.page({operationId,limit:2,cursor:second.nextCursor!});
  assert.deepEqual(new Set([...first.items,...second.items,...third.items].map(item=>item.id)),new Set(records.map(item=>item.id)));
  assert.equal(first.items.length+second.items.length+third.items.length,5);assert.equal(third.nextCursor,null);
  assert.deepEqual((await tasks.page({operationId,state:'running'})).items.map(item=>item.id),[changed.id]);
  await assert.rejects(async ()=>await tasks.page({limit:0}));await assert.rejects(async ()=>await tasks.page({cursor:'invalid'}),/Invalid task record cursor/);
});

test('PostgreSQL write failures and interrupted acceptance leave neither private inputs nor idempotency receipts, even in a caller transaction',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-atomic-')),store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const tasks=new TaskRecords(store),before=await store.logicalBytes(),tooLarge=request();
  const accept=await rejectPgWrites(store,'task_records');
  await store.db.transaction(async tx=>{
    await assert.rejects(async ()=>await tasks.create({...tooLarge,input:{body:'Generated pending body '.repeat(300)}},ownerInputOnly),/Generated PostgreSQL write failure/);
    assert.equal(store.db.inTransaction,true);
    assert.deepEqual(await tx.get('SELECT 1 ok'),{ok:1});
  });
  assert.equal((await tasks.page()).items.length,0);assert.equal(await store.logicalBytes(),before);await accept();
  const saved=await tasks.create(tooLarge,ownerInputOnly);
  const result=await rejectPgWrites(store,'task_records','UPDATE');
  await assert.rejects(async ()=>await tasks.saveResult(saved.id,saved.revision,{body:'Generated pending result '.repeat(300)},dependencies(),ownerInputOnly),/Generated PostgreSQL write failure/);await result();
  assert.deepEqual(await tasks.get(saved.id),saved);assert.equal(await tasks.result(saved.id,saved.revision,ownerInputOnly),undefined);
  const interrupted=request();
  await store.db.exec(`CREATE FUNCTION generated_task_interrupt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'generated interruption'; END $$; CREATE TRIGGER generated_task_interrupt AFTER INSERT ON task_records FOR EACH ROW EXECUTE FUNCTION generated_task_interrupt();`);
  await store.db.transaction(async tx=>{
    await assert.rejects(tasks.create(interrupted,ownerInputOnly),/generated interruption/);
    await tx.exec('DROP TRIGGER generated_task_interrupt ON task_records; DROP FUNCTION generated_task_interrupt()');
  });
  assert.equal((await tasks.page()).items.length,1);
  await assert.rejects(store.db.transaction(async ()=>{
    await tasks.create(interrupted,ownerInputOnly);
    throw Error('generated caller rollback');
  }),/generated caller rollback/);
  assert.equal((await tasks.page()).items.length,1);
  assert.equal((await tasks.create(interrupted,ownerInputOnly)).revision,1);
});

test('large task receipts retain every dependency and roll back when a later page fails',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-large-receipt-')),store=await openTestStore(directory),tasks=new TaskRecords(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const original=await capture(store),ids=[...Array.from({length:1100},(_,index)=>`0-generated-${String(index).padStart(4,'0')}`),original];
  const input=request([...ids,original,ids[0]]);
  const authorize:AssertTaskCurrent=selected=>assert.deepEqual(selected,ids);
  await store.db.exec(`CREATE FUNCTION generated_late_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Generated late receipt failure'; END $$;
    CREATE TRIGGER generated_late_receipt_failure BEFORE INSERT ON evidence_links FOR EACH ROW
      WHEN (new.owner_type='task' AND new.target_id='0-generated-1099') EXECUTE FUNCTION generated_late_receipt_failure()`);
  await assert.rejects(async ()=>await tasks.create(input,authorize),/Generated late receipt failure/);
  assert.equal((await tasks.page()).items.length,0);
  assert.equal((await store.db.get("SELECT count(*) AS total FROM evidence_links WHERE owner_type='task'"))!.total,0);
  await store.db.exec('DROP TRIGGER generated_late_receipt_failure ON evidence_links; DROP FUNCTION generated_late_receipt_failure()');
  const task=await tasks.create(input,authorize);
  assert.deepEqual((await tasks.evidenceDependencies(task.id,task.revision,authorize)).ids,ids);
  await store.delete(original);
  assert.equal((await tasks.get(task.id)).state,'stale');
});

test('deleting A erases its frozen inputs and real stored results, leaves B intact and fences late writes',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-delete-')),store=await openTestStore(directory),tasks=new TaskRecords(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store,'Generated secret A'),b=await capture(store,'Generated independent B'),authorize=currentOriginals(store);
  const inputA={...request([a]),input:{body:(await store.evidence([a]))[0].ocrText}},inputB={...request([b]),input:{body:(await store.evidence([b]))[0].ocrText}};
  const aTask=await tasks.create(inputA,authorize),bTask=await tasks.create(inputB,authorize),pending=await tasks.create(request([a]),authorize);
  const both=await tasks.create(request([a,b]),authorize);
  const resultA=await tasks.saveResult(aTask.id,aTask.revision,{answer:(await store.evidence([a]))[0].ocrText,citations:[{id:a}]},dependencies([a]),authorize);
  const resultB=await tasks.saveResult(bTask.id,bTask.revision,{answer:(await store.evidence([b]))[0].ocrText,citations:[{id:b}]},dependencies([b]),authorize);
  await store.delete(a);
  for(const old of [resultA,pending,both]){
    const stale=await tasks.get(old.id);assert.equal(stale.state,'stale');assert.equal(stale.revision,old.revision+1);
    const row=(await store.db.get('SELECT input_json,result_json FROM task_records WHERE id=$1', [old.id]))!;
    assert.equal(row.input_json,null);assert.equal(row.result_json,null);
    await assert.rejects(async ()=>await tasks.input(old.id,stale.revision,authorize),conflict);
    await assert.rejects(async ()=>await tasks.saveResult(old.id,old.revision,{answer:'Late A'},dependencies([a]),authorize),conflict);
  }
  assert.deepEqual(await tasks.get(bTask.id),resultB);assert.deepEqual(await tasks.input(bTask.id,resultB.revision,authorize),inputB.input);
  assert.deepEqual(await tasks.result(bTask.id,resultB.revision,authorize),{answer:'Generated independent B',citations:[{id:b}]});
  assert.deepEqual(await tasks.create(inputA,()=>assert.fail('deleted input must never be restored')),await tasks.get(aTask.id));
  assert.deepEqual(new Set((await tasks.byEvidence(a)).map(task=>task.id)),new Set([aTask.id,pending.id,both.id]));
});

test('result-only evidence is retained in lineage and withdrawal clears the initial input too',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-results-')),store=await openTestStore(directory),tasks=new TaskRecords(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store),b=await capture(store),authorize=currentOriginals(store),task=await tasks.create(request([b]),authorize);
  const completed=await tasks.saveResult(task.id,task.revision,{answer:'Generated derived A and B'},dependencies([a]),authorize);
  assert.equal((await tasks.byEvidence(a))[0].id,task.id);assert.equal((await tasks.byEvidence(b))[0].id,task.id);
  assert.deepEqual(new Set((await tasks.evidenceDependencies(task.id,completed.revision,authorize)).ids),new Set([a,b]));
  await store.db.transaction(()=>store.invalidateSemanticEvidence(a,true));
  assert.equal((await tasks.get(task.id)).state,'stale');
  await assert.rejects(async ()=>await tasks.result(task.id,completed.revision,authorize),conflict);
  assert.equal((await store.db.get('SELECT input_json FROM task_records WHERE id=$1', [task.id]))!.input_json,null);
});

test('source revisions invalidate task recovery inputs and preserve unrelated source tasks',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-source-')),store=await openTestStore(directory),tasks=new TaskRecords(store),sources=new SourceStore(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  await sources.register({id:'generated-source',name:'Generated source',kind:'custom',deviceId:'generated',platform:'import'});
  const item={externalId:'generated-item',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message' as const,layer:'original' as const,text:'Generated old version'};
  const a=await sources.upsert('generated-source',item),b=await capture(store),authorize=currentOriginals(store);
  const old=await tasks.create(request([a.id]),authorize),other=await tasks.create(request([b]),authorize);
  await sources.upsert('generated-source',{...item,revision:'2',observedAt:'2026-10-02T00:00:00Z',text:'Generated new version'});
  assert.equal((await tasks.get(old.id)).state,'stale');assert.deepEqual(await tasks.get(other.id),other);
  await assert.rejects(async ()=>await tasks.saveResult(old.id,old.revision,{},dependencies([a.id]),authorize),conflict);
});

test('derived Material dependencies follow actual original lineage across deletion and pending tasks',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-material-')),store=await openTestStore(directory),tasks=new TaskRecords(store),materials=new MaterialStore(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const raw=await capture(store,'Generated Material original');
  const material=await materials.publish({id:materialId('generated-task','body'),kind:'mote.note',schemaVersion:1,title:'Generated task evidence',origin:{sourceId:'generated-task',externalId:'body',deviceId:'generated'},members:[{id:raw,kind:'capture',ref:'capture:'+raw}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated Material original',memberIds:[raw]}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  const anchor=(await materials.evidenceIds(material.ref))[0],authorize:AssertTaskCurrent=async ids=>{for(const id of ids)assert.ok(await store.isCurrentEvidence(id)||await materials.isCurrentEvidence(id));};
  const pending=await tasks.create({...request([anchor]),input:await materials.read(material.ref,{length:100})},authorize);
  assert.equal((await tasks.byEvidence(raw))[0].id,pending.id);
  await store.delete(raw);
  assert.equal((await tasks.get(pending.id)).state,'stale');assert.equal((await store.db.get('SELECT input_json FROM task_records WHERE id=$1', [pending.id]))!.input_json,null);
});

test('domain cleanup participates in evidence deletion and a failed cleanup rolls back the original and task bodies',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-domain-cleanup-')),store=await openTestStore(directory),tasks=new TaskRecords(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const id=await capture(store),authorize=currentOriginals(store),task=await tasks.create(request([id]),authorize);
  await store.db.exec(`CREATE TABLE generated_task_cards(task_id TEXT PRIMARY KEY,body TEXT);
    CREATE FUNCTION generated_task_cards_retired() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN DELETE FROM generated_task_cards WHERE task_id=new.id; RETURN new; END $$;
    CREATE TRIGGER generated_task_cards_retired AFTER UPDATE OF state ON task_records FOR EACH ROW
      WHEN (new.state='stale' AND old.state!='stale') EXECUTE FUNCTION generated_task_cards_retired();
    CREATE FUNCTION generated_task_cleanup_interrupted() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'generated cleanup interruption'; END $$; CREATE TRIGGER generated_task_cleanup_interrupted BEFORE DELETE ON generated_task_cards FOR EACH ROW EXECUTE FUNCTION generated_task_cleanup_interrupted();`);
  await store.db.run('INSERT INTO generated_task_cards VALUES($1,$2)', [task.id,'Generated derived card']);
  await assert.rejects(async ()=>await store.delete(id),/generated cleanup interruption/);
  assert.equal((await store.evidence([id])).length,1);assert.deepEqual(await tasks.get(task.id),task);assert.deepEqual(await tasks.input(task.id,task.revision,authorize),request().input);
  assert.equal((await store.db.get('SELECT count(*) n FROM generated_task_cards'))!.n,1);
  await store.db.exec('DROP TRIGGER generated_task_cleanup_interrupted ON generated_task_cards; DROP FUNCTION generated_task_cleanup_interrupted()');await store.delete(id);
  assert.equal((await store.db.get('SELECT count(*) n FROM generated_task_cards'))!.n,0);assert.equal((await tasks.get(task.id)).state,'stale');
});

test('private task bodies survive complete backup and never appear in ordinary metadata or error messages',async t=>{
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'mote-task-backup-'))),source=join(directory,'source'),snapshot=join(directory,'snapshot'),target=join(directory,'restored');
  let store=await Store.open(source,{databaseUrl:''});let tasks=new TaskRecords(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const input={...request(),input:{body:'Generated private input marker',model:{id:'generated'}}},task=await tasks.create(input,ownerInputOnly);
  const finished=await tasks.saveResult(task.id,task.revision,{answer:'Generated private result marker'},dependencies(),ownerInputOnly);
  assert.equal(statSync(source).mode&0o777,0o700);assert.equal(statSync(join(source,'pgdata')).mode&0o777,0o700);
  const raw=String((await store.db.get('SELECT input_json::text AS input_json FROM task_records WHERE id=$1', [task.id]))!.input_json);
  const publicValue=JSON.stringify({task:await tasks.get(task.id),page:await tasks.page(),dependencies:await tasks.byEvidence('absent')});assert.ok(!publicValue.includes('Generated private'));
  let circular:any={body:'Generated private input marker'};circular.circular=circular;
  await assert.rejects(async ()=>await tasks.create({...request(),input:circular},ownerInputOnly),error=>error instanceof StoreError&&!String(error).includes('Generated private'));
  await assert.rejects(async ()=>await tasks.saveResult(task.id,finished.revision,{answer:'Generated private result marker'},dependencies(),ownerInputOnly),error=>conflict(error)&&!String(error).includes('Generated private'));
  const bytes=(await store.storageBreakdown()).plugins.find(plugin=>plugin.plugin==='task-records')!.bytes;assert.ok(bytes>raw.length);
  await store.close();
  // Private PostgreSQL archive and its table of contents replace the
  // SQLite copy and file manifest. Restore to an independent postmaster.
  const original=await openManagedPostgres({dataDir:source,databaseUrl:''});
  try{
    await original.dumpDatabase(snapshot);
    assert.equal(statSync(snapshot).mode&0o777,0o600);
    const catalog=execFileSync(original.binaries.pgRestore,['--list',snapshot],{encoding:'utf8'});
    assert.match(catalog,/TABLE DATA public task_records/);
    assert.doesNotMatch(catalog,/Generated private/);
  }finally{await original.stop();}
  const restored=await openManagedPostgres({dataDir:target,databaseUrl:''});
  try{await restored.restoreDatabase(snapshot);}finally{await restored.stop();}
  store=await Store.open(target,{databaseUrl:''});tasks=new TaskRecords(store);
  assert.deepEqual(await tasks.get(task.id),finished);assert.deepEqual(await tasks.input(task.id,finished.revision,ownerInputOnly),input.input);assert.deepEqual(await tasks.result(task.id,finished.revision,ownerInputOnly),{answer:'Generated private result marker'});
  assert.equal((await store.storageBreakdown()).plugins.find(plugin=>plugin.plugin==='task-records')!.bytes,bytes);
});

test('current permission checks are required for every private read and result write, including newly read evidence',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-task-permissions-')),store=await openTestStore(directory),tasks=new TaskRecords(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await capture(store),b=await capture(store),allowed=new Set([a,b]);
  const authorize:AssertTaskCurrent=ids=>{if(ids.some(id=>!allowed.has(id)))throw new StoreError('Generated scope revoked',409);};
  const task=await tasks.create(request([a]),authorize);allowed.delete(a);
  const unresolved=async()=>{throw new StoreError('Generated asynchronous denial',409);};
  await assert.rejects(async ()=>await tasks.create(request(),unresolved),conflict);
  await assert.rejects(async ()=>await tasks.input(task.id,task.revision,unresolved),conflict);
  await assert.rejects(async ()=>await tasks.saveResult(task.id,task.revision,{answer:'Unchecked'},dependencies([b]),unresolved),conflict);
  await assert.rejects(async ()=>await tasks.input(task.id,task.revision,authorize),conflict);
  await assert.rejects(async ()=>await tasks.saveResult(task.id,task.revision,{answer:'Revoked'},dependencies([b]),authorize),conflict);
  allowed.add(a);allowed.delete(b);
  await assert.rejects(async ()=>await tasks.saveResult(task.id,task.revision,{answer:'Mixed scope'},dependencies([b]),authorize),conflict);
  assert.deepEqual(await tasks.get(task.id),task);assert.equal((await tasks.byEvidence(b)).length,0);
  await assert.rejects(async ()=>await tasks.create({...request(),evidenceDependencies:{version:1,complete:false,ids:[a]}},authorize),conflict);
  await store.db.transaction(()=>invalidateTaskEvidence(store,[a]));
  const cancelled=await tasks.create(request(),ownerInputOnly),stopped=await tasks.setState(cancelled.id,cancelled.revision,'cancelled');
  await assert.rejects(async ()=>await tasks.saveResult(cancelled.id,stopped.revision,{},dependencies(),ownerInputOnly),conflict);
});
