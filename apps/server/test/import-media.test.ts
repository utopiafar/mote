import {authorizeFixtureModels,withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import test from 'node:test';
import {createServer} from 'node:http';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {zipSync} from 'fflate';
import sharp from 'sharp';
import type {ImportJob} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore as Store,StoreError,sha256} from '../src/evidence-store.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {SourceStore} from '../src/sources.js';
import {ImportStore} from '../src/imports.js';
import type {ImportPreparation,ImportPreparationResult} from '../src/imports.js';
import {prepareImportInput} from '../src/import-runtime.js';
import {materialId} from '../src/materials.js';
import {ImportIntakeRegistry,installImportIntake} from '../src/import-intake.js';
import {FileRecipeRegistry,FileOutputRegistry,installFileRecipes} from '../src/file-recipes.js';
import {planGeneratedMemory,generatedMemoryOutput} from './fixtures/memory-planning.js';
import {generatedAppleDouble} from './fixtures/appledouble.js';
import {repliesAfterExit} from './fixtures/format-worker-lifecycle.js';

async function fixture(t:import('node:test').TestContext,modules:string[]=[],seed?:(directory:string)=>Promise<void>,prepareImport?:(input:ImportPreparation)=>Promise<ImportPreparationResult>,configureImage=false){
  // Domain services own setInterval polls directly. Freeze that clock while
  // advancing durable workers explicitly; real I/O and deadlines still run.
  t.mock.timers.enable({apis:['setInterval']});
  const directory=mkdtempSync(join(tmpdir(),'mote-media-import-'));
  let node:Awaited<ReturnType<typeof buildApp>>;
  t.after(async()=>{try{await node?.app.close();}finally{rmSync(directory,{recursive:true,force:true});}});
  await seed?.(directory);
  // File analysis has a separate HTTP path from the generated Memory agent.
  // Reserve our own loopback port and verify that no model request reaches it.
  let requests=0;
  const guard=createServer((req,res)=>{requests++;req.resume();res.writeHead(400).end();});
  guard.listen(0,'127.0.0.1');await once(guard,'listening');
  t.after(async()=>{
    await new Promise<void>((resolve,reject)=>guard.close(error=>error?reject(error):resolve()));
    assert.equal(requests,0,'media intake must not issue HTTP model requests');
  });
  const address=guard.address();assert.ok(address&&typeof address==='object');
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-media-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
    // Exercise native extraction without requesting optional model analysis.
    audio:{refinement:{mode:'off'}},perception:{understandingEnabled:false},
    models:{deployment:{model:'fixture',baseUrl:'http://127.0.0.1:'+address.port+'/v1',apiKey:'',allowUnauthenticatedLocal:true,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  const processingPlugins=await Promise.all(modules.map(async module=>((await import(pathToFileURL(module).href)).default)));
  const calls:string[]=[],modelCalls:string[]=[],failed=new Set<string>();
  const start=async()=>{
    node=await buildApp(config,{backgroundWorker:false,processingPlugins,prepareImport,transcriptionProvider:{transcribe:async input=>{
      const parts:Buffer[]=[];for await(const part of input.body)parts.push(part);const key=Buffer.concat(parts).toString();calls.push(key);
      if(failed.has(key))throw new StoreError('Generated unsupported response',422);
      return {durationMs:1000,segments:[{startMs:0,endMs:1000,text:'Generated participant described a plan; its outcome is unknown.'}]};
    }},agent:{configured:true,close:async()=>{},query:async input=>{
      if(await planGeneratedMemory(input))return {answer:'Generated packages submitted.',citations:[],trace:[],runId:'generated-media-planner'};
      modelCalls.push(input.traceContext?.phase??'query');const evidence=(await node.memories.readEvidence(input.evidenceIds!))[0];
      return {answer:generatedMemoryOutput(input),citations:evidence?[{id:evidence.id,capturedAt:evidence.capturedAt,appName:evidence.appName,excerpt:''}]:[],trace:[],runId:'generated-media-model'};
    }}});await node.app.ready();
  };
  await start();await node.processing.save({revision:node.processing.view().revision,settings:{...node.processing.view().settings,enabled:true,audioProcessor:'audio.http',summarize:false},policy:fixtureFilePolicy({...node.processing.view().settings,enabled:true,audioProcessor:'audio.http',summarize:false},node.processing.runtime.registry)});
  if(!configureImage)await authorizeFixtureModels(node);
  const headers={authorization:'Bearer '+config.privateCredential!.token};
  const create=async(files:{name:string;dataBase64:string}[],processing:'automatic'|'preview'='automatic',instruction='')=>{
    const result=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{files,processing,instruction}});assert.equal(result.statusCode,202,result.body);let job=result.json<ImportJob>();
    // A persisted preview can be visible while the prepare grant is
    // finishing. Join that exact phase before confirming or retrying it.
    await t.waitFor(async()=>{
      job=await node.imports.get(job.id);
      assert.ok(!['queued','preparing','importing'].includes(job.status));
      if(job.status==='awaiting_confirmation')assert.equal(job.reviewGate?.decision,'confirmation');
      assert.equal(await node.store.db.get(`SELECT 1 FROM jobs WHERE kind IN ('imports.prepare','imports.commit')
        AND input->>'jobId'=$1 AND state IN ('waiting','running')`,[job.id]),undefined);
    },{timeout:30000,interval:20});
    return job;
  };
  const organize=async()=>{for(let attempt=0;attempt<20;attempt++)if(await node.materialOrganizer.tick(200)===0)return;throw Error('Generated organizer did not settle');};
  return {get node(){return node;},calls,modelCalls,failed,create,organize,headers,async restart(){await node.app.close();await start();}};
}
const entry=(name:string,bytes:Buffer|string)=>({name,dataBase64:Buffer.from(bytes).toString('base64')});

