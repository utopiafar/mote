import {forgetFixtureOriginal} from './fixtures/forget-original.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import Fastify from 'fastify';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine,type ExecutionHandler} from '../src/execution-engine.js';
import {addEvidenceLinks} from '../src/evidence-links.js';
import {deleteContextArtifacts} from '../src/retirement-hooks.js';
import {OPERATIONS_REVISION,readProjectionRevision} from '../src/projection-revisions.js';
import {Operations,registerOperations} from '../src/operations.js';
import {MemoryStore,memoryEvidenceFingerprint} from '../src/memory.js';
import {memorySchema} from '../src/memory-schema.js';
import {registerMemoryOwnerRoutes} from '../src/features/memory/publication.js';
import {ContextTreeRegistry} from '../src/context-trees.js';
import {AutomaticTopics} from '../src/automatic-topics.js';
const handler:ExecutionHandler={kind:'fixture',pool:'fixture',concurrency:()=>2,validate:()=>true,execute:async()=>null,commit:()=>{}};
function fixture(t:any,legacy=false){const dir=mkdtempSync(join(tmpdir(),'mote-operations-')),store=new Store(dir);let engine:ExecutionEngine;
 if(!legacy){engine=new ExecutionEngine(store);engine.register(handler);}
 t.after(async()=>{await engine?.close();store.close();rmSync(dir,{recursive:true,force:true});});
 return {store,get engine(){return engine;},start(){engine=new ExecutionEngine(store);return engine;},operations:new Operations(store)};
}
test('400 dated operations paginate without rescanning evidence and report committed changes only',async t=>{
 const {store,engine,operations}=fixture(t);const ids:string[]=[];
 for(let i=0;i<400;i++)ids.push(engine.enqueue('file:'+i,'fixture',{date:new Date(Date.UTC(2024,0,1+i)).toISOString(),privateText:'never return this'}));
 const first=operations.page({limit:37});assert.equal(first.items.length,37);
 let cursor=first.nextCursor,all=first.items.map(v=>v.id);while(cursor){const page=operations.page({cursor,limit:37});all.push(...page.items.map(v=>v.id));cursor=page.nextCursor;}
 assert.equal(all.length,400);assert.equal(new Set(all).size,400);
 store.db.exec('BEGIN');store.db.prepare("UPDATE jobs SET state='failed' WHERE id=?").run(ids[0]);store.db.exec('ROLLBACK');assert.deepEqual(operations.changes(first.changeCursor).ids,[]);
 await engine.drain(ids);assert.equal(operations.page({state:'waiting'}).items.length,0);assert.equal(operations.detail('file:0').operation.state,'succeeded');
 let since=first.changeCursor,changed=new Set<string>();do{const page=operations.changes(since);page.ids.forEach(id=>changed.add(id));since=page.cursor;if(!page.hasMore)break;}while(true);assert.equal(changed.size,400);
 assert.doesNotMatch(JSON.stringify(operations.detail('file:0')),/never return this|privateText/);
 store.db.prepare('DELETE FROM jobs WHERE id=?').run(ids[0]);assert.equal(operations.page({limit:100}).items.some(v=>v.id==='file:0'),false);assert.throws(()=>operations.detail('file:0'),/not found/);
 assert.deepEqual(operations.changes(Number.MAX_SAFE_INTEGER),{ids:[],cursor:operations.page().changeCursor,reset:true,hasMore:false});
});
test('new generations retire obsolete failure counts, retain history and distinguish unscheduled optional work',async t=>{
 const {engine,operations}=fixture(t);const gen=(version:string)=>({generation:{slot:'pipeline',version}});
 const old=engine.enqueue('file:a','fixture',{revision:1},gen('1'));engine.cancel(old);
 const next=engine.enqueue('file:a','fixture',{revision:2},gen('2'));
 engine.enqueue('file:a','fixture',{summary:true},{...gen('2'),optional:true,initial:{state:'blocked',attempts:0,availableAt:0,error:'summary_disabled'}});
 await engine.drain([next]);let detail=operations.detail('file:a');assert.equal(detail.operation.state,'succeeded');assert.equal(detail.operation.total,2);assert.equal(detail.operation.notScheduled,1);assert.equal(detail.operation.counts.cancelled,0);assert.equal(detail.steps.find(s=>s.id===old)!.current,false);
 const shared=engine.enqueue('file:b','fixture',{shared:true},{id:'shared'});engine.enqueue('file:c','fixture',{shared:true},{id:'shared'});await engine.drain([shared]);for(const id of ['file:b','file:c'])assert.equal(operations.detail(id).operation.counts.succeeded,1);
 const skipped=engine.enqueue('file:d','fixture',{},{optional:true,initial:{state:'blocked',attempts:0,availableAt:0,error:'summary_disabled'}});assert.equal(operations.detail('file:d').operation.state,'skipped');engine.retry(skipped);await engine.drain([skipped]);assert.equal(operations.detail('file:d').operation.notScheduled,0);assert.equal(operations.detail('file:d').operation.state,'succeeded');
});
test('operations routes are read-only, bounded and reject collector credentials',async t=>{
 const {engine,operations}=fixture(t);engine.enqueue('file:a','fixture',{secret:'private provider input'});const app=Fastify();t.after(()=>app.close());registerOperations(app,operations,req=>req.headers.authorization==='Bearer collector');
 for(const url of ['/api/operations','/api/operations/changes','/api/operations/file%3Aa']){assert.equal((await app.inject({url,headers:{authorization:'Bearer collector'}})).statusCode,403);const res=await app.inject({url});assert.equal(res.statusCode,200);assert.doesNotMatch(res.body,/private provider input/);}
 assert.equal((await app.inject({url:'/api/operations/file%3Aa',method:'POST'})).statusCode,404);
});

