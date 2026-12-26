import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {rm} from 'node:fs/promises';
import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {ArchivedFileStore,archiveRelativePath} from './archived-files.js';
import {FILE_MAX_BYTES,FILE_PART_RECEIPTS} from '@mote/shared';
import {privateDirectory,readContentFile,writeContentFile} from './private-storage.js';
import {UploadHttpProtection} from './local-rate-limits.js';
const PART=4*1024*1024;
const manifestSchema=z.object({id:z.string().uuid().optional(),name:z.string().min(1).max(1000),sizeBytes:z.number().int().safe().min(0).max(FILE_MAX_BYTES),mimeType:z.string().max(200).optional()}).strict();
type PartMeta={part:number;bytes:number;hash:string};
type Session=z.infer<typeof manifestSchema>&{id:string;fileId?:string;parts:Record<string,PartMeta>};

/** Bounded binary upload staged on disk without SQLite upload tables. */
export class ImportUploads {
 private directory:string;private pending=new Map<string,Promise<unknown>>();private closing=new AbortController();private closed=false;private closingTask?:Promise<void>;
 constructor(private store:Store,private files:ArchivedFileStore){this.directory=join(store.directory,'import-uploads');privateDirectory(this.directory);}
 private assertOpen(){if(this.closed)throw new StoreError('Import uploads are closed',503);}
 private sessionPath(id:string){return join(this.directory,`${id}.session.json`);}
 private readSession(id:string):Session|undefined{const p=this.sessionPath(id);if(!existsSync(p))return undefined;return JSON.parse(readFileSync(p,'utf8')) as Session;}
 private writeSession(s:Session){privateDirectory(this.directory);writeFileSync(this.sessionPath(s.id),JSON.stringify(s),{mode:0o600});}
 private load(id:string):Session{const s=this.readSession(id);if(!s)throw new StoreError('Upload missing',404);return s;}
 begin(raw:unknown,admitUpload?:()=>void){
  this.assertOpen();
  if(this.closing.signal.aborted)throw new StoreError('Import uploads are closed',503);
  const input=manifestSchema.parse(raw),id=input.id??randomUUID();archiveRelativePath(input.name);
  const prior=this.readSession(id);
  if(prior){if(prior.name!==input.name||prior.sizeBytes!==input.sizeBytes||prior.mimeType!==input.mimeType)throw new StoreError('Upload identity conflict',409);}
  else{if(input.sizeBytes>PART)admitUpload?.();this.writeSession({...input,id,parts:{}});}
  return this.status(id);
 }
 status(id:string,afterPart=-1){
  this.assertOpen();if(!Number.isSafeInteger(afterPart)||afterPart<-1)throw new StoreError('Invalid upload receipt cursor');
  const value=this.load(id);
  const rows=Object.values(value.parts).filter(p=>p.part>afterPart).sort((a,b)=>a.part-b.part);
  const parts=rows.slice(0,FILE_PART_RECEIPTS);
  return {id,partBytes:PART,fileId:value.fileId,parts,nextPart:rows.length>FILE_PART_RECEIPTS?Number(parts.at(-1)!.part):null};
 }
 part(id:string,part:number,bytes:Buffer){
  this.assertOpen();const manifest=this.load(id),expected=Math.min(PART,manifest.sizeBytes-part*PART);
  if(!Buffer.isBuffer(bytes)||!Number.isSafeInteger(part)||part<0||part>=Math.ceil(manifest.sizeBytes/PART)||!Number.isSafeInteger(part*PART)||bytes.length!==expected)throw new StoreError('Invalid import part');
  const hash=sha256(bytes),prior=manifest.parts[String(part)];
  if(prior){if(prior.hash!==hash)throw new StoreError('Import part conflicts',409);return {part,bytes:bytes.length,hash};}
  if(manifest.fileId)throw new StoreError('Upload already committed',409);
  const directory=join(this.directory,id);privateDirectory(directory);writeContentFile(join(directory,String(part)),bytes);
  manifest.parts[String(part)]={part,bytes:bytes.length,hash};this.writeSession(manifest);
  return {part,bytes:bytes.length,hash};
 }
 close():Promise<void>{return this.closingTask??=(async()=>{this.closed=true;this.closing.abort();await Promise.allSettled([...this.pending.values()]);})();}
 async commit(id:string,signal?:AbortSignal){this.assertOpen();const prior=this.pending.get(id)??Promise.resolve(),next=prior.catch(()=>{}).then(()=>this.commitOnce(id,signal));this.pending.set(id,next);try{return await next;}finally{if(this.pending.get(id)===next)this.pending.delete(id);}}
 private async releaseParts(id:string){
  const s=this.readSession(id);if(s&&Object.keys(s.parts).length){s.parts={};this.writeSession(s);}
  await rm(join(this.directory,id),{force:true,recursive:true});
 }
 private async commitOnce(id:string,signal?:AbortSignal){
  const cancellation=AbortSignal.any([this.closing.signal,...(signal?[signal]:[])]);cancellation.throwIfAborted();
  const manifest=this.load(id);if(manifest.fileId){const file=await this.files.get(manifest.fileId);await this.releaseParts(id);return file;}
  const parts=Object.values(manifest.parts).sort((a,b)=>a.part-b.part);
  if(parts.length!==Math.ceil(manifest.sizeBytes/PART))throw new StoreError('Import upload incomplete',409);
  const directory=this.directory;
  function* buffers(){let index=0;for(const part of parts){if(Number(part.part)!==index)throw new StoreError('Missing import part',409);const bytes=readContentFile(join(directory,id,String(index++)));if(bytes.length!==part.bytes||sha256(bytes)!==part.hash)throw new StoreError('Import checksum mismatch',409);yield bytes;}}
  const file=manifest.sizeBytes<=PART?await this.files.putParts({name:manifest.name,mimeType:manifest.mimeType},buffers(),manifest.sizeBytes,()=>cancellation.throwIfAborted(),undefined,{signal:cancellation}):await this.files.putUpload({name:manifest.name,mimeType:manifest.mimeType},join(directory,id),parts,manifest.sizeBytes,cancellation,()=>{this.load(id);});
  // COMMIT won. Persist the idempotent receipt even if the HTTP peer left.
  this.load(id);
  this.writeSession({...manifest,fileId:file.id,parts:{}});
  await rm(join(this.directory,id),{force:true,recursive:true});return file;
 }
}
export function registerImportUploads(app:FastifyInstance,uploads:ImportUploads,requestSignal:(request:FastifyRequest)=>AbortSignal){
 const protection=new UploadHttpProtection();protection.install(app);
 app.addContentTypeParser('application/octet-stream',{parseAs:'buffer',bodyLimit:PART},(_req,body,done)=>done(null,body));
 app.addHook('preClose',async()=>uploads.close());
 app.post('/api/import-uploads',{bodyLimit:4096},async req=>uploads.begin(req.body,()=>protection.admit(req)));
 app.get('/api/import-uploads/:id',async req=>{const {id}=z.object({id:z.string().uuid()}).parse(req.params),query=z.object({afterPart:z.coerce.number().int().safe().min(-1).default(-1)}).strict().parse(req.query);return uploads.status(id,query.afterPart);});
 app.put('/api/import-uploads/:id/parts/:part',{bodyLimit:PART,onRequest:protection.receive},async req=>{const {id,part}=z.object({id:z.string().uuid(),part:z.coerce.number().int().safe().nonnegative()}).parse(req.params);return uploads.part(id,part,req.body as Buffer);});
 app.post('/api/import-uploads/:id/commit',async(req,reply)=>{
  const controller=new AbortController(),abort=()=>{if(!reply.raw.writableEnded)controller.abort();};req.raw.once('aborted',abort);reply.raw.once('close',abort);
  try{return await protection.commit(req,()=>uploads.commit(z.object({id:z.string().uuid()}).parse(req.params).id,AbortSignal.any([controller.signal,requestSignal(req)])));}finally{req.raw.off('aborted',abort);reply.raw.off('close',abort);}
 });
 return uploads;
}
