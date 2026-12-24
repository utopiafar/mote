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
