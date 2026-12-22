import {gunzip} from 'node:zlib';
import {promisify} from 'node:util';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {captureSchema,rangeSchema,type CaptureInput} from '@mote/shared';
import type {StopReason} from '@mote/shared/plugin-contracts';
import {StoreError} from '../evidence-store.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import {safeError} from '../diagnostics.js';
import {CAPTURE_BATCH_MAX_BYTES} from '../capture-limits.js';
import {yieldTurn} from '../event-loop-yield.js';
import type {CaptureIntake,CommitAuthority,RequestAuthority,SourceIntake,SourceRepository} from './central-contracts.js';
import type {CaptureC04Port,CapturePort,CapturePageQuery} from '../capture-storage.js';

/** Trusted authorization members the capture transport is allowed to use. They are never
 * published: `withCapture`/`withSource` establish the admission scope that makes
 * `captureCommit()` meaningful, and the trusted owner keeps the single Ingress. */
export type CaptureIntakeAuthority=CaptureC04Port;

export interface CaptureIntakeOptions {
  /** Diagnostics is optional trusted hosting; routes work without metric recording. */
  readonly diagnostics?:Pick<ServerDiagnostics,'measure'|'record'>;
}
export interface CaptureIntakeDependencies {
  /** Trusted capture owner; the real Ingress and repositories stay private. */
  readonly port:CapturePort;
}
export interface CaptureRouteContext {
  /** Request pin bound by the host's authorization hook; never caller-supplied. */
  readonly request:(request:FastifyRequest)=>RequestAuthority|undefined;
}
export interface CaptureIntakePorts {
  readonly captureIntake:CaptureIntake;
  readonly sourceIntake:SourceIntake;
  /** Read/control repository over the real SourceStore; no Store or SQL handle. */
  readonly sources:SourceRepository;
}

const gunzipAsync=promisify(gunzip);

/** The existing receipt format: recoverable intake, never processing readiness. */
export async function parseCaptureBundle(body:unknown):Promise<CaptureInput[]>{
  if(!Buffer.isBuffer(body))throw new StoreError('Capture bundle body must be gzip bytes');
  let inflated:Buffer;
  try{inflated=await gunzipAsync(body,{maxOutputLength:CAPTURE_BATCH_MAX_BYTES});}
  catch{throw new StoreError('Invalid capture bundle compression');}
  const text=inflated.toString('utf8');
  const lines=text.endsWith('\n')?text.slice(0,-1).split('\n'):text.split('\n');
  if(lines.length<1||lines.some(line=>line.length===0))throw new StoreError('Capture bundle JSONL is empty or contains empty lines');
  try{
    const captures:CaptureInput[]=[];
    for(let i=0;i<lines.length;i++){
      captures.push(captureSchema.parse(JSON.parse(lines[i]!)));
      if((i+1)%25===0&&i+1<lines.length)await yieldTurn();
    }
    return captures;
  }catch(error){if(error instanceof z.ZodError)throw error;throw new StoreError('Invalid capture bundle JSONL');}
}

const unavailable=()=>new StoreError('Capture intake is unavailable',503);

/** Server errors inside a settled batch must surface in the error-level diagnostic
 * log without exposing capture content. `safeError` categories/diagnostics are
 * sanitized by the diagnostics writer; item ids and status codes are the only
 * identifiers recorded. */
function logSettledFailure(diagnostics:Pick<ServerDiagnostics,'record'>|undefined,itemId:string,failure:ReturnType<typeof safeError>,kind:'capture'|'source'):void{
  if(failure.status<500)return;
  diagnostics?.record('ingest.failed',{operation:'capture',statusCode:failure.status,evidenceId:itemId,category:failure.category,reason:failure.reason,diagnostic:failure.diagnostic},'error');
}

/** Owns the capture write transport and its published intake ports. It borrows
 * the vault, the source/file/material repositories and the single authorization platform;
 * closing it revokes admission and drains nothing it does not own. */
