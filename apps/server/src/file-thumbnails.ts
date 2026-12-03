import {randomUUID} from 'node:crypto';
import {chmodSync,existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,renameSync,statSync,unlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {Readable} from 'node:stream';
import sharp from 'sharp';
import type {ContentEncryption} from './content-encryption.js';
import {sha256,StoreError} from './evidence-store.js';
import {isManagedThumbnailFilename,parseThumbnailKey,registerThumbnailPurgeHook,type ThumbnailNamespace} from './thumbnail-cache-purge.js';

export const FILE_THUMBNAIL_TYPES=new Set(['image/png','image/jpeg','image/webp','image/gif']);
export const FILE_THUMBNAIL_MAX_ORIGINAL_BYTES=32*1024*1024;
/** Cache misses beyond this many concurrent renders wait for a slot before reading originals. */
export const FILE_THUMBNAIL_MAX_CONCURRENT=4;
const MAX_ITEMS=200,MAX_BYTES=16*1024*1024;
const DEFAULT_DISK_MAX_FILES=2000,DEFAULT_DISK_MAX_BYTES=64*1024*1024;
const DECODED_MIME:Record<string,string>={jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif'};

export type ThumbnailFormat='jpeg'|'webp';

export interface ThumbnailDiskCacheOptions {
  directory:string;
  encryption:Pick<ContentEncryption,'enabled'|'seal'|'open'>;
  maxFiles?:number;
  maxBytes?:number;
}

export interface ThumbnailCacheOptions {
  maxConcurrent?:number;
  diskCache?:ThumbnailDiskCacheOptions;
}

export function negotiateThumbnailFormat(acceptHeader:string|string[]|undefined):ThumbnailFormat {
  const raw=Array.isArray(acceptHeader)?acceptHeader.join(','):acceptHeader;
  if(!raw||!raw.toLowerCase().includes('image/webp'))return 'jpeg';
  for(const part of raw.split(',')){
    const segments=part.split(';').map(item=>item.trim()).filter(Boolean);
    if(!segments.length||segments[0].toLowerCase()!=='image/webp')continue;
    let q=1;
    for(const param of segments.slice(1)){
      const [name,value]=param.split('=').map(item=>item.trim().toLowerCase());
      if(name==='q'&&value!==undefined){
        const parsed=Number(value);
        q=Number.isFinite(parsed)?parsed:0;
      }
    }
    if(q>0)return 'webp';
  }
  return 'jpeg';
}

export function thumbnailContentType(format:ThumbnailFormat):'image/webp'|'image/jpeg'{
  return format==='webp'?'image/webp':'image/jpeg';
}

export function thumbnailEtag(key:string,format:ThumbnailFormat):string{
  return `"thumb-${sha256(`${key}\0${format}`).slice(0,24)}"`;
}

export function etagMatches(ifNoneMatch:string|string[]|undefined,etag:string):boolean{
  const raw=Array.isArray(ifNoneMatch)?ifNoneMatch.join(','):ifNoneMatch;
  if(!raw)return false;
  const normalize=(tag:string)=>tag.trim().replace(/^W\//i,'');
  const target=normalize(etag);
  for(const entry of raw.split(',')){
    const trimmed=entry.trim();
    if(trimmed==='*'||normalize(trimmed)===target)return true;
  }
  return false;
}

export function appendVaryHeader(existing:unknown,token:string):string{
  const values=Array.isArray(existing)?existing.flatMap(item=>String(item).split(',')):typeof existing==='string'?existing.split(','):[];
  const tokens=values.map(item=>item.trim()).filter(Boolean);
  if(!tokens.some(item=>item.toLowerCase()===token.toLowerCase()))tokens.push(token);
  return tokens.join(', ');
}

export async function readAll(stream:Readable){const parts:Buffer[]=[];for await(const part of stream)parts.push(part as Buffer);return Buffer.concat(parts);}

type DiskEntry={size:number;mtimeMs:number};

function createDiskCache(options:ThumbnailDiskCacheOptions){
  const maxFiles=options.maxFiles??DEFAULT_DISK_MAX_FILES;
  const maxBytes=options.maxBytes??DEFAULT_DISK_MAX_BYTES;
  let initialized=false;
  let usable=true;
  let totalBytes=0;
  const index=new Map<string,DiskEntry>();

  const ensureDir=():boolean=>{
    if(!usable)return false;
    try{
      if(existsSync(options.directory)){
        const info=lstatSync(options.directory);
        if(info.isSymbolicLink()||!info.isDirectory()){usable=false;return false;}
      }else{
        mkdirSync(options.directory,{recursive:true,mode:0o700});
      }
      if(process.platform!=='win32')chmodSync(options.directory,0o700);
      if(!initialized){
        initialized=true;
        for(const name of readdirSync(options.directory)){
          if(!isManagedThumbnailFilename(name))continue;
          try{
            const filePath=join(options.directory,name);
            const info=lstatSync(filePath);
            if(info.isSymbolicLink()||!info.isFile())continue;
            index.set(name,{size:info.size,mtimeMs:info.mtimeMs});
            totalBytes+=info.size;
          }catch{/* Ignore transient or unreadable entries. */}
        }
      }
      return true;
    }catch{
      usable=false;
      return false;
    }
  };

  const removeFile=(name:string)=>{
    const filePath=join(options.directory,name);
    try{if(existsSync(filePath))unlinkSync(filePath);}catch{/* Ignore cleanup failures. */}
    const prior=index.get(name);
    if(prior){totalBytes=Math.max(0,totalBytes-prior.size);index.delete(name);}
  };

  const evictIfNeeded=()=>{
    if(index.size<=maxFiles&&totalBytes<=maxBytes)return;
    const targetFiles=Math.floor(maxFiles*0.8);
    const targetBytes=Math.floor(maxBytes*0.8);
    const ordered=[...index.entries()].sort((a,b)=>a[1].mtimeMs-b[1].mtimeMs);
    for(const [name] of ordered){
      if(index.size<=targetFiles&&totalBytes<=targetBytes)break;
      removeFile(name);
    }
  };

  const safeReadFile=(name:string,encrypted:boolean):Buffer|undefined=>{
    const filePath=join(options.directory,name);
    if(!existsSync(filePath))return;
    try{
      const info=lstatSync(filePath);
      if(info.isSymbolicLink()||!info.isFile())return;
      const raw=readFileSync(filePath);
      const bytes=encrypted?options.encryption.open(raw):raw;
      const now=Date.now();
      try{utimesSync(filePath,now/1000,now/1000);}catch{/* Best-effort mtime touch. */}
      const prior=index.get(name);
      if(prior){prior.mtimeMs=now;}else{index.set(name,{size:info.size,mtimeMs:now});totalBytes+=info.size;}
      return bytes;
    }catch{
      removeFile(name);
      return;
    }
  };

  const diskBase=(key:string)=>parseThumbnailKey(key)?key:sha256(key);

  return {
    read(key:string):Buffer|undefined{
      if(!ensureDir())return;
      const base=diskBase(key),plain=`${base}.plain`,sealed=`${base}.aes`;
      if(options.encryption.enabled){
        if(existsSync(join(options.directory,plain)))removeFile(plain);
        return safeReadFile(sealed,true);
      }
      return safeReadFile(plain,false)??safeReadFile(sealed,true);
    },
    write(key:string,bytes:Buffer):void{
      if(!ensureDir()||bytes.length>maxBytes)return;
      const base=diskBase(key),encrypted=options.encryption.enabled;
      const targetName=encrypted?`${base}.aes`:`${base}.plain`;
      const staleName=encrypted?`${base}.plain`:`${base}.aes`;
      const targetPath=join(options.directory,targetName);
      const tempPath=join(options.directory,`${base}.${randomUUID()}.tmp`);
      try{
        const payload=encrypted?options.encryption.seal(bytes):bytes;
        writeFileSync(tempPath,payload,{mode:0o600,flag:'wx'});
        renameSync(tempPath,targetPath);
        const info=statSync(targetPath);
        const prior=index.get(targetName);
        if(prior)totalBytes=Math.max(0,totalBytes-prior.size);
        index.set(targetName,{size:info.size,mtimeMs:info.mtimeMs});
        totalBytes+=info.size;
        if(existsSync(join(options.directory,staleName)))removeFile(staleName);
        evictIfNeeded();
      }catch{
        // Disposable thumbnail cache: ignore disk errors and continue from memory.
      }finally{
        try{if(existsSync(tempPath))unlinkSync(tempPath);}catch{/* Ignore cleanup failures. */}
      }
    },
    remove(key:string):void{
      if(!usable||!existsSync(options.directory))return;
      const base=diskBase(key);
      removeFile(`${base}.plain`);
      removeFile(`${base}.aes`);
    },
    forgetByNamespace(namespace:ThumbnailNamespace,liveHashes:ReadonlySet<string>):void{
      for(const name of [...index.keys()]){
        const dot=name.lastIndexOf('.');
        const parsed=dot>0?parseThumbnailKey(name.slice(0,dot)):undefined;
        if(!parsed||(parsed.namespace===namespace&&!liveHashes.has(parsed.hash))){
          const prior=index.get(name);
          if(prior){totalBytes=Math.max(0,totalBytes-prior.size);index.delete(name);}
        }
      }
    },
  };
}

type Job={key:string;produce:()=>Promise<Buffer>;isRetained?:()=>boolean;live:number;started:boolean;promise:Promise<Buffer>;resolve:(bytes:Buffer)=>void;reject:(error:unknown)=>void};

/** In-memory + optional private disk thumbnail cache keyed by original identity and output format.
 * Concurrent misses for the same key share one render, and every render holds one of
 * FILE_THUMBNAIL_MAX_CONCURRENT slots for the whole read+decode so in-flight originals stay bounded.
 * A queued job is removed once every requester sharing it has disconnected; a started render
 * checks retention before caching in memory or on disk so erased originals are never republished. */
export function createFileThumbnails(options:number|ThumbnailCacheOptions=FILE_THUMBNAIL_MAX_CONCURRENT){
  const maxConcurrent=typeof options==='number'?options:(options.maxConcurrent??FILE_THUMBNAIL_MAX_CONCURRENT);
  const diskCacheOptions=typeof options==='number'?undefined:options.diskCache;
  const disk=diskCacheOptions?createDiskCache(diskCacheOptions):undefined;
  const cache=new Map<string,Buffer>(),inflight=new Map<string,Job>(),queue:Job[]=[];
  let cachedBytes=0,running=0,purgeGeneration=0;
  const evictMemory=(key:string)=>{
    const prior=cache.get(key);
    if(!prior)return;
    cachedBytes-=prior.length;
    cache.delete(key);
  };
  const unregisterPurge=diskCacheOptions
    ?registerThumbnailPurgeHook(diskCacheOptions.directory,(namespace,liveHashes)=>{
      purgeGeneration++;
      for(const key of [...cache.keys()]){
        const parsed=parseThumbnailKey(key);
        if(parsed&&parsed.namespace===namespace&&!liveHashes.has(parsed.hash))evictMemory(key);
      }
      disk?.forgetByNamespace(namespace,liveHashes);
    })
    :undefined;
  const store=(key:string,bytes:Buffer)=>{
    while(cache.size>=MAX_ITEMS||cachedBytes+bytes.length>MAX_BYTES){
      const oldest=cache.keys().next().value;if(oldest===undefined)break;
      cachedBytes-=cache.get(oldest)!.length;cache.delete(oldest);
    }
    const prior=cache.get(key);if(prior)cachedBytes-=prior.length;
    cache.set(key,bytes);cachedBytes+=bytes.length;
  };
  const unavailable=()=>new StoreError('Thumbnail is unavailable',404);
  const admit=(job:Job)=>{
    job.started=true;running++;
    const genBefore=purgeGeneration;
    void (async()=>{
      try{
        const bytes=await job.produce();
        const stillRetained=job.isRetained?job.isRetained():genBefore===purgeGeneration;
        if(stillRetained){
          store(job.key,bytes);
          disk?.write(job.key,bytes);
        }else{
          evictMemory(job.key);
          disk?.remove(job.key);
        }
        job.resolve(bytes);
      }
      catch(error){job.reject(error);}
      finally{
        if(inflight.get(job.key)===job)inflight.delete(job.key);
        running--;
        const next=queue.shift();if(next)admit(next);
      }
    })();
  };
  return {
    async get(key:string,produce:()=>Promise<Buffer>,signal?:AbortSignal,isRetained?:()=>boolean){
      if(signal?.aborted)throw unavailable();
      const hit=cache.get(key);
      if(hit){cache.delete(key);cache.set(key,hit);return hit;}
      const diskHit=disk?.read(key);
      if(diskHit){store(key,diskHit);return diskHit;}
      let job=inflight.get(key);
      if(!job){
        let resolve!:(bytes:Buffer)=>void,reject!:(error:unknown)=>void;
        const promise=new Promise<Buffer>((res,rej)=>{resolve=res;reject=rej;});
        job={key,produce,isRetained,live:0,started:false,promise,resolve,reject};
        inflight.set(key,job);queue.push(job);
      }else if(isRetained&&!job.isRetained){
        job.isRetained=isRetained;
      }
      const pending=job;pending.live++;
      return new Promise<Buffer>((resolve,reject)=>{
        let counted=true;
        const untrack=()=>{
          if(!counted)return;
          counted=false;pending.live--;signal?.removeEventListener('abort',abort);
          if(!pending.live&&!pending.started){
            const index=queue.indexOf(pending);if(index!==-1)queue.splice(index,1);
            if(inflight.get(key)===pending)inflight.delete(key);
            pending.reject(unavailable());
          }
        };
        const abort=()=>{untrack();reject(unavailable());};
        pending.promise.then(bytes=>{untrack();resolve(bytes);},error=>{untrack();reject(error);});
        signal?.addEventListener('abort',abort,{once:true});
        if(signal?.aborted)abort();
        // Track the requester before admitting work, including synchronously failing producers.
        if(running<maxConcurrent){const next=queue.shift();if(next)admit(next);}
      });
    },
    clear(){unregisterPurge?.();cache.clear();cachedBytes=0;},
  };
}

export async function renderFileThumbnail(bytes:Buffer,mimeType:string,format:ThumbnailFormat='jpeg'){
  let decoded:string|undefined;
  try{decoded=(await sharp(bytes).metadata()).format;}catch{decoded=undefined;}
  if(DECODED_MIME[decoded??'']!==mimeType)throw new StoreError('Thumbnail is unavailable',404);
  try{
    const pipeline=sharp(bytes,{limitInputPixels:24_000_000}).rotate().flatten({background:'#ffffff'}).resize({width:480,height:480,fit:'inside',withoutEnlargement:true});
    return await (format==='webp'?pipeline.webp({quality:74}):pipeline.jpeg({quality:72})).toBuffer();
  }
  catch{throw new StoreError('Thumbnail is unavailable',404);}
}

export async function renderCaptureThumbnail(bytes:Buffer,format:ThumbnailFormat='jpeg'){
  const pipeline=sharp(bytes,{limitInputPixels:24_000_000}).resize({width:480,height:480,fit:'inside',withoutEnlargement:true});
  return await (format==='webp'?pipeline.webp({quality:74}):pipeline.jpeg({quality:72})).toBuffer();
}
