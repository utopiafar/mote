import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import type {ServerResources} from '../server-resources.js';
import type {ConfigService} from '../config-service.js';
import type {ExecutionEngine} from '../execution-engine.js';
import type {FileStore} from '../files.js';
import type {AgentRuntimeRegistry} from '../agent-runtime-registry.js';
import type {EvidenceReader} from '../evidence-reader.js';
import {requestLocale} from '../i18n.js';
import type {ModelConnection} from '../background-model-authorization.js';
import type {ModelAuthorizationHost} from '../model-authorization-host.js';
import {OwnerQuestions,registerOwnerQuestionRoutes} from '../owner-questions.js';
import type {InvalidationCoordinator} from '../invalidation-coordinator.js';
import {createInsightServices} from '../plugins/insight-services.js';
import {insightServiceInputs} from '../insight-service-inputs.js';
import {insightAssistantFeature,insightFeature} from '../features/insights.js';
import type {Connections,ConnectionCredential} from '../connections.js';
import type {PluginCenter} from '../plugin-center.js';
import type {SourceStore} from '../sources.js';
import type {ServerRouteRegistry} from '../foundation.js';
import {createActionsServices} from '../plugins/actions-services.js';
import {createActionsServiceInputs} from '../action-service-inputs.js';
import {prepareActivityDomains,type ActivityAssemblyDependencies} from './activity.js';
export {prepareAssistantGoalAndIdeaRoutes} from '../plugins/assistant-goal-and-idea-routes.js';

export interface WorkInputDependencies {
  readonly store:Store;
  readonly routes:ServerRouteRegistry;
  readonly resources:ServerResources;
  readonly credential:(request:FastifyRequest)=>unknown;
  readonly modelAuthorization:Pick<ModelAuthorizationHost,'manual'>;
  readonly availableModelConnections:()=>ModelConnection[];
  readonly invalidation?:InvalidationCoordinator;
}

export function workInputs(dependencies:WorkInputDependencies){
  const ownerQuestions=new OwnerQuestions(dependencies.store,undefined,dependencies.invalidation);
  let quiescing=false,closed=false;
  const inflight=new Set<Promise<unknown>>();
  const runWrite=<T>(task:()=>Promise<T>)=>{
    if(quiescing||closed)throw new StoreError('Owner questions are unavailable',503);
    const result=task(),settled=result.then(()=>undefined,()=>undefined);
    inflight.add(settled);void settled.finally(()=>inflight.delete(settled));
    return result;
  };
  dependencies.resources.beforeClose(()=>{quiescing=true;});
  dependencies.resources.defer(async()=>{
    quiescing=true;
    while(inflight.size)await Promise.allSettled([...inflight]);
    closed=true;
  });
  dependencies.routes.add('mote.owner-questions',(app:FastifyInstance)=>{
    app.register(async child=>{
      child.addHook('onRequest',async(request,reply)=>{
        if(closed||(quiescing&&request.method!=='GET'&&request.method!=='HEAD'))return reply.code(503).send({error:'feature_unavailable'});
      });
      registerOwnerQuestionRoutes(child,ownerQuestions,{
        credential:dependencies.credential,
        modelAuthorization:dependencies.modelAuthorization,
        availableModelConnections:dependencies.availableModelConnections,
        runWrite,
      });
    });
  });
  return Object.freeze({ownerQuestions});
}

export type WorkDomainDependencies=Parameters<typeof insightServiceInputs>[0]&{
  readonly routes:ServerRouteRegistry;
  readonly resources:ServerResources;
  readonly actions:ActionsAssemblyDependencies;
  readonly activity:ActivityAssemblyDependencies;
}

export async function prepareWorkDomains(dependencies:WorkDomainDependencies){
  const {routes,resources,actions:actionInputs,activity:activityInputs,...inputs}=dependencies;
  const {activityServices}=await prepareActivityDomains(routes,resources,activityInputs);
  const insights=createInsightServices(insightServiceInputs(inputs));
  resources.beforeClose(()=>insights.quiesce('shutdown'));
  resources.defer(()=>insights.close());
  await insights.prepare();
  await insights.start();
  routes.add('mote.insights',insightFeature(insights));

  const actionsInput=createActionsServiceInputs({
    store:actionInputs.store,files:actionInputs.files,sources:actionInputs.sources,connections:actionInputs.connections,executor:actionInputs.executor,
    configService:actionInputs.configService,semanticArtifacts:actionInputs.semanticArtifacts,assistantTasks:actionInputs.assistantTasks,
    ownerCalendarAuthority:actionInputs.ownerCalendarAuthority,
    externalCalendarAuthority:actionInputs.externalCalendarAuthority,
    readEvidence:ids=>actionInputs.evidenceReader.memories.readEvidence(ids),currentEvidence:id=>actionInputs.evidenceReader.memories.isCurrentEvidence(id),
    actionProviders:()=>actionInputs.pluginCenter.actionProviders(),connectorAction:input=>actionInputs.pluginCenter.executeConnectorAction(input),
    query:input=>actionInputs.queryAgent({...input,language:requestLocale.getStore()??'zh-CN'},'query','actions'),configured:()=>actionInputs.agent.configured,
    authorization:{credential:actionInputs.credential,connectionIdentity:actionInputs.connectionIdentity},
  });
  const actionsServices=createActionsServices(actionsInput.inputs);
  resources.beforeClose(()=>actionsServices.quiesce('shutdown'));
  resources.defer(()=>actionsServices.close());
  await actionsServices.prepare();
  actionsServices.start();
  routes.add('mote.actions',app=>actionsServices.routes(app));

  return Object.freeze({
    activityServices,
    activity:activityServices.activity,
    insights,
    insightServices:insights,
    insightRuns:insights.runs,
    actions:actionsInput.actionsForAssembly,
    actionsServices,
    externalCalendar:actionsServices.externalCalendar,
    contributeAssistantRoutes(cards:Parameters<typeof insightAssistantFeature>[1]){
      routes.add('mote.insights',insightAssistantFeature(insights,cards));
    },
  });
}

export interface ActionsAssemblyDependencies {
  readonly ownerCalendarAuthority?:import('../owner-calendar-instructions.js').OwnerCalendarAuthority;
  readonly externalCalendarAuthority?:import('../external-calendar-actions.js').ExternalCalendarAuthority;
  readonly store:Store;
  readonly assistantTasks:import('../assistant-tasks.js').AssistantTasks;
  readonly evidenceReader:EvidenceReader;
  readonly files:FileStore;
  readonly sources:SourceStore;
  readonly connections:Connections;
  readonly pluginCenter:Pick<PluginCenter,'actionProviders'|'executeConnectorAction'>;
  readonly agent:Pick<AgentRuntimeRegistry,'configured'>;
  readonly executor:ExecutionEngine;
  readonly configService:ConfigService;
  readonly semanticArtifacts:(ids:string[],operationId?:string,mode?:'lifecycle')=>Promise<string[]>;
  readonly credential:(request:FastifyRequest)=>ConnectionCredential|undefined;
  readonly connectionIdentity:(request:FastifyRequest)=>ConnectionCredential|undefined;
  readonly queryAgent:(input:QueryInput,operation?:'query'|'insight',moduleId?:string,usageOwner?:'query'|'caller')=>Promise<QueryResult>;
}
