import {fork} from 'node:child_process';
import {createRequire} from 'node:module';
import sharp from 'sharp';
import {StoreError} from './evidence-store.js';

/** Header inspection only. No pixel decoding, re-encoding or worker process.
 * A generic sync blob may be an archive, including an animated image. The
 * capture wire contract is narrower and requires a single bounded frame. */
export async function inspectImageHeader(bytes:Buffer,declared?:string,capture=false){
 const signature=bytes.toString('latin1',0,12);
 const known=signature.startsWith('\x89PNG\r\n\x1a\n')||signature.startsWith('\xff\xd8\xff')||
  signature.startsWith('RIFF')&&signature.endsWith('WEBP')||/^GIF8[79]a/.test(signature)||
  /^....ftyp(?:avif|avis|heic|heix|hevc|hevx|mif1|msf1)$/s.test(signature);
 const expected=declared?.split(';')[0]?.trim().toLowerCase().replace('image/jpg','image/jpeg').replace('image/heif','image/heic');
 const supported=['image/jpeg','image/png','image/webp','image/gif','image/avif','image/heic'];
 if(!capture&&!known&&!supported.includes(expected??''))return;
 if(!known)throw new StoreError('Unreadable or oversized image');
 const meta=await sharp(bytes,{limitInputPixels:capture?24_000_000:undefined}).metadata()
  .catch(()=>{throw new StoreError('Unreadable or oversized image');});
 const mime=meta.format==='heif'?(meta.compression==='av1'?'image/avif':'image/heic'):'image/'+meta.format;
 if(!meta.width||!meta.height||!supported.includes(mime)||
    (capture||supported.includes(expected??''))&&expected!==mime||
    capture&&((meta.pages??1)>1||meta.width*meta.height>24_000_000))
  throw new StoreError('Image content does not match supported single-frame MIME');
 return {mime,width:meta.width,height:meta.height};
}
export type AssetPreparation={directory:string;staging:string;destinationRoot:string;hash?:string;bytes:number;partBytes:number};
export type PreparedAsset={hash:string;parts:number;metadataHash:string;destination?:{dev:number;ino:number;mtimeMs:number}};
// Hashing, encryption and durable writes cover an entire supported original.
const ASSET_EXECUTION_TIMEOUT_MS=15*60*1000;
let active=0;const queue:(()=>void)[]=[];
/** File bytes, crypto and durable staging run in at most two child processes.
 * No worker opens the vault database or holds a metadata transaction. */
export async function prepareAsset(task:AssetPreparation,signal?:AbortSignal):Promise<PreparedAsset>{
 signal?.throwIfAborted();
 const controller=new AbortController(),deadline=controller.signal,abortParent=()=>controller.abort(signal?.reason);
 let timeout:ReturnType<typeof setTimeout>|undefined;
 signal?.addEventListener('abort',abortParent,{once:true});let admitted=false;
 try{
 await new Promise<void>((resolve,reject)=>{const enter=()=>{deadline.removeEventListener('abort',abort);active++;admitted=true;resolve();};const abort=()=>{const index=queue.indexOf(enter);if(index>=0)queue.splice(index,1);reject(deadline.reason);};deadline.addEventListener('abort',abort,{once:true});if(active<2)enter();else queue.push(enter);});
 timeout=setTimeout(()=>controller.abort(new DOMException('Asset preparation timed out','TimeoutError')),ASSET_EXECUTION_TIMEOUT_MS);timeout.unref();
 return await new Promise<PreparedAsset>((resolve,reject)=>{
  const extension=import.meta.url.endsWith('.ts')?'ts':'js';
  const child=fork(new URL(`./asset-worker.${extension}`,import.meta.url),[],{stdio:['ignore','ignore','ignore','ipc'],execArgv:extension==='ts'?['--import',createRequire(import.meta.url).resolve('tsx')]:[]});let settled=false;
  const done=(error?:unknown,result?:PreparedAsset)=>{if(settled)return;settled=true;deadline.removeEventListener('abort',abort);if(error&&child.exitCode===null&&child.signalCode===null&&child.pid){child.once('exit',()=>reject(error));child.kill('SIGKILL');}else if(error)reject(error);else resolve(result!);};
  const abort=()=>done(deadline.reason);deadline.addEventListener('abort',abort,{once:true});if(deadline.aborted){abort();return;}
  child.once('error',error=>done(error));child.once('exit',()=>{if(!settled)done(new StoreError('Asset preparation interrupted',503));});
  child.once('message',(message:{ok:boolean;result?:PreparedAsset;code?:string})=>{const full=message.code==='ENOSPC'||message.code==='EDQUOT';if(message.ok)done(undefined,message.result);else done(new StoreError(full?'Asset storage is full':message.code==='invalid_existing'?'Asset checksum mismatch':message.code==='asset_changed'?'Asset changed during preparation':'File part or checksum verification failed',full?507:message.code==='invalid_existing'?500:409));});
  child.send(task,error=>{if(error)done(error);});
 });}finally{clearTimeout(timeout);signal?.removeEventListener('abort',abortParent);if(admitted){active--;queue.shift()?.();}}
}
