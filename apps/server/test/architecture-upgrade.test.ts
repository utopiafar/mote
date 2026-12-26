import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {scanVectors} from '../src/vector-work.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {ProcessingRuntime,ProcessingFailure} from '../src/processing-runtime.js';
const capture=(text='Generated value 41',at='2026-09-18T10:00:00.000Z')=>({id:randomUUID(),deviceId:'generated',deviceName:'Generated fixture',platform:'macos',capturedAt:at,durationMs:5000,source:'ui_page',appId:'fixture',appName:'Fixture',windowTitle:'Page A',ocrText:text,privacy:{excluded:false,redacted:false,mode:'none'}});
// ui_page requires the native UI contract; screen text fixtures do not need a real image.
const observation=(text?:string,at?:string)=>({...capture(text,at),source:'note',durationMs:0});
async function fixture(t:any,options={}){const path=mkdtempSync(join(tmpdir(),'mote-architecture-'));const store=await openTestStore(path,options);t.after(async ()=>{await store.close();rmSync(path,{recursive:true,force:true});});return store;}
const sourceItem=(n:number)=>({externalId:'file-'+n,revision:'v1',observedAt:'2026-09-18T10:00:00Z',title:'Generated '+n,text:'Generated document '+n,kind:'file',layer:'snapshot'});