test('optional failures retain actual receipts without failing required work across replay and rollback',async t=>{
 const {store,engine,operations}=fixture(t);
 const required=engine.enqueue('query:complete','fixture',{required:true});await engine.drain([required]);
 const optional=engine.enqueue('query:complete','fixture',{vector:true},{id:'optional-vector',optional:true,initial:{state:'failed',attempts:1,availableAt:0,error:'provider_unavailable'}});
 let detail=operations.detail('query:complete');assert.equal(detail.operation.state,'succeeded');assert.equal(detail.operation.notScheduled,0);assert.equal(detail.operation.optionalIssues,1);assert.equal(detail.operation.counts.failed,0);
 assert.equal(detail.steps.find(s=>s.id===optional)?.state,'failed');assert.equal(detail.steps.find(s=>s.id===optional)?.reason,'provider_unavailable');assert.equal(detail.steps.find(s=>s.id===optional)?.attempts,1);
 engine.enqueue('embedding:standalone','fixture',{vector:true},{id:optional});assert.equal(operations.detail('embedding:standalone').operation.state,'failed');
 store.db.exec('BEGIN');engine.retry(optional);assert.equal(operations.detail('query:complete').operation.optionalIssues,0);store.db.exec('ROLLBACK');assert.equal(operations.detail('query:complete').operation.optionalIssues,1);
 // Reopening the current engine preserves counters without historical replay.
 const restored=new ExecutionEngine(store);await restored.close();assert.equal(operations.detail('query:complete').operation.state,'succeeded');assert.equal(operations.detail('query:complete').operation.optionalIssues,1);
 engine.retry(optional);await engine.drain([optional]);detail=operations.detail('query:complete');assert.equal(detail.operation.optionalIssues,0);assert.equal(detail.operation.counts.succeeded,2);assert.equal(operations.detail('embedding:standalone').operation.state,'succeeded');
});

test('optional configuration faults are not normal skips; confirmation and actual task kinds remain readable',async t=>{
 const {engine,operations}=fixture(t);
 engine.enqueue('file:optional-config','fixture',{},{optional:true,initial:{state:'blocked',attempts:0,availableAt:0,error:'processor_not_configured'}});
 assert.equal(operations.detail('file:optional-config').operation.notScheduled,0);assert.equal(operations.detail('file:optional-config').operation.optionalIssues,1);assert.equal(operations.detail('file:optional-config').steps[0].notScheduled,false);
 engine.enqueue('import:confirm','fixture',{},{initial:{state:'blocked',attempts:0,availableAt:0,error:'awaiting_confirmation'}});assert.equal(operations.detail('import:confirm').operation.waitingReason,'awaiting_confirmation');assert.equal(operations.page({kind:'import'}).items[0].waitingReason,'awaiting_confirmation');
 const step=engine.enqueue('memory:context','fixture',{});engine.cancel(step,true,'authority_changed');assert.equal(operations.detail('memory:context').steps[0].reason,'authority_changed');
 const app=Fastify();t.after(()=>app.close());registerOperations(app,operations,()=>false);for(const kind of ['recording-sync','material-organizer'])assert.equal((await app.inject({url:'/api/operations?kind='+kind})).statusCode,200);
});

