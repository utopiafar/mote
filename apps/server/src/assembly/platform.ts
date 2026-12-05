import {AsyncLocalStorage} from 'node:async_hooks';
import {dirname,join,resolve} from 'node:path';
import {AgentYieldError} from '@mote/agent';
import type {QueryInput} from '@mote/agent';
import {MOTE_PROTOCOL_RANGE,type FeatureInventory} from '@mote/shared';
import {serverConfigDomain,connectorsConfigDomain,diagnosticsConfigDomain,updatesConfigDomain} from '../config.js';
import type {Connections} from '../connections.js';
import {moteText} from '../i18n.js';
import type {ModelConnection} from '../background-model-authorization.js';
import type {ObservationIdentity,ObservationName} from '../execution-observability.js';
import type {ServerResources} from '../server-resources.js';
import type {ServerFoundation,ServerRouteRegistry} from '../foundation.js';
import {createAuthorizationPlatform} from '../plugins/authorization-platform.js';
import {createObservabilityPlatform} from '../plugins/observability-platform.js';
import {createExecutionPlatform} from '../plugins/execution-platform.js';
import {createBlockingMonitor} from '../blocking-monitor.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import {sendConditionalJson} from '../http-etag.js';
export {prepareUsageStatistics} from '../plugins/observability-platform.js';

export function prepareBlockingMonitor(resources:ServerResources,diagnostics:ServerDiagnostics){
  const monitor=createBlockingMonitor(sample=>diagnostics.record('event-loop.blocked',sample,'warn'));
  resources.beforeClose(monitor.close);
  return monitor;
}

export interface PlatformAssemblyDependencies {
  readonly readFeatureInventory:()=>FeatureInventory;
  readonly foundation:ServerFoundation;
  readonly routes:ServerRouteRegistry;
  readonly resources:ServerResources;
  readonly serverVersion:string;
  readonly availableModelConnections:()=>ModelConnection[];
  readonly connections?:Connections;
  /** Late-bound by the trusted root once the evidence authority exists; the
   * model gates only invoke it inside admitted work, never during assembly. */
  readonly assertModelEvidence:(input:QueryInput|undefined)=>void;
}

/** Authorization, observability and execution platform construction plus the
 * model admission/observation wiring. */
