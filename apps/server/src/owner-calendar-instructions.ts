import {asyncFlatMap,asyncFilter} from './async-collections.js';
import {lockEvidence} from './pg-evidence.js';
import {randomUUID} from 'node:crypto';
import {calendarEventSchema,currentCalendarProposalSchema,type ActionConnectorChoice,type ActionPluginProvider,type CentralConnectorActionTarget,type ActionProposal,type CurrentActionReference,type CurrentCalendarProposal} from '@mote/shared';
import type {QueryInput} from '@mote/agent';
import type {Actions} from './actions.js';
import type {ConversationRepository} from './plugins/central-contracts.js';
import {currentInstructionHash} from './assistant-current-instruction.js';
import {canonicalRecipeJson} from './recipe-contract.js';
import {parseStoredJson} from './private-storage.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';

type History=NonNullable<QueryInput['historyContext']>;
type OfferedTarget={id:string;choice:ActionConnectorChoice;identity:ActionPluginProvider['identity'];change?:{kind:'calendar.update'|'calendar.cancel';original:NonNullable<ActionProposal['related']>}};
type OwnerMessage=Awaited<ReturnType<OwnerCalendarAuthority['conversations']['message']>>;
type OwnerReceipt={
 messageId:string;conversationId:string;inputHash:string;actionId:string;
 targets:OfferedTarget[];sourceIds?:string[];
 phase:'offered'|'proposed'|'accepted';
 proposal?:CurrentCalendarProposal;payloadHash?:string;runId?:string;operationId?:string;
 history?:History;
};
export type OwnerCalendarAuthority={
 conversations:Pick<ConversationRepository,'message'|'page'|'historyContext'>;
 assertContext:(input:QueryInput)=>void|Promise<void>;
};
export interface OwnerCalendarPort {
 offerOwnerCalendar(messageId:string,sourceIds?:readonly string[]):Promise<NonNullable<QueryInput['ownerActionTargets']>>;
 proposeOwnerCalendar(messageId:string,proposal:CurrentCalendarProposal,runId:string):Promise<CurrentActionReference>;
 acceptOwnerCalendar(messageId:string,reference:CurrentActionReference,runId:string):Promise<CurrentActionReference>;
 wakeOwnerCalendar(id:string):void;
}
const key=(id:string)=>'owner-calendar:'+id;
const payloadHash=(action:Pick<ActionProposal,'kind'|'event'|'target'|'related'>)=>sha256(canonicalRecipeJson({kind:action.kind,event:action.event,target:action.target,...(action.related?{related:action.related}:{})}));

/** One current owner message can authorize one exact existing Action. Offers
 * and semantic proposals are private preparation, never executable grants. */