test('a pending descendant cannot hide an unknown issued-call outcome',async t=>{
 const {engine,operations}=fixture(t);engine.enqueue('file:unknown-pending','fixture',{parent:true},{initial:{state:'blocked',attempts:1,availableAt:0,error:'processor_response_unknown'}});engine.enqueue('file:unknown-pending','fixture',{child:true},{initial:{state:'waiting',attempts:1,availableAt:Number.MAX_SAFE_INTEGER,error:'provider_unavailable'}});
 const current=operations.detail('file:unknown-pending').operation;assert.equal(current.state,'waiting');assert.equal(current.waitingReason,'processor_response_unknown');assert.equal(operations.page({kind:'file'}).items[0].waitingReason,'processor_response_unknown');
});


test('205-step detail batches dependency reads without changing per-step limits or pagination',async t=>{
 const {store,engine,operations}=fixture(t);
 const dependencies=Array.from({length:125},(_,i)=>engine.enqueue('file:dependency-fixture','fixture',{i},{id:'dependency-'+String(124-i).padStart(3,'0')}));
 const expected=new Map<string,string[]>();
 for(let i=0;i<205;i++){
  const selected=dependencies.slice(0,[0,1,99,100,125][i%5]);
  const id=engine.enqueue('file:batch-fixture','fixture',{i},{dependencies:selected,initial:{state:'blocked',attempts:0,availableAt:0,error:'awaiting_confirmation'}});
  expected.set(id,[...selected].sort().slice(0,100));
 }
 const prepare=store.db.prepare.bind(store.db),reads:string[]=[];
 const spy=t.mock.method(store.db,'prepare',(sql:string)=>{reads.push(sql);return prepare(sql);});
 for(const limit of [1,50,100,205,600]){
  let cursor=0;const seen:string[]=[];
  do{reads.length=0;const page=operations.detail('file:batch-fixture',cursor,limit);assert.ok(!reads.some(s=>s.includes('execution_dependencies')));
   for(const step of page.steps){assert.deepEqual(step.dependencies,expected.get(step.id));assert.equal(step.state,'blocked');assert.equal(step.attempts,0);seen.push(step.id);}
   cursor=page.nextCursor??0;
  }while(cursor);
  assert.deepEqual(seen,[...expected.keys()]);
 }
 assert.deepEqual(operations.detail('file:batch-fixture',Number.MAX_SAFE_INTEGER).steps,[]);spy.mock.restore();
 const app=Fastify();t.after(()=>app.close());registerOperations(app,operations,req=>req.headers.authorization==='Bearer collector');
 const response=await app.inject({url:'/api/operations/file%3Abatch-fixture?limit=100'});assert.equal(response.statusCode,200);for(const step of response.json().steps)assert.deepEqual(step.dependencies,expected.get(step.id));
 assert.equal((await app.inject({url:'/api/operations/file%3Abatch-fixture',headers:{authorization:'Bearer collector'}})).statusCode,403);
});

