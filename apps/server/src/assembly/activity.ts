import type {ServerRouteRegistry} from '../foundation.js';
import type {ServerResources} from '../server-resources.js';
import type {ActivityDelegationReader} from '../activity.js';
import {retireActivityMemorySubscriptions} from '../activity-memory-index.js';
import {modelConfiguration} from '../model-configuration.js';
import type {ModelSettingsStore} from '../model-settings.js';
import type {AgentRuntimeRegistry} from '../agent-runtime-registry.js';
import {createActivityServices,type ActivityServicesDependencies} from '../plugins/activity-services.js';
import {createAgentViewServices,type AgentViewRouteDependencies} from '../plugins/agent-view-routes.js';

export interface ActivityAssemblyDependencies extends Omit<ActivityServicesDependencies,'options'|'config'|'delegation'> {
  readonly configService:ActivityServicesDependencies['config'];
  readonly modelSettings:ModelSettingsStore;
  readonly agent:Pick<AgentRuntimeRegistry,'configuredFor'>;
  readonly query:ActivityServicesDependencies['options']['query'];
  readonly lane:ActivityServicesDependencies['options']['lane'];
  readonly delegation:()=>ActivityDelegationReader;
  readonly agentView:AgentViewRouteDependencies;
}

export function prepareActivityDomains(routes:ServerRouteRegistry,resources:ServerResources,dependencies:ActivityAssemblyDependencies){
  retireActivityMemorySubscriptions(dependencies.store,'main');
  const activityServices=createActivityServices({
    store:dependencies.store,operations:dependencies.operations,materials:dependencies.materials,executor:dependencies.executor,
    config:dependencies.configService,isCollector:dependencies.isCollector,
    get delegation(){return dependencies.delegation();},
    options:{query:dependencies.query,lane:dependencies.lane,selection:profileId=>{
      const selected=dependencies.modelSettings.select('chat',profileId);
      return {...modelConfiguration(selected.id,selected.settings,dependencies.modelSettings.view().revision),configured:dependencies.agent.configuredFor(selected.id)};
    }},
  });
  resources.beforeClose(()=>activityServices.quiesce('shutdown'));
  resources.defer(()=>activityServices.close());
  activityServices.prepare();
  activityServices.start();
  routes.add('mote.activity',app=>activityServices.routes(app));

  const agentViewServices=createAgentViewServices(dependencies.agentView);
  resources.beforeClose(()=>agentViewServices.quiesce());
  resources.defer(()=>agentViewServices.close());
  agentViewServices.prepare();
  agentViewServices.start();
  routes.add('mote.agent-view',app=>agentViewServices.routes(app));

  return Object.freeze({activityServices,agentViewServices});
}
