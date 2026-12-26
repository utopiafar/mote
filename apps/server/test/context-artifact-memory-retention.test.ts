import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {SourceStore} from '../src/sources.js';
import {reviewMemory} from '../src/memory-review.js';
import {fixtureMemoryPipeline} from './fixtures/memory-result.js';

async function fixture(t:any,withParent=false){
 const directory=await mkdtemp(join(tmpdir(),'mote-artifact-memory-'));let store=await openTestStore(directory),sources=new SourceStore(store),memories=memorySource(sources).memories,calls=0;
 await sources.register({id:'generated',name:'Generated original',kind:'custom',deviceId:'generated',platform:'import'});
 const item=(revision:string,text:string)=>({externalId:'generated-original',revision,observedAt:`2026-10-0${revision}T00:00:00Z`,kind:'message',layer:'original',text});
 const selection=await publishMemorySource(sources,'generated',item('1','I prefer a blue bowl.')),first={id:selection.originalId};
 const inputs=async ()=>[{id:first.id,fingerprint:(await store.archive.fingerprint(first.id))!}],id='a'.repeat(64),group='generated-group',output={kind:'semantic',text:'Generated contextual interpretation',metadata:{evidenceRanges:[{id:selection.id,offset:0,length:21}]}};
 const parent=withParent?await store.archive.save('b'.repeat(64),'generated-parent','1'.repeat(64),{kind:'semantic',text:'Generated parent',metadata:{}},await inputs(),'generated','1','generated'):undefined;
 const publish=async (revision='1'.repeat(64),text=output.text)=>await store.archive.save(id,group,revision,{...output,text},await inputs(),'generated-processor','1','generated-config',[first.id],parent?[{id:parent.id,revision:parent.revision}]:[]);
 const artifact=await publish();
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{configured:()=>true,model:()=> 'generated-model'},phases:{review:async(input,draft)=>{calls++;return reviewMemory(input,draft,async()=>({...draft,runId:randomUUID()}));},query:async input=>{
  calls++;const work=(input.taskContext as any)?.memoryWork,members=work?.members??[];
  return {answer:JSON.stringify({memories:[{title:'Generated preference',statement:`Prefers a blue bowl [${selection.id}]`,uncertainty:'Generated only',evidenceIds:[selection.id]}],coverage:members.map((member:any)=>({key:member.key,state:'checked',candidateIndexes:[0]}))}),citations:[{id:selection.id,capturedAt:'2026-10-01T00:00:00Z',appName:'Generated',excerpt:'I prefer a blue bowl.'}],trace:[],runId:randomUUID()};
 }}});
 let pipelineClosed=false;t.after(async()=>{if(!pipelineClosed)await pipeline.close();await store.close();await rm(directory,{recursive:true,force:true});});
 const job=await pipeline.create({evidenceIds:[selection.id],artifactRefs:[{id,revision:artifact.revision}],recipes:[{id:'mote.personal-memory',version:'5'}],workPackage:{id:'generated-package',goal:'Inspect the generated original',instruction:'Preserve original provenance'}});
 const done=await pipeline.run(job.id);assert.equal(done.status,'completed',JSON.stringify(done.priorValidationFailure??{errorCode:done.errorCode}));assert.equal(done.memoryIds.length,1);
 const memory=await memories.publish(done.memoryIds[0]);assert.equal((await store.db.get("SELECT COUNT(*) n FROM evidence_links WHERE owner_type='memory' AND target_type='ctx_artifact' AND role='artifact_dep' AND owner_id=$1", [memory.id]))!.n,1);
 
 return {get store(){return store;},get sources(){return sources;},get memories(){return memories;},directory,id,group,first,memory,artifact,inputs,publish,pipeline,job,calls:()=>calls,item,async restart(){await pipeline.close();pipelineClosed=true;await store.close();store=await openTestStore(directory);sources=new SourceStore(store);memories=memorySource(sources).memories;}};
}

test('an identical immutable artifact replay preserves published Memory, checkpoints and descendants without model work',async t=>{
 const f=await fixture(t),checkpoints=(await f.store.db.get('SELECT COUNT(*) n FROM memory_checkpoints'))!.n;
 const child=await f.store.archive.save('c'.repeat(64),'generated-child','3'.repeat(64),{kind:'semantic',text:'Generated descendant',metadata:{}},[],'generated','1','generated',[],[{id:f.id,revision:f.artifact.revision}]);
 const events=(await f.store.db.get("SELECT COUNT(*) n FROM memory_events WHERE kind='ctx_artifact_event'"))!.n;
 assert.ok(Number(checkpoints)>0);const replay=await f.publish();
 assert.equal((await f.memories.get(f.memory.id)).status,'published');assert.deepEqual(replay,f.artifact);
 assert.deepEqual(await f.store.archive.get(child.id),{...child,text:'Generated descendant'});
 assert.equal((await f.store.db.get("SELECT COUNT(*) n FROM memory_events WHERE kind='ctx_artifact_event'"))!.n,events);
 assert.equal((await f.store.db.get('SELECT COUNT(*) n FROM memory_checkpoints'))!.n,checkpoints);
 await f.pipeline.run(f.job.id);assert.equal(f.calls(),2);
});