test('a link-only diary record attaches host-retained ZIP media through helper, preview, confirmation and restart',async t=>{
 const text='![Generated photo](assets/photo.png)',png=await sharp({create:{width:8,height:8,channels:3,background:'#abc'}}).png().toBuffer();
 const f=await fixture(t,[],undefined,async input=>{
  assert.equal(input.inputPaths.length,1);assert.match(input.inputPaths[0],/diary\.md$/);
  assert.equal(input.hostMedia?.length,1);const media=input.hostMedia![0];
  assert.equal(media.relativePath,'diary.zip.contents/assets/photo.png');assert.equal(media.mimeType,'image/png');
  assert.equal(media.contentAvailable,false);assert.equal(media.processing,'after_confirmation');
  assert.equal(existsSync(media.path),false,'Host media is a retained reference, not a parser-readable copy');
  writeFileSync(join(input.workspace,'records.jsonl'),JSON.stringify({item:{externalId:'generated-link-only',revision:'v1',observedAt:'2026-10-26T00:00:00Z',title:'Generated diary',text,kind:'file',layer:'original',document:{recordedAt:'2020-01-01T00:00:00Z',contentRole:'authored'}},evidencePaths:input.inputPaths,attachments:[media.path]})+'\n');
  writeFileSync(join(input.workspace,'dispositions.json'),JSON.stringify({items:input.inputPaths.map(path=>({path,status:'parsed',reason:'Generated diary text'}))}));
  const prepared=prepareImportInput(input),helper=await import(pathToFileURL(prepared.helperPath).href);
  assert.deepEqual(await helper.validateRecords('records.jsonl'),{valid:true,count:1,errors:[]});
  return {summary:'Generated diary; media extraction follows confirmation.',reviewDecision:{confidence:'high',ambiguous:false,requiresConfirmation:false,reason:'Explicit generated source mapping'}};
 });
 const job=await f.create([entry('diary.zip',Buffer.from(zipSync({'diary.md':Buffer.from(text),'assets/photo.png':png})))],'preview','Preserve diary entries and image references');
 assert.equal(job.status,'awaiting_confirmation',JSON.stringify(job));assert.deepEqual(job.warnings,[]);
 assert.equal(job.preview?.count,2);assert.equal(job.preview?.samples[0].attachmentCount,1);
 assert.equal(job.dispositions?.counts.parsed,1);assert.equal(job.dispositions?.counts.processing,1);assert.equal(job.dispositions?.counts.container,1);assert.equal(job.dispositions?.items.length,3);
 const response=await f.node.app.inject({method:'POST',url:`/api/imports/${job.id}/confirm`,headers:f.headers});assert.equal(response.statusCode,202,response.body);
 let saved=await f.node.imports.get(job.id);for(let attempt=0;attempt<500&&['awaiting_confirmation','importing'].includes(saved.status);attempt++){await new Promise(r=>setTimeout(r,10));saved=await f.node.imports.get(job.id);}
 assert.equal(saved.status,'completed');assert.equal(saved.progress.imported,2);
 const diary=await f.node.sources.getItem(saved.sourceId,'generated-link-only');
 assert.ok(diary);assert.equal(diary.text,text);assert.equal(diary.document?.recordedAt,'2020-01-01T00:00:00Z');
 const imageId=saved.media![0].fileId;assert.deepEqual(diary.document?.attachments?.map(attachment=>attachment.id),[imageId]);assert.deepEqual(await f.node.archivedFiles.read(imageId),png);
 await f.restart();
 const read=await f.node.app.inject({url:`/api/imports/${job.id}`,headers:f.headers});assert.equal(read.statusCode,200);assert.equal(read.json<ImportJob>().status,'completed');
 assert.equal((await f.node.sources.getItem(saved.sourceId,'generated-link-only'))?.document?.attachments?.[0].id,imageId);
});

