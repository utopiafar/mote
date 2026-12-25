import {PgTransaction} from '../src/pg-database.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {openTestStore,openTestPeer} from './helpers/pg-test-harness.js';
import test,{type TestContext,mock} from 'node:test';
import assert from 'node:assert/strict';
import fsPromises,{mkdtemp,rm} from 'node:fs/promises';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os,{tmpdir} from 'node:os';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {gzip,crc32} from 'node:zlib';
import {promisify} from 'node:util';
import {performance} from 'node:perf_hooks';
import sharp from 'sharp';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {StoreError,EvidenceStore} from '../src/evidence-store.js';
import {readDailyEvidenceStats} from '../src/daily-evidence-stats.js';
import {readProjectionRevision,LIBRARY_REVISION} from '../src/projection-revisions.js';
import {defaultAppLayoutParserRegistry} from '../src/mobile-layout-parsers/registry.js';
import {MaintenanceWorker} from '../src/maintenance.js';
import {structuredObject} from './fixtures/structured-page.js';
import {FILE_PART_BYTES,captureSchema,syncBatchItemSchema,uiPageText,type UiPageV3,syncBatchResponseSchema,type SyncCaptureItem,type SyncFileItem,type SyncSourceItem} from '@mote/shared';

const gzipAsync=promisify(gzip);
const sha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const owner='generated-sync-ingress-owner';
const auth=()=>({authorization:`Bearer ${owner}`});
const at='2026-12-22T10:00:00.000Z';

async function fixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-sync-ingress-'));
  const config:ConfigurationPlatformOptions={path:dir+'/mote.yaml',privateCredential:{token:owner,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:10_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('No model calls in sync fixtures');}}});
  t.after(async()=>{await node.app.close();await rm(dir,{recursive:true,force:true});});
  const image=await sharp({create:{width:64,height:64,channels:3,background:'#4e8060'}}).png().toBuffer();
  const capture=(id=randomUUID()):SyncCaptureItem=>({kind:'capture',id,deviceId:'sync-device',deviceName:'Generated sync device',platform:'android',capturedAt:at,durationMs:0,appId:'',appName:'',windowTitle:'',source:'memory',ocrText:'Generated sync capture text'});
  const sourceItem=(externalId:string,revision='1'):SyncSourceItem=>({kind:'source_item',sourceId:'sync-notes',item:{externalId,revision,observedAt:at,kind:'message',layer:'original',text:'Generated source item',deleted:false},source:{name:'Sync notes',kind:'custom',deviceId:'sync-device',platform:'android'}});
  const putBlob=async(bytes:Buffer)=>node.app.inject({method:'PUT',url:`/api/sync/blobs/${sha256(bytes)}`,headers:{...auth(),'content-type':'application/octet-stream'},payload:bytes});
  const batch=async(items:unknown[],headers:Record<string,string>={})=>node.app.inject({method:'POST',url:'/api/sync/batch',headers:{...auth(),'content-type':'application/json',...headers},payload:{items}});
  const batchBody=async(items:unknown[],headers:Record<string,string>={})=>syncBatchResponseSchema.parse((await batch(items,headers)).json());
  return {...node,image,capture,sourceItem,putBlob,batch,batchBody};
}

type SyncFixture=Awaited<ReturnType<typeof fixture>>;
async function pairCollector({app}:SyncFixture,deviceId='sync-device',allowedSourceIds?:string[]){
  const invite=await app.inject({method:'POST',url:'/api/connections/collector-invitations',headers:auth(),
    payload:{serverUrl:'https://sync.invalid',label:'Generated collector',deviceId,allowedSourceIds}});
  assert.equal(invite.statusCode,200);
  const grant=await app.inject({method:'POST',url:'/api/connections/redeem',
    payload:{code:invite.json().invitation.code,deviceId,deviceName:'Generated',platform:'android'}});
  assert.equal(grant.statusCode,200);
  return {headers:{authorization:'Bearer '+grant.json().token},id:grant.json().credentialId};
}

test('sync only accepts owners and active collectors, with no collector access to administration',async t=>{
  const node=await fixture(t),{app,connections}=node;
  const {headers,id}=await pairCollector(node);
  const hash=sha256(node.image),url='/api/sync/blobs/'+hash;
  const routes=[
    {method:'GET',url:'/api/sync/endpoints'},{method:'HEAD',url},
    {method:'PUT',url,payload:node.image},{method:'POST',url:'/api/sync/batch',payload:{items:[node.sourceItem('one')]}},
  ] as const;
  const dev=await connections.mintDeveloper({sourceIds:['sync-notes'],label:'Reader'});
  const mcp=await connections.mintMcp({serverUrl:'https://sync.invalid',label:'Generated',access:'read'},{mcpEnabled:true,directory:'unused'});
  for(const route of routes){
    for(const [authorization,status] of [[undefined,401],['Bearer '+dev.token,403],[mcp.config.mcpServers.mote.headers.Authorization,403]] as const){
      const response=await app.inject({...route,headers:authorization?{authorization}:{}});
      assert.equal(response.statusCode,status,route.url);
    }
  }
  assert.equal((await app.inject({url:'/api/sync/endpoints',headers})).statusCode,200);
  for(const path of ['/api/configuration','/api/connections','/api/events','/api/status',url]){
    assert.equal((await app.inject({url:path,headers})).statusCode,403,path);
  }
  assert.equal((await app.inject({method:'DELETE',url:'/api/connections/'+id,headers:auth()})).statusCode,200);
  for(const route of routes)assert.equal((await app.inject({...route,headers})).statusCode,401);
});

test('collector gzip NDJSON admits own captures, first registration, source revisions and file originals',async t=>{
  const node=await fixture(t),{app,sources,store,files}=node;
  const {headers}=await pairCollector(node,'sync-device',['device:sync-device','sync-notes','sync-files']);
  await sources.register({id:'sync-files',name:'Generated files',deviceId:'sync-device',kind:'local-files',platform:'android'});
  const capture={...node.capture(),source:'screen'};
  const file={kind:'file',sourceId:'sync-files',id:'readme',revision:'1',size:3,modifiedAt:at,inlineBase64:'YWJj'};
  const source=node.sourceItem('source-record');
  const another={...node.sourceItem('another-record'),source:undefined};
  const payload=await gzipAsync([capture,source,file,another].map(x=>JSON.stringify(x)).join('\n'));
  const send=()=>app.inject({method:'POST',url:'/api/sync/batch',headers:{...headers,'content-type':'application/x-ndjson','content-encoding':'gzip'},payload});
  const r=await send();
  assert.equal(r.statusCode,200,r.body);
  const body=syncBatchResponseSchema.parse(r.json());
  assert.deepEqual(body.failed,[]);
  assert.deepEqual(body.acked.map(a=>a.kind),['capture','source_item','file','source_item']);
  assert.deepEqual(body.cursors,{perception:0,notifications:0});
  assert.equal((await store.evidence([capture.id]))[0].deviceId,'sync-device');
  assert.equal((await sources.getItem('sync-notes','source-record'))?.revision,'1');
  assert.equal((await sources.getItem('sync-notes','another-record'))?.revision,'1');
  assert.equal((await files.version(body.acked[2].id)).source_id,'sync-files');
  assert.equal((await send()).json().duplicates.length,4);
  const next={...node.sourceItem('source-record','2'),source:undefined};
  assert.equal((await node.batchBody([next],headers)).acked.length,1);
});

test('a device source already registered to another device cannot receive collector captures',async t=>{
  const node=await fixture(t);
  const {headers}=await pairCollector(node);
  await node.sources.register({id:'device:sync-device',deviceId:'different',name:'Private',kind:'custom',platform:'android'});
  const capture={...node.capture(),source:'screen'};
  assert.equal((await node.batch([capture],headers)).statusCode,403);
  assert.equal((await node.store.evidence([capture.id])).length,0);
});

