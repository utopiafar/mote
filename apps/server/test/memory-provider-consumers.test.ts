import {testPluginControl} from './fixtures/plugin-storage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {createMemoryProvider} from '../../../examples/worker-plugin/main.mjs';
import {EvidenceStore as Store,StoreError} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {createEvidenceReaderForAssembly} from '../src/evidence-reader.js';
import {openEvidenceMemoryRecords} from '../src/plugins/memory-record-repository.js';
import {createContextQuery} from '../src/plugins/query-context.js';
import {registerContextRoutes} from '../src/context-routes.js';
import {registerEvidenceRoutes} from '../src/evidence-routes.js';
import {createMemoryProviderRead,MemoryBindings} from '../src/memory-bindings.js';
import {MemoryAutomation} from '../src/memory-automation.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {PluginCenter} from '../src/plugin-center.js';
import {GitHubPluginReleases} from '../src/plugin-release.js';
import {memoryProviderKey,type MemoryProvider,type MemoryProviderNamespace} from '../src/memory-provider-contract.js';
import {memorySchema,type Memory} from '../src/memory-schema.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {exportBoundMemories} from '../src/plugins/memory-backup.js';

const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
async function fixture(t:any){
 const directory=await mkdtemp(join(tmpdir(),'mote-provider-consumer-')),store=new Store(join(directory,'vault')),sources=new SourceStore(store),memories=openEvidenceMemoryRecords(store);
 const executor=new ExecutionEngine(store),plugins=new PluginCenter(store,executor,new GitHubPluginReleases(join(directory,'plugins')),testPluginControl(store)),bindings=new MemoryBindings(store,memories,new MemoryAutomation(store),plugins,executor);
 const readProvider=createMemoryProviderRead(bindings);
 const reader=createEvidenceReaderForAssembly({store,sources,memoryRecords:memories,memoryProviderRead:()=>readProvider});
 const provider=await createMemoryProvider({dataFile:join(directory,'generated-provider.json')}) as MemoryProvider;
 bindings.providerFactory=()=>provider;
 const namespace:MemoryProviderNamespace={ownerId:'generated-owner',instanceId:'generated-provider',bindingRevision:1};
 const bind=(ns=namespace)=>store.db.prepare('UPDATE memory_plan_binding SET json=? WHERE id=1').run(JSON.stringify({planId:'instance:'+ns.instanceId,generation:ns.bindingRevision,namespace:ns}));
 const app=Fastify();app.setErrorHandler((error,_req,reply)=>reply.code(error instanceof StoreError?error.statusCode:500).send({error:error.message}));registerEvidenceRoutes(app,reader);registerContextRoutes(app,createContextQuery(store,sources,reader));
 const diagnostics=new ServerDiagnostics({directory:join(directory,'logs'),enabled:false});await diagnostics.init();
 t.after(async()=>{await app.close();await diagnostics.close();await bindings.close();await plugins.close();await executor.close();await provider.close();store.close();await rm(directory,{recursive:true,force:true});});
 let index=0;
 const add=async(sourceId='generated-notes',title='Generated observatory')=>{
  const evidenceId=randomUUID(),now=`2026-10-12T00:${String(index++).padStart(2,'0')}:00Z`;
  await store.ingest({id:evidenceId,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'message',capturedAt:now,durationMs:0,appId:'generated.notes',appName:'Generated Notes',ocrText:'A synthetic observatory has a violet telescope.',provenance:{sourceId,externalId:evidenceId,revision:'1',layer:'original'},privacy:{excluded:false,redacted:false,mode:'none'}});
  const original=store.evidence([evidenceId])[0],memory=memorySchema.parse({id:randomUUID(),version:1,domain:'personal',tier:'episode',kind:'episodic',title,statement:'The synthetic observatory uses a violet telescope.',uncertainty:'Generated fixture only',status:'published',createdAt:now,evidenceIds:[evidenceId],model:'fixture',runId:'fixture',fingerprint:memoryEvidenceFingerprint(original),admission:{layer:'memory',reason:'Generated fixture',scope:'Generated fixture only',attribution:'observed'},evidence:[{id:evidenceId,deviceId:original.deviceId,sourceId,capturedAt:now,receivedAt:original.receivedAt,offset:0,length:original.ocrText.length,quote:original.ocrText,contentHash:memoryEvidenceFingerprint(original)}]});
  store.db.prepare('INSERT INTO memories(id,created_at,json) VALUES(?,?,?)').run(memory.id,now,JSON.stringify(memory));store.db.prepare('INSERT INTO memory_dependencies(memory_id,evidence_id) VALUES(?,?)').run(memory.id,evidenceId);
  await provider.put({namespace,key:memoryProviderKey(memory),memory,opId:randomUUID()});return {memory,evidenceId};
 };
 return {app,store,sources,reader,provider,bindings,namespace,bind,add,diagnostics};
}

