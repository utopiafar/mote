import { moteText } from './i18n.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hasCompleteTokenUsage,usageIdentity,usageLabel,type TokenUsage,type UsageReceipt,type ModelPrice,type UsageAttribution,type UsageTotals,type UsageSummary,type UsageFilters,type UsageGroupBy,type UsageGroup} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import {UsageStorage} from './usage-storage.js';

export const priceSchema=z.object({provider:z.string().min(1).max(128),model:z.string().min(1).max(512),currency:z.enum(['USD','CNY']),input:z.number().finite().min(0).max(1e6),output:z.number().finite().min(0).max(1e6),cacheRead:z.number().finite().min(0).max(1e6),cacheWrite:z.number().finite().min(0).max(1e6)}).strict();
export function estimateCost(tokens:TokenUsage|undefined,price:ModelPrice|undefined):number|null {
  if(!hasCompleteTokenUsage(tokens)||!price||tokens.cacheReadTokens===undefined||tokens.cacheWriteTokens===undefined)return null;
  const uncached=tokens.inputTokens-tokens.cacheReadTokens-tokens.cacheWriteTokens;
  if(uncached<0)return null;
  return (uncached*price.input+tokens.outputTokens*price.output+tokens.cacheReadTokens*price.cacheRead+tokens.cacheWriteTokens*price.cacheWrite)/1e6;
}
export type OperationUsage={operationId:string;wallDurationMs:number;modelDurationMs:number;total:UsageTotals;items:UsageReceipt[]};
/** A closed domain view. Deriving a view preserves its parent fence and shares
 * the backend; only a Store-backed owner performs schema/startup recovery.
 * ECMAScript private fields keep the Store/backend out of retained views. */
