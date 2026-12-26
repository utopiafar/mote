import {randomUUID} from 'node:crypto';
import type {AsyncLocalStorage} from 'node:async_hooks';
import type {Context} from '@deepseek-ai/cordis';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {skillCatalog,type QueryInput} from '@mote/agent';
import type {TokenUsage} from '@mote/shared';
import type {ServerRouteRegistry} from '../foundation.js';
import type {ModelDomain} from '../model-settings.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {ServerResources} from '../server-resources.js';
import {sha256,StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import {AssistantUnderstandingReader,projectWorkPage} from '../assistant-understanding.js';
import type {EvidenceExposurePolicy} from '../evidence-exposure.js';
import type {ExecutionEngine} from '../execution-engine.js';
import type {UsageLedger} from '../usage.js';
import type {FileStore} from '../files.js';
import type {FileEvidence} from '../file-evidence.js';
import type {SourceStore} from '../sources.js';
import type {SourcePipelineRuntime} from '../source-pipelines.js';
import type {MemoryRecipeSettings} from '../memory-recipe-settings.js';
import {modelConnection,type BackgroundModelAuthorization} from '../background-model-authorization.js';
import type {ModelAuthorizationHost} from '../model-authorization-host.js';
import {MaterialStore} from '../materials.js';
import type {InvalidationCoordinator} from '../invalidation-coordinator.js';
import {MaterialMemoryWork} from '../material-memory-work.js';
import {MaterialOrganizerRuntime} from '../material-organizers.js';
import {Indexer} from '../indexer.js';
import {schedulePeriodicTask} from '../periodic-poller.js';
import {createEvidenceReaderForAssembly,type EvidenceReaderAgentOptions,type EvidenceReaderAssemblyDependencies} from '../evidence-reader.js';
import {createContextTrees,registerContextTreeRoutes} from '../context-trees.js';
import {navigationScopeSchema} from '../context-navigation.js';
import {registerContextRoutes} from '../context-routes.js';
import {registerEvidenceRoutes} from '../evidence-routes.js';
import {registerMaterialRoutes} from '../material-routes.js';
import {registerOwnerLibraryBrowse} from '../owner-library-browse.js';
import type {NotesSourceAssembly} from '../features/notes.js';
import {registerSourceMaterialView} from '../source-material-view.js';
import {createContextQuery} from '../plugins/query-context.js';

export interface MaterialInputDependencies {
  readonly store:Store;
  readonly resources:ServerResources;
  readonly memoryRecipeSettings:MemoryRecipeSettings;
  readonly newInputAdmission:()=>boolean|Promise<boolean>;
  readonly invalidation?:InvalidationCoordinator;
}

/** Construct the MaterialStore and MaterialMemoryWork directly. */
export async function prepareMaterials(dependencies:MaterialInputDependencies){
  const materials=new MaterialStore(dependencies.store,dependencies.invalidation);
  dependencies.resources.defer(()=>materials.index?.close());
  const materialMemoryWork=new MaterialMemoryWork(dependencies.store,materials,Date.now,()=>true,dependencies.memoryRecipeSettings,dependencies.newInputAdmission);
  dependencies.resources.defer(()=>materialMemoryWork.dispose());
  return Object.freeze({materials,materialMemoryWork});
}

export interface MaterialsAssemblyDependencies extends Required<Pick<EvidenceReaderAssemblyDependencies,'memoryRecords'>> {
  readonly backgroundWorker?:boolean;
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
  readonly notesSource:Pick<NotesSourceAssembly,'projection'>;
  readonly sourcePipelines:SourcePipelineRuntime;
  readonly files:FileStore;
  readonly fileEvidence:FileEvidence;
  readonly disableCatalogChanges:()=>void;
}

/** Retrieval index, material organizers and the shared evidence-context reader. */
export async function assembleMaterials(dependencies:MaterialsAssemblyDependencies){
  const {routes,store,embedding,diagnostics,executor,usageLedger,modelContext,modelAuthorization,modelAuthorizationHost,materials,materialMemoryWork,backendContext,resources,sources,sourcePipelines,files,fileEvidence}=dependencies;
  const indexer=new Indexer(store,embedding,diagnostics,files,
    input=>{
      const operationId=input.operationId??modelContext.getStore()?.traceContext?.operationId??'embedding:'+randomUUID(),provider='embedding',model=embedding.model;
      const meter=usageLedger.start(provider,model,'embedding',{agentId:'embedding',moduleId:'retrieval',skillId:null,operationId});
      return {finish:async(usage:TokenUsage|undefined,failed?:boolean)=>{if(usage)await meter.update(usage);await meter.finish(failed?'failed':'completed');}};
    },
    {executor,operationId:()=>modelContext.getStore()?.traceContext?.operationId,
      assertModel:()=>modelAuthorization.assertCurrent(modelConnection('embedding:central',{model:embedding.model,baseUrl:embedding.baseUrl,apiKey:embedding.apiKey})),
      authorize:async(id,signal,task)=>{
        const roots=await modelAuthorizationHost.evidenceTriggers([id]),work='automatic-embedding:'+sha256(JSON.stringify(roots));
        return modelAuthorizationHost.automatic(work,'embedding',roots,async authorizedSignal=>{await modelAuthorizationHost.assertEvidence([id]);return task(authorizedSignal);},signal);
      },
    });
  const boundIndex=materials.bindIndexEngine(executor);
  let stopIndexTimer:(()=>void)|undefined=dependencies.backgroundWorker===false?undefined:schedulePeriodicTask(5000,()=>indexer.tick(),()=>indexer.configured);
  resources.beforeClose(()=>{stopIndexTimer?.();stopIndexTimer=undefined;});
  resources.defer(async()=>{
    stopIndexTimer?.();stopIndexTimer=undefined;
    const errors:unknown[]=[];
    for(const task of [()=>indexer.close(),()=>boundIndex.close()])try{await task();}catch(error){errors.push(error);}
    if(errors.length)throw new AggregateError(errors,'Material retrieval index disposal failed');
  });

  const materialOrganizer=new MaterialOrganizerRuntime(store,materials,[],executor,materialMemoryWork);
  await materialOrganizer.initialize();
  let stopOrganizerTimer:(()=>void)|undefined=dependencies.backgroundWorker===false?undefined:schedulePeriodicTask(5000,()=>materialOrganizer.tick(200));
  resources.beforeClose(()=>{stopOrganizerTimer?.();stopOrganizerTimer=undefined;materialOrganizer.quiesce();});
  resources.defer(async()=>{
    stopOrganizerTimer?.();stopOrganizerTimer=undefined;
    materialOrganizer.setAfterTick(undefined);
    await materialOrganizer.stop();
  });

  const sourceContexts=sources.contexts;
  const evidenceReader=createEvidenceReaderForAssembly({store,sources,files,indexer,fileEvidence,materials,sourcePipelines,
    memoryRecords:dependencies.memoryRecords,
    sourceItemRecipes:materialOrganizer.sourceItemRecipes,materialMemoryReady:ref=>materialMemoryWork.readyForMemory(ref),sourceContexts});
  resources.defer(()=>evidenceReader.dispose());
  const contextTrees=createContextTrees();
  routes.add('mote.context',(app:FastifyInstance)=>{
    app.register(async child=>{
      child.addHook('onRequest',async(_request,reply)=>{if(evidenceReader.disposed)return reply.code(503).send({error:'feature_unavailable'});});
      registerEvidenceRoutes(child,evidenceReader);
      registerContextTreeRoutes(child,evidenceReader,contextTrees);
      child.get('/api/context/segments',async request=>evidenceReader.segments(z.object({...navigationScopeSchema.shape,id:z.string().max(1600).optional(),query:z.string().max(500).optional(),cursor:z.string().max(4096).optional(),limit:z.coerce.number().int().min(1).max(100).optional()}).strict().parse(request.query)));
      child.get('/api/context-index',async request=>evidenceReader.catalogAsync(z.object({path:z.string().max(100).optional(),query:z.string().max(500).optional(),limit:z.coerce.number().int().min(1).max(12).optional(),...navigationScopeSchema.shape}).strict().parse(request.query)));
      registerContextRoutes(child,createContextQuery(store,sources,evidenceReader));
      child.get('/api/skills',async()=>({items:skillCatalog()}));
    });
  });
  materialMemoryWork.bindSelection(evidenceReader);

  let materialsQuiescing=false,materialsClosed=false;
  resources.beforeClose(()=>{materialsQuiescing=true;});
  resources.defer(()=>{materialsClosed=true;});
  routes.add('mote.materials',(app:FastifyInstance)=>{
    app.register(async child=>{
      child.addHook('onRequest',async(request,reply)=>{
        if(materialsClosed||(materialsQuiescing&&request.method!=='GET'&&request.method!=='HEAD'))return reply.code(503).send({error:'feature_unavailable'});
      });
      registerMaterialRoutes(child,materials,materialOrganizer);
      registerOwnerLibraryBrowse(child,materials,evidenceReader,files,dependencies.notesSource.projection);
      registerSourceMaterialView(child,materials);
    });
  });
  resources.beforeClose(()=>dependencies.disableCatalogChanges());
  const createMaterialWorkPage=(policy:EvidenceExposurePolicy):NonNullable<EvidenceReaderAgentOptions['materialWorkPage']>=>{
    const work=new AssistantUnderstandingReader(store,materials,evidenceReader,policy);
    return async(material,scope,ranges)=>{
      try{return projectWorkPage(await work.read({ref:material.ref,scope,limit:10}),ranges);}
      catch(error){if(!(error instanceof StoreError&&(error.statusCode===404||error.statusCode===409)))throw error;}
    };
  };
  return Object.freeze({indexer,materialOrganizer,contextTrees,evidenceReader,sourceContexts,createMaterialWorkPage,
    setMaterialConsumerTick:(callback:(()=>void|Promise<void>)|undefined)=>materialOrganizer.setAfterTick(callback)});
}