test('owner HTTP reads use real external bodies; provider failure cannot become SQL fallback',async t=>{
 const f=await fixture(t),{memory,evidenceId}=await f.add();f.bind();
 const detail=await f.app.inject({url:'/api/memories/'+memory.id});assert.equal(detail.statusCode,200,detail.body);assert.deepEqual(detail.json(),memory);
 const markdown=await f.app.inject({url:'/api/memories/'+memory.id+'/text'});assert.equal(markdown.statusCode,200,markdown.body);assert.match(markdown.body,/violet telescope/);
 const context=await f.app.inject({method:'POST',url:'/api/context/read',payload:{refs:['memory:'+memory.id]}});assert.equal(context.statusCode,200,context.body);assert.match(context.json().items[0].text,/violet telescope/);
 assert.deepEqual(await exportBoundMemories(f.bindings),[memory]);
 const nativeSearch=f.provider.search.bind(f.provider);f.provider.search=async input=>(await nativeSearch(input)).map(hit=>({...hit,memory:{...hit.memory,statement:'Generated corrupt provider result'}}));
 await assert.rejects(f.reader.memoryPageAsync({query:'observatory'},true),{statusCode:502},'a corrupt exact-key external search result cannot masquerade as no matching memory');f.provider.search=nativeSearch;
 await f.provider.remove({namespace:f.namespace,key:memoryProviderKey(memory),opId:randomUUID()});
 assert.equal((await f.app.inject({url:'/api/memories/'+memory.id})).statusCode,503);
 assert.equal((await f.app.inject({method:'POST',url:'/api/context/read',payload:{refs:['memory:'+memory.id]}})).statusCode,503);
 assert.equal((await f.app.inject({url:'/api/memories'})).json().items.length,1,'metadata remains available independently of provider body');
 assert.equal((await f.app.inject({url:'/api/captures/'+evidenceId})).statusCode,200,'original archive reads continue');
 await assert.rejects(exportBoundMemories(f.bindings),{statusCode:502});
});

test('PF2 R3 single context read reports Gone when its external Memory original is deleted during the provider read',async t=>{
 const f=await fixture(t),{memory,evidenceId}=await f.add();f.bind();
 const readContext=()=>f.app.inject({method:'POST',url:'/api/context/read',payload:{refs:['memory:'+memory.id]}});
 const available=await readContext();assert.equal(available.statusCode,200,available.body);
 assert.ok(available.json().items[0].text.includes(memory.statement));
 const providerRead=f.provider.read.bind(f.provider);
 const intercepted=t.mock.method(f.provider,'read',async(input:Parameters<typeof providerRead>[0])=>{
  const body=await providerRead(input);assert.ok(body);
  assert.deepEqual(f.store.delete(evidenceId),{deleted:1});
  return body;
 });
 for(let attempt=0;attempt<2;attempt++){
  const gone=await readContext();assert.equal(gone.statusCode,410,gone.body);
  assert.ok(!gone.body.includes(memory.statement));assert.ok(!gone.body.includes(memory.evidence[0].quote!));
 }
 assert.equal(intercepted.mock.callCount(),1,'an already withdrawn Memory never reads from its provider');
});

