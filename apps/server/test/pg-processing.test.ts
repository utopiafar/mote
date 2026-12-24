import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {transcriptSchema} from '@mote/shared';
import {EvidenceStore,sha256} from '../src/evidence-store.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {FileObservationReader} from '../src/file-observations.js';
import {browseFilePreviewMetadata} from '../src/file-evidence.js';
import {ImageInputRegistry,installImageInputs} from '../src/image-inputs.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-processing-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  const sources=new SourceStore(store),files=new FileStore(store,sources);
  t.after(async()=>{await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  return {store,sources,files};
}

test('file observations, extracted bodies and browse previews stop disclosing a paused source',async t=>{
  const {files,sources,store}=await setup(t);
  const item={externalId:'generated-read',title:'Generated',kind:'file' as const,observedAt:'2026-02-01T00:00:00.000Z',deleted:false};
  const transcript=transcriptSchema.parse({durationMs:1000,coverage:'full',segments:[{startMs:0,endMs:1000,text:'Generated file'}]});
  const {id}=await files.transcriptRevision('generated',item,'raw',transcript,()=>{});
  const reader=new EvidenceReader(store,sources,files),observations=new FileObservationReader(reader);
  const input={captureId:id,scope:{kind:'all' as const}};
  assert.equal((await observations.read(input)).current.captureId,id);
  assert.equal((await observations.readBody(input)).items[0]?.text,'Generated file');
  assert.equal((await browseFilePreviewMetadata(files,reader,[id])).get(id)?.captureId,id);
  await sources.update('generated',{enabled:false});
  await assert.rejects(observations.readBody(input),{statusCode:404});
  assert.equal((await browseFilePreviewMetadata(files,reader,[id])).size,0);
});

test('capture image input adapters recheck the original when deferred bytes are opened',async t=>{
  const {store,files}=await setup(t);
  const registry=new ImageInputRegistry(),dispose=installImageInputs(store,files,registry);
  t.after(dispose);
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  const {id}=await store.ingest({id:randomUUID(),deviceId:'generated',deviceName:'Generated',capturedAt:'2026-09-20T12:00:00Z',
    ocrText:'',platform:'android',source:'screen',appId:'generated.app',appName:'Generated',
    durationMs:1000,ocr:{status:'pending'},imageBase64:png,imageMime:'image/png'});
  const row={capture_id:id,adapter:'mote.capture-image',source_id:'generated',hash:sha256(Buffer.from(png,'base64')),mime:'image/png',revision:'1',
    override_id:null,app_id:'generated.app',platform:'android',screen_mode:null,auto_eligible:1,generation:1,policy_json:null,created_at:0,understanding_enabled:0,reuse_allowed:0,semantic_withdrawn:0};
  const adapter=registry.get(row.adapter)!;
  const original=await adapter.resolve(row);
  assert.ok(original);
  const bytes=async()=>{const chunks:Buffer[]=[];for await(const chunk of original.read())chunks.push(chunk);return Buffer.concat(chunks);};
  assert.equal((await bytes()).toString('base64'),png);
  await store.forget(id);
  await assert.rejects(bytes());
  assert.equal(await adapter.resolve(row),undefined);
});
