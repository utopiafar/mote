import {checkOldEpochRefusal} from './helpers/pg-catalog.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {Operations} from '../src/operations.js';
import {ActivityProjection,registerActivity} from '../src/activity.js';
import {parseConfigDocument,registerBuiltinDomains} from '../src/config.js';
import {ConfigService} from '../src/config-service.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {MaterialMemoryWork} from '../src/material-memory-work.js';
import type {MemoryJob,MemoryBatch} from '../src/memory-pipeline.js';
async function fixture(t:import('node:test').TestContext){const directory=mkdtempSync(join(tmpdir(),'mote-work-activity-')),store=await openTestStore(directory),engine=new ExecutionEngine(store);engine.register({kind:'fixture',pool:'fixture',concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:()=>{}});t.after(async()=>{await engine.close();await store.close();rmSync(directory,{force:true,recursive:true});});return {store,engine,activity:new ActivityProjection(store,new Operations(store))};}
const at='2026-09-20T10:00:00.000Z';
test('related activity uses exact material and source receipts before pagination, never titles',async t=>{
 const {store,engine,activity}=await fixture(t),materials=new MaterialStore(store),sources=new SourceStore(store);
 for(const sourceId of ['related-source','other-source'])await sources.register({id:sourceId,name:'Same generated display name',kind:'custom',deviceId:'fixture',platform:'import'});
 const publish=async (sourceId:string,externalId:string)=>await materials.publish({id:materialId(sourceId,externalId),kind:'mote.file',schemaVersion:1,title:'Identical generated title',origin:{sourceId,externalId},members:[{id:'original',kind:'archive',ref:'archive:'+externalId}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated private original body',memberIds:['original']}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const selected=await publish('related-source','one'),other=await publish('other-source','two');
 const pin=(await materials.input(selected.ref,['body']))!;
 await insertJob(store,{id:'related-memory',status:'completed',evidenceIds:pin.evidenceIds,materialInputs:[pin],automaticGrant:{sourceId:'related-source',inputKey:'one',scope:'memory.default'}});
 await insertBatch(store,'related-memory',{id:'related-leaf',status:'completed',evidenceRanges:pin.evidenceIds.map(id=>({id,offset:0,length:5}))});
 await engine.enqueue('material-index:related','fixture',{materialId:selected.id});
 await engine.enqueue('material-index:unrelated','fixture',{materialId:other.id});
 const first=await activity.page({materialId:selected.id,limit:1});
 assert.equal(first.items.length,1);assert.equal(first.nextCursor,1);
 assert.deepEqual(first.relation,{coverage:'partial',materialId:selected.id});
 const second=await activity.page({materialId:selected.id,cursor:first.nextCursor!,limit:1});
 const ids=[...first.items,...second.items].map(item=>item.id);
 assert.deepEqual(new Set(ids),new Set(['material-index:related','memory-source:related-source']));
 assert.equal(second.nextCursor,null);
 assert.doesNotMatch(JSON.stringify(first)+JSON.stringify(second),/private original body/);
 const bySource=await activity.page({sourceId:'related-source'});assert.deepEqual(new Set(bySource.items.map(item=>item.id)),new Set(ids));
 const absent=await activity.page({sourceId:'missing-generated-source'});assert.equal(absent.items.length,0);assert.equal(absent.relation?.coverage,'partial');
 const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));t.after(()=>app.close());registerActivity(app,activity,req=>req.headers.authorization==='Bearer collector');
 assert.equal((await app.inject({url:'/api/work-activity?materialId='+selected.id})).statusCode,200);
 assert.equal((await app.inject({url:'/api/work-activity?sourceId=related-source',headers:{authorization:'Bearer collector'}})).statusCode,403);
 assert.equal((await app.inject({url:'/api/work-activity?materialId=bad'})).statusCode,400);
 assert.equal((await app.inject({url:'/api/work-activity?materialId='+selected.id+'&sourceId=related-source'})).statusCode,400);
});
async function insertJob(store:Store,job:Partial<MemoryJob>&Pick<MemoryJob,'id'|'evidenceIds'>){const value={createdAt:at,updatedAt:at,status:'running',memoryIds:[],materialInputs:[],materialRefs:{},...job};await store.db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [value.id,at,JSON.stringify(value)]);return value;}
async function insertBatch(store:Store,jobId:string,batch:Partial<MemoryBatch>&Pick<MemoryBatch,'id'|'evidenceRanges'>){const value={index:0,status:'pending',memoryIds:[],attempts:0,...batch};await store.db.run('INSERT INTO memory_batches VALUES($1,$2,$3,$4)', [value.id,jobId,value.index,JSON.stringify(value)]);return value;}
test('owner result pages expose only extant exact activity receipt IDs across continuations and imports',async t=>{
 const {store,activity}=await fixture(t),ids=Array.from({length:28},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
 for(const id of ids)await store.db.run('INSERT INTO memories(id,created_at,json) VALUES($1,$2,$3)', [id,at,JSON.stringify({id,title:'PRIVATE TITLE',statement:'PRIVATE BODY'})]);
 const root=await insertJob(store,{id:'results-root',status:'completed',evidenceIds:[],memoryIds:ids.slice(0,21)});
 const child=await insertJob(store,{id:'results-child',status:'completed',evidenceIds:[],memoryIds:[ids[20],ids[21]]});
 await store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{continuationOf}',to_jsonb($1::text)) WHERE id=$2", [root.id,child.id]);
 await insertBatch(store,child.id,{id:'results-leaf',status:'completed',evidenceRanges:[],memoryIds:[ids[21],ids[22]]});
 await insertBatch(store,child.id,{id:'results-replaced',status:'completed',evidenceRanges:[],memoryIds:[ids[23]],supersededBy:['results-leaf']});
 await insertJob(store,{id:'other-result',status:'completed',evidenceIds:[],memoryIds:[ids[24]]});
 await insertJob(store,{id:'import-result',status:'completed',evidenceIds:[],memoryIds:[ids[25]],importJobId:'selected-import'});
 await insertJob(store,{id:'other-import-result',status:'completed',evidenceIds:[],memoryIds:[ids[26]],importJobId:'other-import'});
 await insertJob(store,{id:'import-continuation',status:'completed',evidenceIds:[],memoryIds:[ids[27]]});await store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{continuationOf}',to_jsonb($1::text)) WHERE id=$2", ['import-result','import-continuation']);
 const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));t.after(()=>app.close());registerActivity(app,activity,req=>req.headers.authorization==='Bearer collector');
 const path='/api/work-activity/'+encodeURIComponent('memory:'+root.id)+'/memory-results';
 const first=await app.inject({url:path+'?limit=20'});assert.equal(first.statusCode,200);assert.doesNotMatch(first.body,/PRIVATE/);assert.deepEqual(first.json(),{ids:ids.slice(0,20),total:24,nextCursor:ids[19]});
 const second=await app.inject({url:path+'?limit=20&cursor='+ids[19]});assert.deepEqual(second.json(),{ids:ids.slice(20,24),total:24,nextCursor:null},'a saved result remains present when its batch is replanned');
 assert.equal((await activity.detail('memory:'+root.id)).artifacts.length,1,'existing shared artifact remains aggregated');
 assert.equal((await app.inject({url:path,headers:{authorization:'Bearer collector'}})).statusCode,403);
 assert.equal((await app.inject({url:path+'?limit=101'})).statusCode,400);assert.equal((await app.inject({url:path+'?cursor=bad'})).statusCode,400);
 assert.equal((await app.inject({url:'/api/work-activity/not-a-memory/memory-results'})).statusCode,404);
 assert.deepEqual((await app.inject({url:'/api/work-activity/memory-import%3Aselected-import/memory-results'})).json(),{ids:[ids[25],ids[27]],total:2,nextCursor:null},'the import inherits its continuation without borrowing another import');
 await store.db.run('DELETE FROM memories WHERE id=$1', [ids[21]]);assert.deepEqual((await app.inject({url:path+'?limit=20&cursor='+ids[19]})).json(),{ids:[ids[20],ids[22],ids[23]],total:23,nextCursor:null});
});
test('formal file activity follows exact original and import membership and drops deleted originals',async t=>{
 const {store,engine,activity}=await fixture(t),sources=new SourceStore(store),materials=new MaterialStore(store);
 await sources.register({id:'generated-file-source',name:'Generated same title',kind:'custom',deviceId:'fixture',platform:'import'});
 const original=await sources.upsert('generated-file-source',{externalId:'original',revision:'1',observedAt:at,kind:'file',layer:'snapshot',text:'Generated original retained for relationship test'});
 const material=await materials.publish({id:materialId('generated-file-source','formal'),kind:'mote.file',schemaVersion:1,title:'Generated same title',origin:{sourceId:'generated-file-source',externalId:'formal'},members:[{id:'original',kind:'capture',ref:'capture:'+original.id}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated formal body',memberIds:['original']}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 for(const [id,captureId] of [['generated-selected',original.id],['generated-other','00000000-0000-4000-8000-000000009999']]){
  await store.db.run('INSERT INTO runtime_state(key,value,updated_at) VALUES($1,$2,$3)', ['import_job:'+id,JSON.stringify({id,name:'Generated same title',status:'completed',captureIds:[captureId],progress:{total:1,processed:1,imported:1}}),at]);
  await engine.enqueue('import:'+id,'fixture',{jobId:id});await engine.enqueue('file:'+captureId,'fixture',{captureId});
 }
 const ids=['import:generated-selected','file:'+original.id];
 assert.deepEqual(new Set((await activity.page({materialId:material.id})).items.map(work=>work.id)),new Set(ids));
 assert.deepEqual(new Set((await activity.page({sourceId:'generated-file-source'})).items.map(work=>work.id)),new Set(ids));
 await store.delete(original.id);
 const deleted=await activity.page({materialId:material.id});assert.equal(deleted.items.length,0);assert.equal(deleted.relation?.coverage,'partial');
});
test('owner clarification counts as needs input in cards and branches, and legacy activity cannot leak into a reopened epoch',async t=>{
 const {store,engine,activity}=await fixture(t),ref='00000000-0000-4000-8000-000000000031';
 const job=await insertJob(store,{id:'generated-owner-wait',status:'completed',evidenceIds:[ref]});
 const batch=await insertBatch(store,job.id,{id:'generated-owner-leaf',status:'completed',evidenceRanges:[{id:ref,offset:0,length:10}],coverage:[{id:ref,key:'generated-owner-key',offset:0,length:10,fingerprint:'a'.repeat(64),state:'needs_owner_input',memoryIds:[]}]});
 const assertQuestion=async (projection:ActivityProjection)=>{const card=(await projection.page({state:'attention'})).items.find(item=>item.id==='memory:'+job.id)!;assert.ok(card);assert.equal(card.state,'needs_input');assert.equal(card.progress.mode==='determinate'&&card.progress.needsInput,1);assert.equal(card.progress.mode==='determinate'&&card.progress.completed,0);const detail=await projection.detail(card.id);assert.equal(detail.progress.mode==='determinate'&&detail.progress.needsInput,1);assert.equal(detail.branches[0].state,'needs_input');assert.equal(detail.branches[0].progress?.mode==='determinate'&&detail.branches[0].progress.needsInput,1);};
 await assertQuestion(activity);
 // SQLite dropped old activity tables in place. Epoch 8 refuses that
 // vault before any retired settings or pending steps can be admitted.
 const legacyStep='legacy-activity-step';
 await checkOldEpochRefusal(store.db,`CREATE TABLE activity_memory_jobs(id TEXT PRIMARY KEY);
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
  CREATE FUNCTION legacy_activity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
  CREATE TRIGGER activity_memory_batch_update AFTER UPDATE OF json ON memory_batches FOR EACH ROW EXECUTE FUNCTION legacy_activity();
  CREATE TRIGGER activity_memory_job_insert AFTER INSERT ON memory_jobs FOR EACH ROW EXECUTE FUNCTION legacy_activity();
  INSERT INTO jobs(id,operation_id,kind,pool,input) VALUES('${legacyStep}','workflow:activity:legacy','activity.understand','semantic','{"epoch":"legacy","generation":1}')`);
 const reopened=new ActivityProjection(store,new Operations(store));await assertQuestion(reopened);
 assert.equal((await store.db.get("SELECT count(*) n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND (relname LIKE 'activity_memory_%' OR relname IN ('activity_input_grants','activity_batches','activity_intake_receipts','activity_structured_heads'))"))!.n,0,'no legacy tables remain');
 assert.equal((await store.db.get("SELECT count(*) n FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'activity_memory_%'"))!.n,0,'no legacy triggers remain');
 assert.equal((await store.db.get("SELECT count(*) n FROM runtime_state WHERE key IN ('activity-permission-epoch','activity-permission-policy')"))!.n,0,'legacy permission settings are deleted');
 assert.equal(await engine.get(legacyStep),undefined);
 await installPgEpoch8Schema(store.db);
 assert.equal(await engine.get(legacyStep),undefined);
 await store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{coverage,0,state}',to_jsonb('no_candidates'::text)) WHERE id=$1", [batch.id]);assert.equal((await reopened.page({state:'completed'})).items.find(item=>item.id==='memory:'+job.id)?.progress.mode,'determinate');assert.equal((await reopened.page({state:'attention'})).items.some(item=>item.id==='memory:'+job.id),false);
});
test('mote.yaml files containing the retired activity domain are rejected',async t=>{
 assert.throws(()=>parseConfigDocument('version: 1\nrevision: 3\nactivity:\n  enabled: true\n  modelProfileId: default\n'));
 assert.throws(()=>parseConfigDocument('version: 1\nrevision: 3\nunknownLegacyDomain:\n  enabled: true\n'),'genuinely unknown domains are still rejected');
 const directory=mkdtempSync(join(tmpdir(),'mote-legacy-activity-config-'));
 const service=new ConfigService({path:join(directory,'mote.yaml'),initialDocument:{version:1,revision:0,activity:{enabled:true,modelProfileId:null}}});
 t.after(async()=>{await service.close();rmSync(directory,{recursive:true,force:true});});
 registerBuiltinDomains(service);
 await assert.rejects(()=>service.initialize());
});
test('formal material receipts count one record across synthetic evidence, partial ranges, scopes and replanning',async t=>{
 const {store,activity}=await fixture(t),materials=new MaterialStore(store),work=new MaterialMemoryWork(store,materials);
 await new SourceStore(store).register({id:'generated-source',name:'Generated diaries',kind:'custom',deviceId:'fixture',platform:'import'});
 const draft:MaterialDraft={id:materialId('generated-source','one'),kind:'mote.file',schemaVersion:1,title:'Generated diary',origin:{sourceId:'generated-source',externalId:'one'},members:[{id:'original',kind:'archive',ref:'archive:generated'}],blocks:[{id:'first',kind:'text',format:'plain',text:'Generated PRIVATE ORIGINAL first span',memberIds:['original']},{id:'second',kind:'text',format:'plain',text:'Generated PRIVATE ORIGINAL second span',memberIds:['original']}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
 const material=await materials.publish(draft),pin=(await materials.input(material.ref,['body']))!,refs=pin.evidenceIds;
 await store.db.transaction(async()=>{await work.inputs.receive({sourceId:'generated-source',inputKey:'raw-one',scope:'first'});await work.inputs.receive({sourceId:'generated-source',inputKey:'raw-one',scope:'second'});await work.inputs.receive({sourceId:'generated-source',inputKey:'not-yet-assigned',scope:'first'});});
 await work.observe(material.id,['body'],{inputKey:'raw-one',change:'source'});
 const job=await insertJob(store,{id:'generated-job',evidenceIds:refs,materialInputs:[pin],automaticGrant:{sourceId:'generated-source',inputKey:'raw-one',scope:'first'}});
 await store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{job_id}',to_jsonb($1::text)) WHERE kind='material_memory_request' AND item_id=$2", [job.id,material.id]);
 const parent=await insertBatch(store,job.id,{id:'parent',status:'completed',evidenceRanges:refs.map(id=>({id,offset:0,length:10})),supersededBy:['first-leaf','second-leaf'],coverage:refs.map((id,index)=>({id,key:String(index),offset:0,length:10,fingerprint:pin.fingerprint,state:'needs_context',memoryIds:[]}))});
 await insertBatch(store,job.id,{id:'first-leaf',status:'completed',evidenceRanges:[{id:refs[0],offset:0,length:10}],coverage:[{id:refs[0],key:'first',offset:0,length:10,fingerprint:pin.fingerprint,state:'checked',memoryIds:[]}]});
 const second=await insertBatch(store,job.id,{id:'second-leaf',index:1,status:'pending',evidenceRanges:[{id:refs[1],offset:0,length:10}],coverage:[{id:refs[1],key:'second',offset:0,length:10,fingerprint:pin.fingerprint,state:'pending',memoryIds:[]}]});
 let projection=await activity.detail('memory-source:generated-source');assert.deepEqual(projection.progress,{mode:'determinate',unit:'records',total:2,completed:0,failed:0,needsInput:0,excluded:0});assert.equal(projection.branches.length,2);assert(!projection.branches.some(branch=>branch.id===parent.id));assert.doesNotMatch(JSON.stringify(projection),/PRIVATE ORIGINAL/);
 second.status='completed';second.coverage![0].state='no_candidates';await store.db.run('UPDATE memory_batches SET json=$1 WHERE id=$2', [JSON.stringify(second),second.id]);await store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('completed'::text)) WHERE id=$1", [job.id]);
 projection=await activity.detail('memory-source:generated-source');assert.equal(projection.progress.mode==='determinate'&&projection.progress.completed,1,'all leaf spans are required and no-candidate review counts');assert.equal(projection.state,'waiting','unassigned input remains unfinished');assert.equal((await activity.page()).items.filter(item=>item.kind==='memory').length,1);
 await store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('superseded'::text)) WHERE id IN ('first-leaf',$1)", [second.id]);const superseded=await activity.detail('memory-source:generated-source');assert.equal(superseded.progress.mode==='determinate'&&superseded.progress.completed,0,'superseded leaf batches do not count as completed');assert.equal(superseded.progress.mode==='determinate'&&superseded.progress.failed,0,'superseded leaf batches never count as failed');
 const page=await activity.detail('memory-source:generated-source',0,1);assert.equal(page.branches.length,1);assert.equal(page.branchesNextCursor,1);
});
test('cross-source model work keeps both manifests and never uses step counts as item counts',async t=>{
 const {store,activity}=await fixture(t);await new SourceStore(store).register({id:'one',name:'First generated',kind:'custom',deviceId:'fixture',platform:'import'});await new SourceStore(store).register({id:'two',name:'Second generated',kind:'custom',deviceId:'fixture',platform:'import'});
 const inputs=new MaterialMemoryWork(store,new MaterialStore(store)).inputs;await store.db.transaction(async()=>{for(const sourceId of ['one','two'])await inputs.receive({sourceId,inputKey:'same-key'});});
 const refs=['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002'];const pin=refs.map((ref,index)=>({materialId:'material-'+index,fingerprint:'a'.repeat(64),evidenceIds:[ref],required:['body']}));
 const job=await insertJob(store,{id:'mixed',evidenceIds:refs,materialInputs:pin,automaticGrants:['one','two'].map(sourceId=>({sourceId,inputKey:'same-key',scope:'memory.default'})),workPackage:{id:'mixed',goal:'Read both sources',instruction:'Preserve sources',inputs:pin.map((value,index)=>({materialId:value.materialId,ref:'material-ref-'+index,sourceId:index?'two':'one',inputKey:'same-key',scope:'memory.default',contextTime:at,fingerprint:value.fingerprint}))}});
 await store.db.transaction(async()=>{await inputs.claimMany(job.automaticGrants!,job.id);});
 await insertBatch(store,job.id,{id:'leaf',status:'completed',evidenceRanges:refs.map(id=>({id,offset:0,length:10}))});const grouped=(await activity.page()).items.find(item=>item.kind==='memory')!;assert.match(grouped.goal,/First generated.*Second generated/);assert.equal(grouped.progress.mode==='determinate'&&grouped.progress.total,2);assert.equal(grouped.progress.mode==='determinate'&&grouped.progress.completed,2);
});
test('query stages come from host fields in query_runs, with read-only bounded owner routes',async t=>{
 const {store}=await fixture(t);
 await store.db.exec('CREATE TABLE IF NOT EXISTS query_runs(id TEXT PRIMARY KEY,request_hash TEXT,json TEXT)');
 await store.db.run('INSERT INTO query_runs VALUES($1,$2,$3)', ['generated','fixture',JSON.stringify({id:'generated',operationId:'query:generated',status:'running',createdAt:at,updatedAt:at,events:[{stage:'tool',phase:'completed',tool:'search_context',count:7,at},{stage:'validating',at}]})]);
 const activity=new ActivityProjection(store,new Operations(store)),detail=await activity.detail('query:generated');
 assert.deepEqual(detail.progress,{mode:'semantic',stage:'checking',returnedItems:7});assert(!('percentage' in detail.progress));
 const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));t.after(()=>app.close());registerActivity(app,activity,req=>req.headers.authorization==='Bearer collector');
 for(const url of ['/api/work-activity','/api/work-activity/query%3Agenerated']){assert.equal((await app.inject({url})).statusCode,200);assert.equal((await app.inject({url,headers:{authorization:'Bearer collector'}})).statusCode,403);assert.equal((await app.inject({url,method:'POST'})).statusCode,404);}
 assert.equal((await app.inject({url:'/api/work-activity?limit=101'})).statusCode,400);
});

