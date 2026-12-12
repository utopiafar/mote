import {ProviderFailure} from '@mote/shared';
import {sha256,type EvidenceStore as Store} from './evidence-store.js';

/** Recheck availability, not a prediction of when a long recording finishes. */
export const PROCESSOR_BUSY_RECHECK_MS=5000;

/** In-memory cooldown tracker for local HTTP media workers, shared across stages. */
export class ProcessorAdmission {
 private cooldowns=new Map<string,number>();
 constructor(_store:Store,private now=Date.now){}
 resourceKey(endpoint:string){
  const url=new URL(endpoint);
  const host=url.hostname==='localhost'?'127.0.0.1':url.hostname;
  return 'processor:'+sha256(JSON.stringify([url.protocol,host,url.port||(url.protocol==='https:'?'443':'80')]));
 }
 check(endpoint:string){
  const key=this.resourceKey(endpoint),now=this.now(),until=this.cooldowns.get(key);
  if(until!==undefined&&until>now)throw new ProviderFailure({category:'transient',code:'rate_limited',executionStarted:false,retryAfterMs:Math.max(1,until-now)});
  if(until!==undefined)this.cooldowns.delete(key);
 }
 async run<T>(endpoint:string,task:()=>Promise<T>):Promise<T>{
  this.check(endpoint);
  try{return await task();}
  catch(error){
   if(!(error instanceof ProviderFailure)||error.details.code!=='rate_limited'||error.details.executionStarted!==false)throw error;
   const now=this.now(),delay=error.details.retryAfterMs??PROCESSOR_BUSY_RECHECK_MS;
   const until=now+Math.max(1000,Math.min(Number.isFinite(delay)?delay:PROCESSOR_BUSY_RECHECK_MS,7*86400000));
   const scope=this.resourceKey(endpoint);
   for(const [k,v] of this.cooldowns)if(v<=now)this.cooldowns.delete(k);
   const deadline=Math.max(this.cooldowns.get(scope)??0,until);
   this.cooldowns.set(scope,deadline);
   throw new ProviderFailure({...error.details,retryAfterMs:Math.max(1,deadline-this.now())});
  }
 }
}
