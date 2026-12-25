import {setAgentView} from './fixtures/agent-view.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {sha256} from '../src/evidence-store.js';
import {Connections} from '../src/connections.js';
import {ConfigService} from '../src/config-service.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {contentFileExists} from '../src/private-storage.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';
import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {randomUUID} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {Context} from '@deepseek-ai/cordis';
import {FeatureRoutes,FeatureScope} from '../src/features/index.js';
import {buildApp} from '../src/app.js';
import {createInsightSnapshot} from '../src/insight-snapshots.js';
import {contextBundle} from '../src/context-bundle.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {ConnectorManifest} from '../src/connectors/registry.js';
import {setTimeout as delay} from 'node:timers/promises';
test('context bundles continue past the former 300-stop instead of declaring the remaining sessions absent',async()=>{
  const sessions=Array.from({length:301},(_,index)=>({id:`mat_${String(index).padStart(64,'0')}`,ref:`material:mat_${String(index).padStart(64,'0')}@${'a'.repeat(64)}`,revision:'a'.repeat(64),kind:'mote.coding-session',title:`Generated session ${index}`,
    origin:{sourceId:'generated-coding',deviceId:'generated-device',projectKey:index===300?'generated-project':'other-project',sessionId:`session-${index}`,firstAt:'2026-09-24T01:00:00.000Z'},
    coverage:{state:'complete'},createdAt:'2026-09-24T01:00:00.000Z',updatedAt:'2026-09-24T01:00:00.000Z'}));
  const encode=(index:number)=>Buffer.from(JSON.stringify({index})).toString('base64url');
  const query={memories:async()=>({items:[],nextCursor:null}),materialCatalog:async({cursor}:{cursor?:string})=>{
    const index=cursor?Number(JSON.parse(Buffer.from(cursor,'base64url').toString()).index):0;
    return {items:index<sessions.length?[sessions[index]]:[],nextCursor:index<sessions.length-1?encode(index+1):null};
  }};
  const bundle=await contextBundle({queryPage:()=>({items:[],nextCursor:null})} as never,query as never,{projectKey:'generated-project'});
  assert.equal(bundle.recentSessions.length,1);assert.equal(bundle.recentSessions[0]!.id,sessions[300]!.id);
});

