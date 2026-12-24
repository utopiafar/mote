import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {serverConfigSchema} from '../config.js';
import type {z} from 'zod';
import type {ConnectionCredential,Connections} from '../connections.js';
import type {FeatureRoute} from './index.js';
import {registerConnectionServiceRoutes,type ConnectionServicesDependencies} from '../connection-services.js';

export interface ConnectionsFeatureDependencies extends Pick<ConnectionServicesDependencies,'store'|'sources'|'control'> {
  readonly config:Pick<z.output<typeof serverConfigSchema>,'profile'|'publicUrl'|'port'>;
  readonly connectors?:{readonly syncIntervalMs?:number};
  readonly connections:Connections;
  readonly connectionIdentity:(request:FastifyRequest)=>ConnectionCredential|undefined;
  readonly serverVersion:string;
}

/** Credential and login transport owned by the authorization platform. */
export function connectionsFeature(dependencies:ConnectionsFeatureDependencies):FeatureRoute {
  return Object.freeze({id:'mote.connections',mount(app:FastifyInstance){
    const {profile,publicUrl,port}=dependencies.config;
    dependencies.connections.routes(app,{serverVersion:dependencies.serverVersion,profile,serverUrl:publicUrl||`http://127.0.0.1:${port}`,identity:dependencies.connectionIdentity});
    registerConnectionServiceRoutes(app,{store:dependencies.store,control:dependencies.control,sources:dependencies.sources,connections:dependencies.connections,connectorConfig:dependencies.connectors});
  }});
}
