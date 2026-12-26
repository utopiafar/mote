import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {get as httpGet} from 'node:http';
import sharp from 'sharp';
import {FILE_PART_BYTES,type FileRevision} from '@mote/shared';
import {sha256} from '../src/evidence-store.js';
import {buildApp} from '../src/app.js';
import {configurationFromFile} from '../src/config.js';
import {serializeConfigDocument} from '@mote/shared/config-file';
import {FILE_THUMBNAIL_MAX_CONCURRENT} from '../src/file-thumbnails.js';
import {isManagedThumbnailFilename,purgeThumbnailCache} from '../src/thumbnail-cache-purge.js';

function manifest(bytes:Buffer,mimeType:string,title:string,externalId:string,revision='v1',previousRevision:string|null=null):FileRevision{
  return {sourceId:'phone',previousRevision,item:{externalId,revision,observedAt:new Date().toISOString(),title,kind:'file',layer:'original',text:'',mimeType,deleted:false},relativePath:'generated/'+title,sizeBytes:bytes.length,sha256:sha256(bytes)};
}

async function upload(app:any,headers:any,input:FileRevision,bytes:Buffer){
  const started=await app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers,payload:input});
  assert.equal(started.statusCode,200,started.body);const session=started.json();
  if(session.ack){
    assert.equal(session.ack.sha256,input.sha256);assert.equal(session.ack.sizeBytes,bytes.length);
    return session.ack;
  }
  for(let n=0;n<Math.ceil(bytes.length/FILE_PART_BYTES);n++)
    assert.equal((await app.inject({method:'PUT',url:`/api/file-sync/v1/uploads/${session.uploadId}/parts/${n}`,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes.subarray(n*FILE_PART_BYTES,(n+1)*FILE_PART_BYTES)})).statusCode,200);
  const committed=await app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${session.uploadId}/commit`,headers,payload:{}});
  assert.equal(committed.statusCode,200,committed.body);return committed.json();
}

async function setup(t:any){
  const dir=mkdtempSync(join(tmpdir(),'mote-thumbs-')),configFile=join(dir,'mote.yaml'),token='generated-thumbs-owner-token-1234567';
  writeFileSync(configFile,serializeConfigDocument({version:1,revision:0,server:{profile:'test',token},storage:{dataDir:dir},models:{deployment:{model:''}},diagnostics:{level:'silent'}}),{mode:0o600});
  const config=configurationFromFile(configFile);
  const {app,connections,files}=await buildApp(config,{agent:{configured:false,query:async()=>{throw Error();},close:async()=>{}}});
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  const headers={authorization:`Bearer ${token}`};
  const source=await app.inject({method:'POST',url:'/api/sources',headers,payload:{id:'phone',name:'Generated',kind:'local-files',deviceId:'phone',platform:'android',retention:'archive'}});
  assert.equal(source.statusCode,200,source.body);
  return {app,connections,files,headers};
}

/** Wraps files.stream so each original read suspends on control.gate at 'start' (before any byte)
 * or 'end' (after the last byte is delivered). control is mutable so one wrap serves several holds. */
function gateOriginalReads(files:any,control:{position:'start'|'end';gate:Promise<void>}){
  const original=files.stream.bind(files);
  const stats={byId:new Map<string,number>(),live:0,peak:0,held:0};
  files.stream=((id:string,start?:number,end?:number)=>{
    stats.byId.set(id,(stats.byId.get(id)??0)+1);stats.live++;stats.peak=Math.max(stats.peak,stats.live);
    const real=original(id,start,end);
    return Readable.from((async function*(){
      try{
        if(control.position==='start'){stats.held++;await control.gate;}
        for await(const chunk of real)yield chunk;
        if(control.position==='end'){stats.held++;await control.gate;}
      }finally{stats.live--;}
    })());
  }) as typeof files.stream;
  return {stats,restore:()=>{files.stream=original;}};
}

const defer=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return{promise,resolve};};
async function until(condition:()=>boolean|Promise<boolean>,what:string){const deadline=Date.now()+10000;while(!await condition()){assert.ok(Date.now()<deadline,'timed out waiting for '+what);await new Promise(r=>setTimeout(r,10));}}

test('file thumbnail honors the content-route access contract and caches by original identity',async t=>{
  const {app,connections,files,headers}=await setup(t);

  const png=await sharp({create:{width:3000,height:2000,channels:3,background:{r:40,g:80,b:160}}}).png().toBuffer();
  const ack=await upload(app,headers,manifest(png,'image/png','photo.png','content://generated/photo'),png);

  const original=files.stream.bind(files);let reads=0;
  files.stream=((id:string,start?:number,end?:number)=>{reads++;return original(id,start,end);}) as typeof files.stream;

  const first=await app.inject({url:`/api/files/${ack.id}/thumbnail`,headers});
  assert.equal(first.statusCode,200,first.body);assert.match(String(first.headers['content-type']),/^image\/jpeg/);
  const meta=await sharp(first.rawPayload).metadata();
  assert.ok(Math.max(meta.width!,meta.height!)<=480,`longest edge ${meta.width}x${meta.height}`);

  const second=await app.inject({url:`/api/files/${ack.id}/thumbnail`,headers});
  assert.equal(second.statusCode,200);assert.equal(reads,1,'second request must reuse the cached thumbnail');
  assert.deepEqual(second.rawPayload,first.rawPayload);

  const inventory=(await app.inject({url:'/api/features',headers})).json();
  assert.ok(inventory.capabilities.some((c:any)=>c.id==='http:GET:/api/files/:id/thumbnail'));

  const text=Buffer.from('generated plain text'),textAck=await upload(app,headers,manifest(text,'text/plain','note.txt','content://generated/note'),text);
  assert.equal((await app.inject({url:`/api/files/${textAck.id}/thumbnail`,headers})).statusCode,404);

  const big=Buffer.alloc(32*1024*1024+1,9),bigAck=await upload(app,headers,manifest(big,'image/png','huge.png','content://generated/huge'),big);
  assert.equal((await app.inject({url:`/api/files/${bigAck.id}/thumbnail`,headers})).statusCode,413);

  assert.equal((await app.inject({url:`/api/files/${ack.id}/thumbnail`})).statusCode,(await app.inject({url:`/api/files/${ack.id}/content`})).statusCode);
  assert.equal((await app.inject({url:`/api/files/${ack.id}/thumbnail?deviceId=other`,headers})).statusCode,(await app.inject({url:`/api/files/${ack.id}/content?deviceId=other`,headers})).statusCode);

  const {invitation}=connections.invite({label:'Generated device',serverUrl:'http://127.0.0.1:57569',deviceId:'other'});
  const device=await connections.redeem({code:invitation.code,deviceId:'other',deviceName:'Generated',platform:'android'});
  const deviceHeaders={authorization:`Bearer ${device.token}`};
  assert.equal((await app.inject({url:`/api/files/${ack.id}/thumbnail`,headers:deviceHeaders})).statusCode,(await app.inject({url:`/api/files/${ack.id}/content`,headers:deviceHeaders})).statusCode);
  await connections.revoke(device.credentialId);
  assert.equal((await app.inject({url:`/api/files/${ack.id}/thumbnail`,headers:deviceHeaders})).statusCode,(await app.inject({url:`/api/files/${ack.id}/content`,headers:deviceHeaders})).statusCode);

  await app.inject({method:'DELETE',url:`/api/files/${ack.id}`,headers});
  assert.equal((await app.inject({url:`/api/files/${ack.id}/thumbnail`,headers})).statusCode,(await app.inject({url:`/api/files/${ack.id}/content`,headers})).statusCode);
  assert.equal((await app.inject({url:`/api/files/${ack.id}/thumbnail`,headers})).statusCode,404);
});

test('file thumbnail applies EXIF orientation before resizing',async t=>{
  const {app,headers}=await setup(t);

  const rotated=await sharp({create:{width:3000,height:2000,channels:3,background:{r:40,g:80,b:160}}}).jpeg().withMetadata({orientation:6}).toBuffer();
  const rotatedAck=await upload(app,headers,manifest(rotated,'image/jpeg','rotated.jpg','content://generated/rotated'),rotated);
  const rotatedRes=await app.inject({url:`/api/files/${rotatedAck.id}/thumbnail`,headers});
  assert.equal(rotatedRes.statusCode,200,rotatedRes.body);
  const rotatedMeta=await sharp(rotatedRes.rawPayload).metadata();
  assert.equal(Math.max(rotatedMeta.width!,rotatedMeta.height!),480);
  assert.ok(rotatedMeta.height!>rotatedMeta.width!,`orientation 6 must produce a portrait thumbnail, got ${rotatedMeta.width}x${rotatedMeta.height}`);

  const width=600,height=400,raster=Buffer.alloc(width*height*3);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){const i=(y*width+x)*3;if(x<width/2){raster[i]=220;raster[i+1]=20;raster[i+2]=20;}else{raster[i]=20;raster[i+1]=20;raster[i+2]=220;}}
  const mirrored=await sharp(raster,{raw:{width,height,channels:3}}).jpeg().withMetadata({orientation:2}).toBuffer();
  const mirroredAck=await upload(app,headers,manifest(mirrored,'image/jpeg','mirrored.jpg','content://generated/mirrored'),mirrored);
  const mirroredRes=await app.inject({url:`/api/files/${mirroredAck.id}/thumbnail`,headers});
  assert.equal(mirroredRes.statusCode,200,mirroredRes.body);
  const mirroredMeta=await sharp(mirroredRes.rawPayload).metadata();
  const left=await sharp(mirroredRes.rawPayload).extract({left:0,top:0,width:20,height:mirroredMeta.height!}).resize(1,1).raw().toBuffer();
  const right=await sharp(mirroredRes.rawPayload).extract({left:mirroredMeta.width!-20,top:0,width:20,height:mirroredMeta.height!}).resize(1,1).raw().toBuffer();
  assert.ok(left[2]>left[0]+50,`EXIF flip must put the blue half on the left, got ${Array.from(left)}`);
  assert.ok(right[0]>right[2]+50,`EXIF flip must put the red half on the right, got ${Array.from(right)}`);
});

test('file thumbnail rejects originals whose decoded format does not match the declared image type',async t=>{
  const {app,headers}=await setup(t);
  const png=await sharp({create:{width:64,height:32,channels:3,background:{r:10,g:20,b:30}}}).png().toBuffer();
  const jpeg=await sharp({create:{width:64,height:32,channels:3,background:{r:10,g:20,b:30}}}).jpeg().toBuffer();
  const tiff=await sharp({create:{width:64,height:32,channels:3,background:{r:10,g:20,b:30}}}).tiff().toBuffer();
  const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#0a141e"/></svg>');
  for(const [bytes,mime,title]of[[jpeg,'image/png','jpeg-as-png.png'],[tiff,'image/png','tiff-as-png.png'],[svg,'image/png','svg-as-png.png'],[png,'image/jpeg','png-as-jpeg.jpg']]as[Buffer,string,string][]){
    const ack=await upload(app,headers,manifest(bytes,mime,title,'content://generated/'+title),bytes);
    const res=await app.inject({url:`/api/files/${ack.id}/thumbnail`,headers});
    assert.equal(res.statusCode,404,`${title} must not render, got ${res.statusCode}`);
  }
  const okAck=await upload(app,headers,manifest(png,'image/png','declared-png.png','content://generated/declared-png'),png);
  assert.equal((await app.inject({url:`/api/files/${okAck.id}/thumbnail`,headers})).statusCode,200,'a matching PNG must still render');
});

test('file thumbnail shares same-original misses and bounds concurrent renders',async t=>{
  const {app,files,headers}=await setup(t);
  const ids:string[]=[];
  for(let n=0;n<5;n++){
    const png=await sharp({create:{width:40+n,height:30,channels:3,background:{r:20+n*30,g:40,b:60}}}).png().toBuffer();
    ids.push((await upload(app,headers,manifest(png,'image/png',`miss-${n}.png`,`content://generated/miss-${n}`),png)).id);
  }
  const control:{position:'start'|'end';gate:Promise<void>}={position:'start',gate:Promise.resolve()};
  const {stats,restore}=gateOriginalReads(files,control);
  t.after(restore);
  const gate=defer();control.gate=gate.promise;

  const pending=[ids[0],ids[0],ids[0],ids[1],ids[2],ids[3],ids[4]].map(id=>app.inject({url:`/api/files/${id}/thumbnail`,headers}));
  await until(()=>stats.held>=FILE_THUMBNAIL_MAX_CONCURRENT,'render slots to fill');
  await new Promise(r=>setTimeout(r,150));
  assert.equal(stats.held,FILE_THUMBNAIL_MAX_CONCURRENT,'queued misses must wait for a render slot before reading originals');
  assert.equal(stats.byId.get(ids[0]),1,'concurrent misses for one original share a single read+render');
  gate.resolve();
  const responses=await Promise.all(pending);
  for(const res of responses)assert.equal(res.statusCode,200,res.body);
  assert.deepEqual(responses[1].rawPayload,responses[0].rawPayload);
  assert.deepEqual(responses[2].rawPayload,responses[0].rawPayload);
  assert.equal(stats.byId.size,5,'every distinct original renders exactly once');
  assert.equal(stats.peak,FILE_THUMBNAIL_MAX_CONCURRENT,'never more than the render limit read originals at once');
});