for(const change of ['pause','reference'] as const)test(`PF2F a shared external Memory read rechecks source ${change} before returning the body`,async t=>{
 const f=await fixture(t),sourceId='generated-provider-source';
 f.sources.register({id:sourceId,name:'Generated provider source',kind:'custom',deviceId:'generated-device',platform:'import'});
 const {memory}=await f.add(sourceId);f.bind();
 const ref='memory:'+memory.id,readContext=()=>f.app.inject({method:'POST',url:'/api/context/read',payload:{refs:[ref]}});
 const available=await readContext();assert.equal(available.statusCode,200,available.body);
 assert.ok(available.json().items[0].text.includes(memory.statement));
 const providerRead=f.provider.read.bind(f.provider);
 const intercepted=t.mock.method(f.provider,'read',async(input:Parameters<typeof providerRead>[0])=>{
  const body=await providerRead(input);assert.ok(body);
  f.sources.update(sourceId,change==='pause'?{enabled:false}:{retention:'reference'});
  return body;
 });
 for(let attempt=0;attempt<2;attempt++){
  const denied=await readContext();assert.equal(denied.statusCode,404,denied.body);
  assert.ok(!denied.body.includes(memory.statement));assert.ok(!denied.body.includes(memory.evidence[0].quote!));
 }
 assert.equal(await f.reader.memoryAsync(ref),undefined);
 assert.equal(intercepted.mock.callCount(),1);
});

test('owner HTTP rejects changed provider bodies, revisions and retrieval namespaces while the SQL copy stays readable',async t=>{
 const f=await fixture(t),{memory}=await f.add();f.bind();
 const read=f.provider.read.bind(f.provider),search=f.provider.search.bind(f.provider);
 for(const change of [(value:Memory)=>({...value,statement:'Generated corrupt transport body'}),(value:Memory)=>({...value,version:value.version+1})]){
  const intercepted=t.mock.method(f.provider,'read',async(input:Parameters<typeof read>[0])=>{const body=await read(input);assert.ok(body);return change(body);});
  const response=await f.app.inject({url:'/api/memories/'+memory.id});
  assert.equal(response.statusCode,502,response.body);
  assert.deepEqual(f.reader.memories.get(memory.id),memory,'a valid SQL body must not mask an invalid external result');
  intercepted.mock.restore();
 }
 const intercepted=t.mock.method(f.provider,'search',async(input:Parameters<typeof search>[0])=>(await search(input)).map(hit=>({...hit,namespace:{...hit.namespace,ownerId:'generated-other-owner'}})));
 const crossed=await f.app.inject({url:'/api/memories?query=observatory&level=detail'});
 assert.equal(crossed.statusCode,502,crossed.body);intercepted.mock.restore();
 const verified=await f.app.inject({url:'/api/memories/'+memory.id});
 assert.equal(verified.statusCode,200,verified.body);assert.deepEqual(verified.json(),memory);
});