test('source batch is one atomic transaction: late conflict, invalid item and revocation acknowledge nothing',async t=>{
 const store=await fixture(t),sources=new SourceStore(store);await sources.register({id:'nas',name:'Generated NAS',kind:'custom',deviceId:'generated',platform:'import'});
 await sources.upsert('nas',sourceItem(9));const before=await store.logicalBytes();
 await assert.rejects(sources.upsertBatch('nas',[sourceItem(1),{...sourceItem(9),text:'changed'}]),{statusCode:409});assert.equal((await store.stats()).captures,1);assert.equal(await store.logicalBytes(),before);
 let checks=0;await assert.rejects(sources.upsertBatch('nas',[sourceItem(1),sourceItem(2)],()=>{if(++checks>1)throw Error('revoked');}));assert.equal((await store.stats()).captures,1);
 const results=await Promise.all([sources.upsertBatch('nas',[sourceItem(1),sourceItem(2)]),sources.upsert('nas',sourceItem(1))]);assert.equal(results[1].duplicate,true);assert.equal((await store.stats()).captures,3);
});
test('settled capture batch keeps successes but rejects conflicting members; capacity ledger rolls back savepoints',async t=>{
 const store=await fixture(t,{});const a=observation(),b=observation('Other');await store.ingest(a);const baseline=await store.logicalBytes();
 const result=await store.ingestSettled([a,{...a,ocrText:'Conflicting'},b] as any);assert.equal(result[0].result?.duplicate,true);assert.ok(result[1].error);assert.equal(result[2].result?.duplicate,false);assert.equal((await store.stats()).captures,2);assert.ok(await store.logicalBytes()>baseline);
 const after=await store.logicalBytes();await assert.rejects(store.ingestBatch([observation('Valid'),{...b,ocrText:'conflicting'}]));assert.equal(await store.logicalBytes(),after);assert.equal((await store.stats()).captures,2);
});
test('ledger follows insert/update/delete and rollback without archive-sized scans',async t=>{
 const store=await fixture(t),a=observation();await store.ingest(a);const first=await store.logicalBytes();
 const rollback=new Error('fixture rollback');
 await assert.rejects(store.db.transaction(async tx=>{
   await tx.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{ocrText}',to_jsonb($1::text)) WHERE id=$2",['Longer generated text '.repeat(20),a.id]);
   assert.ok(await store.logicalBytes()>first);
   throw rollback;
 }),rollback);
 assert.equal(await store.logicalBytes(),first);
 await store.delete(a.id);assert.equal((await store.stats()).captures,0);assert.ok(await store.logicalBytes()<first);
});
test('exact aggregation preserves every observation, number changes, scope and late arrivals',async t=>{
 const store=await fixture(t);const a={...observation(),source:'screen',durationMs:5000},b={...a,id:randomUUID(),capturedAt:'2026-09-18T10:00:05Z'},c={...a,id:randomUUID(),ocrText:'Generated value 42',capturedAt:'2026-09-18T10:00:10Z'};
 // Use image-free activity? Screen transport requires an image; generated image only.
 const sharp=(await import('sharp')).default;const bytes=await sharp({create:{width:8,height:8,channels:3,background:'#ddeeff'}}).png().toBuffer();
 const inputs=[a,b,c].map(r=>({...r,imageMime:'image/png',imageBase64:bytes.toString('base64')}));await store.ingestBatch(inputs);await store.archive.aggregate();
 const page=await store.archive.page();assert.equal(page.items.length,1);const segment=page.items[0]!;assert.equal(segment.members.length,3);assert.equal(segment.representatives.length,2);assert.match(segment.text,/41/);assert.match(segment.text,/42/);
 assert.equal((await store.archive.page({deviceId:'other'})).items.length,0);assert.equal((await store.archive.page({after:'2026-09-18T10:00:06Z'})).items.length,0);
 const revision=segment.revision;await store.ingest({...inputs[0],id:randomUUID(),capturedAt:'2026-09-18T10:00:03Z'});await store.archive.aggregate();assert.notEqual((await store.archive.page()).items[0]!.revision,revision);assert.equal((await store.archive.get((await store.archive.page()).items[0]!.id))!.members.length,4);
 await store.delete(c.id);assert.equal((await store.archive.page()).items.length,0);await store.archive.aggregate();assert.doesNotMatch((await store.archive.page()).items[0]!.text,/42/);
});
test('artifact deletion cannot resurrect forgotten evidence; precise text is retained for fallback',async t=>{
 const store=await fixture(t);const a=observation('😀'.repeat(10000));await store.ingest(a);await store.archive.aggregate();const artifact=(await store.archive.page({maxCharacters:24000})).items[0]!;assert.equal(artifact.metadata.complete,false);assert.equal((await store.evidence([a.id]))[0].ocrText,a.ocrText);
 await store.delete(a.id);await store.archive.aggregate();await store.collectDeletedEvidence();assert.equal((await store.archive.stats()).contents,0);assert.equal((await store.archive.stats()).artifacts,0);await assert.rejects(store.ingest(a),{statusCode:410});
});
test('workflow DAG validates cycles/missing deps, caches versions and commits multiple artifacts',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation();await store.ingest(a);let calls=0;
 runtime.registry.register({id:'fixture.extract',version:'1',lane:'extract',async process(){calls++;return [{kind:'text',text:'Extracted 41',metadata:{}},{kind:'index',text:'Index',metadata:{}}];}});
 runtime.registry.register({id:'fixture.semantic',version:'1',lane:'semantic',async process(input){assert.equal(input.artifacts.length,1);return [{kind:'semantic',text:'Interpreted',metadata:{}}];}});
 await assert.rejects(async ()=>await runtime.enqueue([{name:'a',processor:'fixture.extract',inputs:[a.id],dependsOn:['b']},{name:'b',processor:'fixture.extract',inputs:[a.id],dependsOn:['a']}]),/cycle/);
 await assert.rejects(async ()=>await runtime.enqueue([{name:'a',processor:'fixture.extract',inputs:[a.id],dependsOn:['missing']}]),/Missing/);
 const graph=[{name:'extract',processor:'fixture.extract',inputs:[a.id],config:{b:2,a:1}},{name:'semantic',processor:'fixture.semantic',inputs:[a.id],dependsOn:['extract']}];const jobs=await runtime.enqueue(graph);await runtime.tick();await runtime.tick();assert.equal(calls,1);assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [jobs.semantic]))!.state,'succeeded');
 assert.equal((await runtime.enqueue([{...graph[0],config:{a:1,b:2}},graph[1]])).extract,jobs.extract);await runtime.tick();assert.equal(calls,1);assert.equal((await store.archive.stats()).artifacts,3);
});
test('lane concurrency, retries, stale input and cancellation are durable',async t=>{
 const store=await fixture(t);let now=Date.parse('2026-09-20T00:00:00Z');const runtime=new ProcessingRuntime(store,[],{semantic:{concurrency:2}},()=>now,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation(),b=observation();await store.ingestBatch([a,b]);let calls=0;
 runtime.registry.register({id:'fixture.fail',version:'1',lane:'semantic',async process(){calls++;throw new ProcessingFailure('transient');}});
 const ids=await runtime.enqueue([{name:'a',processor:'fixture.fail',inputs:[a.id]},{name:'b',processor:'fixture.fail',inputs:[b.id]}]);await runtime.tick();assert.equal(calls,2);assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [ids.b]))!.state,'waiting');
 now+=60000;await runtime.tick();assert.equal(calls,4);await runtime.cancel(ids.a);assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [ids.a]))!.state,'cancelled');
 await store.delete(b.id);now+=86400000;await runtime.tick();assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [ids.b]))!.state,'superseded');assert.equal(calls,4);
});
test('in-flight source deletion and expired leases fence late completions',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation();await store.ingest(a);let release!:()=>void;const waiting=new Promise<void>(resolve=>{release=resolve;});let started!:()=>void;const start=new Promise<void>(resolve=>{started=resolve;});
 runtime.registry.register({id:'fixture.wait',version:'1',lane:'extract',async process(){started();await waiting;return [{kind:'text',text:'Must not reappear',metadata:{}}];}});
 const id=(await runtime.enqueue([{name:'a',processor:'fixture.wait',inputs:[a.id]}])).a;const running=runtime.tick();await start;await store.delete(a.id);release();await running;assert.equal((await store.archive.stats()).artifacts,0);assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [id]))!.state,'superseded');
});
test('vector scoring reaches historical evidence outside the former recent candidate window',async t=>{
 const store=await fixture(t),inputs=Array.from({length:4097},()=>observation());for(let i=0;i<inputs.length;i+=500)await store.ingestBatch(inputs.slice(i,i+500));await store.db.exec("UPDATE items SET embedding='[0,1]',embedding_model='fixture'");
 await store.db.run("UPDATE items SET embedding='[1,0]',occurred_at='2020-01-01T00:00:00Z',context_at='2020-01-01T00:00:00Z' WHERE id=$1", [inputs[0].id]);
 const [scan]=await scanVectors({db:store.db,queries:[store.vectorQuery('fixture',{})],vector:[1,0],limit:3},AbortSignal.timeout(10000));const result=Object.assign(scan.candidates,{coverage:scan.coverage});assert.equal(result.length,3);assert.equal(result[0].id,inputs[0].id);assert.equal(result.coverage.scanned,4097);assert.equal(result.coverage.bounded,false);
});