export function createCaptureIntake(options:CaptureIntakeOptions,dependencies:CaptureIntakeDependencies){
  const {port}=dependencies;
  let authorization:CaptureIntakeAuthority|undefined;
  const bound=()=>{if(!authorization)throw new StoreError('Capture intake has no authorization binding',503);return authorization;};
  let phase:'created'|'prepared'|'bound'|'active'|'quiescing'|'stopped'|'disposed'='created';
  let routesInstalled=false,closing:Promise<void>|undefined;
  const current=()=>{if(phase!=='active')throw unavailable();};
  const measure=async <T>(stage:'ingest'|'source',operation:'capture'|'timeline',task:()=>Promise<T>|T,metrics?:(result:T)=>Record<string,unknown>):Promise<T>=>{
    const diagnostics=options.diagnostics;
    if(!diagnostics)return task();
    // Call through the instance: measure() records with this.record(...).
    return diagnostics.measure(stage,operation,task,metrics as never);
  };
  const captureIntake:CaptureIntake=Object.freeze({
    capture:(input:CaptureInput,authority:CommitAuthority)=>{current();return bound().captureIntake.capture(input,authority);},
    captureSettled:(inputs:CaptureInput[],authority:CommitAuthority)=>{current();return bound().captureIntake.captureSettled(inputs,authority);},
    captureSettledBlobs:(inputs:CaptureInput[],blobHashes:ReadonlyMap<string,string>,authority:CommitAuthority)=>{current();return bound().captureIntake.captureSettledBlobs(inputs,blobHashes,authority);},
  });
  const sourceIntake:SourceIntake=Object.freeze({
    sourceItem:(sourceId:string,input:unknown,authority:CommitAuthority)=>{current();return bound().sourceIntake.sourceItem(sourceId,input,authority);},
    sourceBatch:(sourceId:string,inputs:unknown,authority:CommitAuthority)=>{current();return bound().sourceIntake.sourceBatch(sourceId,inputs,authority);},
  });
  const sourceRepository:SourceRepository=port.sources;
  const ports:CaptureIntakePorts=Object.freeze({captureIntake,sourceIntake,sources:sourceRepository});
  const settledResults=(committed:Awaited<ReturnType<CaptureIntake['captureSettled']>>)=>{
    return committed.map(item=>{
      if(item.result)return {...item.result,status:item.result.duplicate?200:201};
      const failure=safeError(item.error);
      logSettledFailure(options.diagnostics,item.id,failure,'capture');
      return {id:item.id,status:failure.status,error:failure.category};
    });
  };
  const close=()=>closing??=(async()=>{phase='disposed';})();
  function routes(app:FastifyInstance,context:CaptureRouteContext){
    if(routesInstalled)throw new StoreError('Capture routes are already installed',409);
    if(phase!=='prepared'&&phase!=='bound'&&phase!=='active')throw unavailable();
    routesInstalled=true;
    const pin=(request:FastifyRequest)=>{
      const value=context.request(request);
      if(!value)throw new StoreError('Owner authorization is required',401);
      return value;
    };
    app.post('/api/captures',async(req,reply)=>{
      const input=captureSchema.parse(req.body),request=pin(req);
      const result=await bound().withCapture(request,input,()=>measure('ingest','capture',()=>
        captureIntake.capture(input,bound().captureCommit()),value=>({count:value.duplicate?0:1})));
      return reply.code(result.duplicate?200:201).send(result);
    });
    app.post('/api/captures/bundle',{bodyLimit:12*1024*1024},async req=>{
      const captures=await parseCaptureBundle(req.body),request=pin(req);
      if(new Set(captures.map(input=>input.id)).size!==captures.length)throw new StoreError('Duplicate IDs in bundle');
      const committed=await bound().withCapture(request,captures,()=>captureIntake.captureSettled(captures,bound().captureCommit()));
      return {results:settledResults(committed)};
    });
    app.post('/api/captures/batch',{bodyLimit:12*1024*1024},async req=>{
      const {captures}=z.object({captures:z.array(captureSchema).min(1).max(25)}).strict().parse(req.body),request=pin(req);
      if(new Set(captures.map(input=>input.id)).size!==captures.length)throw new StoreError('Duplicate IDs in batch');
      const committed=await bound().withCapture(request,captures,()=>captureIntake.captureSettled(captures,bound().captureCommit()));
      return {results:settledResults(committed)};
    });
    app.get('/api/captures',async req=>{
      current();const raw=req.query as Record<string,string>,args=rangeSchema.parse(raw);
      return measure('source','timeline',()=>port.page({...args,cursor:raw.cursor} as CapturePageQuery),page=>({count:page.items.length}));
    });
  }
  return Object.freeze({
    async prepare(){
      if(phase!=='created')throw unavailable();
      port.assertRepositories();
      phase='prepared';
    },
    /** Trusted assembly only: the authorization platform supplies the fixed verifier after it bound the
     * same Ingress instance. This is not a published service or caller callback. */
    bindAuthorization(value:CaptureIntakeAuthority){
      if(phase!=='prepared')throw unavailable();
      authorization=value;phase='bound';
    },
    start(){if(phase!=='bound')throw unavailable();phase='active';},
    quiesce(_reason?:StopReason){if(phase==='active')phase='quiescing';},
    stop:async(_reason?:StopReason)=>{await close();},dispose:close,close,
    /** Trusted assembly registers these on the feature child app, never globally. */
    routes,
    /** Published intake facades plus the trusted source read/control surface used by
   * trusted assembly only (`sources` is intentionally not a host contribution).
   * Raw Ingress, Store and the commit issuer stay private. */
    ports,
  });
}
export type CaptureIntakePlatform=ReturnType<typeof createCaptureIntake>;

/** Trusted assembly closure: it binds this exact Ingress into the authorization platform, starts it and
 * returns the fixed authority. Never a published service or caller-supplied object. */
export type CaptureAuthorizationBinding=()=>CaptureIntakeAuthority|Promise<CaptureIntakeAuthority>;
/** Trusted assembly registers the owned routes on its feature child app. */
export type CaptureRouteRegistration=(platform:CaptureIntakePlatform)=>void;
