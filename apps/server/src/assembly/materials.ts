import type {AsyncLocalStorage} from 'node:async_hooks';
import type {Context} from '@deepseek-ai/cordis';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {skillCatalog,type QueryInput} from '@mote/agent';
import type {ServerRouteRegistry} from '../foundation.js';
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
import {createEvidenceContextReader} from '../plugins/evidence-context-reader.js';
import {createContextQuery} from '../plugins/query-context.js';
import type {CommitAuthorization} from '../plugins/central-contracts.js';
import {createMaterialContext} from '../plugins/material-context.js';
import {createMaterialMemoryIntake} from '../plugins/material-memory-intake.js';
import {createMaterialOrganizerService} from '../plugins/material-organizer-service.js';
import {createMaterialRepository} from '../plugins/material-repository.js';
import {createMaterialRetrievalIndex} from '../plugins/material-retrieval-index.js';

export interface MaterialInputDependencies {
  readonly store:Store;
  readonly authorization:CommitAuthorization;
  readonly resources:ServerResources;
  readonly memoryRecipeSettings:MemoryRecipeSettings;
  readonly newInputAdmission:()=>boolean;
}

/** Construct the MaterialStore and MaterialMemoryWork directly. */
export async function prepareMaterials(dependencies:MaterialInputDependencies){
  const platform=createMaterialRepository(dependencies.store,dependencies.authorization);
  dependencies.resources.defer(()=>platform.close());
  await platform.prepare();
  platform.start();
  const materials=platform.storeForAssembly;
  const intake=createMaterialMemoryIntake({store:dependencies.store,materials,recipes:dependencies.memoryRecipeSettings,newInputAdmission:dependencies.newInputAdmission});
  dependencies.resources.defer(()=>intake.close());
  intake.prepare();
  intake.start();
  const materialMemoryWork=intake.workForAssembly;
  return Object.freeze({materials,materialMemoryWork});
}

export interface MaterialsAssemblyDependencies extends Required<Pick<EvidenceReaderAssemblyDependencies,'memoryRecords'>> {
  readonly routes:ServerRouteRegistry;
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
  readonly disableCatalogChanges:()=>void;
}

/** Retrieval index, material organizers and the shared evidence-context reader. */
export function assembleMaterials(dependencies:MaterialsAssemblyDependencies){
  const {routes,store,embedding,diagnostics,executor,usageLedger,modelContext,modelAuthorization,modelAuthorizationHost,materials,materialMemoryWork,backendContext,resources,sources,sourcePipelines,files,fileEvidence}=dependencies;
  const retrievalIndex=createMaterialRetrievalIndex({store,embedding,diagnostics,executor,usageLedger,modelContext,modelAuthorization,modelAuthorizationHost,files,materials});
  resources.beforeClose(()=>retrievalIndex.quiesce('shutdown'));
  resources.defer(()=>retrievalIndex.close());
  retrievalIndex.prepare();
  retrievalIndex.start();
  const indexer=retrievalIndex.retrievalIndex;
  const organizerService=createMaterialOrganizerService({store,materials,executor,memoryCandidates:materialMemoryWork});
  resources.defer(()=>organizerService.close());
  organizerService.prepare();organizerService.start();
  const materialOrganizer=organizerService.organizerForAssembly;
  backendContext.provide('moteMaterialOrganizers',materialOrganizer.registry);
  const sourceContexts=sources.contexts;
  const evidenceReader=createEvidenceReaderForAssembly({store,sources,files,indexer,fileEvidence,materials,sourcePipelines,
    memoryRecords:dependencies.memoryRecords,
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
  const evidenceContext=createEvidenceContextReader({reader:readerFacade,contextTrees:contextTreesRead,mountRoutes});
  resources.defer(()=>evidenceContext.dispose());
  routes.add('mote.context',app=>evidenceContext.routes(app));
  materialMemoryWork.bindSelection(evidenceContext.ports.memoryInputSelection);
  const materialContext=createMaterialContext({materials,organizer:materialOrganizer,reader:evidenceReader,files});
  resources.beforeClose(()=>materialContext.quiesce('shutdown'));
  resources.defer(()=>materialContext.close());
  materialContext.prepare();
  materialContext.start();
  routes.add('mote.materials',app=>materialContext.routes(app));
  resources.beforeClose(()=>dependencies.disableCatalogChanges());
  backendContext.provide('moteContextTrees',contextTrees);
  const createMaterialWorkPage=(policy:EvidenceExposurePolicy):NonNullable<EvidenceReaderAgentOptions['materialWorkPage']>=>{
    const work=new AssistantUnderstandingReader(store,materials,evidenceReader,policy);
    return (material,scope,ranges)=>{
      try{return projectWorkPage(work.read({ref:material.ref,scope,limit:10}),ranges);}
      catch(error){if(!(error instanceof StoreError&&(error.statusCode===404||error.statusCode===409)))throw error;}
    };
  };
  return Object.freeze({indexer,materialOrganizer,evidenceContext,contextTrees,evidenceReader,sourceContexts,materialContext,createMaterialWorkPage,
    setMaterialConsumerTick:(callback:(()=>void)|undefined)=>organizerService.setAfterTick(callback)});
}
