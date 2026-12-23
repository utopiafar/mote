import {authorizeFixtureModels,withFixtureOwnerModelWork,fixtureTopicResult} from './fixtures/model-authorization.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {readAgentCredential} from './login-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import sharp from 'sharp';
import type {QueryInput} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {sha256} from '../src/evidence-store.js';
import {materialId} from '../src/materials.js';
import {fileAttachmentParent,fileAttachmentVersions} from '../src/file-attachments.js';
import {EvidenceReader} from '../src/evidence-reader.js';

const token='generated-attachment-owner',headers={authorization:'Bearer '+token};
const caption='I saved a generated engineering discussion because I wanted to revisit it.';
const words='Generated participant described testing idempotent writes; implementation by the owner is unknown.';
const location={width:8,height:8,polygon:[[1,1],[7,1],[7,5],[1,5]]};

test('bulk attachment lookup follows the single lookup when a file ID also names a chunk',t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`CREATE TABLE file_control_state(id TEXT PRIMARY KEY,item_id TEXT NOT NULL,kind TEXT NOT NULL,metadata_json TEXT NOT NULL);
  CREATE TABLE item_chunks(id TEXT PRIMARY KEY,item_id TEXT NOT NULL,metadata_json TEXT NOT NULL);`);
 const store={db} as Parameters<typeof fileAttachmentVersions>[0];
 const parent='10000000-0000-4000-8000-000000000000',collision='20000000-0000-4000-8000-000000000000';
 const insert=db.prepare(`INSERT INTO file_control_state VALUES (?,?,'file_version',json_object('manifest',json(?)))`);
 insert.run('fv:'+parent,parent,JSON.stringify({item:{document:{attachmentOf:{captureId:randomUUID(),fileId:randomUUID()}}}}));
 insert.run('fv:'+collision,collision,'{}');
 db.prepare('INSERT INTO item_chunks VALUES (?,?,?)').run(collision,parent,JSON.stringify({artifact_id:'generated'}));
 const single=db.prepare(`SELECT v.item_id AS capture_id,json_extract(v.metadata_json,'$.manifest.item.document.attachmentOf') parent
  FROM file_control_state v WHERE v.kind='file_version' AND v.id IN ('fv:'||?,(SELECT 'fv:'||item_id FROM item_chunks WHERE id=? AND json_extract(metadata_json,'$.artifact_id') IS NOT NULL)) LIMIT 1`).get(collision,collision);
 assert.equal(fileAttachmentVersions(store,[parent,collision,collision]).get(collision),single?.parent?single.capture_id:undefined);
 assert.equal(fileAttachmentVersions(store,[parent]).get(parent),parent);
});

