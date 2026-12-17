import type {Context,Plugin} from '@deepseek-ai/cordis';
import {ProviderFailure,type MediaModelStatus} from '@mote/shared';
import {LOCAL_IMAGE_ERRORS,type LocalImagePluginState} from '../local-image-contract.js';
import type {BundledCordisConfig,MotePluginRegistration} from '../plugin-center.js';
import type {BuildSelection} from './plugin-control-store.js';
import {StoreError} from '../evidence-store.js';

export const LOCAL_IMAGE_PROCESSING_INSTANCE='local-image';
export const localImageProcessingSelection={packageId:'mote.local-image-processing',version:'1.0.0',configurationRevision:0} as const satisfies BuildSelection;

export type LocalImageStopReason='disabled'|'shutdown'|'upgrade'|'restart'|'startup_failed'|'dependency_unavailable';

export interface LocalImageWorkerLifecycle {
  prepare():void|Promise<void>;
  start():void|Promise<void>;
  quiesce(reason:LocalImageStopReason):void|Promise<void>;
  stop(reason:LocalImageStopReason):void|Promise<void>;
  dispose():void|Promise<void>;
}

/** This port selects intake only. A waiting/failed local selection remains
 * selected; callers may use their configured image model only when selection()
 * returns undefined. It grants no pixel access or background model authority. */
export interface LocalImageProcessingPort {
  state():LocalImagePluginState;
  /** Recheck a newly installed model, or explicitly retry runtime preparation. */
  refresh():Promise<LocalImagePluginState>;
  /** Execute an authorized inference call bounded by the active worker lifecycle. */
  run<T>(task:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal):Promise<T>;
}

export interface LocalImageProcessingDependencies {
  /** The existing PluginCenter build record is the sole durable switch. */
  readonly desired:()=>BuildSelection|null|undefined;
  /** Actual shared media asset and runtime status. */
  readonly modelStatus:()=>MediaModelStatus|undefined|Promise<MediaModelStatus|undefined>;
  /** Owned lifecycle over already installed weights. */
  readonly createWorker:(startupSignal:AbortSignal)=>LocalImageWorkerLifecycle;
}

type Activation={
  controller:AbortController;
  accepting:boolean;
  disposed:boolean;
  stopping?:Promise<void>;
};
type Worker={lifecycle:LocalImageWorkerLifecycle;controller:AbortController;calls:Set<Promise<unknown>>;closing?:Promise<void>};

const unavailable=(reason?:string)=>{
  const missing=reason==='model_missing'||reason==='model_failed',failure=LOCAL_IMAGE_ERRORS[missing?'model_missing':'worker_unavailable'];
  return new ProviderFailure({category:failure.category,code:failure.hostCode});
};

/** Optional compiled local-image plugin registered via Mote's unified Cordis
 * `MotePluginRegistration` contract. Repeated hot enables retain the single
 * running worker without starting a second model; disable/shutdown drains
 * in-flight calls and terminates the worker cleanly. */
