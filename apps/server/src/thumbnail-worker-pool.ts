import {fork,type ChildProcess} from 'node:child_process';
import {StoreError} from './evidence-store.js';

export type ThumbnailWorkerRequest=
  |{kind:'file';bytes:Buffer;mimeType:string;format:'jpeg'|'webp'}
  |{kind:'capture';bytes:Buffer;format:'jpeg'|'webp'};

type WorkerReply={id:number;ok:true;bytes:Uint8Array}|{id:number;ok:false;status?:number};

type QueuedTask={
  request:ThumbnailWorkerRequest;
  signal?:AbortSignal;
  resolve:(bytes:Buffer)=>void;
  reject:(error:unknown)=>void;
  abortListener?:()=>void;
};

type WorkerSlot={
  child:ChildProcess;
  busy:boolean;
  currentId?:number;
  currentTask?:QueuedTask;
  idleTimer?:ReturnType<typeof setTimeout>;
  timeoutTimer?:ReturnType<typeof setTimeout>;
};

const MAX_WORKERS=2;
const WORKER_IDLE_MS=60_000;
const TASK_TIMEOUT_MS=30_000;

const unavailable=()=>new StoreError('Thumbnail is unavailable',404);

/** Persistent isolated child-process pool for sharp thumbnail decoding/resizing.
 * Running sharp in separate OS processes gives thumbnails their own libuv
 * threadpool and memory arena so cold thumbnail bursts cannot stall Central's
 * main-process libuv pool (API zstd/br/gzip compression and static assets). */
class ThumbnailWorkerPool {
  private readonly workers=new Set<WorkerSlot>();
  private readonly queue:QueuedTask[]=[];
  private nextId=1;

  render(request:ThumbnailWorkerRequest,signal?:AbortSignal):Promise<Buffer>{
    if(signal?.aborted)return Promise.reject(unavailable());
    return new Promise<Buffer>((resolve,reject)=>{
      const task:QueuedTask={request,signal,resolve,reject};
      if(signal){
        const onAbort=()=>{
          const idx=this.queue.indexOf(task);
          if(idx!==-1){
            this.queue.splice(idx,1);
            reject(unavailable());
          }
        };
        task.abortListener=onAbort;
        signal.addEventListener('abort',onAbort,{once:true});
      }
      this.queue.push(task);
      this.pump();
    });
  }

  private cleanupAbort(task:QueuedTask){
    if(task.signal&&task.abortListener){
      task.signal.removeEventListener('abort',task.abortListener);
      task.abortListener=undefined;
    }
  }

  private pump(){
    while(this.queue.length>0){
      const idle=this.findIdleWorker();
      if(idle){
        const task=this.queue.shift()!;
        this.dispatch(idle,task);
        continue;
      }
      if(this.workers.size<MAX_WORKERS){
        const slot=this.spawnWorker();
        const task=this.queue.shift()!;
        this.dispatch(slot,task);
        continue;
      }
      break;
    }
  }

  private findIdleWorker():WorkerSlot|undefined{
    for(const slot of this.workers){
      if(!slot.busy&&slot.child.connected)return slot;
    }
    return undefined;
  }

  private spawnWorker():WorkerSlot{
    const child=fork(new URL('./thumbnail-worker.mjs',import.meta.url),[],{
      stdio:['ignore','ignore','ignore','ipc'],
      serialization:'advanced',
    });
    child.unref();
    const slot:WorkerSlot={child,busy:false};
    this.workers.add(slot);

    const failSlot=()=>{
      clearTimeout(slot.idleTimer);
      clearTimeout(slot.timeoutTimer);
      this.workers.delete(slot);
      const active=slot.currentTask;
      slot.busy=false;
      slot.currentId=undefined;
      slot.currentTask=undefined;
      if(active){
        this.cleanupAbort(active);
        active.reject(unavailable());
      }
      this.pump();
    };

    child.on('message',(message:WorkerReply)=>{
      if(!message||typeof message!=='object'||message.id!==slot.currentId)return;
      clearTimeout(slot.timeoutTimer);
      const task=slot.currentTask;
      slot.busy=false;
      slot.currentId=undefined;
      slot.currentTask=undefined;
      if(task){
        this.cleanupAbort(task);
        if(message.ok){
          const out=Buffer.isBuffer(message.bytes)?message.bytes:Buffer.from(message.bytes);
          task.resolve(out);
        }else{
          task.reject(unavailable());
        }
      }
      if(this.queue.length>0){
        this.pump();
      }else{
        this.scheduleIdleShutdown(slot);
      }
    });
    child.once('error',failSlot);
    child.once('exit',failSlot);
    return slot;
  }

  private dispatch(slot:WorkerSlot,task:QueuedTask){
    if(task.signal?.aborted){
      this.cleanupAbort(task);
      task.reject(unavailable());
      this.scheduleIdleShutdown(slot);
      return;
    }
    clearTimeout(slot.idleTimer);
    slot.idleTimer=undefined;
    slot.busy=true;
    const id=this.nextId++;
    slot.currentId=id;
    slot.currentTask=task;
    slot.timeoutTimer=setTimeout(()=>{
      if(slot.currentId!==id)return;
      try{slot.child.kill('SIGKILL');}catch{/* Worker already exited. */}
    },TASK_TIMEOUT_MS);
    slot.timeoutTimer.unref();
    try{
      slot.child.send({id,...task.request});
    }catch{
      try{slot.child.kill('SIGKILL');}catch{/* Worker already exited. */}
    }
  }

  private scheduleIdleShutdown(slot:WorkerSlot){
    clearTimeout(slot.idleTimer);
    slot.idleTimer=setTimeout(()=>{
      if(slot.busy)return;
      this.workers.delete(slot);
      try{slot.child.kill();}catch{/* Worker already exited. */}
    },WORKER_IDLE_MS);
    slot.idleTimer.unref();
  }

  shutdown(){
    while(this.queue.length>0){
      const task=this.queue.shift()!;
      this.cleanupAbort(task);
      task.reject(unavailable());
    }
    for(const slot of [...this.workers]){
      clearTimeout(slot.idleTimer);
      clearTimeout(slot.timeoutTimer);
      this.workers.delete(slot);
      const task=slot.currentTask;
      slot.busy=false;
      slot.currentId=undefined;
      slot.currentTask=undefined;
      if(task){
        this.cleanupAbort(task);
        task.reject(unavailable());
      }
      try{slot.child.kill('SIGKILL');}catch{/* Worker already exited. */}
    }
  }
}

const pool=new ThumbnailWorkerPool();

export function renderThumbnailInWorker(request:ThumbnailWorkerRequest,signal?:AbortSignal):Promise<Buffer>{
  return pool.render(request,signal);
}

export function shutdownThumbnailWorkerPool():void{
  pool.shutdown();
}
