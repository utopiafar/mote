import {openTestStore} from './helpers/pg-test-harness.js';
import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {fixtureMemoryResult,fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type FileRevision} from '@mote/shared';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {MemoryStore,memoryEvidenceFingerprint} from '../src/memory.js';
import {memorySchema} from '../src/memory-schema.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {ContextReader} from '@mote/agent';
import {EvidenceReader} from '../src/evidence-reader.js';

async function fixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-files-generated-')),store=await openTestStore(directory),sources=new SourceStore(store),files=new FileStore(store,sources);
  await sources.register({id:'generated-files',name:'Generated recordings',kind:'local-files',deviceId:'fixture-phone',platform:'android',retention:'archive'});
  const materials=new MaterialStore(store);
  const memories=new MemoryStore(store,async ids=>[...await store.evidence(ids),...await files.evidence(ids),...await materials.evidence(ids)],
    async id=>await files.isCurrentEvidence(id)||await store.isCurrentEvidence(id)||await materials.isCurrentEvidence(id));
  const reader=new EvidenceReader(store,sources,files,undefined,undefined,materials);
  const admission={materialAllowedForMemory:(ref:string)=>reader.materialAllowedForMemory(ref)};
  // Historical chunk citations stay readable. New jobs must select the
  // published transcript block and keep its exact capture and chunk pins.
  const select=async(chunkId:string)=>{
    const [record]=await files.evidence([chunkId]),captureId=record.fileEvidence!.captureId;
    const {sourceId,externalId}=record.provenance!,id=materialId(sourceId,externalId);
    const material=await materials.publish({id,kind:'mote.file',schemaVersion:1,title:'Generated transcript',
      origin:{sourceId,externalId,firstAt:record.capturedAt,lastAt:record.capturedAt},
      members:[{id:captureId,kind:'capture',ref:'capture:'+captureId}],
      blocks:[{id:'transcript',kind:'text',format:'transcript',text:record.ocrText,memberIds:[captureId],locator:{chunkId},evidenceIds:[chunkId]}],
      artifacts:[{key:'extracted-text',state:'ready',blockIds:['transcript']}],coverage:{state:'complete'},
      fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}},{expectedRevision:await materials.revisionForWrite(id)});
    const ids=await materials.evidenceIds(material.ref);assert.equal(ids.length,1);return ids[0];
  };
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  return {store,sources,files,memories,select,admission};
}
const bytes=Buffer.from('generated recording fixture');
function manifest(externalId='recording',revision='v1',previousRevision:string|null=null,observedAt='2026-09-16T01:00:00Z'):FileRevision{return {sourceId:'generated-files',previousRevision,item:{externalId,revision,observedAt,title:'Generated recording.wav',kind:'file',layer:'original',text:'',mimeType:'audio/wav',deleted:false},relativePath:'fixtures/recording.wav',sizeBytes:bytes.length,sha256:sha256(bytes)};}
async function upload(files:FileStore,input=manifest()){const session=await files.begin(input,()=>{});await files.part(session.uploadId,0,bytes,()=>{});return files.commit(session.uploadId,()=>{});}
async function artifact(store:Store,captureId:string,kind='transcript',text='合成转写：我计划下周联系，尚未完成。'){
  const artifactId=randomUUID(),chunkId=randomUUID();
  await store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,created_at,content_text,metadata_json,current) VALUES($1,$2,'file_artifact',$3,$4,$5,$6,true)", [artifactId,captureId,kind,new Date().toISOString(),'generated','{}']);
  await store.db.run("INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,metadata_json) VALUES($1,$3,$8,$4,$5,$6,jsonb_build_object('artifact_id',$2::text,'metadata',$7::jsonb))", [chunkId,artifactId,captureId,1000,2500,text,JSON.stringify({speaker:'SPEAKER_00',uncertain:true}),0]);
  return {artifactId,chunkId};
}
const result=(id:string,quote?:string)=>({answer:JSON.stringify({memories:[{title:'合成记录',statement:`尚未完成的联系计划 [${id}]`,uncertainty:'转写可能有误',evidenceIds:[id],...(quote?{evidence:[{id,offset:0,quote}]}:{})}]}),citations:[{id,capturedAt:'2026-09-16T01:00:00Z',appName:'Generated recording',excerpt:'合成转写'}],trace:[],runId:'generated-file-memory'});

