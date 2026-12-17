import {actionPluginCapabilitySchema,pluginNavIcon,type PluginNavIcon,type ActionPluginProvider,type CentralConnectorActionTarget,type ConnectorActionExecution,type ConnectorActionReceipt,type PluginSourceContribution} from '@mote/shared';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {PluginBuildView,PluginCenterView,PluginConfigurationField,PluginInstanceView,PluginPackageView,PluginCapability} from '@mote/shared';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {GitHubPluginReleases,type PluginManifest,type ResolvedPluginRelease} from './plugin-release.js';
import {memoryControlCommandSchema} from './memory-automation.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {installSchemaPlan} from './schema-installation.js';
import {pluginReleasePreviewsSchemaInstallation} from './plugin-surface-schema.js';
import type {PluginControlStore,BuildInstance,BuildInstanceRecord,BuildPackageRecord,BuildSelection} from './plugins/plugin-control-store.js';
import type {ManifestContribution} from '@mote/plugin-api';
import {type PluginLifecycle,type ServiceBinding,type ScopeIdentity} from '@mote/plugin-api/contracts';
import {PluginHostError,type PluginHost,type PluginHandle,type HostPluginContext,type HostScope} from '@mote/plugin-host';
import {centralServices} from './plugins/central-contracts.js';
import {officialPluginCatalog} from './official-plugin-catalog.js';
import {Context,type Plugin} from '@deepseek-ai/cordis';
import {assertServicePackageSupported,isAgentRuntimeCapability,isAgentToolsCapability,isOutboundExportCapability,isProcessingCapability,loadServicePackageModule,mountScopedCordisService,probeScopedCordisService,processingPluginFromModule,servicePackageSurfaces,SUPPORTED_SERVICE_SURFACES,unsupportedServiceContributions,type MountedCordisService,type OutboundExportDescriptor} from './plugins/service-plugin-loader.js';
import {PluginCircuitBreaker,PluginCrashLoopGuard} from './plugins/plugin-guardrails.js';
import {MAX_CLI_CONCURRENCY,type PluginCliRuntimeHost} from './plugins/cli-runtime-host.js';
import type {ProcessingPluginHost} from './plugins/processing-plugin-host.js';
import {resolvePluginSecretReference} from './plugins/secret-reference.js';
import type {ConnectorActivation} from './connectors/types.js';
import type {ConnectorManifest} from './connectors/registry.js';
import type {OutboundExportStatus} from './plugins/outbound-export-host.js';
import {bundledConnector,bundledConnectorSelection} from './bundled-connectors.js';

/** Hot connector host used by service-runtime ingress packages. */
export type PluginConnectorHost={
  install(manifest:ConnectorManifest,activation?:ConnectorActivation):Promise<void>;
  known?(id:string):boolean;
  supportsBinding?(key:string):boolean;
  stop(id:string):Promise<void>;
  restart(id:string,activation?:ConnectorActivation):Promise<void>;
  inventory():readonly {id:string;active:boolean}[];
  executeAction?(id:string,request:ConnectorActionExecution):Promise<ConnectorActionReceipt>;
};

/** Central-owned outbound export host. A package contributes a presentation
 * descriptor only; this seam owns the cursor, target sandbox, sensitive-source
 * policy and hand-edit conflict state for every enabled instance. */
export type PluginOutboundHost={
  activate(instanceId:string,input:{descriptor:OutboundExportDescriptor;configuration:Record<string,string|number|boolean>}):Promise<void>;
  deactivate(instanceId:string):Promise<void>;
  status(instanceId:string,configuration?:Record<string,string|number|boolean>):OutboundExportStatus;
  inspectTarget(target:string):{ok:true;root:string;exists:boolean}|{ok:false;reason:string};
  sync(instanceId:string,configuration?:Record<string,string|number|boolean>):Promise<OutboundExportStatus>;
  close():Promise<void>;
};

/** Built-in connectors (Google Calendar, Lark Calendar) expose write
 * declarations only after their own write scope is authorized. They reuse the
 * same Central target, host dispatch and receipts as installed packages; they
 * are not catalog entries and cannot be installed or uninstalled. */
export type BuiltinActionProvider={connectorId:string;provider:ActionPluginProvider};
export type BuiltinActionDispatch=(input:{connectorId:string;target:CentralConnectorActionTarget;request:ConnectorActionExecution})=>Promise<ConnectorActionReceipt>;
const configurationSchema=z.record(z.union([z.string(),z.number().finite(),z.boolean()]));
const instanceSchema=z.object({name:z.string().trim().min(1).max(160),scope:z.literal('default'),configuration:configurationSchema,expectedRevision:z.number().int().positive(),operationId:z.string().uuid()}).strict();
export type StoredPackage=BuildPackageRecord;
type StoredInstance=BuildInstanceRecord;
type StoredBuild=BuildInstance&{package?:StoredPackage;instance?:StoredInstance};
const healthSchema=z.object({capabilities:z.array(z.object({id:z.string(),state:z.enum(['verified','unsupported','unknown']),reason:z.string().optional()}).strict()),issues:z.array(z.string()).default([])}).strict();

const sameScope=(a:ScopeIdentity,b:ScopeIdentity)=>a.packageId===b.packageId&&a.installationId===b.installationId&&a.instanceId===b.instanceId&&a.activationId===b.activationId&&a.host.id===b.host.id&&a.host.kind===b.host.kind;
const sameBinding=(a:ServiceBinding,b:ServiceBinding)=>a.revision===b.revision&&a.service.id===b.service.id&&a.service.apiVersion===b.service.apiVersion&&a.provider.contributionId===b.provider.contributionId&&sameScope(a.provider.scope,b.provider.scope);

/** One durable build/instance model owns downloaded worker packages, their
 * configured instances and trusted native builds. Installation, configuration
 * and runtime admission stay separate facts; all work uses the host
 * ExecutionEngine and survives a host restart. */
