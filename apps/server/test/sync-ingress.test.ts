import test,{type TestContext,mock} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os,{tmpdir} from 'node:os';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {gzip} from 'node:zlib';
import {promisify} from 'node:util';
import {performance} from 'node:perf_hooks';
import sharp from 'sharp';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {StoreError} from '../src/evidence-store.js';
import {syncBatchResponseSchema,type SyncCaptureItem,type SyncFileItem,type SyncSourceItem} from '@mote/shared';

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
  sources.register({id:'sync-files',name:'Generated files',deviceId:'sync-device',kind:'local-files',platform:'android'});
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
  assert.equal(store.evidence([capture.id])[0].deviceId,'sync-device');
  assert.equal(sources.getItem('sync-notes','source-record')?.revision,'1');
  assert.equal(sources.getItem('sync-notes','another-record')?.revision,'1');
  assert.equal(files.version(body.acked[2].id).source_id,'sync-files');
  assert.equal((await send()).json().duplicates.length,4);
  const next={...node.sourceItem('source-record','2'),source:undefined};
  assert.equal((await node.batchBody([next],headers)).acked.length,1);
});

test('a device source already registered to another device cannot receive collector captures',async t=>{
  const node=await fixture(t);
  const {headers}=await pairCollector(node);
  node.sources.register({id:'device:sync-device',deviceId:'different',name:'Private',kind:'custom',platform:'android'});
  const capture={...node.capture(),source:'screen'};
  assert.equal((await node.batch([capture],headers)).statusCode,403);
  assert.equal(node.store.evidence([capture.id]).length,0);
});

test('every collector item is authorized before dedup, blob probes, inline staging or first registration',async t=>{
  const node=await fixture(t),{sources,store,app}=node;
  const {headers}=await pairCollector(node,'sync-device',['device:sync-device','sync-notes','foreign','wrong-platform','missing','paused']);
  for(const [id,deviceId,platform] of [['foreign','other','android'],['wrong-platform','sync-device','linux'],['unlisted','sync-device','android'],['paused','sync-device','android']]){
    sources.register({id,deviceId,platform,name:id,kind:'local-files',enabled:id!=='paused'});
  }
  const own={...node.capture(),source:'screen'},pending=node.sourceItem('pending');
  const file={kind:'file',sourceId:'foreign',id:'generated',revision:'1',size:3,inlineBase64:'YWJj',modifiedAt:at};
  const foreign={...node.capture(),source:'screen',deviceId:'other'};
  assert.equal((await node.batchBody([foreign])).acked.length,1);
  const cursor=store.changeCursor();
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
    assert.equal(store.changeCursor(),cursor);
    assert.equal(store.evidence([own.id]).length,0);
    assert.throws(()=>sources.getSource('sync-notes'),{statusCode:404});
    assert.throws(()=>store.assets.get(sha256(Buffer.from('abc'))),{statusCode:404});
  }
  assert.equal(store.evidence([foreign.id])[0].deviceId,'other');
  const scoped=await pairCollector(node,'sync-device',['sync-notes']);
  assert.equal((await node.batch([own],scoped.headers)).statusCode,403,'implicit device capture source must be granted');
  assert.equal((await node.batch([pending],scoped.headers)).statusCode,200);
  assert.equal((await node.batch([pending],headers)).statusCode,401);
  const register=await app.inject({method:'POST',url:'/api/sources',headers:scoped.headers,payload:{...pending.source,id:'unlisted-new'}});
  assert.equal(register.statusCode,403,'registration cannot bypass the invitation grant');
  assert.deepEqual((await app.inject({url:'/api/sources',headers:scoped.headers})).json().items.map((s:{id:string})=>s.id),['sync-notes']);
});

test('collector revocation during blob preparation cancels publication and leaves no reusable asset',async t=>{
  const node=await fixture(t),{app,store,image}=node;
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
  assert.throws(()=>store.assets.get(hash),{statusCode:404});
});