test('source directory catalog paginates without losing same-title files and tracks revisions/deletes',async t=>{
 const {browseSourceCatalog}=await import('../src/source-catalog.js');const store=await fixture(t),sources=new SourceStore(store);await sources.register({id:'nas',name:'NAS',kind:'custom',deviceId:'generated',platform:'import'});
 const receipts=await sources.upsertBatch('nas',Array.from({length:5},(_,n)=>({...sourceItem(n),title:'same.txt',uri:`nas://generated/docs/${n}.txt`})));const dirs=await browseSourceCatalog(store.db,'nas');assert.equal(dirs.directories[0].files,5);const parent=String(dirs.directories[0].parent);
 let cursor:string|null|undefined,ids:string[]=[];do{const page=await browseSourceCatalog(store.db,'nas',{parent,cursor:cursor??undefined,limit:2});ids.push(...page.items.map(i=>String(i.id)));cursor=page.nextCursor;}while(cursor);assert.equal(new Set(ids).size,5);
 await store.delete(receipts.receipts[0].id);assert.equal((await browseSourceCatalog(store.db,'nas')).directories[0].files,4);
 await sources.upsert('nas',{...sourceItem(1),revision:'v2',observedAt:'2026-09-19T00:00:00Z',uri:'nas://generated/moved/1.txt'});assert.equal((await browseSourceCatalog(store.db,'nas')).directories.length,2);
});
test('dependent artifact lineage preserves invalidation without expanding ancestor execution inputs',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation('Parent'),b=observation('Child');await store.ingestBatch([a,b]);
 runtime.registry.register({id:'fixture.chain',version:'1',lane:'aggregate',async process(input){if(input.artifacts.length){assert.equal(input.artifacts[0].outputs[0].text,'Derived');assert.deepEqual(input.observations.map(r=>r.id),[b.id]);}return [{kind:'derived',text:'Derived',metadata:{}}];}});
 const jobs=await runtime.enqueue([{name:'parent',processor:'fixture.chain',inputs:[a.id]},{name:'child',processor:'fixture.chain',inputs:[b.id],dependsOn:['parent']}]);await runtime.tick();await runtime.tick();const child=JSON.parse(String((await store.db.get('SELECT payload_json::text AS json FROM jobs WHERE id=$1', [jobs.child]))!.json));assert.equal((await store.archive.get(child.outputs[0]))!.members.length,1);assert.equal((await store.archive.get(child.outputs[0]))!.parents!.length,1);await store.delete(a.id);assert.equal(await store.archive.get(child.outputs[0]),undefined);
});
test('restart recovers expired lease once and permanently failing parent blocks descendants',async t=>{
 const store=await fixture(t);let now=1000;const runtime=new ProcessingRuntime(store,[],{},()=>now,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation();await store.ingest(a);let calls=0;runtime.registry.register({id:'fixture.permanent',version:'1',lane:'extract',async process(){calls++;throw new ProcessingFailure('permanent');}});
 const jobs=await runtime.enqueue([{name:'parent',processor:'fixture.permanent',inputs:[a.id]},{name:'child',processor:'fixture.permanent',inputs:[a.id],dependsOn:['parent']}]);await store.db.run("UPDATE jobs SET state='running',lease_until=100,attempts=1,fence='old' WHERE id=$1", [jobs.parent]);await runtime.tick();await runtime.tick();assert.equal(calls,1);assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [jobs.child]))!.state,'blocked');
});
test('a stalled semantic lane does not stop new extraction work and cancellation fences its result',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation(),b=observation('Second');await store.ingestBatch([a,b]);let started!:()=>void;const begin=new Promise<void>(resolve=>{started=resolve;});let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});let extracted=0;
 runtime.registry.register({id:'fixture.slow',version:'1',lane:'semantic',async process(){started();await wait;return [{kind:'semantic',text:'Late result',metadata:{}}];}});runtime.registry.register({id:'fixture.fast',version:'1',lane:'extract',async process(){extracted++;return [{kind:'text',text:'Fast',metadata:{}}];}});
 const slow=(await runtime.enqueue([{name:'slow',processor:'fixture.slow',inputs:[a.id]}])).slow;const running=runtime.tick();await begin;await runtime.enqueue([{name:'fast',processor:'fixture.fast',inputs:[b.id]}]);await runtime.tick();assert.equal(extracted,1);await runtime.cancel(slow);await running;release();assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [slow]))!.state,'cancelled');assert.equal((await store.archive.page({query:'Late result'})).items.length,0);
});
test('artifact revision changes fence a downstream job even when its original input is unchanged',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation();await store.ingest(a);await store.archive.aggregate();const artifact=(await store.archive.page()).items[0]!;let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});let started!:()=>void;const begin=new Promise<void>(resolve=>{started=resolve;});
 runtime.registry.register({id:'fixture.artifact',version:'1',lane:'semantic',async process(){started();await wait;return [{kind:'semantic',text:'Old revision',metadata:{}}];}});const job=(await runtime.enqueue([{name:'s',processor:'fixture.artifact',inputs:[a.id],artifactInputs:[{id:artifact.id,revision:artifact.revision}]}])).s;const running=runtime.tick();await begin;try{await store.db.run("UPDATE item_outputs SET revision=$1,metadata_json=jsonb_set(metadata_json,'{revision}',to_jsonb($1::text)) WHERE id=$2 AND kind='ctx_artifact'",['f'.repeat(64),artifact.id]);}finally{release();}await running;assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [job]))!.state,'superseded');assert.equal((await store.archive.page({query:'Old revision'})).items.length,0);
});