test('file thumbnail re-checks access when a held render finishes after revocation or deletion',async t=>{
  const {app,connections,files,headers}=await setup(t);
  const png=await sharp({create:{width:800,height:600,channels:3,background:{r:60,g:120,b:180}}}).png().toBuffer();
  const ack=await upload(app,headers,manifest(png,'image/png','held.png','content://generated/held'),png);
  // An owner-scoped device credential can reach this route while active; collector
  // credentials are rejected by the ingress route allowlist before the handler runs.
  const {invitation}=connections.invite({label:'Generated device',serverUrl:'http://127.0.0.1:57569',deviceId:'phone'});
  const device=await connections.redeem({code:invitation.code,deviceId:'phone',deviceName:'Generated',platform:'android'});
  const deviceHeaders={authorization:`Bearer ${device.token}`};

  const control:{position:'start'|'end';gate:Promise<void>}={position:'end',gate:Promise.resolve()};
  const {stats,restore}=gateOriginalReads(files,control);
  t.after(restore);

  const revoked=defer();control.gate=revoked.promise;
  const heldRequest=app.inject({url:`/api/files/${ack.id}/thumbnail`,headers:deviceHeaders});
  await until(()=>stats.held>=1,'held render after the original was read');
  await connections.revoke(device.credentialId);
  revoked.resolve();
  const heldResponse=await heldRequest;
  assert.equal(heldResponse.statusCode,(await app.inject({url:`/api/files/${ack.id}/content`,headers:deviceHeaders})).statusCode);
  assert.notEqual(heldResponse.statusCode,200,'a revoked credential must not receive the rendered JPEG');
  assert.doesNotMatch(String(heldResponse.headers['content-type']),/image\/jpeg/);

  const png2=await sharp({create:{width:700,height:500,channels:3,background:{r:120,g:60,b:30}}}).png().toBuffer();
  const ack2=await upload(app,headers,manifest(png2,'image/png','held-again.png','content://generated/held-again'),png2);
  const removed=defer();control.gate=removed.promise;
  const deleteRequest=app.inject({url:`/api/files/${ack2.id}/thumbnail`,headers});
  await until(()=>stats.held>=2,'second held render after the original was read');
  assert.equal((await app.inject({method:'DELETE',url:`/api/files/${ack2.id}`,headers})).statusCode,200);
  removed.resolve();
  const deleteResponse=await deleteRequest;
  assert.equal(deleteResponse.statusCode,(await app.inject({url:`/api/files/${ack2.id}/content`,headers})).statusCode);
  assert.equal(deleteResponse.statusCode,404,'a deleted original must not return the rendered JPEG');
  const cacheDir=join(files.store.directory,'cache','thumbnails');
  const remaining=existsSync(cacheDir)?readdirSync(cacheDir):[];
  assert.equal(remaining.some(name=>name.startsWith(`a-${ack2.sha256}-`)),false,'in-flight render finishing after deletion must not write a thumbnail to disk');
});