test('ZIP AppleDouble members are retained and explicitly excluded by bytes while ._ named images still process',async t=>{
 const f=await fixture(t,[],undefined,undefined,true),metadata=generatedAppleDouble(),png=await sharp({create:{width:8,height:8,channels:3,background:'#abc'}}).png().toBuffer();let ocr=0;
 f.node.processing.runtime.registry.get('image.http').process=async()=>{ocr++;return {durationMs:0,segments:[]};};
 await f.node.processing.save({revision:f.node.processing.view().revision,settings:{...f.node.processing.view().settings,imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/fixture'},policy:fixtureFilePolicy({...f.node.processing.view().settings,imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/fixture'},f.node.processing.runtime.registry)});
 await authorizeFixtureModels(f.node);
 const job=await f.create([entry('generated.zip',Buffer.from(zipSync({'__MACOSX/._photo.jpg':metadata,'._actual.png':png})))],'preview');
 assert.equal(job.status,'awaiting_confirmation',JSON.stringify(job));assert.equal(job.dispositions?.counts.excluded,1);assert.equal(job.dispositions?.counts.processing,1);
 const excluded=job.dispositions!.items.find(i=>i.status==='excluded')!;assert.match(excluded.reason,/AppleDouble/);
 assert.deepEqual(await f.node.archivedFiles.read(excluded.fileId),metadata);assert.equal(job.media?.length,1);assert.equal(job.media![0].format.mimeType,'image/png');
 await withFixtureOwnerModelWork(f.node,()=>f.node.imports.confirm(job.id));await f.node.processing.tick();assert.equal(ocr,1);assert.equal(f.calls.length,0);assert.equal(f.modelCalls.length,0);
 await f.restart();assert.deepEqual(await f.node.archivedFiles.read(excluded.fileId),metadata);await f.node.processing.tick();assert.equal(f.calls.length,0);
});