test('oversized replay group is reported, preserves originals and becomes retryable after deletion',async t=>{
 const store=await fixture(t);const sharp=(await import('sharp')).default;const bytes=await sharp({create:{width:8,height:8,channels:3,background:'#ddeeff'}}).png().toBuffer();
 const inputs=Array.from({length:1001},()=>({...observation('Repeated generated text'),source:'screen',imageMime:'image/png',imageBase64:bytes.toString('base64')}));for(let i=0;i<inputs.length;i+=500)await store.ingestBatch(inputs.slice(i,i+500));await store.archive.aggregate();assert.equal((await store.archive.stats()).blockedGroups,1);assert.equal((await store.evidence([inputs[1000].id])).length,1);assert.equal(await store.archive.aggregate(),0);
 await store.delete(inputs[1000].id);await store.archive.aggregate();assert.equal((await store.archive.stats()).blockedGroups,0);assert.equal((await store.archive.stats()).artifacts,10);assert.equal((await store.archive.stats()).observations,1000);
});
test('disabled processing lanes consume no attempts and enabling resumes their queued work',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,[],{semantic:{concurrency:1,enabled:false}},undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation('Generated input');await store.ingest(a);let calls=0;
 runtime.registry.register({id:'fixture.enabled',version:'1',lane:'semantic',async process(){calls++;return [{kind:'semantic',text:'Done',metadata:{}}];}});
 const job=(await runtime.enqueue([{name:'s',processor:'fixture.enabled',inputs:[a.id]}])).s;await runtime.tick();assert.equal(calls,0);assert.equal((await runtime.engine.get(job))?.error,'processing_disabled');assert.equal((await runtime.engine.get(job))?.attempts,0);
 const settings=runtime.settings();await runtime.configure({...settings,semantic:{...settings.semantic,enabled:true}});await runtime.tick();assert.equal(calls,1);assert.equal((await runtime.engine.get(job))?.state,'succeeded');
});
test('plugin withdrawal blocks queued work and a changed version gets a new cache identity',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation();await store.ingest(a);const processor={id:'fixture.version',version:'1',lane:'extract' as const,async process(){return [{kind:'text',text:'Versioned',metadata:{}}];}};const unregister=runtime.registry.register(processor);const first=(await runtime.enqueue([{name:'s',processor:processor.id,inputs:[a.id]}])).s;unregister();await runtime.tick();assert.equal((await store.db.get('SELECT error FROM jobs WHERE id=$1', [first]))!.error,'processor_version_unavailable');runtime.registry.register({...processor,version:'2'});const second=(await runtime.enqueue([{name:'s',processor:processor.id,inputs:[a.id]}])).s;assert.notEqual(first,second);await runtime.tick();assert.equal((await store.db.get('SELECT state FROM jobs WHERE id=$1', [second]))!.state,'succeeded');
});