test('an import Memory goal cannot count unrelated receipts or cross-source links from another import',async t=>{
 const {store,activity}=await fixture(t),inputs=new MaterialMemoryWork(store,new MaterialStore(store)).inputs,sources=new SourceStore(store);
 for(const id of ['shared-source','unrelated-source'])await sources.register({id,name:id,kind:'custom',deviceId:'fixture',platform:'import'});
 const ref=(await sources.upsert('shared-source',{externalId:'imported-one',revision:'1',observedAt:at,kind:'file',layer:'snapshot',text:'Generated import manifest fixture'})).id;
 await store.db.transaction(async()=>{await inputs.receive({sourceId:'shared-source',inputKey:'imported-one',captureId:ref});await inputs.receive({sourceId:'shared-source',inputKey:'other-import'});await inputs.receive({sourceId:'unrelated-source',inputKey:'linked-elsewhere'});});
 await store.db.run('INSERT INTO runtime_state(key,value,updated_at) VALUES($1,$2,$3)', ['import_job:selected-import',JSON.stringify({id:'selected-import',name:'Selected generated import',captureIds:[ref]}),at]);
 const job=await insertJob(store,{id:'selected-job',importJobId:'selected-import',status:'completed',evidenceIds:[ref],automaticGrant:{sourceId:'shared-source',inputKey:'imported-one',scope:'memory.default'}});
 await store.db.transaction(async()=>{await inputs.claim('shared-source','imported-one',job.id);});await insertBatch(store,job.id,{id:'import-leaf',status:'completed',evidenceRanges:[{id:ref,offset:0,length:10}]});
 await insertJob(store,{id:'unrelated-cross-source',status:'queued',evidenceIds:[],automaticGrants:[{sourceId:'shared-source',inputKey:'other-import',scope:'memory.default'},{sourceId:'unrelated-source',inputKey:'linked-elsewhere',scope:'memory.default'}]});
 const projection=await activity.detail('memory-import:selected-import');assert.match(projection.goal,/Selected generated import/);assert.equal(projection.state,'completed');assert.deepEqual(projection.progress,{mode:'determinate',unit:'records',total:1,completed:1,failed:0,needsInput:0,excluded:0});assert.equal(projection.branches.length,1);const card=(await activity.page()).items.find(item=>item.id===projection.id)!;assert.deepEqual(card.progress,projection.progress);assert.equal(card.state,projection.state);
});

