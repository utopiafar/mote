import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {ConfigService} from '../config-service.js';
import type {ServerRouteRegistry} from '../foundation.js';
import type {ActivityDelegationReader} from '../activity.js';
import {createConversations,createConversationRoutes} from '../plugins/conversations.js';
import {createQueryRuntimePlatform,type QueryRuntimeDependencies,type QueryRuntimeServices} from '../plugins/query-runtime.js';
import {createQueryRunsPlatform,type QueryRunDependencies} from '../plugins/query-runs.js';
import {registerQueryRunRoutes} from '../features/ask/query-runs.js';
import {registerAssistantCommandRoutes} from '../features/ask/assistant-commands.js';
import type {AssistantDrafts} from '../assistant-drafts.js';
import type {AssistantTasks} from '../assistant-tasks.js';
import type {AssistantRoutines} from '../assistant-routines.js';
import type {ModelConnection} from '../background-model-authorization.js';
import type {ModelAuthorizationHost} from '../model-authorization-host.js';
import type {ServerResources} from '../server-resources.js';
import {conversationsConfigDomain,serverConfigDomain} from '../config.js';

export interface ConversationInputDependencies {
  readonly store:Parameters<typeof createConversations>[0];
  readonly resources:ServerResources;
  readonly routes:ServerRouteRegistry;
  readonly modelAuthorizationHost:Pick<ModelAuthorizationHost,'conversation'>;
}

export async function prepareConversations(dependencies:ConversationInputDependencies){
  const platform=createConversations(dependencies.store,dependencies.modelAuthorizationHost),routes=createConversationRoutes();
  dependencies.resources.defer(()=>platform.close());
  await platform.prepare();
  platform.start();
  routes.activate(platform.conversations);
  dependencies.routes.add('mote.ask',routes);
  return Object.freeze({conversations:platform.conversations});
}

export interface QueryRuntimeAssemblyDependencies extends Omit<QueryRuntimeDependencies,'conversationSettings'> {
  readonly configService:ConfigService;
  readonly resources:ServerResources;
}

export function prepareQueryRuntime(dependencies:QueryRuntimeAssemblyDependencies){
  const platform=createQueryRuntimePlatform({...dependencies,conversationSettings:()=>dependencies.configService.current(conversationsConfigDomain)});
  dependencies.resources.defer(()=>platform.close());
  platform.prepare();
  platform.start();
  return Object.freeze({queryServices:platform satisfies QueryRuntimeServices,query:platform.query});
}

export interface QueryRunsAssemblyDependencies extends Omit<QueryRunDependencies,'conversationSettings'> {
  readonly configService:ConfigService;
  readonly routes:ServerRouteRegistry;
  readonly resources:ServerResources;
  readonly availableModelConnections:()=>ModelConnection[];
  readonly assistantDrafts:Pick<AssistantDrafts,'command'>;
  readonly assistantTasks:Pick<AssistantTasks,'byTurn'|'byConversation'|'stopInConversation'|'get'|'acceptSuggestion'|'acceptCurrentInstruction'|'steering'>;
  readonly assistantRoutines:Pick<AssistantRoutines,'create'|'update'|'get'>;
  readonly assistantOwner:(request:FastifyRequest)=>void;
}

export async function prepareQueryRuns(dependencies:QueryRunsAssemblyDependencies){
  const platform=createQueryRunsPlatform({...dependencies,taskSteering:dependencies.assistantTasks.steering,acceptCurrentInstruction:(id,model)=>dependencies.assistantTasks.acceptCurrentInstruction(id,model),conversationSettings:()=>dependencies.configService.current(conversationsConfigDomain)});
  dependencies.resources.defer(()=>platform.close());
  await platform.prepare();
  await platform.start();
  dependencies.routes.add('mote.ask',(app:FastifyInstance)=>registerQueryRunRoutes(app,{
    queryRuns:()=>platform.port,modelAuthorizationHost:dependencies.modelAuthorizationHost,
    availableModelConnections:dependencies.availableModelConnections,modelSettings:dependencies.modelSettings,agent:dependencies.agent,
    conversations:dependencies.conversations,conversationQueue:()=>platform.conversationQueue,
    legacySynchronousQuery:dependencies.configService.current(serverConfigDomain).legacySynchronousQuery,
  }));
  dependencies.routes.add('mote.ask',(app:FastifyInstance)=>registerAssistantCommandRoutes(app,dependencies.assistantDrafts,dependencies.assistantTasks,dependencies.assistantOwner,dependencies.assistantRoutines));
  const metadata:ActivityDelegationReader=Object.freeze({
    list:()=>platform.delegation.list().map(({id})=>({id})),
    get:id=>{
      const {id:workId,operationId,goal,status,createdAt,updatedAt,units,events}=platform.delegation.get(id);
      return {id:workId,operationId,goal,status,createdAt,updatedAt,
        units:units.map(({id,title,status,artifactId,stepId,error})=>({id,title,status,artifactId,stepId,error})),
        events:events.map(({id,type,at,message,unitId})=>({id,type,at,message,unitId}))};
    },
    artifactMetadata:id=>platform.delegation.artifactMetadata(id).map(({id,unitId})=>({id,unitId})),
  });
  return Object.freeze({delegation:platform.delegation,queryRuns:platform.queryRuns,queryRunServices:platform,metadata});
}
