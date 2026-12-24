import {openTestStore} from './helpers/pg-test-harness.js';
import {authorizeFixtureModels,fixtureTopicResult} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {ContextReader,QueryInput} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MemoryStrategies} from '../src/memory-strategies.js';
import {MemoryRecipeSettings} from '../src/memory-recipe-settings.js';
import {RANGE_SELECTION_DAILY_RECIPE,SINGLE_PASS_PERSONAL_RECIPE,SINGLE_PASS_DAILY_RECIPE} from '../src/memory-range-selection-policy.js';
import {uiPageCaptureSource} from '../src/capture-memory-source.js';
import {screenImageSource} from '../src/image-inputs.js';
import {sha256} from '../src/evidence-store.js';
import {dailyEventFixtures} from './fixtures/daily-events.js';
import {generatedMemoryOutput} from './fixtures/memory-planning.js';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';

const personal={id:'mote.personal-memory',version:'5'},coding={id:'mote.coding-memory',version:'3'};
test('capture defaults preserve explicit selections, only authorize future input, and retain an owner-disabled event recipe after restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-daily-defaults-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let store=await openTestStore(dir),strategies=new MemoryStrategies(),settings=new MemoryRecipeSettings(store,strategies);
  const sourceId=uiPageCaptureSource('generated'),screenId=screenImageSource('generated',sha256);
  for(const id of [sourceId,screenId,'ordinary'])await store.db.run("INSERT INTO sources(id,kind,device_id,config_json) VALUES($1,'custom','generated',$2)", [id,JSON.stringify({id,deviceId:'generated'})]);
  assert.deepEqual((await settings.selection()).map(b=>b.recipe.id),[SINGLE_PASS_PERSONAL_RECIPE.id]);
  for(const id of [sourceId,screenId])assert.deepEqual((await settings.selection(id)).map(b=>b.recipe.id),[SINGLE_PASS_PERSONAL_RECIPE.id,SINGLE_PASS_DAILY_RECIPE.id]);
  assert.deepEqual((await settings.selection('ordinary')).map(b=>b.recipe.id),[SINGLE_PASS_PERSONAL_RECIPE.id]);
  await settings.configure({sourceId,recipes:[coding]});await settings.configure({scope:'capture',recipes:[RANGE_SELECTION_DAILY_RECIPE]});
  assert.deepEqual((await settings.selection(sourceId)).map(b=>b.recipe.id),[coding.id],'capture defaults never replace a saved source override');
  await settings.configure({scope:'capture',recipes:[personal]});await store.close();
  store=await openTestStore(dir);t.after(async ()=>await store.close());strategies=new MemoryStrategies();settings=new MemoryRecipeSettings(store,strategies);
  assert.deepEqual((await settings.selection(screenId)).map(b=>b.recipe.id),[personal.id],'restart must not re-enable events');
  assert.deepEqual((await settings.selection(sourceId)).map(b=>b.recipe.id),[coding.id]);
  await settings.configure({sourceId,recipes:null});assert.deepEqual((await settings.selection(sourceId)).map(b=>b.recipe.id),[personal.id]);
});