export class UsageLedger {
  readonly #backend:UsageStorage;
  readonly #current:()=>void;
  constructor(source:Store|UsageLedger,check:()=>void=()=>{}){
    if(source instanceof UsageLedger){
      source.#current();check();
      this.#backend=source.#backend;
      this.#current=()=>{source.#current();check();};
    }else{
      check();this.#current=check;this.#backend=new UsageStorage(source,check);
    }
  }
  ready(){this.#current();return this.#backend.ready;}
  async drain(){this.#current();await this.#backend.drain();this.#current();}
  async setPrice(body:unknown){
    this.#current();
    const price=priceSchema.parse(body);
    const result=await this.#backend.setPrice(this.#current,price);
    this.#current();return result;
  }
  start(provider:string,model:string,operation:string,attribution?:UsageAttribution){
    const storage=this.#backend,check=storage.meterGuard(this.#current);
    check();
    const started=Date.now(),id=randomUUID(),identity=attribution?structuredClone(attribution):undefined;
    // Accessors can synchronously release the calling consumer.
    check();
    // Model callbacks can be synchronous. Copy each cumulative sample at the
    // callback, then persist in order. Terminal receipts await the whole chain.
    let tail=storage.track(storage.price(check,provider,model).then(price=>storage.save(check,{
      id,provider,model,operation,...(identity?{attribution:identity}:{}),createdAt:new Date(started).toISOString(),
      durationMs:0,status:'running',estimatedCost:null,currency:price?.currency??'USD',...(price?{price}:{})
    })));
    let closed=false;
    return {
      update:(sample:TokenUsage)=>{
        check();if(closed)throw Error('Usage receipt is closed');
        const tokens=structuredClone(sample),durationMs=Date.now()-started;
        check();
        if(closed)throw Error('Usage receipt is closed');
        tail=storage.track(tail.then(prior=>storage.save(check,{...prior,tokens,durationMs,estimatedCost:estimateCost(tokens,prior.price)})));
        return storage.track(tail.then(()=>{}));
      },
      finish:(status:'completed'|'failed')=>{
        check();if(closed)return tail;
        closed=true;
        const durationMs=Date.now()-started;
        tail=storage.track(tail.then(prior=>storage.save(check,{...prior,status,durationMs})));
        return tail;
      },
      discard:()=>{
        check();if(closed)return;
        closed=true;
        return storage.track(tail.then(()=>storage.discard(check,id)));
      },
    };
  }
  /** Fold every durable fragment receipt, including yielded coordinators,
   * delegated research, working context, writers and independent reviewers. */
  async operation(operationId:string,createdAt?:string,finishedAt?:string):Promise<OperationUsage>{
    this.#current();
    const items=await this.#backend.operation(this.#current,operationId);
    this.#current();
    const start=createdAt?Date.parse(createdAt):items.length?Math.min(...items.map(item=>Date.parse(item.createdAt))):Date.now();
    const end=finishedAt?Date.parse(finishedAt):items.length?Math.max(...items.map(item=>Date.parse(item.createdAt)+item.durationMs)):start;
    return {operationId,wallDurationMs:Math.max(0,end-start),modelDurationMs:items.reduce((sum,item)=>sum+item.durationMs,0),total:usageTotals(items),items};
  }
  async summary(from:string,to:string,timeZone:string,filters:UsageFilters={},groupBy:UsageGroupBy='agent',page=1,pageSize=20):Promise<UsageSummary> {
    this.#current();
    const day=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
    const receipts=await this.#backend.between(this.#current,new Date(Date.parse(from)-86400000),new Date(Date.parse(to)+172800000));
    this.#current();
    const scoped=receipts.filter(r=>{const d=day.format(new Date(r.createdAt));return d>=from&&d<=to;});
    const facets:UsageSummary['facets']={agentId:[],moduleId:[],skillId:[]};
    for(const [field,dimension] of [['agentId','agent'],['moduleId','module'],['skillId','skill']] as const){
      facets[field]=[...new Set(scoped.map(r=>usageIdentity(r)[field]))].map(id=>({id,label:usageLabel(dimension,id)})).sort((a,b)=>a.label.localeCompare(b.label));
    }
    const rows=scoped.filter(r=>{
      const values={...usageIdentity(r),provider:r.provider,model:r.model,status:r.status};
      return (Object.keys(filters) as (keyof UsageFilters)[]).every(k=>filters[k]===undefined||values[k]===filters[k]);
    });
    const days=new Map<string,UsageReceipt[]>(),groups=new Map<string,{label:string;filter:UsageFilters;items:UsageReceipt[]}>();
    for(const row of rows){
      const date=day.format(new Date(row.createdAt));
      const bucket=days.get(date)??[];bucket.push(row);days.set(date,bucket);
      const identity=usageIdentity(row);
      const field=groupBy==='agent'?'agentId':groupBy==='module'?'moduleId':'skillId';
      const id=groupBy==='provider'?row.provider:groupBy==='model'?JSON.stringify([row.provider,row.model]):identity[field];
      const group=groups.get(id)??{label:groupBy==='provider'?row.provider:groupBy==='model'?`${row.provider} · ${row.model||moteText("未知模型")}`:usageLabel(groupBy,id),filter:groupBy==='provider'?{provider:row.provider}:groupBy==='model'?{provider:row.provider,model:row.model}:{[field]:id},items:[]};
      group.items.push(row);groups.set(id,group);
    }
    const grouped:UsageGroup[]=[...groups].map(([id,g])=>({id,label:g.label,filter:g.filter,...usageTotals(g.items)}));
    grouped.sort((a,b)=>b.totalTokens-a.totalTokens||b.runs-a.runs||a.id.localeCompare(b.id));
    const prices=await this.#backend.prices(this.#current);
    this.#current();
    return {from,to,timeZone,groupBy,filters,total:usageTotals(rows),days:[...days].sort(([a],[b])=>b.localeCompare(a)).map(([date,items])=>({date,...usageTotals(items)})),groups:grouped,facets,items:rows.slice((page-1)*pageSize,page*pageSize),itemsTotal:rows.length,page,pageSize,prices};
  }
}

/** All views fold the same receipts; changing the grouping never duplicates costs. */
export function usageTotals(items:UsageReceipt[]):UsageTotals {
  const tokens=items.flatMap(r=>r.tokens?[r.tokens]:[]);
  const inputTokens=tokens.reduce((n,t)=>n+t.inputTokens,0),outputTokens=tokens.reduce((n,t)=>n+t.outputTokens,0);
  const eligible=tokens.filter(t=>t.cacheReadTokens!==undefined);
  const cacheInput=eligible.reduce((n,t)=>n+t.inputTokens,0),cacheReadTokens=eligible.reduce((n,t)=>n+t.cacheReadTokens!,0);
  const completed=items.filter(r=>r.status==='completed').length,failed=items.filter(r=>r.status==='failed').length;
  const durations=items.filter(r=>r.status!=='running').map(r=>r.durationMs).sort((a,b)=>a-b);
  return {
    runs:items.length,completed,failed,running:items.length-completed-failed,
    successRate:completed+failed?completed/(completed+failed):null,
    averageDurationMs:durations.length?durations.reduce((a,b)=>a+b,0)/durations.length:null,
    p95DurationMs:durations.length?durations[Math.ceil(durations.length*.95)-1]:null,
    requests:tokens.reduce((n,t)=>n+t.requests,0),reportedRequests:tokens.reduce((n,t)=>n+t.reportedRequests,0),
    inputTokens,outputTokens,totalTokens:inputTokens+outputTokens,cacheReadTokens,cacheHitRate:cacheInput?cacheReadTokens/cacheInput:null,
    unknownUsage:items.filter(r=>!hasCompleteTokenUsage(r.tokens)).length,
    ...(tokens.some(t=>t.measurement==='thread_cumulative')?{unknownRequestCounts:tokens.filter(t=>t.measurement==='thread_cumulative').length}:{}),
    unknownCache:items.filter(r=>!r.tokens||r.tokens.cacheReadTokens===undefined).length,
    unpriced:items.filter(r=>r.estimatedCost===null).length,
    costs:Object.fromEntries(['USD','CNY'].map(c=>{const priced=items.filter(r=>r.currency===c&&r.estimatedCost!==null);return [c,priced.length?priced.reduce((n,r)=>n+r.estimatedCost!,0):null];})),
  };
}
