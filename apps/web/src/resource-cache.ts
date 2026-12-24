import type {StreamRecovery} from './lib/events-stream';
import type {NavRevisionKey,NavState} from '@mote/shared';
import {ApiError,type Api,type ConditionalReadResult} from './api';
import {isCacheableApiPath,offlineSwrCache,type OfflineSwrCache} from './offline-cache';
export type ResourceSnapshot<T>={data?:T;error?:unknown;loading:boolean;settled?:number;stale?:boolean};

export const FEATURE_INVENTORY_POLL_MS=60_000;
/** Which cached reads belong to each owner-visible navigation revision. A
 * revision change retires only that collection; unrelated pages keep their
 * in-memory data until a later revision actually names them. */
const navResourceMatchers:Record<NavRevisionKey,(key:string)=>boolean>={
 library:key=>key!=='/api/library/descriptor'&&/^\/api\/(library(\/|\?|$)|capture-browser(\/|\?|$)|captures(\/|\?|$)|materials(\/|\?|$)|annotations(\/|\?|$)|files(\/|\?|$)|activity(\/|\?|$)|work-activity(\/|\?|$)|source-items(\/|\?|$)|sources\/|imports(\/|\?|$)|agent-view\/(materials|material-read|source-items)(\/|\?|$))/.test(key),
 cards:key=>/^\/api\/(assistant-cards|assistant-notifications)(\/|\?|$)/.test(key),
 commitments:key=>/^\/api\/(assistant\/(commitments|goals)|todos)(\/|\?|$)/.test(key),
 matters:key=>/^\/api\/(assistant\/(matters|routines|workbench|tasks)|actions)(\/|\?|$)/.test(key),
 memory:key=>/^\/api\/(memories|memory-jobs|memory-spaces|memory-recipes|memory-integrations|context-trees)(\/|\?|$)/.test(key),
 sources:key=>/^\/api\/(sources|connections|connectors|source-connectors|discovery)(\/|\?|$)/.test(key),
 plugins:key=>/^\/api\/(plugins|plugin-instances|plugin-center|ui\/plugin-pages|features|library\/descriptor)(\/|\?|$)/.test(key),
};
const ideas=(key:string)=>/^\/api\/assistant\/ideas(?:\/|\?|$)/.test(key);
const conversationTasks=(key:string)=>/^\/api\/conversations\/[^?]+\/assistant-tasks(?:\?|$)/.test(key);
const actions=(key:string)=>/^\/api\/(actions|action-capabilities|assistant\/tasks\/[^/]+\/actions)(?:\/|\?|$)/.test(key);
const eventResourceMatchers:Record<string,(key:string)=>boolean>={
 ...navResourceMatchers,
 nav:key=>key==='/api/nav-state',
 library:key=>navResourceMatchers.library(key)||key.startsWith('/api/plugins/life-pulse/summary'),
 'ideas-base':key=>ideas(key)||key==='/api/model-authorization'||key==='/api/owner-identity/reprocess-candidates'||navResourceMatchers.memory(key)||key.startsWith('/api/owner-questions'),
 'ideas-content':ideas,
 'ideas-started':key=>ideas(key)||navResourceMatchers.matters(key)||conversationTasks(key),
 assistant:key=>ideas(key)||navResourceMatchers.cards(key)||navResourceMatchers.commitments(key)||navResourceMatchers.matters(key)||conversationTasks(key)||key.startsWith('/api/owner-questions')||key.startsWith('/api/work-activity'),
 'assistant-followup':key=>/^\/api\/assistant-cards(?:\?|$)/.test(key)||key.startsWith('/api/assistant/followup/'),
 query:key=>/^\/api\/(query-runs|conversations)(?:\/|\?|$)/.test(key)&&key!=='/api/conversations/main',
 actions,
 connections:key=>key==='/api/devices'||key==='/api/action-capabilities'||navResourceMatchers.sources(key),
 'climate-map':key=>key.startsWith('/api/climate-map/'),
 'plugin-builds':key=>key.startsWith('/api/plugin-builds')||navResourceMatchers.plugins(key)||key==='/api/connections/services'||key==='/api/memory-spaces/default/binding'||key==='/api/action-capabilities',
 'owner-questions':key=>ideas(key)||key.startsWith('/api/owner-questions'),
 'memory-results':key=>key.startsWith('/api/memories')||/^\/api\/work-activity\/[^/]+\/memory-results(?:\?|$)/.test(key),
};
export function matchesEventResource(key:string,domains:readonly string[]):boolean{
 return domains.some(domain=>Object.hasOwn(eventResourceMatchers,domain)&&eventResourceMatchers[domain](key));
}

