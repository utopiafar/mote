import {createContext,useCallback,useMemo,useSyncExternalStore} from 'react';
import {moteText} from '@mote/shared/i18n';
import type {NavState} from '@mote/shared';
import {ApiError,type Api} from './api';
import {invalidateNavigationResources,resources} from './resource-cache';
import {eventsStream} from './lib/events-stream';

export const NAV_STATE_POLL_MS=30_000;
export type NavStateRead={value:NavState|undefined;loading:boolean;error:unknown;refresh:()=>void};
const emptySnapshot:NavStateRead=Object.freeze({value:undefined,loading:false,error:undefined,refresh:()=>{}});
const getEmptySnapshot=()=>emptySnapshot;
export const NavStateContext=createContext<NavState|undefined>(undefined);

const navigationDomains=new Set(['nav','assistant','library','ideas-base','owner-questions','memory-results','plugin-builds','connections']);

/** One conditional read serves all badges. A stream hint received during a
 * read queues one reconciliation without aborting the read in progress. */
class NavStateReader {
 private snapshot:NavStateRead;
 private listeners=new Set<()=>void>();
 private etag?:string;
 private controller?:AbortController;
 private timer?:ReturnType<typeof setTimeout>;
 private stopStream?:()=>void;
 private online=false;
 private followup=false;
 private handled=new Set<string>();
 private deadline?:number;
 constructor(private api:Api){
  this.snapshot={value:undefined,loading:false,error:undefined,refresh:this.refresh};
 }
 getSnapshot=()=>this.snapshot;
 subscribe=(listener:()=>void)=>{
  this.listeners.add(listener);
  if(this.listeners.size===1)this.start();
  return ()=>{this.listeners.delete(listener);if(!this.listeners.size)this.stop();};
 };
 private start(){
  const stream=eventsStream(this.api);
  const status=()=>{
   const online=stream.getStatus()==='online';
   if(this.online===online)return;
   this.online=online;
   this.schedule();
  };
  const unsubscribe=stream.subscribe(status);
  status();
  const off=stream.onRevision((domains,recovery)=>{
   // Resume already read immediately, before the handshake. Recheck if the
   // new baseline picked up a write during that gap.
   if(recovery!=='reconnect'&&!domains.some(domain=>navigationDomains.has(domain)))return;
   for(const domain of domains)this.handled.add(domain);
   this.refresh();
  });
  this.stopStream=()=>{off();unsubscribe();};
  document.addEventListener('visibilitychange',this.visibility);
  this.visibility();
 }
 private cancel(){
  clearTimeout(this.timer);
  this.controller?.abort();this.controller=undefined;
  this.followup=false;this.handled.clear();
 }
 private stop(){
  if(typeof document!=='undefined')document.removeEventListener('visibilitychange',this.visibility);
  this.stopStream?.();this.stopStream=undefined;
  this.cancel();
  resources(this.api).setNavManaged(false);
 }
 private visibility=()=>{
  if(document.hidden){this.cancel();return;}
  if(this.listeners.size)void this.read();
 };
 refresh=()=>{if(this.listeners.size&&!document.hidden)void this.read();};
 private schedule(){
  clearTimeout(this.timer);
  if(!this.listeners.size||document.hidden||this.controller)return;
  // A failed HTTP request can coexist with a healthy stream. Retry that
  // failed read even if no further writes arrive.
  const fallback=!this.online||this.snapshot.error!==undefined?NAV_STATE_POLL_MS:Infinity;
  const delay=Math.min(fallback,(this.deadline??Infinity)-Date.now());
  if(!Number.isFinite(delay))return;
  this.timer=delay>2_147_483_647?setTimeout(()=>this.schedule(),2_147_483_647):setTimeout(this.refresh,Math.max(0,delay));
 }
 private publish(value:NavStateRead){this.snapshot=value;this.listeners.forEach(listener=>listener());}
 private async read(){
  if(this.controller){this.followup=true;return;}
  clearTimeout(this.timer);
  const handled=[...this.handled];this.handled.clear();
  if(this.deadline!==undefined&&this.deadline<=Date.now())this.deadline=undefined;
  const controller=this.controller=new AbortController(),previous=this.snapshot.value;
  if(!previous)this.publish({...this.snapshot,loading:true,error:undefined});
  try{
   const response=await this.api.raw('/api/nav-state',{signal:controller.signal,...(this.etag?{headers:{'If-None-Match':this.etag}}:{})});
   if(controller.signal.aborted)return;
   if(response.status===304){
    resources(this.api).setNavManaged(true);
    if(this.snapshot.loading||this.snapshot.error!==undefined)this.publish({...this.snapshot,loading:false,error:undefined});
    return;
   }
   const raw=await response.json() as unknown;
   if(controller.signal.aborted)return;
   if(!raw||typeof raw!=='object'||typeof (raw as NavState).revisions!=='object'||typeof (raw as NavState).badges!=='object')throw new ApiError(moteText('中央响应格式无效，刷新后重试。'),502,undefined,'invalid_response');
   const value=raw as NavState;
   resources(this.api).setNavManaged(true);
   invalidateNavigationResources(this.api,previous,value,handled);
   this.etag=response.headers.get('ETag')??undefined;
   this.deadline=typeof value.nextRefreshAt==='number'&&Number.isFinite(value.nextRefreshAt)?value.nextRefreshAt:undefined;
   this.publish({value,loading:false,error:undefined,refresh:this.refresh});
  }catch(error){
   if(this.controller===controller&&!controller.signal.aborted)this.publish({value:previous,loading:false,error,refresh:this.refresh});
  }finally{
   if(this.controller===controller){
    this.controller=undefined;
    if(this.followup){this.followup=false;this.refresh();}
    else this.schedule();
   }
  }
 }
}
const readers=new WeakMap<Api,NavStateReader>();
export function navStateReader(api:Api){let reader=readers.get(api);if(!reader){reader=new NavStateReader(api);readers.set(api,reader);}return reader;}

export function useNavStateRead(api:Api|null):NavStateRead {
 const reader=useMemo(()=>api?navStateReader(api):null,[api]);
 const subscribe=useCallback((listener:()=>void)=>reader?reader.subscribe(listener):()=>{},[reader]);
 return useSyncExternalStore(subscribe,reader?.getSnapshot??getEmptySnapshot,getEmptySnapshot);
}

/** One foreground read per shell. Page consumers can compare revisions from
 * NavStateContext without fetching the navigation state again. */
export function useNavState(api:Api|null):NavState|undefined {
 return useNavStateRead(api).value;
}