test('server feature disposal revokes routes without deleting retained data',async t=>{
  const app=Fastify(),root=new Context(),host=new FeatureRoutes(root,app);let retained=1;
  const fiber=await host.install({id:'fixture.feature',version:'1',mount:server=>server.get('/fixture',async()=>({retained}))});
  t.after(async()=>{await app.close();await root.fiber.dispose();});
  assert.equal((await app.inject('/fixture')).json().retained,1);
  assert.ok(host.registry.inventory().capabilities.some(c=>c.id==='http:GET:/fixture'));
  await fiber.dispose();assert.equal(host.registry.inventory().capabilities.length,0);
  assert.equal((await app.inject('/fixture')).statusCode,503);assert.equal(retained,1);
});
test('small Coding upload flows through feature routes to pinned owner and real Agent projections',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-feature-fixture-'));
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-fixture-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
  const node=await buildApp(config);t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const headers={authorization:'Bearer '+config.privateCredential!.token,'x-mote-ingress-version':'2'};
  const call=(url:string,method:'GET'|'POST'|'DELETE'='GET',payload?:unknown)=>node.app.inject({url,method,headers,payload});
  await setAgentView(node.app,headers);
  for(const url of ['/api/features','/api/coding/uploads','/api/agent-view/catalog','/api/agent-view/events'])assert.equal((await node.app.inject(url)).statusCode,401);
  assert.equal((await call('/api/sources','POST',{id:'fixture-coding',name:'Generated Coding',kind:'coding-agent',deviceId:'fixture-device',platform:'macos'})).statusCode,200);
  const event=(i:number)=>({externalId:'event-'+i,revision:'1',observedAt:`2026-09-24T01:00:0${i}.000Z`,kind:'message',layer:'original',text:`Generated event ${i}: everyday plugin fixture`,document:{contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-project',sessionId:'generated-session',eventId:'event-'+i,role:'user',attribution:'human',part:0,parts:1}}});
  const sent=await call('/api/sources/fixture-coding/items/batch','POST',{items:[event(0),event(1),event(2)]});assert.equal(sent.statusCode,200,sent.body);
  assert.ok(sent.json().receipts.every((r:any)=>r.receipt.state==='received'));
  assert.equal((await call('/api/coding/uploads')).json().items[0].received.events,3);
  assert.equal((await call('/api/sources/fixture-coding/items/batch','POST',{items:[event(0)]})).statusCode,200);
  assert.equal((await call('/api/coding/uploads')).json().items[0].received.events,3,'retry does not duplicate events');
  await node.sourcePipelines.tick();
  const materials=(await call('/api/agent-view/materials')).json();assert.equal(materials.items.length,1);
  const material=materials.items[0];assert.equal(material.kind,'mote.coding-session');
  const scope={after:'2026-09-24T00:00:00.000Z',before:'2026-09-25T00:00:00.000Z'};
  const snapshot=await createInsightSnapshot(node.store,'generated-snapshot',scope,node.featureServices.evidenceReader);
  assert.equal(snapshot.coverage.materialRecords,1);assert.equal(snapshot.coverage.measured.observedDurationMs,0);assert.ok(!snapshot.coverage.limitations.includes('no_records_in_scope'));
  const selection=await node.featureServices.evidenceReader.memorySelection(scope);
  assert.ok(selection.evidenceIds.length>0);assert.ok((await Promise.all(selection.evidenceIds.map(async id=>await node.materials.isCurrentEvidence(id)))).every(Boolean));
  const bundle=await withFixtureOwnerModelWork(node,()=>contextBundle(node.featureServices.evidenceReader,node.featureServices.archiveReader,{maxCharacters:1000,projectKey:'generated-project'}));
  assert.equal(bundle.recentSessions.length,1);assert.ok(JSON.stringify(bundle).length<=1000);
  assert.equal((await withFixtureOwnerModelWork(node,()=>contextBundle(node.featureServices.evidenceReader,node.featureServices.archiveReader,{projectKey:'other-project'}))).recentSessions.length,0);

  const read=(await call('/api/agent-view/material-read?ref='+encodeURIComponent(material.ref))).json();assert.match(read.text,/Generated event 2/);
  assert.equal((await call('/api/agent-view/materials?deviceId=unrelated')).json().items.length,0);
  assert.equal((await call('/api/agent-view/material-read?ref='+encodeURIComponent(material.ref)+'&deviceId=unrelated')).statusCode,404);
  assert.deepEqual((await call('/api/agent-view/materials')).json(),await withFixtureOwnerModelWork(node,()=>node.featureServices.archiveReader.materialCatalog!({limit:12})));
  const inventory=(await call('/api/features')).json();
  for(const surface of ['ingress','upload','data','command','agent'])assert.ok(inventory.capabilities.some((c:any)=>c.surface===surface),surface);
  assert.ok(inventory.capabilities.some((c:any)=>c.featureId==='mote.notes'&&c.id==='http:POST:/api/notes'));
  assert.ok(inventory.capabilities.some((c:any)=>c.featureId==='mote.files'&&c.surface==='upload'));
  assert.ok(inventory.capabilities.some((c:any)=>c.featureId==='mote.sources'&&c.id==='http:PATCH:/api/sources/:id'&&c.state==='active'));
  assert.equal(inventory.features.filter((feature:any)=>feature.id==='mote.sources').length,1);
  assert.doesNotMatch(JSON.stringify(inventory),/generated-fixture-token|fixture-only/);
  assert.equal((await call('/api/agent-view/catalog?path=%2Fetc')).statusCode,400);
  assert.equal((await call('/api/agent-view/material-read?ref='+encodeURIComponent('archive:raw-hidden'))).statusCode,400);
  await call('/api/sources/fixture-coding/items/batch','POST',{items:[event(3)]});await node.sourcePipelines.tick();
  assert.notEqual((await createInsightSnapshot(node.store,'next-snapshot',scope,node.featureServices.evidenceReader)).scopeFingerprint,snapshot.scopeFingerprint);
  assert.equal((await call('/api/agent-view/material-read?ref='+encodeURIComponent(material.ref))).statusCode,404,'old ref cannot regain Agent access');
  assert.equal((await call('/api/materials/'+material.id+'/read?revision='+material.revision)).statusCode,200,'owner can inspect retained revision');
  const captures=Array.from({length:500},()=>({id:randomUUID(),deviceId:'generated-bundle-device',deviceName:'Generated',platform:'macos',source:'activity',capturedAt:'2026-09-24T00:00:00.000Z',durationMs:0,appId:'fixture',appName:'Generated',privacy:{excluded:false,redacted:false,mode:'none',collection:'activity'}}));
  const bulk=await node.app.inject({url:'/api/captures/bundle',method:'POST',headers:{...headers,'content-type':'application/gzip'},payload:gzipSync(captures.map(record=>JSON.stringify(record)).join('\n'))});
  assert.equal(bulk.statusCode,200,bulk.body);assert.equal(bulk.json().results.length,500);assert.ok(bulk.json().results.every((row:{status:number})=>row.status===201));
  await call('/api/source-pipelines/fixture-coding','DELETE');
  assert.equal((await call('/api/agent-view/materials')).json().items.length,0);
  await node.featureRoutes.dispose('mote.materials');assert.equal((await call('/api/materials')).statusCode,503);await assert.rejects(async()=>node.featureServices.archiveReader.materialCatalog!({}),{statusCode:503});
});

test('feature scope stops recurring work and releases resources exactly once',async t=>{
 const app=Fastify(),root=new Context(),host=new FeatureRoutes(root,app);let ticks=0,closes=0;
 await host.install({id:'fixture.lifecycle',version:'1',mount:(server,scope)=>{scope.every(5,()=>{ticks++;});scope.defer(()=>{closes++;});server.get('/lifecycle',async()=>({ticks}));}});
 await app.ready();t.after(async()=>{await host.close();await app.close();await root.fiber.dispose();});
 await new Promise(resolve=>setTimeout(resolve,25));assert.ok(ticks>0);
 host.stop();const stopped=ticks;await new Promise(resolve=>setTimeout(resolve,25));
 assert.equal(ticks,stopped);assert.equal(closes,0);assert.ok(host.registry.inventory().capabilities.length>0);assert.equal((await app.inject('/lifecycle')).statusCode,503);
 await host.dispose('fixture.lifecycle');assert.equal(closes,1);
});

test('stopping a feature blocks admission but keeps resources until disposal',async()=>{
 const scope=new FeatureScope();let work=0,disposed=0;
 scope.defer(()=>{disposed++;});scope.stop();
 await scope.run(()=>{work++;});assert.equal(work,0);assert.equal(disposed,0);
 await Promise.all([scope.close(),scope.close()]);assert.equal(disposed,1);
});

test('Ask plugin stop cancels owned execution while feature disposal and Insight/Import disposal fence their own late results',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-feature-stop-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-feature-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 let release!:()=>void,entered!:()=>void,importSignal:AbortSignal|undefined;
 const held=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
 let querySignal:AbortSignal|undefined;
 const node=await buildApp(config,{agent:{configured:true,close:async()=>{},query:async input=>{querySignal=input.signal;await held;return {answer:'Generated late answer',citations:[],trace:[],runId:randomUUID()};}},prepareImport:async input=>{importSignal=input.signal;entered();await held;throw Error('Generated late parser failure');}});
 t.after(async()=>{release();await node.app.close();rmSync(directory,{recursive:true,force:true});});await node.app.ready();
 const queryId=randomUUID(),insightId=randomUUID(),insights=node.insightRuns;let insightSignal:AbortSignal|undefined;
 await withFixtureOwnerModelWork(node,async()=>await node.queryRuns.start(queryId,{question:'Generated disposal query'}));
 await insights.start(insightId,{},async(_observe,signal)=>{insightSignal=signal;await held;return {runId:randomUUID(),answer:'Generated late report',citations:[],trace:[]};});
 const imported=await node.imports.create({files:[{name:'generated.txt',dataBase64:Buffer.from('Generated input').toString('base64')}],instruction:'Generate a preview',processing:'preview'});
 const preparing=node.imports.prepare(imported.id);await started;await new Promise(resolve=>setImmediate(resolve));
 await Promise.all(['mote.ask','mote.insights','mote.imports'].map(feature=>node.featureRoutes.dispose(feature)));
 // A feature route only revokes its HTTP contribution; the Ask plugin's durable receipt keeps running.
 assert.equal(querySignal?.aborted,false);assert.equal((await node.queryRuns.get(queryId)).status,'running');
 await Promise.all([node.queryRunServices.stop('disabled'),node.insightServices.stop('disabled'),node.importServices.stop('disabled')]);
 assert.equal(querySignal?.aborted,true);assert.equal(insightSignal?.aborted,true);assert.equal(importSignal?.aborted,true);
 assert.equal((await node.queryRuns.get(queryId)).status,'cancelled');assert.equal((await insights.get(insightId)).status,'cancelled');assert.equal((await node.imports.get(imported.id)).status,'cancelled');
 await assert.rejects(async ()=>await node.queryRuns.start(randomUUID(),{question:'Generated closed query'}),{statusCode:503});
 await assert.rejects(node.imports.prepare(imported.id),{statusCode:503});
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 for(const path of ['/api/query-runs','/api/insight-runs','/api/imports'])assert.equal((await node.app.inject({url:path,headers})).statusCode,503);
 assert.equal((await node.app.inject({url:'/api/devices',headers})).statusCode,200,'unrelated feature remains live');
 release();await preparing;await new Promise(resolve=>setImmediate(resolve));
 assert.equal((await node.store.insights()).items.length,0);assert.equal((await insights.get(insightId)).status,'cancelled');assert.equal((await node.imports.get(imported.id)).status,'cancelled');
});

test('Import scope cancels initial container expansion and removes late temporary output while retaining the original',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-feature-container-stop-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-feature-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 const node=await buildApp(config);t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});await node.app.ready();
 let entered!:()=>void,release!:()=>void,settled!:()=>void,signal:AbortSignal|undefined,output='';
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve),finished=new Promise<void>(resolve=>settled=resolve);
 node.imports.intake.registerContainer({id:'fixture.uncooperative-container',version:'1',priority:100,probe:()=>true,
  expand:async input=>{signal=input.signal;output=input.output;entered();await held;mkdirSync(output,{recursive:true});
   const path=join(output,'late.txt');writeFileSync(path,'Generated late expanded content');settled();return {files:[{name:'late.txt',path,bytes:31}]};}});
 const creating=node.imports.create({files:[{name:'generated.container',dataBase64:Buffer.from('Generated original container').toString('base64')}],processing:'preview'});
 const rejected=assert.rejects(creating,{name:'AbortError'});await started;
 await node.importServices.close();await rejected;
 assert.equal(signal?.aborted,true);assert.equal((await node.imports.list())[0]?.status,'cancelled');
 assert.equal((await node.imports.list())[0]?.archive.files,1,'the explicitly uploaded original stays archived');
 assert.equal(existsSync(output),false);release();await finished;
 // The container settles before its asynchronous recursive removal finishes.
 for(const end=Date.now()+2000;existsSync(output)&&Date.now()<end;)await delay(5);
 assert.equal(existsSync(output),false,'temporary output from an ignored cancellation is swept after settlement');
 assert.equal((await node.imports.list())[0]?.archive.files,1,'late container results cannot publish new archived files');
});

