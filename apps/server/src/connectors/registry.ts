import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import type {HostScope} from '../runtime-scope.js';
import type {StateStore} from '@mote/shared/plugin-contracts';
import type {StopReason} from '@mote/shared/plugin-contracts';
import {sourceKindSchema,type ActionPluginProvider,type ConnectorActionExecution,type ConnectorActionReceipt,type SourceCapabilityDescriptor} from '@mote/shared';
import {z} from 'zod';
import {ConnectorError,type ConnectorActivation,type ConnectorContext} from './types.js';

type Method='GET'|'POST'|'PUT'|'DELETE';
export type OwnerRoute={
  method:Method;
  path:`/api/connectors/${string}`;
  handler:(request:FastifyRequest,reply:FastifyReply)=>unknown;
  bodyLimit?:number;
};
export type OAuthCallback={
  path:`/oauth/${string}/callback`;
  /** A specific prefix wins over the callback without a prefix at the same path. */
  statePrefix?:string;
  complete:(state:string,code:string)=>Promise<unknown>;
  successMessage:string;
  failureMessage:string;
};
export interface ConnectorHost {
  /** Owner authorization and operation error handling are applied by the host. */
  ownerRoute(route:OwnerRoute):void;
  /** The host validates callback inputs and sets restrictive response headers. */
  oauthCallback(callback:OAuthCallback):void;
}
export type ConnectorInstanceState='active'|'failed'|'blocked';
export interface ConnectorInventoryEntry {id:string;version:string;sourceKinds:string[];active:boolean;state:ConnectorInstanceState;error?:string}
export interface ConnectorRouteHandle {release(reason?:StopReason):Promise<void>}
/** Trusted H05/29 assembly seam. The dispatcher-backed adapter supplies it; ordinary
 * consumers never receive this registration object. */
export interface ConnectorHttpHost {
  ownerRoute(route:OwnerRoute,scope:HostScope):ConnectorRouteHandle;
  oauthCallback(callback:OAuthCallback,scope:HostScope):ConnectorRouteHandle;
}
export interface ConnectorRegistryOptions {
  readonly http?:ConnectorHttpHost;
  /** Fixed by H05 to the actual installed instance scope, never consumer-selectable. */
  readonly scopeFor?:(manifest:ConnectorManifest)=>HostScope;
  /** Trusted host binding: the state namespace comes from the instance scope. */
  readonly stateFor?:(manifest:ConnectorManifest,scope?:HostScope)=>StateStore;
  /** Installed-package configuration resolved by the trusted host for this
   * exact manifest. Built-in deployment connectors return undefined. */
  readonly activationFor?:(manifest:ConnectorManifest)=>ConnectorActivation|undefined;
  readonly statusScope?:HostScope;
  /** Trusted transport mount only (for example the existing MCP Fastify transport). */
  readonly transport?:(instance:ConnectorInstance)=>void|Promise<void>;
  /** The adapter installs per-instance capabilities itself. */
  readonly manageCapabilities?:boolean;
  /** Owner-selected state of bundled connectors, separate from account status. */
  readonly pluginStates?:()=>Promise<Record<string,{enabled:boolean}>>|Record<string,{enabled:boolean}>;
}
export interface ConnectorInstance {
  init?():Promise<void>;
  /** Replace future polling timers without cancelling an operation already in progress. */
  configureSyncInterval?(intervalMs:number):void;
  configure?(host:ConnectorHost):void;
  status?():unknown;
  /** Source-specific adapter for one already-confirmed Central action. The host
   * owns validation, authorization, operation identity and receipts. */
  executeAction?(request:ConnectorActionExecution):ConnectorActionReceipt|Promise<ConnectorActionReceipt>;
  /** Built-in deployment connectors may declare a write scope here. Installed
   * packages continue to declare action capabilities in their manifest. */
  actionProviders?():ActionPluginProvider[];
  /** Only trusted deployment modules should mount a custom transport with its own authorization. */
  mountTransport?(app:FastifyInstance):void|Promise<void>;
  close?():void|Promise<void>;
}
export interface ConnectorManifest<C=ConnectorContext> {
  apiVersion:1;
  id:string;
  /** Existing built-in kinds can be named; new namespaced kinds require a capability descriptor. */
  sourceKinds:readonly (string|{kind:string;capabilities:SourceCapabilityDescriptor})[];
  /** Optional key in GET /api/connectors/status. */
  statusKey?:string;
  /** Trusted deployment code receives the exact host-owned instance scope. */
  create(context:C,scope:HostScope):ConnectorInstance|Promise<ConnectorInstance>;
}