test('every collector item is authorized before dedup, blob probes, inline staging or first registration',async t=>{
  const node=await fixture(t),{sources,store,app}=node;
  const {headers}=await pairCollector(node,'sync-device',['device:sync-device','sync-notes','foreign','wrong-platform','missing','paused']);
  for(const [id,deviceId,platform] of [['foreign','other','android'],['wrong-platform','sync-device','linux'],['unlisted','sync-device','android'],['paused','sync-device','android']]){
    await sources.register({id,deviceId,platform,name:id,kind:'local-files',enabled:id!=='paused'});
  }
  const own={...node.capture(),source:'screen'},pending=node.sourceItem('pending');
  const file={kind:'file',sourceId:'foreign',id:'generated',revision:'1',size:3,inlineBase64:'YWJj',modifiedAt:at};
  const foreign={...node.capture(),source:'screen',deviceId:'other'};
  assert.equal((await node.batchBody([foreign])).acked.length,1);
  const cursor=await store.changeCursor();
  for(const bad of [
    {...own,deviceId:'other'}, {...own,platform:'linux'}, {...own,id:foreign.id},
    {...own,source:'message',provenance:{sourceId:'foreign',externalId:'spoofed',revision:'1',layer:'snapshot'}},
    {...own,source:'memory'},
    {...own,deviceId:'other',blobSha256:'b'.repeat(64),imageMime:'image/png'},
    {...pending,source:{...pending.source,deviceId:'other'}},
    {...pending,source:{...pending.source,platform:'macos'}},
    {...pending,sourceId:'foreign'}, {...pending,sourceId:'unlisted-new'},
    {...file,inlineBase64:undefined,blobSha256:'a'.repeat(64)},
    ...['foreign','wrong-platform','missing','unlisted','paused'].flatMap(sourceId=>[
      {...file,sourceId},{...pending,sourceId,source:undefined},
    ]),
  ]){
    const response=await node.batch([own,pending,bad],headers);
    assert.equal(response.statusCode,403,JSON.stringify({bad,response:response.body}));
    assert.equal(await store.changeCursor(),cursor);
    assert.equal((await store.evidence([own.id])).length,0);
    await assert.rejects(async ()=>await sources.getSource('sync-notes'),{statusCode:404});
    await assert.rejects(async ()=>await store.assets.get(sha256(Buffer.from('abc'))),{statusCode:404});
  }
  assert.equal((await store.evidence([foreign.id]))[0].deviceId,'other');
  const scoped=await pairCollector(node,'sync-device',['sync-notes']);
  assert.equal((await node.batch([own],scoped.headers)).statusCode,403,'implicit device capture source must be granted');
  assert.equal((await node.batch([pending],scoped.headers)).statusCode,200);
  assert.equal((await node.batch([pending],headers)).statusCode,401);
  const register=await app.inject({method:'POST',url:'/api/sources',headers:scoped.headers,payload:{...pending.source,id:'unlisted-new'}});
  assert.equal(register.statusCode,403,'registration cannot bypass the invitation grant');
  assert.deepEqual((await app.inject({url:'/api/sources',headers:scoped.headers})).json().items.map((s:{id:string})=>s.id),['sync-notes']);
});

test('collector revocation during multipart preparation cancels publication and leaves no reusable asset',async t=>{
  const node=await fixture(t),{app,store}=node;
  const image=Buffer.alloc(FILE_PART_BYTES+1,7);
  const {headers,id}=await pairCollector(node);
  const hash=sha256(image),url='/api/sync/blobs/'+hash;
  const upload=store.assets.putUpload.bind(store.assets);
  let checked=false;
  store.assets.putUpload=async(...args)=>{
    await node.connections.revoke(id);
    checked=true;
    assert.ok(args[4]?.aborted,'credential revocation reaches the asset worker');
    return upload(...args);
  };
  const response=await app.inject({method:'PUT',url,headers:{...headers,'content-type':'application/octet-stream'},payload:image});
  assert.equal(checked,true);
  assert.equal(response.statusCode,401,response.body);
  assert.equal((await app.inject({method:'HEAD',url,headers})).statusCode,401);
  assert.equal((await app.inject({method:'HEAD',url,headers:auth()})).statusCode,404);
  await assert.rejects(async ()=>await store.assets.get(hash),{statusCode:404});
});

