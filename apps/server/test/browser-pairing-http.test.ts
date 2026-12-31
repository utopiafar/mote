import assert from 'node:assert/strict';
import test from 'node:test';
import {browserCentral} from './helpers/browser-central.js';

const sourceId='generated-browser',deviceId='generated-profile';
const device={deviceId,deviceName:'Generated Browser',platform:'other'};
const redeem='/api/connections/redeem',inventory='/api/connections';
const restricted={...device,expectedCollectorSourceId:sourceId};

test('control: existing clients can still redeem a device invitation once and a scoped collector cannot browse',async t=>{
  const {invite,client,owner}=await browserCentral(t);
  const {invitation:{code}}=await invite({deviceId,allowedSourceIds:[sourceId]});
  const grant=await client()('POST',redeem,{...device,code});
  assert.equal(grant.scope,'collector');
  const self=await client(grant.token)('GET','/api/connections/self');
  assert.equal(self.credential.deviceId,deviceId);
  assert.equal(self.capabilities.archiveRead,false);
  await client(grant.token)('GET','/api/source-items',undefined,403);
  await client()('POST',redeem,{...device,code},410);
  assert.deepEqual((await owner('GET',inventory)).items.map((c:{allowedSourceIds:string[]})=>c.allowedSourceIds),[[sourceId]]);
});

test('Browser can demand exactly one collector source before Central issues any credential',async t=>{
  const {invite,client,owner}=await browserCentral(t);
  const {invitation:{code}}=await invite({deviceId,allowedSourceIds:[sourceId]});
  const grant=await client()('POST',redeem,{...restricted,code});
  assert.equal(grant.scope,'collector');
  const [credential]=(await owner('GET',inventory)).items;
  assert.equal(credential.id,grant.credentialId);
  assert.deepEqual(credential.allowedSourceIds,[sourceId]);
  const collector=client(grant.token);
  const source={id:sourceId,deviceId,name:'Generated Browser',kind:'custom',platform:'import',initialSync:'new_only',retention:'snapshot'};
  assert.equal((await collector('POST','/api/sources',source)).id,sourceId);
  await collector('POST','/api/sources',{...source,id:'another-source'},403);
  await collector('GET',inventory,undefined,403);
  await collector('DELETE','/api/connections/'+grant.credentialId,undefined,403);
});

test('Browser refuses owner, unbounded, multiple and mismatched invitations without consuming or rotating them',async t=>{
  const {invite,client,owner}=await browserCentral(t);
  const original=await invite({deviceId,allowedSourceIds:[sourceId]});
  const first=await client()('POST',redeem,{...device,code:original.invitation.code});
  const before=await owner('GET',inventory);
  const regular=await invite({deviceId},'owner');
  for(const issued of [regular,await invite({deviceId}),await invite({deviceId,allowedSourceIds:[]}),
    await invite({deviceId,allowedSourceIds:[sourceId,'extra']}),await invite({deviceId,allowedSourceIds:['different']}),
    await invite({deviceId:'other-profile',allowedSourceIds:[sourceId]})]){
    const error=await client()('POST',redeem,{...restricted,code:issued.invitation.code},403);
    assert.equal(Object.hasOwn(error,'token'),false);
    assert.deepEqual(await owner('GET',inventory),before);
    assert.equal((await client(first.token)('GET','/api/connections/self')).credential.id,first.credentialId);
  }
  // Owner-only positive control in the test process, never sent to Chrome.
  const native=await client()('POST',redeem,{...device,platform:'macos',code:regular.invitation.code});
  assert.equal(native.scope,'owner');
});