test('a metadata-only original retains excluded accounting without a zero-output success, model or image job',async t=>{
 const f=await fixture(t),metadata=generatedAppleDouble(),job=await f.create([entry('looks-like-a-photo.jpg',metadata)]);
 assert.equal(job.status,'unsupported',JSON.stringify(job));assert.equal(job.dispositions?.counts.excluded,1);assert.equal(job.dispositions?.counts.unsupported,0);assert.match(job.dispositions!.items[0].reason,/AppleDouble/);assert.equal(job.media?.length,0);assert.equal(job.preview?.count,0);assert.equal(job.captureIds.length,0);
 await assert.rejects(withFixtureOwnerModelWork(f.node,()=>f.node.imports.confirm(job.id)),{statusCode:409});
 assert.equal((await f.node.imports.get(job.id)).status,'unsupported');assert.match(job.error??'',/no searchable text or media work/);
 assert.deepEqual(await f.node.archivedFiles.read(job.files[0].id),metadata);assert.equal(f.calls.length,0);assert.equal(f.modelCalls.length,0);
});

// Each case extracts all 61 originals, verifies them three times and
// restarts a managed PostgreSQL vault. Keep the poll deadline independent.
for(const pollDuringOrganizing of [false,true])test(pollDuringOrganizing?
 '61 generated MP3 originals and receipts survive a processing poll during organizer publication without duplicate extraction':
 '61 generated MP3 container members use the Android file pipeline without model import or invented dates',async t=>{
  const f=await fixture(t),originals=Object.fromEntries(Array.from({length:61},(_,i)=>[`2020-01-01-call-${i}.mp3`,Buffer.from('ID3-generated-'+i)])),zip=Buffer.from(zipSync(originals));
  const job=await f.create([entry('calls.zip',zip)]);assert.equal(job.status,'completed',JSON.stringify(job));assert.equal(job.files.length,62);assert.equal(job.media?.length,61);
  assert.equal(job.dispositions?.counts.processing,61);assert.equal(job.dispositions?.counts.container,1);assert.equal(job.dispositions?.counts.parsed,0);
  assert.equal(job.progress.imported,61);assert.equal(f.calls.length,0);assert.equal(f.modelCalls.length,0);
  assert.ok(job.media!.every(item=>item.format.mimeType==='audio/mpeg'&&!item.searchable&&item.processing?.state==='waiting'));
  const received=await Promise.all(job.media!.map(async item=>{
    const record=(await f.node.files.detail(item.captureId!)).item;assert.equal(record.observedAt,job.createdAt);assert.equal(record.document?.recordedAt,undefined);assert.equal(record.document?.occurredAt,undefined);
    const source=(await f.node.sources.getItem(job.sourceId,record.externalId))!;assert.equal(source.captureId,item.captureId);assert.ok(source.receivedAt);
    return {captureId:source.captureId,externalId:source.externalId,revision:source.revision,receivedAt:source.receivedAt};
  }));
  if(pollDuringOrganizing){
    let enter!:()=>void,release!:()=>void,paused=false;
    const entered=new Promise<void>(resolve=>enter=resolve),held=new Promise<void>(resolve=>release=resolve);
    // Hold an actual source snapshot, then deliver the real domain polls before
    // its commit. The producer must finish before asserting organizer quiescence.
    const boundary=f.node.materialOrganizer as unknown as {readSourceHead:(sourceId:string,externalId:string,signal:AbortSignal)=>Promise<unknown>},read=boundary.readSourceHead.bind(boundary);
    t.mock.method(boundary,'readSourceHead',async(...args:Parameters<typeof read>)=>{const value=await read(...args);if(!paused){paused=true;enter();await held;}return value;});
    const organizing=f.node.materialOrganizer.tick(200);await entered;
    let processing:Promise<void>,accepted:string[]=[];
    try{
      t.mock.timers.tick(5000);processing=f.node.processingServices.tick();
      await t.waitFor(async()=>{
        accepted=(await f.node.store.db.all("SELECT id FROM jobs WHERE kind='files.pipeline'")).map(row=>String(row.id));
        assert.equal(accepted.length,61,'the actual due poll admits all generated files');
      },{timeout:10000});
    }finally{release();}
    await Promise.all([organizing,processing!]);
    // A poll promises its admitted wave, while the shared engine keeps filling
    // freed slots. Join these exact accepted programs before draining changes.
    await f.node.executor.drain(accepted);
  }else{
    await f.organize();await f.node.sourcePipelines.drainMemory(f.node.memoryPipeline,true,100);assert.equal((await f.node.memoryPipeline.list()).length,0,'Memory waits for extracted text');
  }
  await f.node.processing.tick();await f.organize();const ready=await f.node.imports.get(job.id);assert.equal(f.calls.length,61);assert.ok(ready.media!.every(item=>item.searchable&&item.processing?.state==='succeeded'));
  assert.deepEqual([...f.calls].sort(),Object.values(originals).map(bytes=>bytes.toString()).sort(),'each original is transcribed exactly once');
  assert.equal((await f.node.files.search({query:'Generated participant',limit:100})).length,61);
  const imported=job.media![0].captureId!,receipt=(await f.node.processing.explain(imported)).snapshots[0] as any;assert.equal(receipt.recipe.id,'mote.file-extraction');assert.equal(receipt.stagePins[0].id,'mote.extract');
  const retained=async ()=>{
    for(const file of job.files)assert.deepEqual(await f.node.archivedFiles.read(file.id),file.name==='calls.zip'?zip:originals[file.name]);
    assert.equal((await f.node.store.db.get("SELECT count(*) n FROM connector_sync_state WHERE kind='source_version' AND item_id=$1", [job.sourceId]))!.n,61);
    assert.equal((await f.node.store.db.get("SELECT count(*) n FROM file_control_state WHERE kind='file_version' AND metadata_json->>'source_id'=$1", [job.sourceId]))!.n,61);
    return await Promise.all(received.map(async receipt=>{
      const source=(await f.node.sources.getItem(job.sourceId,receipt.externalId))!;
      assert.deepEqual({captureId:source.captureId,externalId:source.externalId,revision:source.revision,receivedAt:source.receivedAt},receipt);
      const detail=await f.node.files.detail(receipt.captureId),file=job.files.find(file=>file.id===job.media!.find(media=>media.captureId===receipt.captureId)!.fileId)!;
      assert.deepEqual(Buffer.concat(await Array.fromAsync(f.node.files.bytesAsync(receipt.captureId))),originals[file.name]);
      assert.equal(detail.job?.state,'succeeded');assert.equal(detail.job?.attempts,1);
      assert.equal(detail.artifacts.filter(artifact=>artifact.kind==='transcript').length,1);
      const chunks=await f.node.files.chunks(receipt.captureId);assert.equal(chunks.length,1);assert.equal(chunks[0].ocrText,'Generated participant described a plan; its outcome is unknown.');
      assert.equal((await f.node.materials.input(materialId(job.sourceId,receipt.externalId),['extracted-text']))?.ready,true);
      return {source,job:detail.job,steps:detail.steps,artifacts:detail.artifacts,chunks};
    }));
  };
  const outputs=await retained();
  const before=f.calls.length;const duplicate=await f.create([entry('calls.zip',zip)]);assert.equal(duplicate.progress.duplicates,61);assert.deepEqual(duplicate.media!.map(item=>item.captureId),job.media!.map(item=>item.captureId));await f.node.processing.tick();assert.equal(f.calls.length,before);
  assert.deepEqual(await retained(),outputs,'duplicate intake preserves every source receipt and extraction result');
  await f.restart();await f.node.processing.tick();await f.organize();assert.equal(f.calls.length,before);assert.ok((await f.node.imports.get(job.id)).media!.every(item=>item.searchable));
  assert.deepEqual(await retained(),outputs,'restart preserves the same originals, source receipts and processing results');
  assert.equal(f.modelCalls.length,0);
});

