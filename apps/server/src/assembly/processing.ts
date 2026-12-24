import {sourceContextPins} from '@mote/shared';
import {asyncMap} from '../async-collections.js';
import {withQueryAuthority} from '../query-authority.js';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {Context,Plugin} from '@deepseek-ai/cordis';
import type {ContextReader,QueryInput} from '@mote/agent';
import type {QueryAgent} from '../query-agent.js';
import type {CaptureRecord,TokenUsage,UsageReceipt} from '@mote/shared';
import type {ModelSettings} from '@mote/shared/models';
import {mediaConfigDomain,serverConfigDomain,storageConfigDomain,type ConfigurationBootstrap} from '../config.js';
import type {MediaConfiguration} from '../media-configuration.js';
import type {ConfigService} from '../config-service.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {ServerResources} from '../server-resources.js';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import type {ExecutionEngine} from '../execution-engine.js';
import type {UsageLedger} from '../usage.js';
import type {MaterialStore} from '../materials.js';
import type {SourcePipelineRuntime} from '../source-pipelines.js';
import type {SourceContextStore} from '../source-context.js';
import type {FileStore} from '../files.js';
import type {ModelSettingsStore} from '../model-settings.js';
import type {ModelAgentFactory,ModelAgentIdentity} from '../model-agent.js';
import type {AgentRuntimeRegistry} from '../agent-runtime-registry.js';
import type {BackgroundModelAuthorization} from '../background-model-authorization.js';
import {captureModelIdentity,type ModelAuthorizationHost} from '../model-authorization-host.js';
import {modelConfiguration} from '../model-configuration.js';
import {requestLocale} from '../i18n.js';
import {assertSourceContextDeclarationsIntact,assertSourceContextDependencies,combineSourceContextDependencies,sourceContextDependenciesCurrent} from '../source-context-lineage.js';
import type {ModelProcessingAuthority} from '../model-processing-authority.js';
import {MediaAssets} from '../media-assets.js';
import {MediaPreparation} from '../media-preparation.js';
import type {ServerFoundation,ServerRouteRegistry} from '../foundation.js';
import {vaultStorageRoutes} from '../plugins/vault-storage-routes.js';
import {createProcessingServices} from '../plugins/processing-services.js';
import {createImageProcessingRoutes,createImageProcessingService,imageProcessingServiceForAssembly,registerImageProcessingServiceForAssembly} from '../plugins/image-processing-service.js';
import type {FileAnalysis,FileProcessing,TranscriptionProvider} from '../file-processing.js';
import type {PluginCenter} from '../plugin-center.js';
import {createLocalImageProcessing,LOCAL_IMAGE_PROCESSING_INSTANCE,localImageProcessingSelection} from '../plugins/local-image-processing.js';
import {HotwordService,registerBuiltinHotwordProviders} from '../hotwords.js';
import {VoiceprintService} from '../voiceprints.js';
import {createVoiceprintIdentityPlugin} from '../plugins/voiceprint-identity.js';
import {createAuxiliaryAsrPlugin} from '../plugins/auxiliary-asr.js';
import {TranscriptRefinementService} from '../transcript-refinement.js';

export type AdmittedUsageMeter=(...args:Parameters<UsageLedger['start']>)=>{
  run<T>(task:()=>Promise<T>):Promise<T>;
  update(tokens:TokenUsage):void;
  completed():Promise<UsageReceipt>|undefined;
  failed(error:unknown):Promise<UsageReceipt>|undefined;
};

export type FileModelResolver=(settings:Parameters<FileAnalysis>[2])=>{settings:ModelSettings;identity:ModelAgentIdentity};

export interface MediaAssemblyDependencies {
  readonly bootstrap:ConfigurationBootstrap;
  readonly store:Store;
  readonly configService:ConfigService;
  readonly resources:ServerResources;
  readonly backgroundWorker?:boolean;
  readonly prepareMediaRuntime?:ConstructorParameters<typeof MediaPreparation>[0]['prepare'];
}