test('file thumbnail re-checks each requester after a held render fails',async t=>{
  const {app,connections,files,headers}=await setup(t);
  const oversized=await sharp({create:{width:5000,height:5000,channels:3,background:'#123456'}}).png().toBuffer();
  const samples=[['malformed',Buffer.from('not a PNG')],['over-pixel-limit',oversized]] as const;
  const control:{position:'start'|'end';gate:Promise<void>}={position:'end',gate:Promise.resolve()};
  const {stats,restore}=gateOriginalReads(files,control);
  try{
    for(const [name,bytes] of samples){
      const ack=await upload(app,headers,manifest(bytes,'image/png',name+'.png','content://generated/'+name),bytes);
      const {invitation}=connections.invite({label:'Generated device',serverUrl:'http://127.0.0.1:57569',deviceId:'phone'});
      const device=await connections.redeem({code:invitation.code,deviceId:'phone',deviceName:'Generated',platform:'android'});
      const deviceHeaders={authorization:`Bearer ${device.token}`},gate=defer(),heldBefore=stats.held;
      control.gate=gate.promise;
      const ownerRequest=app.inject({url:`/api/files/${ack.id}/thumbnail`,headers});
      const deviceRequest=app.inject({url:`/api/files/${ack.id}/thumbnail`,headers:deviceHeaders});
      try{
        await until(()=>stats.held>heldBefore,'failed image read held before decode');
        await connections.revoke(device.credentialId);
      }finally{gate.resolve();}
      const [ownerResponse,deviceResponse]=await Promise.all([ownerRequest,deviceRequest]);
      assert.equal(ownerResponse.statusCode,404,name+' retains the decode error for the authorized owner');
      const content=await app.inject({url:`/api/files/${ack.id}/content`,headers:deviceHeaders});
      assert.equal(content.statusCode,401);
      assert.equal(deviceResponse.statusCode,content.statusCode,name+' must return current authorization failure');
      assert.doesNotMatch(String(deviceResponse.headers['content-type']),/image\/jpeg/);
      assert.equal(stats.byId.get(ack.id),1,'both requesters share the failing render');
    }
  }finally{restore();}
});

