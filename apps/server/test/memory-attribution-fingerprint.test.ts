import {openTestStore} from './helpers/pg-test-harness.js';
import {seedFileChunk} from './fixtures/file-chunk.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {FileStore} from '../src/files.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {Conversations} from '../src/conversations.js';
import {MemoryStore,memoryEvidenceFingerprint} from '../src/memory.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';

test('default unknown keeps legacy evidence fingerprints while explicit correction saves its own lineage',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-memory-attribution-')),store=await openTestStore(dir);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const sources=new SourceStore(store);await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
  const {id}=await sources.upsert('generated',{externalId:'interview',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'I retained the completed interview transcript.'});
  const original=(await store.evidence([id]))[0],unknown={version:1 as const,ownerRelation:'unknown' as const,basis:'default' as const};
  assert.equal(memoryEvidenceFingerprint(original),memoryEvidenceFingerprint({...original,attributionContext:unknown}));
  assert.equal(memoryEvidenceFingerprint(original),memoryEvidenceFingerprint({...original,attributionContext:{...unknown,sourceContexts:[]}}));
  assert.notEqual(memoryEvidenceFingerprint(original),memoryEvidenceFingerprint({...original,attributionContext:{...unknown,sourceContexts:[{sourceId:'generated',version:1,fingerprint:'a'.repeat(64)}]}}));
  assert.notEqual(memoryEvidenceFingerprint(original),memoryEvidenceFingerprint({...original,attributionContext:{...unknown,sourceContexts:[{sourceId:'generated',version:1,fingerprint:'a'.repeat(64),description:'Generated source description'}]}}));
  const attributionContext={version:1 as const,ownerRelation:'mixed' as const,basis:'owner_material' as const,correction:{version:1,ownerRelation:'mixed' as const}};
  const record={...original,attributionContext};
  assert.notEqual(memoryEvidenceFingerprint(original),memoryEvidenceFingerprint(record));
  const reset={...unknown,correction:{version:2,ownerRelation:null}};
  assert.notEqual(memoryEvidenceFingerprint(original),memoryEvidenceFingerprint({...original,attributionContext:reset}));
  const memories=new MemoryStore(store,async ids=>ids.includes(id)?[record]:[]);
  const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated activity',statement:'Retained the completed transcript ['+id+']',uncertainty:'Fixture only',evidenceIds:[id]}]}),citations:[{id,capturedAt:record.capturedAt,appName:'Generated',excerpt:record.ocrText}],trace:[],runId:'generated'});
  const saved=(await memories.extract(result,'fixture')).items[0];
  assert.deepEqual((await memories.get(saved.id)).evidence[0].attributionContext,attributionContext);
  assert.equal(saved.evidence[0].contentHash,memoryEvidenceFingerprint(record));
  assert.equal(record.ocrText.slice(saved.evidence[0].offset,saved.evidence[0].offset!+saved.evidence[0].length!),saved.evidence[0].quote);
});