/** Construct MediaAssets and MediaPreparation directly. */
export async function assembleMedia(dependencies:MediaAssemblyDependencies){
  const {bootstrap,store,configService,resources}=dependencies;
  const selected=configService.current(mediaConfigDomain),media={...selected,modelDirectory:selected.modelDirectory?resolve(bootstrap.baseDir,selected.modelDirectory):join(store.directory,'media-models')};
  const mediaAssets=new MediaAssets(media.modelDirectory);
  let mediaAssetsActive=true;
  const assertAssetsActive=()=>{if(!mediaAssetsActive)throw new StoreError('Media assets service is unavailable',503);};
  const install=mediaAssets.install.bind(mediaAssets),installAsync=mediaAssets.installAsync.bind(mediaAssets),importBundle=mediaAssets.importBundle.bind(mediaAssets);
  mediaAssets.install=(...args:Parameters<MediaAssets['install']>)=>{assertAssetsActive();return install(...args);};
  mediaAssets.installAsync=(...args:Parameters<MediaAssets['installAsync']>)=>{assertAssetsActive();return installAsync(...args);};
  mediaAssets.importBundle=(...args:Parameters<MediaAssets['importBundle']>)=>{assertAssetsActive();return importBundle(...args);};
  resources.beforeClose(()=>{mediaAssetsActive=false;});
  resources.defer(()=>mediaAssets.close());
  const runtimeRoot=join(dirname(configService.path),'media-runtime');
  const mediaPreparation=new MediaPreparation({
    runtime:configService.current(serverConfigDomain).runtime,media,assets:mediaAssets,runtimeRoot,
    ...(dependencies.prepareMediaRuntime?{prepare:dependencies.prepareMediaRuntime}:{}),
  });
  const identity=()=>{const document=configService.document();return JSON.stringify([document.media,(document.server as {runtime?:string})?.runtime]);};
  const initial=identity();
  const unsubscribeConfig=configService.onChange(()=>{try{if(identity()!==initial)mediaPreparation.invalidate();}catch{mediaPreparation.invalidate();}});
  resources.beforeClose(()=>mediaPreparation.invalidate());
  resources.defer(async()=>{unsubscribeConfig();await mediaPreparation.close();});
  if(dependencies.backgroundWorker)mediaPreparation.resume();
  return Object.freeze({mediaAssets,mediaPreparation,media});
}

/** Bind the optional local-image intake plugin to the control and media owners. */
export async function assembleLocalImages({plugins,mediaAssets,mediaPreparation,processing,media,usage}:{plugins:PluginCenter;mediaAssets:MediaAssets;mediaPreparation:MediaPreparation;processing:FileProcessing;media:MediaConfiguration;usage:UsageLedger}){
  const committed=await plugins.control.observeBuild(LOCAL_IMAGE_PROCESSING_INSTANCE);
  const local=createLocalImageProcessing({
    desired:()=>committed()?.desired,
    modelStatus:async()=>{const value=await mediaPreparation.status('local-image');return {...mediaAssets.status('local-image'),runtimeReady:value.runtimeReady};},
    createWorker:signal=>({
      prepare(){},
      async start(){
        let value=await mediaPreparation.start('local-image',false);
        while(!value.runtimeReady){
          signal.throwIfAborted();
          if(['failed','cancelled','unsupported'].includes(value.state))throw new StoreError('Local image worker is unavailable',503);
          await delay(100,undefined,{signal});value=await mediaPreparation.status('local-image');
        }
      },
      quiesce(){},async stop(){await mediaPreparation.stop('local-image');},dispose(){},
    }),
  });
  await plugins.registerPlugin(local.registration);
  if(!await plugins.control.build(LOCAL_IMAGE_PROCESSING_INSTANCE))await plugins.control.saveBuild({id:LOCAL_IMAGE_PROCESSING_INSTANCE,packageId:localImageProcessingSelection.packageId,
    installationId:randomUUID(),revision:1,desired:null,retired:false,observed:'stopped',blockers:[],operationId:'builtin-local-image'});
  await imageProcessingServiceForAssembly(processing).bindLocalImages({selection:local.selection,media,usage});
  return local.port;
}

