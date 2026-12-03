import type {NavRevisionKey,NavState} from '@mote/shared';
import {ApiError,type Api} from './api';
export type ResourceSnapshot<T>={data?:T;error?:unknown;loading:boolean};

/** Which cached reads belong to each owner-visible navigation revision. A
 * revision change retires only that collection; unrelated pages keep their
 * in-memory data until a later revision actually names them. */
const navResourceMatchers:Record<NavRevisionKey,(key:string)=>boolean>={
 library:key=>/^\/api\/(library(\/|\?|$)|capture-browser(\/|\?|$)|captures(\/|\?|$)|materials(\/|\?|$)|files(\/|\?|$)|activity(\/|\?|$)|work-activity(\/|\?|$)|source-items(\/|\?|$)|sources\/|imports(\/|\?|$)|agent-view\/(materials|material-read|source-items)(\/|\?|$))/.test(key),
 cards:key=>/^\/api\/(assistant-cards|assistant-notifications)(\/|\?|$)/.test(key),
 commitments:key=>/^\/api\/(assistant\/(commitments|goals)|todos)(\/|\?|$)/.test(key),
 matters:key=>/^\/api\/(assistant\/(matters|routines|workbench|tasks)|actions)(\/|\?|$)/.test(key),
 memory:key=>/^\/api\/(memories|memory-jobs|memory-spaces|memory-recipes|memory-integrations|context-trees)(\/|\?|$)/.test(key),
 sources:key=>/^\/api\/(sources|connections|connectors|source-connectors|discovery)(\/|\?|$)/.test(key),
 plugins:key=>/^\/api\/(plugins|plugin-instances|plugin-center)(\/|\?|$)/.test(key),
};
/** Collection endpoints whose freshness is tracked by NavState revisions (plus
 * stable shell descriptors). Single-item detail paths (e.g. /api/captures/:id)
 * and sealed timeline member groups are excluded so reopening always revalidates. */
const navManagedCollectionPattern=/^\/api\/(?:library\/browse|library\/catalog|capture-browser(?:\/(?:timeline|albums|album-images|sessions))?|captures|materials|files|activity|work-activity|source-items|imports|memories|memory-jobs|memory-spaces|memory-recipes|memory-integrations|context-trees|assistant-cards|assistant-notifications|assistant\/(?:commitments|goals|ideas|matters|routines|workbench|tasks)|todos|actions|sources|connections|connectors|source-connectors|discovery|plugins|plugin-instances|plugin-center|features|conversations\/main)(?:\?|$)/;

export function isNavManagedCollectionKey(key:string):boolean{
 return navManagedCollectionPattern.test(key);
}

/** Read resources belong to one authenticated Api instance. Aborted generations
 * cannot publish, even when the underlying transport ignores cancellation. */