test('real memory mutations publish memory change ids through the operations endpoint',async t=>{
 const {store,operations}=fixture(t),memories=new MemoryStore(store),at='2026-10-12T00:00:00Z';
 const evidenceId=randomUUID();await store.ingest({id:evidenceId,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'message',capturedAt:at,durationMs:0,appId:'generated',appName:'Generated',ocrText:'Generated topic input original.',privacy:{excluded:false,redacted:false,mode:'none'}});
 const seed=(title:string)=>{const memory=memorySchema.parse({id:randomUUID(),version:1,title,statement:'Generated topic input body.',uncertainty:'Generated only',status:'published',domain:'personal',tier:'episode',kind:'episodic',createdAt:at,evidenceIds:[evidenceId],evidence:[],model:'fixture',runId:'fixture',fingerprint:memoryEvidenceFingerprint(store.evidence([evidenceId])[0]),admission:{layer:'memory',reason:'Generated',scope:'Generated fixture',attribution:'observed'}});store.db.prepare('INSERT INTO memories(id,created_at,json) VALUES(?,?,?)').run(memory.id,at,JSON.stringify(memory));store.db.prepare("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',?,'item',?,'evidence','{}',?)").run(memory.id,evidenceId,at);return memory;};
 const app=Fastify();t.after(()=>app.close());
 // Only delete/correct reach the memory store; the owner port supplies the
 // same store-backed operations the publication plugin exposes.
 registerMemoryOwnerRoutes(app,{owner:{publish:(id,version)=>memories.publish(id,version),correct:(id,input)=>memories.correct(id,input),delete:id=>memories.delete(id),withOwnerWork:work=>work()},readable:()=>true,writable:()=>true});registerOperations(app,operations,()=>false);
 const changed=async()=>((await app.inject({url:'/api/operations/changes?since=0'})).json() as {ids:string[]}).ids;
 const deleted=seed('Generated deleted topic input');
 assert.equal((await app.inject({url:'/api/memories/'+deleted.id,method:'DELETE'})).statusCode,200);
 assert.ok((await changed()).includes('memory:'+deleted.id),'the real delete route emits a memory change id');
 const corrected=seed('Generated corrected topic input');
 assert.equal((await app.inject({url:'/api/memories/'+corrected.id+'/correct',method:'POST',payload:{version:1,title:'Generated corrected title',statement:'Generated corrected statement.'}})).statusCode,200);
 assert.ok((await changed()).includes('memory:'+corrected.id),'the real correct route emits a memory change id');
 const staled=seed('Generated stale topic input');
 store.invalidateSemanticEvidence(evidenceId);
 assert.equal(memories.get(staled.id).status,'stale');
 assert.ok((await changed()).includes('memory:'+staled.id),'evidence retirement emits a memory change id for staled inputs');
 const removed=seed('Generated removed topic input');
 forgetFixtureOriginal(store,evidenceId);
 assert.throws(()=>memories.get(removed.id),/not found/);
 assert.ok((await changed()).includes('memory:'+removed.id),'evidence deletion emits a memory change id for removed inputs');
});

test('catalog transitions publish context-trees change ids through the operations endpoint',async t=>{
 const {store,operations}=fixture(t),memories=new MemoryStore(store);
 const app=Fastify();t.after(()=>app.close());registerOperations(app,operations,()=>false);
 let cursor=0;const changed=async()=>{const page=(await app.inject({url:'/api/operations/changes?since='+cursor})).json() as {ids:string[];cursor:number};cursor=page.cursor;return page.ids;};
 let failNotify=false;
 const registry=new ContextTreeRegistry();
 const earlyDispose=registry.register({id:'fixture',version:'1',label:'Generated',nodes:[{id:'one',label:'One',select:{}}]});
 registry.attachAutomatic(new AutomaticTopics(store,{memoryAsync:async()=>undefined,assertMemoryReadable:()=>{},memories}),{store,canPublish:()=>{if(failNotify)throw Error('Generated live notification failure');return true;}});
 assert.equal((await changed()).some(id=>id.startsWith('context-trees:')),false,'construction-time contributions predate any reader');
 earlyDispose();assert.ok((await changed()).includes('context-trees:registry'),'disposing a pre-initialization contribution emits after binding');
 const dispose=registry.register({id:'plugin',version:'1',label:'Generated plugin tree',nodes:[{id:'one',label:'One',select:{}}]});
 assert.ok((await changed()).includes('context-trees:registry'),'registering a contributed tree emits a catalog change');
 dispose();assert.ok((await changed()).includes('context-trees:registry'),'disposing a contributed tree emits a catalog change');
 const removeClassifier=registry.automatic!.register({id:'fixture.classifier',version:'1',classify:async()=>({trees:[]})});
 assert.ok((await changed()).includes('context-trees:classifier'),'classifier registration emits a catalog change');
 assert.throws(()=>registry.automatic!.register({id:'fixture.classifier',version:'1',classify:async()=>({trees:[]})}),/Duplicate topic classifier/);
 assert.deepEqual(await changed(),[],'a rejected registration must not announce a catalog change');
 removeClassifier();assert.ok((await changed()).includes('context-trees:classifier'),'classifier disposal emits a catalog change');
 removeClassifier();assert.deepEqual(await changed(),[],'repeated cleanup is not another classifier transition');
 failNotify=true;
 assert.throws(()=>registry.register({id:'generated.failure',version:'1',label:'Generated failure',nodes:[{id:'one',label:'One',select:{}}]}),/Generated live notification failure/,'live notification errors must propagate');
 const classifier={id:'generated.failure',version:'1',classify:async()=>({trees:[]})};
 assert.throws(()=>registry.automatic!.register(classifier),/Generated live notification failure/);
 assert.equal(registry.automatic!.state().state,'unavailable','failed registration must not strand an active classifier');
 failNotify=false;
 const retry=registry.automatic!.register(classifier);
 assert.equal(registry.automatic!.state().state,'ready','the same classifier identity remains retryable after a notification fault');
 assert.ok((await changed()).includes('context-trees:classifier'));
 retry();assert.equal(registry.automatic!.state().state,'unavailable');
});