test('Activity pagination hydrates only selected public goals in a thousand-job history',async t=>{
 const {store,activity}=await fixture(t),ref='00000000-0000-4000-8000-000000000051';
 await store.db.transaction(async()=>{for(let index=0;index<1000;index++){
  const updatedAt=new Date(Date.parse(at)+index*1000).toISOString(),id='history-'+String(index).padStart(4,'0');
  await insertJob(store,{id,status:'completed',updatedAt,evidenceIds:[ref],workPackage:{id,goal:'Generated goal '+index,instruction:'Generated private worker payload '.repeat(50)}});
  await insertBatch(store,id,{id:'leaf-'+id,status:'completed',evidenceRanges:[{id:ref,offset:0,length:10}]});
 }});
 const reads=t.mock.method(store.db,'all');
 const payloadReads=()=>reads.mock.calls.filter(call=>/(?:SELECT\s+|,\s*)(?:\w+\.)?json(?:::text)?(?:\s+as json)?\s+FROM memory_(?:jobs|batches)\b/i.test(call.arguments[0]));
 const first=await activity.page({state:'completed',limit:5});assert.equal(first.items.length,5);assert.equal(first.items[0].id,'memory:history-0999');assert.equal(first.nextCursor,5);assert.equal(payloadReads().length,0,'list cards summarize normalized metadata without loading job or batch payloads');assert.doesNotMatch(JSON.stringify(first),/private worker payload/);
 reads.mock.resetCalls();const second=await activity.page({state:'completed',cursor:first.nextCursor!,limit:5});assert.equal(second.items[0].id,'memory:history-0994');assert.equal(payloadReads().length,0);assert.equal(new Set([...first.items,...second.items].map(item=>item.id)).size,10);
 await store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('superseded'::text)) WHERE id='leaf-history-0999'");
 const attention=await activity.page({state:'attention',limit:5});assert.equal(attention.items.some(item=>item.id==='memory:history-0999'),false,'superseded batch stays out of attention');
 const completedAfter=await activity.page({state:'completed',limit:10});assert.equal(completedAfter.items.find(item=>item.id==='memory:history-0999')?.state,'superseded','superseded batch settles quietly under completed');
 await store.db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('failed'::text)) WHERE id='leaf-history-0999'");
 const failedAttention=await activity.page({state:'attention',limit:5});assert.equal(failedAttention.items[0].id,'memory:history-0999');assert.equal(failedAttention.items[0].state,'failed','real batch failure surfaces in attention');
 await store.logicalBytes();assert.ok(await store.tableBytes('memory_jobs')>0);assert.equal((await store.db.get("SELECT count(*) n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname LIKE 'activity_memory_%'"))!.n,0);assert.equal((await store.db.get("SELECT count(*) n FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relname LIKE 'activity_memory_%'"))!.n,0);
});

 test('a selected source with a thousand completed jobs reads no private job or batch payloads for its list card',async t=>{
 const {store,activity}=await fixture(t);await new SourceStore(store).register({id:'same-source',name:'Generated large source',kind:'custom',deviceId:'fixture',platform:'import'});
 await store.db.transaction(async()=>{for(let index=0;index<1000;index++){
 const id='same-history-'+index,ref='00000000-0000-4000-8000-'+String(index).padStart(12,'0');await insertJob(store,{id,status:'completed',evidenceIds:[ref],automaticGrant:{sourceId:'same-source',inputKey:'item-'+index,scope:'memory.default'}});await insertBatch(store,id,{id:'leaf-'+id,status:'completed',evidenceRanges:[{id:ref,offset:0,length:10}]});}});
 const reads=t.mock.method(store.db,'all');
 const payloadReads=()=>reads.mock.calls.filter(call=>/(?:SELECT\s+|,\s*)(?:\w+\.)?json(?:::text)?(?:\s+as json)?\s+FROM memory_(?:jobs|batches)\b/i.test(call.arguments[0]));
 const page=await activity.page({limit:5}),card=page.items.find(item=>item.id==='memory-source:same-source')!;assert.deepEqual(card.progress,{mode:'determinate',unit:'records',total:1000,completed:1000,failed:0,needsInput:0,excluded:0});assert.equal(card.branchCounts?.total,1000);assert.equal(card.evidence.count,1000);assert.equal(card.technical.operationIds.length,100);assert.equal(payloadReads().length,0,'source history is aggregated in bounded metadata queries');
 });