async function fixture(t:import('node:test').TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-attachment-composition-')),config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'',allowUnauthenticatedLocal:true,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let node:Awaited<ReturnType<typeof buildApp>>,ocrCalls=0;const modelCalls:QueryInput[]=[],failed=new Set<string>();
 const start=async()=>{
  node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
   const topic=fixtureTopicResult(input);if(topic)return topic;
   modelCalls.push(input);const visible=await reader.evidence({ids:input.evidenceIds!});assert.equal(visible.length,input.evidenceIds!.length);
   const text=visible.map(r=>r.ocrText).join('\n');assert.ok(text.includes(caption)&&text.includes(words),'both strategies receive actual caption and attachment evidence');
   const evidence=visible.map(r=>({id:r.id,quote:r.ocrText.trim()})),common={uncertainty:'Generated fixture; speaker identity and owner implementation are unknown.',admission:{layer:'memory',reason:'Generated supported record',scope:'Generated discussion',attribution:'user'},evidenceIds:visible.map(r=>r.id),evidence};
   let memories=[{...common,domain:'personal',title:'Generated saved discussion',statement:'Saved a discussion to revisit it.'},{...common,domain:'coding',title:'Generated engineering reference',statement:'Retained a referenced idempotency design.',coding:{kind:'principle',scope:'session',applicability:'Generated discussion',validation:'unverified'}}];
   if(input.traceContext?.phase==='review'){const batch=node.memoryPipeline.get(input.traceContext.jobId!).batches.find(b=>b.id===input.traceContext!.batchId)!;memories=[memories[batch.strategy!.recipe.id.endsWith('coding')?1:0]];}
   return fixtureMemoryWorkResult(input,{answer:JSON.stringify({memories}),citations:visible.map(r=>({id:r.id,capturedAt:r.capturedAt,appName:r.appName,excerpt:''})),trace:[],runId:randomUUID()});
  }})});
  await node.processing.runtime.ready;node.processing.runtime.registry.get('image.http').process=async input=>{ocrCalls++;if(failed.has(input.file.id))throw Error('Generated processing failure');return {durationMs:0,segments:[{startMs:0,endMs:0,text:words,imageLocation:location}]};};
  const settings=node.lifecycle.settings();for(const key of ['consolidation','insights','working'] as const)settings[key].enabled=false;await node.lifecycle.save({revision:node.configService.revision,settings});
  await node.perception.save({revision:node.configService.revision,settings:{...node.perception.settings(),allowQueryImages:true,understandingEnabled:false}});await node.app.ready();
 };
 await start();await node.processing.save({revision:node.processing.view().revision,settings:{...node.processing.view().settings,enabled:true,imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/ocr',summarize:false},policy:fixtureFilePolicy({...node.processing.view().settings,enabled:true,imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/ocr',summarize:false},node.processing.runtime.registry)});
 await authorizeFixtureModels(node);
 const bytes=await sharp({create:{width:8,height:8,channels:3,background:'#abcdef'}}).png().toBuffer();
 for(const sourceId of ['generated-images','generated-notes'])node.sources.register({id:sourceId,name:sourceId,kind:'upload',deviceId:'generated-attachments',platform:'import',retention:'archive'});
 const upload=async(key:string)=>{const begun=node.files.begin({sourceId:'generated-images',item:{externalId:key,revision:'1',observedAt:'2026-09-27T00:00:00Z',kind:'file',layer:'original',title:key,mimeType:'image/png',text:''},sha256:sha256(bytes),sizeBytes:bytes.length},()=>{});node.files.part(begun.uploadId,0,bytes,()=>{});return (await node.files.commit(begun.uploadId,()=>{})).id as string;};
 const author=async(key:string,count=1)=>{
  const originals=Array.from({length:count},(_,i)=>node.archivedFiles.put({name:key+'-'+i+'.png',mimeType:'application/octet-stream',bytes}));
  const item={externalId:key,revision:'1',kind:'message',layer:'original',text:caption,observedAt:'2026-09-27T00:00:00Z',document:{contentRole:'authored',recordedAt:'2026-04-13T13:18:00+08:00',timeBasis:'recorded',attachments:originals.map(f=>({id:f.id,mimeType:f.mimeType,name:f.name}))}};
  const parent=await node.sources.upsert('generated-notes',item);node.archivedFiles.attach(parent.id,originals.map(f=>f.id));return {id:parent.id,originals,item,materialId:materialId('generated-notes',key)};
 };
 const request=(parentId:string,fileId:string,body:unknown={mimeType:'image/png'},selectedHeaders=headers)=>node.app.inject({method:'POST',url:`/api/records/${parentId}/attachments/${fileId}/processing`,headers:selectedHeaders,payload:body as any});
 const prepare=async(parentId:string,fileId:string)=>{const response=await request(parentId,fileId);assert.equal(response.statusCode,200,response.body);return response.json().captureId as string;};
 const organize=async()=>{for(let i=0;i<20;i++)if(await node.materialOrganizer.tick(100)===0)return;throw Error('Organizer failed to settle');};
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 return {get node(){return node;},bytes,failed,modelCalls,upload,author,request,prepare,organize,ocrCalls:()=>ocrCalls,async restart(){await node.app.close();await start();}};
}