/** Only suppress timers for reads covered by committed projections. Progress
 * probes, diagnostics and external connector handshakes have separate lifetimes. */
export function hasPushUpdates(key:string):boolean{
 return /^\/api\/(assistant-cards|assistant\/(commitments|goals|matters|routines|workbench|tasks|ideas)|features|ui\/plugin-pages|library\/descriptor|capture-browser|plugin-builds|plugins|plugin-instances|plugin-center|model-authorization|memory-spaces\/default\/binding|devices|connections|sources|owner-questions|climate-map|work-activity|operations)(?:\/|\?|$)/.test(key)
  ||conversationTasks(key)||actions(key);
}
/** Collection endpoints whose every mutation is deterministically reflected in
 * NavStateReader's revisions. Collections whose backing tables can mutate
 * independently (e.g. material_heads publications in /api/library/browse,
 * /api/library/catalog, /api/materials, status-only /api/memories invalidations,
 * background jobs) and single-item details stay eagerly revalidated on remount. */
const navManagedCollectionPattern=/^\/api\/(?:capture-browser(?:\/(?:timeline|albums|album-images|sessions))?|captures|activity|source-items|assistant-cards|assistant\/(?:commitments|matters)|sources|connectors|source-connectors|plugins|plugin-instances|plugin-center|ui\/plugin-pages)(?:\?|$)/;

export function isNavManagedCollectionKey(key:string):boolean{
 return navManagedCollectionPattern.test(key);
}

/** Read resources belong to one authenticated Api instance. Aborted generations
 * cannot publish, even when the underlying transport ignores cancellation. */
