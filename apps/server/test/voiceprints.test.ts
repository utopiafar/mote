import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {EvidenceStore} from '../src/evidence-store.js';
import {buildMedoidFilteredPrototype,cosineSimilarity,VoiceprintService} from '../src/voiceprints.js';
import {createVoiceprintIdentityPlugin} from '../src/plugins/voiceprint-identity.js';

async function tempStore(t:test.TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-voiceprints-'));
  const store=await openTestStore(dir);
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}

/** Deterministic 64-dim orthogonal basis vectors + tiny perturbation for synthetic speaker clusters. */
function syntheticVoice(axis:number,jitter=0):number[] {
  const vec=new Array<number>(64).fill(0);
  vec[axis]=1.0;
  vec[(axis+1)%64]=jitter;
  return vec;
}

test('buildMedoidFilteredPrototype rejects phone-swap outlier samples',()=>{
  const contactA=syntheticVoice(2,0.02);
  const contactA2=syntheticVoice(2,-0.03);
  const contactA3=syntheticVoice(2,0.01);
  const phoneSwapOutlier=syntheticVoice(9,0.0); // completely different speaker
  const {prototype,keptCount}=buildMedoidFilteredPrototype([contactA,contactA2,contactA3,phoneSwapOutlier]);
  assert.equal(keptCount,3);
  assert.ok(cosineSimilarity(prototype,contactA)>0.99);
  assert.ok(cosineSimilarity(prototype,phoneSwapOutlier)<0.1);
});

test('Unsupervised owner discovery, 3s confirmation, calibrated open-set matching & 0% stranger FP',async t=>{
  const store=await tempStore(t);
  const vp=new VoiceprintService(store);
  const ownerVec=syntheticVoice(0,0.01);
  const aliceVec=syntheticVoice(5,0.01);
  const bobVec=syntheticVoice(10,0.01);
  const strangerVec=syntheticVoice(25,0.01);

  // Ingest 3 named calls across distinct phone numbers (owner appears in all 3!)
  const call1={captureId:randomUUID(),artifactId:randomUUID()};
  await vp.ingestDiarization({
    ...call1,title:'ContactAlpha(13800001001)_20260401100000.mp3',
    embeddings:[
      {speaker:0,durationMs:6000,windowCount:8,vector:ownerVec},
      {speaker:1,durationMs:5000,windowCount:7,vector:aliceVec},
    ],
  });
  const call2={captureId:randomUUID(),artifactId:randomUUID()};
  await vp.ingestDiarization({
    ...call2,title:'ContactBeta(13800001002)_20260402110000.mp3',
    embeddings:[
      {speaker:0,durationMs:4500,windowCount:6,vector:syntheticVoice(0,0.03)},
      {speaker:1,durationMs:4000,windowCount:5,vector:bobVec},
    ],
  });

  // 1. Unsupervised discovery surfaces owner candidate for one-time 3s confirmation
  const status=await vp.ownerAnchorStatus();
  assert.equal(status.state,'pending_confirmation');
  assert.ok(status.candidate);
  assert.equal(status.candidate.distinctPhones,2);
  assert.equal(status.candidate.speakerLabel,'SPEAKER_0');

  // 2. Owner confirms the 3s clip once -> establishes global owner anchor
  const confirmed=await vp.confirmOwnerAnchor({
    captureId:status.candidate.captureId,
    artifactId:status.candidate.artifactId,
    speakerLabel:status.candidate.speakerLabel,
    name:'我',
  });
  assert.equal(confirmed.ownerProfile.role,'owner');
  assert.equal(confirmed.ownerProfile.confirmed,true);
  assert.equal(confirmed.attributedCalls,2);
  assert.equal((await vp.ownerAnchorStatus()).state,'confirmed');

  // Re-ingest a fresh call with ContactAlpha so ContactAlpha's prototype enrolls cleanly after owner anchor is set
  const call3={captureId:randomUUID(),artifactId:randomUUID()};
  const attrs3=await vp.ingestDiarization({
    ...call3,title:'ContactAlpha(13800001001)_20260403120000.mp3',
    embeddings:[
      {speaker:0,durationMs:5000,windowCount:6,vector:ownerVec},
      {speaker:1,durationMs:5000,windowCount:6,vector:aliceVec},
    ],
  });
  assert.ok(attrs3.some(a=>a.speakerLabel==='SPEAKER_0'&&a.role==='owner'));
  assert.ok(attrs3.some(a=>a.speakerLabel==='SPEAKER_1'&&a.name==='ContactAlpha'));

  // 3. Unknown number where ContactAlpha actually speaks -> open-set match (>=0.72 + margin >=0.10) succeeds!
  const unknownCall={captureId:randomUUID(),artifactId:randomUUID()};
  const unknownAttrs=await vp.ingestDiarization({
    ...unknownCall,title:'13900009999_20260404130000.mp3',
    embeddings:[
      {speaker:0,durationMs:4000,windowCount:5,vector:ownerVec},
      {speaker:1,durationMs:4500,windowCount:6,vector:syntheticVoice(5,-0.02)},
    ],
  });
  assert.ok(unknownAttrs.some(a=>a.speakerLabel==='SPEAKER_1'&&a.name==='ContactAlpha'&&a.matchBasis==='open_set_voiceprint'));

  // 4. Unknown number with true stranger -> MUST NOT false-positive!
  const strangerCall={captureId:randomUUID(),artifactId:randomUUID()};
  const strangerAttrs=await vp.ingestDiarization({
    ...strangerCall,title:'13900008888_20260404140000.mp3',
    embeddings:[
      {speaker:0,durationMs:4000,windowCount:5,vector:ownerVec},
      {speaker:1,durationMs:4500,windowCount:6,vector:strangerVec},
    ],
  });
  assert.ok(strangerAttrs.some(a=>a.speakerLabel==='SPEAKER_0'&&a.role==='owner'));
  assert.equal(strangerAttrs.some(a=>a.speakerLabel==='SPEAKER_1'),false);

  // 5. One-click privacy wipe removes all profiles and samples
  const wiped=await vp.wipeAll();
  assert.ok(wiped.deletedProfiles>=2);
  assert.ok(wiped.deletedSamples>=8);
  assert.equal((await vp.listProfiles()).length,0);
  assert.equal((await vp.ownerAnchorStatus()).state,'insufficient_data');
});

