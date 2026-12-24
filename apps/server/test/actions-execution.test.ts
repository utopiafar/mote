import {openTestStore} from './helpers/pg-test-harness.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {ProviderFailure,type QueryResult} from '@mote/shared';
import type {QueryInput} from '@mote/agent';
import {Actions} from '../src/actions.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {hostRun} from './fixtures/host-run.js';
const text='Generated appointment is only proposed.';
const event={title:'Generated event',start:'2099-02-01T09:00:00Z',end:'2099-02-01T10:00:00Z',timeZone:'UTC',allDay:false,location:'',description:''};
const empty=():QueryResult=>({answer:'{"actions":[]}',citations:[],trace:[],runId:randomUUID()});
const answer=(id:string):QueryResult=>({...empty(),answer:JSON.stringify({actions:[{kind:'calendar.create',event,uncertainty:'proposal',sameAs:null,evidence:[{id,quote:text}]}]}),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:text}]});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};};
async function fixture(t:TestContext,query:(input:QueryInput)=>Promise<QueryResult>){const directory=mkdtempSync(join(tmpdir(),'mote-actions-execution-')),store=await openTestStore(directory),sources=new SourceStore(store),files=new FileStore(store,sources);let now=Date.now();const engine=new ExecutionEngine(store,()=>now),actions=new Actions(store,files,query,()=>true,{executor:engine});const extra:(()=>Promise<unknown>)[]=[];t.after(async()=>{for(const close of extra.reverse())await close();await actions.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});});await actions.initialize();await actions.configure({enabled:true,timeZone:'UTC',reviewDeviceIds:[]});await sources.register({id:'fixture',kind:'custom',name:'Generated',deviceId:'fixture',platform:'import'});const add=()=>sources.upsert('fixture',{externalId:randomUUID(),revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text});return {store,sources,files,engine,actions,extra,add,advance:(ms:number)=>now+=ms};}

test('action model work has a real Operation and concurrent ticks execute one immutable intake only once',async t=>{
 const entered=deferred(),release=deferred();let calls=0,trace:QueryInput['traceContext'];const f=await fixture(t,async input=>{calls++;trace=input.traceContext;entered.resolve();await release.promise;return answer(input.evidenceIds![0]);});const record=await f.add();
 const running=f.actions.tick();await entered.promise;const step=(await f.engine.get('actions:'+trace!.jobId))!;assert.equal(step.state,'running');assert.equal(trace!.operationId,step.operationId);assert.ok(await f.store.db.get("SELECT 1 FROM jobs WHERE operation_id=$1 AND EXISTS(SELECT 1 FROM jsonb_array_elements(ancestors_json) a WHERE (a.value#>>'{op}')=$2)", [step.operationId,'capture:'+record.id]));await f.engine.tick();assert.equal(calls,1);release.resolve();await running;await f.actions.tick();assert.equal(calls,1);assert.equal((await f.actions.list()).length,1);assert.equal((await f.actions.progress()).jobs[0].status,'completed');
});

test('another host cancellation revokes action proposal and shared checkpoint commit before abort arrives',async t=>{
 let other!:ExecutionEngine;const f=await fixture(t,async input=>{await other.cancel('actions:'+input.traceContext!.jobId);assert.equal(input.signal!.aborted,false);return answer(input.evidenceIds![0]);});other=new ExecutionEngine(f.store);f.extra.push(()=>other.close());await f.add();await f.actions.tick();assert.equal((await f.actions.list()).length,0);assert.equal((await f.store.db.get("SELECT state FROM jobs WHERE kind='actions.extract'"))!.state,'cancelled');assert.equal((await f.actions.progress()).jobs[0].status,'cancelled');await f.actions.tick();assert.equal((await f.actions.list()).length,0);
});

test('provider quota blocking and Retry-After are engine states and resume only within their grant',async t=>{
 let calls=0;const f=await fixture(t,async()=>{calls++;if(calls===1)throw new ProviderFailure({category:'blocked',code:'provider_quota'});if(calls===2)throw new ProviderFailure({category:'transient',code:'rate_limited',retryAfterMs:60000});return empty();});await f.add();await f.actions.tick();assert.equal((await f.actions.progress()).jobs[0].status,'blocked');assert.equal((await f.actions.progress()).errorCode,'provider_quota');await f.actions.tick();assert.equal(calls,1);await f.actions.retry();await f.actions.tick();assert.equal(calls,2);assert.equal((await f.actions.progress()).jobs[0].status,'pending');await f.actions.tick();assert.equal(calls,2);f.advance(60001);await f.actions.tick();assert.equal(calls,3);assert.equal((await f.actions.progress()).jobs[0].status,'completed');
});

