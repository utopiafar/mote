import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {ServerResources} from '../server-resources.js';
import type {ServerRouteRegistry} from '../foundation.js';
import {createAgentImportHost,type AgentImportHostDependencies} from '../agent-import-host.js';
import {createImportServices,type ImportServicesDependencies} from '../plugins/import-services.js';

export type ImportsAssemblyDependencies=ImportServicesDependencies & AgentImportHostDependencies & {
  readonly resources:ServerResources;
  readonly routes:ServerRouteRegistry;
  readonly requestSignal:(request:FastifyRequest)=>AbortSignal;
}

export async function assembleImports(dependencies:ImportsAssemblyDependencies){
  const importHost=createAgentImportHost(dependencies);
  const importServices=createImportServices(dependencies,importHost);
  dependencies.resources.defer(()=>importServices.close());
  await importServices.prepare();await importServices.start();
  dependencies.routes.add('mote.imports',(app:FastifyInstance)=>importServices.routes(app,dependencies.requestSignal));
  const {imports}=importServices;
  return Object.freeze({imports,importServices});
}
