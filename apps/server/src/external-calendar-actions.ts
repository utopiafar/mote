import {lockEvidence} from './pg-evidence.js';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {calendarExpired,isCentralConnectorActionTarget,type ActionProposal,type CentralConnectorActionTarget,type ExternalCalendarOrigin} from '@mote/shared';
import type {Actions} from './actions.js';
import {ConnectionError,type Connections,type McpCalendarGrant} from './connections.js';
import {ConnectorError} from './connectors/types.js';
import type {EvidenceStore} from './evidence-store.js';
import {externalCalendarCreateSchema,type ExternalCalendarCreate,type ExternalCalendarReceipt} from './external-calendar-contract.js';
import {moteText} from './i18n.js';
import type {ActionCapabilities} from './plugins/action-capabilities.js';
import {parseStoredJson} from './private-storage.js';
import {recipeFingerprint} from './recipe-contract.js';

export interface ExternalCalendarAuthority {
  enabled:()=>boolean;
}
type Admission={
  actionId:string;
  inputHash:string;
  eventHash:string;
};
const receiptKey=({connectionId,requestId}:ExternalCalendarOrigin)=>`external-calendar:${connectionId}:${requestId}`;
const unavailable=()=>new ConnectorError('calendar_target_unavailable',409);
const conflict=()=>new ConnectorError('calendar_request_conflict',409);

/** The connection pins one writable target. Authorized MCP calendar requests
 * admit directly into the regular Actions queue with deterministic target,
 * expiration and idempotency checks. */
export class ExternalCalendarActions {
  private readonly stop=new AbortController();

  constructor(
    private readonly store:EvidenceStore,
    private readonly actions:Actions,
    private readonly capabilities:Pick<ActionCapabilities,'centralConnectors'|'resolveCentralTarget'>,
    private readonly connections:Connections,
    private readonly authority:ExternalCalendarAuthority,
    private readonly wake:(actionId:string)=>void,
  ){}

  async targets(){
    if(!this.authority.enabled())return [];
    return (await this.capabilities.centralConnectors()).filter(({target})=>Boolean(target.calendarId)&&target.capabilityId==='calendar.manage'&&target.capabilityVersion===1);
  }
  async mint(raw:unknown,assertOwner:()=>void){
    return await this.connections.mintMcpCalendar(raw,async target=>{
      assertOwner();
      if(!this.authority.enabled())throw new ConnectionError('mcp_disabled',409,moteText('在 mote.yaml 配置 connectors.mcpReadToken 并开启 connectors.mcpEnabled，再重启节点。'));
      const choice=(await this.targets()).find(choice=>isDeepStrictEqual(choice.target,target));
      const provider=choice&&await this.capabilities.resolveCentralTarget(target);
      assertOwner();
      if(!this.authority.enabled()||!choice||!provider)throw new ConnectionError('calendar_target_unavailable',409,moteText('目标连接器不可用，刷新后重试'));
      return {target,name:choice.name,identity:provider.identity};
    });
  }
  private grant(connectionId:string){
    if(!this.authority.enabled())throw new ConnectorError('mcp_disabled',503);
    try{
      const grant=this.connections.mcpCalendarGrant(connectionId);
      if(grant)return grant;
    }catch(error){
      if(!(error instanceof ConnectionError))throw error;
    }
    throw new ConnectorError('connection_revoked',401);
  }
  private async targetCurrent(grant:McpCalendarGrant){
    const provider=await this.capabilities.resolveCentralTarget(grant.target);
    return Boolean(provider&&isDeepStrictEqual(provider.identity,grant.identity));
  }
  async target(connectionId:string){
    const grant=this.grant(connectionId);
    const available=await this.targetCurrent(grant);
    this.grant(connectionId);
    return {calendarName:grant.name,available};
  }
  private async read(origin:ExternalCalendarOrigin){
    const row=await this.store.db.get('SELECT json::text AS json FROM action_meta WHERE key=$1',[receiptKey(origin)]);
    return row?parseStoredJson<Admission>(JSON.parse(String(row.json)).private):undefined;
  }
  private async present(origin:ExternalCalendarOrigin,record:Admission):Promise<ExternalCalendarReceipt>{
    const action=await this.actions.get(record.actionId);
    if(action.kind!=='calendar.create'||!isDeepStrictEqual(action.externalCalendar,origin)||!action.operationId)throw new ConnectorError('calendar_receipt_unavailable',409);
    this.grant(origin.connectionId);
    return {
      requestId:origin.requestId,actionId:action.id,operationId:action.operationId,status:action.status,
      ...(action.status==='succeeded'&&action.externalId?{externalId:action.externalId}:{}),
    };
  }
  async receipt(connectionId:string,requestId:string){
    this.grant(connectionId);
    const origin={connectionId,requestId},record=await this.read(origin);
    if(!record)throw new ConnectorError('calendar_receipt_not_found',404);
    return await this.present(origin,record);
  }
  async create(connectionId:string,raw:ExternalCalendarCreate,signal:AbortSignal){
    const {requestId,instruction,event}=externalCalendarCreateSchema.parse(raw);
    const origin={connectionId,requestId},inputHash=recipeFingerprint({instruction,event});
    const currentSignal=AbortSignal.any([signal,this.stop.signal]);
    currentSignal.throwIfAborted();
    const grant=this.grant(connectionId),prior=await this.read(origin);
    if(prior){
      if(prior.inputHash!==inputHash)throw conflict();
      return await this.present(origin,prior);
    }
    if(!await this.targetCurrent(grant)||calendarExpired(event))throw unavailable();
    return await this.accept(origin,{actionId:randomUUID(),inputHash,eventHash:recipeFingerprint(event)},event,grant,currentSignal);
  }
  private async accept(origin:ExternalCalendarOrigin,record:Admission,event:ExternalCalendarCreate['event'],grant:McpCalendarGrant,signal:AbortSignal){
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['actions:proposals']);
      signal.throwIfAborted();
      const prior=await this.read(origin);
      if(prior){
        if(prior.inputHash!==record.inputHash)throw conflict();
        const receipt=await this.present(origin,prior);
        return receipt;
      }
      if(!isDeepStrictEqual(grant,this.grant(origin.connectionId))||!await this.targetCurrent(grant)||calendarExpired(event))throw unavailable();
      await db.run('INSERT INTO action_meta VALUES($1,$2)',[receiptKey(origin),JSON.stringify({private:JSON.stringify(record)})]);
      const action=await this.actions.proposeExternalCalendar(record.actionId,event,grant.target,origin);
      await this.actions.confirm(action.id,{version:action.version,event:action.event,target:action.target});
      const receipt=await this.present(origin,record);
      signal.throwIfAborted();
      if(!isDeepStrictEqual(grant,this.grant(origin.connectionId))||!await this.targetCurrent(grant))throw unavailable();
      tx.afterCommit(()=>this.wake(receipt.actionId));
      return receipt;
    });
  }
  async current(action:ActionProposal){
    const origin=action.externalCalendar;
    if(!origin||action.kind!=='calendar.create'||action.evidence.length||action.ownerInstruction||action.related||
      !isCentralConnectorActionTarget(action.target)||calendarExpired(action.event))return false;
    try{
      const grant=this.grant(origin.connectionId),record=await this.read(origin);
      return record?.actionId===action.id&&record.eventHash===recipeFingerprint(action.event)&&isDeepStrictEqual(grant.target,action.target)&&await this.targetCurrent(grant);
    }catch{return false;}
  }
  quiesce(){
    this.stop.abort();
  }
  async close(){
    this.quiesce();
  }
}
