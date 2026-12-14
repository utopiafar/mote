import {randomUUID} from 'node:crypto';
import type {AsyncLocalStorage} from 'node:async_hooks';
import type {FastifyInstance} from 'fastify';
import type {ContextReader} from '@mote/agent';
import type {QueryAgent} from '../query-agent.js';
import {DEPLOYMENT_MODEL_PROFILE_ID} from '@mote/shared/models';
import {modelsConfigDomain,type ConfigurationBootstrap} from '../config.js';
import type {ConfigService} from '../config-service.js';
import type {ConcurrencyGate} from '../concurrency.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {ExecutionEngine} from '../execution-engine.js';
import type {ExecutionSettings} from '../execution-settings.js';
import type {ServerResources} from '../server-resources.js';
import type {MaintenanceWorker} from '../maintenance.js';
import type {LifecycleSettings} from '../memory-lifecycle.js';
import type {ProviderAdmission} from '../provider-admission.js';
import type {ServerRouteRegistry} from '../foundation.js';
import type {ConfigurationPlatform} from '../plugins/configuration-platform.js';
import type {ModelAuthorizationHost} from '../model-authorization-host.js';
import {agentModelConnection} from '../model-authorization-host.js';
import {testModelConnection,type ModelAgentFactory,type ModelAgentIdentity} from '../model-agent.js';
import type {AgentRuntimeRegistryDependencies} from '../agent-runtime-registry.js';
import {createAgentRuntimeServices} from '../plugins/agent-runtime.js';
import type {PluginCliRuntimeHost} from '../plugins/cli-runtime-host.js';

export interface AgentAssemblyDependencies extends Omit<AgentRuntimeRegistryDependencies,'codex'|'archiveImagesEnabled'|'retainSnapshot'|'releaseSnapshot'|'agentStarted'|'recordTiming'|'agentGate'|'interactiveGate'> {
  readonly bootstrap:ConfigurationBootstrap;
  readonly resources:ServerResources;
  readonly diagnostics:ServerDiagnostics;
  readonly routes:ServerRouteRegistry;
  readonly configurationPlatform:Pick<ConfigurationPlatform,'bindModels'|'modelSettings'>;
  readonly configService:ConfigService;
  readonly runtimeSettings:ExecutionSettings;
  readonly agentGate:ConcurrencyGate;
  readonly llmGate:ConcurrencyGate;
  readonly interactiveGate:ConcurrencyGate;
  readonly interactiveModelGate:ConcurrencyGate;
  readonly providerAdmission:ProviderAdmission;
  readonly insightSettings:()=>LifecycleSettings['insights'];
  readonly maintenanceSnapshot:()=>ReturnType<MaintenanceWorker['snapshot']>|null;
  readonly delegatedSnapshot:()=>ReturnType<ExecutionEngine['poolSnapshot']>;
  readonly wakeMemory:()=>void;
  readonly reader:ContextReader;
  readonly modelAuthorizationHost:Pick<ModelAuthorizationHost,'manual'>;
  readonly queryAccounting:AsyncLocalStorage<{agentStarted:()=>void;modelQueued:()=>void;modelStarted:()=>void}>;
  readonly allowQueryImages:()=>boolean;
  readonly cliRuntimeHost?:PluginCliRuntimeHost;
  readonly agent?:QueryAgent;
}

export async function assembleAgent(dependencies:AgentAssemblyDependencies){
  const {bootstrap,resources,diagnostics}=dependencies;
  const services=createAgentRuntimeServices({
    bootstrap,diagnostics,
    agentGate:dependencies.agentGate,llmGate:dependencies.llmGate,interactiveGate:dependencies.interactiveGate,interactiveModelGate:dependencies.interactiveModelGate,
    onCloseError:()=>diagnostics.record('agent.failed',{category:'internal'},'error'),
    registry:{
      agentContext:dependencies.agentContext,createModelAgent:dependencies.createModelAgent,cliRuntimeHost:dependencies.cliRuntimeHost,authorization:dependencies.authorization,admission:dependencies.admission,
      runModelFor:dependencies.runModelFor,authorizeModelRequest:dependencies.authorizeModelRequest,assertPurpose:dependencies.assertPurpose,assertEvidence:dependencies.assertEvidence,assertEvidenceAsync:dependencies.assertEvidenceAsync,pinEvidence:dependencies.pinEvidence,
      modelContext:dependencies.modelContext,modelOperation:dependencies.modelOperation,archiveImagesEnabled:dependencies.allowQueryImages,
      agentStarted:()=>dependencies.queryAccounting.getStore()?.agentStarted(),
      toolStatistics:dependencies.toolStatistics,
      recordTiming:(input,timing)=>diagnostics.record('agent.fragment_timing',{jobId:input.traceContext?.jobId,batchId:input.traceContext?.batchId,unit:'agent_fragment',...timing},'info'),
    },
    routes:{
      modelSettings:()=>dependencies.configurationPlatform.modelSettings,configService:dependencies.configService,runtimeSettings:dependencies.runtimeSettings,
      insightSettings:dependencies.insightSettings,providerAdmission:dependencies.providerAdmission,
      maintenanceSnapshot:dependencies.maintenanceSnapshot,delegatedSnapshot:dependencies.delegatedSnapshot,wakeMemory:dependencies.wakeMemory,
    },
  });
  resources.defer(()=>services.close());
  services.prepare();
  const runtime=services.agent,factory:ModelAgentFactory=runtime.factory,codex=services.codex;
  let initialAgent=dependencies.agent?runtime.wrap(dependencies.agent,dependencies.configService.current(modelsConfigDomain).deployment,{kind:'profile',id:DEPLOYMENT_MODEL_PROFILE_ID}):undefined;
  await dependencies.configurationPlatform.bindModels({
    codex,
    ...(dependencies.cliRuntimeHost?{
      cliRuntimes:()=>dependencies.cliRuntimeHost!.listActive(),
      cliModels:instanceId=>dependencies.cliRuntimeHost!.listModels(instanceId),
    }:{}),
    prepare:async (_settings,profiles,defaultProfileId)=>{
      const initial=initialAgent;initialAgent=undefined;
      return runtime.prepareModels(profiles,dependencies.reader,{defaultProfileId,initialAgent:initial});
    },
    probe:settings=>testModelConnection(settings,async(selected,reader)=>{
      const id=randomUUID(),identity:ModelAgentIdentity={kind:'probe',id},candidate=await factory(selected,reader,undefined,identity),connection=agentModelConnection(identity,selected);
      return {...candidate,query:input=>dependencies.modelAuthorizationHost.manual('model-probe:'+id,[connection],signal=>candidate.query({...input,signal}),input.signal,'probe')};
    }),
  });
  services.start();
  dependencies.routes.add('mote.models',(app:FastifyInstance)=>services.routes(app));
  return Object.freeze({agent:runtime,factory,codex});
}
