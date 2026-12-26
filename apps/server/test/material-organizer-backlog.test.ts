import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {FileAttachments} from '../src/file-attachments.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MaterialOrganizerRuntime} from '../src/material-organizers.js';
import {Operations} from '../src/operations.js';

async function fixture(t:import('node:test').TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-organizer-backlog-')),store=await openTestStore(directory),sources=new SourceStore(store),files=new FileStore(store,sources),materials=new MaterialStore(store),organizers=new MaterialOrganizerRuntime(store,materials),archived=new ArchivedFileStore(store);
 await sources.register({id:'generated',name:'Generated source',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'});
 t.after(async()=>{await organizers.close();await organizers.executor.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 return {store,sources,files,materials,organizers,archived};
}
const item=(externalId:string,revision='1',text='Generated original '+externalId)=>({externalId,revision,text,observedAt:'2026-10-01T00:00:00Z',kind:'message' as const,layer:'original' as const});

test('a bounded publication wave does not run selectors across a thousand unrelated pending source identities',async t=>{
 const {sources,organizers,materials,store}=await fixture(t);let selections=0;
 const select=organizers.registry.select.bind(organizers.registry);organizers.registry.select=record=>{selections++;return select(record);};
 for(let offset=0;offset<1000;offset+=500)await sources.upsertBatch('generated',Array.from({length:500},(_,index)=>item(String(offset+index))));
 assert.equal(await organizers.tick(200),200);
 assert.equal(Number((await store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_head' AND current"))!.n),200);
 assert.ok(selections<=2000,`Source identity validation must remain bounded; observed ${selections} selector calls`);
 for(let index=0;index<200;index++)assert.ok(await materials.get(materialId('generated',String(index))));
 assert.equal((await organizers.status()).pendingSteps,0,'the real drain fills every publication wave, not only its first eight slots');
});

for(const change of ['revision','delete','attachment'] as const)test(`a source-item snapshot held during ${change} rejects its late publication`,async t=>{
 const {sources,organizers,materials,store,files,archived}=await fixture(t);
 const original=await archived.put({name:'generated.txt',mimeType:'text/plain',bytes:Buffer.from('Generated attachment')});
 const parent=await sources.upsert('generated',{...item('parent'),document:{attachments:[{id:original.id,name:original.name,mimeType:original.mimeType}]}});await archived.attach(parent.id,[original.id]);
 let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),held=new Promise<void>(resolve=>release=resolve);
 // Pause the actual asynchronous snapshot boundary while tick() uses normal
 // discovery, claim, source reading and commit fences. No internal step is made.
 const boundary=organizers as unknown as {readSourceHead:(sourceId:string,externalId:string,signal:AbortSignal)=>Promise<unknown>};
 const read=boundary.readSourceHead.bind(organizers);let paused=false;
 boundary.readSourceHead=async(...args)=>{const value=await read(...args);if(args[1]==='parent'&&!paused){paused=true;enter();await held;}return value;};
 const running=organizers.tick(200);await entered;
 if(change==='revision')await sources.upsert('generated',item('parent','2','Generated current revision'));
 else if(change==='delete')await store.delete(parent.id);
 else await new FileAttachments(files).prepare(parent.id,original.id,{mimeType:'text/plain'},()=>{});
 release();await running;
 const id=materialId('generated','parent');assert.equal(await materials.get(id),undefined,'the old in-flight snapshot must not publish');
 assert.ok(await store.db.get("SELECT 1 FROM jobs WHERE kind='material.organizer' AND state='superseded'"));
 await organizers.tick(200);
 if(change==='revision')assert.match((await materials.read(id)).text,/Generated current revision/);
 else if(change==='attachment')assert.equal((await materials.get(id))!.memberCount,2);
 else assert.equal(await materials.get(id),undefined);
 const operations=new Operations(store),operation=(await operations.page({kind:'material-organizer'})).items[0]!;
 assert.equal(operation.state,'succeeded','the current replacement, not its stale predecessor, defines task status');
 const detail=await operations.detail(operation.id);
 assert.equal(detail.steps.filter(step=>step.current).length,1);
 assert.ok(detail.steps.some(step=>!step.current&&step.state==='superseded'),'obsolete work remains in history');
});

test('restart repairs legacy organizer membership without rerunning successful or stale steps',async t=>{
 const {sources,organizers,store,materials}=await fixture(t);
 await sources.upsert('generated',item('legacy'));
 await organizers.tick();
 await sources.upsert('generated',item('legacy','2','Generated replacement'));
 await organizers.tick();
 const operation=(await new Operations(store).page({kind:'material-organizer'})).items[0]!;
 await organizers.close();await organizers.executor.close();
 // Reproduce the old read model: every generation was counted as current.
 const old=(await store.db.get('SELECT id FROM jobs WHERE operation_id=$1 ORDER BY created_at,id LIMIT 1', [operation.id]))!;
 await store.db.run("UPDATE jobs SET state='superseded',error='input_changed' WHERE id=$1", [old.id]);
 await store.db.run("UPDATE jobs SET slot='',generation='',active=true WHERE operation_id=$1", [operation.id]);
 assert.equal((await new Operations(store).detail(operation.id)).operation.state,'superseded');
 const receipts=await store.db.all('SELECT id,state,attempts,input FROM jobs ORDER BY id'),revision=(await materials.get(materialId('generated','legacy')))!.revision;
 const reopened=await openTestStore(store.directory),currentMaterials=new MaterialStore(reopened),restarted=new MaterialOrganizerRuntime(reopened,currentMaterials);
 try{
  await restarted.initialize();
  const detail=await new Operations(reopened).detail(operation.id);
  assert.equal(detail.operation.state,'succeeded');assert.equal(detail.steps.filter(step=>step.current).length,1);
  assert.equal(detail.steps.find(step=>step.id===old.id)!.current,false);
  await restarted.tick();
  assert.deepEqual(await reopened.db.all('SELECT id,state,attempts,input FROM jobs ORDER BY id'),receipts);
  assert.equal((await currentMaterials.get(materialId('generated','legacy')))!.revision,revision);
 }finally{await restarted.close();await restarted.executor.close();await reopened.close();}
});

test('a failed current organizer generation remains visible after its predecessor is superseded',async t=>{
 const {sources,organizers,store}=await fixture(t);
 await sources.upsert('generated',item('failed-current'));await organizers.tick();
 const organizer=organizers.registry.get('mote.source-item')!,build=organizer.build;
 organizer.build=()=>{throw Error('Generated current publication failure');};
 try{
  await sources.upsert('generated',item('failed-current','2'));
  await assert.rejects(organizers.tick(),/Generated current publication failure/);
  const operations=new Operations(store),operation=(await operations.page({kind:'material-organizer'})).items[0]!,detail=await operations.detail(operation.id);
  assert.equal(operation.state,'failed');assert.equal(detail.steps.filter(step=>step.current).length,1);
  assert.equal(detail.steps.find(step=>step.current)!.state,'failed');
  assert.ok(detail.steps.some(step=>!step.current&&step.state==='succeeded'));
 }finally{organizer.build=build;}
});

test('a drain overlapping a snapshot observes work queued after that snapshot',async t=>{
 const {sources,organizers,materials}=await fixture(t);
 const gate=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>();
 const boundary=organizers as unknown as {readSourceHead:(sourceId:string,externalId:string,signal:AbortSignal)=>Promise<unknown>};
 const read=boundary.readSourceHead.bind(organizers);
 t.mock.method(boundary,'readSourceHead',async(...args:Parameters<typeof read>)=>{
  const snapshot=await read(...args);
  if(args[1]==='first'){entered.resolve();await gate.promise;}
  return snapshot;
 });
 await sources.upsert('generated',item('first'));
 const running=organizers.tick();
 await entered.promise;
 let drain:Promise<number>;
 try{
  await sources.upsert('generated',item('second'));
  drain=organizers.tick();
 }finally{gate.resolve();}
 await running;
 assert.ok(await drain>0,'an overlapping drain must not report an empty queue');
 assert.ok(await materials.get(materialId('generated','second')));
});
