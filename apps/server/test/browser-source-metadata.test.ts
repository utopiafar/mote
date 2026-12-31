import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {canonicalIngestEnvelopeSchema,sourceItemSchema} from '@mote/shared';
import {CaptureRawReader,captureRawRef} from '../src/capture-raw-reader.js';
import {ContextReadService} from '../src/context-read-service.js';
import {assertExternalCaptures} from '../src/capture-admission.js';
import {captureToIngestEnvelope,sourceItemToIngestEnvelope} from '../src/ingest-adapters.js';
import {IngestPipeline} from '../src/ingest-pipeline.js';
import {MaterialOrganizerRuntime} from '../src/material-organizers.js';
import {MaterialStore} from '../src/materials.js';
import {MemoryInputAuthorization} from '../src/memory-input-authorization.js';
import {SourceStore} from '../src/sources.js';
import {openTestStore} from './helpers/pg-test-harness.js';

const source={id:'browser-generated',deviceId:'fixture-profile',kind:'custom',name:'Generated',platform:'import',initialSync:'new_only'};
const item=sourceItemSchema.parse({
  externalId:'m-1',revision:'r1',observedAt:'2026-10-10T12:00:00Z',kind:'message',layer:'snapshot',
  text:'  Exact text\n\n  下一行\n',uri:'https://chat.example.invalid/t/4',title:'Synthetic thread',
  document:{contentRole:'transcript'},
  providerMeta:{browser:{version:1,kind:'message',role:'user',sessionId:'s-4',turnId:'t-1',order:1,final:true}},
});

async function vault(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-source-metadata-')),store=await openTestStore(dir);
  let enabled=false;
  const grants=new MemoryInputAuthorization(store,()=>enabled);
  const sources=new SourceStore(store,undefined,grants);
  const context=new ContextReadService(store.db,{isBackgroundAuthorized:()=>enabled});
  const raw=new CaptureRawReader(store,{
    mayReadSource:id=>id===source.id,mayReadGroup:id=>id===source.id,mayListKind:()=>false,
  });
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return {store,sources,context,raw,grants,enable:()=>{enabled=true;}};
}

test('Browser metadata survives version checks and current reads without declaring authorship or renewing a denied grant',async t=>{
  const {sources,context,raw,store,grants,enable}=await vault(t);
  await sources.register(source);
  const materials=new MaterialStore(store),organizer=new MaterialOrganizerRuntime(store,materials);
  try{
    await organizer.initialize();
    const first=await sources.upsert(source.id,item);
    const ref=captureRawRef(first.id);
    const snapshot=await raw.snapshotForItem(source.id,item.externalId);
    assert.equal(snapshot?.ref,ref);
    assert.deepEqual(snapshot?.item.providerMeta,item.providerMeta);
    assert.equal(snapshot?.item.text,item.text);
    assert.ok(snapshot);
    assert.throws(()=>assertExternalCaptures([snapshot.capture],true),{statusCode:400});
    const fromCapture=canonicalIngestEnvelopeSchema.parse(captureToIngestEnvelope(snapshot.capture,first.id));
    assert.deepEqual(fromCapture.providerMeta,item.providerMeta);
    assert.equal(fromCapture.text,item.text);
    const canonical=await context.getById(first.id);
    assert.deepEqual(canonical?.providerMeta,item.providerMeta);
    assert.equal(canonical?.bodyText,item.text);
    assert.equal(canonical?.ownerRole,'unknown');
    assert.deepEqual(canonical?.participants,[]);
    assert.equal(await context.getById(first.id,{mode:'background'}),undefined);
    const envelope=canonicalIngestEnvelopeSchema.parse(sourceItemToIngestEnvelope(source,item,first.id));
    assert.equal(envelope.modality,canonical?.modality);
    assert.equal(envelope.sourceKind,canonical?.sourceKind);
    assert.equal(fromCapture.sourceKind,canonical?.sourceKind);
    assert.equal(envelope.text,item.text);
    assert.deepEqual(envelope.providerMeta,canonical?.providerMeta);
    await organizer.tick();
    const [material]=(await materials.list({sourceId:source.id})).items;
    const page=await materials.read(material.ref);
    const body=page.spans.find(span=>span.blockId==='source-record');
    assert.equal(body?.locator?.observedRole,'user');
    assert.equal(body?.locator?.roleBasis,'unverified_page_label');
    assert.equal(body?.attributionContext.ownerRelation,'unknown');
    assert.ok(!page.text.includes('sessionId'));
    enable();
    assert.equal((await sources.upsert(source.id,item)).duplicate,true);
    assert.deepEqual((await grants.list(source.id,first.id)).map(value=>value.authorized),[false]);
    await sources.update(source.id,{retention:'reference'});
    assert.equal((await raw.read(ref,{offset:0,length:128})).status,'unavailable');
    assert.equal(await context.getById(first.id),undefined);
    await sources.update(source.id,{retention:'snapshot'});
    assert.equal((await raw.read(ref,{offset:0,length:128})).status,'available');
    await sources.update(source.id,{enabled:false});
    assert.equal(await raw.snapshotForItem(source.id,item.externalId),undefined);
    assert.equal(await context.getById(first.id),undefined);
  }finally{await organizer.close();}
});