// Installed code receives only its declared source capabilities. In particular
// neither a Store nor an owner credential nor a transaction callback crosses
// this boundary. Deployment transports are assembled separately below.
function installedContext(host:ConnectorContext,activation:ConnectorActivation,state:StateStore|undefined,scope:HostScope,manifest:ConnectorManifest){
  const declared=new Set(activation.catalog?.flatMap(entry=>entry.kinds)??[]);
  const kinds=new Set(manifest.sourceKinds.map(entry=>typeof entry==='string'?entry:entry.kind).filter(kind=>declared.has(kind)));
  const current=({kind}:{kind:string})=>{
    scope.assertCurrent();
    if(!kinds.has(kind))throw new ConnectorError('connector_source_forbidden',403);
  };
  const sources=host.sources;
  const getSource=async(id:string)=>{
    scope.assertCurrent();
    const value=await sources.getSource(id);current(value);return value;
  };
  const port={
    getSource,
    async getItem(id:string,externalId:string){
      const source=await getSource(id);
      const item=await sources.getItem(id,externalId);
      if(item)current(await sources.assertSyncScope(id,source.syncScopeVersion??0,source.syncAccessVersion??0));
      scope.assertCurrent();return item;
    },
    async assertSyncScope(id:string,version:number,access=0){
      scope.assertCurrent();
      const value=await sources.assertSyncScope(id,version,access);current(value);return value;
    },
    register:(input:unknown)=>sources.register(input,current),
    update:(id:string,patch:Parameters<typeof sources.update>[1])=>sources.update(id,patch,current),
    reportStatus:(id:string,status:Parameters<typeof sources.reportStatus>[1],version?:number,access=0)=>sources.reportStatus(id,status,version,current,access),
    withdrawSync:(id:string,code?:string)=>sources.withdrawSync(id,code,current),
    resetCoverage:(id:string)=>sources.resetCoverage(id,current),
    upsert:(id:string,item:unknown,pin?:()=>void|Promise<unknown>)=>sources.upsert(id,item,async source=>{
      current(source);await pin?.();scope.assertCurrent();
    }),
  };
  const bindings=activation.catalog?.some(entry=>entry.attachToBinding==='lark')?{lark:host.bindings?.lark}:undefined;
  return {activation,state,bindings,fetch:host.fetch,sources:Object.freeze(port),
    config:{connectors:{syncIntervalMs:host.config.connectors?.syncIntervalMs}}};
}
export type InstalledConnectorContext=ReturnType<typeof installedContext>;

const descriptorSchema=z.object({
  lifecycle:z.enum(['continuous','one-shot','external-push']),
  discovery:z.enum(['local-selection','provider-list','explicit-selection']),
  listening:z.enum(['filesystem','polling','none']),
  readOriginal:z.enum(['collector-request','explicit-provider-read','none']),
  synchronization:z.enum(['revisions','import-only','push-only']),
  externalWrite:z.literal(false),
}).strict();
const connectorId=/^[a-z][a-z0-9-]{0,63}$/;
const failureCode=(error:unknown,fallback:string)=>{
  const code=(error as {code?:unknown})?.code;
  return typeof code==='string'&&/^[a-z][a-z0-9_.:-]{0,99}$/.test(code)?code:fallback;
};
/** Late-disposal failures are shutdown cleanup, distinct from an ordinary
 * create/init failure owned by the install caller. */
export const connectorCleanupFailure=(errors:readonly unknown[])=>Object.assign(new AggregateError(errors,'Connector cleanup failed'),{connectorCleanup:true as const});
export const isConnectorCleanupFailure=(error:unknown)=>Boolean(error&&typeof error==='object'&&(error as {connectorCleanup?:unknown}).connectorCleanup===true);

