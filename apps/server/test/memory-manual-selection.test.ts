import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {materialSourcePin,materialSourceCurrent} from '../src/material-source-pin.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {reviewMemory} from '../src/memory-review.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';

async function fixture(t:any){
  const directory=mkdtempSync(join(tmpdir(),'mote-manual-selection-')),store=await openTestStore(directory),sources=new SourceStore(store),materials=new MaterialStore(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  await sources.register({id:'generated',name:'Generated source',kind:'custom',deviceId:'generated-device',platform:'import'});
  const at='2026-09-20T00:00:00.000Z',id=(await sources.upsert('generated',{externalId:'note',revision:'1',observedAt:at,kind:'message',layer:'original',text:'Generated note with an unfinished transcript.'})).id;
  const draft:MaterialDraft={id:materialId('generated','note'),kind:'mote.message',schemaVersion:1,title:'Generated composed note',
    origin:{sourceId:'generated',externalId:'note',deviceId:'generated-device',firstAt:at,lastAt:at},
    blocks:[{id:'body',kind:'text',format:'plain',text:'Generated note.',memberIds:[id]}],members:[{id,kind:'capture',ref:'capture:'+id}],
    coverage:{state:'pending'},artifacts:[{key:'source-body',state:'ready',blockIds:['body']},{key:'transcript',state:'pending'}],
    fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
  const material=await materials.publish(draft),reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials),strategies=new MemoryStrategies();
  const bindings=[{...strategies.resolve({id:'mote.personal-memory',version:'5'}).binding,requires:['source-body']},{...strategies.resolve({id:'mote.coding-memory',version:'3'}).binding,requires:['transcript']}];
  return {store,sources,materials,reader,at,id,draft,material,bindings};
}

test('manual range keeps independently pending plans while exact IDs keep their original allow list',async t=>{
  const f=await fixture(t),scope={deviceId:'generated-device'};
  const selected=await f.reader.memoryPlanSelection(scope,f.bindings);
  assert.equal(selected.manualPlans.length,2);assert.deepEqual(selected.evidenceIds,[]);
  assert.deepEqual(selected.manualPlans.map(p=>p.required),[['source-body'],['transcript']]);
  assert.equal(selected.manualPlans.every(p=>p.sourcePin.kind==='source-item'&&p.sourcePin.captureId===f.id),true);
  const anchor=(await f.materials.input(f.material.ref,['source-body']))!.evidenceIds[0];
  const exact=await f.reader.memoryPlanSelection(scope,f.bindings,undefined,[anchor]);
  assert.equal(exact.manualPlans.length,2);assert.equal(exact.manualPlans.every(p=>p.evidenceAllowList?.length===1&&p.evidenceAllowList[0]===anchor),true);
  assert.equal((await f.reader.memoryPlanSelection({deviceId:'another-device'},f.bindings)).manualPlans.length,0);
});

test('source pin permits derived readiness but rejects a replacement original before reconstruction',async t=>{
  const f=await fixture(t),pin=await materialSourcePin(f.store,f.materials,f.material);
  const next=await f.materials.publish({...f.draft,blocks:[...f.draft.blocks,{id:'speech',kind:'text',format:'transcript',text:'Generated completed speech.',memberIds:[f.id]}],coverage:{state:'complete'},artifacts:[f.draft.artifacts![0],{key:'transcript',state:'ready',blockIds:['speech']}]},{expectedRevision:f.material.revision});
  assert.notEqual(next.ref,f.material.ref);assert.equal(await materialSourceCurrent(f.store,f.materials,pin,f.material.id),true);
  await f.sources.upsert('generated',{externalId:'note',revision:'2',observedAt:f.at,kind:'message',layer:'original',text:'A newly edited original must not enter the waiting selection.'});
  assert.equal(await materialSourceCurrent(f.store,f.materials,pin,f.material.id),false);
});

test('unknown organizer cannot infer original continuity across Material revisions',async t=>{
  const f=await fixture(t),draft={...f.draft,id:materialId('generated','custom'),origin:{...f.draft.origin,externalId:'custom'}};
  const material=await f.materials.publish(draft),pin=await materialSourcePin(f.store,f.materials,material);
  assert.equal(pin.kind,'material-revision');assert.equal(await materialSourceCurrent(f.store,f.materials,pin,material.id),true);
  await f.materials.publish({...draft,title:'A new custom revision'},{expectedRevision:material.revision});
  assert.equal(await materialSourceCurrent(f.store,f.materials,pin,material.id),false);
});

test('a manual selection freezes current range offsets and checkpoint keys',async t=>{
 const f=await fixture(t),text='Generated old-contract prefix. '.padEnd(230,'.')+'\n'+'Generated remaining text. '.padEnd(100,'.');
 const original=await f.sources.upsert('generated',{externalId:'note',revision:'2',observedAt:f.at,kind:'message',layer:'original',text});
 const material=await f.materials.publish({...f.draft,blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:[original.id]}],members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],coverage:{state:'complete'}},{expectedRevision:f.material.revision});
 const strategies=new MemoryStrategies(),selected={id:'mote.personal-memory',version:'5'},ids=(await f.materials.input(material.ref,['source-body']))!.evidenceIds;
 const pipeline=new MemoryPipeline({store:f.store,memories:f.reader.memories,strategies,batchCharacters:256,admission:{materialInput:async (ref,required)=>await f.materials.input(ref,required),materialAllowedForMemory:async (ref,_profile,required)=>await f.reader.materialAllowedForMemory(ref,undefined,required),materialPlanAllowed:async id=>await f.reader.materialPlanAllowed(id),materialSourceCurrent:async (pin,id)=>await f.reader.materialSourceCurrent(pin,id)},models:{configured:()=>true,model:()=> 'generated'},phases:{query:async input=>fixtureMemoryWorkResult(input,{answer:'{"memories":[]}',citations:[],trace:[],runId:'generated-manual-extract'}),review:(input,draft,strategy)=>reviewMemory(input,draft,async()=>({...draft,runId:'generated-manual-review'}),{strategy})}});
 t.after(()=>pipeline.close());
 const selection=await f.reader.memoryPlanSelection({},[strategies.resolve(selected).binding],undefined,ids);
 const manual=await pipeline.create({evidenceIds:selection.evidenceIds,manualPlans:selection.manualPlans,contextTime:f.at});
 const chunks=async (jobId:string)=>(await f.store.db.all('SELECT json::text AS json FROM memory_batches WHERE job_id=$1 ORDER BY idx', [jobId])).flatMap(row=>JSON.parse(String(row.json)).chunks);
 const mixed=await chunks(manual.id);
 assert.deepEqual(mixed.map(chunk=>[chunk.offset,chunk.length]),[[0,231],[231,text.length-231]]);
 const done=await pipeline.run(manual.id);assert.equal(done.status,'completed');assert.equal(done.inputPlans!.completed,1);assert.equal(done.memoryIds.length,0);
 assert.ok(done.batches.every(batch=>batch.strategy!.workContract==='range-evaluation@1'));
 const checkpointKeys=(await f.store.db.all('SELECT key FROM memory_checkpoints')).map(row=>row.key);assert.ok(mixed.every(chunk=>checkpointKeys.includes(chunk.key)));
});

