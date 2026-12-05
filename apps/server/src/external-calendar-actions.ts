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
import {decodeMemoryPrivate,encodeMemoryPrivate} from './plugins/memory-private-storage.js';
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

  targets(){
    if(!this.authority.enabled())return [];
    return this.capabilities.centralConnectors().filter(({target})=>Boolean(target.calendarId)&&target.capabilityId==='calendar.manage'&&target.capabilityVersion===1);
  }
  mint(raw:unknown,assertOwner:()=>void){
    return this.connections.mintMcpCalendar(raw,target=>{
      assertOwner();
      if(!this.authority.enabled())throw new ConnectionError('mcp_disabled',409,moteText('在 mote.yaml 配置 connectors.mcpReadToken 并开启 connectors.mcpEnabled，再重启节点。'));
      const choice=this.targets().find(choice=>isDeepStrictEqual(choice.target,target));
      const provider=choice&&this.capabilities.resolveCentralTarget(target);
      if(!choice||!provider)throw new ConnectionError('calendar_target_unavailable',409,moteText('目标连接器不可用，刷新后重试'));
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
  private targetCurrent(grant:McpCalendarGrant){
    const provider=this.capabilities.resolveCentralTarget(grant.target);
    return Boolean(provider&&isDeepStrictEqual(provider.identity,grant.identity));
  }
  target(connectionId:string){
    const grant=this.grant(connectionId);
    return {calendarName:grant.name,available:this.targetCurrent(grant)};
  }
  private read(origin:ExternalCalendarOrigin){
    const row=this.store.db.prepare('SELECT json FROM action_meta WHERE key=?').get(receiptKey(origin));
    return row?decodeMemoryPrivate<Admission>(this.store,JSON.parse(String(row.json)).private):undefined;
  }
  private present(origin:ExternalCalendarOrigin,record:Admission):ExternalCalendarReceipt{
    const action=this.actions.get(record.actionId);
    if(action.kind!=='calendar.create'||!isDeepStrictEqual(action.externalCalendar,origin)||!action.operationId)throw new ConnectorError('calendar_receipt_unavailable',409);
    return {
      requestId:origin.requestId,actionId:action.id,operationId:action.operationId,status:action.status,
      ...(action.status==='succeeded'&&action.externalId?{externalId:action.externalId}:{}),
    };
  }
  receipt(connectionId:string,requestId:string){
    this.grant(connectionId);
    const origin={connectionId,requestId},record=this.read(origin);
    if(!record)throw new ConnectorError('calendar_receipt_not_found',404);
    return this.present(origin,record);
  }
  async create(connectionId:string,raw:ExternalCalendarCreate,signal:AbortSignal){
    const {requestId,instruction,event}=externalCalendarCreateSchema.parse(raw);
    const origin={connectionId,requestId},inputHash=recipeFingerprint({instruction,event});
    const currentSignal=AbortSignal.any([signal,this.stop.signal]);
    currentSignal.throwIfAborted();
    const grant=this.grant(connectionId),prior=this.read(origin);
    if(prior){
      if(prior.inputHash!==inputHash)throw conflict();
      return this.present(origin,prior);
    }
    if(!this.targetCurrent(grant)||calendarExpired(event))throw unavailable();
    const {receipt,created}=this.accept(origin,{actionId:randomUUID(),inputHash,eventHash:recipeFingerprint(event)},event,grant);
    if(created)this.wake(receipt.actionId);
    return receipt;
  }
  private accept(origin:ExternalCalendarOrigin,record:Admission,event:ExternalCalendarCreate['event'],grant:McpCalendarGrant){
    const db=this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try{
      const prior=this.read(origin);
      if(prior){
        if(prior.inputHash!==record.inputHash)throw conflict();
        const receipt=this.present(origin,prior);
        db.exec('COMMIT');
        return {receipt,created:false};
      }
      if(!isDeepStrictEqual(grant,this.grant(origin.connectionId))||!this.targetCurrent(grant)||calendarExpired(event))throw unavailable();
      db.prepare('INSERT INTO action_meta VALUES(?,?)').run(receiptKey(origin),JSON.stringify({private:encodeMemoryPrivate(this.store,record)}));
      const action=this.actions.proposeExternalCalendar(record.actionId,event,grant.target,origin);
      this.actions.confirm(action.id,{version:action.version,event:action.event,target:action.target});
      const receipt=this.present(origin,record);
      db.exec('COMMIT');
      return {receipt,created:true};
    }catch(error){
      if(db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
  }
  current(action:ActionProposal){
    const origin=action.externalCalendar;
    if(!origin||action.kind!=='calendar.create'||action.evidence.length||action.ownerInstruction||action.related||
      !isCentralConnectorActionTarget(action.target)||calendarExpired(action.event))return false;
    try{
      const grant=this.grant(origin.connectionId),record=this.read(origin);
      return record?.actionId===action.id&&record.eventHash===recipeFingerprint(action.event)&&isDeepStrictEqual(grant.target,action.target)&&this.targetCurrent(grant);
    }catch{return false;}
  }
  quiesce(){
    this.stop.abort();
  }
  async close(){
    this.quiesce();
  }
}
