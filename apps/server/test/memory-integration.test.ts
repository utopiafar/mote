import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {readAgentCredential} from './login-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {buildContextEnvelope,type QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {httpMemoryRequestCapacity,memoryRequestUsage} from '../src/memory-request-budget.js';
import {requestMemoryIntegration} from '../src/memory-integration.js';
import {MemoryStrategies} from '../src/memory-strategies.js';

const ref=(name:string,version='1')=>({id:'fixture.'+name,version});
const integrate={...ref('integrator'),input:'memory-cards@1',output:'memory-candidates@1',permissions:['memory.read','evidence.read'],prompt:'GENERATED_INTEGRATOR_1'};
const review={...ref('review'),input:'memory-candidates@1',output:'memory-candidates@1',permissions:['memory.read','evidence.read'],policy:'GENERATED_REVIEW_1'};
const recipes=[{...ref('base'),integrate:ref('integrator'),review:ref('review')},{...ref('review-replaced'),integrate:ref('integrator'),review:ref('review','2')},{...ref('integrator-replaced'),integrate:ref('integrator','2'),review:ref('review','2')}];
const original='I felt proud of the prototype. An idempotency key prevented duplicate writes; I verified the retry.';

async function fixture(t:any,capacity?:{contextWindow:number;maxTokens:number}){
 const directory=mkdtempSync(join(tmpdir(),'mote-integration-')),modulePath=join(directory,'generated-integrators.mjs');
 writeFileSync(modulePath,`export default {apiVersion:1,id:'generated-integrators',sourceKinds:[],create(ctx){const dispose=[];return {async init(){
  for(const value of ${JSON.stringify([integrate,{...integrate,version:'2',prompt:'GENERATED_INTEGRATOR_2'}])})dispose.push(ctx.memoryStrategies.registerIntegration(value));
  for(const value of ${JSON.stringify([review,{...review,version:'2',policy:'GENERATED_REVIEW_2'}])})dispose.push(ctx.memoryStrategies.registerReview(value));
  for(const value of ${JSON.stringify(recipes)})dispose.push(ctx.memoryStrategies.registerIntegrationRecipe(value));
 },close(){for(const fn of dispose.reverse())fn();}};}};`);
 const connectorManifest=(await import(pathToFileURL(modulePath).href)).default;
 const config:ConfigurationPlatformOptions={path:(join(directory,'vault'))+'/mote.yaml',privateCredential:{token:'generated-owner-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:join(directory,'vault'),maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high',...capacity},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const calls:QueryInput[]=[],control:{duringQuery?:(input:QueryInput)=>Promise<void>|void;badQuote?:boolean;badRelation?:boolean;relation?:boolean;failCoding?:boolean;failPersonal?:boolean;reject?:boolean}={};
 const dependencies={backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async(input:QueryInput):Promise<QueryResult>=>{
  calls.push(input);await control.duringQuery?.(input);
  const cards=JSON.parse(input.question.slice(input.question.lastIndexOf('\n')+1)) as string[];
  const parents=cards.map(id=>node.memories.get(id));
  const coding=parents[0].domain==='coding',ids=[...new Set(parents.flatMap(m=>m.evidenceIds))],records=node.memories.readEvidence(ids);
  input.onEvidence?.(records); // This explicit synthetic adapter delivered these originals to its fixture model.
  const claim={domain:coding?'coding':'personal',title:'Generated integration',statement:`${coding?'Verified retry method':'Prototype experience in context'} from the supplied originals ${ids.map(id=>'['+id+']').join(' ')}`,uncertainty:'Only generated evidence is available.',admission:{layer:'memory',reason:'Generated synthesis',scope:'Generated session',attribution:'user'},relatedMemoryIds:parents.map(m=>m.id),evidenceIds:ids,evidence:records.map(r=>({id:r.id,quote:control.badQuote&&input.traceContext?.phase==='review'?'Never stated in the original':r.ocrText.trim()})),...(coding?{coding:{kind:'pitfall',scope:'session',applicability:'Generated prototype',validation:'tested'}}:{}),...(control.relation?{relations:[{kind:'supersedes',memoryId:parents[0].id,fingerprint:parents[0].fingerprint,version:(parents[0].version??1)+(control.badRelation?1:0)}]}:{})};
  if(input.traceContext?.phase==='review'&&control.failCoding&&coding)throw Error('Generated coding review failure');
  if(input.traceContext?.phase==='review'&&control.failPersonal&&!coding)throw Error('Generated personal review failure');
  return {answer:JSON.stringify({memories:control.reject?[]:[claim]}),citations:records.map(r=>({id:r.id,capturedAt:r.capturedAt,appName:r.appName,excerpt:''})),trace:[],runId:randomUUID()};
 }}};
 const nodeDependencies={...dependencies,createModelAgent:async()=>dependencies.agent,connectorManifests:[connectorManifest]};
 let node=await buildApp(config,nodeDependencies);await node.app.ready();await authorizeFixtureModels(node);
 const disable=async()=>{const s=node.lifecycle.settings();await node.lifecycle.save({revision:node.configService.revision,settings:{...s,consolidation:{...s.consolidation,enabled:false,minChanges:1},insights:{...s.insights,enabled:false},working:{...s.working,enabled:false}}});};await disable();
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const api=(method:'GET'|'PUT'|'POST',url:string,payload?:any,token=config.privateCredential!.token)=>node.app.inject({method,url,payload,headers:{authorization:'Bearer '+token}});
 const add=async(name:string,both=false)=>{
  if(!node.sources.listSources().some(s=>s.id===name))node.sources.register({id:name,name:'Generated source',kind:'custom',deviceId:'generated',platform:'import'});
  const source=await node.sources.upsert(name,{externalId:'1',revision:'1',observedAt:'2026-09-01T00:00:00Z',kind:'message',layer:'original',text:original,document:{contentRole:'authored'}});
  await node.materialOrganizer.tick();await node.sourcePipelines.tick();
  const material=node.materials.list({sourceId:name}).items[0],evidence=node.memories.readEvidence(node.materials.evidenceIds(material.ref)).find(r=>r.ocrText.includes(original))!;assert.ok(evidence);
  const base={uncertainty:'Generated fixture',admission:{layer:'memory',reason:'Explicit useful experience',scope:'Generated session',attribution:'user'},evidenceIds:[evidence.id],evidence:[{id:evidence.id,quote:original}]};
  const claims=[{...base,domain:'personal',title:'Prototype pride',statement:`Felt proud of the prototype [${evidence.id}]`},...(both?[{...base,domain:'coding',title:'Retry validation',statement:`Verified idempotency key retry [${evidence.id}]`,coding:{kind:'pitfall',scope:'session',applicability:'Generated prototype',validation:'tested'}}]:[])];
  const products=node.memories.extract(fixtureMemoryResult(node.memories,{answer:JSON.stringify({memories:claims}),citations:[{id:evidence.id,capturedAt:evidence.capturedAt,appName:'Generated',excerpt:original}],trace:[],runId:randomUUID()}),'generated',{}).items;
  return {source,products};
 };
 const pins=(ids:string[])=>ids.map(id=>{const m=node.memories.get(id);return {id,version:m.version!,fingerprint:m.fingerprint};});
 const queue=async(ids:string[],recipe='base')=>{
  const queued=requestMemoryIntegration({recipe:ref(recipe),inputs:pins(ids)},{lifecycle:node.lifecycle,memories:node.memories,pipeline:node.memoryPipeline});
  // Match the owner HTTP route's durable authorization before a later lifecycle tick.
  return node.modelAuthorizationHost.manual('owner-integration:'+queued.id,node.featureServices.availableModelConnections(),async()=>queued);
 };
 return {get node(){return node;},control,calls,add,api,queue,pins,async restart(changed=false){let selectedManifest=connectorManifest;if(changed){const selectedModule=join(directory,'changed-integrator.mjs');writeFileSync(selectedModule,readFileSync(modulePath,'utf8').replace('GENERATED_INTEGRATOR_1','Changed without a version'));selectedManifest=(await import(pathToFileURL(selectedModule).href)).default;}await node.app.close();node=await buildApp(config,{...nodeDependencies,connectorManifests:[selectedManifest]});await node.app.ready();},products:()=>node.memories.list().map(m=>node.memories.get(m.id)).filter(m=>m.tier==='consolidated'),view:()=>node.lifecycle.view().extensions.find(e=>e.id==='consolidation')!};
}