/** A deployment scoped registry: plugins are explicit trusted code, archive contents are never loaded as code. */
export class ConnectorRegistry {
  private manifests:ConnectorManifest[]=[];
  private instances:{manifest:ConnectorManifest;instance:ConnectorInstance;scope?:HostScope;disposed?:boolean}[]=[];
  private failures=new Map<string,{manifest:ConnectorManifest;state:'failed'|'blocked';error:string}>();
  private addedKinds:string[]=[];
  private statusHandle?:ConnectorRouteHandle;
  private started=false;
  private closed=false;
  private closing?:Promise<void>;
  constructor(private context:ConnectorContext,private options:ConnectorRegistryOptions={}){}

  register(value:unknown,hot=false){
    if(this.closed||(!hot&&this.started))throw Error('Connector registry is already started');
    if(!value||typeof value!=='object')throw Error('Invalid connector manifest');
    const manifest=value as ConnectorManifest;
    if(manifest.apiVersion!==1||typeof manifest.id!=='string'||!connectorId.test(manifest.id)||typeof manifest.create!=='function'||!Array.isArray(manifest.sourceKinds)||manifest.sourceKinds.length>20||manifest.statusKey!==undefined&&(typeof manifest.statusKey!=='string'||!connectorId.test(manifest.statusKey)))throw Error('Invalid connector manifest');
    if(this.manifests.some(other=>other.id===manifest.id))throw Error(`Connector ${manifest.id} is already registered`);
    if(manifest.statusKey&&this.manifests.some(other=>other.statusKey===manifest.statusKey))throw Error(`Connector status ${manifest.statusKey} is already registered`);
    for(const item of manifest.sourceKinds){
      const kind=typeof item==='string'?item:item?.kind;
      sourceKindSchema.parse(kind);
      if(typeof item!=='string')descriptorSchema.parse(item.capabilities);
    }
    this.manifests.push(manifest);
  }
  addManifest(value:unknown){this.register(value,true);}
  manifest(id:string){return this.manifests.find(manifest=>manifest.id===id);}
  private createInstance(manifest:ConnectorManifest,scope:HostScope){
    const state=this.options.stateFor?.(manifest,scope),activation=this.options.activationFor?.(manifest);
    if(activation){
      const installed=manifest as unknown as ConnectorManifest<InstalledConnectorContext>;
      return installed.create(installedContext(this.context,activation,state,scope,manifest),scope);
    }
    return manifest.create({...this.context,...(state?{state}:{})},scope);
  }

  async start(){
    if(this.started||this.closed)throw Error('Connector registry is already started');
    this.started=true;
    try{
      if(this.options.manageCapabilities!==false)for(const manifest of this.manifests)for(const entry of manifest.sourceKinds){
        const kind=typeof entry==='string'?entry:entry.kind;
        if(typeof entry==='string'){
          if(!this.context.sources.capabilities.has(kind))throw Error(`Connector source kind ${kind} has no installed capability`);
        }else{
          this.context.sources.capabilities.register(kind,entry.capabilities);
          this.addedKinds.push(kind);
        }
      }
      for(const manifest of this.manifests){
        const scope=this.options.scopeFor?.(manifest);
        if(!scope)throw Error('Connector scope is unavailable');
        const instance=await this.createInstance(manifest,scope);
        if(!instance||typeof instance!=='object')throw Error(`Connector ${manifest.id} did not create an instance`);
        const disposedLate=async()=>{
          try{await instance.close?.();}catch(cleanup){throw new AggregateError([Error('Connector registry is closed'),cleanup],'Connector late initialization and disposal failed');}
          throw Error('Connector registry is closed');
        };
        if(this.closed)await disposedLate();
        const entry={manifest,instance,...(scope?{scope}:{}),disposed:false};this.instances.push(entry);
        if(this.closed){this.instances.splice(this.instances.indexOf(entry),1);if(!entry.disposed){entry.disposed=true;await disposedLate();}throw Error('Connector registry is closed');}
        await instance.init?.();
        if(this.closed){
          // close() may already own this instance while init was pending; never
          // invoke a non-idempotent connector close a second time.
          if(!entry.disposed){entry.disposed=true;await disposedLate();}
          throw Error('Connector registry is closed');
        }
      }
      if(this.closed)throw Error('Connector registry is closed');
      const http=this.options.http;if(!http)throw Error('Connector HTTP host is unavailable');
      if(!this.options.statusScope)throw Error('Connector status scope is unavailable');
      this.mountStatus(this.options.statusScope);
      for(const {instance,scope} of this.instances){
        if(!scope)throw Error('Connector scope is unavailable');
        instance.configure?.({ownerRoute:route=>http.ownerRoute(route,scope),oauthCallback:callback=>http.oauthCallback(callback,scope)});
      }
      for(const {instance} of this.instances)if(instance.mountTransport){
        if(!this.options.transport)throw Error('Connector transport is unavailable');
        await this.options.transport(instance);
      }
      return this;
    }catch(error){try{await this.close();}catch(cleanup){throw new AggregateError([error,cleanup],'Connector initialization and disposal failed',{cause:error});}throw error;}
  }

