import test from 'node:test';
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
import {computeMemoryTemporalColumns,insertMemoryRow} from '../src/memory-storage-schema.js';
import {registerEvidenceRoutes} from '../src/evidence-routes.js';
import {createContextTrees} from '../src/context-trees.js';
import {memorySchema,type Memory} from '../src/memory-schema.js';

async function fixture(t:any,count=200){
 const directory=await mkdtemp(join(tmpdir(),'mote-read-snapshot-')),store=new Store(join(directory,'vault')),sources=new SourceStore(store),memories=openEvidenceMemoryRecords(store);
 const reader=createEvidenceReaderForAssembly({store,sources,memoryRecords:memories});
 const app=Fastify();app.setErrorHandler((error,_req,reply)=>reply.code(error instanceof StoreError?error.statusCode:500).send({error:error.message}));registerEvidenceRoutes(app,reader);
 t.after(async()=>{await app.close();store.close();await rm(directory,{recursive:true,force:true});});
 const added:{memory:Memory;evidenceId:string}[]=[];
 const add=async(index:number)=>{
  const evidenceId=randomUUID(),now=new Date(Date.parse('2026-10-12T00:00:00Z')+index*1000).toISOString();
  await store.ingest({id:evidenceId,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'message',capturedAt:now,durationMs:0,appId:'generated.notes',appName:'Generated Notes',ocrText:`Generated telescope observation ${index}.`,provenance:{sourceId:'generated-notes',externalId:evidenceId,revision:'1',layer:'original'},privacy:{excluded:false,redacted:false,mode:'none'}});
  const original=store.evidence([evidenceId])[0]!,memory=memorySchema.parse({id:randomUUID(),version:1,domain:'personal',tier:'episode',kind:'episodic',title:`Generated memory ${index}`,statement:`Generated telescope observation ${index} stays exact.`,uncertainty:'Generated fixture only',status:'published',createdAt:now,evidenceIds:[evidenceId],model:'fixture',runId:'fixture',fingerprint:memoryEvidenceFingerprint(original),admission:{layer:'memory',reason:'Generated fixture',scope:'Generated fixture only',attribution:'observed'},evidence:[{id:evidenceId,deviceId:original.deviceId,sourceId:'generated-notes',capturedAt:now,receivedAt:original.receivedAt,offset:0,length:original.ocrText.length,quote:original.ocrText,contentHash:memoryEvidenceFingerprint(original)}]});
  insertMemoryRow(store.db,memory.id,now,memory);
  store.db.prepare("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',?,'item',?,'evidence','{}',strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(memory.id,evidenceId);
  const entry={memory,evidenceId};added.push(entry);return entry;
 };
 for(let index=0;index<count;index++)await add(index);
 return {app,store,reader,add,added};
}

function statementLog(t:any,store:Store){
 const sql:string[]=[],original=store.db.prepare.bind(store.db);
 t.mock.method(store.db,'prepare',(query:string)=>{sql.push(query);return original(query);});
 const count=(needle:string)=>sql.filter(query=>query.startsWith(needle)).length;
 return {sql,fullMemories:()=>count('SELECT json FROM memories ORDER BY id'),fullCatalog:()=>count('SELECT id,json FROM memory_catalog ORDER BY id')};
}

test('GET /api/memories/:id reads only the requested memory without scanning the full table',async t=>{
 const f=await fixture(t,200),target=f.added[137]!,log=statementLog(t,f.store);
 const detail=await f.app.inject({url:'/api/memories/'+target.memory.id});
 assert.equal(detail.statusCode,200,detail.body);
 assert.deepEqual(detail.json(),target.memory);
 assert.equal(log.fullMemories(),0,'a single read must not parse the full memories table');
 assert.equal(log.fullCatalog(),0,'a single read must not scan the full catalog');
 f.store.invalidateMemoryEvidence(target.evidenceId);
 const stale=f.reader.memories.get(target.memory.id);log.sql.length=0;
 const invalidated=await f.app.inject({url:'/api/memories/'+target.memory.id});
 assert.equal(invalidated.statusCode,200,invalidated.body);
 assert.deepEqual(invalidated.json(),stale,'host status metadata projects onto the read body');
 assert.equal(log.fullMemories(),0);assert.equal(log.fullCatalog(),0);
 log.sql.length=0;
 const other=await f.app.inject({url:'/api/memories/'+f.added[42]!.memory.id});
 assert.equal(other.statusCode,200,other.body);assert.deepEqual(other.json(),f.added[42]!.memory);
 assert.equal(log.fullMemories(),0);assert.equal(log.fullCatalog(),0);
});

test('a selected current-memory page reads only its requested body',async t=>{
 const f=await fixture(t,200),target=f.added[137]!,log=statementLog(t,f.store);
 const page=await f.reader.memoryPageAsync({id:'memory:'+target.memory.id,level:'detail',limit:1},true);
 assert.deepEqual(page.items,[target.memory]);assert.equal(page.nextCursor,null);
 assert.equal(log.fullMemories(),0);assert.equal(log.fullCatalog(),0);
});

test('PF2-04 tree traversal executes a linear number of statements over ten thousand memories',async t=>{
 const f=await fixture(t,1),trees=createContextTrees(),[seed]=f.added;
 const insert=f.store.db.prepare('INSERT INTO memories(id,created_at,json,sort_at,event_start,event_end,event_time_basis) VALUES(?,?,?,?,?,?,?)');
 const temporal=computeMemoryTemporalColumns(seed!.memory.createdAt,seed!.memory);
 const dependency=f.store.db.prepare("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',?,'item',?,'evidence','{}',strftime('%Y-%m-%dT%H:%M:%fZ','now'))");
 const add=(count:number)=>{
  f.store.db.exec('BEGIN IMMEDIATE');
  for(let i=0;i<count;i++){
   const id=randomUUID();insert.run(id,seed!.memory.createdAt,JSON.stringify({...seed!.memory,id,title:'Generated tree memory '+id}),temporal.sortAt,temporal.eventStart,temporal.eventEnd,temporal.eventTimeBasis);
   dependency.run(id,seed!.evidenceId);
  }
  f.store.db.exec('COMMIT');
 };
 let executed=0;
 const prepare=f.store.db.prepare.bind(f.store.db);
 const statements=t.mock.method(f.store.db,'prepare',(sql:string)=>{
  const statement=prepare(sql);
  for(const name of ['all','get','run','iterate'] as const){
   const method=statement[name].bind(statement);
   Object.defineProperty(statement,name,{value:(...args:Parameters<typeof method>)=>{executed++;return method(...args);}});
  }
  return statement;
 });
 const traverse=async (count:number)=>{
  executed=0;
  const seen=new Set<string>();let cursor:string|undefined;
  do{
   const page=await trees.page(f.reader,'topics','personal',{limit:100,cursor});
   for(const memory of page.items){assert.ok(!seen.has(memory.id));seen.add(memory.id);}
   cursor=page.nextCursor??undefined;
  }while(cursor);
  assert.equal(seen.size,count);
  return executed;
 };
 add(2499);const small=await traverse(2500);
 add(7500);const large=await traverse(10000);
 assert.ok(small>0&&large<=4*small+20,`statements at 2,500 and 10,000: ${small}, ${large}`);
 assert.ok(large<=1500,`10,000 memories executed ${large} statements`);
 statements.mock.restore();
});

test('missing ids return 404 and deleted originals withdraw the memory with 410 before owner delete returns 404',async t=>{
 const f=await fixture(t,3);
 const log=statementLog(t,f.store);
 const missing=await f.app.inject({url:'/api/memories/'+randomUUID()});
 assert.equal(missing.statusCode,404,missing.body);
 assert.equal(log.fullMemories(),0);assert.equal(log.fullCatalog(),0);

 const target=f.added[2]!;
 f.store.delete(target.evidenceId);
 const withdrawn=await f.app.inject({url:'/api/memories/'+target.memory.id});
 assert.equal(withdrawn.statusCode,410,withdrawn.body);
 assert.ok(!withdrawn.body.includes(target.memory.statement));
 f.reader.memories.delete(target.memory.id);
 assert.equal((await f.app.inject({url:'/api/memories/'+target.memory.id})).statusCode,404);
});