export function createLocalImageProcessing(dependencies:LocalImageProcessingDependencies){
  let current:Activation|undefined,worker:Worker|undefined;
  let observed:Omit<LocalImagePluginState,'enabled'>={state:'stopped'};
  let tail:Promise<unknown>=Promise.resolve();
  let lastStopError:unknown;
  const enabled=()=>dependencies.desired()?.packageId===localImageProcessingSelection.packageId;
  const serial=<T>(task:()=>Promise<T>)=>{
    const pending=tail.then(task);tail=pending.catch(()=>{});return pending;
  };
  const state=():LocalImagePluginState=>!enabled()?{enabled:false,state:'stopped'}:
    {enabled:true,...(observed.state==='ready'&&!current?.accepting?{state:'stopped' as const}:observed)};

  const retire=(reason:LocalImageStopReason):Promise<void>=>{
    const owned=worker;if(!owned)return Promise.resolve();
    return owned.closing??=(async()=>{
      if(reason!=='upgrade'&&reason!=='restart')owned.controller.abort(unavailable());
      const errors:unknown[]=[];
      const attempt=async(task:()=>unknown|Promise<unknown>)=>{try{await task();}catch(error){errors.push(error);}};
      await attempt(()=>owned.lifecycle.quiesce(reason));
      await Promise.allSettled([...owned.calls]);
      owned.controller.abort(unavailable());
      await attempt(()=>owned.lifecycle.stop(reason));
      await attempt(()=>owned.lifecycle.dispose());
      if(errors.length){observed={state:'failed',reason:'worker_stop_failed'};const failure=new AggregateError(errors,'Local image worker disposal failed');lastStopError=failure;throw failure;}
      lastStopError=undefined;
      if(worker===owned)worker=undefined;
    })();
  };

  const update=async(signal:AbortSignal,retry:boolean)=>{
    signal.throwIfAborted();
    if(!enabled())return;
    let model:MediaModelStatus|undefined;
    try{model=await dependencies.modelStatus();signal.throwIfAborted();}
    catch{
      signal.throwIfAborted();
      observed={state:'failed',reason:'worker_unavailable'};
      await retire('dependency_unavailable');return;
    }
    if(model?.role!=='local-image'||model.state!=='ready'){
      await retire('dependency_unavailable');
      observed=model?.state==='failed'?{state:'failed',reason:'model_failed'}:{state:'waiting',reason:'model_missing'};
      return;
    }
    if(worker){
      if(!worker.controller.signal.aborted&&model.runtimeReady){observed={state:'ready'};return;}
      await retire('dependency_unavailable');observed={state:'failed',reason:'worker_unavailable'};
    }
    if(!retry&&observed.state==='failed')return;
    const controller=new AbortController(),startup=AbortSignal.any([signal,controller.signal]);
    try{
      const owned:Worker={lifecycle:dependencies.createWorker(startup),controller,calls:new Set()};worker=owned;
      await owned.lifecycle.prepare();startup.throwIfAborted();
      await owned.lifecycle.start();startup.throwIfAborted();
      const ready=await dependencies.modelStatus();startup.throwIfAborted();
      if(ready?.role!=='local-image'||ready.state!=='ready'||!ready.runtimeReady)throw unavailable();
      observed={state:'ready'};
    }catch{
      observed={state:'failed',reason:'worker_unavailable'};
      await retire('startup_failed');signal.throwIfAborted();
    }
  };

  const stopActivation=(activation:Activation,reason:LocalImageStopReason)=>{
    return activation.stopping??=(async()=>{
      activation.disposed=true;
      activation.accepting=false;
      if(reason!=='upgrade'&&reason!=='restart'){
        activation.controller.abort(unavailable());
        if(current===activation||!current)worker?.controller.abort(unavailable());
      }
      await serial(async()=>{
        if(current&&current!==activation)return;
        if(current===activation)current=undefined;
        await retire(reason);observed={state:'stopped'};
      });
    })();
  };

  const port:LocalImageProcessingPort=Object.freeze({
    state,
    async refresh(){
      const activation=current;
      if(!enabled()||!activation?.accepting||activation.controller.signal.aborted)return state();
      try{
        await serial(()=>update(activation.controller.signal,true));
      }catch{
        if(activation.controller.signal.aborted)return state();
        throw unavailable();
      }
      return state();
    },
    async run<T>(task:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal):Promise<T>{
      const activation=current;
      if(!enabled()||!activation?.accepting||activation.controller.signal.aborted)throw unavailable();
      const scopeSignal=activation.controller.signal;
      const requestSignal=AbortSignal.any([scopeSignal,signal]);
      await serial(()=>update(requestSignal,false));requestSignal.throwIfAborted();
      const owned=worker;
      if(current!==activation||!activation.accepting||!enabled()||observed.state!=='ready'||!owned)throw unavailable(observed.reason);
      const callSignal=AbortSignal.any([requestSignal,owned.controller.signal]);
      const pending=Promise.resolve().then(()=>{callSignal.throwIfAborted();return task(callSignal);}).then(value=>{
        callSignal.throwIfAborted();if(!enabled())throw unavailable();return value;
      });
      owned.calls.add(pending);
      try{return await pending;}
      catch(error){
        if(!callSignal.aborted){
          let health:MediaModelStatus|undefined;
          try{health=await dependencies.modelStatus();}catch{/* Unavailable health probe cannot certify readiness. */}
          callSignal.throwIfAborted();
          if(worker===owned&&(health?.role!=='local-image'||health.state!=='ready'||!health.runtimeReady)){
            observed={state:'failed',reason:'worker_unavailable'};
            owned.controller.abort(unavailable());
            throw unavailable();
          }
        }
        throw error;
      }
      finally{owned.calls.delete(pending);}
    },
  });

  const cordisPlugin:Plugin<BundledCordisConfig>={
    name:localImageProcessingSelection.packageId,
    async apply(ctx:Context,config?:BundledCordisConfig){
      const activation:Activation={controller:new AbortController(),accepting:false,disposed:false};
      const onHostAbort=()=>activation.controller.abort(unavailable());
      if(config?.signal?.aborted)onHostAbort();
      else config?.signal?.addEventListener('abort',onHostAbort,{once:true});
      ctx.effect(()=>()=>{
        config?.signal?.removeEventListener('abort',onHostAbort);
        return stopActivation(activation,'shutdown');
      },`${LOCAL_IMAGE_PROCESSING_INSTANCE}:lifecycle`);
      await serial(()=>update(activation.controller.signal,true));
      activation.controller.signal.throwIfAborted();
      if(activation.disposed||!enabled())throw new StoreError('Local image activation is unavailable',503);
      activation.accepting=true;
      current=activation;
      config?.onReconfigure(async()=>{await serial(()=>update(activation.controller.signal,true));});
    },
  } as Plugin<BundledCordisConfig>;

  const registration:MotePluginRegistration=Object.freeze<MotePluginRegistration>({
    id:LOCAL_IMAGE_PROCESSING_INSTANCE,
    packageId:localImageProcessingSelection.packageId,
    name:'Local Image Processing',
    version:localImageProcessingSelection.version,
    defaultEnabled:false,
    seedBuild:false,
    reuseActiveOnReenable:true,
    skipInterruptedStart:true,
    capabilities:[{id:'processing.local-image',state:'verified'}],
    cordisPlugin,
    isActive:()=>Boolean(current?.accepting&&enabled()),
    verifyStopped:()=>{if(lastStopError)throw lastStopError;},
  });

  return Object.freeze({
    registration,
    cordisPlugin,
    port,
    selection:():LocalImageProcessingPort|undefined=>enabled()?port:undefined,
    /** Graceful quiesce helper for controlled hot-replacement tests. */
    quiesce:async(reason:LocalImageStopReason='upgrade')=>{
      const activation=current;
      if(!activation)return;
      await stopActivation(activation,reason);
    },
  });
}
