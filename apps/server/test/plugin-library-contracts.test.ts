import {testScope} from './fixtures/plugin-scope.js';
import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {materialId,type MaterialDraft} from '../src/materials.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MaterialStore} from '../src/materials.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';

const at='2026-10-07T01:00:00.000Z';
function formal(sourceId:string,externalId:string):MaterialDraft{return {id:materialId(sourceId,externalId),kind:'fixture.document',schemaVersion:1,title:'Generated '+externalId,origin:{sourceId,externalId,firstAt:at,lastAt:at},blocks:[{id:'body',kind:'text',format:'plain',text:'Generated body',memberIds:['archive']},{id:'extra',kind:'text',format:'plain',text:'Do not disclose unrelated product',memberIds:['archive']}],members:[{id:'archive',kind:'archive',ref:'archive:'+createHash('sha256').update(JSON.stringify([sourceId,externalId])).digest('hex')}],coverage:{state:'partial'},artifacts:[{key:'body',state:'ready',revision:'body-v1',blockIds:['body']},{key:'extra',state:'pending'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};}
function fixture(t:import('node:test').TestContext,limits:ConstructorParameters<typeof ProcessingRuntime>[2]={}){const directory=mkdtempSync(join(tmpdir(),'mote-library-products-')),store=new Store(directory),materials=new MaterialStore(store),runtime=new ProcessingRuntime(store,[],limits,Date.now,undefined,materials,testScope(t));t.after(async()=>{await runtime.close();store.close();rmSync(directory,{recursive:true,force:true});});return {store,materials,runtime};}

test('a deployed namespaced pack synchronizes, executes its flow, exposes one logical item and consumes an opted-in product',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-library-pack-'));
 const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
 const {sourceItemSchema}=await import('@mote/shared');
 const journal={
  connector:{apiVersion:1 as const,id:'journal',sourceKinds:[{kind:'fixture.journal',capabilities:{lifecycle:'external-push' as const,discovery:'explicit-selection' as const,listening:'none' as const,readOriginal:'none' as const,synchronization:'push-only' as const,externalWrite:false}}],create(){return {};}},
  backendPlugin:{
   name:'fixture-journal',inject:['moteSourceRecipes','moteSourcePipelines','moteMaterialCatalog','moteContextProcessors','moteMaterialConsumers'],
   apply(ctx:any){
    const recipes=ctx.moteSourceRecipes;
    ctx.effect(()=>recipes.registerGroup({id:'fixture.journal-group',version:'1',kind:'group'},()=>'journal'));
    ctx.effect(()=>recipes.registerRawReader({id:'fixture.journal-reader',version:'1',kind:'raw-reader'},async(reader:any,source:any,group:any,signal:AbortSignal)=>{
     const collectionRef='raw-collection:v1:'+Buffer.from(JSON.stringify([source.id,group])).toString('base64url');
     const items:any[]=[];let cursor:string|undefined,checkpoint:string|undefined,totalBytes=0;
     do{signal.throwIfAborted();const page=await reader.page({collectionRef,cursor,limit:100});if(page.status!=='available')throw Error('Journal snapshot unavailable');if(checkpoint&&checkpoint!==page.snapshot)throw Error('Journal snapshot changed');checkpoint=page.snapshot;for(const entry of page.items){let offset=0;const chunks:Buffer[]=[];do{const read=await reader.read(entry.ref,{offset,length:65536});if(read.status!=='available'||read.totalBytes>1024*1024)throw Error('Journal item unavailable');totalBytes+=read.bytes.length;chunks.push(read.bytes);offset=read.nextOffset??0;}while(offset);items.push(sourceItemSchema.parse(JSON.parse(Buffer.concat(chunks).toString())));}cursor=page.nextCursor??undefined;}while(cursor);
     return {items,checkpoint,mode:'full'};
    }));
    ctx.effect(()=>recipes.registerWindow({id:'fixture.journal-window',version:'1',kind:'window'},({snapshot}:any)=>snapshot.items));
    ctx.effect(()=>recipes.registerJoin({id:'fixture.journal-join',version:'1',kind:'join'},({snapshot}:any)=>snapshot.items));
    ctx.effect(()=>recipes.registerAggregation({id:'fixture.journal-count',version:'1',kind:'aggregation'},({items}:any)=>({entries:items.length})));
    ctx.effect(()=>recipes.registerStep({id:'fixture.journal-text',version:'1',kind:'step'},({items}:any)=>items.filter((item:any)=>!item.deleted&&item.layer!=='reference').map((item:any)=>({id:'entry-'+digest(item.externalId),kind:'text',format:'plain',text:item.text,memberIds:['archive']}))));
    ctx.effect(()=>recipes.registerPublisher({id:'fixture.journal-publish',version:'1',kind:'publish'},({source,group,items,outputs}:any)=>({
     id:'mat_'+digest([source.id,group]),kind:'fixture.journal',schemaVersion:1,title:source.name,
     origin:{sourceId:source.id,externalId:group,deviceId:source.deviceId,firstAt:items.map((item:any)=>item.observedAt).sort()[0],lastAt:items.map((item:any)=>item.observedAt).sort().at(-1)},
     blocks:[...outputs.text,{id:'counts',kind:'text',format:'plain',text:JSON.stringify(outputs.aggregation),memberIds:['archive']}],members:[{id:'archive',kind:'archive',ref:'archive:'+digest([source.id,group])}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready',revision:digest(outputs.text),blockIds:outputs.text.map((block:any)=>block.id)},{key:'counts',state:'ready',revision:digest(outputs.aggregation),blockIds:['counts']}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
    })));
    ctx.effect(()=>recipes.installRecipe({schemaVersion:1,id:'fixture.journal',version:'1',accepts:{sourceKind:'fixture.journal'},raw:{writer:{id:'mote.source-archive-writer'},reader:{id:'fixture.journal-reader'},retention:{id:'mote.retain-source-archive'}},trigger:{policy:{id:'mote.on-receive'}},group:{policy:{id:'fixture.journal-group'}},window:{policy:{id:'fixture.journal-window'}},join:{policy:{id:'fixture.journal-join'}},aggregation:{policy:{id:'fixture.journal-count'}},steps:[{id:'text',use:{id:'fixture.journal-text'},dependsOn:[]}],publish:{use:{id:'fixture.journal-publish'}},index:{use:{id:'mote.material-index'}},exposure:{use:{id:'mote.coding-exposure'},routes:[]}}));
    ctx.effect(()=>ctx.moteSourcePipelines.register({id:'fixture.journal',featureId:'fixture.journal',version:'1',sourceKinds:['fixture.journal'],storage:'archive',index:'material',modelInput:'material',reprocess:'deterministic',recipe:{id:'fixture.journal',version:'1'}}));
    ctx.effect(()=>ctx.moteMaterialCatalog.register({id:'fixture.journal',kind:'fixture.journal',schemaVersion:1,label:'Generated journal',card:'fixture.journal-card',detail:'fixture.journal-detail'}));
    ctx.effect(()=>ctx.moteContextProcessors.register({id:'fixture.journal-statistics',version:'1',lane:'extract',deterministic:true,produces:[{key:'statistics',kind:'fixture.statistics'}],async process({materials}:any){return [{kind:'fixture.statistics',text:String(materials.reduce((count:number,page:any)=>count+page.text.length,0)),metadata:{productKey:'statistics',schemaVersion:1}}];}}));
    ctx.effect(()=>ctx.moteMaterialConsumers.register({id:'fixture.journal-statistics',version:'1',processor:'fixture.journal-statistics',processorVersion:'1',accepts:{kind:'fixture.journal',schemaVersion:1,key:'body'}}));
   },
  },
 };
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-fixture-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'},connectors:{directory:join(directory,'connectors'),mcpEnabled:false,mcpReadToken:'',mcpWriteEnabled:false,mcpWriteToken:'',mcpWriteSourceIds:[],googleClientId:'',googleClientSecret:'',googleRedirectUri:'',syncIntervalMs:900000,allowLocalMcp:false}}};
 const node=await buildApp(config,{backgroundWorker:false,connectorManifests:[journal.connector],processingPlugins:[journal.backendPlugin]});t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+config.privateCredential!.token,'x-mote-ingress-version':'2'};
 const request=async(url:string,method:'GET'|'POST'|'PUT'='GET',payload?:unknown)=>{const result=await node.app.inject({url,method,headers,payload});assert.equal(result.statusCode,200,result.body);return result.json();};
 assert.equal((await node.app.inject('/api/library/catalog')).statusCode,401);
 await request('/api/sources','POST',{id:'fixture-journal',name:'Generated journal',kind:'fixture.journal',deviceId:'fixture-device',platform:'import'});
 await request('/api/source-pipelines/fixture-journal','PUT',{consumers:['fixture.journal-statistics']});
 await request('/api/sources/fixture-journal/items/batch','POST',{items:[1,2].map(index=>({externalId:'entry-'+index,revision:'1',observedAt:at,title:'Generated entry',kind:'message',layer:'original',text:'Generated entry '+index}))});
 assert.equal((await request('/api/library/catalog')).items.length,0,'a receipt is not a published material');
 await node.sourcePipelines.tick();await node.featureServices.workflows.tick();await node.featureServices.workflows.tick();
 const catalog=await request('/api/library/catalog');assert.equal(catalog.items.length,1);assert.equal(catalog.items[0].kind,'fixture.journal');assert.equal(catalog.types.find((type:any)=>type.kind==='fixture.journal').card,'fixture.journal-card');assert.equal(catalog.sources[0].label,'Generated journal');
 assert.equal((await request('/api/library/catalog?sourceId=other')).items.length,0);
 const jobs=node.featureServices.workflows.view().jobs;assert.equal(jobs.length,1);assert.equal(jobs[0].state,'succeeded');assert.ok(jobs[0].products?.statistics);
 const output=node.store.archive.get(jobs[0].outputs[0])!;assert.equal(output.metadata.productKey,'statistics');assert.equal(output.text,String('Generated entry 1\nGenerated entry 2\n'.length));assert.ok(output.materialInputs?.every(input=>input.ref===catalog.items[0].ref));
 const draft=node.materials.get(catalog.items[0].ref)!;assert.ok(draft.artifacts?.some(artifact=>artifact.key==='counts'),'registered aggregation reaches publication');
 assert.equal((await request('/api/library/catalog')).items.length,1,'consumers do not duplicate formal objects');
 const processor=node.featureServices.workflows.registry.list()[0];assert.ok(processor);
 assert.equal(node.featureServices.workflows.consumers.list().length,1);
 const before=node.store.db.prepare('SELECT generation FROM source_pipeline_work').all();
 await request('/api/source-pipelines/fixture-journal','PUT',{consumers:[]});
 await request('/api/source-pipelines/fixture-journal','PUT',{consumers:['fixture.journal-statistics']});
 assert.deepEqual(node.store.db.prepare('SELECT generation FROM source_pipeline_work').all(),before,'consumer configuration alone cannot silently rebuild historical source groups');
});

test('named products expose only their blocks and independent consumers do not wait for unrelated products',async t=>{
 const {store,materials,runtime}=fixture(t),record=materials.publish(formal('fixture-source','one'));
 runtime.registry.register({id:'fixture.body',version:'1',lane:'extract',deterministic:true,produces:[{key:'copy',kind:'fixture.copy'}],async process(input){assert.deepEqual(input.observations,[]);assert.equal(input.materials.map(page=>page.text).join(''),'Generated body\n');return [{kind:'fixture.copy',text:'Generated body',metadata:{productKey:'copy'}}];}});
 const job=runtime.enqueue([{name:'body',processor:'fixture.body',productInputs:[{authority:'material',ref:record.ref,key:'body'}]}]).body;
 assert.throws(()=>runtime.enqueue([{name:'missing',processor:'fixture.body',productInputs:[{authority:'material',ref:record.ref,key:'extra'}]}]),{statusCode:409});
 await runtime.tick();assert.equal(runtime.engine.get(job)?.state,'succeeded');const artifact=runtime.view().jobs[0].outputs[0];assert.ok(store.archive.get(artifact));
 assert.equal(runtime.view().jobs[0].products?.copy,artifact);
 materials.publish({...formal('fixture-source','one'),blocks:[{id:'body',kind:'text',format:'plain',text:'Changed body',memberIds:['archive']}] ,artifacts:[{key:'body',state:'ready',revision:'v2',blockIds:['body']}]},{expectedRevision:record.revision});
 assert.equal(store.archive.get(artifact),undefined,'named output keeps original deletion/revision lineage');
});

test('same-version reinstall cannot commit an old running processor, even when the object is reused',async t=>{
 const {materials,runtime}=fixture(t),record=materials.publish(formal('fixture-source','race'));
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
 const processor={id:'fixture.race',version:'1',lane:'extract' as const,async process(){entered();await gate;return [{kind:'fixture.copy',text:'Late old result',metadata:{}}];}};
 const dispose=runtime.registry.register(processor);const id=runtime.enqueue([{name:'race',processor:processor.id,materialInputs:[{ref:record.ref}]}]).race;
 const running=runtime.tick();await started;dispose();runtime.registry.register(processor);release();await running;
 assert.equal(runtime.engine.get(id)?.state,'blocked');assert.equal(runtime.engine.get(id)?.error,'processor_instance_unavailable');assert.deepEqual(runtime.view().jobs[0].outputs,[]);
});

test('plugin installation does not authorize consumers or automatic semantic model work',async t=>{
 const {materials,runtime}=fixture(t),record=materials.publish(formal('fixture-source','grant'));let calls=0;
 runtime.registry.register({id:'fixture.paid',version:'1',lane:'semantic',async process(){calls++;return [{kind:'fixture.copy',text:'must not run',metadata:{}}];}});
 runtime.consumers.register({id:'fixture.paid',version:'1',processor:'fixture.paid',processorVersion:'1',accepts:{kind:record.kind,schemaVersion:1,key:'body'}});
 await runtime.tick();assert.equal(runtime.engine.list().items.length,0,'registration cannot scan or replay history');
 runtime.consumerAllowed=()=>true;runtime.observeProducts(record.ref,['fixture.paid']);await runtime.tick();
 assert.equal(runtime.engine.list().items[0].error,'consumer_authorization_required');assert.equal(calls,0);
});


test('a paused automatic consumer cannot gain model authorization from same-version processor replacement',async t=>{
 const {materials,runtime}=fixture(t,{extract:{concurrency:1,enabled:false}}),record=materials.publish(formal('fixture-source','replacement'));let calls=0;
 const remove=runtime.registry.register({id:'fixture.replace',version:'1',lane:'extract',deterministic:true,async process(){return [{kind:'fixture.copy',text:'Generated deterministic result',metadata:{}}];}});
 runtime.consumers.register({id:'fixture.replace',version:'1',processor:'fixture.replace',processorVersion:'1',accepts:{kind:record.kind,schemaVersion:1,key:'body'}});
 runtime.consumerAllowed=()=>true;runtime.observeProducts(record.ref,['fixture.replace']);await runtime.tick();await runtime.tick();
 assert.equal(runtime.view().jobs.length,1);assert.equal(runtime.view().jobs[0].reason,'processing_disabled');
 remove();runtime.registry.register({id:'fixture.replace',version:'1',lane:'semantic',async process(){calls++;return [{kind:'fixture.copy',text:'must not run',metadata:{}}];}});
 runtime.configure({...runtime.settings(),extract:{concurrency:1,enabled:true}});await runtime.tick();assert.equal(calls,0);assert.equal(runtime.view().jobs[0].state,'blocked');assert.equal(runtime.view().jobs[0].reason,'consumer_authorization_required');
});

test('catalog cursors pin owner, filter, registration generation and contents; historical unknown types stay readable',t=>{
 const {materials}=fixture(t);materials.publish(formal('fixture-source','one'));materials.publish(formal('fixture-source','two'));
 const unregister=materials.catalog.registry.register({id:'fixture.document',kind:'fixture.document',schemaVersion:1,label:'Generated type',card:'fixture.card'});
 const page=materials.catalog.list({limit:1},'generated-owner-a');assert.equal(page.items.length,1);assert.ok(page.nextCursor);
 assert.equal(materials.catalog.list({limit:1,cursor:page.nextCursor!},'generated-owner-a').items.length,1);
 for(const args of [{limit:1,cursor:page.nextCursor!,sourceId:'other'},{limit:2,cursor:page.nextCursor!}])assert.throws(()=>materials.catalog.list(args,'generated-owner-a'),{statusCode:409});
 assert.throws(()=>materials.catalog.list({limit:1,cursor:page.nextCursor!},'generated-owner-b'),{statusCode:409});
 assert.throws(()=>materials.catalog.list({limit:1,cursor:page.nextCursor!+'x'},'generated-owner-a'),{statusCode:400});
 unregister();assert.throws(()=>materials.catalog.list({limit:1,cursor:page.nextCursor!},'generated-owner-a'),{statusCode:409});
 const generic=materials.catalog.list({},'generated-owner-a');assert.equal(generic.types.length,0);assert.equal(generic.items.length,2);assert.match(materials.read(generic.items[0].ref).text,/Generated body/);
 const latest=materials.catalog.list({limit:1},'generated-owner-a');materials.retire(latest.items[0].id,{expectedRevision:latest.items[0].revision});assert.throws(()=>materials.catalog.list({limit:1,cursor:latest.nextCursor!},'generated-owner-a'),{statusCode:409});
});