export class OwnerCalendarInstructions {
 constructor(private store:Store,private actions:Actions,private authority:OwnerCalendarAuthority,private targetIdentity:(target:CentralConnectorActionTarget)=>ActionPluginProvider['identity']|undefined|Promise<ActionPluginProvider['identity']|undefined>){}
 private async read(messageId:string){const row=await this.store.db.get('SELECT json::text AS json FROM action_meta WHERE key=$1',[key(messageId)]);return row?parseStoredJson<OwnerReceipt>(JSON.parse(String(row.json)).private):undefined;}
 private async save(receipt:OwnerReceipt){await this.store.db.run('INSERT INTO action_meta VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET json=excluded.json',[key(receipt.messageId),JSON.stringify({private:JSON.stringify(receipt)})]);}
 private async atomic<T>(work:()=>Promise<T>){
  return await this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['actions:proposals']);
   return await work();
  });
 }
 private async message(receipt:OwnerReceipt){
  const message=await this.authority.conversations.message(receipt.messageId);
  if(message.conversationId!==receipt.conversationId||currentInstructionHash(message)!==receipt.inputHash||message.attachments?.length||message.evidenceDeleted||message.evidenceStale||message.evidenceUnavailable||message.supersededBy?.length||message.amendedBy?.length)throw new StoreError('Current owner action input is no longer available',409);
  return message;
 }
 private originalSnapshot(action:ActionProposal):NonNullable<ActionProposal['related']>{return {actionId:action.id,version:action.version,status:action.status,event:structuredClone(action.event),target:action.target,externalId:action.externalId,operationId:action.nativeOperationId};}
 private async originalCurrent(action:ActionProposal,message:OwnerMessage){
  if(action.kind!=='calendar.create'||action.status!=='succeeded'||action.resolution||action.evidence.length||!action.externalId||!action.nativeOperationId||action.ownerInstruction?.conversationId!==message.conversationId)return false;
  const receipt=await this.read(action.ownerInstruction.messageId);if(!receipt||receipt.actionId!==action.id)return false;
  const original=await this.message(receipt);if(canonicalRecipeJson(original.scope)!==canonicalRecipeJson(message.scope))return false;
  await this.assertAccepted(receipt);return true;
 }
 private async targets(message:OwnerMessage){
  const targets=await asyncFlatMap((await this.actions.connectorTargets()).filter(choice=>choice.capability.id==='calendar.manage'&&choice.capability.version===1).slice(0,20),async choice=>{const identity=await this.targetIdentity(choice.target);return identity?[{id:randomUUID(),choice:structuredClone(choice),identity:structuredClone(identity)}] as OfferedTarget[]:[];});
  if(!targets.length)return targets;
  // Read current-owner metadata only. Actions.list validates archived proof;
  // offering these private events must not open any original evidence reader.
  const rows=await this.store.db.all("SELECT p.json::text AS json FROM action_proposals p WHERE p.json->>'kind'='calendar.create' AND p.json->>'status'='succeeded' AND p.json#>>'{ownerInstruction,conversationId}'=$1 AND p.json->>'resolution' IS NULL AND jsonb_array_length(p.json->'evidence')=0 AND NOT EXISTS(SELECT 1 FROM action_proposals c WHERE c.json#>>'{related,actionId}'=p.id AND c.json->>'status' IN ('approved','executing','uncertain')) ORDER BY p.proposal_seq DESC LIMIT 200",[message.conversationId]);
  // Keep the existing Actions catalog's eight-item / 24 KB model context bound.
  let count=0,bytes=0;
  for(const row of rows){
   if(count>=8)break;const action=JSON.parse(String(row.json)) as ActionProposal;
   try{
    if(!await this.originalCurrent(action,message))continue;
    const target=targets.find(target=>!target.change&&canonicalRecipeJson(target.choice.target)===canonicalRecipeJson(action.target));if(!target)continue;
    calendarEventSchema.parse(action.event);
    for(const kind of ['calendar.update','calendar.cancel'] as const){
     if(count>=8)continue;
     const next:OfferedTarget={id:randomUUID(),choice:structuredClone(target.choice),identity:structuredClone(target.identity),change:{kind,original:this.originalSnapshot(action)}};
     const size=Buffer.byteLength(JSON.stringify(this.targetView(next)));if(bytes+size>24000)continue;
     targets.push(next);bytes+=size;count++;
    }
   }catch{/* A withdrawn original supplies neither text nor a change target. */}
  }
  return targets;
 }
 private targetView(target:OfferedTarget):NonNullable<QueryInput['ownerActionTargets']>[number]{return {id:target.id,name:target.change?target.choice.name+' · '+target.change.original.event.title:target.choice.name,kind:target.change?.kind??'calendar.create',...(target.change?{event:calendarEventSchema.parse(target.change.original.event)}:{})};}
 async offer(messageId:string,sourceIds?:readonly string[]){return await this.atomic(async ()=>{
  const message=await this.authority.conversations.message(messageId);if(message.status!=='running'||message.attachments?.length)throw new StoreError('A current owner message is required',409);
  let receipt=await this.read(messageId);
  if(!receipt){receipt={messageId,conversationId:message.conversationId,inputHash:currentInstructionHash(message),actionId:randomUUID(),phase:'offered',...(sourceIds?{sourceIds:[...sourceIds]}:{}),targets:await this.targets(message)};await this.save(receipt);}
  await this.message(receipt);
  // Reuse the original exact snapshot. A changed/re-enabled instance cannot
  // inherit its former opaque target or an accepted single-use authorization.
  return (await asyncFilter(receipt.targets,async target=>await this.targetCurrent(target,message))).map(target=>this.targetView(target));
 });}
 private async targetCurrent(target:OfferedTarget,message:OwnerMessage){
  const identity=await this.targetIdentity(target.choice.target);
  if(!identity||canonicalRecipeJson(identity)!==canonicalRecipeJson(target.identity)||!(await this.actions.connectorTargets()).some(current=>canonicalRecipeJson(current)===canonicalRecipeJson(target.choice)))return false;
  if(!target.change)return true;
  try{const row=await this.store.db.get('SELECT json::text AS json FROM action_proposals WHERE id=$1',[target.change.original.actionId]);if(!row)return false;const original=JSON.parse(String(row.json)) as ActionProposal;return await this.originalCurrent(original,message)&&canonicalRecipeJson(this.originalSnapshot(original))===canonicalRecipeJson(target.change.original);}catch{return false;}
 }
 async propose(messageId:string,raw:CurrentCalendarProposal,runId:string){return await this.atomic(async ()=>{
  const proposal=currentCalendarProposalSchema.parse(raw),receipt=await this.read(messageId);if(!receipt)throw new StoreError('Current owner calendar offer is missing',409);
  const message=await this.message(receipt),target=receipt.targets.find(value=>value.id===proposal.action.targetId);if(message.status!=='running'||!target||proposal.action.kind!==(target.change?.kind??'calendar.create')||!await this.targetCurrent(target,message))throw new StoreError('Current owner calendar target changed',409);
  if(proposal.action.kind==='calendar.cancel'&&canonicalRecipeJson(proposal.action.event)!==canonicalRecipeJson(target.change!.original.event))throw new StoreError('Cancellation must retain its original calendar event',409);
  const hash=payloadHash({kind:proposal.action.kind,event:proposal.action.event,target:target.choice.target,...(target.change?{related:target.change.original}:{})});
  if(receipt.payloadHash&&receipt.payloadHash!==hash)throw new StoreError('The owner message already selected a different Action payload',409);
  if(receipt.phase!=='accepted'){receipt.proposal=proposal;receipt.payloadHash=hash;receipt.runId=runId;receipt.phase='proposed';await this.save(receipt);}
  return {id:receipt.actionId,kind:proposal.action.kind};
 });}
 async accept(messageId:string,reference:CurrentActionReference,runId:string){
  if(!this.store.db.inTransaction)throw new StoreError('Owner Action acceptance requires the query commit transaction',409);
  await this.store.db.transaction(async tx=>await lockEvidence(tx,['actions:proposals']));
  const receipt=await this.read(messageId);if(!receipt||receipt.actionId!==reference.id||!receipt.proposal||reference.kind!==receipt.proposal.action.kind||receipt.runId!==runId)throw new StoreError('Current owner Action proposal changed',409);
  const message=await this.message(receipt);if(message.status!=='completed'||message.result?.runId!==runId||message.result.currentAction?.id!==reference.id)throw new StoreError('Owner Action requires its accepted current message',409);
  if(receipt.phase==='accepted')return reference;
  const target=receipt.targets.find(value=>value.id===receipt.proposal!.action.targetId);if(!target||!await this.targetCurrent(target,message))throw new StoreError('Current owner calendar target changed',409);
  // Pin this turn through the owner's canonical visible projection, which
  // omits private routing/control fields and retains inherited Memory/raw roles.
  const conversation=await this.authority.conversations.page(message.conversationId,{anchor:message.id,limit:1}),turn=conversation.turns.find(value=>value.id===message.id);
  if(!turn||turn.evidenceDeleted||turn.evidenceStale||turn.evidenceUnavailable)throw new StoreError('Current owner Action context changed',409);
  receipt.history=this.authority.conversations.historyContext(conversation,[turn]);
  receipt.phase='accepted';await this.save(receipt);await this.assertAccepted(receipt);
  const action=await this.actions.proposeCurrentCalendar(receipt.actionId,receipt.proposal.action.event,target.choice.target,{conversationId:message.conversationId,messageId},target.change);
  const confirmed=await this.actions.confirm(action.id,{version:action.version,event:action.event,target:action.target});receipt.operationId=confirmed.operationId;await this.save(receipt);return reference;
 }
 private async assertAccepted(receipt:OwnerReceipt){
  const message=await this.message(receipt);if(receipt.phase!=='accepted'||message.status!=='completed'||!receipt.history||!message.result||message.result.runId!==receipt.runId||message.result.currentAction?.id!==receipt.actionId)throw new StoreError('Owner Action authorization is unavailable',409);
  await this.authority.assertContext({question:'',executionLane:'interactive',historyContext:receipt.history,contextEvidenceDependencies:receipt.history.evidenceDependencies,contextSourceContextDependencies:message.result.sourceContextDependencies,...(receipt.sourceIds?{sourceIds:receipt.sourceIds}:{})} as QueryInput);
 }
 async current(action:ActionProposal){
  if(!action.ownerInstruction)return false;
  try{const receipt=await this.read(action.ownerInstruction.messageId);if(!receipt||receipt.actionId!==action.id||receipt.conversationId!==action.ownerInstruction.conversationId||receipt.proposal?.action.kind!==action.kind||action.evidence.length||payloadHash(action)!==receipt.payloadHash||receipt.operationId&&receipt.operationId!==action.operationId)return false;
   await this.assertAccepted(receipt);const target=receipt.targets.find(value=>value.id===receipt.proposal!.action.targetId);return Boolean(target&&await this.targetCurrent(target,await this.message(receipt)));
  }catch{return false;}
 }
 async accepted(id:string){const row=await this.store.db.get('SELECT json::text AS json FROM action_proposals WHERE id=$1',[id]);if(!row)return false;const action=JSON.parse(String(row.json)) as ActionProposal;return action.status==='approved'&&await this.current(action);}
}
