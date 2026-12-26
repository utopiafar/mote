import '../../server/scripts/test-environment.mjs';
import {materialId} from '../../server/src/materials.js';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {buildApp} from '../../server/src/app.js';
import type {ConfigurationPlatformOptions} from '../../server/src/config.js';

/** Loopback-only generated library fixture; denial is an HTTP fault, not a product permission change. */
const readyPath=process.argv[2];
if(!readyPath)throw Error('Provide a private readiness JSON path');
const dataDir=await mkdtemp(join(tmpdir(),'mote-library-native-'));
const token='generated-library-recovery-owner-123456';
const config={path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:join(dataDir,'token')},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:10_000_000},server:{host:'127.0.0.1',port:process.argv[3]?z.coerce.number().int().min(1024).max(65535).parse(process.argv[3]):0,profile:'test',allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}} satisfies ConfigurationPlatformOptions;
const value=await buildApp(config,{agent:{configured:false,query:async()=>{throw Error('No model calls in library fixture');},close:async()=>{}}});
// Hold automatic organization so the explicit generated Material revision stays pinned.
value.materialOrganizer.tick=async()=>0;
let delayMs=0;
let memberDelayMs=0,memberRequests=0;
let deviceViewRequests=0,selfRequests=0,centralRequests=0;
let deviceHold:{entered:number;release:()=>void;ready:Promise<void>}|undefined;
let denial:{status:401|403|503;code:string}|undefined;
value.app.addHook('onRequest',async(req,reply)=>{
  if(req.url.startsWith('/api/')&&!req.url.startsWith('/api/fixture/'))centralRequests++;
  if(req.url==='/api/library/device-view'&&req.method==='POST'){
    deviceViewRequests++;
    const hold=deviceHold;if(hold){hold.entered++;await hold.ready;}
  }
  if(req.url==='/api/connections/self')selfRequests++;
  if(req.url.startsWith('/api/capture-browser/')&&memberDelayMs){memberRequests++;await new Promise(resolve=>setTimeout(resolve,memberDelayMs));}
  if(req.url==='/api/library/source-view'&&delayMs)await new Promise(resolve=>setTimeout(resolve,delayMs));
  if(denial&&['/api/library/device-view','/api/library/source-view'].includes(req.url))return reply.code(denial.status).send({error:denial.code});
});
value.app.addHook('onResponse',async(req,reply)=>{
  if(['/api/connections/self','/api/library/device-view','/api/library/source-view'].includes(req.url))
    console.log(JSON.stringify({event:'generated-library-response',path:req.url,status:reply.statusCode}));
});
value.app.post('/api/fixture/library-request-stats',async()=>{deviceViewRequests=0;selfRequests=0;centralRequests=0;return {deviceView:0,connectionsSelf:0,centralRequests:0};});
value.app.get('/api/fixture/library-request-stats',async()=>({deviceView:deviceViewRequests,connectionsSelf:selfRequests,centralRequests}));
value.app.post('/api/fixture/library-device-hold',async req=>{
  const {action}=z.object({action:z.enum(['hold','release'])}).strict().parse(req.body);
  if(action==='release'){deviceHold?.release();deviceHold=undefined;}
  else {
    if(deviceHold)throw Error('Device-view request is already held');
    let release!:()=>void;const ready=new Promise<void>(resolve=>{release=resolve;});
    deviceHold={entered:0,release,ready};
  }
  return {held:Boolean(deviceHold),entered:deviceHold?.entered??0};
});
value.app.get('/api/fixture/library-device-hold',async()=>({held:Boolean(deviceHold),entered:deviceHold?.entered??0}));
value.app.post('/api/fixture/library-denial',async req=>{
  const input=z.object({mode:z.enum(['none','forbidden','revoked','offline']),delayMs:z.number().int().min(0).max(3000).default(0)}).strict().parse(req.body);
  delayMs=input.delayMs;
  denial=input.mode==='none'?undefined:input.mode==='offline'?{status:503,code:'fixture_offline'}:input.mode==='forbidden'?{status:403,code:'connection_scope_denied'}:{status:401,code:'connection_revoked'};
  return {mode:input.mode};
});
value.app.post('/api/fixture/library-member-delay',async req=>{memberDelayMs=z.object({delayMs:z.number().int().min(0).max(3000)}).strict().parse(req.body).delayMs;memberRequests=0;return {delayMs:memberDelayMs};});
value.app.get('/api/fixture/library-member-delay',async()=>({requests:memberRequests}));
// Test-only explicit organizer stand-in: generated text, actual Material store and readers.
value.app.post('/api/fixture/library-material',async req=>{
  const q=z.object({sourceId:z.string().startsWith('generated-b1-'),externalId:z.string(),captureId:z.string().uuid(),text:z.string().max(10000)}).strict().parse(req.body);
  const capture=(await value.featureServices.evidenceReader.archivedEvidence(['capture:'+q.captureId]))[0];
  if(capture?.provenance?.sourceId!==q.sourceId||capture.provenance.externalId!==q.externalId)throw Error('Generated source mismatch');
  return value.materials.publish({id:materialId(q.sourceId,q.externalId),kind:'mote.document',schemaVersion:1,title:'Generated B1 organized material',origin:{sourceId:q.sourceId,externalId:q.externalId,deviceId:capture.deviceId,lastAt:capture.capturedAt},members:[{id:'original',kind:'capture',ref:'capture:'+capture.id}],blocks:[{id:'body',kind:'text',format:'plain',text:q.text,memberIds:['original']}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}},{expectedRevision:(await value.materials.get(materialId(q.sourceId,q.externalId)))?.revision});
});
await value.app.listen({host:config.initialDocument!.server.host,port:config.initialDocument!.server.port});
const address=value.app.server.address();if(!address||typeof address==='string')throw Error('Missing listener');
await writeFile(readyPath,JSON.stringify({port:address.port,token,generatedOnly:true}),{mode:0o600});
console.log('Generated library fixture ready');
let closing=false;
for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>{void (async()=>{if(closing)return;closing=true;deviceHold?.release();await value.app.close();await rm(dataDir,{recursive:true,force:true});process.exit(0);})();});
