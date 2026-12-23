import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {Operations} from '../src/operations.js';
import {ActivityProjection,registerActivity,retireLegacyActivityState} from '../src/activity.js';
import {parseConfigDocument,registerBuiltinDomains} from '../src/config.js';
import {ConfigService} from '../src/config-service.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {MaterialMemoryWork} from '../src/material-memory-work.js';
import type {MemoryJob,MemoryBatch} from '../src/memory-pipeline.js';
function fixture(t:import('node:test').TestContext){const directory=mkdtempSync(join(tmpdir(),'mote-work-activity-')),store=new Store(directory),engine=new ExecutionEngine(store);engine.register({kind:'fixture',pool:'fixture',concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:()=>{}});t.after(async()=>{await engine.close();store.close();rmSync(directory,{force:true,recursive:true});});return {store,engine,activity:new ActivityProjection(store,new Operations(store))};}
const at='2026-09-20T10:00:00.000Z';
test('related activity uses exact material and source receipts before pagination, never titles',async t=>{
 const {store,engine,activity}=fixture(t),materials=new MaterialStore(store),sources=new SourceStore(store);
 for(const sourceId of ['related-source','other-source'])sources.register({id:sourceId,name:'Same generated display name',kind:'custom',deviceId:'fixture',platform:'import'});
 const publish=(sourceId:string,externalId:string)=>materials.publish({id:materialId(sourceId,externalId),kind:'mote.file',schemaVersion:1,title:'Identical generated title',origin:{sourceId,externalId},members:[{id:'original',kind:'archive',ref:'archive:'+externalId}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated private original body',memberIds:['original']}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const selected=publish('related-source','one'),other=publish('other-source','two');
 const pin=materials.input(selected.ref,['body'])!;
 insertJob(store,{id:'related-memory',status:'completed',evidenceIds:pin.evidenceIds,materialInputs:[pin],automaticGrant:{sourceId:'related-source',inputKey:'one',scope:'memory.default'}});
 insertBatch(store,'related-memory',{id:'related-leaf',status:'completed',evidenceRanges:pin.evidenceIds.map(id=>({id,offset:0,length:5}))});
 engine.enqueue('material-index:related','fixture',{materialId:selected.id});
 engine.enqueue('material-index:unrelated','fixture',{materialId:other.id});
 const first=activity.page({materialId:selected.id,limit:1});
 assert.equal(first.items.length,1);assert.equal(first.nextCursor,1);
 assert.deepEqual(first.relation,{coverage:'partial',materialId:selected.id});
 const second=activity.page({materialId:selected.id,cursor:first.nextCursor!,limit:1});
 const ids=[...first.items,...second.items].map(item=>item.id);
 assert.deepEqual(new Set(ids),new Set(['material-index:related','memory-source:related-source']));
 assert.equal(second.nextCursor,null);
 assert.doesNotMatch(JSON.stringify(first)+JSON.stringify(second),/private original body/);
 const bySource=activity.page({sourceId:'related-source'});assert.deepEqual(new Set(bySource.items.map(item=>item.id)),new Set(ids));
 const absent=activity.page({sourceId:'missing-generated-source'});assert.equal(absent.items.length,0);assert.equal(absent.relation?.coverage,'partial');
 const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));t.after(()=>app.close());registerActivity(app,activity,req=>req.headers.authorization==='Bearer collector');
 assert.equal((await app.inject({url:'/api/work-activity?materialId='+selected.id})).statusCode,200);
 assert.equal((await app.inject({url:'/api/work-activity?sourceId=related-source',headers:{authorization:'Bearer collector'}})).statusCode,403);
 assert.equal((await app.inject({url:'/api/work-activity?materialId=bad'})).statusCode,400);
 assert.equal((await app.inject({url:'/api/work-activity?materialId='+selected.id+'&sourceId=related-source'})).statusCode,400);
});
function insertJob(store:Store,job:Partial<MemoryJob>&Pick<MemoryJob,'id'|'evidenceIds'>){const value={createdAt:at,updatedAt:at,status:'running',memoryIds:[],materialInputs:[],materialRefs:{},...job};store.db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run(value.id,at,JSON.stringify(value));return value;}
function insertBatch(store:Store,jobId:string,batch:Partial<MemoryBatch>&Pick<MemoryBatch,'id'|'evidenceRanges'>){const value={index:0,status:'pending',memoryIds:[],attempts:0,...batch};store.db.prepare('INSERT INTO memory_batches VALUES(?,?,?,?)').run(value.id,jobId,value.index,JSON.stringify(value));return value;}
test('owner result pages expose only extant exact activity receipt IDs across continuations and imports',async t=>{
 const {store,activity}=fixture(t),ids=Array.from({length:28},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
 for(const id of ids)store.db.prepare('INSERT INTO memories(id,created_at,json) VALUES(?,?,?)').run(id,at,JSON.stringify({id,title:'PRIVATE TITLE',statement:'PRIVATE BODY'}));
 const root=insertJob(store,{id:'results-root',status:'completed',evidenceIds:[],memoryIds:ids.slice(0,21)});
 const child=insertJob(store,{id:'results-child',status:'completed',evidenceIds:[],memoryIds:[ids[20],ids[21]]});
 store.db.prepare("UPDATE memory_jobs SET json=json_set(json,'$.continuationOf',?) WHERE id=?").run(root.id,child.id);
 insertBatch(store,child.id,{id:'results-leaf',status:'completed',evidenceRanges:[],memoryIds:[ids[21],ids[22]]});
 insertBatch(store,child.id,{id:'results-replaced',status:'completed',evidenceRanges:[],memoryIds:[ids[23]],supersededBy:['results-leaf']});
 insertJob(store,{id:'other-result',status:'completed',evidenceIds:[],memoryIds:[ids[24]]});
 insertJob(store,{id:'import-result',status:'completed',evidenceIds:[],memoryIds:[ids[25]],importJobId:'selected-import'});
 insertJob(store,{id:'other-import-result',status:'completed',evidenceIds:[],memoryIds:[ids[26]],importJobId:'other-import'});
 insertJob(store,{id:'import-continuation',status:'completed',evidenceIds:[],memoryIds:[ids[27]]});store.db.prepare("UPDATE memory_jobs SET json=json_set(json,'$.continuationOf',?) WHERE id=?").run('import-result','import-continuation');
 const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));t.after(()=>app.close());registerActivity(app,activity,req=>req.headers.authorization==='Bearer collector');
 const path='/api/work-activity/'+encodeURIComponent('memory:'+root.id)+'/memory-results';
 const first=await app.inject({url:path+'?limit=20'});assert.equal(first.statusCode,200);assert.doesNotMatch(first.body,/PRIVATE/);assert.deepEqual(first.json(),{ids:ids.slice(0,20),total:24,nextCursor:ids[19]});
 const second=await app.inject({url:path+'?limit=20&cursor='+ids[19]});assert.deepEqual(second.json(),{ids:ids.slice(20,24),total:24,nextCursor:null},'a saved result remains present when its batch is replanned');
 assert.equal(activity.detail('memory:'+root.id).artifacts.length,1,'existing shared artifact remains aggregated');
 assert.equal((await app.inject({url:path,headers:{authorization:'Bearer collector'}})).statusCode,403);
 assert.equal((await app.inject({url:path+'?limit=101'})).statusCode,400);assert.equal((await app.inject({url:path+'?cursor=bad'})).statusCode,400);
 assert.equal((await app.inject({url:'/api/work-activity/not-a-memory/memory-results'})).statusCode,404);
 assert.deepEqual((await app.inject({url:'/api/work-activity/memory-import%3Aselected-import/memory-results'})).json(),{ids:[ids[25],ids[27]],total:2,nextCursor:null},'the import inherits its continuation without borrowing another import');
 store.db.prepare('DELETE FROM memories WHERE id=?').run(ids[21]);assert.deepEqual((await app.inject({url:path+'?limit=20&cursor='+ids[19]})).json(),{ids:[ids[20],ids[22],ids[23]],total:23,nextCursor:null});
});
test('formal file activity follows exact original and import membership and drops deleted originals',async t=>{
 const {store,engine,activity}=fixture(t),sources=new SourceStore(store),materials=new MaterialStore(store);
 sources.register({id:'generated-file-source',name:'Generated same title',kind:'custom',deviceId:'fixture',platform:'import'});
 const original=await sources.upsert('generated-file-source',{externalId:'original',revision:'1',observedAt:at,kind:'file',layer:'snapshot',text:'Generated original retained for relationship test'});
 const material=materials.publish({id:materialId('generated-file-source','formal'),kind:'mote.file',schemaVersion:1,title:'Generated same title',origin:{sourceId:'generated-file-source',externalId:'formal'},members:[{id:'original',kind:'capture',ref:'capture:'+original.id}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated formal body',memberIds:['original']}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 for(const [id,captureId] of [['generated-selected',original.id],['generated-other','00000000-0000-4000-8000-000000009999']]){
  store.db.prepare('INSERT INTO runtime_state(key,value,updated_at) VALUES(?,?,?)').run('import_job:'+id,JSON.stringify({id,name:'Generated same title',status:'completed',captureIds:[captureId],progress:{total:1,processed:1,imported:1}}),at);
  engine.enqueue('import:'+id,'fixture',{jobId:id});engine.enqueue('file:'+captureId,'fixture',{captureId});
 }
 const ids=['import:generated-selected','file:'+original.id];
 assert.deepEqual(new Set(activity.page({materialId:material.id}).items.map(work=>work.id)),new Set(ids));
 assert.deepEqual(new Set(activity.page({sourceId:'generated-file-source'}).items.map(work=>work.id)),new Set(ids));
 store.delete(original.id);
 const deleted=activity.page({materialId:material.id});assert.equal(deleted.items.length,0);assert.equal(deleted.relation?.coverage,'partial');
});
test('owner clarification counts as needs input in cards and branches, and legacy activity state retires idempotently',t=>{
 const {store,engine,activity}=fixture(t),ref='00000000-0000-4000-8000-000000000031';
 const job=insertJob(store,{id:'generated-owner-wait',status:'completed',evidenceIds:[ref]});
 const batch=insertBatch(store,job.id,{id:'generated-owner-leaf',status:'completed',evidenceRanges:[{id:ref,offset:0,length:10}],coverage:[{id:ref,key:'generated-owner-key',offset:0,length:10,fingerprint:'a'.repeat(64),state:'needs_owner_input',memoryIds:[]}]});
 const assertQuestion=(projection:ActivityProjection)=>{const card=projection.page({state:'attention'}).items.find(item=>item.id==='memory:'+job.id)!;assert.ok(card);assert.equal(card.state,'needs_input');assert.equal(card.progress.mode==='determinate'&&card.progress.needsInput,1);assert.equal(card.progress.mode==='determinate'&&card.progress.completed,0);const detail=projection.detail(card.id);assert.equal(detail.progress.mode==='determinate'&&detail.progress.needsInput,1);assert.equal(detail.branches[0].state,'needs_input');assert.equal(detail.branches[0].progress?.mode==='determinate'&&detail.branches[0].progress.needsInput,1);};
 assertQuestion(activity);
 // Seed legacy shadow projection tables/triggers, automatic-activity tables, settings, meters, and a pending step.
 store.db.exec(`CREATE TABLE activity_memory_jobs(id TEXT PRIMARY KEY);
  CREATE TABLE activity_memory_batches(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES activity_memory_jobs(id));
  CREATE TABLE activity_memory_coverage(batch_id TEXT PRIMARY KEY,state TEXT NOT NULL);
  CREATE TABLE activity_input_grants(capture_id TEXT PRIMARY KEY);
  CREATE TABLE activity_batches(scope_key TEXT PRIMARY KEY);
  CREATE TABLE activity_intake_receipts(capture_id TEXT PRIMARY KEY);
  CREATE TABLE activity_structured_heads(stream_key TEXT PRIMARY KEY);
  INSERT INTO activity_memory_jobs VALUES('${job.id}');
  INSERT INTO activity_memory_batches VALUES('${batch.id}','${job.id}');
  INSERT INTO activity_memory_coverage VALUES('${batch.id}','needs_owner_input');
  INSERT INTO activity_input_grants VALUES('${ref}');
  INSERT INTO runtime_state(key,value) VALUES('activity-permission-epoch','legacy'),('activity-permission-policy','{"enabled":true,"modelProfileId":null}');
  CREATE TRIGGER activity_memory_batch_update AFTER UPDATE OF json ON memory_batches BEGIN UPDATE activity_memory_coverage SET state='needs_owner_input' WHERE batch_id=new.id; END;
  CREATE TEMP TRIGGER activity_memory_job_insert AFTER INSERT ON memory_jobs BEGIN SELECT 1; END;`);
 const legacyStep='legacy-activity-step',now=Date.now();
 store.db.prepare("INSERT INTO jobs(id,operation_id,kind,pool,input,state,attempts,available_at,error,fence,lease_until,created_at,updated_at) VALUES(?,?,?,?,?,'waiting',0,0,NULL,NULL,0,?,?)").run(legacyStep,'workflow:activity:legacy','activity.understand','semantic',JSON.stringify({scopeKey:'legacy',epoch:'legacy',generation:1}),now,now);
 const reopened=new ActivityProjection(store,new Operations(store));assertQuestion(reopened);
 assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'activity_memory_%' OR name IN ('activity_input_grants','activity_batches','activity_intake_receipts','activity_structured_heads')").get()!.n,0,'all legacy tables and main triggers are dropped');
 assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_temp_master WHERE type='trigger' AND name LIKE 'activity_memory_%'").get()!.n,0,'all legacy temp triggers are dropped');
 assert.equal(store.db.prepare("SELECT count(*) n FROM runtime_state WHERE key IN ('activity-permission-epoch','activity-permission-policy')").get()!.n,0,'legacy permission settings are deleted');
 assert.equal(engine.get(legacyStep)?.state,'cancelled');assert.equal(engine.get(legacyStep)?.error,'activity_retired');
 // Idempotent second retirement leaves the clean vault untouched.
 retireLegacyActivityState(store);
 store.db.prepare("UPDATE memory_batches SET json=json_set(json,'$.coverage[0].state','no_candidates') WHERE id=?").run(batch.id);assert.equal(reopened.page({state:'completed'}).items.find(item=>item.id==='memory:'+job.id)?.progress.mode,'determinate');assert.equal(reopened.page({state:'attention'}).items.some(item=>item.id==='memory:'+job.id),false);
});
test('legacy mote.yaml files containing the retired activity domain still load cleanly',async t=>{
 const parsed=parseConfigDocument('version: 1\nrevision: 3\nactivity:\n  enabled: true\n  modelProfileId: default\n');
 assert.equal('activity' in parsed,false,'retired activity domain is stripped on load');
 assert.throws(()=>parseConfigDocument('version: 1\nrevision: 3\nunknownLegacyDomain:\n  enabled: true\n'),'genuinely unknown domains are still rejected');
 const directory=mkdtempSync(join(tmpdir(),'mote-legacy-activity-config-'));
 const service=new ConfigService({path:join(directory,'mote.yaml'),initialDocument:{version:1,revision:0,activity:{enabled:true,modelProfileId:null}}});
 t.after(async()=>{await service.close();rmSync(directory,{recursive:true,force:true});});
 registerBuiltinDomains(service);
 const view=await service.initialize();
 assert.equal(view.domains.some(domain=>domain.id==='activity'),false);
});
test('formal material receipts count one record across synthetic evidence, partial ranges, scopes and replanning',t=>{
 const {store,activity}=fixture(t),materials=new MaterialStore(store),work=new MaterialMemoryWork(store,materials);
 new SourceStore(store).register({id:'generated-source',name:'Generated diaries',kind:'custom',deviceId:'fixture',platform:'import'});
 const draft:MaterialDraft={id:materialId('generated-source','one'),kind:'mote.file',schemaVersion:1,title:'Generated diary',origin:{sourceId:'generated-source',externalId:'one'},members:[{id:'original',kind:'archive',ref:'archive:generated'}],blocks:[{id:'first',kind:'text',format:'plain',text:'Generated PRIVATE ORIGINAL first span',memberIds:['original']},{id:'second',kind:'text',format:'plain',text:'Generated PRIVATE ORIGINAL second span',memberIds:['original']}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
 const material=materials.publish(draft),pin=materials.input(material.ref,['body'])!,refs=pin.evidenceIds;
 store.db.exec('BEGIN');work.inputs.receive({sourceId:'generated-source',inputKey:'raw-one',scope:'first'});work.inputs.receive({sourceId:'generated-source',inputKey:'raw-one',scope:'second'});work.inputs.receive({sourceId:'generated-source',inputKey:'not-yet-assigned',scope:'first'});store.db.exec('COMMIT');
 work.observe(material.id,['body'],{inputKey:'raw-one',change:'source'});
 const job=insertJob(store,{id:'generated-job',evidenceIds:refs,materialInputs:[pin],automaticGrant:{sourceId:'generated-source',inputKey:'raw-one',scope:'first'}});
 store.db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.job_id',?) WHERE kind='material_memory_request' AND item_id=?").run(job.id,material.id);
 const parent=insertBatch(store,job.id,{id:'parent',status:'completed',evidenceRanges:refs.map(id=>({id,offset:0,length:10})),supersededBy:['first-leaf','second-leaf'],coverage:refs.map((id,index)=>({id,key:String(index),offset:0,length:10,fingerprint:pin.fingerprint,state:'needs_context',memoryIds:[]}))});
 insertBatch(store,job.id,{id:'first-leaf',status:'completed',evidenceRanges:[{id:refs[0],offset:0,length:10}],coverage:[{id:refs[0],key:'first',offset:0,length:10,fingerprint:pin.fingerprint,state:'checked',memoryIds:[]}]});
 const second=insertBatch(store,job.id,{id:'second-leaf',index:1,status:'pending',evidenceRanges:[{id:refs[1],offset:0,length:10}],coverage:[{id:refs[1],key:'second',offset:0,length:10,fingerprint:pin.fingerprint,state:'pending',memoryIds:[]}]});
 let projection=activity.detail('memory-source:generated-source');assert.deepEqual(projection.progress,{mode:'determinate',unit:'records',total:2,completed:0,failed:0,needsInput:0,excluded:0});assert.equal(projection.branches.length,2);assert(!projection.branches.some(branch=>branch.id===parent.id));assert.doesNotMatch(JSON.stringify(projection),/PRIVATE ORIGINAL/);
 second.status='completed';second.coverage![0].state='no_candidates';store.db.prepare('UPDATE memory_batches SET json=? WHERE id=?').run(JSON.stringify(second),second.id);store.db.prepare("UPDATE memory_jobs SET json=json_set(json,'$.status','completed') WHERE id=?").run(job.id);
 projection=activity.detail('memory-source:generated-source');assert.equal(projection.progress.mode==='determinate'&&projection.progress.completed,1,'all leaf spans are required and no-candidate review counts');assert.equal(projection.state,'waiting','unassigned input remains unfinished');assert.equal(activity.page().items.filter(item=>item.kind==='memory').length,1);
 store.db.prepare("UPDATE memory_batches SET json=json_set(json,'$.status','superseded') WHERE id IN ('first-leaf',?)").run(second.id);const superseded=activity.detail('memory-source:generated-source');assert.equal(superseded.progress.mode==='determinate'&&superseded.progress.completed,0,'superseded leaf batches do not count as completed');assert.equal(superseded.progress.mode==='determinate'&&superseded.progress.failed,0,'superseded leaf batches never count as failed');
 const page=activity.detail('memory-source:generated-source',0,1);assert.equal(page.branches.length,1);assert.equal(page.branchesNextCursor,1);
});
test('cross-source model work keeps both manifests and never uses step counts as item counts',t=>{
 const {store,activity}=fixture(t);new SourceStore(store).register({id:'one',name:'First generated',kind:'custom',deviceId:'fixture',platform:'import'});new SourceStore(store).register({id:'two',name:'Second generated',kind:'custom',deviceId:'fixture',platform:'import'});
 const inputs=new MaterialMemoryWork(store,new MaterialStore(store)).inputs;store.db.exec('BEGIN');for(const sourceId of ['one','two'])inputs.receive({sourceId,inputKey:'same-key'});store.db.exec('COMMIT');
 const refs=['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002'];const pin=refs.map((ref,index)=>({materialId:'material-'+index,fingerprint:'a'.repeat(64),evidenceIds:[ref],required:['body']}));
 const job=insertJob(store,{id:'mixed',evidenceIds:refs,materialInputs:pin,automaticGrants:['one','two'].map(sourceId=>({sourceId,inputKey:'same-key',scope:'memory.default'})),workPackage:{id:'mixed',goal:'Read both sources',instruction:'Preserve sources',inputs:pin.map((value,index)=>({materialId:value.materialId,ref:'material-ref-'+index,sourceId:index?'two':'one',inputKey:'same-key',scope:'memory.default',contextTime:at,fingerprint:value.fingerprint}))}});
 store.db.exec('BEGIN');inputs.claimMany(job.automaticGrants!,job.id);store.db.exec('COMMIT');
 insertBatch(store,job.id,{id:'leaf',status:'completed',evidenceRanges:refs.map(id=>({id,offset:0,length:10}))});const grouped=activity.page().items.find(item=>item.kind==='memory')!;assert.match(grouped.goal,/First generated.*Second generated/);assert.equal(grouped.progress.mode==='determinate'&&grouped.progress.total,2);assert.equal(grouped.progress.mode==='determinate'&&grouped.progress.completed,2);
});
test('query stages come from host fields in query_runs, with read-only bounded owner routes',async t=>{
 const {store}=fixture(t);
 store.db.exec('CREATE TABLE IF NOT EXISTS query_runs(id TEXT PRIMARY KEY,request_hash TEXT,json TEXT)');
 store.db.prepare('INSERT INTO query_runs VALUES(?,?,?)').run('generated','fixture',JSON.stringify({id:'generated',operationId:'query:generated',status:'running',createdAt:at,updatedAt:at,events:[{stage:'tool',phase:'completed',tool:'search_context',count:7,at},{stage:'validating',at}]}));
 const activity=new ActivityProjection(store,new Operations(store)),detail=activity.detail('query:generated');
 assert.deepEqual(detail.progress,{mode:'semantic',stage:'checking',returnedItems:7});assert(!('percentage' in detail.progress));
 const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));t.after(()=>app.close());registerActivity(app,activity,req=>req.headers.authorization==='Bearer collector');
 for(const url of ['/api/work-activity','/api/work-activity/query%3Agenerated']){assert.equal((await app.inject({url})).statusCode,200);assert.equal((await app.inject({url,headers:{authorization:'Bearer collector'}})).statusCode,403);assert.equal((await app.inject({url,method:'POST'})).statusCode,404);}
 assert.equal((await app.inject({url:'/api/work-activity?limit=101'})).statusCode,400);
});

test('an import Memory goal cannot count unrelated receipts or cross-source links from another import',async t=>{
 const {store,activity}=fixture(t),inputs=new MaterialMemoryWork(store,new MaterialStore(store)).inputs,sources=new SourceStore(store);
 for(const id of ['shared-source','unrelated-source'])sources.register({id,name:id,kind:'custom',deviceId:'fixture',platform:'import'});
 const ref=(await sources.upsert('shared-source',{externalId:'imported-one',revision:'1',observedAt:at,kind:'file',layer:'snapshot',text:'Generated import manifest fixture'})).id;
 store.db.exec('BEGIN');inputs.receive({sourceId:'shared-source',inputKey:'imported-one',captureId:ref});inputs.receive({sourceId:'shared-source',inputKey:'other-import'});inputs.receive({sourceId:'unrelated-source',inputKey:'linked-elsewhere'});store.db.exec('COMMIT');
 store.db.prepare('INSERT INTO runtime_state(key,value,updated_at) VALUES(?,?,?)').run('import_job:selected-import',JSON.stringify({id:'selected-import',name:'Selected generated import',captureIds:[ref]}),at);
 const job=insertJob(store,{id:'selected-job',importJobId:'selected-import',status:'completed',evidenceIds:[ref],automaticGrant:{sourceId:'shared-source',inputKey:'imported-one',scope:'memory.default'}});
 store.db.exec('BEGIN');inputs.claim('shared-source','imported-one',job.id);store.db.exec('COMMIT');insertBatch(store,job.id,{id:'import-leaf',status:'completed',evidenceRanges:[{id:ref,offset:0,length:10}]});
 insertJob(store,{id:'unrelated-cross-source',status:'queued',evidenceIds:[],automaticGrants:[{sourceId:'shared-source',inputKey:'other-import',scope:'memory.default'},{sourceId:'unrelated-source',inputKey:'linked-elsewhere',scope:'memory.default'}]});
 const projection=activity.detail('memory-import:selected-import');assert.match(projection.goal,/Selected generated import/);assert.equal(projection.state,'completed');assert.deepEqual(projection.progress,{mode:'determinate',unit:'records',total:1,completed:1,failed:0,needsInput:0,excluded:0});assert.equal(projection.branches.length,1);const card=activity.page().items.find(item=>item.id===projection.id)!;assert.deepEqual(card.progress,projection.progress);assert.equal(card.state,projection.state);
});

test('Activity pagination hydrates only selected public goals in a thousand-job history',t=>{
 const {store,activity}=fixture(t),ref='00000000-0000-4000-8000-000000000051';
 store.db.exec('BEGIN');for(let index=0;index<1000;index++){
  const updatedAt=new Date(Date.parse(at)+index*1000).toISOString(),id='history-'+String(index).padStart(4,'0');
  insertJob(store,{id,status:'completed',updatedAt,evidenceIds:[ref],workPackage:{id,goal:'Generated goal '+index,instruction:'Generated private worker payload '.repeat(50)}});
  insertBatch(store,id,{id:'leaf-'+id,status:'completed',evidenceRanges:[{id:ref,offset:0,length:10}]});
 }store.db.exec('COMMIT');
 let payloadRows=0;const db=store.db as any,prepare=db.prepare.bind(db);
 db.prepare=(sql:string)=>{const statement=prepare(sql);if(/^SELECT json FROM memory_(jobs|batches)\b/.test(sql)){const all=statement.all.bind(statement);statement.all=(...args:any[])=>{const rows=all(...args);payloadRows+=rows.length;return rows;};}return statement;};
 t.after(()=>{db.prepare=prepare;});
 const first=activity.page({state:'completed',limit:5});assert.equal(first.items.length,5);assert.equal(first.items[0].id,'memory:history-0999');assert.equal(first.nextCursor,5);assert.equal(payloadRows,0,'list cards summarize normalized metadata without loading job or batch payloads');assert.doesNotMatch(JSON.stringify(first),/private worker payload/);
 payloadRows=0;const second=activity.page({state:'completed',cursor:first.nextCursor!,limit:5});assert.equal(second.items[0].id,'memory:history-0994');assert.equal(payloadRows,0);assert.equal(new Set([...first.items,...second.items].map(item=>item.id)).size,10);
 store.db.prepare("UPDATE memory_batches SET json=json_set(json,'$.status','superseded') WHERE id='leaf-history-0999'").run();
 const attention=activity.page({state:'attention',limit:5});assert.equal(attention.items.some(item=>item.id==='memory:history-0999'),false,'superseded batch stays out of attention');
 const completedAfter=activity.page({state:'completed',limit:10});assert.equal(completedAfter.items.find(item=>item.id==='memory:history-0999')?.state,'superseded','superseded batch settles quietly under completed');
 store.db.prepare("UPDATE memory_batches SET json=json_set(json,'$.status','failed') WHERE id='leaf-history-0999'").run();
 const failedAttention=activity.page({state:'attention',limit:5});assert.equal(failedAttention.items[0].id,'memory:history-0999');assert.equal(failedAttention.items[0].state,'failed','real batch failure surfaces in attention');
 store.logicalBytes();assert.ok(store.tableBytes('memory_jobs')>0);assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'activity_memory_%'").get()!.n,0);assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_temp_master WHERE name LIKE 'activity_memory_%'").get()!.n,0);
});

 test('a selected source with a thousand completed jobs reads no private job or batch payloads for its list card',t=>{
 const {store,activity}=fixture(t);new SourceStore(store).register({id:'same-source',name:'Generated large source',kind:'custom',deviceId:'fixture',platform:'import'});
 store.db.exec('BEGIN');for(let index=0;index<1000;index++){
 const id='same-history-'+index,ref='00000000-0000-4000-8000-'+String(index).padStart(12,'0');insertJob(store,{id,status:'completed',evidenceIds:[ref],automaticGrant:{sourceId:'same-source',inputKey:'item-'+index,scope:'memory.default'}});insertBatch(store,id,{id:'leaf-'+id,status:'completed',evidenceRanges:[{id:ref,offset:0,length:10}]});}store.db.exec('COMMIT');
 let payloadRows=0;const db=store.db as any,prepare=db.prepare.bind(db);db.prepare=(sql:string)=>{const statement=prepare(sql);if(/^SELECT json FROM memory_(jobs|batches)\b/.test(sql)){const all=statement.all.bind(statement);statement.all=(...args:any[])=>{const rows=all(...args);payloadRows+=rows.length;return rows;};}return statement;};t.after(()=>{db.prepare=prepare;});
 const page=activity.page({limit:5}),card=page.items.find(item=>item.id==='memory-source:same-source')!;assert.deepEqual(card.progress,{mode:'determinate',unit:'records',total:1000,completed:1000,failed:0,needsInput:0,excluded:0});assert.equal(card.branchCounts?.total,1000);assert.equal(card.evidence.count,1000);assert.equal(card.technical.operationIds.length,100);assert.equal(payloadRows,0,'source history is aggregated in bounded metadata queries');
 });