test('Import scope disposes a running binary-upload worker and retains resumable acknowledged parts',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-feature-upload-stop-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-feature-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 const node=await buildApp(config);t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});await node.app.ready();
 const headers={authorization:'Bearer '+config.privateCredential!.token},body=Buffer.alloc(8*1024*1024,71);
 const begun=(await node.app.inject({url:'/api/import-uploads',method:'POST',headers,payload:{name:'generated-large.bin',sizeBytes:body.length}})).json();
 for(let part=0;part<2;part++)assert.equal((await node.app.inject({url:`/api/import-uploads/${begun.id}/parts/${part}`,method:'PUT',headers:{...headers,'content-type':'application/octet-stream'},payload:body.subarray(part*begun.partBytes,(part+1)*begun.partBytes)})).statusCode,200);
 let entered!:()=>void,signal:AbortSignal|undefined;const started=new Promise<void>(resolve=>entered=resolve);
 const originals=node.featureServices.archivedFiles,putUpload=originals.putUpload.bind(originals);
 originals.putUpload=async(...args)=>{signal=args[4];entered();return putUpload(...args);};
 const committing=node.app.inject({url:`/api/import-uploads/${begun.id}/commit`,method:'POST',headers});await started;
 await node.importServices.close();const response=await committing;
 assert.equal(signal?.aborted,true);assert.notEqual(response.statusCode,200);
 assert.equal((await node.store.db.get("SELECT count(*) n FROM items WHERE kind='archived_file'"))!.n,0);
 assert.equal((await node.store.db.get("SELECT count(*) n FROM file_control_state WHERE kind='asset_pin'"))!.n,0);
 const session=JSON.parse(readFileSync(join(directory,'import-uploads',`${begun.id}.session.json`),'utf8')) as {parts:Record<string,unknown>};
 assert.equal(Object.keys(session.parts).length,2);
 assert.equal(contentFileExists(join(directory,'import-uploads',begun.id,'0')),true);
 assert.equal(contentFileExists(join(directory,'import-uploads',begun.id,'1')),true);
 assert.equal((await node.app.inject({url:'/api/import-uploads',method:'POST',headers,payload:{name:'new.bin',sizeBytes:0}})).statusCode,503);
});