  private async statusView(){
    const entries=this.instances.filter(entry=>entry.manifest.statusKey&&entry.instance.status);
    const statuses=await Promise.all(entries.map(async({manifest,instance,scope})=>{
      scope?.assertCurrent();
      return [manifest.statusKey!,await instance.status!()] as const;
    }));
    const pluginStates=await this.options.pluginStates?.();
    for(const entry of entries){
      if(entry.disposed)throw new ConnectorError('connector_status_changed',409);
      entry.scope?.assertCurrent();
    }
    return {...Object.fromEntries(statuses),...(pluginStates?{pluginStates}:{})};
  }
  mountStatus(scope:HostScope){
    if(!this.options.http)throw Error('Connector HTTP host is unavailable');
    if(this.statusHandle)throw Error('Connector status is already mounted');
    this.statusHandle=this.options.http.ownerRoute({method:'GET',path:'/api/connectors/status',handler:()=>this.statusView()},scope);
  }
  recordFailure(manifest:ConnectorManifest,error:unknown,state:'failed'|'blocked'='failed'){
    this.failures.set(manifest.id,{manifest,state,error:failureCode(error,state==='blocked'?'connector_blocked':'connector_failed')});
  }
  clearFailure(id:string){this.failures.delete(id);}
  /** Start one connector instance. Failure rolls back only this entry and its
   * instance; the caller owns the H04 scope and releases routes/capabilities. */
  async startInstance(manifest:ConnectorManifest,scope:HostScope){
    const http=this.options.http;if(!http)throw Error('Connector HTTP host is unavailable');
    if(this.closed)throw Error('Connector registry is closed');
    if(this.instances.some(entry=>entry.manifest.id===manifest.id))throw Error(`Connector ${manifest.id} is already started`);
    scope.assertCurrent();
    let instance:ConnectorInstance|undefined;
    try{instance=await this.createInstance(manifest,scope);}catch(error){this.recordFailure(manifest,error);throw error;}
    if(!instance||typeof instance!=='object'){this.recordFailure(manifest,Error('Invalid connector instance'),'failed');throw Error(`Connector ${manifest.id} did not create an instance`);}
    try{scope.assertCurrent();}catch(error){try{await instance.close?.();}catch(cleanup){throw connectorCleanupFailure([error,cleanup]);}throw error;}
    if(this.closed){
      try{await instance.close?.();}catch(cleanup){throw connectorCleanupFailure([Error('Connector registry is closed'),cleanup]);}
      throw Error('Connector registry is closed');
    }
    const entry={manifest,instance,scope,disposed:false};this.instances.push(entry);
    try{
      if(this.closed){const index=this.instances.indexOf(entry);if(index>=0)this.instances.splice(index,1);entry.disposed=true;try{await instance.close?.();}catch(cleanup){throw connectorCleanupFailure([Error('Connector registry is closed'),cleanup]);}throw Error('Connector registry is closed');}
      await instance.init?.();
      scope.assertCurrent();
      if(this.closed)throw Error('Connector registry is closed');
      instance.configure?.({
        ownerRoute:route=>http.ownerRoute(route,scope),
        oauthCallback:callback=>http.oauthCallback(callback,scope),
      });
      if(instance.mountTransport){
        if(!this.options.transport)throw Error('Connector transport is unavailable');
        await this.options.transport(instance);
      }
      this.clearFailure(manifest.id);
    }catch(error){
      const index=this.instances.indexOf(entry);if(index>=0)this.instances.splice(index,1);
      this.recordFailure(manifest,error);
      if(!entry.disposed){entry.disposed=true;try{await instance.close?.();}catch(cleanup){throw connectorCleanupFailure([error,cleanup]);}}
      throw error;
    }
  }
  async executeAction(id:string,request:ConnectorActionExecution):Promise<ConnectorActionReceipt>{
    if(this.closed)throw Error('Connector registry is closed');
    const entry=this.instances.find(item=>item.manifest.id===id);
    if(!entry||typeof entry.instance.executeAction!=='function')throw Error(`Connector ${id} cannot execute actions`);
    entry.scope?.assertCurrent();
    return entry.instance.executeAction(request);
  }
  /** Live built-in action declarations, attributed to their connector id. */
  actionProviders():{connectorId:string;provider:ActionPluginProvider}[]{
    if(this.closed)return [];
    return this.instances.flatMap(({manifest,instance})=>(instance.actionProviders?.()??[]).map(provider=>({connectorId:manifest.id,provider})));
  }
  async stop(id:string,beforeClose?:()=>void|Promise<void>){
    const index=this.instances.findIndex(item=>item.manifest.id===id);if(index<0){this.clearFailure(id);return;}
    const [entry]=this.instances.splice(index,1);
    entry.disposed=true;
    const errors:unknown[]=[];
    if(beforeClose)try{await beforeClose();}catch(error){errors.push(error);}
    try{await entry.instance.close?.();}catch(error){errors.push(error);}
    if(errors.length){this.recordFailure(entry.manifest,errors[0]);throw new AggregateError(errors,'Connector instance stop failed');}
    this.clearFailure(id);
  }