test('an archived image reuses one extraction and composes with its caption for independent Memory recipes',async t=>{
 const f=await fixture(t),donor=await f.upload('prepared');await f.node.processing.tick();assert.equal(f.ocrCalls(),1);
 const authored=await f.author('caption'),image=authored.originals[0];await f.organize();
 const initial=f.node.materials.input(authored.materialId,['source-body'])!;assert.equal(initial.ready,true);
 const child=await f.prepare(authored.id,image.id);assert.notEqual(child,donor);assert.equal((await f.request(authored.id,image.id)).json().duplicate,true);
 assert.equal(f.node.files.version(child).object_hash,f.node.files.version(donor).object_hash);
 await f.organize();const requirement=`attachment/${image.id}/text`;
 assert.equal(f.node.materials.input(authored.materialId,[requirement])!.ready,false);
 assert.equal(f.node.materials.input(authored.materialId,['source-body'])!.fingerprint,initial.fingerprint);
 await f.node.processing.tick();await f.organize();assert.equal(f.ocrCalls(),1,'the second view reuses raw OCR under the exact processor/input fingerprint');
 const current=f.node.materials.get(authored.materialId)!;assert.equal(current.memberCount,2);assert.equal(current.coverage.state,'complete');
 assert.equal(f.node.materials.get(materialId('generated-notes',f.node.files.detail(child).item.externalId)),undefined,'the attachment belongs to the parent composition');
 const pin=f.node.materials.input(current.ref,['source-body',requirement])!;assert.equal(pin.ready,true);assert.equal(pin.evidenceIds.length,2);
 const records=f.node.materials.evidence(pin.evidenceIds);assert.ok(records.some(r=>r.ocrText.includes(caption)));assert.deepEqual(JSON.parse(records.find(r=>r.ocrText.includes(words))!.ocrText).imageLocation,location);
 const artifact=f.node.files.detail(child).artifacts.find((a:any)=>a.kind==='image-text')!;
 assert.equal((artifact as any).reuse.kind,'same-original-extraction');
 assert.equal((artifact as any).reuse.captureId,undefined,'reuse metadata cannot disclose another logical origin');
 assert.equal((artifact as any).reuse.artifactId,undefined,'the new artifact owns its independent lineage');
 const recipes=[{id:'fixture.attachment-personal',version:'1'},{id:'fixture.attachment-coding',version:'1'}];
 for(const [i,recipe] of recipes.entries())f.node.memoryStrategies.registerRecipe({...recipe,workContract:'range-evaluation@1',requires:['source-body',requirement],extract:{id:'mote.selected-context-extraction',version:'1'},review:{id:i?'mote.coding-review':'mote.personal-review',version:i?'3':'5'}});
 const {job,running}=await withFixtureOwnerModelWork(f.node,async()=>{const job=f.node.memoryPipeline.create({evidenceIds:pin.evidenceIds,recipes});return {job,running:f.node.memoryPipeline.run(job.id)};});const done=await running;assert.equal(done.status,'completed',JSON.stringify(f.node.memoryPipeline.get(job.id)));
 assert.equal(done.memoryIds.length,2);assert.equal(f.modelCalls.filter(c=>c.traceContext?.phase==='extract').length,1);assert.equal(f.modelCalls.filter(c=>c.traceContext?.phase==='review').length,2);assert.equal(f.ocrCalls(),1);
 const reader=f.node.featureServices.archiveReader,result=await withFixtureOwnerModelWork(f.node,()=>reader.timeline({after:'2026-04-13T00:00:00+08:00',before:'2026-04-14T00:00:00+08:00'})),found=Array.isArray(result)?result:result.items;assert.equal(found.length,1);
 assert.equal((await withFixtureOwnerModelWork(f.node,()=>reader.readImage!({id:found[0].id,attachmentId:image.id}))).data,f.bytes.toString('base64'));
 await f.restart();await f.organize();await f.node.processing.tick();assert.equal(f.ocrCalls(),1);assert.equal(f.node.memoryPipeline.list().length,1);
 const chunk=f.node.files.chunks(child)[0];f.node.files.indexed(chunk.id,[1,0],'generated-attachment-vector');
 const candidates=()=>{const query=f.node.files.vectorQuery('generated-attachment-vector',{source:'file',sourceId:'generated-notes'})!;return f.node.store.db.prepare(query.sql).all(...query.values).map(row=>String(row.id));};
 assert.ok(candidates().includes(chunk.id),'the authorized attachment contributes to vector coverage');
 f.node.store.delete(authored.id);await f.organize();
 const retained=f.node.memories.list({includeStale:true});
 assert.deepEqual(retained.map(memory=>memory.id).sort(),[...done.memoryIds].sort(),'releasing originals retains the two verified conclusions');
 for(const id of done.memoryIds){
  const response=await f.node.app.inject({method:'GET',url:'/api/memories/'+id,headers});
  assert.equal(response.statusCode,410,response.body);
  const memory=f.node.memories.get(id);assert.equal(memory.status,'published');assert.equal(memory.evidence.length,2);
  assert.equal(response.body.includes(memory.statement),false);
  for(const evidence of memory.evidence)if(evidence.quote)assert.equal(response.body.includes(evidence.quote),false);
 }
 assert.ok(!candidates().includes(chunk.id),'withdrawn attachment identities do not contribute to candidate or coverage counts');
 assert.equal(f.node.files.version(donor).object_hash,sha256(f.bytes),'independently retained original survives removal of the caption');
 await assert.rejects(f.node.featureServices.archiveReader.readImage!({id:child}));
});

