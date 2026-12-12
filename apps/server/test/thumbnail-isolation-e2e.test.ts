import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {FILE_PART_BYTES,type FileRevision} from '@mote/shared';
import {serializeConfigDocument} from '@mote/shared/config-file';
import {buildApp} from '../src/app.js';
import {configurationFromFile} from '../src/config.js';
import {sha256} from '../src/evidence-store.js';

function fileManifest(bytes:Buffer,mimeType:string,title:string,externalId:string):FileRevision{
  return {
    sourceId:'thumb-e2e',
    previousRevision:null,
    item:{externalId,revision:'v1',observedAt:new Date().toISOString(),title,kind:'file',layer:'original',text:'',mimeType,deleted:false},
    relativePath:'generated/'+title,
    sizeBytes:bytes.length,
    sha256:sha256(bytes),
  };
}

async function uploadFile(app:any,headers:Record<string,string>,manifest:FileRevision,bytes:Buffer){
  const started=await app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers,payload:manifest});
  assert.equal(started.statusCode,200,started.body);
  const session=started.json();
  if(session.ack)return session.ack as {id:string;sha256:string};
  for(let part=0;part<Math.ceil(bytes.length/FILE_PART_BYTES);part++){
    const put=await app.inject({
      method:'PUT',
      url:`/api/file-sync/v1/uploads/${session.uploadId}/parts/${part}`,
      headers:{...headers,'content-type':'application/octet-stream'},
      payload:bytes.subarray(part*FILE_PART_BYTES,(part+1)*FILE_PART_BYTES),
    });
    assert.equal(put.statusCode,200,put.body);
  }
  const committed=await app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${session.uploadId}/commit`,headers,payload:{}});
  assert.equal(committed.statusCode,200,committed.body);
  return committed.json() as {id:string;sha256:string};
}

test('E2E: cold burst of large thumbnails in isolated worker processes does not stall compressed API responses',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-thumb-iso-'));
  const configFile=join(dir,'mote.yaml');
  const token='generated-thumb-iso-owner-token-123456';
  writeFileSync(configFile,serializeConfigDocument({
    version:1,
    revision:0,
    server:{profile:'test',host:'127.0.0.1',port:0,token},
    storage:{dataDir:dir},
    models:{deployment:{model:''}},
    diagnostics:{level:'silent'},
  }),{mode:0o600});
  const node=await buildApp(configurationFromFile(configFile),{
    backgroundWorker:false,
    agent:{configured:false,query:async()=>{throw Error('No model in fixtures');},close:async()=>{}},
  });
  const base=await node.app.listen({host:'127.0.0.1',port:0});
  t.after(async()=>{
    await node.app.close();
    rmSync(dir,{recursive:true,force:true});
  });

  const headers={authorization:`Bearer ${token}`};
  assert.equal((await node.app.inject({
    method:'POST',
    url:'/api/sources',
    headers,
    payload:{id:'thumb-e2e',name:'Thumb E2E',kind:'local-files',deviceId:'mac-1',platform:'macos',retention:'archive'},
  })).statusCode,200);

  // Upload 12 distinct large noisy images (~1800x1200) to force heavy cold sharp decode+resize work.
  const ids:string[]=[];
  const width=1600,height=1000;
  for(let i=0;i<12;i++){
    const raw=randomBytes(width*height*3);
    const jpeg=await sharp(raw,{raw:{width,height,channels:3}}).jpeg({quality:85}).toBuffer();
    const ack=await uploadFile(node.app,headers,fileManifest(jpeg,'image/jpeg',`heavy-${i}.jpg`,`generated://heavy-${i}`),jpeg);
    ids.push(ack.id);
  }

  // Also ingest a screen capture image to exercise both thumbnail routes under one shared cache.
  const screenImg=await sharp({create:{width:1280,height:800,channels:3,background:{r:40,g:90,b:140}}}).png().toBuffer();
  const captureId=randomUUID();
  await node.store.ingest({
    id:captureId,
    deviceId:'mac-1',
    deviceName:'Generated Mac',
    platform:'macos',
    source:'screen',
    capturedAt:new Date().toISOString(),
    durationMs:5000,
    appId:'com.synthetic.app',
    appName:'Synthetic App',
    windowTitle:'Generated Screen',
    ocrText:'Generated text',
    privacy:{excluded:false,redacted:false,mode:'local'},
    imageBase64:screenImg.toString('base64'),
    imageMime:'image/png',
  });

  // Fire all 12 cold file thumbnails + 1 capture thumbnail concurrently.
  const thumbPromises=[
    ...ids.map(id=>fetch(`${base}/api/files/${id}/thumbnail`,{headers:{...headers,accept:'image/webp'}})),
    fetch(`${base}/api/capture-browser/${captureId}/image?thumbnail=1`,{headers:{...headers,accept:'image/webp'}}),
  ];

  // Immediately race compressed multi-KB JSON API requests while thumbnails are decoding.
  const apiLatenciesMs:number[]=[];
  for(let i=0;i<10;i++){
    const started=performance.now();
    const res=await fetch(`${base}/api/features`,{headers:{...headers,'accept-encoding':'zstd, br, gzip'}});
    assert.equal(res.status,200);
    await res.json();
    apiLatenciesMs.push(performance.now()-started);
  }

  const thumbResponses=await Promise.all(thumbPromises);
  for(const res of thumbResponses){
    assert.equal(res.status,200);
    const bytes=Buffer.from(await res.arrayBuffer());
    const meta=await sharp(bytes).metadata();
    assert.equal(meta.format,'webp');
    assert.ok(Math.max(meta.width!,meta.height!)<=480);
  }

  apiLatenciesMs.sort((a,b)=>a-b);
  const medianMs=apiLatenciesMs[Math.floor(apiLatenciesMs.length/2)]!;
  assert.ok(medianMs<250,`expected concurrent compressed /api/features median < 250ms during cold thumbnail burst, got ${medianMs.toFixed(1)}ms (${apiLatenciesMs.map(n=>n.toFixed(0)).join(', ')})`);
});