test('changing a lifecycle stream is refused without rewriting its durable cursor',async t=>{
 const {MemoryLifecycle}=await import('../src/memory-lifecycle.js'),store=await fixture(t),old=new MemoryLifecycle(store,()=>false);await old.register({id:'extraction',version:'1',stream:'evidence',async run(){}});await store.db.run("UPDATE memory_control_state SET metadata_json=jsonb_set(metadata_json,'{cursor}',to_jsonb(9)) WHERE id='mls:extraction' AND kind='mem_lifecycle_state'");const other=new MemoryLifecycle(store,()=>false);await assert.rejects(async ()=>await other.register({id:'extraction',version:'2',stream:'artifact',async run(){}}),/Unsupported lifecycle stream/);const reopened=new MemoryLifecycle(store,()=>false);await reopened.register({id:'extraction',version:'1',stream:'evidence',async run(){}});assert.equal((await reopened.view()).extensions[0].cursor,9);await Promise.all([old.close(),other.close(),reopened.close()]);
});

test('processing presentation exposes bounded steps and valid actions without raw configuration or content',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation('Generated private content');await store.ingest(a);
 runtime.registry.register({id:'fixture.presentation',version:'1',lane:'extract',async process(){throw new ProcessingFailure('permanent');}});
 const queued=await runtime.enqueue([{name:'test',processor:'fixture.presentation',inputs:[a.id],config:{credential:'generated-only-secret'}}]);
 let view=await runtime.view();assert.equal(view.jobs.length,1);assert.deepEqual(view.jobs[0].allowedActions,['cancel']);assert.equal(JSON.stringify(view).includes('generated-only-secret'),false);assert.equal(JSON.stringify(view).includes(a.ocrText),false);
 await runtime.tick();view=await runtime.view();assert.equal(view.jobs[0].state,'failed');assert.deepEqual(view.jobs[0].allowedActions,['retry-step','cancel']);
 await runtime.cancel(view.jobs[0].id);assert.deepEqual((await runtime.view()).jobs[0].allowedActions,['retry-step']);
});

