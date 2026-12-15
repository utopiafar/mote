import {AsyncLocalStorage} from 'node:async_hooks';
import type {ModelSettings} from '@mote/shared/models';
export type ExecutionLane='interactive'|'background';

export function providerConcurrencyScope(settings:Pick<ModelSettings,'protocol'|'provider'|'baseUrl'>):string {
  return JSON.stringify([settings.protocol,settings.provider,settings.baseUrl.trim().replace(/\/+$/,'')]);
}

/** Bounded admission; FIFO by default, round-robin between explicit host operation keys. */
export class ConcurrencyGate {
  private active=0;
  private waiting:{key?:string;start:()=>void;reject:(error:Error)=>void;signal?:AbortSignal;abort:()=>void}[]=[];
  private closed=false;
  private sequence=0;
  private served=new Map<string,number>();
  private activeKeys=new Map<string,number>();
  private clean(key?:string){if(key&&!this.activeKeys.has(key)&&!this.waiting.some(entry=>entry.key===key))this.served.delete(key);}
  constructor(private limit:number){}
  snapshot(){return {active:this.active,waiting:this.waiting.length,limit:this.limit};}
  configure(limit:number){if(!Number.isInteger(limit)||limit<1)throw Error('Invalid concurrency');this.limit=limit;this.drain();}
  private drain(){while(!this.closed&&this.active<this.limit&&this.waiting.length){let at=0;for(let i=1;i<this.waiting.length;i++){const key=this.waiting[i].key,first=this.waiting[at].key;if(key&&first&&(this.served.get(key)??0)<(this.served.get(first)??0))at=i;}const next=this.waiting.splice(at,1)[0];next.signal?.removeEventListener('abort',next.abort);next.start();}}
  run<T>(task:()=>Promise<T>,signal?:AbortSignal,key?:string):Promise<T>{
    if(this.closed)return Promise.reject(new Error('Execution queue closed'));
    if(signal?.aborted)return Promise.reject(signal.reason??new DOMException('Cancelled','AbortError'));
    return new Promise<T>((resolve,reject)=>{
      const runInCallerContext=AsyncLocalStorage.snapshot();
      const entry={key,signal,reject,abort:()=>{const at=this.waiting.indexOf(entry);if(at>=0){this.waiting.splice(at,1);this.clean(key);reject(signal?.reason??new DOMException('Cancelled','AbortError'));}},start:()=>{
        this.active++;if(key){this.served.set(key,++this.sequence);this.activeKeys.set(key,(this.activeKeys.get(key)??0)+1);}Promise.resolve().then(()=>{signal?.throwIfAborted();return runInCallerContext(task);}).then(resolve,reject).finally(()=>{this.active--;if(key){const remaining=this.activeKeys.get(key)!-1;if(remaining)this.activeKeys.set(key,remaining);else this.activeKeys.delete(key);this.clean(key);}this.drain();});
      }};
      signal?.addEventListener('abort',entry.abort,{once:true});this.waiting.push(entry);this.drain();
    });
  }
  close(){this.closed=true;for(const entry of this.waiting.splice(0)){entry.signal?.removeEventListener('abort',entry.abort);entry.reject(new Error('Execution queue closed'));}this.served.clear();}
}

type LaneWaiter={lane:ExecutionLane;key?:string;start:()=>void;reject:(error:Error)=>void;signal?:AbortSignal;abort:()=>void};

/** Interactive-priority bounded admission for shared CLI runtimes.
 * Interactive runs always preempt queued background work, pause new background
 * dispatches while active or waiting, and keep one dedicated slot free when
 * total concurrency is at least 2 so background jobs never block chat. */
