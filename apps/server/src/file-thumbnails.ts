import {randomUUID} from 'node:crypto';
import {chmod,lstat,mkdir,readdir,readFile,rename,stat,unlink,utimes,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import type {Readable} from 'node:stream';
import {sha256,StoreError} from './evidence-store.js';
import {isManagedThumbnailFilename,parseThumbnailKey,registerThumbnailPurgeHook,type ThumbnailNamespace} from './thumbnail-cache-purge.js';
import {renderThumbnailInWorker,shutdownThumbnailWorkerPool} from './thumbnail-worker-pool.js';

export const FILE_THUMBNAIL_TYPES=new Set(['image/png','image/jpeg','image/webp','image/gif']);
export const FILE_THUMBNAIL_MAX_ORIGINAL_BYTES=32*1024*1024;
/** Cache misses beyond this many concurrent renders wait for a slot before reading originals. */
export const FILE_THUMBNAIL_MAX_CONCURRENT=4;
const MAX_ITEMS=200,MAX_BYTES=16*1024*1024;
const DEFAULT_DISK_MAX_FILES=2000,DEFAULT_DISK_MAX_BYTES=64*1024*1024;

export type ThumbnailFormat='jpeg'|'webp';

export interface ThumbnailDiskCacheOptions {
  directory:string;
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

export async function readAll(stream:Readable,signal?:AbortSignal){
  const parts:Buffer[]=[];
  for await(const part of stream){
    if(signal?.aborted)throw new StoreError('Thumbnail is unavailable',404);
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}

type DiskEntry={size:number;mtimeMs:number};

function createDiskCache(options:ThumbnailDiskCacheOptions){
  const maxFiles=options.maxFiles??DEFAULT_DISK_MAX_FILES;
  const maxBytes=options.maxBytes??DEFAULT_DISK_MAX_BYTES;
  let initialized=false;
  let initializing:Promise<boolean>|undefined;
  let usable=true;
  let totalBytes=0;
  const index=new Map<string,DiskEntry>();

  const ensureDir=():Promise<boolean>=>{
    if(!usable)return Promise.resolve(false);
    if(initialized)return Promise.resolve(true);
    if(initializing)return initializing;
    initializing=(async()=>{
      try{
        let existed=false;
        try{
          const info=await lstat(options.directory);
          if(info.isSymbolicLink()||!info.isDirectory()){usable=false;return false;}
          existed=true;
        }catch(error){
          if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
          await mkdir(options.directory,{recursive:true,mode:0o700});
        }
        if(process.platform!=='win32')await chmod(options.directory,0o700);
        if(existed){
          const names=await readdir(options.directory);
          const managed=names.filter(isManagedThumbnailFilename);
          // Batch async lstats in small chunks so cold cache discovery never blocks the event loop.
          const BATCH=32;
          for(let i=0;i<managed.length;i+=BATCH){
            const slice=managed.slice(i,i+BATCH);
            const infos=await Promise.all(slice.map(async name=>{
              try{
                const info=await lstat(join(options.directory,name));
                return !info.isSymbolicLink()&&info.isFile()?{name,size:info.size,mtimeMs:info.mtimeMs}:undefined;
              }catch{return undefined;}
            }));
            for(const entry of infos){
              if(!entry||index.has(entry.name))continue;
              index.set(entry.name,{size:entry.size,mtimeMs:entry.mtimeMs});
              totalBytes+=entry.size;
            }
          }
        }
        initialized=true;
        return true;
      }catch{
        usable=false;
        return false;
      }finally{
        initializing=undefined;
      }
    })();
    return initializing;
  };

  const removeFile=async(name:string)=>{
    const filePath=join(options.directory,name);
    try{await unlink(filePath);}catch{/* Ignore cleanup failures. */}
    const prior=index.get(name);
    if(prior){totalBytes=Math.max(0,totalBytes-prior.size);index.delete(name);}
  };

  const evictIfNeeded=async()=>{
    if(index.size<=maxFiles&&totalBytes<=maxBytes)return;
    const targetFiles=Math.floor(maxFiles*0.8);
    const targetBytes=Math.floor(maxBytes*0.8);
    const ordered=[...index.entries()].sort((a,b)=>a[1].mtimeMs-b[1].mtimeMs);
    for(const [name] of ordered){
      if(index.size<=targetFiles&&totalBytes<=targetBytes)break;
      await removeFile(name);
    }
  };

  const safeReadFile=async(name:string):Promise<Buffer|undefined>=>{
    const filePath=join(options.directory,name);
    try{
      const info=await lstat(filePath);
      if(info.isSymbolicLink()||!info.isFile())return undefined;
      const bytes=await readFile(filePath);
      const now=Date.now();
      const prior=index.get(name);
      if(prior){prior.mtimeMs=now;}else{index.set(name,{size:info.size,mtimeMs:now});totalBytes+=info.size;}
      // Touch mtime asynchronously without delaying the HTTP thumbnail response.
      void utimes(filePath,now/1000,now/1000).catch(()=>{});
      return bytes;
    }catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT')await removeFile(name);
      return undefined;
    }
  };

  const diskBase=(key:string)=>parseThumbnailKey(key)?key:sha256(key);

  return {
    async read(key:string):Promise<Buffer|undefined>{
      if(!(await ensureDir()))return undefined;
      const base=diskBase(key);
      return safeReadFile(`${base}.plain`);
    },
    async write(key:string,bytes:Buffer,stillRetained?:()=>boolean|Promise<boolean>):Promise<void>{
      if(!(await ensureDir())||bytes.length>maxBytes)return;
      if(stillRetained&&!await stillRetained())return;
      const base=diskBase(key),targetName=`${base}.plain`;
      const targetPath=join(options.directory,targetName);
      const tempPath=join(options.directory,`${base}.${randomUUID()}.tmp`);
      try{
        await writeFile(tempPath,bytes,{mode:0o600,flag:'wx'});
        if(stillRetained&&!await stillRetained()){
          await unlink(tempPath).catch(()=>{});
          return;
        }
        await rename(tempPath,targetPath);
        if(stillRetained&&!await stillRetained()){
          await removeFile(targetName);
          return;
        }
        const info=await stat(targetPath);
        const prior=index.get(targetName);
        if(prior)totalBytes=Math.max(0,totalBytes-prior.size);
        index.set(targetName,{size:info.size,mtimeMs:info.mtimeMs});
        totalBytes+=info.size;
        await removeFile(`${base}.aes`);
        await evictIfNeeded();
      }catch{
        // Disposable thumbnail cache: ignore disk errors and continue from memory.
      }finally{
        await unlink(tempPath).catch(()=>{});
      }
    },
    remove(key:string):void{
      if(!usable)return;
      const base=diskBase(key);
      void removeFile(`${base}.plain`);
      void removeFile(`${base}.aes`);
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

type Job={
  key:string;
  produce:(signal:AbortSignal)=>Promise<Buffer>;
  isRetained?:()=>boolean|Promise<boolean>;
  controller:AbortController;
  live:number;
  started:boolean;
  promise:Promise<Buffer>;
  resolve:(bytes:Buffer)=>void;
  reject:(error:unknown)=>void;
};

export type FileThumbnails=ReturnType<typeof createFileThumbnails>;

/** In-memory + optional private async disk thumbnail cache keyed by original identity and output format.
 * Concurrent misses for the same key share one render, and every render holds one of
 * FILE_THUMBNAIL_MAX_CONCURRENT slots for the whole read+decode so in-flight originals stay bounded.
 * A queued job is removed once every requester sharing it has disconnected; a started render
 * aborts its internal signal if all requesters disconnect before worker dispatch, and checks
 * retention before caching in memory or on disk so erased originals are never republished. */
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
    const retainedNow=()=>job.isRetained?job.isRetained():genBefore===purgeGeneration;
    void (async()=>{
      try{
        const bytes=await job.produce(job.controller.signal);
        if(await retainedNow()){
          store(job.key,bytes);
          await disk?.write(job.key,bytes,retainedNow);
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
    async get(key:string,produce:(signal?:AbortSignal)=>Promise<Buffer>,signal?:AbortSignal,isRetained?:()=>boolean|Promise<boolean>){
      if(signal?.aborted)throw unavailable();
      const hit=cache.get(key);
      if(hit){cache.delete(key);cache.set(key,hit);return hit;}
      const diskHit=await disk?.read(key);
      if(signal?.aborted)throw unavailable();
      if(diskHit){store(key,diskHit);return diskHit;}
      let job=inflight.get(key);
      if(!job){
        let resolve!:(bytes:Buffer)=>void,reject!:(error:unknown)=>void;
        const promise=new Promise<Buffer>((res,rej)=>{resolve=res;reject=rej;});
        // Prevent unhandled rejection when all requesters abort an abandoned job.
        promise.catch(()=>{});
        job={key,produce:innerSignal=>produce(innerSignal),isRetained,controller:new AbortController(),live:0,started:false,promise,resolve,reject};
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
          if(!pending.live){
            pending.controller.abort();
            if(!pending.started){
              const index=queue.indexOf(pending);if(index!==-1)queue.splice(index,1);
              if(inflight.get(key)===pending)inflight.delete(key);
              pending.reject(unavailable());
            }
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

const sharedCaches=new Map<string,{cache:FileThumbnails;refs:number}>();
let activeThumbnailHosts=0;

/** Share one thumbnail cache and disk index across all routes serving the same vault
 * directory (both /api/files/:id/thumbnail and /api/capture-browser/:id/image?thumbnail=1).
 * Releases the shared cache and shuts down idle/active thumbnail workers when the last host closes. */
export function acquireFileThumbnails(directory?:string):{thumbnails:FileThumbnails;release:()=>void}{
  activeThumbnailHosts++;
  let released=false;
  if(!directory){
    const thumbnails=createFileThumbnails();
    return {
      thumbnails,
      release:()=>{
        if(released)return;
        released=true;
        thumbnails.clear();
        activeThumbnailHosts=Math.max(0,activeThumbnailHosts-1);
        if(activeThumbnailHosts===0)shutdownThumbnailWorkerPool();
      },
    };
  }
  const key=resolve(directory);
  let entry=sharedCaches.get(key);
  if(!entry){
    entry={cache:createFileThumbnails({diskCache:{directory:key}}),refs:0};
    sharedCaches.set(key,entry);
  }
  entry.refs++;
  const current=entry;
  return {
    thumbnails:current.cache,
    release:()=>{
      if(released)return;
      released=true;
      current.refs--;
      if(current.refs<=0){
        if(sharedCaches.get(key)===current)sharedCaches.delete(key);
        current.cache.clear();
      }
      activeThumbnailHosts=Math.max(0,activeThumbnailHosts-1);
      if(activeThumbnailHosts===0)shutdownThumbnailWorkerPool();
    },
  };
}

export async function renderFileThumbnail(bytes:Buffer,mimeType:string,format:ThumbnailFormat='jpeg',signal?:AbortSignal){
  return renderThumbnailInWorker({kind:'file',bytes,mimeType,format},signal);
}

export async function renderCaptureThumbnail(bytes:Buffer,format:ThumbnailFormat='jpeg',signal?:AbortSignal){
  return renderThumbnailInWorker({kind:'capture',bytes,format},signal);
}