test('feature close waits for work, retires capabilities last, and attempts every failing disposer',async()=>{
 const scope=new FeatureScope(),events:string[]=[];
 let release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);
 const work=scope.run(async()=>{events.push('running');await held;events.push('settled');});await Promise.resolve();
 scope.defer(()=>{events.push('first');throw Error('generated first cleanup failure');});
 scope.defer(()=>{events.push('second');throw Error('generated second cleanup failure');});
 scope.retire(()=>{events.push('retired');});
 let closed=false;const closing=scope.close();void closing.finally(()=>{closed=true;}).catch(()=>{});
 assert.equal(scope.close(),closing);await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal(closed,false);assert.deepEqual(events,['running','second','first']);
 release();await work;await assert.rejects(closing,(error:unknown)=>error instanceof AggregateError&&error.errors.length===2);
 assert.deepEqual(events,['running','second','first','settled','retired']);
});

const startupConfig=(directory:string):ConfigurationPlatformOptions=>({path:(directory)+'/mote.yaml',privateCredential:{token:'generated-startup-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}});
for(const boundary of ['connections','connector','feature','config-start'] as const)test(`startup reclaims the PostgreSQL pool, plugins, and config after ${boundary} initialization fails`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-startup-cleanup-')),config=startupConfig(directory),failure=Error('Generated '+boundary+' startup failure');
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 let closedStore:Store|undefined,closedPipelines=0,closedConfig=0,connectorManifests:ConnectorManifest[]|undefined;
 const storeClose=Store.prototype.close,pipelineClose=SourcePipelineRuntime.prototype.close,configClose=ConfigService.prototype.close;
 t.mock.method(Store.prototype,'close',async function(this:Store){closedStore=this;return await storeClose.call(this);});
 t.mock.method(SourcePipelineRuntime.prototype,'close',function(this:SourcePipelineRuntime){closedPipelines++;return pipelineClose.call(this);});
 t.mock.method(ConfigService.prototype,'close',function(this:ConfigService){closedConfig++;return configClose.call(this);});
 if(boundary==='connections')t.mock.method(Connections.prototype,'init',async()=>{throw failure;});
 if(boundary==='connector'){
   const module=join(directory,'generated-failing-connector.mjs');
   writeFileSync(module,`export const events=[];export default {apiVersion:1,id:'generated-failure',sourceKinds:['custom'],create(){return {init:async()=>{throw Error('Generated connector startup failure')},close:()=>{events.push('closed')}}}};`);
   connectorManifests=[(await import(module)).default];
 }
 if(boundary==='feature'){
   const install=FeatureRoutes.prototype.install;let count=0;
   t.mock.method(FeatureRoutes.prototype,'install',async function(this:FeatureRoutes,...args:Parameters<typeof install>){if(++count===3)throw failure;return install.apply(this,args);});
 }
 if(boundary==='config-start'){
   const reload=ConfigService.prototype.reload;
   t.mock.method(ConfigService.prototype,'reload',async function(this:ConfigService){await reload.call(this);throw failure;});
 }
 await assert.rejects(buildApp(config,connectorManifests?{connectorManifests}:undefined),error=>{assert.match(String(error instanceof AggregateError?error.cause:error),/Generated .* startup failure/);return true;});
 assert.ok(closedStore);await assert.rejects(async ()=>await closedStore!.db.get('SELECT 1'),/Cannot use a pool after calling end on the pool/);assert.ok(closedPipelines>0);assert.ok(closedConfig>0);
 if(boundary==='connector'){const module=await import(join(directory,'generated-failing-connector.mjs'));assert.deepEqual(module.events,['closed']);}
 // Reopen the same generated vault and diagnostics lock through the actual HTTP entrypoint.
 t.mock.restoreAll();const restarted=await buildApp(config);
 assert.equal((await restarted.app.inject('/api/health')).statusCode,200);await restarted.app.close();await restarted.app.close();
});

test('startup preserves its cause and closes other resources after a disposer fails',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-startup-cleanup-error-')),failure=Error('Generated connection startup failure'),cleanup=Error('Generated connection cleanup failure');
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 t.mock.method(Connections.prototype,'init',async()=>{throw failure;});
 const close=Connections.prototype.close;t.mock.method(Connections.prototype,'close',async function(this:Connections){await close.call(this);throw cleanup;});
 let storeClosed=false;const storeClose=Store.prototype.close;t.mock.method(Store.prototype,'close',async function(this:Store){await storeClose.call(this);storeClosed=true;});
 await assert.rejects(buildApp(startupConfig(directory)),(error:unknown)=>{assert.ok(error instanceof AggregateError);assert.equal(error.cause,failure);assert.equal(error.errors[0],failure);assert.ok(error.errors.slice(1).some(item=>item instanceof AggregateError&&item.errors.includes(cleanup)));return true;});
 assert.equal(storeClosed,true);
});


test('server shutdown reports disposer failures after closing the PostgreSQL pool and every remaining resource',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-shutdown-errors-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const node=await buildApp(startupConfig(directory));await node.app.ready();
 const close=node.connections.close.bind(node.connections),failure=Error('Generated close failure');
 t.mock.method(node.connections,'close',async()=>{await close();throw failure;});
 await assert.rejects(node.app.close(),(error:unknown)=>error instanceof AggregateError&&error.errors.includes(failure));
 await assert.rejects(async ()=>await node.store.db.get('SELECT 1'),/Cannot use a pool after calling end on the pool/);assert.equal(existsSync(join(directory,'logs','central.lock')),false);
});