test('A page title resembling an audio recording never establishes a speaker in the canonical pipeline',async t=>{
  const {sources,store,context}=await vault(t);
  await sources.register(source);
  await sources.register({...source,id:'mac-generated',platform:'macos'});
  await assert.rejects(sources.upsert('mac-generated',item),{statusCode:409});
  const pipeline=new IngestPipeline(store.db);
  const input=sourceItemToIngestEnvelope(source,{...item,title:'10086_20260501143022.m4a'},'11111111-1111-4111-8111-111111111111');
  const result=await pipeline.ingest(input);
  assert.equal(result.ownerRole,'unknown');
  const record=await context.getById(result.id);
  assert.deepEqual(record?.participants,[]);
  assert.equal(record?.bodyText,item.text);
  assert.deepEqual(record?.providerMeta,item.providerMeta);
  assert.equal((await pipeline.ingest(input)).deduplicated,true);
});

test('Portable restore verifies Browser and other provider fields, preserving all revisions under a paused source',async t=>{
  const current=await vault(t),mirror=await vault(t);
  await current.sources.register(source);
  const first=await current.sources.upsert(source.id,item);
  const next=await current.sources.upsert(source.id,{...item,revision:'r2',text:'Changed text',observedAt:'2026-10-10T12:01:00Z'});
  const generic={externalId:'other',revision:'1',observedAt:item.observedAt,kind:'event',layer:'original',
    text:'Generated event',providerMeta:{iCalUID:'generated-id',optional:[1,true,null]}};
  const other=await current.sources.upsert(source.id,generic);
  const archive=await current.store.exportArchive(1_000_000);
  const changed=structuredClone(archive);
  const entry=changed.captures.find(value=>value.id===first.id)!;
  assert.deepEqual(entry.provenance?.providerMeta,item.providerMeta);
  delete entry.provenance!.providerMeta;
  await assert.rejects(mirror.store.importArchive(changed),/Source revision checksum mismatch/);
  assert.deepEqual(await mirror.sources.listSources(),[]);
  await mirror.store.importArchive(archive);
  assert.equal((await mirror.sources.getSource(source.id)).enabled,false);
  assert.equal(await mirror.context.getById(next.id),undefined);
  await mirror.sources.update(source.id,{enabled:true});
  const history=await mirror.sources.history(source.id,item.externalId);
  assert.deepEqual(history.map(x=>x.captureId),[next.id,first.id]);
  assert.deepEqual(history.map(x=>x.providerMeta),[item.providerMeta,item.providerMeta]);
  assert.equal((await mirror.sources.upsert(source.id,item)).duplicate,true);
  assert.equal((await mirror.sources.getItem(source.id,item.externalId))?.captureId,next.id);
  assert.deepEqual((await mirror.context.getById(other.id))?.providerMeta,generic.providerMeta);
  assert.deepEqual((await mirror.raw.snapshotForItem(source.id,'other'))?.item.providerMeta,generic.providerMeta);
});

test('A historical receipt missing its provider metadata cannot acknowledge a replay or authorize reconstruction',async t=>{
  const {store,sources,raw}=await vault(t);
  await sources.register(source);
  const {id}=await sources.upsert(source.id,item);
  // Reproduce the pre-fix stored shape in this disposable database only.
  await store.db.run("UPDATE items SET payload_json=payload_json #- '{provenance,providerMeta}', provider_meta_json='{}' WHERE id=$1",[id]);
  assert.equal(await raw.refForItem(source.id,item.externalId),undefined);
  await assert.rejects(sources.upsert(source.id,item),{statusCode:409});
  assert.equal((await sources.getItem(source.id,item.externalId))?.text,item.text);
  assert.equal((await sources.getItem(source.id,item.externalId))?.providerMeta,undefined);
});
