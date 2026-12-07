import {AsyncLocalStorage} from 'node:async_hooks';
export type ExecutionLane='interactive'|'background';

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
