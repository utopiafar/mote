import {randomUUID} from 'node:crypto';
import type {AsyncLocalStorage} from 'node:async_hooks';
import type {Context} from '@deepseek-ai/cordis';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {skillCatalog,type QueryInput} from '@mote/agent';
import type {bootstrapCentral,CentralDomainPlugin} from '../bootstrap.js';
import type {ModelDomain} from '../model-settings.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {ServerResources} from '../server-resources.js';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import {AssistantUnderstandingReader,projectWorkPage} from '../assistant-understanding.js';
import type {EvidenceExposurePolicy} from '../evidence-exposure.js';
import type {ExecutionEngine} from '../execution-engine.js';
import type {UsageLedger} from '../usage.js';
import type {FileStore} from '../files.js';
import type {FileEvidence} from '../file-evidence.js';
import type {SourceStore} from '../sources.js';
import type {SourcePipelineRuntime} from '../source-pipelines.js';
import type {MemoryRecipeSettings} from '../memory-recipe-settings.js';
import type {BackgroundModelAuthorization} from '../background-model-authorization.js';
import type {ModelAuthorizationHost} from '../model-authorization-host.js';
import type {MaterialStore} from '../materials.js';
import type {MaterialMemoryWork} from '../material-memory-work.js';
import {createEvidenceReaderFacade,createEvidenceReaderForAssembly,type EvidenceReaderAgentOptions,type EvidenceReaderAssemblyDependencies} from '../evidence-reader.js';
import {createContextTrees,createContextTreesReadCapability,registerContextTreeRoutes} from '../context-trees.js';
import {navigationScopeSchema} from '../context-navigation.js';
import {registerContextRoutes} from '../context-routes.js';
import {registerEvidenceRoutes} from '../evidence-routes.js';
import {createEvidenceContextReader,evidenceContextReaderContribution,evidenceContextReaderDeclaration,evidenceContextReaderInputsContribution,evidenceContextReaderInputsContract,evidenceContextReaderInputsDeclaration,evidenceContextReaderPlugin,evidenceContextReaderReplacement,type EvidenceContextReaderInputs} from '../plugins/evidence-context-reader.js';
import {createContextQuery} from '../plugins/query-context.js';
import {centralServices,type CommitAuthorization} from '../plugins/central-contracts.js';
import {createMaterialContext,materialContextContribution,materialContextDeclaration,materialContextInputsContribution,materialContextInputsContract,materialContextInputsDeclaration,materialContextPlugin,materialContextReplacement,type MaterialContextInputs} from '../plugins/material-context.js';
import {createMaterialMemoryIntake,createMaterialMemoryIntakeFactory,materialMemoryIntakeContribution,materialMemoryIntakeDeclaration,materialMemoryIntakeReplacement,type MaterialMemoryIntakeBindings} from '../plugins/material-memory-intake.js';
import {createMaterialOrganizerService,materialOrganizerServiceContribution,materialOrganizerServiceDeclaration,materialOrganizerServiceReplacement} from '../plugins/material-organizer-service.js';
import {createMaterialRepository,createMaterialRepositoryFactory,materialRepositoryContribution,materialRepositoryDeclaration,materialRepositoryInputsContribution,materialRepositoryInputsDeclaration,materialRepositoryPlugin,materialRepositoryReplacement,type MaterialRepositoryBindings} from '../plugins/material-repository.js';
import {createMaterialRetrievalIndex,materialRetrievalIndexContribution,materialRetrievalIndexDeclaration,materialRetrievalIndexInputsContribution,materialRetrievalIndexInputsContract,materialRetrievalIndexInputsDeclaration,materialRetrievalIndexPlugin,materialRetrievalIndexReplacement,type MaterialRetrievalIndexInputs} from '../plugins/material-retrieval-index.js';

export const plugins:readonly CentralDomainPlugin[]=Object.freeze([
  {contribution:materialRepositoryContribution,declaration:materialRepositoryDeclaration,replacement:materialRepositoryReplacement},
  {contribution:materialMemoryIntakeContribution,declaration:materialMemoryIntakeDeclaration,replacement:materialMemoryIntakeReplacement},
  {contribution:materialOrganizerServiceContribution,declaration:materialOrganizerServiceDeclaration,replacement:materialOrganizerServiceReplacement},
  {contribution:materialRetrievalIndexInputsContribution,declaration:materialRetrievalIndexInputsDeclaration,replacement:'restart'},
  materialRetrievalIndexPlugin,
  {contribution:materialContextInputsContribution,declaration:materialContextInputsDeclaration,replacement:'restart'},
  materialContextPlugin,
  {contribution:evidenceContextReaderInputsContribution,declaration:evidenceContextReaderInputsDeclaration,replacement:'restart'},
  evidenceContextReaderPlugin,
]);

