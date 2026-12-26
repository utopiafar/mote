import '../apps/server/scripts/test-environment.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {FILE_PART_BYTES} from '@mote/shared';
import {serializeConfigDocument} from '@mote/shared/config-file';
import {buildApp} from '../apps/server/dist/app.js';
import {configurationFromFile} from '../apps/server/dist/config.js';
import {materialId} from '../apps/server/dist/materials.js';

const [dir,connFile]=process.argv.slice(2);
mkdirSync(dir,{recursive:true,mode:0o700});
const configFile=join(dir,'mote.yaml');
const token='generated-hol-e2e-owner-token-12345678';
writeFileSync(configFile,serializeConfigDocument({
  version:1,revision:0,
  server:{profile:'test',host:'127.0.0.1',port:0,token},
  storage:{dataDir:dir},
  models:{deployment:{model:''}},
  diagnostics:{level:'info'},
}),{mode:0o600});

const node=await buildApp(configurationFromFile(configFile),{
  backgroundWorker:false,
  webRoot:join(process.cwd(),'apps/web/dist'),
  agent:{configured:false,query:async()=>{throw Error('No model in fixtures');},close:async()=>{}},
});

let mediaActive=0,mediaPeak=0,mediaTotal=0;
let materialReadCalls=0,materialSourceViewCalls=0,navStateCalls=0;
node.app.addHook('onRequest',async req=>{
  if(req.url.includes('/thumbnail')||req.url.includes('/image?thumbnail=1')){
    mediaActive++;
    mediaTotal++;
    mediaPeak=Math.max(mediaPeak,mediaActive);
  }
  if(/^\/api\/materials\/[^/]+\/read(?:\?|$)/.test(req.url))materialReadCalls++;
  if(/^\/api\/materials\/[^/]+\/source-view(?:\?|$)/.test(req.url))materialSourceViewCalls++;
  if(req.url.startsWith('/api/nav-state'))navStateCalls++;
});
node.app.addHook('onResponse',async req=>{
  if(req.url.includes('/thumbnail')||req.url.includes('/image?thumbnail=1')){
    mediaActive=Math.max(0,mediaActive-1);
  }
});
node.app.addHook('onRequestAbort',async req=>{
  if(req.url.includes('/thumbnail')||req.url.includes('/image?thumbnail=1')){
    mediaActive=Math.max(0,mediaActive-1);
  }
});
node.app.get('/api/fixture/metrics',async()=>{
  const stalls=node.diagnostics.recent(500).filter(event=>event.event==='request.event_loop_stall').map(event=>({routeTemplate:event.routeTemplate,delayMs:event.delayMs}));
  return {mediaActive,mediaPeak,mediaTotal,materialReadCalls,materialSourceViewCalls,navStateCalls,eventLoopStalls:stalls};
});

// 1. Seed 16 cold screen captures with distinct high-res images in one session today.
const now=Date.now();
for(let i=0;i<16;i++){
  const raw=randomBytes(960*600*3);
  const img=await sharp(raw,{raw:{width:960,height:600,channels:3}}).jpeg({quality:80}).toBuffer();
  await node.store.ingest({
    id:randomUUID(),
    deviceId:'hol-mac',
    deviceName:'Generated Mac',
    platform:'macos',
    source:'screen',
    capturedAt:new Date(now-(16-i)*2000).toISOString(),
    durationMs:2000,
    appId:'com.synthetic.editor',
    appName:'Synthetic Editor',
    windowTitle:'Generated Slide '+i,
    ocrText:'Generated synthetic slide '+i,
    privacy:{excluded:false,redacted:false,mode:'local'},
    imageBase64:img.toString('base64'),
    imageMime:'image/jpeg',
  });
}

// 2. Seed a 5 MiB multi-part FileStore original for concurrent async streaming checks
//    and publish a complete mote.file Material anchored to it for cold source-view checks.
node.sources.register({
  id:'hol-files-source',
  name:'Generated HoL Files',
  kind:'custom',
  deviceId:'hol-mac',
  platform:'macos',
  retention:'archive',
});
const fileBytes=randomBytes(FILE_PART_BYTES*2+256*1024);
const fileSha256=createHash('sha256').update(fileBytes).digest('hex');
const begin=node.files.begin({
  sourceId:'hol-files-source',
  relativePath:'reports/hol-e2e-large.bin',
  sizeBytes:fileBytes.length,
  sha256:fileSha256,
  previousRevision:null,
  item:{
    externalId:'reports/hol-e2e-large.bin',
    revision:'r1',
    observedAt:new Date(now-60_000).toISOString(),
    kind:'file',
    layer:'original',
    title:'hol-e2e-large.bin',
    mimeType:'application/octet-stream',
    text:'',
  },
},()=>{});
for(let part=0;part*FILE_PART_BYTES<fileBytes.length;part++){
  const slice=fileBytes.subarray(part*FILE_PART_BYTES,(part+1)*FILE_PART_BYTES);
  node.files.part(begin.uploadId,part,slice,()=>{});
}
const committed=await node.files.commit(begin.uploadId,()=>{});
const fileId=committed.id;
const matId=materialId('hol-files-source','reports/hol-e2e-material-doc.txt');
const materialParagraph='Generated HoL E2E source-view body paragraph confirming direct parallel rendering without redundant /read.';
const matTime=new Date(Date.now()+5000).toISOString();
const published=node.materials.publish({
  id:matId,
  kind:'mote.file',
  schemaVersion:1,
  title:'Generated HoL Report Material',
  origin:{
    sourceId:'hol-files-source',
    externalId:'reports/hol-e2e-material-doc.txt',
    deviceId:'hol-mac',
    firstAt:matTime,
    lastAt:matTime,
  },
  coverage:{state:'complete'},
  fidelity:{state:'lossless'},
  retention:{original:'retained',policy:'keep'},
  members:[{id:'m0',kind:'capture',ref:`capture:${fileId}`}],
  blocks:[{id:'b0',kind:'text',format:'plain',text:materialParagraph,memberIds:['m0']}],
  artifacts:[{key:'source-body',state:'ready',blockIds:['b0']}],
});

const url=await node.app.listen({host:'127.0.0.1',port:0});
writeFileSync(connFile,JSON.stringify({url,token,fileId,fileSha256,fileBytesLength:fileBytes.length,materialId:published.id,materialRef:published.ref,materialParagraph}),{mode:0o600});
process.on('SIGTERM',async()=>{await node.app.close();process.exit(0);});