test('cached DAG steps can be traced from each operation without a second execution owner',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation();await store.ingest(a);let calls=0;
 runtime.registry.register({id:'fixture.operations',version:'1',lane:'extract',async process(){calls++;return [{kind:'text',text:'Generated operation output',metadata:{}}];}});
 const parent={name:'root',processor:'fixture.operations',inputs:[a.id]},first=await runtime.enqueue([parent]);await runtime.tick();
 const second=await runtime.enqueue([parent,{name:'child',processor:'fixture.operations',inputs:[a.id],dependsOn:['root']}]);assert.equal(second.root,first.root);await runtime.tick();
 const row=(await store.db.get('SELECT operation_id,ancestors_json FROM jobs WHERE id=$1', [first.root]))!;
 const operations=[String(row.operation_id),...row.ancestors_json.map((a:any)=>String(a.op))];assert.equal(operations.length,2);
 assert.deepEqual((await Promise.all(operations.map(async op=>(await runtime.engine.list({operationId:op})).items.length))).sort(),[1,2]);assert.equal(calls,2);
 assert.ok((await store.db.all('SELECT fence,lease_until FROM jobs')).every(row=>row.fence===null&&row.lease_until===0),'finished jobs release execution leases');
});

test('workflow controls reject foreign or missing steps and preserve completed cache entries',async t=>{
 const store=await fixture(t),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));t.after(()=>runtime.close());const a=observation();await store.ingest(a);let calls=0;
 runtime.engine.register({kind:'foreign',pool:'foreign',concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:()=>{}});
 const foreign=await runtime.engine.enqueue('query:unrelated','foreign',{});
 for(const id of [foreign,'missing']){
   await assert.rejects(async ()=>await runtime.cancel(id),{statusCode:404});await assert.rejects(async ()=>await runtime.retry(id),{statusCode:404});
 }
 assert.equal((await runtime.engine.get(foreign))!.state,'waiting');
 runtime.registry.register({id:'fixture.controls',version:'1',lane:'extract',async process(){calls++;return [{kind:'text',text:'Preserved output',metadata:{}}];}});
 const id=(await runtime.enqueue([{name:'s',processor:'fixture.controls',inputs:[a.id]}])).s;await runtime.tick();
 await assert.rejects(async ()=>await runtime.retry(id),{statusCode:409});await assert.rejects(async ()=>await runtime.cancel(id),{statusCode:409});
 await runtime.tick();assert.equal(calls,1);assert.equal((await runtime.engine.get(id))!.state,'succeeded');
});