test('a collector must supply verified blob bytes before HEAD or batch can see them, even after rotation',async t=>{
  const node=await fixture(t),{app,image,store,sources}=node;
  const {headers}=await pairCollector(node);
  const hash=sha256(image),url='/api/sync/blobs/'+hash;
  const head=(h=headers)=>app.inject({method:'HEAD',url,headers:h});
  const put=(bytes:Buffer,h=headers)=>app.inject({method:'PUT',url,headers:{...h,'content-type':'application/octet-stream'},payload:bytes});
  const own={...node.capture(),source:'screen',imageMime:'image/png',blobSha256:hash,ocrText:''};
  const file={kind:'file',sourceId:'sync-files',id:'pic.png',revision:'1',size:image.length,modifiedAt:at,blobSha256:hash};
  sources.register({id:'sync-files',deviceId:'sync-device',platform:'android',kind:'local-files',name:'Generated'});
  const absent=await node.batchBody([own,file],headers);
  assert.deepEqual(absent.missingBlobs,[hash]);
  assert.deepEqual(absent.failed.map(f=>f.error),['missing_blob','missing_blob']);
  const ownerCapture={...node.capture(),deviceId:'private',imageBase64:image.toString('base64'),imageMime:'image/png'};
  assert.equal((await node.batchBody([ownerCapture])).acked.length,1);
  const metadata=store.assets.get(hash);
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
  assert.deepEqual(store.assets.get(hash),metadata);
  assert.deepEqual(store.assets.read(hash),image);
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
    assert.deepEqual(node.store.assets.read(hash),image);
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
      assert.equal(store.evidence([row.id]).length,valid?1:0);
    }
  }
});

test('batch accepts inline captures, acknowledges idempotent resends and reports cursors',async t=>{
  const node=await fixture(t),{batch,store}=node;
  const before=store.changeCursor();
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
  assert.equal(store.evidence([item.id])[0].ocrText,'Generated sync capture text');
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
  assert.equal(store.evidence([item.id])[0].blobHash,hash,'the stored evidence keeps the content-addressed reference');
});

test('batch admits inline and blob-backed file originals through the 1-RTT revision transaction',async t=>{
  const node=await fixture(t),{files,sources}=node;
  sources.register({id:'generated-files',name:'Generated files',kind:'local-files',deviceId:'sync-device',platform:'android'});
  const text=Buffer.from('Generated inline original text');
  const inlineItem:SyncFileItem={kind:'file',sourceId:'generated-files',id:'inline.txt',revision:'1',title:'inline.txt',mime:'text/plain',size:text.length,modifiedAt:at,inlineBase64:text.toString('base64')};
  const first=await node.batchBody([inlineItem]);
  assert.equal(first.failed.length,0,JSON.stringify(first.failed));
  assert.equal(first.acked.length,1);
  assert.deepEqual(first.acked[0],{id:first.acked[0].id,kind:'file',sourceId:'generated-files',externalId:'inline.txt',revision:'1',duplicate:false});
  assert.equal(files.version(first.acked[0].id).source_id,'generated-files');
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
  assert.equal(files.version(committed.acked[0].id).object_hash,hash);
});

test('batch source items register their source on first send and upsert idempotently',async t=>{
  const node=await fixture(t),{sources}=node;
  const item=node.sourceItem('n1');
  const first=await node.batchBody([item]);
  assert.equal(first.failed.length,0,JSON.stringify(first.failed));
  assert.equal(first.acked.length,1);
  assert.deepEqual(first.acked[0],{id:first.acked[0].id,kind:'source_item',sourceId:'sync-notes',externalId:'n1',revision:'1',duplicate:false});
  assert.equal(sources.getSource('sync-notes').name,'Sync notes');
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
  const originalPrepare=store.prepare.bind(store);
  const prepareSpy=mock.method(store,'prepare',((raw:unknown)=>String((raw as {id?:string}).id)===failing.id?Promise.reject(new StoreError('Simulated internal failure',500)):originalPrepare(raw)) as typeof store.prepare);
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
