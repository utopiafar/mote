import {openTestStore} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import {PgTransaction} from '../src/pg-database.js';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store,StoreError} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {createEvidenceReaderForAssembly} from '../src/evidence-reader.js';
import {openEvidenceMemoryRecords,memoryEvidenceFingerprint} from '../src/memory.js';
import {insertMemoryRow} from '../src/memory-storage-schema.js';
import {registerEvidenceRoutes} from '../src/evidence-routes.js';
import {createContextTrees} from '../src/context-trees.js';
import {memorySchema,type Memory} from '../src/memory-schema.js';

async function fixture(t:any,count=200){
 const directory=await mkdtemp(join(tmpdir(),'mote-read-snapshot-')),store=await openTestStore(join(directory,'vault')),sources=new SourceStore(store),memories=openEvidenceMemoryRecords(store);
 const reader=createEvidenceReaderForAssembly({store,sources,memoryRecords:memories});
 const app=Fastify();app.setErrorHandler((error,_req,reply)=>reply.code(error instanceof StoreError?error.statusCode:500).send({error:error.message}));registerEvidenceRoutes(app,reader);
 t.after(async()=>{await app.close();await store.close();await rm(directory,{recursive:true,force:true});});
 const added:{memory:Memory;evidenceId:string}[]=[];
 const add=async(index:number)=>{
  const evidenceId=randomUUID(),now=new Date(Date.parse('2026-10-12T00:00:00Z')+index*1000).toISOString();
  await store.ingest({id:evidenceId,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'message',capturedAt:now,durationMs:0,appId:'generated.notes',appName:'Generated Notes',ocrText:`Generated telescope observation ${index}.`,provenance:{sourceId:'generated-notes',externalId:evidenceId,revision:'1',layer:'original'},privacy:{excluded:false,redacted:false,mode:'none'}});
  const original=(await store.evidence([evidenceId]))[0]!,memory=memorySchema.parse({id:randomUUID(),version:1,domain:'personal',tier:'episode',kind:'episodic',title:`Generated memory ${index}`,statement:`Generated telescope observation ${index} stays exact.`,uncertainty:'Generated fixture only',status:'published',createdAt:now,evidenceIds:[evidenceId],model:'fixture',runId:'fixture',fingerprint:memoryEvidenceFingerprint(original),admission:{layer:'memory',reason:'Generated fixture',scope:'Generated fixture only',attribution:'observed'},evidence:[{id:evidenceId,deviceId:original.deviceId,sourceId:'generated-notes',capturedAt:now,receivedAt:original.receivedAt,offset:0,length:original.ocrText.length,quote:original.ocrText,contentHash:memoryEvidenceFingerprint(original)}]});
  await insertMemoryRow(store.db,memory.id,now,memory);
  await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'item',$2,'evidence','{}',now())", [memory.id,evidenceId]);
  const entry={memory,evidenceId};added.push(entry);return entry;
 };
 for(let index=0;index<count;index++)await add(index);
 return {app,store,reader,add,added};
}

