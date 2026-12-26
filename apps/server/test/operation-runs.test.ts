import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {InsightRuns} from '../src/insight-runs.js';
import {Operations} from '../src/operations.js';
import {ImportStore} from '../src/imports.js';
import {SourceStore} from '../src/sources.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {linkOperationParent} from '../src/operation-projection.js';
import {safeError} from '../src/diagnostics.js';
async function fixture(t:any){const directory=mkdtempSync(join(tmpdir(),'mote-operation-runs-')),store=await openTestStore(directory),executor=new ExecutionEngine(store);t.after(async()=>{await executor.close();await store.close();rmSync(directory,{recursive:true,force:true});});return {store,executor,operations:new Operations(store)};}

test('one import links originals to later engine work and generation changes atomically',async t=>{
 const {store,executor,operations}=await fixture(t),sources=new SourceStore(store),files=new ArchivedFileStore(store),imports=new ImportStore(store,files,sources,{executor});
 const job=await imports.create({processing:'automatic',files:[{name:'generated-one.txt',dataBase64:Buffer.from('Generated first original').toString('base64')},{name:'generated-two.txt',dataBase64:Buffer.from('Generated second original').toString('base64')}]});
 const completed=await imports.prepare(job.id);assert.equal(completed.status,'completed');assert.equal(completed.captureIds.length,2);const operation=`import:${job.id}`;
 assert.equal((await operations.detail(operation)).operation.counts.succeeded,2);
 executor.register({kind:'fixture.capture',pool:'generated',concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:()=>{}});
 const capture=completed.captureIds[0],old=await executor.enqueue(`capture:${capture}`,'fixture.capture',{revision:'old'},{generation:{slot:'ocr',version:'old'},initial:{state:'failed',attempts:1,availableAt:0,error:'generated_failure'}});
 assert.equal((await operations.detail(operation)).operation.state,'failed');const change=(await operations.page()).changeCursor;
 let rolledBack='';const rollback=Error('generated rollback');
 await assert.rejects(store.db.transaction(async()=>{rolledBack=await executor.enqueue(`file:${completed.captureIds[1]}`,'fixture.capture',{rollback:true});throw rollback;}),error=>error===rollback);assert.equal(await executor.get(rolledBack),undefined);assert.deepEqual((await operations.changes(change)).ids,[]);
 const current=await executor.enqueue(`capture:${capture}`,'fixture.capture',{revision:'new'},{generation:{slot:'ocr',version:'new'}});await executor.drain([current]);
 const detail=await operations.detail(operation);assert.equal(detail.operation.state,'succeeded');assert.equal(detail.operation.counts.succeeded,3);assert.equal(detail.steps.find(step=>step.id===old)?.current,false);assert.equal(detail.steps.find(step=>step.id===current)?.current,true);
 await assert.rejects(async ()=>await linkOperationParent(store,`capture:${capture}`,operation),/cycle/);
 assert.equal((await imports.get(job.id)).operationId,operation);
});

test('reopening the epoch keeps obsolete operation triggers and shadow tables absent while keeping progress exact',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-operation-projection-'));
 let store=await openTestStore(directory);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const legacyTriggers=['operation_link_added','operation_link_changed','operation_link_removed','operation_step_changed','operation_step_removed','operation_memory_changed','operation_memory_removed','operation_changed','operation_created','operation_changes_bounded','operation_child_added','operation_child_changed','operation_child_removed'];
 const legacyTables=['operation_progress','operation_generations','execution_sequence','execution_fairness','run_execution_owners'];
 for(let open=1;open<=3;open++){
  // A legacy SQLite vault is refused. PG reinstallation must preserve
  // real job progress and never recreate the old shadow objects.
  if(open===2)await installPgEpoch8Schema(store.db);
  const executor=new ExecutionEngine(store);
  for(const name of legacyTriggers)assert.equal(Number((await store.db.get("SELECT count(*) n FROM pg_trigger WHERE NOT tgisinternal AND tgname=$1", [name]))?.n),0,`${name} must be absent`);
  for(const name of legacyTables)assert.equal(Number((await store.db.get("SELECT count(*) n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname=$1", [name]))?.n),0,`${name} must be absent`);
  if(open===1){
   executor.register({kind:'fixture.projection',pool:'generated',concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:()=>{}});
   await executor.enqueue('generated:projection','fixture.projection',{});
  }
  // The old trigger projection is gone. Its name now denotes the indexed
  // sequence of committed changes that drives the operation cursor.
  assert.deepEqual((await store.db.all(`SELECT column_name FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='operation_changes' ORDER BY ordinal_position`)).map(row=>row.column_name),['seq','operation_id']);
  assert.ok(await store.db.get("SELECT seq FROM operation_changes WHERE operation_id='generated:projection' AND seq>0"));
  const detail=(await new Operations(store).detail('generated:projection')).operation;
  assert.deepEqual({total:detail.total,waiting:detail.counts.waiting,notScheduled:detail.notScheduled},{total:1,waiting:1,notScheduled:0});
  await executor.close();
  if(open<3){await store.close();store=await openTestStore(directory);}
 }
});

test('insight cancellation fences results and close after engine shutdown does not strand waiters',async t=>{
 const {store,executor,operations}=await fixture(t),runs=new InsightRuns(store,{executor});
 const entered=Promise.withResolvers<AbortSignal>(),held=Promise.withResolvers<void>(),id=randomUUID();
 await runs.start(id,{},async(_observe,signal)=>{
  entered.resolve(signal);await held.promise;
  return {answer:'Generated late report',citations:[],trace:[],runId:randomUUID()};
 });
 const signal=await entered.promise;
 const interrupted=new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
 const closing=executor.close();await interrupted;assert.equal(signal.aborted,true);
 // The engine waits for the physical frame. Return success after revocation.
 held.resolve();await closing;await runs.close();
 assert.equal((await runs.get(id)).error?.code,'interrupted');
 assert.equal((await operations.detail(`insight:${id}`)).operation.state,'failed');
 assert.equal((await runs.get(id)).resultRunId,undefined);
});