test('episode events and pending consolidation survive full app restarts without replaying success',async t=>{
 const f=await fixture(t);
 await f.api('PUT','/api/memory-integration-settings',{recipe:ref('base')});
 const {products}=await f.add('generated-journal');
 const rows=()=>f.node.store.db.prepare('SELECT rowid,* FROM memory_events ORDER BY rowid').all();
 const saved=rows(),before=f.view();
 assert.ok(saved.some(row=>row.revision==='memory'&&row.item_id===products[0].id));
 assert.ok(before.pendingChanges>0);
 await f.restart();
 assert.deepEqual(rows(),saved);
 assert.equal(f.view().pendingChanges,before.pendingChanges);
 assert.equal(f.view().cursor,before.cursor);
 const settings=f.node.lifecycle.settings();
 settings.consolidation.enabled=true;
 await f.node.lifecycle.save({revision:f.node.configService.revision,settings});
 await f.node.lifecycle.tick();
 assert.equal(f.view().error,undefined);
 assert.equal(f.view().pendingChanges,0);
 assert.deepEqual(f.products().map(card=>card.relatedMemoryIds),[[products[0].id]]);
 const through=f.view().cursor,calls=f.calls.length;
 assert.ok(through>before.cursor);
 await f.restart();await f.node.lifecycle.tick();
 assert.equal(f.view().cursor,through);
 assert.equal(f.calls.length,calls);
});