export class Resource<T>{
 private snapshot:ResourceSnapshot<T>={loading:true};private listeners=new Set<()=>void>();private controller?:AbortController;private generation=0;private settled=0;private dirty=true;private followup=false;private etag?:string;
 private deadlineTimer?:ReturnType<typeof setTimeout>;
 private pendingResume=typeof document!=='undefined'&&document.hidden;
 markHidden(){this.pendingResume=true;}
 get needsResume(){return this.pendingResume;}
 private pollers=new Map<number,number>();private timer?:ReturnType<typeof setTimeout>;private hydrated=false;private hydration?:Promise<void>;private hydrationGen=0;
 constructor(readonly key:string,private api:Api,private isNavManaged:()=>boolean=()=>false,private persist?:{scope:string;store:OfflineSwrCache}){}
 getSnapshot=()=>this.snapshot;
 private hydrateFromCache():Promise<void>|undefined{
  if(this.hydrated||this.snapshot.data!==undefined||!this.persist||!isCacheableApiPath(this.key))return this.hydration;
  this.hydrated=true;
  const {scope,store}=this.persist;
  const token=++this.hydrationGen;
  const pending=store.get<T>(scope,this.key).then(hit=>{
   if(!hit||this.hydrationGen!==token||this.snapshot.data!==undefined)return;
   if(hit.etag&&!this.etag)this.etag=hit.etag;
   this.publish({...this.snapshot,data:hit.data,stale:true});
  }).catch(()=>{}).finally(()=>{if(this.hydration===pending)this.hydration=undefined;});
  this.hydration=pending;
  return pending;
 }
 subscribe=(listener:()=>void)=>{this.listeners.add(listener);if(this.dirty&&!this.controller)this.refresh();return()=>{this.listeners.delete(listener);if(!this.listeners.size){clearTimeout(this.deadlineTimer);const keepFresh=!this.controller&&!this.followup&&this.isNavManaged()&&isNavManagedCollectionKey(this.key)&&this.snapshot.data!==undefined&&this.snapshot.error===undefined;if(!keepFresh)this.dirty=true;this.followup=false;}if(!this.listeners.size&&this.controller){this.controller.abort();this.controller=undefined;this.generation++;this.dirty=true;this.snapshot={...this.snapshot,loading:false};}};};
 get observed(){return this.listeners.size>0;}
 poll=(interval:number)=>{this.pollers.set(interval,(this.pollers.get(interval)??0)+1);this.schedule();return()=>{const count=this.pollers.get(interval)??0;if(count<=1)this.pollers.delete(interval);else this.pollers.set(interval,count-1);this.schedule();};};
 private schedule(){clearTimeout(this.timer);if(!this.pollers.size)return;this.timer=setTimeout(()=>{if(this.observed&&!this.snapshot.loading&&(typeof document==='undefined'||!document.hidden))this.refresh();this.schedule();},Math.max(250,Math.min(...this.pollers.keys())));}
 // Change notifications are hints, not ownership changes. Let a slow read finish
 // and coalesce all in-flight hints into one follow-up instead of starving it.
 invalidate(retire=false){
  if(retire){this.controller?.abort();this.controller=undefined;this.generation++;this.followup=false;this.etag=undefined;this.hydrationGen++;this.hydration=undefined;this.hydrated=true;this.publish({loading:this.observed});if(this.persist&&isCacheableApiPath(this.key))void this.persist.store.delete(this.persist.scope,this.key);}
  this.dirty=true;if(!this.observed)return;if(this.controller){this.followup=true;return;}this.refresh();
 }
 refresh=()=>{
  if(typeof document==='undefined'||!document.hidden)this.pendingResume=false;
  this.controller?.abort();const controller=new AbortController(),generation=++this.generation;this.controller=controller;this.dirty=false;this.followup=false;this.publish({...this.snapshot,error:undefined,loading:true});
  const startRequest=()=>{
   if(this.generation!==generation||controller.signal.aborted)return;
   const conditionalEtag=this.snapshot.data!==undefined?this.etag:undefined;
   const read:Promise<ConditionalReadResult<T>>=typeof this.api.requestConditional==='function'
    ?this.api.requestConditional<T>(this.key,{signal:controller.signal,...(conditionalEtag?{etag:conditionalEtag}:{})})
    :this.api.request<T>(this.key,{signal:controller.signal}).then(data=>({status:200,data}));
   void read.then(result=>{
    if(this.generation!==generation||controller.signal.aborted)return;
    if(result.status===304){
     if(this.snapshot.data!==undefined){if(result.etag)this.etag=result.etag;this.publish({data:this.snapshot.data,loading:false,settled:++this.settled});}
     else{this.etag=undefined;this.dirty=true;this.followup=true;}
     return;
    }
    this.etag=result.etag;this.publish({data:result.data,loading:false,settled:++this.settled});
    if(this.persist&&isCacheableApiPath(this.key))void this.persist.store.set(this.persist.scope,this.key,result.data,result.etag);
   }).catch(error=>{if(this.generation===generation&&!controller.signal.aborted){const revoked=error instanceof ApiError&&[401,403,404,410].includes(error.status);if(revoked){this.etag=undefined;if(this.persist&&isCacheableApiPath(this.key))void this.persist.store.delete(this.persist.scope,this.key);}this.dirty=true;this.publish({...(revoked?{}:{...this.snapshot,...(this.snapshot.data!==undefined?{stale:true}:{})}),error,loading:false});}}).finally(()=>{if(this.controller===controller){this.controller=undefined;if(this.followup&&this.observed)this.refresh();}});
  };
  const hydrating=this.hydrateFromCache();
  if(hydrating)void hydrating.then(startRequest);
  else startRequest();
 };
 private publish(value:ResourceSnapshot<T>){
  this.snapshot=value;
  clearTimeout(this.deadlineTimer);
  // Contact loss and credential expiry can change these views without a write.
  if(this.observed&&!value.loading&&!value.error&&(this.key==='/api/devices'||this.key==='/api/connections/services')){
   const at=(value.data as {nextRefreshAt?:number}|undefined)?.nextRefreshAt;
   if(typeof at==='number'&&Number.isSafeInteger(at)&&at>Date.now()){
    const schedule=()=>{
     const remaining=at-Date.now();
     this.deadlineTimer=remaining>2_147_483_647?setTimeout(schedule,2_147_483_647):setTimeout(()=>{
      if(this.observed&&(typeof document==='undefined'||!document.hidden))this.invalidate();
     },Math.max(0,remaining));
    };
    schedule();
   }
  }
  this.listeners.forEach(listener=>listener());
 }
}
export class ResourceCache {
 private entries=new Map<string,Resource<unknown>>();
 private navManaged=false;
 private persist?:{scope:string;store:OfflineSwrCache};
 constructor(private api:Api,options?:{cacheScope?:string;persistentCache?:OfflineSwrCache}){
  const store=options?.persistentCache??(typeof indexedDB!=='undefined'?offlineSwrCache:undefined);
  if(store&&options?.cacheScope)this.persist={scope:options.cacheScope,store};
 }
 setCacheScope(scope:string|undefined,store:OfflineSwrCache|undefined=typeof indexedDB!=='undefined'?offlineSwrCache:undefined){
  this.persist=scope&&store?{scope,store}:undefined;
 }
 get isNavManaged():boolean{return this.navManaged;}
 setNavManaged(active:boolean){this.navManaged=active;}
 get<T>(key:string):Resource<T>{let entry=this.entries.get(key);if(!entry){for(const [old,value] of this.entries){if(this.entries.size<100)break;if(!value.observed)this.entries.delete(old);}entry=new Resource(key,this.api,()=>this.navManaged,this.persist);this.entries.set(key,entry);}return entry as Resource<T>;}
 markHidden(){for(const entry of this.entries.values())entry.markHidden();}
 invalidate(matches:(key:string,entry:Resource<unknown>)=>boolean,retire=false){for(const [key,entry] of this.entries)if(matches(key,entry))entry.invalidate(retire);}
 /** Drop this owner's cached entries. Used when an authenticated owner
  * changes; a later reader must not resolve an old owner's page from cache. */
 clear(){this.navManaged=false;this.entries.clear();if(this.persist)void this.persist.store.clearScope(this.persist.scope);}
}
const caches=new WeakMap<Api,ResourceCache>();
export function resources(api:Api){let cache=caches.get(api);if(!cache){cache=new ResourceCache(api);caches.set(api,cache);}return cache;}