test('processing one selected attachment does not block its caption or another ready attachment',async t=>{
 const f=await fixture(t),authored=await f.author('two-images',2),one=await f.prepare(authored.id,authored.originals[0].id),two=await f.prepare(authored.id,authored.originals[1].id);
 // Explicit forced processing bypasses the shared extraction cache.
 await withFixtureOwnerModelWork(f.node,async()=>f.node.processing.retry(two),{identities:['capture:'+two]});f.failed.add(two);await f.organize();const body=f.node.materials.input(authored.materialId,['source-body'])!;
 await f.node.processing.tick();await f.organize();assert.equal(f.node.files.detail(one).job.state,'succeeded');assert.equal(f.node.files.detail(two).job.state,'failed');
 assert.equal(f.node.materials.input(authored.materialId,['source-body'])!.fingerprint,body.fingerprint);
 const ready=`attachment/${authored.originals[0].id}/text`,waiting=`attachment/${authored.originals[1].id}/text`;
 assert.equal(f.node.materials.input(authored.materialId,['source-body',ready])!.ready,true);assert.equal(f.node.materials.input(authored.materialId,[waiting])!.ready,false);
 const before=f.node.materials.input(authored.materialId,[ready])!.fingerprint;
 assert.equal(f.node.processing.cancellation(two).wait,'unknown');assert.throws(()=>f.node.processing.retry(two,'transcribe',true),{statusCode:409});
 f.failed.delete(two);await withFixtureOwnerModelWork(f.node,async()=>f.node.processing.retry(two,'transcribe',true,true),{identities:['capture:'+two]});await f.node.processing.tick();await f.organize();
 assert.equal(f.node.materials.input(authored.materialId,[waiting])!.ready,true);assert.equal(f.node.materials.input(authored.materialId,[ready])!.fingerprint,before);assert.equal(f.ocrCalls(),2,'recovery reuses the already valid independent image extraction');
});

test('attachment admission requires owner authorization and exact retained parent linkage',async t=>{
 const f=await fixture(t),authored=await f.author('authorized'),other=await f.author('foreign');
 assert.equal((await f.request(authored.id,authored.originals[0].id,{},{})).statusCode,401);
 const {invitation}=f.node.connections.invite({label:'Generated collector',serverUrl:'http://127.0.0.1:57569',deviceId:'generated-attachments'});
 const collector=await readAgentCredential(f.node.connections);
 assert.equal((await f.request(authored.id,authored.originals[0].id,{mimeType:'image/png'},{authorization:'Bearer '+collector.token})).statusCode,403);
 assert.equal((await f.request(authored.id,other.originals[0].id)).statusCode,404);
 assert.equal((await f.request(authored.id,authored.originals[0].id,{})).statusCode,400);
 const child=await f.prepare(authored.id,authored.originals[0].id);assert.equal(fileAttachmentParent(f.node.store,child)?.record.id,authored.id);
 assert.equal(f.node.store.db.prepare("DELETE FROM file_control_state WHERE kind='capture_file' AND item_id=? AND content_text=?").run(authored.id,authored.originals[0].id).changes,1);
 assert.equal(fileAttachmentParent(f.node.store,child),undefined);assert.equal((await f.request(authored.id,authored.originals[0].id)).statusCode,404);
 await assert.rejects(f.node.featureServices.archiveReader.readImage!({id:child}));await f.node.processing.tick();assert.equal(f.ocrCalls(),0);
 await f.organize();assert.equal(f.node.materials.get(materialId('generated-notes',f.node.files.detail(child).item.externalId)),undefined);
});