test('one failed extraction is isolated, retries without reupload, then enters automatic Memory',async t=>{
  const f=await fixture(t);f.failed.add('ID3-generated-fail');const job=await f.create([entry('bad.mp3','ID3-generated-fail'),entry('good.mp3','ID3-generated-good')]);
  await f.node.processing.tick();await f.organize();const first=await f.node.imports.get(job.id);assert.equal(first.media![0].processing?.state,'failed');assert.equal(first.media![1].searchable,true);
  assert.equal((await f.node.materials.input(materialId(job.sourceId,'file:bad.mp3'),['extracted-text']))?.ready,false);
  const count=f.calls.length;f.failed.clear();await f.node.processing.retry(first.media![0].captureId!,'transcribe');await f.node.processing.tick();await f.organize();assert.equal(f.calls.length,count+1);
  await f.node.sourcePipelines.drainMemory(f.node.memoryPipeline,true,100);await Promise.all((await f.node.memoryPipeline.list()).map(item=>f.node.memoryPipeline.run(item.id)));
  assert.equal((await f.node.memoryPipeline.list()).length,1);assert.equal((await f.node.memoryPipeline.get((await f.node.memoryPipeline.list())[0].id)).automaticGrants?.length,2);assert.ok((await f.node.memoryPipeline.list()).every(item=>item.status==='completed'));assert.ok(f.modelCalls.length>0);
  assert.ok((await f.node.imports.get(job.id)).media!.every(item=>item.memory?.state==='completed'),'zero admitted memories still have completed processing receipts');
  const memoryId=(await f.node.imports.get(job.id)).media![0].memory!.jobIds[0];
  await f.node.store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('waiting_for_model'::text)) WHERE id=$1", [memoryId]);
  assert.equal((await f.node.imports.get(job.id)).media![0].memory?.state,'waiting_for_model','a model configuration wait is not reported as disabled Memory');
  await f.node.store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{status}',to_jsonb('paused'::text)) WHERE id=$1", [memoryId]);
  assert.equal((await f.node.imports.get(job.id)).media![0].memory?.state,'paused');
});

