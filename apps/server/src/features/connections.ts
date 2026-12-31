import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {serverConfigSchema} from '../config.js';
import {z} from 'zod';
import {sourceIdSchema} from '@mote/shared';
import type {SourceStore} from '../sources.js';
import {ConnectionError} from '../connections.js';
import type {ConnectionCredential,Connections} from '../connections.js';
import type {FeatureRoute} from './index.js';
import {registerConnectionServiceRoutes,type ConnectionServicesDependencies} from '../connection-services.js';

export interface ConnectionsFeatureDependencies extends Pick<ConnectionServicesDependencies,'store'|'sources'|'control'> {
  readonly sources:Pick<SourceStore,'listSources'|'browserHistory'|'forgetBrowserHistory'|'browserFootprint'>;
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
    const owner=(request:FastifyRequest)=>{
      const identity=dependencies.connectionIdentity(request);
      if(!identity)return; // root owner authenticated by the host
      dependencies.connections.assertActive(identity);
      if(!dependencies.connections.isOwner(identity))throw new ConnectionError('connection_scope_denied',403,'Owner required');
    };
    app.get('/api/browser/footprint',async request=>{
      owner(request);
      const range=z.object({sourceId:sourceIdSchema,after:z.string().datetime({offset:true}),before:z.string().datetime({offset:true}),
        limit:z.coerce.number().int().min(1).max(500).optional(),offset:z.coerce.number().int().min(0).max(1000000).optional()})
        .strict().refine(value=>{
          const span=Date.parse(value.before)-Date.parse(value.after);
          return span>0&&span<=93*86400000;
        }).parse(request.query);
      const page=await dependencies.sources.browserFootprint(range);
      owner(request);
      return page;
    });
    app.get('/api/browser/history',async request=>{
      owner(request);
      const items=await dependencies.sources.browserHistory();
      owner(request);
      return {items};
    });
    app.post('/api/browser/history/forget',async request=>{
      owner(request);
      const {sourceId,origin,version}=z.object({sourceId:sourceIdSchema,origin:z.string().max(4000).nullable(),
        version:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(request.body);
      return dependencies.sources.forgetBrowserHistory(sourceId,origin,version,()=>owner(request));
    });
  }});
}