test('content reuse is opt-in and exact processor settings and versions are required',async t=>{
 const f=await fixture(t),processor=f.node.processing.runtime.registry.get('image.http');processor.reuseByContent=false;
 await f.upload('first');await f.node.processing.tick();await f.upload('second');await f.node.processing.tick();assert.equal(f.ocrCalls(),2);
 processor.reuseByContent=true;await f.upload('third');await f.node.processing.tick();assert.equal(f.ocrCalls(),3,'a processor declared context-sensitive cannot retroactively share its prior products');
 await f.node.processing.save({revision:f.node.processing.view().revision,settings:{...f.node.processing.view().settings,imageEndpoint:'http://127.0.0.1:9008/changed'},policy:fixtureFilePolicy({...f.node.processing.view().settings,imageEndpoint:'http://127.0.0.1:9008/changed'},f.node.processing.runtime.registry)});
 await authorizeFixtureModels(f.node);
 await f.upload('different-settings');await f.node.processing.tick();assert.equal(f.ocrCalls(),4);
 processor.version='generated-next-version';await authorizeFixtureModels(f.node);await f.upload('different-version');await f.node.processing.tick();assert.equal(f.ocrCalls(),5);
});

test('a Central file image cache still requires current background authorization',async t=>{
 const f=await fixture(t);await f.upload('authorized-donor');await f.node.processing.tick();assert.equal(f.ocrCalls(),1);
 const view=(await f.node.app.inject({url:'/api/model-authorization',headers})).json();
 const stopped=await f.node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers,payload:{action:'off',revision:view.authorization.revision,operationId:randomUUID()}});
 assert.equal(stopped.statusCode,200,stopped.body);
 const target=await f.upload('waiting-target');await f.node.processing.tick();
 assert.equal(f.ocrCalls(),1);assert.equal(f.node.files.chunks(target).length,0,'a matching product cannot bypass the closed authorization gate');
 assert.equal(f.node.files.detail(target).job?.error,'background_model_authorization_required');
 await authorizeFixtureModels(f.node);
 f.node.store.db.prepare('UPDATE jobs SET available_at=0 WHERE operation_id=?').run('image:'+target);
 f.node.store.db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.available_at',0) WHERE kind='perception_job' AND item_id=?").run(target);
 await f.node.processing.tick();assert.equal(f.ocrCalls(),1);assert.match(f.node.files.chunks(target)[0].ocrText,/Generated participant/);
});

test('Central file image reuse preserves independent retention and exposes only the target origin',async t=>{
 const f=await fixture(t),donor=await f.upload('private-donor');await f.node.processing.tick();
 const target=await f.upload('public-target');await f.node.processing.tick();assert.equal(f.ocrCalls(),1);
 const chunks=f.node.files.chunks(target);await f.organize();const material=f.node.materials.get(materialId('generated-images','public-target'))!;
 f.node.files.forget(donor);await f.organize();f.node.files.sweep();
 assert.equal(f.node.files.chunks(target)[0].id,chunks[0].id);assert.equal(f.node.files.isCurrentEvidence(chunks[0].id),true);
 assert.match(f.node.materials.read(material.ref).text,/Generated participant/);
 const image=await f.node.app.inject({url:'/api/images/'+target,headers});assert.equal(image.statusCode,200,image.body);
 const disclosed=JSON.stringify({file:f.node.files.detail(target),view:f.node.files.fileView(target),image:image.json(),chunks:f.node.files.chunks(target),material:f.node.materials.read(material.ref)});
 assert.ok(!disclosed.includes(donor));assert.ok(!disclosed.includes('private-donor'));
});