export class LaneConcurrencyGate {
  private activeInteractive=0;
  private activeBackground=0;
  private interactiveWaiting:LaneWaiter[]=[];
  private backgroundWaiting:LaneWaiter[]=[];
  private closed=false;
  private sequence=0;
  private served=new Map<string,number>();
  private activeKeys=new Map<string,number>();
  constructor(private limit:number){
    if(!Number.isInteger(limit)||limit<1)throw Error('Invalid concurrency');
  }
  private clean(key?:string){
    if(key&&!this.activeKeys.has(key)&&!this.interactiveWaiting.some(entry=>entry.key===key)&&!this.backgroundWaiting.some(entry=>entry.key===key)){
      this.served.delete(key);
    }
  }
  snapshot(){
    return {
      active:this.activeInteractive+this.activeBackground,
      activeInteractive:this.activeInteractive,
      activeBackground:this.activeBackground,
      waiting:this.interactiveWaiting.length+this.backgroundWaiting.length,
      waitingInteractive:this.interactiveWaiting.length,
      waitingBackground:this.backgroundWaiting.length,
      limit:this.limit,
    };
  }
  configure(limit:number){
    if(!Number.isInteger(limit)||limit<1)throw Error('Invalid concurrency');
    this.limit=limit;
    this.drain();
  }
  private pick(queue:LaneWaiter[]):LaneWaiter{
    let at=0;
    for(let i=1;i<queue.length;i++){
      const key=queue[i].key,first=queue[at].key;
      if(key&&first&&(this.served.get(key)??0)<(this.served.get(first)??0))at=i;
    }
    return queue.splice(at,1)[0];
  }
  private drain(){
    if(this.closed)return;
    while(this.activeInteractive+this.activeBackground<this.limit&&this.interactiveWaiting.length){
      const next=this.pick(this.interactiveWaiting);
      next.signal?.removeEventListener('abort',next.abort);
      next.start();
    }
    if(this.activeInteractive>0||this.interactiveWaiting.length>0)return;
    const backgroundLimit=this.limit>1?this.limit-1:1;
    while(this.activeBackground<backgroundLimit&&this.activeInteractive+this.activeBackground<this.limit&&this.backgroundWaiting.length){
      const next=this.pick(this.backgroundWaiting);
      next.signal?.removeEventListener('abort',next.abort);
      next.start();
    }
  }
  run<T>(task:()=>Promise<T>,signal?:AbortSignal,key?:string,lane:ExecutionLane='background'):Promise<T>{
    if(this.closed)return Promise.reject(new Error('Execution queue closed'));
    if(signal?.aborted)return Promise.reject(signal.reason??new DOMException('Cancelled','AbortError'));
    return new Promise<T>((resolve,reject)=>{
      const runInCallerContext=AsyncLocalStorage.snapshot();
      const queue=lane==='interactive'?this.interactiveWaiting:this.backgroundWaiting;
      const entry:LaneWaiter={lane,key,signal,reject,abort:()=>{
        const at=queue.indexOf(entry);
        if(at>=0){
          queue.splice(at,1);
          this.clean(key);
          reject(signal?.reason??new DOMException('Cancelled','AbortError'));
          this.drain();
        }
      },start:()=>{
        if(lane==='interactive')this.activeInteractive++;else this.activeBackground++;
        if(key){this.served.set(key,++this.sequence);this.activeKeys.set(key,(this.activeKeys.get(key)??0)+1);}
        Promise.resolve().then(()=>{signal?.throwIfAborted();return runInCallerContext(task);}).then(resolve,reject).finally(()=>{
          if(lane==='interactive')this.activeInteractive--;else this.activeBackground--;
          if(key){
            const remaining=this.activeKeys.get(key)!-1;
            if(remaining)this.activeKeys.set(key,remaining);else this.activeKeys.delete(key);
            this.clean(key);
          }
          this.drain();
        });
      }};
      signal?.addEventListener('abort',entry.abort,{once:true});
      queue.push(entry);
      this.drain();
    });
  }
  close(){
    this.closed=true;
    for(const entry of [...this.interactiveWaiting.splice(0),...this.backgroundWaiting.splice(0)]){
      entry.signal?.removeEventListener('abort',entry.abort);
      entry.reject(new Error('Execution queue closed'));
    }
    this.served.clear();
  }
}

type ScopedWaiter=LaneWaiter&{scope?:string};
type ProviderScopeState={
  activeInteractive:number;
  activeBackground:number;
  interactiveWaiting:ScopedWaiter[];
  backgroundWaiting:ScopedWaiter[];
};