test('Owner-dominant named call before owner confirmation never enrolls owner as contact, then backfills cleanly on confirm',async t=>{
  const store=await tempStore(t);
  const vp=new VoiceprintService(store);
  const ownerVec=syntheticVoice(0,0.01);
  const contactVec=syntheticVoice(12,0.01);

  // First two named calls where owner spoke MUCH longer than the contact, BEFORE owner anchor is confirmed!
  await vp.ingestDiarization({
    captureId:randomUUID(),artifactId:randomUUID(),
    title:'ContactGamma(13800002001)_20260401100000.mp3',
    embeddings:[
      {speaker:0,durationMs:18000,windowCount:16,vector:ownerVec},
      {speaker:1,durationMs:4000,windowCount:5,vector:contactVec},
    ],
  });
  await vp.ingestDiarization({
    captureId:randomUUID(),artifactId:randomUUID(),
    title:'ContactDelta(13800002002)_20260402100000.mp3',
    embeddings:[
      {speaker:0,durationMs:15000,windowCount:14,vector:syntheticVoice(0,0.02)},
      {speaker:1,durationMs:3500,windowCount:4,vector:syntheticVoice(18,0.01)},
    ],
  });

  // Zero contacts may be enrolled before owner confirmation (preventing owner->contact poisoning)
  assert.equal((await vp.listProfiles()).length,0);

  // Confirm owner anchor -> backfills ContactGamma & ContactDelta strictly with non-owner vectors
  const status=await vp.ownerAnchorStatus();
  assert.equal(status.state,'pending_confirmation');
  assert.ok(status.candidate);
  await vp.confirmOwnerAnchor({
    captureId:status.candidate.captureId,
    artifactId:status.candidate.artifactId,
    speakerLabel:status.candidate.speakerLabel,
    name:'Owner',
  });

  const profiles=await vp.listProfiles();
  assert.ok(profiles.some(p=>p.role==='owner'&&p.confirmed));
  assert.ok(profiles.some(p=>p.role==='contact'&&p.name==='ContactGamma'));

  // Verify on a fresh unknown call: owner voice is Owner, contact voice is ContactGamma (never reversed!)
  const attrs=await vp.ingestDiarization({
    captureId:randomUUID(),artifactId:randomUUID(),
    title:'13900007777_20260405100000.mp3',
    embeddings:[
      {speaker:0,durationMs:6000,windowCount:6,vector:ownerVec},
      {speaker:1,durationMs:5000,windowCount:5,vector:contactVec},
    ],
  });
  assert.ok(attrs.some(a=>a.speakerLabel==='SPEAKER_0'&&a.role==='owner'));
  assert.ok(attrs.some(a=>a.speakerLabel==='SPEAKER_1'&&a.name==='ContactGamma'));

  // Verify unified Cordis MotePluginRegistration lifecycle toggles port state cleanly
  const {Context}=await import('@deepseek-ai/cordis');
  const plugin=createVoiceprintIdentityPlugin(vp);
  assert.equal((await plugin.port.state()).enabled,true);
  const ctx=new Context();
  const fiber=ctx.plugin(plugin.cordisPlugin as any,{configuration:{},onReconfigure:()=>{}});
  await fiber;
  assert.equal((await plugin.port.state()).enabled,true);
  await fiber.dispose();
  assert.equal((await plugin.port.state()).enabled,false);
});