test('one query pins namespace and body revision across cutover but rechecks a late source deletion',async t=>{
 const f=await fixture(t),{memory,evidenceId}=await f.add();f.bind();const context={},agent=f.reader.agent({diagnostics:f.diagnostics,currentGrantContext:()=>context});f.reader.retainMemorySnapshot(context);t.after(()=>f.reader.releaseMemorySnapshot(context));
 const originalRead=f.provider.read.bind(f.provider);let entered!:()=>void,release!:()=>void;const waiting=new Promise<void>(resolve=>entered=resolve),barrier=new Promise<void>(resolve=>release=resolve);
 f.provider.read=async input=>{entered();await barrier;return originalRead(input);};const first=agent.memories!({id:memory.id});await waiting;
 const next:Memory=memorySchema.parse({...memory,version:2,title:'Corrected generated observatory',statement:'The corrected synthetic observatory uses an amber telescope.',fingerprint:hash('generated-correction')});
 const namespace={...f.namespace,bindingRevision:2};await f.provider.put({namespace,key:memoryProviderKey(next),memory:next,opId:randomUUID()});f.store.db.prepare('UPDATE memories SET json=? WHERE id=?').run(JSON.stringify(next),memory.id);f.bind(namespace);release();
 assert.deepEqual((await first).items[0],memory);f.provider.read=originalRead;assert.deepEqual((await agent.memories!({id:memory.id})).items[0],memory,'later tools retain old query revision');
 assert.equal((await agent.memories!({})).items[0].title,memory.title,'metadata belongs to the same pinned version after current authorization checks');
 const fresh=await f.reader.memoryAsync('memory:'+memory.id,{},true);assert.deepEqual(fresh,next,'a new owner read uses the new binding');
 let enteredDelete!:()=>void,releaseDelete!:()=>void;const waitingDelete=new Promise<void>(resolve=>enteredDelete=resolve),deleteBarrier=new Promise<void>(resolve=>releaseDelete=resolve);
 f.provider.read=async input=>{enteredDelete();await deleteBarrier;return originalRead(input);};const revoked=agent.memories!({id:memory.id});await waitingDelete;f.store.delete(evidenceId);releaseDelete();assert.deepEqual((await revoked).items,[],'source deletion fences even a pinned successful external read');
});

test('external search and its cursor obey current host scope, exposure and exact catalog keys',async t=>{
 const f=await fixture(t),one=await f.add('allowed'),two=await f.add('restricted');f.bind();
 const first=await f.reader.memoryPageAsync({query:'observatory',level:'detail',limit:1},true);assert.equal(first.items.length,1);assert.ok(first.nextCursor);
 const next=await f.reader.memoryPageAsync({query:'observatory',level:'detail',limit:1,cursor:first.nextCursor!},true);assert.equal(next.items.length,1);assert.notEqual(next.items[0].id,first.items[0].id);assert.equal(next.nextCursor,null);
 assert.deepEqual((await f.reader.memoryPageAsync({query:'observatory',sourceId:'allowed',level:'detail'},true)).items.map(value=>value.id),[one.memory.id]);
 const restricted=f.reader.agent({diagnostics:f.diagnostics,exposurePolicy:new EvidenceExposurePolicy([{sourceId:'restricted',allow:false}])});assert.deepEqual((await restricted.memories!({query:'observatory'})).items.map(value=>value.id),[one.memory.id]);
 const clone=memorySchema.parse({...two.memory,version:2,fingerprint:hash('generated-index-revision')});await f.provider.put({namespace:f.namespace,key:memoryProviderKey(clone),memory:clone,opId:randomUUID()});f.store.db.prepare('UPDATE memories SET json=? WHERE id=?').run(JSON.stringify(clone),clone.id);
 await assert.rejects(f.reader.memoryPageAsync({query:'observatory',level:'detail',limit:1,cursor:first.nextCursor!},true),{statusCode:409});
 const pinned=await f.reader.memoryPageAsync({query:'observatory',level:'detail'},true);assert.equal(pinned.items.length,2);assert.equal(pinned.items.find(value=>value.id===clone.id)?.version,2);
});

