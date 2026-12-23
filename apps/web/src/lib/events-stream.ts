import {useEffect,useRef,useSyncExternalStore} from 'react';
import type {Api} from '../api';
import {invalidateEventResources,resources} from '../resource-cache';

export type EventsStreamStatus='idle'|'connecting'|'online'|'offline';
export type StreamRecovery='resume'|'reconnect';
/** Recovery is delivered even when the server's counters match (e.g. after
 * restore). A first ready frame just sets the baseline. */
export type ProjectionRevisionListener=(domains:readonly string[],recovery?:StreamRecovery)=>void;

const RETRY_DELAYS_MS=[1_000,2_000,5_000,15_000,30_000] as const;

function revisionRecord(value:unknown):Record<string,number>{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Missing event revisions');
 const result:Record<string,number>=Object.create(null);
 for(const [domain,revision] of Object.entries(value))if(typeof revision==='number'&&Number.isSafeInteger(revision)&&revision>=0)result[domain]=revision;
 return result;
}

class EventsStream {
 private statusValue:EventsStreamStatus='idle';
 private readonly statusListeners=new Set<()=>void>();
 private readonly revisionListeners=new Set<ProjectionRevisionListener>();
 private readonly revisions=new Map<string,number>();
 private controller?:AbortController;
 private retryTimer?:ReturnType<typeof setTimeout>;
 private watchdog?:ReturnType<typeof setTimeout>;
 private recovery?:StreamRecovery;
 private generation=0;
 private failures=0;
 private watchingVisibility=false;

 constructor(private readonly api:Api){}

 getStatus=():EventsStreamStatus=>this.statusValue;
 getServerStatus=():EventsStreamStatus=>'idle';

 subscribe=(listener:()=>void):(()=>void)=>{
  this.statusListeners.add(listener);
  this.start();
  return()=>{this.statusListeners.delete(listener);this.stopIfUnused();};
 };

 onRevision=(listener:ProjectionRevisionListener):(()=>void)=>{
  this.revisionListeners.add(listener);
  this.start();
  return()=>{this.revisionListeners.delete(listener);this.stopIfUnused();};
 };

 private setStatus(status:EventsStreamStatus){
  if(this.statusValue===status)return;
  this.statusValue=status;
  for(const listener of [...this.statusListeners])listener();
 }

 private get observed(){return this.statusListeners.size+this.revisionListeners.size>0;}
 private get hidden(){return typeof document!=='undefined'&&document.hidden;}

 private start(){
  if(!this.observed)return;
  if(typeof this.api.raw!=='function'){this.setStatus('offline');return;}
  if(!this.watchingVisibility&&typeof document!=='undefined'){
   document.addEventListener('visibilitychange',this.onVisibility);
   this.watchingVisibility=true;
  }
  if(!this.hidden&&!this.controller&&this.retryTimer===undefined)this.connect();
 }

 private stopIfUnused(){
  if(this.observed)return;
  this.pause();
  if(this.watchingVisibility&&typeof document!=='undefined')document.removeEventListener('visibilitychange',this.onVisibility);
  this.watchingVisibility=false;
  this.revisions.clear();
  this.recovery=undefined;
  this.failures=0;
  this.setStatus('idle');
 }

 private onVisibility=()=>{
  if(this.hidden){resources(this.api).markHidden();this.recovery='resume';this.pause();}
  else if(this.observed){
   this.failures=0;
   this.connect();
  }
 };

 private pause(){
  this.generation++;
  clearTimeout(this.watchdog);
  this.controller?.abort();
  this.controller=undefined;
  if(this.retryTimer!==undefined)clearTimeout(this.retryTimer);
  this.retryTimer=undefined;
  if(this.observed)this.setStatus('offline');
 }

 private scheduleRetry(){
  if(!this.observed||this.hidden||this.retryTimer!==undefined)return;
  this.recovery='reconnect';
  this.setStatus('offline');
  const delay=RETRY_DELAYS_MS[Math.min(this.failures,RETRY_DELAYS_MS.length-1)]!;
  this.failures++;
  this.retryTimer=setTimeout(()=>{
   this.retryTimer=undefined;
   this.connect();
  },delay);
 }

 private acceptRevisions(next:Record<string,number>,domains:readonly string[],ready=false){
  const recovery=ready?this.recovery:undefined;
  const changed=ready&&!this.revisions.size?[]:domains.filter(domain=>next[domain]!==undefined&&this.revisions.get(domain)!==next[domain]);
  if(ready){this.revisions.clear();this.recovery=undefined;}
  for(const domain of domains)if(next[domain]!==undefined)this.revisions.set(domain,next[domain]);
  if(!changed.length&&!recovery)return;
  invalidateEventResources(this.api,changed,recovery);
  for(const listener of [...this.revisionListeners])listener(changed,recovery);
 }