test('generated screenshot and field HTTP intake runs daily extraction/review, supports local-day original-backed recall and preserves replay/delete fences',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-daily-journey-')),token='generated-daily-owner-token',headers={authorization:'Bearer '+token},data=await dailyEventFixtures();
  const config:ConfigurationPlatformOptions={path:(dir)+'/mote.yaml',privateCredential:{token:token,tokenPath:join(dir,'token')},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:10_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'',allowUnauthenticatedLocal:true,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  const calls:QueryInput[]=[];
  const dependencies={backgroundWorker:false,createModelAgent:async(_settings:unknown,reader:ContextReader)=>({configured:true,close:async()=>{},query:async(input:QueryInput)=>{
    const topic=fixtureTopicResult(input);if(topic)return topic;
    calls.push(input);
    if(input.directImages){const id=input.directImages[0].id;await reader.readImage!({id});return {answer:JSON.stringify({text:data.ocr.get(id),regions:[]}),citations:[],trace:[],runId:randomUUID()};}
    const records=await reader.evidence({ids:input.evidenceIds!});assert.ok(records.length);
    const daily=input.question.includes('daily event history');
    const targets=(input.taskContext?.memoryWork as {members?:MemoryWorkMember[]}|undefined)?.members?.filter(member=>member.imageTarget)??[];
    const bridge=targets.length?await startBridge(reader,input):undefined;
    try{
    if(bridge)for(const target of targets){
      const response=await fetch(bridge.url+'/read_image',{method:'POST',headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify({id:target.id,expectedImageSha256:target.imageTarget!.originalSha256})});
      const pixels=await response.json() as {image?:{data:string};imageDelivery:string};
      assert.equal(response.status,200,JSON.stringify(pixels));assert.ok(pixels.image?.data);
      bridge.imageDelivery(pixels.imageDelivery,true);
    }
    // The deterministic provider proves contracts/routing, not semantic quality.
    const candidates=daily?records.map(record=>{const range=input.evidenceRanges!.find(span=>span.id===record.id)!;const quote=record.ocrText.slice(range.offset,range.offset+range.length);return {domain:'personal',kind:'episodic',title:'Generated dated event',statement:`Captured event at ${record.capturedAt}; action/outcome is limited to displayed proof [${record.id}]`,uncertainty:'Generated visible scope; no claim of endorsement, ownership or unshown completion.',admission:{layer:'observation',reason:'Daily recall of this dated display',scope:record.capturedAt,attribution:'observed'},evidenceIds:[record.id],evidence:[{id:record.id,quote,offset:range.offset}]};}):[];
    return {answer:generatedMemoryOutput(input,candidates),citations:records.filter(record=>daily).map(record=>({id:record.id,capturedAt:record.capturedAt,appName:record.appName,excerpt:''})),trace:bridge?.trace??[],runId:randomUUID(),imageReadReceipts:bridge?.imageReadReceipts};
    }finally{await bridge?.close();}
  }})};
  let node=await buildApp(config,dependencies);await node.app.ready();t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
  const setup=async()=>{await node.processing.saveImageDefault({endpoint:'http://127.0.0.1:9011/ocr'});node.processing.runtime.registry.get('image.http').process=async input=>({durationMs:0,segments:[{startMs:0,endMs:0,text:data.ocr.get(input.file.id)!}]});};await setup();await authorizeFixtureModels(node);
  await node.perception.save({revision:node.configService.revision,settings:{...node.perception.settings(),allowQueryImages:true}});
  const publish=async()=>{await node.perception.tick();for(let i=0;i<20;i++)if(await node.materialOrganizer.tick(100)===0)break;};
  const run=async()=>{await node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{ready_at}',to_jsonb(0::bigint)) WHERE kind='material_memory_request'");await node.sourcePipelines.drainMemory(node.memoryPipeline,true,100);for(const job of await node.memoryPipeline.list())if(['queued','running','waiting_for_model'].includes(job.status))await node.memoryPipeline.run(job.id);};
  for(const value of data.all){const r=await node.app.inject({method:'POST',url:'/api/captures',headers,payload:value});assert.equal(r.statusCode,201,r.body);}
  await publish();await run();
  const jobs=await Promise.all((await node.memoryPipeline.list()).map(async job=>await node.memoryPipeline.get(job.id)));assert.ok(jobs.every(job=>job.status==='completed'),JSON.stringify(jobs));
  const events=await node.memories.list({layer:'observation',level:'detail'});assert.ok(events.length>=data.all.length);
  assert.ok(events.every(event=>event.strategy?.recipe.id===SINGLE_PASS_DAILY_RECIPE.id&&event.reviewReceipt?.decision==='not_required'));
  assert.ok(calls.some(call=>call.traceContext?.phase==='extract'&&call.question.includes('daily event history')));assert.equal(calls.filter(call=>call.traceContext?.phase==='review').length,0,'fresh single-pass defaults publish daily events without a second semantic review call');
  const reader=node.featureServices.evidenceReader.agent({diagnostics:node.diagnostics,currentGrantContext:()=>grant}),grant={};
  const screenshot=data.all.find(capture=>capture.imageBase64)!;
  const screenshotRecords=await reader.evidence({ids:[screenshot.id]});
  assert.equal(screenshotRecords.length,1);assert.equal(screenshotRecords[0].id,screenshot.id);assert.equal('imageBase64' in screenshotRecords[0],false,'text evidence read never discloses raw screenshot pixels inline');
  const previous=await reader.memories!({layer:'observation',after:'2026-10-08T16:00:00Z',before:'2026-10-09T16:00:00Z'});
  const today=await reader.memories!({layer:'observation',after:'2026-10-09T16:00:00Z',before:'2026-10-10T16:00:00Z'});
  assert.ok(previous.items.length);assert.ok(today.items.length);const oldIds=new Set(previous.items.map((v:any)=>v.id));assert.ok(today.items.every((v:any)=>!oldIds.has(v.id)),'adjacent local days remain separately recallable');
  const detail=await reader.memories!({id:(today.items[0] as any).id,includeEvidence:true});assert.ok(detail.sourceSpans?.length,'recap receives current verified original proof');
  await node.perception.save({revision:node.configService.revision,settings:{...node.perception.settings(),allowQueryImages:false}});
  await assert.rejects(()=>reader.readImage!({id:screenshot.id}),/Original-image access for queries is off/,'disabling query image disclosure blocks raw screenshot pixel reads');
  await node.perception.save({revision:node.configService.revision,settings:{...node.perception.settings(),allowQueryImages:true}});
  for(const event of events)for(const span of event.evidence){const original=(await node.memories.readEvidence([span.id]))[0];assert.equal(original.ocrText.slice(span.offset,span.offset!+span.length!),span.quote);}
  for(const value of data.all){assert.ok((await node.store.evidence([value.id])).length);if(value.imageBase64)assert.ok(await node.store.image(value.id));else assert.deepEqual((await node.store.evidence([value.id]))[0].metadata?.uiPage,value.metadata?.uiPage);}
  const before=calls.length;await node.app.close();node=await buildApp(config,dependencies);await node.app.ready();await setup();
  for(const value of data.all){const r=await node.app.inject({method:'POST',url:'/api/captures',headers,payload:value});assert.equal(r.statusCode,200,r.body);}await publish();await run();assert.equal(calls.length,before);
  const removed=await node.app.inject({method:'DELETE',url:'/api/captures/'+data.article.id,headers});assert.equal(removed.statusCode,200,removed.body);await publish();
  assert.equal((await node.store.evidence([data.article.id])).length,0);assert.ok((await Promise.all((await node.memories.list({layer:'observation',level:'detail'})).map(async memory=>!(await Promise.all(memory.evidenceIds.map(async id=>(await node.memories.dependencyIds(id)).includes(data.article.id)))).some(Boolean)))).every(Boolean));
});