test('real Memory phase children expose stable extraction and review kinds without their private inputs',async t=>{
 const {store,engine,operations}=fixture(t),operationId='memory:phase-display',ids:string[]=[];
 for(const [index,phase] of ['extract','review','future-phase',undefined].entries()){
  const id='memory-phase:'+String(index+1).repeat(64);ids.push(id);let output:unknown;
  await engine.runStep({id,operationId,kind:'memory.phase',pool:'fixture',input:{...(phase?{phase}:{}),privateText:'PRIVATE_MEMORY_DRAFT',token:'PRIVATE_PROVIDER_TOKEN'},signal:new AbortController().signal,validate:()=>true,
   execute:async()=>({saved:true}),commit:value=>{output=value;},read:()=>output,project:()=>{}});
 }
 const sql:string[]=[];const prepare=store.db.prepare.bind(store.db);
 const spy=t.mock.method(store.db,'prepare',(statement:string)=>{sql.push(statement);return prepare(statement);});
 const detail=operations.detail(operationId);spy.mock.restore();
 assert.deepEqual(detail.steps.map(step=>step.kind),['memory.extract','memory.review','memory.phase.'+ids[2],'memory.phase.'+ids[3]]);
 assert.ok(detail.steps.every(step=>step.state==='succeeded'&&step.attempts===1));
 assert.doesNotMatch(JSON.stringify(detail),/PRIVATE_MEMORY_DRAFT|PRIVATE_PROVIDER_TOKEN|privateText|future-phase|"phase"|"input"/);
 const projection=sql.find(statement=>statement.includes('FROM jobs WHERE'))!;
 assert.ok(projection.includes("CASE WHEN kind LIKE 'memory.phase.%' THEN json_extract(input,'$.phase') END AS phase"));assert.ok(!projection.includes('SELECT *'));assert.ok(!projection.includes('input AS'));
});

