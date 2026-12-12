import type {Api} from './api';

const MAX_BLOBS=200;
const MAX_TOTAL_BYTES=16*1024*1024;
const MAX_ENTRY_BYTES=1024*1024;

type CachedThumbnail={blob:Blob;etag?:string};

/** Session-scoped in-memory thumbnail Blob LRU keyed by authenticated Api.
 * Keeps thumbnails warm across route navigation and detail open/close without
 * persisting private images to browser disk cache (server keeps Cache-Control: no-store).
 * Automatically discarded when the authenticated Api instance changes on logout/reconnect. */
class ThumbnailBlobLru {
  private readonly entries=new Map<string,CachedThumbnail>();
  private totalBytes=0;

  get(key:string):CachedThumbnail|undefined{
    const entry=this.entries.get(key);
    if(!entry)return undefined;
    this.entries.delete(key);
    this.entries.set(key,entry);
    return entry;
  }

  set(key:string,entry:CachedThumbnail):void{
    const size=entry.blob.size;
    if(size<=0||size>MAX_ENTRY_BYTES)return;
    const prior=this.entries.get(key);
    if(prior){
      this.totalBytes-=prior.blob.size;
      this.entries.delete(key);
    }
    while(this.entries.size>=MAX_BLOBS||this.totalBytes+size>MAX_TOTAL_BYTES){
      const oldest=this.entries.keys().next().value;
      if(oldest===undefined)break;
      const evicted=this.entries.get(oldest)!;
      this.totalBytes-=evicted.blob.size;
      this.entries.delete(oldest);
    }
    this.entries.set(key,entry);
    this.totalBytes+=size;
  }

  delete(key:string):void{
    const prior=this.entries.get(key);
    if(!prior)return;
    this.totalBytes-=prior.blob.size;
    this.entries.delete(key);
  }
}

const caches=new WeakMap<Api,ThumbnailBlobLru>();

function cacheFor(api:Api):ThumbnailBlobLru{
  let cache=caches.get(api);
  if(!cache){
    cache=new ThumbnailBlobLru();
    caches.set(api,cache);
  }
  return cache;
}

export function cachedThumbnailBlob(api:Api,path:string):Blob|undefined{
  return cacheFor(api).get(path)?.blob;
}

export function evictThumbnailBlob(api:Api,path:string):void{
  cacheFor(api).delete(path);
}

export async function fetchCachedThumbnail(api:Api,path:string,signal:AbortSignal):Promise<Blob>{
  const hit=cacheFor(api).get(path);
  if(hit)return hit.blob;
  const response=await api.raw(path,{
    signal,
    headers:{Accept:'image/webp,image/*;q=0.8'},
  });
  const blob=await response.blob();
  if(!signal.aborted){
    const etag=response.headers.get('ETag')??undefined;
    cacheFor(api).set(path,{blob,...(etag?{etag}:{})});
  }
  return blob;
}
