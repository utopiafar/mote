import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {buildApp} from '../apps/server/dist/app.js';
import {configurationFromFile} from '../apps/server/dist/config.js';
import {serializeConfigDocument} from '@mote/shared/config-file';

const [dir,connFile]=process.argv.slice(2);
mkdirSync(dir,{recursive:true,mode:0o700});
const configFile=join(dir,'mote.yaml');
const token='generated-hol-e2e-owner-token-12345678';
writeFileSync(configFile,serializeConfigDocument({
  version:1,revision:0,
  server:{profile:'test',host:'127.0.0.1',port:0,token},
  storage:{dataDir:dir},
  models:{deployment:{model:''}},
  diagnostics:{level:'silent'},
}),{mode:0o600});

const node=await buildApp(configurationFromFile(configFile),{
  backgroundWorker:false,
  webRoot:join(process.cwd(),'apps/web/dist'),
  agent:{configured:false,query:async()=>{throw Error('No model in fixtures');},close:async()=>{}},
});

let mediaActive=0,mediaPeak=0,mediaTotal=0;
node.app.addHook('onRequest',async req=>{
  if(req.url.includes('/thumbnail')||req.url.includes('/image?thumbnail=1')){
    mediaActive++;
    mediaTotal++;
    mediaPeak=Math.max(mediaPeak,mediaActive);
  }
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
node.app.get('/api/fixture/metrics',async()=>({mediaActive,mediaPeak,mediaTotal}));

// Seed 16 cold screen captures with distinct high-res images in one session today.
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

const url=await node.app.listen({host:'127.0.0.1',port:0});
writeFileSync(connFile,JSON.stringify({url,token}),{mode:0o600});
process.on('SIGTERM',async()=>{await node.app.close();process.exit(0);});
