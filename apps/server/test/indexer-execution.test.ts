import {openTestStore} from './helpers/pg-test-harness.js';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {Indexer} from '../src/indexer.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {Operations} from '../src/operations.js';
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};};
const vector=()=>new Response(JSON.stringify({data:[{embedding:[1,0]}],usage:{prompt_tokens:12,total_tokens:12}}),{status:200});
const config={model:'generated',baseUrl:'http://127.0.0.1:9/v1',apiKey:'generated'};
async function fixture(t:TestContext,fetcher:(input:RequestInit)=>Promise<Response>,operationId?:()=>string|undefined){const directory=mkdtempSync(join(tmpdir(),'mote-indexer-execution-')),store=await openTestStore(directory,{embeddingEnabled:true}),sources=new SourceStore(store),files=new FileStore(store,sources);let now=Date.now();const engine=new ExecutionEngine(store,()=>now),attribution:string[]=[],indexer=new Indexer(store,config,undefined,files,async input=>{attribution.push(input.operationId!);assert.ok(await store.db.get("SELECT 1 FROM jobs WHERE operation_id=$1 AND state='running'", [input.operationId!]));return {finish(){}};},{executor:engine,operationId});const extra:(()=>Promise<unknown>)[]=[];t.mock.method(globalThis,'fetch',async(_url:any,input:any)=>fetcher(input));t.after(async()=>{for(const close of extra.reverse())await close();await indexer.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});await sources.register({id:'fixture',name:'Generated only',kind:'custom',deviceId:'fixture',platform:'import'});const add=()=>sources.upsert('fixture',{externalId:randomUUID(),revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text:'Generated private indexing text needle'});return {store,sources,files,engine,indexer,extra,attribution,add,advance:(ms:number)=>now+=ms};}

