import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {transcriptSchema,type Transcript} from '@mote/shared';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {FileProcessing} from '../src/file-processing.js';
import {FileReviews} from '../src/file-reviews.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MaterialOrganizerRuntime} from '../src/material-organizers.js';
import {fileExportEntries} from '../src/file-export.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import type {ModelProcessingAuthority} from '../src/model-processing-authority.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';

const bytes=Buffer.from('Generated reusable file body.\nLast paragraph.');
const transcript:Transcript={durationMs:0,segments:[{startMs:0,endMs:0,text:bytes.toString(),documentLocation:{paragraphNumber:1,offset:0,length:bytes.length}}]};
async function fixture(t:TestContext,options:{issued?:boolean;native?:boolean;modelAuthority?:ModelProcessingAuthority}={}){
 const directory=mkdtempSync(join(tmpdir(),'mote-file-extraction-reuse-'));
 let store=await openTestStore(directory),sources=new SourceStore(store),files=new FileStore(store,sources);
 for(const [id,retention] of [['one','archive'],['two','archive'],['snapshot','snapshot']] as const)
  await sources.register({id,name:'Generated '+id,kind:'local-files',deviceId:'generated',platform:'import',retention});
 const instances:FileProcessing[]=[];let calls=0;
 const output={id:'fixture.extraction',version:'1'},payload=z.object({text:z.string(),parser:z.literal('generated')}).strict();
 const start=async()=>{
  const processing=new FileProcessing(testScope(t),files,undefined,undefined,{configuration:instances.at(-1)?.configurationSnapshot(),modelAuthority:options.modelAuthority});instances.push(processing);await processing.runtime.ready;
  processing.runtime.outputs.register({...output,kind:'text',parse:value=>payload.parse(value),project:value=>({...transcript,segments:[{...transcript.segments[0],text:payload.parse(value).text}]})});
  processing.runtime.registry.register({id:'fixture.extract',name:'Generated extraction',version:'1',stage:'extract',localOnly:true,reuseByContent:true,output,
   ...(options.issued?{mediaTypes:['audio/'],managedModel:'dialogue' as const,serviceKind:'asr' as const}:{mediaTypes:['text/']}),
   parameters:[{key:'variant',label:'Generated variant',type:'string',default:'a'}],dependencies:{settings:[],parameters:['variant']},
   process:async input=>{calls++;return {text:bytes.toString()+' '+input.parameters?.variant,parser:'generated'};}});
  return processing;
 };
 let processing=await start();
 const typeProfiles:Record<string,string>=options.native||options.issued?{}:{'text/*':'fixture.extract'};
 const settings={...processing.view().settings,enabled:true,summarize:false,typeProfiles,
  ...(options.issued?{audioProcessor:'fixture.extract',localWorkerApiKey:'generated-only-worker'}:{})};
 await processing.update({revision:processing.view().revision,settings,policy:fixtureFilePolicy(settings,processing.runtime.registry)});
 const upload=async(sourceId:string,key:string,mimeType='text/plain')=>{
  const snapshot=sourceId==='snapshot',hash=sha256(bytes);
  // An earlier observed target is canonical after its later arrival. This
  // exercises extraction and grants across origins without skipping the target as shadowed.
  const observedAt=sourceId==='two'?'2026-10-31T00:00:00Z':'2026-11-01T00:00:00Z';
  const upload=await files.begin({sourceId,relativePath:key,item:{externalId:key,revision:'1',observedAt,title:key,uri:'file:///generated/'+key,kind:'file',layer:snapshot?'snapshot':'original',mimeType,text:'',
   ...(snapshot?{document:{fileIndex:{version:1,fileId:key,parser:'central-pending',mode:'index',status:'pending',coverage:'none',allowRead:true,totalCharacters:0,offset:0,length:0,contentVersion:hash}}}:{})},sha256:hash,sizeBytes:bytes.length},()=>{});
  await files.part(upload.uploadId,0,bytes,()=>{});return String((await files.commit(upload.uploadId,()=>{})).id);
 };
 t.after(async()=>{for(const instance of instances)await instance.settle();await files.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 return {get store(){return store;},get sources(){return sources;},get files(){return files;},upload,output,calls:()=>calls,get processing(){return processing;},async restart(){
  await processing.settle();await files.close();await store.close();store=await openTestStore(directory);sources=new SourceStore(store);files=new FileStore(store,sources);processing=await start();await processing.initializeConfiguration();
 }};
}

test('native extraction reuses retained snapshot text into independent file and Material origins',async t=>{
 const f=await fixture(t,{native:true}),processor=f.processing.runtime.registry.get('text.utf8'),extract=processor.process;
 let calls=0;processor.process=async input=>{calls++;return extract(input);};
 const first=await f.upload('snapshot','private-first.txt');await f.processing.tick();assert.equal((await f.files.fileView(first)).canOpenOriginal,false);
 assert.equal(await f.store.db.get("SELECT 1 FROM file_control_state WHERE kind='file_snapshot_input' AND item_id=$1", [first]),undefined);
 const second=await f.upload('two','independent-second.txt');await f.processing.tick();
 assert.equal(calls,1,'the complete machine extraction survives release of temporary original bytes');
 const a=await f.files.chunks(first),b=await f.files.chunks(second);assert.equal(a.map(r=>r.ocrText).join(''),b.map(r=>r.ocrText).join(''));
 assert.notEqual(a[0].id,b[0].id);assert.notEqual(a[0].fileEvidence!.artifactId,b[0].fileEvidence!.artifactId);
 assert.equal(b[0].fileEvidence!.captureId,second);assert.equal(b[0].provenance!.sourceId,'two');
 // Stored receipts are internal metadata, never authority to disclose a donor.
 await f.store.db.run("UPDATE item_outputs SET metadata_json=jsonb_set(jsonb_set(metadata_json,'{reuse,captureId}',to_jsonb($1::text)),'{reuse,artifactId}',to_jsonb($2::text)) WHERE kind='file_artifact' AND id=$3", [first,a[0].fileEvidence!.artifactId,b[0].fileEvidence!.artifactId]);
 const materials=new MaterialStore(f.store),organizers=new MaterialOrganizerRuntime(f.store,materials);
 try{
  while(await organizers.tick(100));
  const own=(await materials.get(materialId('two','independent-second.txt')))!;assert.match((await materials.read(own.ref)).text,/Last paragraph/);
  await f.files.forget(first);await organizers.tick(100);await f.files.sweep();
  assert.equal((await f.files.chunks(second))[0].id,b[0].id);assert.equal(await f.files.isCurrentEvidence(b[0].id),true);
  assert.match((await materials.read(own.ref)).text,/Last paragraph/);
  const disclosed=JSON.stringify({detail:await f.files.detail(second),view:await f.files.fileView(second),chunks:await f.files.chunks(second),material:await materials.read(own.ref),exports:(await fileExportEntries(f.files,second)).map(e=>e.bytes.toString())});
  for(const forbidden of [first,a[0].fileEvidence!.artifactId,'private-first.txt','file:///generated/private-first.txt'])assert.ok(!disclosed.includes(forbidden),'the new origin must not disclose the removed origin '+forbidden);
 }finally{await organizers.close();}
});

test('native output payload reuse preserves processor parameters, version, MIME and privacy boundaries',async t=>{
 const f=await fixture(t),first=await f.upload('one','first.txt');await f.processing.tick();
 const second=await f.upload('two','second.txt');await f.processing.tick();assert.equal(f.calls(),1);
 const artifact=(await f.files.detail(second)).artifacts.find(a=>a.kind==='text')!;
 assert.deepEqual((await f.processing.artifact(artifact.id)).output.payload,{text:bytes.toString()+' a',parser:'generated'});
 const policy=structuredClone(f.processing.configurationSnapshot().policy);policy.profiles.find(p=>p.processorId==='fixture.extract')!.parameters.variant='b';
 await f.processing.update({revision:f.processing.view().revision,settings:f.processing.view().settings,policy});
 const changed=await f.upload('two','different-parameters.txt');await f.processing.tick();assert.equal(f.calls(),2);assert.match((await f.files.chunks(changed))[0].ocrText,/ b$/);
 f.processing.runtime.registry.get('fixture.extract').version='2';await f.upload('two','different-version.txt');await f.processing.tick();assert.equal(f.calls(),3);
 await f.upload('two','different-mime.txt','text/markdown');await f.processing.tick();assert.equal(f.calls(),4);
 const masked=await f.upload('two','masked.txt');await f.store.db.run("UPDATE items SET payload_json=jsonb_set(jsonb_set(payload_json,'{privacy,mode}',to_jsonb('masked'::text)),'{privacy,redacted}','true'::jsonb) WHERE id=$1", [masked]);
 await f.processing.tick();assert.equal(f.calls(),5,'a privacy-transformed record cannot inherit an untransformed extraction');
 assert.equal((await f.files.chunks(first))[0].ocrText,bytes.toString()+' a');
});

test('cache reuse rechecks target permission and ignores a withdrawn donor',async t=>{
 const f=await fixture(t),first=await f.upload('one','first.txt');await f.processing.tick();assert.equal(f.calls(),1);
 const denied=await f.upload('two','paused-target.txt');await f.sources.update('two',{enabled:false});await f.processing.tick();
 assert.equal(f.calls(),1,'a paused target cannot read original bytes or bind a cache entry');
 assert.equal((await f.files.chunks(denied)).length,0);assert.notEqual((await f.files.detail(denied)).job?.state,'succeeded');
 await f.sources.update('one',{enabled:false});const independent=await f.upload('snapshot','independent.txt');await f.processing.tick();
 assert.equal(f.calls(),2,'the authorized target processes its own bytes when the donor is withdrawn');
 assert.equal((await f.files.detail(independent)).job?.state,'succeeded');assert.match((await f.files.chunks(independent))[0].ocrText,/Last paragraph/);
 assert.equal((await f.files.detail(independent)).artifacts.find(a=>a.kind==='text')?.reuse,undefined);
 assert.equal((await f.files.version(first)).source_id,'one');
});

for(const defect of ['invalid JSON','invalid transcript','partial coverage'] as const)test(`${defect} in an extraction cache falls back to the normal processor`,async t=>{
 const f=await fixture(t,{native:true}),processor=f.processing.runtime.registry.get('text.utf8');let calls=0;
 // Explicit byte-only metadata exercises the existing cross-origin cache as
 // well as its builtin opt-in, including when running this test on the old code.
 processor.reuseByContent=true;processor.process=async()=>{calls++;return transcript;};
 const first=await f.upload('one','first.txt');await f.processing.tick();
 if(defect==='invalid JSON'){
  // PostgreSQL rejects malformed JSON at the column boundary. A JSON
  // scalar holding the same malformed text still exercises the cache reader.
  await assert.rejects(f.store.db.run("UPDATE item_outputs SET metadata_json=$1 WHERE kind='file_artifact' AND item_id=$2",['{broken',first]),{code:'22P02'});
  assert.equal((await f.store.db.run("UPDATE item_outputs SET metadata_json=to_jsonb($1::text) WHERE kind='file_artifact' AND item_id=$2",['{broken',first])).changes,1);
 }
 else if(defect==='invalid transcript')await f.store.db.run("UPDATE item_outputs SET metadata_json=jsonb_set(metadata_json,'{transcript,durationMs}',to_jsonb('invalid'::text)) WHERE kind='file_artifact' AND item_id=$1", [first]);
 else await f.store.db.run("UPDATE item_outputs SET metadata_json=jsonb_set(jsonb_set(jsonb_set(metadata_json,'{coverage}',to_jsonb('partial'::text)),'{complete}','false'::jsonb),'{transcript,coverage}',to_jsonb('partial'::text)) WHERE kind='file_artifact' AND item_id=$1", [first]);
 const second=await f.upload('two','second.txt');await f.processing.tick();
 assert.equal(calls,2);assert.equal((await f.files.detail(second)).job?.state,'succeeded');assert.match((await f.files.chunks(second))[0].ocrText,/Last paragraph/);
});

test('an incompatible native output cache is decoded again and falls back without blocking the file',async t=>{
 const f=await fixture(t),first=await f.upload('one','first.txt');await f.processing.tick();
 await f.store.db.run("UPDATE item_outputs SET metadata_json=jsonb_set(metadata_json,'{output,payload}',$1::jsonb) WHERE kind='file_artifact' AND item_id=$2", [JSON.stringify({text:42,parser:'generated'}),first]);
 const second=await f.upload('two','second.txt');await f.processing.tick();
 assert.equal(f.calls(),2);assert.equal((await f.files.detail(second)).job?.state,'succeeded');assert.match((await f.files.chunks(second))[0].ocrText,/Last paragraph/);
});

test('human corrections and confirmed speaker identities stay on their own origin',async t=>{
 const f=await fixture(t,{native:true}),processor=f.processing.runtime.registry.get('text.utf8');
 let calls=0;processor.process=async()=>{calls++;return {durationMs:1000,segments:[{startMs:0,endMs:1000,text:'Generated raw speech',speaker:'SPEAKER_0'}]};};
 const first=await f.upload('one','first.txt');await f.processing.tick();const original=(await f.files.chunks(first))[0],reviews=new FileReviews(f.files,f.processing);
 await reviews.nameSpeakers(first,{artifactId:original.fileEvidence!.artifactId,names:{SPEAKER_0:'Generated private person'}});
 await reviews.correct(first,{artifactId:original.fileEvidence!.artifactId,chunkId:original.id,originalText:'Generated raw speech',correctedText:'Generated owner correction'});
 const second=await f.upload('two','second.txt');await f.processing.tick();assert.equal(calls,1);
 assert.equal((await f.files.chunks(second))[0].ocrText,'[SPEAKER_0] Generated raw speech');assert.equal((await f.files.chunks(second))[0].fileEvidence!.speakerAttribution,undefined);
 assert.ok(!JSON.stringify(await f.files.detail(second)).includes('Generated private person'));
 assert.ok(!(await fileExportEntries(f.files,second)).some(e=>e.bytes.includes('Generated owner correction')));
});

for(const issued of [true,false])test(issued?'restart never publishes an unfinished extraction as a ready cache entry':'a fresh local extraction after restart never publishes the interrupted result',async t=>{
 const f=await fixture(t,{issued}),processor=f.processing.runtime.registry.get('fixture.extract');
 const entered=Promise.withResolvers<void>(),held=Promise.withResolvers<void>();
 processor.process=async input=>{
  if(issued){
   // Record the native request before blocking. An in-process transform
   // has no external receipt to restore after its worker is closed.
   assert.ok(input.request);
   await input.request.onRequest();
   await input.request.onExecutionFacts?.(false);
  }
  entered.resolve();
  await held.promise;
  return {text:'Generated late private extraction',parser:'generated'};
 };
 const mime=issued?'audio/wav':'text/plain',first=await f.upload('one','interrupted',mime);
 const running=f.processing.tick();
 try{
  assert.ok(await Promise.race([entered.promise.then(()=>true),running.then(()=>false)]),'the original processor must start');
  await f.processing.close();
 }finally{held.resolve();await running;}
 await f.restart();
 assert.equal((await f.files.chunks(first)).length,0);
 // A different pool cannot reclaim another worker's live lease.
 await f.store.db.run("UPDATE jobs SET lease_until=0 WHERE operation_id=$1 AND state='running'",['file:'+first]);
 assert.equal((await f.processing.cancellation(first)).wait,issued?'unknown':null);
 const second=await f.upload('two','after-restart',mime);
 // The normal poll may admit a recovered parent after the new file.
 // Join both real pipelines before checking cache visibility.
 const drain=async()=>{
  await f.processing.tick();
  const steps=await f.store.db.all<{id:string}>("SELECT id FROM jobs WHERE kind='files.pipeline' AND operation_id=ANY($1::text[])",[['file:'+first,'file:'+second]]);
  assert.equal(steps.length,2);
  await f.processing.engine.drain(steps.map(step=>step.id));
 };
 const assertNoLateExtraction=async()=>assert.equal(await f.store.db.get("SELECT 1 FROM item_outputs WHERE kind='file_artifact' AND item_id=ANY($1::text[]) AND metadata_json::text LIKE '%Generated late private extraction%'", [[first,second]]),undefined);
 await drain();
 if(issued){
  await assertNoLateExtraction();
  assert.equal((await f.processing.cancellation(second)).wait,'unknown');
  assert.equal((await f.files.chunks(second)).length,0,'an unresolved issued call cannot become ready after restart');
  assert.notEqual((await f.files.detail(second)).job?.state,'succeeded');
  assert.equal(f.calls(),0);
  await assert.rejects(f.processing.retry(first,'transcribe',true),{statusCode:409});
  await f.processing.retry(first,'transcribe',true,true);
  await drain();
 }
 await assertNoLateExtraction();
 assert.match((await f.files.chunks(second))[0].ocrText,/Last paragraph/);
 assert.equal((await f.files.detail(second)).job?.state,'succeeded');
 assert.equal(f.calls(),1);
});

test('a matching OCR cache cannot grant processing while target authorization is off',async t=>{
 let control!:BackgroundModelAuthorization;
 const authority=(async(request,signal,task)=>{
  const id=control.currentId??'generated-media:'+request.captureId;
  if(!control.currentId)await control.automatic(id,['capture:'+request.captureId],'file');
  return control.run(id,async authorizedSignal=>{const check=async ()=>{authorizedSignal.throwIfAborted();await control.assertCurrent(request.connection);};await check();const result=await task(authorizedSignal,check);await check();return result;},signal);
 }) as ModelProcessingAuthority;
 const f=await fixture(t,{modelAuthority:authority});control=new BackgroundModelAuthorization(f.store,()=>[]);
 const settings={...f.processing.view().settings,imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/ocr'};
 await f.processing.update({revision:f.processing.view().revision,settings,policy:fixtureFilePolicy(settings,f.processing.runtime.registry)});
 let calls=0;f.processing.runtime.registry.get('image.http').process=async()=>{calls++;return transcript;};
 const receive=async (id:string)=>{await f.store.db.transaction(async()=>{await control.receive('capture:'+id,{sourceId:(await f.files.version(id)).source_id});});};
 await control.command({action:'on',revision:0,operationId:randomUUID()});
 const first=await f.upload('one','first.png','image/png');await receive(first);await f.processing.tick();assert.equal(calls,1);
 await control.command({action:'off',revision:(await control.view()).revision,operationId:randomUUID()});
 const second=await f.upload('two','second.png','image/png');await receive(second);await f.processing.tick();
 assert.equal(calls,1);assert.equal((await f.files.detail(second)).job?.error,'background_model_authorization_required');assert.equal((await f.files.chunks(second)).length,0);
 await control.command({action:'on',revision:(await control.view()).revision,operationId:randomUUID()});
 await f.store.db.run('UPDATE jobs SET available_at=0 WHERE operation_id=$1', ['file:'+second]);await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job' AND item_id=$1", [second]);
 await f.processing.tick();assert.equal(calls,1);assert.equal((await f.files.chunks(second))[0].fileEvidence!.captureId,second);
});