/** Leaf-level per-provider priority concurrency pool for HTTP and Codex model calls.
 * - Distinct upstream providers (protocol + provider + baseUrl) get independent capacities
 *   so slow local or third-party endpoints never starve other configured providers.
 * - Within each provider, interactive runs have dedicated headroom (`interactiveLimit`)
 *   and always drain ahead of queued background tasks (`llmLimit`).
 * - Unscoped `run()` calls act as an all-provider barrier for host queue/cooldown tests. */
export class ProviderConcurrencyGates {
  private readonly scopes=new Map<string,ProviderScopeState>();
  private unscopedInteractive=0;
  private unscopedBackground=0;
  private readonly unscopedInteractiveWaiting:ScopedWaiter[]=[];
  private readonly unscopedBackgroundWaiting:ScopedWaiter[]=[];
  private closed=false;
  private sequence=0;
  private readonly served=new Map<string,number>();
  private readonly activeKeys=new Map<string,number>();

  constructor(private llmLimit:number,private interactiveLimit=2){
    if(!Number.isInteger(llmLimit)||llmLimit<1||!Number.isInteger(interactiveLimit)||interactiveLimit<1){
      throw Error('Invalid concurrency');
    }
  }

  private getScope(scope:string):ProviderScopeState{
    let state=this.scopes.get(scope);
    if(!state){
      state={activeInteractive:0,activeBackground:0,interactiveWaiting:[],backgroundWaiting:[]};
      this.scopes.set(scope,state);
    }
    return state;
  }

  private clean(key?:string){
    if(!key||this.activeKeys.has(key))return;
    if(this.unscopedInteractiveWaiting.some(w=>w.key===key)||this.unscopedBackgroundWaiting.some(w=>w.key===key))return;
    for(const state of this.scopes.values()){
      if(state.interactiveWaiting.some(w=>w.key===key)||state.backgroundWaiting.some(w=>w.key===key))return;
    }
    this.served.delete(key);
  }

  snapshot(){
    let activeInteractive=this.unscopedInteractive,activeBackground=this.unscopedBackground;
    let waitingInteractive=this.unscopedInteractiveWaiting.length,waitingBackground=this.unscopedBackgroundWaiting.length;
    for(const state of this.scopes.values()){
      activeInteractive+=state.activeInteractive;
      activeBackground+=state.activeBackground;
      waitingInteractive+=state.interactiveWaiting.length;
      waitingBackground+=state.backgroundWaiting.length;
    }
    return {
      active:activeInteractive+activeBackground,
      activeInteractive,
      activeBackground,
      waiting:waitingInteractive+waitingBackground,
      waitingInteractive,
      waitingBackground,
      limit:this.llmLimit,
      interactiveLimit:this.interactiveLimit,
      providers:this.scopes.size,
    };
  }

  configure(llmLimit:number,interactiveLimit=this.interactiveLimit){
    if(!Number.isInteger(llmLimit)||llmLimit<1||!Number.isInteger(interactiveLimit)||interactiveLimit<1){
      throw Error('Invalid concurrency');
    }
    this.llmLimit=llmLimit;
    this.interactiveLimit=interactiveLimit;
    this.drainAll();
  }

  private pick(queue:ScopedWaiter[]):ScopedWaiter{
    let at=0;
    for(let i=1;i<queue.length;i++){
      const key=queue[i].key,first=queue[at].key;
      if(key&&first&&(this.served.get(key)??0)<(this.served.get(first)??0))at=i;
    }
    return queue.splice(at,1)[0];
  }

  private maxScopedActive(lane:ExecutionLane):number{
    let max=0;
    for(const state of this.scopes.values()){
      const v=lane==='interactive'?state.activeInteractive:state.activeBackground;
      if(v>max)max=v;
    }
    return max;
  }