export async function assemblePlatform(dependencies:PlatformAssemblyDependencies){
  const {foundation,routes,resources}=dependencies;
  const facts=foundation.configurationBootstrap,service=foundation.configService,server=service.current(serverConfigDomain),logs=service.current(diagnosticsConfigDomain),updates=service.current(updatesConfigDomain);
  routes.add('mote.system',app=>{
    app.get('/api/health',async()=>({ok:true,version:dependencies.serverVersion,protocol:MOTE_PROTOCOL_RANGE}));
  });
  routes.add('mote.features',app=>{
    app.get('/api/features',async(request,reply)=>sendConditionalJson(request,reply,dependencies.readFeatureInventory()));
  });
  const vault=foundation.vault;
  const authorizationPlatform=createAuthorizationPlatform({ownerToken:facts.owner.token,connectorConfiguration:()=>service.current(connectorsConfigDomain),allowedOrigins:server.allowedOrigins},{
    vault,availableModelConnections:()=>dependencies.availableModelConnections(),...(dependencies.connections?{connections:dependencies.connections}:{}),
  });
  resources.defer(()=>authorizationPlatform.close());
  await authorizationPlatform.prepare();
  const modelAuthorization=authorizationPlatform.trusted().modelAuthorization;
  const runtimeSettings=foundation.configurationPlatform.runtimeSettings;
  const observabilityScope=foundation.hostScope;
  const observabilityPlatform=createObservabilityPlatform({
    logDirectory:logs.directory?resolve(facts.baseDir,logs.directory):join(facts.dataDir,'logs'),
    diagnostics:{...runtimeSettings.diagnostics(),maxBytes:logs.maxBytes,maxTotalBytes:logs.maxTotalBytes,retention:logs.retention,maxEntries:logs.maxEntries},
    update:{currentVersion:dependencies.serverVersion,profile:server.profile,runtime:server.runtime,profileHome:server.hostConfigFile?dirname(dirname(server.hostConfigFile)):undefined,repository:updates.repository,channel:updates.channel},
    eventLoopResolutionMs:20,
  },{usageForScope:consumer=>vault.usageForAssembly(foundation.hostScope,consumer)},observabilityScope);
  resources.defer(()=>observabilityPlatform.close());
  await observabilityPlatform.prepare();
  observabilityPlatform.start();
  const observabilityAssembly=observabilityPlatform.forAssembly(observabilityScope);
  const diagnostics=observabilityAssembly.diagnostics,executionObserver=observabilityAssembly.observer,eventLoop=observabilityAssembly.eventLoop,usageLedger=observabilityAssembly.usage,softwareUpdate=observabilityAssembly.softwareUpdate;
  const executionPlatform=createExecutionPlatform({vault,modelAuthorization,settings:runtimeSettings});
  resources.defer(()=>executionPlatform.stop('shutdown'));
  await executionPlatform.prepare();executionPlatform.start();
  const {executor,providerAdmission,agentGate,llmGate,interactiveGate,interactiveModelGate}=executionPlatform.trusted();
  const modelContext=new AsyncLocalStorage<QueryInput>();
  const modelOperation=new AsyncLocalStorage<string>();
  const queryAccounting=new AsyncLocalStorage<{agentStarted:()=>void;modelQueued:()=>void;modelStarted:()=>void}>();
  const assertModelPurpose=(_input?:QueryInput)=>{};
  const authorizeModelRequest=()=>{modelAuthorization.assertCurrent();assertModelPurpose(modelContext.getStore());dependencies.assertModelEvidence(modelContext.getStore());};
  const runModelFor=(settings:import('@mote/shared/models').ModelSettings,connection?:ModelConnection):NonNullable<import('@mote/agent').AgentOptions['runModel']>=>(task,signal)=>{
    const assertAuthority=connection?modelAuthorization.capture(connection):undefined;assertAuthority?.();
    signal?.throwIfAborted();assertModelPurpose(modelContext.getStore());providerAdmission.check(settings);
    const queuedAt=performance.now(),input=modelContext.getStore(),gate=input?.executionLane==='interactive'?interactiveModelGate:llmGate;input?.onTrace?.({type:'model.queued',stage:'model',payload:{...gate.snapshot(),unit:'harness_session',lane:input?.executionLane??'background'}});
    input?.onProgress?.({stage:'model',message:moteText('等待模型执行名额')});
    queryAccounting.getStore()?.modelQueued();
    return gate.run(async()=>{assertAuthority?.();providerAdmission.check(settings);dependencies.assertModelEvidence(input);input?.onProgress?.({stage:'model',message:moteText('模型处理中')});const admittedAt=performance.now(),lane=input?.executionLane??'background',queueWaitMs=admittedAt-queuedAt;input?.onTrace?.({type:'model.admitted',stage:'model',payload:{...gate.snapshot(),unit:'harness_session',lane,queueWaitMs}});let status:'completed'|'failed'|'yielded'='failed';
      try{queryAccounting.getStore()?.modelStarted();const result=await task();status='completed';return result;}
      catch(error){if(error instanceof AgentYieldError)status='yielded';throw error;}
      finally{diagnostics.record('agent.harness_timing',{jobId:input?.traceContext?.jobId,batchId:input?.traceContext?.batchId,lane,unit:'harness_session',queueWaitMs,durationMs:performance.now()-admittedAt,status},'info');}
    },signal??input?.signal,input?.traceContext?.operationId??modelOperation.getStore());
  };
  const observationIdentity=(input:QueryInput):ObservationIdentity=>({jobId:input.traceContext?.jobId,batchId:input.traceContext?.batchId,attempt:input.traceContext?.attempt,
    phase:input.traceContext?.phase==='coding-understanding'?'coding_understanding':input.traceContext?.phase==='review'?'review':'extract'});
  const observeMemory=<T>(input:QueryInput|undefined,name:ObservationName,work:()=>T):T=>input?.responseMode==='memory-extraction'?executionObserver.sync(name,observationIdentity(input),work):work();
  const observeMemoryAsync=<T>(input:QueryInput|undefined,name:ObservationName,work:()=>Promise<T>):Promise<T>=>input?.responseMode==='memory-extraction'?executionObserver.async(name,observationIdentity(input),work):work();
  executor.bindObserver(value=>executionObserver.lease(value),()=>executionObserver.enabled());
  return Object.freeze({authorizationPlatform,modelAuthorization,runtimeSettings,observabilityPlatform,observabilityScope,observabilityAssembly,diagnostics,executionObserver,eventLoop,usageLedger,softwareUpdate,executionPlatform,executor,providerAdmission,agentGate,llmGate,interactiveGate,interactiveModelGate,modelContext,modelOperation,queryAccounting,assertModelPurpose,authorizeModelRequest,runModelFor,observeMemory,observeMemoryAsync});
}