test('an immutable replay still validates current input fingerprints before reuse',async t=>{
 const f=await fixture(t);
 await assert.rejects(async ()=>await f.store.archive.save(f.id,f.group,f.artifact.revision,{kind:'semantic',text:'Generated contextual interpretation',metadata:{evidenceRanges:[{id:f.first.id,offset:0,length:21}]}},[{id:f.first.id,fingerprint:'obsolete'}],'generated-processor','1','generated-config'),/evidence_changed/);
 assert.equal((await f.memories.get(f.memory.id)).status,'published');assert.equal(f.calls(),2);
});

test('same-revision changed output remains a replacement, without erasing Memory',async t=>{
 const f=await fixture(t);await f.publish(f.artifact.revision,'Generated corrected interpretation');
 assert.equal((await f.memories.get(f.memory.id)).status,'stale');
 assert.equal((await f.store.archive.get(f.id))!.text,'Generated corrected interpretation');
});

for(const operation of ['replace','source-revision','parent-cascade'] as const)test(`artifact ${operation} retains stale Memory across restart; explicit original deletion still erases it`,async t=>{
 const f=await fixture(t,operation==='parent-cascade');
 if(operation==='replace')await f.publish('2'.repeat(64),'Generated changed interpretation');
 else if(operation==='source-revision')await f.sources.upsert('generated',f.item('2','I now prefer a green bowl.'));
 else {
  await f.store.archive.save('b'.repeat(64),'generated-parent','2'.repeat(64),{kind:'semantic',text:'Generated replacement',metadata:{}},await f.inputs(),'generated','1','generated');
  assert.equal(await f.store.archive.get(f.id),undefined);
 }
 const stale=await f.memories.get(f.memory.id);assert.equal(stale.status,'stale');assert.equal(stale.staleReason,'evidence_changed');assert.equal(stale.statement,f.memory.statement);
 assert.equal((await f.memories.page()).items.some((memory:any)=>memory.id===f.memory.id),false);
 assert.equal((await f.store.db.get('SELECT COUNT(*) n FROM memory_checkpoints'))!.n,0);assert.equal(f.calls(),2,'cache invalidation does not grant historical model work');
 await f.restart();assert.equal((await f.memories.get(f.memory.id)).status,'stale');
 await f.store.delete(f.first.id);await assert.rejects(async ()=>await f.memories.get(f.memory.id),{statusCode:404});
});

test('after reopen the transaction invalidates dependent Memory without a destructive artifact trigger',async t=>{
 const f=await fixture(t);await f.restart();
 assert.deepEqual(await f.store.db.all(`SELECT tgname FROM pg_trigger WHERE tgrelid='item_outputs'::regclass AND NOT tgisinternal`),[]);
 await f.publish('2'.repeat(64),'Generated replacement after restart');
 assert.equal((await f.memories.get(f.memory.id)).status,'stale');
});

test('immutable replay retains descendants for valid mixed-case original UUIDs',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-artifact-case-')),store=await openTestStore(directory);
 t.after(async()=>{await store.close();await rm(directory,{recursive:true,force:true});});
 const ids=['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB'];
 for(const id of ids)await store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated original '+id});
 const inputs=await Promise.all(ids.map(async id=>({id,fingerprint:(await store.archive.fingerprint(id))!}))),id='d'.repeat(64),revision='1'.repeat(64),output={kind:'semantic',text:'Generated interpretation',metadata:{}};
 const first=await store.archive.save(id,'generated-case',revision,output,inputs,'generated','1','generated');
 const child=await store.archive.save('e'.repeat(64),'generated-child',revision,output,[],'generated','1','generated',[],[{id,revision}]);
 const events=(await store.db.get("SELECT COUNT(*) n FROM memory_events WHERE kind='ctx_artifact_event'"))!.n;
 assert.deepEqual(await store.archive.save(id,'generated-case',revision,output,inputs,'generated','1','generated'),first);
 assert.ok(await store.archive.get(child.id),'an identical original set cannot withdraw descendants');
 assert.equal((await store.db.get("SELECT COUNT(*) n FROM memory_events WHERE kind='ctx_artifact_event'"))!.n,events);
});