test('file thumbnail keeps black marks visible on transparent PNG, WebP and GIF originals',async t=>{
  const {app,headers}=await setup(t);
  const width=120,height=80,rgba=Buffer.alloc(width*height*4);
  for(let y=20;y<60;y++)for(let x=40;x<80;x++)rgba[(y*width+x)*4+3]=255;
  for(const format of ['png','webp','gif'] as const){
    const bytes=await sharp(rgba,{raw:{width,height,channels:4}}).toFormat(format).toBuffer();
    const ack=await upload(app,headers,manifest(bytes,'image/'+format,'mark.'+format,'content://generated/mark.'+format),bytes);
    const response=await app.inject({url:`/api/files/${ack.id}/thumbnail`,headers});
    assert.equal(response.statusCode,200,response.body);
    const {data,info}=await sharp(response.rawPayload).raw().toBuffer({resolveWithObject:true});
    const pixel=(x:number,y:number)=>Array.from(data.subarray((y*info.width+x)*info.channels,(y*info.width+x)*info.channels+3));
    assert.ok(pixel(10,10).every(v=>v>235),format+' transparent background must become light');
    assert.ok(pixel(60,40).every(v=>v<20),format+' black mark must remain dark and visible');
  }
});

function thumbnailOverTcp(base:string,id:string,headers:Record<string,string>){
  let cancel!:()=>void;
  const response=new Promise<{status:number;bytes:Buffer}|null>((resolve,reject)=>{
    let cancelled=false;
    const request=httpGet(`${base}/api/files/${id}/thumbnail`,{headers,agent:false},res=>{
      const parts:Buffer[]=[];
      res.on('data',part=>parts.push(part));
      res.on('end',()=>resolve({status:res.statusCode!,bytes:Buffer.concat(parts)}));
      res.on('error',error=>cancelled?resolve(null):reject(error));
    });
    request.on('error',error=>cancelled?resolve(null):reject(error));
    cancel=()=>{cancelled=true;request.destroy();};
  });
  return {response,cancel};
}

