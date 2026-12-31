import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import type {QueryScope} from '@mote/shared';
import {AssistantCommitments} from '../src/assistant-commitments.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {AssistantWorkbench} from '../src/assistant-workbench.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {createLocalMemoryOwnerPublication} from '../src/features/memory/publication.js';
import {FileStore} from '../src/files.js';
import {PgTransaction} from '../src/pg-database.js';
import {SourceItemRecipeCatalog} from '../src/source-item-recipe.js';
import {SourceStore} from '../src/sources.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {openTestStore} from './helpers/pg-test-harness.js';

const capturedAt='2025-01-01T00:00:00.000Z',externalId='generated-brief';
const source=(rank:number)=>'fixture-'+rank;

async function fixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-workbench-batch-')),store=await openTestStore(dir);
  const sources=new SourceStore(store),files=new FileStore(store,sources),recipes=new SourceItemRecipeCatalog(store,'1');
  const reader=new EvidenceReader(store,sources,files,undefined,undefined,undefined,undefined,recipes),{memories}=reader;
  t.after(async()=>{reader.dispose();await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  const commitments=new AssistantCommitments(store,reader);
  const workbench=new AssistantWorkbench(store,reader,new AssistantMatters(store),commitments,createLocalMemoryOwnerPublication(memories));
  const put=(rank:number,revision='1')=>sources.upsert(source(rank),{externalId,revision,kind:'message',layer:'original',
    observedAt:revision==='1'?capturedAt:'2025-01-02T00:00:00.000Z',text:'Generated brief '+rank+' revision '+revision});
  async function original(rank:number,kind='custom'){
    await sources.register({id:source(rank),name:'Generated '+rank,kind,deviceId:'fixture',platform:'import'});
    return (await put(rank)).id;
  }
  async function publish(rank:number,...evidenceIds:string[]){
    const at=new Date(Date.UTC(2025,0,1,12)-rank*1000).toISOString(),title='Generated milestone '+rank;
    const claim={title,statement:title+' '+evidenceIds.map(id=>'['+id+']').join(' '),evidenceIds,
      eventTime:{start:at,precision:'instant',basis:'occurred'}};
    const result=await fixtureMemoryResult(memories,{runId:randomUUID(),trace:[],answer:JSON.stringify({memories:[claim]}),
      citations:evidenceIds.map(id=>({id,capturedAt,appName:'Generated',excerpt:''}))});
    const [draft]=(await memories.extract(result,'fixture',{at})).items;
    return (await memories.publish(draft.id,draft.version,at)).id;
  }
  // Transaction-local reads bypass the shared view and its revision retry.
  async function project(scope:QueryScope={kind:'all'}){
    const {spec,data}=await store.db.transaction(()=>workbench.read({template:'project',scope}));
    assert.ok(Array.isArray(data.memories));
    const statuses=spec.components.flatMap(c=>c.type==='status'?[c.textKey]:[]);
    return {page:{ids:data.memories.map(row=>row.id),statuses},names:data.memories.map(row=>row.source)};
  }
  return {store,sources,recipes,reader,memories,commitments,original,put,publish,project};
}

test('project refills slot 20 when the first Memory policy read supersedes the second original',async t=>{
  const {store,sources,recipes,reader,memories,original,put,publish,project}=await fixture(t);
  const originals:string[]=[],ids:string[]=[];
  for(let rank=1;rank<=21;rank++){
    originals.push(await original(rank));
    ids.push(await publish(rank,originals[rank-1]));
  }
  const before=await reader.workbenchMemoryDetails({kind:'all'},{limit:21});
  assert.deepEqual(before.items.map(card=>card.id),ids);
  assert.deepEqual((await project()).page,{ids:ids.slice(0,20),statuses:['limited']});

  const batches=t.mock.method(memories,'lineageEvidence'),lookup=recipes.routesForSourceId.bind(recipes);
  let write:ReturnType<typeof put>|undefined;
  t.mock.method(recipes,'routesForSourceId',async (id:string)=>{
    const routes=await lookup(id),batch=await batches.mock.calls[0]?.result;
    if(id===source(1)&&batch?.byId.has(originals[0])&&batch.byId.has(originals[1])){
      write=put(2,'2');
      await write;
    }
    return routes;
  },{times:1});
  const {page}=await project();
  // A policy error can become a denial. Check the committed replacement separately.
  assert.ok(write,'both originals must be live in the first batch before the first policy check');
  const receipt=await write,head=await sources.getItem(source(2),externalId);
  assert.equal(receipt.duplicate,false);
  assert.notEqual(receipt.id,originals[1]);
  assert.deepEqual([head?.captureId,head?.revision],[receipt.id,'2']);
  assert.equal(await store.isCurrentEvidence(receipt.id),true);
  assert.equal(await store.isCurrentEvidence(originals[1]),false);
  const old=await memories.get(ids[1]);
  assert.deepEqual([old.status,old.staleReason],['stale','evidence_changed']);
  assert.deepEqual(page,{ids:[ids[0],...ids.slice(2)],statuses:[]});
});

test('the final Memory pass reauthorizes unchanged originals after discovery',async t=>{
  const {store,recipes,reader,memories,original,publish,project}=await fixture(t);
  const first=await publish(1,await original(1,'upload')),other=await original(2),second=await publish(2,other);
  const pin=await recipes.resolveForSourceId(source(2)),read=reader.memoryPageAsync.bind(reader);
  let discovered:string[]=[];
  t.mock.method(reader,'memoryPageAsync',async (...args:Parameters<typeof read>)=>{
    const page=await read(...args);
    discovered=page.items.map(item=>item.id);
    recipes.registry.uninstallRecipe(pin.recipeId,pin.version);
    return page;
  },{times:1});
  const {page}=await project();
  assert.deepEqual(discovered,[first,second]);
  await assert.rejects(recipes.routesForSourceId(source(2)),/is not installed/);
  assert.equal(await store.isCurrentEvidence(other),true);
  assert.equal((await memories.get(second)).status,'published');
  assert.deepEqual(page,{ids:[first],statuses:[]});
});

test('one Memory window batches original status, source head checks and display names across sources',async t=>{
  const {store,sources,reader,memories,commitments,original,publish,project}=await fixture(t);
  const shared=await original(0),originals=[shared],ids:string[]=[];
  for(let rank=1;rank<=20;rank++){
    const id=await original(rank);
    originals.push(id);
    ids.push(await publish(rank,id,shared));
  }
  await sources.update(source(0),{name:'Renamed shared source'});
  const pool=t.mock.method(store.db,'query'),tx=t.mock.method(PgTransaction.prototype,'query');
  const batches=t.mock.method(memories,'lineageEvidence');
  const discover=reader.memoryPageAsync.bind(reader),details=reader.workbenchMemoryDetails.bind(reader);
  const next=commitments.page.bind(commitments);
  const reset=()=>{pool.mock.resetCalls();tx.mock.resetCalls();batches.mock.resetCalls();};
  function finishPass(){
    // Include hydration. Count each PG statement once per category, even for array/JSON bindings.
    const bindings=[...pool.mock.calls,...tx.mock.calls].map(c=>JSON.stringify(c.arguments[1]??[]));
    const originalQueries=bindings.filter(p=>originals.some(id=>p.includes(id))).length;
    const heads=bindings.filter(p=>p.includes(externalId)).length;
    const proofs=batches.mock.calls.map(c=>new Set(c.arguments[0]));
    reset();
    return {originalQueries,heads,proofs};
  }
  async function measure(size:number){
    reset();
    const passes:ReturnType<typeof finishPass>[]=[];
    let names=-1;
    t.mock.method(reader,'memoryPageAsync',async (...args:Parameters<typeof discover>)=>{
      const page=await discover(...args);
      passes.push(finishPass());
      return page;
    },{times:1});
    t.mock.method(reader,'workbenchMemoryDetails',async (...args:Parameters<typeof details>)=>{
      const page=await details(...args);
      passes.push(finishPass());
      return page;
    },{times:1});
    // Only display-name resolution lies between the detail page and commitments.
    t.mock.method(commitments,'page',(args:Parameters<typeof next>[0])=>{
      names=pool.mock.callCount()+tx.mock.callCount();
      return next(args);
    },{times:1});
    const sourceIds=Array.from({length:size+1},(_,i)=>source(i));
    const view=await project({kind:'selection',sourceIds});
    assert.deepEqual(view.page,{ids:ids.slice(0,size),statuses:[]});
    assert.deepEqual(view.names,ids.slice(0,size).map((_,i)=>'Generated '+(i+1)+', Renamed shared source'));
    const expected=new Set(originals.slice(0,size+1));
    assert.deepEqual(passes.map(p=>p.proofs),[[expected],[expected]]);
    assert.ok(passes.every(p=>p.originalQueries>0)&&names>=0);
    return {originalQueries:passes.map(p=>p.originalQueries),heads:passes.map(p=>p.heads),names};
  }
  const small=await measure(2),full=await measure(20);
  t.diagnostic(JSON.stringify({small,full}));
  await t.test('at most one extra release and hide check for the window',()=>
    assert.ok(full.originalQueries.every((n,i)=>n<=small.originalQueries[i]+2)));
  await t.test('at most one source head query per pass',()=>assert.ok(full.heads.every(n=>n<=1)));
  await t.test('at most one display name query for the page',()=>assert.ok(full.names<=1));
});

test('project batches discovery after 19 visible Memories even when every remaining original is denied',async t=>{
  const {store,recipes,memories,original,publish,project}=await fixture(t);
  const allowed=await original(1,'upload'),other=await original(2),ids:string[]=[];
  for(let rank=1;rank<=22;rank++)ids.push(await publish(rank,rank<=19?allowed:other));
  assert.deepEqual((await project()).page,{ids:ids.slice(0,20),statuses:['limited']});

  const pin=await recipes.resolveForSourceId(source(2));
  recipes.registry.uninstallRecipe(pin.recipeId,pin.version);
  await assert.rejects(recipes.routesForSourceId(source(2)),/is not installed/);
  assert.equal(await store.isCurrentEvidence(other),true);

  const loads=t.mock.method(memories,'getMany'),proofs=t.mock.method(memories,'lineageEvidence');
  assert.deepEqual((await project()).page,{ids:ids.slice(0,19),statuses:[]});
  // Only discovery touches the denied cards and their shared original. The final pass rechecks the 19 survivors.
  const denied=ids.slice(19);
  const batches=loads.mock.calls.map(c=>c.arguments[0].filter(id=>denied.includes(id))).filter(group=>group.length);
  assert.deepEqual(batches.flat(),denied);
  const work={getMany:batches.length,lineageEvidence:proofs.mock.calls.filter(c=>c.arguments[0].includes(other)).length};
  // Card 20 is in the initial window. Cards 21 and 22 fit in one refill.
  assert.ok(work.getMany<=2&&work.lineageEvidence>0&&work.lineageEvidence<=2,JSON.stringify(work));
});

test('project refills past a whole Memory page lost at the final presence check',async t=>{
  const {sources,reader,original,publish,project}=await fixture(t);
  const first=await original(1),ids:string[]=[];
  for(let rank=1;rank<=20;rank++)ids.push(await publish(rank,first));
  const next=await publish(21,await original(2));
  assert.deepEqual((await project()).page,{ids,statuses:['limited']});

  const present=reader.memoryListStillPresent.bind(reader);
  let checked:string[]=[],remaining=-1;
  t.mock.method(reader,'memoryListStillPresent',async <T extends {id:string}>(items:T[],owner:boolean)=>{
    checked=items.map(item=>item.id);
    await sources.update(source(1),{enabled:false});
    const live=await present(items,owner);
    remaining=live.length;
    return live;
  },{times:1});
  const {page}=await project();
  assert.deepEqual(checked,ids);
  assert.equal(remaining,0);
  const stable=await project();
  assert.deepEqual(stable.page,{ids:[next],statuses:[]});
  assert.deepEqual(page,stable.page);
});
