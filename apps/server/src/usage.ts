import { moteText } from './i18n.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hasCompleteTokenUsage,usageIdentity,usageLabel,type TokenUsage,type UsageReceipt,type ModelPrice,type UsageAttribution,type UsageTotals,type UsageSummary,type UsageFilters,type UsageGroupBy,type UsageGroup} from '@mote/shared';
import {EvidenceStore as Store} from './evidence-store.js';

export const priceSchema=z.object({provider:z.string().min(1).max(128),model:z.string().min(1).max(512),currency:z.enum(['USD','CNY']),input:z.number().finite().min(0).max(1e6),output:z.number().finite().min(0).max(1e6),cacheRead:z.number().finite().min(0).max(1e6),cacheWrite:z.number().finite().min(0).max(1e6)}).strict();
export function estimateCost(tokens:TokenUsage|undefined,price:ModelPrice|undefined):number|null {
  if(!hasCompleteTokenUsage(tokens)||!price||tokens.cacheReadTokens===undefined||tokens.cacheWriteTokens===undefined)return null;
  const uncached=tokens.inputTokens-tokens.cacheReadTokens-tokens.cacheWriteTokens;
  if(uncached<0)return null;
  return (uncached*price.input+tokens.outputTokens*price.output+tokens.cacheReadTokens*price.cacheRead+tokens.cacheWriteTokens*price.cacheWrite)/1e6;
}
export type OperationUsage={operationId:string;wallDurationMs:number;modelDurationMs:number;total:UsageTotals;items:UsageReceipt[]};
class UsageBackend {
  readonly #store:Store;
  readonly ready:Promise<void>;
  private readonly pending=new Set<Promise<unknown>>();
  private readonly revocations=new WeakSet<Error>();
  constructor(store:Store,check:()=>void){
    this.#store=store;check();
    this.ready=store.db.transaction(async tx=>{
      check();
      // Interrupted cumulative samples are lower bounds. Never price them.
      await tx.run(`UPDATE model_usage SET json=(CASE WHEN json#>>'{tokens,measurement}'='thread_cumulative'
        THEN jsonb_set(json,'{tokens,complete}','false') ELSE json END)||'{"status":"failed","estimatedCost":null}'::jsonb
        WHERE json->>'status'='running'`);
      check();
    });
  }
  private track<T>(work:Promise<T>){
    this.pending.add(work);
    const release=()=>this.pending.delete(work);
    void work.then(release,release);
    return work;
  }
  async drain(){
    await this.ready;
    // A revoked meter rejects its own caller. Sibling reads still wait for
    // rollback and must see every storage failure, including database outages.
    await Promise.all([...this.pending].map(async write=>{
      try{await write;}
      catch(error){if(!(error instanceof Error&&this.revocations.has(error)))throw error;}
    }));
  }
  async prices(check:()=>void):Promise<ModelPrice[]>{
    check();await this.ready;
    const rows=await this.#store.db.all<{json:ModelPrice}>('SELECT json FROM model_prices ORDER BY id');
    check();return rows.map(r=>r.json);
  }
  async setPrice(check:()=>void,body:unknown){
    const price=priceSchema.parse(body);check();await this.ready;
    return this.#store.db.transaction(async tx=>{
      check();
      await tx.run('INSERT INTO model_prices(id,json) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET json=excluded.json',[JSON.stringify([price.provider,price.model]),price]);
      check();return price;
    });
  }
  private async save(receipt:UsageReceipt,check:()=>void){
    await this.#store.db.transaction(async tx=>{
      check();
      await tx.run('INSERT INTO model_usage(id,created_at,json) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET json=excluded.json',
        [receipt.id,receipt.createdAt,receipt]);
      check();
    });
  }
  start(assertCurrent:()=>void,provider:string,model:string,operation:string,attribution?:UsageAttribution){
    const check=()=>{
      try{assertCurrent();}
      catch(error){if(error instanceof Error)this.revocations.add(error);throw error;}
    };
    check();
    const started=Date.now(),id=randomUUID(),identity=attribution?structuredClone(attribution):undefined;
    // Model callbacks can be synchronous. Copy each cumulative sample at the
    // callback, then persist in order. Terminal receipts await the whole chain.
    let tail=this.track(this.prices(check).then(async prices=>{
      const price=prices.find(p=>p.provider===provider&&p.model===model);
      const receipt:UsageReceipt={id,provider,model,operation,...(identity?{attribution:identity}:{}),createdAt:new Date(started).toISOString(),
        durationMs:0,status:'running',estimatedCost:null,currency:price?.currency??'USD',...(price?{price}:{})};
      await this.save(receipt,check);
      return receipt;
    }));
    let closed=false;
    return {
      update:(sample:TokenUsage)=>{
        check();if(closed)throw Error('Usage receipt is closed');
        const tokens=structuredClone(sample),durationMs=Date.now()-started;
        tail=this.track(tail.then(async prior=>{
          const receipt={...prior,tokens,durationMs,estimatedCost:estimateCost(tokens,prior.price)};
          await this.save(receipt,check);return receipt;
        }));
        return this.track(tail.then(()=>{}));
      },
      finish:(status:'completed'|'failed')=>{
        check();if(closed)return tail;
        closed=true;
        const durationMs=Date.now()-started;
        tail=this.track(tail.then(async prior=>{
          const receipt={...prior,status,durationMs};
          await this.save(receipt,check);return receipt;
        }));
        return tail;
      },
      discard:()=>{
        check();if(closed)return;
        closed=true;
        return this.track(tail.then(()=>this.#store.db.transaction(async tx=>{
          check();
          await tx.run("DELETE FROM model_usage WHERE id=$1 AND json->>'status'='running'",[id]);
          check();
        })));
      },
    };
  }
  /** Fold every durable fragment receipt, including yielded coordinators,
   * delegated research, working context, writers and independent reviewers. */
  async operation(check:()=>void,operationId:string,createdAt?:string,finishedAt?:string):Promise<OperationUsage>{
    check();await this.drain();check();
    const items=(await this.#store.db.all<{json:UsageReceipt}>('SELECT json FROM model_usage WHERE operation_id=$1 ORDER BY created_at,id',[operationId])).map(r=>r.json);
    check();
    const start=createdAt?Date.parse(createdAt):items.length?Math.min(...items.map(item=>Date.parse(item.createdAt))):Date.now();
    const end=finishedAt?Date.parse(finishedAt):items.length?Math.max(...items.map(item=>Date.parse(item.createdAt)+item.durationMs)):start;
    return {operationId,wallDurationMs:Math.max(0,end-start),modelDurationMs:items.reduce((sum,item)=>sum+item.durationMs,0),total:usageTotals(items),items};
  }
  async summary(check:()=>void,from:string,to:string,timeZone:string,filters:UsageFilters={},groupBy:UsageGroupBy='agent',page=1,pageSize=20):Promise<UsageSummary> {
    check();
    await this.drain();check();
    const day=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
    const scoped=(await this.#store.db.all<{json:UsageReceipt}>('SELECT json FROM model_usage WHERE created_at>=$1 AND created_at<$2 ORDER BY created_at DESC,id DESC',
      [new Date(Date.parse(from)-86400000),new Date(Date.parse(to)+172800000)])).map(r=>r.json).filter(r=>{const d=day.format(new Date(r.createdAt));return d>=from&&d<=to;});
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
    return {from,to,timeZone,groupBy,filters,total:usageTotals(rows),days:[...days].sort(([a],[b])=>b.localeCompare(a)).map(([date,items])=>({date,...usageTotals(items)})),groups:grouped,facets,items:rows.slice((page-1)*pageSize,page*pageSize),itemsTotal:rows.length,page,pageSize,prices:await this.prices(check)};
  }
}

