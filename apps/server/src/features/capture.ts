import {evidenceDeletionForAssembly} from '../plugins/evidence-deletion.js';
import {capturePolicyForPlatform,capturePolicySchema,captureSchema,rangeSchema,sourceSchema} from '@mote/shared';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {assertExternalCaptures,assertCaptureAttachments} from '../capture-admission.js';
import {registerCaptureBrowser} from '../capture-browser.js';
import {capturePolicyConfigDomain} from '../config.js';
import type {ConfigService} from '../config-service.js';
import {safeError,type ServerDiagnostics} from '../diagnostics.js';
import type {EvidenceReader} from '../evidence-reader.js';
import {FactStreamReader} from '../fact-stream.js';
import type {FileStore} from '../files.js';
import type {ConnectionCredential,Connections} from '../connections.js';
import type {IngressService} from '../ingress.js';
import {sha256,StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import {parseCaptureBundle} from '../plugins/capture-intake.js';
import type {FeatureRoute,FeatureScope} from './index.js';

export interface CaptureFeatureDependencies {
  readonly store:Store;
  readonly configService:ConfigService;
  readonly connections:Connections;
  readonly credential:(request:FastifyRequest)=>ConnectionCredential|undefined;
  readonly assertRequestActive:(request:FastifyRequest)=>void;
  readonly diagnostics:ServerDiagnostics;
  readonly evidenceReader:EvidenceReader;
  readonly files:FileStore;
  readonly ingress:IngressService;
  readonly executor:{tick():Promise<unknown>};
  readonly maintenanceWorker?:unknown;
}

const capturePolicyQuerySchema=z.object({platform:z.enum(['android','macos','ios']).optional()}).strict();
const capturePolicyUpdateSchema=z.object({
  revision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  policy:capturePolicySchema,
}).strict();
const capturePolicyResetSchema=z.object({
  revision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();
const factStreamQuerySchema=z.object({
  after:z.string().max(64).datetime({offset:true}).optional(),
  before:z.string().max(64).datetime({offset:true}).optional(),
  deviceId:z.string().min(1).max(128).optional(),
  platform:z.string().min(1).max(32).optional(),
  sources:z.string().max(300).optional(),
  appId:z.string().min(1).max(300).optional(),
  limit:z.coerce.number().int().min(1).max(2000).optional(),
}).strict();
const factWindowsQuerySchema=z.object({
  after:z.string().max(64).datetime({offset:true}).optional(),
  before:z.string().max(64).datetime({offset:true}).optional(),
  deviceId:z.string().min(1).max(128).optional(),
  windowMinutes:z.coerce.number().int().min(5).max(120).optional(),
  limit:z.coerce.number().int().min(1).max(2000).optional(),
}).strict();

/** capture: owns its transport, data and command contributions. */
export function captureFeature(dependencies:CaptureFeatureDependencies):FeatureRoute {
  const {assertRequestActive,configService,connections,credential,diagnostics,evidenceReader,files,ingress,store,executor,maintenanceWorker}=dependencies;
  const requireOwner=(req:FastifyRequest)=>{assertRequestActive(req);if(credential(req))throw new StoreError('Owner access required',403);};
  const policyPayload=(platform?:'android'|'macos'|'ios')=>{
    const revision=configService.revision;
    const policy=capturePolicyForPlatform(configService.current(capturePolicyConfigDomain),platform);
    const etag=`"${sha256(JSON.stringify({revision,platform:platform??'all',policy}))}"`;
    return {revision,etag,policy};
  };
  return Object.freeze({id:'mote.capture',mount(app:FastifyInstance,scope:FeatureScope){
    scope.every(5000,async()=>{if(!maintenanceWorker)await store.archive.aggregate(1,Date.now()-15000);return executor.tick();});
    const deletion={capability:(id:string)=>evidenceDeletionForAssembly(store).capability(id),delete:(id:string)=>evidenceDeletionForAssembly(store).delete(id)};
    registerCaptureBrowser(app,{store,connections,credential,evidenceReader,deletion});
    app.get('/api/capture-policy',async(req,reply)=>{
      assertRequestActive(req);
      const query=capturePolicyQuerySchema.parse(req.query);
      const c=credential(req);
      let platform=query.platform;
      if(c){
        const collectorPlatform=c.platform==='android'||c.platform==='macos'||c.platform==='ios'?c.platform:undefined;
        if(platform&&collectorPlatform&&platform!==collectorPlatform)throw new StoreError('Collector platform mismatch',403);
        platform=platform??collectorPlatform;
      }
      const result=policyPayload(platform);
      reply.header('ETag',result.etag);
      const ifNoneMatch=req.headers['if-none-match'];
      if(typeof ifNoneMatch==='string'&&(ifNoneMatch===result.etag||ifNoneMatch===`W/${result.etag}`))return reply.code(304).send();
      return result;
    });
    app.put('/api/capture-policy',{bodyLimit:2*1024*1024},async req=>{
      requireOwner(req);
      const body=capturePolicyUpdateSchema.parse(req.body);
      await configService.updateMany({capturePolicy:body.policy},body.revision,true);
      return policyPayload();
    });
    app.post('/api/capture-policy/reset',async req=>{
      requireOwner(req);
      const body=capturePolicyResetSchema.parse(req.body??{});
      const expectedRevision=body.revision??configService.revision;
      await configService.updateMany({capturePolicy:{}},expectedRevision,true);
      return policyPayload();
    });
    app.post('/api/captures',async(req,reply)=>{const input=captureSchema.parse(req.body),c=credential(req);assertExternalCaptures([input],!c);await assertCaptureAttachments([input],files,c);if(c)await connections.assertCapture(c,input);const result=await diagnostics.measure('ingest','capture',()=>ingress.capture(input,async()=>{assertRequestActive(req);await assertCaptureAttachments([input],files,c);if(c)await connections.assertCapture(c,input);}),r=>({count:r.duplicate?0:1}));return reply.code(result.duplicate?200:201).send(result);});
    app.post('/api/captures/bundle',{bodyLimit:12*1024*1024},async req=>{
      const captures=await parseCaptureBundle(req.body);assertExternalCaptures(captures,!credential(req));
      if(new Set(captures.map(c=>c.id)).size!==captures.length)throw new StoreError('Duplicate IDs in bundle');
      const c=credential(req);
      await assertCaptureAttachments(captures,files,c);
      if(c)for(const input of captures)await connections.assertCapture(c,input);
      const committed=await ingress.captureSettled(captures,async()=>{assertRequestActive(req);await assertCaptureAttachments(captures,files,c);if(c)for(const input of captures)await connections.assertCapture(c,input);});
      return {results:committed.map(item=>{if(item.result)return {...item.result,status:item.result.duplicate?200:201};const failure=safeError(item.error);return {id:item.id,status:failure.status,error:failure.category};})};
    });
    app.post('/api/captures/batch',{bodyLimit:12*1024*1024},async req=>{
      const {captures}=z.object({captures:z.array(captureSchema).min(1).max(25)}).strict().parse(req.body);assertExternalCaptures(captures,!credential(req));
      if(new Set(captures.map(c=>c.id)).size!==captures.length)throw new StoreError('Duplicate IDs in batch');
      const c=credential(req);
      await assertCaptureAttachments(captures,files,c);
      if(c)for(const input of captures)await connections.assertCapture(c,input);
      const committed=await ingress.captureSettled(captures,async()=>{assertRequestActive(req);await assertCaptureAttachments(captures,files,c);if(c)for(const input of captures)await connections.assertCapture(c,input);});
      return {results:committed.map(item=>{if(item.result)return {...item.result,status:item.result.duplicate?200:201};const failure=safeError(item.error);return {id:item.id,status:failure.status,error:failure.category};})};
    });
    app.get('/api/captures',async req=>{
      const raw=req.query as Record<string,string>;const args=rangeSchema.parse(raw);
      return diagnostics.measure('source','timeline',()=>store.list({...args,cursor:raw.cursor}),page=>({count:page.items.length}));
    });
    app.delete('/api/captures/:id',async req=>{
      const id=(req.params as {id:string}).id;
      const mode=(req.query as Record<string,string>|undefined)?.mode;
      if(mode==='forget')return store.forget(id);
      if(mode==='normal')return store.normalDelete(id);
      return deletion.delete(id);
    });
    app.get('/api/activity',async req=>store.activity(rangeSchema.parse(req.query)));
    const factReader=new FactStreamReader(store);
    app.get('/api/facts/stream',async req=>{
      requireOwner(req);
      const q=factStreamQuerySchema.parse(req.query);
      const sources=q.sources?q.sources.split(',').map(s=>s.trim()).filter(Boolean).map(s=>sourceSchema.parse(s)):undefined;
      return {items:await factReader.query({after:q.after,before:q.before,deviceId:q.deviceId,platform:q.platform,sources,appIds:q.appId?[q.appId]:undefined,limit:q.limit})};
    });
    app.get('/api/facts/windows',async req=>{
      requireOwner(req);
      const q=factWindowsQuerySchema.parse(req.query);
      return {windows:await factReader.windows({after:q.after,before:q.before,deviceId:q.deviceId,windowMinutes:q.windowMinutes,limit:q.limit})};
    });
  }});
}