test('work-activity returns 4-state counts, separates running from waiting, filters by kind, and resolves safe readable titles with step progress',async t=>{
 const {store,engine,activity}=fixture(t),materials=new MaterialStore(store),sources=new SourceStore(store);
 sources.register({id:'queue-source',name:'Generated Queue Source',kind:'custom',deviceId:'fixture',platform:'import'});
 const mat=materials.publish({id:materialId('queue-source','doc-1'),kind:'mote.file',schemaVersion:1,title:'Generated Architecture Spec.md',origin:{sourceId:'queue-source',externalId:'doc-1'},members:[],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated private body text',memberIds:[]}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const runningStep=engine.enqueue('material-index:'+mat.id,'fixture',{materialId:mat.id});
 store.db.prepare("UPDATE jobs SET state='running',attempts=1 WHERE id=?").run(runningStep);
 engine.enqueue('material-index:'+mat.id,'fixture',{materialId:mat.id,second:true},{initial:{state:'succeeded',attempts:1,availableAt:0}});
 engine.enqueue('file:queued-file','fixture',{},{initial:{state:'waiting',attempts:0,availableAt:0}});
 engine.enqueue('image:failed-img','fixture',{},{initial:{state:'failed',attempts:2,availableAt:0,error:'timeout'}});
 engine.enqueue('workflow:done-1','fixture',{},{initial:{state:'succeeded',attempts:1,availableAt:0}});
 const active=activity.page({state:'active'});
 assert.deepEqual(active.counts,{running:1,waiting:1,attention:1,completed:1});
 assert.deepEqual(active.items.map(item=>item.id),['material-index:'+mat.id,'file:queued-file'],'active puts running before waiting');
 assert.match(active.items[0].goal,/Generated Architecture Spec\.md/);
 assert.deepEqual(active.items[0].progress,{mode:'determinate',unit:'steps',total:2,completed:1,failed:0,needsInput:0,excluded:0});
 assert.doesNotMatch(JSON.stringify(active),/Generated private body text/);
 const runningOnly=activity.page({state:'running'});assert.deepEqual(runningOnly.items.map(item=>item.id),['material-index:'+mat.id]);
 const waitingOnly=activity.page({state:'waiting'});assert.deepEqual(waitingOnly.items.map(item=>item.id),['file:queued-file']);
 const byKind=activity.page({kind:'image'});assert.deepEqual(byKind.counts,{running:0,waiting:0,attention:1,completed:0});assert.deepEqual(byKind.items.map(item=>item.id),['image:failed-img']);
 const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));t.after(()=>app.close());registerActivity(app,activity,()=>false);
 const res=await app.inject({url:'/api/work-activity?state=waiting&kind=file'});
 assert.equal(res.statusCode,200);
 assert.equal(res.json().items.length,1);
 assert.deepEqual(res.json().counts,{running:0,waiting:1,attention:0,completed:0});
});