export interface ProcessingAssemblyDependencies {
  readonly foundation:ServerFoundation;
  readonly routes:ServerRouteRegistry;
  readonly store:Store;
  readonly media:MediaConfiguration;
  readonly configService:ConfigService;
  readonly diagnostics:ServerDiagnostics;
  readonly executor:ExecutionEngine;
  readonly backendContext:Context;
  readonly resources:ServerResources;
  readonly materials:MaterialStore;
  readonly sourcePipelines:SourcePipelineRuntime;
  readonly files:FileStore;
  readonly sourceContexts:SourceContextStore;
  readonly mediaAssets:MediaAssets;
  readonly mediaPreparation:MediaPreparation;
  readonly archivedFiles:import('../archived-files.js').ArchivedFileStore;
  readonly indexer?:import('../plugins/central-contracts.js').RetrievalIndex;
  readonly withMediaOwnerBatch:<T>(ids:readonly string[],task:()=>T)=>Promise<T>;
  readonly withMediaOwnerIntent:<T>(id:string,task:()=>Promise<T>|T)=>Promise<T>;
  readonly plugins?:readonly Plugin[];
  readonly modelAuthorization:BackgroundModelAuthorization;
  readonly modelAuthorizationHost:ModelAuthorizationHost;
  readonly modelSettings:ModelSettingsStore;
  readonly factory:ModelAgentFactory;
  readonly admittedUsage:AdmittedUsageMeter;
  readonly transcriptionProvider?:TranscriptionProvider;
}

