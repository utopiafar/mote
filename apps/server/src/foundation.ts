import {randomUUID,timingSafeEqual} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {PluginHost,PluginHostError,type HostScope} from './runtime-scope.js';
import type {StateStore} from '@mote/shared/plugin-contracts';
import {configurationBootstrap,modelsConfigDomain} from './config.js';
import type {ConfigService} from './config-service.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {createConfigurationPlatform,type ConfigurationPlatformOptions} from './plugins/configuration-platform.js';
import {createVaultPlatformAssembly} from './plugins/vault-platform.js';
import type {FeatureRoute,FeatureScope} from './features/index.js';

export interface ServerFoundationInput {
  readonly configuration:ConfigurationPlatformOptions;
  readonly configService?:ConfigService;
  readonly store?:Store;
  readonly databaseUrl?:string;
  readonly backgroundWorker?:boolean;
}

export interface ServerRouteContribution {
  readonly active?:()=>boolean;
  mount(app:FastifyInstance,scope?:FeatureScope):void;
}

/** Plain feature-grouped HTTP route collector mounted once before listen. */
export class ServerRouteRegistry {
  private readonly entries=new Map<string,ServerRouteContribution[]>();
  add(featureId:string,contribution:ServerRouteContribution|((app:FastifyInstance,scope?:FeatureScope)=>void)){
    const entry=typeof contribution==='function'?{mount:contribution}:contribution;
    const list=this.entries.get(featureId)??[];
    list.push(entry);
    this.entries.set(featureId,list);
  }
  routes(order:readonly string[],disposeAgentTools:(id:string)=>void|Promise<void>):readonly FeatureRoute[]{
    const seen=new Set<string>(),result:FeatureRoute[]=[];
    for(const id of [...order,...this.entries.keys()]){
      if(seen.has(id))continue;seen.add(id);
      const parts=this.entries.get(id);
      if(!parts?.length)continue;
      const guards=parts.map(part=>part.active).filter((fn):fn is ()=>boolean=>typeof fn==='function');
      result.push(Object.freeze<FeatureRoute>({
        id,
        ...(guards.length?{active:()=>guards.every(guard=>guard())}:{}),
        mount(app,scope){
          scope.defer(()=>disposeAgentTools(id));
          for(const part of parts)part.mount(app,scope);
        },
      }));
    }
    return Object.freeze(result);
  }
}

export const DEFAULT_FEATURE_ORDER=Object.freeze([
  'mote.activity','mote.files','mote.actions','mote.connections','mote.developer-access',
  'mote.system','mote.storage','mote.capture','mote.context','mote.materials',
  'mote.coding','mote.sources','mote.sync','mote.models','mote.processing','mote.notes',
  'mote.devices','mote.media','mote.owner-questions','mote.memory','mote.imports',
  'mote.ask','mote.insights','mote.agent-view','mote.features',
] as const);

const noopLifecycle={prepare(){},start(){},quiesce(){},stop(){},dispose(){}};

/** Direct server foundation: configuration, PostgreSQL vault, owner bearer
 * verification, and the external plugin host for PluginCenter & connectors. */
export async function createServerFoundation(input:ServerFoundationInput){
  const configurationPlatform=createConfigurationPlatform(input.configuration,input.configService?{configService:input.configService}:{});
  let vault:ReturnType<typeof createVaultPlatformAssembly>|undefined;
  let pluginHost:PluginHost|undefined;
  try{
    await configurationPlatform.prepare();
    const configService=configurationPlatform.configService;
    const facts=configurationBootstrap(configService,input.configuration.privateCredential);
    if(!facts.owner.token)throw Error('Owner authorization token is required');
    const embedding=configService.current(modelsConfigDomain).embedding;
    vault=createVaultPlatformAssembly(
      {dataDir:facts.dataDir,databaseUrl:input.databaseUrl,embeddingEnabled:Boolean(embedding.model),maintenance:Boolean(input.backgroundWorker)},
      {...(input.store?{store:input.store}:{}),configService},
    );
    await vault.prepare();
    let hostScope!:HostScope;
    const stateOwner=()=>{if(!hostScope)throw new PluginHostError('dependency_unavailable');return hostScope;};
    const pluginStorage=Object.freeze({
      stateForScope:(scope:HostScope,sourceKinds:readonly string[]=[])=>vault!.instanceStateForAssembly(stateOwner(),scope,undefined,sourceKinds),
      controlForScope:(scope:HostScope)=>vault!.pluginControlForAssembly(stateOwner(),scope),
    });
    pluginHost=new PluginHost({kind:'central',id:randomUUID()},undefined,undefined,{
      stateFor:(scope:HostScope):StateStore=>pluginStorage.stateForScope(scope),
    });
    await pluginHost.install({
      identity:{host:pluginHost.identity,packageId:'mote.server',installationId:'build:server@1.0.0',instanceId:'server',activationId:randomUUID()},
      contributions:[],restartRequired:true,
      factory:context=>{hostScope=context.scope;return noopLifecycle;},
    });
    const expectedBearer=Buffer.from(`Bearer ${facts.owner.token}`);
    const authorization=Object.freeze({
      validOwnerBearer(header:string|undefined){
        if(typeof header!=='string')return false;
        const supplied=Buffer.from(header);
        return supplied.length===expectedBearer.length&&timingSafeEqual(supplied,expectedBearer);
      },
    });
    let closing:Promise<void>|undefined;
    return Object.freeze({
      configurationBootstrap:facts,
      configService,
      configurationPlatform,
      store:vault.store,
      vault,
      pluginHost,
      hostScope,
      pluginStorage,
      authorization,
      close:()=>closing??=(async()=>{
        const errors:unknown[]=[];
        try{await pluginHost!.close();}catch(error){errors.push(error);}
        try{await vault!.close();}catch(error){errors.push(error);}
        try{await configurationPlatform.close();}catch(error){errors.push(error);}
        if(errors.length)throw errors.length===1?errors[0]:new AggregateError(errors,'Server foundation shutdown failed');
      })(),
    });
  }catch(error){
    const errors:unknown[]=[error];
    if(pluginHost)try{await pluginHost.close();}catch(cleanup){errors.push(cleanup);}
    if(vault)try{await vault.close();}catch(cleanup){errors.push(cleanup);}
    try{await configurationPlatform.close();}catch(cleanup){errors.push(cleanup);}
    if(errors.length>1)throw new AggregateError(errors,'Server foundation startup and cleanup failed',{cause:error});
    throw error;
  }
}

export type ServerFoundation=Awaited<ReturnType<typeof createServerFoundation>>;