function statementLog(t:TestContext,store:Store){
 // Count queries from both the pool and pinned transaction handles. The
 // PostgreSQL catalog projection and body now read the same relation.
 const pool=t.mock.method(store.db,'query'),tx=t.mock.method(PgTransaction.prototype,'query');
 const reset=()=>{pool.mock.resetCalls();tx.mock.resetCalls();};
 const count=()=>pool.mock.callCount()+tx.mock.callCount();
 const assertTargeted=()=>{
  const reads=[...pool.mock.calls,...tx.mock.calls].map(call=>call.arguments[0]).filter(sql=>/\bFROM memories\b/i.test(sql));
  assert.ok(reads.length>0);
  for(const sql of reads)assert.match(sql,/\bWHERE\b[^;]*\bid\s*(?:=\s*(?:\$|ANY)|IN \(SELECT value FROM jsonb_array_elements_text\(\$)/i,'no unbounded memory body or catalog read: '+sql);
 };
 return {count,reset,assertTargeted};
}

test('GET /api/memories/:id reads only the requested memory without scanning the full table',async t=>{
 const f=await fixture(t,200),target=f.added[137]!,log=statementLog(t,f.store);
 const detail=await f.app.inject({url:'/api/memories/'+target.memory.id});
 assert.equal(detail.statusCode,200,detail.body);
 assert.deepEqual(detail.json(),target.memory);
 log.assertTargeted();
 await f.store.invalidateMemoryEvidence(target.evidenceId);
 const stale=await f.reader.memories.get(target.memory.id);log.reset();
 const invalidated=await f.app.inject({url:'/api/memories/'+target.memory.id});
 assert.equal(invalidated.statusCode,200,invalidated.body);
 assert.deepEqual(invalidated.json(),stale,'host status metadata projects onto the read body');
 log.assertTargeted();
 log.reset();
 const other=await f.app.inject({url:'/api/memories/'+f.added[42]!.memory.id});
 assert.equal(other.statusCode,200,other.body);assert.deepEqual(other.json(),f.added[42]!.memory);
 log.assertTargeted();
});

test('a selected current-memory page reads only its requested body',async t=>{
 const f=await fixture(t,200),target=f.added[137]!,log=statementLog(t,f.store);
 const page=await f.reader.memoryPageAsync({id:'memory:'+target.memory.id,level:'detail',limit:1},true);
 assert.deepEqual(page.items,[target.memory]);assert.equal(page.nextCursor,null);
 log.assertTargeted();
});

test('PF2-04 tree traversal executes a linear number of statements over ten thousand memories',async t=>{
 const f=await fixture(t,1),trees=createContextTrees(),[seed]=f.added;
 const add=(count:number)=>f.store.db.run(`WITH copies AS (
  SELECT gen_random_uuid()::text id FROM generate_series(1,$1::int)
 ), inserted AS (
  INSERT INTO memories(id,created_at,json,sort_at,event_start,event_end,event_time_basis,kind,status,title,statement,tier)
  SELECT c.id,m.created_at,m.json||jsonb_build_object('id',c.id,'title','Generated tree memory '||c.id),
    m.sort_at,m.event_start,m.event_end,m.event_time_basis,m.kind,m.status,'Generated tree memory '||c.id,m.statement,m.tier
  FROM copies c CROSS JOIN memories m WHERE m.id=$2 RETURNING id
 )
 INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role)
 SELECT 'memory',id,'item',$3,'evidence' FROM inserted`,[count,seed!.memory.id,seed!.evidenceId]);
 const log=statementLog(t,f.store);
 const traverse=async (count:number)=>{
  log.reset();
  const seen=new Set<string>();let cursor:string|undefined;
  do{
   const page=await trees.page(f.reader,'topics','personal',{limit:100,cursor});
   for(const memory of page.items){assert.ok(!seen.has(memory.id));seen.add(memory.id);}
   cursor=page.nextCursor??undefined;
  }while(cursor);
  assert.equal(seen.size,count);
  return log.count();
 };
 await add(2499);const small=await traverse(2500);
 await add(7500);const large=await traverse(10000);
 assert.ok(small>0&&large<=4*small+20,`statements at 2,500 and 10,000: ${small}, ${large}`);
 assert.ok(large<=1500,`10,000 memories executed ${large} statements`);
});

test('missing ids return 404 and deleted originals withdraw the memory with 410 before owner delete returns 404',async t=>{
 const f=await fixture(t,3);
 const log=statementLog(t,f.store);
 const missing=await f.app.inject({url:'/api/memories/'+randomUUID()});
 assert.equal(missing.statusCode,404,missing.body);
 log.assertTargeted();

 const target=f.added[2]!;
 await f.store.delete(target.evidenceId);
 const withdrawn=await f.app.inject({url:'/api/memories/'+target.memory.id});
 assert.equal(withdrawn.statusCode,410,withdrawn.body);
 assert.ok(!withdrawn.body.includes(target.memory.statement));
 await f.reader.memories.delete(target.memory.id);
 assert.equal((await f.app.inject({url:'/api/memories/'+target.memory.id})).statusCode,404);
});