test('Central file image cache rejects a changed privacy transform and corrupt machine output',async t=>{
 const f=await fixture(t),donor=await f.upload('donor');await f.node.processing.tick();
 assert.equal(f.node.store.db.prepare("UPDATE item_outputs SET metadata_json=json_set(metadata_json,'$.payload.durationMs','invalid') WHERE item_id=? AND kind='image_product' AND json_extract(metadata_json,'$.kind')='ocr'").run(donor).changes,1);
 const fresh=await f.upload('corrupt-cache-fallback');await f.node.processing.tick();assert.equal(f.ocrCalls(),2);assert.ok(f.node.files.chunks(fresh).length);
 const masked=await f.upload('privacy-transformed');
 assert.equal(f.node.store.db.prepare("UPDATE items SET payload_json=json_set(payload_json,'$.privacy.mode','masked','$.privacy.redacted',json('true')) WHERE id=?").run(masked).changes,1);
 await f.node.processing.tick();assert.equal(f.ocrCalls(),3);assert.ok(f.node.files.chunks(masked).length);
 assert.equal(f.node.files.detail(masked).artifacts.find((a:any)=>a.kind==='image-text')?.reuse,undefined);
});

test('retaining attachments and restarting never admits historical extraction automatically',async t=>{
 const f=await fixture(t),authored=await f.author('unrequested');await f.organize();await f.node.processing.tick();
 await f.restart();await f.organize();await f.node.processing.tick();assert.equal(f.ocrCalls(),0);
 assert.equal(f.node.store.db.prepare("SELECT COUNT(*) n FROM file_control_state WHERE kind='file_version'").get()!.n,0);
 assert.equal(f.node.materials.input(authored.materialId,['source-body'])!.ready,true);
});

test('partial OCR remains visibly partial while the authored body stays independently ready',async t=>{
 const f=await fixture(t),authored=await f.author('partial'),child=await f.prepare(authored.id,authored.originals[0].id);
 f.node.processing.runtime.registry.get('image.http').process=async()=>({durationMs:0,coverage:'partial',segments:[{startMs:0,endMs:0,text:words,imageLocation:location}]});
 await f.node.processing.tick();await f.organize();assert.equal(f.node.files.detail(child).job.state,'succeeded');
 assert.equal(f.node.materials.get(authored.materialId)!.coverage.state,'partial');
 assert.equal(f.node.materials.input(authored.materialId,['source-body'])!.ready,true);
 assert.equal(f.node.materials.input(authored.materialId,[`attachment/${authored.originals[0].id}/text`])!.ready,true,'available partial text can be explicitly selected without claiming full coverage');
});

test('deleting a parent while OCR is running prevents late attachment evidence from being published',async t=>{
 const f=await fixture(t),authored=await f.author('in-flight'),child=await f.prepare(authored.id,authored.originals[0].id);
 let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>enter=r),held=new Promise<void>(r=>release=r);
 f.node.processing.runtime.registry.get('image.http').process=async()=>{enter();await held;return {durationMs:0,segments:[{startMs:0,endMs:0,text:words,imageLocation:location}]};};
 const running=f.node.processing.tick();await entered;
 try{f.node.store.delete(authored.id);}finally{release();}
 await running;await f.organize();assert.equal(fileAttachmentParent(f.node.store,child),undefined);
 assert.equal(f.node.store.db.prepare("SELECT COUNT(*) n FROM item_outputs WHERE kind='file_artifact' AND item_id=?").get(child)!.n,0);
 await assert.rejects(f.node.featureServices.archiveReader.readImage!({id:child}));
});

