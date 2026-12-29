import {randomUUID} from 'node:crypto';
import type {AsyncLocalStorage} from 'node:async_hooks';
import {AgentNotConfiguredError,createImportAgent,type AgentOptions,type ImportAgentInput,type ImportCapability} from '@mote/agent';
import {CHATGPT_PROVIDER,type ModelSettings} from '@mote/shared/models';
import type {ServerDiagnostics} from './diagnostics.js';
import type {AgentRuntimeRegistry} from './agent-runtime-registry.js';
import type {AdmittedUsageMeter} from './assembly/processing.js';
import type {BackgroundModelAuthorization,ModelConnection} from './background-model-authorization.js';
import {requestLocale} from './i18n.js';
import {prepareImportInput} from './import-runtime.js';
import type {ImportPreparation,ImportPreparationResult} from './imports.js';
import type {ModelSettingsStore} from './model-settings.js';
import {agentModelConnection} from './model-authorization-host.js';
import type {ProviderAdmission} from './provider-admission.js';
import type {PluginCliRuntimeHost} from './plugins/cli-runtime-host.js';
import {StoreError} from './evidence-store.js';

export type {ImportCapability};
export type ImportCapabilityFactory=(options:Omit<AgentOptions,'reader'>)=>ImportCapability;

export interface AgentImportHostDependencies {
  readonly agentContext?:AgentOptions['ctx'];
  readonly agent:Pick<AgentRuntimeRegistry,'configured'|'configuredFor'>;
  readonly modelSettings:Pick<ModelSettingsStore,'select'>;
  readonly modelAuthorization:Pick<BackgroundModelAuthorization,'capture'>;
  readonly authorizeModelRequest:NonNullable<AgentOptions['authorizeModelRequest']>;
  readonly runModelFor:(settings:ModelSettings,connection?:ModelConnection)=>NonNullable<AgentOptions['runModel']>;
  readonly codex:AgentOptions['codex'];
  readonly cliRuntimeHost?:Pick<PluginCliRuntimeHost,'resolve'>;
  readonly admittedUsage:AdmittedUsageMeter;
  readonly modelOperation:Pick<AsyncLocalStorage<string>,'run'>;
  readonly providerAdmission:Pick<ProviderAdmission,'run'>;
  readonly observeImport?:(workspace:string,event:unknown)=>void;
  readonly diagnostics?:Pick<ServerDiagnostics,'record'>;
  /** Trusted build adapter only; the product capability is never selected by input. */
  readonly capability?:ImportCapabilityFactory;
}

export interface AgentImportHost {
  prepare(input:ImportPreparation):Promise<ImportPreparationResult>;
  close():Promise<void>;
}

/** Host boundary for the writable import capability. A preparation runs under
 * the exact model-authorization lease captured at its start; every provider
 * send and the accepted result are fenced by that lease. The capability can
 * only write its private workspace and return a preview for Host validation. */
export function createAgentImportHost(dependencies:AgentImportHostDependencies):AgentImportHost {
  const createCapability=dependencies.capability??createImportAgent;
  const active=new Set<ImportCapability>(),pending=new Set<Promise<unknown>>();
  let closed=false,closing:Promise<void>|undefined;

  async function execute(input:ImportPreparation):Promise<ImportPreparationResult> {
    if(closed)throw new StoreError('Import host is closed',503);
    if(!dependencies.agent.configured)throw new AgentNotConfiguredError();
    const selected=dependencies.modelSettings.select('import');
    if(!dependencies.agent.configuredFor(selected.id))throw new AgentNotConfiguredError();
    const settings=selected.settings,connection=agentModelConnection({kind:'profile',id:selected.id},settings);
    const cliResolved=settings.protocol==='cli-plugin'
      ?(settings.pluginInstanceId?dependencies.cliRuntimeHost?.resolve(settings.pluginInstanceId):undefined)
      :undefined;
    if(settings.protocol==='cli-plugin'&&!cliResolved)throw new AgentNotConfiguredError();
    const binding=settings.provider===CHATGPT_PROVIDER.id?dependencies.codex?.chatgptSignal:cliResolved?.binding.signal;
    if(settings.provider===CHATGPT_PROVIDER.id&&!binding)throw new AgentNotConfiguredError();
    const effectiveSignal=binding&&input.signal?AbortSignal.any([binding,input.signal]):binding??input.signal;
    effectiveSignal?.throwIfAborted();
    const prepared=await prepareImportInput(input);
    if(closed)throw new StoreError('Import host is closed',503);
    const lease=dependencies.modelAuthorization.capture(connection);
    await lease();
    effectiveSignal?.throwIfAborted();
    const operationId=input.operationId??'import:'+randomUUID();
    const meter=dependencies.admittedUsage(settings.provider,settings.model,'document-import',{agentId:'document-import',moduleId:'imports',skillId:'document-import',operationId});
    let runtime:ImportCapability|undefined;
    const abort=()=>{void runtime?.close();};
    effectiveSignal?.addEventListener('abort',abort,{once:true});
    try{
      runtime=createCapability({...settings,...(dependencies.agentContext?{ctx:dependencies.agentContext}:{}),codex:dependencies.codex,...(cliResolved?{cliRuntime:cliResolved.binding}:{}),runModel:dependencies.runModelFor(settings,connection),
        authorizeModelRequest:async()=>{await lease();await dependencies.authorizeModelRequest();await lease();effectiveSignal?.throwIfAborted();}});
      active.add(runtime);
      const {signal:_signal,operationId:_operationId,...preparedRequest}=prepared;
      const request:ImportAgentInput={...preparedRequest,modelSessionId:operationId,
        onOpenCodeUsage:(usage,runId)=>dependencies.diagnostics?.record('agent.opencode_request_usage',{...usage,runId,operationId,operation:'import'})};
      const runImport=()=>dependencies.providerAdmission.run(settings,()=>runtime!.prepare({...request,language:requestLocale.getStore()??'zh-CN'},
        dependencies.observeImport?event=>dependencies.observeImport!(input.workspace,event):undefined,usage=>meter.update(usage)));
      const result=await meter.run(()=>dependencies.modelOperation.run(operationId,
        ()=>cliResolved?cliResolved.gate.run(runImport,effectiveSignal,operationId,'background'):runImport()));
      // A late preview from a cancelled or revoked preparation cannot become
      // the next Host-validated candidate.
      effectiveSignal?.throwIfAborted();await lease();await meter.completed();effectiveSignal?.throwIfAborted();
      return result;
    }catch(error){await meter.failed(error);throw error;}
    finally{
      effectiveSignal?.removeEventListener('abort',abort);
      try{await runtime?.close();}finally{if(runtime)active.delete(runtime);}
    }
  }

  return Object.freeze({
    prepare(input:ImportPreparation){const task=execute(input);pending.add(task);void task.finally(()=>pending.delete(task)).catch(()=>{});return task;},
    close(){return closing??=(async()=>{
      closed=true;
      const cleanup=await Promise.allSettled([...active].map(runtime=>runtime.close()));
      await Promise.allSettled([...pending]);
      if(cleanup.some(result=>result.status==='rejected'))throw new AggregateError(cleanup.flatMap(result=>result.status==='rejected'?[result.reason]:[]),'Import host cleanup failed');
    })();},
  });
}
