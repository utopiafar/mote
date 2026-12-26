import {createHash,randomUUID} from 'node:crypto';
import {gunzip} from 'node:zlib';
import {promisify} from 'node:util';
import {mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {networkInterfaces} from 'node:os';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {
  SYNC_BATCH_MAX_BYTES,SYNC_BATCH_MAX_ITEMS,SYNC_BLOB_MAX_BYTES,FILE_PART_BYTES,
  blobSha256Schema,syncBatchEnvelopeSchema,syncBatchItemSchema,
  type SyncCaptureItem,type FileRevision,type SyncAck,type SyncBatchItem,type SyncFailedItem,type SyncFileItem,type SyncSourceItem,
} from '@mote/shared';
import type {StopReason} from '@mote/shared/plugin-contracts';
import {StoreError} from '../evidence-store.js';
import {safeError,type ServerDiagnostics} from '../diagnostics.js';
import {yieldTurn} from '../event-loop-yield.js';
import {writeContentFileAsync} from '../private-storage.js';
import {SMALL_BLOB_FAST_PATH_BYTES,type Asset,type AssetStore} from '../assets.js';
import {inspectImageHeader} from '../asset-work.js';
import type {AssetPart} from '../asset-part-metadata.js';
import type {SourceStore} from '../sources.js';
import type {CaptureC04Port} from '../capture-storage.js';
import type {RequestAuthority} from './central-contracts.js';

const gunzipAsync=promisify(gunzip);

export interface SyncIngressOptions {
  /** Diagnostics is optional trusted hosting; routes work without metric recording. */
  readonly diagnostics?:Pick<ServerDiagnostics,'measure'|'record'>;
  readonly serverVersion:string;
}
export interface SyncIngressDependencies {
  /** O(1) unified change-journal cursor shared by the perception/notification positions. */
  readonly changeCursor:()=>number|Promise<number>;
  readonly deferLayoutOutputs:()=>()=>void;
  readonly assets:AssetStore;
  /** Lightweight first-time source registration for `source_item` entries. */
  readonly sources:SourceStore;
}
export interface SyncRouteContext {
  /** Request pin bound by the host's authorization hook; never caller-supplied. */
  readonly request:(request:FastifyRequest)=>RequestAuthority|undefined;
  readonly requestSignal:(request:RequestAuthority)=>AbortSignal;
  /** Undefined only for owners. The host rejects every other non-collector. */
  readonly collector:(request:FastifyRequest)=>CollectorSync|undefined;
}
interface CollectorSync {
  readonly id:string;
  assertSource(id:string,registration?:SyncSourceItem['source']):Promise<void>;
}

const sha256Hex=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
/** Sweep-safe staging name: matches the objects-directory scan pattern and is
 * only reclaimed once stale (older than one hour). */
const stagingDirectory=(assets:AssetStore)=>join(assets.directory,'0'.repeat(64)+'.'+randomUUID()+'.tmp');

/** Server errors inside a settled batch must surface in the error-level diagnostic
 * log without exposing item content. Item ids and status codes are the only
 * identifiers recorded beyond the sanitized failure category. */
function logSettledFailure(diagnostics:Pick<ServerDiagnostics,'record'>|undefined,itemId:string,failure:ReturnType<typeof safeError>,kind:'capture'|'file'|'source_item'):void{
  if(failure.status<500)return;
  diagnostics?.record('ingest.failed',{operation:'sync',statusCode:failure.status,itemId,evidenceId:/^[0-9a-f-]{36}$/.test(itemId)?itemId:undefined,category:failure.category,reason:failure.reason,diagnostic:failure.diagnostic},'error');
}

const failedEntry=(id:string,kind:'capture'|'file'|'source_item',status:number,error:string):SyncFailedItem=>({id,kind,code:status,error,retryable:status>=500});

/** Active private IPv4 addresses for LAN discovery. Only non-loopback listeners
 * advertise: a loopback-bound server returns no URLs, and Docker/virtual bridges
 * plus link-local addresses are always excluded. */
function lanUrls(app:FastifyInstance):string[]{
  const address=app.server.address();
  if(!address||typeof address==='string')return [];
  const host=address.address;
  if(host==='127.0.0.1'||host==='::1'||host==='localhost')return [];
  const urls:string[]=[];
  for(const entries of Object.values(networkInterfaces())){
    for(const entry of entries??[]){
      if(!entry||entry.internal||entry.family!=='IPv4')continue;
      const octets=entry.address.split('.').map(Number);
      if(octets.length!==4||octets.some(value=>!Number.isInteger(value)||value<0||value>255))continue;
      if(octets[0]===127||octets[0]===169&&octets[1]===254||octets[0]===172&&octets[1]>=17&&octets[1]<=31)continue;
      if(!(octets[0]===10||octets[0]===172&&octets[1]===16||octets[0]===192&&octets[1]===168))continue;
      urls.push(`http://${entry.address}:${address.port}/`);
    }
  }
  return urls.slice(0,16);
}

/**
 * Unified 1-RTT sync ingress. Owns the /api/sync/blobs and /api/sync/batch
 * transports; every write is fenced through the fixed authorization platform
 * admission exactly like the capture/source transports. Trusted assembly only:
 * repositories and the commit issuer stay private.
 */
export function createSyncIngress(options:SyncIngressOptions,dependencies:SyncIngressDependencies){
  const {assets,sources,changeCursor}=dependencies;
  let authorization:CaptureC04Port|undefined;
  const bound=()=>{if(!authorization)throw new StoreError('Sync ingress has no authorization binding',503);return authorization;};
  let phase:'created'|'prepared'|'bound'|'active'|'quiescing'|'stopped'|'disposed'='created';
  let routesInstalled=false,closing:Promise<void>|undefined;
  const unavailable=()=>new StoreError('Sync ingress is unavailable',503);
  const current=()=>{if(phase!=='active')throw unavailable();};
  // Proof of upload is credential-local. Eviction or restart only costs a
  // re-upload via the protocol's existing 404 / missingBlobs repair path.
  const uploaded=new Set<string>();
  function remember(key:string){
    uploaded.delete(key);
    uploaded.add(key);
    if(uploaded.size>8192)uploaded.delete(uploaded.values().next().value!);
  }
  async function visibleBlob(hash:string,collector?:CollectorSync):Promise<Asset|undefined>{
    if(collector&&!uploaded.has(collector.id+':'+hash))return;
    try{return await assets.get(hash);}
    catch(error){if(error instanceof StoreError&&error.statusCode===404)return;throw error;}
  }
  const measure=async <T>(task:()=>Promise<T>|T,metrics?:(result:T)=>Record<string,unknown>):Promise<T>=>{
    const diagnostics=options.diagnostics;
    if(!diagnostics)return task();
    return diagnostics.measure('ingest','sync',task,metrics as never);
  };

  async function readBatchBody(req:FastifyRequest):Promise<SyncBatchItem[]>{
    const contentType=(req.headers['content-type']??'').split(';')[0].trim().toLowerCase();
    if(contentType==='application/x-ndjson'){
      const raw=req.body;
      if(!Buffer.isBuffer(raw))throw new StoreError('Sync batch ndjson requires a binary body',415);
      let bytes:Buffer=raw;
      const encoding=(req.headers['content-encoding']??'').trim().toLowerCase();
      if(encoding==='gzip'){
        try{bytes=await gunzipAsync(bytes,{maxOutputLength:SYNC_BATCH_MAX_BYTES});}
        catch{throw new StoreError('Invalid sync batch compression');}
      }else if(encoding&&encoding!=='identity')throw new StoreError('Unsupported content encoding',415);
      if(bytes.length>SYNC_BATCH_MAX_BYTES)throw new StoreError('Sync batch exceeds the body limit',413);
      const text=bytes.toString('utf8');
      const lines=text.endsWith('\n')?text.slice(0,-1).split('\n'):text.split('\n');
      if(lines.length<1||lines.length>SYNC_BATCH_MAX_ITEMS||lines.some(line=>line.length===0))throw new StoreError('Sync batch ndjson is empty or contains empty lines');
      const items:SyncBatchItem[]=[];
      try{
        for(let i=0;i<lines.length;i++){
          items.push(syncBatchItemSchema.parse(JSON.parse(lines[i]!)));
          if((i+1)%25===0&&i+1<lines.length)await yieldTurn();
        }
      }catch(error){if(error instanceof Error&&error.name==='ZodError')throw error;throw new StoreError('Invalid sync batch ndjson');}
      return items;
    }
    if(contentType==='application/json')return syncBatchEnvelopeSchema.parse(req.body).items;
    throw new StoreError('Sync batch requires application/x-ndjson or application/json',415);
  }

  /** One zod parse per item plus one policy pass over the whole batch; every
   * per-item write below reuses the parsed item and never re-parses the wire. */
  function settleBatch(request:RequestAuthority,items:SyncBatchItem[],signal:AbortSignal,collector?:CollectorSync){
    return measure(async()=>{
      const checks=bound().requests;
      checks.assertCurrent(request);
      // Check even duplicates, failed blobs and inline files before the first
      // lookup or write. The normal intake rechecks authority at commit.
      const registrations=new Map<string,NonNullable<SyncSourceItem['source']>>();
      for(const item of items){
        if(item.kind==='capture'){await checks.assertCapture(request,item);continue;}
        if(!collector)continue;
        const declared=item.kind==='source_item'?item.source:undefined;
        await collector.assertSource(item.sourceId,declared??registrations.get(item.sourceId));
        if(declared)registrations.set(item.sourceId,declared);
      }
      const results=new Map<number,{ack:SyncAck}|{fail:SyncFailedItem}>();
      const captures:{input:SyncCaptureItem;index:number}[]=[];
      const fileJobs:{index:number;item:SyncFileItem;input:FileRevision;inline?:Buffer}[]=[];
      const sourceJobs:{index:number;item:SyncSourceItem}[]=[];
      const missing=new Set<string>();
      const releases:(()=>Promise<void>)[]=[];
      const pinned=new Set<string>();
      const pinBlob=async(hash:string)=>{
        if(pinned.has(hash))return;
        releases.push(await assets.hold(hash));
        pinned.add(hash);
      };
      const seen=new Set<string>();
      try{
        const fail=(index:number,item:SyncBatchItem,status:number,error:string)=>results.set(index,{fail:failedEntry(item.kind==='capture'||item.kind==='file'?item.id:item.item.externalId,item.kind,status,error)});
        for(let index=0;index<items.length;index++){
          const item=items[index];
          const key=item.kind==='capture'?`capture:${item.id}`:item.kind==='file'?`file:${item.sourceId}:${item.id}:${item.revision}`:`source_item:${item.sourceId}:${item.item.externalId}:${item.item.revision}`;
          if(seen.has(key)){fail(index,item,422,'duplicate');continue;}
          seen.add(key);
          if(item.kind==='capture'){
            const {blobSha256}=item;
            if(blobSha256){
              const existing=await visibleBlob(blobSha256,collector);
              if(!existing){missing.add(blobSha256);fail(index,item,409,'missing_blob');continue;}
              await pinBlob(blobSha256);
            }
            captures.push({input:item,index});
          }else if(item.kind==='file'){
            let inline:Buffer|undefined;
            if(item.inlineBase64!==undefined){
              const bytes=Buffer.from(item.inlineBase64,'base64');
              if(bytes.length!==item.size){fail(index,item,422,'size_mismatch');continue;}
              inline=bytes;
            }else{
              const existing=await visibleBlob(item.blobSha256!,collector);
              if(!existing){missing.add(item.blobSha256!);fail(index,item,409,'missing_blob');continue;}
              await pinBlob(item.blobSha256!);
              if(existing.bytes!==item.size){fail(index,item,409,'size_mismatch');continue;}
            }
            const input:FileRevision={
              sourceId:item.sourceId,relativePath:item.relativePath??'',previousRevision:item.previousRevision??null,
              item:{externalId:item.id,revision:item.revision,kind:'file',layer:'original',title:item.title??'',text:'',mimeType:item.mime,observedAt:item.modifiedAt,deleted:false},
              sizeBytes:item.size,sha256:item.blobSha256,
            };
            fileJobs.push({index,item,input,...(inline?{inline}:{})});
          }else sourceJobs.push({index,item});
        }
        if(captures.length){
          const committed=await bound().captureSyncBatch(request,captures.map(entry=>entry.input),signal);
          for(let i=0;i<committed.length;i++){
            const {index}=captures[i]!,entry=committed[i]!;
            if(entry.result)results.set(index,{ack:{id:entry.id,kind:'capture',duplicate:entry.result.duplicate}});
            else{
              const failure=safeError(entry.error);
              logSettledFailure(options.diagnostics,entry.id,failure,'capture');
              results.set(index,{fail:failedEntry(entry.id,'capture',failure.status,failure.category)});
            }
          }
        }
        for(const job of sourceJobs){
          const {index,item}=job;
          try{
            if(item.source)await sources.register({id:item.sourceId,...item.source},async()=>{
              checks.assertCurrent(request);
              await collector?.assertSource(item.sourceId,item.source);
              checks.assertCurrent(request);
            });
            const ack=await bound().withSource(request,item.sourceId,item.item,()=>bound().sourceIntake.sourceItem(item.sourceId,item.item,bound().captureCommit()));
            results.set(index,{ack:{id:ack.id,kind:'source_item',sourceId:ack.sourceId,externalId:ack.externalId,revision:ack.revision,duplicate:ack.duplicate}});
          }catch(error){
            const failure=safeError(error);
            logSettledFailure(options.diagnostics,item.item.externalId,failure,'source_item');
            results.set(index,{fail:failedEntry(item.item.externalId,'source_item',failure.status,failure.category)});
          }
        }
        for(const job of fileJobs){
          const {index,item,input}=job;
          try{
            const fileAck=(captureId:string)=>({id:captureId,captureId,sourceId:input.sourceId,externalId:input.item.externalId,revision:input.item.revision,objectId:input.sha256,sha256:input.sha256,sizeBytes:input.sizeBytes,duplicate:false});
            if(job.inline){
              await checks.assertOwnSource(request,input.sourceId);
              // The wire caps inline files at 2 MiB, below one asset part.
              signal.throwIfAborted();
              const admitted=await assets.putSmall(job.inline,undefined,undefined,signal);
              releases.push(admitted.release);
              input.sha256=admitted.hash;
            }
            const ack=await bound().withFileRevision(request,input,()=>bound().fileRevisions.revision(input,bound().captureCommit(),fileAck));
            results.set(index,{ack:{id:ack.id,kind:'file',sourceId:ack.sourceId,externalId:ack.externalId,revision:ack.revision,duplicate:ack.duplicate}});
          }catch(error){
            const failure=safeError(error);
            logSettledFailure(options.diagnostics,item.id,failure,'file');
            results.set(index,{fail:failedEntry(item.id,'file',failure.status,failure.category)});
          }
        }
      }finally{
        await Promise.all(releases.splice(0).map(release=>release()));
      }
      const acked:SyncAck[]=[],duplicates:SyncAck[]=[],failed:SyncFailedItem[]=[];
      for(let index=0;index<items.length;index++){
        const result=results.get(index);
        if(!result)continue;
        if('ack' in result){acked.push(result.ack);if(result.ack.duplicate)duplicates.push(result.ack);}
        else failed.push(result.fail);
      }
      const cursor=collector?0:await changeCursor();
      return {serverVersion:options.serverVersion,acked,duplicates,missingBlobs:[...missing],failed,cursors:{perception:cursor,notifications:cursor},lanUrls:lanUrls(hostApp!)};
    },result=>({acked:result.acked.length,failed:result.failed.length,items:result.acked.length+result.failed.length}));
  }

  let hostApp:FastifyInstance|undefined;
  function routes(app:FastifyInstance,context:SyncRouteContext){
    if(routesInstalled)throw new StoreError('Sync routes are already installed',409);
    if(phase!=='prepared'&&phase!=='bound'&&phase!=='active')throw unavailable();
    routesInstalled=true;hostApp=app;
    const pin=(request:FastifyRequest)=>{
      current();
      const value=context.request(request);
      if(!value)throw new StoreError('Authorization is required',401);
      return {request:value,signal:context.requestSignal(value),collector:context.collector(request)};
    };
    const ensureParser=(type:string|RegExp,limit:number)=>{
      if(app.hasContentTypeParser(type))return;
      app.addContentTypeParser(type,{parseAs:'buffer',bodyLimit:limit},(_request,body,done)=>done(null,body));
    };
    ensureParser('application/x-ndjson',SYNC_BATCH_MAX_BYTES);
    ensureParser('application/octet-stream',SYNC_BLOB_MAX_BYTES);
    ensureParser('application/pdf',SYNC_BLOB_MAX_BYTES);
    ensureParser(/^image\//i,SYNC_BLOB_MAX_BYTES);
    ensureParser(/^audio\//i,SYNC_BLOB_MAX_BYTES);
    app.get('/api/sync/endpoints',async req=>{
      pin(req);
      return {serverVersion:options.serverVersion,lanUrls:lanUrls(app)};
    });
    app.head('/api/sync/blobs/:sha256',async(req,reply)=>{
      const sha256=blobSha256Schema.parse((req.params as {sha256:string}).sha256);
      const {collector}=pin(req);
      const existing=await visibleBlob(sha256,collector);
      if(!existing)return reply.code(404).send();
      if(collector)return reply.code(200).send();
      return reply.header('Content-Length',existing.bytes).header('X-Mote-Blob-Sha256',existing.hash).code(200).send();
    });
    app.put('/api/sync/blobs/:sha256',{bodyLimit:SYNC_BLOB_MAX_BYTES},async(req,reply)=>{
      const sha256=blobSha256Schema.parse((req.params as {sha256:string}).sha256);
      const {request,signal,collector}=pin(req);
      if(!Buffer.isBuffer(req.body))throw new StoreError('Blob upload requires a binary body',415);
      const existing=await visibleBlob(sha256,collector);
      const bytes=req.body;
      const controller=new AbortController();
      const uploadSignal=AbortSignal.any([signal,controller.signal]);
      const abort=()=>{if(!reply.raw.writableEnded)controller.abort();};
      req.raw.once('aborted',abort);reply.raw.once('close',abort);
      let staging:string|undefined;
      try{
        if(bytes.length<=SMALL_BLOB_FAST_PATH_BYTES){
          const header=await inspectImageHeader(bytes,req.headers['content-type']);
          uploadSignal.throwIfAborted();
          bound().requests.assertCurrent(request);
          const admitted=await assets.putSmall(bytes,sha256,header?.mime,uploadSignal);
          try{
            uploadSignal.throwIfAborted();
            bound().requests.assertCurrent(request);
            await assets.protectSyncUpload(sha256);
            if(collector)remember(collector.id+':'+sha256);
          }finally{await admitted.release();}
          // Finish the pin handoff before Fastify can deliver the receipt.
          // Never disclose another credential's prior upload.
          const duplicate=admitted.duplicate&&(!collector||!!existing);
          return reply.code(duplicate?200:201).send({sha256,size:admitted.bytes,duplicate});
        }
        if(existing){
          if(bytes.length!==existing.bytes||sha256Hex(bytes)!==sha256)throw new StoreError('Blob checksum does not match the URL digest',400);
          bound().requests.assertCurrent(request);
          await assets.protectSyncUpload(sha256);
          return reply.code(200).send({sha256,size:existing.bytes,duplicate:true});
        }
        staging=stagingDirectory(assets);
        await mkdir(staging,{recursive:true,mode:0o700});
        const parts:AssetPart[]=[];
        for(let offset=0;offset<bytes.length;offset+=FILE_PART_BYTES){
          uploadSignal.throwIfAborted();
          const chunk=bytes.subarray(offset,offset+FILE_PART_BYTES);
          await writeContentFileAsync(join(staging,String(parts.length)),chunk);
          parts.push({part:parts.length,hash:sha256Hex(chunk),bytes:chunk.length});
        }
        const admitted=await assets.putUpload(staging,parts,bytes.length,sha256,uploadSignal,{preserveExisting:!!collector});
        try{
          uploadSignal.throwIfAborted();
          bound().requests.assertCurrent(request);
          await assets.protectSyncUpload(sha256);
          if(collector)remember(collector.id+':'+sha256);
        }finally{await admitted.release();}
        return reply.code(201).send({sha256:admitted.hash,size:admitted.bytes,duplicate:false});
      }catch(error){
        if(error instanceof StoreError&&error.statusCode===409&&/checksum/i.test(error.message))throw new StoreError('Blob checksum does not match the URL digest',400);
        throw error;
      }finally{
        req.raw.off('aborted',abort);reply.raw.off('close',abort);
        if(staging)await rm(staging,{recursive:true,force:true}).catch(()=>{});
      }
    });
    app.post('/api/sync/batch',{bodyLimit:SYNC_BATCH_MAX_BYTES},async(req,reply)=>{
      const {request,signal,collector}=pin(req);
      const items=await readBatchBody(req);
      // Mixed batches can still be awaiting file or source I/O after their
      // capture chunks commit. Release the parser only on response completion.
      if(items.some(item=>item.kind==='capture'&&item.metadata?.rawUiTree)&&!reply.raw.destroyed){
        const resume=dependencies.deferLayoutOutputs();
        const done=()=>{reply.raw.off('finish',done);reply.raw.off('close',done);resume();};
        reply.raw.once('finish',done);reply.raw.once('close',done);
      }
      const controller=new AbortController();
      const abort=()=>{if(!reply.raw.writableEnded)controller.abort();};
      req.raw.once('aborted',abort);reply.raw.once('close',abort);
      try{
        return await settleBatch(request,items,AbortSignal.any([signal,controller.signal]),collector);
      }finally{
        req.raw.off('aborted',abort);reply.raw.off('close',abort);
      }
    });
  }

  const close=()=>closing??=(async()=>{phase='disposed';uploaded.clear();})();
  return Object.freeze({
    async prepare(){
      if(phase!=='created')throw unavailable();
      phase='prepared';
    },
    /** Trusted assembly only: the authorization platform supplies the fixed
     * commit issuer after binding the same Ingress instance. */
    bindAuthorization(value:CaptureC04Port){
      if(phase!=='prepared')throw unavailable();
      authorization=value;phase='bound';
    },
    start(){if(phase!=='bound')throw unavailable();phase='active';},
    quiesce(_reason?:StopReason){if(phase==='active')phase='quiescing';},
    stop:async(_reason?:StopReason)=>{await close();},dispose:close,close,
    /** Trusted assembly registers these on the feature child app, never globally. */
    routes,
  });
}
export type SyncIngressPlatform=ReturnType<typeof createSyncIngress>;
