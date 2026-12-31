import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {parseConnectionInvitation,type SourceItem,type SourceItemRecord} from '@mote/shared';
import {buildApp} from '../src/app.js';
import {testDatabaseUrl} from './helpers/pg-test-harness.js';

const deviceId='generated-browser-profile',sourceId='generated-browser-source';
const source={id:sourceId,deviceId,name:'Generated Browser',kind:'custom',platform:'import',initialSync:'new_only',retention:'snapshot'};
const itemsPath=`/api/sources/${sourceId}/items`;
const browsePath=`/api/library/browse?sourceId=${sourceId}`;

// Start at the collector's wire boundary. The only page data here is a synthetic
// observation made after pairing. No browser, site, or live model is involved.
async function fixture(t:TestContext){
  const dataDir=await mkdtemp(join(tmpdir(),'mote-browser-source-')),token=randomUUID();
  let central:Awaited<ReturnType<typeof buildApp>>|undefined,modelCalls=0;
  t.after(async()=>{
    try{await central?.app.close();}finally{await rm(dataDir,{recursive:true,force:true});}
    assert.equal(modelCalls,0,'Collector pairing grants no model authorization');
  });
  central=await buildApp({
    path:join(dataDir,'mote.yaml'),privateCredential:{token,tokenPath:join(dataDir,'owner-token')},
    initialDocument:{
      version:1,revision:0,storage:{dataDir,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
      models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''}},
    },
  },{
    databaseUrl:await testDatabaseUrl(dataDir),backgroundWorker:false,
    agent:{configured:false,query:async()=>{modelCalls++;throw Error('Unexpected model call');},close:async()=>{}},
  });
  const serverUrl=await central.app.listen({host:'127.0.0.1',port:0});
  const client=(bearer?:string)=>async(method:string,path:string,body?:unknown,status=200)=>{
    const response=await fetch(serverUrl+path,{
      method,redirect:'error',signal:t.signal,
      headers:{...(bearer?{authorization:'Bearer '+bearer}:{}),
        ...(body===undefined?{}:{'content-type':'application/json'}),'x-mote-ingress-version':'2'},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    const text=await response.text();
    assert.equal(response.status,status,`${method} ${path} returned ${response.status}`);
    return text?JSON.parse(text):undefined;
  };
  const owner=client(token);
  const issued=await owner('POST','/api/connections/collector-invitations',{
    serverUrl,label:source.name,deviceId,allowedSourceIds:[sourceId],
  });
  assert.equal(issued.scope,'collector');
  const invitation=parseConnectionInvitation(issued.uri);
  assert.equal(invitation.serverUrl,serverUrl);
  const grant=await client()('POST','/api/connections/redeem',{
    code:invitation.code,deviceId,deviceName:source.name,platform:'other',
  });
  assert.equal(grant.scope,'collector');
  assert.equal(grant.serverUrl,serverUrl);
  const collector=client(grant.token);
  const self=await collector('GET','/api/connections/self');
  assert.equal(self.credential.id,grant.credentialId);
  assert.equal(self.credential.scope,'collector');
  assert.equal(self.credential.deviceId,deviceId);
  assert.deepEqual(self.capabilities,{ingest:true,ingressVersion:2,ownSources:true,archiveRead:false});
  const registered=await collector('POST','/api/sources',source);
  assert.equal(registered.id,sourceId);
  assert.equal(registered.initialSync,'new_only');

  async function receive(item:SourceItem){
    const first=await collector('PUT',itemsPath,item);
    assert.match(first.id,/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
    const receipt={version:2,kind:'source-item',state:'received',id:first.id,sourceId,
      externalId:item.externalId,revision:item.revision,duplicate:false};
    assert.deepEqual(first.receipt,receipt);
    const replay=await collector('PUT',itemsPath,item);
    assert.deepEqual(replay.receipt,{...receipt,duplicate:true});
    return first.id as string;
  }
  return {owner,collector,receive,credentialId:grant.credentialId,organizer:central.materialOrganizer};
}

function article():SourceItem{
  return {externalId:'visit-17',revision:'r1',observedAt:new Date().toISOString(),kind:'event',layer:'snapshot',
    uri:'https://reader.example.invalid/articles/17',title:'Generated telescope article',
    text:'A visible excerpt about the Oriole mirror.',deleted:false};
}

test('control for collector scope, owner-only archive access and revocation without history deletion',async t=>{
  const {owner,collector,credentialId,receive}=await fixture(t);
  await collector('POST','/api/sources',{...source,id:'ungranted'},403);
  await collector('POST','/api/sources',{...source,platform:'macos'},403);
  const item=article(),id=await receive(item);
  await collector('GET',itemsPath,undefined,403);
  await collector('GET',browsePath,undefined,403);
  await collector('GET','/api/capture-browser/'+id,undefined,403);
  await collector('DELETE','/api/captures/'+id,undefined,403);
  await owner('DELETE','/api/connections/'+credentialId);
  await collector('PUT',itemsPath,{...item,externalId:'later-visit'},401);
  const archive=await owner('GET',itemsPath);
  assert.deepEqual(archive.items.map((row:SourceItemRecord)=>row.captureId),[id]);
  assert.equal(archive.items[0].text,item.text);
});

test('Browser messages retain distinct authors and turn order on owner readback even with identical text and reversed delivery',async t=>{
  const {owner,collector,receive}=await fixture(t);
  const observedAt=new Date().toISOString();
  const message=(role:'user'|'assistant',order:number):SourceItem=>({
    externalId:'message-'+order,revision:'r1',observedAt,kind:'message',layer:'snapshot',deleted:false,
    uri:'https://chat.example.invalid/thread/7',title:'Generated chat',text:'Same visible line.\n第二行也相同。',
    document:{contentRole:'transcript'},
    providerMeta:{browser:{version:1,kind:'message',sessionId:'session-7',turnId:'turn-3',role,order,final:true}},
  });
  const user=message('user',1),assistant=message('assistant',2);
  const assistantId=await receive(assistant),userId=await receive(user);
  assert.notEqual(userId,assistantId);
  await collector('PUT',itemsPath,{...assistant,providerMeta:user.providerMeta},409);
  const {items}:{items:SourceItemRecord[]}=await owner('GET','/api/source-items?sourceId='+sourceId);
  assert.equal(items.length,2);
  for(const [item,id] of [[user,userId],[assistant,assistantId]] as const){
    const row=items.find(value=>value.captureId===id);
    assert.ok(row);
    assert.equal(row.externalId,item.externalId);
    assert.equal(row.text,item.text);
    assert.equal(row.uri,item.uri);
    assert.deepEqual(row.providerMeta,item.providerMeta,'Sources must preserve the speaker and session coordinates of the receipted message');
    const original=await owner('GET','/api/capture-browser/'+id);
    assert.deepEqual(original.provenance.providerMeta,item.providerMeta);
  }
});

for(const [name,providerMeta] of [
  ['control with a plain custom event',undefined],
  ['Browser article with foreground evidence',{browser:{version:1,kind:'article',foregroundMs:4200}}],
] as const)test(name+' publishes one readable Library material linked to the receipted original',async t=>{
  const {owner,receive,organizer}=await fixture(t);
  const item={...article(),providerMeta},id=await receive(item);
  // Drive the installed organizer with timers disabled. Never seed a material.
  await organizer.tick(100);
  const page=await owner('GET',browsePath);
  assert.equal(page.items.length,1);
  const {material}=page.items[0];
  assert.equal(material.origin.sourceId,sourceId);
  assert.equal(material.origin.externalId,item.externalId);
  assert.equal(material.title,item.title);
  const view=await owner('GET',`/api/materials/${material.id}/source-view?revision=${material.revision}`);
  assert.ok(view.items.some((block:{text:string})=>block.text===item.text),'Library must show the visible excerpt');
  const members=await owner('GET',`/api/materials/${material.id}/members?revision=${material.revision}`);
  assert.deepEqual(members.items.map((member:{ref:string})=>member.ref),['capture:'+id]);
  const original=await owner('GET','/api/capture-browser/'+id);
  assert.equal(original.deviceId,deviceId);
  assert.equal(original.platform,'import');
  assert.equal(original.ocrText,item.text);
  assert.equal(original.provenance.uri,item.uri);
  assert.equal(original.provenance.revision,item.revision);
  assert.deepEqual(original.provenance.providerMeta,providerMeta);
});
