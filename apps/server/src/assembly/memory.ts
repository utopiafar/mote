import {asyncEvery} from '../async-collections.js';
import type {AgentOptions,QueryInput} from '@mote/agent';
import {skillCatalog,codexContextCapacity} from '@mote/agent';
import {assertMemoryRequestFits,httpMemoryRequestCapacity,memoryRequestUsage,type MemoryRequestCapacity} from '../memory-request-budget.js';
import type {ServerRouteRegistry} from '../foundation.js';
import type {QueryResult} from '@mote/shared';
import {declaredContextWindow,queryModelBudget} from '../query-model-budget.js';
import type {ModelSettings} from '@mote/shared/models';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {sha256,StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import type {ConnectionCredential} from '../connections.js';
import type {AssistantCommitments} from '../assistant-commitments.js';
import {registerMemoryAssociationRoutes} from '../features/memory/associations.js';
import {actionsConfigDomain,memoryConfigDomain,notificationsConfigDomain,perceptionConfigDomain} from '../config.js';
import {resolveDefaultTimeZone} from '../timezone-resolution.js';
import type {ConfigService} from '../config-service.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {ServerResources} from '../server-resources.js';
import type {ExecutionEngine} from '../execution-engine.js';
import type {UsageLedger} from '../usage.js';
import type {PluginCenter} from '../plugin-center.js';
import type {PluginCliRuntimeHost} from '../plugins/cli-runtime-host.js';
import {modelsConfigDomain,type ModelSettingsStore} from '../model-settings.js';
import type {AgentRuntimeRegistry} from '../agent-runtime-registry.js';
import type {BackgroundModelAuthorization,ModelConnection} from '../background-model-authorization.js';
import {agentModelConnection,type ModelAuthorizationHost} from '../model-authorization-host.js';
import type {ExecutionSettings} from '../execution-settings.js';
import type {MaterialStore} from '../materials.js';
import type {FileStore} from '../files.js';
import type {MaterialMemoryWork} from '../material-memory-work.js';
import type {SourcePipelineRuntime} from '../source-pipelines.js';
import type {MemoryInputAccess} from '../evidence-read-ports.js';
import type {ContextTreeRegistry} from '../context-trees.js';
import {openEvidenceMemoryRecords,queryWithMemoryValidationFeedback,type MemoryStore} from '../memory.js';
import type {ConversationRepository as Conversations,OwnerQuestionsPort} from '../plugins/central-contracts.js';
import {EvidenceExposurePolicy} from '../evidence-exposure.js';
import {memoryIntegrationImageInputs} from '../memory-image-grants.js';
import {MemoryStrategies,defaultMemoryStrategyContribution,installMemoryStrategyContributions} from '../memory-strategies.js';
import {MemoryRecipeSettings} from '../memory-recipe-settings.js';
import {MemoryIntegrationSettings} from '../memory-integration-settings.js';
import {MemoryAutomation} from '../memory-automation.js';
import {createConversationMemory} from '../conversation-memory.js';
import {registerMemoryControlRoutes} from '../features/memory/control.js';
import {createLocalMemoryOwnerPublication,registerMemoryExtractRoute,registerMemoryOwnerRoutes} from '../features/memory/publication.js';
import {createEvidenceDeletion,registerEvidenceDeletionForAssembly} from '../plugins/evidence-deletion.js';
import type {EvidenceDeletionAliasPort} from '../plugins/evidence-deletion.js';
import type {MemoryPipeline,MemoryModelSelection,MemoryPhasePorts} from '../memory-pipeline.js';
import type {AmbientContextResolver} from '../ambient-context.js';
import {memoryReadRanges} from '../memory-read-context.js';
import {createMemoryPhasePipeline,type MemoryPhasePipelineOptions,type MemoryPhasePipelinePlatform} from '../plugins/memory-phase-pipeline.js';
import {projectMemoryLifecycleSettings,type LifecycleExtension} from '../memory-lifecycle.js';
import {createMemoryLifecycleService} from '../plugins/memory-lifecycle-service.js';
import type {InsightRuns} from '../insight-runs.js';
import {AutomaticTopics,type TopicMemoryRead} from '../automatic-topics.js';
import {MemoryTopicsHost} from '../memory-topics-host.js';
import {createMemoryBindingControl,type MemoryBindingControlPlatform} from '../plugins/memory-binding-control.js';
import type {MemoryTopics} from '../plugins/central-contracts.js';

/** A slot a later assembly stage fills once the object exists; callbacks
 * installed earlier dereference it at call time instead of capturing a `let`
 * forward reference. */
export interface LateBinding<T>{current:T|undefined;}
export function lateBinding<T>():LateBinding<T>{return {current:undefined};}

export interface MemoryInputStageDependencies {
  readonly store:Store;
  readonly configService:ConfigService;
  readonly resources:ServerResources;
}

/** Execution/model hooks owned by the app shell but consumed only inside the
 * Memory lifecycle service. */
export interface MemoryLifecycleRuntimeDependencies {
  readonly automatic:boolean;
  readonly whenReady?:(task:()=>void)=>void;
  readonly semanticArtifacts?:(ids:string[],operationId?:string,mode?:'lifecycle')=>Promise<string[]>;
  readonly providerCooldownCheck?:()=>void;
  readonly insights?:InsightRuns|false;
  readonly insightTimeout?:()=>number|null;
  readonly query:(input:QueryInput,module:'memories'|'insights'|'conversations')=>Promise<QueryResult>;
  readonly replacements?:readonly LifecycleExtension[];
}

/** Memory strategies, recipe settings, automation and binding control inputs
 * other domains consume during their own assembly. The binding control object
 * is created here but attaches runtime collaborators and constructs its binding
 * in the runtime prepare stage; callbacks installed earlier ask the live object
 * instead of a `let` forward reference. Topics are still filled by the runtime
 * stage. */
export async function memoryInputs(dependencies:MemoryInputStageDependencies){
  const {store,configService,resources}=dependencies;
  await projectMemoryLifecycleSettings(store,configService.current(memoryConfigDomain));
  const memoryStrategies=new MemoryStrategies([]);
  const removeStrategies=installMemoryStrategyContributions(memoryStrategies,[defaultMemoryStrategyContribution]);
  resources.defer(()=>{removeStrategies();});
  const memoryRecipeSettings=new MemoryRecipeSettings(store,memoryStrategies);
  const memoryIntegrationSettings=new MemoryIntegrationSettings(store,memoryStrategies);
  const memoryAutomation=new MemoryAutomation(store);
  await memoryRecipeSettings.initialize();
  await memoryIntegrationSettings.initialize();
  await memoryAutomation.initialize();
  const memoryBindingControl=createMemoryBindingControl({store,automation:memoryAutomation});
  return Object.freeze({memoryStrategies,memoryRecipeSettings,memoryIntegrationSettings,memoryAutomation,memoryBindingControl,
    openRecords:(materials:MaterialStore,files:FileStore)=>openEvidenceMemoryRecords(store,materials,files),
    topics:lateBinding<MemoryTopics>()});
}

export interface MemoryRuntimeDependencies {
  readonly store:Store;
  readonly resources:ServerResources;
  readonly routes:ServerRouteRegistry;
  readonly configService:ConfigService;
  readonly diagnostics:ServerDiagnostics;
  readonly executor:ExecutionEngine;
  readonly memories:MemoryStore;
  readonly conversations:Conversations;
  readonly files:FileStore;
  readonly notesSource:EvidenceDeletionAliasPort;
  readonly materials:MaterialStore;
  readonly materialMemoryWork:MaterialMemoryWork;
  readonly sourcePipelines:SourcePipelineRuntime;
  readonly inputReader:MemoryInputAccess;
  readonly memoryRead:TopicMemoryRead;
  readonly contextTrees:ContextTreeRegistry;
  readonly memoryStrategies:MemoryStrategies;
  readonly memoryRecipeSettings:MemoryRecipeSettings;
  readonly memoryIntegrationSettings:MemoryIntegrationSettings;
  /** Shared owner-question ledger; the phase plugin owns the Memory provider. */
  readonly ownerQuestions:OwnerQuestionsPort;
  /** The Memory browser reads the existing commitment projection; its owner
   * guard is the ordinary request authority, not a second Memory permission. */
  readonly assistantCommitments:Pick<AssistantCommitments,'page'>;
  readonly assertRequestActive:(request:FastifyRequest)=>void;
  readonly credential:(request:FastifyRequest)=>ConnectionCredential|undefined;
  readonly modelAuthorization:BackgroundModelAuthorization;
  readonly modelAuthorizationHost:ModelAuthorizationHost;
  readonly modelSettings:ModelSettingsStore;
  readonly cliRuntimeHost?:PluginCliRuntimeHost;
  readonly availableModelConnections:()=>ModelConnection[];
  readonly queryAgent:(input:QueryInput,operation?:'query'|'insight',moduleId?:string,usageOwner?:'query'|'caller')=>Promise<QueryResult>;
  readonly agent:AgentRuntimeRegistry;
  readonly runtimeSettings:ExecutionSettings;
  readonly codex:{executable?:string;home?:string};
  readonly runModelFor:(settings:ModelSettings,connection?:ModelConnection)=>NonNullable<AgentOptions['runModel']>;
  readonly memoryConfiguration:NonNullable<MemoryModelSelection['configuration']>;
  readonly semanticContextTime?:()=>string;
  /** Extension inputs and optional test replacements registered with the lifecycle service. */
  readonly lifecycle:MemoryLifecycleRuntimeDependencies;
  /** Binding control minted by the inputs stage; this stage prepares and starts it. */
  readonly memoryBindingControl:MemoryBindingControlPlatform;
  /** The topics slot is assigned by this stage. */
  readonly topics:LateBinding<MemoryTopics>;
  /** Publishes catalog changes only during the active lifecycle. */
  readonly topicsCanPublish:()=>boolean;
  readonly conversationAvailable:()=>boolean;
  readonly scheduleMemoryTopics?:boolean;
  readonly defaultMemoryReviewMode?:'direct'|'independent';
  readonly ambientContext?:AmbientContextResolver;
  readonly understand?:MemoryPhasePorts['understand'];
  readonly query:(input:QueryInput)=>Promise<QueryResult>;
}

/** Local Memory binding control, owner publication, pipeline, lifecycle and
 * automatic topics host. */
export async function memoryRuntime(dependencies:MemoryRuntimeDependencies){
  const {store,resources,routes,configService,diagnostics,executor,memories,conversations,files,materials,materialMemoryWork,sourcePipelines,inputReader,memoryRead,contextTrees,memoryStrategies,memoryRecipeSettings,memoryIntegrationSettings,ownerQuestions,assistantCommitments,assertRequestActive,credential,modelAuthorization,modelAuthorizationHost,modelSettings,cliRuntimeHost,availableModelConnections,queryAgent,agent,runtimeSettings,memoryConfiguration,memoryBindingControl,topics,lifecycle:lifecycleRuntime,understand,query}=dependencies;
  memoryBindingControl.attach({executor,pipeline:()=>memoryPipeline,lifecycle:()=>lifecycle});
  await memoryBindingControl.prepare();
  const memoryOwnerPublication=createLocalMemoryOwnerPublication(memories);
  const evidenceDeletion=createEvidenceDeletion({captures:store,files,aliases:dependencies.notesSource});
  registerEvidenceDeletionForAssembly(store,()=>evidenceDeletion);
  const nativeRequestCapacity=(settings:ModelSettings,modelOverride?:string):MemoryRequestCapacity|undefined=>{
    const capacity=codexContextCapacity(modelOverride??settings.model,settings.contextWindow);
    return capacity?{...capacity,outputReserve:capacity.maxOutputTokens,draftTokens:settings.maxTokens}:undefined;
  };
  const requestCapacity=(profileId?:string,modelOverride?:string):MemoryRequestCapacity|undefined=>{
    const settings=modelSettings.select('memory',profileId).settings;
    return (settings.protocol==='codex-app-server'?nativeRequestCapacity(settings,modelOverride):undefined)??httpMemoryRequestCapacity({
      ...settings,declaredContextWindow:declaredContextWindow(settings,cliRuntimeHost),
    });
  };
  const nativeCapacityForRequest=(input:QueryInput):MemoryRequestCapacity|undefined=>{
    const settings=modelSettings.select('memory',input.modelProfileId).settings;
    if(settings.protocol!=='codex-app-server')return;
    const capacity=nativeRequestCapacity(settings,input.modelOverride);
    return capacity&&input.traceContext?.phase==='review'&&input.modelBudget?.contextWindowSource==='configured'
      ?{...capacity,contextWindow:input.modelBudget.contextWindow}:capacity;
  };
  const boundedQuery:typeof query=async input=>{
    const capacity=nativeCapacityForRequest(input);
    if(capacity){
      assertMemoryRequestFits(input,await memories.readEvidence(input.evidenceIds??[]),capacity);
      if(input.traceContext?.phase==='review'&&input.modelBudget?.contextWindowSource==='configured'){
        diagnostics.agentTrace({type:'memory.review_budget',stage:'starting',payload:{
          contextWindow:capacity.contextWindow,outputReserve:capacity.maxOutputTokens,
        }},input.traceContext);
      }
    }
    return queryWithMemoryValidationFeedback(input,query);
  };
  const memoryPipelineOptions:MemoryPhasePipelineOptions={allowQueryImages:()=>configService.current(perceptionConfigDomain).allowQueryImages,...(dependencies.ambientContext?{ambientContext:dependencies.ambientContext}:{}),onPublished:(step,items,job)=>{if(dependencies.scheduleMemoryTopics!==false)return topics.current?.enqueue(step,items,job.configuration?.profileId??job.modelProfileId,job.configuration?.model??job.modelOverride);},assertIntegrationAuthority:()=>modelAuthorization.assertIntegrationAuthority(),withIntegrationAuthority:(id,manual,evidenceIds,task)=>manual?modelAuthorization.run('owner-integration:'+id,task):modelAuthorizationHost.automatic('automatic-integration:'+id,'integration',()=>modelAuthorizationHost.evidenceTriggers(evidenceIds),task),integrationReadInput:cards=>memoryIntegrationImageInputs(store,materials,cards.flatMap(card=>card.evidence)),assertIntegrationReadable:cards=>memoryRead.assertMemoryReadable(cards),ownerPublication:memoryOwnerPublication,batchCharacters:()=>configService.current(memoryConfigDomain).batchCharacters,strategies:memoryStrategies,executor,store,memories,concurrency:()=>runtimeSettings.execution().memoryConcurrency,admission:{withReadMetadata:read=>materials.withReadMetadata(read,true),materialSourcesCurrent:selections=>inputReader.materialSourcesCurrent(selections),materialPlanAllowed:id=>inputReader.materialPlanAllowed(id,new EvidenceExposurePolicy()),materialInputs:requests=>materials.inputs(requests),materialRequirements:ref=>materialMemoryWork.sourceRequirements(ref),automaticAllowed:async job=>await materialMemoryWork.authorized(job)&&await asyncEvery([...(job.automaticGrants??[]),...(job.automaticGrant?[job.automaticGrant]:[])],async grant=>await sourcePipelines.memoryAllowed(grant.sourceId)),deletionEvidenceAllowedForMemory:id=>inputReader.deletionContextAllowed(id,new EvidenceExposurePolicy()),materialsAllowedForMemory:requests=>inputReader.materialsAllowedForMemory(requests,new EvidenceExposurePolicy())},models:{capacity:requestCapacity,configuration:memoryConfiguration,model:id=>modelSettings.select('memory',id).settings.model,configured:id=>{try{return agent.configuredFor(modelSettings.select('memory',id).id);}catch{return false;}}},phases:{defaultReviewMode:dependencies.defaultMemoryReviewMode??'direct',understand,onValidationFailure:event=>diagnostics.record('agent.memory_validation_failed',{jobId:event.jobId,batchId:event.batchId,batchIndex:event.batchIndex,attempt:event.attempt,runId:event.runId,validationCode:event.code,validationPhase:event.phase,origin:event.origin,repairAttempt:event.repairAttempt,repairLimit:event.repairLimit,terminal:event.terminal,...event.details},'warn'),query:boundedQuery,skillVersion:`memory-extraction@${skillCatalog().find(s=>s.id==='memory-extraction')!.version}`}};
  let memoryPhasePipeline!:MemoryPhasePipelinePlatform;
  memoryPhasePipeline=createMemoryPhasePipeline({pipeline:memoryPipelineOptions,review:{query:boundedQuery,deletions:memories.deletions,
    prepareReviewRequest:async(input,{resumedFromExtraction,withExtractionContext})=>{
      const settings=modelSettings.select('memory',input.modelProfileId).settings;
      const configuredWindow=settings.contextWindow;
      if(!resumedFromExtraction&&(configuredWindow===undefined||!withExtractionContext))return input;
      if(settings.protocol!=='codex-app-server')return input;
      if(!nativeRequestCapacity(settings,input.modelOverride))return input;
      const modelBudget=input.modelBudget??(configuredWindow===undefined?undefined:
        queryModelBudget({...settings,model:input.modelOverride??settings.model},cliRuntimeHost,'memory'));
      if(withExtractionContext){
        const candidate=modelBudget?{...withExtractionContext,modelBudget}:withExtractionContext;
        const reviewCapacity=nativeCapacityForRequest(candidate);
        if(reviewCapacity&&memoryRequestUsage(candidate,await memories.readEvidence(candidate.evidenceIds??[]),reviewCapacity).fits)return candidate;
      }
      return resumedFromExtraction&&modelBudget?{...input,modelBudget}:input;
    },
    snapshot:async(input,result)=>{
      const ids=input.evidenceReadRanges?[...new Set([...(input.evidenceIds??[]),...memoryReadRanges(result,input.evidenceRanges??[],input.evidenceReadRanges).map(range=>range.id)])]:input.evidenceIds??[];
      const records=await memories.readEvidenceIfCurrent(ids);
      if(!records)throw new StoreError('Memory evidence changed during review',409);
      const visible=new Set(records.map(record=>record.id));
      if(ids.some(id=>!visible.has(id)))throw new StoreError('Memory evidence changed during review',409);
      // Include full original metadata (speaker, source, device, dates, version),
      // not just quote text. Credentials/config are hashed, never retained.
      return sha256(JSON.stringify([modelSettings.select('memory',input.modelProfileId).settings,records]));
    }},ownerQuestions,materials,
    scheduling:{automatic:lifecycleRuntime.automatic,drain:async()=>{await sourcePipelines.drainMemory(memoryPipeline,agent.configured);await memoryPipeline.tickInputs();}}});
  resources.defer(()=>memoryPhasePipeline.close());
  await memoryPhasePipeline.prepare();
  await memoryPhasePipeline.start();
  const memoryPipeline=memoryPhasePipeline.pipeline,reviewExtraction=memoryPhasePipeline.review;
  const conversationMemory=createConversationMemory({store,pipeline:memoryPipeline,modelAuthorizationHost,diagnostics,
    enabled:async()=>dependencies.conversationAvailable()&&await memoryBindingControl.accepting()&&agent.configuredFor(modelSettings.select('memory').id)});
  memoryRecipeSettings.onChange=()=>materialMemoryWork.inputs.revokeDisabled();
  memoryRecipeSettings.onApplied=()=>materialMemoryWork.reconcile(memoryPipeline);
  await materialMemoryWork.reconcile(memoryPipeline);
  const memoryLifecycleService=createMemoryLifecycleService({
    store,configService,executor,semanticContextTime:dependencies.semanticContextTime,configured:()=>agent.configured,conversations,
    files,memories,pipeline:memoryPipeline,integrationSettings:memoryIntegrationSettings,
    semanticArtifacts:lifecycleRuntime.semanticArtifacts,providerCooldownCheck:lifecycleRuntime.providerCooldownCheck,
    insights:lifecycleRuntime.insights,insightTimeout:lifecycleRuntime.insightTimeout,
    defaultTimeZone:async()=>resolveDefaultTimeZone({devices:await store.devices(),actionsTimeZone:configService.current(actionsConfigDomain).timeZone,notificationsTimeZone:configService.current(notificationsConfigDomain).timeZone}),
    query:lifecycleRuntime.query,
    model:()=>modelSettings.select('memory').settings.model,extensions:lifecycleRuntime.replacements,
    automatic:lifecycleRuntime.automatic,whenReady:lifecycleRuntime.whenReady,
  });
  await memoryLifecycleService.prepare();memoryLifecycleService.start();
  resources.defer(()=>memoryLifecycleService.close());
  const lifecycle=memoryLifecycleService.lifecycle,working=memoryLifecycleService.working;
  await memoryBindingControl.start();
  const memoryControl=memoryBindingControl.control;
  const automaticTopics=new AutomaticTopics(store,memoryRead);
  contextTrees.attachAutomatic(automaticTopics,{store,canPublish:dependencies.topicsCanPublish});
  let memoryTopics!:MemoryTopicsHost;
  try{
    memoryTopics=new MemoryTopicsHost({store,memories,executor,control:modelAuthorization,host:modelAuthorizationHost,topics:automaticTopics,
      assertReadable:cards=>automaticTopics.assertReadable(cards),
      select:(profileId,model)=>{const selected=modelSettings.select('memory',profileId),settings={...selected.settings,...(model?{model}:{})};return {profileId:selected.id,model:settings.model,connection:agentModelConnection({kind:'profile',id:selected.id},settings)};},query});
    await contextTrees.flush();
  }catch(error){
    try{contextTrees.detachAutomatic(automaticTopics);}catch{}
    try{automaticTopics.close();}catch{}
    throw error;
  }
  let topicsActive=true;
  const topicsLifetime=new AbortController();
  resources.beforeClose(()=>{topicsActive=false;});
  resources.defer(async()=>{
    topicsActive=false;
    topicsLifetime.abort();
    const errors:unknown[]=[];
    try{contextTrees.detachAutomatic(automaticTopics);}catch(error){errors.push(error);}
    try{automaticTopics.close();}catch(error){errors.push(error);}
    try{await memoryTopics.close();await contextTrees.flush();}catch(error){errors.push(error);}
    if(errors.length)throw new AggregateError(errors,'Memory topics disposal failed');
  });
  const assertTopicsActive=()=>{if(!topicsActive)throw new StoreError('Memory topics are unavailable',503);};
  topics.current=Object.freeze<MemoryTopics>({
    enqueue:async(parent,items,profileId,model)=>{if(!topicsActive)return;await memoryTopics.enqueue(parent,items,profileId,model);},
    register:classifier=>{assertTopicsActive();return automaticTopics.register(classifier);},
    classify:(input,authority)=>{
      assertTopicsActive();
      return automaticTopics.classify(input,{...authority,signal:AbortSignal.any([authority.signal,topicsLifetime.signal]),assertCurrent:()=>{assertTopicsActive();return authority.assertCurrent();}});
    },
    trees:()=>automaticTopics.trees(),
    state:()=>automaticTopics.state(),
  });
  routes.add('mote.memory',(app:FastifyInstance)=>{
      const active=()=>dependencies.topicsCanPublish();
      registerMemoryControlRoutes(app,{strategies:memoryStrategies,recipes:memoryRecipeSettings,integration:memoryIntegrationSettings,readable:()=>true,writable:active});
      memoryPhasePipeline.routes(app,{
        assertOwner:request=>{assertRequestActive(request);if(credential(request))throw new StoreError('Owner access required',403);},
        lifecycle:()=>memoryLifecycleService.lifecycle,
        store,files,inputReader,memories,
        retryTopics:operationId=>memoryTopics.retry(operationId),
        modelSettings,
        modelAuthorizationHost,
        availableModelConnections,
      });
      registerMemoryOwnerRoutes(app,{owner:memoryOwnerPublication,readable:()=>true,writable:active});
      registerMemoryExtractRoute(app,{
        owner:memoryOwnerPublication,
        pipeline:()=>memoryPhasePipeline.pipeline,
        store,files,inputReader,memories,
        modelSettings,
        query:input=>queryAgent(input,'query','memories'),
        reviewExtraction:(input,result,strategy,draftOrigin)=>memoryPhasePipeline.review(input,result,strategy,draftOrigin),
        modelAuthorizationHost,
        availableModelConnections,
        readable:()=>true,
        writable:active,
      });
      registerMemoryAssociationRoutes(app,assistantCommitments,request=>{assertRequestActive(request);if(credential(request))throw new StoreError('Owner access required',403);});
  });
  return Object.freeze({memoryBindingControl,memoryOwnerPublication,memoryPipeline,conversationMemory,memoryPhasePipeline,reviewExtraction,lifecycle,working,memoryControl,memoryIntegrationSettings,memoryTopics,memoryLifecycleService});
}
