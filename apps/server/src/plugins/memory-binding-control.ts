import type {ManifestContribution} from '@mote/plugin-api';
import type {PluginLifecycle,ServiceBinding,StopReason} from '@mote/plugin-api/contracts';
import type {HostPluginContext} from '@mote/plugin-host';
import type {MemoryBindingView,MemoryModuleBinding,MemoryPlanView} from '@mote/shared';
import {createMemoryControl,type MemoryControl} from '../memory-control.js';
import type {MemoryAutomation} from '../memory-automation.js';
import type {MemoryLifecycle} from '../memory-lifecycle.js';
import type {MemoryPipeline} from '../memory-pipeline.js';
import type {ExecutionEngine} from '../execution-engine.js';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import {centralServices,type MemoryBindingControl} from './central-contracts.js';

const builtinModules:MemoryModuleBinding[]=[['extract','Mote extraction'],['review','Mote independent review'],['integrate','Mote integration'],['repository','Mote repository'],['retrieval','Mote retrieval']].map(([stage,name])=>({stage:stage as MemoryModuleBinding['stage'],id:'mote.'+stage,name:name!,state:'verified'}));
const builtinPlan:MemoryPlanView={id:'mote.builtin',name:'Mote',mode:'modules',modules:builtinModules,capabilities:[],available:true,allowedActions:[]};

export function builtinMemoryBindingView(automation:Pick<MemoryAutomation,'view'>):MemoryBindingView {
  const admission=automation.view();
  return {
    revision:admission.revision,
    generation:1,
    mode:builtinPlan.mode,
    modules:builtinPlan.modules,
    activePlan:builtinPlan,
    plans:[builtinPlan],
    admission,
    allowedActions:['pause','resume','stop'],
  };
}

/** Owns the built-in Memory binding view and the local control projections that
 * pause/resume/stop consume on MemoryAutomation. */
export const memoryBindingControlContribution={
  id:'memory-binding-control',version:'1.0.0',surface:'data',runtime:'host',
  requires:[
    {kind:'host',id:'mote.vault-platform',version:'1.0.0'},
    {kind:'service',id:centralServices.memoryRecords.id,version:'1.0.0'},
    {kind:'service',id:centralServices.memoryAdmission.id,version:'1.0.0'},
  ],
  provides:[{kind:'service',id:centralServices.memoryBindingControl.id,apiVersion:centralServices.memoryBindingControl.apiVersion,cardinality:'single'}],
} as const satisfies ManifestContribution;
export const memoryBindingControlDeclaration={id:memoryBindingControlContribution.id,apiVersion:'1'} as const;
export const memoryBindingControlReplacement='hot' as const;

export interface MemoryBindingControlDependencies {
  readonly store:Pick<Store,'db'>;
  readonly automation:MemoryAutomation;
  readonly now?:()=>number;
}

export interface MemoryBindingControlRuntime {
  readonly executor:Pick<ExecutionEngine,'isActiveStep'|'deferLocalEffects'>;
  readonly pipeline:()=>Pick<MemoryPipeline,'cancel'>;
  readonly lifecycle:()=>Pick<MemoryLifecycle,'view'|'cancel'|'resumeAutomaticBacklog'|'revokeAutomaticRounds'|'automaticAdmission'>;
}

export interface MemoryBindingControlBindings {
  readonly bindings:ServiceBinding;
}

export interface MemoryBindingControlPlatform extends PluginLifecycle {
  readonly control:MemoryControl;
  readonly port:MemoryBindingControl;
  attach(runtime:MemoryBindingControlRuntime):void;
  accepting():boolean;
  close():Promise<void>;
}

const unavailable=()=>new StoreError('Memory binding control is unavailable',503);

export function createMemoryBindingControl(dependencies:MemoryBindingControlDependencies):MemoryBindingControlPlatform {
  let phase:'created'|'prepared'|'active'|'quiescing'|'stopped'='created';
  let runtime:MemoryBindingControlRuntime|undefined,control:MemoryControl|undefined,closing:Promise<void>|undefined;
  const accepting=()=>{
    if(phase==='created')return dependencies.automation.accepting();
    return phase==='active'&&dependencies.automation.accepting();
  };
  const close=()=>closing??=(async()=>{
    phase='stopped';
    if(control){
      if(dependencies.automation.onResume===control.resume)dependencies.automation.onResume=undefined;
      if(dependencies.automation.onStop===control.stop)dependencies.automation.onStop=undefined;
    }
    control=undefined;
  })().finally(()=>{closing=undefined;});
  const port:MemoryBindingControl=Object.freeze({
    view:()=>{
      if(phase==='created'||phase==='stopped')throw unavailable();
      return builtinMemoryBindingView(dependencies.automation);
    },
    accepting,
    pendingTail:()=>{
      if(!control||phase==='created'||phase==='stopped')throw unavailable();
      return control.pendingTail();
    },
  });
  const platform:MemoryBindingControlPlatform=Object.freeze({
    port,
    get control(){if(!control||phase==='created'||phase==='stopped')throw unavailable();return control;},
    accepting,
    attach(value:MemoryBindingControlRuntime){
      if(phase!=='created'||runtime)throw unavailable();
      runtime=value;
    },
    prepare(){
      if(phase!=='created'||!runtime)throw unavailable();
      dependencies.automation.retireLegacyBarrier();
      phase='prepared';
    },
    start(){
      if(phase!=='prepared'||!runtime)throw unavailable();
      const lifecycle=runtime.lifecycle();
      try{
        control=createMemoryControl({store:dependencies.store,pipeline:runtime.pipeline(),lifecycle,executor:runtime.executor,now:dependencies.now});
        dependencies.automation.onResume=control.resume;
        dependencies.automation.onStop=control.stop;
        dependencies.automation.counts=control.counts;
        lifecycle.automaticAdmission=id=>!['extraction','consolidation'].includes(id)||accepting();
        phase='active';
      }catch(error){
        phase='prepared';
        control=undefined;
        throw error;
      }
    },
    quiesce(_reason?:StopReason){if(phase==='active')phase='quiescing';},
    async stop(_reason?:StopReason){await close();},
    dispose:close,close,
  });
  return platform;
}
export type MemoryBindingControlService=ReturnType<typeof createMemoryBindingControl>;

export function createMemoryBindingControlFactory(platform:MemoryBindingControlPlatform,onStarted?:(bindings:MemoryBindingControlBindings)=>void){
  return (context:HostPluginContext):PluginLifecycle=>{
    context.scope.defer(()=>platform.close());
    return {
      prepare:platform.prepare,
      start(){
        platform.start();
        const bindings=context.provide(memoryBindingControlContribution.id,centralServices.memoryBindingControl,platform.port);
        onStarted?.({bindings});
      },
      quiesce:(reason:StopReason)=>platform.quiesce(reason),stop:(reason:StopReason)=>platform.stop(reason),dispose:platform.dispose,
    };
  };
}