/** Complete owner-ready selection for the final Host union. The default
 * distribution above keeps the repository as the shared trusted foundation;
 * this list exposes the repository activation for the selected producer. */
export const domainPlugins:readonly CentralDomainPlugin[]=Object.freeze([
  {contribution:materialRepositoryInputsContribution,declaration:materialRepositoryInputsDeclaration,replacement:'restart'},
  materialRepositoryPlugin,
  {contribution:materialRetrievalIndexInputsContribution,declaration:materialRetrievalIndexInputsDeclaration,replacement:'restart'},
  materialRetrievalIndexPlugin,
  {contribution:materialContextInputsContribution,declaration:materialContextInputsDeclaration,replacement:'restart'},
  materialContextPlugin,
  {contribution:evidenceContextReaderInputsContribution,declaration:evidenceContextReaderInputsDeclaration,replacement:'restart'},
  evidenceContextReaderPlugin,
]);

export interface MaterialInputDependencies {
  readonly bootstrap:Awaited<ReturnType<typeof bootstrapCentral>>;
  readonly store:Store;
  readonly authorization:CommitAuthorization;
  readonly resources:ServerResources;
  readonly memoryRecipeSettings:MemoryRecipeSettings;
  /** New-input admission reads the live Memory binding: the trusted root
   * re-evaluates it on every call instead of pinning a startup snapshot. */
  readonly newInputAdmission:()=>boolean;
}

/** Install the repository owner, then lend its actual store to the remaining
 * trusted consumers through the host's leased port. */
export async function prepareMaterials(dependencies:MaterialInputDependencies){
  const platform=createMaterialRepository(dependencies.store,dependencies.authorization);
  let bindings:MaterialRepositoryBindings|undefined;
  const handle=await dependencies.bootstrap.host.install({
    identity:{host:dependencies.bootstrap.snapshot().host,packageId:'mote.material-repository',installationId:'build:material-repository@1.0.0',instanceId:'materials',activationId:randomUUID()},
    contributions:[materialRepositoryDeclaration],factory:createMaterialRepositoryFactory(platform,value=>{bindings=value;}),
  });
  dependencies.resources.defer(()=>handle.close('shutdown'));
  const lease=await dependencies.bootstrap.host.acquire(centralServices.materialRepository,bindings!.repository);
  dependencies.resources.defer(()=>lease.release());
  const materials=lease.value as MaterialStore;
  // The material-memory-intake plugin owns the candidate ledger and the single
  // capture receipt intake; the trusted root still installs that observer outside this plugin.
  const intake=createMaterialMemoryIntake({store:dependencies.store,materials,recipes:dependencies.memoryRecipeSettings,newInputAdmission:dependencies.newInputAdmission});
  let intakeBindings:MaterialMemoryIntakeBindings|undefined;
  const intakeHandle=await dependencies.bootstrap.host.install({
    identity:{host:dependencies.bootstrap.snapshot().host,packageId:'mote.material-memory-intake',installationId:'build:material-memory-intake@1.0.0',instanceId:'materials',activationId:randomUUID()},
    contributions:[materialMemoryIntakeDeclaration],requires:[bindings!.repository],factory:createMaterialMemoryIntakeFactory(intake,value=>{intakeBindings=value;}),
  });
  dependencies.resources.defer(()=>intakeHandle.close('shutdown'));
  const candidates=await dependencies.bootstrap.host.acquire(centralServices.memoryCandidates,intakeBindings!.memoryCandidates);
  dependencies.resources.defer(()=>candidates.release());
  const materialMemoryWork=intake.workForAssembly;
  return Object.freeze({materials,materialMemoryWork});
}