test('a collector revoked during a small atomic install cannot publish a blob or retain a lease',async t=>{
  const node=await fixture(t),{app,image,store}=node;
  const {headers,id}=await pairCollector(node);
  const hash=sha256(image),url='/api/sync/blobs/'+hash;
  const rename=fsPromises.rename;
  let revoked=false;
  t.mock.method(fsPromises,'rename',async(...args:Parameters<typeof rename>)=>{
    await rename(...args);
    if(String(args[1])===join(store.assets.directory,hash,'0.plain')){
      await node.connections.revoke(id);
      revoked=true;
    }
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  const response=await app.inject({method:'PUT',url,headers:{...headers,'content-type':'image/png'},payload:image});
  assert.equal(revoked,true);
  assert.equal(response.statusCode,401,response.body);
  assert.equal((await app.inject({method:'HEAD',url,headers:auth()})).statusCode,404);
  assert.equal((await store.db.get("SELECT count(*) n FROM asset_pins WHERE asset_hash=$1", [hash]))!.n,0);
  await store.assets.sweep();
  assert.equal(fs.existsSync(join(store.assets.directory,hash)),false);
});

test('a collector must supply verified blob bytes before HEAD or batch can see them, even after rotation',async t=>{
  const node=await fixture(t),{app,image,store,sources}=node;
  const {headers}=await pairCollector(node);
  const hash=sha256(image),url='/api/sync/blobs/'+hash;
  const head=(h=headers)=>app.inject({method:'HEAD',url,headers:h});
  const put=(bytes:Buffer,h=headers)=>app.inject({method:'PUT',url,headers:{...h,'content-type':'application/octet-stream'},payload:bytes});
  const own={...node.capture(),source:'screen',imageMime:'image/png',blobSha256:hash,ocrText:''};
  const file={kind:'file',sourceId:'sync-files',id:'pic.png',revision:'1',size:image.length,modifiedAt:at,blobSha256:hash};
  await sources.register({id:'sync-files',deviceId:'sync-device',platform:'android',kind:'local-files',name:'Generated'});
  const absent=await node.batchBody([own,file],headers);
  assert.deepEqual(absent.missingBlobs,[hash]);
  assert.deepEqual(absent.failed.map(f=>f.error),['missing_blob','missing_blob']);
  const ownerCapture={...node.capture(),deviceId:'private',imageBase64:image.toString('base64'),imageMime:'image/png'};
  assert.equal((await node.batchBody([ownerCapture])).acked.length,1);
  const metadata=await store.assets.get(hash);
  assert.equal((await head()).statusCode,404);
  assert.deepEqual(await node.batchBody([own,file],headers),absent);
  const bad=Buffer.from(image);bad[0]^=1;
  assert.equal((await put(bad)).statusCode,400);
  assert.equal((await head()).statusCode,404);
  const first=await put(image);
  assert.equal(first.statusCode,201,first.body);
  assert.deepEqual(first.json(),{sha256:hash,size:image.length,duplicate:false});
  const found=await head();assert.equal(found.statusCode,200);
  assert.equal(found.headers['x-mote-blob-sha256'],undefined);
  assert.equal((await put(bad)).statusCode,400);
  assert.deepEqual((await put(image)).json(),{sha256:hash,size:image.length,duplicate:true});
  const settled=await node.batchBody([own,file],headers);
  assert.deepEqual(settled.failed,[]);assert.equal(settled.acked.length,2);
  assert.deepEqual(await store.assets.get(hash),metadata);
  assert.deepEqual(await store.assets.read(hash),image);
  for(const deviceId of ['other','sync-device']){
    const next=await pairCollector(node,deviceId);
    assert.equal((await head(next.headers)).statusCode,404);
    const result=await node.batchBody([{...own,id:randomUUID(),deviceId}],next.headers);
    assert.deepEqual(result.missingBlobs,[hash]);
  }
});

test('blob PUT and HEAD form the content-addressed upload lifecycle',async t=>{
  const node=await fixture(t),{app,image}=node;
  const hash=sha256(image);
  assert.equal((await app.inject({method:'PUT',url:`/api/sync/blobs/${hash}`,payload:image,headers:{'content-type':'application/octet-stream'}})).statusCode,401,'the unified blob transport requires authorization');
  assert.equal((await app.inject({method:'HEAD',url:'/api/sync/blobs/not-a-digest',headers:auth()})).statusCode,400,'digest-shaped params are validated');
  assert.equal((await app.inject({method:'HEAD',url:`/api/sync/blobs/${hash}`,headers:auth()})).statusCode,404,'missing blobs stay 404');
  const put=await node.putBlob(image);
  assert.equal(put.statusCode,201,put.body);
  assert.deepEqual(put.json(),{sha256:hash,size:image.length,duplicate:false});
  const head=await app.inject({method:'HEAD',url:`/api/sync/blobs/${hash}`,headers:auth()});
  assert.equal(head.statusCode,200);
  assert.equal(head.headers['content-length'],String(image.length));
  assert.equal(head.headers['x-mote-blob-sha256'],hash);
  const duplicate=await node.putBlob(image);
  assert.equal(duplicate.statusCode,200);
  assert.deepEqual(duplicate.json(),{sha256:hash,size:image.length,duplicate:true});
  const wrong=Buffer.from(image);
  wrong[0]^=1;
  for(const payload of [wrong,Buffer.concat([wrong,image])]){
    const replay=await app.inject({method:'PUT',url:`/api/sync/blobs/${hash}`,headers:{...auth(),'content-type':'application/octet-stream'},payload});
    assert.equal(replay.statusCode,400,replay.body);
    assert.deepEqual(await node.store.assets.read(hash),image);
  }
  const mismatched=await app.inject({method:'PUT',url:`/api/sync/blobs/${sha256(Buffer.from('other bytes'))}`,headers:{...auth(),'content-type':'application/octet-stream'},payload:image});
  assert.equal(mismatched.statusCode,400,mismatched.body);
  assert.equal(mismatched.json().error,'validation','a digest mismatch is a caller error, never a silent write');
  assert.equal((await app.inject({method:'HEAD',url:`/api/sync/blobs/${sha256(Buffer.from('other bytes'))}`,headers:auth()})).statusCode,404,'mismatched uploads leave no asset behind');
});

test('duration-only captures reject content metadata on every capture transport',async t=>{
  const {app,store}=await fixture(t);
  for(const url of ['/api/captures','/api/captures/batch','/api/sync/batch']){
    for(const extra of [{},{rawUiTree:{text:'private tree'}},{ownerDescription:'private description'},{attachments:[randomUUID()]}]){
      const row={id:randomUUID(),deviceId:'usage',deviceName:'Usage',platform:'android',capturedAt:at,appId:'usage.app',appName:'Usage',durationMs:500,source:'activity',privacy:{collection:'activity'},metadata:{version:1,observedAt:at,collector:{method:'usage_stats'},capture:{intervalMs:500},...extra}};
      const payload=url==='/api/captures'?row:url==='/api/captures/batch'?{captures:[row]}:{items:[{kind:'capture',...row}]};
      const response=await app.inject({method:'POST',url,headers:auth(),payload});
      const valid=!Object.keys(extra).length;
      assert.equal(response.statusCode,valid?(url==='/api/captures'?201:200):400,response.body);
      if(!valid)await assert.rejects(store.ingest(row),{statusCode:400});
      assert.equal((await store.evidence([row.id])).length,valid?1:0);
    }
  }
});

test('batch accepts inline captures, acknowledges idempotent resends and reports cursors',async t=>{
  const node=await fixture(t),{batch,store}=node;
  const before=await store.changeCursor();
  const item=node.capture();
  const response=await batch([item]);
  assert.equal(response.statusCode,200,response.body);
  const body=syncBatchResponseSchema.parse(response.json());
  assert.equal(body.acked.length,1);assert.equal(body.failed.length,0);assert.deepEqual(body.missingBlobs,[]);
  assert.deepEqual(body.acked[0],{id:item.id,kind:'capture',duplicate:false});
  assert.equal(body.duplicates.length,0);
  assert.ok(body.serverVersion.length>0);assert.deepEqual(body.lanUrls,[],'loopback listeners advertise no LAN URLs');
  assert.equal(body.cursors.perception,body.cursors.notifications,'one shared change journal feeds both cursors');
  assert.ok(body.cursors.perception>=before);
  assert.equal((await store.evidence([item.id]))[0].ocrText,'Generated sync capture text');
  const again=await node.batchBody([item]);
  assert.equal(again.acked.length,1);assert.equal(again.acked[0].duplicate,true);
  assert.deepEqual(again.duplicates,[again.acked[0]],'idempotent acks surface in the duplicates subset');
  assert.equal(again.failed.length,0);assert.deepEqual(again.missingBlobs,[]);
});

test('batch resolves blob-backed captures and reports missing blobs without failing the batch',async t=>{
  const node=await fixture(t),{store}=node;
  const hash=sha256(node.image);
  const item={...node.capture(),ocrText:'',imageMime:'image/png',blobSha256:hash};
  const first=await node.batchBody([item]);
  assert.deepEqual(first.missingBlobs,[hash]);
  assert.deepEqual(first.failed,[{id:item.id,kind:'capture',code:409,error:'missing_blob',retryable:false}]);
  assert.equal(first.acked.length,0);
  assert.equal((await node.putBlob(node.image)).statusCode,201);
  const second=await node.batchBody([item]);
  assert.equal(second.acked.length,1);assert.equal(second.failed.length,0);assert.deepEqual(second.missingBlobs,[]);
  assert.equal(second.acked[0].id,item.id);assert.equal(second.acked[0].duplicate,false);
  assert.equal((await store.evidence([item.id]))[0].blobHash,hash,'the stored evidence keeps the content-addressed reference');
});

test('batch admits inline and blob-backed file originals through the 1-RTT revision transaction',async t=>{
  const node=await fixture(t),{files,sources}=node;
  await sources.register({id:'generated-files',name:'Generated files',kind:'local-files',deviceId:'sync-device',platform:'android'});
  const text=Buffer.from('Generated inline original text');
  const inlineItem:SyncFileItem={kind:'file',sourceId:'generated-files',id:'inline.txt',revision:'1',title:'inline.txt',mime:'text/plain',size:text.length,modifiedAt:at,inlineBase64:text.toString('base64')};
  const first=await node.batchBody([inlineItem]);
  assert.equal(first.failed.length,0,JSON.stringify(first.failed));
  assert.equal(first.acked.length,1);
  assert.deepEqual(first.acked[0],{id:first.acked[0].id,kind:'file',sourceId:'generated-files',externalId:'inline.txt',revision:'1',duplicate:false});
  assert.equal((await files.version(first.acked[0].id)).source_id,'generated-files');
  const resend=await node.batchBody([inlineItem]);
  assert.equal(resend.acked[0].duplicate,true,'(sourceId, id, revision) is the file idempotency key');
  const hash=sha256(node.image);
  const blobItem:SyncFileItem={kind:'file',sourceId:'generated-files',id:'blob.png',revision:'1',title:'blob.png',mime:'image/png',size:node.image.length,modifiedAt:at,blobSha256:hash};
  const missing=await node.batchBody([blobItem]);
  assert.deepEqual(missing.missingBlobs,[hash]);
  assert.deepEqual(missing.failed,[{id:'blob.png',kind:'file',code:409,error:'missing_blob',retryable:false}]);
  assert.equal((await node.putBlob(node.image)).statusCode,201);
  const wrongSize=await node.batchBody([{...blobItem,size:node.image.length+1}]);
  assert.deepEqual(wrongSize.failed,[{id:'blob.png',kind:'file',code:409,error:'size_mismatch',retryable:false}]);
  const committed=await node.batchBody([blobItem]);
  assert.equal(committed.failed.length,0);
  assert.equal(committed.acked[0].kind,'file');
  assert.equal((await files.version(committed.acked[0].id)).object_hash,hash);
});

test('batch source items register their source on first send and upsert idempotently',async t=>{
  const node=await fixture(t),{sources}=node;
  const item=node.sourceItem('n1');
  const first=await node.batchBody([item]);
  assert.equal(first.failed.length,0,JSON.stringify(first.failed));
  assert.equal(first.acked.length,1);
  assert.deepEqual(first.acked[0],{id:first.acked[0].id,kind:'source_item',sourceId:'sync-notes',externalId:'n1',revision:'1',duplicate:false});
  assert.equal((await sources.getSource('sync-notes')).name,'Sync notes');
  const {source:_source,...withoutRegistration}=item;
  const resend=await node.batchBody([withoutRegistration]);
  assert.equal(resend.acked[0].duplicate,true,'a source payload is only needed for first-time registration');
  const next=await node.batchBody([{...withoutRegistration,item:{...withoutRegistration.item,revision:'2'}}]);
  assert.equal(next.acked[0].duplicate,false);assert.equal(next.acked[0].revision,'2');
});

test('per-item failures settle independently without blocking siblings',async t=>{
  const node=await fixture(t);
  const good=node.capture();
  const duplicated={...node.capture(),id:good.id};
  const orphan=node.sourceItem('orphan-1');delete orphan.source;
  const body=await node.batchBody([good,duplicated,orphan]);
  assert.equal(body.acked.length,1);assert.equal(body.acked[0].id,good.id);
  assert.equal(body.failed.length,2);
  const byId=new Map(body.failed.map(entry=>[entry.id,entry]));
  assert.deepEqual(byId.get(duplicated.id),{id:duplicated.id,kind:'capture',code:422,error:'duplicate',retryable:false});
  assert.deepEqual(byId.get('orphan-1'),{id:'orphan-1',kind:'source_item',code:404,error:'not_found',retryable:false});
});

test('structurally invalid batches are rejected up front with 400',async t=>{
  const node=await fixture(t);
  const response=await node.batch([{kind:'capture',id:randomUUID()}]);
  assert.equal(response.statusCode,400);
  assert.equal(response.json().error,'validation');
});

test('ndjson batches accept plain and gzip content encodings',async t=>{
  const node=await fixture(t);
  const items=[node.capture(),node.capture()];
  const lines=items.map(item=>JSON.stringify(item)).join('\n')+'\n';
  const plain=await node.app.inject({method:'POST',url:'/api/sync/batch',headers:{...auth(),'content-type':'application/x-ndjson'},payload:lines});
  assert.equal(plain.statusCode,200,plain.body);
  assert.equal(syncBatchResponseSchema.parse(plain.json()).acked.length,2);
  const compressed=await gzipAsync(Buffer.from(lines));
  const gzipped=await node.app.inject({method:'POST',url:'/api/sync/batch',headers:{...auth(),'content-type':'application/x-ndjson','content-encoding':'gzip'},payload:compressed});
  assert.equal(gzipped.statusCode,200,gzipped.body);
  const body=syncBatchResponseSchema.parse(gzipped.json());
  assert.equal(body.acked.length,2);assert.equal(body.acked.every(ack=>ack.duplicate),true,'the same items resend as idempotent duplicates');
});

test('simulated internal failures log per-item diagnostics without blocking siblings',async t=>{
  const node=await fixture(t),{diagnostics,store}=node;
  const good=node.capture();
  const failing=node.capture();
  const sourceItem=node.sourceItem('after-failure');
  const calls:{event:string;value:Record<string,unknown>;level:string}[]=[];
  const original=diagnostics.record.bind(diagnostics);
  const recordSpy=mock.method(diagnostics,'record',(event:string,value:unknown,level:unknown)=>{
    calls.push({event,value:(value??{}) as Record<string,unknown>,level:String(level)});
    return original(event,value as never,level as never);
  });
  const originalPrepare=store.prepareSyncCapture.bind(store);
  const prepareSpy=mock.method(store,'prepareSyncCapture',(...args:Parameters<typeof originalPrepare>)=>args[0].id===failing.id?Promise.reject(new StoreError('Simulated internal failure',500)):originalPrepare(...args));
  try{
    const body=await node.batchBody([good,failing,sourceItem]);
    assert.equal(body.acked.length,2,'a 5xx item never blocks the rest of the batch');
    assert.equal(body.acked.some(ack=>ack.id===good.id),true);
    assert.equal(body.acked.some(ack=>ack.kind==='source_item'),true);
    assert.deepEqual(body.failed,[{id:failing.id,kind:'capture',code:500,error:'internal',retryable:true}]);
    const logged=calls.filter(call=>call.event==='ingest.failed');
    assert.equal(logged.length,1);
    assert.equal(logged[0].value.operation,'sync');
    assert.equal(logged[0].value.statusCode,500);
    assert.equal(logged[0].value.itemId,failing.id);
    assert.equal(logged[0].level,'error');
  }finally{
    prepareSpy.mock.restore();recordSpy.mock.restore();
  }
});

test('GET /api/sync/endpoints requires authentication and returns serverVersion and lanUrls',async t=>{
  const node=await fixture(t);
  const unauth=await node.app.inject({method:'GET',url:'/api/sync/endpoints'});
  assert.equal(unauth.statusCode,401);
  const ok=await node.app.inject({method:'GET',url:'/api/sync/endpoints',headers:auth()});
  assert.equal(ok.statusCode,200,ok.body);
  const body=ok.json() as {serverVersion:string;lanUrls:string[]};
  assert.equal(typeof body.serverVersion,'string');
  assert.ok(body.serverVersion.length>0);
  assert.ok(Array.isArray(body.lanUrls));
});

test('sync discovery advertises private IPv4 addresses for both wildcard binds and none for loopback',async t=>{
  const {app}=await fixture(t);
  await app.ready();
  const ipv4=(address:string,internal=false):os.NetworkInterfaceInfo=>({
    address,internal,family:'IPv4',netmask:'255.255.255.0',cidr:address+'/24',mac:'02:00:00:00:00:01',
  });
  t.mock.method(os,'networkInterfaces',()=>({
    lan:[ipv4('192.168.3.7')],other:[ipv4('10.1.2.3',true),ipv4('172.17.0.1'),ipv4('169.254.3.2'),ipv4('203.0.113.1')],
  }));
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  let host='0.0.0.0';
  t.mock.method(app.server,'address',()=>({address:host,family:host.includes(':')?'IPv6':'IPv4',port:4827}));
  for(host of ['0.0.0.0','::','::1','127.0.0.1','localhost']){
    const response=await app.inject({method:'GET',url:'/api/sync/endpoints',headers:auth()});
    assert.equal(response.statusCode,200,response.body);
    assert.deepEqual(response.json().lanUrls,host==='0.0.0.0'||host==='::'?['http://192.168.3.7:4827/']:[],host);
  }
});

test('sync batch ingest benchmark keeps 100-item p95 under 150ms',{timeout:120_000},async t=>{
  const node=await fixture(t);
  const percentile=(values:number[],p:number)=>{const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.min(sorted.length-1,Math.ceil(p*sorted.length)-1)];};
  const samples:Record<string,number[]>={};
  for(const size of [10,50,100]){
    const durations:number[]=[];
    for(let run=0;run<10;run++){
      const items=Array.from({length:size},()=>node.capture());
      const started=performance.now();
      const response=await node.batch(items);
      assert.equal(response.statusCode,200,response.body);
      assert.equal(response.json().acked.length,size);
      durations.push(performance.now()-started);
    }
    samples[String(size)]=durations;
  }
  for(const [size,durations] of Object.entries(samples)){
    // Benchmark evidence for the delivery report; asserted separately below.
    console.log(`sync batch ${size} items: p50=${percentile(durations,0.5).toFixed(1)}ms p95=${percentile(durations,0.95).toFixed(1)}ms`);
  }
  const p95=percentile(samples['100']!,0.95);
  assert.ok(p95<150,`100-item batch p95 must stay under 150ms (measured ${p95.toFixed(1)}ms)`);
});

/** Use valid comment segments to size generated phone images at exactly 48 KiB. */
async function phoneImages(){
  const screen=sharp({create:{width:720,height:1280,channels:3,background:'#4e8060'}});
  const png=await screen.clone().png().toBuffer(),jpeg=await screen.clone().jpeg().toBuffer();
  return Array.from({length:83},(_,i)=>{
    if(i%2){
      const comment=Buffer.alloc(48*1024-jpeg.length,65+i%26);
      comment.writeUInt16BE(0xfffe);
      comment.writeUInt16BE(comment.length-2,2);
      comment.write(String(i),4);
      return {imageMime:'image/jpeg',imageBase64:Buffer.concat([jpeg.subarray(0,2),comment,jpeg.subarray(2)]).toString('base64')};
    }
    const comment=Buffer.alloc(48*1024-png.length,65+i%26);
    comment.writeUInt32BE(comment.length-12);
    comment.write('tEXtComment\0'+i,4);
    comment.writeUInt32BE(crc32(comment.subarray(4,-4)),comment.length-4);
    return {imageMime:'image/png',imageBase64:Buffer.concat([png.subarray(0,-12),comment,png.subarray(-12)]).toString('base64')};
  });
}

function observeSmallIngest(t:TestContext,store:EvidenceStore){
  const {db,assets}=store;
  const fork=t.mock.method(childProcess,'fork');
  const putParts=t.mock.method(assets,'putParts'),putUpload=t.mock.method(assets,'putUpload');
  const writes:string[]=[],renames:string[]=[],syncs:string[]=[];
  // The digest-level advisory lock serializes identical installations. The
  // old SQLite writer check maps to no transaction ID or DML locks during IO.
  const assertNoWriter=async()=>{
    if(!db.inTransaction)return;
    const row=await db.get(`SELECT pg_current_xact_id_if_assigned()::text xid,
      EXISTS(SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='relation'
        AND mode<>'AccessShareLock') AS writing`);
    assert.deepEqual(row,{xid:null,writing:false});
  };
  const open=fsPromises.open,rename=fsPromises.rename,writeSync=fs.writeFileSync;
  t.mock.method(fsPromises,'open',async(...args:Parameters<typeof open>)=>{
    const file=await open(...args);
    if(String(args[0]).startsWith(assets.directory)){
      if(args[1]==='wx'){
        await assertNoWriter();
        writes.push(String(args[0]));
      }
      const sync=file.sync.bind(file);
      file.sync=async()=>{await assertNoWriter();syncs.push(String(args[0]));await sync();};
    }
    return file;
  });
  t.mock.method(fsPromises,'rename',async(...args:Parameters<typeof rename>)=>{
    if(String(args[1]).startsWith(assets.directory)){
      await assertNoWriter();
      renames.push(String(args[1]));
    }
    return rename(...args);
  });
  t.mock.method(fs,'writeFileSync',(...args:Parameters<typeof writeSync>)=>{
    if(String(args[0]).startsWith(assets.directory))writes.push(String(args[0]));
    return writeSync(...args);
  });
  syncBuiltinESMExports();
  const history:string[]=[];
  // PostgreSQL computes daily counts directly from bounded evidence. No
  // full-history aggregate or legacy bucket rebuilding belongs on the ACK.
  const observe=(sql:string)=>{
    if(/(?:FROM|UPDATE|INTO)\s+daily_evidence_stats|SUM\(privacy_excluded\)|FROM items i,bounds WHERE i.context_at|FROM items WHERE items.fingerprint IS NOT NULL AND items.deleted_at IS NULL AND items.privacy_excluded=false/i.test(sql))history.push(sql.trim());
  };
  const direct=db.query.bind(db),transaction=PgTransaction.prototype.query;
  t.mock.method(db,'query',(...args:Parameters<typeof direct>)=>{
    if(!db.inTransaction)observe(args[0]);
    return direct(...args);
  });
  t.mock.method(PgTransaction.prototype,'query',function(this:PgTransaction,...args:Parameters<typeof transaction>){
    observe(args[0]);return transaction.apply(this,args);
  });
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  return {history,assertWrites:(expected:number)=>{
    assert.equal(fork.mock.callCount(),0,'no worker process');
    assert.equal(putUpload.mock.callCount(),0,'no multipart upload');
    assert.equal(putParts.mock.callCount(),0,'no duplicate writeBlob via putParts');
    assert.equal(writes.length,expected);
    assert.equal(renames.length,expected);
    assert.ok(writes.every(path=>/\/0\.plain\.[a-f0-9-]+\.tmp$/.test(path)));
    assert.ok(renames.every(path=>/\/[a-f0-9]{64}\/0\.plain$/.test(path)));
    assert.ok(syncs.length>=expected*2&&syncs.length<=expected*3,'file, parent and at most one object-root fsync');
    assert.ok(writes.every(path=>syncs.includes(path)&&syncs.includes(join(path,'..'))));
  }};
}

test('244-item collector incident batch parses once, fences only each chunk and installs each inline screenshot once',async t=>{
  const node=await fixture(t),{store,connections}=node,{db}=store;
  const {headers}=await pairCollector(node);
  const common=()=>({...node.capture(),appId:'fixture.reader',appName:'Generated reader'});
  const pages=Array.from({length:100},(_,i)=>{
    const time=new Date(Date.parse(at)+i*1017).toISOString();
    const page:UiPageV3={version:3,scope:'visible_window',adapterId:'fixture.fields',adapterVersion:'1',appVersion:'1.0',activity:'fixture.ReaderActivity',status:'ok',truncated:false,
      observations:{firstAt:time,lastAt:time,count:1},objects:[structuredObject({kind:'article',title:'Generated page '+i,body:[{text:'Generated accessible text '.repeat(8).trim()}]})]};
    return {...common(),source:'ui_page',capturedAt:time,ocrText:uiPageText(page),privacy:{collection:'content',redacted:true,mode:'masked'},
      metadata:{version:1,observedAt:time,collector:{method:'accessibility'},uiPage:page}};
  });
  const activity=Array.from({length:61},()=>({...common(),source:'activity',durationMs:500,ocrText:'',privacy:{collection:'activity'}}));
  const screens=(await phoneImages()).map(image=>({...common(),...image,source:'screen',ocrText:'',ocr:{status:'pending'}}));
  const items=[...pages,...activity,...screens];
  // Measure the intake commits separately from the asynchronous layout publications.
  const resume=store.deferLayoutOutputs();
  const before=await readProjectionRevision(db,LIBRARY_REVISION);
  const today=async ()=>(await readDailyEvidenceStats(db,'2026-12-22','2026-12-22','UTC')).reduce((total,row)=>total+row.count,0);
  assert.equal(await today(),0);
  const observed=observeSmallIngest(t,store);
  const wire=t.mock.method(syncBatchItemSchema,'_parse'),reparse=t.mock.method(captureSchema,'parse');
  const check=connections.assertCapture.bind(connections);
  const preflight:string[]=[],chunks:string[][]=[];
  let lastTransaction:string|undefined;
  t.mock.method(connections,'assertCapture',async (credential,body)=>{
    const id=(body as {id:string}).id;
    if(db.inTransaction){
      const tx=await db.get<{xid:string;sync:string;fsync:string}>("SELECT pg_current_xact_id()::text xid,current_setting('synchronous_commit') sync,current_setting('fsync') fsync");
      assert.equal(tx!.sync,'on');assert.equal(tx!.fsync,'on');
      if(tx!.xid!==lastTransaction){chunks.push([]);lastTransaction=tx!.xid;}
      chunks.at(-1)!.push(id);
    }else preflight.push(id);
    return await check(credential,body);
  });
  const started=performance.now();
  const response=await node.batch(items,headers);
  const elapsed=performance.now()-started;
  assert.equal(response.statusCode,200,response.body.slice(0,500));
  const body=syncBatchResponseSchema.parse(response.json());
  assert.deepEqual(body.failed,[]);
  assert.equal(body.acked.length,244);
  assert.equal((await db.get('SHOW synchronous_commit'))!.synchronous_commit,'on');
  assert.equal(wire.mock.callCount(),244);
  assert.equal(reparse.mock.callCount(),0);
  assert.deepEqual(preflight,items.map(item=>item.id));
  assert.deepEqual(chunks,Array.from({length:10},(_,i)=>items.slice(i*25,i*25+25).map(item=>item.id)));
  observed.assertWrites(83);
  assert.deepEqual(observed.history,[],'no historical aggregation or rebuild on ingest');
  assert.equal((await db.get('SELECT count(*) n FROM items WHERE fingerprint IS NOT NULL'))!.n,244);
  assert.equal((await db.get('SELECT count(*) n FROM assets WHERE bytes=49152 AND parts=1'))!.n,83);
  for(const kind of ['perception_job','image_input'])assert.equal((await db.get('SELECT count(*) n FROM pipeline_work_queue WHERE kind=$1', [kind]))!.n,83);
  assert.equal(await readProjectionRevision(db,LIBRARY_REVISION),before+10);
  assert.equal(await today(),183);
  assert.equal(observed.history.filter(sql=>sql.startsWith('DELETE FROM daily_evidence_stats')).length,0);
  assert.equal((await store.evidence([pages[0]!.id]))[0]!.privacy.mode,'masked');
  const cursor=await store.changeCursor();
  const replay=await node.batchBody(items,headers);
  assert.equal(replay.duplicates.length,244);
  assert.equal(await store.changeCursor(),cursor);
  assert.equal(await readProjectionRevision(db,LIBRARY_REVISION),before+10);
  observed.assertWrites(83);
  resume();
  t.diagnostic(`244 captures (100 pages, 61 activity, 83 × 48 KiB PNG/JPEG): ${elapsed.toFixed(1)}ms`);
  assert.ok(elapsed<3000,`244-item batch took ${elapsed.toFixed(1)}ms`);
});

test('PUT grace survives sweep and restart, digest checks fail closed, and commit only links the verified original',async t=>{
  const node=await fixture(t),{store,app,image}=node;
  const hash=sha256(image),path=join(store.assets.directory,hash,'0.plain');
  const observed=observeSmallIngest(t,store);
  const before=Date.now();
  assert.equal((await node.putBlob(image)).statusCode,201);
  const first=fs.statSync(path,{bigint:true});
  assert.equal((await node.putBlob(image)).json().duplicate,true);
  await store.assets.sweep(before+120_000);
  assert.deepEqual(await store.assets.read(hash),image);
  const peer=await openTestPeer(store.directory);
  try{assert.deepEqual(await peer.assets.read(hash),image);}finally{await peer.close();}
  const read=store.assets.read.bind(store.assets);
  let reads=0;
  t.mock.method(store.assets,'read',async (key:string)=>{assert.equal(store.db.inTransaction,false);reads++;return await read(key);});
  const capture={...node.capture(),source:'screen',imageMime:'image/png',ocrText:'',blobSha256:hash};
  const result=await node.batchBody([capture]);
  assert.deepEqual(result.acked,[{id:capture.id,kind:'capture',duplicate:false}]);
  assert.equal(reads,1);
  assert.equal((await node.batchBody([capture])).duplicates.length,1);
  const {kind,blobSha256,...fields}=capture;
  const cross=await app.inject({method:'POST',url:'/api/captures',headers:auth(),payload:{...fields,imageBase64:image.toString('base64')}});
  assert.equal(cross.statusCode,200,cross.body);
  assert.equal(cross.json().duplicate,true);
  observed.assertWrites(1);
  assert.equal(fs.statSync(path,{bigint:true}).mtimeNs,first.mtimeNs);
  assert.equal(fs.statSync(path,{bigint:true}).ino,first.ino);
  assert.deepEqual(observed.history,[]);
  await store.assets.sweep(before+31*60_000);
  assert.deepEqual((await store.image(capture.id)).bytes,image);
  const orphan=Buffer.alloc(FILE_PART_BYTES,9);
  assert.equal((await node.putBlob(orphan)).statusCode,201);
  observed.assertWrites(2);
  await store.assets.sweep(Date.now()+31*60_000);
  await assert.rejects(async ()=>await store.assets.get(sha256(orphan)),{statusCode:404});
  const corrupt=Buffer.from(image);corrupt[corrupt.length-1]^=1;
  fs.writeFileSync(path,corrupt);
  assert.equal((await node.putBlob(image)).statusCode,500);
  const failed=await node.batchBody([{...capture,id:randomUUID()}]);
  assert.equal(failed.failed[0]?.code,500);
  assert.deepEqual(fs.readFileSync(path),corrupt,'never overwrite a corrupt object under a successful duplicate receipt');
});

test('concurrent PUTs serialize by digest and validate small image headers without forking',async t=>{
  const node=await fixture(t),{store}=node;
  const observed=observeSmallIngest(t,store);
  const responses=await Promise.all(Array.from({length:4},()=>node.putBlob(node.image)));
  assert.deepEqual(responses.map(response=>response.statusCode).sort(),[200,200,200,201]);
  assert.equal((await store.db.get("SELECT count(*) n FROM asset_pins"))!.n,1);
  const original=sharp({create:{width:20,height:15,channels:3,background:'#334455'}});
  for(const format of ['webp','gif','avif'] as const){
    const bytes=await original.clone().toFormat(format).toBuffer();
    const response=await node.putBlob(bytes);
    assert.equal(response.statusCode,201,response.body);
    assert.equal((await store.assets.get(sha256(bytes))).mime,'image/'+format);
  }
  const truncated=node.image.subarray(0,12);
  assert.equal((await node.putBlob(truncated)).statusCode,400);
  await assert.rejects(async ()=>await store.assets.get(sha256(truncated)),{statusCode:404});
  observed.assertWrites(4);
});

test('failure to commit processing intent rolls back the chunk and withholds receipts until retry',async t=>{
  const node=await fixture(t),{store,image}=node,{db}=store;
  const capture={...node.capture(),source:'screen',imageBase64:image.toString('base64'),imageMime:'image/png'};
  const items=[node.capture(),capture];
  const revision=await readProjectionRevision(db,LIBRARY_REVISION),cursor=await store.changeCursor();
  const restore=await rejectPgWrites(store,'pipeline_work_queue','INSERT','image_input');
  const response=await node.batch(items);
  assert.equal(response.statusCode,500,response.body);
  assert.equal(db.inTransaction,false);
  assert.equal((await db.get('SHOW synchronous_commit'))!.synchronous_commit,'on');
  assert.equal(await readProjectionRevision(db,LIBRARY_REVISION),revision);
  assert.equal(await store.changeCursor(),cursor);
  assert.deepEqual(await store.evidence(items.map(i=>i.id)),[]);
  assert.equal((await db.get('SELECT count(*) n FROM pipeline_work_queue WHERE item_id=$1', [capture.id]))!.n,0);
  assert.equal((await db.get("SELECT count(*) n FROM asset_pins"))!.n,0);
  await restore();
  const retried=await node.batchBody(items);
  assert.equal(retried.acked.length,2);
  assert.equal(retried.duplicates.length,0);
  assert.deepEqual((await store.image(capture.id)).bytes,image);
  assert.equal((await db.get("SELECT count(*) n FROM pipeline_work_queue WHERE item_id=$1 AND kind='image_input'", [capture.id]))!.n,1);
});

test('runtime pins never invalidate daily counts and stale buckets are bypassed on read, outside the ACK',async t=>{
  const node=await fixture(t),{store}=node;
  const read=async ()=>await readDailyEvidenceStats(store.db,'2026-12-22','2026-12-22','UTC');
  assert.deepEqual(await read(),[]);
  const {history}=observeSmallIngest(t,store);
  const {release}=await store.assets.putSmall(node.image);
  await read();await release();await read();
  assert.equal(history.some(sql=>sql.startsWith('DELETE FROM daily_evidence_stats')),false);
  await store.db.run("INSERT INTO daily_evidence_stats_state(time_zone,projection_version,source_revision,built_at) VALUES('UTC',1,'stale',now())");
  history.length=0;
  assert.equal((await node.batchBody([node.capture()])).acked.length,1);
  assert.deepEqual(history,[]);
  assert.equal((await read())[0]?.count,1);
  assert.equal(history.filter(sql=>sql.includes('FROM items i,bounds')).length,1);
  assert.equal((await store.db.get("SELECT source_revision FROM daily_evidence_stats_state WHERE time_zone='UTC'"))!.source_revision,'stale');
});

test('revocation after the first commit fences later chunks without undoing durable originals',async t=>{
  const node=await fixture(t),{store,connections}=node;
  const {headers,id}=await pairCollector(node);
  const items=Array.from({length:51},()=>({...node.capture(),source:'screen'}));
  const prepare=store.prepareSyncCapture.bind(store);
  t.mock.method(store,'prepareSyncCapture',async(...args:Parameters<typeof prepare>)=>{
    if(args[0].id===items[25]!.id){
      assert.equal((await store.evidence(items.map(item=>item.id))).length,25);
      await connections.revoke(id);
    }
    return prepare(...args);
  });
  const response=await node.batch(items,headers);
  assert.equal(response.statusCode,401,response.body);
  assert.equal((await store.evidence(items.map(item=>item.id))).length,25);
  assert.deepEqual(await store.evidence(items.slice(25).map(item=>item.id)),[]);
});

test('excluded captures, conflicting images, and deleted replays never publish new originals',async t=>{
  const node=await fixture(t),{store,image}=node;
  const observed=observeSmallIngest(t,store);
  const capture={...node.capture(),source:'screen',imageBase64:image.toString('base64'),imageMime:'image/png'};
  assert.equal((await node.batch([{...capture,privacy:{excluded:true}}])).statusCode,400);
  assert.equal((await node.batchBody([{...capture,imageMime:'image/jpeg'}])).failed[0]?.code,400);
  observed.assertWrites(0);
  const {kind,...fields}=capture;
  assert.equal((await node.app.inject({method:'POST',url:'/api/captures',headers:auth(),payload:fields})).statusCode,201);
  assert.equal((await node.batchBody([capture])).duplicates.length,1);
  assert.equal((await node.batchBody([{...capture,ocrText:'different'}])).failed[0]?.code,409);
  assert.equal((await store.delete(capture.id)).deleted,1);
  const replay=await node.batchBody([capture]);
  assert.equal(replay.failed[0]?.code,410);
  assert.deepEqual(await store.evidence([capture.id]),[]);
  observed.assertWrites(1);
});

test('layout intent precedes ACK, survives restart, and publishes once unless deleted',async t=>{
  const node=await fixture(t),{store}=node;
  const article=()=>({...node.capture(),source:'screen',appId:'com.zhihu.android',appName:'Zhihu',metadata:{
    version:1,observedAt:at,collector:{method:'accessibility'},screenWidth:1080,screenHeight:2400,
    rawUiTree:{children:[{viewId:'title',text:'Generated article'},{viewId:'author',text:'Generated author'},{viewId:'content',text:'Generated raw UI article body with enough detail for deterministic extraction.'}]},
  }});
  const parse=t.mock.method(defaultAppLayoutParserRegistry,'parse');
  const resume=store.deferLayoutOutputs();
  const kept=article(),deleted=article();
  await node.sources.register({id:'layout-files',name:'Generated files',kind:'local-files',deviceId:'sync-device',platform:'android'});
  const file:SyncFileItem={kind:'file',sourceId:'layout-files',id:'inline.txt',revision:'1',mime:'text/plain',
    size:3,modifiedAt:at,inlineBase64:Buffer.from('abc').toString('base64')};
  const body=await node.batchBody([kept,deleted,...Array.from({length:25},()=>node.capture()),file]);
  assert.equal(body.acked.length,28);
  assert.equal(parse.mock.callCount(),0);
  assert.equal((await store.db.get("SELECT count(*) n FROM runtime_state WHERE key LIKE 'mobile-layout:%'"))!.n,2);
  await store.delete(deleted.id);
  const peer=await openTestPeer(store.directory);
  try{await peer.flushLayoutOutputsAsync();}finally{await peer.close();}
  assert.equal(parse.mock.callCount(),1);
  assert.deepEqual((await store.db.all("SELECT item_id FROM item_outputs WHERE kind='structured_fact' AND current=true")).map(row=>row.item_id),[kept.id]);
  assert.equal((await node.batchBody([kept])).duplicates.length,1);
  await store.flushLayoutOutputsAsync();
  assert.equal(parse.mock.callCount(),1);
  resume();
  const automatic=article();
  assert.equal((await node.batchBody([automatic])).acked.length,1);
  await t.waitFor(async()=>assert.equal((await store.db.get("SELECT count(*) n FROM runtime_state WHERE key LIKE 'mobile-layout:%'"))!.n,0));
  assert.equal(parse.mock.callCount(),2);
  assert.equal((await store.db.get("SELECT count(*) n FROM runtime_state WHERE key LIKE 'mobile-layout:%'"))!.n,0);

  // A single parser failure keeps its own marker but cannot strand siblings.
  const retry=article(),sibling=article();
  parse.mock.mockImplementationOnce(()=>{throw new Error('generated parser interruption');});
  assert.equal((await node.batchBody([retry,sibling])).acked.length,2);
  await t.waitFor(async()=>assert.equal((await store.db.get("SELECT count(*) n FROM runtime_state WHERE key LIKE 'mobile-layout:%'"))!.n,1),{timeout:100});
  assert.equal(parse.mock.callCount(),4);
  assert.equal((await store.db.get("SELECT count(*) n FROM runtime_state WHERE key LIKE 'mobile-layout:%'"))!.n,1);
  await store.flushLayoutOutputsAsync();
  assert.equal(parse.mock.callCount(),5);
  assert.equal((await store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='structured_fact' AND current=true"))!.n,4);
});

test('maintenance performs one startup sweep before the five-minute cadence',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mote-sync-maintenance-'));
  const store=await openTestStore(dir,{maintenance:true});
  const sweep=t.mock.method(store,'sweep');
  const worker=new MaintenanceWorker(store);
  try{
    for(let i=0;i<100&&worker.snapshot().status==='starting';i++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(worker.snapshot().status,'ready');
    assert.equal(sweep.mock.callCount(),1);
  }finally{await worker.close();await store.close();await rm(dir,{recursive:true,force:true});}
});

import {lockEvidence} from '../src/pg-evidence.js';

test('revocation during the capture identity lock leaves no receipt, queue or projection',async t=>{
  const node=await fixture(t),db=node.store.db;
  for(const route of ['captures/batch','captures/bundle','sync/batch','captures']){
    const {headers,id}=await pairCollector(node);
    const {kind,...capture}=node.capture();capture.source='note';
    const payload=route==='captures/bundle'?await gzipAsync(JSON.stringify(capture)+'\n'):
      route==='sync/batch'?{items:[{kind,...capture}]}:route==='captures'?capture:{captures:[capture]};
    const before=await readProjectionRevision(db,LIBRARY_REVISION);
    const entered=Promise.withResolvers<number>(),release=Promise.withResolvers<void>();
    const blocker=db.transaction(async tx=>{
      await lockEvidence(tx,[capture.id]);entered.resolve((await tx.get<{pid:number}>('SELECT pg_backend_pid() pid'))!.pid);await release.promise;
    });
    const pid=await entered.promise;
    let early:string|undefined;
    const response=node.app.inject({method:'POST',url:'/api/'+route,headers:{...headers,'x-mote-ingress-version':'2',...(Buffer.isBuffer(payload)?{'content-type':'application/gzip'}:{})},payload}).then(value=>{early=value.body;return value;});
    try{
      const end=Date.now()+5000;
      while(!await db.get("SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted AND $1=ANY(pg_blocking_pids(pid))",[pid])){
        assert.ok(!early&&Date.now()<end,'request must reach lock '+route+' '+early);
        await new Promise(resolve=>setTimeout(resolve,5));
      }
      await node.connections.revoke(id);
    }finally{release.resolve();await blocker;}
    const denied=await response;
    assert.deepEqual(await db.all('SELECT id FROM items WHERE id=$1 UNION ALL SELECT id FROM changes WHERE id=$1 UNION ALL SELECT item_id FROM pipeline_work_queue WHERE item_id=$1',[capture.id]),[],route);
    assert.equal(await readProjectionRevision(db,LIBRARY_REVISION),before);
    assert.equal(denied.statusCode,401,denied.body);
  }
});

test('one PostgreSQL-incompatible capture settles independently and retry is idempotent',async t=>{
  const node=await fixture(t);
  const captures=Array.from({length:25},()=>{const {kind,...row}=node.capture();return row;});
  captures[7].ocrText='generated\0text';
  for(const success of [201,200]){
    const response=await node.app.inject({method:'POST',url:'/api/captures/batch',headers:auth(),payload:{captures}});
    assert.equal(response.statusCode,200,response.body);
    assert.deepEqual(response.json().results.map((item:{status:number})=>item.status),captures.map((_,i)=>i===7?400:success));
    assert.equal((await node.store.evidence(captures.map(row=>row.id))).length,24);
  }
});

for(const route of ['source','file','revision'] as const)test('revocation at the library projection lock rolls back '+route,async t=>{
 const node=await fixture(t),db=node.store.db,{headers,id}=await pairCollector(node);
 const sourceId=route==='source'?'sync-notes':'sync-files';
 await node.sources.register({id:sourceId,kind:route==='source'?'custom':'local-files',name:'Generated',deviceId:'sync-device',platform:'android'});
 const before=await readProjectionRevision(db,LIBRARY_REVISION);
 const entered=Promise.withResolvers<number>(),release=Promise.withResolvers<void>();
 const blocker=db.transaction(async tx=>{
   await tx.get("SELECT FROM projection_revisions WHERE name='library' FOR UPDATE");
   entered.resolve((await tx.get<{pid:number}>('SELECT pg_backend_pid() pid'))!.pid);await release.promise;
 });
 const pid=await entered.promise;
 let early:string|undefined;
 const response=(route==='revision'?node.app.inject({method:'PUT',url:'/api/file-sync/v1/revisions',headers:{...headers,'x-mote-ingress-version':'2'},payload:{
   sourceId,previousRevision:null,sizeBytes:0,item:{externalId:'revoked',revision:'1',kind:'file',layer:'reference',title:'Generated',text:'',observedAt:at,deleted:false}
 }}):node.batch([route==='source'?{...node.sourceItem('revoked'),source:undefined}:{kind:'file',sourceId,id:'revoked',revision:'1',size:3,modifiedAt:at,inlineBase64:'YWJj'}],headers))
 .then(value=>{early=value.body;return value;});
 try{
   const end=Date.now()+5000;
   while(!await db.get("SELECT FROM pg_locks WHERE NOT granted AND $1=ANY(pg_blocking_pids(pid))",[pid])){
     assert.ok(!early&&Date.now()<end,'request must reach projection lock '+early);
     await new Promise(resolve=>setTimeout(resolve,5));
   }
   // Revocation is durable before its own navigation projection flushes.
   // That flush may itself wait behind the request's connection revision.
   const changed=Promise.withResolvers<void>(),off=node.connections.onChange(changed.resolve);
   const revocation=node.connections.revoke(id);
   try{await Promise.race([changed.promise,revocation]);assert.equal(node.connections.authenticate(headers.authorization),undefined);}
   finally{off();release.resolve();await revocation;}
 }finally{release.resolve();await blocker;}
 const denied=await response;
 assert.deepEqual(await db.all("SELECT id FROM items UNION ALL SELECT id FROM files UNION ALL SELECT id FROM changes"),[]);
 assert.equal(await readProjectionRevision(db,LIBRARY_REVISION),before);
 if(route==='revision')assert.equal(denied.statusCode,401,denied.body);
 else{
   assert.equal(denied.statusCode,200,denied.body);
   assert.deepEqual(denied.json().acked,[]);
   assert.deepEqual(denied.json().failed,[{id:'revoked',kind:route==='file'?'file':'source_item',code:401,error:'unauthorized',retryable:false}]);
 }
});

test('an invalid private owner description rejects only its own member',async t=>{
 const node=await fixture(t);
 const captures=Array.from({length:25},(_,i)=>{const {kind,...row}=node.capture();return {...row,...(i===7?{metadata:{version:1,observedAt:at,ownerDescription:'a\0b'}}:{})};});
 for(const status of [201,200]){
   const response=await node.app.inject({method:'POST',url:'/api/captures/batch',headers:auth(),payload:{captures}});
   assert.equal(response.statusCode,200,response.body);
   assert.deepEqual(response.json().results.map((item:{status:number})=>item.status),captures.map((_,i)=>i===7?400:status));
   assert.equal((await node.store.evidence(captures.map(row=>row.id))).length,24);
 }
});
