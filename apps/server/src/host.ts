import {InsightSchedule} from './insight-runs.js';
import {isAbsentSource} from './sources.js';
import {canonicalIngestEnvelopeSchema} from '@mote/shared';
import {assertQueryAuthority,withQueryAuthority} from './query-authority.js';
import {AssistantMatters} from './assistant-matters.js';
import {createProcessingPackageHost} from './plugins/service-plugin-loader.js';
import {AssistantWorkbench} from './assistant-workbench.js';
import {registerAssistantMatterRoutes} from './assistant-matter-routes.js';
import {AssistantCards} from './assistant-cards.js';
import {AssistantFollowup} from './assistant-followup.js';
import {ContextRecallService} from './context-recall.js';
import {OwnerIdentityService,registerOwnerIdentityRoutes} from './owner-identity.js';
import {IDENTITY_REPROCESS_CANDIDATES_PER_BATCH,IDENTITY_REPROCESS_ORIGIN_PREFIX,scanIdentityReprocessCandidates} from './owner-identity-reprocess.js';
import {registerContextAnnotationRoutes} from './context-annotations.js';
import {schedulePeriodicTask} from './periodic-poller.js';
import {resolveDefaultTimeZone} from './timezone-resolution.js';
import {registerHotwordRoutes} from './hotwords.js';
import {registerVoiceprintRoutes} from './voiceprints.js';
import {registerRefinementRoutes} from './transcript-refinement.js';
import {registerAuxiliaryAsrRoutes} from './plugins/auxiliary-asr.js';
import {createSyncIngress} from './plugins/sync-ingress.js';
import {registerCalibrationSampleRoutes} from './calibration-samples.js';
import {queryModelBudget} from './query-model-budget.js';
import {moteAgentPlugin} from '@mote/agent';
import {AmbientContextResolver,withAmbientContextReader} from './ambient-context.js';
import {AssistantOnboarding} from './assistant-onboarding.js';
import {AssistantCommitments} from './assistant-commitments.js';
import {assertSourceContextDependencies} from './source-context-lineage.js';
import {BatchProcessing} from './batch-processing.js';
import {AssistantChangeFeed} from './assistant-change-feed.js';
import {createModelEvidenceAuthority} from './model-evidence-authority.js';
import {conversationHistoryReader} from './conversation-history.js';
import type {QueryAgent} from './query-agent.js';
import {AssistantDrafts} from './assistant-drafts.js';
import {AssistantTasks} from './assistant-tasks.js';
import {AssistantRoutines} from './assistant-routines.js';
import {ServerResources} from './server-resources.js';
import {createServerFoundation,DEFAULT_FEATURE_ORDER,ServerRouteRegistry} from './foundation.js';
import {featureInventory} from './feature-inventory.js';
import {assemblePlatform,prepareUsageStatistics} from './assembly/platform.js';
import {assembleSources,prepareDevicesDomain,prepareSourceFeatureRoutes} from './assembly/sources.js';
import {assembleMaterials,prepareMaterials} from './assembly/materials.js';
import {assembleMedia,assemblePerception,assembleProcessing,assembleLocalImages,type MediaAssemblyDependencies} from './assembly/processing.js';
import {memoryInputs,memoryRuntime} from './assembly/memory.js';
import {assembleAgent} from './assembly/agent.js';
import {prepareConversations,prepareQueryRuntime,prepareQueryRuns} from './assembly/query.js';
import {workInputs,prepareAssistantGoalAndIdeaRoutes,prepareWorkDomains} from './assembly/work.js';
import {assembleImports} from './assembly/imports.js';
import {assembleConnectors} from './assembly/connectors.js';
import type {ConnectorManifest} from './connectors/registry.js';
import {createServerLifecycle,installServerLifecycleHooks} from './assembly/lifecycle.js';
import {createC10Integration} from './plugins/c10-integration.js';
import type {ProcessingConfiguration} from './processing-configuration.js';
import {BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS,modelConnection,type ModelConnection} from './background-model-authorization.js';
import {agentModelConnection,captureModelIdentity} from './model-authorization-host.js';
import {MODEL_FEATURES,DEFAULT_MODEL_MAX_TOKENS,modelProvider} from '@mote/shared/models';
import {CODING_DIALOGUE_SCHEMA_VERSION,formatEvidenceRef} from '@mote/shared';
import {imageOutput} from './evidence-image.js';
import type {Context,Plugin} from '@deepseek-ai/cordis';
import cors from '@fastify/cors';
import staticFiles from '@fastify/static';
import { type ContextReader,type QueryInput } from '@mote/agent';
import { ProviderFailure,type CaptureRecord,type QueryResult } from '@mote/shared';
import { negotiateLocale } from '@mote/shared/i18n';
import Fastify,{ type FastifyInstance,type FastifyReply,type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { performance, type EventLoopUtilization } from 'node:perf_hooks';
import {isDeepStrictEqual,promisify} from 'node:util';
import {brotliCompress,gzip,zstdCompress,constants as zlibConstants} from 'node:zlib';
import { existsSync,readFileSync } from 'node:fs';
import { join,relative,sep } from 'node:path';
import { z } from 'zod';
import {installAgentReadTools} from './plugins/agent-read-tools.js';
import { repositoryRoot,serverConfigDomain,modelsConfigDomain,pluginsConfigDomain,connectorsConfigDomain,processingConfigDomain,executionConfigDomain,diagnosticsConfigDomain,actionsConfigDomain,notificationsConfigDomain,uiConfigDomain,assistantConfigDomain } from './config.js';
import type {ConfigurationPlatformOptions} from './config.js';
import { ConfigService,ConfigServiceError } from './config-service.js';
import { ConnectionError,Connections,type ConnectionCredential } from './connections.js';
import type {RequestAuthority} from './plugins/central-contracts.js';
import { resolveDependencies } from './conversation-lineage.js';
import { safeError } from './diagnostics.js';
import { EvidenceExposurePolicy } from './evidence-exposure.js';
import {sourceScopedReader} from './query-source-scope.js';
import type {QueryScope as ReaderQueryScope} from './query-scope.js';
import {withinEvidenceScope} from './evidence-reader.js';
import { ExecutionFailure } from './execution-engine.js';
import {retainFailureContext} from './execution-failures.js';
import {executionSettingsObjectSchema,executionSettingsSchema,diagnosticsSettingsSchema,type ExecutionSettingsValue,type DiagnosticsSettingsValue} from './execution-settings.js';
import {FeatureRoutes,installFeatureRoutes} from './features/index.js';
import type { TranscriptionProvider } from './file-processing.js';
import {fileOriginalRawRef } from './file-raw-reader.js';
import { registerFileRoutes } from './file-routes.js';
import { moteText,requestLocale } from './i18n.js';
import type { ImportPreparation,ImportPreparationResult } from './imports.js';
import { INGRESS_PROTOCOL_VERSION,collectorIngressWrite } from './ingress.js';
import {installCaptureMemoryIntake} from './capture-memory-intake.js';
import type {LifecycleExtension,LifecycleSettings } from './memory-lifecycle.js';
import type {WorkingMemory} from './working-memory.js';
import {createPluginControlPlatform,pluginControlContribution,pluginControlDeclaration} from './plugin-center.js';
import {createBundledConnectorPlugins} from './bundled-connectors.js';
import {GitHubPluginReleases,type OfficialPluginCatalogEntry} from './plugin-release.js';
import {OutboundExportHost} from './plugins/outbound-export-host.js';
import {CliRuntimeHost} from './plugins/cli-runtime-host.js';
import {DeveloperAccessError,DeveloperAccessHost} from './developer-access.js';
import {developerAccessFeature} from './features/developer-access.js';
import {registerPluginControlHttp} from './plugins/plugin-control-http.js';
import {resolvePluginSecretReference} from './plugins/secret-reference.js';
import {storageSummary} from './storage-reads.js';
import {responseReadFences} from './response-read-fences.js';
import {shutdownVectorWorkerPool} from './vector-work.js';
import {InsightAutoAnalyzer} from './plugins/insight-auto-analyzer.js';
import {installEarlyCordisHostServices,installInsightCordisHostServices} from './plugins/cordis-services.js';
import {type ProjectionScope,ACTIONS_REVISION,CLIMATE_MAP_REVISION,PLUGIN_BUILDS_REVISION} from './projection-revisions.js';
import {createClimateMapHostPlugin} from './plugins/climate-map/index.js';
import {createBrowsingFootprintHostPlugin} from './plugins/browsing-footprint/index.js';
import {createSpendingLedgerHostPlugin} from './plugins/spending-ledger/index.js';
import {createAgentViewHostPlugin} from './plugins/agent-view-routes.js';
import {createLifePulseHostPlugin} from './plugins/life-pulse/index.js';
import {createTimeAllocationHostPlugin} from './plugins/time-allocation/index.js';
import {FactStreamReader} from './fact-stream.js';
import type { ModelAgentFactory } from './model-agent.js';
import { ModelCatalogError } from './model-catalog.js';
import { modelConfiguration } from './model-configuration.js';
import { ModelSettingsError } from './model-settings.js';
import { linkOperationParent } from './operation-projection.js';
import { MAX_RAW_READ_BYTES } from './raw-reader.js';
import { semanticProcessor, type SemanticValidationFailureEvent } from './semantic-extraction.js';
import { conversationUnderstandingProcessor } from './conversation-understanding.js';
import { EvidenceStore as Store,StoreError } from './evidence-store.js';
import {connectionsFeature} from './features/connections.js';
import {mediaModelsFeature,mediaPreparationFeature} from './features/media.js';
import {AssistantNotifications} from './assistant-notifications.js';
import type {NotificationSettings} from './notification-configuration.js';
import {parseCaptureBundle} from './plugins/capture-intake.js';
import { UsageLedger } from './usage.js';

export type {QueryAgent} from './query-agent.js';
const serverVersion=(JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')) as {version:string}).version;
type ApiEncoding='zstd'|'br'|'gzip';
const API_COMPRESS_MIN_BYTES=1024;
const COMPRESSIBLE_API_TYPE=/^(?:text\/|application\/(?:json|javascript|xml|x-ndjson)\b|image\/svg\+xml\b|application\/[^;]+\+(?:json|xml)\b)/i;
const zstdCompressAsync=typeof zstdCompress==='function'?promisify(zstdCompress):undefined;
const brotliCompressAsync=promisify(brotliCompress);
const gzipCompressAsync=promisify(gzip);
const supportedApiEncodings:readonly ApiEncoding[]=zstdCompressAsync?['zstd','br','gzip']:['br','gzip'];
function negotiateApiEncoding(header:string|string[]|undefined):ApiEncoding|undefined{
  const raw=Array.isArray(header)?header.join(','):header;
  if(!raw)return undefined;
  const explicit=new Map<string,number>();
  let wildcard:number|undefined;
  for(const part of raw.split(',')){
    const [token,...params]=part.trim().split(';');
    const coding=token.trim().toLowerCase();
    if(!coding)continue;
    let q=1;
    for(const param of params){
      const [key,value]=param.trim().split('=');
      if(key?.trim().toLowerCase()==='q'){
        const parsed=Number(value);
        q=Number.isFinite(parsed)&&parsed>=0&&parsed<=1?parsed:-1;
      }
    }
    if(q<0)continue;
    if(coding==='*')wildcard=q;
    else explicit.set(coding,Math.max(explicit.get(coding)??-1,q));
  }
  let best:ApiEncoding|undefined,bestQ=0;
  for(const coding of supportedApiEncodings){
    const q=explicit.has(coding)?explicit.get(coding)!:(wildcard??0);
    if(q>bestQ){bestQ=q;best=coding;}
  }
  return best;
}
function appendVaryHeader(reply:FastifyReply,field:string){
  const current=reply.getHeader('vary');
  const existing=(Array.isArray(current)?current.join(','):String(current??'')).split(',').map(value=>value.trim()).filter(Boolean);
  if(!existing.some(value=>value.toLowerCase()===field.toLowerCase()))reply.header('Vary',[...existing,field].join(', '));
}
async function compressApiBuffer(raw:Buffer,encoding:ApiEncoding):Promise<Buffer>{
  if(encoding==='zstd'&&zstdCompressAsync)return zstdCompressAsync(raw,{params:{[zlibConstants.ZSTD_c_compressionLevel]:3}});
  if(encoding==='br')return brotliCompressAsync(raw,{params:{[zlibConstants.BROTLI_PARAM_QUALITY]:4,[zlibConstants.BROTLI_PARAM_MODE]:zlibConstants.BROTLI_MODE_TEXT}});
  return gzipCompressAsync(raw,{level:6});
}
export type HostDependencies={databaseUrl?:string;configService?:ConfigService;webRoot?:string;officialCatalog?:readonly OfficialPluginCatalogEntry[];connectorTesting?:import('./connectors/index.js').ConnectorTestDependencies;connectorManifests?:readonly ConnectorManifest[];processingPlugins?:readonly Plugin[];semanticContextTime?:()=>string;backgroundWorker?:boolean;deferBackgroundStart?:boolean;memoryExecutionScope?:'extraction-review';defaultMemoryReviewMode?:'direct'|'independent';memoryExtensions?:LifecycleExtension[];store?:Store;agent?:QueryAgent;connections?:Connections;createModelAgent?:ModelAgentFactory;transcriptionProvider?:TranscriptionProvider;prepareMediaRuntime?:MediaAssemblyDependencies['prepareMediaRuntime'];prepareImport?:(input:ImportPreparation)=>Promise<ImportPreparationResult>;observeImport?:(workspace:string,event:unknown)=>void};
export async function buildHost(configuration:ConfigurationPlatformOptions,dependencies?:HostDependencies) {
  const resources=new ServerResources();
  let startupApp:FastifyInstance|undefined;
  try{
  const app=Fastify({logger:false,genReqId:()=>randomUUID(),requestIdHeader:false,bodyLimit:12*1024*1024,requestTimeout:180000,
    routerOptions:{
      // Source IDs allow 128 characters; composite activity IDs allow 512.
      // Keep a finite routing bound above those per-endpoint business limits.
      maxParamLength:1024,
      onMaxParamLength:(_path,req,res)=>{
        const requestId=randomUUID(),locale=negotiateLocale(req.headers['accept-language'],'zh-CN');
        diagnostics.record('request.failed',{requestId,route:'unknown',category:'validation',statusCode:414},'warn');
        res.writeHead(414,{'Content-Type':'application/json; charset=utf-8','Content-Language':locale,'Vary':'Accept-Language','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Request-Id':requestId});
        requestLocale.run(locale,()=>res.end(JSON.stringify({error:'request_path_too_long',message:moteText("请求路径过长，检查链接。"),requestId})));
      },
    },
    frameworkErrors:(_error,_req,reply)=>{const requestId=randomUUID();diagnostics.record('request.failed',{requestId,route:'unknown',category:'validation',statusCode:400},'warn');(reply as FastifyReply).header('X-Request-Id',requestId).code(400).send({error:'validation',message:moteText("请求格式无效。"),requestId});}});
  startupApp=app;
  const web=dependencies?.webRoot??join(repositoryRoot,'apps/web/dist');
  const hasWeb=existsSync(web);
  if(hasWeb) {
    // Enumerate the built assets before host services can resume persisted work.
    // This registration awaits filesystem callbacks under Fastify's plugin deadline.
    // A catch-all static route masks rejected API parameters as missing files.
    await app.register(staticFiles,{root:web,prefix:'/',wildcard:false,preCompressed:true,
      setHeaders:(reply,path)=>{if(relative(web,path).startsWith(`assets${sep}`))reply.header('Cache-Control','public, max-age=31536000, immutable');}});
  }
  const foundation=await createServerFoundation({configuration,databaseUrl:dependencies?.databaseUrl,...(dependencies?.configService?{configService:dependencies.configService}:{}),...(dependencies?.store?{store:dependencies.store}:{}),...(dependencies?.backgroundWorker!==undefined?{backgroundWorker:dependencies.backgroundWorker}:{})});
  resources.defer(()=>foundation.close());
  const routes=new ServerRouteRegistry();
  const configService=foundation.configService,configurationPlatform=foundation.configurationPlatform,store=foundation.store,facts=foundation.configurationBootstrap,invalidation=store.invalidation;
  // Cordis registration and disposal are synchronous. Join their publications
  // at startup, before owner reads, and before releasing the vault.
  const publications=new Set<Promise<void>>();
  const failedPublications=new Set<()=>Promise<void>>();
  const publish=(work:()=>Promise<void>)=>{
    const pending=invalidation.committed(work).catch(()=>{failedPublications.add(work);}).finally(()=>publications.delete(pending));
    publications.add(pending);
  };
  const flushPublications=async()=>{
    while(publications.size)await Promise.all(publications);
    // These notifications only advance revision counters. A transient
    // database failure must not permanently disable the host.
    for(const retry of failedPublications){
      await retry();
      failedPublications.delete(retry);
    }
  };
  resources.defer(flushPublications);
  app.addHook('onReady',flushPublications);
  app.addHook('preHandler',flushPublications);
  const pagePins=()=>JSON.stringify(configService.current(uiConfigDomain).pinnedPages);
  const actionPolicy=()=>JSON.stringify(configService.current(actionsConfigDomain));
  let pinned=pagePins(),policy=actionPolicy();
  resources.defer(configService.onChange(async()=>{
    const next=pagePins(),nextPolicy=actionPolicy();
    const scopes:ProjectionScope[]=[];
    if(next!==pinned)scopes.push(PLUGIN_BUILDS_REVISION);
    if(nextPolicy!==policy)scopes.push(ACTIONS_REVISION);
    await invalidation.bumpAuthority('config',...scopes);
    pinned=next;policy=nextPolicy;
  }));
  const config=configService.current(serverConfigDomain),embedding=configService.current(modelsConfigDomain).embedding;
  const readFeatureInventory=()=>{
    const snapshot=foundation.pluginHost.snapshot();
    return featureInventory(
      {...snapshot,contributions:snapshot.contributions.filter(item=>item.identity.contributionId===pluginControlDeclaration.id)},
      [{...pluginControlContribution,featureVersion:pluginControlContribution.version},...featureRoutes.contributions(),...agentFeatures.contributions(),...connectors.contributions()],
    );
  };
  // Explicit late-bound seams shared across cyclic assembly stages; each slot
  // starts with a safe default and is assigned once its owning stage runs.
  const late:{
    availableModelConnections:()=>ModelConnection[];
    additionalModelConnections:()=>ModelConnection[];
    catalogChangesEnabled:boolean;
    historyBeforeSeq?:(workId:string)=>number|undefined;
    assistantTasks?:AssistantTasks;
    assistantRoutines?:AssistantRoutines;
    assistantFollowup?:AssistantFollowup;
    assistantOnboarding?:AssistantOnboarding;
    ambientContext?:AmbientContextResolver;
    tickAssistantFollowup:()=>void;
    playbackAuthorization:(req:FastifyRequest)=>Promise<boolean>;
  }={
    availableModelConnections:()=>[],
    additionalModelConnections:()=>[],
    catalogChangesEnabled:false,
    tickAssistantFollowup:()=>{},
    playbackAuthorization:async()=>false,
  };
  const availableModelConnections=()=>late.availableModelConnections();
  const {authorizationPlatform,modelAuthorization,runtimeSettings,observabilityPlatform,observabilityScope,observabilityAssembly,diagnostics,eventLoop,usageLedger,softwareUpdate,executionPlatform,executor,providerAdmission,llmGate,modelContext,modelOperation,queryAccounting,assertModelPurpose,authorizeModelRequest,runModelFor}=await assemblePlatform({
    readFeatureInventory,
    foundation,routes,resources,serverVersion,
    availableModelConnections:()=>late.availableModelConnections(),connections:dependencies?.connections,
    assertModelEvidence:input=>assertModelEvidence(input)});
  const startDispatch=executor.deferStartupDispatch();
  const {memoryStrategies,memoryRecipeSettings,memoryIntegrationSettings,memoryAutomation,memoryBindingControl,openRecords,topics}=await memoryInputs({store,configService,resources});
  resources.defer(memoryStrategies.onChange(()=>publish(async()=>{await invalidation.bumpAuthority('memory-strategies');})));
  const {materials,materialMemoryWork}=await prepareMaterials({store,resources,memoryRecipeSettings,newInputAdmission:()=>memoryBindingControl.accepting(),invalidation});
  let backendContext!:Context;
  const backend=foundation.pluginHost.context.plugin((context:Context)=>{backendContext=context;});
  resources.defer(()=>backend.dispose());
  await backend;
  await backendContext.plugin(moteAgentPlugin);
  const {sourcePipelines,sources,sourceControl,sourceIdentity,c10Authorization,capturePort,captureC04,filesPlatform,files,fileEvidence,fileRawReader,captureIntake,ingress,notesSource,modelAuthorizationHost,filesPlayback}=await assembleSources({foundation,routes,store,materials,materialMemoryWork,executionPlatform,authorizationPlatform,diagnostics,resources});
  const {mediaAssets,mediaPreparation,media}=await assembleMedia({bootstrap:facts,store,configService,resources,backgroundWorker:dependencies?.backgroundWorker,prepareMediaRuntime:dependencies?.prepareMediaRuntime});
  const admittedUsage=(...args:Parameters<UsageLedger['start']>)=>{
    let agentStarted=false,modelQueued=false,meter:ReturnType<typeof observabilityAssembly.admittedUsage>|undefined;
    const start=()=>meter??=observabilityAssembly.admittedUsage(...args);
    const accounting={agentStarted:()=>{agentStarted=true;},modelQueued:()=>{modelQueued=true;},modelStarted:()=>{
      agentStarted=true;
      start().modelStarted();
    }};
    return {
      run:<T>(task:()=>Promise<T>)=>queryAccounting.run(accounting,task),
      update:(tokens:import('@mote/shared').TokenUsage)=>{const current=start();current.modelStarted();current.update(tokens);},
      completed:()=>{const current=start();current.modelStarted();return current.complete();},
      failed:(error:unknown)=>{
        const admissionWait=error instanceof ProviderFailure&&error.details.admissionWaiting===true;
        if(agentStarted&&!modelQueued&&!admissionWait){const current=start();current.modelStarted();}
        // Preserve issued calls and partial samples, but create no receipt for
        // a host refusal or queue cancellation before the first actual model
        // operation. Agents without a host model gate retain fallback accounting.
        return meter?.fail();
      },
    };
  };
  const memories=openRecords(materials,files);
  const {indexer,materialOrganizer,contextTrees,evidenceReader,sourceContexts,createMaterialWorkPage,setMaterialConsumerTick}=await assembleMaterials({backgroundWorker:dependencies?.backgroundWorker,routes,store,embedding,diagnostics,executor,usageLedger,modelContext,modelAuthorization,modelAuthorizationHost,materials,materialMemoryWork,backendContext,resources,sources,notesSource,sourcePipelines,files,fileEvidence,memoryRecords:memories,disableCatalogChanges:()=>{late.catalogChangesEnabled=false;}});
  const allEvidence=(ids:string[])=>evidenceReader.evidence(ids.map(id=>formatEvidenceRef('capture',id)));
  const {conversations}=await prepareConversations({store,routes,modelAuthorizationHost});
  const usageStatistics=await prepareUsageStatistics(store);
  resources.defer(()=>usageStatistics.recorder.drain());
  const assistantDrafts=new AssistantDrafts(conversations);
  const assistantMatters=new AssistantMatters(store);
  const assistantCards=new AssistantCards(store,evidenceReader,undefined,{
    timing:(id,scope,notification)=>late.assistantRoutines!.reminderTiming(id,scope,notification),
    feedback:(id,scope,stop,write)=>late.assistantRoutines!.withReminderFeedback(id,scope,stop,write),
  });
  const assistantCommitments=new AssistantCommitments(store,evidenceReader);
  evidenceReader.memoryCategoryMembers=async()=>{
    const personIds=new Set<string>(),matterEvidenceIds=new Set<string>();
    let cursor:string|undefined;
    do{
      const page=await assistantCommitments.page({scope:{kind:'all'},limit:100,...(cursor?{cursor}:{})});
      for(const item of page.items){
        if(item.personMemoryId)personIds.add(item.personMemoryId);
        if(item.matterId)for(const id of item.evidenceDependencies.ids)matterEvidenceIds.add(id);
      }
      cursor=page.nextCursor??undefined;
    }while(cursor);
    return {personIds,matterEvidenceIds};
  };
  const pluginControl=createPluginControlPlatform({store,executor,host:foundation.pluginHost,controlForScope:foundation.pluginStorage.controlForScope,releases:new GitHubPluginReleases(join(facts.dataDir,'plugins','packages'),undefined,undefined,dependencies?.officialCatalog)});
  const pluginControlHandle=await foundation.pluginHost.install({
    identity:{host:foundation.pluginHost.identity,packageId:'mote.plugin-control',installationId:'build:plugin-control@1.0.0',instanceId:'control',activationId:randomUUID()},
    contributions:[pluginControlDeclaration],factory:pluginControl.factory,
  });
  const pluginCenter=pluginControl.assembly;
  // Outbound packages never write through their own code. This host owns the
  // cursor, sandbox, sensitive-source filter and hand-edit conflict ledger.
  pluginCenter.outboundHost=new OutboundExportHost({materials,repoRoot:repositoryRoot,dataDir:facts.dataDir});
  const earlyCordisServices=await installEarlyCordisHostServices(backendContext,{outboundHost:pluginCenter.outboundHost});
  const cliRuntimeHost=new CliRuntimeHost(backendContext);
  pluginCenter.cliRuntimeHost=cliRuntimeHost;
  pluginCenter.agentContext=backendContext;
  await pluginCenter.resumeOutboundInstances();
  await pluginCenter.resumeCliRuntimeInstances();
  resources.beforeClose(()=>pluginControlHandle.close('shutdown'));
  // Binding control is prepared by memoryRuntime below, but its disposer keeps
  // its original slot: released after active queries, connectors and the agent.
  resources.defer(()=>memoryBindingControl.close());
  const archivedFiles=foundation.vault.archivedFiles;
  const connections=authorizationPlatform.trusted().connections!;
  // Host surface for AI access, not an installable package. Material publication
  // writes the stable event journal inside its transaction; delivery is separate.
  const developerAccess=new DeveloperAccessHost({store,connections});
  await developerAccess.init();
  materials.onPublished=event=>developerAccess.recordPublication(event);
  resources.defer(()=>developerAccess.close());
  const pins=new WeakMap<FastifyRequest,RequestAuthority>();
  let liveRequestPins=0;
  const bindRequestPin=(req:FastifyRequest)=>authorizationPlatform.bindRequest({authorization:req.headers.authorization,method:req.method,route:req.routeOptions.url??'unknown',params:req.params as {id?:string},origin:req.headers.origin});
  // A client that disconnects before the response finishes never reaches
  // onResponse, and its request pin is a strong entry. Release idempotently from
  // response completion and from a premature socket close.
  const releaseRequestPin=(req:FastifyRequest)=>{const pin=pins.get(req);if(!pin)return;pins.delete(req);liveRequestPins--;authorizationPlatform.releaseRequest(pin);};
  const assignRequestPin=(req:FastifyRequest,reply:FastifyReply)=>{
    const pin=bindRequestPin(req);
    pins.set(req,pin);liveRequestPins++;reply.raw.once('close',()=>releaseRequestPin(req));
    // The revision stream hijacks the response. End it when this particular
    // session expires or is revoked, so no later events reach the old client.
    if(req.routeOptions.url==='/api/events')authorizationPlatform.requestSignal(pin).addEventListener('abort',()=>{
      if(!reply.raw.destroyed&&!reply.raw.writableEnded)reply.raw.end();
    },{once:true});
  };
  const identities=new WeakMap<FastifyRequest,ConnectionCredential>();
  const connectionIdentity=(req:FastifyRequest)=>identities.get(req);
  // Device metadata does not narrow a human client's owner permissions.
  const credential=(req:FastifyRequest)=>{const c=connectionIdentity(req);return c&&!connections.isOwner(c)?c:undefined;};
  const assertRequestActive=(req:FastifyRequest)=>{const c=connectionIdentity(req);if(c)connections.assertActive(c);};
  const sourceOwner=async(req:FastifyRequest,id:string)=>{
    const pin=pins.get(req);
    if(pin)authorizationPlatform.requests.assertCurrent(pin);
    assertRequestActive(req);
    const c=credential(req);if(c)await connections.assertOwnSource(c,id);
    assertRequestActive(req);
  };
  const notesCapture={authority:captureC04,route:{request:(request:FastifyRequest)=>pins.get(request)},intake:captureIntake.ports.captureIntake};
  prepareDevicesDomain({foundation,routes,resources,store,files,reader:evidenceReader,diagnostics,notesCapture});
  const syncIngress=createSyncIngress({diagnostics,serverVersion},{
    changeCursor:()=>store.changeCursor(),deferLayoutOutputs:()=>store.deferLayoutOutputs(),assets:store.assets,sources,
  });
  resources.defer(()=>syncIngress.close());
  await syncIngress.prepare();
  syncIngress.bindAuthorization(captureC04);
  syncIngress.start();
  const {ownerQuestions}=workInputs({store,routes,resources,credential,modelAuthorization:modelAuthorizationHost,availableModelConnections:()=>late.availableModelConnections(),invalidation});
  routes.add('mote.models',(app:FastifyInstance)=>authorizationPlatform.modelAuthorizationRoutes(app,{credential}));
  const context=(records:CaptureRecord[])=>evidenceReader.context(records);
  const modelEvidenceAuthority=createModelEvidenceAuthority({resolveLineage:value=>resolveDependencies(store,value),
    reader:evidenceReader,conversations,sourceContexts,
    authorization:modelAuthorization,host:modelAuthorizationHost,readEvidence:ids=>memories.readEvidence(ids)});
  const {pinProcessingEvidence}=modelEvidenceAuthority;
  const assertModelEvidence=(input:QueryInput|undefined)=>modelEvidenceAuthority.assert(input);
  const assertModelEvidenceAsync=(input:QueryInput)=>modelEvidenceAuthority.assertAsync(input);
  // Owner inspection and external read-only clients do not send to our model.
  // The same reader enforces model disclosure scope inside an admitted model run.
  const readingForModel=()=>Boolean(modelContext.getStore()||modelAuthorization.currentId);
  const querySources=()=>{
    const ids=(modelContext.getStore() as ReaderQueryScope|undefined)?.sourceIds;
    return ids===undefined?undefined:modelEvidenceAuthority.selectedQuerySources(ids);
  };
  const queryExposure=new EvidenceExposurePolicy([],async context=>{
      const selected=await querySources();
      return (selected===undefined||selected.includes(context.sourceId??''))&&(!readingForModel()||await modelAuthorization.allowsDisclosure({sourceId:context.sourceId??'device:'+context.deviceId}));
  });
  const evidenceAgentReader=evidenceReader.agent({diagnostics,allowQueryImages:()=>perception.settings().allowQueryImages,
    exposurePolicy:queryExposure,
    materialWorkPage:createMaterialWorkPage(queryExposure),
    assertSources:async ids=>{
      if(!readingForModel())return;
      // Even an empty page must respect the declarations and original
      // deliveries pinned by earlier calls in this query.
      await assertQueryAuthority();
      await modelAuthorization.assertDisclosure(ids.map(sourceId=>({sourceId})));
    },
    assertEvidence:ids=>{if(readingForModel())return modelAuthorizationHost.assertEvidence(ids);},
    currentOperation:()=>modelContext.getStore()?.responseMode==='memory-extraction'?'memory':'query',
    currentContextTime:()=>modelContext.getStore()?.contextTime,
    currentOwnerChat:()=>modelEvidenceAuthority.ownerChatMemoryScope(modelContext.getStore())!==undefined,
    currentGrantContext:()=>modelContext.getStore(),currentProcessingEvidence:()=>modelContext.getStore()?.processingEvidence,currentMaterialInputs:()=>modelContext.getStore()?.processingMaterialInputs});
  const historyRead=conversationHistoryReader({store,conversations,current:()=>modelContext.getStore(),assert:assertModelEvidence,historyBeforeSeq:workId=>late.historyBeforeSeq?.(workId)});
  const agentFeatures=await installAgentReadTools(backendContext,sourceScopedReader({...evidenceAgentReader,catalog:async args=>await historyRead(args)??evidenceAgentReader.catalog?.(args)},querySources));
  const archiveReader=withAmbientContextReader(agentFeatures.reader,()=>late.ambientContext);
  const directImage=(id:string)=>modelContext.getStore()?.directImages?.find(image=>image.id===id);
  const directImageAllowed=async(id:string)=>{
    const image=directImage(id);
    return !!image&&await files.allowsDirectImage(id,image.hash);
  };
  const baseReader:ContextReader={...archiveReader,
    evidence:async args=>{
      const direct=args.ids.flatMap(id=>{const image=directImage(id);return image?[{id,capturedAt:modelContext.getStore()?.contextTime??new Date().toISOString(),appName:image.name,ocrText:'',sourceType:'user_attachment',summary:'User attached image',metadata:{mimeType:image.mimeType}}]:[];});
      const regular=args.ids.filter(id=>!directImage(id));
      return [...direct,...(regular.length?await archiveReader.evidence({...args,ids:regular}):[])];
    },
    readImage:async(input)=>{
      const {id,attachmentId}=input;
      const direct=directImage(id);
      if(!direct)return archiveReader.readImage!(input);
      if(attachmentId!==undefined)throw new StoreError('Dialogue images have no nested attachments',400);
      const ref=fileOriginalRawRef(id,direct.hash);
      const full=await fileRawReader.readFull(ref,direct.sizeBytes);
      if(full.status!=='available'||full.totalBytes!==direct.sizeBytes||full.mediaType!==direct.mimeType||full.bytes.length!==direct.sizeBytes)throw new StoreError('Attached image is unavailable',404);
      return imageOutput(Buffer.from(full.bytes),direct.mimeType,input,()=>directImageAllowed(id));
    },
  };
  const reader:ContextReader=baseReader;
  const {agent,factory,codex}=await assembleAgent({
    agentContext:backendContext,bootstrap:facts,resources,diagnostics,routes,configurationPlatform,configService,runtimeSettings,reader,modelAuthorizationHost,
    createModelAgent:dependencies?.createModelAgent,authorization:modelAuthorization,admission:providerAdmission,
    runModelFor,authorizeModelRequest,assertPurpose:assertModelPurpose,assertEvidence:assertModelEvidence,assertEvidenceAsync:assertModelEvidenceAsync,pinEvidence:pinProcessingEvidence,
    llmGate,modelContext,modelOperation,queryAccounting,providerAdmission,
    insightSettings:()=>lifecycle.settings().insights,maintenanceSnapshot:()=>maintenanceWorker?.snapshot()??null,delegatedSnapshot:()=>executor.poolSnapshot('delegated-agents'),wakeMemory:()=>memoryPipeline.wake(),
    allowQueryImages:()=>perception.settings().allowQueryImages,cliRuntimeHost,agent:dependencies?.agent,toolStatistics:usageStatistics.recorder,
  });
  const modelSettings=configurationPlatform.modelSettings;
  pluginCenter.configurationAllowed=(field,value)=>{
    if(field.type==='model-profile'){
      if(value==='')return true;
      return typeof value==='string'&&modelSettings.profiles().some(profile=>profile.id===value);
    }
    if(field.type==='secret-reference'){
      return typeof value==='string'&&resolvePluginSecretReference(value)!==undefined;
    }
    return true;
  };
  late.availableModelConnections=()=>{
    const models=[...modelSettings.profiles(),...MODEL_FEATURES.map(feature=>modelSettings.select(feature))].map(profile=>agentModelConnection({kind:'profile',id:profile.id},profile.settings));
    if(embedding.model&&embedding.baseUrl)models.push(modelConnection('embedding:central',embedding));
    return [...new Map([...models,...late.additionalModelConnections()].map(connection=>[connection.id+'@'+connection.fingerprint,connection])).values()];
  };
  // Intake-only models belong to explicit media work, never to a general
  // model grant. Resolve them at the existing retry/backfill boundary.
  const mediaOwnerConnections=()=>[...new Map([...late.availableModelConnections(),...perception.modelConnections()].map(connection=>[connection.id+'@'+connection.fingerprint,connection])).values()];
  const withMediaOwnerIntent=<T>(id:string,task:()=>Promise<T>|T)=>modelAuthorizationHost.manual('owner-media:'+randomUUID(),mediaOwnerConnections(),async()=>task(),undefined,'manual',[captureModelIdentity(id)]);
  const withMediaOwnerBatch=async<T>(ids:readonly string[],task:()=>T)=>modelAuthorization.manualCommand('owner-media-batch:'+randomUUID(),ids.map(captureModelIdentity),mediaOwnerConnections(),task);
  // Memory runtime is assembled after the query activation and lends its
  // prepared working context through stable late-bound handles.
  let memoryWorkingHost:Pick<WorkingMemory,'prepare'>|undefined;
  let memoryLifecycleHost:{settings():LifecycleSettings}|undefined;
  const queryWorking:Pick<WorkingMemory,'prepare'>={prepare:(...args)=>memoryWorkingHost!.prepare(...args)};
  const queryLifecycleSettings=()=>memoryLifecycleHost!.settings();
  const serverLifecycle=createServerLifecycle();
  const {queryServices:queryRuntimeServices,query}=await prepareQueryRuntime({
    cliRuntimeHost,resources,store,lifecycle:serverLifecycle,diagnostics,modelAuthorization,modelAuthorizationHost,
    executor,modelSettings,agent,observabilityAssembly,modelEvidenceAuthority,assertModelEvidence,sourceContexts,assistantDrafts,conversations,
    conversationAction:()=>workDomains.actionsServices.conversationAction,
  });
  const batchProcessing=new BatchProcessing(store,executor,modelAuthorization,async input=>{
    const prepared=late.assistantTasks?await late.assistantTasks.prepareQuery(await late.assistantTasks.withTaskContext(input)):input;
    const execute=async(value:QueryInput)=>{
      const followup=await late.assistantFollowup?.prepareQuery(value)??value;
      return query.queryAgent(await late.assistantOnboarding?.prepareQuery(followup)??followup,'query','conversations');
    };
    return late.assistantTasks?late.assistantTasks.execute(prepared,execute,pin=>{
      const select=(id?:string)=>{try{return modelSettings.select('chat',id);}catch(error){if(error instanceof ModelSettingsError&&error.code==='model_profile_missing')throw Object.assign(new ExecutionFailure('blocked','assistant_task_model_unavailable'),{cause:error});throw error;}};
      const profile=select(pin?.profileId??prepared.modelProfileId),model=pin?.model??prepared.modelOverride??profile.settings.model;
      const configuration=modelConfiguration(profile.id,{...profile.settings,model},modelSettings.view().revision);
      return{modelProfileId:profile.id,modelOverride:model,configurationFingerprint:configuration.fingerprint,assertCurrent:async()=>{
        const current=select(profile.id);
        if(modelConfiguration(profile.id,{...current.settings,model},modelSettings.view().revision).fingerprint!==configuration.fingerprint)throw new ExecutionFailure('blocked','assistant_task_model_changed');
        await modelAuthorization.assertCurrent(agentModelConnection({kind:'profile',id:profile.id},{...profile.settings,model}));
      }};
    }):execute(prepared);
  },async ids=>{
    if(!await evidenceReader.contextDependenciesAllowed(ids,new EvidenceExposurePolicy()))throw new StoreError('Batch evidence is no longer permitted',409);
  },ids=>modelAuthorizationHost.assertEvidence(ids),result=>assertSourceContextDependencies(sourceContexts,result.sourceContextDependencies??[]),
    ()=>agent.configured?undefined:new ExecutionFailure('blocked','model_not_configured'),()=>1,true,memories,{
      assertDependencies:(id,ids)=>late.assistantFollowup?.assertBatchDependencies(id,ids)??false,
      prepareEvidence:async(step,signal,assertGrant)=>{await late.assistantTasks?.prepareEvidence(step,signal,assertGrant);},
      frozenEvidence:step=>late.assistantTasks?.frozenEvidence(step),
      valid:step=>late.assistantTasks?.valid(step)??true,
      commit:(step,result)=>late.assistantTasks?.commit(step,result),
      project:async step=>{
        await late.assistantTasks?.project(step);
        // Results, stops and permanent failures all publish through the same
        // projection. A rolled-back transition must never wake the consumer.
        if(step.input.automatic&&step.state!=='waiting'&&step.state!=='running')
          executor.localEffect(late.tickAssistantFollowup);
      },
    });
  const automaticEvidenceAllowed=async(ids:readonly string[])=>{
    const excluded=new Set((await modelAuthorization.view()).excludedSourceIds);
    return !excluded.size||!(await modelAuthorizationHost.disclosure(ids)).some(value=>excluded.has(value.sourceId));
  };
  const assistantTasks=new AssistantTasks(store,assistantCards,assistantMatters,evidenceReader,materials,conversations,sourceContexts,()=>batchProcessing,()=>late.availableModelConnections(),ownerQuestions,{
    input:ref=>late.assistantRoutines!.input(ref),current:ref=>late.assistantRoutines!.current(ref),
    commitPreparation:(ref,id,write)=>late.assistantRoutines!.commitPreparation(ref,id,write),allows:automaticEvidenceAllowed,control:modelAuthorization,
  },{workState:id=>modelAuthorization.workState(id),isCurrentGrant:(id,fence)=>executor.isCurrentGrant(id,fence),abortLocal:id=>executor.abortLocal(id)});
  await assistantTasks.initialize();
  late.assistantTasks=assistantTasks;
  resources.defer(()=>assistantTasks.close());
  const assistantRoutines=new AssistantRoutines(store,modelAuthorization,ref=>assistantTasks.startRoutine(ref),async(ref,scope,lock,delivery)=>{
    if(scope.kind==='selection'&&scope.sourceIds!==undefined&&!scope.sourceIds.includes(ref.sourceId))return;
    let source;
    try{source=lock?await sources.sourceForUpdate(ref.sourceId):await sources.findSource(ref.sourceId);}
    catch(error){if(isAbsentSource(error))return;throw error;}
    if(!source?.enabled)return;
    if(delivery==='reminder'&&scope.kind==='selection'&&scope.sourceIds&&
      !await sources.contentSourcesAvailable(scope.sourceIds.filter(id=>id!==ref.sourceId),lock))return;
    const item=await sources.getItem(ref.sourceId,ref.externalId);if(!item||item.deleted||item.kind!=='calendar'||!item.calendar)return;
    if(delivery==='reminder'&&source.retention==='reference'&&item.layer!=='reference')return;
    if(scope.evidenceIds!==undefined&&!scope.evidenceIds.includes(item.captureId))return;
    const record=(await store.evidence([item.captureId]))[0];
    const ids=delivery==='reminder'&&scope.evidenceIds?scope.evidenceIds:[item.captureId];
    if(!record||!withinEvidenceScope(record,scope)||!await evidenceReader.contextDependenciesAllowed(ids,new EvidenceExposurePolicy()))return;
    if(delivery!=='reminder'&&!await automaticEvidenceAllowed([record.id]))return;
    return {revision:item.revision,calendar:item.calendar,captureId:item.captureId,title:item.title};
  },async(id,scope)=>{try{const matter=await assistantMatters.get(id);return matter.state==='active'&&isDeepStrictEqual(matter.scope,scope);}catch{return false;}},undefined,assistantCards);
  late.assistantRoutines=assistantRoutines;
  let goalsAndIdeasRef:ReturnType<typeof prepareAssistantGoalAndIdeaRoutes>|undefined;
  routes.add('mote.ask',(app,scope)=>{
    const owner=(req:FastifyRequest)=>{assertRequestActive(req);if(credential(req))throw new StoreError('Owner access required',403);};
    registerAssistantMatterRoutes(app,{store,matters:assistantMatters,routines:assistantRoutines,commitments:assistantCommitments,tasks:assistantTasks,reader:evidenceReader,cards:assistantCards,owner});
    goalsAndIdeasRef?.mount(app,owner,scope);
  });
  assistantDrafts.setVersionValidator(context=>assistantTasks.validateDraftVersion(context));
  assistantDrafts.register('assistant.task.start',context=>assistantTasks.start(context));
  resources.defer(()=>batchProcessing.close());
  const assistantChanges=new AssistantChangeFeed(store,materials,modelAuthorization,async ids=>{
    if(!await evidenceReader.contextDependenciesAllowed(ids,new EvidenceExposurePolicy()))throw new StoreError('Assistant input is no longer permitted',409);
  });
  await assistantChanges.initialize();
  // Reuse the existing Central poll; the routine does not depend on a material
  // change, and a change-feed failure cannot suppress a due occurrence.
  setMaterialConsumerTick(async()=>{
    try{await assistantChanges.tick();late.tickAssistantFollowup();}
    finally{
      try{await assistantRoutines.tick();}
      finally{void late.assistantOnboarding?.tick()?.catch(()=>{});}
    }
  });
  resources.beforeClose(()=>setMaterialConsumerTick(undefined));
  // Fastify/Pino request and Error serializers may contain raw URLs, bodies or SDK text.
  // Emit only our fixed-schema events, never serialize arbitrary request/error objects.
  const {workflows,processing,resolveFileModel,mediaModelAuthority,processingServices,hotwords,voiceprints,voiceprintPlugin,auxiliaryAsr,refinement}=await assembleProcessing({foundation,routes,store,media,configService,diagnostics,executor,backendContext,resources,materials,sourcePipelines,files,sourceContexts,mediaAssets,mediaPreparation,archivedFiles,indexer,plugins:dependencies?.processingPlugins,modelAuthorization,modelAuthorizationHost,modelSettings,factory,admittedUsage,transcriptionProvider:dependencies?.transcriptionProvider,withMediaOwnerBatch,withMediaOwnerIntent});
  const ownerIdentity=new OwnerIdentityService(store,{voiceprints,configService,invalidation});
  await ownerIdentity.initialize();
  const ambientContext=new AmbientContextResolver({store,ownerIdentity,voiceprints});
  late.ambientContext=ambientContext;
  resources.defer(invalidation.subscribe('identityUpdated',async({profile})=>{
    if(!profile.confirmed)return;
    const names=[profile.canonicalName,...profile.aliases.filter(alias=>alias.length>=2)].filter(Boolean);
    if(!names.length)return;
    await ownerQuestions.resolveWhere(async question=>{
      // Reviewed proposals use a family work link, including historical ones
      // without a purpose. A profile update cannot answer those or a follow-up.
      if(question.provider.id!=='mote.memory-owner-question'||question.workId.startsWith('memory-family:')||
         question.continuationId||question.messages.some(message=>message.role==='user'))return false;
      if(!names.some(name=>question.title.includes(name)))return false;
      // Standalone Ideas questions can quote a whole passage.
      if(!question.operationId.startsWith('memory:'))return !question.materialRef&&!question.choices.length&&
        question.evidence.some(span=>names.some(name=>span.quote.includes(name)));
      // A direct name check quotes the name itself. Its title can use an alias.
      if(question.workId!==question.operationId||question.evidence.length!==1||
         !ownerIdentity.matchesOwnerName(question.evidence[0]?.quote))return false;
      return !await memoryPipeline.hasOwnerQuestionWork(question.id);
    },'auto_resolved_by_identity');
  }));
  const resolveAssistantTimeZone=async()=>resolveDefaultTimeZone({devices:await store.devices(),actionsTimeZone:configService.current(actionsConfigDomain).timeZone,notificationsTimeZone:configService.current(notificationsConfigDomain).timeZone});
  const goalsAndIdeas=prepareAssistantGoalAndIdeaRoutes({
    store,commitments:assistantCommitments,matters:assistantMatters,routines:assistantRoutines,
    reader:evidenceReader,actions:()=>workDomains.actions,cards:assistantCards,questions:ownerQuestions,tasks:assistantTasks,
    invalidation,
    ideasExtras:{getSettings:()=>configService.current(assistantConfigDomain),ownerIdentity,defaultTimeZone:resolveAssistantTimeZone},
  });
  goalsAndIdeasRef=goalsAndIdeas;
  const contextRecall=new ContextRecallService(store,evidenceReader,{ownerIdentity,cards:assistantCards,commitments:assistantCommitments});
  pluginCenter.processingHost=createProcessingPackageHost(workflows,processing.runtime,()=>processingServices.port.phase==='active');
  await pluginCenter.registerPlugin(voiceprintPlugin.registration);
  await pluginCenter.registerPlugin(auxiliaryAsr.registration);
  const localImages=await assembleLocalImages({plugins:pluginCenter,mediaAssets,mediaPreparation,processing,media,usage:usageLedger});
  const memoryConfiguration=(id?:string,model?:string)=>{const selected=modelSettings.select('memory',id);return modelConfiguration(selected.id,{...selected.settings,...(model?{model}:{})},modelSettings.view().revision);};
  const disposeCaptureMemoryIntake=installCaptureMemoryIntake(store,materialMemoryWork,input=>modelAuthorizationHost.capture(input));
  resources.defer(disposeCaptureMemoryIntake);
  const {perception}=assemblePerception({store,configService,executor,resources,materials,mediaAssets,processing,mediaModelAuthority,resolveFileModel,modelSettings,factory,agent,admittedUsage});
  late.additionalModelConnections=()=>[...processing.modelConnections(),...configService.current(processingConfigDomain).policy.services.filter(service=>service.kind==='model').map(service=>{const resolved=resolveFileModel({...processing.currentSettings(),analysisModel:service});return agentModelConnection(resolved.identity,resolved.settings);})];
  const semanticSelection=()=>{const selected=modelSettings.select('memory');return {...modelConfiguration(selected.id,selected.settings,modelSettings.view().revision),configured:agent.configuredFor(selected.id)};};
  const reportValidation=(validationPhase:'conversation'|'extract')=>(event:SemanticValidationFailureEvent)=>diagnostics.record('agent.output_validation_failed',{
      jobId:event.jobId,runId:event.runId,validationPhase,validationCode:event.code,
      origin:event.origin,repairAttempt:event.repairAttempt,repairLimit:event.repairLimit,terminal:event.terminal,
      ...(event.fieldPath?{fieldPath:event.fieldPath}:{}),
      ...(event.problem?{problem:event.problem}:{}),
      ...(event.candidateIndex!==undefined?{candidateIndex:event.candidateIndex}:{}),
      ...(event.spanIndex!==undefined?{spanIndex:event.spanIndex}:{}),
      ...(event.quoteLength!==undefined?{quoteLength:event.quoteLength}:{}),
      ...(event.sourceLength!==undefined?{sourceLength:event.sourceLength}:{}),
      ...(event.authorizedMatches!==undefined?{authorizedMatches:event.authorizedMatches}:{}),
    },'warn');
  workflows.registry.register(semanticProcessor({store,memories,onValidationFailure:reportValidation('extract'),query:input=>{
    const selected=modelSettings.select('memory',input.modelProfileId),model=input.modelOverride??selected.settings.model;
    const traceContext={...input.traceContext,traceId:randomUUID(),operation:'query' as const,moduleId:'memories',profileId:selected.id,provider:selected.settings.provider,protocol:selected.settings.protocol,model};
    return query.withQueryModelAuthority(input,'semantic',signal=>agent.query({...input,signal,onTrace:event=>{diagnostics.agentTrace(event,traceContext);input.onTrace?.(event);}}));
  },records:ids=>store.evidence(ids),selection:semanticSelection,usage:usageLedger}));
  workflows.registry.register(conversationUnderstandingProcessor({memories,usage:usageLedger,
    resolveMemoryPreparation:contract=>memoryPipeline.conversationPreparation(contract),
    selection:config=>{const selected=modelSettings.select('memory',typeof config?.profileId==='string'?config.profileId:undefined);
      return {...modelConfiguration(selected.id,{...selected.settings,...(typeof config?.modelOverride==='string'?{model:config.modelOverride}:{})},modelSettings.view().revision),configured:agent.configuredFor(selected.id)};},
    resolveEvidence:async page=>({records:await materials.evidence([...new Set(page.spans.flatMap(span=>span.evidenceId?[span.evidenceId]:[]))]),
      ranges:page.spans.map(span=>({id:span.evidenceId!,offset:span.evidenceOffset!,length:span.pageRange.end-span.pageRange.start}))}),
    // The processor owns one receipt through model, parsing and publication.
    // Keep queryAgent admission/diagnostics without metering the same run twice.
    query:input=>query.queryAgent(input,'query','memories','caller'),
    onValidationFailure:reportValidation('conversation'),
  }));
  const semanticArtifacts=async(ids:string[],operationId?:string,mode?:'lifecycle')=>{
    const ready:string[]=[];
    for(const id of ids){
      const artifact=await store.archive.get(id);if(!artifact)continue;
      if(artifact.kind==='semantic'){ready.push(id);continue;}
      if(artifact.kind!=='segment'||artifact.metadata.complete!==true)continue;
      const jobs=await workflows.enqueue([{name:'semantic',processor:'mote.segment-understanding',inputs:[],artifactInputs:[{id,revision:artifact.revision}],config:{artifactId:id,modelFingerprint:semanticSelection().fingerprint}}]);
      if(operationId)await linkOperationParent(store,operationId,(await executor.get(jobs.semantic))!.operationId);
      await workflows.tick();
      const row=await executor.get(jobs.semantic);
      if(!row||row.state==='superseded')continue;
      if(mode==='lifecycle'&&(row.state==='waiting'||row.state==='running'))throw new ExecutionFailure('waiting',String(row.error??'semantic_processing_pending'),row.availableAt>Date.now()?Math.max(1000,row.availableAt-Date.now()):5000);
      if(mode==='lifecycle'&&(row.state==='failed'||row.state==='blocked'))throw new ExecutionFailure('blocked',row.state==='failed'?'semantic_processing_failed':'semantic_processing_blocked');
      if(row.state!=='succeeded')throw new StoreError('Semantic processing is pending or blocked',409);
      ready.push(...(await workflows.completedOutputs(jobs.semantic)).map(output=>output.id));
    }
    return [...new Set(ready)];
  };
  const deferBackgroundStart=Boolean(dependencies?.deferBackgroundStart);
  const deferredBackgroundTicks:Array<()=>void>=[];
  const runOrDeferBackgroundTick=(fn:()=>void)=>{
    if(deferBackgroundStart)deferredBackgroundTicks.push(fn);
    else fn();
  };
  app.addHook('onReady',async()=>{await batchProcessing.start();});
  app.addHook('onReady',async()=>{
    runOrDeferBackgroundTick(()=>{
      void assistantChanges.tick().finally(()=>assistantRoutines.tick()).catch(error=>app.log.error(error));
    });
  });
  app.addHook('onReady',async()=>{
    runOrDeferBackgroundTick(()=>{
      // The organizer also advances the Material index. Manual workers own
      // their drains, including recovery of already admitted work.
      if(dependencies?.backgroundWorker!==false)void materialOrganizer.tick(200).catch(error=>app.log.error(error));
    });
  });
  const sourceIntegration=createC10Integration({
    sources:sourceControl,
    identity:sourceIdentity,
    authorization:c10Authorization,
    capture:capturePort,
    fileCatalog:(sourceId,args)=>evidenceReader.fileCatalog(sourceId,args),
    memoryCount:()=>memories.count(),
  });
  sourceIntegration.bindRoutes({authorization:c10Authorization,capture:capturePort,fileCatalog:(sourceId,args)=>evidenceReader.fileCatalog(sourceId,args)});
  resources.beforeClose(()=>sourceIntegration.quiesce('shutdown'));
  resources.defer(()=>sourceIntegration.close());
  await sourceIntegration.prepare(foundation.hostScope);
  sourceIntegration.start();
  routes.add('mote.sources',app=>sourceIntegration.routes(app));
  app.addContentTypeParser(['application/gzip','application/x-ndjson+gzip'],{parseAs:'buffer'},(_req,body,done)=>done(null,body));
  const routeName=(url:string|undefined)=>{
    if(!url)return 'unknown';if(!url.startsWith('/api/'))return 'web';if(url.endsWith('/image'))return 'image';
    const root=url.split('/')[2];return ({health:'health',status:'status',configuration:'configuration','capture-policy':'configuration','model-settings':'configuration','execution-settings':'configuration','diagnostics-settings':'configuration',captures:'captures',facts:'captures',notes:'notes',devices:'devices',connections:'connections',sources:'sources',materials:'materials',memories:'memories','memory-jobs':'memories',layers:'layers',connectors:'connectors',updates:'updates',activity:'activity','query-runs':'query',usage:'configuration',conversations:'conversations',files:'files','archived-files':'files','file-sync':'file-sync','file-processing':'file-processing',insights:'insights','insight-runs':'insights',index:'index',export:'export',import:'import',imports:'import',diagnostics:'diagnostics','support-bundle':'support'} as Record<string,string>)[root]??'unknown';
  };
  app.addHook('onRequest', (req, reply, done) => {
    const locale = negotiateLocale(req.headers['accept-language'], 'zh-CN');
    reply.header('Content-Language', locale).header('Vary', 'Accept-Language');
    requestLocale.run(locale, done);
  });
  const requestEventLoopStart=new WeakMap<FastifyRequest,EventLoopUtilization>();
  const EVENT_LOOP_STALL_WARN_MS=100;
  app.addHook('onRequest',(req,reply,done)=>diagnostics.run(req.id,()=>{
    reply.header('X-Request-Id',req.id);
    if(req.method==='GET'&&req.url.startsWith('/api/'))requestEventLoopStart.set(req,performance.eventLoopUtilization());
    diagnostics.record('request.started',{requestId:req.id,method:req.method as import('./diagnostics.js').EventFields['method'],route:routeName(req.routeOptions.url)},'debug');
    done();
  }));
  app.addHook('onResponse',async(req,reply)=>{
    const routeTemplate=req.routeOptions.url;
    diagnostics.record('request.completed',{requestId:req.id,method:req.method as import('./diagnostics.js').EventFields['method'],route:routeName(routeTemplate),routeTemplate,statusCode:reply.statusCode,durationMs:reply.elapsedTime},reply.statusCode>=500?'error':reply.statusCode>=400?'warn':'info');
    const eluStart=requestEventLoopStart.get(req);
    if(eluStart){
      requestEventLoopStart.delete(req);
      const activeMs=performance.eventLoopUtilization(eluStart).active;
      if(activeMs>=EVENT_LOOP_STALL_WARN_MS){
        diagnostics.record('request.event_loop_stall',{requestId:req.id,method:'GET',route:routeName(routeTemplate),routeTemplate,statusCode:reply.statusCode,durationMs:reply.elapsedTime,delayMs:Math.round(activeMs)},'warn');
      }
    }
  });
  await app.register(cors,{origin:config.allowedOrigins,credentials:false});
  const validBearer=(req:{headers:{authorization?:string}})=>foundation.authorization.validOwnerBearer(req.headers.authorization);
  app.addHook('onRequest',async(req,reply)=>{
    const isApi=req.routeOptions.url?.startsWith('/api/')||req.url.startsWith('/api/');
    reply.header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer');
    if(isApi)reply.header('Cache-Control','no-store');
    if(req.method==='OPTIONS'||req.routeOptions.url==='/api/health'||!isApi||(req.method==='POST'&&['/api/connections/redeem','/api/login/exchange','/api/login/requests','/api/login/poll','/api/login/ack'].includes(req.routeOptions.url??'')))return;
    const playback=await late.playbackAuthorization(req);
    if(validBearer(req)||playback){
      if(!playback)assignRequestPin(req,reply);
      return;
    }
    const c=connections.authenticate(req.headers.authorization);
    if(!c&&req.routeOptions.url?.startsWith('/api/sync/')&&authorizationPlatform.validStaticMcpBearer(req.headers.authorization))
      throw new StoreError('Sync requires owner or collector access',403);
    if(!c)return reply.code(401).send({error:'unauthorized',message:moteText("提供有效访问令牌。管理网页重新登录。"),requestId:req.id});
    identities.set(req,c);connections.assertCollectorRoute(c,req.method,req.routeOptions.url??'');assignRequestPin(req,reply);
    if(!connections.isOwner(c)&&collectorIngressWrite(req.method,req.routeOptions.url??'')&&req.headers['x-mote-ingress-version']!==INGRESS_PROTOCOL_VERSION)
      return reply.code(426).send({error:'ingress_protocol_upgrade_required',requiredVersion:INGRESS_PROTOCOL_VERSION,requestId:req.id});
  });
  app.addHook('onResponse',async req=>{releaseRequestPin(req);});
  // The client can close the connection before the response is finished; that
  // path emits onRequestAbort instead of onResponse.
  app.addHook('onRequestAbort',async req=>{releaseRequestPin(req);});
  app.setErrorHandler((error,req,reply)=>{
    const failure=safeError(error);
    diagnostics.record('request.failed',{requestId:req.id,method:req.method as import('./diagnostics.js').EventFields['method'],route:routeName(req.routeOptions.url),category:failure.category,reason:failure.reason,statusCode:failure.status},failure.status>=500?'error':'warn');
    if(error instanceof ProviderFailure){if(error.details.retryAfterMs!==undefined)reply.header('Retry-After',String(Math.ceil(error.details.retryAfterMs/1000)));return reply.code(failure.status).send({error:failure.category,message:failure.message,reason:failure.reason,recovery:error.details.category==='blocked'?'needs_action':error.details.category==='transient'?'auto_retry':'permanent',retryAfterMs:error.details.retryAfterMs,requestId:req.id});}
    if(error instanceof ConnectionError)return reply.code(error.statusCode).send({error:error.code,message:error.publicMessage,requestId:req.id});
    if(error instanceof DeveloperAccessError)return reply.code(error.statusCode).send({error:error.code,message:error.publicMessage,requestId:req.id});
    if(error instanceof ModelCatalogError)return reply.code(error.statusCode).send({error:'model_catalog_unavailable',message:error.message,requestId:req.id});
    if(error instanceof ModelSettingsError)return reply.code(error.statusCode).send({error:error.code,message:error.message,requestId:req.id});
    if(error instanceof ConfigServiceError)return reply.code(error.statusCode).send({error:error.code,message:error.code==='config_conflict'?moteText('配置已发生变化，刷新后重试。'):moteText('配置未能应用，检查配置状态后重试。'),requestId:req.id});
    reply.code(failure.status).send({error:failure.category,message:failure.message,...(failure.reason?{reason:failure.reason}:{}),requestId:req.id});
  });
  routes.add('mote.connections',connectionsFeature({config,connectors:configService.current(connectorsConfigDomain),connections,connectionIdentity,serverVersion,store,sources,control:pluginCenter.control}));
  const workDomains=await prepareWorkDomains({routes,store,resources,executor,evidenceReader,query:query.insight,modelAuthorization:modelAuthorizationHost,availableModelConnections:()=>late.availableModelConnections(),agent,modelSettings,isClosing:()=>serverLifecycle.isClosing(),diagnostics,activity:{store,operations:executionPlatform.trusted().operations,isCollector:request=>Boolean(credential(request))},actions:{store,files,agent,executor,configService,semanticArtifacts,sources,connections,pluginCenter,credential,connectionIdentity,assistantTasks,evidenceReader,ownerCalendarAuthority:{conversations,assertContext:assertModelEvidence},externalCalendarAuthority:{enabled:()=>configService.current(connectorsConfigDomain).mcpEnabled},queryAgent:(input,operation,moduleId,usageOwner)=>query.queryAgent(input,operation,moduleId,usageOwner)}});
  const {connectors}=await assembleConnectors({app,resources,pluginStorage:foundation.pluginStorage,backendContext,memoryRecipeSettings,diagnostics,memoryStrategies,files,sources,store,evidenceReader,materials,sourcePipelines,materialOrganizers:materialOrganizer,processing:workflows,bootstrap:facts,configService,validOwnerBearer:header=>validBearer({headers:{authorization:header}}),connections,authorizationPlatform,externalCalendar:workDomains.externalCalendar,connectorTesting:dependencies?.connectorTesting,additionalManifests:dependencies?.connectorManifests});
  // Official connector packages install through Plugin Center into this live host.
  pluginCenter.connectorHost=connectors;
  for(const connectorPlugin of createBundledConnectorPlugins(()=>pluginCenter.connectorHost)){
    await pluginCenter.registerPlugin(connectorPlugin);
  }
  earlyCordisServices.connectors.bindHost(connectors);
  // Built-in Google/Lark calendar writes stay deployment connectors: they reuse
  // the same Central target, host dispatch and receipt path, and never appear in
  // the installable official catalog.
  pluginCenter.builtinActions={providers:()=>connectors.actionProviders(),execute:({connectorId,request})=>connectors.executeAction(connectorId,request)};
  // Bounded transport batch with independent durable acknowledgements. Validate the
  // entire envelope and credential scope before writing any member of the batch.

  // Notes share capture IDs, indexing, archive export and deletion tombstones.
  // The convenience route does not rewrite the author's text or infer their mood.

  const mediaRange=z.object({
    after:z.string().max(64).datetime({offset:true}).optional(),before:z.string().max(64).datetime({offset:true}).optional(),
    deviceId:z.string().min(1).max(128).optional(),appId:z.string().min(1).max(300).optional(),collection:z.enum(['content','activity']).optional(),
    appVisibility:z.enum(['foreground','background','unknown']).optional(),
    screenLocked:z.enum(['true','false']).transform(value=>value==='true').optional(),playbackType:z.enum(['local','remote','unknown']).optional(),
  }).strict().refine(value=>!value.after||!value.before||Date.parse(value.after)<Date.parse(value.before),{message:'Invalid time range'});

  const queryAgent=query.queryAgent,insight=query.insight,withQueryModelAuthority=query.withQueryModelAuthority;
  const understandConversation:NonNullable<import('./memory-pipeline.js').MemoryPhasePorts['understand']>=async input=>{
    const refs=[...new Set(input.ranges.map(range=>input.materialRefs[range.id]))];
    if(refs.length!==1||!refs[0])return;
    const material=await materials.get(refs[0]);
    if(!material||material.kind!=='mote.coding-session')return;
    if(material.schemaVersion<CODING_DIALOGUE_SCHEMA_VERSION)throw new ExecutionFailure('blocked','coding_dialogue_not_clean');
    const pages=await materials.conversationInputs(material.ref,input.ranges);
    const configuration=input.job.configuration!;
    return withQueryModelAuthority({question:'',traceContext:{jobId:input.job.id,batchId:input.parentGrant.stepId},signal:input.signal},'memories',async signal=>{
    const jobs=await workflows.enqueue([{name:'conversation',processor:'mote.coding-conversation-understanding',materialInputs:pages,
      config:{memoryPreparation:true,modelFingerprint:configuration.fingerprint,profileId:configuration.profileId,modelOverride:configuration.model,
        contextTime:input.job.contextTime,timeZone:input.job.timeZone,language:input.job.language,generationContract:input.generationContract,processingMaterialInputs:input.materialInputs.map(pin=>({materialId:pin.materialId,required:pin.required,fingerprint:pin.fingerprint,evidenceIds:pin.evidenceIds.filter(id=>input.ranges.some(range=>range.id===id))}))}}],input.parentGrant);
    await linkOperationParent(store,'memory:'+input.job.id,(await executor.get(jobs.conversation))!.operationId);
    const abort=()=>executor.abortLocal(jobs.conversation);signal.addEventListener('abort',abort,{once:true});
    try{await executor.drain([jobs.conversation]);signal.throwIfAborted();}
    finally{signal.removeEventListener('abort',abort);}
    const step=await executor.get(jobs.conversation);
    if(!step)throw new ExecutionFailure('stale','evidence_changed');
    if(step.state==='waiting'||step.state==='running')throw new ExecutionFailure('waiting',step.error??'semantic_processing_pending',step.availableAt>Date.now()?Math.max(1000,step.availableAt-Date.now()):60000);
    if(step.state!=='succeeded'){
      const receipt=await executor.failure(step.id);
      throw retainFailureContext(new ExecutionFailure(step.state==='superseded'?'stale':step.state==='failed'?'permanent':'blocked',step.state==='blocked'?'semantic_processing_blocked':step.error??'semantic_processing_failed'),
        {...receipt,jobId:input.job.id,batchId:input.parentGrant.stepId,phase:'understanding',causeStepId:step.id,causeCode:receipt?.causeCode??step.error??'semantic_processing_failed',causeState:step.state});
    }
    return workflows.completedOutputs(jobs.conversation);
    });
  };
  const {memoryOwnerPublication,memoryPipeline,memoryLifecycleService,memoryPhasePipeline,reviewExtraction,lifecycle,working,memoryTopics,conversationMemory}=await memoryRuntime({store,notesSource,resources,routes,configService,diagnostics,executor,memories,conversations,files,materials,materialMemoryWork,sourcePipelines,inputReader:evidenceReader,memoryRead:evidenceReader,contextTrees,memoryStrategies,memoryRecipeSettings,memoryIntegrationSettings,ownerQuestions,assistantCommitments,assertRequestActive,credential,modelAuthorization,modelAuthorizationHost,modelSettings,cliRuntimeHost,agent,runtimeSettings,codex,runModelFor,memoryConfiguration,semanticContextTime:dependencies?.semanticContextTime,memoryBindingControl,topics,conversationAvailable:()=>true,scheduleMemoryTopics:dependencies?.memoryExecutionScope!=='extraction-review',defaultMemoryReviewMode:dependencies?.defaultMemoryReviewMode,ambientContext,topicsCanPublish:()=>late.catalogChangesEnabled&&!serverLifecycle.isClosing(),lifecycle:{automatic:dependencies?.backgroundWorker!==false,whenReady:task=>{app.addHook('onReady',async()=>{task();});},semanticArtifacts,providerCooldownCheck:()=>providerAdmission.check(modelSettings.select('memory').settings),insights:workDomains.insights.runs,insightTimeout:()=>modelSettings.select('insight').settings.agentTimeoutMs,query:(input,module)=>queryAgent(input,input.skill==='personal-insight'?'insight':'query',module),replacements:dependencies?.memoryExtensions},availableModelConnections:()=>late.availableModelConnections(),queryAgent,understand:dependencies?.memoryExecutionScope==='extraction-review'?undefined:understandConversation,query:input=>queryAgent(input,'query','memories')});
  memoryWorkingHost=working;memoryLifecycleHost=lifecycle;

  const importRequestSignal=(request:FastifyRequest)=>{
    const pin=pins.get(request);
    if(!pin)throw new StoreError('Request is no longer authorized',401);
    return authorizationPlatform.requestSignal(pin);
  };
  const {imports,importServices}=await assembleImports({requestSignal:importRequestSignal,agentContext:backendContext,store,resources,routes,diagnostics,lifecycle:serverLifecycle,archivedFiles,sources,executor,processing,files,agent,modelSettings,modelAuthorization,authorizeModelRequest,runModelFor,codex,cliRuntimeHost,admittedUsage,modelOperation,providerAdmission,availableModelConnections:()=>late.availableModelConnections(),evidenceReader,prepareImport:dependencies?.prepareImport,observeImport:dependencies?.observeImport});
  const jobId=(params:unknown)=>z.object({id:z.string().uuid()}).parse(params).id;

  const {queryRuns,queryRunServices}=await prepareQueryRuns({cliRuntimeHost,routes,resources,store,executor,diagnostics,runtimeSettings,evidenceReader,sourceContexts,assertModelEvidence,files,conversations,working:queryWorking,
    lifecycleSettings:queryLifecycleSettings,archiveReader,agent,modelEvidenceAuthority,modelSettings,conversationMemory,queryRuntime:()=>queryRuntimeServices.runtime,
    semanticContextTime:dependencies?.semanticContextTime,usageLedger,
    modelAuthorizationHost,availableModelConnections:()=>late.availableModelConnections(),assistantDrafts,assistantTasks,
    conversationAction:()=>workDomains.actionsServices.conversationAction,
    assistantRoutines,assistantOwner:req=>{assertRequestActive(req);if(credential(req))throw new StoreError('Owner access required',403);}});
  late.historyBeforeSeq=workId=>queryRunServices.queryRuns.hasPayload(workId)?queryRunServices.queryRuns.payload<import('./plugins/query-preparation.js').SavedQuery>(workId).historyBeforeSeq:undefined;
  sourcePipelines.setMemoryCandidateAllowed(async candidate=>{
    try{const input=await materialMemoryWork.planningInput(candidate);return await evidenceReader.materialAllowedForMemory(candidate.ref,new EvidenceExposurePolicy(),input.required);}
    catch{return false;}
  });
  resources.defer(()=>{sourcePipelines.setMemoryCandidateAllowed(undefined);});

  async function diagnosticProjection() {
    const devices=await store.devices(),storage=await storageSummary(store);
    const counts={pending:0,failed:0,indexed:0,textReady:0};
    for(const row of storage.indexing as {status:string;count:number}[]){
      if(row.status==='pending')counts.pending=row.count;
      else if(row.status==='failed')counts.failed=row.count;
      else if(row.status==='indexed')counts.indexed=row.count;
      else if(row.status==='text_ready')counts.textReady=row.count;
    }
    return {execution:{failureReceipts:executor.failureDiagnostics(),llm:llmGate.snapshot(),delegated:await executor.poolSnapshot('delegated-agents')},services:{agentConfigured:agent.configured,embeddingConfigured:indexer?.configured??false,activeQueries:query.activeQueries(),closing:serverLifecycle.isClosing()},queue:{index:counts,devices:devices.length,reportedPending:devices.reduce((n,d)=>n+d.queueDepth,0)},storage:{captures:storage.captures,imageCaptures:storage.imageCaptures,blobs:storage.blobs,bytes:storage.bytes,logicalBytes:storage.logicalBytes}};
  }
  async function systemStatus() {
    const profiles=modelSettings.profiles(),current=modelSettings.current(),unbounded=profiles.some(p=>p.settings.agentTimeoutMs===null),agentTimeouts=profiles.map(p=>p.settings.agentTimeoutMs).filter((value):value is number=>value!==null);
    return {runtime:{eventLoopP95Ms:eventLoop.percentile(95)/1e6,maintenance:maintenanceWorker?.snapshot()??null},profile:config.profile??'default',agent:{configured:agent.configured,provider:modelProvider(current.provider)?.name??current.provider,runtime:current.protocol==='codex-app-server'?'Codex App Server':current.protocol==='cli-plugin'?(cliRuntimeHost.listActive().find(r=>r.instanceId===current.pluginInstanceId)?.name??'CLI Runtime Plugin'):'HTTP Direct',protocol:current.protocol,model:current.model||null,reasoningEffort:current.reasoningEffort,maxTokens:current.maxTokens,modelRequestTimeoutMs:current.modelRequestTimeoutMs,agentTimeoutMs:unbounded?null:agentTimeouts.length?Math.max(...agentTimeouts):null},storage:await storageSummary(store),index:{mode:indexer?.configured?'hybrid':'text',model:embedding.model||null},diagnostics:diagnostics.snapshot(),insightIntervalHours:lifecycle.settings().insights.enabled?lifecycle.settings().insights.intervalHours:0,serverTime:new Date().toISOString()};
  }


  app.addHook('onSend',async(req,reply,payload)=>{
    if(!req.url.startsWith('/api/')||req.method==='HEAD')return payload;
    const ownerRead=reply.statusCode<400&&(responseReadFences.has(req)||['/api/nav-state','/api/status','/api/storage-statistics','/api/assistant-cards','/api/assistant/followup/retry-blocked'].includes(req.routeOptions.url??''));
    if(ownerRead)assertRequestActive(req);
    if(reply.statusCode<200||reply.statusCode>=300||reply.statusCode===204||reply.statusCode===205)return payload;
    if(req.url.startsWith('/api/login/')||req.url.startsWith('/api/connections/'))return payload;
    if(reply.getHeader('content-encoding'))return payload;
    const contentType=String(reply.getHeader('content-type')??'');
    if(!COMPRESSIBLE_API_TYPE.test(contentType))return payload;
    let raw:Buffer;
    if(typeof payload==='string'){
      if(Buffer.byteLength(payload,'utf8')<API_COMPRESS_MIN_BYTES)return payload;
      raw=Buffer.from(payload,'utf8');
    }else if(Buffer.isBuffer(payload)){
      if(payload.byteLength<API_COMPRESS_MIN_BYTES)return payload;
      raw=payload;
    }else if(payload instanceof Uint8Array){
      if(payload.byteLength<API_COMPRESS_MIN_BYTES)return payload;
      raw=Buffer.from(payload.buffer,payload.byteOffset,payload.byteLength);
    }else return payload;
    appendVaryHeader(reply,'Accept-Encoding');
    const encoding=negotiateApiEncoding(req.headers['accept-encoding']);
    if(!encoding)return payload;
    const compressed=await compressApiBuffer(raw,encoding);
    if(ownerRead){
      assertRequestActive(req);
      if(await responseReadFences.get(req)?.()===false){
        reply.removeHeader('etag');
        throw new StoreError('Projection changed during compression',503);
      }
    }
    if(compressed.byteLength>=raw.byteLength)return payload;
    reply.header('Content-Encoding',encoding);
    reply.removeHeader('content-length');
    const etag=reply.getHeader('etag');
    if(typeof etag==='string'&&etag.startsWith('"'))reply.header('ETag',`W/${etag}`);
    return compressed;
  });
  let webVersion:string|null=null;
  try {webVersion=JSON.parse(readFileSync(join(web,'build-info.json'),'utf8')).version??null;} catch {}
  if(hasWeb) {
    app.addHook('onRequest',async(req,reply)=>{if(!req.url.startsWith('/api/')&&webVersion!==serverVersion)return reply.code(503).type('text/plain; charset=utf-8').send('Web/server build mismatch. Run npm run build -w @mote/web and restart the server.');});
    app.setNotFoundHandler(async(req,reply)=>{
      if(req.url.startsWith('/api/'))return reply.code(404).send({error:'not_found',requestId:req.id});
      // A removed hashed bundle must not receive the SPA HTML fallback. Open
      // tabs can still request the previous build's lazy pages after upgrades.
      if(req.url.startsWith('/assets/'))return reply.header('Cache-Control','no-store').code(404).send({error:'not_found',requestId:req.id});
      return reply.type('text/html').sendFile('index.html');
    });
    app.addHook('onSend',async(req,reply,payload)=>{
      if(!req.url.startsWith('/api/')&&String(reply.getHeader('Content-Type')??'').startsWith('text/html'))reply.header('Cache-Control','no-store');
      if(!req.url.startsWith('/api/')&&!reply.hasHeader('Content-Security-Policy'))reply.header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
      return payload;
    });
  } else app.setNotFoundHandler((req,reply)=>reply.code(404).send({error:'not_found',message:moteText("未找到所请求的资料。"),requestId:req.id}));
  const maintenanceWorker=foundation.vault.startMaintenance();
  resources.defer(()=>maintenanceWorker?.close());

  observabilityPlatform.routes(app,observabilityScope,{
    system:{
      status:systemStatus,
      updates:(cursor,limit)=>store.updates(cursor,limit),
      buildInfo:()=>({serverVersion,webVersion,consistent:webVersion===serverVersion}),
    },
    diagnostics:diagnosticProjection,
  });
  usageStatistics.routes(app,request=>{
    assertRequestActive(request);
    if(credential(request))throw new StoreError('Owner access required',403);
  });

  // C02 stops the worker before content accessors; DB remains alive until every
  // other root consumer has closed and foundation releases the vault last.
  resources.defer(()=>foundation.vault.stopAccessors());
  const applyExecution=(value:ExecutionSettingsValue)=>executionPlatform.refreshSettings(executionSettingsObjectSchema.strip().parse(value));
  configService.setHandler(executionConfigDomain,(next,previous)=>({apply:()=>{},publish:()=>applyExecution(next),rollback:()=>{applyExecution(previous);memoryPipeline.wake();},complete:()=>memoryPipeline.wake()}));
  configService.setHandler(diagnosticsConfigDomain,next=>diagnostics.prepareConfiguration(diagnosticsSettingsSchema.strip().parse(next)));
  configService.setHandler(connectorsConfigDomain,(next,previous)=>({apply:()=>{},publish:()=>connectors.configureSyncInterval(next.syncIntervalMs),rollback:()=>connectors.configureSyncInterval(previous.syncIntervalMs)}));
  const assistantNotifications=new AssistantNotifications(assistantCards,()=>configService.current(notificationsConfigDomain));
  const assistantWorkbench=new AssistantWorkbench(store,evidenceReader,assistantMatters,assistantCommitments,memoryOwnerPublication);
  const ownerDefaultTimeZone=async(explicit?:string)=>resolveDefaultTimeZone({
    explicitTimeZone:explicit,
    devices:await store.devices(),
    actionsTimeZone:configService.current(actionsConfigDomain).timeZone,
    notificationsTimeZone:configService.current(notificationsConfigDomain).timeZone,
  });
  const assistantFollowup=new AssistantFollowup(store,materials,evidenceReader,assistantCards,assistantCommitments,assistantMatters,batchProcessing,async ids=>{
    if(!await evidenceReader.contextDependenciesAllowed(ids,new EvidenceExposurePolicy()))throw new StoreError('Assistant evidence is no longer permitted',409);
  },undefined,modelAuthorization,automaticEvidenceAllowed,diagnostics,ownerQuestions,input=>{
    const settings=modelSettings.select('chat',input?.modelProfileId).settings;
    const budget=input?.modelBudget??queryModelBudget({...settings,model:input?.modelOverride??settings.model},cliRuntimeHost,'followup');
    return {
      contextWindow:budget.contextWindow,
      maxOutputTokens:budget.maxTokens,
      outputReserve:budget.outputReserve,
      draftTokens:settings.maxTokens,
      language:requestLocale.getStore()??'zh-CN',
    };
  },()=>ownerDefaultTimeZone(),{
    getSettings:()=>configService.current(assistantConfigDomain),
    contextRecall,
    ownerIdentity,
    ambientContext,
  });
  await assistantFollowup.initialize();
  const runAssistantLifecycleSweep=async(nowIso?:string)=>{
    const cfg=configService.current(assistantConfigDomain);
    const timeZone=await ownerDefaultTimeZone();
    const cardsResult=await assistantCards.autoArchiveExpired({maxAgeDays:cfg.autoArchiveDays,timeZone,nowIso});
    const commitmentsResult=await goalsAndIdeas.goals.autoArchiveExpiredCommitments({maxAgeDays:cfg.autoArchiveDays,timeZone,nowIso});
    return {archivedCardIds:cardsResult.archivedCardIds,archivedCommitmentIds:commitmentsResult.archivedCommitmentIds};
  };
  if(dependencies?.backgroundWorker!==false){
    let initialSweepTimer:ReturnType<typeof setTimeout>|undefined;
    const stopSweep=schedulePeriodicTask(6*3_600_000,()=>runAssistantLifecycleSweep());
    app.addHook('onReady',async()=>{
      initialSweepTimer=setTimeout(()=>{void runAssistantLifecycleSweep().catch(()=>{});},15_000);
      initialSweepTimer.unref?.();
    });
    resources.beforeClose(()=>{
      if(initialSweepTimer)clearTimeout(initialSweepTimer);
      stopSweep();
    });
  }
  late.assistantFollowup=assistantFollowup;
  late.tickAssistantFollowup=()=>{void assistantFollowup.tick(assistantChanges).catch(()=>{});};
  resources.beforeClose(async()=>{late.tickAssistantFollowup=()=>{};await assistantFollowup.close();});
  app.addHook('onReady',async()=>{runOrDeferBackgroundTick(()=>{late.tickAssistantFollowup();});});
  const assistantOnboarding=new AssistantOnboarding(store,materials,evidenceReader,modelAuthorization,memoryPipeline,availableModelConnections,async ids=>{
    if(!await evidenceReader.contextDependenciesAllowed(ids,new EvidenceExposurePolicy()))throw new StoreError('Onboarding evidence is no longer permitted',409);
  },ref=>materialMemoryWork.sourceRequirements(ref),sourcePipelines,ownerQuestions,diagnostics);
  late.assistantOnboarding=assistantOnboarding;
  resources.beforeClose(()=>assistantOnboarding.close());
  app.addHook('onReady',async()=>{runOrDeferBackgroundTick(()=>{void assistantOnboarding.tick().catch(()=>{});});});
  workDomains.contributeAssistantRoutes({store:assistantCards,notifications:assistantNotifications,workbench:assistantWorkbench,onboarding:assistantOnboarding,followup:{status:()=>assistantFollowup.feedStatus(),retryBlocked:active=>assistantFollowup.retryBlocked(assistantChanges,active)},credential,assertRequestActive});
  const featureServices=Object.freeze({
    assistantCards,assistantNotifications,assistantCommitments,assistantFollowup,assistantWorkbench,assistantOnboarding,
    assistantGoals:goalsAndIdeas.goals,assistantIdeas:goalsAndIdeas.ideas,ownerIdentity,ambientContext,contextRecall,runAssistantLifecycleSweep,
    configService,runtimeSettings,availableModelConnections:()=>late.availableModelConnections(),assistantMatters,
    executor,providerAdmission,llmGate,diagnostics,serverVersion,
    sourcePipelines,sources,ingress,notesSource,files,fileEvidence,filesSource:{playback:filesPlayback},
    mediaAssets,mediaPreparation,materials,materialOrganizer,materialMemoryWork,indexer,evidenceReader,contextTrees,
    ownerQuestions,agent,isClosing:serverLifecycle.isClosing,featureInventory:readFeatureInventory,
    insight,insightRuns:workDomains.insightRuns,
    processing,workflows,semanticSelection,
    actions:workDomains.actions,connectors,imports,
    queryAgent,pluginCenter,withMediaOwnerBatch,withMediaOwnerIntent,
    connectionIdentity,credential,assertRequestActive,sourceOwner,setPlaybackAuthorization:(authorize:ReturnType<typeof registerFileRoutes>)=>{late.playbackAuthorization=authorize;},
    notesCapture:{authority:captureC04,route:{request:(request:FastifyRequest)=>pins.get(request)},intake:captureIntake.ports.captureIntake},
    agentFeatures,archiveReader,
    archivedFiles,maintenanceWorker,store,modelSettings,connections,developerAccess,modelAuthorizationHost,
    jobId,mediaRange,
  });
  const featureRoutes=new FeatureRoutes(backendContext,app,()=>diagnostics.record('request.failed',{category:'internal'},'error'),store);
  resources.defer(()=>featureRoutes.close());
  // Optional bundled Cordis plugins register before startBuilds() so persisted
  // on/off selections and configurations take effect before routes open, without touching core domains.
  const pluginOwner=(request:FastifyRequest)=>{assertRequestActive(request);if(credential(request))throw new StoreError('Owner access required',403);};
  const pluginQueryInteractive=(pluginId:string,input:Parameters<typeof query.queryAgent>[0],operation?:Parameters<typeof query.queryAgent>[1],moduleId?:Parameters<typeof query.queryAgent>[2])=>
    modelAuthorizationHost.manual(
      `plugin:${pluginId}:${randomUUID()}`,
      late.availableModelConnections(),
      signal=>query.queryAgent({...input,signal},operation,moduleId),
      input.signal,
    );
  const getExcludedSourceIds=async()=>(await modelAuthorization.view()).excludedSourceIds;
  const isBackgroundModelAuthorized=async()=>(await modelAuthorization.view()).state==='on';
  const pluginQueryAutomatic=async(input:Parameters<typeof query.queryAgent>[0],operation?:Parameters<typeof query.queryAgent>[1],moduleId?:Parameters<typeof query.queryAgent>[2])=>{
    const checkAuthority=async()=>{
      const authorityView=await modelAuthorization.view();
      let message:string|undefined;
      if(authorityView.state!=='on'){
        message='Background model processing needs owner authorization';
      }else if(authorityView.excludedSourceIds.length&&input.evidenceIds?.length){
        const excluded=new Set(authorityView.excludedSourceIds);
        const disclosures=await modelAuthorizationHost.disclosure(input.evidenceIds);
        if(disclosures.some(disclosure=>excluded.has(disclosure.sourceId))){
          message='Background model processing excludes one or more selected sources';
        }
      }
      if(message)throw new ProviderFailure(
        {category:'blocked',code:'background_model_authorization_required',executionStarted:false,admissionWaiting:true,retryAfterMs:BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS},
        message,
      );
    };
    await checkAuthority();
    const result=await withQueryAuthority(checkAuthority,()=>query.queryAgent({...input,executionLane:'background'},operation??'insight',moduleId??'insights'));
    await checkAuthority();
    return result;
  };
  resources.defer(()=>shutdownVectorWorkerPool());
  const insightAutoAnalyzer=new InsightAutoAnalyzer({
    schedule:new InsightSchedule(store,executor),
    isModelConfigured:()=>agent.configured,
    isBackgroundAuthorized:isBackgroundModelAuthorized,
    enabled:dependencies?.backgroundWorker!==false,
  });
  resources.beforeClose(()=>insightAutoAnalyzer.close());
  const notifyInsightCaptures=async(ids:readonly string[])=>{
    if(!ids.length)return;
    insightAutoAnalyzer.notifyContentChanged(await store.captureTimes(ids));
  };
  resources.defer(store.onEvidenceInvalidated((ids,deleted)=>{if(ids&&!deleted)return notifyInsightCaptures(ids);}));
  resources.defer(invalidation.subscribe('itemUpdated',event=>{if(event.captureId)return notifyInsightCaptures([event.captureId]);}));
  resources.defer(invalidation.subscribe('contentChanged',async event=>{
    if(event.occurredAt?.length)insightAutoAnalyzer.notifyContentChanged(event.occurredAt);
    if(event.materialIds?.length){
      insightAutoAnalyzer.notifyContentChanged(await materials.contextTimes(event.materialIds));
    }
  }));
  pluginCenter.onPluginStall=(pluginId,durationMs,label)=>{
    diagnostics.record('request.event_loop_stall',{category:'timeout',reason:'plugin_sync_stall',problem:`${pluginId}:${label}`,durationMs:Math.round(durationMs)},'warn');
  };
  const factStream=new FactStreamReader(store,{getExcludedSourceIds});
  const insightCordisServices=await installInsightCordisHostServices(backendContext,{
    pagesChanged:()=>{if(!serverLifecycle.isClosing())publish(()=>invalidation.bumpProjection(PLUGIN_BUILDS_REVISION));},
    factStream:{db:store.db,facts:factStream,defaultTimeZone:ownerDefaultTimeZone,getExcludedSourceIds},
    ingest:{
      submitCapture:async input=>{
        const res=await ingress.pipeline.ingest(canonicalIngestEnvelopeSchema.parse(input));
        return {id:res.id,duplicate:res.deduplicated||res.shadowed};
      },
    },
    model:{
      isConfigured:()=>agent.configured,
      queryInteractive:pluginQueryInteractive,
      queryAutomatic:pluginQueryAutomatic,
    },
    autoAnalyzer:insightAutoAnalyzer,
    routes:{ownerGuard:pluginOwner,routeRegistry:routes},
    circuitBreaker:pluginCenter.circuitBreaker,
  });
  for(const insightPlugin of [
    createClimateMapHostPlugin(true,()=>invalidation.bumpProjection(CLIMATE_MAP_REVISION)),
    createBrowsingFootprintHostPlugin(),
    createSpendingLedgerHostPlugin(true),
    createTimeAllocationHostPlugin(),
    createLifePulseHostPlugin(),
  ]){
    await pluginCenter.registerPlugin(insightPlugin.build);
    insightCordisServices.routes.registerFeatureRoute(insightPlugin.routeFor(insightCordisServices.routes));
  }
  const agentViewPlugin=createAgentViewHostPlugin({archiveReader,diagnostics,evidenceReader,
    readRevision:async()=>JSON.stringify([await store.contextRevision(),evidenceReader.authorityEpoch()]),
  });
  await pluginCenter.registerPlugin(agentViewPlugin.build);
  insightCordisServices.routes.registerFeatureRoute(agentViewPlugin.routeFor(insightCordisServices.routes));
  // The same hosted control owns trusted builds and installed packages. Restore
  // only after connector and Memory consumers have attached their live ports.
  await pluginControl.startBuilds();
  registerPluginControlHttp(app,{plugins:pluginCenter,bindings:memoryBindingControl.port,automation:memoryAutomation,uiPagesConfig:()=>({revision:configService.view().revision,pinnedPages:configService.current(uiConfigDomain).pinnedPages}),owner:request=>{assertRequestActive(request);if(credential(request))throw new StoreError('Owner authorization is required for plugin control',403);}});
  const ownerAudioGuard=(request:FastifyRequest)=>{assertRequestActive(request);if(credential(request))throw new StoreError('Owner authorization is required',403);};
  registerCalibrationSampleRoutes(app,{dataDir:facts.dataDir,owner:ownerAudioGuard});
  registerOwnerIdentityRoutes(app,ownerIdentity,ownerAudioGuard,{
    preview:async()=>(await scanIdentityReprocessCandidates(store,ownerIdentity.get(),materials,id=>memories.isCurrentEvidence(id))).summary,
    reprocess:async()=>{
      const identity=ownerIdentity.get();
      const scan=await scanIdentityReprocessCandidates(store,identity,materials,id=>memories.isCurrentEvidence(id));
      const fp=scan.summary.identityFingerprint;
      if(!scan.candidates.length)return {queued:0,jobIds:[],supersededMemoryIds:[],identityFingerprint:fp};
      const profile=modelSettings.select('memory');
      const runAutomatically=agent.configuredFor(profile.id);
      const jobIds:string[]=[];
      let queued=0;
      const runTag=randomUUID().slice(0,8);
      for(let offset=0;offset<scan.candidates.length;offset+=IDENTITY_REPROCESS_CANDIDATES_PER_BATCH){
        const slice=scan.candidates.slice(offset,offset+IDENTITY_REPROCESS_CANDIDATES_PER_BATCH);
        const batchEvidence=[...new Set(slice.flatMap(candidate=>candidate.evidenceIds))];
        if(!batchEvidence.length)continue;
        const originKey=`${IDENTITY_REPROCESS_ORIGIN_PREFIX}${fp}:${offset/IDENTITY_REPROCESS_CANDIDATES_PER_BATCH}:${runTag}`;
        const created=await modelAuthorizationHost.manual('owner-identity-reprocess:'+randomUUID(),late.availableModelConnections(),()=>memoryPipeline.reprocessOwnerInputs({
          evidenceIds:batchEvidence,originKey,modelProfileId:profile.id,modelOverride:modelSettings.view().defaultModels?.memory,
        },()=>ownerIdentity.get().fingerprint===identity.fingerprint,runAutomatically));
        jobIds.push(created.id);
        queued+=slice.length;
      }
      return {queued,jobIds,supersededMemoryIds:[],identityFingerprint:fp};
    },
  });
  registerContextAnnotationRoutes(app,{
    store,
    annotations:materials.annotations,
    owner:ownerAudioGuard,
    syncSourceRecord:async sourceId=>{await sources.contexts.syncSourceRecord(sourceId);},
    refreshMaterial:async materialId=>{const ref=await materials.refreshItemAnnotation(materialId);await invalidation.onItemAnnotated({targetType:'item',targetId:materialId,materialId,changed:Boolean(ref)});return ref;},
    refreshSourceMaterials:async sourceId=>{const ids=await materials.refreshSourceAnnotation(sourceId);await invalidation.onSourceAnnotated({sourceId,materialIds:ids});return ids;},
    findMaterialsForCapture:captureId=>materials.findMaterialIdsForCapture(captureId),
    getSourceOwnerRelation:async sourceId=>{try{return (await sources.getSource(sourceId)).ownerRelation??null;}catch(error){if(!isAbsentSource(error))throw error;return null;}},
    reprocess:async({materialIds,captureIds,originKey})=>{
      const evidenceIds=new Set<string>();
      for(const matId of materialIds){
        const mat=await materials.get(matId);
        if(!mat||mat.coverage.state!=='complete')continue;
        for(const id of await materials.evidenceIds(mat.ref))evidenceIds.add(id);
      }
      for(const capId of captureIds??[])evidenceIds.add(capId);
      const allIds=[...evidenceIds];
      if(!allIds.length)return [];
      const profile=modelSettings.select('memory');
      const runAutomatically=agent.configuredFor(profile.id);
      const jobIds:string[]=[];
      const chunkSize=200;
      for(let offset=0;offset<allIds.length;offset+=chunkSize){
        const chunk=allIds.slice(offset,offset+chunkSize);
        const key=allIds.length>chunkSize?`${originKey}:${offset/chunkSize}`:originKey;
        try{
          const created=await modelAuthorizationHost.manual('owner-annotation:'+randomUUID(),late.availableModelConnections(),async()=>{
            const job=await memoryPipeline.create({
              evidenceIds:chunk,
              originKey:key,
              modelProfileId:profile.id,
              modelOverride:modelSettings.view().defaultModels?.memory,
            });
            if(runAutomatically)memoryPipeline.startOnCommit(job.id);
            return job;
          });
          jobIds.push(created.id);
        }catch{
          // Saving an owner annotation must never fail when a material is not ready or models are unconfigured.
        }
      }
      return jobIds;
    },
  });
  registerHotwordRoutes(app,hotwords,ownerAudioGuard);
  registerVoiceprintRoutes(app,voiceprints,ownerAudioGuard);
  registerRefinementRoutes(app,refinement,ownerAudioGuard);
  registerAuxiliaryAsrRoutes(app,auxiliaryAsr.port,ownerAudioGuard);
  app.get('/api/local-image-processing',async request=>{assertRequestActive(request);if(credential(request))throw new StoreError('Owner authorization is required for plugin control',403);return localImages.state();});
  routes.add('mote.media',(app:FastifyInstance,scope)=>{mediaPreparationFeature({connections,credential,mediaRange,store,mediaPreparation:()=>mediaPreparation}).mount(app,scope!);mediaModelsFeature({mediaAssets,media,runtimeStatus:async role=>{const {runtimeReady,missingDependencies}=await mediaPreparation.status(role);return {runtimeReady,...(missingDependencies?{missingDependencies}:{})};}}).mount(app,scope!);});
  prepareSourceFeatureRoutes({
    routes,
    files:{withMediaOwnerBatch,withMediaOwnerIntent,processing,ingress,sourceOwner,credential,evidenceReader,diagnostics,setPlaybackAuthorization:authorize=>{late.playbackAuthorization=authorize;},filesSource:filesPlatform},
    capture:{store,configService,connections,credential,assertRequestActive,diagnostics,evidenceReader,files,ingress,executor,maintenanceWorker},
    sources:{credential,evidenceReader,sources,store,materials,sourcePipelines,noteProjection:notesSource.projection},
    notes:{assertRequestActive,connections,credential,diagnostics,files,ingress,notesSource,notesCapture},
  });
  routes.add('mote.sync',(app:FastifyInstance)=>syncIngress.routes(app,{
    request:(request:FastifyRequest)=>pins.get(request),
    requestSignal:authorizationPlatform.requestSignal,
    collector:request=>{
      const c=credential(request);
      if(!c)return;
      if(c.scope!=='collector'||!c.deviceId||!c.platform)throw new StoreError('Sync requires owner or collector access',403);
      return {id:c.id,assertSource:(id,registration)=>connections.assertSyncSource(c,id,registration)};
    },
  }));
  routes.add('mote.developer-access',developerAccessFeature({host:developerAccess,credential,connectionIdentity}));
  await installFeatureRoutes(featureRoutes,routes.routes(DEFAULT_FEATURE_ORDER,id=>agentFeatures.dispose(id)));
  await configurationPlatform.start();
  diagnostics.record('server.started');
  installServerLifecycleHooks(app,{lifecycle:serverLifecycle,configurationPlatform,sourcePipelines,executionPlatform,eventLoop,queryRuns,memoryLifecycleService,memoryPhasePipeline,resources,diagnostics});
  // Rebuilding built-in registrations before readers exist is not a change.
  // Shutdown disables notifications before any registration is disposed.
  late.catalogChangesEnabled=true;
  let backgroundStarted=false;
  const startBackgroundWork=()=>{
    if(backgroundStarted)return;
    backgroundStarted=true;
    startDispatch();
    for(const tick of deferredBackgroundTicks.splice(0))tick();
  };
  if(!deferBackgroundStart)startDispatch();
  return {app,startBackgroundWork,backendContext,foundation,configurationBootstrap:facts,deletion:store.deletion,batchProcessing,assistantTasks,assistantChanges,assistantRoutines,sourceIntegration,configurationPlatform,observabilityPlatform,observabilityScope,observabilityAssembly,executionPlatform,authorizationPlatform,captureIntake,captureC04,liveRequestPins:()=>liveRequestPins,filesPlatform,evidenceReader,contextTrees,modelAuthorization,modelAuthorizationHost,configService,featureServices,featureRoutes,insightServices:workDomains.insightServices,pluginCenter,insightAutoAnalyzer,memoryBindingControl,memoryOwnerPublication,memoryAutomation,memoryIntegrationSettings,memoryRecipeSettings,memoryStrategies,processingServices,sourcePipelines,executor,workflows,perception,actions:workDomains.actions,actionsServices:workDomains.actionsServices,store,sources,files,processing,materials,materialMemoryWork,materialOrganizer,memories,archivedFiles,imports,importServices,memoryPipeline,indexer,agent,diagnostics,connections,developerAccess,modelSettings,insightRuns:workDomains.insightRuns,lifecycle,working,activity:workDomains.activity,activityServices:workDomains.activityServices,conversations,assistantDrafts,queryRuns,queryRunServices,queryServices:queryRuntimeServices,query};
  }catch(error){
    const failures:unknown[]=[];
    await resources.stop();
    if(startupApp)try{await startupApp.close();}catch(cleanup){failures.push(cleanup);}
    try{await resources.close();}catch(cleanup){failures.push(cleanup);}
    if(failures.length){
      // A failing subsystem may already report the [cause, ...cleanup] aggregate
      // shape. Extend that list so startup cleanup never hides the original cause.
      const startup=error instanceof AggregateError&&error.cause!==undefined?error:undefined;
      throw new AggregateError([...(startup?startup.errors:[error]),...failures],'Server initialization and disposal failed',{cause:startup?startup.cause:error});
    }
    throw error;
  }
}