test('E2E: cold async disk cache initialization handles pre-populated cache directory cleanly without blocking',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-thumb-cold-dir-'));
  const cacheDir=join(dir,'cache','thumbnails');
  mkdirSync(cacheDir,{recursive:true,mode:0o700});
  // Pre-seed 150 synthetic managed thumbnail files before Central starts.
  const dummy=await sharp({create:{width:16,height:16,channels:3,background:'#336699'}}).webp().toBuffer();
  for(let i=0;i<150;i++){
    const fakeHash=sha256(`preseeded-thumb-${i}`);
    writeFileSync(join(cacheDir,`a-${fakeHash}-png-webp.plain`),dummy,{mode:0o600});
  }

  const configFile=join(dir,'mote.yaml');
  const token='generated-thumb-cold-dir-token-123456';
  writeFileSync(configFile,serializeConfigDocument({
    version:1,
    revision:0,
    server:{profile:'test',host:'127.0.0.1',port:0,token},
    storage:{dataDir:dir},
    models:{deployment:{model:''}},
    diagnostics:{level:'silent'},
  }),{mode:0o600});
  const node=await buildApp(configurationFromFile(configFile),{
    backgroundWorker:false,
    agent:{configured:false,query:async()=>{throw Error('No model in fixtures');},close:async()=>{}},
  });
  const base=await node.app.listen({host:'127.0.0.1',port:0});
  t.after(async()=>{
    await node.app.close();
    rmSync(dir,{recursive:true,force:true});
  });

  const headers={authorization:`Bearer ${token}`};
  assert.equal((await node.app.inject({
    method:'POST',
    url:'/api/sources',
    headers,
    payload:{id:'thumb-e2e',name:'Thumb E2E',kind:'local-files',deviceId:'mac-1',platform:'macos',retention:'archive'},
  })).statusCode,200);
  const png=await sharp({create:{width:640,height:480,channels:3,background:'#228855'}}).png().toBuffer();
  const ack=await uploadFile(node.app,headers,fileManifest(png,'image/png','fresh.png','generated://fresh'),png);

  const res=await fetch(`${base}/api/files/${ack.id}/thumbnail`,{headers:{...headers,accept:'image/webp'}});
  assert.equal(res.status,200);
  assert.ok(existsSync(join(cacheDir,`a-${ack.sha256}-png-webp.plain`)));
});
