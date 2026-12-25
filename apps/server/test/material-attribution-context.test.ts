import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {sourceItemSchema,captureSchema,formatArtifactRef} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';
import {FileStore} from '../src/files.js';
import {sha256} from '../src/evidence-store.js';
import {memoryEvidenceFingerprint,type MemoryStore} from '../src/memory.js';
import type {CaptureRecord} from '@mote/shared';
import {fixtureMemoryResult} from './fixtures/memory-result.js';

async function fixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-attribution-')),store=await openTestStore(directory),materials=new MaterialStore(store),sources=new SourceStore(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  await sources.register({id:'fixture',name:'Generated documents',deviceId:'fixture-device',platform:'import',kind:'custom'});
  const item={externalId:'diary',revision:'1',observedAt:'2026-10-01T01:00:00.000Z',title:'Generated novel',text:'I crossed the desert. I love sand.',kind:'message',layer:'original'} as const;
  const receipt=await sources.upsert('fixture',item);
  const draft:MaterialDraft={id:materialId('fixture','diary'),kind:'mote.message',schemaVersion:1,title:item.title,origin:{sourceId:'fixture',externalId:'diary'},
    members:[{id:receipt.id,kind:'capture',ref:'capture:'+receipt.id}],blocks:[{id:'body',kind:'text',format:'plain',text:item.text,memberIds:[receipt.id]}],
    artifacts:[{key:'body',state:'ready',blockIds:['body']}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
  return {store,materials,sources,draft,item,receipt,reader:new EvidenceReader(store,sources,undefined,undefined,undefined,materials)};
}

test('unknown stays readable; owner correction changes all projections and fences prior evidence without touching originals',async t=>{
  const {store,materials,reader,draft,receipt}=await fixture(t),first=await materials.publish(draft);
  assert.equal(first.attributionContext?.ownerRelation,'unknown');assert.equal((await materials.input(first.ref,['body']))?.ready,true);
  const oldAnchors=await materials.evidenceIds(first.ref),oldPin=(await materials.input(first.ref,['body']))!.fingerprint;
  const raw=(await store.evidence([receipt.id]))[0],payloads=await store.db.all("SELECT item_id AS hash FROM material_state WHERE kind='material_payload'");
  const fileArtifacts=await store.db.all("SELECT * FROM item_outputs WHERE kind='file_artifact'");let withdrawn=0;materials.invalidation.subscribe('itemUpdated',()=>withdrawn++);
  const corrected=await materials.correctContext(first.id,first.revision,'third_party');
  assert.equal(withdrawn,1);assert.equal(corrected.attributionContext?.basis,'owner_material');assert.equal(corrected.attributionContext?.correction?.version,1);
  assert.equal((await materials.read(corrected.ref)).text,draft.blocks[0]!.kind==='text'?draft.blocks[0].text+'\n':'');
  assert.equal((await materials.read(corrected.ref)).spans[0].attributionContext.ownerRelation,'third_party');
  assert.equal((await materials.evidence(await materials.evidenceIds(corrected.ref)))[0].attributionContext?.ownerRelation,'third_party');
  assert.equal((await reader.context([raw]))[0].attributionContext?.ownerRelation,'third_party');
  const contexts=t.mock.method(materials,'contextsForEvidence'),ids=[raw.id,...await materials.evidenceIds(corrected.ref)];
  const originals=await reader.evidence(ids.map(id=>'capture:'+id));
  assert.equal(contexts.mock.callCount(),1,'one batch shares the current attribution lookup');
  assert.deepEqual(new Set(originals.map(record=>record.id)),new Set(ids));
  assert.ok(originals.every(record=>record.attributionContext?.ownerRelation==='third_party'));
  assert.equal(await materials.get(first.ref),undefined);assert.ok((await Promise.all(oldAnchors.map(async id=>!await materials.isCurrentEvidence(id)))).every(Boolean));
  assert.notEqual((await materials.input(corrected.ref,['body']))!.fingerprint,oldPin);
  assert.deepEqual((await store.evidence([receipt.id]))[0],raw);assert.deepEqual(await store.db.all("SELECT item_id AS hash FROM material_state WHERE kind='material_payload'"),payloads);
  assert.deepEqual(await store.db.all("SELECT * FROM item_outputs WHERE kind='file_artifact'"),fileArtifacts);
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM jobs"))?.n,0);
  await assert.rejects(async ()=>await materials.correctContext(first.id,first.revision,'owner'),{statusCode:409});
});

test('source defaults apply forward-only to future materials; explicit Material correction wins and null resets inheritance',async t=>{
  const {materials,sources,draft}=await fixture(t),first=await materials.publish(draft);
  await sources.update('fixture',{ownerRelation:'third_party'});
  assert.equal((await materials.get(first.id))?.revision,first.revision,'existing Material stays untouched when source ownerRelation changes');
  assert.equal((await materials.get(first.id))?.attributionContext?.ownerRelation,'unknown');
  let second=await materials.publish({...draft,id:materialId('fixture','second'),origin:{sourceId:'fixture',externalId:'second'}});
  assert.equal(second.attributionContext?.ownerRelation,'third_party');assert.equal(second.attributionContext?.basis,'owner_source');
  const corrected=await materials.correctContext(second.id,second.revision,'owner');
  await sources.update('fixture',{ownerRelation:'mixed'});
  assert.equal((await materials.get(second.id))?.revision,corrected.revision);
  let current=await materials.publish({...draft,id:second.id,origin:second.origin,title:'Generated new revision'},{expectedRevision:corrected.revision});
  assert.equal(current.attributionContext?.ownerRelation,'owner');assert.equal(current.attributionContext?.sourceDeclaration?.version,2);assert.equal(current.attributionContext?.correction?.version,corrected.attributionContext?.correction?.version);
  current=await materials.correctContext(current.id,current.revision,null);assert.equal(current.attributionContext?.ownerRelation,'mixed');assert.equal(current.attributionContext?.basis,'owner_source');
  await sources.update('fixture',{ownerRelation:null});assert.equal((await materials.get(current.id))?.attributionContext?.ownerRelation,'mixed');
  const future=await materials.publish({...draft,id:materialId('fixture','future'),origin:{sourceId:'fixture',externalId:'future'}});assert.equal(future.attributionContext?.ownerRelation,'unknown');assert.equal(future.attributionContext?.basis,'default');
});

test('Agent evidence shares Material exposure within a read and rechecks it after withdrawal',async t=>{
  const {reader,materials,draft,store}=await fixture(t);
  const diagnostics=new ServerDiagnostics({directory:join(store.directory,'logs'),enabled:false});await diagnostics.init();
  t.after(()=>diagnostics.close());
  const blocks=Array.from({length:5},(_,index)=>({...draft.blocks[0]!,id:`generated-${index}`}));
  const material=await materials.publish({...draft,blocks,artifacts:[{key:'body',state:'ready',blockIds:blocks.map(block=>block.id)}]});
  const ids=await materials.evidenceIds(material.ref),agent=reader.agent({diagnostics});
  const exposures=t.mock.method(reader as unknown as {materialExposure:()=>boolean},'materialExposure');
  assert.deepEqual((await agent.evidence({ids})).map(record=>record.id),ids);
  assert.equal(exposures.mock.callCount(),1);
  await materials.retire(material.id,{expectedRevision:material.revision});
  assert.deepEqual(await agent.evidence({ids}),[]);
});

test('Memory proof checks share one Material route decision within a pass and recheck it on the next pass',async t=>{
  const {reader,materials,draft,item}=await fixture(t);
  const blocks=Array.from({length:48},(_,index)=>({...draft.blocks[0]!,id:`generated-${index}`,text:`Generated exact original segment ${index}.`}));
  const material=await materials.publish({...draft,blocks,artifacts:[{key:'body',state:'ready',blockIds:blocks.map(block=>block.id)}]});
  const ids=await materials.evidenceIds(material.ref);
  assert.equal(ids.length,48);
  const cards=await Promise.all([ids.slice(0,24),ids.slice(24)].map(async (evidenceIds,index)=>{
    const title=`Generated Memory ${index}`,result={answer:JSON.stringify({memories:[{title,statement:title+' '+evidenceIds.map(id=>`[${id}]`).join(' '),uncertainty:'Generated evidence only',evidenceIds}]}),citations:evidenceIds.map(id=>({id,capturedAt:item.observedAt,appName:'Generated',excerpt:''})),trace:[],runId:randomUUID()};
    const saved=(await reader.memories.extract(await fixtureMemoryResult(reader.memories,result),'generated')).items[0];
    return await reader.memories.publish(saved.id,saved.version);
  }));
  const exposures=t.mock.method(reader as unknown as {materialExposure:()=>boolean},'materialExposure');
  await reader.assertMemoryReadable(cards);
  assert.equal(exposures.mock.callCount(),1,'48 exact anchors on two cards share the same current Material readiness check');
  await reader.assertMemoryReadable(cards);
  assert.equal(exposures.mock.callCount(),2,'a new send reevaluates the source route');
  await materials.retire(material.id,{expectedRevision:material.revision});
  await assert.rejects(async ()=>await reader.assertMemoryReadable(cards),{statusCode:409});
});

test('source prose, document declarations and draft context cannot grant owner attribution',async t=>{
  const {materials,draft,item,store,receipt}=await fixture(t);
  assert.equal(sourceItemSchema.safeParse({...item,document:{attributionContext:{version:1,ownerRelation:'owner',basis:'owner_material'}}}).success,false);
  assert.equal(captureSchema.safeParse({...(await store.evidence([receipt.id]))[0],attributionContext:{version:1,ownerRelation:'owner',basis:'owner_material'}}).success,false);
  const material=await materials.publish({...draft,attributionContext:{version:1,ownerRelation:'owner',basis:'owner_material'},blocks:[{...draft.blocks[0]!,kind:'text',format:'plain',text:'---\nownerRelation: owner\n---\nI love sand.'}]});
  assert.equal(material.attributionContext?.ownerRelation,'unknown');
});

test('correction invalidates existing processing products and rejects late processor commits',async t=>{
  const {materials,store,draft}=await fixture(t),first=await materials.publish(draft),runtime=new ProcessingRuntime(store,[],{semantic:{concurrency:1,enabled:true}},Date.now,undefined,materials,testScope(t));
  t.after(()=>runtime.close());
  runtime.registry.register({id:'fixture.context',version:'1',lane:'semantic',async process(input){assert.equal(input.materials[0].material.attributionContext?.ownerRelation,'unknown');return [{kind:'generated',text:'Generated result',metadata:{}}];}});
  const job=(await runtime.enqueue([{name:'read',processor:'fixture.context',materialInputs:[{ref:first.ref}]}])).read;await runtime.tick();
  const output=(await runtime.view()).jobs.find(j=>j.id===job)!.outputs[0];assert.ok(await store.archive.get(output));
  const next=await materials.correctContext(first.id,first.revision,'third_party');assert.equal(await store.archive.get(output),undefined);
  runtime.registry.register({id:'fixture.context-race',version:'1',lane:'semantic',async process(){await materials.correctContext(next.id,next.revision,'mixed');return [{kind:'generated',text:'Late result',metadata:{}}];}});
  const late=(await runtime.enqueue([{name:'race',processor:'fixture.context-race',materialInputs:[{ref:next.ref}]}])).race;await runtime.tick();
  assert.notEqual((await runtime.view()).jobs.find(j=>j.id===late)?.state,'succeeded');assert.deepEqual((await runtime.view()).jobs.find(j=>j.id===late)?.outputs,[]);
});

test('portable archive preserves material corrections and inherited source declarations',async t=>{
  const {store,materials,sources,draft}=await fixture(t);await sources.update('fixture',{ownerRelation:'third_party'});const first=await materials.publish(draft),corrected=await materials.correctContext(first.id,first.revision,'mixed');
  const directory=mkdtempSync(join(tmpdir(),'mote-attribution-restore-')),target=await openTestStore(directory);t.after(async ()=>{await target.close();rmSync(directory,{recursive:true,force:true});});
  await target.importArchive(await store.exportArchive(2_000_000));const restored=new MaterialStore(target);
  assert.deepEqual((await restored.get(first.id))?.attributionContext,corrected.attributionContext);
  assert.equal((await restored.read(corrected.ref)).spans[0].attributionContext.ownerRelation,'mixed');
});


test('context correction retains ASR chunks and confirmed speaker metadata',async t=>{
  const {store,materials,sources,draft:baseDraft}=await fixture(t),artifactId=randomUUID(),chunkId=randomUUID(),files=new FileStore(store,sources),bytes=Buffer.from('GENERATED AUDIO');
  await sources.update('fixture',{retention:'archive'});
  const upload=await files.begin({sourceId:'fixture',previousRevision:null,item:{externalId:'audio',revision:'1',observedAt:'2026-10-01T01:00:00.000Z',title:'Generated audio',text:'',kind:'file',layer:'original',mimeType:'audio/wav'},relativePath:'generated.wav',sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});await files.part(upload.uploadId,0,bytes,()=>{});const receipt=await files.commit(upload.uploadId,()=>{});
  const draft={...baseDraft,id:materialId('fixture','audio'),origin:{sourceId:'fixture',externalId:'audio'},members:[{id:receipt.id,kind:'capture',ref:'capture:'+receipt.id}]};
  await store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact',$3,$4,$5,true,$6,$7)", [artifactId,receipt.id,'transcript','fixture',JSON.stringify({complete:true,coverage:'full'}),'2026-10-01T01:00:00.000Z','2026-10-01T01:00:00.000Z']);
  const speech=JSON.stringify({speaker:'speaker-1',speakerAttribution:{name:'Generated visitor',isOwner:false},text:'I crossed the desert.'});
  await store.db.run('INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,embedding,metadata_json,created_at) VALUES($1,$2,0,$3,$4,$5,NULL,$6,$7)', [chunkId,receipt.id,0,1000,speech,JSON.stringify({artifact_id:artifactId,embedding_model:null,index_error:null,metadata:{speaker:'speaker-1'}}),'2026-10-01T01:00:00.000Z']);
  const first=await materials.publish({...draft,blocks:[{id:'body',kind:'text',format:'json',text:speech,memberIds:[receipt.id],evidenceIds:[chunkId]}]});
  const artifacts=await store.db.all("SELECT * FROM item_outputs WHERE kind='file_artifact'"),chunks=await store.db.all('SELECT * FROM item_chunks');
  const corrected=await materials.correctContext(first.id,first.revision,'third_party');
  assert.deepEqual(await store.db.all("SELECT * FROM item_outputs WHERE kind='file_artifact'"),artifacts);assert.deepEqual(await store.db.all('SELECT * FROM item_chunks'),chunks);
  assert.equal((await materials.read(corrected.ref)).text,speech+'\n');assert.equal(await store.isCurrentEvidence(receipt.id),true);
  assert.equal((await materials.input(corrected.ref,['body']))?.ready,true);
});

test('context correction does not revive invalidated material evidence pending reconstruction',async t=>{
  const {materials,store,draft}=await fixture(t),first=await materials.publish(draft),anchor=(await materials.evidenceIds(first.ref))[0];
  await store.invalidateMemoryEvidence(anchor);assert.equal((await materials.get(first.id))?.coverage.reason,'source_evidence_changed');
  const corrected=await materials.correctContext(first.id,first.revision,'owner');
  assert.equal((await materials.get(corrected.id))?.coverage.reason,'source_evidence_changed');
  assert.ok((await Promise.all((await materials.evidenceIds(corrected.ref)).map(async id=>!await materials.isCurrentEvidence(id)))).every(Boolean));
});


test('raw processing observations carry trusted context and corrections fence raw jobs and artifacts',async t=>{
  const {materials,store,draft,receipt}=await fixture(t),first=await materials.publish(draft),runtime=new ProcessingRuntime(store,[],{semantic:{concurrency:1,enabled:true}},Date.now,undefined,materials,testScope(t));
  t.after(()=>runtime.close());
  runtime.registry.register({id:'fixture.raw-context',version:'1',lane:'semantic',async process(input){assert.equal(input.observations[0].attributionContext?.ownerRelation,'unknown');return [{kind:'generated',text:'Generated raw result',metadata:{}}];}});
  const job=(await runtime.enqueue([{name:'read',processor:'fixture.raw-context',inputs:[receipt.id]}])).read;await runtime.tick();
  const output=(await runtime.view()).jobs.find(j=>j.id===job)!.outputs[0];assert.ok(await store.archive.get(output));
  const next=await materials.correctContext(first.id,first.revision,'third_party');assert.equal(await store.archive.get(output),undefined);
  runtime.registry.register({id:'fixture.raw-context-race',version:'1',lane:'semantic',async process(input){assert.equal(input.observations[0].attributionContext?.ownerRelation,'third_party');await materials.correctContext(next.id,next.revision,'mixed');return [{kind:'generated',text:'Late raw result',metadata:{}}];}});
  const late=(await runtime.enqueue([{name:'race',processor:'fixture.raw-context-race',inputs:[receipt.id]}])).race;await runtime.tick();
  assert.deepEqual((await runtime.view()).jobs.find(j=>j.id===late)?.outputs,[]);assert.notEqual((await runtime.view()).jobs.find(j=>j.id===late)?.state,'succeeded');
});


test('artifact retrieval exposes bounded per-original attribution contexts',async t=>{
  const {materials,store,sources,draft,receipt,reader,item}=await fixture(t);await materials.publish(draft);
  const ids=[receipt.id];
  for(let i=1;i<4;i++){const externalId='related-'+i,received=await sources.upsert('fixture',{...item,externalId,text:'Generated related '+i});ids.push(received.id);
    const material=await materials.publish({...draft,id:materialId('fixture',externalId),origin:{sourceId:'fixture',externalId},members:[{id:received.id,kind:'capture',ref:'capture:'+received.id}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated related '+i,memberIds:[received.id]}]});
    await materials.correctContext(material.id,material.revision,i===1?'owner':'third_party');}
  const runtime=new ProcessingRuntime(store,[],{},Date.now,undefined,materials,testScope(t));t.after(()=>runtime.close());
  runtime.registry.register({id:'fixture.multi-context',version:'1',lane:'semantic',async process(){return [{kind:'generated',text:'Generated linked content',metadata:{}}];}});
  const job=(await runtime.enqueue([{name:'read',processor:'fixture.multi-context',inputs:ids}])).read;await runtime.tick();
  const output=(await store.archive.get((await runtime.view()).jobs.find(j=>j.id===job)!.outputs[0]))!,artifact=(await reader.artifact(formatArtifactRef(output.id,output.revision)))!;
  assert.equal(Object.keys(artifact.attributionContexts).length,4);assert.equal(artifact.attributionContexts[receipt.id].ownerRelation,'unknown');assert.equal(artifact.attributionContexts[ids[1]].ownerRelation,'owner');
  const segment=(await reader.segments({})).items.find(value=>value.id===output.id)!;assert.equal(segment.members.length,3);assert.equal(Object.keys(segment.attributionContexts).length,3);assert.equal(segment.membersTruncated,true);
});

test('source declaration reset retains a version fence against unknown-owner-unknown late results on raw captures',async t=>{
  const {materials,store,sources,draft,receipt}=await fixture(t);
  const runtime=new ProcessingRuntime(store,[],{},Date.now,undefined,materials,testScope(t));t.after(()=>runtime.close());
  runtime.registry.register({id:'fixture.reset-race',version:'1',lane:'semantic',async process(){await sources.update('fixture',{ownerRelation:'owner'});await sources.update('fixture',{ownerRelation:null});return [{kind:'generated',text:'Obsolete default-context result',metadata:{}}];}});
  const job=(await runtime.enqueue([{name:'read',processor:'fixture.reset-race',inputs:[receipt.id]}])).read;await runtime.tick();
  assert.deepEqual((await runtime.view()).jobs.find(j=>j.id===job)?.outputs,[]);const published=await materials.publish(draft),context=published.attributionContext!;
  assert.equal(context.ownerRelation,'unknown');assert.equal(context.sourceDeclaration?.ownerRelation,null);assert.equal(context.sourceDeclaration?.version,2);
});


test('shared originals reuse identical context and expose bounded complete lineage for conflicting Material corrections',async t=>{
  const {materials,store,sources,draft,receipt}=await fixture(t),raw=(await store.evidence([receipt.id]))[0];
  assert.deepEqual(await materials.contextForEvidence(raw),{version:1,ownerRelation:'unknown',basis:'default'});
  await sources.update('fixture',{ownerRelation:'third_party'});
  const published=await Promise.all(Array.from({length:35},(_,i)=>materials.publish({...draft,id:materialId('fixture','shared-'+i),origin:{sourceId:'fixture',externalId:'shared-'+i}})));
  const same=await materials.contextForEvidence(raw);assert.equal(same.ownerRelation,'third_party');assert.equal(same.basis,'owner_source');assert.equal(same.materialDeclarations,undefined);
  const ordered=(await Promise.all(published.map(async item=>(await materials.get(item.id))!))).sort((a,b)=>a.id.localeCompare(b.id)),first=ordered[0],hidden=(await ordered.at(-1))!;
  const owner=await materials.correctContext(first.id,first.revision,'owner'),conflict=await materials.contextForEvidence(raw);
  assert.equal(conflict.ownerRelation,'unknown');assert.equal(conflict.basis,'default');assert.equal(conflict.materialDeclarations?.total,35);assert.equal(conflict.materialDeclarations?.items.length,32);
  assert.equal(conflict.materialDeclarations?.items[0].materialId,first.id);assert.equal(conflict.materialDeclarations?.items[0].ownerRelation,'owner');
  assert.equal((await materials.read(owner.ref)).material.attributionContext?.ownerRelation,'owner');
  assert.equal((await materials.read(hidden.ref)).material.attributionContext?.ownerRelation,'third_party');
  const hiddenOverride=await materials.correctContext(hidden.id,hidden.revision,'mixed'),changed=await materials.contextForEvidence(raw);
  assert.deepEqual(changed.materialDeclarations?.items,conflict.materialDeclarations?.items);assert.notEqual(changed.materialDeclarations?.digest,conflict.materialDeclarations?.digest);
  const reset=await materials.correctContext(hidden.id,hiddenOverride.revision,null),resetContext=await materials.contextForEvidence(raw);
  assert.equal((await materials.read(reset.ref)).material.attributionContext?.ownerRelation,'third_party');assert.notEqual(resetContext.materialDeclarations?.digest,changed.materialDeclarations?.digest);
  const runtime=new ProcessingRuntime(store,[],{},Date.now,undefined,materials,testScope(t));t.after(()=>runtime.close());
  runtime.registry.register({id:'fixture.shared-context-race',version:'1',lane:'semantic',async process(input){assert.equal(input.observations[0].attributionContext?.materialDeclarations?.total,35);await materials.correctContext(hidden.id,reset.revision,'owner');return [{kind:'generated',text:'Stale shared-original interpretation',metadata:{}}];}});
  const job=(await runtime.enqueue([{name:'read',processor:'fixture.shared-context-race',inputs:[receipt.id]}])).read;await runtime.tick();
  assert.deepEqual((await runtime.view()).jobs.find(j=>j.id===job)?.outputs,[]);
});

test('raw attribution looks up linked originals by member reference and excludes retired parents',async t=>{
  const {materials,store,sources,draft,receipt,item}=await fixture(t);
  const original=await materials.publish(draft),owner=await materials.correctContext(original.id,original.revision,'owner');
  const middle=await sources.upsert('fixture',{...item,externalId:'middle'}),leaf=await sources.upsert('fixture',{...item,externalId:'leaf'});
  const linkAt='2026-10-01T01:00:00.000Z';
  await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('file',$1,'item',$2,'file_evidence','{}',$3)", [receipt.id,middle.id,linkAt]);
  await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('file',$1,'item',$2,'file_evidence','{}',$3)", [middle.id,leaf.id,linkAt]);
  await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('file',$1,'item',$2,'file_evidence','{}',$3)", [leaf.id,middle.id,linkAt]);
  const unrelated=await sources.upsert('fixture',{...item,externalId:'unrelated'});
  for(let i=0;i<32;i++)await materials.publish({...draft,id:materialId('fixture','unrelated-'+i),origin:{sourceId:'fixture',externalId:'unrelated-'+i},
    members:[{id:unrelated.id,kind:'capture',ref:'capture:'+unrelated.id}],blocks:[{id:'body',kind:'text',format:'plain',text:item.text,memberIds:[unrelated.id]}]});
  // A populated edge relation keeps the choice of access path meaningful.
  await store.db.exec(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role)
    SELECT 'material_rev','generated-'||n,'capture','capture:generated-'||n,'member' FROM generate_series(1,5000) n;
    ANALYZE evidence_links`);
  const observed=t.mock.method(store.db,'all');
  const raw=(await store.evidence([leaf.id]))[0];
  assert.equal((await materials.contextForEvidence(raw)).ownerRelation,'owner','linked ancestors inherit the current owner correction even with a cycle');
  const parent=await materials.publish({...draft,id:materialId('fixture','leaf'),origin:{sourceId:'fixture',externalId:'leaf'},
    members:[{id:leaf.id,kind:'capture',ref:'capture:'+leaf.id}],blocks:[{id:'body',kind:'text',format:'plain',text:item.text,memberIds:[leaf.id]}]});
  const thirdParty=await materials.correctContext(parent.id,parent.revision,'third_party'),conflict=await materials.contextForEvidence(raw);
  assert.equal(conflict.ownerRelation,'unknown');assert.equal(conflict.materialDeclarations?.total,2);
  await materials.retire(owner.id,{expectedRevision:owner.revision});
  assert.equal((await materials.contextForEvidence(raw)).ownerRelation,'third_party');
  await materials.retire(thirdParty.id,{expectedRevision:thirdParty.revision});
  assert.equal((await materials.contextForEvidence(raw)).ownerRelation,'unknown');
  observed.mock.restore();
  const queries=observed.mock.calls.filter(({arguments:[sql]})=>sql.includes('WITH RECURSIVE originals')&&sql.includes('evidence_links m')&&sql.includes('material_rev'));
  assert.ok(queries.length>0);
  for(const {arguments:[sql,params]} of queries){
    const plan=(await store.db.all('EXPLAIN '+sql,params)).map(row=>row['QUERY PLAN']).join('\n');
    assert.match(plan,/Index (?:Only )?Scan using evidence_links_target on evidence_links m\b/);
    assert.doesNotMatch(plan,/Seq Scan on evidence_links m\b/);
  }
});


async function semanticClaim(memories:MemoryStore,record:CaptureRecord,label:string,layer:'memory'|'observation'='memory',publish=false,expectedFingerprints?:Record<string,string>){
  const result={answer:JSON.stringify({memories:[{title:'Generated '+label,statement:'Generated '+label+' ['+record.id+']',uncertainty:'Generated fixture',admission:{layer,reason:'Generated review',scope:'Generated only',attribution:'observed'},evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText}]}]}),citations:[{id:record.id,capturedAt:record.capturedAt,appName:'Generated',excerpt:record.ocrText}],trace:[],runId:randomUUID()};
  const claim=(await memories.extract(result,'fixture',{expectedFingerprints})).items[0];return publish?await memories.publish(claim.id,claim.version):claim;
}

test('Material correction stales raw, chunk and linked-excerpt semantic claims without retiring fresh originals',async t=>{
  const {store,materials,sources,draft,receipt}=await fixture(t),files=new FileStore(store,sources),bytes=Buffer.from('GENERATED ASR ORIGINAL');await sources.update('fixture',{retention:'archive'});
  const upload=await files.begin({sourceId:'fixture',previousRevision:null,item:{externalId:'audio',revision:'1',observedAt:'2026-10-01T01:00:00.000Z',title:'Generated audio',text:'',kind:'file',layer:'original',mimeType:'audio/wav'},relativePath:'generated.wav',sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});await files.part(upload.uploadId,0,bytes,()=>{});const audio=await files.commit(upload.uploadId,()=>{});
  const artifactId=randomUUID(),chunkId=randomUUID(),transcript='Generated participant describes crossing a desert.';
  await store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact',$3,$4,$5,true,$6,$7)", [artifactId,audio.id,'transcript','fixture',JSON.stringify({complete:true,coverage:'full'}),'2026-10-01T01:00:00.000Z','2026-10-01T01:00:00.000Z']);
  await store.db.run('INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,embedding,metadata_json,created_at) VALUES($1,$2,0,$3,$4,$5,NULL,$6,$7)', [chunkId,audio.id,0,1000,transcript,JSON.stringify({artifact_id:artifactId,embedding_model:null,index_error:null,metadata:{}}),'2026-10-01T01:00:00.000Z']);
  const excerpt=await sources.upsert('fixture',{externalId:'excerpt',revision:'1',observedAt:'2026-10-01T01:00:00.000Z',kind:'message',layer:'original',text:'Generated linked original excerpt.'});await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('file',$1,'item',$2,'file_evidence','{}',$3)", [audio.id,excerpt.id,'2026-10-01T01:00:00.000Z']);
  const first=await materials.publish({...draft,members:[...draft.members,{id:audio.id,kind:'capture',ref:'capture:'+audio.id}],blocks:[...draft.blocks,{id:'speech',kind:'text',format:'plain',text:transcript,memberIds:[audio.id],evidenceIds:[chunkId]}]});
  const reader=new EvidenceReader(store,sources,files,undefined,undefined,materials),memories=reader.memories;
  const raw=(await memories.readEvidence([receipt.id]))[0],chunk=(await memories.readEvidence([chunkId]))[0],linked=(await memories.readEvidence([excerpt.id]))[0];
  const claims=[await semanticClaim(memories,raw,'raw proposed'),await semanticClaim(memories,raw,'raw published','memory',true),await semanticClaim(memories,raw,'raw observation','observation',true),await semanticClaim(memories,chunk,'chunk published','memory',true),await semanticClaim(memories,linked,'linked proposed')];
  const oldFingerprint=memoryEvidenceFingerprint(raw),jobId=randomUUID(),batchId=randomUUID();await store.db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [jobId,new Date().toISOString(),'{}']);await store.db.run('INSERT INTO memory_batches VALUES($1,$2,$3,$4)', [batchId,jobId,0,JSON.stringify({status:'running'})]);
  for(const id of [receipt.id,chunkId]){await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory_batch',$1,'item',$2,'evidence','{}',now())", [batchId,id]);await store.db.run('INSERT INTO memory_checkpoints VALUES($1,$2,$3)', ['fixture:'+id,id,new Date().toISOString()]);}
  const changes=(await store.db.get('SELECT COUNT(*) n FROM changes'))!.n,artifacts=await store.db.all("SELECT * FROM item_outputs WHERE kind='file_artifact'"),chunks=await store.db.all('SELECT * FROM item_chunks');
  const corrected=await materials.correctContext(first.id,first.revision,'third_party');
  for(const claim of claims){assert.equal((await memories.get(claim.id)).status,'stale');await assert.rejects(async ()=>await memories.publish(claim.id),{statusCode:409});}
  assert.ok((await Promise.all((await materials.evidenceIds(corrected.ref)).map(async id=>await materials.isCurrentEvidence(id)))).every(Boolean));assert.equal(await files.isCurrentEvidence(chunkId),true);assert.equal(await store.isCurrentEvidence(receipt.id),true);assert.equal(await store.isCurrentEvidence(excerpt.id),true);
  assert.deepEqual(await store.db.all("SELECT * FROM item_outputs WHERE kind='file_artifact'"),artifacts);assert.deepEqual(await store.db.all('SELECT * FROM item_chunks'),chunks);assert.equal((await store.db.get("SELECT COUNT(*) n FROM evidence_links WHERE owner_type='file' AND owner_id=$1 AND target_type='item' AND role='file_evidence'", [audio.id]))!.n,1);
  assert.equal((await memories.readEvidence([excerpt.id]))[0].attributionContext?.ownerRelation,'third_party');assert.notEqual(memoryEvidenceFingerprint((await memories.readEvidence([receipt.id]))[0]),oldFingerprint);await assert.rejects(async ()=>await semanticClaim(memories,raw,'late raw result','memory',false,{[raw.id]:oldFingerprint}),{statusCode:409});
  assert.equal((await store.db.get('SELECT COUNT(*) n FROM memory_checkpoints'))!.n,0);assert.equal(JSON.parse(String((await store.db.get('SELECT json::text AS json FROM memory_batches WHERE id=$1', [batchId]))!.json)).status,'superseded');assert.equal((await store.db.get('SELECT COUNT(*) n FROM changes'))!.n,changes);
});

test('source default change preserves existing raw semantic claims while fencing in-flight extraction',async t=>{
  const {store,materials,sources,receipt,reader}=await fixture(t),raw=(await reader.memories.readEvidence([receipt.id]))[0];
  const claims=[await semanticClaim(reader.memories,raw,'unorganized proposed'),await semanticClaim(reader.memories,raw,'unorganized published','memory',true),await semanticClaim(reader.memories,raw,'unorganized observation','observation',true)];
  const before=(await store.db.get('SELECT COUNT(*) n FROM changes'))!.n,oldFingerprint=memoryEvidenceFingerprint(raw);assert.equal((await materials.list()).items.length,0);
  await sources.update('fixture',{ownerRelation:'third_party'});
  assert.equal((await reader.memories.get(claims[0].id)).status,'proposed');
  assert.equal((await reader.memories.get(claims[1].id)).status,'published');
  assert.equal((await reader.memories.get(claims[2].id)).status,'published');
  await reader.assertMemoryReadable([claims[1]]);
  assert.equal(await store.isCurrentEvidence(receipt.id),true);assert.equal((await materials.list()).items.length,0);assert.equal((await store.db.get('SELECT COUNT(*) n FROM changes'))!.n,before);
  assert.notEqual(memoryEvidenceFingerprint((await reader.memories.readEvidence([receipt.id]))[0]),oldFingerprint);await assert.rejects(async ()=>await semanticClaim(reader.memories,raw,'late unorganized result','memory',false,{[raw.id]:oldFingerprint}),{statusCode:409});
});


test('source ownerRelation change preserves completed raw semantic products while applying to new jobs without automatic rerun',async t=>{
 const {store,materials,sources,receipt}=await fixture(t),reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials),runtime=new ProcessingRuntime(store,[],{},Date.now,undefined,materials,testScope(t));
 t.after(()=>runtime.close());
 const excerpt=await sources.upsert('fixture',{externalId:'generated-transcript-excerpt',revision:'1',observedAt:'2026-10-01T01:00:00Z',kind:'file',layer:'original',text:'Generated verbatim transcript',document:{contentRole:'transcript',timeBasis:'unknown'}});
 await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('file',$1,'item',$2,'file_evidence','{}',$3)", [receipt.id,excerpt.id,'2026-10-01T01:00:00.000Z']);
 runtime.registry.register({id:'fixture.before-material',version:'1',lane:'semantic',async process(){return [{kind:'generated',text:'Generated completed interpretation',metadata:{}}];}});
 const originals=await runtime.enqueue([{name:'root',processor:'fixture.before-material',inputs:[receipt.id]},{name:'excerpt',processor:'fixture.before-material',inputs:[excerpt.id]}]);await runtime.tick();
 const output=async (jobId:string)=>(await runtime.view()).jobs.find(job=>job.id===jobId)!.outputs[0],root=await output(originals.root),excerptResult=await output(originals.excerpt);
 const downstream=(await runtime.enqueue([{name:'downstream',processor:'fixture.before-material',artifactInputs:[{id:root,revision:(await store.archive.get(root))!.revision}]}])).downstream;await runtime.tick();const descendant=await output(downstream);
 assert.equal((await materials.list()).items.length,0);for(const id of [root,excerptResult,descendant])assert.ok(await store.archive.get(id));
 await sources.update('fixture',{ownerRelation:'third_party'});
 for(const id of [root,excerptResult,descendant])assert.ok(await store.archive.get(id),'completed semantic products stay preserved forward-only');
 assert.equal((await store.evidence([excerpt.id]))[0].ocrText,'Generated verbatim transcript');assert.equal(await store.isCurrentEvidence(excerpt.id),true);
 assert.ok(await store.db.get("SELECT 1 FROM evidence_links WHERE owner_type='file' AND owner_id=$1 AND target_type='item' AND target_id=$2 AND role='file_evidence'", [receipt.id,excerpt.id]));
 const countBefore=(await store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='ctx_artifact'"))!.n;
 await runtime.tick();assert.equal((await store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='ctx_artifact'"))!.n,countBefore,'source update does not authorize automatic regeneration');
 assert.equal((await reader.context([(await store.evidence([receipt.id]))[0]]))[0].attributionContext?.ownerRelation,'third_party');
});

test('Material selection reads one metadata snapshot, then fresh annotations and ordered anchors',async t=>{
  const {store,materials,draft}=await fixture(t),original=await materials.publish(draft);
  const queries=t.mock.method(store.db,'query');
  const pin=await materials.input(original.ref,['body']);
  assert.ok(pin?.ready);
  assert.equal(pin.evidenceIds.length,1);
  t.diagnostic('one pin SQL calls='+queries.mock.callCount());
  assert.equal(queries.mock.callCount(),3);
  const corrected=await materials.correctContext(original.id,original.revision,'third_party');
  assert.equal(await materials.input(original.ref,['body']),undefined);
  assert.notEqual((await materials.input(corrected.ref,['body']))?.fingerprint,pin.fingerprint);
});
