import {useEffect,useRef,useSyncExternalStore} from 'react';
import type {Api} from '../api';
import {invalidateEventResources} from '../resource-cache';

export type EventsStreamStatus='idle'|'connecting'|'online'|'offline';
export type ProjectionRevisionListener=(domains:readonly string[])=>void;

const RETRY_DELAYS_MS=[1_000,2_000,5_000,15_000,30_000] as const;

function revisionRecord(value:unknown):Record<string,number>{
 if(!value||typeof value!=='object')return {};
 const result:Record<string,number>={};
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
  this.failures=0;
  this.setStatus('idle');
 }

 private onVisibility=()=>{
  if(this.hidden)this.pause();
  else if(this.observed){
   this.failures=0;
   this.connect();
  }
 };

 private pause(){
  this.generation++;
  this.controller?.abort();
  this.controller=undefined;
  if(this.retryTimer!==undefined)clearTimeout(this.retryTimer);
  this.retryTimer=undefined;
  if(this.observed)this.setStatus('offline');
 }

 private scheduleRetry(){
  if(!this.observed||this.hidden||this.retryTimer!==undefined)return;
  this.setStatus('offline');
  const delay=RETRY_DELAYS_MS[Math.min(this.failures,RETRY_DELAYS_MS.length-1)]!;
  this.failures++;
  this.retryTimer=setTimeout(()=>{
   this.retryTimer=undefined;
   this.connect();
  },delay);
 }

 private acceptRevisions(next:Record<string,number>,domains:readonly string[],baseline:boolean){
  const changed=baseline?[]:domains.filter(domain=>next[domain]!==undefined&&this.revisions.get(domain)!==next[domain]);
  for(const [domain,revision] of Object.entries(next))this.revisions.set(domain,revision);
  if(!changed.length)return;
  invalidateEventResources(this.api,changed);
  for(const listener of [...this.revisionListeners])listener(changed);
 }

 private async connect(){
  if(!this.observed||this.hidden||this.controller)return;
  if(this.retryTimer!==undefined){clearTimeout(this.retryTimer);this.retryTimer=undefined;}
  const controller=new AbortController(),generation=++this.generation;
  this.controller=controller;
  this.setStatus('connecting');
  const current=()=>this.observed&&generation===this.generation&&!controller.signal.aborted;
  try{
   const response=await this.api.raw('/api/events',{headers:{Accept:'text/event-stream'},signal:controller.signal});
   if(!response.body)throw new Error('Event stream body is unavailable');
   if(!current())return;
   const reader=response.body.getReader(),decoder=new TextDecoder();
   let buffer='',event='',data:string[]=[];
   const dispatch=()=>{
    const name=event,body=data.join('\n');
    event='';data=[];
    if(!name||!body)return;
    let value:unknown;
    try{value=JSON.parse(body);}catch{return;}
    if(name==='ready'){
     if(!current())return;
     const revisions=revisionRecord((value as {revisions?:unknown}).revisions),baseline=this.revisions.size===0;
     this.failures=0;
     this.setStatus('online');
     this.acceptRevisions(revisions,Object.keys(revisions),baseline);
    }else if(name==='revision'){
     const payload=value as {domains?:unknown;revisions?:unknown};
     const domains=Array.isArray(payload.domains)?payload.domains.filter((domain):domain is string=>typeof domain==='string'):[];
     this.acceptRevisions(revisionRecord(payload.revisions),domains,false);
    }
   };
   while(current()){
    const {done,value}=await reader.read();
    if(done)break;
    buffer+=decoder.decode(value,{stream:true});
    const lines=buffer.split('\n');
    buffer=lines.pop()??'';
    for(const rawLine of lines){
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
   if(generation===this.generation)this.controller=undefined;
  }
 }
}

const streams=new WeakMap<Api,EventsStream>();
export function eventsStream(api:Api):EventsStream{
 let stream=streams.get(api);
 if(!stream){stream=new EventsStream(api);streams.set(api,stream);}
 return stream;
}

export function useEventsStream(api:Api,listener?:ProjectionRevisionListener):EventsStreamStatus{
 const stream=eventsStream(api),latest=useRef(listener);
 latest.current=listener;
 useEffect(()=>stream.onRevision(domains=>latest.current?.(domains)),[stream]);
 return useSyncExternalStore(stream.subscribe,stream.getStatus,stream.getServerStatus);
}