test('an empty parent keeps its metadata card while attachment content stays explicitly addressable',async t=>{
 const f=await fixture(t),original=f.node.archivedFiles.put({name:'generated-empty-parent.png',mimeType:'application/octet-stream',bytes:f.bytes});
 const parent=await f.node.sources.upsert('generated-notes',{externalId:'empty-parent',revision:'1',kind:'message',layer:'original',text:'',observedAt:'2026-09-27T00:00:00Z',
  document:{contentRole:'authored',timeBasis:'unknown',attachments:[{id:original.id,mimeType:original.mimeType,name:original.name}]}});
 f.node.archivedFiles.attach(parent.id,[original.id]);
 const child=await f.prepare(parent.id,original.id);
 await f.node.processing.tick();await f.organize();
 const material=f.node.materials.get(materialId('generated-notes','empty-parent'))!,anchors=f.node.materials.evidenceIds(material.ref);
 const blocks=anchors.map(anchor=>String((f.node.store.db.prepare("SELECT json_extract(metadata_json,'$.block_id') AS block_id FROM material_state WHERE kind='material_evidence' AND id='me:'||?").get(anchor) as {block_id:string}).block_id));
 assert.ok(blocks.includes('source-metadata'),'the empty parent keeps its metadata projection');
 assert.ok(blocks.some(id=>id.startsWith('attachment:')),'attachment text is anchored on the parent material');
 assert.ok(blocks.some(id=>id.startsWith('attachment/')),'the attachment image locator is anchored too');
 const agent=new EvidenceReader(f.node.store,f.node.sources,f.node.files,undefined,undefined,f.node.materials).agent({diagnostics:{measure:async(_source:string,_operation:string,run:()=>Promise<unknown>)=>run()} as never});
 const page=await agent.sourceItems!({sourceId:'generated-notes'}) as {items:{id:string;ocrText:string;provenance?:{externalId?:string;uri?:string}}[]};
 const card=page.items.find(row=>row.provenance?.externalId==='empty-parent')!;
 assert.ok(card,'the empty parent keeps its source-item card');
 assert.equal(card.provenance?.uri?.split('#')[1],'source-metadata','the parent card shows its own metadata, not attachment content');
 assert.match(card.ocrText,/"captureId"/);
 const attachment=await agent.evidence!({ids:[anchors[blocks.findIndex(id=>id.startsWith('attachment:'))]!]}) as {ocrText:string}[];
 assert.match(attachment[0]!.ocrText,/"attachment"/,'attachment content stays explicitly addressable');
 assert.match(attachment[0]!.ocrText,/Generated participant described testing idempotent writes/);
});

test('an attachment-only note keeps its metadata card instead of attachment text',async t=>{
 const f=await fixture(t),attachmentId=await f.upload('note-attachment'),id=randomUUID();
 const created=await f.node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,text:'',deviceId:'generated-device',deviceName:'Generated',platform:'macos',capturedAt:'2026-10-29T01:00:00Z',
  metadata:{version:1,observedAt:'2026-10-29T01:00:00Z',attachments:[attachmentId]}}});
 assert.equal(created.statusCode,201,created.body);
 await f.node.processing.tick();await f.organize();
 const material=f.node.materials.list({kind:'mote.note'}).items.find(item=>item.origin.externalId===id)!;
 assert.ok(material,'the attachment-only note has its authored Material');
 const reader=new EvidenceReader(f.node.store,f.node.sources,f.node.files,undefined,undefined,f.node.materials);
 const anchors=f.node.materials.evidenceIds(material.ref);
 const blocks=anchors.map(anchor=>String((f.node.store.db.prepare("SELECT json_extract(metadata_json,'$.block_id') AS block_id FROM material_state WHERE kind='material_evidence' AND id='me:'||?").get(anchor) as {block_id:string}).block_id));
 assert.ok(blocks.includes('record-metadata'),'the attachment-only note keeps its metadata anchor');
 const attachment=blocks.findIndex(blockId=>blockId.startsWith('record-attachment:')&&blockId.split(':').length===3);
 assert.ok(attachment>=0,'processed attachment text is anchored on the note');
 // Public discovery pages visit formal Materials first (MCP browse/search and the context bundle use queryPage).
 const page=reader.queryPage({limit:30},'browse') as {items:{id:string;ocrText:string;provenance?:{uri?:string}}[]};
 const view=page.items.find(row=>row.provenance?.uri?.split('#')[0]===material.ref)!;
 assert.ok(view,'the attachment-only note appears in public discovery');
 assert.equal(view.provenance?.uri?.split('#')[1],'record-metadata','the note card shows its own metadata, not attachment text');
 assert.match(view.ocrText,/"captureId"/);assert.doesNotMatch(view.ocrText,/idempotent/);
 const agent=reader.agent({diagnostics:{measure:async(_source:string,_operation:string,run:()=>Promise<unknown>)=>run()} as never});
 const expanded=await agent.evidence!({ids:[anchors[attachment]!]}) as {ocrText:string}[];
 assert.match(expanded[0]!.ocrText,/Generated participant described testing idempotent writes/,'attachment text stays explicitly addressable');
});
