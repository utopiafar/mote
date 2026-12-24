import type {ServerRouteRegistry} from '../foundation.js';
import type {ServerResources} from '../server-resources.js';
import {createActivityServices,type ActivityServicesDependencies} from '../plugins/activity-services.js';

export type ActivityAssemblyDependencies = ActivityServicesDependencies;

export async function prepareActivityDomains(routes:ServerRouteRegistry,resources:ServerResources,dependencies:ActivityAssemblyDependencies){
  const activityServices=createActivityServices({
    store:dependencies.store,operations:dependencies.operations,
    isCollector:dependencies.isCollector,
  });
  resources.beforeClose(()=>activityServices.quiesce('shutdown'));
  resources.defer(()=>activityServices.close());
  await activityServices.prepare();
  await activityServices.start();
  routes.add('mote.activity',app=>activityServices.routes(app));

  return Object.freeze({activityServices});
}