/** ProcessingRuntime, the media work authority and FileProcessing. */
export async function assembleProcessing(dependencies:ProcessingAssemblyDependencies){
  const {foundation,routes,store,media,configService,diagnostics,executor,backendContext,resources,materials,sourcePipelines,files,sourceContexts,mediaAssets,mediaPreparation,archivedFiles,indexer,withMediaOwnerBatch,withMediaOwnerIntent,modelAuthorization,modelAuthorizationHost,modelSettings,factory,admittedUsage}=dependencies;
  const mediaModelAuthority:ModelProcessingAuthority=async(request,signal,task)=>{
    const original=captureModelIdentity(request.captureId);
    const execute=async(authorizedSignal:AbortSignal)=>{
      const assertCurrent=async()=>{
        authorizedSignal.throwIfAborted();await modelAuthorization.assertCurrent(request.connection);
        if(request.stage==='file-review'){
          if(!request.ownerIntentId||!request.connection)throw new StoreError('Owner authorization required for file review',403);
          const ids=new Set([request.captureId,...request.reviewEvidenceIds??[]]),records=await store.evidenceMetadata([...ids]);
          if(records.length!==ids.size||(await store.currentEvidenceIds([...ids])).size!==ids.size)throw new StoreError('Review evidence changed',409);
          const excluded=new Set((await modelAuthorization.view()).excludedSourceIds);
          if(records.some(r=>excluded.has(r.provenance?.sourceId??'device:'+r.deviceId)))throw new StoreError('Source excluded from model processing',403);
          return;
        }
        if(!await store.isCurrentEvidence(request.captureId))throw new StoreError('Media original is no longer available',409);
        const records=await store.evidence([request.captureId]);if(!records.length)throw new StoreError('Media original is unavailable',409);
        await modelAuthorization.assertDisclosure(records.map(record=>({sourceId:record.provenance?.sourceId??'device:'+record.deviceId})));
      };
      await assertCurrent();const result=await withQueryAuthority(assertCurrent,()=>task(authorizedSignal,assertCurrent));await assertCurrent();return result;
    };
    if(request.ownerIntentId){await modelAuthorization.assertOwnerIntent(request.ownerIntentId,original);return modelAuthorization.run(request.ownerIntentId,execute,signal);}
    return modelAuthorizationHost.automatic('automatic-media:'+request.captureId,'file',[original],execute,signal);
  };
  mediaModelAuthority.ownerIntent=id=>modelAuthorization.ownerIntent(captureModelIdentity(id));
  mediaModelAuthority.deniedOriginal=id=>modelAuthorization.deniedOriginal(captureModelIdentity(id));
  const resolveFileModel:FileModelResolver=settings=>{
    const profile=modelSettings.select('file');
    let selected=profile.settings;
    const identity:ModelAgentIdentity=settings.analysisModel?{kind:'file-service',id:settings.analysisModel.id}:{kind:'profile',id:profile.id};
    if(settings.analysisModel){
      const m=settings.analysisModel;
      selected={...selected,provider:'custom',protocol:'openai-completions',baseUrl:m.endpoint,model:m.model,apiKey:m.apiKey??'',headers:{},extraBody:{},allowUnauthenticatedLocal:m.execution==='local',reasoningEffort:'auto',serviceTier:undefined};
    }
    return {settings:structuredClone(selected),identity};
  };
  const analyzeFile:FileAnalysis=async(records,prompt,settings,signal,host,validateOutput,options)=>{
    const livePins=new Map<string,boolean>();
    const pinKey=(pin:import('@mote/shared').SourceContextDeclaration)=>JSON.stringify([pin.kind,pin.sourceId,pin.version,pin.fingerprint]);
    const currentRecords=async()=>{
      await options?.reviewAuthority?.();
      const current=await asyncMap(records,async record=>({...record,...(record.provenance?{attributionContext:await materials.contextForEvidence(record as CaptureRecord)}:{})}));
      for(const record of current)for(const pin of sourceContextPins(record.attributionContext)){
        await assertSourceContextDeclarationsIntact(sourceContexts,[pin]);
        livePins.set(pinKey(pin),await sourceContextDependenciesCurrent(sourceContexts,[pin]));
      }
      await options?.reviewAuthority?.();
      return current;
    };
    const scoped:ContextReader={search:async()=>currentRecords(),timeline:async args=>{
      const offset=args.cursor===undefined?0:Number(args.cursor);if(!Number.isSafeInteger(offset)||offset<0||offset>records.length)throw new StoreError('Invalid file analysis cursor');
      const limit=Math.min(100,Math.max(1,args.limit??8)),items=(await currentRecords()).slice(offset,offset+limit);
      return {items,nextCursor:offset+items.length<records.length?String(offset+items.length):null};
    },evidence:async args=> (await currentRecords()).filter(r=>args.ids.includes(r.id)),activity:async()=>({}),devices:async()=>[]};
    const resolved=settings.modelSnapshot?{settings:settings.modelSnapshot,identity:settings.modelIdentity}:resolveFileModel(settings);
    if(!resolved.identity)throw new StoreError('File model snapshot identity is missing',409);
    const selected=resolved.settings,identity=resolved.identity;
    const meter=admittedUsage(selected.provider,selected.model,'file-analysis',{agentId:'file-analysis',moduleId:'files',skillId:null,...host});
    let model:QueryAgent|undefined;
    const request:QueryInput={question:prompt,language:requestLocale.getStore()??'zh-CN',signal,traceContext:host,onUsage:meter.update,validateOutput,
      // Deliver the owner's bounded review page as untrusted evidence on the
      // first turn. A valid empty proposal need not perform a tool read.
      ...(options?.reviewAuthority?{evidenceIds:records.map(record=>record.id),assertContextAuthority:()=>signal?.throwIfAborted()}:{}),
      ...(options?.responseMode?{responseMode:options.responseMode}:{}),
      ...(options?.structuredAnswer?{structuredAnswer:options.structuredAnswer}:{}),
      onSourceContextDependencies:pins=>{
        const current=combineSourceContextDependencies([request.contextSourceContextDependencies,pins]);
        request.contextSourceContextDependencies=current;
      },
      isLiveSourceContextPin:pin=>{
        const live=livePins.get(pinKey(pin));
        if(live===undefined)throw new StoreError('Source context was not read in this request',409);
        return live;
      },
    };
    const revalidate=async()=>{
      await options?.reviewAuthority?.();
      await assertSourceContextDependencies(sourceContexts,request.contextSourceContextDependencies);
    };
    try{model=await factory(selected,scoped,undefined,identity);await revalidate();
      const result=await withQueryAuthority(revalidate,()=>meter.run(()=>model!.query(request)));
      const pins=combineSourceContextDependencies([request.contextSourceContextDependencies,result.sourceContextDependencies]);
      await assertSourceContextDependencies(sourceContexts,pins);
      return {...result,...(pins.length?{sourceContextDependencies:pins}:{}),usage:await meter.completed()};}
    catch(error){await meter.failed(error);throw error;}finally{await model?.close();}
  };
  const semanticFingerprint=()=>{const selected=modelSettings.select('memory');return modelConfiguration(selected.id,selected.settings,modelSettings.view().revision).fingerprint;};
  const voiceprints=new VoiceprintService(store,configService);
  const voiceprintPlugin=createVoiceprintIdentityPlugin(voiceprints);
  const auxiliaryAsr=createAuxiliaryAsrPlugin(store,{configService});
  let hotwords:HotwordService|undefined;
  let refinement:TranscriptRefinementService|undefined;
  const processingServices=createProcessingServices({
    store,files,configService,diagnostics,executor,backendContext,materials,sourcePipelines,mediaAssets,mediaPreparation,
    ...(dependencies.transcriptionProvider?{transcriptionProvider:dependencies.transcriptionProvider}:{}),
    ...(dependencies.plugins?.length?{plugins:dependencies.plugins}:{}),
    media,modelAuthority:mediaModelAuthority,analyze:analyzeFile,analysisSnapshot:resolveFileModel,
    analysisRevision:()=>modelSettings.view().revision,semanticFingerprint,
    hotwordsForFile:file=>hotwords?.selectForRecording({title:file.title,sourceId:file.sourceId})??[],
    onDiarizationCommitted:async event=>{
      if((await voiceprintPlugin.port.state()).enabled&&event.diarization.embeddings?.length){
        await voiceprintPlugin.port.service.ingestDiarization({captureId:event.captureId,artifactId:event.artifactId,title:event.title,embeddings:event.diarization.embeddings});
      }
    },
    refineTranscript:context=>refinement?refinement.refine(context):Promise.resolve(null),
  });
  resources.beforeClose(()=>processingServices.quiesce('shutdown'));
  resources.defer(()=>processingServices.close());
  await processingServices.prepare(foundation.hostScope);
  const {workflows,processing}=processingServices;
  hotwords=new HotwordService(store,processing.runtime.hotwords);
  const disposeHotwordProviders=registerBuiltinHotwordProviders(processing.runtime.hotwords,store);
  resources.defer(disposeHotwordProviders);
  refinement=new TranscriptRefinementService(store,hotwords,auxiliaryAsr.port,configService);
  processing.onHotwordCaptured=async entry=>{
    await hotwords?.upsert({term:entry.term,tier:'T1',source:'transcript-edit',weight:10,...(entry.alias?{aliases:[entry.alias]}:{})});
  };
  processingServices.start();
  routes.add('mote.processing',app=>processingServices.routes(app));
  const imageRoutes=createImageProcessingRoutes({withMediaOwnerBatch,withMediaOwnerIntent});
  const imageService=createImageProcessingService({
    store,processing,executor,configService,materials,mediaAssets,media,modelAuthority:mediaModelAuthority,
    modelSettings,resolveFileModel,factory,admittedUsage,diagnostics,
  });
  resources.beforeClose(()=>imageService.quiesce('shutdown'));
  resources.defer(async()=>{try{await imageService.close();}finally{imageRoutes.deactivate();}});
  await imageService.prepare(foundation.hostScope);
  imageService.start();
  imageRoutes.activate(imageService.port);
  routes.add('mote.media',app=>imageRoutes.mount(app));
  routes.add('mote.storage',vaultStorageRoutes({archivedFiles,config:{dataDir:store.directory,maxExportBytes:configService.current(storageConfigDomain).maxExportBytes},diagnostics,files,indexer,store}));
  registerImageProcessingServiceForAssembly(imageService,processing);
  return Object.freeze({workflows,processing,resolveFileModel,mediaModelAuthority,processingServices,imageProcessingService:imageService,hotwords,voiceprints,voiceprintPlugin,auxiliaryAsr,refinement});
}

export interface PerceptionAssemblyDependencies {
  readonly store:Store;
  readonly configService:ConfigService;
  readonly executor:ExecutionEngine;
  readonly resources:ServerResources;
  readonly materials:MaterialStore;
  readonly mediaAssets:MediaAssets;
  readonly processing:FileProcessing;
  readonly mediaModelAuthority:ModelProcessingAuthority;
  readonly resolveFileModel:FileModelResolver;
  readonly modelSettings:ModelSettingsStore;
  readonly factory:ModelAgentFactory;
  readonly agent:AgentRuntimeRegistry;
  readonly admittedUsage:AdmittedUsageMeter;
}

export function assemblePerception(dependencies:PerceptionAssemblyDependencies){
  const service=imageProcessingServiceForAssembly(dependencies.processing);
  service.bindAgent(id=>dependencies.agent.configuredFor(id));
  const perception=service.perceptionForAssembly;
  return Object.freeze({perception});
}