test('work-activity returns 4-state counts, separates running from waiting, filters by kind, and resolves safe readable titles with step progress',async t=>{
 const {store,engine,activity}=await fixture(t),materials=new MaterialStore(store),sources=new SourceStore(store);
 await sources.register({id:'queue-source',name:'Generated Queue Source',kind:'custom',deviceId:'fixture',platform:'import'});
 const mat=await materials.publish({id:materialId('queue-source','doc-1'),kind:'mote.file',schemaVersion:1,title:'Generated Architecture Spec.md',origin:{sourceId:'queue-source',externalId:'doc-1'},members:[],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated private body text',memberIds:[]}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const runningStep=await engine.enqueue('material-index:'+mat.id,'fixture',{materialId:mat.id});
 await store.db.run("UPDATE jobs SET state='running',attempts=1 WHERE id=$1", [runningStep]);
 await engine.enqueue('material-index:'+mat.id,'fixture',{materialId:mat.id,second:true},{initial:{state:'succeeded',attempts:1,availableAt:0}});
 await engine.enqueue('file:queued-file','fixture',{},{initial:{state:'waiting',attempts:0,availableAt:0}});
 await engine.enqueue('image:failed-img','fixture',{},{initial:{state:'failed',attempts:2,availableAt:0,error:'timeout'}});
 await engine.enqueue('workflow:done-1','fixture',{},{initial:{state:'succeeded',attempts:1,availableAt:0}});
 const active=await activity.page({state:'active'});
 assert.deepEqual(active.counts,{running:1,waiting:1,attention:1,completed:1});
 assert.deepEqual(active.items.map(item=>item.id),['material-index:'+mat.id,'file:queued-file'],'active puts running before waiting');
 assert.match(active.items[0].goal,/Generated Architecture Spec\.md/);
 assert.deepEqual(active.items[0].progress,{mode:'determinate',unit:'steps',total:2,completed:1,failed:0,needsInput:0,excluded:0});
 assert.doesNotMatch(JSON.stringify(active),/Generated private body text/);
 const runningOnly=await activity.page({state:'running'});assert.deepEqual(runningOnly.items.map(item=>item.id),['material-index:'+mat.id]);
 const waitingOnly=await activity.page({state:'waiting'});assert.deepEqual(waitingOnly.items.map(item=>item.id),['file:queued-file']);
 const byKind=await activity.page({kind:'image'});assert.deepEqual(byKind.counts,{running:0,waiting:0,attention:1,completed:0});assert.deepEqual(byKind.items.map(item=>item.id),['image:failed-img']);
 const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));t.after(()=>app.close());registerActivity(app,activity,()=>false);
 const res=await app.inject({url:'/api/work-activity?state=waiting&kind=file'});
 assert.equal(res.statusCode,200);
 assert.equal(res.json().items.length,1);
 assert.deepEqual(res.json().counts,{running:0,waiting:1,attention:0,completed:0});
});