test('archive-backed selection pins original group contents before a late event is organized',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-manual-archive-')),store=await openTestStore(directory),materials=new MaterialStore(store),runtime=new SourcePipelineRuntime(store,materials,[],testScope(t));
  await runtime.ready;const sources=new SourceStore(store,runtime);
  t.after(async()=>{await runtime.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  await sources.register({id:'coding',name:'Generated Coding',kind:'coding-agent',deviceId:'generated-device',platform:'macos'});
  const event=(i:number)=>({externalId:'event-'+i,revision:'1',observedAt:'2026-09-20T00:00:00Z',kind:'message',layer:'snapshot',text:'Generated engineering observation '+i,document:{contentRole:'transcript',coding:{version:1,provider:'codex',sessionId:'generated-session',projectKey:'generated-project',eventId:String(i),role:'user',part:0,parts:1}}});
  await sources.upsert('coding',event(1));await runtime.tick();
  const material=(await materials.list()).items[0],pin=await materialSourcePin(store,materials,material,runtime);
  assert.equal(pin.kind,'archive-group');assert.equal(await materialSourceCurrent(store,materials,pin,material.id,runtime),true);
  await sources.upsert('coding',event(2));
  assert.equal(await materialSourceCurrent(store,materials,pin,material.id,runtime),false);
});

test('the owner can extract a missed date range from one source without restarting automatic Memory',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-missed-memory-')),token='generated-manual-memory-test-token';
  const settings:ConfigurationPlatformOptions={path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},initialDocument:{
    version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
    execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},
  }};
  const node=await buildApp(settings,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No external model in this journey');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const headers={authorization:'Bearer '+token},binding='/api/memory-spaces/default/binding';
  const state=async()=>(await node.app.inject({url:binding,headers})).json().admission;
  const pause=await node.app.inject({method:'POST',url:binding+'/pause',headers,payload:{expectedRevision:(await state()).revision,operationId:randomUUID()}});
  assert.equal(pause.statusCode,200,pause.body);assert.equal((await state()).desired,false);
  for(const id of ['generated-selected','generated-other'])await node.sources.register({id,name:id,kind:'coding-agent',deviceId:'generated-device',platform:'macos'});
  const receive=(sourceId:string,externalId:string,observedAt:string)=>node.sources.upsert(sourceId,{
    externalId,revision:'1',observedAt,kind:'message',layer:'original',text:'Generated original '+externalId,
    document:{contentRole:'transcript',coding:{version:1,provider:'codex',sessionId:externalId,projectKey:'generated-project',eventId:externalId,role:'user',attribution:'human',part:0,parts:1}},
  });
  await receive('generated-selected','selected','2026-11-29T04:00:00Z');
  await receive('generated-other','other','2026-11-29T04:00:00Z');
  await receive('generated-selected','earlier','2026-11-28T04:00:00Z');
  await node.sourcePipelines.tick();
  const chosen=(await node.materials.list({sourceId:'generated-selected',after:'2026-11-29T00:00:00Z'})).items;
  assert.equal(chosen.length,1);
  const anchors=await node.materials.evidenceIds(chosen[0].ref);
  const other=(await node.materials.list({sourceId:'generated-other'})).items[0];
  const otherAnchor=(await node.materials.evidenceIds(other.ref))[0];
  assert.ok(anchors.length&&otherAnchor);
  const scope={sourceId:'generated-selected',after:'2026-11-29T00:00:00Z',before:'2026-11-30T00:00:00Z'};
  const submit=(payload:object)=>node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload});
  const denied=await submit({...scope,evidenceIds:[otherAnchor]});
  assert.equal(denied.statusCode,409,denied.body);
  const selectedInputs=await node.featureServices.evidenceReader.memorySelection(scope);
  assert.deepEqual(selectedInputs,{evidenceIds:anchors,waiting:[],unavailable:[]});
  const manual=await submit(scope);
  assert.equal(manual.statusCode,202,manual.body);assert.ok(anchors.length);assert.deepEqual(manual.json().evidenceIds,anchors);assert.equal((await state()).desired,false);
  const resumed=await node.app.inject({method:'POST',url:binding+'/resume',headers,payload:{expectedRevision:(await state()).revision,operationId:randomUUID()}});
  assert.equal(resumed.statusCode,200,resumed.body);assert.equal((await state()).desired,true);
  assert.deepEqual((await node.app.inject({url:'/api/memory-jobs',headers})).json().items.map((job:{id:string})=>job.id),[manual.json().id]);
});
