import {asyncEvery,asyncSome,asyncFilter,asyncFlatMap} from './async-collections.js';
import {lockEvidence} from './pg-evidence.js';
import {calendarEventSchema,calendarExpired,isCentralConnectorActionTarget,type ActionConnectorChoice,type ActionGrant,type ActionProposal,type ActionProposalTarget,type CentralConnectorActionTarget,type ConnectorActionExecution,type ConnectorActionReceipt} from '@mote/shared';
import {EvidenceStore as Store,StoreError} from './evidence-store.js';
import type {Actions} from './actions.js';
import type {ActionCapabilities} from './plugins/action-capabilities.js';
import type {Connections,ConnectionCredential} from './connections.js';

type ConnectorDispatch=(input:{target:CentralConnectorActionTarget;request:ConnectorActionExecution})=>Promise<ConnectorActionReceipt>;

/** Central dispatches only validated proposals; models cannot create grants or choose authority. */
export class ManagedCalendar {
 private cursor=0;
 constructor(private store:Store,private actions:Actions,private capabilities:ActionCapabilities,private connections:Connections,private connectorAction?:ConnectorDispatch){}
 private sameTarget(a:ActionProposalTarget,b:ActionProposalTarget){
  if(isCentralConnectorActionTarget(a)||isCentralConnectorActionTarget(b))return isCentralConnectorActionTarget(a)&&isCentralConnectorActionTarget(b)&&a.packageId===b.packageId&&a.instanceId===b.instanceId&&a.instanceRevision===b.instanceRevision&&a.capabilityId===b.capabilityId&&a.capabilityVersion===b.capabilityVersion&&a.calendarId===b.calendarId;
  return a.deviceId===b.deviceId&&a.calendarId===b.calendarId;
 }
 private grantTarget(grant:ActionGrant):ActionProposalTarget{
  if('executionLocation' in grant.target)return {executionLocation:'central-connector',packageId:grant.plugin.packageId,instanceId:grant.plugin.instanceId,instanceRevision:grant.plugin.instanceRevision,capabilityId:grant.capability.id,capabilityVersion:grant.capability.version,...(grant.target.calendarId?{calendarId:grant.target.calendarId}:{})};
  return {deviceId:grant.target.deviceId,calendarId:grant.target.calendarId};
 }
 /** A grant matches only its declared calendar action kinds and its one exact
   * target. A message.send grant is never eligible for automatic execution. */
 private async matches(grant:ActionGrant,action:ActionProposal,records:Awaited<ReturnType<Actions['read']>>){
  if(grant.capability.id!=='calendar.manage'||!['calendar.create','calendar.update','calendar.cancel','calendar.complete'].includes(action.kind))return false;
  const target=this.grantTarget(grant),proposalTargets=[action.target,action.related?.target].filter((value):value is ActionProposalTarget=>Boolean(value));
  if(proposalTargets.some(value=>!this.sameTarget(value,target)))return false;
  return records.length>0&&await asyncEvery(records,async record=>await this.capabilities.inputs.allows(grant,record));
 }
 /** Assistant proposals require a current grant for their exact destination
  * and all task dependencies. This never authorizes an individual message. */
 async proposalGranted(kind:ActionProposal['kind'],target:ActionProposalTarget,records:Awaited<ReturnType<Actions['read']>>){
  const capability=kind==='message.send'?'message.send':'calendar.manage';
  return records.length>0&&await asyncSome((await this.capabilities.grants()),async grant=>grant.capability.id===capability&&
   await this.capabilities.available(grant)&&this.sameTarget(this.grantTarget(grant),target)&&
   await asyncEvery(records,async record=>await this.actions.current(record.id)&&await this.capabilities.inputs.allows(grant,record)));
 }
 async tick(){
  const grants=await asyncFilter((await this.capabilities.grants()),async grant=>await this.capabilities.available(grant));
  if(grants.length){
   const rows=await this.store.db.all("SELECT proposal_seq AS rowid,id FROM action_proposals WHERE proposal_seq>$1 AND json->>'status'='proposed' ORDER BY proposal_seq LIMIT 50",[this.cursor]);
   for(const row of rows){this.cursor=Number(row.rowid);const action=await this.actions.get(String(row.id));
    if(action.status!=='proposed'||action.managed||action.resolution||action.uncertainty)continue;
    if(['calendar.create','calendar.update'].includes(action.kind)&&(!calendarEventSchema.safeParse(action.event).success||calendarExpired(action.event)))continue;
    if(action.kind!=='calendar.create'&&!action.related)continue;
    // Any fixed proposal or native relation retains its original destination.
    // Unexported proposals may be resolved locally; this never assigns them a device.
    if(action.related?.externalId&&!action.related.target)continue;
    const records=await this.actions.read(action.evidence.map(item=>item.id));if(records.length!==action.evidence.length||!records.length)continue;
    const matching=await asyncFilter(grants,async grant=>await this.matches(grant,action,records));
    // Overlapping grants never silently choose a different plugin or destination.
    if(matching.length!==1)continue;
    const grant=matching[0];
    if('executionLocation' in grant.target){
     // v1 message sends are always individually confirmed by the owner.
     if(grant.capability.id!=='calendar.manage')continue;
     await this.dispatchAutomatic(action,grant);
    }else{
     try{
      await this.admit(action,grant,action.related?action.related.target:this.grantTarget(grant),'waiting_device');
     }catch(error){if(!(error instanceof StoreError&&[400,403,404,409].includes(error.statusCode)))throw error;}
    }
   }
   if(rows.length<50)this.cursor=0;
  }
  // Owner-confirmed Central actions have no device claim step. The host records
  // the operation before dispatch and never retries an already claimed one.
  await this.dispatchApproved();
 }
 private async admit(action:ActionProposal,grant:ActionGrant,target:ActionProposalTarget|undefined,state:'waiting_device'|'executing'){
  return await this.atomic(async()=>{
   const current=await this.actions.get(action.id);
   if(current.status!=='proposed'||current.version!==action.version)throw new StoreError('Action changed',409);
   const records=await this.actions.read(current.evidence.map(item=>item.id));
   const matches:ActionGrant[]=[];
   for(const candidate of await this.capabilities.grants()){
    if(await this.capabilities.available(candidate)&&await this.matches(candidate,current,records))matches.push(candidate);
   }
   if(records.length!==current.evidence.length||matches.length!==1||matches[0].id!==grant.id||matches[0].revision!==grant.revision)
    throw new StoreError('Action authorization changed',409);
   const confirmed=await this.actions.confirm(action.id,{version:action.version,event:action.event,...(target?{target}:{})},true);
   return await this.actions.bindManaged(action.id,{grantId:grant.id,grantRevision:grant.revision,connectionId:grant.connectionId,
     state:confirmed.status==='succeeded'?'succeeded':state});
  });
 }
 private async dispatchAutomatic(action:ActionProposal,grant:ActionGrant){
  const target=this.grantTarget(grant);if(!isCentralConnectorActionTarget(target)||!this.connectorAction)return;
  let confirmed:ActionProposal;
  try{confirmed=await this.admit(action,grant,target,'executing');}
  catch(error){if(!(error instanceof StoreError&&[400,403,404,409].includes(error.statusCode)))throw error;return;}
  if(confirmed.status==='approved')await this.dispatch(confirmed);
 }
 private async dispatchApproved(){
  for(const row of await this.store.db.all("SELECT id FROM action_proposals WHERE json->>'status'='approved' AND json#>>'{target,executionLocation}'='central-connector' ORDER BY proposal_seq LIMIT 20") as {id:string}[]){
   await this.dispatchApprovedAction(row.id);
  }
 }
 async dispatchApprovedAction(id:string){
  const action=await this.actions.get(id);
  if(action.status==='approved')await this.dispatch(action);
 }
 private async dispatch(action:ActionProposal){
  const target=action.target,operationId=action.operationId;
  if(!target||!isCentralConnectorActionTarget(target)||!operationId||!this.connectorAction)return;
  if(this.store.db.inTransaction)throw new StoreError('Connector execution requires a committed claim',409);
  const choice:ActionConnectorChoice|undefined=(await this.capabilities.centralConnectors()).find(value=>this.sameTarget(value.target,target));
  if(!choice)return;
  let claimed:ActionProposal|undefined;
  try{
   claimed=await this.atomic(async()=>{
    const current=await this.actions.get(action.id);
    if(current.status!=='approved'||current.operationId!==operationId||!current.target||!this.sameTarget(current.target,target))return;
    if(current.kind==='message.send'&&!await this.capabilities.messageSendGranted(target))return;
    if(current.managed){
     const grant=await this.capabilities.grant(current.managed.grantId);
     const records=await this.actions.read(current.evidence.map(item=>item.id));
     if(!grant||grant.revision!==current.managed.grantRevision||!await this.capabilities.available(grant)||
       records.length!==current.evidence.length||!await this.matches(grant,current,records))return;
    }
    const claim=await this.actions.connectorClaim(action.id,operationId);
    if(claim.mutationAllowed)return claim;
   });
  }catch(error){if(error instanceof StoreError&&[403,404,409].includes(error.statusCode))return;throw error;}
  if(!claimed)return;
  const complete=async (status:'succeeded'|'uncertain',externalId?:string)=>await this.atomic(async()=>{
   const saved=await this.actions.connectorReceipt(action.id,operationId,{operationId,status,externalId});
   if(saved.managed)await this.actions.bindManaged(action.id,{...saved.managed,state:status});
  });
  try{
   const externalId=claimed.related?.externalId??claimed.externalId;
   const receipt=await this.connectorAction({target,request:{capability:choice.capability,operationId,input:{
    kind:claimed.kind,event:claimed.event,target,...(claimed.message?{message:claimed.message}:{}),
    actionId:claimed.id,...(externalId?{externalId}:{})}}});
   if(receipt.status==='succeeded'&&receipt.externalId)await complete('succeeded',receipt.externalId);
   else await complete('uncertain');
  }catch{
   await complete('uncertain');
  }
 }
 private async own(id:string,credential:ConnectionCredential){
  this.connections.assertActive(credential);const action=await this.actions.get(id);
  if(!action.managed||action.managed.connectionId!==credential.id||!action.target||isCentralConnectorActionTarget(action.target)||action.target.deviceId!==credential.deviceId)throw new StoreError('Managed action belongs to another connection',403);
  return action;
 }
 private async authorized(action:ActionProposal){
  const meta=action.managed!,grant=await this.capabilities.grant(meta.grantId),records=await this.actions.read(action.evidence.map(item=>item.id)),target=action.target,related=action.related?.target;
  if(!grant||grant.revision!==meta.grantRevision||!await this.capabilities.available(grant)||!target||isCentralConnectorActionTarget(target)||'executionLocation' in grant.target)return false;
  if(target.deviceId!==grant.target.deviceId||target.calendarId!==grant.target.calendarId)return false;
  if(related&&(isCentralConnectorActionTarget(related)||related.deviceId!==grant.target.deviceId||related.calendarId!==grant.target.calendarId))return false;
  return records.length>0&&records.length===action.evidence.length&&await asyncEvery(records,async record=>await this.actions.current(record.id)&&await this.capabilities.inputs.allows(grant,record));
 }
 private async atomic<T>(work:()=>Promise<T>){
  return await this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['actions:proposals']);
   return await work();
  });
 }
 manualReviewAllowed(credential:ConnectionCredential){return this.connections.isOwner(credential);}
 async deliveries(credential:ConnectionCredential){
  this.connections.assertActive(credential);await this.tick();this.connections.assertActive(credential);
  return await asyncFlatMap((await this.store.db.all("SELECT id FROM action_proposals WHERE json#>>'{managed,connectionId}'=$1 AND json->>'status' IN ('approved','executing','uncertain') ORDER BY proposal_seq LIMIT 50",[credential.id])),async row=>{
   const action=await this.own(String(row.id),credential);if(action.status==='approved'&&!await this.authorized(action))return [];
   // In-flight metadata permits a retained receipt to reach Central after grant withdrawal.
   return [{id:action.id,operationId:action.operationId,state:action.managed!.state}];
  });
 }
 async claim(id:string,credential:ConnectionCredential){return await this.atomic(async ()=>{
  const action=await this.own(id,credential);
  if(!await this.authorized(action)||action.managed!.state==='cancelled'||action.managed!.state==='cancel_requested')throw new StoreError('Action execution authorization is unavailable; only retained receipts may be sent',403);
  const claimed=await this.actions.claim(id,credential.deviceId!,true);
  await this.actions.bindManaged(id,{...action.managed!,state:claimed.status==='succeeded'?'succeeded':'executing'});
  return {...claimed,managed:{...action.managed!,state:claimed.status==='succeeded'?'succeeded':'executing'},evidence:[],uncertainty:''};
 });}
 async receipt(id:string,credential:ConnectionCredential,raw:unknown){return await this.atomic(async ()=>{
  const action=await this.own(id,credential),result=await this.actions.receipt(id,credential.deviceId!,raw,true);
  const state=result.status==='succeeded'?'succeeded':action.managed!.state==='cancel_requested'?'cancel_requested':'uncertain';
  const updated=await this.actions.bindManaged(id,{...action.managed!,state});return {id:updated.id,status:updated.status,managed:updated.managed,operationId:updated.operationId,externalId:updated.externalId};
 });}
 async cancel(id:string,version:number){return await this.actions.cancelManaged(id,version);}
}
