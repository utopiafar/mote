import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {AssistantCommitments} from '../src/assistant-commitments.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {AssistantWorkbench} from '../src/assistant-workbench.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {createLocalMemoryOwnerPublication} from '../src/features/memory/publication.js';
import type {Memory} from '../src/memory-schema.js';
import {SourceStore} from '../src/sources.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {openTestStore} from './helpers/pg-test-harness.js';

const capturedAt='2025-10-01T00:00:00.000Z';
async function fixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-workbench-memory-')),store=await openTestStore(dir);
  const sources=new SourceStore(store),reader=new EvidenceReader(store,sources),{memories}=reader;
  t.after(async()=>{reader.dispose();await store.close();await rm(dir,{recursive:true,force:true});});
  const workbench=new AssistantWorkbench(store,reader,new AssistantMatters(store),
    new AssistantCommitments(store,reader),createLocalMemoryOwnerPublication(memories));
  async function original(sourceId:string){
    await sources.register({id:sourceId,name:'Generated '+sourceId,kind:'custom',deviceId:'fixture',platform:'import'});
    return (await sources.upsert(sourceId,{externalId:'brief',revision:'1',observedAt:capturedAt,
      kind:'message',layer:'original',text:'Generated project brief for '+sourceId})).id;
  }
  let sequence=0;
  async function publish(title:string,evidenceIds:string[],validUntil?:string){
    const claim={title,statement:title+' '+evidenceIds.map(id=>'['+id+']').join(' '),evidenceIds,validUntil};
    const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[claim]}),runId:randomUUID(),trace:[],
      citations:evidenceIds.map(id=>({id,capturedAt,appName:'Generated',excerpt:''}))});
    const at=new Date(Date.parse(capturedAt)+1000*(++sequence)).toISOString();
    const [draft]=(await memories.extract(result,'fixture',{at})).items;
    return memories.publish(draft.id,draft.version,at);
  }
  return {store,sources,reader,memories,workbench,original,publish};
}

function row({id,title,statement,uncertainty,status}:Memory){
  return {id,title,statement,uncertainty,state:status,source:'Generated primary'};
}

test('a cold workbench reads 20 Memory cards sharing an original in bounded batches',async t=>{
  const {workbench,memories,original,publish}=await fixture(t),shared=await original('primary');
  const cards:Memory[]=[];
  for(let i=0;i<20;i++)cards.unshift(await publish('Generated milestone '+i,[shared]));

  const pages=t.mock.method(memories,'page'),gets=t.mock.method(memories,'get'),loads=t.mock.method(memories,'getMany');
  const proofs=t.mock.method(memories,'readEvidenceIfCurrent'),batches=t.mock.method(memories,'lineageEvidence');
  const view=await workbench.read({template:'project',scope:{kind:'all'}});
  assert.deepEqual(view.data.memories,cards.map(row));
  t.diagnostic(JSON.stringify({pages:pages.mock.callCount(),get:gets.mock.callCount(),getMany:loads.mock.callCount(),
    readEvidenceIfCurrent:proofs.mock.callCount(),lineageEvidence:batches.mock.callCount()}));
  assert.deepEqual({idPages:pages.mock.calls.filter(c=>c.arguments[0]?.id).length,gets:gets.mock.callCount()},
    {idPages:0,gets:0});
  // Allow a fresh pass after discovery and a final version read after proof checks.
  assert.ok(pages.mock.callCount()<=2 && loads.mock.callCount()<=3,'catalog and hydration must stay batched');
  assert.ok(proofs.mock.callCount()+batches.mock.callCount()<=2,'one shared original resolution per pass');
});

test('workbench rechecks scope, source access, expiry and version after the detail page settles',async t=>{
  const {store,sources,reader,memories,workbench,original,publish}=await fixture(t);
  const primary=await original('primary'),other=await original('other'),outside=await original('outside');
  const restricted=await original('restricted');
  const scope={kind:'selection' as const,sourceIds:['primary','other','restricted']};
  const until='2026-10-02T00:00:00.000Z';
  const kept=await publish('Current',[primary]),expiring=await publish('Expiring',[primary],until);
  const changed=await publish('Revised',[primary]),mixed=await publish('Mixed',[primary,other]);
  const hidden=await publish('Private',[restricted]);
  await publish('Out of scope',[primary,outside]);

  t.mock.timers.enable({apis:['Date'],now:Date.parse(until)-1});
  const read=reader.memoryPageAsync.bind(reader);
  let initial:string[]=[];
  t.mock.method(reader,'memoryPageAsync',async (...args:Parameters<typeof read>)=>{
    const page=await read(...args);
    initial=page.items.map(item=>item.id);
    t.mock.timers.setTime(Date.parse(until));
    await sources.update('other',{enabled:false});
    // Privacy can change before derived cards are retired. Leave the card version intact.
    await store.db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb) WHERE id=$1",[restricted]);
    // A future correction changes the version while the original is still eligible.
    await memories.correct(changed.id,{version:changed.version,title:'Later',statement:'Generated future plan',
      validFrom:'2026-10-03T00:00:00.000Z'});
    return page;
  },{times:1});
  // No shared view or revision retry can mask a missing second check inside a transaction.
  const view=await store.db.transaction(()=>workbench.read({template:'project',scope}));
  assert.deepEqual(initial,[hidden.id,mixed.id,changed.id,expiring.id,kept.id]);
  assert.deepEqual(view.data.memories,[row(kept)]);
  const fresh=await workbench.read({template:'person',scope,personMemoryId:changed.id});
  assert.deepEqual(fresh.commands.filter(c=>c.id==='memory.correct'),
    [{id:'memory.correct',apiVersion:'1',memoryId:changed.id,version:changed.version+1}]);
});