test('mixed image and text import uses separate native extraction and preserves original text',async t=>{
  // Preparation succeeds normally; deliver the commit validator's real reply
  // after exit, matching a saved preview followed by an interrupted import.
  const lifecycle=repliesAfterExit(t,1);
  const f=await fixture(t,[],undefined,undefined,true),image=await sharp({create:{width:8,height:8,channels:3,background:'#abc'}}).png().toBuffer();let ocr=0;
  f.node.processing.runtime.registry.get('image.http').process=async()=>{ocr++;return {durationMs:0,segments:[{startMs:0,endMs:0,text:'Generated image text'}]};};
  await f.node.processing.save({revision:f.node.processing.view().revision,settings:{...f.node.processing.view().settings,imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/fixture'},policy:fixtureFilePolicy({...f.node.processing.view().settings,imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/fixture'},f.node.processing.runtime.registry)});
  await authorizeFixtureModels(f.node);
  const job=await f.create([entry('note.txt','Generated original note'),entry('image.png',image)]);assert.equal(job.status,'completed',JSON.stringify(job));assert.equal(job.media?.length,1);assert.equal(job.progress.imported,2);
  await f.node.processing.tick();assert.equal(ocr,1);assert.equal(f.modelCalls.length,0);assert.equal((await f.node.files.chunks(job.media![0].captureId!))[0].ocrText,'Generated image text');
  assert.equal((await f.node.store.search({query:'Generated original note'})).length,1);
  assert.equal(lifecycle.workers.length,2,'plain decoding and commit manifest validation both use real workers');
  for(const worker of lifecycle.workers)await worker.closed;
  assert.equal(lifecycle.workers[1].child.exitCode,0);assert.deepEqual(lifecycle.workers[1].events,['exit','message','close']);
});

