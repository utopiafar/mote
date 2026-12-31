import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {readCurrentMemoryDetails} from '../src/current-memory.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {FileStore} from '../src/files.js';
import {MaterialStore,materialId} from '../src/materials.js';
import type {Memory} from '../src/memory-schema.js';
import {PgTransaction} from '../src/pg-database.js';
import {SourceItemRecipeCatalog} from '../src/source-item-recipe.js';
import {SourceStore} from '../src/sources.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {openTestStore} from './helpers/pg-test-harness.js';

test('workbench Memory checks a whole Material member page independently before and after policy',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mote-workbench-members-')),store=await openTestStore(dir);
  const sources=new SourceStore(store),files=new FileStore(store,sources),materials=new MaterialStore(store);
  const recipes=new SourceItemRecipeCatalog(store,'1');
  const reader=new EvidenceReader(store,sources,files,undefined,undefined,materials,undefined,recipes),{memories}=reader;
  t.after(async()=>{reader.dispose();await files.close();await store.close();await rm(dir,{recursive:true,force:true});});

  async function group(sourceId:string,size:number){
    const scope={kind:'selection' as const,sourceIds:[sourceId]},observedAt='2025-01-01T00:00:00.000Z';
    await sources.register({id:sourceId,name:'Generated '+sourceId,kind:'custom',deviceId:'fixture',platform:'import'});
    const docs=Array.from({length:size},(_,i)=>({externalId:'part-'+i,revision:'1',kind:'message',layer:'original',
      observedAt,text:'Generated '+sourceId+' passage '+i}));
    const {receipts}=await sources.upsertBatch(sourceId,docs);
    const material=await materials.publish({id:materialId(sourceId,'bundle'),kind:'mote.message',schemaVersion:1,
      title:'Generated bundle',origin:{sourceId,externalId:'bundle',deviceId:'fixture'},
      members:receipts.map(({id})=>({id,kind:'capture',ref:'capture:'+id})),
      blocks:docs.map((doc,i)=>({id:doc.externalId,kind:'text' as const,format:'plain',text:doc.text,memberIds:[receipts[i].id]})),
      coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
    const anchors=await materials.evidenceIds(material.ref),items:Memory[]=[];
    const first=anchors[0],last=anchors.at(-1)!,lastMember=receipts.at(-1)!.id;
    assert.deepEqual(await memories.dependenciesByEvidence([first,last]),
      new Map([[first,[first,receipts[0].id]],[last,[last,lastMember]]]));
    for(let i=0;i<10;i++){
      // Only the last card cites the last member. All ten require its visibility.
      const id=i===9?last:first,title='Generated '+sourceId+' claim '+i;
      const at=new Date(Date.UTC(2025,0,size,0,10-i)).toISOString();
      const claim={title,statement:title+' ['+id+']',evidenceIds:[id],eventTime:{start:at,precision:'instant',basis:'occurred'}};
      const result=await fixtureMemoryResult(memories,{runId:randomUUID(),trace:[],answer:JSON.stringify({memories:[claim]}),
        citations:[{id,capturedAt:observedAt,appName:'Generated',excerpt:''}]});
      const [draft]=(await memories.extract(result,'fixture',{at})).items;
      const card=await memories.publish(draft.id,draft.version,at);
      const single=await readCurrentMemoryDetails(reader,scope,{id:card.id,limit:1});
      assert.deepEqual(single.items.map(m=>m.id),[card.id]);
      items.push(single.items[0]);
    }
    return {scope,items,lastMember};
  }
  const small=await group('short',2),large=await group('long',20);
  const read=reader.memoryPageAsync.bind(reader);
  function afterDiscovery(items:Memory[],next:()=>void){
    t.mock.method(reader,'memoryPageAsync',async (...args:Parameters<typeof read>)=>{
      const page=await read(...args);
      assert.deepEqual(page,{items,nextCursor:null});
      next();
      return page;
    },{times:1});
  }
  const pool=t.mock.method(store.db,'query'),tx=t.mock.method(PgTransaction.prototype,'query');
  const count=()=>pool.mock.callCount()+tx.mock.callCount();
  async function measure({scope,items}:typeof small){
    const start=count();
    let discovery=0;
    afterDiscovery(items,()=>{discovery=count()-start;});
    const page=await reader.workbenchMemoryDetails(scope,{limit:20});
    const recheck=count()-start-discovery;
    assert.deepEqual(page,{items,nextCursor:null});
    assert.ok(discovery>0&&recheck>0);
    return {discovery,recheck};
  }
  const two=await measure(small),twenty=await measure(large);
  pool.mock.restore();tx.mock.restore();
  t.diagnostic(JSON.stringify({two,twenty}));

  // Hide the sibling's original during the first policy lookup of the final pass.
  // Neither the Material revision nor the Memory versions change.
  const lookup=recipes.routesForSourceId.bind(recipes);
  let hidden=0;
  afterDiscovery([...large.items,...small.items],()=>{
    t.mock.method(recipes,'routesForSourceId',async (id:string)=>{
      const routes=await lookup(id);
      if(id==='long')hidden=(await store.db.run(`UPDATE items SET privacy_excluded=true,
        payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb) WHERE id=$1`,[large.lastMember])).changes;
      return routes;
    },{times:1});
  });
  const page=await reader.workbenchMemoryDetails({kind:'all'},{limit:20});
  assert.equal(hidden,1);
  assert.deepEqual(await memories.get(large.items[0].id),large.items[0]);
  assert.deepEqual(page,{items:small.items,nextCursor:null});
  // Same card count and one member page each. Allow one extra statement per card per pass.
  for(const pass of ['discovery','recheck'] as const)
    assert.ok(twenty[pass]<=two[pass]+small.items.length,`${pass} SQL grew from ${two[pass]} to ${twenty[pass]} for 2 vs 20 members`);
});