export class PluginCenter {
  private accepting=true;
  private closed=false;
  private readonly builds=new Map<string,TrustedPluginBuild>();
  private readonly bundledPlugins=new Map<string,BundledPluginRegistration>();
  private readonly buildHandles=new Map<string,{handle:PluginHandle;selection:BuildSelection;bindings:ServiceBinding[]}>();
  private readonly applying=new Map<string,Promise<void>>();
  private restored=false;
  private closing?:Promise<void>;
  private disposeHandlers:(()=>Promise<void>)[]=[];
  references:(instanceId:string)=>string[]=()=>[];
  admissionChanged?:(instanceId:string,enabled:boolean)=>void;
  retired?:(instanceId:string)=>void;
  configurationAllowed?:(field:PluginManifest['configuration'][number],value:string|number|boolean)=>boolean;
  resolveSecretReference?:(reference:string)=>string|undefined;
  /** Bound after connector assembly starts; Memory-only fixtures may omit it. */
  connectorHost?:PluginConnectorHost;
  /** Bound after the Central outbound runtime is assembled. Only installed,
   * checked and enabled outbound instances reach this seam. */
  outboundHost?:PluginOutboundHost;
  /** Registration-only bridge into the existing processing owners. */
  processingHost?:ProcessingPluginHost;
  /** Central-owned local Coding Agent CLI runtime host. */
  cliRuntimeHost?:PluginCliRuntimeHost;
  /** Shared live Cordis Context carrying host services (`moteAgent`, `moteConnectors`, etc.). */
  agentContext?:Context;
  private fallbackCordisContext?:Context;
  private readonly serviceFibers=new Map<string,MountedCordisService>();
  private readonly bundledFibers=new Map<string,{fiber:{dispose():Promise<void>};reconfigure?:(config:Readonly<Record<string,string|number|boolean>>)=>Promise<void>|void}>();
  private readonly processingInstances=new Map<string,{controller:AbortController;handle?:PluginHandle}>();
  private readonly serviceEpochs=new Map<string,number>();
  /** Bound after built-in connectors start. Selecting or authorizing one never
   * executes; the same host dispatcher revalidates it on every action. */
  builtinActions?:{providers:()=>readonly BuiltinActionProvider[];execute:BuiltinActionDispatch};
  readonly crashGuard:PluginCrashLoopGuard;
  readonly circuitBreaker:PluginCircuitBreaker;
  onPluginStall?:(pluginId:string,durationMs:number,label:string)=>void;
  private readonly activeConnectors=new Map<string,{connectorId:string;instanceId:string}>();
  constructor(readonly store:Store,readonly executor:ExecutionEngine,readonly releases:GitHubPluginReleases,readonly control:PluginControlStore,private readonly hostOwner?:{host:PluginHost;binding:()=>ServiceBinding;assertCurrent?:()=>void;hostDependencies?:readonly TrustedHostDependency[]}){
    installSchemaPlan(store.db,[pluginReleasePreviewsSchemaInstallation]);
    this.crashGuard=new PluginCrashLoopGuard(store.db);
    this.circuitBreaker=new PluginCircuitBreaker({
      onTrip:async pluginId=>{
        const serviceFiber=this.serviceFibers.get(pluginId);
        if(serviceFiber){
          await this.deactivateServiceInstance(pluginId).catch(()=>{});
          const instance=this.control.build(pluginId) as StoredBuild|undefined;
          if(instance?.instance){
            instance.instance.view.desired=false;
            instance.instance.view.observed='blocked';
            instance.instance.view.issues=['circuit_breaker_tripped'];
            this.saveInstance(instance.instance);
            this.bump();
          }
          return;
        }
        const bundled=this.bundledPlugins.get(pluginId)??[...this.bundledPlugins.values()].find(p=>p.packageId===pluginId);
        if(bundled){
          await this.disableBundledPlugin(bundled).catch(()=>{});
          const record=this.control.build(bundled.id);
          if(record){
            record.desired=null;
            record.observed='blocked';
            record.blockers=['circuit_breaker_tripped'];
            this.control.saveBuild(record);
            this.bump();
          }
        }
      },
      onStall:(pluginId,durationMs,label)=>{this.onPluginStall?.(pluginId,durationMs,label);},
    });
    this.disposeHandlers.push(executor.register({kind:'plugin.install',pool:'plugin-control',concurrency:()=>1,policy:EXECUTION_POLICIES.control,admit:()=>this.admit(),
      validate:step=>Boolean(this.package(String(step.input.packageId))?.view.state==='installing'),
      execute:async(step,signal)=>{const value=this.preview(String(step.input.previewId));const directory=await releases.install(value);if(signal.aborted)throw new ExecutionFailure('stale','plugin_install_cancelled');return directory;},
      commit:(step,result)=>{const pkg=this.package(String(step.input.packageId));pkg.directory=String(result);pkg.view.state='installed';pkg.view.observed='installed';pkg.view.issues=[];this.savePackage(pkg);const retired=this.retireSupersededPackages(pkg);this.bump();if(retired.length)queueMicrotask(()=>{if(!this.closed)this.notifyRetiredInstances(retired.filter(id=>Boolean(this.instanceBuild(id)?.retired)));});},
      project:step=>{if(['failed','blocked','stale','cancelled'].includes(step.state)){const pkg=this.package(String(step.input.packageId));pkg.view.state='failed';pkg.view.observed=step.state;pkg.view.issues=[step.error??'plugin_install_failed'];this.savePackage(pkg);}},
      classify:()=>new ExecutionFailure('blocked','plugin_install_requires_attention'),
    }));
    this.disposeHandlers.push(executor.register({kind:'plugin.check',pool:'plugin-control',concurrency:()=>1,policy:EXECUTION_POLICIES.control,timeoutMs:3600000,admit:()=>this.admit(),
      validate:step=>{const instance=this.instance(String(step.input.instanceId));return instance.view.revision===step.input.revision&&instance.stepId===step.id;},
      execute:async(step,signal)=>{
        const id=String(step.input.instanceId),pkg=this.packageForInstance(id);
        this.releases.verifyInstalled(pkg.directory!,pkg.view.source.digest,pkg.manifest);
        const actions=(pkg.manifest.actionCapabilities??[]).map(value=>{const capability=actionPluginCapabilitySchema.parse(value);return {id:capability.id,state:'verified' as const,reason:capability.executionLocation==='central-connector'?'Host connector contract verified; owner execution grant is still required':'Host contract verified; device permission and owner execution grant are still required'};});
        const health=pkg.manifest.runtime==='service'
          ?await this.probeServicePackage(pkg,id,signal)
          :pkg.manifest.capabilities.length>0&&pkg.manifest.capabilities.every(value=>value==='calendar.manage')
            ?{capabilities:[],issues:[]}
            :{capabilities:pkg.manifest.capabilities.map(cap=>({id:cap,state:'unsupported' as const,reason:'The Memory worker runtime is no longer supported by this host'})),issues:['unsupported_runtime']};
        signal.throwIfAborted();const actionIds=new Set<string>(actions.map(value=>value.id));return {...health,capabilities:[...health.capabilities.filter(value=>!actionIds.has(value.id)),...actions]};
      },
      commit:(step,result)=>{const instance=this.instance(String(step.input.instanceId)),health=healthSchema.parse(result),pkg=this.package(instance.view.packageId);
        instance.view.capabilities=pkg.manifest.capabilities.map(id=>health.capabilities.find(capability=>capability.id===id)??{id,state:'unknown',reason:'The runtime did not verify this capability'});
        instance.view.issues=health.issues;instance.view.observed=health.issues.length||instance.view.capabilities.some(value=>value.state==='unknown')?'blocked':'ready';instance.view.revision++;delete instance.stepId;this.saveInstance(instance);this.bump();},
      project:step=>{if(['failed','blocked','stale','cancelled'].includes(step.state)){const instance=this.instance(String(step.input.instanceId));if(instance.stepId!==step.id)return;instance.view.observed='blocked';instance.view.issues=[step.error??'plugin_check_failed'];instance.view.capabilities=instance.view.capabilities.map(value=>({...value,state:'unknown',reason:'Capability check did not complete'}));this.saveInstance(instance);}},
      classify:()=>new ExecutionFailure('blocked','plugin_check_requires_attention'),
    }));
  }
  private assertCurrent(){if(!this.accepting)throw new StoreError('Plugin center is quiescing',503);this.hostOwner?.assertCurrent?.();}
  private admit(){
    if(!this.accepting)return new ExecutionFailure('waiting','plugin_control_quiescing',1000);
    if(this.hostOwner){
      try{const binding=this.hostOwner.binding();if(!this.hostOwner.host.snapshot().contributions.some(value=>sameScope(value.identity.scope,binding.provider.scope)&&value.identity.contributionId===binding.provider.contributionId&&value.availability.state==='active'))return new ExecutionFailure('waiting','plugin_control_not_active',1000);}
      catch{return new ExecutionFailure('waiting','plugin_control_not_active',1000);}
    }
  }
  revision(){return this.control.revision();}
  private bump(){this.control.bump();}
  commandReceipt(operationId:string){return this.control.receipt(operationId);}
  private buildRecords():StoredBuild[]{return this.control.builds() as StoredBuild[];}
  private packageBuild(id:string){return this.buildRecords().find(record=>record.kind==='package'&&record.package?.view.id===id);}
  private instanceBuild(id:string){return this.buildRecords().find(record=>record.kind==='instance'&&record.instance?.view.id===id);}
  private package(id:string):StoredPackage{const record=this.buildRecords().find(value=>value.id===id)??this.packageBuild(id);if(!record?.package)throw new StoreError('Plugin package not found',404);return record.package;}
  private preview(id:string):ResolvedPluginRelease{const row=this.store.db.prepare("SELECT metadata_json AS json FROM item_artifacts WHERE id=? AND kind='plugin_release_preview'").get('prp:'+id);if(!row)throw new StoreError('Resolve the plugin release again before installing',409);return JSON.parse(String(row.json));}
  private instance(id:string):StoredInstance{const record=this.instanceBuild(id)??this.buildRecords().find(value=>value.id===id);if(!record?.instance)throw new StoreError('Plugin instance not found',404);return record.instance;}
  private saveBuild(value:StoredBuild){this.control.saveBuild(value);}
  private savePackage(value:StoredPackage){const existing=this.packageBuild(value.view.id),observed=value.view.state==='installed'?'stopped':value.view.state==='failed'?'blocked':'queued';
    this.saveBuild({id:value.view.id,packageId:value.view.id,version:value.manifest.version,installationId:value.installationId,revision:existing?.revision??1,desired:null,retired:false,
      observed,blockers:value.view.issues,operationId:existing?.operationId??value.view.operationId??'package',kind:'package',package:value});}
  private saveInstance(value:StoredInstance){const existing=this.instanceBuild(value.view.id),pkg=this.package(value.view.packageId),desired=value.view.desired;
    const observed=value.view.observed==='checking'?'starting':value.view.issues.length||value.view.observed==='blocked'?'blocked':value.view.observed==='draining'?'draining':desired?'active':'stopped';
    const selection={packageId:value.view.packageId,version:pkg.manifest.version,configurationRevision:value.view.revision};
    const activeSelection=desired&&value.view.observed==='ready'?selection:value.view.observed==='draining'?existing?.activeSelection??existing?.desired??null:null;
    this.saveBuild({id:value.view.id,packageId:value.view.packageId,version:pkg.manifest.version,installationId:existing?.installationId??pkg.installationId,revision:value.view.revision,
      desired:desired?selection:null,retired:existing?.retired??false,activeSelection,
      observed,blockers:value.view.issues,operationId:existing?.operationId??value.configurationId??value.view.id,kind:'instance',instance:value});}
  private command(kind:string,input:{operationId:string;expectedRevision:number},revision:()=>number,apply:()=>void){
    this.assertCurrent();
    const applied=this.control.command(kind,input,revision,apply);
    if(applied)void this.executor.tick().catch(()=>{});
    return applied;
  }
  view():PluginCenterView{
    const records=this.buildRecords(),instances=records.filter(record=>record.kind==='instance'&&!record.retired).map(record=>this.instanceView(record.instance!.view.id)),
      packages=records.filter(record=>record.kind==='package'&&!record.retired).map(record=>record.package!);
    return {revision:this.revision(),installation:{supported:true,runtime:'service',restartRequired:false},packages:packages.map(pkg=>({...pkg.view,configurationSchema:this.normalizedConfigurationSchema(pkg),instanceIds:instances.filter(instance=>instance.packageId===pkg.view.id).map(instance=>instance.id),allowedActions:pkg.view.state==='installed'?['configure',...(!instances.some(instance=>instance.packageId===pkg.view.id&&(instance.desired||this.references(instance.id).length))?['uninstall' as const]:[])]:pkg.view.state==='failed'?['uninstall']:[]})),instances,builds:this.buildViews(),catalog:officialPluginCatalog(),sourceContributions:this.sourceContributions(packages,instances)};
  }
  hostCapabilities(){return {
    connectorService:{runtime:'service',factoryExports:['apply','connector','default'],surfaces:['ingress'],supportedCapabilities:['source.connector']},
    processingService:{runtime:'service',factoryExports:['apply','backendPlugin','outboundExport','default'],surfaces:['processing'],supportedCapabilities:['processing.pack','outbound.export']},
    agentRuntimeService:{runtime:'service',factoryExports:['apply','cliRuntimeDriver','default'],surfaces:['agent'],supportedCapabilities:['agent.runtime','agent.runtime.query','agent.runtime.import','agent.tools','agent.plugin']},
  };}
  private sourceContributions(packages:StoredPackage[],instances:PluginInstanceView[]):PluginSourceContribution[]{
    const result:PluginSourceContribution[]=[];
    for(const pkg of packages){
      if(pkg.view.state!=='installed'||!pkg.manifest.sourceCatalog?.length)continue;
      const related=instances.filter(instance=>instance.packageId===pkg.view.id);
      const primary=related.find(instance=>instance.desired)||related[0];
      const state:PluginSourceContribution['state']=!primary?'installed':primary.desired&&primary.observed==='ready'?'enabled':primary.issues.length||primary.observed==='blocked'?'needs_attention':primary.capabilities.some(value=>value.state==='verified')?'ready':primary.observed==='configured'||Object.keys(primary.configuration).length?'configured':'installed';
      for(const entry of pkg.manifest.sourceCatalog){
        result.push({
          packageId:pkg.view.id,packageName:pkg.manifest.name,contributionId:entry.id,title:entry.title,body:entry.body,note:entry.note,icon:entry.icon,
          kinds:[...entry.kinds],target:{...entry.target},...(entry.setupChoiceId?{setupChoiceId:entry.setupChoiceId}:{}),
          ...(entry.attachToBinding?{attachToBinding:entry.attachToBinding}:{}),state,...(primary?{instanceId:primary.id}:{}),
        });
      }
    }
    return result;
  }
  private instanceChecked(instance:StoredInstance){return instance.view.capabilities.every(value=>value.state!=='unknown')&&instance.view.capabilities.some(value=>value.state==='verified');}
  private blockUnsupportedInstance(instance:StoredInstance,manifest:PluginManifest):boolean {
    if(manifest.runtime==='worker'){
      if(manifest.capabilities.length>0&&manifest.capabilities.every(value=>value==='calendar.manage'))return false;
      const issues=['unsupported_runtime'];
      const nextCapabilities=instance.view.capabilities.map(value=>({...value,state:'unsupported' as const,reason:'The Memory worker runtime is no longer supported by this host'}));
      const alreadyBlocked=!instance.view.desired&&instance.view.observed==='blocked'&&JSON.stringify(instance.view.issues)===JSON.stringify(issues)&&JSON.stringify(instance.view.capabilities)===JSON.stringify(nextCapabilities);
      if(alreadyBlocked)return true;
      instance.view.desired=false;
      instance.view.observed='blocked';
      instance.view.issues=issues;
      instance.view.capabilities=nextCapabilities;
      instance.view.revision++;
      this.saveInstance(instance);
      return true;
    }
    if(manifest.runtime!=='service')return false;
    const surfaces=servicePackageSurfaces(manifest),unsupported=unsupportedServiceContributions(manifest);
    if(surfaces.hasAnySupported&&!unsupported.length)return false;
    const unsupportedCaps=new Set<string>(unsupported.flatMap(declaration=>declaration.capabilities??[]));
    const issues=unsupported.length?unsupported.map(declaration=>'unsupported_contribution:'+declaration.id):['This release requires a service runtime that this host does not provide'];
    const nextCapabilities=instance.view.capabilities.map(value=>!surfaces.hasAnySupported||unsupportedCaps.has(value.id)?{...value,state:'unsupported' as const,reason:'This service surface is no longer supported by this host'}:value);
    const alreadyBlocked=!instance.view.desired&&instance.view.observed==='blocked'&&JSON.stringify(instance.view.issues)===JSON.stringify(issues)&&JSON.stringify(instance.view.capabilities)===JSON.stringify(nextCapabilities);
    if(alreadyBlocked)return true;
    instance.view.desired=false;
    instance.view.observed='blocked';
    instance.view.issues=issues;
    instance.view.capabilities=nextCapabilities;
    instance.view.revision++;
    this.saveInstance(instance);
    return true;
  }
  private isCliRuntimeManifest(manifest:PluginManifest):boolean {
    const surfaces=servicePackageSurfaces(manifest);
    return manifest.runtime==='service'&&surfaces.agent&&!surfaces.ingress&&!surfaces.processing&&manifest.capabilities.some(isAgentRuntimeCapability);
  }
  private normalizedConfigurationSchema(pkg:StoredPackage):PluginConfigurationField[]{
    const isCli=this.isCliRuntimeManifest(pkg.manifest);
    return pkg.manifest.configuration.map(field=>{
      if(!isCli||field.id!=='maxConcurrency'||field.type!=='number')return {...field};
      const description=field.description?field.description.replace(/1[–-]4/g,`1–${MAX_CLI_CONCURRENCY}`):undefined;
      return {...field,...(description!==undefined?{description}:{}),min:1,max:MAX_CLI_CONCURRENCY,step:1};
    });
  }
  private nonConcurrencyConfiguration(configuration:Record<string,string|number|boolean>):Record<string,string|number|boolean>{
    const normalized:Record<string,string|number|boolean>={};
    for(const [key,value] of Object.entries(configuration)){
      if(key==='maxConcurrency'||value==='')continue;
      normalized[key]=value;
    }
    return normalized;
  }
  instanceView(id:string):PluginInstanceView{const record=this.instanceBuild(id),instance=this.instance(id),{view,stepId}=instance,references=this.references(id),pending=stepId&&['waiting','running'].includes(this.executor.get(stepId)?.state??'');
    const pkg=this.packageBuild(view.packageId)?.package;
    const schema=pkg?this.normalizedConfigurationSchema(pkg):view.configurationSchema;
    if(!record||record.retired)return {...view,configurationSchema:schema,desired:false,observed:'disabled',issues:references,allowedActions:[]};
    const liveCli=Boolean(pkg&&view.desired&&view.observed==='ready'&&!references.length&&this.isCliRuntimeManifest(pkg.manifest));
    return {...view,configurationSchema:schema,issues:[...view.issues,...references],allowedActions:pending?[]:[...((!view.desired&&!references.length)||liveCli?['configure' as const]:[]),...(!view.desired&&!references.length?['check' as const]:[]),...(view.desired?['disable' as const]:!view.issues.length&&this.instanceChecked(instance)?['enable' as const]:[])]};
  }
  /** Only installed, checked, enabled instances and built-in cloud connectors
   * with an explicit write scope supply execution declarations. */
  actionProviders():ActionPluginProvider[]{
    if(this.closed)return [];
    return [...this.installedActionProviders(),...(this.builtinActions?.providers()??[]).map(value=>value.provider)];
  }
  private installedActionProviders():ActionPluginProvider[]{
    return this.view().instances.flatMap(instance=>{
      if(!instance.desired||instance.observed!=='ready'||instance.issues.length)return [];
      const pkg=this.packageForInstance(instance.id);if(pkg.view.state!=='installed')return [];
      try{this.releases.verifyInstalled(pkg.directory!,pkg.view.source.digest,pkg.manifest);}catch{return [];}
      return (pkg.manifest.actionCapabilities??[]).filter(capability=>actionPluginCapabilitySchema.safeParse(capability).success&&instance.capabilities.some(value=>value.id===capability.id&&value.state==='verified')).map(capability=>({
        identity:{packageId:pkg.view.id,releaseDigest:pkg.view.source.digest,instanceId:instance.id,instanceRevision:instance.revision,capabilityDigest:sha256(JSON.stringify(actionPluginCapabilitySchema.parse(capability)))},name:instance.name,capability,
      }));
    });
  }
  /** Host dispatch for a confirmed Central connector action. The provider,
   * enabled instance and capability are revalidated here; the connector only
   * adapts its source-specific write and never decides authority or idempotency. */
  async executeConnectorAction(input:{target:CentralConnectorActionTarget;request:ConnectorActionExecution}):Promise<ConnectorActionReceipt>{
    if(this.closed)throw new StoreError('Plugin Center is closed',503);
    const target=input.target,builtin=this.builtinActions?.providers().find(value=>value.provider.identity.packageId===target.packageId&&value.provider.identity.instanceId===target.instanceId&&value.provider.identity.instanceRevision===target.instanceRevision&&value.provider.capability.id===target.capabilityId&&value.provider.capability.version===target.capabilityVersion&&value.provider.calendarId===target.calendarId&&value.provider.capability.executionLocation==='central-connector');
    if(builtin)return this.builtinActions!.execute({connectorId:builtin.connectorId,target,request:input.request});
    const provider=this.installedActionProviders().find(value=>value.identity.packageId===target.packageId&&value.identity.instanceId===target.instanceId&&value.identity.instanceRevision===target.instanceRevision&&value.capability.id===target.capabilityId&&value.capability.version===target.capabilityVersion&&value.capability.executionLocation==='central-connector');
    if(!provider)throw new StoreError('The Central connector action provider is unavailable',409);
    const owned=this.activeConnectors.get(provider.identity.instanceId);
    if(!owned||!this.connectorHost?.executeAction)throw new StoreError('The Central connector instance is unavailable',503);
    return this.connectorHost.executeAction(owned.connectorId,{capability:{id:provider.capability.id,version:provider.capability.version},operationId:input.request.operationId,input:input.request.input});
  }
  /** Host-issued data namespace, distinct from the default domain and each activation. */
  instanceIdentity(id:string){const pkg=this.packageForInstance(id);if(!pkg.installationId)throw new StoreError('Plugin installation identity is unavailable',409);return Object.freeze({packageId:pkg.manifest.id,installationId:pkg.installationId,instanceId:id});}
  configurationIdentity(id:string){return this.instance(id).configurationId??sha256(JSON.stringify(this.instance(id).view.configuration));}
  packageForInstance(id:string){const value=this.package(this.instance(id).view.packageId);return {...value,directory:join(this.releases.directory,value.view.source.digest)};}
  async resolve(raw:unknown){this.assertCurrent();const input=z.object({repository:z.string().min(1).max(2000),tag:z.string().min(1).max(200).optional()}).strict().parse(raw),value=await this.releases.resolve(input);this.assertCurrent();const json=JSON.stringify(value),now=new Date().toISOString();this.store.db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'plugin_release_preview','1','',?,1,?,?)").run('prp:'+value.preview.id,value.preview.id,json,now,now);return value.preview;}
  install(raw:unknown){const input=memoryControlCommandSchema.extend({previewId:z.string().uuid()}).strict().parse(raw);
    this.command('install',input,()=>this.revision(),()=>{const release=this.preview(input.previewId),id=release.manifest.id+'@'+release.preview.source.digest,prior=this.packageBuild(id);
      if(prior&&!prior.retired){
        const existing=this.package(id);if(existing.view.state!=='failed')return;
        existing.view.state='installing';existing.view.observed='installing';existing.view.issues=[];existing.view.operationId=input.operationId;existing.previewId=input.previewId;this.savePackage(existing);
        this.executor.enqueue(input.operationId,'plugin.install',{packageId:id,previewId:input.previewId},{id:'plugin-install:'+input.operationId});return;
      }
      this.savePackage({installationId:prior?.package?.installationId??randomUUID(),previewId:input.previewId,manifest:release.manifest,view:{id,name:release.manifest.name,version:release.manifest.version,source:release.preview.source,runtime:release.preview.runtime,state:'installing',desired:false,observed:'installing',issues:[],instanceIds:[],allowedActions:[],operationId:input.operationId}});
      this.executor.enqueue(input.operationId,'plugin.install',{packageId:id,previewId:input.previewId},{id:'plugin-install:'+input.operationId});
    });return this.view();
  }
  private secretValue(value:string){return (this.resolveSecretReference??resolvePluginSecretReference)(value);}
  private validateConfigurationFields(schema:readonly PluginConfigurationField[],configuration:Record<string,string|number|boolean>,options:{complete?:boolean;isCli?:boolean;serviceRuntime?:boolean}={}){
    const {complete=false,isCli=false,serviceRuntime=false}=options;
    if(Object.keys(configuration).some(key=>!schema.some(field=>field.id===key)))throw new StoreError('Unknown plugin configuration field');
    for(const field of schema){
      const value=configuration[field.id];
      if(value===undefined||value===''){if(complete&&field.required)throw new StoreError('A required plugin configuration value is missing');continue;}
      if(field.type==='number'?typeof value!=='number'||!Number.isFinite(value):field.type==='boolean'?typeof value!=='boolean':typeof value!=='string')throw new StoreError('Invalid plugin configuration value');
      if(field.type==='number'&&typeof value==='number'){
        if(isCli&&field.id==='maxConcurrency'&&(!Number.isInteger(value)||value<1||value>MAX_CLI_CONCURRENCY))throw new StoreError(`Max concurrency must be an integer between 1 and ${MAX_CLI_CONCURRENCY}`,422);
        if(field.min!==undefined&&value<field.min)throw new StoreError(`Configuration value for ${field.id} must be at least ${field.min}`,422);
        if(field.max!==undefined&&value>field.max)throw new StoreError(`Configuration value for ${field.id} must be at most ${field.max}`,422);
        if(field.step===1&&!Number.isInteger(value))throw new StoreError(`Configuration value for ${field.id} must be an integer`,422);
      }
      if(field.type==='select'&&!field.options?.some(option=>option.value===value))throw new StoreError('Invalid plugin configuration option');
      if(field.type==='model-profile'&&!this.configurationAllowed?.(field,value))throw new StoreError('The referenced model profile or secret is unavailable');
      if(field.type==='secret-reference'&&!this.configurationAllowed?.(field,value)&&!(serviceRuntime&&this.secretValue(String(value))!==undefined))throw new StoreError('The referenced model profile or secret is unavailable');
    }
  }
  private validateConfiguration(manifest:PluginManifest,configuration:Record<string,string|number|boolean>,complete=false){
    this.validateConfigurationFields(manifest.configuration,configuration,{complete,isCli:this.isCliRuntimeManifest(manifest),serviceRuntime:manifest.runtime==='service'});
  }
  /** One installed instance's non-secret configuration plus host-resolved
   * credentials. Only the reference is persisted; the value is handed to the
   * package at activation and never written back. */
  private connectorActivation(id:string):ConnectorActivation{
    const pkg=this.packageForInstance(id),view=this.instance(id).view,secrets:Record<string,string>={};
    const configuration=Object.fromEntries(Object.entries(view.configuration).filter(([key])=>pkg.manifest.configuration.find(field=>field.id===key)?.type!=='secret-reference'));
    for(const field of pkg.manifest.configuration)if(field.type==='secret-reference'){
      const reference=view.configuration[field.id];
      const secret=typeof reference==='string'?this.secretValue(reference):undefined;
      if(secret===undefined){if(field.required)throw new StoreError('The referenced secret is unavailable',409);continue;}
      secrets[field.id]=secret;
    }
    return {configuration,secrets};
  }
  configure(id:string|undefined,raw:unknown){const input=instanceSchema.extend({packageId:z.string().min(1).optional()}).parse(raw);if(!id&&!input.packageId)throw new StoreError('Choose an installed plugin package');let resultId=id,serviceLifecycle:'hot-cli'|'deactivate'|undefined;
    const applied=this.command(id?'configure:'+id:'create',input,()=>id?this.instance(id).view.revision:this.revision(),()=>{
      if(id&&(!this.instanceBuild(id)||this.instanceBuild(id)!.retired))throw new StoreError('Plugin instance is uninstalled',409);
      const existing=id?this.instance(id):undefined,packageId=existing?.view.packageId??input.packageId!;if(!this.packageBuild(packageId)||this.packageBuild(packageId)!.retired)throw new StoreError('Plugin package is uninstalled',409);const pkg=this.package(packageId);if(pkg.view.state!=='installed')throw new StoreError('Wait for plugin installation to complete',409);
      const liveCli=Boolean(existing&&existing.view.desired&&existing.view.observed==='ready'&&!this.references(id!).length&&this.isCliRuntimeManifest(pkg.manifest));
      const liveReconfigurable=Boolean(id&&existing&&existing.view.desired&&existing.view.observed==='ready'&&!this.references(id).length&&this.serviceFibers.get(id)?.supportsReconfigure);
      if(existing&&((existing.view.desired&&!liveCli&&!liveReconfigurable)||this.references(id!).length))throw new StoreError('Disable and migrate the instance before configuring it',409);
      const sameCliTarget=Boolean(liveCli&&existing&&input.scope===existing.view.scope&&isDeepStrictEqual(this.nonConcurrencyConfiguration(existing.view.configuration),this.nonConcurrencyConfiguration(input.configuration)));
      const hotReconfigure=Boolean(liveReconfigurable&&!liveCli&&existing&&input.scope===existing.view.scope);
      this.validateConfiguration(pkg.manifest,input.configuration,sameCliTarget||hotReconfigure);resultId=id??input.operationId;
      const sanitizedInput=Object.fromEntries(Object.entries(input.configuration).filter(([,value])=>value!==''));
      const configuration=Object.fromEntries(Object.entries(sanitizedInput).filter(([key])=>pkg.manifest.configuration.find(field=>field.id===key)?.type!=='secret-reference'));
      const persistedConfiguration={...configuration,...Object.fromEntries(Object.entries(sanitizedInput).filter(([key])=>pkg.manifest.configuration.find(field=>field.id===key)?.type==='secret-reference'))};
      const secretStatus=Object.fromEntries(pkg.manifest.configuration.filter(field=>field.type==='secret-reference').map(field=>[field.id,Boolean(sanitizedInput[field.id])]));
      const configurationSchema=this.normalizedConfigurationSchema(pkg);
      if((sameCliTarget||hotReconfigure)&&existing){
        this.saveInstance({configurationId:input.operationId,view:{id:resultId!,packageId:pkg.view.id,name:input.name,scope:input.scope,revision:existing.view.revision+1,configurationSchema,configuration:persistedConfiguration,secretStatus,capabilities:existing.view.capabilities,desired:true,observed:'ready',issues:[],allowedActions:[]}});
        serviceLifecycle='hot-cli';
        return;
      }
      const capabilities:PluginCapability[]=pkg.manifest.capabilities.map(capability=>({id:capability,state:'unknown',reason:'Requires a capability check'}));
      // Only opaque references are persisted, never plaintext credentials.
      this.saveInstance({configurationId:input.operationId,view:{id:resultId!,packageId:pkg.view.id,name:input.name,scope:input.scope,revision:(existing?.view.revision??0)+1,configurationSchema,configuration:persistedConfiguration,secretStatus,capabilities,desired:false,observed:'configured',issues:[],allowedActions:[]}});
      if(liveCli){
        this.admissionChanged?.(resultId!,false);
        serviceLifecycle='deactivate';
      }
    });
    if(applied&&resultId){
      if(serviceLifecycle==='hot-cli')void this.hotUpdateCliRuntimeInstance(resultId).catch(()=>{});
      else if(serviceLifecycle==='deactivate')void this.deactivateServiceInstance(resultId).catch(()=>{});
    }
    return this.instanceView(resultId??input.operationId);
  }
  action(id:string,kind:'check'|'enable'|'disable',raw:unknown){const input=memoryControlCommandSchema.parse(raw);
    let retired:string[]=[],serviceLifecycle:'activate'|'deactivate'|undefined;
    const applied=this.command(kind+':'+id,input,()=>this.instance(id).view.revision,()=>{const instance=this.instance(id),view=this.instanceView(id);if(!view.allowedActions.includes(kind))throw new StoreError('This plugin action is unavailable in its current state',409);
      if(kind==='check'){this.validateConfiguration(this.package(instance.view.packageId).manifest,instance.view.configuration,true);instance.view.observed='checking';instance.view.issues=[];instance.stepId='plugin-check:'+input.operationId;instance.view.revision++;this.saveInstance(instance);this.executor.enqueue(input.operationId,'plugin.check',{instanceId:id,revision:instance.view.revision},{id:instance.stepId});}
      else{
        const pkg=this.package(instance.view.packageId);
        if(kind==='enable'&&pkg.manifest.runtime==='service'){
          this.crashGuard.reset(id);
          this.circuitBreaker.reset(id);
          // Connector activation is awaited after the durable command commits.
          instance.view.desired=true;instance.view.observed='checking';instance.view.revision++;this.saveInstance(instance);
          this.admissionChanged?.(id,true);
          serviceLifecycle='activate';
        }else if(kind==='disable'&&pkg.manifest.runtime==='service'){
          instance.view.desired=false;instance.view.observed=this.references(id).length?'draining':'disabled';instance.view.revision++;this.saveInstance(instance);
          this.admissionChanged?.(id,false);
          serviceLifecycle='deactivate';
          retired=this.retireIfSupersededByActiveSibling(pkg);
        }else{
          if(kind==='enable'&&this.blockUnsupportedInstance(instance,pkg.manifest))return;
          instance.view.desired=kind==='enable';instance.view.observed=kind==='enable'?'ready':this.references(id).length?'draining':'disabled';instance.view.revision++;this.saveInstance(instance);this.admissionChanged?.(id,kind==='enable');
          retired=kind==='enable'?this.retireSupersededPackages(pkg):this.retireIfSupersededByActiveSibling(pkg);
        }
      }
    });
    if(applied){
      if(serviceLifecycle==='activate')void this.activateServiceInstance(id).catch(()=>{});
      else if(serviceLifecycle==='deactivate')void this.deactivateServiceInstance(id).catch(()=>{});
      this.notifyRetiredInstances(retired,serviceLifecycle==='deactivate'?id:undefined);
    }
    return this.instanceView(id);
  }
  /** Retires superseded sibling digests of the same logical plugin (matching
   * manifest.id and source.repository) once they have no enabled, checking,
   * draining, or referenced instances. Never retires `keep` or an installing
   * package, preserving rollback until a replacement is installed or active. */
  private retireSupersededPackages(keep:StoredPackage):string[]{
    if(keep.view.state!=='installed')return [];
    const keepRecord=this.packageBuild(keep.view.id);
    if(!keepRecord||keepRecord.retired)return [];
    const records=this.buildRecords(),retiredInstanceIds:string[]=[];
    for(const pkgRecord of records){
      if(pkgRecord.kind!=='package'||pkgRecord.retired||!pkgRecord.package)continue;
      const other=pkgRecord.package;
      if(other.view.id===keep.view.id)continue;
      if(other.manifest.id!==keep.manifest.id||other.view.source.repository!==keep.view.source.repository)continue;
      if(other.view.state==='installing')continue;
      const otherInstances=records.filter(record=>record.kind==='instance'&&!record.retired&&record.packageId===other.view.id);
      const busy=otherInstances.some(record=>{
        const inst=record.instance;
        const pending=Boolean(inst?.stepId&&['waiting','running'].includes(this.executor.get(inst.stepId)?.state??''));
        return Boolean(record.desired||inst?.view.desired||this.references(record.id).length||inst?.view.observed==='checking'||record.observed==='starting'||record.observed==='draining'||pending);
      });
      if(busy)continue;
      this.saveBuild({...pkgRecord,retired:true,activeSelection:null});
      for(const instRecord of otherInstances){
        this.saveBuild({...instRecord,retired:true,activeSelection:null});
        retiredInstanceIds.push(instRecord.id);
      }
    }
    return retiredInstanceIds;
  }
  /** On disable, only retire a superseded package when another installed digest
   * of the same logical plugin already has a healthy active instance. */
  private retireIfSupersededByActiveSibling(pkg:StoredPackage):string[]{
    const records=this.buildRecords();
    const activeSibling=records.find(pkgRecord=>{
      if(pkgRecord.kind!=='package'||pkgRecord.retired||!pkgRecord.package)return false;
      const other=pkgRecord.package;
      if(other.view.id===pkg.view.id||other.view.state!=='installed')return false;
      if(other.manifest.id!==pkg.manifest.id||other.view.source.repository!==pkg.view.source.repository)return false;
      return records.some(instRecord=>instRecord.kind==='instance'&&!instRecord.retired&&instRecord.packageId===other.view.id&&Boolean(instRecord.instance?.view.desired)&&instRecord.instance?.view.observed==='ready'&&!instRecord.instance?.view.issues.length);
    });
    return activeSibling?.package?this.retireSupersededPackages(activeSibling.package):[];
  }
  private notifyRetiredInstances(retiredIds:readonly string[],skipDeactivateId?:string){
    for(const retiredId of retiredIds){
      if(retiredId!==skipDeactivateId)void this.deactivateServiceInstance(retiredId).catch(()=>{});
      try{this.retired?.(retiredId);}catch{/* Post-commit observer failures never undo retirement or escape microtasks. */}
    }
  }
  private hasOtherConnectorOwner(connectorId:string){
    return [...this.activeConnectors.values()].some(entry=>entry.connectorId===connectorId);
  }
  /** Owner inspection of the Central export cursor and hand-edit conflicts. */
  outboundStatus(id:string){
    if(this.closed)throw new StoreError('Plugin Center is closed',503);
    const instance=this.outboundInstance(id);
    if(!this.outboundHost)throw new StoreError('Outbound export host is unavailable',503);
    return this.outboundHost.status(id,instance.view.configuration);
  }
  /** Explicit export/retry is an owner command. It never starts an instance and
   * never advances the revision of its stored configuration. */
  outboundSync(id:string,raw:unknown){
    if(this.closed)throw new StoreError('Plugin Center is closed',503);
    const input=memoryControlCommandSchema.parse(raw),instance=this.outboundInstance(id);
    if(input.expectedRevision!==instance.view.revision)throw new StoreError('Plugin instance changed; refresh and retry',409);
    if(!instance.view.desired)throw new StoreError('Enable the outbound instance before exporting',409);
    if(!instance.view.capabilities.some(value=>isOutboundExportCapability(value.id)&&value.state==='verified'))
      throw new StoreError('Verify the outbound capability before exporting',409);
    if(!this.outboundHost)throw new StoreError('Outbound export host is unavailable',503);
    return this.outboundHost.sync(id,instance.view.configuration);
  }
  private outboundInstance(id:string){
    const instance=this.instance(id),pkg=this.package(instance.view.packageId);
    if(!pkg.manifest.capabilities.some(isOutboundExportCapability))throw new StoreError('This instance has no outbound export capability',409);
    return instance;
  }
  /** Trusted startup reattaches enabled outbound exports without touching
   * connector activation, Memory workers or source recipes. */
  resumeOutboundInstances(){
    if(this.closed)return;
    for(const instance of this.view().instances){
      if(!instance.desired)continue;
      const pkg=this.package(instance.packageId),surfaces=servicePackageSurfaces(pkg.manifest);
      if(pkg.manifest.runtime!=='service'||surfaces.ingress||!surfaces.processing||!pkg.manifest.capabilities.some(isOutboundExportCapability))continue;
      if(!instance.capabilities.some(value=>isOutboundExportCapability(value.id)&&value.state==='verified'))continue;
      void this.activateServiceInstance(instance.id).catch(()=>{});
    }
  }
  /** Trusted startup reattaches enabled local CLI runtime instances before
   * AgentRuntimeRegistry prepares model profiles that reference them. */
  async resumeCliRuntimeInstances(){
    if(this.closed)return;
    const tasks:Promise<void>[]=[];
    for(const instance of this.view().instances){
      if(!instance.desired)continue;
      const pkg=this.package(instance.packageId),surfaces=servicePackageSurfaces(pkg.manifest);
      if(pkg.manifest.runtime!=='service'||!surfaces.agent)continue;
      const isCli=Boolean(this.cliRuntimeHost)&&pkg.manifest.capabilities.some(isAgentRuntimeCapability)&&instance.capabilities.some(value=>isAgentRuntimeCapability(value.id)&&value.state==='verified');
      const isAgentPlugin=Boolean(this.agentContext?.get('moteAgent'))&&pkg.manifest.capabilities.some(isAgentToolsCapability)&&instance.capabilities.some(value=>isAgentToolsCapability(value.id)&&value.state==='verified');
      if(!isCli&&!isAgentPlugin)continue;
      tasks.push(this.activateServiceInstance(instance.id).catch(()=>{}));
    }
    await Promise.allSettled(tasks);
  }
  uninstall(id:string,raw:unknown){const input=memoryControlCommandSchema.parse(raw);let retired:string[]=[];const applied=this.command('uninstall:'+id,input,()=>this.revision(),()=>{
    const instances=this.view().instances.filter(value=>value.packageId===id),records=this.buildRecords(),packageRecord=this.packageBuild(id);
    if(!packageRecord||packageRecord.retired)throw new StoreError('Plugin package not found',404);
    if(instances.some(value=>value.desired||this.references(value.id).length||value.observed==='checking'))throw new StoreError('Disable and migrate the plugin before uninstalling it',409);
    const pkg=this.package(id);if(pkg.view.state==='installing')throw new StoreError('Wait for installation to settle before uninstalling',409);
    for(const record of records)if(!record.retired&&(record.id===packageRecord.id||record.kind==='instance'&&record.packageId===id))this.saveBuild({...record,retired:true,activeSelection:null});
    retired=instances.map(instance=>instance.id);
    // Immutable code remains cached; uninstall never destroys retained Memory or archived source history.
  });if(applied)for(const retiredId of retired){void this.deactivateServiceInstance(retiredId).catch(()=>{});this.retired?.(retiredId);}return this.view();}
  private cordisRoot():Context{
    if(this.agentContext)return this.agentContext;
    return this.fallbackCordisContext??=new Context();
  }
  private async probeServicePackage(pkg:StoredPackage,instanceId:string,signal:AbortSignal){
    assertServicePackageSupported(pkg.manifest);
    const directory=pkg.directory!;this.releases.verifyInstalled(directory,pkg.view.source.digest,pkg.manifest);
    const surfaces=servicePackageSurfaces(pkg.manifest);
    const module=surfaces.hasAnySupported?await loadServicePackageModule(directory,pkg.manifest) as Record<string,unknown>:{};
    signal.throwIfAborted();
    const capabilities:PluginCapability[]=[];
    const issues:string[]=[];
    const outbound=surfaces.processing?pkg.manifest.capabilities.filter(isOutboundExportCapability):[];
    const processing=surfaces.processing?pkg.manifest.capabilities.filter(isProcessingCapability):[];
    const runtimeCaps=surfaces.agent?pkg.manifest.capabilities.filter(isAgentRuntimeCapability):[];
    const toolCaps=surfaces.agent?pkg.manifest.capabilities.filter(isAgentToolsCapability):[];
    const needsCordisProbe=surfaces.ingress||surfaces.page||surfaces.command||outbound.length>0||runtimeCaps.length>0||toolCaps.length>0;
    let probeResult:Awaited<ReturnType<typeof probeScopedCordisService>>|undefined;
    if(needsCordisProbe){
      try{
        probeResult=await probeScopedCordisService(module,{manifest:pkg.manifest,configuration:{...this.instance(instanceId).view.configuration}});
      }catch(error){
        issues.push(error instanceof Error?error.message:'service_export_invalid');
      }
      signal.throwIfAborted();
    }
    if(surfaces.ingress){
      if(probeResult){
        if(probeResult.connectors.length>0){
          capabilities.push(...pkg.manifest.capabilities.filter(id=>id==='source.connector'||id.startsWith('source.')).map(id=>({id,state:'verified' as const,reason:'Connector export verified; OAuth and first sync remain in Sources'})));
        }else{
          issues.push('Service package has no connector export');
        }
      }
      // A package that extends an existing account must prove this host owns
      // the binding. A disconnected account is not a check failure; login and
      // scope authorization stay in Sources.
      for(const entry of pkg.manifest.sourceCatalog??[])if(entry.attachToBinding&&!this.connectorHost?.supportsBinding?.(entry.attachToBinding))issues.push('account_binding_unavailable:'+entry.attachToBinding);
    }
    if(surfaces.processing){
      if(outbound.length&&probeResult){
        if(probeResult.outboundExports.length>0){
          if(!this.outboundHost)issues.push('outbound_host_unavailable');
          const target=this.instance(instanceId).view.configuration.targetFolder;
          // A missing folder is not a check failure and this check never
          // creates or writes it. A supplied unsafe path must block enable.
          if(typeof target==='string'&&target.trim()){
            const inspected=this.outboundHost?.inspectTarget(target);
            if(inspected&&!inspected.ok)issues.push('outbound_target_unsafe:'+inspected.reason);
          }
          capabilities.push(...outbound.map(id=>({id,state:'verified' as const,reason:'Outbound export contract verified; target and scope remain in the outbound settings surface'})));
        }else{
          issues.push('Outbound export contribution has no valid host contract');
        }
      }
      if(processing.length){
        try{await this.installProcessing(instanceId,module,false,signal);capabilities.push(...processing.map(id=>({id,state:'verified' as const,reason:'Processing declarations validated in an isolated host scope; enablement is required to publish them'})));}
        catch(error){signal.throwIfAborted();issues.push(error instanceof Error?error.message:'processing_export_invalid');}
      }
    }
    if(surfaces.agent){
      if(runtimeCaps.length&&probeResult){
        const driver=probeResult.cliDrivers[0];
        if(!driver){
          issues.push('Service package has no valid CLI runtime driver export');
        }else if(!this.cliRuntimeHost){
          issues.push('cli_runtime_host_unavailable');
        }else{
          const probe=await this.cliRuntimeHost.probe(driver,{...this.instance(instanceId).view.configuration},signal);
          if(probe.ok&&probe.loggedIn!==false){
            const detail=probe.version?`CLI runtime verified (${probe.version})`:'CLI runtime verified';
            capabilities.push(...runtimeCaps.map(id=>{
              if(id==='agent.runtime.import'&&!driver.capabilities.importWorkspace)return {id,state:'unsupported' as const,reason:'CLI driver does not declare importWorkspace capability'};
              return {id,state:'verified' as const,reason:detail};
            }));
          }else{
            const reason=probe.reason??(probe.loggedIn===false?'cli_not_logged_in':'cli_probe_failed');
            issues.push(reason);
            capabilities.push(...runtimeCaps.map(id=>({id,state:'unknown' as const,reason})));
          }
        }
      }
      if(toolCaps.length&&probeResult){
        if(!probeResult.isCordisPlugin)issues.push('Service package has no valid Cordis agent plugin export');
        else if(!this.agentContext?.get('moteAgent'))issues.push('agent_context_unavailable');
        else capabilities.push(...toolCaps.map(id=>({id,state:'verified' as const,reason:'Cordis agent plugin verified; enablement mounts its tools and hooks onto moteAgent'})));
      }
    }
    for(const declaration of pkg.manifest.contributions??[])if(!SUPPORTED_SERVICE_SURFACES.has(declaration.surface)||declaration.runtime!=='service'){
      issues.push('unsupported_contribution:'+declaration.id);
      for(const id of declaration.capabilities??[])if(!capabilities.some(value=>value.id===id))capabilities.push({id,state:'unsupported',reason:'Unsupported contribution surface: '+declaration.surface});
    }
    if(probeResult?.isCordisPlugin&&(surfaces.page||surfaces.command)&&!issues.length){
      for(const id of pkg.manifest.capabilities)if(!capabilities.some(value=>value.id===id)){
        capabilities.push({id,state:'verified',reason:'Cordis B2 service plugin verified; enablement mounts its registered services onto the live host'});
      }
    }
    for(const id of pkg.manifest.capabilities)if(!capabilities.some(value=>value.id===id)&&!issues.length){
      capabilities.push({id,state:'unknown',reason:'Requires a capability check'});
    }
    return {capabilities,issues};
  }
  private queueServiceLifecycle(instanceId:string,work:()=>Promise<void>){
    const before=this.applying.get(instanceId)??Promise.resolve();
    const task=before.catch(()=>{}).then(work);
    this.applying.set(instanceId,task);
    const clear=()=>{if(this.applying.get(instanceId)===task)this.applying.delete(instanceId);};
    void task.then(clear,clear);
    return task;
  }
  private activateServiceInstance(instanceId:string){
    const epoch=this.fenceProcessing(instanceId);
    return this.queueServiceLifecycle(instanceId,async()=>{
      if(!this.accepting||!this.instance(instanceId).view.desired||this.instanceBuild(instanceId)?.retired||this.serviceEpochs.get(instanceId)!==epoch)return;
      await this.startServiceInstance(instanceId,epoch);
    });
  }
  private fenceProcessing(instanceId:string){const epoch=(this.serviceEpochs.get(instanceId)??0)+1;this.serviceEpochs.set(instanceId,epoch);this.processingInstances.get(instanceId)?.controller.abort();return epoch;}
  private async installProcessing(instanceId:string,module:Record<string,unknown>,publish:boolean,signal:AbortSignal,epoch?:number){
    if(!this.hostOwner||!this.processingHost)throw new StoreError('Processing host is unavailable',503);
    const plugin=processingPluginFromModule(module),configuration=this.configurationIdentity(instanceId),pkg=this.packageForInstance(instanceId),host=this.hostOwner.host;
    const owned={controller:new AbortController(),handle:undefined as PluginHandle|undefined};
    if(publish){const previous=this.processingInstances.get(instanceId);if(previous?.handle)await previous.handle.close('disabled');this.processingInstances.set(instanceId,owned);}
    const current=()=>{signal.throwIfAborted();owned.controller.signal.throwIfAborted();if(!this.accepting||this.configurationIdentity(instanceId)!==configuration||this.instanceBuild(instanceId)?.retired||publish&&(!this.instance(instanceId).view.desired||this.serviceEpochs.get(instanceId)!==epoch))throw new PluginHostError('stale_scope');};
    const activation=this.connectorActivation(instanceId),contributions=pkg.manifest.contributions!.filter(value=>value.surface==='processing').map(value=>({id:value.id,apiVersion:'1'}));
    let handle:PluginHandle|undefined;
    try{
      current();handle=await host.install({identity:{...this.instanceIdentity(instanceId),host:host.identity,activationId:randomUUID()},contributions,requires:[this.hostOwner.binding()],
        factory:context=>this.processingHost!.create(context,plugin,{...activation.configuration,...activation.secrets},{publish,signal:AbortSignal.any([signal,owned.controller.signal]),assertCurrent:current})});
      current();if(publish)owned.handle=handle;else await handle.close('disabled');
    }catch(error){if(handle)await handle.close('disabled');if(publish&&this.processingInstances.get(instanceId)===owned)this.processingInstances.delete(instanceId);throw error;}
  }
  private async startServiceInstance(instanceId:string,epoch:number){
    const pkg=this.packageForInstance(instanceId),surfaces=servicePackageSurfaces(pkg.manifest);
    if(this.blockUnsupportedInstance(this.instance(instanceId),pkg.manifest)){this.bump();return;}
    if(this.crashGuard.isDisabled(instanceId)){
      const instance=this.instance(instanceId);
      if(instance.view.desired||instance.view.observed!=='blocked'){
        instance.view.desired=false;instance.view.observed='blocked';instance.view.issues=['crash_loop_disabled'];instance.view.revision++;this.saveInstance(instance);this.bump();
      }
      return;
    }
    let mounted:MountedCordisService|undefined,retired:string[]=[],bootStarted=false;
    try{
      this.crashGuard.beginBoot(instanceId);
      bootStarted=true;
      assertServicePackageSupported(pkg.manifest);
      this.releases.verifyInstalled(pkg.directory!,pkg.view.source.digest,pkg.manifest);
      const module=await loadServicePackageModule(pkg.directory!,pkg.manifest) as Record<string,unknown>;
      const priorFiber=this.serviceFibers.get(instanceId);
      if(priorFiber){this.serviceFibers.delete(instanceId);await priorFiber.dispose();}
      const needsCordisMount=surfaces.ingress
        ||surfaces.page
        ||surfaces.command
        ||(surfaces.processing&&pkg.manifest.capabilities.some(isOutboundExportCapability))
        ||(surfaces.agent&&(pkg.manifest.capabilities.some(isAgentRuntimeCapability)||pkg.manifest.capabilities.some(isAgentToolsCapability)));
      if(needsCordisMount){
        const current=this.instance(instanceId);
        mounted=await mountScopedCordisService(this.cordisRoot(),module,{
          instanceId,
          packageId:pkg.view.id,
          instanceName:current.view.name||pkg.manifest.name,
          manifest:pkg.manifest,
          configuration:{...current.view.configuration},
          connectorActivation:()=>this.connectorActivation(instanceId),
          connectorHost:this.connectorHost,
          outboundHost:this.outboundHost,
          cliRuntimeHost:this.cliRuntimeHost,
          onConnectorMounted:connectorId=>{this.activeConnectors.set(instanceId,{connectorId,instanceId});},
          onConnectorDisposed:()=>{this.activeConnectors.delete(instanceId);},
          hasOtherConnectorOwner:connectorId=>this.hasOtherConnectorOwner(connectorId),
        });
        this.serviceFibers.set(instanceId,mounted);
      }
      if(surfaces.processing&&pkg.manifest.capabilities.some(isProcessingCapability)){
        await this.installProcessing(instanceId,module,true,new AbortController().signal,epoch);
      }
      if(this.admit())throw new PluginHostError('stale_scope');
      if(bootStarted)this.crashGuard.finishBoot(instanceId);
      const instance=this.instance(instanceId);
      if(instance.view.desired&&!this.instanceBuild(instanceId)?.retired&&this.serviceEpochs.get(instanceId)===epoch){
        const db=this.store.db,own=!db.isTransaction;
        if(own)db.exec('BEGIN IMMEDIATE');
        try{
          instance.view.observed='ready';instance.view.issues=[];instance.view.revision++;this.saveInstance(instance);
          retired=this.retireSupersededPackages(pkg);
          this.bump();
          if(own)db.exec('COMMIT');
        }catch(commitError){
          retired=[];
          if(own&&db.isTransaction)db.exec('ROLLBACK');
          throw commitError;
        }
      }
    }catch(error){
      if(bootStarted)this.crashGuard.abortBoot(instanceId);
      const activeFiber=this.serviceFibers.get(instanceId)??mounted;
      this.serviceFibers.delete(instanceId);
      this.activeConnectors.delete(instanceId);
      if(activeFiber)try{await activeFiber.dispose();}catch{/* The blocked state below remains the visible fact. */}
      const processing=this.processingInstances.get(instanceId);this.processingInstances.delete(instanceId);processing?.controller.abort();if(processing?.handle)await processing.handle.close('disabled');
      const instance=this.instance(instanceId);
      // Quiesce/shutdown revokes work, not the persisted owner selection.
      // A still-admitting host records genuine startup/dependency failures.
      if(!this.admit()&&instance.view.desired&&this.serviceEpochs.get(instanceId)===epoch){instance.view.observed='blocked';instance.view.desired=false;instance.view.issues=[error instanceof PluginHostError?error.code:error instanceof Error?error.message:'service_activation_failed'];instance.view.revision++;this.saveInstance(instance);this.bump();}
    }
    if(retired.length)this.notifyRetiredInstances(retired);
  }
  private hotUpdateCliRuntimeInstance(instanceId:string){
    return this.queueServiceLifecycle(instanceId,async()=>{
      if(!this.accepting||this.instanceBuild(instanceId)?.retired)return;
      const current=this.instance(instanceId);
      if(!current.view.desired||current.view.observed!=='ready')return;
      const pkg=this.packageForInstance(instanceId);
      const activeFiber=this.serviceFibers.get(instanceId);
      if(activeFiber?.supportsReconfigure&&!this.isCliRuntimeManifest(pkg.manifest)){
        await activeFiber.reconfigure({...current.view.configuration});
        return;
      }
      if(!this.cliRuntimeHost||!this.isCliRuntimeManifest(pkg.manifest))return;
      assertServicePackageSupported(pkg.manifest);
      this.releases.verifyInstalled(pkg.directory!,pkg.view.source.digest,pkg.manifest);
      let driver=this.serviceFibers.get(instanceId)?.cliDrivers[0];
      if(!driver){
        const module=await loadServicePackageModule(pkg.directory!,pkg.manifest) as Record<string,unknown>;
        const probed=await probeScopedCordisService(module,{manifest:pkg.manifest,configuration:{...current.view.configuration}});
        driver=probed.cliDrivers[0];
      }
      if(!driver)throw new StoreError('Service package has no valid CLI runtime driver export',422);
      await this.cliRuntimeHost.activate(instanceId,{packageId:pkg.view.id,name:current.view.name||pkg.manifest.name,driver,configuration:{...current.view.configuration}});
    });
  }
  private deactivateServiceInstance(instanceId:string){
    this.fenceProcessing(instanceId);
    return this.queueServiceLifecycle(instanceId,()=>this.stopServiceInstance(instanceId));
  }
  private async stopServiceInstance(instanceId:string){
    const tasks:Promise<unknown>[]=[];
    const serviceFiber=this.serviceFibers.get(instanceId);
    this.serviceFibers.delete(instanceId);
    if(serviceFiber)tasks.push(serviceFiber.dispose());
    else{
      const owned=this.activeConnectors.get(instanceId);this.activeConnectors.delete(instanceId);
      if(owned&&this.connectorHost&&typeof this.connectorHost.stop==='function'&&!this.hasOtherConnectorOwner(owned.connectorId))tasks.push(this.connectorHost.stop(owned.connectorId));
      if(this.outboundHost)tasks.push(this.outboundHost.deactivate(instanceId));
      if(this.cliRuntimeHost)tasks.push(this.cliRuntimeHost.deactivate(instanceId));
    }
    const processing=this.processingInstances.get(instanceId);this.processingInstances.delete(instanceId);if(processing?.handle)tasks.push(processing.handle.close('disabled'));
    const results=await Promise.allSettled(tasks),errors=results.flatMap(value=>value.status==='rejected'?[value.reason]:[]);
    if(errors.length){const instance=this.instance(instanceId);instance.view.observed='blocked';instance.view.issues=['service_stop_failed'];this.saveInstance(instance);throw new AggregateError(errors,'Service instance disposal failed');}
  }
  /** Fixed build registry only: never accept executable definitions from HTTP,
   * an installed archive or a normal plugin. No synthetic package/digest record. */
  registerBuild(build:TrustedPluginBuild){
    if(this.restored||!this.accepting||!this.hostOwner)throw new StoreError('Build registry is sealed or unavailable',409);
    const key=build.packageId+'@'+build.version;
    if(this.builds.has(key)||build.contribution.runtime!=='host'||!build.contribution.id||!build.packageId||!build.version)throw new StoreError('Invalid or duplicate trusted build',409);
    const contribution=structuredClone(build.contribution),apis=new Set(contribution.provides?.length?contribution.provides.map(port=>port.apiVersion):['1']);
    if(new Set(contribution.provides?.map(port=>port.id)).size!==contribution.provides?.length&&contribution.provides)throw new StoreError('Duplicate declared build port',409);
    if(apis.size!==1)throw new StoreError('A host contribution must use one declared API version',409);
    this.builds.set(key,Object.freeze({...build,contribution,requires:structuredClone(build.requires??[]),optional:structuredClone(build.optional??[])}));
  }
  private bundledConfigurationSchema(plugin:BundledPluginRegistration):PluginConfigurationField[]{
    const raw=typeof plugin.configurationSchema==='function'?plugin.configurationSchema():(plugin.configurationSchema??[]);
    return raw.map(field=>({...field,...(field.options?{options:field.options.map(option=>({...option}))}:{})}));
  }
  private persistedBundledConfiguration(plugin:BundledPluginRegistration,record:BuildInstance|undefined):Record<string,string|number|boolean>{
    const merged:Record<string,string|number|boolean>={...(plugin.defaultConfiguration??{})};
    for(const [key,value] of Object.entries(record?.configuration??{})){
      if(value==='')delete merged[key];
      else merged[key]=value;
    }
    return merged;
  }
  private effectiveBundledConfiguration(plugin:BundledPluginRegistration,record:BuildInstance|undefined):Record<string,string|number|boolean>{
    const merged=this.persistedBundledConfiguration(plugin,record);
    return plugin.readConfiguration?plugin.readConfiguration(merged):merged;
  }
  private isBundledActive(plugin:BundledPluginRegistration):boolean{
    if(plugin.cordisPlugin){
      const mounted=this.bundledFibers.has(plugin.id);
      return plugin.isActive?mounted&&plugin.isActive():mounted;
    }
    return Boolean(plugin.isActive?.());
  }
  private async enableBundledPlugin(plugin:BundledPluginRegistration,config:Record<string,string|number|boolean>){
    this.crashGuard.beginBoot(plugin.id);
    try{
      if(plugin.cordisPlugin){
        await this.disableBundledPlugin(plugin);
        const rawPlugin=plugin.cordisPlugin as unknown as {name?:string;inject?:unknown;apply?:(ctx:Context,cfg:BundledCordisConfig)=>unknown};
        const applyFn=typeof plugin.cordisPlugin==='function'?(plugin.cordisPlugin as unknown as (ctx:Context,cfg:BundledCordisConfig)=>unknown):rawPlugin.apply!;
        let reconfigure:((next:Readonly<Record<string,string|number|boolean>>)=>Promise<void>|void)|undefined;
        // Unique apply wrapper prevents Cordis registry deduplication across restarts.
        const wrapped={
          ...(rawPlugin.name?{name:rawPlugin.name}:{name:plugin.packageId}),
          ...(rawPlugin.inject?{inject:rawPlugin.inject}:{}),
          apply:(ctx:Context,cfg:BundledCordisConfig)=>applyFn(ctx,cfg),
        } as Plugin<BundledCordisConfig>;
        const fiber=this.cordisRoot().plugin(wrapped,{
          configuration:config,
          onReconfigure:(handler:(next:Readonly<Record<string,string|number|boolean>>)=>Promise<void>|void)=>{reconfigure=handler;},
          patchConfiguration:(patch:Readonly<Record<string,string|number|boolean>>)=>this.patchBundledConfiguration(plugin.id,patch),
        });
        try{
          await fiber;
        }catch(error){
          try{await fiber.dispose();}catch{}
          throw error;
        }
        this.bundledFibers.set(plugin.id,{fiber,reconfigure});
      }else{
        await plugin.onConfigure?.(config);
        await plugin.enable?.();
      }
      this.crashGuard.finishBoot(plugin.id);
    }catch(error){
      if(!this.crashGuard.isDisabled(plugin.id))this.crashGuard.abortBoot(plugin.id);
      throw error;
    }
  }
  private async configureBundledPlugin(plugin:BundledPluginRegistration,config:Record<string,string|number|boolean>){
    const mounted=this.bundledFibers.get(plugin.id);
    if(mounted?.reconfigure){
      await mounted.reconfigure(config);
      return;
    }
    await plugin.onConfigure?.(config);
  }
  private async disableBundledPlugin(plugin:BundledPluginRegistration){
    const mounted=this.bundledFibers.get(plugin.id);
    if(mounted){
      this.bundledFibers.delete(plugin.id);
      await mounted.fiber.dispose();
    }
    if(!plugin.cordisPlugin){
      await plugin.disable?.();
    }
  }
  /** Register an optional bundled feature plugin that can be toggled on/off and configured at runtime without touching core routes. */
  registerBundledPlugin(plugin:BundledPluginRegistration){
    this.bundledPlugins.set(plugin.id,plugin);
    const existing=this.control.build(plugin.id);
    if(!existing){
      const selection:BuildSelection={packageId:plugin.packageId,version:plugin.version,configurationRevision:0};
      this.control.saveBuild({
        id:plugin.id,packageId:plugin.packageId,version:plugin.version,installationId:plugin.id,kind:'native',revision:1,
        desired:plugin.defaultEnabled?selection:null,retired:false,
        observed:plugin.defaultEnabled?'starting':'stopped',blockers:[],operationId:'bootstrap:'+plugin.id,
        ...(plugin.defaultConfiguration?{configuration:{...plugin.defaultConfiguration},configurationRevision:0}:{}),
      });
    }
  }
  buildView(id:string){return this.unifiedBuildView(this.control.build(id),id);}
  private unifiedBuildView(value:BuildInstance|undefined,id:string):PluginBuildView{
    if(!value)throw new StoreError('Build instance not found',404);
    const bundled=bundledConnector(id);
    if(bundled){
      const live=this.connectorHost?.inventory().some(entry=>entry.id===bundled.id&&entry.active)??false;
      const selection=bundledConnectorSelection(bundled.id);
      const observed=value.observed==='active'&&!live?'blocked':value.observed;
      return {...value,observed,active:live?selection:null,blockers:value.observed==='active'&&!live?['connector_unavailable']:value.blockers,
        restartRequired:false,name:bundled.name,version:selection.version,runtime:'host',source:null,configuration:{},configurationSchema:[],
        capabilities:[{id:'source.connector',state:live?'verified':'unknown'}],allowedActions:['enable','disable'],package:false,sourceConnector:true};
    }
    const bundledPlugin=this.bundledPlugins.get(id);
    if(bundledPlugin){
      const live=this.isBundledActive(bundledPlugin);
      const configRevision=value.configurationRevision??0;
      const selection:BuildSelection={packageId:bundledPlugin.packageId,version:bundledPlugin.version,configurationRevision:configRevision};
      const observed=value.observed==='active'&&!live?'blocked':value.observed;
      const schema=this.bundledConfigurationSchema(bundledPlugin);
      const configuration=this.effectiveBundledConfiguration(bundledPlugin,value);
      return {...value,observed,active:live?selection:null,blockers:value.observed==='active'&&!live?['plugin_unavailable']:value.blockers,
        restartRequired:false,name:typeof bundledPlugin.name==='function'?bundledPlugin.name():bundledPlugin.name,version:bundledPlugin.version,runtime:'host',source:null,
        configuration,configurationSchema:schema,
        capabilities:[...(bundledPlugin.capabilities??[])],
        allowedActions:[...(schema.length?['configure' as const]:[]),'enable','disable'],
        package:false,sourceConnector:Boolean(bundledPlugin.sourceConnector)};
    }
    const record=value as StoredBuild,worker=record.kind==='package'||record.kind==='instance',pkg=record.package??(worker?this.packageBuild(record.packageId)?.package:undefined),
      instance=record.instance?.view,native=!record.kind||record.kind==='native';
    const owned=this.buildHandles.get(id),live=owned&&!owned.handle.signal.aborted&&Boolean(this.hostOwner)&&this.hostOwner!.host.snapshot().contributions.some(entry=>
      sameScope(entry.identity.scope,owned.handle.identity)&&entry.availability.state==='active');
    const matches=Boolean(live&&JSON.stringify(owned!.selection)===JSON.stringify(record.desired));
    const workerActive=Boolean(worker&&record.activeSelection);
    const active=native?(live?{...owned!.selection,identity:owned!.handle.identity}:null):workerActive?{...record.activeSelection!,identity:this.instanceIdentity(id)}:null;
    const observed=native?(matches?'active':record.observed==='active'?'blocked':record.observed):record.observed;
    return {id:record.id,packageId:record.packageId,installationId:record.installationId,revision:record.revision,desired:record.desired,retired:record.retired,
      observed,blockers:native&&record.observed==='active'&&!live?['activation_unavailable']:record.blockers,operationId:record.operationId,active,
      restartRequired:record.observed==='restart_required',version:record.version??pkg?.manifest.version??this.builds.get(record.packageId+'@'+(record.version??'1.0.0'))?.version??'',
      name:instance?.name??pkg?.manifest.name??id,runtime:worker?(pkg?.manifest.runtime??'service'):'host',source:pkg?.view.source??null,
      configuration:instance?.configuration??{},configurationSchema:pkg?this.normalizedConfigurationSchema(pkg):(instance?.configurationSchema??[]),
      capabilities:instance?.capabilities??[],issues:instance?.issues??record.blockers,allowedActions:instance?.allowedActions??[],package:record.kind==='package'};
  }
  buildViews(){return this.control.builds().map(value=>this.unifiedBuildView(value,value.id));}
  uiPages(){
    type UiPage={pageId:string;packageId:string;buildId:string;label:string;navLabel?:string;icon?:PluginNavIcon;route:string;group:'insight'|'connector'|'system'|'custom';pinnable:boolean;enabled:boolean};
    const pages:UiPage[]=[];
    const liveService=this.agentContext?.get('motePluginPages');
    const liveMap=new Map((liveService?.listActive()??[]).map(page=>[page.pageId,page]));
    const seen=new Set<string>();
    for(const plugin of this.bundledPlugins.values()){
      if(!plugin.pages?.length)continue;
      const pluginActive=this.isBundledActive(plugin);
      for(const page of plugin.pages){
        const live=liveMap.get(page.pageId);
        const source=live??page;
        const enabled=plugin.cordisPlugin&&liveService?Boolean(live):pluginActive;
        seen.add(page.pageId);
        pages.push({
          pageId:page.pageId,
          packageId:plugin.packageId,
          buildId:plugin.id,
          label:typeof source.label==='function'?source.label():source.label,
          ...(source.navLabel?{navLabel:typeof source.navLabel==='function'?source.navLabel():source.navLabel}:{}),
          ...(source.icon?{icon:pluginNavIcon(source.icon)}:{}),
          route:source.route,
          group:source.group,
          pinnable:source.pinnable??true,
          enabled,
        });
      }
    }
    // Project any additional live Cordis plugin pages registered dynamically via motePluginPages.
    for(const live of liveMap.values()){
      if(seen.has(live.pageId))continue;
      pages.push({
        pageId:live.pageId,
        packageId:live.packageId,
        buildId:live.buildId,
        label:typeof live.label==='function'?live.label():live.label,
        ...(live.navLabel?{navLabel:typeof live.navLabel==='function'?live.navLabel():live.navLabel}:{}),
        ...(live.icon?{icon:pluginNavIcon(live.icon)}:{}),
        route:live.route,
        group:live.group,
        pinnable:live.pinnable??true,
        enabled:true,
      });
    }
    return pages;
  }
  async selectBuild(id:string,raw:unknown){
    const input=memoryControlCommandSchema.extend({selection:z.object({packageId:z.string().min(1),version:z.string().min(1),configurationRevision:z.number().int().nonnegative()}).strict().nullable()}).strict().parse(raw);
    const prior=this.control.build(id) as StoredBuild|undefined;
    const bundled=bundledConnector(id);
    if(bundled){
      if(!prior||!this.connectorHost)throw new StoreError('Bundled connector is unavailable',503);
      const selection=bundledConnectorSelection(bundled.id);
      if(input.selection&&JSON.stringify(input.selection)!==JSON.stringify(selection))throw new StoreError('Choose the bundled connector build',409);
      const applied=this.command('build:'+id,input,()=>this.control.build(id)!.revision,()=>{
        const record=this.control.build(id)!;
        record.desired=input.selection;record.revision++;record.operationId=input.operationId;
        record.observed=input.selection?'starting':'draining';record.blockers=[];this.control.saveBuild(record);
      });
      if(applied){
        const before=this.applying.get(id)??Promise.resolve();
        const task=before.catch(()=>{}).then(async()=>{
          if(this.control.build(id)?.operationId!==input.operationId||!this.accepting)return;
          try{
            const active=this.connectorHost!.inventory().some(entry=>entry.id===bundled.id&&entry.active);
            if(input.selection&&!active)await this.connectorHost!.restart(bundled.id);
            else if(!input.selection)await this.connectorHost!.stop(bundled.id);
            const record=this.control.build(id)!;
            if(record.operationId!==input.operationId||!this.accepting)return;
            const live=this.connectorHost!.inventory().some(entry=>entry.id===bundled.id&&entry.active);
            record.observed=input.selection?(live?'active':'blocked'):(live?'blocked':'stopped');
            record.blockers=Boolean(input.selection)===live?[]:['connector_unavailable'];this.control.saveBuild(record);
          }catch{
            const record=this.control.build(id)!;
            if(record.operationId===input.operationId&&this.accepting){record.observed='blocked';record.blockers=['connector_activation_failed'];this.control.saveBuild(record);}
          }
        });
        this.applying.set(id,task);
        try{await task;}finally{if(this.applying.get(id)===task)this.applying.delete(id);}
      }else await this.applying.get(id);
      return this.buildView(id);
    }
    const bundledPlugin=this.bundledPlugins.get(id);
    if(bundledPlugin){
      if(!prior)throw new StoreError('Bundled plugin is unavailable',503);
      const selection:BuildSelection={packageId:bundledPlugin.packageId,version:bundledPlugin.version,configurationRevision:prior.configurationRevision??0};
      if(input.selection&&input.selection.packageId!==selection.packageId)throw new StoreError('Choose the bundled plugin build',409);
      const applied=this.command('build:'+id,input,()=>this.control.build(id)!.revision,()=>{
        const record=this.control.build(id)!;
        record.desired=input.selection?{...selection,configurationRevision:record.configurationRevision??0}:null;record.revision++;record.operationId=input.operationId;
        record.observed=input.selection?'starting':'draining';record.blockers=[];this.control.saveBuild(record);
      });
      if(applied){
        const before=this.applying.get(id)??Promise.resolve();
        const task=before.catch(()=>{}).then(async()=>{
          if(this.control.build(id)?.operationId!==input.operationId||!this.accepting)return;
          try{
            const latest=this.control.build(id)!;
            if(input.selection){
              this.crashGuard.reset(bundledPlugin.id);
              this.circuitBreaker.reset(bundledPlugin.id);
              this.circuitBreaker.reset(bundledPlugin.packageId);
              await this.enableBundledPlugin(bundledPlugin,this.persistedBundledConfiguration(bundledPlugin,latest));
            }else await this.disableBundledPlugin(bundledPlugin);
            const record=this.control.build(id)!;
            if(record.operationId!==input.operationId||!this.accepting)return;
            const live=this.isBundledActive(bundledPlugin);
            record.observed=input.selection?(live?'active':'blocked'):(live?'blocked':'stopped');
            record.blockers=Boolean(input.selection)===live?[]:['plugin_unavailable'];
            this.control.saveBuild(record);
          }catch{
            try{await this.disableBundledPlugin(bundledPlugin);}catch{}
            const record=this.control.build(id)!;
            if(record.operationId===input.operationId&&this.accepting){record.observed='blocked';record.blockers=['plugin_activation_failed'];this.control.saveBuild(record);}
          }
        });
        this.applying.set(id,task);
        try{await task;}finally{if(this.applying.get(id)===task)this.applying.delete(id);}
      }else await this.applying.get(id);
      return this.buildView(id);
    }
    if(prior?.kind==='instance'){
      const selection=input.selection,command=input.expectedRevision!==prior.revision&&input.expectedRevision===this.revision()?{...input,expectedRevision:prior.revision}:input;
      if(selection&&(selection.packageId!==prior.packageId||selection.version!==prior.version))throw new StoreError('Choose the installed build version for this instance',409);
      let retired:string[]=[];
      const applied=this.command('build:'+id,command,()=>this.control.build(id)?.revision??prior.revision,()=>{
        const current=this.control.build(id) as StoredBuild;if(!current?.instance)throw new StoreError('Build instance not found',404);if(current.retired)throw new StoreError('Build instance is retired',409);
        const value=current.instance,references=this.references(id);
        if(selection&&references.length)throw new StoreError('Release retained references before replacement',409);
        const pkg=this.package(value.view.packageId);
        if(selection&&this.blockUnsupportedInstance(value,pkg.manifest))return;
        const ready=this.instanceChecked(value);
        value.view.desired=Boolean(selection);value.view.revision++;value.stepId=undefined;
        const service=pkg.manifest.runtime==='service';
        value.view.observed=!selection?(references.length?'draining':'disabled'):ready?(service?'checking':'ready'):'blocked';
        value.view.issues=selection&&!ready?['capability_unverified']:[];
        if(selection)this.validateConfiguration(this.package(value.view.packageId).manifest,value.view.configuration,true);
        this.saveInstance(value);this.admissionChanged?.(id,Boolean(selection));
        const saved=this.instanceBuild(id)!;saved.observed=selection?(ready?(service?'starting':'active'):'blocked'):references.length?'draining':'stopped';
        saved.desired=selection;this.saveBuild(saved);
        if(!selection)retired=this.retireIfSupersededByActiveSibling(pkg);
        else if(!service&&ready)retired=this.retireSupersededPackages(pkg);
      });
      const isService=this.package(prior.packageId).manifest.runtime==='service';
      if(applied){
        try{
          if(isService){
            // The shared build endpoint must drive the same live service lifecycle
            // as instance controls; changing desired alone leaves polling active.
            if(!selection)await this.deactivateServiceInstance(id);
            else if(this.instanceView(id).observed!=='blocked')await this.activateServiceInstance(id);
          }
        }finally{this.notifyRetiredInstances(retired,!selection&&isService?id:undefined);}
      }
      if(!applied)await this.applying.get(id);
      return this.buildView(id);
    }
    if(prior?.kind==='package')throw new StoreError('Choose a configured instance build',409);
    if(!this.hostOwner)throw new StoreError('Trusted build host is unavailable',503);
    const build=input.selection?this.builds.get(input.selection.packageId+'@'+input.selection.version):undefined;
    if(input.selection&&!build)throw new StoreError('Trusted build is not registered',409);
    const running=this.buildHandles.get(id)?.selection;
    const installed=running&&this.builds.get(running.packageId+'@'+running.version);
    const restart=build?.replacement==='restart'||installed?.replacement==='restart';
    const applied=this.command('build:'+id,input,()=>this.control.build(id)?.revision??this.revision(),()=>{
      const previous=this.control.build(id);if(!previous&&!input.selection)throw new StoreError('Build instance not found',404);if(previous?.retired)throw new StoreError('Build instance is retired',409);
      const retained=this.references(id).length>0;if(retained&&input.selection)throw new StoreError('Release retained references before replacement',409);
      const record:BuildInstance={id,packageId:previous?.packageId??input.selection!.packageId,version:input.selection?.version??previous?.version,installationId:previous?.installationId??randomUUID(),revision:(previous?.revision??0)+1,
        desired:input.selection,retired:false,observed:retained?'draining':restart?'restart_required':'queued',blockers:[],operationId:input.operationId};
      // An instance cannot silently change its package/data namespace.
      if(previous&&input.selection&&previous.packageId!==input.selection.packageId)throw new StoreError('Choose a new instance for another package',409);
      this.control.saveBuild(record);
    });
    if(applied&&!restart&&this.control.build(id)!.observed!=='draining'){
      const before=this.applying.get(id)??Promise.resolve();
      const task=before.catch(()=>{}).then(()=>this.applyBuild(id,input.operationId));this.applying.set(id,task);
      try{await task;}finally{if(this.applying.get(id)===task)this.applying.delete(id);}
    }else if(!applied)await this.applying.get(id);
    return this.buildView(id);
  }
  /** Persist a partial configuration update initiated by a bundled plugin itself
   * (e.g. a legacy settings endpoint) directly into `PluginCenter` without re-triggering
   * `onReconfigure` or requiring a dual-write SQLite settings table. */
  async patchBundledConfiguration(id:string,patch:Readonly<Record<string,string|number|boolean>>):Promise<void>{
    const bundledPlugin=this.bundledPlugins.get(id);
    const record=this.control.build(id);
    if(!bundledPlugin||!record)return;
    const schema=this.bundledConfigurationSchema(bundledPlugin);
    const allowed=new Set(schema.map(field=>field.id));
    const filtered=Object.fromEntries(Object.entries(patch).filter(([key,value])=>allowed.has(key)&&value!==''));
    if(!Object.keys(filtered).length)return;
    record.configuration={...this.persistedBundledConfiguration(bundledPlugin,record),...filtered};
    record.configurationRevision=(record.configurationRevision??0)+1;
    record.revision++;
    if(record.desired)record.desired={...record.desired,configurationRevision:record.configurationRevision};
    this.control.saveBuild(record);
  }
  /** One-time host-side migration helper: seeds initial bundled plugin configuration
   * only when the owner has not yet saved configuration for `id`. */
  seedBundledConfigurationIfUnset(id:string,patch:Readonly<Record<string,string|number|boolean>>):boolean{
    const bundledPlugin=this.bundledPlugins.get(id);
    const record=this.control.build(id);
    if(!bundledPlugin||!record)return false;
    if((record.configurationRevision??0)>0)return false;
    const schema=this.bundledConfigurationSchema(bundledPlugin);
    const allowed=new Set(schema.map(field=>field.id));
    const filtered=Object.fromEntries(Object.entries(patch).filter(([key,value])=>allowed.has(key)&&value!==''));
    if(!Object.keys(filtered).length)return false;
    record.configuration={...(bundledPlugin.defaultConfiguration??{}),...filtered};
    record.configurationRevision=1;
    record.revision++;
    if(record.desired)record.desired={...record.desired,configurationRevision:record.configurationRevision};
    this.control.saveBuild(record);
    return true;
  }
  /** Persist and hot-apply declarative configuration for a bundled host plugin
   * using the same field validation rules and revision concurrency as external packages. */
  async configureBuild(id:string,raw:unknown):Promise<PluginBuildView>{
    const input=memoryControlCommandSchema.extend({configuration:configurationSchema}).strict().parse(raw);
    const bundledPlugin=this.bundledPlugins.get(id);
    if(!bundledPlugin)throw new StoreError('Configurable host build not found',404);
    const schema=this.bundledConfigurationSchema(bundledPlugin);
    if(!schema.length)throw new StoreError('This host build has no configurable settings',409);
    const prior=this.control.build(id);
    if(!prior)throw new StoreError('Build instance not found',404);
    let nextEffective:Record<string,string|number|boolean>|undefined;
    const applied=this.command('configure-build:'+id,input,()=>this.control.build(id)!.revision,()=>{
      const record=this.control.build(id)!;
      this.validateConfigurationFields(schema,input.configuration,{complete:true});
      const sanitized=Object.fromEntries(Object.entries(input.configuration).filter(([,value])=>value!==''));
      const nextConfig:Record<string,string|number|boolean>={...(bundledPlugin.defaultConfiguration??{}),...sanitized};
      for(const field of schema){
        if(input.configuration[field.id]===''||!(field.id in input.configuration)){
          if(field.type==='model-profile'||field.type==='text'||field.type==='secret-reference')delete nextConfig[field.id];
        }
      }
      record.configuration=nextConfig;
      record.configurationRevision=(record.configurationRevision??0)+1;
      record.revision++;
      record.operationId=input.operationId;
      if(record.desired)record.desired={...record.desired,configurationRevision:record.configurationRevision};
      this.control.saveBuild(record);
      nextEffective=this.persistedBundledConfiguration(bundledPlugin,record);
    });
    if(applied&&nextEffective){
      const before=this.applying.get(id)??Promise.resolve();
      const task=before.catch(()=>{}).then(async()=>{
        if(!this.accepting)return;
        await this.configureBundledPlugin(bundledPlugin,nextEffective!);
      });
      this.applying.set(id,task);
      try{await task;}finally{if(this.applying.get(id)===task)this.applying.delete(id);}
    }else await this.applying.get(id);
    return this.buildView(id);
  }
  /** Trusted next-start assembly calls this once. Online restart-only commands
   * never invoke it, and receipt replay never retries a failed factory. */
  async startBuilds(){
    if(this.restored)throw new StoreError('Build startup selection is already consumed',409);
    this.restored=true;
    for(const record of this.control.builds())if(!record.retired){
      if(bundledConnector(record.id))continue; // The connector assembly restores these before provider initialization.
      const bundledPlugin=this.bundledPlugins.get(record.id);
      if(bundledPlugin){
        try{
          const persisted=this.persistedBundledConfiguration(bundledPlugin,record);
          if(record.desired){
            await this.enableBundledPlugin(bundledPlugin,persisted);
          }else{
            await this.configureBundledPlugin(bundledPlugin,persisted);
            await this.disableBundledPlugin(bundledPlugin);
          }
          const live=this.isBundledActive(bundledPlugin);
          record.observed=record.desired?(live?'active':'blocked'):'stopped';
          record.blockers=Boolean(record.desired)===live?[]:['plugin_unavailable'];
          this.control.saveBuild(record);
        }catch{
          try{await this.disableBundledPlugin(bundledPlugin);}catch{}
          const crashDisabled=this.crashGuard.isDisabled(bundledPlugin.id);
          if(crashDisabled)record.desired=null;
          record.observed='blocked';record.blockers=[crashDisabled?'crash_loop_disabled':'plugin_activation_failed'];this.control.saveBuild(record);
        }
        continue;
      }
      if(record.kind==='package')continue;
      if(record.kind==='instance'){
        const pkg=record.instance?this.package(record.instance.view.packageId):undefined;
        const service=pkg?.manifest.runtime==='service';
        if(record.instance&&pkg&&this.blockUnsupportedInstance(record.instance,pkg.manifest))continue;
        if(!record.desired){if(record.observed==='restart_required'){record.observed='stopped';record.blockers=[];this.control.saveBuild(record);}continue;}
        // Worker package instances resume their persisted desired selection
        // without a second lazy installation path. Service connectors reattach
        // through the live connector host after inventory is available.
        const ready=record.instance&&this.instanceChecked(record.instance);
        record.observed=ready?(service?'starting':'active'):'blocked';record.blockers=ready?[]:['capability_unverified'];if(service&&record.instance){record.instance.view.observed=ready?'checking':'blocked';record.activeSelection=null;}this.control.saveBuild(record);
        if(record.instance&&service&&ready)void this.activateServiceInstance(record.instance.view.id).catch(()=>{});
        continue;
      }
      if(!record.desired){if(record.observed==='restart_required'){record.observed='stopped';record.blockers=[];this.control.saveBuild(record);}continue;}
      // Interrupted/failed activation needs an explicit new command. Boot must
      // not turn the persisted acknowledgement into an automatic retry.
      if(['starting','queued','blocked','draining'].includes(record.observed))continue;
      const task=this.applyBuild(record.id,record.operationId);this.applying.set(record.id,task);
      try{await task;}finally{if(this.applying.get(record.id)===task)this.applying.delete(record.id);}
    }
  }
  private async applyBuild(id:string,operationId:string){
    let record=this.control.build(id)!;
    if(record.operationId!==operationId||!this.accepting)return;
    const current=this.buildHandles.get(id);
    try{
      // A replacement installs its activation next to the running one; only a
      // completed candidate is registered active and retires the prior handle.
      if(!record.desired){
        this.buildHandles.delete(id);
        await current?.handle.close('disabled');
        record=this.control.build(id)!;if(record.operationId!==operationId||!this.accepting)return;
        record.observed='stopped';this.control.saveBuild(record);return;
      }
      const selection=record.desired,build=this.builds.get(selection.packageId+'@'+selection.version);
      if(!build)throw new StoreError('Build dependency is unavailable',409);
      record.observed='starting';this.control.saveBuild(record);
      const host=this.hostOwner!.host,identity:ScopeIdentity={host:host.identity,packageId:selection.packageId,installationId:record.installationId,instanceId:id,activationId:randomUUID()};
      // Every dependency has an exact executable pin; descriptor/catalog
      // membership alone cannot satisfy a requirement or choose a provider.
      for(const dependency of build.contribution.requires??[]){
        if(dependency.required===false)continue;
        const pinned=(build.requires??[]).some(pin=>{
          if(dependency.kind==='service')return pin.service.id===dependency.id&&pin.service.apiVersion===dependency.version;
          if(dependency.kind==='host')return this.hostOwner!.hostDependencies?.some(fact=>fact.id===dependency.id&&fact.version===dependency.version&&sameBinding(fact.binding,pin));
          return [...this.buildHandles.values()].some(owned=>{
            if(owned===current||!sameScope(owned.handle.identity,pin.provider.scope))return false;
            const provider=this.builds.get(owned.selection.packageId+'@'+owned.selection.version);
            return dependency.kind==='package'?owned.selection.packageId===dependency.id&&owned.selection.version===dependency.version:
              provider?.contribution.id===dependency.id&&provider.contribution.version===dependency.version;
          });
        });
        if(!pinned)throw new PluginHostError('dependency_unavailable');
      }
      const apiVersion=build.contribution.provides?.[0]?.apiVersion??'1',bindings:ServiceBinding[]=[];
      const handle=await host.install({identity,contributions:[{id:build.contribution.id,apiVersion}],requires:[this.hostOwner!.binding(),...(build.requires??[])],optional:build.optional,
        restartRequired:build.replacement==='restart',factory:async context=>{
          const published=new Set<string>();
          const lifecycle=await build.factory(Object.freeze({...context,provide:<T>(id:string,contract:import('@mote/plugin-api/contracts').ServiceContract<T>,value:T,revision=0)=>{
            if(id!==build.contribution.id||!build.contribution.provides?.some(port=>port.id===contract.id&&port.apiVersion===contract.apiVersion))throw new PluginHostError('invalid_contract');
            const binding=context.provide(id,contract,value,revision);published.add(contract.id);bindings.push(binding);return binding;
          }}),selection.configurationRevision);
          // Adopt before cancellation/publication checks, preserving the H04
          // cleanup contract and every original lifecycle receiver.
          return {prepare:()=>lifecycle.prepare(),start:async()=>{await lifecycle.start();if(build.contribution.provides?.some(port=>!published.has(port.id)))throw new PluginHostError('dependency_unavailable');},
            quiesce:reason=>lifecycle.quiesce(reason),stop:reason=>lifecycle.stop(reason),dispose:()=>lifecycle.dispose()};
        }});
      const latest=this.control.build(id)!;
      if(!this.accepting||latest.operationId!==operationId){await handle.close('revoked');return;}
      this.buildHandles.set(id,{handle,selection,bindings});latest.observed='active';latest.blockers=[];this.control.saveBuild(latest);
      await current?.handle.close('upgrade');
    }catch(error){
      const latest=this.control.build(id)!;if(latest.operationId!==operationId)return;
      // A failed candidate never kills the surviving activation; its reason is
      // a blocker on the desired selection, not a loss of the observed one.
      const surviving=this.buildHandles.get(id);
      latest.observed=surviving&&!surviving.handle.signal.aborted?'active':'blocked';
      latest.blockers=[error instanceof PluginHostError?error.code:'activation_requires_attention'];this.control.saveBuild(latest);
    }
  }
  async retireBuild(id:string,raw:unknown){
    if(bundledConnector(id)||this.bundledPlugins.has(id))throw new StoreError('Bundled plugins can be disabled but are removed only with Central',409);
    const input=memoryControlCommandSchema.parse(raw),prior=this.control.build(id) as StoredBuild|undefined;
    if(prior?.kind==='package'||prior?.kind==='instance'){
      const packageId=prior.packageId,command=input.expectedRevision!==prior.revision&&input.expectedRevision===this.revision()?{...input,expectedRevision:prior.revision}:input;
      this.command('retire-build:'+id,command,()=>this.control.build(id)?.revision??prior.revision,()=>{
        const records=this.buildRecords(),record=records.find(value=>value.id===id);if(!record||record.retired)throw new StoreError('Build instance not found',404);
        const scoped=records.filter(value=>!value.retired&&(value.id===record.id||record.kind==='package'&&value.kind==='instance'&&value.packageId===packageId));
        if(scoped.some(value=>value.desired||value.kind==='instance'&&this.references(value.id).length)||this.buildHandles.has(id))throw new StoreError('Disable and release references before uninstalling',409);
        for(const value of scoped)this.saveBuild({...value,retired:true,activeSelection:null,revision:value.revision+1});
      });
      return this.buildView(id);
    }
    this.command('retire-build:'+id,input,()=>this.control.build(id)?.revision??0,()=>{
      const record=this.control.build(id);if(!record||record.desired||this.buildHandles.has(id)||this.references(id).length)throw new StoreError('Disable and release references before uninstalling',409);
      record.retired=true;record.revision++;this.control.saveBuild(record);
      // Data deletion is a separate domain command. Installation identity stays.
    });return this.buildView(id);
  }
  quiesce(){this.accepting=false;}
  close(){if(this.closing)return this.closing;this.closed=true;this.quiesce();
    // Removing handlers aborts local calls before resources are released. Never
    // interpret this as rollback of an already submitted provider mutation.
    return this.closing=(async()=>{
      const errors:unknown[]=[];
      const collect=(results:PromiseSettledResult<unknown>[])=>{for(const result of results)if(result.status==='rejected')errors.push(result.reason);};
      // Wait for in-flight lifecycle transitions and dispose Cordis fibers before closing underlying hosts.
      const fiberTasks:Promise<unknown>[]=[...this.applying.values()];
      for(const mounted of this.serviceFibers.values())fiberTasks.push(mounted.dispose());
      this.serviceFibers.clear();
      for(const mounted of this.bundledFibers.values())fiberTasks.push(mounted.fiber.dispose());
      this.bundledFibers.clear();
      collect(await Promise.allSettled(fiberTasks));

      const hostTasks:Promise<unknown>[]=[...this.disposeHandlers.map(dispose=>dispose())];
      if(this.outboundHost)hostTasks.push(this.outboundHost.close());
      if(this.cliRuntimeHost)hostTasks.push(this.cliRuntimeHost.close());
      for(const owned of this.processingInstances.values()){owned.controller.abort();if(owned.handle)hostTasks.push(owned.handle.close('shutdown'));}
      for(const plugin of this.bundledPlugins.values()){
        if(!plugin.cordisPlugin)hostTasks.push(Promise.resolve(plugin.close?plugin.close():plugin.disable?.()));
      }
      for(const owned of this.buildHandles.values())hostTasks.push(owned.handle.close('shutdown'));
      if(this.fallbackCordisContext){const ctx=this.fallbackCordisContext;this.fallbackCordisContext=undefined;hostTasks.push(ctx.fiber.dispose());}
      collect(await Promise.allSettled(hostTasks));

      this.buildHandles.clear();this.processingInstances.clear();
      if(errors.length)throw new AggregateError(errors,'Plugin control disposal failed');
    })();
  }

}

