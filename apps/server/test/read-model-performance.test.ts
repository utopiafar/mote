import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {authorizeFixtureModels,withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {fixtureMemoryResult,fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {modelConfiguration} from '../src/model-configuration.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {Conversations} from '../src/conversations.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';
import {Indexer} from '../src/indexer.js';
const note=(text='Generated explicit decision: use local backups.')=>({id:randomUUID(),deviceId:'fixture-device',deviceName:'Fixture',platform:'import',source:'note',capturedAt:'2026-09-21T01:00:00Z',durationMs:0,ocrText:text});
async function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'mote-read-models-')),store=await openTestStore(dir);t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});return store;}

// PostgreSQL has explicit revocation in the writer transaction instead of
// SQLite row triggers. Exercise the same direct edit and rollback boundary.
async function revise(store:Awaited<ReturnType<typeof fixture>>,id:string,text:string){
 await store.db.transaction(async tx=>{
  const changed=await tx.run(`UPDATE items SET payload_json=jsonb_set(payload_json,'{ocrText}',to_jsonb($1::text)),
    body_text=$1,content_text=$1,search_text=$1 WHERE id=$2`,[text,id]);
  assert.equal(changed.changes,1);
  await store.invalidateMemoryEvidence(id);
 });
}
test('metadata overview performs zero evidence reads and direct mutations revoke it transactionally',async t=>{
 const store=await fixture(t),record=note();await store.ingest(record);const memories=new MemoryStore(store);
 const saved=await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Backup decision',statement:`Local backups [${record.id}]`,uncertainty:'Fixture',evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText}]}]}),citations:[{id:record.id,capturedAt:record.capturedAt,appName:'Fixture',excerpt:record.ocrText}],trace:[],runId:randomUUID()}),'fixture');
 memories.readEvidence=()=>{throw Error('Original read from an overview');};
 assert.equal((await memories.page({deviceId:record.deviceId,after:'2026-09-20T00:00:00Z',limit:1})).items.length,1);
 assert.equal((await memories.get(saved.items[0].id)).title,'Backup decision');
 const rollback=new Error('rollback edit');
 await assert.rejects(store.db.transaction(async()=>{
  await revise(store,record.id,'Changed fixture');
  assert.equal((await memories.page()).items.length,0);
  throw rollback;
 }),error=>error===rollback);
 assert.equal((await memories.page()).items.length,1);
 await store.delete(record.id);assert.equal((await memories.page({includeStale:true})).items.length,0);
});
test('status reads counters, preserves rollback and exposes physical snapshot freshness',async t=>{
 const store=await fixture(t);await store.ingestBatch([note(),note()]);
 store.measurePhysicalStorage=()=>{throw Error('HTTP stats must not scan disk');};
 assert.equal((await store.stats()).captures,2);assert.equal((await store.stats()).physicalPending,true);
 const rollback=new Error('rollback deletion');
 await assert.rejects(store.db.transaction(async()=>{
  await store.delete((await store.list({limit:1})).items[0].id);
  assert.equal((await store.stats()).captures,1);
  throw rollback;
 }),error=>error===rollback);
 assert.equal((await store.stats()).captures,2);
 await store.db.run("INSERT INTO runtime_state(key,value) VALUES('physical-storage-snapshot',$1)", [JSON.stringify({bytes:1234,asOf:'2026-09-21T00:00:00Z'})]);assert.equal((await store.stats()).bytes,1234);assert.equal((await store.stats()).physicalPending,false);
});
test('conversation writes append one turn and pages neither load nor rewrite earlier turns',async t=>{
 const store=await fixture(t),conversations=new Conversations(store),answer={answer:'Generated response '.repeat(200),citations:[],trace:[],runId:randomUUID()};
 let id:string|undefined;for(let i=0;i<45;i++)id=(await conversations.append(id?await conversations.get(id):undefined,{question:'Generated question '+i},answer)).conversationId;
 const page=await conversations.page(id!),previous=await conversations.page(id!,{cursor:page.nextCursor!});assert.equal(page.turns.length,20);assert.equal(page.turnCount,45);assert.equal(page.turns[0].question,'Generated question 25');assert.equal(previous.turns.at(-1)!.question,'Generated question 24');
 assert.ok(String((await store.db.get('SELECT json::text AS json FROM conversations WHERE id=$1', [id!]))!.json).length<500);
 const untouched=(await store.db.get('SELECT json::text AS json FROM conversation_turns WHERE conversation_id=$1 AND idx=0', [id!]))!.json;
 await conversations.append(await conversations.get(id!),{question:'One more'},answer);assert.equal((await store.db.get('SELECT json::text AS json FROM conversation_turns WHERE conversation_id=$1 AND idx=0', [id!]))!.json,untouched);
});
test('artifact-only downstream gets no ancestral observations and upstream deletion revokes descendants',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const record=note();await store.ingest(record);await store.archive.aggregate();const parent=(await store.archive.page()).items[0]!;
 runtime.registry.register({id:'fixture.artifact-only',version:'1',lane:'semantic',async process(input){assert.deepEqual(input.observations,[]);assert.equal(input.artifacts[0].outputs[0].text,record.ocrText);return [{kind:'semantic',text:'Generated compact interpretation',metadata:{evidenceRanges:[{id:record.id,offset:0,length:record.ocrText.length}]}}];}});
 const job=await runtime.enqueue([{name:'semantic',processor:'fixture.artifact-only',artifactInputs:[{id:parent.id,revision:parent.revision}]}]);await runtime.tick();
 const out=JSON.parse(String((await store.db.get('SELECT payload_json::text AS json FROM jobs WHERE id=$1', [job.semantic]))!.json)).outputs[0];assert.ok(await store.archive.get(out));await store.delete(record.id);assert.equal(await store.archive.get(out),undefined);
});
test('semantic memory input is bounded to selected spans, with original exact-quote validation',async t=>{
 const store=await fixture(t),record=note('Generated introduction. KEEP THIS DECISION. '+'Other text. '.repeat(2000));await store.ingest(record);
 const artifact='a'.repeat(64),revision='b'.repeat(64),start=record.ocrText.indexOf('KEEP THIS DECISION.');
 await store.archive.save(artifact,artifact,revision,{kind:'semantic',text:'A generated decision summary',metadata:{evidenceRanges:[{id:record.id,offset:start,length:19}]}},[{id:record.id,fingerprint:(await store.archive.fingerprint(record.id))!}],'fixture','1','fixture');
 const memories=new MemoryStore(store),seen:any[]=[],pipeline=fixtureMemoryPipeline({store,memories,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async input=>{seen.push(input);return {answer:JSON.stringify({memories:[{title:'Selected decision',statement:`Keep this decision [${record.id}]`,uncertainty:'Generated fixture',evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText.slice(start,start+19)}]}]}),citations:[{id:record.id,capturedAt:record.capturedAt,appName:'Fixture',excerpt:record.ocrText.slice(start,start+19)}],trace:[],runId:randomUUID()};}}});t.after(()=>pipeline.close());
 const job=(await pipeline.createFromArtifacts([artifact],'fixture-semantic'))!;await pipeline.run(job.id);assert.equal(seen.length,1);assert.deepEqual(seen[0].evidenceRanges,[{id:record.id,offset:start,length:19}]);assert.deepEqual(JSON.parse(seen[0].taskContext.untrustedInterpretations),[{id:artifact,summary:'A generated decision summary'}]);assert.ok(!seen[0].question.includes('A generated decision summary'));assert.equal((await memories.page()).items.length,1);
 const prior=await memories.get((await memories.page({includeStale:true})).items[0].id);
 await revise(store,record.id,'Changed generated decision');
 assert.equal((await memories.page()).items.length,0);
 const retained=(await memories.page({includeStale:true})).items;assert.equal(retained.length,1);assert.equal(retained[0].status,'stale');assert.equal((await memories.get(retained[0].id)).statement,prior.statement);
 await store.delete(record.id);assert.equal((await memories.page({includeStale:true})).items.length,0);
});
test('query embedding has a short deadline and lexical evidence remains usable',async t=>{
 const store=await fixture(t),record=note('Generated retrieval phrase');await store.ingest(record);const indexer=new Indexer(store,{model:'fixture',baseUrl:'http://127.0.0.1:1',apiKey:''});t.after(()=>indexer.close());
 let budget=0;indexer.embed=async(_text,timeout)=>{budget=timeout!;throw Error('generated timeout');};
 const result=await indexer.search({query:'retrieval'});assert.equal(budget,1200);assert.equal(result[0].id,record.id);assert.equal(result.retrieval.degraded,true);
});
test('interactive admission stays available while the background agent lane is saturated',async t=>{
 const {buildApp}=await import('../src/app.js');const dir=mkdtempSync(join(tmpdir(),'mote-interactive-lane-'));
 let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
 const node=await buildApp({path:(dir)+'/mote.yaml',privateCredential:{token:'synthetic-interactive-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0,agentConcurrency:1},models:{deployment:{model:'fixture',baseUrl:'https://synthetic.invalid',apiKey:'synthetic',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}},{agent:{configured:true,close:async()=>{},query:async input=>{if(input.executionLane!=='interactive')await held;return {answer:'Generated answer',citations:[],trace:[],runId:randomUUID()};}}});
 t.after(async()=>{release();await node.app.close();rmSync(dir,{recursive:true,force:true});});
 const {app,agent}=node;
 const background=withFixtureOwnerModelWork(node,()=>agent.query({question:'Generated background work'}));await new Promise(r=>setImmediate(r));
 const response=await Promise.race([app.inject({method:'POST',url:'/api/query',headers:{authorization:'Bearer synthetic-interactive-token'},payload:{question:'Generated foreground question'}}),new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Foreground starved by background lane')),1500);timer.unref();})]);
 assert.equal(response.statusCode,200,response.body);release();await background;
});
test('conversation revision prevents stale append after same-millisecond evidence revocation',async t=>{
 const store=await fixture(t),conversations=new Conversations(store),result={answer:'Generated',citations:[],trace:[],runId:randomUUID()};
 const id=(await conversations.append(undefined,{question:'Generated'},result)).conversationId,previous=await conversations.get(id);
 await store.db.run("UPDATE conversations SET json=jsonb_set(json,'{revision}',to_jsonb((json#>>'{revision}')::bigint+1)) WHERE id=$1", [id]);
 await assert.rejects(async ()=>await conversations.append(previous,{question:'Stale'},result),/Conversation changed/);
});
test('semantic boundary grants actual bounded lengths for more than eight representatives',async t=>{
 const {buildApp}=await import('../src/app.js');const store=await fixture(t);let ranges:{id:string;offset:number;length:number}[]=[];
 const runtime=await buildApp({path:(store.directory)+'/mote.yaml',privateCredential:{token:'synthetic-semantic-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:store.directory,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',baseUrl:'https://synthetic.invalid',apiKey:'synthetic',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}},{store,agent:{configured:true,close:async()=>{},query:async input=>{ranges=input.evidenceRanges??[];return {answer:JSON.stringify({summary:'Generated ten short observations',evidence:[],events:[],memoryCandidates:[],actionCues:[]}),citations:[],trace:[],runId:randomUUID()};}}});
 try{
 await authorizeFixtureModels(runtime);
 const records=Array.from({length:10},(_,i)=>note('Generated short observation '+i));await store.ingestBatch(records);
 const id='c'.repeat(64),revision='d'.repeat(64);await store.archive.save(id,id,revision,{kind:'segment',text:records.map(r=>r.ocrText).join('\n'),metadata:{complete:true}},await Promise.all(records.map(async r=>({id:r.id,fingerprint:(await store.archive.fingerprint(r.id))!}))),'fixture','1','fixture');
 const job=(await runtime.workflows.enqueue([{name:'semantic',processor:'mote.segment-understanding',artifactInputs:[{id,revision}],config:{artifactId:id,modelFingerprint:modelConfiguration(runtime.modelSettings.select('memory').id,runtime.modelSettings.select('memory').settings,runtime.modelSettings.view().revision).fingerprint}}])).semantic;await runtime.workflows.tick();
 assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [job]))!.state,'succeeded');assert.equal(ranges.length,10);assert.equal(ranges.reduce((n,r)=>n+r.length,0),records.reduce((n,r)=>n+r.ocrText.length,0));
 }finally{await runtime.app.close();}
});