 private async connect(){
  if(!this.observed||this.hidden||this.controller)return;
  if(this.retryTimer!==undefined){clearTimeout(this.retryTimer);this.retryTimer=undefined;}
  const controller=new AbortController(),generation=++this.generation;
  this.controller=controller;
  this.setStatus('connecting');
  const current=()=>this.observed&&generation===this.generation&&!controller.signal.aborted;
  // The server sends a comment every 25s. A buffering proxy or a sleeping
  // network can leave fetch pending forever without EOF or an error.
  const armWatchdog=(ms:number)=>{
   clearTimeout(this.watchdog);
   this.watchdog=setTimeout(()=>{
    if(!current())return;
    controller.abort();this.controller=undefined;
    this.scheduleRetry();
   },ms);
  };
  armWatchdog(30_000);
  try{
   const response=await this.api.raw('/api/events',{headers:{Accept:'text/event-stream'},signal:controller.signal});
   if(!response.body||!response.ok||!/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type')??'')){
    throw new Error('Event stream is unavailable');
   }
   if(!current())return;
   const reader=response.body.getReader(),decoder=new TextDecoder();
   let buffer='',event='',data:string[]=[],size=0;
   const maxEventSize=64*1024;
   const dispatch=()=>{
    const name=event,body=data.join('\n');
    event='';data=[];size=0;
    if(!current()||(name!=='ready'&&name!=='revision'))return;
    // A malformed projection must not leave clients online with a stale baseline.
    const value=JSON.parse(body) as {domains?:unknown;revisions?:unknown};
    const revisions=revisionRecord(value.revisions);
    if(name==='ready'){
     if(this.statusValue==='online')throw new Error('Unexpected second baseline');
     armWatchdog(75_000);
     this.failures=0;
     this.setStatus('online');
     this.acceptRevisions(revisions,Object.keys(revisions),true);
    }else{
     const domains=value.domains;
     if(this.statusValue!=='online'||!Array.isArray(domains)||!domains.every(domain=>typeof domain==='string'&&Object.hasOwn(revisions,domain)))
      throw new Error('Invalid projection delta');
     this.acceptRevisions(revisions,domains);
    }
   };
   while(current()){
    const {done,value}=await reader.read();
    if(done||!current())break;
    if(this.statusValue==='online')armWatchdog(75_000);
    buffer+=decoder.decode(value,{stream:true});
    const lines=buffer.split('\n');
    buffer=lines.pop()??'';
    if(buffer.length>maxEventSize)throw new Error('Oversized SSE line');
    for(const rawLine of lines){
     size+=rawLine.length+1;
     if(size>maxEventSize)throw new Error('Oversized SSE event');
     const line=rawLine.endsWith('\r')?rawLine.slice(0,-1):rawLine;
     if(!line)dispatch();
     else if(line.startsWith(':'))continue;
     else if(line.startsWith('event:'))event=line.slice(6).trimStart();
     else if(line.startsWith('data:'))data.push(line.slice(5).trimStart());
    }
   }
   buffer+=decoder.decode();
   if(current())this.scheduleRetry();
  }catch{
   if(current())this.scheduleRetry();
  }finally{
   if(generation===this.generation){
    clearTimeout(this.watchdog);
    controller.abort();
    this.controller=undefined;
   }
  }
 }
}

const streams=new WeakMap<Api,EventsStream>();
export function eventsStream(api:Api):EventsStream{
 let stream=streams.get(api);
 if(!stream){stream=new EventsStream(api);streams.set(api,stream);}
 return stream;
}

// Connecting is still degraded. Retry attempts must not restart an offline
// poller's clock, or a failing SSE endpoint could starve the fallback.
export function whileDisconnected(api:Api,start:()=>()=>void){
 const stream=eventsStream(api);
 let stop:(()=>void)|undefined;
 const update=()=>{
  if(stream.getStatus()==='online'||typeof document!=='undefined'&&document.hidden){stop?.();stop=undefined;}
  else stop??=start();
 };
 const unsubscribe=stream.subscribe(update);
 if(typeof document!=='undefined')document.addEventListener('visibilitychange',update);
 update();
 return ()=>{
  if(typeof document!=='undefined')document.removeEventListener('visibilitychange',update);
  unsubscribe();stop?.();
 };
}

export function useEventsStream(api:Api,listener?:ProjectionRevisionListener):EventsStreamStatus{
 const stream=eventsStream(api),latest=useRef(listener);
 latest.current=listener;
 useEffect(()=>stream.onRevision((domains,recovery)=>latest.current?.(domains,recovery)),[stream]);
 return useSyncExternalStore(stream.subscribe,stream.getStatus,stream.getServerStatus);
}