export interface MaterialsAssemblyDependencies extends Required<Pick<EvidenceReaderAssemblyDependencies,'memoryRecords'|'memoryProviderRead'>> {
  readonly bootstrap:Awaited<ReturnType<typeof bootstrapCentral>>;
  readonly store:Store;
  readonly embedding:Readonly<ModelDomain['embedding']>;
  readonly diagnostics:ServerDiagnostics;
  readonly executor:ExecutionEngine;
  readonly usageLedger:UsageLedger;
  readonly modelContext:AsyncLocalStorage<QueryInput>;
  readonly modelAuthorization:BackgroundModelAuthorization;
  readonly modelAuthorizationHost:ModelAuthorizationHost;
  readonly materials:MaterialStore;
  readonly materialMemoryWork:MaterialMemoryWork;
  readonly backendContext:Context;
  readonly resources:ServerResources;
  readonly sources:SourceStore;
  readonly sourcePipelines:SourcePipelineRuntime;
  readonly files:FileStore;
  readonly fileEvidence:FileEvidence;
  /** The root owns the catalog-publish latch; shutdown must turn it off before
   * the readers below are disposed. */
  readonly disableCatalogChanges:()=>void;
}

/** Retrieval index, material organizers and the shared evidence-context
 * reader — the materials read tail the sources domain feeds — plus their close
 * hooks. The retrieval-index domain plugin owns the Indexer, the bound
 * material index runtime and the shared engine's embedding/index timer. */