/** A closed domain view. Deriving a view preserves its parent fence and shares
 * the backend; only a Store-backed owner performs schema/startup recovery.
 * ECMAScript private fields keep the Store/backend out of retained views. */
export class UsageLedger {
  readonly #backend:UsageBackend;
  readonly #current:()=>void;
  constructor(source:Store|UsageLedger,check:()=>void=()=>{}){
    if(source instanceof UsageLedger){
      source.#current();check();
      this.#backend=source.#backend;
      this.#current=()=>{source.#current();check();};
    }else{
      check();this.#current=check;this.#backend=new UsageBackend(source,check);
    }
  }
  ready(){this.#current();return this.#backend.ready;}
  async drain(){this.#current();await this.#backend.drain();this.#current();}
  start(provider:string,model:string,operation:string,attribution?:UsageAttribution){
    this.#current();const meter=this.#backend.start(this.#current,provider,model,operation,attribution);
    return {
      update:(tokens:TokenUsage)=>{this.#current();return meter.update(tokens);},
      finish:(status:'completed'|'failed')=>{this.#current();return meter.finish(status);},
      discard:()=>{this.#current();return meter.discard();},
    };
  }
  operation(operationId:string,createdAt?:string,finishedAt?:string):Promise<OperationUsage>{
    this.#current();return this.#backend.operation(this.#current,operationId,createdAt,finishedAt);
  }
  summary(from:string,to:string,timeZone:string,filters:UsageFilters={},groupBy:UsageGroupBy='agent',page=1,pageSize=20):Promise<UsageSummary>{
    this.#current();return this.#backend.summary(this.#current,from,to,timeZone,filters,groupBy,page,pageSize);
  }
  setPrice(body:unknown){this.#current();return this.#backend.setPrice(this.#current,body);}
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