test('indexed file chunks share the real file Operation and persistent inputs contain no original text',async t=>{
 const f=await fixture(t,async()=>vector());await f.sources.register({id:'files',name:'Generated files',kind:'local-files',deviceId:'fixture',platform:'import',retention:'archive'});const bytes=Buffer.from('Generated private original');const session=await f.files.begin({sourceId:'files',item:{externalId:'one.txt',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'file',layer:'original',text:'',mimeType:'text/plain',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});await f.files.part(session.uploadId,0,bytes,()=>{});const ack=await f.files.commit(session.uploadId,()=>{}),artifact=randomUUID(),now=new Date().toISOString();await f.store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact',$3,$4,$5,true,$6,$7)", [artifact,ack.id,'text','fixture','{}',now,now]);
 for(let n=0;n<2;n++){const chunkId=randomUUID(),chunkText='Generated private chunk '+n;await f.store.db.run('INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,embedding,metadata_json,created_at) VALUES($1,$2,$3,NULL,NULL,$4,NULL,$5,$6)', [chunkId,ack.id,n,chunkText,JSON.stringify({artifact_id:artifact,embedding_model:null,index_error:null,metadata:{}}),now]);}
 // The PostgreSQL chunk index observes inserts in the same statement.
 assert.equal((await f.files.search({query:'Generated private chunk',limit:10})).length,2);
 await f.indexer.tick();assert.equal(f.attribution.length,2);assert.deepEqual(new Set(f.attribution),new Set(['file:'+ack.id]));assert.equal((await f.files.pendingIndex(config.model)).length,0);const rows=await f.store.db.all("SELECT input,state FROM jobs WHERE kind='embedding.file'");assert.equal(rows.length,2);assert.ok(rows.every(row=>row.state==='succeeded'&&!JSON.stringify(row.input).includes('Generated private')));
});

test('another host cancellation forbids a late vector and discovery cannot automatically replay it',async t=>{
 const entered=deferred(),release=deferred();let calls=0;const f=await fixture(t,async()=>{calls++;entered.resolve();await release.promise;return vector();}),other=new ExecutionEngine(f.store);f.extra.push(()=>other.close());const record=await f.add(),running=f.indexer.tick();await entered.promise;const step=(await f.store.db.get("SELECT id FROM jobs WHERE kind='embedding.capture'"))!;await other.cancel(String(step.id));release.resolve();await running;assert.equal((await f.store.db.get('SELECT embedding FROM items WHERE id=$1', [record.id]))!.embedding,null);assert.equal((await f.store.evidence([record.id]))[0].indexingStatus,'failed');await f.indexer.tick();assert.equal(calls,1);await f.indexer.retry();await f.indexer.tick();assert.equal(calls,2);assert.equal((await f.store.evidence([record.id]))[0].indexingStatus,'indexed');
});

test('embedding Retry-After persists while authentication waits for explicit retry',async t=>{
 let calls=0;const f=await fixture(t,async()=>{calls++;return calls===1?new Response('{}',{status:429,headers:{'Retry-After':'60'}}):calls===2?new Response('{}',{status:401}):vector();});await f.add();await f.indexer.tick();const id=String((await f.store.db.get("SELECT id FROM jobs WHERE kind='embedding.capture'"))!.id);assert.equal((await f.engine.get(id))?.state,'waiting');assert.equal((await f.engine.get(id))?.error,'rate_limited');await f.indexer.tick();assert.equal(calls,1);f.advance(60001);await f.indexer.tick();assert.equal((await f.engine.get(id))?.state,'blocked');assert.equal((await f.engine.get(id))?.error,'provider_authentication');await f.indexer.tick();assert.equal(calls,2);await f.indexer.retry();await f.indexer.tick();assert.equal((await f.engine.get(id))?.state,'succeeded');
});

test('temporary query embeddings attach to the parent without storing questions and queued work degrades promptly',async t=>{
 const entered=deferred(),release=deferred(),parent='query:'+randomUUID();let calls=0;const f=await fixture(t,async()=>{calls++;if(calls===1){entered.resolve();await release.promise;}return vector();},()=>parent);await f.add();f.engine.register({kind:'generated-query',pool:'generated-query',concurrency:()=>1,validate:()=>true,execute:async()=>true,commit:()=>{}});await f.engine.enqueue(parent,'generated-query',{});await f.engine.tick();
 const first=f.indexer.search({query:'needle'});await entered.promise;const began=Date.now(),second=await f.indexer.search({query:'Generated private question',deviceId:'fixture'});assert.ok(Date.now()-began<1200);assert.equal(second.retrieval.degraded,true);assert.equal(calls,1);release.resolve();await first;const rows=await f.store.db.all("SELECT operation_id,input,state FROM jobs WHERE kind LIKE 'embedding.query.%'");assert.equal(rows.length,2);assert.ok(rows.every(row=>row.operation_id===parent&&!JSON.stringify(row.input).includes('needle')&&!JSON.stringify(row.input).includes('private question')));assert.ok(rows.some(row=>row.state==='failed'));assert.deepEqual(f.attribution,[parent]);
});

test('shutdown preserves an admitted background embedding for another indexer to finish once',async t=>{
 const entered=deferred();let calls=0;const f=await fixture(t,async input=>{calls++;if(calls===1){entered.resolve();return new Promise<Response>((_resolve,reject)=>input.signal!.addEventListener('abort',()=>reject(Error('synthetic shutdown')),{once:true}));}return vector();});const record=await f.add(),running=f.indexer.tick();await entered.promise;await f.indexer.close();await running;const id=String((await f.store.db.get("SELECT id FROM jobs WHERE kind='embedding.capture'"))!.id);assert.equal((await f.engine.get(id))?.state,'waiting');f.advance(1100);const next=new Indexer(f.store,config,undefined,f.files,undefined,{executor:f.engine});f.extra.push(()=>next.close());await next.tick();assert.equal(calls,2);assert.equal((await f.store.evidence([record.id]))[0].indexingStatus,'indexed');assert.equal((await f.engine.get(id))?.attempts,1);
});

test('a failed optional vector lookup keeps the completed parent successful and exposes the reason',async t=>{
 const parent='query:'+randomUUID(),f=await fixture(t,async()=>new Response('{}',{status:503}),()=>parent);await f.add();f.engine.register({kind:'generated-query',pool:'generated-query',concurrency:()=>1,validate:()=>true,execute:async()=>true,commit:()=>{}});await f.engine.enqueue(parent,'generated-query',{});await f.engine.tick();const result=await f.indexer.search({query:'needle'});assert.equal(result.retrieval.degraded,true);assert.equal(result.length,1);const row=(await f.store.db.get("SELECT state,error FROM jobs WHERE kind LIKE 'embedding.query.%'"))!;assert.equal(row.state,'failed');assert.equal(row.error,'provider_unavailable');assert.equal((await new Operations(f.store).detail(parent)).operation.state,'succeeded');
});


test('a standalone lookup records its deadline as failure and external cancellation remains cancelled',async t=>{
 const f=await fixture(t,async()=>new Promise<Response>(()=>{}));
 await assert.rejects(f.indexer.embed('Generated slow question',25));
 let row=(await f.store.db.get("SELECT id,operation_id,state,error FROM jobs WHERE kind LIKE 'embedding.query.%' ORDER BY queue_seq DESC"))!;
 assert.equal(row.state,'failed');assert.equal(row.error,'embedding_timeout');assert.equal((await new Operations(f.store).detail(String(row.operation_id))).operation.state,'failed');
 const controller=new AbortController(),pending=f.indexer.embed('Generated cancelled question',1000,controller.signal);controller.abort();await assert.rejects(pending);
 row=(await f.store.db.get("SELECT id,operation_id,state,error FROM jobs WHERE kind LIKE 'embedding.query.%' ORDER BY queue_seq DESC"))!;assert.equal(row.state,'cancelled');assert.equal(row.error,'cancelled');
});


test('a module-only Indexer close drains real HTTP requests and leaves sibling execution available',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-indexer-http-close-')),store=await openTestStore(directory,{embeddingEnabled:true}),engine=new ExecutionEngine(store),sources=new SourceStore(store);
 const entered=deferred(),disconnected=deferred(),responses:Array<()=>void>=[];let requests=0,disconnections=0;const respond=()=>{for(const response of responses)response();};
 const provider=createServer((_request,response)=>{responses.push(()=>response.end(JSON.stringify({data:[{embedding:[1,0]}]})));response.once('close',()=>{if(++disconnections===2)disconnected.resolve();});if(++requests===2)entered.resolve();});
 await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
 const indexer=new Indexer(store,{...config,baseUrl:`http://127.0.0.1:${(provider.address() as AddressInfo).port}`},undefined,undefined,undefined,{executor:engine});
 t.after(async()=>{respond();await indexer.close();await engine.close();await new Promise<void>(resolve=>{provider.close(()=>resolve());provider.closeAllConnections();});await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'fixture-http',name:'Generated HTTP',kind:'custom',deviceId:'fixture',platform:'import'});
 const record=await sources.upsert('fixture-http',{externalId:'one',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text:'Generated real HTTP embedding fixture'});
 const running=indexer.tick(),query=assert.rejects(indexer.embed('Generated active query cancellation'));await entered.promise;const closing=indexer.close();assert.equal(indexer.close(),closing);await closing;await Promise.all([running,query]);await disconnected.promise;
 respond();assert.equal((await store.db.get('SELECT embedding FROM items WHERE id=$1', [record.id]))!.embedding,null);
 let result=0;engine.register({kind:'fixture.indexer-sibling',pool:'fixture.indexer-sibling',concurrency:()=>1,validate:()=>true,execute:async()=>7,commit:(_step,value)=>{result=Number(value);}});
 const id=await engine.enqueue('fixture:indexer-sibling','fixture.indexer-sibling',{});await engine.drain([id]);assert.equal(result,7);
 await assert.rejects(indexer.embed('Generated closed request'),/Indexer is closed/);
});