const containsFailure=(error:unknown,failure:Error):boolean=>error===failure||error instanceof AggregateError&&error.errors.some(item=>containsFailure(item,failure));
for(const method of ['dispose','close'] as const)test(`feature host ${method} reports scope failures that Cordis effect cleanup would otherwise swallow`,async t=>{
 const app=Fastify(),root=new Context(),host=new FeatureRoutes(root,app),events:string[]=[],failure=Error('Generated feature cleanup failure');
 t.after(async()=>{await Promise.allSettled([host.close(),app.close()]);await root.fiber.dispose();});
 await host.install({id:'fixture.failing-scope',version:'1',mount:(child,scope)=>{
   scope.defer(()=>{events.push('released');});scope.defer(()=>{events.push('failed');throw failure;});child.get('/failing-scope',async()=>({ok:true}));
 }});
 assert.equal((await app.inject('/failing-scope')).statusCode,200);
 const closing=method==='dispose'?host.dispose('fixture.failing-scope'):host.close();
 assert.equal(method==='dispose'?host.dispose('fixture.failing-scope'):host.close(),closing);
 await assert.rejects(closing,error=>containsFailure(error,failure));assert.deepEqual(events,['failed','released']);
 assert.equal((await app.inject('/failing-scope')).statusCode,503);assert.equal(host.registry.inventory().capabilities.length,0);
});