test('savepoint rollback on a fresh store never publishes phantom changes, while artifact invalidation and import deletion emit changes',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-ops-regressions-')),store=new Store(dir);
 let engine:ExecutionEngine|undefined;
 let stopImports:(()=>Promise<void>)|undefined;
 t.after(async()=>{await stopImports?.();await engine?.close();store.close();rmSync(dir,{recursive:true,force:true});});
 // Exercise savepoint rollback on a brand-new Store BEFORE any OperationChangeLog observer has attached.
 const {publishOperationChange}=await import('../src/operation-projection.js');
 store.db.exec('BEGIN; SAVEPOINT lazy_sp');
 const baseline=readProjectionRevision(store.db,OPERATIONS_REVISION);
 publishOperationChange(store,'file:lazy-rolled-back');
 assert.ok(readProjectionRevision(store.db,OPERATIONS_REVISION)>baseline);
 store.db.exec('ROLLBACK TO lazy_sp; RELEASE lazy_sp; COMMIT');
 assert.equal(readProjectionRevision(store.db,OPERATIONS_REVISION),baseline,'the stream revision must roll back with the cursor');
 const operations=new Operations(store);
 assert.deepEqual(operations.changes(0).ids,[],'lazy savepoint rollback before first observer attach must not leak phantom changes');

 engine=new ExecutionEngine(store);engine.register(handler);
 const startCursor=operations.page().changeCursor;
 store.db.exec('BEGIN; SAVEPOINT sp');
 engine.enqueue('file:rolled-back-savepoint','fixture',{rolledBack:true});
 store.db.exec('ROLLBACK TO sp; RELEASE sp; COMMIT');
 assert.deepEqual(operations.changes(startCursor).ids,[],'savepoint rollback with engine.enqueue must not leak phantom changes');

 // Artifact replacement marks dependent memories stale and publishes memory:<id>.
 const at='2026-10-12T00:00:00Z',evidenceId=randomUUID();
 await store.ingest({id:evidenceId,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'message',capturedAt:at,durationMs:0,appId:'generated',appName:'Generated',ocrText:'Generated artifact evidence.'});
 const memories=new MemoryStore(store);
 const artifactId='a'.repeat(64);
 const fp=store.archive.fingerprint(evidenceId)!;
 store.archive.save(artifactId,'group-1','rev-1',{kind:'semantic',text:'Generated v1',metadata:{complete:true}},[{id:evidenceId,fingerprint:fp}],'fixture','1','cfg');
 const memory=memorySchema.parse({id:randomUUID(),version:1,title:'Generated artifact memory',statement:'Derived from artifact.',uncertainty:'Generated',status:'published',domain:'personal',tier:'episode',kind:'episodic',createdAt:at,evidenceIds:[evidenceId],evidence:[],model:'fixture',runId:'fixture',fingerprint:memoryEvidenceFingerprint(store.evidence([evidenceId])[0]),admission:{layer:'memory',reason:'Generated',scope:'Generated',attribution:'observed'}});
 store.db.prepare('INSERT INTO memories(id,created_at,json) VALUES(?,?,?)').run(memory.id,at,JSON.stringify(memory));
 addEvidenceLinks(store.db,'memory',memory.id,'ctx_artifact',[artifactId],'artifact_dep');
 const beforeReplace=operations.page().changeCursor;
 store.archive.save(artifactId,'group-1','rev-2',{kind:'semantic',text:'Generated v2',metadata:{complete:true}},[{id:evidenceId,fingerprint:fp}],'fixture','1','cfg');
 assert.equal(memories.get(memory.id).status,'stale');
 assert.ok(operations.changes(beforeReplace).ids.includes('memory:'+memory.id),'artifact replacement emits memory change id');

 // Capture insertion in the same observation group invalidates
 // the group's artifact and emits memory:<id>, while a rolled-back savepoint does not.
 const screenA=randomUUID(),screenB=randomUUID(),screenBTime='2026-10-12T00:01:00Z';
 await store.ingest({id:screenA,deviceId:'generated-device',deviceName:'Generated',platform:'macos',source:'screen',capturedAt:at,durationMs:0,appId:'generated-app',appName:'Generated',windowTitle:'Generated Window',ocrText:'Generated screen A.'});
 const groupKey=String(store.db.prepare('SELECT observation_key AS group_key FROM items WHERE id=?').get(screenA)!.group_key);
 const screenArtifact='b'.repeat(64);
 store.archive.save(screenArtifact,groupKey,'rev-1',{kind:'segment',text:'Generated screen A.',metadata:{complete:true}},[{id:screenA,fingerprint:store.archive.fingerprint(screenA)!}],'fixture','1','cfg');
 const screenMemory=memorySchema.parse({id:randomUUID(),version:1,title:'Generated screen memory',statement:'Derived from screen artifact.',uncertainty:'Generated',status:'published',domain:'personal',tier:'episode',kind:'episodic',createdAt:at,evidenceIds:[screenA],evidence:[],model:'fixture',runId:'fixture',fingerprint:memoryEvidenceFingerprint(store.evidence([screenA])[0]),admission:{layer:'memory',reason:'Generated',scope:'Generated',attribution:'observed'}});
 store.db.prepare('INSERT INTO memories(id,created_at,json) VALUES(?,?,?)').run(screenMemory.id,at,JSON.stringify(screenMemory));
 addEvidenceLinks(store.db,'memory',screenMemory.id,'ctx_artifact',[screenArtifact],'artifact_dep');
 const beforeRollbackHook=operations.page().changeCursor;
 store.db.exec('BEGIN; SAVEPOINT hook_sp');
 deleteContextArtifacts(store.db,[screenArtifact]);
 assert.equal(memories.get(screenMemory.id).status,'stale');
 store.db.exec('ROLLBACK TO hook_sp; RELEASE hook_sp; COMMIT');
 assert.equal(memories.get(screenMemory.id).status,'published');
 assert.ok(!operations.changes(beforeRollbackHook).ids.includes('memory:'+screenMemory.id),'rolled-back invalidation must not emit memory change id');

 const beforeSameGroupIngest=operations.page().changeCursor;
 await store.ingest({id:screenB,deviceId:'generated-device',deviceName:'Generated',platform:'macos',source:'screen',capturedAt:screenBTime,durationMs:0,appId:'generated-app',appName:'Generated',windowTitle:'Generated Window',ocrText:'Generated screen B.'});
 assert.equal(memories.get(screenMemory.id).status,'stale');
 assert.ok(operations.changes(beforeSameGroupIngest).ids.includes('memory:'+screenMemory.id),'same group ingest invalidation emits memory change id');

 // Material revision change and removal emit memory:<id>.
 const {MaterialStore,materialId}=await import('../src/materials.js');
 const materials=new MaterialStore(store);
 store.archive.enableMaterialLineage();
 const matId=materialId('generated-source','generated-doc');
 const published=materials.publish({
  id:matId,origin:{sourceId:'generated-source',externalId:'generated-doc'},title:'Generated doc',kind:'mote.note',schemaVersion:1,
  members:[{id:evidenceId,kind:'capture',ref:'capture:'+evidenceId}],
  blocks:[{id:'b1',kind:'text',format:'plain',text:'Generated v1',memberIds:[evidenceId],evidenceContext:{observedAt:at,document:{}}}],
  artifacts:[],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
 });
 const matArtifact1='c'.repeat(64);
 store.archive.save(matArtifact1,'mat-group-1','rev-1',{kind:'semantic',text:'Generated mat v1',metadata:{complete:true}},[{id:evidenceId,fingerprint:fp}],'fixture','1','cfg',undefined,undefined,[{ref:published.ref,offset:0,length:12}]);
 const matMemory1=memorySchema.parse({id:randomUUID(),version:1,title:'Generated material rev memory',statement:'Derived from material artifact.',uncertainty:'Generated',status:'published',domain:'personal',tier:'episode',kind:'episodic',createdAt:at,evidenceIds:[evidenceId],evidence:[],model:'fixture',runId:'fixture',fingerprint:memoryEvidenceFingerprint(store.evidence([evidenceId])[0]),admission:{layer:'memory',reason:'Generated',scope:'Generated',attribution:'observed'}});
 store.db.prepare('INSERT INTO memories(id,created_at,json) VALUES(?,?,?)').run(matMemory1.id,at,JSON.stringify(matMemory1));
 addEvidenceLinks(store.db,'memory',matMemory1.id,'ctx_artifact',[matArtifact1],'artifact_dep');
 const beforeMatUpdate=operations.page().changeCursor;
 const updated=materials.publish({
  id:matId,origin:{sourceId:'generated-source',externalId:'generated-doc'},title:'Generated doc v2',kind:'mote.note',schemaVersion:1,
  members:[{id:evidenceId,kind:'capture',ref:'capture:'+evidenceId}],
  blocks:[{id:'b1',kind:'text',format:'plain',text:'Generated v2',memberIds:[evidenceId],evidenceContext:{observedAt:at,document:{}}}],
  artifacts:[],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
 },{expectedRevision:published.revision});
 assert.equal(memories.get(matMemory1.id).status,'stale');
 assert.ok(operations.changes(beforeMatUpdate).ids.includes('memory:'+matMemory1.id),'material revision change invalidation emits memory change id');

 const matArtifact2='d'.repeat(64);
 store.archive.save(matArtifact2,'mat-group-2','rev-2',{kind:'semantic',text:'Generated mat v2',metadata:{complete:true}},[{id:evidenceId,fingerprint:fp}],'fixture','1','cfg',undefined,undefined,[{ref:updated.ref,offset:0,length:12}]);
 const matMemory2=memorySchema.parse({id:randomUUID(),version:1,title:'Generated material remove memory',statement:'Derived from material v2 artifact.',uncertainty:'Generated',status:'published',domain:'personal',tier:'episode',kind:'episodic',createdAt:at,evidenceIds:[evidenceId],evidence:[],model:'fixture',runId:'fixture',fingerprint:memoryEvidenceFingerprint(store.evidence([evidenceId])[0]),admission:{layer:'memory',reason:'Generated',scope:'Generated',attribution:'observed'}});
 store.db.prepare('INSERT INTO memories(id,created_at,json) VALUES(?,?,?)').run(matMemory2.id,at,JSON.stringify(matMemory2));
 addEvidenceLinks(store.db,'memory',matMemory2.id,'ctx_artifact',[matArtifact2],'artifact_dep');
 const beforeMatRemove=operations.page().changeCursor;
 materials.forget(matId);
 assert.equal(memories.get(matMemory2.id).status,'stale');
 assert.ok(operations.changes(beforeMatRemove).ids.includes('memory:'+matMemory2.id),'material removal invalidation emits memory change id');

 // Deleting an import publishes its import:<id> operation invalidation.
 const {ArchivedFileStore}=await import('../src/archived-files.js');
 const {SourceStore}=await import('../src/sources.js');
 const {ImportStore}=await import('../src/imports.js');
 const files=new ArchivedFileStore(store),sources=new SourceStore(store),imports=new ImportStore(store,files,sources,{executor:engine});
 stopImports=()=>imports.stop();
 const job=await imports.create({files:[{name:'generated.txt',dataBase64:Buffer.from('Generated import').toString('base64')}]});
 await imports.prepare(job.id);
 const beforeDelete=operations.page().changeCursor;
 imports.delete(job.id);
 assert.ok(operations.changes(beforeDelete).ids.includes('import:'+job.id),'deleting an import emits its operation change id');
});

