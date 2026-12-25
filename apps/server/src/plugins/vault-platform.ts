import type {PluginScope} from '@mote/shared/plugin-contracts';
import type {HostScope} from '../runtime-scope.js';
import {stateLimits,type StateLimits} from '@mote/shared/plugin-contracts';
import {EvidenceStore as Store,StoreError} from '../evidence-store.js';
import type {SourceStore} from '../sources.js';
import type {FileStore} from '../files.js';
import type {MaterialStore} from '../materials.js';
import {ArchivedFileStore} from '../archived-files.js';
import {BackgroundModelAuthorization,type ModelConnection} from '../background-model-authorization.js';
import {ModelAuthorizationHost} from '../model-authorization-host.js';
import {Connections} from '../connections.js';
import {IngressService} from '../ingress.js';
import {LoginHandoffs} from '../login-handoffs.js';
import {ExecutionEngine} from '../execution-engine.js';
import {ProviderAdmission} from '../provider-admission.js';
import {Operations} from '../operations.js';
import type {ExecutionModelAuthority} from '../plugin-runtime-ports.js';
import type {ConfigService} from '../config-service.js';
import {MaintenanceWorker} from '../maintenance.js';
import {UsageLedger} from '../usage.js';
import {createVaultInstanceState} from '../plugin-instance-state-storage.js';
import {createVaultPluginControlStore} from '../plugin-control-storage.js';

/** Private host configuration, never a Manifest configuration value or a wire DTO. */
export interface VaultPlatformOptions {
  readonly dataDir:string;
  readonly databaseUrl?:string;
  readonly embeddingEnabled?:boolean;
  readonly maintenance?:boolean;
}

/** Fixed host-bound storage factories. They return the trusted domain instance
 * only to the host-bound plugin; public plugin/port consumers receive frozen
 * closure facades from that plugin, never this instance or Store/DB. */
export interface VaultAuthorizationFactories {
  authorizationControlForAssembly(available:()=>ModelConnection[]):BackgroundModelAuthorization;
  authorizationRepositoriesForAssembly(input:{control:BackgroundModelAuthorization;sources:SourceStore;files:FileStore;materials:MaterialStore;ingress?:IngressService;connections?:Connections;clock?:()=>number}):{host:ModelAuthorizationHost;connections:Connections;handoffs:LoginHandoffs;ingress?:IngressService};
}
export interface VaultExecutionFactories {
  executionForAssembly(input:{clock?:()=>number;modelAuthority:ExecutionModelAuthority}):{executor:ExecutionEngine;providerAdmission:ProviderAdmission;operations:Operations};
}

/** Trusted bootstrap bridge only. Not a published service, SDK, ordinary plugin
 * capability or replacement for domain authorization. It preserves the current legacy
 * composition until domain factories replace it. Caller-supplied Store is borrowed. */