test('file thumbnail discards disconnected queued HTTP work and retains coalesced live requesters',async t=>{
  const {app,files,headers}=await setup(t);
  const ids:string[]=[];
  for(let n=0;n<12;n++){
    const bytes=await sharp({create:{width:40+n,height:30,channels:3,background:'#123456'}}).png().toBuffer();
    ids.push((await upload(app,headers,manifest(bytes,'image/png',`tcp-${n}.png`,`content://generated/tcp-${n}`),bytes)).id);
  }
  const base=await app.listen({host:'127.0.0.1',port:0});
  const seen=new Map<string,number>(),closed=new Map<string,number>();
  const observe=(req:any,res:any)=>{
    const id=req.url.split('/')[3];seen.set(id,(seen.get(id)??0)+1);
    res.once('close',()=>closed.set(id,(closed.get(id)??0)+1));
  };
  app.server.on('request',observe);
  const blockers=defer(),later=defer();
  const control:{position:'start'|'end';gate:Promise<void>}={position:'start',gate:blockers.promise};
  const {stats,restore}=gateOriginalReads(files,control);
  const clients:ReturnType<typeof thumbnailOverTcp>[]=[];
  const request=(id:string)=>{const client=thumbnailOverTcp(base,id,headers);clients.push(client);return client;};
  try{
    const active=ids.slice(0,4).map(request);
    await until(()=>stats.held===4,'four active TCP renders');
    control.gate=later.promise;
    const abandonedIds=ids.slice(4,10),abandoned=abandonedIds.map(request);
    const sharedGone=request(ids[10]),sharedLive=request(ids[10]);
    await until(()=>abandonedIds.every(id=>seen.has(id))&&seen.get(ids[10])===2,'all queued HTTP requests to reach the server');
    assert.equal(stats.byId.size,4,'queued requests must not read originals');
    for(const client of [...abandoned,sharedGone])client.cancel();
    await until(()=>abandonedIds.every(id=>closed.has(id))&&closed.get(ids[10])===1,'server observes actual TCP disconnects');
    const visible=request(ids[11]),retry=request(abandonedIds[0]);
    await until(()=>seen.has(ids[11])&&seen.get(abandonedIds[0])===2,'new visible requests arrive');
    blockers.resolve();
    await until(()=>stats.byId.has(ids[11])&&stats.byId.has(abandonedIds[0])&&stats.byId.has(ids[10]),'visible and shared requests get freed slots');
    for(const id of abandonedIds.slice(1))assert.equal(stats.byId.has(id),false,'disconnected job must never read its original');
    assert.equal(stats.byId.get(ids[10]),1,'one disconnect must retain work for its live coalesced requester');
    assert.equal(stats.byId.get(abandonedIds[0]),1,'a fresh requester can recreate an abandoned job');
    assert.ok(stats.peak<=FILE_THUMBNAIL_MAX_CONCURRENT,'TCP lifecycle keeps the four-render limit');
    later.resolve();
    for(const result of await Promise.all([...active,sharedLive,visible,retry].map(client=>client.response)))assert.equal(result?.status,200);
    // After draining the queue, a new distinct miss must still have a usable slot.
    const extra=await sharp({create:{width:55,height:20,channels:3,background:'#abcdef'}}).png().toBuffer();
    const extraAck=await upload(app,headers,manifest(extra,'image/png','after-drain.png','content://generated/after-drain'),extra);
    assert.equal((await request(extraAck.id).response)?.status,200);
  }finally{
    blockers.resolve();later.resolve();
    for(const client of clients)client.cancel();
    await Promise.allSettled(clients.map(client=>client.response));
    app.server.off('request',observe);restore();
  }
});

