import {asyncSome,asyncMap,asyncEvery} from '../async-collections.js';
import {ActionCapabilityStorage} from '../plugin-control-storage.js';
import {isDeepStrictEqual} from 'node:util';
import {ActionInputScope} from '../action-input-scope.js';
import {actionGrantCommandSchema,type ActionConnectorChoice,type ActionGrant,type ActionPluginProvider,type ActionPluginIdentity,type CentralConnectorActionTarget} from '@mote/shared';
import {actionCapabilityCommandSchema,actionCapabilityDraftSchema,actionDeviceDeclarationSchema,actionPluginCapabilityIdentitySchema,actionPluginCapabilitySchema,calendarManageCapability,calendarCapabilityIdentitySchema,projectDeviceCapability,type ActionCapabilityDraft,type ActionDeviceCapability,type DeviceCapabilityProjection} from '@mote/shared';
import {StoreError} from '../evidence-store.js';
import type {SourceStore} from '../sources.js';
import type {Connections,ConnectionCredential} from '../connections.js';

/** Owner control plane; installing a plugin or saving a draft never authorizes execution. */
export class ActionCapabilities {
 readonly inputs:ActionInputScope;
 private readonly records:ActionCapabilityStorage;
 constructor(private store:ConstructorParameters<typeof ActionInputScope>[0],private sources:SourceStore,private connections:Connections,private providers:()=>ActionPluginProvider[]|Promise<ActionPluginProvider[]>=()=>[]){this.inputs=new ActionInputScope(store,sources);this.records=new ActionCapabilityStorage(store);}
 private active(connectionId:string){return this.connections.inventory().items.some(item=>item.id===connectionId&&!item.revokedAt&&(!item.expiresAt||Date.parse(item.expiresAt)>Date.now()));}
 async declare(raw:unknown,credential:ConnectionCredential){const input=actionDeviceDeclarationSchema.parse(raw);this.connections.assertOwnDevice(credential,input);
  if(!['collector','owner'].includes(credential.scope)||!credential.deviceId)throw new StoreError('A paired device must declare its own capabilities',403);
  return await this.records.command('declare:'+credential.id,input,async ()=>{this.connections.assertActive(credential);const prior=await this.records.get('device',input.deviceId);
   if((prior?.revision??0)!==input.expectedRevision)throw new StoreError('Device capability declaration changed; refresh before retrying',409);
   const {operationId:_,expectedRevision:__,...fields}=input,value={...fields,revision:input.expectedRevision+1,connectionId:credential.id,declaredAt:new Date().toISOString(),connectionActive:true};

   await this.records.save('device',input.deviceId,value);return value;
  });
 }
 async declaration(deviceId:string){const value=await this.records.get('device',deviceId);return value?{...value,connectionActive:this.active(value.connectionId)}:undefined;}
 async declarations():Promise<ActionDeviceCapability[]>{return (await this.records.list('device')).map(value=>({...value,connectionActive:this.active(value.connectionId)}));}
 private async centralProviders(){return (await this.providers()).filter(provider=>provider.capability.executionLocation==='central-connector');}
 private async deviceProviders(){return (await this.providers()).filter(provider=>provider.capability.executionLocation==='device');}
 private async centralProvider(target:CentralConnectorActionTarget){return (await this.centralProviders()).find(provider=>provider.identity.packageId===target.packageId&&provider.identity.instanceId===target.instanceId&&provider.identity.instanceRevision===target.instanceRevision&&provider.capability.id===target.capabilityId&&provider.capability.version===target.capabilityVersion&&provider.calendarId===target.calendarId);}
 /** Enabled Central connector write declarations, exposed as selectable
  * execution locations. Selecting or authorizing one never executes by itself. */
 async centralConnectors():Promise<ActionConnectorChoice[]>{
  return (await this.centralProviders()).map(provider=>({
   name:provider.name,
   capability:{id:provider.capability.id,version:provider.capability.version},
   target:{executionLocation:'central-connector' as const,packageId:provider.identity.packageId,instanceId:provider.identity.instanceId,instanceRevision:provider.identity.instanceRevision,capabilityId:provider.capability.id,capabilityVersion:provider.capability.version,...(provider.calendarId?{calendarId:provider.calendarId}:{})},
  }));
 }
 resolveCentralTarget(target:CentralConnectorActionTarget){return this.centralProvider(target);}
 /** A message send still requires this exact owner grant on top of the enabled
  * connector declaration. A grant never makes a send automatic. */
 async messageSendGranted(target:CentralConnectorActionTarget){
  return target.capabilityId==='message.send'&&target.capabilityVersion===1&&await asyncSome((await this.grants()),async grant=>
   grant.state==='active'&&grant.capability.id==='message.send'&&grant.capability.version===1&&
   'executionLocation' in grant.target&&grant.target.packageId===target.packageId&&grant.target.instanceId===target.instanceId&&
   grant.target.instanceRevision===target.instanceRevision&&grant.target.capabilityId===target.capabilityId&&grant.target.capabilityVersion===target.capabilityVersion&&await this.available(grant));
 }
 /** Owner-safe projection of device-published capabilities. `installed` comes
  * from actual enabled plugin providers, `available` from the live declaration,
  * `authorized` from the owner grant, and `waitingDevice` only when an installed
  * capability has no live device. */
 private async capabilityProjections(deviceId?:string):Promise<DeviceCapabilityProjection[]>{
  const providers=await this.deviceProviders(),declarations=(await this.declarations()).filter(value=>deviceId===undefined||value.deviceId===deviceId);
  const grants=await asyncMap((await this.grants()).filter(value=>!('executionLocation' in value.target)&&(deviceId===undefined||value.target.deviceId===deviceId)),async value=>({...value,available:await this.available(value)}));
  const identities=new Map<string,{id:string;version:number}>();
  for(const value of [calendarManageCapability,...providers.map(provider=>provider.capability),...declarations.map(value=>value.capability),...grants.map(grant=>grant.capability)])identities.set(value.id+'@'+value.version,{id:value.id,version:value.version});
  return await asyncMap([...identities.values()].sort((a,b)=>a.id.localeCompare(b.id)||a.version-b.version),async value=>projectDeviceCapability({
    ...value,installed:providers.some(provider=>provider.capability.id===value.id&&provider.capability.version===value.version),
    declarations:declarations.filter(declaration=>declaration.capability.id===value.id&&declaration.capability.version===value.version),
    grants:await asyncMap(grants,async grant=>({state:grant.state,authorized:await this.scopeValid(grant),target:{deviceId:(grant.target as {deviceId:string}).deviceId}})),
  }));
 }
 async deviceProjection(deviceId:string){return (await this.capabilityProjections(deviceId)).find(value=>value.id===calendarManageCapability.id&&value.version===calendarManageCapability.version)??null;}
 async inventory(){
  const grants=await asyncMap((await this.grants()),async grant=>({...grant,available:await this.available(grant)}));
  return {providers:await this.providers(),grants,sources:await this.inputs.catalog(),capabilities:[calendarManageCapability],centralConnectors:await this.centralConnectors(),executionEnabled:grants.some(grant=>grant.available),deviceCapabilities:await this.capabilityProjections(),declarations:await this.declarations(),drafts:(await this.records.list('draft'))};
 }
 async saveDraft(raw:unknown){const input=actionCapabilityDraftSchema.parse(raw);return await this.records.command('draft',input,async ()=>{
  const prior=await this.records.get('draft',input.id);if((prior?.revision??0)!==input.expectedRevision||prior?.state==='revoked')throw new StoreError('Capability draft changed; refresh before retrying',409);
  if('executionLocation' in input.target){
   const provider=await this.centralProvider(input.target);if(!provider||provider.capability.id!==input.capability.id||provider.capability.version!==input.capability.version)throw new StoreError('The Central connector declaration is unavailable or changed',409);
  }else{
   const target=input.target,declaration=await this.declaration(target.deviceId);if(!declaration?.connectionActive||!calendarCapabilityIdentitySchema.safeParse(declaration.capability).success||declaration.permission!=='granted'||declaration.revision!==target.declarationRevision||!declaration.calendars.some(item=>item.id===target.calendarId))throw new StoreError('The device calendar declaration is unavailable or changed',409);
  }
  for(const identity of input.inputs.sources)if(!await this.inputs.valid(identity))throw new StoreError('Action input source identity changed',409);
  const {operationId:_,expectedRevision:__,...fields}=input,at=new Date().toISOString(),value:ActionCapabilityDraft={...fields,revision:input.expectedRevision+1,state:'draft',executionEnabled:false,createdAt:prior?.createdAt??at,updatedAt:at};
  await this.records.save('draft',input.id,value);return value;
 });}
 async revokeDraft(id:string,raw:unknown){const input=actionCapabilityCommandSchema.parse(raw);return await this.records.command('revoke:'+id,input,async ()=>{
  const prior=await this.records.get('draft',id);if(!prior)throw new StoreError('Capability draft not found',404);if(prior.revision!==input.expectedRevision)throw new StoreError('Capability draft changed; refresh before retrying',409);
  const value={...prior,revision:prior.revision+1,state:'revoked' as const,updatedAt:new Date().toISOString()};await this.records.save('draft',id,value);return value;
 });}
 async grant(id:string){return await this.records.get('grant',id);}
 async grants():Promise<ActionGrant[]>{return (await this.records.list('grant'));}
 private async pluginAvailable(identity:ActionPluginIdentity){return (await this.providers()).some(provider=>isDeepStrictEqual(provider.identity,identity));}
 private async centralScopeValid(grant:ActionGrant){const provider=await this.centralProvider({executionLocation:'central-connector',packageId:grant.plugin.packageId,instanceId:grant.plugin.instanceId,instanceRevision:grant.plugin.instanceRevision,capabilityId:grant.capability.id,capabilityVersion:grant.capability.version,...(grant.target.calendarId?{calendarId:grant.target.calendarId}:{})});return !!provider&&isDeepStrictEqual(provider.identity,grant.plugin)&&provider.capability.id===grant.capability.id&&provider.capability.version===grant.capability.version;}
 /** Owner authorization remains scoped even while the target device is offline
  * or its OS grant is withdrawn; live availability is a separate check. */
 private async scopeValid(grant:ActionGrant){
  if(grant.state!=='active'||!await this.pluginAvailable(grant.plugin))return false;
  if('executionLocation' in grant.target){
   if(!await this.centralScopeValid(grant))return false;
  }else{
   if(!calendarCapabilityIdentitySchema.safeParse(grant.capability).success)return false;
   const target=grant.target,declaration=await this.declaration(target.deviceId);
   if(!declaration||!calendarCapabilityIdentitySchema.safeParse(declaration.capability).success||declaration.connectionId!==grant.connectionId||declaration.revision!==target.declarationRevision||!declaration.calendars.some(calendar=>calendar.id===target.calendarId))return false;
  }
  return await asyncEvery(grant.inputs.sources,async identity=>await this.inputs.valid(identity));
 }
 async available(grant:ActionGrant){
  if(!await this.eligible(grant))return false;
  // Provider and evidence checks can yield to an owner withdrawal. Only the
  // same live grant can authorize delivery or a claim after those reads.
  const current=await this.grant(grant.id);
  return current?.state==='active'&&current.revision===grant.revision;
 }
 private async eligible(grant:ActionGrant){
  if(!await this.scopeValid(grant))return false;
  if('executionLocation' in grant.target)return true;
  const declaration=await this.declaration(grant.target.deviceId);
  return Boolean(declaration?.connectionActive&&declaration.permission==='granted');
 }
 async authorize(raw:unknown){const input=actionGrantCommandSchema.parse(raw);return await this.records.command('grant',input,async ()=>{
  const previous=await this.grant(input.id);if((previous?.revision??0)!==input.expectedRevision||previous?.state==='revoked')throw new StoreError('Action grant changed; refresh before authorizing',409);
  const draft=await this.records.get('draft',input.draftId);
  if(!draft||!actionPluginCapabilityIdentitySchema.safeParse(draft.capability).success||draft.state!=='draft'||draft.revision!==input.draftRevision)throw new StoreError('Action scope draft changed; review it again',409);
  let connectionId='';
  if('executionLocation' in draft.target){
   const provider=await this.centralProvider(draft.target);
   if(!provider||!isDeepStrictEqual(provider.identity,input.plugin)||provider.capability.id!==draft.capability.id||provider.capability.version!==draft.capability.version)throw new StoreError('Central connector scope changed; review before authorizing',409);
   if(draft.capability.id==='message.send'?input.acknowledgeMessageSends!==true:input.acknowledgeCalendarWrites!==true)throw new StoreError('Acknowledge this action write scope before authorizing',400);
  }else{
   if(!calendarCapabilityIdentitySchema.safeParse(draft.capability).success||input.acknowledgeCalendarWrites!==true)throw new StoreError('Action scope draft changed; review it again',409);
   connectionId=(await this.declaration(draft.target.deviceId))?.connectionId??'';
  }
  const at=new Date().toISOString();
  const value:ActionGrant={...draft,id:input.id,draftId:draft.id,draftRevision:draft.revision,revision:input.expectedRevision+1,plugin:input.plugin,connectionId,inputCursor:await this.store.changeCursor(),state:'active',executionEnabled:true,createdAt:previous?.createdAt??at,updatedAt:at};
  if(!await this.eligible(value))throw new StoreError('Plugin, device declaration, or source scope changed; review before authorizing',409);
  await this.records.save('grant',value.id,value);return value;
 });}
 async revokeGrant(id:string,raw:unknown){const input=actionCapabilityCommandSchema.parse(raw);return await this.records.command('revoke-grant:'+id,input,async ()=>{
  const previous=await this.grant(id);if(!previous)throw new StoreError('Action grant not found',404);if(previous.revision!==input.expectedRevision)throw new StoreError('Action grant changed; refresh before revoking',409);
  const value={...previous,revision:previous.revision+1,state:'revoked' as const,executionEnabled:false,updatedAt:new Date().toISOString()};
  await this.records.save('grant',id,value);return value;
 });}

}
