import {sourceItemSchema,ownerRelationSchema,sourceContextUpdateSchema,type SourceConnection} from '@mote/shared';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {moteText} from './i18n.js';
import {collectorAllowsSource,ConnectionError,type ConnectionCredential} from './connections.js';
import type {LayersReadModel} from './layers-read-model.js';
import type {SourceRegistration} from './sources.js';
import type {IngressService} from './ingress.js';
import type {SourceControlPort} from './source-runtime-storage.js';
import type {SourceFileCatalogRead} from './evidence-read-ports.js';
import {captureContextChannelSchema} from './capture-context.js';
import {navigationScopeSchema} from './context-navigation.js';
import {sendConditionalJson} from './http-etag.js';
export const sourceUpdatePath='/api/sources/:id';
/** Fixed trusted source connections used by routes; no Store or mutable class. */
export interface SourceRouteConnections {
  authenticate(header:string|undefined):ConnectionCredential|undefined;
  isOwner(credential:ConnectionCredential):boolean;
  assertActive(credential:ConnectionCredential):void;
  assertOwnDevice(credential:ConnectionCredential,input:{deviceId:string}):void;
  assertPlatform(credential:ConnectionCredential,platform:unknown):void;
  assertOwnSource(credential:ConnectionCredential,sourceId:string):Promise<void>;
}
/** Fixed trusted source-route request binding; never an ordinary plugin service. */
export interface SourceRouteAdmission {
  assertCurrent(request:FastifyRequest):void;
  assertWritable(request:FastifyRequest):void;
  sourceItem(request:FastifyRequest,sourceId:string,input:unknown):ReturnType<IngressService['sourceItem']>;
  sourceBatch(request:FastifyRequest,sourceId:string,inputs:unknown):ReturnType<IngressService['sourceBatch']>;
}
/** Collector authorization is checked again inside transactional source writes. */
export function registerSourceRoutes(app:FastifyInstance,{layers,sources,fileCatalog,ingress,connections,credential,sourceOwner,admission}:{layers:Pick<LayersReadModel,'summary'>;sources:SourceControlPort;fileCatalog:(sourceId:string,args:Parameters<SourceFileCatalogRead['fileCatalog']>[1])=>ReturnType<SourceFileCatalogRead['fileCatalog']>;ingress?:Pick<IngressService,'sourceItem'|'sourceBatch'>;connections:SourceRouteConnections;credential:(request:FastifyRequest)=>ConnectionCredential|undefined;sourceOwner:(request:FastifyRequest,id:string)=>Promise<void>;admission?:SourceRouteAdmission}){
  if(admission)app.addHook('onRequest',async request=>{admission.assertCurrent(request);});
  const present=(req:FastifyRequest,source:SourceConnection)=>{
    if(!credential(req))return source;
    const {ownerRelation,ownerRelationVersion,ownerAccount,sourceContext,...intake}=source;
    return intake;
  };
  app.get('/api/sources',async(req,reply)=>{const c=credential(req);if(c)connections.assertActive(c);return sendConditionalJson(req,reply,{items:(await sources.listSources()).filter(s=>!c||s.deviceId===c.deviceId&&collectorAllowsSource(c,s.id)&&s.platform===(c.platform==='other'?'import':c.platform)).map(s=>present(req,s))});});
  app.post('/api/sources',async req=>{
    const check=async (input:SourceRegistration)=>{admission?.assertWritable(req);const c=credential(req);
      if(c?.browser&&(input.kind!=='custom'||input.platform!=='import'||input.initialSync!=='new_only'||input.retention!=='snapshot'||!input.enabled))
        throw new ConnectionError('connection_scope_denied',403,'Browser requires a new-only snapshot source.');
      if(c&&!collectorAllowsSource(c,input.id))throw new ConnectionError('connection_scope_denied',403,'Source outside collector scope');
      if(c&&('ownerRelation' in input||'ownerRelationVersion' in input))throw new ConnectionError('connection_scope_denied',403,'Only the owner may declare material attribution.');
      if(c){connections.assertOwnDevice(c,input);connections.assertPlatform(c,input.platform);if((await sources.listSources()).some(source=>source.id===input.id))await connections.assertOwnSource(c,input.id);}};
    return present(req,await sources.register(req.body,check));
  });
  app.patch(sourceUpdatePath,async req=>{
    const id=(req.params as {id:string}).id;await sourceOwner(req,id);
    if(credential(req)&&req.body&&typeof req.body==='object'&&'ownerRelation' in req.body)throw new ConnectionError('connection_scope_denied',403,'Only the owner may declare material attribution.');
    const patch=z.object({ownerRelation:ownerRelationSchema.nullable().optional(),name:z.string().min(1).max(200).optional(),enabled:z.boolean().optional(),initialSync:z.enum(['all','new_only']).optional(),retention:z.enum(['snapshot','reference','archive']).optional()}).strict().parse(req.body);
    return present(req,await sources.update(id,patch,async source=>{admission?.assertWritable(req);await sourceOwner(req,source.id);}));
  });
  const contextOwner=async (req:FastifyRequest,id:string)=>{const c=credential(req);if(c){connections.assertActive(c);throw new ConnectionError('connection_scope_denied',403,'Only the owner may read or declare source context.');}await sourceOwner(req,id);};
  const captureContextPath=z.object({deviceId:z.string().min(1).max(128),channel:captureContextChannelSchema}).strict();
  app.get('/api/devices/:deviceId/capture-context/:channel',async req=>{await contextOwner(req,'');const {deviceId,channel}=captureContextPath.parse(req.params);return await sources.captureContext(deviceId,channel);});
  app.patch('/api/devices/:deviceId/capture-context/:channel',async req=>{await contextOwner(req,'');const {deviceId,channel}=captureContextPath.parse(req.params);return await sources.updateCaptureContext(deviceId,channel,sourceContextUpdateSchema.parse(req.body),async ()=>{admission?.assertWritable(req);await contextOwner(req,'');});});
  app.get('/api/sources/:id/context',async req=>{const id=(req.params as {id:string}).id;await contextOwner(req,id);return await sources.context(id);});
  app.patch('/api/sources/:id/context',async req=>{const id=(req.params as {id:string}).id;await contextOwner(req,id);return await sources.updateContext(id,sourceContextUpdateSchema.parse(req.body),async ()=>{admission?.assertWritable(req);await contextOwner(req,id);});});
  const sourceRange=z.object({sourceId:z.string().max(128).optional(),deviceId:z.string().max(128).optional(),kind:z.string().max(40).optional(),after:z.string().datetime({offset:true}).optional(),before:z.string().datetime({offset:true}).optional(),limit:z.coerce.number().int().min(1).max(200).default(50),cursor:z.string().max(4096).optional(),includeDeleted:z.enum(['true','false']).optional()}).strict();
  async function scopedSourceRange(req:FastifyRequest){const q=sourceRange.parse(req.query),c=credential(req);if(c){connections.assertActive(c);if(q.deviceId&&q.deviceId!==c.deviceId)throw new ConnectionError('connection_scope_denied',403,moteText("只能读取本设备来源。"));if(q.sourceId)await sourceOwner(req,q.sourceId);q.deviceId=c.deviceId;}return {...q,includeDeleted:q.includeDeleted==='true'};}
  app.get('/api/source-items',async req=>await sources.listItems(await scopedSourceRange(req)));
  app.get('/api/sources/:id/items',async req=>{const id=(req.params as {id:string}).id;await sourceOwner(req,id);return await sources.listItems({...await scopedSourceRange(req),sourceId:id});});
  app.put('/api/sources/:id/items',async req=>{const id=(req.params as {id:string}).id;
    await sourceOwner(req,id);
    if(credential(req)?.browser&&!sourceItemSchema.parse(req.body).providerMeta?.browser)
      throw new ConnectionError('connection_scope_denied',403,'Browser observations only.');
    return admission?await admission.sourceItem(req,id,req.body):await ingress!.sourceItem(id,req.body,async ()=>await sourceOwner(req,id));});
  app.post('/api/sources/:id/items/batch',{bodyLimit:32*1024*1024},async req=>{const id=(req.params as {id:string}).id;await sourceOwner(req,id);const body=z.object({items:z.array(z.unknown()).min(1)}).strict().parse(req.body);return admission?await admission.sourceBatch(req,id,body.items):await ingress!.sourceBatch(id,body.items,async ()=>await sourceOwner(req,id));});
  app.get('/api/sources/:id/item',async req=>{const id=(req.params as {id:string}).id;await sourceOwner(req,id);const {externalId}=z.object({externalId:z.string().min(1).max(1000)}).strict().parse(req.query);return {item:await sources.getItem(id,externalId)??null};});
  app.get('/api/sources/:id/history',async req=>{const id=(req.params as {id:string}).id;await sourceOwner(req,id);const {externalId}=z.object({externalId:z.string().min(1).max(1000)}).strict().parse(req.query);return {items:await sources.history(id,externalId)};});
  app.get('/api/layers',async()=>await layers.summary());
  app.get('/api/sources/:id/catalog',async req=>{const id=(req.params as {id:string}).id;await sourceOwner(req,id);await sources.getSource(id);const q=z.object({...navigationScopeSchema.shape,parent:z.string().max(2048).optional(),cursor:z.string().max(8192).optional(),limit:z.coerce.number().int().min(1).max(100).optional()}).strict().parse(req.query);const c=credential(req);if(c&&q.deviceId&&q.deviceId!==c.deviceId)throw new ConnectionError('connection_scope_denied',403,moteText("只能读取本设备来源。"));return await fileCatalog(id,{...q,...(c?{deviceId:c.deviceId}:{})});});
}