export async function assembleMaterials(dependencies:MaterialsAssemblyDependencies){
  const {bootstrap,store,embedding,diagnostics,executor,usageLedger,modelContext,modelAuthorization,modelAuthorizationHost,materials,materialMemoryWork,backendContext,resources,sources,sourcePipelines,files,fileEvidence}=dependencies;
  const lifecycle={prepare(){},start(){},quiesce(){},stop(){},dispose(){}};
  let retrievalIndex:ReturnType<typeof createMaterialRetrievalIndex>|undefined;
  if(bootstrap.selectsFeature('mote.materials')&&bootstrap.selectsPlugin('material-retrieval-index')){
    if(!bootstrap.selectsPlugin('material-retrieval-index-inputs'))throw Error('Selected Material index requires its input provider');
    const handle=await bootstrap.host.install({
      identity:{host:bootstrap.snapshot().host,packageId:'mote.material-retrieval-index-inputs',installationId:'build:material-retrieval-index-inputs@1.0.0',instanceId:'materials',activationId:randomUUID()},
      contributions:[materialRetrievalIndexInputsDeclaration],restartRequired:true,
      factory(context){
        const value:MaterialRetrievalIndexInputs={store,embedding,diagnostics,executor,usageLedger,modelContext,modelAuthorization,modelAuthorizationHost,files,materials,onStarted(platform){retrievalIndex=platform;}};
        bootstrap.registerDomainService(context.provide(materialRetrievalIndexInputsContribution.id,materialRetrievalIndexInputsContract,value));
        return lifecycle;
      },
    });
    dependencies.resources.defer(()=>handle.close('shutdown'));
    await bootstrap.domainActivation.installDomain('material-retrieval-index');
    if(!retrievalIndex)throw Error('Material retrieval index activation did not start');
  }
  const indexer=retrievalIndex?.retrievalIndex;
  const organizerService=createMaterialOrganizerService({store,materials,executor,memoryCandidates:materialMemoryWork});
  resources.defer(()=>organizerService.close());
  organizerService.prepare();organizerService.start();
  const materialOrganizer=organizerService.organizerForAssembly;
  backendContext.provide('moteMaterialOrganizers',materialOrganizer.registry);
  // One EvidenceReader and one context registry own every read surface. The
  // trusted assembly constructs the reader and fixed facade; the plugin never
  // receives Store, repositories or the raw class.
  const sourceContexts=sources.contexts;
  const evidenceReader=createEvidenceReaderForAssembly({store,sources,files,indexer,fileEvidence,materials,sourcePipelines,
    memoryRecords:dependencies.memoryRecords,memoryProviderRead:dependencies.memoryProviderRead,
    sourceItemRecipes:materialOrganizer.sourceItemRecipes,materialMemoryReady:ref=>materialMemoryWork.readyForMemory(ref),sourceContexts});
  const readerFacade=createEvidenceReaderFacade(evidenceReader);
  const contextTrees=createContextTrees();
  const contextTreesRead=createContextTreesReadCapability(contextTrees);
  const mountRoutes=(app:FastifyInstance)=>{
    registerEvidenceRoutes(app,evidenceReader);
    registerContextTreeRoutes(app,evidenceReader.memoryRead,contextTrees);
    app.get('/api/context/segments',async request=>evidenceReader.segments(z.object({...navigationScopeSchema.shape,id:z.string().max(1600).optional(),query:z.string().max(500).optional(),cursor:z.string().max(4096).optional(),limit:z.coerce.number().int().min(1).max(100).optional()}).strict().parse(request.query)));
    app.get('/api/context-index',async request=>evidenceReader.catalogAsync(z.object({path:z.string().max(100).optional(),query:z.string().max(500).optional(),limit:z.coerce.number().int().min(1).max(12).optional(),...navigationScopeSchema.shape}).strict().parse(request.query)));
    registerContextRoutes(app,createContextQuery(store,sources,evidenceReader));
    app.get('/api/skills',async()=>({items:skillCatalog()}));
  };
  let evidenceContext:ReturnType<typeof createEvidenceContextReader>|undefined;
  if(bootstrap.selectsFeature('mote.context')&&bootstrap.selectsPlugin('evidence-context-reader')){
    if(!bootstrap.selectsPlugin('evidence-context-reader-inputs'))throw Error('Selected Evidence context requires its input provider');
    const handle=await bootstrap.host.install({
      identity:{host:bootstrap.snapshot().host,packageId:'mote.evidence-context-reader-inputs',installationId:'build:evidence-context-reader-inputs@1.0.0',instanceId:'materials',activationId:randomUUID()},
      contributions:[evidenceContextReaderInputsDeclaration],restartRequired:true,
      factory(context){
        const value:EvidenceContextReaderInputs={reader:readerFacade,contextTrees:contextTreesRead,mountRoutes,onStarted(platform){evidenceContext=platform;}};
        bootstrap.registerDomainService(context.provide(evidenceContextReaderInputsContribution.id,evidenceContextReaderInputsContract,value));
        return lifecycle;
      },
    });
    dependencies.resources.defer(()=>handle.close('shutdown'));
    await bootstrap.domainActivation.installDomain('evidence-context-reader');
    if(!evidenceContext)throw Error('Evidence context reader activation did not start');
  }else{
    evidenceContext=createEvidenceContextReader({reader:readerFacade,contextTrees:contextTreesRead,mountRoutes});
    resources.defer(()=>evidenceContext!.dispose());
  }
  if(!evidenceContext)throw Error('Evidence context reader did not start');
  materialMemoryWork.bindSelection(evidenceContext.ports.memoryInputSelection);
  let materialContext:ReturnType<typeof createMaterialContext>|undefined;
  if(bootstrap.selectsFeature('mote.materials')&&bootstrap.selectsPlugin('material-context')){
    if(!bootstrap.selectsPlugin('material-context-inputs'))throw Error('Selected Material context requires its input provider');
    const handle=await bootstrap.host.install({
      identity:{host:bootstrap.snapshot().host,packageId:'mote.material-context-inputs',installationId:'build:material-context-inputs@1.0.0',instanceId:'materials',activationId:randomUUID()},
      contributions:[materialContextInputsDeclaration],restartRequired:true,
      factory(context){
        const value:MaterialContextInputs={materials,organizer:materialOrganizer,reader:evidenceReader,files,onStarted(platform){materialContext=platform;}};
        bootstrap.registerDomainService(context.provide(materialContextInputsContribution.id,materialContextInputsContract,value));
        return lifecycle;
      },
    });
    dependencies.resources.defer(()=>handle.close('shutdown'));
    await bootstrap.domainActivation.installDomain('material-context');
    if(!materialContext)throw Error('Material context activation did not start');
  }
  resources.beforeClose(()=>dependencies.disableCatalogChanges());
  backendContext.provide('moteContextTrees',contextTrees);
  const createMaterialWorkPage=(policy:EvidenceExposurePolicy):NonNullable<EvidenceReaderAgentOptions['materialWorkPage']>=>{
    const work=new AssistantUnderstandingReader(store,materials,evidenceReader,policy);
    return (material,scope,ranges)=>{
      try{return projectWorkPage(work.read({ref:material.ref,scope,limit:10}),ranges);}
      catch(error){if(!(error instanceof StoreError&&(error.statusCode===404||error.statusCode===409)))throw error;}
    };
  };
  // materials slice.
  return Object.freeze({indexer,materialOrganizer,evidenceContext,contextTrees,evidenceReader,sourceContexts,materialContext,createMaterialWorkPage,
    setMaterialConsumerTick:(callback:(()=>void)|undefined)=>organizerService.setAfterTick(callback)});
}
