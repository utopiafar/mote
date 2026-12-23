import type {OperationChanges} from '@mote/shared';
import type {Api} from '../../api';
import {eventsStream} from '../../lib/events-stream';
import {resources} from '../../resource-cache';
/** One bounded change subscription per authenticated session, shared by views. */
export class OperationFeed {
 private listeners=new Set<()=>void>();private controller?:AbortController;private timer?:ReturnType<typeof setTimeout>;private cursor=Number.MAX_SAFE_INTEGER;private error:unknown;
 private stopStream?:()=>void;
 private followup=false;
 private online=false;
 private scheduledFallback=false;
 private quietMs=0;
 // Keep the cursor responsive during active offline work. After 30 quiet
 // seconds a degraded proxy needs only a slow reconciliation.
 private fallbackDelay(){return this.quietMs>=30_000?Math.max(this.interval,15_000):this.interval;}
 constructor(private api:Api,private interval=1500){}
 getSnapshot=()=>this.error;
 private schedule(delay:number,fallback=false){
  if(!this.listeners.size||this.timer!==undefined||this.controller||typeof document!=='undefined'&&document.hidden)return;
  this.scheduledFallback=fallback;
  this.timer=setTimeout(()=>{this.timer=undefined;void this.poll();},delay);
 }
 private watch(){
  const stream=eventsStream(this.api);
  const status=()=>{
   const online=stream.getStatus()==='online';
   if(online===this.online)return;
   this.online=online;
   if(!online)this.schedule(this.fallbackDelay(),true);
   else if(this.scheduledFallback){clearTimeout(this.timer);this.timer=undefined;}
  };
  const stop=stream.subscribe(status);
  status();
  const off=stream.onRevision((domains,recovery)=>{
   if(!recovery&&!domains.some(domain=>['operations','query','memory-results'].includes(domain)))return;
   if(this.controller){this.followup=true;return;}
   this.refresh();
  });
  this.stopStream=()=>{stop();off();};
 }
 private onVisibility=()=>{
  if(!this.listeners.size)return;
  if(typeof document!=='undefined'&&document.hidden){
   clearTimeout(this.timer);this.timer=undefined;this.controller?.abort();this.controller=undefined;
   return;
  }
  if(!this.online)this.schedule(this.fallbackDelay(),true);
 };
 subscribe=(listener:()=>void)=>{
  this.listeners.add(listener);
  if(this.listeners.size===1){
   this.watch();
   if(typeof document!=='undefined')document.addEventListener('visibilitychange',this.onVisibility);
   if(typeof document==='undefined'||!document.hidden)void this.poll();
  }
  return()=>{
   this.listeners.delete(listener);
   if(!this.listeners.size){
    this.stopStream?.();this.stopStream=undefined;this.followup=false;
    if(typeof document!=='undefined')document.removeEventListener('visibilitychange',this.onVisibility);
    this.controller?.abort();clearTimeout(this.timer);this.controller=undefined;this.timer=undefined;
   }
  };
 };
 refresh=()=>{
  if(!this.listeners.size)return;
  this.controller?.abort();clearTimeout(this.timer);this.controller=undefined;this.timer=undefined;
  if(this.error!==undefined&&(typeof document==='undefined'||!document.hidden)){this.error=undefined;this.listeners.forEach(listener=>listener());}
  if(typeof document==='undefined'||!document.hidden)void this.poll();
 };
 private async poll(){
  if(!this.listeners.size)return;
  if(typeof document!=='undefined'&&document.hidden)return;
  const controller=new AbortController();this.controller=controller;this.followup=false;let delay:number|undefined;
  try{
   const change=await this.api.request<OperationChanges>('/api/operations/changes?since='+this.cursor,{signal:controller.signal});
   if(controller.signal.aborted)return;
   const ids=new Set(change.ids);
   this.quietMs=change.reset||change.hasMore||ids.size||this.cursor===Number.MAX_SAFE_INTEGER?0:this.quietMs+this.interval;
   this.cursor=change.cursor;this.error=undefined;
   if(change.reset||ids.size)resources(this.api).invalidate(key=>affectedResource(key,ids,change.reset));
   if(change.hasMore)delay=50;
  }catch(error){
   if(!controller.signal.aborted){this.error=error;delay=3000;}
  }finally{
   if(this.controller===controller)this.controller=undefined;
   if(this.listeners.size&&!controller.signal.aborted){
    this.listeners.forEach(listener=>listener());
    if(this.followup)void this.poll();
    else if(delay!==undefined||!this.online)this.schedule(delay??this.fallbackDelay(),delay===undefined);
   }
  }
 }
}
const feeds=new WeakMap<Api,OperationFeed>();
export function operationFeed(api:Api){let feed=feeds.get(api);if(!feed){feed=new OperationFeed(api);feeds.set(api,feed);}return feed;}

export function affectedResource(key:string,ids:Set<string>,reset:boolean){
 const path=key.split('?')[0];
 if(path==='/api/work-activity'||path.startsWith('/api/work-activity/'))return true;
 if(path==='/api/operations')return true;
 if(path.startsWith('/api/operations/'))return reset||ids.has(decodeURIComponent(path.slice('/api/operations/'.length)));
 const kinds=new Set([...ids].map(id=>id.split(':')[0]));
 const changed=(...values:string[])=>reset||values.some(kind=>kinds.has(kind));
 if(path==='/api/library/browse')return changed('material-index','workflow','file','capture','import');
 if(path==='/api/devices/first-data')return changed('capture','file','import');
 if(/^\/api\/(plugins|plugin-instances|plugin-builds)(\/|$)/.test(path))return changed('plugin','memory');
 if(/^\/api\/memory-spaces(\/|$)/.test(path))return changed('memory','plugin','workflow');
 if(/^\/api\/(memories|memory-jobs)(\/|$)/.test(path))return changed('memory','import','capture','file','workflow');
 if(path==='/api/assistant/commitments')return changed('memory','import','capture','file','workflow');
 if(path==='/api/capture-browser/timeline'||path==='/api/capture-browser/timeline/members')return reset;
 if(/^\/api\/(files|capture-browser|captures|source-items|sources)(\/|$)/.test(path))return changed('file','capture','import');
 if(/^\/api\/(materials|agent-view\/materials|agent-view\/material-read)(\/|$)/.test(path))return changed('material-index','workflow','file','capture','import');
 if(path==='/api/conversations/main')return reset;
 if(/^\/api\/(query-runs|conversations)(\/|$)/.test(path))return changed('query','capture','file','import');
 if(/^\/api\/(assistant-cards|assistant\/tasks)(\/|$)/.test(path))return changed('query','capture','file','import','memory','workflow');
 // The collection contains fixed execution receipts. Details and saved reports
 // below also read current evidence/results and must retain withdrawal hints.
 if(path==='/api/insight-runs')return changed('insight','workflow','import');
 if(/^\/api\/(insights|insight-runs)(\/|$)/.test(path))return changed('insight','workflow','capture','file','import');
 if(/^\/api\/actions(\/|$)/.test(path))return reset||[...ids].some(id=>id.startsWith('workflow:actions:'));
 if(/^\/api\/imports(\/|$)/.test(path))return changed('import');
 if(/^\/api\/context-trees(\/|$)/.test(path))return changed('memory','workflow','context-trees');
 return false;
}