test('multi-source work IDs are stable and both routes still accept exact legacy components around 512 characters',async t=>{
 const {store,activity}=fixture(t);
 const groups=['a','b'].map((prefix,index)=>{
  const members=[90,90,90,89+index].map((length,n)=>(prefix+n).padEnd(length,'x'));
  const legacy='memory-sources:'+Buffer.from(JSON.stringify(members)).toString('base64url');
  assert.equal(legacy.length,index===0?511:513);
  const automaticGrants=members.map(sourceId=>({sourceId,inputKey:'fixture',scope:'memory.default'})).reverse();
  insertJob(store,{id:prefix,evidenceIds:[],automaticGrants,status:'waiting_for_input'});
  return {members,legacy,prefix,automaticGrants};
 });
 const app=Fastify({routerOptions:{maxParamLength:1024}});
 app.setErrorHandler((error,_req,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send());
 registerActivity(app,activity,req=>req.headers.authorization==='Bearer collector');t.after(()=>app.close());
 const listed=activity.page({kind:'memory'}).items;
 assert.equal(listed.length,2);assert.equal(new Set(listed.map(group=>group.id)).size,2);
 assert.equal(listed[0].id.length,listed[1].id.length);assert.ok(listed[0].id.length<100);
 for(const {members,legacy,prefix,automaticGrants} of groups){
  const work=activity.page({sourceId:members[0]}).items[0];
  assert.ok(listed.some(item=>item.id===work.id));
  for(const id of [work.id,legacy]){
   const url='/api/work-activity/'+encodeURIComponent(id);
   const detail=await app.inject({url});assert.equal(detail.statusCode,200,detail.body);
   assert.deepEqual(detail.json().technical.operationIds,['memory:'+prefix]);
   assert.deepEqual((await app.inject({url:url+'/memory-results'})).json(),{ids:[],total:0,nextCursor:null});
   for(const suffix of ['','/memory-results'])assert.equal((await app.inject({url:url+suffix,headers:{authorization:'Bearer collector'}})).statusCode,403);
  }
  store.db.prepare("UPDATE memory_jobs SET json=json_set(json,'$.automaticGrants',json(?)) WHERE id=?").run(JSON.stringify(automaticGrants.reverse()),prefix);
  const reopened=new ActivityProjection(store,new Operations(store));
  assert.equal(reopened.page({sourceId:members[0]}).items[0].id,work.id);
  assert.equal(reopened.detail(work.id).state,'needs_input');
  assert.throws(()=>reopened.memoryResults('memory-sources:'+Buffer.from(JSON.stringify(members.slice(1))).toString('base64url'),undefined,5),{statusCode:404});
 }
 assert.equal((await app.inject({url:'/api/work-activity/'+'x'.repeat(513)})).statusCode,400);
});

test('question work links follow only the asking job and its descendants inside a connected group',t=>{
 const {store,activity}=fixture(t);
 const grants=['one','two'].map(sourceId=>({sourceId,inputKey:'generated',scope:'memory.default'}));
 const ids=['01','02','03'].map(n=>'00000000-0000-4000-8000-0000000000'+n);
 for(const id of ids)store.db.prepare('INSERT INTO memories(id,created_at,json) VALUES(?,?,?)').run(id,at,JSON.stringify({id}));
 insertJob(store,{id:'asking',evidenceIds:[],status:'waiting_for_input',automaticGrants:grants});
 insertJob(store,{id:'unrelated',evidenceIds:[],status:'completed',automaticGrant:grants[0],memoryIds:[ids[2]]});
 const links=['memory-family:asking','memory:asking'];
 for(const id of links){
  assert.equal(activity.detail(id).state,'needs_input');
  assert.deepEqual(activity.memoryResults(id,undefined,5).ids,[]);
 }
 store.db.prepare("UPDATE memory_jobs SET json=json_set(json,'$.status','completed') WHERE id='asking'").run();
 insertJob(store,{id:'reply',evidenceIds:[],status:'completed',continuationOf:'asking',memoryIds:[ids[0]]});
 insertJob(store,{id:'followup',evidenceIds:[],status:'completed',continuationOf:'reply'});
 insertBatch(store,'followup',{id:'saved',evidenceRanges:[],status:'completed',memoryIds:[ids[1]]});
 for(const id of links){
  const detail=activity.detail(id);
  assert.deepEqual(detail.technical.operationIds,['memory:asking','memory:followup','memory:reply']);
  assert.equal(detail.artifacts[0].count,2);
  assert.deepEqual(activity.memoryResults(id,undefined,5).ids,ids.slice(0,2));
 }
 store.db.prepare('DELETE FROM memories WHERE id=?').run(ids[0]);
 assert.deepEqual(activity.memoryResults(links[0],undefined,5).ids,[ids[1]]);
});

test('question work links still follow a continuation that acquires its own source group',t=>{
 const {store,activity}=fixture(t),id='00000000-0000-4000-8000-000000000004';
 const automaticGrant={sourceId:'new-source',inputKey:'generated',scope:'memory.default' as const};
 store.db.prepare('INSERT INTO memories(id,created_at,json) VALUES(?,?,?)').run(id,at,JSON.stringify({id}));
 insertJob(store,{id:'manual',evidenceIds:[],status:'completed'});
 insertJob(store,{id:'child',evidenceIds:[],status:'completed',continuationOf:'manual',automaticGrant,memoryIds:[id]});
 insertJob(store,{id:'other',evidenceIds:[],status:'waiting_for_input',automaticGrant});
 for(const link of ['memory-family:manual','memory:manual']){
  const detail=activity.detail(link);
  assert.deepEqual(detail.technical.operationIds,['memory:child','memory:manual']);
  assert.deepEqual(activity.memoryResults(link,undefined,5).ids,[id]);
 }
});