test('multi-source work IDs are stable and both routes reject legacy base64url components',async t=>{
 const {store,activity}=await fixture(t);
 const groups=await Promise.all(['a','b'].map(async (prefix,index)=>{
  const members=[90,90,90,89+index].map((length,n)=>(prefix+n).padEnd(length,'x'));
  const legacy='memory-sources:'+Buffer.from(JSON.stringify(members)).toString('base64url');
  assert.equal(legacy.length,index===0?511:513);
  const automaticGrants=members.map(sourceId=>({sourceId,inputKey:'fixture',scope:'memory.default'})).reverse();
  await insertJob(store,{id:prefix,evidenceIds:[],automaticGrants,status:'waiting_for_input'});
  return {members,legacy,prefix,automaticGrants};
 }));
 const app=Fastify({routerOptions:{maxParamLength:1024}});
 app.setErrorHandler((error,_req,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send());
 registerActivity(app,activity,req=>req.headers.authorization==='Bearer collector');t.after(()=>app.close());
 const listed=(await activity.page({kind:'memory'})).items;
 assert.equal(listed.length,2);assert.equal(new Set(listed.map(group=>group.id)).size,2);
 assert.equal(listed[0].id.length,listed[1].id.length);assert.ok(listed[0].id.length<100);
 for(const {members,legacy,prefix,automaticGrants} of groups){
  const work=(await activity.page({sourceId:members[0]})).items[0];
  assert.ok(listed.some(item=>item.id===work.id));
  const url='/api/work-activity/'+encodeURIComponent(work.id);
  const detail=await app.inject({url});assert.equal(detail.statusCode,200,detail.body);
  assert.deepEqual(detail.json().technical.operationIds,['memory:'+prefix]);
  assert.deepEqual((await app.inject({url:url+'/memory-results'})).json(),{ids:[],total:0,nextCursor:null});
  for(const suffix of ['','/memory-results'])assert.equal((await app.inject({url:url+suffix,headers:{authorization:'Bearer collector'}})).statusCode,403);
  const legacyUrl='/api/work-activity/'+encodeURIComponent(legacy);
  const expectedLegacyStatus=legacy.length>512?400:404;
  assert.equal((await app.inject({url:legacyUrl})).statusCode,expectedLegacyStatus);
  assert.equal((await app.inject({url:legacyUrl+'/memory-results'})).statusCode,expectedLegacyStatus);
  await store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{automaticGrants}',$1::jsonb) WHERE id=$2", [JSON.stringify(automaticGrants.reverse()),prefix]);
  const reopened=new ActivityProjection(store,new Operations(store));
  assert.equal((await reopened.page({sourceId:members[0]})).items[0].id,work.id);
  assert.equal((await reopened.detail(work.id)).state,'needs_input');
  await assert.rejects(async ()=>await reopened.memoryResults('memory-sources:'+Buffer.from(JSON.stringify(members.slice(1))).toString('base64url'),undefined,5),{statusCode:404});
 }
 assert.equal((await app.inject({url:'/api/work-activity/'+'x'.repeat(513)})).statusCode,400);
});

test('question work links follow only the asking job and its descendants inside a connected group',async t=>{
 const {store,activity}=await fixture(t);
 const grants=['one','two'].map(sourceId=>({sourceId,inputKey:'generated',scope:'memory.default'}));
 const ids=['01','02','03'].map(n=>'00000000-0000-4000-8000-0000000000'+n);
 for(const id of ids)await store.db.run('INSERT INTO memories(id,created_at,json) VALUES($1,$2,$3)', [id,at,JSON.stringify({id})]);
 await insertJob(store,{id:'asking',evidenceIds:[],status:'waiting_for_input',automaticGrants:grants});
 await insertJob(store,{id:'unrelated',evidenceIds:[],status:'completed',automaticGrant:grants[0],memoryIds:[ids[2]]});
 const links=['memory-family:asking','memory:asking'];
 for(const id of links){
  assert.equal((await activity.detail(id)).state,'needs_input');
  assert.deepEqual((await activity.memoryResults(id,undefined,5)).ids,[]);
 }
 await store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('completed'::text)) WHERE id='asking'");
 await insertJob(store,{id:'reply',evidenceIds:[],status:'completed',continuationOf:'asking',memoryIds:[ids[0]]});
 await insertJob(store,{id:'followup',evidenceIds:[],status:'completed',continuationOf:'reply'});
 await insertBatch(store,'followup',{id:'saved',evidenceRanges:[],status:'completed',memoryIds:[ids[1]]});
 for(const id of links){
  const detail=await activity.detail(id);
  assert.deepEqual(detail.technical.operationIds,['memory:asking','memory:followup','memory:reply']);
  assert.equal(detail.artifacts[0].count,2);
  assert.deepEqual((await activity.memoryResults(id,undefined,5)).ids,ids.slice(0,2));
 }
 await store.db.run('DELETE FROM memories WHERE id=$1', [ids[0]]);
 assert.deepEqual((await activity.memoryResults(links[0],undefined,5)).ids,[ids[1]]);
});

test('question work links still follow a continuation that acquires its own source group',async t=>{
 const {store,activity}=await fixture(t),id='00000000-0000-4000-8000-000000000004';
 const automaticGrant={sourceId:'new-source',inputKey:'generated',scope:'memory.default' as const};
 await store.db.run('INSERT INTO memories(id,created_at,json) VALUES($1,$2,$3)', [id,at,JSON.stringify({id})]);
 await insertJob(store,{id:'manual',evidenceIds:[],status:'completed'});
 await insertJob(store,{id:'child',evidenceIds:[],status:'completed',continuationOf:'manual',automaticGrant,memoryIds:[id]});
 await insertJob(store,{id:'other',evidenceIds:[],status:'waiting_for_input',automaticGrant});
 for(const link of ['memory-family:manual','memory:manual']){
  const detail=await activity.detail(link);
  assert.deepEqual(detail.technical.operationIds,['memory:child','memory:manual']);
  assert.deepEqual((await activity.memoryResults(link,undefined,5)).ids,[id]);
 }
});