test('typed file chunks retain traceable references and reject arbitrary derived summaries',async t=>{
  const {store,files,memories,select,admission}=await fixture(t),parent=await upload(files),chunk=await artifact(store,parent.id),record=(await files.evidence([chunk.chunkId]))[0];
  const saved=(await memories.extract(await fixtureMemoryResult(memories,result(chunk.chunkId,record.ocrText)),'fixture-model')).items[0];
  assert.equal(memorySchema.parse(saved).evidence![0].fileEvidence?.captureId,parent.id);
  assert.deepEqual(saved.evidence![0].fileEvidence,record.fileEvidence);
  assert.equal(saved.evidence![0].fileEvidence?.artifactId,chunk.artifactId);
  assert.equal(saved.evidence![0].fileEvidence?.startMs,1000);
  assert.equal(saved.evidence![0].fileEvidence?.speaker,'SPEAKER_00');
  assert.equal(saved.evidence![0].fileEvidence?.uncertain,true);
  assert.equal(saved.evidence![0].quote,record.ocrText);
  assert.equal((await memories.publish(saved.id)).status,'published');
  assert.equal((await memories.list({deviceId:'fixture-phone'})).length,1);
  assert.deepEqual((await store.db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='memory' AND owner_id=$1 AND role='evidence' ORDER BY target_id", [saved.id]) as {evidence_id:string}[]).map(r=>r.evidence_id),[parent.id,chunk.chunkId].sort());
  const summary=await artifact(store,parent.id,'summary','模型摘要不是独立原文');
  assert.equal(await files.isCurrentEvidence(summary.chunkId),false);
  await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,result(summary.chunkId,'模型摘要不是独立原文')),'fixture'),{statusCode:409});
  const anchor=await select(chunk.chunkId);
  const pipeline=fixtureMemoryPipeline({store,memories,admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>result(anchor)}});t.after(()=>pipeline.close());
  await assert.rejects(pipeline.create({evidenceIds:[chunk.chunkId]}),{statusCode:409});
  const job=await pipeline.create({evidenceIds:[anchor]});assert.equal(job.totalBatches,1);assert.equal((await pipeline.run(job.id)).status,'completed');
  await assert.rejects(async ()=>await pipeline.create({evidenceIds:[summary.chunkId]}),{statusCode:409});
  const amended={...record,fileEvidence:{...record.fileEvidence as object,startMs:1001}};
  assert.notEqual(memoryEvidenceFingerprint(record),memoryEvidenceFingerprint(amended));
  const repeated={...result(chunk.chunkId),answer:JSON.stringify({...JSON.parse(result(chunk.chunkId).answer),citationIds:[chunk.chunkId]})};
  assert.equal((await memories.extract(await fixtureMemoryResult(memories,repeated),'fixture')).items.length,1);
  await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,{...repeated,answer:JSON.stringify({...JSON.parse(repeated.answer),citationIds:[parent.id]})}),'fixture'),{statusCode:502});
});

