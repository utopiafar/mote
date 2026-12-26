import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {OwnerIdentityService} from '../src/owner-identity.js';

const token='generated-owner-identity-token';
const headers={authorization:'Bearer '+token};

async function createNode(t:import('node:test').TestContext){
  const dir=mkdtempSync(join(tmpdir(),'mote-owner-id-'));
  const config:ConfigurationPlatformOptions={
    path:join(dir,'mote.yaml'),
    privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{
      version:1,revision:0,
      storage:{dataDir:dir,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},
      models:{
        deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''},
      },
      diagnostics:{level:'silent'},
    },
  };
  const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('Unexpected model call');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
  return node;
}

test('OwnerIdentityService infers accounts & frequent call contacts, confirms, resolves call context, and revokes cleanly',async t=>{
  const node=await createNode(t);
  const {store,featureServices}=node;
  const service=featureServices.ownerIdentity;

  // Register a source with ownerAccount name and ingest two recurring call recordings.
  await node.sources.register({
    id:'src-feishu-test',
    name:'Feishu Recordings',
    kind:'feishu.recordings',
    deviceId:'src-feishu-test',
    platform:'import',
    retention:'archive',
  });
  await node.sources.updateOwnerAccount('src-feishu-test',{provider:'feishu',name:'林舟'});
  for(const ts of ['20261210100000','20261211110000']){
    await store.ingest({
      id:randomUUID(),deviceId:'dev-phone',deviceName:'Phone',platform:'import',source:'note',
      capturedAt:'2026-12-12T08:00:00Z',durationMs:0,
      windowTitle:`陈明(13900139000)_${ts}.mp3`,
      ocrText:'Generated call transcript text',
    });
  }

  const initial=await service.view();
  assert.equal(initial.profile.confirmed,false);
  assert.equal(initial.inference.canonicalName,'林舟');
  assert.ok(initial.inference.knownPeople.some(person=>person.name==='陈明'));

  // Confirm via HTTP route with an alias and contact alias.
  const confirmRes=await node.app.inject({
    method:'POST',
    url:'/api/owner-identity/confirm',
    headers,
    payload:{
      canonicalName:'林舟',
      aliases:['林周'],
      knownPeople:[{id:'p-1',name:'陈明',aliases:['陈铭'],phoneNumbers:['13900139000'],relation:'同事'}],
    },
  });
  assert.equal(confirmRes.statusCode,200,confirmRes.body);
  const confirmed=confirmRes.json().profile;
  assert.equal(confirmed.confirmed,true);
  assert.equal(confirmed.canonicalName,'林舟');

  assert.equal(service.matchesOwnerName('林舟'),true);
  assert.equal(service.matchesOwnerName('林周'),true);
  assert.equal(service.matchesOwnerName('陌生人'),false);

  const known=service.findKnownPerson('陈铭');
  assert.equal(known?.name,'陈明');
  assert.equal(known?.relation,'同事');

  const callCtx=service.resolveCallContext('陈明(13900139000)_20261212100000.mp3');
  assert.ok(callCtx);
  assert.equal(callCtx.isCallRecording,true);
  assert.equal(callCtx.ownerAlwaysPresent,true);
  assert.equal(callCtx.knownPersonName,'陈明');
  assert.equal(callCtx.knownPersonRelation,'同事');

  // Revoke confirmation cleanly disables confirmed rules without deleting saved draft names.
  const revokeRes=await node.app.inject({method:'POST',url:'/api/owner-identity/revoke',headers,payload:{}});
  assert.equal(revokeRes.statusCode,200,revokeRes.body);
  assert.equal(revokeRes.json().profile.confirmed,false);
  assert.equal(service.attributionSnapshot(),undefined);
  assert.equal(service.resolveCallContext('陈明(13900139000)_20261212100000.mp3')?.ownerAlwaysPresent,false);
  // Persists across fresh instance construction.
  const reloaded=new OwnerIdentityService(store);
  await reloaded.initialize();
  assert.equal(reloaded.get().canonicalName,'林舟');
  assert.equal(reloaded.get().confirmed,false);
});

test('OwnerIdentityService keeps attributionVersion and attributionSnapshot stable when only non-semantic profile fields change',async t=>{
  const node=await createNode(t);
  const service=node.featureServices.ownerIdentity;
  await service.update({canonicalName:'林舟',aliases:['阿舟'],confirmed:true});
  const firstProfile=service.get();
  const firstSnapshot=service.attributionSnapshot()!;
  assert.ok(firstSnapshot);
  assert.equal(firstProfile.attributionVersion,1);
  assert.equal(firstSnapshot.version,1);

  // Adding knownPeople, phoneNumbers, or call/voiceprint rules bumps profile.version/fingerprint/epoch,
  // but must NOT churn attributionVersion or attributionSnapshot().
  const firstEpoch=service.epoch();
  await service.update({
    phoneNumbers:['13800138000'],
    knownPeople:[{id:'p-1',name:'陈明',aliases:[],phoneNumbers:['13900139000'],relation:'同事'}],
    rules:{callRecordingOwnerAlwaysPresent:false,autoEnrollVoiceprint:false},
  });
  const afterContact=service.get();
  assert.equal(afterContact.version,firstProfile.version+1);
  assert.notEqual(afterContact.fingerprint,firstProfile.fingerprint);
  assert.notEqual(service.epoch(),firstEpoch);
  assert.equal(afterContact.attributionVersion,1);
  assert.deepEqual(service.attributionSnapshot(),firstSnapshot);

  // Changing canonicalName bumps attributionVersion and snapshot fingerprint.
  await service.update({canonicalName:'林舟2'});
  const afterRename=service.get();
  const renameSnapshot=service.attributionSnapshot()!;
  assert.equal(afterRename.attributionVersion,2);
  assert.equal(renameSnapshot.version,2);
  assert.notEqual(renameSnapshot.fingerprint,firstSnapshot.fingerprint);

  // Revoke and re-confirm with the exact same name bumps attributionVersion (ABA-safe).
  await service.revoke();
  assert.equal(service.get().attributionVersion,3);
  await service.update({confirmed:true});
  const reconfirmed=service.get();
  assert.equal(reconfirmed.attributionVersion,4);
  assert.equal(service.attributionSnapshot()?.version,4);
  assert.notEqual(service.attributionSnapshot()?.fingerprint,renameSnapshot.fingerprint);
});