/** Compiled distribution fact with the successful activation's exact lease
 * binding, never a configuration claim or a not-yet-loaded provider. H04 still
 * validates the binding's actual availability at each installation. */
export interface BundledPluginPage {
  readonly pageId:string;
  readonly route:string;
  readonly label:string|(()=>string);
  /** Short name for narrow navigation rails (≤3 CJK or ≤10 Latin characters). */
  readonly navLabel?:string|(()=>string);
  /** One of `pluginNavIcons`; unknown values render the generic plugin icon. */
  readonly icon?:PluginNavIcon;
  readonly group:'insight'|'connector'|'system'|'custom';
  readonly pinnable?:boolean;
}
export interface BundledCordisConfig {
  readonly configuration:Readonly<Record<string,string|number|boolean>>;
  readonly onReconfigure:(handler:(next:Readonly<Record<string,string|number|boolean>>)=>Promise<void>|void)=>void;
  readonly patchConfiguration?:(patch:Readonly<Record<string,string|number|boolean>>)=>Promise<void>;
}
export interface BundledPluginRegistration {
  readonly id:string;
  readonly packageId:string;
  readonly name:string|(()=>string);
  readonly version:string;
  readonly defaultEnabled:boolean;
  readonly pages?:readonly BundledPluginPage[];
  readonly configurationSchema?:readonly PluginConfigurationField[]|(()=>readonly PluginConfigurationField[]);
  readonly defaultConfiguration?:Readonly<Record<string,string|number|boolean>>;
  readonly capabilities?:readonly PluginCapability[];
  readonly sourceConnector?:boolean;
  /** Standard Cordis plugin mounted onto `backendContext` by PluginCenter.
   * Enabling mounts a Cordis fiber; disabling/closing disposes the fiber via `fiber.dispose()`. */
  readonly cordisPlugin?:Plugin<BundledCordisConfig>;
  readConfiguration?(persisted:Readonly<Record<string,string|number|boolean>>):Record<string,string|number|boolean>;
  onConfigure?(configuration:Readonly<Record<string,string|number|boolean>>):Promise<void>|void;
  isActive?():boolean;
  enable?():Promise<void>|void;
  disable?():Promise<void>|void;
  close?():Promise<void>|void;
}
export interface TrustedHostDependency {readonly id:string;readonly version:string;readonly binding:ServiceBinding}
export interface TrustedPluginBuild {
  readonly packageId:string;readonly version:string;readonly replacement:'hot'|'restart';
  readonly contribution:ManifestContribution;readonly requires?:readonly ServiceBinding[];readonly optional?:readonly ServiceBinding[];
  readonly factory:(context:HostPluginContext,configurationRevision:number)=>PluginLifecycle|Promise<PluginLifecycle>;
}
export const pluginControlDeclaration=Object.freeze({id:'mote.plugin-control',apiVersion:'1'});
/** Trusted root seam only: the control plane and its release resolver are
 * plugin-domain objects, never constructed by the application shell. */