test('preferred corrected transcript supersedes old chunks and invalidates only the dependent file memories and checkpoints',async t=>{
  const {store,files,memories,select,admission}=await fixture(t),a=await upload(files),b=await upload(files,manifest('other')),first=await artifact(store,a.id),other=await artifact(store,b.id);
  const unrelated=(await memories.extract(await fixtureMemoryResult(memories,result(other.chunkId)),'fixture')).items[0];await memories.publish(unrelated.id);
  const anchor=await select(first.chunkId);
  const pipeline=fixtureMemoryPipeline({store,memories,admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>result(anchor)}});t.after(()=>pipeline.close());
  const job=await pipeline.create({evidenceIds:[anchor]}),done=await pipeline.run(job.id),memoryId=done.memoryIds[0];
  assert.equal((await store.db.get('SELECT COUNT(*) n FROM memory_checkpoints'))!.n,1);
  const corrected=await artifact(store,a.id,'corrected-dialogue','人工确认校正后的合成转写。');
  // Old transcript remains archived and a.current=true, but preference rules exclude it.
  const archived=await store.db.get(`SELECT c.content_text,a.current FROM item_chunks c JOIN item_outputs a
    ON a.id=c.metadata_json->>'artifact_id' WHERE c.item_id=$1 AND c.id=$2`,[a.id,first.chunkId]);
  assert.deepEqual(archived,{content_text:'合成转写：我计划下周联系，尚未完成。',current:true});
  assert.deepEqual(await files.evidence([first.chunkId]),[]);
  assert.equal(await files.isCurrentEvidence(first.chunkId),false);
  assert.equal(await files.isCurrentEvidence(corrected.chunkId),true);
  const correctedAnchor=await select(corrected.chunkId);assert.notEqual(correctedAnchor,anchor);
  await assert.rejects(async ()=>await memories.publish(memoryId),{statusCode:409});
  await store.invalidateMemoryEvidence(a.id);
  assert.equal((await memories.get(memoryId)).status,'stale');assert.equal((await memories.get(unrelated.id)).status,'published');
  assert.equal((await pipeline.get(job.id)).status,'superseded');assert.equal((await pipeline.get(job.id)).batches[0].status,'superseded');
  assert.equal((await store.db.get('SELECT COUNT(*) n FROM memory_checkpoints'))!.n,0);
  const replacement=await select(corrected.chunkId);assert.notEqual(anchor,replacement);
  assert.equal((await pipeline.create({evidenceIds:[replacement]})).totalBatches,1);
  await assert.rejects(pipeline.create({evidenceIds:[anchor]}),{statusCode:409});
  await assert.rejects(async ()=>await pipeline.create({evidenceIds:[first.chunkId]}),{statusCode:409});
});

test('privacy removal of a parent file while extracting a chunk cannot resurrect memories or checkpoints',async t=>{
  const {store,files,memories,select,admission}=await fixture(t),parent=await upload(files),first=await artifact(store,parent.id),prior=(await memories.extract(await fixtureMemoryResult(memories,result(first.chunkId)),'fixture')).items[0];
  let enter!:()=>void,finish!:(value:ReturnType<typeof result>)=>void;const entered=new Promise<void>(r=>enter=r);
  const anchor=await select(first.chunkId);
  const pipeline=fixtureMemoryPipeline({store,memories,admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{enter();return new Promise(r=>finish=r);}}});t.after(()=>pipeline.close());
  const job=await pipeline.create({evidenceIds:[anchor]}),running=pipeline.run(job.id);await entered;
  await files.forget(parent.id);assert.equal((await files.evidence([first.chunkId])).length,0);await assert.rejects(async ()=>await memories.get(prior.id),{statusCode:404});
  finish(result(anchor));const done=await running;
  assert.equal(done.status,'superseded');assert.equal(done.batches[0].status,'superseded');assert.equal((await memories.list({includeStale:true})).length,0);
  assert.equal((await store.db.get('SELECT COUNT(*) n FROM memory_checkpoints'))!.n,0);
});

test('source disappearance retains transcript evidence while a new predecessor revision invalidates it even with an older source clock',async t=>{
  const {files,store,memories}=await fixture(t),parent=await upload(files),first=await artifact(store,parent.id);
  const removed=manifest('recording','removed','v1','2026-09-16T02:00:00Z');delete removed.sha256;removed.item.deleted=true;await files.revision(removed,()=>{});
  assert.equal((await files.detail(parent.id)).originMissing,true);assert.equal(await files.isCurrentEvidence(first.chunkId),true);
  const memory=(await memories.extract(await fixtureMemoryResult(memories,result(first.chunkId)),'fixture')).items[0];await memories.publish(memory.id);
  const next=await upload(files,manifest('recording','v2','removed','2026-09-15T01:00:00Z'));
  assert.equal(await files.isCurrentEvidence(first.chunkId),false);assert.equal((await memories.get(memory.id)).status,'stale');
  const nextChunk=await artifact(store,next.id);assert.equal(await files.isCurrentEvidence(nextChunk.chunkId),true);
});

