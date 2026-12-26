import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MaterialStore,materialId,materialManifestSchema,type MaterialDraft} from '../src/materials.js';
import {buildApp} from '../src/app.js';
import {MemoryStore,memoryEvidenceFingerprint} from '../src/memory.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

async function fixture(t:import('node:test').TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-formal-material-'));
  const store=await openTestStore(directory);t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  return {store,materials:new MaterialStore(store),directory};
}
function draft(sourceId='fixture-source',externalId='fixture-session'):MaterialDraft{
  return {id:materialId(sourceId,externalId),kind:'coding.session',schemaVersion:1,title:'Synthetic coding session',
    origin:{sourceId,externalId,firstAt:'2026-09-24T01:00:00.000Z',lastAt:'2026-09-24T01:05:00.000Z'},
    members:[{id:'source-1',kind:'source-item',ref:'source-item:fixture:1',revision:'v1',locator:{message:1}}],
    blocks:[{id:'message-1',kind:'text',format:'plain',text:'Generated first message',memberIds:['source-1'],locator:{message:1}}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
}

test('Memory reads mixed named outputs in one ordered set and checks changed anchors on the next admission',async t=>{
  const {materials,store}=await fixture(t);
  const refs=[];
  for(let i=0;i<8;i++){
    const base=draft('fixture-source','note-'+i),captureId=randomUUID();
    await store.ingest({id:captureId,deviceId:'fixture-device',deviceName:'Generated',platform:'import',source:'note',
      capturedAt:'2026-09-24T01:00:00.000Z',durationMs:0,ocrText:'Generated '+i});
    base.members=[{id:'source-1',kind:'capture',ref:'capture:'+captureId}];
    refs.push((await materials.publish({...base,blocks:[base.blocks[0],{...base.blocks[0],id:'second',text:'Second'}],
      artifacts:[{key:'body',state:'ready',blockIds:['message-1']},{key:'extra',state:'ready',blockIds:['second']}]})).ref);
  }
  const requests=[...refs.map(ref=>({ref,required:['body']})),{ref:refs[0],required:['extra']},{ref:refs[1],required:['material']}];
  const one=await Promise.all(requests.map(({ref,required})=>materials.input(ref,required)));
  assert.ok(one.every(pin=>pin?.ready));
  const queries=t.mock.method(store.db,'query');
  const page=await materials.inputs(requests);
  assert.deepEqual(page,one);
  assert.equal(queries.mock.calls.filter(({arguments:[sql]})=>sql.includes('AS anchor_id')&&sql.includes('AS active')).length,1);
  assert.equal(queries.mock.calls.filter(({arguments:[sql]})=>sql.includes("h.kind='material_head'")).length,1);
  await store.invalidateMemoryEvidence(one[0]!.evidenceIds[0]);
  const next=await materials.inputs(requests);
  assert.equal(next[0]?.ready,false);
  assert.equal(next[8]?.ready,true,'a different mapped output remains ready');
  assert.deepEqual(next.slice(1,8),one.slice(1,8));
});

test('formal material revisions are immutable, independently readable, deduplicated and CAS fenced',async t=>{
  const {store,materials}=await fixture(t),first=draft();
  const published=await materials.publish(first);
  assert.equal(published.changed,true);
  assert.equal((await materials.publish(first)).changed,false);
  assert.equal((await materials.get(first.id))?.revision,published.revision);
  assert.deepEqual((await materials.members(published.ref)).items,first.members);
  assert.equal((await materials.read(published.ref,{offset:10,length:7})).text,'first m');
  assert.equal((await materials.list({sourceId:'fixture-source'})).items[0]?.ref,published.ref);
  const second:MaterialDraft={...first,blocks:[first.blocks[0]!,{id:'message-2',kind:'text',format:'plain',text:'Generated second message',memberIds:['source-1']}],
    origin:{...first.origin,lastAt:'2026-09-24T01:06:00.000Z'}};
  await assert.rejects(async ()=>await materials.publish(second),{statusCode:409});
  const revised=await materials.publish(second,{expectedRevision:published.revision});
  assert.notEqual(revised.revision,published.revision);
  assert.equal((await materials.read(published.ref)).text,'Generated first message\n');
  assert.equal((await materials.read(revised.ref)).text,'Generated first message\nGenerated second message\n');
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM material_state WHERE kind='material_payload'"))!.n,2);
  await assert.rejects(async ()=>await materials.publish(first,{expectedRevision:revised.revision}),{statusCode:409});
  const retired=await materials.retire(first.id,{expectedRevision:revised.revision});
  assert.equal(retired.retired,true);
  assert.equal(await materials.get(first.id),undefined);
  assert.equal(await materials.get(published.ref),undefined);
  assert.deepEqual((await materials.list()).items,[]);
  assert.equal(await materials.forget(first.id),true);
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM material_state WHERE kind='material_payload'"))!.n,0);
});

test('published blocks and artifact references are not rejected by fixed text, member or locator counts',async t=>{
  const {materials}=await fixture(t),members=Array.from({length:33},(_,index)=>({id:`archive-${index}`,kind:'archive' as const,ref:`archive:${String(index).padStart(64,'0')}`}));
  const text='x'.repeat(250_001),locator={generated:Array.from({length:800},(_,index)=>`generated-value-${index}`)};
  const draft:MaterialDraft={id:materialId('fixture-source','large-block'),kind:'mote.note',schemaVersion:1,title:'Generated large block',origin:{sourceId:'fixture-source',externalId:'large-block'},
    members,blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:members.map(member=>member.id),locator}],
    coverage:{state:'complete'},artifacts:[{key:'source-body',state:'ready',blockIds:['body']}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
  const published=await materials.publish(draft);
  assert.equal((await materials.block(published.ref,0))!.block.text.length,text.length);
  assert.equal((await materials.block(published.ref,0))!.block.locator?.generated.length,800);
  const {blocks:_blocks,...manifestDraft}=draft;
  const manifest=materialManifestSchema.parse({...manifestDraft,artifacts:[{key:'source-body',state:'ready',blockIds:Array.from({length:20_001},(_,index)=>`block-${index}`)}]});
  assert.equal(manifest.artifacts![0]!.blockIds!.length,20_001);
});

test('parameterized Material metadata reads remain fresh across revisions, transactions, schema changes and reopen',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-material-statements-'));let store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const materials=new MaterialStore(store),reads=t.mock.method(store.db,'get');
  // PostgreSQL executes unnamed parameterized statements. Verify that each
  // query uses one SQL shape with bound identities and runs on every read.
  const captureId=randomUUID();await store.ingest({id:captureId,deviceId:'generated',deviceName:'Generated fixture',platform:'import',source:'note',capturedAt:'2026-10-13T00:00:00Z',durationMs:0,ocrText:'Generated source statement'});
  const base={...draft('statement-source','statement-material'),members:[{id:'source-1',kind:'capture',ref:'capture:'+captureId}]},first=await materials.publish(base);
  assert.equal((await materials.get(first.ref))?.revision,first.revision);
  const second=await materials.publish({...base,blocks:[{...base.blocks[0],text:'Generated current revision'}]},{expectedRevision:first.revision});
  assert.equal((await materials.get(base.id))?.revision,second.revision);
  assert.equal((await materials.get(first.ref))?.revision,first.revision,'the same handle binds the requested immutable revision');
  await materials.setSearchable(base.id,true);assert.equal((await materials.get(base.id))?.indexing.state,'pending');
  await assert.rejects(store.db.transaction(async()=>{await materials.setSearchable(base.id,false);
  assert.equal((await materials.get(base.id))?.indexing.state,'disabled','reads observe the current transaction');
  throw Error('generated outer rollback');}),/generated outer rollback/);assert.equal((await materials.get(base.id))?.indexing.state,'pending','rollback is visible without invalidating a row cache');
  await store.db.exec("CREATE INDEX material_statement_fixture ON material_state((metadata_json#>>'{external_id}')) WHERE kind='material_head'");
  assert.equal((await materials.get(base.id))?.revision,second.revision,'PostgreSQL sees the new schema on the same connection');
  await store.invalidateMemoryEvidence((await materials.evidenceIds(second.ref))[0]);
  assert.equal((await materials.get(base.id))?.coverage.reason,'source_evidence_changed','revocation is read immediately');
  for(const fragment of ["FROM material_state h WHERE h.id=$1 AND h.kind='material_head'","FROM material_state r WHERE r.id=$1 AND r.kind='material_revision'","WHERE e.kind='material_evidence' AND e.current=false AND e.item_id=h.item_id"]){
    const calls=reads.mock.calls.filter(({arguments:[sql]})=>sql.includes(fragment));
    assert.ok(calls.length>=6,fragment);
    if(fragment.includes('material_evidence'))assert.ok(calls.every(({arguments:[sql,bindings]})=>
      sql.includes('SELECT $1::text item_id')&&bindings?.[0]===base.id&&bindings.length===3),
      'the invalid-anchor intersection binds the requested head, revision and sequence');
    assert.equal(new Set(calls.map(({arguments:[sql]})=>sql)).size,1);
    assert.ok(calls.every(({arguments:[sql,bindings]})=>!sql.includes(base.id)&&bindings?.length));
  }
  assert.deepEqual(await store.db.all('SELECT name FROM pg_prepared_statements'),[]);
  await store.close();await assert.rejects(async ()=>await materials.get(base.id),'closed handles cannot return saved metadata');
  store=await openTestStore(directory);const reopened=new MaterialStore(store);
  assert.equal((await reopened.get(base.id))?.coverage.reason,'source_evidence_changed');
  await reopened.retire(base.id,{expectedRevision:second.revision});assert.equal(await reopened.get(second.ref),undefined);
});

test('host processing readiness can revisit an old state with a new immutable revision, without content rollback',async t=>{
  const {materials}=await fixture(t),base=draft();
  const pending:MaterialDraft={...base,coverage:{state:'pending',reason:'processing_pending'},artifacts:[{key:'extracted-text',state:'pending',blockIds:[]}]};
  const first=await materials.publish(pending);
  const failed=await materials.publish({...pending,coverage:{state:'partial',reason:'processing_blocked'},artifacts:[{key:'extracted-text',state:'failed',reason:'processor_still_running',blockIds:[]}]},{expectedRevision:first.revision});
  await assert.rejects(async ()=>await materials.publish(pending,{expectedRevision:failed.revision}),{statusCode:409},'ordinary historical republishing remains rejected');
  await assert.rejects(async ()=>await materials.publish(pending,{expectedRevision:first.revision,processingStateTransition:true}),{statusCode:409},'readiness updates still require current CAS');
  const resumed=await materials.publish(pending,{expectedRevision:failed.revision,processingStateTransition:true});
  assert.notEqual(resumed.revision,first.revision);assert.equal(resumed.sequence,failed.sequence+1);
  assert.equal(resumed.coverage.state,'pending');assert.equal((await materials.get(first.ref))?.coverage.state,'pending');assert.equal((await materials.get(failed.ref))?.coverage.state,'partial');
  assert.equal((await materials.publish(pending,{expectedRevision:resumed.revision,processingStateTransition:true})).changed,false);
  const changed=await materials.publish({...pending,blocks:[{...base.blocks[0]!,text:'Generated different body'}]},{expectedRevision:resumed.revision});
  await assert.rejects(async ()=>await materials.publish(pending,{expectedRevision:changed.revision,processingStateTransition:true}),{statusCode:409},'the host readiness option cannot restore old source content');
});

test('block paging, exact lineage and material-held assets remain bounded and survive restart',async t=>{
  const {store,materials,directory}=await fixture(t);
  const asset=await store.assets.put(Buffer.from('Generated asset bytes'));
  const base=draft('fixture-source','long-session');
  const blocks:MaterialDraft['blocks']=Array.from({length:80},(_,i)=>({id:`message-${i}`,kind:'text',format:'plain',text:'x',memberIds:['source-1'],locator:{message:i}}));
  blocks.push({id:'original',kind:'asset',hash:asset.hash,mimeType:'text/plain',memberIds:['source-1']});
  const record=await materials.publish({...base,blocks});await asset.release();
  const first=await materials.read(record.ref,{length:12000});
  assert.equal(first.spans.length,64);
  assert.equal(first.textRange.nextOffset,128);
  const second=await materials.read(record.ref,{offset:first.textRange.nextOffset!,length:12000});
  assert.equal(second.spans.length,17);
  assert.equal(second.spans.at(-1)?.asset?.hash,asset.hash);
  assert.equal(second.textRange.nextOffset,null);
  assert.equal((await materials.members(record.ref,{limit:1})).items[0]?.locator?.message,1);
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM material_state WHERE kind='material_block' AND (metadata_json#>>'{asset_hash}')=$1", [asset.hash]))!.n,1);
  const reopened=await openTestStore(directory);t.after(async ()=>await reopened.close());
  const restarted=new MaterialStore(reopened);
  assert.equal((await restarted.read(record.ref,{offset:first.textRange.nextOffset!})).spans.at(-1)?.asset?.hash,asset.hash);
  await materials.forget(base.id);
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM material_state WHERE kind='material_block' AND (metadata_json#>>'{asset_hash}')=$1", [asset.hash]))!.n,0);
});

test('deleting source capture purges derived material text and pinned revisions',async t=>{
  const {store,materials}=await fixture(t),captureId=randomUUID();
  await store.ingest({id:captureId,deviceId:'fixture-device',deviceName:'Generated device',platform:'import',source:'note',
    capturedAt:'2026-09-24T01:00:00.000Z',durationMs:0,ocrText:'Generated capture text'});
  const base=draft('fixture-source','capture-dependent');
  base.members=[{id:'capture-1',kind:'capture',ref:`capture:${captureId}`,locator:{start:0,end:9}}];
  base.blocks=[{id:'body',kind:'text',format:'plain',text:'Generated capture text',memberIds:['capture-1']}];
  const record=await materials.publish(base);
  await store.delete(captureId);
  assert.equal(await materials.get(record.ref),undefined);
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM material_state WHERE kind='material_payload'"))!.n,0);
});

test('capture member text has revision-bound synthetic Memory evidence',async t=>{
  const {store,materials}=await fixture(t),captureId=randomUUID();
  await store.ingest({id:captureId,deviceId:'fixture-device',deviceName:'Generated device',platform:'import',source:'note',
    capturedAt:'2026-09-24T01:00:00.000Z',durationMs:0,ocrText:'Generated capture original'});
  const first=draft('fixture-source','capture-evidence');
  first.members=[{id:'capture',kind:'capture',ref:`capture:${captureId}`}];
  first.blocks=[{id:'body',kind:'text',format:'plain',text:'Generated derived capture text',memberIds:['capture']}];
  const published=await materials.publish(first),anchor=(await materials.evidenceIds(published.ref))[0]!;
  assert.ok(anchor);assert.equal(await materials.isCurrentEvidence(anchor),true);
  assert.equal((await materials.evidence([anchor]))[0]?.ocrText,'Generated derived capture text');
  assert.deepEqual((await materials.evidence([anchor]))[0]?.provenance?.document,{timeBasis:'unknown',contentRole:'other'});
  assert.equal((await materials.evidence([anchor]))[0]?.capturedAt,published.createdAt);
  const next=await materials.publish({...first,blocks:[{id:'body',kind:'text',format:'plain',text:'Revised derived capture text',memberIds:['capture']}]},
    {expectedRevision:published.revision});
  const nextAnchor=(await materials.evidenceIds(next.ref))[0]!;
  assert.notEqual(nextAnchor,anchor);assert.equal(await materials.isCurrentEvidence(anchor),false);
  assert.equal(await materials.isCurrentEvidence(nextAnchor),true);
  assert.equal((await materials.read(published.ref)).text,'Generated derived capture text\n');
});

test('changing only a block context invalidates its Memory, preserves other evidence and retains immutable history',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-material-context-')),captureId=randomUUID();
  let store=await openTestStore(directory),materials=new MaterialStore(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const observedAt='2026-09-24T01:00:00.000Z',recordedAt='2026-05-01T08:00:00+08:00';
  await store.ingest({id:captureId,deviceId:'fixture-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:observedAt,durationMs:0,ocrText:'Generated original'});
  const context={observedAt,document:{recordedAt,timeBasis:'recorded' as const,contentRole:'authored' as const}};
  const value:MaterialDraft={...draft(),members:[{id:'source',kind:'capture',ref:`capture:${captureId}`}],
    blocks:[0,1].map(index=>({id:`body-${index}`,kind:'text',format:'plain',text:`Generated quote ${index}`,memberIds:['source'],evidenceContext:context}))};
  const first=await materials.publish(value),old=await materials.evidence(await materials.evidenceIds(first.ref));
  const fingerprints=old.map(memoryEvidenceFingerprint);
  const memories=new MemoryStore(store,async ids=>await materials.evidence(ids),async id=>await materials.isCurrentEvidence(id));
  const saved=await Promise.all(old.map(async record=>await memories.publish((await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated',statement:`Generated supported statement [${record.id}]`,uncertainty:'Fixture only',evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText}]}]}),
    citations:[{id:record.id,capturedAt:record.capturedAt,appName:'Generated',excerpt:record.ocrText}],trace:[],runId:randomUUID()}),'fixture')).items[0]!.id)));
  const revised:MaterialDraft={...value,blocks:value.blocks.map((block,index)=>index===0?{...block,evidenceContext:{...context,document:{...context.document,recordedAt:'2026-05-02T08:00:00+08:00'}}}:block)};
  const second=await materials.publish(revised,{expectedRevision:first.revision});
  const current=await materials.evidence(await materials.evidenceIds(second.ref));
  assert.equal((await materials.read(first.ref)).text,(await materials.read(second.ref)).text,'raw text and quote offsets do not change');
  assert.notEqual(current[0]!.id,old[0]!.id);assert.equal(current[1]!.id,old[1]!.id);
  assert.equal((await memories.get(saved[0]!.id)).status,'stale');assert.equal((await memories.get(saved[1]!.id)).status,'published');
  assert.equal(memoryEvidenceFingerprint(current[1]!),fingerprints[1]);
  assert.equal(memoryEvidenceFingerprint((await materials.evidence([old[0]!.id]))[0]!),fingerprints[0]);
  assert.equal((await materials.evidence([old[0]!.id]))[0]!.provenance?.document?.recordedAt,recordedAt);
  assert.equal((await materials.publish(revised,{expectedRevision:second.revision})).changed,false);
  await store.logicalBytes();
  assert.ok(await store.tableBytes('material_state')>0,'shared storage accounting includes the provenance payload');
  await store.close();store=await openTestStore(directory);materials=new MaterialStore(store);
  assert.deepEqual(await materials.evidence(current.map(record=>record.id)),current);
  await store.delete(captureId);
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM material_state WHERE kind='material_evidence_ctx'"))!.n,0,'deletion propagates to all historical contexts');
  assert.equal((await materials.evidence([...old,...current].map(record=>record.id))).length,0);
});

test('owner material API requires owner credential and serves only bounded reads',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-material-api-'));
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-fixture-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:47832,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
  const {app,store}=await buildApp(config,{agent:{configured:false,query:async()=>{throw Error('unused');},close:async()=>{}}});
  t.after(async()=>{await app.close();rmSync(directory,{recursive:true,force:true});});
  const materials=new MaterialStore(store),record=await materials.publish(draft());
  assert.equal((await app.inject(`/api/materials/${record.id}`)).statusCode,401);
  assert.equal((await app.inject('/api/materials/status')).statusCode,401);
  const headers={authorization:`Bearer ${config.privateCredential!.token}`};
  const status=await app.inject({url:'/api/materials/status',headers});
  assert.equal(status.statusCode,200);assert.equal(typeof status.json().pendingChanges,'number');
  const read=await app.inject({url:`/api/materials/${record.id}/read?offset=10&length=7`,headers});
  assert.equal(read.statusCode,200);assert.equal(read.json().text,'first m');
  assert.equal((await app.inject({url:'/api/materials',headers})).json().items[0].ref,record.ref);
  assert.equal((await app.inject({url:`/api/materials/${record.id}/read?length=12001`,headers})).statusCode,400);
  const captureId=randomUUID();
  await store.ingest({id:captureId,deviceId:'fixture-device',deviceName:'Generated device',platform:'import',source:'note',
    capturedAt:'2026-09-24T01:00:00.000Z',durationMs:0,ocrText:'Generated original for two blocks'});
  const value:MaterialDraft={...draft('fixture-source','two-block-selection'),
    members:[{id:'original',kind:'capture',ref:`capture:${captureId}`}],
    blocks:[0,1].map(index=>({id:`body-${index}`,kind:'text' as const,format:'plain',text:`Generated block ${index}`,memberIds:['original']}))};
  const current=await materials.publish(value),anchors=await materials.evidenceIds(current.ref);
  assert.equal(anchors.length,2);
  const owner=await app.inject({url:`/api/materials/${current.id}`,headers});
  assert.deepEqual(owner.json().memorySource,{status:'ready',evidenceIds:anchors},'both current blocks belong to one explicit Material selection');
  assert.equal((await app.inject(`/api/materials/${current.id}`)).statusCode,401);
  const revised=await materials.publish({...value,blocks:[value.blocks[0]!,{...value.blocks[1]!,text:'Generated revised second block'}]},
    {expectedRevision:current.revision});
  assert.deepEqual((await app.inject({url:`/api/materials/${revised.id}`,headers})).json().memorySource,
    {status:'ready',evidenceIds:await materials.evidenceIds(revised.ref)});
  assert.equal((await app.inject({url:`/api/materials/${current.id}/revisions/${current.revision}`,headers})).json().memorySource,undefined,
    'historical revisions never carry a current extraction selection');
  await store.invalidateMemoryEvidence((await materials.evidenceIds(revised.ref))[0]!);
  assert.deepEqual((await app.inject({url:`/api/materials/${revised.id}`,headers})).json().memorySource,
    {status:'waiting',evidenceIds:[]},'an invalidated current anchor must not be offered for extraction');
});

test('source invalidation permits an identical rebuild once, preserves other anchors and stays idempotent across store instances',async t=>{
  const {store,materials}=await fixture(t),ids=[randomUUID(),randomUUID()];
  for(const id of ids)await store.ingest({id,deviceId:'fixture',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-09-24T01:00:00Z',durationMs:0,ocrText:'Generated original'});
  const value:MaterialDraft={...draft(),members:ids.map((id,i)=>({id:`m${i}`,kind:'capture',ref:'capture:'+id})),
    blocks:ids.map((_,i)=>({id:`b${i}`,kind:'text',format:'plain',text:`Generated fact ${i}`,memberIds:[`m${i}`]}))};
  const first=await materials.publish(value),[changed,stable]=await materials.evidenceIds(first.ref);
  await store.invalidateMemoryEvidence(ids[0]);
  assert.equal(await materials.isCurrentEvidence(changed),false);assert.equal(await materials.isCurrentEvidence(stable),true);
  await assert.rejects(async ()=>await materials.read(first.ref),{statusCode:409});
  const reopened=new MaterialStore(store),second=await reopened.publish(value,{expectedRevision:first.revision});
  assert.notEqual(second.ref,first.ref);assert.equal(second.changed,true);
  assert.equal((await reopened.evidenceIds(second.ref))[1],stable);assert.notEqual((await reopened.evidenceIds(second.ref))[0],changed);
  assert.equal((await reopened.publish(value,{expectedRevision:second.revision})).changed,false);
  assert.equal((await new MaterialStore(store).publish(value)).ref,second.ref);
  assert.equal((await reopened.read(first.ref)).text,(await reopened.read(second.ref)).text);
  const renamed=await reopened.publish({...value,title:'New evidence context'},{expectedRevision:second.revision});
  assert.equal(await reopened.isCurrentEvidence(stable),false,'changed contextual metadata cannot silently retain an old fingerprint');
  assert.ok((await Promise.all((await reopened.evidenceIds(renamed.ref)).map(async id=>!(await reopened.evidenceIds(second.ref)).includes(id)))).every(Boolean));
  const illegal={...value,blocks:[{...value.blocks[0],evidenceIds:[ids[1]]}]};
  await assert.rejects(async ()=>await reopened.publish(illegal,{expectedRevision:renamed.revision}),{statusCode:409});
  assert.equal((await reopened.get(value.id))?.ref,renamed.ref,'invalid provenance rolls back publication');
});

test('revalidating a rebuilt long transcript remains bounded with invalidated historical anchors',async t=>{
  const {store,materials}=await fixture(t),captureId=randomUUID();
  await store.ingest({id:captureId,deviceId:'fixture',deviceName:'Generated',platform:'import',source:'note',
    capturedAt:'2026-09-24T01:00:00Z',durationMs:0,ocrText:'Generated transcript original'});
  const value:MaterialDraft={...draft('fixture-source','long-transcript'),
    members:[{id:'original',kind:'capture',ref:'capture:'+captureId}],
    blocks:Array.from({length:2000},(_,index)=>({id:'turn-'+index,kind:'text' as const,format:'plain',
      text:'Generated anonymous turn '+index,memberIds:['original']}))};
  const first=await materials.publish(value),historical=await materials.evidenceIds(first.ref);
  await store.invalidateMemoryEvidence(captureId);
  assert.equal((await materials.get(value.id))?.coverage.reason,'source_evidence_changed');
  const rebuilt=new MaterialStore(store),current=await rebuilt.publish(value,{expectedRevision:first.revision});
  const anchors=await rebuilt.evidenceIds(current.ref);
  assert.equal(anchors.length,2000);
  assert.equal(await rebuilt.isCurrentEvidence(historical[0]),false);
  assert.equal(await rebuilt.isCurrentEvidence(anchors[0]),true);
  const started=performance.now();
  // Model handoffs revalidate many anchors of this same current Material. Old
  // invalidations must not trigger a nested scan of every active transcript block.
  for(let index=0;index<100;index++)assert.equal((await rebuilt.get(current.ref))?.coverage.state,'complete');
  assert.ok(performance.now()-started<2000,'100 current transcript fences must finish within two seconds');
  await store.invalidateMemoryEvidence(anchors[0]);
  assert.equal((await rebuilt.get(current.ref))?.coverage.reason,'source_evidence_changed','indexing must preserve live revocation');
  assert.equal((await rebuilt.get(first.ref))?.revision,first.revision,'the immutable historical revision remains addressable');
});

test('normal hide fences pinned revisions immediately and permits a clean rebuild from remaining members',async t=>{
  const {store,materials}=await fixture(t),a=randomUUID(),b=randomUUID();
  for(const id of [a,b])await store.ingest({id,deviceId:'fixture-device',deviceName:'Generated device',platform:'import',source:'note',
    capturedAt:'2026-09-24T01:00:00.000Z',durationMs:0,ocrText:'Generated '+id});
  const base=draft('fixture-source','hide-dependent');
  base.members=[a,b].map(id=>({id,kind:'capture',ref:'capture:'+id}));
  base.blocks=[a,b].map(id=>({id,kind:'text',format:'plain',text:'Generated '+id,memberIds:[id]}));
  const first=await materials.publish(base),anchor=(await materials.evidenceIds(first.ref))[0]!;
  assert.ok((await materials.read(first.ref)).text.includes(a));
  await store.normalDelete(a);
  assert.equal((await materials.list({sourceId:'fixture-source'})).items.length,0);
  assert.equal(await materials.isCurrentEvidence(anchor),false);
  await assert.rejects(async ()=>await materials.read(first.ref),{statusCode:404});
  await assert.rejects(async ()=>await materials.publish(base,{expectedRevision:first.revision}),{statusCode:409});
  const rebuilt=await materials.publish({...base,members:base.members.slice(1),blocks:base.blocks.slice(1)},{expectedRevision:first.revision});
  assert.equal((await materials.read(rebuilt.ref)).text,'Generated '+b+'\n');
  await assert.rejects(async ()=>await materials.read(first.ref),{statusCode:404});
});