test('a replaced event journal recovers both persisted offsets and processes rows 1 through 3 exactly once',async t=>{
 const f=await fixture(t);
 await f.api('PUT','/api/memory-integration-settings',{recipe:ref('base')});
 const selection=f.node.memoryIntegrationSettings.selection();
 const ids:string[]=[];
 for(let i=0;i<3;i++)ids.push((await f.add('generated-recovery-'+i)).products[0].id);
 const db=f.node.store.db;
 // Reproduce the earlier startup wipe on this isolated fixture only. Retain
 // three actual episode events as the newly populated journal.
 const events=db.prepare("SELECT * FROM memory_events WHERE kind='memory_event' AND revision='memory' ORDER BY rowid").all();
 assert.deepEqual(events.map(row=>row.item_id),ids);
 db.exec('DELETE FROM memory_events');
 for(const row of events)db.prepare('INSERT INTO memory_events(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
  .run(row.id,row.item_id,row.kind,row.revision,row.content_text,row.metadata_json,row.current,row.created_at,row.updated_at);
 assert.deepEqual(db.prepare('SELECT rowid FROM memory_events ORDER BY rowid').all().map(row=>row.rowid),[1,2,3]);
 db.prepare("UPDATE memory_control_state SET metadata_json=json_set(metadata_json,'$.cursor',50) WHERE id='mls:consolidation'").run();
 db.prepare("UPDATE runtime_state SET value=json_set(value,'$.afterSequence',50) WHERE key='memory-integration-selection'").run();
 await f.restart();
 assert.equal(f.view().cursor,0);assert.equal(f.view().pendingChanges,3);
 assert.deepEqual(f.node.memoryIntegrationSettings.selection(),{...selection,afterSequence:0});
 const settings=f.node.lifecycle.settings();settings.consolidation.enabled=true;
 await f.node.lifecycle.save({revision:f.node.configService.revision,settings});
 await f.node.lifecycle.tick();
 assert.equal(f.view().error,undefined);assert.equal(f.view().cursor,3);
 assert.deepEqual(f.products().map(card=>card.relatedMemoryIds),[ids]);
 await f.restart();await f.node.lifecycle.tick();
 assert.equal(f.view().cursor,3);assert.equal(f.view().pendingChanges,0);assert.equal(f.calls.length,2);
});

test('installed integration recipes independently replace generation and review through the owner API',async t=>{
 const f=await fixture(t),{products}=await f.add('diary',true);assert.equal(f.calls.length,0);
 assert.equal((await f.api('GET','/api/memory-integration-recipes')).json().items.filter((r:any)=>r.id.startsWith('fixture.')).length,3);
 f.node.memories.publish(products[0].id);
 for(const recipe of ['base','review-replaced','integrator-replaced']){
  const response=await f.api('POST','/api/memory-integrations',{recipe:ref(recipe),inputs:f.pins(products.map(m=>m.id))});assert.equal(response.statusCode,202,response.body);await f.node.lifecycle.tick();assert.equal(f.view().error,undefined);assert.equal(f.view().active,undefined);
 }
 assert.equal(f.calls.length,12);assert.equal(f.products().length,6);assert.ok(f.calls.every(c=>c.skill==='memory-integration'&&!c.evidenceIds),JSON.stringify(f.calls.map(c=>({skill:c.skill,evidenceIds:c.evidenceIds}))));
 for(const call of f.calls.filter(c=>c.question.startsWith('GENERATED_INTEGRATOR_')))assert.match(call.question,/Use contextPriority:"standing" sparingly/);
 assert.equal(f.calls.filter(c=>c.question.startsWith('GENERATED_INTEGRATOR_1')).length,4);assert.equal(f.calls.filter(c=>c.question.startsWith('GENERATED_INTEGRATOR_2')).length,2);
 assert.equal(f.calls.filter(c=>c.question.startsWith('GENERATED_REVIEW_1')).length,2);assert.equal(f.calls.filter(c=>c.question.startsWith('GENERATED_REVIEW_2')).length,4);
 for(const m of f.products()){assert.equal(m.status,'published');assert.equal(m.integration?.review.fingerprint,m.reviewReceipt?.strategy?.fingerprint);assert.deepEqual(m.evidenceIds,products[0].evidenceIds);assert.ok(m.relatedMemoryIds?.length);}
 assert.equal(f.node.memories.get(products[0].id).status,'published');assert.equal(f.node.memories.get(products[0].id).supersededBy,undefined,'no replacement was requested by this recipe');
 const before=f.calls.length;await f.restart();await f.node.lifecycle.tick();assert.equal(f.calls.length,before,'installation and restart do not replay historical cards');
});
test('manual integration atomically admits only the selected version and fingerprint, never a concurrent owner correction',async t=>{
 const f=await fixture(t),{products}=await f.add('selection-race'),ids=products.map(m=>m.id),selected=f.pins(ids);
 f.node.memories.publish(ids[0]);
 const stale=await f.api('POST','/api/memory-integrations',{recipe:ref('base'),inputs:selected});assert.equal(stale.statusCode,409,stale.body);assert.match(stale.body,/所选记忆已变化/);assert.equal(f.view().active,undefined);assert.equal(f.calls.length,0);
 const current=f.pins(ids),wrong=await f.api('POST','/api/memory-integrations',{recipe:ref('base'),inputs:current.map(input=>({...input,fingerprint:'f'.repeat(64)}))});assert.equal(wrong.statusCode,409,wrong.body);assert.equal(f.view().active,undefined);
 const unpinned=await f.api('POST','/api/memory-integrations',{recipe:ref('base'),memoryIds:ids});assert.equal(unpinned.statusCode,400,unpinned.body);assert.equal(f.view().active,undefined);
 const request=f.node.lifecycle.request.bind(f.node.lifecycle);let locked=false;
 f.node.lifecycle.request=(...args)=>{locked=f.node.store.db.isTransaction;return request(...args);};
 await f.queue(ids);assert.equal(locked,true,'selection reads and lifecycle admission share the write lock');assert.equal(f.node.store.db.isTransaction,false);
 await f.node.lifecycle.tick();assert.equal(f.products().length,1);assert.equal(f.view().error,undefined);
});

test('reviewed integration automatically supersedes both domains without invalidating its own checkpoint',async t=>{
 const f=await fixture(t),{products}=await f.add('automatic-relations',true);f.control.relation=true;
 await f.queue(products.map(m=>m.id));await f.node.lifecycle.tick();assert.equal(f.view().error,undefined);assert.equal(f.products().length,2);
 for(const old of products){const current=f.node.memories.get(old.id),replacement=f.products().find(m=>m.domain===old.domain)!;assert.equal(current.supersededBy,replacement.id);assert.equal(replacement.status,'published');}
 const calls=f.calls.length;await f.restart();await f.node.lifecycle.tick();assert.equal(f.calls.length,calls);
});

test('selection changes process only subsequent events; disable preserves products and explicit history remains available',async t=>{
 const f=await fixture(t),old=await f.add('old');
 const first=(await f.api('PUT','/api/memory-integration-settings',{recipe:ref('base')})).json();assert.ok(first.afterSequence>0);
 const same=(await f.api('PUT','/api/memory-integration-settings',{recipe:ref('base')})).json();assert.deepEqual(same,first);
 assert.equal(f.node.memoryIntegrationSettings.current(f.node.memoryIntegrationSettings.selection()),true);
 const selection=f.node.memoryIntegrationSettings.selection();
 assert.equal(f.node.memoryIntegrationSettings.current({...selection,activation:randomUUID()}),false);
 assert.equal(f.node.memoryIntegrationSettings.current({...selection,afterSequence:selection.afterSequence+1}),false);
 assert.equal(f.node.memoryIntegrationSettings.current({...selection,binding:null}),false);
 const s=f.node.lifecycle.settings();await f.node.lifecycle.save({revision:f.node.configService.revision,settings:{...s,consolidation:{...s.consolidation,enabled:true}}});await f.node.lifecycle.tick();assert.equal(f.calls.length,0);
 const next=await f.add('next');await f.node.lifecycle.tick();assert.equal(f.calls.length,2);assert.deepEqual(f.products()[0].relatedMemoryIds,next.products.map(m=>m.id));
 await f.api('PUT','/api/memory-integration-settings',{recipe:null});await f.add('disabled');await f.node.lifecycle.tick();assert.equal(f.calls.length,2);assert.equal(f.products().length,1);
 await f.queue(old.products.map(m=>m.id));await f.node.lifecycle.tick();assert.equal(f.calls.length,4);assert.equal(f.products().length,2,'explicit history is a separate authorization');
 await f.restart();await f.node.lifecycle.tick();assert.equal(f.calls.length,4);assert.equal(f.node.memoryIntegrationSettings.view().binding,null);
});

test('pinned plugin content cannot change under a queued manual task across restart',async t=>{
 const f=await fixture(t),{products}=await f.add('diary');const queued=await f.queue(products.map(m=>m.id));
 await f.restart(true);await f.node.lifecycle.tick();assert.equal(f.calls.length,0);assert.equal(f.products().length,0);assert.equal(f.view().error,'workflow_409');
 await f.restart();f.node.lifecycle.retry('consolidation',queued.id);await f.node.lifecycle.tick();assert.equal(f.calls.length,2);assert.equal(f.products().length,1);
});

test('failed review resumes only unfinished domain after restart and preserves its completed sibling',async t=>{
 const f=await fixture(t),{products}=await f.add('diary',true);f.control.failCoding=true;const queued=await f.queue(products.map(m=>m.id));
 await f.node.lifecycle.tick();assert.equal(f.products().length,1);assert.equal(f.products()[0].domain,'personal');assert.equal(f.calls.length,4);const preserved=JSON.stringify(f.products()[0]);
 f.control.failCoding=false;await f.restart();f.node.lifecycle.retry('consolidation',queued.id);await f.node.lifecycle.tick();
 assert.equal(f.calls.length,6,'open retrieval generation is repeated for the failed domain only');assert.equal(f.products().length,2);assert.ok(f.products().some(m=>JSON.stringify(m)===preserved));
});

for(const mutation of ['cancel','delete','parent-version','selection'] as const)test(`${mutation} during review fences late integration without silently rewriting parent cards`,async t=>{
 const f=await fixture(t),{products,source}=await f.add('diary');
 let queued:{id:string};
 if(mutation==='selection'){
  await f.api('PUT','/api/memory-integration-settings',{recipe:ref('base')});
  const s=f.node.lifecycle.settings();await f.node.lifecycle.save({revision:f.node.configService.revision,settings:{...s,consolidation:{...s.consolidation,enabled:true}}});f.node.memories.publish(products[0].id);
 }else queued=await f.queue(products.map(m=>m.id));
 f.control.duringQuery=input=>{if(input.traceContext?.phase!=='review')return;f.control.duringQuery=undefined;
  if(mutation==='cancel')f.node.lifecycle.cancel('consolidation',queued!.id);
  else if(mutation==='delete')f.node.store.delete(source.id);
  else if(mutation==='parent-version')f.node.memories.publish(products[0].id);
  else f.node.memoryIntegrationSettings.configure({recipe:null});
 };
 await f.node.lifecycle.tick();assert.equal(f.products().length,0);assert.equal(f.calls.length,2);
 if(mutation==='cancel'){
  assert.equal(f.view().status,'cancelled');await f.node.lifecycle.tick();assert.equal(f.calls.length,2);
  const next=await f.queue(products.map(m=>m.id));assert.notEqual(next.id,queued!.id);await f.node.lifecycle.tick();assert.equal(f.products().length,1,'owner can start another task after cancellation');
 }
});

for(const invalid of ['quote','relation'] as const)test(`plugin output cannot bypass host ${invalid} validation`,async t=>{
 const f=await fixture(t),{products}=await f.add('diary');f.control.badQuote=invalid==='quote';f.control.relation=invalid==='relation';f.control.badRelation=invalid==='relation';await f.queue(products.map(m=>m.id));await f.node.lifecycle.tick();assert.equal(f.products().length,0);assert.ok(f.view().error);assert.equal(f.node.memories.get(products[0].id).supersededBy,undefined);
});

test('query agents cannot select policies, trigger paid history or control integration tasks',async t=>{
 const f=await fixture(t);const {invitation}=f.node.connections.invite({label:'Generated collector',serverUrl:'http://127.0.0.1',deviceId:'generated'}),credential=await readAgentCredential(f.node.connections);
 for(const [method,url,payload] of [['GET','/api/memory-integration-recipes'],['GET','/api/memory-integration-settings'],['PUT','/api/memory-integration-settings',{recipe:ref('base')}],['POST','/api/memory-integrations',{}],['POST',`/api/memory-integrations/${randomUUID()}/cancel`],['POST',`/api/memory-integrations/${randomUUID()}/retry`]] as const){const response=await f.api(method,url,payload,credential.token);assert.equal(response.statusCode,403,response.body);}assert.equal(f.calls.length,0);
});

test('integration pins are immutable, missing components never fall back and permissions are explicit',()=>{
 const registry=new MemoryStrategies(),remove=registry.registerIntegration(integrate);registry.registerReview(review);registry.registerIntegrationRecipe(recipes[0]);const selected=registry.resolveIntegration(ref('base'));
 assert.throws(()=>{selected.integrate.prompt='changed';},TypeError);remove();assert.throws(()=>registry.resolvePinnedIntegration(selected.binding),/unavailable/);
 assert.throws(()=>registry.registerIntegration({...integrate,prompt:'Changed without a version'}),/new version/);
 assert.throws(()=>registry.registerIntegration({...integrate,permissions:['memory.read','shell']}));
});

test('a failed first domain does not block a successful later domain; retry keeps its existing product',async t=>{
 const f=await fixture(t),{products}=await f.add('diary',true);f.control.failPersonal=true;const queued=await f.queue(products.map(m=>m.id));await f.node.lifecycle.tick();
 assert.equal(f.products().length,1);assert.equal(f.products()[0].domain,'coding');assert.equal(f.calls.length,4);const preserved=f.products()[0].id;
 f.control.failPersonal=false;f.node.lifecycle.retry('consolidation',queued.id);await f.node.lifecycle.tick();assert.equal(f.calls.length,6);assert.equal(f.products().length,2);assert.ok(f.products().some(m=>m.id===preserved));
});

for(const phase of ['queued','review'] as const)test(`model configuration change while ${phase} cannot continue under another profile`,async t=>{
 const f=await fixture(t),{products}=await f.add('diary');await f.queue(products.map(m=>m.id));
 const change=async()=>{const {apiKey:_apiKey,headers:_headers,extraBody:_extraBody,...settings}=f.node.modelSettings.current();await f.node.modelSettings.update({revision:f.node.modelSettings.view().revision,settings:{...settings,baseUrl:'http://127.0.0.1:9/v1',model:'changed-generated-model'}});};
 if(phase==='queued')await change();else f.control.duringQuery=async input=>{if(input.traceContext?.phase==='review'){f.control.duringQuery=undefined;await change();}};
 await f.node.lifecycle.tick();assert.equal(f.products().length,0);assert.equal(f.calls.length,phase==='queued'?0:2);assert.equal(f.view().error,'workflow_409');
});

test('an integration that actually received originals may complete with no new relation and no replay',async t=>{
 const f=await fixture(t),{products}=await f.add('diary');f.control.reject=true;await f.queue(products.map(m=>m.id));await f.node.lifecycle.tick();
 const phases=()=>f.calls.map(call=>call.traceContext?.phase);
 assert.deepEqual(phases(),['extract','review']);assert.equal(f.products().length,0);assert.equal(f.view().active,undefined);await f.node.lifecycle.tick();assert.deepEqual(phases(),['extract','review']);
});

test('maximum declared strategy and card inputs fit the Agent question contract for both phases',async t=>{
 const f=await fixture(t,{contextWindow:98_304,maxTokens:32_768}),{products}=await f.add('diary');
 const parent=products[0],quote=parent.evidence![0].quote!,evidenceId=parent.evidenceIds[0],ids=[parent.id];
 for(let i=1;i<50;i++)ids.push(f.node.memories.extract(fixtureMemoryResult(f.node.memories,{answer:JSON.stringify({memories:[{domain:'personal',title:'Generated '+i,statement:`Generated distinct statement ${i} [${evidenceId}]`,uncertainty:'Generated fixture',admission:parent.admission,evidenceIds:[evidenceId],evidence:[{id:evidenceId,quote}]}]}),citations:[{id:evidenceId,capturedAt:parent.evidence![0].capturedAt,appName:'Generated',excerpt:''}],trace:[],runId:randomUUID()}),'fixture',{}).items[0].id);
 f.node.memoryStrategies.registerIntegration({...integrate,...ref('long-integrator'),prompt:'G'.repeat(16000)});
 f.node.memoryStrategies.registerReview({...review,...ref('long-review'),policy:'R'.repeat(16000)});
 f.node.memoryStrategies.registerIntegrationRecipe({...ref('long'),integrate:ref('long-integrator'),review:ref('long-review')});
 const s=f.node.lifecycle.settings();await f.node.lifecycle.save({revision:f.node.configService.revision,settings:{...s,consolidation:{...s.consolidation,maxItems:50}}});await f.queue(ids,'long');await f.node.lifecycle.tick();
 assert.deepEqual(f.calls.map(call=>call.traceContext?.phase),['extract','review']);assert.equal(f.view().error,undefined);
 const capacity=httpMemoryRequestCapacity(f.node.modelSettings.select('memory').settings);
 for(const [index,call] of f.calls.entries()){
  const envelope=buildContextEnvelope(call,[]);
  assert.ok(envelope.request.includes((index===0?'G':'R').repeat(16000)),'each phase retains the entire selected strategy');
  assert.ok(envelope.request.includes(JSON.stringify(ids)),'each phase sees all 50 exact card IDs in order');
  const usage=memoryRequestUsage(call,[],capacity);
  assert.ok(usage.fits,JSON.stringify({phase:call.traceContext?.phase,...capacity,...usage}));
 }
});