test('Memory API rejects raw source-item chunks while file evidence and deletion remain traceable',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-file-api-generated-'));
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'synthetic-memory-file-api-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  let reader!:ContextReader;
  const node=await buildApp(config,{createModelAgent:async(_settings,value)=>{reader=value;return {configured:true,close:async()=>{},query:async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:randomUUID()})};}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.sources.register({id:'generated-files',name:'Generated recordings',kind:'local-files',deviceId:'fixture-phone',platform:'android',retention:'archive'});
  const parent=await upload(node.files),first=await artifact(node.store,parent.id),ids=[first.chunkId];
  for(let index=1;index<205;index++){
    const id=randomUUID();ids.push(id);
    await node.store.db.run("INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,metadata_json) VALUES($1,$3,$8,$4,$5,$6,jsonb_build_object('artifact_id',$2::text,'metadata',$7::jsonb))", [id,first.artifactId,parent.id,index*3000,index*3000+1000,'合成转写片段 '+index,'{}',index]);
  }
  const headers={authorization:`Bearer ${config.privateCredential!.token}`};
  for(const payload of [{evidenceIds:[ids[0]],deviceId:'other'},{evidenceIds:[ids[0]],before:'2020-01-01T00:00:00Z'},{evidenceIds:[randomUUID()]}])assert.equal((await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload})).statusCode,409);
  const explicit=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:[parent.id]}});
  assert.equal(explicit.statusCode,409,explicit.body);
  const automatic=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{deviceId:'fixture-phone'}});
  assert.equal(automatic.statusCode,409,automatic.body);
  const current=await withFixtureOwnerModelWork(node,()=>reader.fileChunks!({id:parent.id,offset:0}));assert.equal(current[0].revisionState,'current');
  const citation=await node.app.inject({url:'/api/captures/'+ids[0],headers});assert.equal(citation.json().fileEvidence.captureId,parent.id);
  const memory=(await node.memories.extract(await fixtureMemoryResult(node.memories,result(ids[0])),'fixture')).items[0];
  const removed=await node.app.inject({method:'DELETE',url:'/api/captures/'+ids[0],headers});assert.equal(removed.statusCode,200,removed.body);
  assert.equal((await node.files.evidence(ids)).length,0);await assert.rejects(async ()=>await node.files.version(parent.id),{statusCode:404});await assert.rejects(async ()=>await node.memories.get(memory.id),{statusCode:404});
});

test('full local indexes remain exact evidence, while manual raw Memory waits for Material admission',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-local-index-api-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-index-memory-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const node=await buildApp(config,{createModelAgent:async()=>({configured:true,close:async()=>{},query:async()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:randomUUID()})})});t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 assert.equal(node.store.directory,directory);
 await node.sources.register({id:'indexes',deviceId:'generated-device',name:'Generated indexes',kind:'local-files',platform:'macos',retention:'snapshot'});
 const text='Generated complete original evidence',descriptor={version:1,fileId:'generated-file',contentVersion:'a'.repeat(64),mode:'index',coverage:'full',parser:'utf8',status:'ready',totalCharacters:text.length,offset:0,length:text.length,allowRead:true};
 const full=await node.files.revision({sourceId:'indexes',item:{externalId:'full',revision:'v1',observedAt:new Date().toISOString(),title:'full.txt',kind:'file',layer:'snapshot',text,document:{fileIndex:descriptor}},sizeBytes:100},()=>{});
 const response=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers:{authorization:'Bearer '+config.privateCredential!.token,'accept-language':'en'},payload:{evidenceIds:[full.id]}});assert.equal(response.statusCode,409,response.body);
 const light=await node.files.revision({sourceId:'indexes',item:{externalId:'light',revision:'v1',observedAt:new Date().toISOString(),title:'light.txt',kind:'file',layer:'snapshot',text,document:{fileIndex:{...descriptor,coverage:'lightweight',totalCharacters:500}}},sizeBytes:500},()=>{});
 await assert.rejects(async ()=>await node.memoryPipeline.create({evidenceIds:[light.id]}),{statusCode:409});await assert.rejects(async ()=>await node.memories.extract(await fixtureMemoryResult(node.memories,result(light.id,text)),'fixture'),/Lightweight/);
 const saved=(await node.memories.extract(await fixtureMemoryResult(node.memories,result(full.id,text)),'fixture')).items[0];assert.equal(saved.evidence![0].fileIndex?.contentVersion,descriptor.contentVersion);assert.equal(saved.evidence![0].quote,text);
});

