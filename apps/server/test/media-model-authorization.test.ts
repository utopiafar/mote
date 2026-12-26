import {assertQueryAuthority} from '../src/query-authority.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {FileProcessing} from '../src/file-processing.js';
import {HttpTranscriptionProvider} from '../src/file-processors.js';
import {ImageProcessing,type ImageUnderstanding} from '../src/image-processing.js';
import {imageUnderstanding} from '../src/image-understanding.js';
import type {ModelSettings} from '@mote/shared/models';
import {ExecutionEngine} from '../src/execution-engine.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import type {ModelProcessingAuthority,ModelProcessingRequest} from '../src/model-processing-authority.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {serveGeneratedFunasr} from './fixtures/funasr.js';
const audio=Buffer.from('Generated audio fixture bytes, not a microphone recording.');
const transcript={durationMs:3000,segments:[{startMs:0,endMs:1000,text:'Generated orchard transcript.'}]};
async function fixture(t:import('node:test').TestContext){
 const storageOptions={};
 const directory=mkdtempSync(join(tmpdir(),'mote-media-authority-')),store=await openTestStore(directory,storageOptions),sources=new SourceStore(store),files=new FileStore(store,sources);
 new ArchivedFileStore(store);
 const requests:{path:string;bytes:Buffer}[]=[],seen:ModelProcessingRequest[]=[];
 let hold:Promise<void>|undefined,summaryCalls=0,ownerIntentCalls=0,transcriptionFails=false,release:()=>void=()=>{},arrived:()=>void=()=>{};
 const service=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));requests.push({path:req.url!,bytes:Buffer.concat(chunks)});arrived();await hold;res.setHeader('Content-Type','application/json');res.setHeader('X-Mote-Execution','local');res.end(JSON.stringify(req.url==='/ocr'?{durationMs:0,segments:[{startMs:0,endMs:0,text:'Generated yellow orchard.'}]}:req.url==='/diarize'?{durationMs:3000,engine:'generated',expectedSpeakers:null,observedSpeakers:1,overlapDetection:'unknown',segments:[{startMs:0,endMs:3000,speaker:'SPEAKER_0'}],samples:[]}:transcriptionFails?{durationMs:-1,segments:[]}:transcript));});
 await new Promise<void>(resolve=>service.listen(0,'127.0.0.1',resolve));const address=service.address();assert.ok(address&&typeof address!=='string');const url='http://127.0.0.1:'+address.port;
 await sources.register({id:'phone',name:'Generated phone',kind:'local-files',deviceId:'generated-phone',platform:'android',retention:'archive'});
 let processing:FileProcessing,engine:ExecutionEngine,control:BackgroundModelAuthorization,images:ImageProcessing|undefined;
 const authority:ModelProcessingAuthority=async(request,signal,task)=>{
  seen.push({...request});const id=request.ownerIntentId??control.currentId??'automatic-media:'+request.captureId;
  if(request.ownerIntentId)await control.assertOwnerIntent(id,request.captureId);
  if(!request.ownerIntentId&&!control.currentId)await control.automatic(id,[request.captureId],'file');
  return control.run(id,async authorizedSignal=>{const check=async ()=>{authorizedSignal.throwIfAborted();await control.assertCurrent(request.connection);await control.assertDisclosure([{sourceId:(await files.version(request.captureId)).source_id}]);};await check();const result=await task(authorizedSignal,check);await check();return result;},signal);
 };
 authority.ownerIntent=captureId=>{ownerIntentCalls++;return control.ownerIntent(captureId);};
 let configuration:ReturnType<FileProcessing['configurationSnapshot']>|undefined;
 const create=async()=>{control=new BackgroundModelAuthorization(store,()=>processing?.modelConnections()??[]);engine=new ExecutionEngine(store);engine.bindModelAuthority(control);processing=new FileProcessing(testScope(t),files,undefined,undefined,{modelAuthority:authority,executor:engine,configuration,analyze:async(records,prompt)=>{summaryCalls++;return {answer:prompt.includes('groups')?JSON.stringify({groups:records.map((_r,i)=>[i])}):'Generated summary',citations:records.map(r=>({id:r.id}))};}});await processing.runtime.ready;await processing.initializeConfiguration();if(!configuration){const settings={...processing.view().settings,enabled:true,audioProcessor:'audio.http',imageProcessor:'image.http',endpoint:url+'/transcribe',localEndpoint:url+'/transcribe',imageEndpoint:url+'/ocr',summarize:false};await processing.update({revision:processing.view().revision,settings,policy:fixtureFilePolicy(settings,processing.runtime.registry)});}store.captureInputReceived=async input=>await control.receive(input.id,{sourceId:input.provenance?.sourceId??input.deviceId});};
 await create();
 t.after(async()=>{release();service.closeAllConnections();await new Promise<void>(resolve=>service.close(()=>resolve()));await images?.close();await processing.close();await engine.close();control.close();await files.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 const upload=async(bytes=audio,mimeType='audio/wav')=>{const begun=await files.begin({sourceId:'phone',item:{externalId:randomUUID(),revision:'1',observedAt:new Date().toISOString(),title:'Generated original',kind:'file',layer:'original',text:'',mimeType,deleted:false},sha256:sha256(bytes),sizeBytes:bytes.length},()=>{});await files.part(begun.uploadId,0,bytes,()=>{});return (await files.commit(begun.uploadId,()=>{})).id;};
 const command=async (action:'on'|'off'|'stop'|'exclude',excludedSourceIds?:string[])=>await control.command({action,revision:(await control.view()).revision,operationId:randomUUID(),...(action==='exclude'?{excludedSourceIds:excludedSourceIds??[]}:{})});
 await command('off');
 return {store,files,sources,requests,seen,url,failTranscription:(fail:boolean)=>{transcriptionFails=fail;},get processing(){return processing;},get engine(){return engine;},get control(){return control;},upload,command,get summaryCalls(){return summaryCalls;},get ownerIntentCalls(){return ownerIntentCalls;},
  async manual(id:string|string[],run:()=>unknown){const work='generated-manual:'+randomUUID();control.manual(work,'manual',typeof id==='string'?[id]:id);await control.run(work,async()=>{await run();});return work;},
  hold(){let notify!:()=>void;const started=new Promise<void>(resolve=>notify=resolve);arrived=notify;hold=new Promise<void>(resolve=>release=resolve);return {started,release:()=>release()};},
  async restart(){configuration=processing.configurationSnapshot();await images?.close();images=undefined;await processing.close();await engine.close();control.close();await create();},
  async imageProcessor(understanding?:ImageUnderstanding){images=new ImageProcessing(store,processing,engine,{modelAuthority:authority,understanding,probeOcr:async()=>true});await images.initialize();await images.configure({...images.settings(),enabled:true,understandingEnabled:Boolean(understanding)});return images;},
 };
}

test('A1-28: audio received while off keeps its original and is transcribed once when the switch opens',async t=>{
 const f=await fixture(t),id=await f.upload(),due=async ()=>{await f.store.db.run('UPDATE jobs SET available_at=0 WHERE operation_id=$1', ['file:'+id]);await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job' AND item_id=$1", [id]);};
 assert.equal((await f.files.detail(id)).hasOriginal,true);await f.processing.tick();assert.equal(f.requests.length,0);
 await f.command('on');await due();await f.processing.tick();
 assert.equal(f.requests.length,1);assert.deepEqual(f.requests[0].bytes,audio);assert.equal((await f.files.detail(id)).job?.state,'succeeded');assert.equal((await f.files.chunks(id))[0].ocrText,transcript.segments[0].text);
 await f.restart();await f.processing.tick();assert.equal(f.requests.length,1,'restart repeats no completed transcription');
 const fresh=await f.upload();await f.processing.tick();assert.equal(f.requests.length,2);assert.deepEqual(f.requests[1].bytes,audio);
});

test('explicit same-target retry gets new durable steps without resetting previous automatic failures',async t=>{
 const f=await fixture(t),id=await f.upload();await f.processing.tick();const previous=(await f.engine.list({operationId:'file:'+id})).items.map(row=>({id:row.id,state:row.state}));
 const work=await f.manual(id,async ()=>await f.processing.retry(id));assert.ok((await f.engine.list({operationId:'file:'+id})).items.find(row=>row.input.ownerIntentId===work));await f.restart();await f.processing.tick();
 assert.equal(f.requests.length,1);assert.equal((await f.files.detail(id)).job?.state,'succeeded');for(const old of previous)assert.equal((await f.engine.get(old.id))?.state,old.state);assert.ok(f.seen.some(row=>row.ownerIntentId===work));
});

test('file detail follows the current owner retry receipt through work, success, restart and another failure',async t=>{
 const f=await fixture(t);await f.command('on');f.failTranscription(true);const id=await f.upload();await f.processing.tick();
 const extract=async ()=>(await f.files.detail(id)).steps.find(step=>step.step==='extract')!;
 assert.equal((await f.files.detail(id)).job?.state,'failed');assert.equal((await extract()).state,'failed');
 const oldFailure=(await f.engine.list({operationId:'file:'+id})).items.find(row=>row.kind.startsWith('file-step.')&&row.state==='failed')!;assert.ok(oldFailure);
 f.failTranscription(false);await f.manual(id,async ()=>await f.processing.retry(id));const barrier=f.hold(),tick=f.processing.tick();await barrier.started;
 try{assert.equal((await extract()).state,'running');assert.equal((await extract()).error,null);}finally{barrier.release();await tick;}
 assert.equal((await f.files.detail(id)).job?.state,'succeeded');assert.equal((await extract()).state,'succeeded');assert.equal((await extract()).error,null);assert.equal((await f.files.chunks(id))[0].ocrText,transcript.segments[0].text);
 assert.equal((await f.engine.get(oldFailure.id))?.state,'failed','historical failure remains intact');
 const success=(await f.engine.list({operationId:'file:'+id})).items.find(row=>row.kind.startsWith('file-step.')&&row.state==='succeeded')!;assert.ok(success);
 await f.restart();await f.processing.tick();assert.equal((await extract()).state,'succeeded');assert.equal(f.requests.length,2,'restart does not repeat completed processing');
 f.failTranscription(true);await f.manual(id,async ()=>await f.processing.retry(id));await f.processing.tick();
 assert.equal((await f.files.detail(id)).job?.state,'failed');assert.equal((await extract()).state,'failed');assert.equal(f.requests.length,3);
 assert.equal((await f.engine.get(success.id))?.state,'succeeded','a prior success cannot hide the current failure');
});

test('stop fences late ASR and only an explicit same-original owner confirmation can retry unknown work',async t=>{
 const f=await fixture(t);await f.command('on');const id=await f.upload(),barrier=f.hold(),tick=f.processing.tick();await barrier.started;await f.command('stop');barrier.release();await tick;
 assert.equal(f.requests.length,1);assert.equal((await f.files.chunks(id)).length,0);assert.equal((await f.files.detail(id)).hasOriginal,true);
 assert.equal((await f.processing.cancellation(id)).wait,'unknown');
 await f.command('on');await f.store.db.run('UPDATE jobs SET available_at=0 WHERE operation_id=$1', ['file:'+id]);await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job' AND item_id=$1", [id]);await f.processing.tick();
 assert.equal(f.requests.length,1,'an unknown media outcome is never resent automatically after reopening');
 await assert.rejects(async ()=>await f.processing.retry(id,'transcribe',false,true));
 await assert.rejects(f.manual('unrelated-original',async ()=>await f.processing.retry(id,'transcribe',false,true)));
 await assert.rejects(f.manual(id,async ()=>await f.processing.retry(id,'transcribe',false,false)));
 assert.equal(f.requests.length,1);
 await f.manual(id,async ()=>await f.processing.retry(id,'transcribe',false,true));await f.processing.tick();
 assert.equal(f.requests.length,2);assert.equal((await f.files.chunks(id))[0].ocrText,'Generated orchard transcript.');
});

test('A1-28/A1-29: audio received while off and after a media connection replacement is transcribed once',async t=>{
 const f=await fixture(t),due=async ()=>{await f.store.db.run("UPDATE jobs SET available_at=0 WHERE kind LIKE 'files.%'");await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job'");};
 await f.command('off');const gap=await f.upload();await f.processing.tick();assert.equal(f.requests.length,0);assert.equal((await f.files.detail(gap)).hasOriginal,true);
 const approved=f.processing.modelConnections(),config=f.processing.configurationSnapshot();config.policy.services.find(s=>s.id==='asr-api')!.apiKey='generated-replacement-secret';await f.processing.update({revision:f.processing.view().revision,...config});assert.notDeepEqual(f.processing.modelConnections(),approved);
 await f.command('on');await due();await f.processing.tick();assert.equal(f.requests.length,1);assert.deepEqual(f.requests[0].bytes,audio);assert.equal((await f.files.chunks(gap))[0].ocrText,transcript.segments[0].text,'a replaced media connection needs no new confirmation');
 const id=await f.upload();await due();await f.processing.tick();assert.equal(f.requests.length,2);assert.deepEqual(f.requests[1].bytes,audio);assert.equal((await f.files.chunks(id))[0].ocrText,transcript.segments[0].text);
 assert.equal(JSON.stringify(f.processing.modelConnections()).includes('generated-replacement-secret'),false);
});

test('deterministic text extraction needs no approval while summary inherits the original grant',async t=>{
 const f=await fixture(t),plain=await f.upload(Buffer.from('Generated plain text before approval.'),'text/plain');await f.processing.tick();assert.equal((await f.files.chunks(plain))[0].ocrText,'Generated plain text before approval.');assert.equal(f.requests.length,0);
 const config=f.processing.configurationSnapshot();config.policy.profiles.filter(p=>p.processorId==='text.utf8').forEach(p=>p.summarize=true);config.settings.summarize=true;await f.processing.update({revision:f.processing.view().revision,...config});
 const old=await f.upload(Buffer.from('Generated no automatic summary.'),'text/plain');await f.processing.tick();assert.equal(f.summaryCalls,0);assert.equal((await f.files.chunks(old))[0].ocrText,'Generated no automatic summary.');
 await f.command('on');const fresh=await f.upload(Buffer.from('Generated approved summary input.'),'text/plain');await f.processing.tick();assert.equal(f.summaryCalls,1);assert.ok((await f.files.detail(fresh)).artifacts.some(a=>a.kind==='summary'));assert.ok(f.seen.some(s=>s.stage==='file-summary'));
});

test('A1-25: image OCR sends the exact bytes of an original received while off',async t=>{
 const f=await fixture(t),images=await f.imageProcessor(),bytes=await sharp({create:{width:4,height:4,channels:3,background:'#ffee00'}}).png().toBuffer(),due=async (id:string)=>{await f.store.db.run('UPDATE jobs SET available_at=0 WHERE operation_id=$1', ['image:'+id]);await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{available_at}',to_jsonb(0)) WHERE kind='perception_job' AND item_id=$1", [id]);};
 const denied=await f.upload(bytes,'image/png');await images.tick();assert.equal(f.requests.length,0);assert.equal((await f.files.detail(denied)).hasOriginal,true);
 await f.command('on');await due(denied);await images.tick();assert.equal(f.requests.length,1);assert.equal(f.requests[0].path,'/ocr');assert.deepEqual(f.requests[0].bytes,bytes);assert.ok((await images.detail(denied)).products.some(p=>p.kind==='ocr'));
});

test('remote ASR cannot read an original or invoke its transport before the host check',async t=>{
 const provider=new HttpTranscriptionProvider();let calls=0,reads=0;t.mock.method(globalThis,'fetch',async(_url,input)=>{calls++;const parts:Buffer[]=[];for await(const part of input!.body as unknown as AsyncIterable<Buffer>)parts.push(part);assert.deepEqual(Buffer.concat(parts),audio);return new Response(JSON.stringify(transcript),{status:200});});
 const {fileProcessingSchema}=await import('@mote/shared'),settings=fileProcessingSchema.parse({endpoint:'https://generated-model.invalid/asr',allowRemote:true}),body={async *[Symbol.asyncIterator](){reads++;yield audio;}};
 await assert.rejects(provider.transcribe({body,sizeBytes:audio.length,mimeType:'audio/wav',settings,maxAudioMs:10000,signal:new AbortController().signal,authorizeModel:()=>{throw Error('Generated owner denial');}}));assert.equal(calls,0);assert.equal(reads,0);
 const result=await provider.transcribe({body,sizeBytes:audio.length,mimeType:'audio/wav',settings,maxAudioMs:10000,signal:new AbortController().signal,authorizeModel:()=>{}});assert.deepEqual(result,transcript);assert.equal(calls,1);assert.equal(reads,1);
});


test('local dialogue preserves one original authority across ASR, diarization and semantic grouping',async t=>{
 const f=await fixture(t),config=f.processing.configurationSnapshot(),native=await serveGeneratedFunasr(t,{audio,durationMs:3000,segments:transcript.segments.map(segment=>({...segment,speaker:0}))});
 const settings={...config.settings,audioProcessor:'audio.local-dialogue',diarizationProcessor:'audio.diarize',localEndpoint:native.endpoint,localWorkerApiKey:native.token,speakerCount:null,semanticTurns:true};
 const policy=fixtureFilePolicy(settings,f.processing.runtime.registry);policy.profiles.find(profile=>profile.processorId==='audio.local-dialogue')!.parameters.deduplicate=false;
 await f.processing.update({revision:f.processing.view().revision,settings,policy});await f.command('on');const id=await f.upload();await f.processing.tick();
 assert.equal((await f.files.detail(id)).job?.state,'succeeded');assert.deepEqual(native.originals.map(r=>r.path),['/transcribe','/diarize']);for(const request of native.originals)assert.deepEqual(request.bytes,audio);
 assert.ok((await f.files.detail(id)).artifacts.some(a=>a.kind==='dialogue'&&a.semanticGrouping===true));assert.ok(f.seen.some(r=>r.stage==='diarization'));assert.ok(f.seen.some(r=>r.stage==='semantic-turns'));
 assert.equal(await f.control.workState('automatic-media:'+id),'current');
});

test('manual image retry leaves the old terminal step and preserves its new owner scope',async t=>{
 const f=await fixture(t),images=await f.imageProcessor(),bytes=await sharp({create:{width:4,height:4,channels:3,background:'#113355'}}).png().toBuffer(),id=await f.upload(bytes,'image/png');await images.tick();for(const step of (await f.engine.list({operationId:'image:'+id})).items)await f.engine.fail(step.id,'generated_terminal_failure');const before=(await f.engine.list({operationId:'image:'+id})).items.map(step=>({id:step.id,state:step.state}));
 const work=await f.manual(id,async ()=>await images.retry(id,false));await images.tick();assert.equal(f.requests.length,1);assert.ok((await images.detail(id)).products.some(p=>p.kind==='ocr'));assert.ok(f.seen.some(r=>r.ownerIntentId===work));for(const old of before)assert.equal((await f.engine.get(old.id))?.state,old.state);
});


for(const action of ['off','stop'] as const)test(`${action} during VLM pixel processing preserves the original and fences publication correctly`,async t=>{
 const f=await fixture(t),bytes=await sharp({create:{width:4,height:4,channels:3,background:'#448899'}}).png().toBuffer();
 const settings:ModelSettings={provider:'custom',protocol:'openai-completions',model:'generated-model',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'',headers:{},extraBody:{},maxTokens:8192,agentTimeoutMs:2000,modelRequestTimeoutMs:1000,reasoningEffort:'auto',allowUnauthenticatedLocal:true};
 let arrive!:()=>void,release!:()=>void,calls=0,closed=0,activeSignal:AbortSignal|undefined;
 const started=new Promise<void>(resolve=>arrive=resolve),held=new Promise<void>(resolve=>release=resolve),outcomes:string[]=[],pixelBodies:string[]=[];t.after(()=>release());
 const adapter=imageUnderstanding({selection:()=>({fingerprint:'generated-vlm',configured:true,receipt:{model:settings.model},settings,identity:{kind:'profile',id:'generated-vlm'}}),metered:async(_settings,_attribution,task)=>{try{const result=await task(()=>{});outcomes.push('completed');return result;}catch(error){outcomes.push('failed');throw error;}},factory:async(_settings,reader,_host,identity)=>{
  assert.deepEqual(identity,{kind:'profile',id:'generated-vlm'});
  return {configured:true,close:async()=>{closed++;},query:async input=>{
   calls++;activeSignal=input.signal;input.assertContextAuthority?.();await assertQueryAuthority();
   const pixels=await reader.readImage!({id:input.directImages![0].id});pixelBodies.push(pixels.data);arrive();await held;
   // Deliberately emulate a provider returning after cancellation.
   return {answer:JSON.stringify({text:'Generated blue image observation.',regions:[]}),citations:[],trace:[],runId:randomUUID()};
  }};
 }});
 const images=await f.imageProcessor(adapter);await f.command('on');const id=await f.upload(bytes,'image/png'),tick=images.tick();await started;assert.equal(pixelBodies[0],bytes.toString('base64'));
 assert.ok(f.seen.some(request=>request.stage==='image-understanding'&&request.captureId===id));await f.command(action);assert.equal(activeSignal?.aborted,action==='stop');release();await tick;
 assert.equal(calls,1);assert.equal(closed,1);assert.equal((await f.files.detail(id)).hasOriginal,true);
 assert.deepEqual(outcomes,[action==='stop'?'failed':'completed'],'a revoked late response stays failed in the usage receipt');
 assert.equal((await images.detail(id)).products.some(product=>product.kind==='understanding'),action==='off');
 await images.tick();assert.equal(calls,1,'refresh must neither resend a completed VLM job nor resurrect stopped work');
 const gapBytes=await sharp({create:{width:4,height:4,channels:3,background:'#994488'}}).png().toBuffer(),gap=await f.upload(gapBytes,'image/png');await images.tick();assert.equal(calls,1);assert.equal((await f.files.detail(gap)).hasOriginal,true);
 await f.command('on');await f.store.db.run('UPDATE jobs SET available_at=0 WHERE operation_id=$1', ['image:'+gap]);await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{available_at}',to_jsonb(0)) WHERE kind='perception_job' AND item_id=$1", [gap]);await images.tick();assert.equal(calls,2,'the reopened switch backfills the gap once');assert.ok((await images.detail(gap)).products.some(product=>product.kind==='understanding'));
});


test('historical confirmation freezes membership and durable intents survive restart without fresh authority',async t=>{
 const f=await fixture(t);let images=await f.imageProcessor();const ids:string[]=[];
 for(const color of ['#101011','#202022','#303033'])ids.push(await f.upload(await sharp({create:{width:4,height:4,channels:3,background:color}}).png().toBuffer(),'image/png'));
 await images.prepare();await f.store.db.run("UPDATE pipeline_work_queue SET content_text='succeeded' WHERE kind='perception_job' AND item_id=$1", [ids[2]]);
 const preview=await images.previewHistoricalOcr({sourceId:'phone'}),targets=await images.historicalOcrTargets({token:preview.token});assert.deepEqual(targets,ids.slice(0,2));
 // This old image becomes eligible after confirmation selection; it must not join the batch.
 assert.equal((await f.store.db.run("UPDATE pipeline_work_queue SET current=false,metadata_json=jsonb_set(metadata_json,'{auto_eligible}',to_jsonb(0)) WHERE kind='image_input' AND item_id=$1", [ids[2]])).changes,1);assert.deepEqual(await images.historicalOcrTargets({token:preview.token}),targets);
 const work=await f.manual([...targets],async ()=>await images.processHistoricalOcr({token:preview.token}));
 for(const id of targets)assert.equal(await f.processing.modelIntent(id,'image'),work);
 await assert.rejects(async ()=>await images.processHistoricalOcr({token:preview.token}),{statusCode:409});const calls=f.ownerIntentCalls;
 await f.restart();images=await f.imageProcessor();
 for(const until=Date.now()+5000;Date.now()<until&&(await Promise.all(targets.map(async id=>!(await images.detail(id)).products.some(product=>product.kind==='ocr')))).some(Boolean);){await images.tick();await new Promise(resolve=>setTimeout(resolve,10));}
 assert.equal(f.ownerIntentCalls,calls,'background restart must not request owner authority');assert.equal(f.requests.length,2,JSON.stringify({batch:await f.store.db.all("SELECT * FROM pipeline_work_queue WHERE kind='image_backfill'"),items:await f.store.db.all("SELECT jsonb_array_elements(metadata_json->'items') AS item FROM pipeline_work_queue WHERE kind='image_backfill'"),jobs:await f.store.db.all("SELECT * FROM pipeline_work_queue WHERE kind='perception_job'"),seen:f.seen}));
 for(const id of targets)assert.ok((await images.detail(id)).products.some(p=>p.kind==='ocr'));
 assert.equal(await f.processing.modelIntent(ids[2],'image'),undefined);assert.equal((await images.detail(ids[2])).products.length,0);
 await images.tick();assert.equal(f.requests.length,2);assert.equal(f.ownerIntentCalls,calls);
});

test('historical confirmation rolls back missing item authority and keeps the preview retryable',async t=>{
 const f=await fixture(t),images=await f.imageProcessor(),ids:string[]=[];
 for(const color of ['#415161','#718191'])ids.push(await f.upload(await sharp({create:{width:4,height:4,channels:3,background:color}}).png().toBuffer(),'image/png'));
 await images.prepare();const preview=await images.previewHistoricalOcr({sourceId:'phone'});assert.deepEqual(await images.historicalOcrTargets({token:preview.token}),ids);
 await assert.rejects(async ()=>await images.processHistoricalOcr({token:preview.token}),{statusCode:409});
 await assert.rejects(f.manual(ids[0],async ()=>await images.processHistoricalOcr({token:preview.token})));
 assert.equal((await f.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='image_backfill'"))!.n,0);assert.equal((await f.store.db.get("SELECT count(*) n FROM pipeline_work_queue, jsonb_array_elements(metadata_json->'items') WHERE kind='image_backfill'"))!.n,0);
 for(const id of ids)assert.equal(await f.processing.modelIntent(id,'image'),undefined);
 assert.equal(f.requests.length,0);await f.manual(ids,async ()=>await images.processHistoricalOcr({token:preview.token}));const calls=f.ownerIntentCalls;await images.tick();assert.equal(f.requests.length,2);assert.equal(f.ownerIntentCalls,calls);
});

test('historical preview alone and an empty confirmed selection do not send or acquire authority',async t=>{
 const f=await fixture(t),images=await f.imageProcessor(),preview=await images.previewHistoricalOcr({sourceId:'phone'});
 assert.deepEqual(await images.historicalOcrTargets({token:preview.token}),[]);await images.processHistoricalOcr({token:preview.token});await images.tick();assert.equal(f.requests.length,0);assert.equal(f.ownerIntentCalls,0);
 const id=await f.upload(await sharp({create:{width:4,height:4,channels:3,background:'#aabbcc'}}).png().toBuffer(),'image/png');await images.prepare();await images.previewHistoricalOcr({sourceId:'phone'});await images.tick();
 assert.equal(f.requests.length,0);assert.equal(await f.processing.modelIntent(id,'image'),undefined);assert.equal((await f.files.detail(id)).hasOriginal,true);assert.equal(f.ownerIntentCalls,0);
});


test('a newer single-image intent supersedes a confirmed historical batch without duplicate sends',async t=>{
 const f=await fixture(t),images=await f.imageProcessor(),id=await f.upload(await sharp({create:{width:4,height:4,channels:3,background:'#314159'}}).png().toBuffer(),'image/png');
 await images.prepare();const preview=await images.previewHistoricalOcr({sourceId:'phone'});const old=await f.manual(id,async ()=>await images.processHistoricalOcr({token:preview.token}));
 const current=await f.manual(id,async ()=>await images.retry(id,false));assert.notEqual(current,old);const calls=f.ownerIntentCalls;await images.tick();
 assert.equal(await f.processing.modelIntent(id,'image'),current);assert.equal(f.requests.length,1);assert.equal(f.ownerIntentCalls,calls);
 assert.equal((await f.store.db.get("SELECT (metadata_json->>'queued')::int queued FROM pipeline_work_queue WHERE kind='image_backfill'"))!.queued,0);assert.ok((await images.detail(id)).products.some(p=>p.kind==='ocr'));
});


test('historical item ledger persists exact bytes and a PostgreSQL failure rolls back the batch without consuming preview',async t=>{
 const f=await fixture(t),images=await f.imageProcessor();
 const ids=[];for(const color of ['#112233','#445566'])ids.push(await f.upload(await sharp({create:{width:4,height:4,channels:3,background:color}}).png().toBuffer(),'image/png'));
 await images.prepare();const preview=await images.previewHistoricalOcr({sourceId:'phone'});
 const recover=await rejectPgWrites(f.store,'pipeline_work_queue','INSERT','image_backfill');await assert.rejects(f.manual(ids,async ()=>await images.processHistoricalOcr({token:preview.token})),/Generated PostgreSQL write failure/);
 await recover();assert.equal((await f.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='image_backfill'"))!.n,0);assert.equal((await f.store.db.get("SELECT count(*) n FROM pipeline_work_queue, jsonb_array_elements(metadata_json->'items') WHERE kind='image_backfill'"))!.n,0);
 for(const id of ids)assert.equal(await f.processing.modelIntent(id,'image'),undefined);
 assert.deepEqual(await images.historicalOcrTargets({token:preview.token}),ids);assert.equal(f.requests.length,0);
 await f.manual(ids,async ()=>await images.processHistoricalOcr({token:preview.token}));await f.store.logicalBytes();
 const rows=await f.store.db.all("SELECT jsonb_array_elements(metadata_json->'items') AS item FROM pipeline_work_queue WHERE kind='image_backfill'");assert.equal(rows.length,2);
 assert.deepEqual(rows.map(row=>row.item.capture_id),ids);
 // Membership now lives inside a single charged JSONB work row. Account
 // for the complete queue and verify the frozen items again on reopen.
 const expected=(await f.store.db.get("SELECT sum(pg_column_size(q))::bigint bytes FROM pipeline_work_queue q"))!.bytes;
 assert.ok(expected>0);assert.equal(await f.store.tableBytes('pipeline_work_queue'),expected);
 await f.restart();
 assert.deepEqual(await f.store.db.all("SELECT jsonb_array_elements(metadata_json->'items') AS item FROM pipeline_work_queue WHERE kind='image_backfill'"),rows);
 assert.equal(await f.store.tableBytes('pipeline_work_queue'),expected);
});
