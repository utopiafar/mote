import assert from 'node:assert/strict';
import test from 'node:test';
import {browserCentral} from './helpers/browser-central.js';
import {connectBrowser,historyScope,reading} from './helpers/browser-collector.js';

const history='/api/browser/history',forget=history+'/forget';
const first='https://reader.example.invalid',second='https://reader.example.invalid:8443';

test('Browser-bound invitations reject downgrade and collectors have no general capture, source control or history privileges',async t=>{
  const host=await browserCentral(t),{owner}=host;
  const {collector,source,sourceId,credentialId,put}=await connectBrowser(host);
  const [{id,browser,allowedSourceIds}]=(await owner('GET','/api/connections')).items;
  assert.equal(id,credentialId);
  assert.equal(browser,true);
  assert.deepEqual(allowedSourceIds,[sourceId]);
  await collector('GET',history,undefined,403);
  await collector('POST',forget,{},403);
  await collector('POST','/api/notes',{text:'generated'},403);
  await collector('PATCH','/api/sources/'+sourceId,{enabled:false},403);
  await collector('POST','/api/sources',{...source,initialSync:'all'},403);
  const item=reading('v1',first+'/1','Optics reading');
  await put({...item,providerMeta:undefined},403);
  const receipt=await put(item);
  assert.equal((await put(item)).duplicate,true);
  await collector('GET','/api/capture-browser/'+receipt.id,undefined,403);
  assert.equal((await collector('POST','/api/login/logout')).revoked,true);
  await collector('GET','/api/connections/self',undefined,401);
  assert.equal((await owner('GET','/api/capture-browser/'+receipt.id)).ocrText,item.text);
});

test('deletion checks the exact owner preview, forgets every selected revision and fences a delayed replay while preserving another port and profile',async t=>{
  const host=await browserCentral(t),{owner}=host;
  const {put,sourceId}=await connectBrowser(host);
  const peer=await connectBrowser(host,'peer');
  const item=reading('feature',first+'/spectra','Spectral prism',new Date(Date.now()-5000).toISOString());
  const original=await put(item);
  const keep=await put(reading('another-port',second+'/spectra','Other prism'));
  const other=await peer.put(item);
  const stale=await historyScope(owner,sourceId,first);
  assert.equal(stale.count,1);
  const edited={...item,text:'Edited spectral prism',revision:'r2',observedAt:new Date().toISOString()};
  const update=await put(edited);
  await owner('POST',forget,stale.selection,409);
  const before=await historyScope(owner,sourceId,first);
  assert.equal(before.count,2);
  assert.equal((await historyScope(owner,sourceId,null)).count,3);
  await owner('POST',forget,{...before.selection,origin:null},409);
  await owner('POST',forget,{...before.selection,sourceId:peer.sourceId},409);
  await owner('PATCH','/api/sources/'+sourceId,{enabled:false});
  assert.equal((await owner('POST',forget,before.selection)).removed,2);
  await owner('PATCH','/api/sources/'+sourceId,{enabled:true});
  assert.equal((await historyScope(owner,sourceId,null)).count,1);
  for(const removed of [original,update])await owner('GET','/api/capture-browser/'+removed.id,undefined,404);
  for(const retained of [keep,other])await owner('GET','/api/capture-browser/'+retained.id);
  await put(edited,410);
  assert.equal((await historyScope(owner,sourceId,null)).count,1);
  assert.equal((await put(reading('new-visit',first+'/next','New authorized visit'))).duplicate,false);
});