test('operations page returns 4-state counts, filters by group, and resolves safe import titles without reading step inputs',async t=>{
 const {store,engine,operations}=fixture(t);
 store.db.prepare('INSERT INTO runtime_state(key,value,updated_at) VALUES(?,?,?)').run('import_job:imp-title',JSON.stringify({id:'imp-title',name:'Generated Notes Export.zip'}),'2026-10-01T00:00:00Z');
 const runningOpStep=engine.enqueue('import:imp-title','fixture',{secret:'never leak'});
 store.db.prepare("UPDATE jobs SET state='running',attempts=1 WHERE id=?").run(runningOpStep);
 engine.enqueue('file:wait-1','fixture',{secret:'never leak'},{initial:{state:'waiting',attempts:0,availableAt:0}});
 engine.enqueue('file:fail-1','fixture',{secret:'never leak'},{initial:{state:'failed',attempts:1,availableAt:0,error:'timeout'}});
 engine.enqueue('file:done-1','fixture',{secret:'never leak'},{initial:{state:'succeeded',attempts:1,availableAt:0}});
 const all=operations.page();
 assert.deepEqual(all.counts,{running:1,waiting:1,attention:1,completed:1});
 assert.equal(all.items.find(item=>item.id==='import:imp-title')?.title,'Generated Notes Export.zip');
 assert.doesNotMatch(JSON.stringify(all),/never leak/);
 const attention=operations.page({group:'attention'});
 assert.deepEqual(attention.items.map(item=>item.id),['file:fail-1']);
 const completed=operations.page({group:'completed'});
 assert.deepEqual(completed.items.map(item=>item.id),['file:done-1']);
 const app=Fastify();t.after(()=>app.close());registerOperations(app,operations,()=>false);
 const res=await app.inject({url:'/api/operations?group=attention'});
 assert.equal(res.statusCode,200);
 assert.deepEqual(res.json().counts,{running:1,waiting:1,attention:1,completed:1});
 assert.equal(res.json().items.length,1);
});
