import {asyncFlatMap} from './async-collections.js';
import type {EvidenceDeletion} from './plugins/evidence-deletion.js';
import {storedCaptureLibraryVersion,materialEvidenceLibraryVersion} from './capture-library-version.js';
import {CaptureTimeline,type TimelineRange} from './capture-timeline.js';
import {registerDeviceLibrary} from './device-library.js';
import type {EvidenceReader} from './evidence-reader.js';
import {navigationScopeSchema} from './context-navigation.js';
import { moteText } from './i18n.js';
import {join} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {sourceSchema,formatEvidenceRef} from '@mote/shared';
import {EvidenceStore as Store,StoreError} from './evidence-store.js';
import {Connections,ConnectionError,type ConnectionCredential} from './connections.js';
import {acquireFileThumbnails,appendVaryHeader,etagMatches,negotiateThumbnailFormat,renderCaptureThumbnail,thumbnailContentType,thumbnailEtag} from './file-thumbnails.js';

const rangeFields={
  after:z.string().datetime({offset:true}).optional(),before:z.string().datetime({offset:true}).optional(),
  deviceId:z.string().min(1).max(128).optional(),appId:z.string().max(300).optional(),source:sourceSchema.optional(),
  collection:z.enum(['content','activity']).optional(),
  ocrStatus:z.enum(['pending','completed','disabled','failed','unknown','not_applicable']).optional(),
  limit:z.coerce.number().int().min(1).max(60).default(30),cursor:z.string().max(512).optional(),
};
const range=z.object(rangeFields).strict().refine(v=>!v.after||!v.before||Date.parse(v.after)<Date.parse(v.before),{message:'Invalid time range'});
const timelineFields={...rangeFields,after:z.string().datetime({offset:true}),before:z.string().datetime({offset:true}),
 timeZone:z.string().min(1).max(100).refine(value=>{try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}},{message:'Invalid time zone'}),cursor:z.string().max(8192).optional()};
const validTimelineRange=(value:{after:string;before:string})=>Date.parse(value.after)<Date.parse(value.before)&&Date.parse(value.before)-Date.parse(value.after)<=32*86400000;
const timelineRange=z.object(timelineFields).strict().refine(validTimelineRange,{message:'Select up to 32 days for time browsing'});
const timelineMemberRange=z.object({...timelineFields,group:z.string().min(1).max(8192)}).strict().refine(validTimelineRange,{message:'Select up to 32 days for time browsing'});
const update=z.object({status:z.enum(['completed','failed']),ocrText:z.string().max(100000)}).strict();