test('manual Memory jobs honor the saved character budget without rewriting existing job ranges',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-manual-memory-budget-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-memory-budget-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const node=await buildApp(config,{createModelAgent:async()=>({configured:false,close:async()=>{},query:async()=>{throw Error('This structural test must not call a model');}})});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+config.privateCredential!.token,'x-mote-ingress-version':'2'};
 async function budget(value:number){const settings=node.lifecycle.settings();settings.batchCharacters=value;const response=await node.app.inject({method:'PUT',url:'/api/memory-settings',headers,payload:{revision:node.configService.revision,settings}});assert.equal(response.statusCode,200,response.body);}
 async function create(){
  const id=randomUUID(),text='合成的完整笔记。'.repeat(75);
  const note=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId:'generated-budget-device',deviceName:'Generated',platform:'import',capturedAt:'2026-05-01T00:00:00Z',text}});assert.equal(note.statusCode,201,note.body);
  const response=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:[id]}});assert.equal(response.statusCode,202,response.body);return {job:response.json(),text};
 }
 await budget(256);const first=await create();assert.equal(first.job.totalBatches,3);
 const ranges=first.job.batches.flatMap((b:any)=>b.evidenceRanges);assert.ok(ranges.every((r:any)=>r.length<=256));assert.equal(ranges.map((r:any)=>first.text.slice(r.offset,r.offset+r.length)).join(''),first.text);
 await budget(400);const second=await create();assert.equal(second.job.totalBatches,2);
 assert.deepEqual((await node.memoryPipeline.get(first.job.id)).batches.flatMap(b=>b.evidenceRanges),ranges);
});

test('deleting file Memory retains the original, rejects reprocessed chunk aliases and cleans the private intent with the parent',async t=>{
 const {store,files,memories}=await fixture(t),parent=await upload(files),first=await artifact(store,parent.id),record=(await files.evidence([first.chunkId]))[0];
 const saved=(await memories.extract(await fixtureMemoryResult(memories,result(first.chunkId,record.ocrText)),'fixture')).items[0];await memories.delete(saved.id);
 assert.equal((await files.version(parent.id)).capture_id,parent.id);
 const intents=await memories.deletions.export();assert.deepEqual(intents[0].originalTexts,[record.ocrText]);assert.deepEqual(intents[0].dependencies,[parent.id]);
 await assert.rejects(async ()=>await store.exportArchive(1_000_000),{statusCode:409},'Typed-file vaults still require the complete backup, not lossy portable JSON');
 assert.deepEqual(await new MemoryStore(store,async ids=>[...await store.evidence(ids),...await files.evidence(ids)],async id=>await files.isCurrentEvidence(id)||await store.isCurrentEvidence(id)).deletions.export(),intents,'A reconstructed service reads the durable deletion intent without replay');
 const rerun=await artifact(store,parent.id,'corrected-dialogue',record.ocrText),candidate=result(rerun.chunkId,record.ocrText);
 const reviewed=await memories.deletions.review({question:'Generated extraction',skill:'memory-extraction'},candidate);
 assert.equal(JSON.parse(reviewed.answer).memories.length,0);
 await files.forget(parent.id);assert.deepEqual(await memories.deletions.export(),[]);
});


test('derived deletion context remains subject to source revocation',async t=>{
 const {store,sources,files}=await fixture(t),parent=await upload(files),reader=new EvidenceReader(store,sources,files);
 assert.equal(await reader.deletionContextAllowed(parent.id),true);
 const version=await files.version(parent.id);await store.db.run("UPDATE connector_sync_state SET current=false WHERE kind='source_head' AND item_id=$1 AND revision=$2", [version.source_id,version.external_id]);
 assert.equal(await reader.deletionContextAllowed(parent.id),false);
});
