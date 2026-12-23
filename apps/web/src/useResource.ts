import {useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {Api} from './api';
import {hasPushUpdates,matchesEventResource,Resource,resources} from './resource-cache';
import {operationFeed} from './plugins/work/operation-feed';
import {eventsStream,whileDisconnected} from './lib/events-stream';
const emptySnapshot={loading:false};
const disabled={subscribe:(_listener:()=>void)=>()=>{},getSnapshot:()=>emptySnapshot,refresh:()=>{},invalidate:()=>{},observed:false,poll:(_interval:number)=>()=>{}};
const pendingRevisions=new WeakSet<object>();
function invalidateRevision(resource:{invalidate:()=>void}){
 if(pendingRevisions.has(resource))return;
 pendingRevisions.add(resource);
 queueMicrotask(()=>{pendingRevisions.delete(resource);resource.invalidate();});
}
export function useResource<T>(api:Api|null,path:string|null,pollMs?:number,revision?:unknown,continuityKey?:string,isolated=false){
 const resource=useMemo(()=>api&&path?(isolated?new Resource<T>(path,api):resources(api).get<T>(path)):disabled,[api,path,isolated]);
 useEffect(()=>{
  if(!api||!path||!pollMs)return;
  // Transports without a streaming fetch keep their existing fallback.
  if(!hasPushUpdates(path)||typeof api.raw!=='function')return resource.poll(pollMs);
  // The operations cursor narrows a shared wake-up to changed IDs, including
  // when a detail view is mounted without the activity page.
  if(!isolated&&/^\/api\/(work-activity|operations)(?:\/|\?|$)/.test(path))return operationFeed(api).subscribe(()=>{});
  // Isolated evidence readers deliberately bypass ResourceCache. They still
  // need the same revision hints as their shared counterparts.
  const stopHints=isolated?eventsStream(api).onRevision((domains,recovery)=>{
   if(recovery||matchesEventResource(path,domains))resource.invalidate();
  }):undefined;
  const stopFallback=whileDisconnected(api,()=>resource.poll(pollMs));
  return ()=>{stopHints?.();stopFallback();};
 },[api,path,resource,pollMs,isolated]);
 const previous=useRef({resource,revision});
 const alreadyObserved=resource.observed;
 useEffect(()=>{
  const before=previous.current;previous.current={resource,revision};
  // Subscription reads a newly selected, unobserved resource. Revision hints
  // also revalidate an already shared resource, coalescing with slow reads.
  if(!Object.is(before.revision,revision)&&(before.resource===resource||alreadyObserved))invalidateRevision(resource);
 },[resource,revision]);
 const snapshot=useSyncExternalStore(resource.subscribe,resource.getSnapshot,resource.getSnapshot) as import('./resource-cache').ResourceSnapshot<T>;
 const retained=useRef<{api:Api;key:string;data:T}|undefined>(undefined);
 if(continuityKey===undefined||retained.current?.api!==api||retained.current?.key!==continuityKey||snapshot.error!==undefined)retained.current=undefined;
 let data=snapshot.data;
 // A caller may identify the same explicit time-range selection while its
 // clock endpoints advance. This is display continuity only: reads still use
 // the new URL, and identities, errors and new selections discard old content.
 if(api&&continuityKey!==undefined&&snapshot.error===undefined){
  if(data!==undefined)retained.current={api,key:continuityKey,data};
  else if(snapshot.loading)data=retained.current?.data;
  else retained.current=undefined;
 }
 return {...snapshot,data,refresh:resource.refresh};
}