test('file thumbnails negotiate WebP, support ETag 304 with live access checks, and persist on disk across restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-thumbs-persist-')),configFile=join(dir,'mote.yaml'),token='generated-thumbs-persist-token-12345';
  writeFileSync(configFile,serializeConfigDocument({version:1,revision:0,server:{profile:'test',token},storage:{dataDir:dir},models:{deployment:{model:''}},diagnostics:{level:'silent'}}),{mode:0o600});
  t.after(()=>{rmSync(dir,{recursive:true,force:true});});
  const headers={authorization:`Bearer ${token}`};
  const open=async()=>{
    const config=configurationFromFile(configFile);
    return await buildApp(config,{agent:{configured:false,query:async()=>{throw Error();},close:async()=>{}}});
  };

  let ackId='';
  let webpBytes:Buffer;
  let webpEtag='';
  const firstRun=await open();
  try{
    assert.equal((await firstRun.app.inject({method:'POST',url:'/api/sources',headers,payload:{id:'phone',name:'Generated',kind:'local-files',deviceId:'phone',platform:'android',retention:'archive'}})).statusCode,200);
    const png=await sharp({create:{width:900,height:600,channels:3,background:{r:30,g:120,b:200}}}).png().toBuffer();
    const ack=await upload(firstRun.app,headers,manifest(png,'image/png','persist.png','content://generated/persist'),png);
    ackId=ack.id;

    const webp=await firstRun.app.inject({url:`/api/files/${ackId}/thumbnail`,headers:{...headers,accept:'image/webp,image/*;q=0.8'}});
    assert.equal(webp.statusCode,200,webp.body);
    assert.match(String(webp.headers['content-type']),/^image\/webp/);
    assert.match(String(webp.headers.vary),/Accept/i);
    assert.equal(webp.headers['cache-control'],'no-store');
    webpEtag=String(webp.headers.etag);
    assert.match(webpEtag,/^"thumb-[a-f0-9]{24}"$/);
    webpBytes=webp.rawPayload;
    assert.equal((await sharp(webpBytes).metadata()).format,'webp');

    const jpegFallback=await firstRun.app.inject({url:`/api/files/${ackId}/thumbnail`,headers:{...headers,accept:'image/webp;q=0, image/jpeg'}});
    assert.equal(jpegFallback.statusCode,200);
    assert.match(String(jpegFallback.headers['content-type']),/^image\/jpeg/);
    assert.notEqual(String(jpegFallback.headers.etag),webpEtag);

    const notModified=await firstRun.app.inject({url:`/api/files/${ackId}/thumbnail`,headers:{...headers,accept:'image/webp', 'if-none-match':webpEtag}});
    assert.equal(notModified.statusCode,304);
    assert.equal(notModified.rawPayload.length,0);

    const cacheDir=join(dir,'cache','thumbnails');
    const files=readdirSync(cacheDir);
    assert.ok(files.length>=2,'expected cached webp and jpeg files on disk');
    assert.ok(files.every(name=>/^a-[a-f0-9]{64}-png-(?:webp|jpeg)\.plain$/.test(name)),'vault stores .plain thumbnails');
  }finally{
    await firstRun.app.close();
  }

  // Reopen server: disk cache serves the thumbnail without reading the original file stream.
  const secondRun=await open();
  try{
    let originalReads=0;
    const origStream=secondRun.files.stream.bind(secondRun.files);
    secondRun.files.stream=((id:string,start?:number,end?:number)=>{originalReads++;return origStream(id,start,end);}) as typeof secondRun.files.stream;

    const fromDisk=await secondRun.app.inject({url:`/api/files/${ackId}/thumbnail`,headers:{...headers,accept:'image/webp'}});
    assert.equal(fromDisk.statusCode,200);
    assert.equal(originalReads,0,'restarted server should hit encrypted disk thumbnail cache without reading original');
    assert.deepEqual(fromDisk.rawPayload,webpBytes);

    // Also render a capture screenshot thumbnail so we verify capture blob purge too.
    const capPng=await sharp({create:{width:640,height:360,channels:3,background:{r:120,g:40,b:80}}}).png().toBuffer();
    const capId='11111111-2222-4333-8444-555555555555';
    await secondRun.store.ingest({id:capId,deviceId:'phone',deviceName:'Phone',platform:'android',source:'screen',capturedAt:'2026-10-20T00:00:00Z',durationMs:0,appId:'com.test',appName:'Test',windowTitle:'Shot',ocrText:'',privacy:{excluded:false,redacted:false,mode:'none'},imageBase64:capPng.toString('base64'),imageMime:'image/png'});
    const capThumb=await secondRun.app.inject({url:`/api/capture-browser/${capId}/image?thumbnail=1`,headers:{...headers,accept:'image/webp'}});
    assert.equal(capThumb.statusCode,200);
    const cacheDir=join(dir,'cache','thumbnails');
    assert.ok(readdirSync(cacheDir).some(name=>/^b-[a-f0-9]{64}-webp\.plain$/.test(name)),'capture thumbnail persisted on disk');

    // Deleting the file immediately purges its persisted thumbnails from disk and revokes 304.
    assert.equal((await secondRun.app.inject({method:'DELETE',url:`/api/files/${ackId}`,headers})).statusCode,200);
    assert.equal(readdirSync(cacheDir).some(name=>name.startsWith('a-')),false,'file deletion must purge all file thumbnails from disk');
    const afterDelete=await secondRun.app.inject({url:`/api/files/${ackId}/thumbnail`,headers:{...headers,accept:'image/webp','if-none-match':webpEtag}});
    assert.equal(afterDelete.statusCode,404,'live access check must override 304 after deletion');

    // Deleting the capture immediately purges its persisted blob thumbnails from disk too.
    await secondRun.store.delete(capId);
    assert.equal(readdirSync(cacheDir).length,0,'capture deletion must purge remaining capture thumbnails from disk');
  }finally{
    await secondRun.app.close();
  }
});

test('thumbnail cache purge manages only self-describing filenames and ignores retired opaque hashes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-thumb-purge-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const liveHash='a'.repeat(64),staleHash='b'.repeat(64),legacyHash='c'.repeat(64);
  const liveName=`a-${liveHash}-webp.plain`,staleName=`a-${staleHash}-jpeg.plain`,legacyPlain=`${legacyHash}.plain`,legacyAes=`${legacyHash}.aes`;
  assert.equal(isManagedThumbnailFilename(liveName),true);
  assert.equal(isManagedThumbnailFilename(staleName),true);
  assert.equal(isManagedThumbnailFilename(legacyPlain),false);
  assert.equal(isManagedThumbnailFilename(legacyAes),false);
  for(const name of [liveName,staleName,legacyPlain,legacyAes])writeFileSync(join(dir,name),'x');
  assert.equal(purgeThumbnailCache(dir,'a',new Set([liveHash])),1);
  assert.deepEqual(readdirSync(dir).sort(),[liveName,legacyAes,legacyPlain].sort());
});