export function createVaultPlatformAssembly(options:VaultPlatformOptions,dependencies:{store?:Store;configService?:ConfigService}={}){
  const config={...options},borrowed=dependencies.store;
  if(!config.dataDir)throw new StoreError('Invalid vault configuration');
  let releaseBorrowed:(()=>Promise<void>)|undefined;
  let store:Store|undefined,archivedFiles:ArchivedFileStore|undefined,maintenance:MaintenanceWorker|undefined;
  let usage:UsageLedger|undefined,usageOwner:HostScope|undefined;
  let phase:'created'|'prepared'|'closing'|'closed'='created',closing:Promise<void>|undefined,accessorsClosing:Promise<void>|undefined;
  const assertPrepared=()=>{if(phase!=='prepared')throw new StoreError('Vault assembly is unavailable',503);};
  const pluginCurrent=(owner:HostScope,consumer:HostScope)=>{
    let released=false;
    const current=()=>{
      assertPrepared();
      store!.assertOpen();
      try{if(released)throw Error();owner.assertCurrent();owner.signal.throwIfAborted();consumer.assertCurrent();consumer.signal.throwIfAborted();}
      catch{throw new StoreError('Vault plugin storage scope is unavailable',503);}
    };
    current();consumer.defer(()=>{released=true;});return current;
  };
  const stopAccessors=()=>accessorsClosing??=(async()=>{
    const errors:unknown[]=[];
    try{await maintenance?.close();}catch(error){errors.push(error);}
    if(errors.length)throw new AggregateError(errors,'Vault accessors failed to stop');
  })();
  const close=()=>closing??=(async()=>{
    phase='closing';const errors:unknown[]=[];
    try{await stopAccessors();}catch(error){errors.push(error);}
    try{if(!borrowed)await store?.close();else await releaseBorrowed?.();}catch(error){errors.push(error);}
    phase='closed';if(errors.length)throw new AggregateError(errors,'Vault assembly disposal failed');
  })();
  return Object.freeze({
    async prepare(){
      if(phase!=='created')throw new StoreError('Vault assembly is unavailable',503);
      try{
        if(borrowed)releaseBorrowed=await borrowed.borrowForCentral(config.dataDir,config.databaseUrl);
        store=borrowed??await Store.open(config.dataDir,{central:true,databaseUrl:config.databaseUrl,embeddingEnabled:config.embeddingEnabled,maintenance:config.maintenance});
        archivedFiles=new ArchivedFileStore(store);
        phase='prepared';
      }catch(error){try{await close();}catch(cleanup){throw new AggregateError([error,cleanup],'Vault assembly preparation and cleanup failed',{cause:error});}throw error;}
    },
    get store(){assertPrepared();return store!;},
    get archivedFiles(){assertPrepared();return archivedFiles!;},
    /** Trusted Host factory only: the real scope fixes the namespace and the
     * verified connector manifest fixes source kinds. No factory is published. */
    instanceStateForAssembly(owner:HostScope,consumer:HostScope,limits:StateLimits=stateLimits,sourceKinds:readonly string[]=[]){
      const current=pluginCurrent(owner,consumer);return createVaultInstanceState(store!,consumer,current,limits,sourceKinds);
    },
    /** Opening retains the original control installation call point. Only the
     * fixed control operations escape; the Vault owns the PostgreSQL repository. */
    pluginControlForAssembly(owner:HostScope,consumer:HostScope){
      const current=pluginCurrent(owner,consumer);return createVaultPluginControlStore(store!,current);
    },
    /** The real storage activation owns recovery and the backend. Consumer
     * views only share it; none can retrieve or close the borrowed Store. */
    usageForAssembly(owner:HostScope,consumer:PluginScope):UsageLedger{
      assertPrepared();
      if(usageOwner&&usageOwner!==owner)throw new StoreError('Vault usage owner changed',503);
      const ownerCurrent=()=>{
        assertPrepared();
        try{owner.assertCurrent();owner.signal.throwIfAborted();}
        catch{throw new StoreError('Vault usage owner is unavailable',503);}
      };
      let released=false;
      const current=()=>{
        ownerCurrent();if(released)throw new StoreError('Vault usage access is unavailable',503);
        try{consumer.assertCurrent();consumer.signal.throwIfAborted();}
        catch{throw new StoreError('Vault usage consumer is unavailable',503);}
      };
      current();consumer.defer(()=>{released=true;});
      usageOwner=owner;usage??=new UsageLedger(store!,ownerCurrent);
      return new UsageLedger(usage,current);
    },
    authorizationControlForAssembly(available:()=>ModelConnection[]):BackgroundModelAuthorization{
      assertPrepared();return new BackgroundModelAuthorization(store!,available);
    },
    authorizationRepositoriesForAssembly(input:{control:BackgroundModelAuthorization;sources:SourceStore;files:FileStore;materials:MaterialStore;ingress?:IngressService;connections?:Connections;clock?:()=>number}){
      assertPrepared();
      const mismatch=(message:string)=>Object.assign(new StoreError(message,503),{code:'authorization_repository_mismatch'});
      if(input.control.constructor!==BackgroundModelAuthorization||input.sources.store!==store||input.files.store!==store||input.materials.store!==store)
        throw mismatch('Authorization repository mismatch');
      if(input.connections&&!input.connections.usesStore(store!))throw mismatch('Authorization connection repository mismatch');
      if(input.ingress&&!input.ingress.usesRepositories(store!,input.sources,input.files))throw mismatch('Authorization ingress repository mismatch');
      const host=new ModelAuthorizationHost(input.control,store!,input.materials,input.files);
      const connections=input.connections??new Connections(store!,input.sources,{clock:input.clock});
      const handoffs=new LoginHandoffs(connections,input.clock);
      return {host,connections,handoffs,...(input.ingress?{ingress:input.ingress}:{})};
    },
    executionForAssembly(input:{clock?:()=>number;modelAuthority:ExecutionModelAuthority}){
      assertPrepared();
      const executor=new ExecutionEngine(store!,input.clock);executor.bindModelAuthority(input.modelAuthority);
      const providerAdmission=new ProviderAdmission(store!,input.clock),operations=new Operations(store!);
      return {executor,providerAdmission,operations};
    },
    startMaintenance(){
      assertPrepared();if(accessorsClosing)throw new StoreError('Vault assembly is stopping',503);
      if(config.maintenance&&!maintenance)maintenance=new MaintenanceWorker(store!);return maintenance;
    },
    stopAccessors,close,
  });
}
