import {join} from 'node:path';
import {ConfigService} from '../src/config-service.js';
import {registerBuiltinDomains} from '../src/config.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-audio-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}
import {VoiceprintService} from '../src/voiceprints.js';
import {createVoiceprintIdentityPlugin} from '../src/plugins/voiceprint-identity.js';
test('voiceprint attribution, confirmation and wipe use transactional generated samples',async t=>{
  const store=await setup(t),service=new VoiceprintService(store);
  const plugin=createVoiceprintIdentityPlugin(service);
  const captureId=randomUUID(),artifactId=randomUUID(),identity={captureId,artifactId,speakerLabel:'SPEAKER_0'};
  const input={captureId,artifactId,title:'generated',embeddings:[{speaker:0,durationMs:4000,windowCount:1,vector:[1,...Array<number>(255).fill(0)]}]};
  await service.setEnabled(false);
  assert.deepEqual(await service.ingestDiarization(input),[]);
  await assert.rejects(service.confirmOwnerAnchor(identity),/sample/i);
  await service.setEnabled(true);
  await Promise.all([service.ingestDiarization(input),service.ingestDiarization(input)]);
  const [left,right]=await Promise.all([service.confirmOwnerAnchor(identity),service.confirmOwnerAnchor(identity)]);
  assert.equal(left.ownerProfile.id,right.ownerProfile.id);
  assert.equal(left.ownerProfile.confirmed,true);
  assert.deepEqual(await plugin.port.state(),{enabled:true,profiles:1,ownerState:'confirmed'});
  assert.equal((await service.getCallAttributions(captureId))[0].profileId,left.ownerProfile.id);
  await assert.rejects(store.db.transaction(async()=>{await service.wipeAll();throw Error('abort wipe');}),/abort wipe/);
  assert.equal((await service.listProfiles()).length,1);
  assert.deepEqual(await service.wipeAll(),{deletedSamples:1,deletedProfiles:1});
  assert.deepEqual(await service.getCallAttributions(captureId),[]);
  assert.equal((await service.ownerAnchorStatus()).state,'insufficient_data');
});

import {HotwordService,registerBuiltinHotwordProviders} from '../src/hotwords.js';
import {createAuxiliaryAsrPlugin} from '../src/plugins/auxiliary-asr.js';
import {TranscriptRefinementService} from '../src/transcript-refinement.js';

test('hotword admission protects authoritative terms and their aliases across racing edits',async t=>{
  const store=await setup(t),service=new HotwordService(store);
  const dispose=registerBuiltinHotwordProviders(service.registry,store);
  for(const provider of service.registry.list())assert.deepEqual(await provider.collect(),[]);
  dispose();
  await Promise.all([
    service.upsert({term:'林墨',tier:'T1',source:'owner-manual'}),
    service.upsert({term:'林末',tier:'T3',source:'generated'}),
  ]);
  const [entry]=await service.list({tier:'T1'});
  assert.equal(entry.term,'林墨');
  assert.deepEqual(entry.aliases,['林末']);
  assert.equal((await service.list()).length,1);
  assert.equal((await service.spotInTranscript('林末'))[0].canonicalTerm,'林墨');
  assert.deepEqual(await service.selectForRecording({title:''}),['林墨']);
  await assert.rejects(store.db.transaction(async()=>{
    await service.remove(entry.id);
    throw Error('receipt');
  }),/receipt/);
  assert.deepEqual(await service.list(),[entry]);
  await service.setEnabled(entry.id,false);
  assert.deepEqual(await service.list({enabledOnly:true}),[]);
  assert.deepEqual(await service.selectForRecording({title:''}),[]);
});

test('auxiliary audio settings persist and a mid-read disable prevents transmission',async t=>{
  const store=await setup(t);
  const config=new ConfigService({path:join(store.directory,'mote.yaml'),initialDocument:{version:1,revision:0}});
  registerBuiltinDomains(config);
  await config.initialize();
  t.after(()=>config.close());
  let calls=0;
  const {port}=createAuxiliaryAsrPlugin(config,{fetchImpl:async()=>{calls++;return new Response('{"text":"unexpected"}');}});
  await port.configure({enabled:true,engine:'generated'});
  const reopened=new ConfigService({path:config.path});
  registerBuiltinDomains(reopened);
  await reopened.initialize();
  t.after(()=>reopened.close());
  assert.equal((await createAuxiliaryAsrPlugin(reopened).port.state()).engine,'generated');
  const signal=new AbortController().signal;
  const result=await port.transcribe({sizeBytes:4,mimeType:'audio/wav',signal,readOriginal:async function*(){
    yield Buffer.from('test');
    await port.configure({enabled:false});
  }});
  assert.equal(result,null);
  assert.equal(calls,0);
  const refinement=new TranscriptRefinementService(store);
  await refinement.setMode('off');
  assert.equal(await new TranscriptRefinementService(store).mode(),'off');
});
