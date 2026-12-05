import type {FastifyInstance} from 'fastify';
import type {ServerResources} from '../server-resources.js';
import type {ServerRouteRegistry} from '../foundation.js';
import {createAgentImportHost} from '../agent-import-host.js';
import {createImportServices,type ImportServicesDependencies} from '../plugins/import-services.js';

export interface ImportsAssemblyDependencies extends ImportServicesDependencies {
  readonly resources:ServerResources;
  readonly routes:ServerRouteRegistry;
}

export function assembleImports(dependencies:ImportsAssemblyDependencies){
  const importHost=createAgentImportHost(dependencies);
  const importServices=createImportServices(dependencies,importHost);
  dependencies.resources.defer(()=>importServices.close());
  importServices.prepare();importServices.start();
  dependencies.routes.add('mote.imports',(app:FastifyInstance)=>importServices.routes(app));
  const {imports}=importServices;
  return Object.freeze({imports,importServices});
}