export function openPluginControlRoot(dependencies:{readonly store:Store;readonly executor:ExecutionEngine;readonly directory:string;readonly control:PluginControlStore}){
  const releases=new GitHubPluginReleases(dependencies.directory);
  const pluginCenter=new PluginCenter(dependencies.store,dependencies.executor,releases,dependencies.control);
  return Object.freeze({pluginCenter,close:()=>pluginCenter.close()});
}
export const pluginControlContribution:ManifestContribution=Object.freeze<ManifestContribution>({id:pluginControlDeclaration.id,version:'1.0.0',surface:'data',runtime:'host',provides:[{kind:'service',id:centralServices.pluginControlRead.id,apiVersion:'1',cardinality:'single'}]});
/** Borrowed host/store/executor/release resolver. Only the read port is published;
 * commands and the executable build registry stay in trusted assembly (C08). */
export function createPluginControlPlatform(deps:{store:Store;executor:ExecutionEngine;releases:GitHubPluginReleases;host:PluginHost;controlForScope:(scope:HostScope)=>PluginControlStore;hostDependencies?:readonly TrustedHostDependency[]},builds:readonly TrustedPluginBuild[]=[]){
  let center:PluginCenter|undefined,binding:ServiceBinding|undefined,claimed=false;
  const current=()=>{if(!center)throw new StoreError('Plugin control is unavailable',503);return center;};
  return Object.freeze({
    factory:(context:HostPluginContext):PluginLifecycle=>{
      if(claimed||context.scope.identity.host.id!==deps.host.identity.id||context.scope.identity.host.kind!==deps.host.identity.kind)throw new StoreError('Plugin control factory is already owned or belongs to another host',409);claimed=true;
      return {
      prepare(){const control=deps.controlForScope(context.scope);center=new PluginCenter(deps.store,deps.executor,deps.releases,control,{host:deps.host,assertCurrent:context.scope.assertCurrent,hostDependencies:structuredClone(deps.hostDependencies??[]),binding:()=>{if(!binding)throw new StoreError('Control binding unavailable',503);return binding;}});context.scope.defer(()=>center!.close());for(const build of builds)center.registerBuild(build);},
      start(){binding=context.provide(pluginControlDeclaration.id,centralServices.pluginControlRead,{view:()=>current().view(),instanceView:id=>current().instanceView(id)});},
      quiesce(){current().quiesce();},stop(){return current().close();},dispose(){return center?.close();},
    };},
    get assembly(){return current();},
    // The root invokes this after its control handle has become active.
    startBuilds(){return current().startBuilds();},
  });
}