test('a deployment plugin extends format, output schema and DAG without changing import or file hosts',async t=>{
  const path=fileURLToPath(new URL('./fixtures/media-intake-plugin.mjs',import.meta.url)),f=await fixture(t,[path]);
  await f.node.processing.save({revision:f.node.processing.view().revision,settings:{...f.node.processing.view().settings,typeProfiles:{'application/vnd.mote.text':'community.text-extract'}},policy:fixtureFilePolicy({...f.node.processing.view().settings,typeProfiles:{'application/vnd.mote.text':'community.text-extract'}},f.node.processing.runtime.registry)});
  const job=await f.create([entry('unknown.custom','MOTE-TEXT\nGenerated first\r\nGenerated second')]);assert.equal(job.status,'completed',JSON.stringify(job));assert.equal(job.media![0].format.id,'community.text-format');
  await f.node.processing.tick();const id=job.media![0].captureId!;assert.equal((await f.node.files.chunks(id))[0].ocrText,'Generated first\nGenerated second');assert.equal(f.calls.length,0);assert.equal(f.modelCalls.length,0);
  const receipt=(await f.node.processing.explain(id)).snapshots[0] as any;assert.equal(receipt.recipe.id,'community.text-pipeline');assert.equal(receipt.stagePins[1].id,'community.normalize-lines');
  const artifact=(await f.node.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE kind='file_artifact' AND item_id=$1 AND current=true AND revision='text'", [id]))!;
  assert.equal(JSON.parse(String(artifact.json)).output.type.id,'community.located-text');assert.equal(JSON.parse(String(artifact.json)).output.payload.body,'Generated first\nGenerated second');
  assert.equal(sha256(await f.node.archivedFiles.read(job.media![0].fileId)),job.files[0].hash);
});

test('capability conflicts and cyclic recipes fail explicitly; install and uninstall schedule no work',()=>{
  const intake=new ImportIntakeRegistry(),stop=installImportIntake(intake),file={id:'fixture',hash:'',name:'x.mp3',relativePath:'x.mp3',mimeType:'application/octet-stream',sizeBytes:1,createdAt:''};
  const unregister=intake.registerFormat({id:'fixture.conflict',version:'1',probe:()=>({mimeType:'audio/mpeg',reason:'Declared format'})});assert.throws(()=>intake.format({file,prefix:Buffer.from('ID3')}),/Ambiguous/);unregister();assert.equal(intake.format({file,prefix:Buffer.from('ID3')})?.mimeType,'audio/mpeg');stop();assert.equal(intake.format({file,prefix:Buffer.from('ID3')}),undefined);
  const recipes=new FileRecipeRegistry(),outputs=new FileOutputRegistry(),dispose=installFileRecipes(recipes,outputs);
  assert.throws(()=>recipes.registerRecipe({id:'fixture.cycle',version:'1',output:'a',steps:[{name:'a',stage:{id:'mote.extract',version:'1'},dependsOn:['a']}]}),/cyclic/);dispose();assert.throws(()=>recipes.resolve({id:'mote.file-extraction',version:'1'},{semanticTurns:false}),/unavailable/);
});

test('retry recovers a retained zero-record import through media intake without reupload',async t=>{
  let legacyId='',originalId='';
  const f=await fixture(t,[],async directory=>{
    const store=await Store.open(directory,{databaseUrl:''}),files=new ArchivedFileStore(store);
    let imports:ImportStore|undefined;
    try{
      imports=new ImportStore(store,files,new SourceStore(store),{prepare:async input=>{
        writeFileSync(join(input.workspace,'records.jsonl'),'');
        return {summary:'Generated legacy parser cannot transcribe audio'};
      }});
      const job=await imports.create({files:[entry('2020-01-01-old.mp3','ID3-generated-legacy')],processing:'automatic'});legacyId=job.id;originalId=job.files[0].id;
      assert.equal((await imports.prepare(job.id)).status,'unsupported');assert.equal((await store.list()).items.length,0);
    }finally{await imports?.stop();await store.close();}
  });
  assert.equal((await f.node.imports.get(legacyId)).status,'unsupported');
  const admitted=await withFixtureOwnerModelWork(f.node,()=>f.node.imports.retry(legacyId));assert.equal(admitted.status,'completed');assert.equal(admitted.media![0].fileId,originalId);
  await f.node.processing.tick();assert.equal(f.calls.length,1);assert.equal((await f.node.imports.get(legacyId)).media![0].searchable,true);
});