test('legacy action receipts migrate without replay and settings changes cannot publish an in-flight proposal',async t=>{
 let mutate=()=>{};const f=await fixture(t,async input=>{mutate();return answer(input.evidenceIds![0]);});await f.add();mutate=async ()=>await f.actions.configure({...await f.actions.settings(),timeZone:'Asia/Shanghai'});await f.actions.tick();assert.equal((await f.actions.list()).length,0);assert.equal((await f.actions.progress()).errorCode,'action_settings_changed');
 const key='a'.repeat(64);await f.store.db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json)
   VALUES($1,$2,'action_job','completed',$3,$4)`, ['aj:'+key,randomUUID(),key,{offset:0,length:1,fingerprint:'b'.repeat(64),attempts:2}]);const other=new Actions(f.store,f.files,async()=>{throw Error('Completed legacy job must not replay');},()=>false);f.extra.push(()=>other.close());await other.initialize();assert.equal((await other.engine.get('actions:'+key))?.state,'succeeded');assert.equal((await other.engine.get('actions:'+key))?.attempts,2);
});

test('application action analysis usage and semantic children resolve to the admitted parent operation',async t=>{
 const {buildApp}=await import('../src/app.js'),directory=mkdtempSync(join(tmpdir(),'mote-action-operation-api-'));let node:Awaited<ReturnType<typeof buildApp>>;
 node=await buildApp({path:(directory)+'/mote.yaml',privateCredential:{token:'generated-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture-model',baseUrl:'https://synthetic.invalid',apiKey:'generated',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}},{agent:{configured:true,close:async()=>{},query:async(input,lease)=>{
  lease?.onFinalizer?.('host');
  if((await node.executor.get(input.traceContext!.jobId!))?.kind==='context-dag.semantic'){const id=input.evidenceIds![0];hostRun(input);return {...empty(),answer:JSON.stringify({summary:'Generated appointment',evidence:[{id,quote:text}],events:[],memoryCandidates:[],actionCues:[{kind:'calendar.create',event,uncertainty:'proposed',evidence:[{id,quote:text}]}]}),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:text}]};}
  assert.equal(input.skill,'calendar-extraction');assert.equal((await node.executor.get('actions:'+input.traceContext!.jobId))?.operationId,input.traceContext!.operationId);hostRun(input);return answer(input.evidenceIds![0]);
 }}});t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});assert.equal(node.actions.engine,node.executor);
 await authorizeFixtureModels(node);
 await node.sources.register({id:'fixture',kind:'custom',name:'Generated',deviceId:'fixture',platform:'import'});await node.sources.upsert('fixture',{externalId:'one',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text});await node.actions.saveSettings({revision:node.configService.revision,authorizationRevision:await node.actions.authorizationRevision(),settings:{enabled:true,timeZone:'UTC',reviewDeviceIds:[]}});await node.actions.tick();assert.equal((await node.actions.list()).length,1);const step=(await node.store.db.get("SELECT operation_id FROM jobs WHERE kind='actions.extract'"))!;const receipt=JSON.parse(String((await node.store.db.get("SELECT json::text AS json FROM model_usage WHERE (json#>>'{attribution,moduleId}')='actions'"))!.json));assert.equal(receipt.attribution.operationId,step.operation_id);assert.ok(receipt.attribution.jobId);assert.ok(await node.store.db.get("SELECT 1 FROM jobs WHERE ancestors_json!='[]' AND EXISTS(SELECT 1 FROM jsonb_array_elements(ancestors_json) a WHERE (a.value#>>'{op}')=$1)", [String(step.operation_id)]));
});


test('deleted and superseded action inputs do not leave global failure alerts or hide another valid failure',async t=>{
 const f=await fixture(t,async()=>{throw new Error('Generated processing failure');});
 const first=await f.add();await f.actions.tick();assert.equal((await f.actions.progress()).errorCode,'action_analysis_failed');
 await f.store.delete(first.id);assert.deepEqual((await f.actions.progress()).jobs,[]);assert.equal((await f.actions.progress()).error,null);
 assert.equal((await f.store.db.get("SELECT count(*) n FROM jobs WHERE kind='actions.extract' AND state='failed'"))!.n,1,'historical execution remains');
 const other=await f.add();await f.actions.tick();assert.equal((await f.actions.progress()).errorCode,'action_analysis_failed');
 const stale=await f.sources.upsert('fixture',{externalId:'versioned',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text});
 await f.actions.tick();await f.sources.upsert('fixture',{externalId:'versioned',revision:'2',observedAt:'2026-01-02T00:00:00Z',kind:'message',layer:'original',text:'Generated revised evidence'});
 assert.equal((await f.actions.progress()).jobs.find(j=>j.status==='stale')?.count,1);
 assert.equal((await f.actions.progress()).jobs.find(j=>j.status==='failed')?.count,1,'another independent current failure remains counted');
 assert.equal((await f.actions.progress()).errorCode,'action_analysis_failed');
 await f.store.delete(other.id);assert.equal((await f.actions.progress()).error,null,'retained superseded evidence is information, not a current failure');
 assert.ok(await f.store.db.get('SELECT 1 FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND id=$1', [stale.id]));
});

for(const outcome of ['ready','changed','blocked'] as const)test(`action dependency ${outcome} preserves waiting, original validity and blocked retry boundaries`,async t=>{
 const {buildApp}=await import('../src/app.js'),directory=mkdtempSync(join(tmpdir(),'mote-action-semantic-wait-')),entered=deferred(),release=deferred();
 let semanticCalls=0,actionCalls=0,node:Awaited<ReturnType<typeof buildApp>>;
 node=await buildApp({path:(directory)+'/mote.yaml',privateCredential:{token:'generated-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture-model',baseUrl:'https://synthetic.invalid',apiKey:'generated',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}},{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async(input,lease)=>{
  lease?.onFinalizer?.('host');
  if((await node.executor.get(input.traceContext!.jobId!))?.kind==='context-dag.semantic'){
   semanticCalls++;entered.resolve();await release.promise;
   if(outcome==='blocked'){hostRun(input,{terminal:'failed'});throw new ProviderFailure({category:'blocked',code:'provider_quota'});}
   const id=input.evidenceIds![0];hostRun(input);return {...empty(),answer:JSON.stringify({summary:'Generated appointment',evidence:[{id,quote:text}],events:[],memoryCandidates:[],actionCues:[{kind:'calendar.create',event,uncertainty:'proposed',evidence:[{id,quote:text}]}]}),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:text}]};
  }
  assert.equal(input.skill,'calendar-extraction');actionCalls++;hostRun(input);return answer(input.evidenceIds![0]);
 }}});
 t.after(async()=>{release.resolve();await node.app.close();rmSync(directory,{recursive:true,force:true});});await authorizeFixtureModels(node);
 await node.sources.register({id:'fixture',kind:'custom',name:'Generated',deviceId:'fixture',platform:'import'});
 const record=await node.sources.upsert('fixture',{externalId:'one',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text});
 await node.actions.saveSettings({revision:node.configService.revision,authorizationRevision:await node.actions.authorizationRevision(),settings:{enabled:true,timeZone:'UTC',reviewDeviceIds:[]}});
 await node.store.archive.aggregate(32);
 const segment=(await node.store.db.get("SELECT a.id FROM item_outputs a JOIN evidence_links i ON i.owner_type='ctx_artifact' AND i.owner_id=a.id AND i.role='input' WHERE i.target_id=$1 AND a.kind='ctx_artifact' AND a.metadata_json->>'kind'='segment' AND a.metadata_json#>>'{metadata,complete}'='true'", [record.id]))!;
 const semantic=(await node.workflows.enqueue([{name:'semantic',processor:'mote.segment-understanding',inputs:[],artifactInputs:[{id:String(segment.id),revision:(await node.store.archive.revision(String(segment.id)))!}],config:{artifactId:String(segment.id),modelFingerprint:node.featureServices.semanticSelection().fingerprint}}])).semantic;
 const running=node.workflows.tick();await entered.promise;
 await node.actions.tick();
 const original=(await node.store.db.get("SELECT id,operation_id,state,error,available_at FROM jobs WHERE kind='actions.extract'"))!;
 assert.equal(original.state,'waiting','A live semantic dependency is not changed evidence');assert.equal(actionCalls,0);assert.equal((await node.actions.list()).length,0);
 if(outcome==='changed')await node.sources.upsert('fixture',{externalId:'one',revision:'2',observedAt:'2026-01-02T00:00:00Z',kind:'message',layer:'original',text:'Generated changed appointment original.'});
 release.resolve();await running;
 assert.equal((await node.executor.get(semantic))!.state,outcome==='blocked'?'blocked':outcome==='changed'?'superseded':'succeeded');
 // Let the existing bounded dependency wait expire; do not retry or rewrite its durable state.
 await new Promise(resolve=>setTimeout(resolve,Math.max(0,Number(original.available_at)-Date.now()+20)));
 if(outcome==='changed')await node.executor.drain([String(original.id)]);else await node.actions.tick();
 const settled=(await node.executor.get(String(original.id)))!;
 assert.equal(settled.operationId,original.operation_id);assert.equal(settled.state,outcome==='ready'?'succeeded':outcome==='changed'?'superseded':'blocked');
 if(outcome==='changed')assert.equal(settled.error,'input_changed','The original validity guard still rejects changed evidence before execution');
 if(outcome==='blocked')assert.equal(settled.error,'semantic_processing_blocked');
 assert.equal(semanticCalls,1);assert.equal(actionCalls,outcome==='ready'?1:0);assert.equal((await node.actions.list()).length,outcome==='ready'?1:0);
 for(let tick=0;tick<2;tick++){if(outcome==='changed')await node.executor.drain([String(original.id)]);else await node.actions.tick();}
 assert.equal(semanticCalls,1);assert.equal(actionCalls,outcome==='ready'?1:0);assert.equal((await node.actions.list()).length,outcome==='ready'?1:0);assert.equal((await node.executor.get(String(original.id)))!.state,settled.state);
});