test('real evidence invalidation projects host status and updatedAt without changing an immutable body',async t=>{
 const f=await fixture(t),{memory,evidenceId}=await f.add();f.bind();
 f.store.invalidateMemoryEvidence(evidenceId);
 const stale=f.reader.memories.get(memory.id);assert.equal(stale.status,'stale');assert.equal(stale.staleReason,'evidence_changed');assert.ok(stale.updatedAt);assert.equal(stale.version,memory.version);
 assert.deepEqual(await f.provider.read({namespace:f.namespace,key:memoryProviderKey(memory)}),memory,'the external immutable body remains unchanged');
 assert.deepEqual((await f.app.inject({url:'/api/memories/'+memory.id})).json(),stale,'owner reads project host invalidation without an external version mismatch');
 assert.deepEqual(await exportBoundMemories(f.bindings),[stale]);
 const snapshot=f.bindings.retainSnapshot();try{assert.equal(snapshot.metadata[memory.id].updatedAt,stale.updatedAt);}finally{snapshot.release();}
 const agent=f.reader.agent({diagnostics:f.diagnostics});assert.deepEqual((await agent.memories!({id:memory.id})).items,[],'current stale status fences agent reads');
 const originalExport=f.provider.export.bind(f.provider);let entered!:()=>void,release!:()=>void;const waiting=new Promise<void>(resolve=>entered=resolve),barrier=new Promise<void>(resolve=>release=resolve);
 f.provider.export=async input=>{entered();await barrier;return originalExport(input);};const pending=exportBoundMemories(f.bindings);await waiting;
 f.store.db.prepare('UPDATE memories SET json=? WHERE id=?').run(JSON.stringify(memory),memory.id);release();await assert.rejects(pending,{statusCode:409},'host-state changes during export require a fresh canonical projection');
});

test('a corrected dependency set cannot authorize pinned old-source titles or bodies after revocation',async t=>{
 const f=await fixture(t),old=await f.add('old-source','Old generated observatory'),replacement=await f.add('new-source','New generated original');f.store.db.prepare('DELETE FROM memories WHERE id=?').run(replacement.memory.id);f.bind();
 const context={},agent=f.reader.agent({diagnostics:f.diagnostics,currentGrantContext:()=>context});f.reader.retainMemorySnapshot(context);t.after(()=>f.reader.releaseMemorySnapshot(context));
 const next=memorySchema.parse({...old.memory,version:2,statement:'The corrected generated memory cites the new original.',evidenceIds:replacement.memory.evidenceIds,evidence:replacement.memory.evidence,fingerprint:hash('generated-new-dependency')}),namespace={...f.namespace,bindingRevision:2};
 await f.provider.put({namespace,key:memoryProviderKey(next),memory:next,opId:randomUUID()});f.store.db.prepare('DELETE FROM memory_dependencies WHERE memory_id=?').run(old.memory.id);f.store.db.prepare('INSERT INTO memory_dependencies(memory_id,evidence_id) VALUES(?,?)').run(old.memory.id,replacement.evidenceId);f.store.db.prepare('UPDATE memories SET json=? WHERE id=?').run(JSON.stringify(next),old.memory.id);f.bind(namespace);
 assert.equal((await agent.memories!({id:old.memory.id})).items[0].title,old.memory.title,'the authorized old revision remains pinned');
 assert.deepEqual((await agent.memories!({id:old.memory.id,sourceId:'new-source'})).items,[],'current new-source scope cannot authorize old-source metadata');
 f.store.db.prepare("UPDATE captures SET json=json_set(json,'$.privacy.excluded',json('true')) WHERE id=?").run(old.evidenceId);
 assert.equal(f.reader.memories.get(next.id).status,'published','the new revision does not depend on the excluded original');
 assert.deepEqual((await agent.memories!({id:old.memory.id})).items,[],'excluded original fences pinned metadata');
 assert.equal(await f.reader.memoryAsync('memory:'+old.memory.id,{},false,f.reader.memorySnapshot(context)),undefined,'excluded original fences the pinned body');
 f.store.delete(old.evidenceId);assert.deepEqual((await agent.memories!({id:old.memory.id})).items,[],'old-source deletion still fences a current record with different dependencies');
 assert.deepEqual(await f.reader.memoryAsync('memory:'+next.id,{},true),next,'a fresh owner read remains bound to the valid new original');
});
