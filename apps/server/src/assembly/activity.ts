import type {ServerRouteRegistry} from '../foundation.js';
import type {ServerResources} from '../server-resources.js';
import type {ActivityDelegationReader} from '../activity.js';
import {createActivityServices,type ActivityServicesDependencies} from '../plugins/activity-services.js';
import {createAgentViewServices,type AgentViewRouteDependencies} from '../plugins/agent-view-routes.js';

export interface ActivityAssemblyDependencies extends Omit<ActivityServicesDependencies,'delegation'> {
  readonly delegation:()=>ActivityDelegationReader;
  readonly agentView:AgentViewRouteDependencies;
}

export function prepareActivityDomains(routes:ServerRouteRegistry,resources:ServerResources,dependencies:ActivityAssemblyDependencies){
  const activityServices=createActivityServices({
    store:dependencies.store,operations:dependencies.operations,
    isCollector:dependencies.isCollector,
    get delegation(){return dependencies.delegation();},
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