  private drainUnscoped(){
    while(!this.closed&&this.unscopedInteractive+this.maxScopedActive('interactive')<this.interactiveLimit&&this.unscopedInteractiveWaiting.length){
      const next=this.pick(this.unscopedInteractiveWaiting);
      next.signal?.removeEventListener('abort',next.abort);
      next.start();
    }
    if(this.unscopedInteractiveWaiting.length>0)return;
    while(!this.closed&&this.unscopedBackground+this.maxScopedActive('background')<this.llmLimit&&this.unscopedBackgroundWaiting.length){
      const next=this.pick(this.unscopedBackgroundWaiting);
      next.signal?.removeEventListener('abort',next.abort);
      next.start();
    }
  }

  private drainScope(state:ProviderScopeState){
    if(this.closed)return;
    while(this.unscopedInteractive+state.activeInteractive<this.interactiveLimit&&state.interactiveWaiting.length){
      const next=this.pick(state.interactiveWaiting);
      next.signal?.removeEventListener('abort',next.abort);
      next.start();
    }
    if(state.interactiveWaiting.length>0||this.unscopedInteractiveWaiting.length>0)return;
    while(this.unscopedBackground+state.activeBackground<this.llmLimit&&state.backgroundWaiting.length){
      const next=this.pick(state.backgroundWaiting);
      next.signal?.removeEventListener('abort',next.abort);
      next.start();
    }
  }

  private drainAll(){
    if(this.closed)return;
    this.drainUnscoped();
    for(const [key,state] of this.scopes){
      this.drainScope(state);
      if(!state.activeInteractive&&!state.activeBackground&&!state.interactiveWaiting.length&&!state.backgroundWaiting.length){
        this.scopes.delete(key);
      }
    }
  }

  run<T>(task:()=>Promise<T>,signal?:AbortSignal,key?:string,lane:ExecutionLane='background',scope?:string):Promise<T>{
    if(this.closed)return Promise.reject(new Error('Execution queue closed'));
    if(signal?.aborted)return Promise.reject(signal.reason??new DOMException('Cancelled','AbortError'));
    return new Promise<T>((resolve,reject)=>{
      const runInCallerContext=AsyncLocalStorage.snapshot();
      const state=scope!==undefined?this.getScope(scope):undefined;
      const queue=state
        ?(lane==='interactive'?state.interactiveWaiting:state.backgroundWaiting)
        :(lane==='interactive'?this.unscopedInteractiveWaiting:this.unscopedBackgroundWaiting);
      const entry:ScopedWaiter={lane,key,scope,signal,reject,abort:()=>{
        const at=queue.indexOf(entry);
        if(at>=0){
          queue.splice(at,1);
          this.clean(key);
          reject(signal?.reason??new DOMException('Cancelled','AbortError'));
          this.drainAll();
        }
      },start:()=>{
        if(state){
          if(lane==='interactive')state.activeInteractive++;else state.activeBackground++;
        }else{
          if(lane==='interactive')this.unscopedInteractive++;else this.unscopedBackground++;
        }
        if(key){this.served.set(key,++this.sequence);this.activeKeys.set(key,(this.activeKeys.get(key)??0)+1);}
        Promise.resolve().then(()=>{signal?.throwIfAborted();return runInCallerContext(task);}).then(resolve,reject).finally(()=>{
          if(state){
            if(lane==='interactive')state.activeInteractive--;else state.activeBackground--;
          }else{
            if(lane==='interactive')this.unscopedInteractive--;else this.unscopedBackground--;
          }
          if(key){
            const remaining=this.activeKeys.get(key)!-1;
            if(remaining)this.activeKeys.set(key,remaining);else this.activeKeys.delete(key);
            this.clean(key);
          }
          this.drainAll();
        });
      }};
      signal?.addEventListener('abort',entry.abort,{once:true});
      queue.push(entry);
      this.drainAll();
    });
  }

  close(){
    this.closed=true;
    const allWaiters=[
      ...this.unscopedInteractiveWaiting.splice(0),
      ...this.unscopedBackgroundWaiting.splice(0),
      ...[...this.scopes.values()].flatMap(s=>[...s.interactiveWaiting.splice(0),...s.backgroundWaiting.splice(0)]),
    ];
    for(const entry of allWaiters){
      entry.signal?.removeEventListener('abort',entry.abort);
      entry.reject(new Error('Execution queue closed'));
    }
    this.scopes.clear();
    this.served.clear();
  }
}