export function registerCaptureBrowser(app:FastifyInstance,context:{store:Store;evidenceReader:EvidenceReader;connections:Connections;credential:(req:FastifyRequest)=>ConnectionCredential|undefined;deletion:Pick<EvidenceDeletion,'capability'|'delete'>}) {
  const {store,connections,credential,evidenceReader,deletion}=context;
  const timeline=new CaptureTimeline(store);
  registerDeviceLibrary(app,context);
  const {thumbnails,release:releaseThumbnails}=acquireFileThumbnails(store.directory?join(store.directory,'cache','thumbnails'):undefined);
  const ownRecord=async (req:FastifyRequest)=>{
    const id=z.string().uuid().parse((req.params as {id:string}).id);
    const record=id?(await evidenceReader.archivedEvidence([formatEvidenceRef('capture',id)],navigationScopeSchema.parse(req.query)))[0]:undefined,c=credential(req);
    if(c)connections.assertActive(c);
    // Missing and foreign IDs share a response so collectors cannot probe other devices.
    if(!record||(c&&record.deviceId!==c.deviceId))throw new ConnectionError('capture_not_found',404,moteText("采集记录不存在或已被清理。"));
    return record;
  };
  app.post('/api/capture-browser/reconcile',{bodyLimit:16384},async req=>{
    const input=z.object({deviceId:z.string().min(1).max(128),ids:z.array(z.string().uuid()).max(100)}).strict().parse(req.body);
    const c=credential(req);if(c)connections.assertOwnDevice(c,input);
    const records=new Map((await store.evidence(input.ids)).filter(record=>record.deviceId===input.deviceId).map(record=>[record.id,record]));
    if(c)connections.assertActive(c);
    // Missing, deleted and foreign IDs are indistinguishable. Presence alone is never an upload ACK.
    return {checkedAt:new Date().toISOString(),items:input.ids.map(id=>({id,state:records.has(id)?'present':'unavailable'}))};
  });
  // Reuse the central change cursor, projecting only this collector's own records.
  app.get('/api/capture-browser/updates',async req=>{
    const q=z.object({cursor:z.coerce.number().int().min(0).default(0),deviceId:z.string().min(1).max(128),limit:z.coerce.number().int().min(1).max(100).default(100)}).strict().parse(req.query);
    const c=credential(req);if(c)connections.assertOwnDevice(c,q);
    const changes=await store.db.all('SELECT seq,id,operation FROM changes WHERE seq>$1 ORDER BY seq LIMIT $2',[q.cursor,q.limit]);
    const items=await asyncFlatMap(changes,async change=>{if(change.operation!=='upsert')return [];const r=(await store.evidence([String(change.id)]))[0];if(!r||r.deviceId!==q.deviceId||r.source!=='screen')return [];return [{id:r.id,ocr:r.ocr,textPreview:r.ocrText.slice(0,1000),textLength:r.ocrText.length,summary:r.summary?.slice(0,1000),perception:(r as unknown as Record<string,unknown>).perception,perceptionJobs:(r as unknown as Record<string,unknown>).perceptionJobs}];});
    if(c)connections.assertActive(c);
    return {items,nextCursor:changes.at(-1)?.seq??q.cursor};
  });
  app.get('/api/capture-browser',async req=>{
    const query=range.parse(req.query),c=credential(req);
    if(c){
      connections.assertActive(c);
      if(query.deviceId&&query.deviceId!==c.deviceId)throw new ConnectionError('connection_scope_denied',403,moteText("只能读取本设备的采集记录。"));
      query.deviceId=c.deviceId;
    }
    const result=await store.previews(query);const current=credential(req);if(current)connections.assertActive(current);return result;
  });
  const timelineOwner=(req:FastifyRequest,query:TimelineRange)=>{
    const c=credential(req);if(c){connections.assertActive(c);if(!c.deviceId||query.deviceId&&query.deviceId!==c.deviceId)throw new ConnectionError('connection_scope_denied',403,moteText('只能读取本设备的采集记录。'));query.deviceId=c.deviceId;}return c?.id??'owner';
  };
  app.get('/api/capture-browser/timeline',async req=>{const query=timelineRange.parse(req.query),identity=timelineOwner(req,query);const result=await timeline.page(query,identity);const current=credential(req);if(current)connections.assertActive(current);return result;});
  app.get('/api/capture-browser/timeline/members',async req=>{const {group,...query}=timelineMemberRange.parse(req.query),identity=timelineOwner(req,query);const result=await timeline.members(query,identity,group);const current=credential(req);if(current)connections.assertActive(current);return result;});
  const galleryRange=z.object({after:z.string().datetime({offset:true}),before:z.string().datetime({offset:true}),
    deviceId:z.string().min(1).max(128).optional(),appId:z.string().max(300).optional(),
    limit:z.coerce.number().int().min(1).max(60).default(20),cursor:z.string().min(1).max(2048).optional(),
  }).strict().refine(value=>Date.parse(value.after)<Date.parse(value.before),{message:'Invalid time range'});
  for(const mode of ['albums','album-images'] as const) app.get(`/api/capture-browser/${mode}`,async req=>{
    const query=galleryRange.parse(req.query),c=credential(req);
    if(c){connections.assertActive(c);if(query.deviceId&&query.deviceId!==c.deviceId)throw new ConnectionError('connection_scope_denied',403,moteText("只能读取本设备的采集记录。"));query.deviceId=c.deviceId;}
    if(mode==='album-images'&&query.appId===undefined)throw new StoreError('Album appId is required');
    const result=await store.gallery(query,mode==='albums');const current=credential(req);if(current)connections.assertActive(current);return result;
  });
  const sessionRange=z.object({after:z.string().datetime({offset:true}),before:z.string().datetime({offset:true}),deviceId:z.string().min(1).max(128).optional(),
    limit:z.coerce.number().int().min(1).max(60).default(20),cursor:z.string().min(1).max(2048).optional(),sessionId:z.string().uuid().optional(),
  }).strict().refine(value=>Date.parse(value.after)<Date.parse(value.before)&&Date.parse(value.before)-Date.parse(value.after)<=32*86400000,{message:'Select up to 32 days for session browsing'});
  app.get('/api/capture-browser/sessions',async req=>{
    const query=sessionRange.parse(req.query),c=credential(req);
    if(c){connections.assertActive(c);if(query.deviceId&&query.deviceId!==c.deviceId)throw new ConnectionError('connection_scope_denied',403,moteText("只能读取本设备的采集记录。"));query.deviceId=c.deviceId;}
    const result=await store.sessions(query);const current=credential(req);if(current)connections.assertActive(current);return result;
  });
  const ownImage=async (req:FastifyRequest)=>{
    const id=z.string().uuid().parse((req.params as {id:string}).id),c=credential(req);
    if(c)connections.assertActive(c);
    const record=id?await evidenceReader.imageReference(formatEvidenceRef('capture',id),navigationScopeSchema.strip().parse(req.query)):undefined;
    if(c)connections.assertActive(c);
    if(!record||(c&&record.deviceId!==c.deviceId))throw new ConnectionError('capture_not_found',404,moteText("采集记录不存在或已被清理。"));
    return record;
  };
  app.get('/api/capture-browser/:id',async req=>{
    const record=await ownRecord(req);
    // Storage identity is authoritative; a native file can also come from an import source.
    const file=await store.db.get("SELECT item_id AS capture_id FROM file_control_state WHERE id=$1 AND kind='file_version'",['fv:'+record.id]);
    const provenance=record.provenance;
    const requiresMaterialForMemory=Boolean(provenance?.sourceId&&provenance.externalId&&
      record.source!=='screen'&&record.source!=='ui_page'&&
      await store.db.get("SELECT 1 FROM sources WHERE id=$1 AND config_json->>'id' IS NOT NULL",[provenance.sourceId]));
    const memoryMaterialRef=await evidenceReader.currentMemoryMaterialRef(record);
    const {evidencePresentationSpans:_spans,...detailed}=(await evidenceReader.context([record]))[0] as Awaited<ReturnType<typeof evidenceReader.context>>[number]&{evidencePresentationSpans?:unknown};
    if(credential(req)&&detailed.attributionContext){
      const {ownerAccount:_account,itemAnnotations:_items,sourceContexts:_sources,...context}=detailed.attributionContext;
      detailed.attributionContext=context;
    }
    const result={...detailed,deletion:credential(req)?{available:false,kind:null}:await deletion.capability(record.id),libraryVersion:await storedCaptureLibraryVersion(store,record.id)??await materialEvidenceLibraryVersion(store,detailed),fileArchive:file?{captureId:record.id}:undefined,
      requiresMaterialForMemory,...(memoryMaterialRef?{memoryMaterialRef}:{})};
    await ownRecord(req);
    return result;
  });
  app.get('/api/capture-browser/:id/image',async(req,reply)=>{
    const record=await ownImage(req);
    const {thumbnail,deviceId,source}=z.object({...navigationScopeSchema.shape,thumbnail:z.enum(['1','true']).optional()}).strict().parse(req.query);
    if((deviceId && record.deviceId!==deviceId)||(source && record.source!==source))throw new ConnectionError('capture_not_found',404,moteText('采集记录不存在或已被清理。'));
    if(!record.blobHash)throw new StoreError('Capture has no image',404);
    if(!thumbnail){
      const etag=`"img-${record.blobHash.slice(0,24)}"`;
      reply.header('ETag',etag);
      if(etagMatches(req.headers['if-none-match'],etag))return reply.code(304).send();
      const image=await store.image(record.id);
      await ownImage(req);
      return reply.type(image.mime!).send(image.bytes);
    }
    const format=negotiateThumbnailFormat(req.headers.accept);
    const cacheKey=`b-${record.blobHash}-${format}`;
    const etag=thumbnailEtag(cacheKey,format);
    reply.header('Vary',appendVaryHeader(reply.getHeader('vary'),'Accept'));
    reply.header('ETag',etag);
    if(etagMatches(req.headers['if-none-match'],etag))return reply.code(304).send();
    const controller=new AbortController(),abort=()=>{if(!reply.raw.writableEnded)controller.abort();};
    req.raw.once('aborted',abort);reply.raw.once('close',abort);
    try{
      let bytes:Buffer;
      try{bytes=await thumbnails.get(cacheKey,async innerSignal=>await renderCaptureThumbnail((await store.image(record.id)).bytes,format,innerSignal),controller.signal,async ()=>await store.hasRetainedBlob(record.blobHash!));}
      finally{if(!controller.signal.aborted)await ownImage(req);} // Re-check access and retention after asynchronous image processing for live requesters.
      return reply.type(thumbnailContentType(format)).send(bytes);
    }finally{req.raw.off('aborted',abort);reply.raw.off('close',abort);}
  });
  // 100,000 valid characters may expand to 600,000 bytes through JSON escaping.
  app.post('/api/capture-browser/:id/ocr',{bodyLimit:1024*1024},async req=>{
    const record=await ownRecord(req);
    return await store.completeOcr(record.id,update.parse(req.body));
  });
  app.addHook('onClose',async()=>{releaseThumbnails();});
}
