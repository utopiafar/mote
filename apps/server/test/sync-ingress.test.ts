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

test('blob PUT and HEAD form the content-addressed upload lifecycle',async t=>{
  const node=await fixture(t),{app,image}=node;
  const hash=sha256(image);
  assert.equal((await app.inject({method:'PUT',url:`/api/sync/blobs/${hash}`,payload:image,headers:{'content-type':'application/octet-stream'}})).statusCode,401,'the unified blob transport still requires owner authorization');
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

test('GET /api/sync/endpoints requires owner auth and returns serverVersion and lanUrls',async t=>{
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