/** Compare the two navigation snapshots and pick the collections whose opaque
 * revision strings changed. The first snapshot only establishes the baseline. */
export function changedNavigationRevisions(previous:NavState|undefined,next:NavState):NavRevisionKey[]{
 if(!previous)return [];
 return (Object.keys(navResourceMatchers) as NavRevisionKey[]).filter(key=>previous.revisions[key]!==next.revisions[key]);
}
/** One visible NV2 read both updates badges and retires exactly the cached
 * reads owned by changed collections. A failed read retires nothing. */
export function invalidateNavigationResources(api:Api,previous:NavState|undefined,next:NavState,handled:readonly string[]=[]):NavRevisionKey[]{
 const changed=changedNavigationRevisions(previous,next);
 const ideasChanged=previous&&(previous.badges.ideas!==next.badges.ideas||changed.includes('cards'));
 if(changed.length||ideasChanged)resources(api).invalidate(key=>
  (changed.some(name=>navResourceMatchers[name](key))||Boolean(ideasChanged&&ideas(key)))&&!matchesEventResource(key,handled));
 return changed;
}
export function invalidateEventResources(api:Api,domains:readonly string[],recovery?:StreamRecovery):void{
 // Some views revalidate immediately on visibilitychange. Only repeat that
 // read if ready observed another revision, or the handshake itself failed.
 resources(api).invalidate((key,entry)=>matchesEventResource(key,domains)||
  (recovery==='reconnect'||recovery==='resume'&&entry.needsResume)&&hasPushUpdates(key));
}
/** A build can withdraw owner-only reads and their navigation together. */
export function invalidatePluginPages(api:Api){
 resources(api).invalidate(key=>key==='/api/features'||key==='/api/ui/plugin-pages'||key.startsWith('/api/agent-view/'),true);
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
