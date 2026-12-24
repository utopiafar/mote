import {asyncSome,asyncMap,asyncEvery} from '../async-collections.js';
import {ACTIONS_REVISION,bumpProjectionRevision} from '../projection-revisions.js';
import {lockEvidence} from '../pg-evidence.js';
import {isDeepStrictEqual} from 'node:util';
import {ActionInputScope} from '../action-input-scope.js';
import {actionGrantCommandSchema,type ActionConnectorChoice,type ActionGrant,type ActionPluginProvider,type ActionPluginIdentity,type CentralConnectorActionTarget} from '@mote/shared';
import {actionCapabilityCommandSchema,actionCapabilityDraftSchema,actionDeviceDeclarationSchema,actionPluginCapabilityIdentitySchema,actionPluginCapabilitySchema,calendarManageCapability,calendarCapabilityIdentitySchema,projectDeviceCapability,type ActionCapabilityDraft,type ActionDeviceCapability,type DeviceCapabilityProjection} from '@mote/shared';
import {StoreError,sha256} from '../evidence-store.js';
import type {SourceStore} from '../sources.js';
import type {Connections,ConnectionCredential} from '../connections.js';

/** Owner control plane; installing a plugin or saving a draft never authorizes execution. */
export class ActionCapabilities {
 readonly inputs:ActionInputScope;
 constructor(private store:ConstructorParameters<typeof ActionInputScope>[0],private sources:SourceStore,private connections:Connections,private providers:()=>ActionPluginProvider[]|Promise<ActionPluginProvider[]>=()=>[]){this.inputs=new ActionInputScope(store,sources);}
 private active(connectionId:string){return this.connections.inventory().items.some(item=>item.id===connectionId&&!item.revokedAt&&(!item.expiresAt||Date.parse(item.expiresAt)>Date.now()));}
 private kindKey(table:'action_device_capabilities'|'action_capability_drafts'|'action_capability_grants'){return table==='action_device_capabilities'?{kind:'action_dev_cap',prefix:'adc:'}:table==='action_capability_drafts'?{kind:'action_cap_draft',prefix:'acd:'}:{kind:'action_cap_grant',prefix:'acg:'};}
 private async read<T>(table:'action_device_capabilities'|'action_capability_drafts'|'action_capability_grants',key:string):Promise<T|undefined>{const {kind,prefix}=this.kindKey(table);const row=await this.store.db.get('SELECT metadata_json::text AS json FROM plugin_control_state WHERE id=$1 AND kind=$2',[prefix+key,kind]);return row?JSON.parse(String(row.json)):undefined;}
 private async upsertArtifact(table:'action_device_capabilities'|'action_capability_drafts'|'action_capability_grants',key:string,json:string){const {kind,prefix}=this.kindKey(table),now=new Date().toISOString();await this.store.db.run("INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,$3,'1','',$4,true,$5,$6) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at",[prefix+key,key,kind,json,now,now]);await bumpProjectionRevision(this.store.db,ACTIONS_REVISION);}
 private async command<T>(kind:string,input:{operationId:string;expectedRevision:number},work:()=>Promise<T>):Promise<T>{
  const db=this.store.db,fingerprint=sha256(JSON.stringify([kind,input]));
  return await db.transaction(async tx=>{
   await lockEvidence(tx,['actions:proposals']);
   const prior=await db.get("SELECT revision AS fingerprint,content_text AS receipt FROM plugin_control_state WHERE id=$1 AND kind='action_cap_cmd'",['acc:'+input.operationId]);
   if(prior){if(prior.fingerprint!==fingerprint)throw new StoreError('Capability operation identity conflicts with its original request',409);return JSON.parse(String(prior.receipt)) as T;}
   if(input.expectedRevision===Number.MAX_SAFE_INTEGER)throw new StoreError('Capability revision is exhausted',503);
   const result=await work(),receipt=JSON.stringify(result),now=new Date().toISOString();
   await db.run("INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'action_cap_cmd',$3,$4,'{}',true,$5,$6)",['acc:'+input.operationId,input.operationId,fingerprint,receipt,now,now]);return result;
  });
 }
 async declare(raw:unknown,credential:ConnectionCredential){const input=actionDeviceDeclarationSchema.parse(raw);this.connections.assertOwnDevice(credential,input);
  if(!['collector','owner'].includes(credential.scope)||!credential.deviceId)throw new StoreError('A paired device must declare its own capabilities',403);
  return await this.command('declare:'+credential.id,input,async ()=>{this.connections.assertActive(credential);const prior=await this.read<ActionDeviceCapability>('action_device_capabilities',input.deviceId);
   if((prior?.revision??0)!==input.expectedRevision)throw new StoreError('Device capability declaration changed; refresh before retrying',409);
   const {operationId:_,expectedRevision:__,...fields}=input,value={...fields,revision:input.expectedRevision+1,connectionId:credential.id,declaredAt:new Date().toISOString(),connectionActive:true};
   const json=JSON.stringify(value);
   await this.upsertArtifact('action_device_capabilities',input.deviceId,json);return value;
  });
 }
 async declaration(deviceId:string){const value=await this.read<ActionDeviceCapability>('action_device_capabilities',deviceId);return value?{...value,connectionActive:this.active(value.connectionId)}:undefined;}
 async declarations():Promise<ActionDeviceCapability[]>{return (await this.store.db.all("SELECT metadata_json::text AS json FROM plugin_control_state WHERE kind='action_dev_cap' ORDER BY item_id")).map(row=>JSON.parse(String(row.json)) as ActionDeviceCapability).map(value=>({...value,connectionActive:this.active(value.connectionId)}));}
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
   grant.state==='active'&&grant.capability.id==='message.send'&&grant.capability.version===1&&await this.available(grant)&&
   'executionLocation' in grant.target&&grant.target.packageId===target.packageId&&grant.target.instanceId===target.instanceId&&
   grant.target.instanceRevision===target.instanceRevision&&grant.target.capabilityId===target.capabilityId&&grant.target.capabilityVersion===target.capabilityVersion);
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
  return {providers:await this.providers(),grants,sources:await this.inputs.catalog(),capabilities:[calendarManageCapability],centralConnectors:await this.centralConnectors(),executionEnabled:grants.some(grant=>grant.available),deviceCapabilities:await this.capabilityProjections(),declarations:await this.declarations(),drafts:(await this.store.db.all("SELECT metadata_json::text AS json FROM plugin_control_state WHERE kind='action_cap_draft' ORDER BY item_id")).map(row=>JSON.parse(String(row.json)) as ActionCapabilityDraft)};
 }
 async saveDraft(raw:unknown){const input=actionCapabilityDraftSchema.parse(raw);return await this.command('draft',input,async ()=>{
  const prior=await this.read<ActionCapabilityDraft>('action_capability_drafts',input.id);if((prior?.revision??0)!==input.expectedRevision||prior?.state==='revoked')throw new StoreError('Capability draft changed; refresh before retrying',409);
  if('executionLocation' in input.target){
   const provider=await this.centralProvider(input.target);if(!provider||provider.capability.id!==input.capability.id||provider.capability.version!==input.capability.version)throw new StoreError('The Central connector declaration is unavailable or changed',409);
  }else{
   const target=input.target,declaration=await this.declaration(target.deviceId);if(!declaration?.connectionActive||!calendarCapabilityIdentitySchema.safeParse(declaration.capability).success||declaration.permission!=='granted'||declaration.revision!==target.declarationRevision||!declaration.calendars.some(item=>item.id===target.calendarId))throw new StoreError('The device calendar declaration is unavailable or changed',409);
  }
  for(const identity of input.inputs.sources)if(!await this.inputs.valid(identity))throw new StoreError('Action input source identity changed',409);
  const {operationId:_,expectedRevision:__,...fields}=input,at=new Date().toISOString(),value:ActionCapabilityDraft={...fields,revision:input.expectedRevision+1,state:'draft',executionEnabled:false,createdAt:prior?.createdAt??at,updatedAt:at};
  const json=JSON.stringify(value);await this.upsertArtifact('action_capability_drafts',input.id,json);return value;
 });}
 async revokeDraft(id:string,raw:unknown){const input=actionCapabilityCommandSchema.parse(raw);return await this.command('revoke:'+id,input,async ()=>{
  const prior=await this.read<ActionCapabilityDraft>('action_capability_drafts',id);if(!prior)throw new StoreError('Capability draft not found',404);if(prior.revision!==input.expectedRevision)throw new StoreError('Capability draft changed; refresh before retrying',409);
  const value={...prior,revision:prior.revision+1,state:'revoked' as const,updatedAt:new Date().toISOString()};await this.upsertArtifact('action_capability_drafts',id,JSON.stringify(value));return value;
 });}
 async grant(id:string){return await this.read<ActionGrant>('action_capability_grants',id);}
 async grants():Promise<ActionGrant[]>{return (await this.store.db.all("SELECT metadata_json::text AS json FROM plugin_control_state WHERE kind='action_cap_grant' ORDER BY item_id")).map(row=>JSON.parse(String(row.json)));}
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
  if(!await this.scopeValid(grant))return false;
  if('executionLocation' in grant.target)return true;
  const declaration=await this.declaration(grant.target.deviceId);
  return Boolean(declaration?.connectionActive&&declaration.permission==='granted');
 }
 async authorize(raw:unknown){const input=actionGrantCommandSchema.parse(raw);return await this.command('grant',input,async ()=>{
  const previous=await this.grant(input.id);if((previous?.revision??0)!==input.expectedRevision||previous?.state==='revoked')throw new StoreError('Action grant changed; refresh before authorizing',409);
  const draft=await this.read<ActionCapabilityDraft>('action_capability_drafts',input.draftId);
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
  const value:ActionGrant={...draft,id:input.id,draftId:draft.id,draftRevision:draft.revision,revision:input.expectedRevision+1,plugin:input.plugin,connectionId,inputCursor:Number((await this.store.db.get('SELECT COALESCE(MAX(seq),0) seq FROM changes'))!.seq),state:'active',executionEnabled:true,createdAt:previous?.createdAt??at,updatedAt:at};
  if(!await this.available(value))throw new StoreError('Plugin, device declaration, or source scope changed; review before authorizing',409);
  const json=JSON.stringify(value);await this.upsertArtifact('action_capability_grants',value.id,json);return value;
 });}
 async revokeGrant(id:string,raw:unknown){const input=actionCapabilityCommandSchema.parse(raw);return await this.command('revoke-grant:'+id,input,async ()=>{
  const previous=await this.grant(id);if(!previous)throw new StoreError('Action grant not found',404);if(previous.revision!==input.expectedRevision)throw new StoreError('Action grant changed; refresh before revoking',409);
  const value={...previous,revision:previous.revision+1,state:'revoked' as const,executionEnabled:false,updatedAt:new Date().toISOString()};
  await this.upsertArtifact('action_capability_grants',id,JSON.stringify(value));return value;
 });}

}