  inventory():ConnectorInventoryEntry[]{
    const active:ConnectorInventoryEntry[]=this.instances.map(({manifest})=>({id:manifest.id,version:String(manifest.apiVersion),sourceKinds:manifest.sourceKinds.map(k=>typeof k==='string'?k:k.kind),active:!this.closed,state:'active'}));
    const failed:ConnectorInventoryEntry[]=[...this.failures.values()].filter(value=>!this.instances.some(entry=>entry.manifest.id===value.manifest.id)).map(({manifest,state,error})=>({id:manifest.id,version:String(manifest.apiVersion),sourceKinds:manifest.sourceKinds.map(k=>typeof k==='string'?k:k.kind),active:false,state,error}));
    return [...active,...failed].sort((a,b)=>a.id.localeCompare(b.id));
  }
  configureSyncInterval(intervalMs:number){
    if(this.closed)return;
    z.number().int().positive().max(2_147_483_647).parse(intervalMs);
    const config=this.context.config.connectors??={directory:`${this.context.config.dataDir}/connectors`};
    config.syncIntervalMs=intervalMs;
    for(const {instance} of this.instances)instance.configureSyncInterval?.(intervalMs);
  }
  close(){return this.closing??=(async()=>{
    this.closed=true;
    const errors:unknown[]=[];
    // Fence status before disposing instances; the status scope itself may be
    // shared, so release only this registration instead of closing it.
    const status=this.statusHandle;this.statusHandle=undefined;
    if(status)try{await status.release('shutdown');}catch(error){errors.push(error);}
    for(const entry of [...this.instances].reverse()){entry.disposed=true;try{await entry.instance.close?.();}catch(error){errors.push(error);}}
    for(const kind of this.addedKinds)try{this.context.sources.capabilities.unregister(kind);}catch(error){errors.push(error);}
    if(errors.length)throw new AggregateError(errors,'Connector disposal failed');
  })();}
}
