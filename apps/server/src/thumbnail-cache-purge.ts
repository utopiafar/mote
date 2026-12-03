import {existsSync,lstatSync,readdirSync,unlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';

export type ThumbnailNamespace='b'|'a';

const SELF_DESCRIBING_KEY=/^(b|a)-([a-f0-9]{64})-(?:[a-z0-9]+-)?(jpeg|webp)$/;
const MANAGED_DISK_FILE=/^(b|a)-([a-f0-9]{64})-(?:[a-z0-9]+-)?(jpeg|webp)\.(plain|aes)$/;
const MANAGED_TEMP_FILE=/^(b|a)-([a-f0-9]{64})-(?:[a-z0-9]+-)?(?:jpeg|webp)\.[a-f0-9-]{36}\.tmp$/;
const LEGACY_OPAQUE_FILE=/^[a-f0-9]{64}\.(?:plain|aes)$/;
const ANY_TEMP_FILE=/\.[a-f0-9-]{36}\.tmp$/;
const STALE_TEMP_MS=60_000;

export type ThumbnailPurgeHook=(namespace:ThumbnailNamespace,liveHashes:ReadonlySet<string>)=>void;

const purgeHooks=new Map<string,Set<ThumbnailPurgeHook>>();

export function parseThumbnailKey(key:string):{namespace:ThumbnailNamespace;hash:string;format:'jpeg'|'webp'}|undefined{
  const match=key.match(SELF_DESCRIBING_KEY);
  if(!match)return undefined;
  return {namespace:match[1] as ThumbnailNamespace,hash:match[2]!,format:match[3] as 'jpeg'|'webp'};
}

export function isManagedThumbnailFilename(name:string):boolean{
  return MANAGED_DISK_FILE.test(name)||LEGACY_OPAQUE_FILE.test(name);
}

export function registerThumbnailPurgeHook(directory:string,hook:ThumbnailPurgeHook):()=>void{
  const key=resolve(directory);
  let set=purgeHooks.get(key);
  if(!set){set=new Set();purgeHooks.set(key,set);}
  set.add(hook);
  return ()=>{
    const current=purgeHooks.get(key);
    if(!current)return;
    current.delete(hook);
    if(!current.size)purgeHooks.delete(key);
  };
}

/** Deterministically purge thumbnails whose source blob ('b') or file asset ('a')
 * is no longer retained. Safe against missing directories and symlinks. */
export function purgeThumbnailCache(directory:string,namespace:ThumbnailNamespace,liveHashes:ReadonlySet<string>):number{
  const key=resolve(directory);
  const hooks=purgeHooks.get(key);
  if(hooks){
    for(const hook of hooks){
      try{hook(namespace,liveHashes);}catch{/* Live memory eviction is best-effort alongside disk unlink. */}
    }
  }
  if(!existsSync(directory))return 0;
  let removed=0;
  try{
    const dirInfo=lstatSync(directory);
    if(dirInfo.isSymbolicLink()||!dirInfo.isDirectory())return 0;
    const now=Date.now();
    for(const name of readdirSync(directory)){
      const filePath=join(directory,name);
      let shouldRemove=false;
      const managed=name.match(MANAGED_DISK_FILE);
      if(managed){
        if(managed[1]===namespace&&!liveHashes.has(managed[2]!))shouldRemove=true;
      }else if(LEGACY_OPAQUE_FILE.test(name)){
        shouldRemove=true;
      }else{
        const managedTmp=name.match(MANAGED_TEMP_FILE);
        if(managedTmp&&managedTmp[1]===namespace&&!liveHashes.has(managedTmp[2]!)){
          shouldRemove=true;
        }else if(ANY_TEMP_FILE.test(name)){
          try{
            const info=lstatSync(filePath);
            if(!info.isSymbolicLink()&&info.isFile()&&now-info.mtimeMs>STALE_TEMP_MS)shouldRemove=true;
          }catch{/* Ignore transient temp files. */}
        }
      }
      if(!shouldRemove)continue;
      try{
        const info=lstatSync(filePath);
        if(info.isSymbolicLink()||!info.isFile())continue;
        unlinkSync(filePath);
        removed++;
      }catch{/* Ignore files already removed concurrently. */}
    }
  }catch{/* Ignore missing or unreadable disposable cache directories. */}
  return removed;
}
