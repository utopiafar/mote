import {ProviderFailure} from '@mote/shared';
import type {ModelSettings} from '@mote/shared/models';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';

type Identity=Pick<ModelSettings,'protocol'|'provider'|'baseUrl'|'apiKey'|'headers'|'pluginInstanceId'>;

/** In-memory upstream rate-limit cooldown tracker shared across features/models
 * using the same endpoint and credentials. */
export class ProviderAdmission {
 private closed=false;
 private cooldowns=new Map<string,{code:string;until:number}>();
 close(){this.closed=true;this.cooldowns.clear();}
 private assertOpen(){if(this.closed)throw new StoreError('Provider admission is closed',503);}
 constructor(_store:Store,private now=Date.now){}
 private scope(settings:Identity){return sha256(JSON.stringify([settings.protocol,settings.provider,settings.pluginInstanceId??'',settings.baseUrl.replace(/\/+$/,''),settings.apiKey,Object.entries(settings.headers).sort(([a],[b])=>a.localeCompare(b))]));}
 check(settings:Identity){
  this.assertOpen();
  const key=this.scope(settings),now=this.now(),entry=this.cooldowns.get(key);
  if(entry&&entry.until>now)throw new ProviderFailure({category:'transient',code:entry.code as ProviderFailure['details']['code'],executionStarted:false,admissionWaiting:true,retryAfterMs:Math.max(0,entry.until-now)});
  if(entry)this.cooldowns.delete(key);
 }
 async run<T>(settings:Identity,task:()=>Promise<T>){
  this.check(settings);
  try{return await task();}
  catch(error){
   if(!this.closed&&error instanceof ProviderFailure&&error.details.category==='transient'&&(error.details.code==='rate_limited'||error.details.retryAfterMs!==undefined)&&['rate_limited','provider_unavailable','provider_timeout','provider_network'].includes(error.details.code)){
    const scope=this.scope(settings),now=this.now(),delay=error.details.retryAfterMs??30000,until=now+Math.max(1000,Math.min(Number.isFinite(delay)?delay:30000,7*86400000));
    for(const [k,v] of this.cooldowns)if(v.until<=now)this.cooldowns.delete(k);
    const prev=this.cooldowns.get(scope);
    const effective=prev&&prev.until>until?prev.until:until;
    this.cooldowns.set(scope,{code:prev&&prev.until>until?prev.code:error.details.code,until:effective});
    throw new ProviderFailure({...error.details,retryAfterMs:Math.max(1,effective-this.now())});
   }
   throw error;
  }
 }
 snapshot(){
  this.assertOpen();
  const now=this.now();
  let n=0,next:number|null=null;
  for(const [k,v] of this.cooldowns){
   if(v.until<=now){this.cooldowns.delete(k);continue;}
   n++;
   if(next===null||v.until<next)next=v.until;
  }
  return {coolingDown:n,nextEligibleAt:next};
 }
}