test('description-only source changes fence in-flight raw and ASR Memory extraction while preserving published memories and answers',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-memory-source-description-')),store=await openTestStore(dir),sources=new SourceStore(store),materials=new MaterialStore(store),files=new FileStore(store,sources);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const sourceId='generated-recordings';await sources.register({id:sourceId,name:'Generated recordings',kind:'local-files',deviceId:'generated',platform:'android',retention:'archive'});
  const raw=await sources.upsert(sourceId,{externalId:'generated-message',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated participant plans a walk.'});
  const bytes=Buffer.from('GENERATED RECORDING'),upload=await files.begin({sourceId,previousRevision:null,item:{externalId:'generated-call',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'Generated call',kind:'file',layer:'original',text:'',mimeType:'audio/wav'},relativePath:'generated.wav',sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});
  await files.part(upload.uploadId,0,bytes,()=>{});const audio=await files.commit(upload.uploadId,()=>{}),artifactId=randomUUID(),chunkId=randomUUID();
  await seedFileChunk(store.db,audio.id,artifactId,chunkId,'Generated speaker plans a visit.','transcript');
  const reader=new EvidenceReader(store,sources,files,undefined,undefined,materials),memories=reader.memories,ids=[raw.id,chunkId],before=await memories.readEvidence(ids);
  assert.equal((await materials.list()).items.length,0);
  for(const record of before){
    assert.deepEqual(record.attributionContext,{version:1,ownerRelation:'unknown',basis:'default'});
    const {attributionContext:_,...legacy}=record;assert.equal(memoryEvidenceFingerprint(record),memoryEvidenceFingerprint(legacy));
  }
  const resultFor=async (id:string)=>await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated retained plan',statement:'Generated participant plans a visit ['+id+']',uncertainty:'Generated fixture only',evidenceIds:[id]}]}),citations:[{id,capturedAt:'2026-10-01T00:00:00Z',appName:'Generated',excerpt:(await memories.readEvidence([id]))[0].ocrText}],trace:[],runId:randomUUID()});
  const pending=await Promise.all(ids.map(async id=>await resultFor(id))),fingerprints=Object.fromEntries(before.map(record=>[record.id,memoryEvidenceFingerprint(record)]));
  const saved=await Promise.all(pending.map(async result=>{const memory=(await memories.extract(result,'fixture')).items[0];return await memories.publish(memory.id,memory.version);})),conversations=new Conversations(store);
  const answers=await Promise.all(saved.map(async memory=>await conversations.append(undefined,{question:'Generated question',timeZone:'UTC'},{answer:'Generated answer from a derived memory',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[memory.id]}})));
  await sources.updateContext(sourceId,{expectedVersion:0,description:'These generated records are my phone calls; speakers remain uncertain.'});
  const current=await memories.readEvidence(ids);
  for(const record of current){
    assert.equal(record.attributionContext?.ownerRelation,'unknown');assert.equal(record.attributionContext?.basis,'default');
    assert.equal(record.attributionContext?.sourceContexts?.[0].version,1);
    assert.notEqual(memoryEvidenceFingerprint(record),fingerprints[record.id]);assert.equal(await memories.isCurrentEvidence(record.id),true);
  }
  for(let index=0;index<ids.length;index++)await assert.rejects(async ()=>await memories.extract(pending[index],'fixture',{expectedFingerprints:{[ids[index]]:fingerprints[ids[index]]}}),{statusCode:409,message:'Memory evidence changed during extraction'});
  for(const memory of saved)assert.equal((await memories.get(memory.id)).status,'published');
  assert.equal((await memories.page({layer:'memory'})).items.length,2);
  await reader.assertMemoryReadable(saved);
  for(const answer of answers){const turn=(await conversations.get(answer.conversationId)).turns[0];assert.equal(turn.evidenceDeleted,undefined);assert.equal(turn.evidenceStale,undefined);assert.equal(turn.result?.answer,'Generated answer from a derived memory');assert.equal(turn.question,'Generated question');}
  const currentFingerprints=Object.fromEntries(current.map(record=>[record.id,memoryEvidenceFingerprint(record)])),pendingRevision=await Promise.all(ids.map(async id=>await resultFor(id))),chunks=await store.db.all('SELECT * FROM item_chunks');
  await sources.updateContext(sourceId,{expectedVersion:1,description:'Updated generated phone call description.'});
  for(let index=0;index<ids.length;index++){
    assert.notEqual(memoryEvidenceFingerprint((await memories.readEvidence([ids[index]]))[0]),currentFingerprints[ids[index]]);
    await assert.rejects(async ()=>await memories.extract(pendingRevision[index],'fixture',{expectedFingerprints:{[ids[index]]:currentFingerprints[ids[index]]}}),{statusCode:409,message:'Memory evidence changed during extraction'});
  }
  assert.deepEqual(await store.db.all('SELECT * FROM item_chunks'),chunks);assert.equal(await files.isCurrentEvidence(chunkId),true);
  assert.equal((await store.db.get("SELECT count(*) n FROM memory_input_authorizations"))!.n,0);
});


test('Memory checks current Material originals with indexed lookups of requested anchors',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-memory-anchor-lookup-')),store=await openTestStore(dir),sources=new SourceStore(store),materials=new MaterialStore(store);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const sourceId='generated-anchor-source',externalId='generated-material';
  await sources.register({id:sourceId,name:'Generated source',kind:'custom',deviceId:'generated',platform:'import'});
  const {id}=await sources.upsert(sourceId,{externalId,revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated original.'});
  const material=await materials.publish({
    id:materialId(sourceId,externalId),kind:'mote.message',schemaVersion:1,title:'Generated Material',
    origin:{sourceId,externalId},members:[{id,kind:'capture',ref:'capture:'+id}],
    blocks:[{id:'body',kind:'text',format:'plain',text:'Generated original.',memberIds:[id]}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
  });
  const [anchor]=await materials.evidenceIds(material.ref),missing=randomUUID();
  assert.ok(anchor);
  const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials);
  // Realistic cardinality lets PostgreSQL cost the immutable anchor
  // lookup against unrelated revisions in this isolated database.
  await store.db.exec(`INSERT INTO material_state(id,item_id,kind,content_text)
    SELECT 'me:fixture-'||i,'fixture-'||i,'material_evidence','fixture-'||i FROM generate_series(1,3000) i;
    ANALYZE material_state`);
  const reads=t.mock.method(store.db,'all');
  assert.equal(await reader.memories.isCurrentEvidence(anchor),true);
  assert.deepEqual((await reader.memories.readCurrentEvidence([anchor,anchor,missing])).map(record=>record.id),[anchor]);
  const lookup=reads.mock.calls.find(call=>String(call.arguments[0]).includes('SELECT e.content_text AS id,e.item_id AS material_id'));
  assert.ok(lookup,'current Material proof looked up immutable coordinates');
  const [sql,params]=lookup.arguments;
  const plan=await store.db.all('EXPLAIN (ANALYZE, FORMAT JSON) '+sql,params);
  const text=JSON.stringify(plan);
  assert.match(text,/Function Scan/);
  assert.match(text,/"Index Name":"material_state_pkey"/);
  assert.match(text,/"Index Cond":"[^"]*me:/);
  await materials.retire(material.id,{expectedRevision:material.revision});
  assert.equal(await reader.memories.isCurrentEvidence(anchor),false);
  assert.deepEqual(await reader.memories.readCurrentEvidence([anchor,missing]),[]);
});