export class Resource<T>{
 private snapshot:ResourceSnapshot<T>={loading:true};private listeners=new Set<()=>void>();private controller?:AbortController;private generation=0;private dirty=true;private followup=false;
 private pollers=new Map<number,number>();private timer?:ReturnType<typeof setTimeout>;
 constructor(readonly key:string,private api:Api,private isNavManaged:()=>boolean=()=>false){}
 getSnapshot=()=>this.snapshot;
 subscribe=(listener:()=>void)=>{this.listeners.add(listener);if(this.dirty&&!this.controller)this.refresh();return()=>{this.listeners.delete(listener);if(!this.listeners.size){const keepFresh=!this.controller&&!this.followup&&this.isNavManaged()&&isNavManagedCollectionKey(this.key)&&this.snapshot.data!==undefined&&this.snapshot.error===undefined;if(!keepFresh)this.dirty=true;this.followup=false;}if(!this.listeners.size&&this.controller){this.controller.abort();this.controller=undefined;this.generation++;this.dirty=true;this.snapshot={...this.snapshot,loading:false};}};};
 get observed(){return this.listeners.size>0;}
 poll=(interval:number)=>{this.pollers.set(interval,(this.pollers.get(interval)??0)+1);this.schedule();return()=>{const count=this.pollers.get(interval)??0;if(count<=1)this.pollers.delete(interval);else this.pollers.set(interval,count-1);this.schedule();};};
 private schedule(){clearTimeout(this.timer);if(!this.pollers.size)return;this.timer=setTimeout(()=>{if(this.observed&&!this.snapshot.loading&&(typeof document==='undefined'||!document.hidden))this.refresh();this.schedule();},Math.max(250,Math.min(...this.pollers.keys())));}
 // Change notifications are hints, not ownership changes. Let a slow read finish
 // and coalesce all in-flight hints into one follow-up instead of starving it.
 invalidate(retire=false){
  if(retire){this.controller?.abort();this.controller=undefined;this.generation++;this.followup=false;this.publish({loading:this.observed});}
  this.dirty=true;if(!this.observed)return;if(this.controller){this.followup=true;return;}this.refresh();
 }
 refresh=()=>{this.controller?.abort();const controller=new AbortController(),generation=++this.generation;this.controller=controller;this.dirty=false;this.followup=false;this.publish({...this.snapshot,error:undefined,loading:true});
  void this.api.request<T>(this.key,{signal:controller.signal}).then(data=>{if(this.generation===generation&&!controller.signal.aborted)this.publish({data,loading:false});}).catch(error=>{if(this.generation===generation&&!controller.signal.aborted){this.dirty=true;this.publish({...(error instanceof ApiError&&[401,403,404,410].includes(error.status)?{}:this.snapshot),error,loading:false});}}).finally(()=>{if(this.controller===controller){this.controller=undefined;if(this.followup&&this.observed)this.refresh();}});
 };
 private publish(value:ResourceSnapshot<T>){this.snapshot=value;this.listeners.forEach(listener=>listener());}
}
export class ResourceCache {
 private entries=new Map<string,Resource<unknown>>();
 private navManaged=false;
 constructor(private api:Api){}
 get isNavManaged():boolean{return this.navManaged;}
 setNavManaged(active:boolean){this.navManaged=active;}
 get<T>(key:string):Resource<T>{let entry=this.entries.get(key);if(!entry){for(const [old,value] of this.entries){if(this.entries.size<100)break;if(!value.observed)this.entries.delete(old);}entry=new Resource(key,this.api,()=>this.navManaged);this.entries.set(key,entry);}return entry as Resource<T>;}
 invalidate(matches:(key:string)=>boolean,retire=false){for(const [key,entry] of this.entries)if(matches(key))entry.invalidate(retire);}
 /** Drop this owner's cached entries. Used when an authenticated owner
  * changes; a later reader must not resolve an old owner's page from cache. */
 clear(){this.navManaged=false;this.entries.clear();}
}
const caches=new WeakMap<Api,ResourceCache>();
export function resources(api:Api){let cache=caches.get(api);if(!cache){cache=new ResourceCache(api);caches.set(api,cache);}return cache;}

/** Compare the two navigation snapshots and pick the collections whose opaque
 * revision strings changed. The first snapshot only establishes the baseline. */
export function changedNavigationRevisions(previous:NavState|undefined,next:NavState):NavRevisionKey[]{
 return (Object.keys(navResourceMatchers) as NavRevisionKey[]).filter(key=>!previous||previous.revisions[key]!==next.revisions[key]);
}
/** One visible NV2 read both updates badges and retires exactly the cached
 * reads owned by changed collections. A failed read retires nothing. */
export function invalidateNavigationResources(api:Api,previous:NavState|undefined,next:NavState):NavRevisionKey[]{
 const changed=changedNavigationRevisions(previous,next);
 if(changed.length)resources(api).invalidate(key=>changed.some(name=>navResourceMatchers[name](key)));
 return changed;
}
/** Imports and captures only replace material-facing reads. */
export function invalidateLibraryResources(api:Api){resources(api).invalidate(navResourceMatchers.library);}

/** Event-driven reads share the same generation as mounted views. Each caller
 * releases its subscription on cancellation, without cancelling other readers. */
export function readResource<T>(api:Api,path:string,signal:AbortSignal):Promise<T>{
 if(signal.aborted)return Promise.reject(signal.reason??new DOMException('Aborted','AbortError'));
 const resource=resources(api).get<T>(path);
 return new Promise<T>((resolve,reject)=>{
  let unsubscribe:(()=>void)|undefined,done=false;
  const finish=(error:unknown,data?:T)=>{if(done)return;done=true;unsubscribe?.();signal.removeEventListener('abort',abort);if(error)reject(error);else resolve(data!);};
  const abort=()=>finish(signal.reason??new DOMException('Aborted','AbortError'));
  const update=()=>{const snapshot=resource.getSnapshot();if(!snapshot.loading){if(snapshot.error)finish(snapshot.error);else if(snapshot.data!==undefined)finish(undefined,snapshot.data);}};
  signal.addEventListener('abort',abort,{once:true});unsubscribe=resource.subscribe(update);if(done)unsubscribe();else update();
 });
}