test('app close reports an installed feature scope cleanup failure and still releases the PostgreSQL pool and diagnostics',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-feature-cleanup-failure-')),failure=Error('Generated installed feature cleanup failure');
 t.after(()=>rmSync(directory,{recursive:true,force:true}));const node=await buildApp(startupConfig(directory));
 await node.featureRoutes.install({id:'fixture.app-close-failure',version:'1',mount:(child,scope)=>{scope.defer(()=>{throw failure;});child.get('/fixture-close',async()=>({ok:true}));}});
 assert.equal((await node.app.inject({url:'/fixture-close',headers:{authorization:'Bearer '+startupConfig(directory).token}})).statusCode,200);
 await assert.rejects(node.app.close(),error=>containsFailure(error,failure));
 await assert.rejects(async ()=>await node.store.db.get('SELECT 1'),/Cannot use a pool after calling end on the pool/);assert.equal(existsSync(join(directory,'logs','central.lock')),false);
});


test('final app shutdown joins an issued file provider before retiring its plugins and Store',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-file-final-close-'));let entered!:()=>void,release!:()=>void,disposed=0;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 const node=await buildApp(startupConfig(directory),{transcriptionProvider:{transcribe:async()=>{entered();await held;assert.equal(disposed,0);assert.ok(await node.store.db.get('SELECT 1'));return {durationMs:1000,segments:[{startMs:0,endMs:1000,text:'Generated held host provider'}]};}}});
 t.after(async()=>{release();await node.app.close();rmSync(directory,{recursive:true,force:true});});
 await node.processing.runtime.ready;node.processing.runtime.context.effect(()=>()=>{disposed++;});
 const settings={...node.processing.currentSettings(),enabled:true,audioProcessor:'audio.http',endpoint:'http://127.0.0.1:9009/transcribe',summarize:false};
 await node.processing.save({revision:node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,node.processing.runtime.registry)});
 await node.sources.register({id:'fixture-final-provider',name:'Generated provider',kind:'local-files',deviceId:'fixture',platform:'import',retention:'archive'});
 const bytes=Buffer.alloc(32044);bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(16000,24);bytes.writeUInt32LE(32000,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(32000,40);
 const upload=await node.files.begin({sourceId:'fixture-final-provider',item:{externalId:'generated.wav',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'original',text:'',mimeType:'audio/wav',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});await node.files.part(upload.uploadId,0,bytes,()=>{});const receipt=await node.files.commit(upload.uploadId,()=>{});
 await node.app.ready();const running=node.featureServices.withMediaOwnerIntent(receipt.id,async()=>{await node.processing.retry(receipt.id);await node.processing.tick();});await Promise.race([started,running.then(async ()=>assert.fail('Generated provider did not start: '+JSON.stringify((await node.files.detail(receipt.id)).job))) ]);
 let closed=false;const closing=node.app.close();void closing.then(()=>closed=true);
 await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(closed,false);assert.equal(disposed,0);assert.ok(await node.store.db.get('SELECT 1'));
 release();await Promise.all([closing,running]);assert.equal(disposed,1);await assert.rejects(async ()=>await node.store.db.get('SELECT 1'),/Cannot use a pool after calling end on the pool/);
});
