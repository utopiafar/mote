import {authorizeFixtureModels,withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {insertEvidenceLink} from '../src/evidence-links.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {ContextAnnotationStore} from '../src/context-annotations.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {QueryInput} from '@mote/agent';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {ServerDiagnostics} from '../src/diagnostics.js';

test('reading a recording batch resolves each exact original context once while keeping segment attribution and fresh revocation',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-recording-context-batch-')),store=new Store(directory),sources=new SourceStore(store),files=new FileStore(store,sources),materials=new MaterialStore(store),contexts=new ContextAnnotationStore(store);
 t.after(async()=>{await files.close();store.close();rmSync(directory,{recursive:true,force:true});});
 sources.register({id:'generated-recording-context',name:'Generated recordings',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'});
 const originals=[];
 for(const [index,count] of [40,80].entries()){
  const transcript={durationMs:count*1000,coverage:'full' as const,engine:'generated',segments:Array.from({length:count},(_,n)=>({startMs:n*1000,endMs:(n+1)*1000,speaker:'Generated speaker',text:'Generated segment '+index+'/'+n}))};
  const original=await files.transcriptRevision('generated-recording-context',{externalId:'generated-recording-'+index,kind:'file',title:'Generated recording '+index,observedAt:'2026-10-13T00:00:00Z'},'Generated recording export '+index,transcript,()=>{});
  contexts.bindCaptureDescription(original.id,'Generated owner description '+index);
  originals.push({id:original.id,chunks:files.chunks(original.id,0,200)});
 }
 const chunkIds=originals.flatMap(original=>original.chunks.map(chunk=>chunk.id)),expectedChunks=chunkIds.flatMap(id=>files.evidence([id]));
 let parentReads=0,versionReads=0;const evidence=store.evidence.bind(store),version=files.version.bind(files);
 const parentSpy=t.mock.method(store,'evidence',(ids:string[])=>{parentReads+=ids.length;return evidence(ids);});
 const versionSpy=t.mock.method(files,'version',(id:string)=>{versionReads++;return version(id);});
 const chunkBatch=files.evidence(chunkIds);parentSpy.mock.restore();versionSpy.mock.restore();
 assert.deepEqual(chunkBatch,expectedChunks,'every chunk keeps its exact original, speaker and time range');
 assert.equal(parentReads,2,'one synchronous recording batch opens each parent body once');
 assert.equal(versionReads,2,'one synchronous recording batch opens each original manifest once');
 // One Material contains segments from two originals. Their range-specific
 // declarations must stay separate even when a batch reuses context reads.
 const blocks=originals.flatMap((original,index)=>original.chunks.map((chunk,n)=>({id:`segment-${index}-${n}`,kind:'text' as const,format:'transcript',text:chunk.ocrText,memberIds:[original.id],evidenceIds:[chunk.id]})));
 const material=materials.publish({id:materialId('generated-recording-context','combined'),kind:'mote.note',schemaVersion:1,title:'Generated combined recordings',origin:{sourceId:'generated-recording-context',externalId:'combined'},members:originals.map(original=>({id:original.id,kind:'capture',ref:'capture:'+original.id})),blocks,artifacts:[{key:'material',state:'ready',blockIds:blocks.map(block=>block.id)}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const reader=new EvidenceReader(store,sources,files,undefined,undefined,materials),ids=materials.evidenceIds(material.ref),individual=ids.flatMap(id=>reader.memories.readEvidence([id]));
 const rawIndividual=chunkIds.flatMap(id=>reader.memories.readEvidence([id]));let rawContextReads=0;
 const rawPrepare=store.db.prepare.bind(store.db),rawSpy=t.mock.method(store.db,'prepare',(sql:string)=>{if(sql.includes('CROSS JOIN evidence_links m')&&sql.includes('FROM originals o'))rawContextReads++;return rawPrepare(sql);});
 const rawBatch=reader.memories.readEvidence(chunkIds);rawSpy.mock.restore();
 assert.deepEqual(rawBatch,rawIndividual,'raw transcript lineage preserves the same exact per-original declarations as individual reads');
 assert.equal(rawContextReads,2,'raw transcript siblings resolve each exact original context once per synchronous read');
 const fileCurrent=t.mock.method(files,'isCurrentEvidence');
 assert.deepEqual(reader.memories.readCurrentEvidence(chunkIds),rawIndividual);
 assert.equal(fileCurrent.mock.callCount(),2,'the two artifacts share their currentness checks across all of their chunks');
 fileCurrent.mock.restore();
 assert.deepEqual(files.evidence([chunkIds[1],randomUUID(),chunkIds[0],chunkIds[1]]),[expectedChunks[1],expectedChunks[0],expectedChunks[1]],'a bulk read preserves input order and repeated IDs');
 let contextReads=0;const prepare=store.db.prepare.bind(store.db);
 const spy=t.mock.method(store.db,'prepare',(sql:string)=>{if(sql.includes('SELECT DISTINCT c.id,c.device_id'))contextReads++;return prepare(sql);});
 const records=reader.memories.readEvidence(ids);spy.mock.restore();
 assert.equal(records.length,120);assert.deepEqual(records,individual,'batched reads preserve every segment and exact original declaration');
 for(const [index,original] of originals.entries())for(const record of records.slice(index===0?0:40,index===0?40:120)){
  assert.deepEqual(record.attributionContext?.itemAnnotations?.map(statement=>({id:statement.targetId,text:statement.note})),[{id:original.id,text:'Generated owner description '+index}]);
 }
 assert.ok(contextReads<=4,`a two-original batch must not resolve original context for every segment (${contextReads} reads)`);
 const output={answer:'{"memories":[]}',citations:[],trace:[],runId:'generated-recording-validation'},options={validateOnly:true,expectedFingerprints:Object.fromEntries(records.map(record=>[record.id,memoryEvidenceFingerprint(record)]))};
 let originalReads=0;const read=reader.memories.readEvidence.bind(reader.memories);
 const readSpy=t.mock.method(reader.memories,'readEvidence',(ids:string[])=>{originalReads++;return read(ids);});
 assert.deepEqual(reader.memories.extract(output,'generated',options),{items:[],runId:output.runId});readSpy.mock.restore();
 assert.equal(originalReads,1,'zero-candidate validation must check the whole current batch without rereading every original twice');
 originalReads=0;
 const currentProof=t.mock.method(reader.memories,'readEvidence',(ids:string[])=>{originalReads++;return read(ids);});
 const current=reader.memories.readEvidenceIfCurrent(ids);currentProof.mock.restore();
 assert.deepEqual(current,records);
 assert.equal(originalReads,1,'current proof must share one canonical read');
 insertEvidenceLink(store.db,'file',originals[1].id,'item',originals[0].chunks[0].id,'file_evidence');
 const selected=[ids[0],ids[1],ids[40]],linked=reader.memories.readEvidence(selected);
 assert.deepEqual(linked,selected.flatMap(id=>reader.memories.readEvidence([id])),'an explicit chunk-parent link must not reuse a sibling context');
 assert.deepEqual(linked[0].attributionContext?.itemAnnotations?.map(statement=>statement.note).sort(),['Generated owner description 0','Generated owner description 1']);
 assert.deepEqual(linked[1].attributionContext?.itemAnnotations?.map(statement=>statement.note),['Generated owner description 0']);
 assert.throws(()=>reader.memories.extract(output,'generated',options),/Memory evidence changed/,'the next validation must observe changed original attribution');
 insertEvidenceLink(store.db,'file',originals[1].id,'item',originals[0].id,'file_evidence');
 const changedRaw=reader.memories.readEvidence(originals[0].chunks.map(chunk=>chunk.id));
 assert.ok(changedRaw.every(record=>record.attributionContext?.itemAnnotations?.length===2),'the next raw read observes a new exact ancestor for every sibling');
 assert.deepEqual(reader.memories.readEvidence([originals[1].chunks[0].id])[0].attributionContext?.itemAnnotations?.map(statement=>statement.note),['Generated owner description 1'],'an independent original never borrows a sibling cache');
 store.delete(originals[0].id);
 assert.equal(reader.memories.readCurrentEvidence(ids).length,0,'the next guard must observe deletion of a combined Material member');
 assert.equal(reader.memories.readCurrentEvidence(originals[1].chunks.map(chunk=>chunk.id)).length,80,'the independent surviving original stays current');
 sources.update('generated-recording-context',{enabled:false});
 assert.equal(files.currentEvidenceIds(chunkIds).size,0,'the next batch must recheck the source permission');
});

test('batch Memory guards reuse formal metadata while preserving exact originals and fresh revocation',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-read-batch-')),store=new Store(directory),sources=new SourceStore(store),materials=new MaterialStore(store),reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials),engine=new ExecutionEngine(store);
 engine.tick=async()=>{};
 const pipeline=new MemoryPipeline({store,memories:reader.memories,executor:engine,models:{configured:()=>false,model:()=> 'disabled'},phases:{query:async()=>{throw Error('No models in this generated guard fixture');}}});
 t.after(async()=>{await pipeline.close();await engine.close();store.close();rmSync(directory,{recursive:true,force:true});});
 sources.register({id:'generated-batch-source',name:'Generated source',kind:'custom',deviceId:'generated',platform:'import'});
 const publish=async(key:string,count:number)=>{
  const text=Array.from({length:count},(_,index)=>'Generated '+key+' paragraph '+index+' with exact original text.');
  const original=await sources.upsert('generated-batch-source',{externalId:key,revision:'1',kind:'message',layer:'original',observedAt:'2026-10-13T00:00:00Z',text:text.join('\n')});
  const material=materials.publish({id:materialId('generated-batch-source',key),kind:'mote.note',schemaVersion:1,title:'Generated '+key,origin:{sourceId:'generated-batch-source',externalId:key,deviceId:'generated'},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],blocks:text.map((value,index)=>({id:'paragraph-'+index,kind:'text',format:'plain',text:value,memberIds:[original.id]})),coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  return {original,material,ids:materials.evidenceIds(material.ref)};
 };
 const first=await publish('first',40),second=await publish('second',80),ids=[...first.ids,...second.ids];
 const individual=ids.flatMap(id=>reader.memories.readEvidence([id]));let materialReads=0;
 const get=materials.get.bind(materials);materials.get=(ref)=>{materialReads++;return get(ref);};
 const batch=reader.memories.readEvidence(ids);assert.deepEqual(batch,individual);assert.equal(materialReads,4,'two body revisions and two current attribution contexts are parsed once each');
 const assertCurrentParity=(selected:string[])=>assert.deepEqual([...materials['currentEvidenceIds'](selected)].sort(),[...new Set(selected)].filter(id=>materials.isCurrentEvidence(id)).sort());
 assertCurrentParity([...ids,randomUUID()]);
 const currentSingle=t.mock.method(materials,'isCurrentEvidence'),currentBatch=t.mock.method(materials,'currentEvidenceIds');
 assert.deepEqual(reader.memories.readCurrentEvidence([...ids,ids[0],randomUUID()]),individual);
 assert.equal(currentBatch.mock.callCount(),1,'one lookup checks the complete current Material selection');
 assert.equal(currentSingle.mock.callCount(),0,'the batch does not probe Material currentness for each anchor');
 currentSingle.mock.restore();currentBatch.mock.restore();
 const changedUri={...individual[0],provenance:{...individual[0].provenance!,uri:individual[1].provenance!.uri}};
 const wrongAnchor=t.mock.method(reader.memories,'readEvidence',()=>[changedUri,individual[1]]);
 try{
  assert.deepEqual(reader.memories.readCurrentEvidence(ids.slice(0,2)),[individual[1]],'a current ID cannot borrow a sibling’s original URI');
  assert.equal(reader.memories.readEvidenceIfCurrent(ids.slice(0,2)),undefined);
  assert.equal(reader.memories.isCurrentEvidence(individual[0].id),false);
 }finally{wrongAnchor.mock.restore();}
 let inputs=[materials.input(first.material.ref,['material'])!,materials.input(second.material.ref,['material'])!],fingerprints=Object.fromEntries(batch.map(record=>[record.id,memoryEvidenceFingerprint(record)]));
 const agent=reader.agent({diagnostics:new ServerDiagnostics({directory:join(directory,'logs'),enabled:false}),currentOperation:()=> 'memory',currentMaterialInputs:()=>inputs,currentProcessingEvidence:()=>fingerprints});
 const arguments_={ids};
 assert.equal((await agent.evidence(arguments_)).length,120,'the complete native ID batch keeps canonical Memory authority');
 const bridge=await startBridge(agent,{question:'Generated exact authorized read',evidenceIds:ids,evidenceRanges:batch.map(record=>({id:record.id,offset:0,length:record.ocrText.length}))});
 try{const response=await fetch(bridge.url+'/evidence',{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify({ids:['capture:'+ids.at(-1)]})});assert.equal(response.status,200,'the real bridge normalizes an authorized reference alias');}finally{await bridge.close();}
 assert.equal((await agent.evidence({...arguments_,deviceId:'different-generated-device'})).length,0);
 fingerprints={...fingerprints,[ids[0]]:'0'.repeat(64)};assert.equal((await agent.evidence({ids:[ids[0]]})).length,0,'a changed fingerprint is rejected on the next tool call');
 fingerprints=Object.fromEntries(batch.map(record=>[record.id,memoryEvidenceFingerprint(record)]));
 const frozenInputs=inputs;inputs=inputs.map(pin=>({...pin,fingerprint:'0'.repeat(64)}));assert.equal((await agent.evidence(arguments_)).length,0,'input selection pins are independently revalidated');inputs=frozenInputs;
 const chunks=batch.map(record=>({id:record.id,offset:0,length:record.ocrText.length,fingerprint:memoryEvidenceFingerprint(record),key:record.id}));
 let canonicalReads=0;const read=reader.memories.readEvidence.bind(reader.memories);reader.memories.readEvidence=ids=>{canonicalReads++;return read(ids);};
 assert.equal(pipeline['validMany'](chunks),true);assert.equal(canonicalReads,1,'current resolver and fingerprint checks share one canonical batch');
 assert.equal(pipeline['validMany']([...chunks,{...chunks[0],fingerprint:'0'.repeat(64)}]),false,'a conflicting range pin cannot hide behind the first pin for the same original');
 const changed=materials.declareContext(first.material.id,first.material.revision,{id:randomUUID(),question:'Who narrated these generated paragraphs?',answer:'The owner described these synthetic paragraphs.'});
 assertCurrentParity(ids);
 assert.equal(pipeline['validMany'](chunks),false,'a new owner declaration is freshly observed by the next guard');
 assert.equal(reader.memories.readCurrentEvidence(first.ids).length,0,'old inactive anchors are still rejected');
 assert.equal((await agent.evidence({ids:first.ids})).length,0,'old processing pins cannot borrow fresh owner attribution');
 const currentIds=materials.evidenceIds(changed.ref),current=reader.memories.readCurrentEvidence(currentIds);assert.equal(current.length,40);assert.ok(current.every(record=>record.attributionContext?.itemAnnotations?.[0].note?.includes('synthetic paragraphs')));
 assert.deepEqual(reader.memories.readEvidenceIfCurrent([...first.ids,...currentIds])?.map(record=>record.id),currentIds,'the resolver still omits unavailable original IDs');
 const staleProof=t.mock.method(reader.memories,'readEvidence',()=>[batch[0],current[0]]);
 const rejected=reader.memories.readEvidenceIfCurrent([first.ids[0],currentIds[0]]);staleProof.mock.restore();
 assert.ok(rejected===undefined,'a returned stale original rejects the whole proof alongside current originals');
 store.delete(second.original.id);assert.equal(reader.memories.readCurrentEvidence(second.ids).length,0,'source deletion cannot reuse a previous call cache');
 assertCurrentParity([...ids,...currentIds]);
 assert.equal((await agent.evidence({ids:second.ids})).length,0);
 materials.retire(changed.id,{expectedRevision:changed.revision});assert.equal(reader.memories.readCurrentEvidence(currentIds).length,0);
 assertCurrentParity([...ids,...currentIds]);
 assert.equal(materials.evidence(currentIds).length,0);assert.equal(materials.evidence(currentIds,true).length,40,'owner archive proof access remains separate from model visibility');
});

test('bulk Formal input validation preserves appended Coding prefixes and rejects invalidated or hidden anchors',t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-current-batch-')),store=new Store(directory),materials=new MaterialStore(store);
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 const firstBlock={id:'section-0',kind:'text' as const,format:'markdown-fragment',text:'Generated first statement',memberIds:['raw']};
 const draft:MaterialDraft={id:materialId('generated-coding','session'),kind:'mote.coding-session',schemaVersion:1,title:'Generated Coding session',origin:{sourceId:'generated-coding',externalId:'session'},members:[{id:'raw',kind:'archive',ref:'archive:generated'}],blocks:[firstBlock],artifacts:[{key:'conversation',state:'ready',blockIds:['section-0']}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}};
 const first=materials.publish(draft,{codingSnapshot:{checkpoint:'first',appendEpoch:1,headCount:1}}),firstIds=materials.evidenceIds(first.ref);
 const next=materials.publish({...draft,mode:'append',baseRevision:first.revision,reuseBlocks:1,blocks:[{...firstBlock,id:'section-1',text:'Generated second statement'}],artifacts:[{key:'conversation',state:'ready',blockIds:['section-0','section-1']}]},{expectedRevision:first.revision,codingSnapshot:{checkpoint:'next',appendEpoch:1,headCount:2}});
 const ids=materials.evidenceIds(next.ref),parity=()=>assert.deepEqual([...materials['currentEvidenceIds']([...firstIds,...ids,randomUUID()])].sort(),[...new Set([...firstIds,...ids])].filter(id=>materials.isCurrentEvidence(id)).sort());
 assert.equal(ids[0],firstIds[0]);assert.equal(materials.evidence([ids[0]])[0].provenance!.revision,first.revision,'an active appended prefix keeps its immutable original revision');
 parity();assert.equal(materials.input(next.ref,['conversation'])!.ready,true);assert.equal(materials.input(first.ref,['conversation']),undefined);
 store.invalidateMemoryEvidence(firstIds[0]);parity();assert.equal(materials.input(next.ref,['conversation'])!.ready,false);assert.equal(materials['currentEvidenceIds'](ids).has(ids[0]),false);
 // The resolver applies the current head's visibility fence independently of
 // the anchor's immutable origin revision and active interval membership.
 store.db.prepare("UPDATE material_state SET metadata_json=json_set(metadata_json,'$.min_visible_sequence',json_extract(metadata_json,'$.sequence')+1) WHERE kind='material_head' AND item_id=?").run(next.id);parity();assert.equal(materials['currentEvidenceIds'](ids).size,0);assert.equal(materials.input(next.ref,['conversation']),undefined);
 store.db.prepare("UPDATE material_state SET metadata_json=json_set(metadata_json,'$.min_visible_sequence',json_extract(metadata_json,'$.sequence')) WHERE kind='material_head' AND item_id=?").run(next.id);materials.retire(next.id,{expectedRevision:next.revision});parity();assert.equal(materials['currentEvidenceIds'](ids).size,0);
});

// Functional allowance covers startup and all three complete extraction/review
// journeys under CPU contention, not a product latency target. Real 30s leases,
// 4097 context grants, exact coverage and single attempts remain unchanged.
test('three actual Memory jobs prepare large context grants through the bridge without losing their execution lease',{timeout:240000},async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-large-bridge-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-large-memory-owner',tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0,memoryConcurrency:3},models:{deployment:{model:'generated',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const calls:QueryInput[]=[];
 const node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
  calls.push(input);assert.ok(input.processingMaterialInputs?.length);assert.equal(Object.keys(input.processingEvidence!).length,4097);
  const bridge=await startBridge(reader,input);try{
   const work=input.taskContext!.memoryWork as {members:{key:string;id:string}[]};assert.equal(work.members.length,80);assert.equal(bridge.seedEvidence.length,80);
   assert.equal(new Set(bridge.seedEvidence.map(record=>record.id)).size,80);assert.equal(bridge.deliveredRanges.length,80,'the unread context catalog never becomes initial evidence');
   input.signal!.throwIfAborted();return {runId:randomUUID(),answer:JSON.stringify({memories:[],coverage:work.members.map(member=>({key:member.key,state:'no_candidates',candidateIndexes:[]}))}),citations:[],trace:[],evidenceReadRanges:bridge.deliveredRanges,evidenceDependencies:bridge.evidenceDependencies};
  }finally{await bridge.close();}
 }})});await node.app.ready();await authorizeFixtureModels(node);
 // An admitted fragment must not synchronously resolve the complete original
 // catalog again: slow metadata here can starve the real lease renewal timer.
 const triggers=node.modelAuthorizationHost.evidenceTriggers.bind(node.modelAuthorizationHost);
 t.mock.method(node.modelAuthorizationHost,'evidenceTriggers',(ids:readonly string[])=>{
  assert.ok(!node.modelAuthorization.currentId||ids.length!==4097,'admitted Memory must reuse its authority instead of reparsing all original triggers');
  return triggers(ids);
 });
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 // Use the product organizer lifecycle for this declared generated source
 // shape. Settling intake before granting work excludes revision drift from
 // the concurrent preparation/lease regression.
 node.materialOrganizer.registry.register({id:'generated.paragraphs',version:'1',slot:'source-item',priority:100,exclusive:true,
  select:record=>record.provenance?.sourceId==='generated-large-source'?{sourceId:record.provenance.sourceId,externalId:record.provenance.externalId}:undefined,
  identity:group=>materialId(group.sourceId,group.externalId),build:(reader,group)=>{const record=reader.sourceHead();if(!record)return;
   const paragraphs=record.ocrText.split('\n');return {id:materialId(group.sourceId,group.externalId),kind:'mote.note',schemaVersion:1,title:'Generated large original',origin:{sourceId:group.sourceId,externalId:group.externalId,deviceId:record.deviceId},members:[{id:record.id,kind:'capture',ref:'capture:'+record.id}],blocks:paragraphs.map((text,index)=>({id:'paragraph-'+index,kind:'text',format:'plain',text,memberIds:[record.id]})),artifacts:[{key:'source-body',state:'ready',blockIds:paragraphs.map((_,index)=>'paragraph-'+index)}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
  }});
 node.sources.register({id:'generated-large-source',name:'Generated large originals',kind:'custom',deviceId:'generated',platform:'import'});
 const texts=Array.from({length:4097},(_,index)=>'Generated fact '+index+'.');
 const original=await node.sources.upsert('generated-large-source',{externalId:'large',revision:'1',kind:'message',layer:'original',observedAt:'2026-10-13T00:00:00Z',text:texts.join('\n')});
 while(await node.materialOrganizer.tick()){}
 const material=node.materials.get(materialId('generated-large-source','large'))!;assert.ok(material);assert.equal(material.memberCount,1);assert.equal(node.materials.members(material.ref).items[0].ref,'capture:'+original.id);
 assert.equal(node.materialOrganizer.status().pendingSteps,0);
 const transitions:{kind:string;state:string;attempts:number;error?:string}[]=[],project=node.executor.project.bind(node.executor);
 node.executor.project=id=>{const step=node.executor.get(id);if(step?.kind==='memory.batch')transitions.push({kind:step.kind,state:step.state,attempts:step.attempts,error:step.error});return project(id);};
 const ids=node.materials.input(material.ref,['source-body'])!.evidenceIds;
 const jobs=await Promise.all(Array.from({length:3},(_,index)=>withFixtureOwnerModelWork(node,async()=>node.memoryPipeline.create({evidenceIds:ids,evidenceRanges:ids.slice(index*80,index*80+80).map((id,offset)=>({id,offset:0,length:texts[index*80+offset].length})),contextEvidenceRanges:ids.map((id,offset)=>({id,offset:0,length:texts[offset].length})),recipes:[{id:'mote.personal-memory',version:'5'}]}))));
 const done=await Promise.all(jobs.map(job=>withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(job.id))));
 assert.equal(node.materials.get(material.id)!.ref,material.ref,'no organizer revision drift occurred after admission');
 assert.ok(done.every(job=>job.status==='completed'),JSON.stringify(done.map(job=>({status:job.status,error:job.errorCode,batches:job.batches.map(batch=>({status:batch.status,error:batch.errorCode}))}))));assert.equal(calls.length,6,'each exact job extracts and independently reviews once; transitions='+JSON.stringify(transitions));
 for(const job of done){assert.equal(job.totalBatches,1);assert.equal(job.batches[0].attempts,1);assert.equal(job.batches[0].coverage!.length,80);}
 assert.equal(node.store.db.prepare("SELECT count(*) n FROM jobs WHERE operation_id IN (SELECT 'memory:'||value FROM json_each(?)) AND error='interrupted'").get(JSON.stringify(jobs.map(job=>job.id)))!.n,0);
 assert.equal(transitions.some(step=>step.error==='interrupted'),false,'historical interruptions cannot disappear behind the final projection: '+JSON.stringify(transitions));
});
