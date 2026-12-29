import {asyncFlatMap,asyncMap} from './async-collections.js';
import {isDeepStrictEqual} from 'node:util';
import {lockEvidence} from './pg-evidence.js';
import type {PgTransaction,PgTransactionOptions} from './pg-database.js';
import {inheritRetiredConversationRoots,unavailableHistoryEvidence} from './conversation-retention.js';
import {createHash,randomUUID} from 'node:crypto';
import type {QueryInput} from '@mote/agent';
import type {HostSteeringTarget} from '@mote/agent';
import type {QueryResult,QueryScope} from '@mote/shared';
import {moteConversationSourceId} from '@mote/shared';
import {EvidenceStore as Store,StoreError} from './evidence-store.js';
import {combineDependencies,resolveDependencies,historyEvidenceDependencies} from './conversation-lineage.js';
import {SourceContextStore} from './source-context.js';
import {assertSourceContextDependencies,combineSourceContextDependencies,sourceContextDependenciesCurrent} from './source-context-lineage.js';
import {fileAttachmentAvailable} from './file-attachments.js';
import {recordConversationLifecycleEvent} from './memory-lifecycle-events.js';
import {publishQueryChange} from './operation-projection.js';
import {onConversationTurnsDeleted} from './task-evidence.js';

export type ConversationScope = Pick<QueryInput,'after'|'before'|'deviceId'|'timeZone'|'evidenceIds'|'anchorEvidenceIds'|'anchorMaterialRef'> & {kind?:'all'|'selection';sourceIds?:string[]};
export type ConversationStatus = 'accepted'|'queued'|'running'|'completed'|'failed'|'cancelled';
type Attachment = {id:string;name:string;mimeType:string};
type Failure = {code:string;message:string};
export type TaskSteeringReference={targetTaskId:string;targetOperationId:string;targetRevision:number;targetBatchId:string;taskInputHash:string;model?:{modelProfileId:string;modelOverride:string}};
export type ConversationDisposition={kind:'independent'}|{kind:'supplement';targetMessageId:string;targetRunId:string;targetVersion:number;acknowledgement:QueryResult}|({kind:'task-supplement';acknowledgement:QueryResult}&TaskSteeringReference);
export type ConversationSteering={preparation?:{fingerprint:string;historyBeforeSeq:number};targetMessageId:string;targetRunId:string;state:'pending'|'accepted'|'continuation'|'unknown'|'cancelled';registrationId?:string;target?:HostSteeringTarget;receipt?:HostSteeringTarget};
export type ConversationTaskSteering=Omit<TaskSteeringReference,'taskInputHash'|'targetBatchId'>&{taskInputHash?:string;targetBatchId?:string;scope:QueryScope;origin?:{conversationId:string;turnId:string};state:ConversationSteering['state'];stepId?:string;stepFence?:string;registrationId?:string;target?:HostSteeringTarget;receipt?:HostSteeringTarget;continuationBatchId?:string};
export type ConversationTurn = {id:string;seq:number;question:string;scope:ConversationScope;result?:QueryResult;status:ConversationStatus;version:number;clientRequestId?:string;runId?:string;error?:Failure;createdAt:string;modelProfileId?:string;modelOverride?:string;loginGeneration?:string;evidenceDeleted?:boolean;evidenceStale?:boolean;evidenceUnavailable?:boolean;unavailableEvidenceIds?:string[];historyEvidenceDependencies?:QueryResult['evidenceDependencies'];attachments?:Attachment[];disposition?:ConversationDisposition;supplementTask?:TaskSteeringReference;supplementTaskId?:string;steering?:ConversationSteering;taskSteering?:ConversationTaskSteering;amendedBy?:string[];supersededBy?:string[]};
/** Mutable execution/steering receipts never alter the owner's accepted input. */
export function conversationInputIdentity(message:ConversationMessage){return {id:message.id,conversationId:message.conversationId,seq:message.seq,clientRequestId:message.clientRequestId,question:message.question,scope:message.scope,attachments:message.attachments,modelProfileId:message.modelProfileId,modelOverride:message.modelOverride,loginGeneration:message.loginGeneration,supplementTask:message.supplementTask};}
export type ConversationMessage = ConversationTurn & {conversationId:string};
export type ConversationSummary = {id:string;title:string;createdAt:string;updatedAt:string;turnCount:number;scope:ConversationScope;status:ConversationStatus};
export type Conversation = ConversationSummary & {turns:ConversationTurn[];revision?:number};
type NewTurn = Omit<ConversationTurn,'seq'>;
type Row = {id:string;title:string;created_at:Date;updated_at:Date;json:string};

const scopeKeys=['after','before','deviceId','timeZone','evidenceIds','anchorEvidenceIds','anchorMaterialRef','kind','sourceIds'] as const;
const changedContext=()=>new StoreError('Conversation changed; its context is no longer current',409);
const terminalStatus="coalesce((json->>'status'),'completed') IN ('completed','failed','cancelled')";
const pendingStatus=(prefix='')=>`(${prefix}json->>'status') IN ('accepted','queued','running')`;
const scopeOf=(input:ConversationScope):ConversationScope=>{
  const scope:ConversationScope={};
  for(const key of scopeKeys){
    const value=input[key];
    if(value!==undefined)Object.assign(scope,{[key]:Array.isArray(value)?[...value]:value});
  }
  return scope;
};

// Request identities, sequence numbers and steering span multiple turns.
// Every joint mutation takes the writer before locking a run or a turn.
// Otherwise settlement and a continuation can each wait for the other.
export function writeConversation<T>(store:Store,write:(tx:PgTransaction)=>Promise<T>,options?:PgTransactionOptions){
  return store.db.transaction(async tx=>{
    await lockEvidence(tx,['conversation:writer']);
    return write(tx);
  },options);
}

/** Owner-only conversations share the vault's private PostgreSQL storage. */
export class Conversations {
  onTurnReceived?:(turnId:string,conversationId:string)=>void|Promise<void>;
  private readonly sourceContexts:SourceContextStore;
  constructor(private readonly store:Store) {
    this.sourceContexts=new SourceContextStore(store);
  }

  /** Preserve original permission roots before a derived cache can be
   * evicted. Never rebuild the body of an erased answer. */
  async backfillHistoryReceipts(){
    let cursor='';
    for(;;){
      const page=await this.store.db.transaction(async tx=>{
        const rows=await tx.all<{id:string;conversation_id:string;json:ConversationTurn}>(`SELECT id,conversation_id,json
          FROM conversation_turns WHERE id>$1 AND json->'result' IS NOT NULL
            AND json->>'evidenceDeleted' IS DISTINCT FROM 'true'
            AND json->'historyEvidenceDependencies' IS NULL ORDER BY id LIMIT 128 FOR UPDATE`,[cursor]);
        for(const {id,conversation_id, json:turn} of rows){
          if(!turn.result)continue;
          const deps=await resolveDependencies(this.store,turn.result.evidenceDependencies);
          const receipt=await historyEvidenceDependencies(this.store,deps,[],turn.result.originalEvidenceDependencies);
          if(!receipt)continue;
          const growth=Buffer.byteLength(JSON.stringify({...turn,historyEvidenceDependencies:receipt}))-Buffer.byteLength(JSON.stringify(turn));
          await tx.run("UPDATE conversation_turns SET json=jsonb_set(json,'{historyEvidenceDependencies}',$2::jsonb) WHERE id=$1",[id,receipt]);
          await tx.run(`UPDATE conversations SET json=jsonb_set(json,'{bytes}',
            to_jsonb(coalesce((json->>'bytes')::bigint,0)+$2::bigint)) WHERE id=$1`,[conversation_id,growth]);
          await recordConversationLifecycleEvent(this.store.db,conversation_id);
        }
        return rows.at(-1)?.id;
      });
      if(!page)break;
      cursor=page;
    }
  }

  async list({limit=50,cursor}:{limit?:number;cursor?:string}={}) {
    let where='';const values:(string|number)[]=[];
    if(cursor) {
      try {
        const value=JSON.parse(Buffer.from(cursor,'base64url').toString()) as {at?:unknown;id?:unknown};
        if(typeof value.at!=='string'||!Number.isFinite(Date.parse(value.at))||typeof value.id!=='string'||value.id.length!==36)throw Error();
        where='WHERE (updated_at,id) < ($1,$2)';values.push(value.at,value.id);
      }catch{throw new StoreError('Invalid conversation cursor');}
    }
    const rows=await this.store.db.all<{id:string;title:string;created_at:Date;updated_at:Date;scope:ConversationScope;turn_count:number;last_turn_status:string|null}>(
      `SELECT id,title,created_at,updated_at,json->'scope' AS scope,
        (SELECT count(*) FROM conversation_turns t WHERE t.conversation_id=conversations.id) AS turn_count,
        json->>'status' AS last_turn_status FROM conversations ${where} ORDER BY updated_at DESC,id DESC LIMIT $${values.length+1}`,[...values,limit+1]);
    const page=rows.slice(0,limit),last=page.at(-1);
    return {items:page.map(row=>({id:row.id,title:row.title,createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString(),scope:row.scope,turnCount:row.turn_count,status:['failed','accepted','queued','running','cancelled'].includes(row.last_turn_status??'')?row.last_turn_status:'completed'}) as ConversationSummary),nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({at:last.updated_at,id:last.id})).toString('base64url'):null};
  }

  async get(id:string,beforeSeq?:number):Promise<Conversation> {return await this.read(id,undefined,beforeSeq);}
  /** Storage-level helper for generated fixtures; no HTTP admission creates a
   * side conversation any more. */
  async create():Promise<{id:string}> {return await this.changeTurns(async()=>await this.createEmpty());}
  private async createEmpty():Promise<{id:string}> {
    const id=randomUUID(),now=new Date().toISOString();
    await this.store.db.run('INSERT INTO conversations(id,title,created_at,updated_at,json) VALUES($1,$2,$3,$4,$5)',[id,'',now,now,JSON.stringify({scope:{},turnCount:0,status:'completed',bytes:0,revision:0,nextSeq:0})]);
    await recordConversationLifecycleEvent(this.store.db,id,now);
    return {id};
  }
  /** A stable, owner-local identity; deleting the conversation starts a new one. */
  async main():Promise<{id:string}> {
    return await this.changeTurns(async()=>{
      const saved=await this.store.db.get("SELECT value FROM runtime_state WHERE key='main-conversation-id'");
      const id=saved&&String(saved.value);
      if(id&&await this.store.db.get('SELECT 1 FROM conversations WHERE id=$1',[id]))return {id};
      const next=await this.createEmpty();
      await this.store.db.run("INSERT INTO runtime_state(key,value) VALUES('main-conversation-id',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[next.id]);
      return next;
    });
  }
  async message(id:string):Promise<ConversationMessage> {const row=await this.messageRow(id);return {conversationId:row.conversation_id,...JSON.parse(row.json) as ConversationTurn};}
  async hasMessage(id:string):Promise<boolean>{return Boolean(await this.store.db.get('SELECT 1 FROM conversation_turns WHERE id=$1',[id]));}
  async messageByClientRequestId(id:string):Promise<ConversationMessage|undefined> {
    const row=await this.store.db.get("SELECT conversation_id,json::text FROM conversation_turns WHERE client_request_id=$1",[id]) as {conversation_id:string;json:string}|undefined;
    return row?{conversationId:row.conversation_id,...JSON.parse(row.json) as ConversationTurn}:undefined;
  }
  async messageForRun(runId:string):Promise<ConversationMessage|undefined> {
    const row=await this.store.db.get("SELECT conversation_id,json::text FROM conversation_turns WHERE run_id=$1",[runId]) as {conversation_id:string;json:string}|undefined;
    return row?{conversationId:row.conversation_id,...JSON.parse(row.json) as ConversationTurn}:undefined;
  }
  async referenceAvailability(id:string,evidenceId:string){
    const conversation=await this.get(id);
    const retained=conversation.turns.some(turn=>!turn.evidenceDeleted&&Boolean(turn.result)&&[...turn.result!.citations.map(citation=>citation.id),...(turn.scope.evidenceIds??[]),...(turn.scope.anchorEvidenceIds??[])].includes(evidenceId));
    return {id:evidenceId,available:retained&&!(await unavailableHistoryEvidence(this.store,[evidenceId])).length};
  }
  /** The exclusive sequence cursor remains valid if other turns are inserted or deleted. */
  async page(id:string,{limit=20,cursor,anchor}:{limit?:number;cursor?:string;anchor?:string}={}){
    if(cursor!==undefined&&(!/^(0|[1-9]\d*)$/.test(cursor)||!Number.isSafeInteger(Number(cursor))))throw new StoreError('Invalid turn cursor');
    if(cursor!==undefined&&anchor!==undefined)throw new StoreError('Choose a cursor or an anchor');
    let before=cursor===undefined?undefined:Number(cursor);
    if(anchor!==undefined){
      const row=await this.store.db.get('SELECT idx FROM conversation_turns WHERE conversation_id=$1 AND id=$2',[id,anchor]);
      if(!row)throw new StoreError('Conversation message not found',404);
      before=Number(row.idx)+1;
    }
    const size=Math.max(1,Math.min(Math.trunc(limit),50));
    const value=await this.read(id,size+1,before,'page'),hasMore=value.turns.length>size;
    if(hasMore)value.turns.shift();
    const oldest=value.turns[0]?.seq;
    return {...value,firstIndex:oldest??0,nextCursor:hasMore&&oldest!==undefined?String(oldest):null};
  }
  private async visibleTurn(value:ConversationTurn):Promise<ConversationTurn> {
    const {disposition:_,loginGeneration:_login,supplementTask,steering,taskSteering,...publicTurn}=value;
    // Routing inputs, model receipts and native fences are private execution
    // state. History/catalog consumers receive only the actual relationship.
    let turn:ConversationTurn={...publicTurn,...(steering?{steering:{targetMessageId:steering.targetMessageId,targetRunId:steering.targetRunId,state:steering.state}}:{}),...(taskSteering?{taskSteering:{targetTaskId:taskSteering.targetTaskId,targetOperationId:taskSteering.targetOperationId,targetRevision:taskSteering.targetRevision,scope:taskSteering.scope,...(taskSteering.origin?{origin:taskSteering.origin}:{}),state:taskSteering.state}}:{})};
    if(supplementTask)turn.supplementTaskId=supplementTask.targetTaskId;
    // A submitted reference is dialogue input even when no retrieval tool was
    // called. Derive missing pins at read time as well as at publication, so
    // existing user messages cannot become untracked summary inputs.
    if(turn.result&&!turn.evidenceDeleted){
      const explicit=[...(turn.scope.evidenceIds??[]),...(turn.scope.anchorEvidenceIds??[]),...(turn.attachments?.map(attachment=>attachment.id)??[])];
      if(turn.scope.anchorMaterialRef||explicit.some(id=>!turn.result!.evidenceDependencies?.ids.includes(id))){
        const evidenceDependencies=await this.messageDependencies(turn.result.evidenceDependencies,turn.scope,turn.attachments);
        if(evidenceDependencies){
          const history=await historyEvidenceDependencies(this.store,evidenceDependencies,[turn],turn.result.originalEvidenceDependencies);
          turn={...turn,result:{...turn.result,evidenceDependencies},...(history?{historyEvidenceDependencies:history}:{})};
        }
      }
    }
    if(turn.attachments?.length){
      const visible=await asyncFlatMap(turn.attachments,async attachment=>{
        const record=(await this.store.evidenceMetadata([attachment.id]))[0];
        if(!record||record.privacy.excluded||!await this.store.isCurrentEvidence(attachment.id)||!await fileAttachmentAvailable(this.store,attachment.id,true)||(await unavailableHistoryEvidence(this.store,[attachment.id])).length)return [];
        if(attachment.name&&attachment.mimeType)return [attachment];
        const file=await this.store.db.get("SELECT metadata_json#>>'{manifest,item,title}' name,metadata_json#>>'{manifest,item,mimeType}' \"mimeType\" FROM file_control_state WHERE id='fv:'||$1 AND kind='file_version'",[attachment.id]);
        return [{id:attachment.id,name:String(file?.name||'Attached image'),mimeType:String(file?.mimeType??'')}];
      });
      turn={...turn,attachments:visible};
    }
    if(!turn.evidenceDeleted&&turn.result){
      const result=turn.result;
      if(!await sourceContextDependenciesCurrent(this.sourceContexts,result.sourceContextDependencies))turn={...turn,evidenceStale:true};
      const unavailableEvidenceIds=await unavailableHistoryEvidence(this.store,[...result.citations.map(cite=>cite.id),...(turn.scope.evidenceIds??[]),...(turn.scope.anchorEvidenceIds??[])]);
      if(unavailableEvidenceIds.length)turn={...turn,unavailableEvidenceIds};
    }
    return turn;
  }
  private async read(id:string,limit?:number,before?:number,mode:'history'|'page'|'reload'='history'):Promise<Conversation&{firstIndex:number}> {
    const includePending=mode!=='history';
    const row=await this.store.db.get('SELECT id,title,created_at,updated_at,json::text FROM conversations WHERE id=$1',[id]) as Row|undefined;
    if(!row)throw new StoreError('Conversation not found',404);
    const value=JSON.parse(row.json);
    const high=before??Number((await this.store.db.get('SELECT coalesce(max(idx),-1)+1 AS n FROM conversation_turns WHERE conversation_id=$1',[id]))?.n??0);
    const rows=(await this.store.db.all(`SELECT idx,json::text FROM conversation_turns WHERE conversation_id=$1 AND idx<$2 ${includePending?'':`AND ${terminalStatus}`} ORDER BY idx DESC LIMIT $3`,[id,high,limit??null])).reverse();
    const turns=await asyncMap(rows,async r=>await this.visibleTurn(JSON.parse(String(r.json)) as ConversationTurn));
    const turnCount=includePending?Number((await this.store.db.get('SELECT count(*) n FROM conversation_turns WHERE conversation_id=$1',[id]))?.n??0):value.turnCount;
    // Completion, forget and retention can all rewrite turns during hydration.
    // Live pages may reload once. Never reuse any rows from the old revision
    // or advance a frozen history read to a different revision.
    if(!await this.revisionCurrent(id,value.revision)){
      if(mode==='page')return this.read(id,limit,before,'reload');
      throw changedContext();
    }
    return {id:row.id,title:row.title,createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString(),scope:value.scope,turnCount,status:value.status??'completed',revision:value.revision,turns,firstIndex:Number(rows[0]?.idx??0)};
  }

  /** Persist the owner's exact input before any execution is attempted. A lost
   * response may retry the same clientRequestId; a different body is a conflict.
   * Sequence numbers are assigned inside the write transaction and are unique
   * per conversation, including accepted messages that are not yet answers. */
  async receive(input:ConversationScope&{question:string;conversationId?:string;clientRequestId?:string;attachments?:Attachment[];modelProfileId?:string;modelOverride?:string;loginGeneration?:string;supplementTask?:TaskSteeringReference}):Promise<ConversationMessage> {
    const {question,modelProfileId,modelOverride,supplementTask}=input,scope=scopeOf(input);
    const attachments=input.attachments?.length?input.attachments.map(item=>({...item})):undefined;
    if(typeof question!=='string'||!question.trim())throw new StoreError('Conversation message requires a question',400);
    if(input.clientRequestId!==undefined&&(typeof input.clientRequestId!=='string'||!input.clientRequestId||input.clientRequestId.length>200))throw new StoreError('Invalid client request id',400);
    const now=new Date().toISOString();
    return await this.changeTurns(async()=>{
      if(input.clientRequestId){
        const existing=await this.store.db.get("SELECT conversation_id,json::text FROM conversation_turns WHERE client_request_id=$1 LIMIT 1",[input.clientRequestId]) as {conversation_id:string;json:string}|undefined;
        if(existing){
          const message=JSON.parse(existing.json) as ConversationTurn;
          if((input.conversationId&&input.conversationId!==existing.conversation_id)||message.question!==question||!isDeepStrictEqual(scopeOf(message.scope),scope)||!isDeepStrictEqual(message.attachments,attachments)||message.modelProfileId!==modelProfileId||message.modelOverride!==modelOverride||!isDeepStrictEqual(message.supplementTask,supplementTask))throw new StoreError('clientRequestId belongs to a different message',409);
          return {conversationId:existing.conversation_id,...message};
        }
      }
      const conversationId=input.conversationId??randomUUID();
      const conversation=input.conversationId?await this.store.db.get('SELECT json::text FROM conversations WHERE id=$1 FOR UPDATE',[conversationId]) as {json:string}|undefined:undefined;
      if(input.conversationId&&!conversation)throw new StoreError('Conversation not found',404);
      const message:ConversationTurn={id:randomUUID(),seq:await this.nextSeq(conversationId),question,scope,status:'accepted',version:1,...(input.clientRequestId?{clientRequestId:input.clientRequestId}:{}),...(modelProfileId?{modelProfileId}:{}),...(modelOverride?{modelOverride}:{}),...(input.loginGeneration?{loginGeneration:input.loginGeneration}:{}),...(attachments?.length?{attachments}:{}),...(supplementTask?{supplementTask}:{}),createdAt:now};
      const json=JSON.stringify(message),size=Buffer.byteLength(json);
      if(conversation)await this.store.db.run(`UPDATE conversations SET title=CASE WHEN title='' THEN $1 ELSE title END,updated_at=$2,
        json=json||jsonb_build_object('bytes',coalesce((json->>'bytes')::bigint,0)+$3::bigint,'status','accepted','nextSeq',$4::integer) WHERE id=$5`,[Array.from(question).slice(0,80).join(''),now,size,message.seq+1,conversationId]);
      else await this.store.db.run('INSERT INTO conversations(id,title,created_at,updated_at,json) VALUES($1,$2,$3,$4,$5)',[conversationId,Array.from(question).slice(0,80).join(''),now,now,JSON.stringify({scope,turnCount:0,status:'accepted',bytes:size,revision:0,nextSeq:message.seq+1})]);
      await recordConversationLifecycleEvent(this.store.db,conversationId,now);
      await this.store.db.run('INSERT INTO conversation_turns(conversation_id,idx,id,json) VALUES($1,$2,$3,$4)',[conversationId,message.seq,message.id,json]);
      await publishQueryChange(this.store,message.id);
      return {conversationId,...message};
    });
  }

  /** Accepted and queued messages in server order, including after restart. */
  async pending({conversationId,limit=50}:{conversationId?:string;limit?:number}={}):Promise<ConversationMessage[]> {
    const bounded=Math.max(1,Math.min(Number.isFinite(limit)?Math.trunc(limit):50,100));
    const rows=await this.store.db.all(`SELECT conversation_id,json::text FROM conversation_turns WHERE ($2::text IS NULL OR conversation_id=$2) AND ${pendingStatus()} ORDER BY conversation_id,idx LIMIT $1`,[bounded,conversationId]) as {conversation_id:string;json:string}[];
    return rows.map(row=>({conversationId:String(row.conversation_id),...JSON.parse(String(row.json)) as ConversationTurn}));
  }

  async hasEarlierPending(message:ConversationMessage){
    return Boolean(await this.store.db.get(`SELECT 1 FROM conversation_turns WHERE conversation_id=$1
      AND idx<$2 AND ${pendingStatus()} LIMIT 1`,[message.conversationId,message.seq]));
  }

  /** The earliest unfinished message in each conversation, independent of wall-clock order. */
  async pendingHeads({parallel=false}:{parallel?:boolean}={}):Promise<ConversationMessage[]> {
    const rows=await this.store.db.all(`SELECT t.conversation_id,t.json::text FROM conversation_turns t WHERE ${pendingStatus('t.')}
      ${parallel?'':'AND NOT EXISTS(SELECT 1 FROM conversation_turns p WHERE p.conversation_id=t.conversation_id AND p.idx<t.idx AND '+pendingStatus('p.')+')'} ORDER BY t.conversation_id,t.idx`) as {conversation_id:string;json:string}[];
    return rows.map(row=>({conversationId:row.conversation_id,...JSON.parse(row.json) as ConversationTurn}));
  }

  async disposition(id:string,value:ConversationDisposition):Promise<ConversationMessage> {
    return await this.changeTurns(async()=>{
      const row=await this.messageRow(id),message=JSON.parse(row.json) as ConversationTurn;
      if(message.status!=='running'||message.disposition)throw new StoreError('Conversation disposition is no longer current',409);
      if(value.kind==='supplement'){
        const target=await this.message(value.targetMessageId);
        if(target.conversationId!==row.conversation_id||target.seq>=message.seq||target.runId!==value.targetRunId)throw new StoreError('Conversation steering target changed',409);
      }
      return {conversationId:row.conversation_id,...await this.rewrite(row.conversation_id,{...message,disposition:structuredClone(value),version:message.version+1},row.json)};
    });
  }
  async recordSteering(id:string,value:ConversationSteering):Promise<ConversationMessage> {
    return await this.changeTurns(async()=>{
      const row=await this.messageRow(id),message=JSON.parse(row.json) as ConversationTurn,decision=message.disposition;
      if(message.status!=='running'||decision?.kind!=='supplement'||decision.targetMessageId!==value.targetMessageId||decision.targetRunId!==value.targetRunId)throw new StoreError('Conversation steering input changed',409);
      const previous=message.steering?.state;
      if(previous&&(!['pending','continuation'].includes(previous)||value.state==='pending'))throw new StoreError('Conversation steering receipt already settled',409);
      const target=await this.message(value.targetMessageId);
      if(target.conversationId!==row.conversation_id||target.runId!==value.targetRunId)throw new StoreError('Conversation steering target changed',409);
      const saved=await this.rewrite(row.conversation_id,{...message,steering:structuredClone(value),version:message.version+1},row.json);
      if(value.state==='accepted'||value.state==='continuation'){
        const targetRow=await this.messageRow(target.id),key=value.state==='accepted'?'amendedBy':'supersededBy',{conversationId:targetConversationId,...targetTurn}=target;
        await this.rewrite(targetConversationId,{...targetTurn,[key]:[...new Set([...(target[key]??[]),id])],version:target.version+1},targetRow.json);
      }
      return {conversationId:row.conversation_id,...saved};
    });
  }
  async assertSteeringSettled(id:string){
    const row=await this.store.db.get("SELECT 1 FROM conversation_turns WHERE json#>>'{steering,targetMessageId}'=$1 AND (json#>>'{steering,state}' IN ('pending','unknown') OR json#>>'{steering,state}'='cancelled' AND jsonb_typeof(json#>'{steering,target}')='object') LIMIT 1",[id]);
    if(row)throw Object.assign(new StoreError('A steering delivery is unconfirmed or withdrawn',409),{code:'steering_delivery_unknown'});
  }
  /** The Task owner checks scope/revision/fence in the surrounding write;
   * this record binds its receipt to the exact accepted owner message. */
  async recordTaskSteering(id:string,value:ConversationTaskSteering):Promise<ConversationMessage> {
    return await this.changeTurns(async()=>{
      const row=await this.messageRow(id),message=JSON.parse(row.json) as ConversationTurn,decision=message.disposition;
      if(message.status!=='running'||decision?.kind!=='task-supplement'||decision.targetTaskId!==value.targetTaskId||decision.targetOperationId!==value.targetOperationId||decision.targetBatchId!==value.targetBatchId||decision.taskInputHash!==value.taskInputHash)throw new StoreError('Assistant task steering input changed',409);
      const previous=message.taskSteering?.state;
      if(previous&&(!['pending','continuation'].includes(previous)||value.state==='pending'))throw new StoreError('Assistant task steering receipt already settled',409);
      return {conversationId:row.conversation_id,...await this.rewrite(row.conversation_id,{...message,taskSteering:structuredClone(value),version:message.version+1},row.json)};
    });
  }

  async queue(id:string,{expectedVersion}:{expectedVersion:number}):Promise<ConversationMessage> {
    return await this.changeTurns(async()=>{
      const row=await this.messageRow(id),message=JSON.parse(row.json) as ConversationTurn;
      if(message.status==='queued'&&message.version===expectedVersion)return {conversationId:row.conversation_id,...message};
      if(message.status!=='accepted')throw new StoreError('Conversation message is not awaiting queueing',409);
      if(message.version!==expectedVersion)throw new StoreError('Conversation message changed; reload and retry',409);
      const next:ConversationTurn={...message,status:'queued',version:message.version+1};
      return {conversationId:row.conversation_id,...await this.rewrite(row.conversation_id,next,row.json)};
    });
  }

  async attachRun(id:string,runId:string,{expectedVersion}:{expectedVersion:number}):Promise<ConversationMessage> {
    return await this.changeTurns(async()=>{
      const row=await this.messageRow(id),message=JSON.parse(row.json) as ConversationTurn;
      if(message.runId===runId)return {conversationId:row.conversation_id,...message};
      if(message.status!=='accepted'&&message.status!=='queued')throw new StoreError('Conversation message is not awaiting a run',409);
      if(message.version!==expectedVersion)throw new StoreError('Conversation message changed; reload and retry',409);
      const next:ConversationTurn={...message,status:'queued',runId,version:message.version+1};
      return {conversationId:row.conversation_id,...await this.rewrite(row.conversation_id,next,row.json)};
    });
  }

  async running(id:string,{expectedVersion}:{expectedVersion:number}):Promise<ConversationMessage> {
    return await this.changeTurns(async()=>{
      const row=await this.messageRow(id),message=JSON.parse(row.json) as ConversationTurn;
      if(message.status==='running'&&message.version===expectedVersion)return {conversationId:row.conversation_id,...message};
      if(message.status!=='queued'||!message.runId||message.version!==expectedVersion)throw new StoreError('Conversation message changed; reload and retry',409);
      return {conversationId:row.conversation_id,...await this.rewrite(row.conversation_id,{...message,status:'running',version:message.version+1},row.json)};
    });
  }

  async cancel(id:string):Promise<ConversationMessage> {
    return await this.changeTurns(async()=>{
      const row=await this.messageRow(id),message=JSON.parse(row.json) as ConversationTurn;
      if(message.status==='cancelled')return {conversationId:row.conversation_id,...message};
      const applied=message.status==='completed'&&(message.taskSteering?.state==='accepted'||message.steering?.state==='accepted'&&['accepted','queued','running'].includes((await this.message(message.steering.targetMessageId)).status))||message.status==='failed'&&['pending','unknown'].includes(message.taskSteering?.state??'');
      if(!['accepted','queued','running'].includes(message.status)&&!applied)throw new StoreError('Conversation message is already finished',409);
      const cancelled:ConversationTurn={...message,status:'cancelled',version:message.version+1,...(message.steering?{steering:{...message.steering,state:'cancelled'}}:{}),...(message.taskSteering?{taskSteering:{...message.taskSteering,state:'cancelled'}}:{})};
      delete cancelled.result;delete cancelled.error;
      if(message.steering?.state==='continuation'){
        const targetRow=await this.messageRow(message.steering.targetMessageId),target=JSON.parse(targetRow.json) as ConversationTurn;
        await this.rewrite(targetRow.conversation_id,{...target,supersededBy:target.supersededBy?.filter(value=>value!==id),version:target.version+1},targetRow.json);
      }
      if(applied){
        await this.store.db.run("UPDATE conversations SET json=json||jsonb_build_object('revision',coalesce((json->>'revision')::bigint,0)+1) WHERE id=$1",[row.conversation_id]);
        await recordConversationLifecycleEvent(this.store.db,String(row.conversation_id));
        await publishQueryChange(this.store,id);
        return {conversationId:row.conversation_id,...await this.rewrite(row.conversation_id,cancelled,row.json)};
      }
      return {conversationId:row.conversation_id,...await this.rewriteTerminal(row.conversation_id,cancelled,row.json)};
    });
  }

  /** The submitted reference identities are part of the user's original
   * message, even when the model did not cite or reopen those originals. */
  private async messageDependencies(value:QueryResult['evidenceDependencies'],scope:ConversationScope,attachments?:Attachment[]){
    const ids=[...(value?.ids??[]),...(scope.evidenceIds??[]),...(scope.anchorEvidenceIds??[]),...(attachments?.map(attachment=>attachment.id)??[])];
    let complete=value?.complete??false;
    if(scope.anchorMaterialRef){
      const match=/^material:(mat_[a-f0-9]{64})@([a-f0-9]{64})$/.exec(scope.anchorMaterialRef);
      if(!match)complete=false;
      else{
        const anchors=await this.store.db.all(`SELECT metadata_json->>'anchor_id' id FROM material_state WHERE kind='material_block' AND item_id=$1 AND revision=$2 AND metadata_json->>'anchor_id' IS NOT NULL
          UNION SELECT b.metadata_json->>'anchor_id' id FROM material_state b JOIN material_state r ON r.id='mr:'||b.item_id||'@'||$2 AND r.kind='material_revision'
          WHERE b.kind='material_block_version' AND b.item_id=$1 AND (b.metadata_json->>'from_sequence')::bigint<=(r.metadata_json->>'sequence')::bigint
          AND (b.metadata_json->>'until_sequence' IS NULL OR (b.metadata_json->>'until_sequence')::bigint>(r.metadata_json->>'sequence')::bigint)
          AND b.metadata_json->>'anchor_id' IS NOT NULL ORDER BY id`,[match[1],match[2]]);
        if(!anchors.length)complete=false;
        ids.push(...anchors.map(row=>String(row.id)));
      }
    }
    if(!value&&!ids.length&&!scope.anchorMaterialRef)return;
    return await resolveDependencies(this.store,{version:1,complete,ids:[...new Set(ids)]});
  }

  async complete(id:string,result:QueryResult,{expectedVersion}:{expectedVersion:number}):Promise<ConversationMessage> {
    return await this.changeTurns(async()=>{
      await assertSourceContextDependencies(this.sourceContexts,result.sourceContextDependencies);
      const row=await this.messageRow(id),message=JSON.parse(row.json) as ConversationTurn;
      if(message.status==='completed'){
        if(message.result?.runId===result.runId)return {conversationId:row.conversation_id,...message};
        throw new StoreError('Conversation message already completed',409);
      }
      if(!['accepted','queued','running'].includes(message.status))throw new StoreError('Conversation message is not awaiting a result',409);
      if(message.version!==expectedVersion)throw new StoreError('Conversation message changed; reload and retry',409);
      const evidenceDependencies=await this.messageDependencies(result.evidenceDependencies,message.scope,message.attachments);
      const history=await historyEvidenceDependencies(this.store,evidenceDependencies,await this.previousTurns(row.conversation_id,id),result.originalEvidenceDependencies);
      const completed:ConversationTurn={...message,status:'completed',version:message.version+1,result:{...result,...(evidenceDependencies?{evidenceDependencies}:{})},...(history?{historyEvidenceDependencies:history}:{})};
      delete completed.error;
      return {conversationId:row.conversation_id,...await this.rewriteTerminal(row.conversation_id,completed,row.json)};
    });
  }

  async fail(id:string,error:Failure,{expectedVersion}:{expectedVersion:number}):Promise<ConversationMessage> {
    return await this.changeTurns(async()=>{
      const row=await this.messageRow(id),message=JSON.parse(row.json) as ConversationTurn;
      if(message.status==='failed'){
        if(message.error?.code===error.code&&message.error.message===error.message)return {conversationId:row.conversation_id,...message};
        throw new StoreError('Conversation message already failed',409);
      }
      if(!['accepted','queued','running'].includes(message.status))throw new StoreError('Conversation message is not awaiting a result',409);
      if(message.version!==expectedVersion)throw new StoreError('Conversation message changed; reload and retry',409);
      const failed:ConversationTurn={...message,status:'failed',version:message.version+1,error};
      delete failed.result;
      return {conversationId:row.conversation_id,...await this.rewriteTerminal(row.conversation_id,failed,row.json)};
    });
  }

  async append(previous:Conversation|undefined,input:ConversationScope&{question:string;attachments?:Attachment[]},result:QueryResult) {
    return await this.changeTurns(async()=>{
      await assertSourceContextDependencies(this.sourceContexts,result.sourceContextDependencies);
      const {question,attachments,...scope}=input,now=new Date().toISOString();
      const evidenceDependencies=await this.messageDependencies(result.evidenceDependencies,scope,attachments);
      const history=await historyEvidenceDependencies(this.store,evidenceDependencies,previous?.turns,result.originalEvidenceDependencies);
      const turn:NewTurn={id:randomUUID(),question,scope,version:1,result:{...result,...(evidenceDependencies?{evidenceDependencies}:{})},status:'completed',createdAt:now,...(history?{historyEvidenceDependencies:history}:{}),...(attachments?.length?{attachments}:{})};
      return await this.write(previous,turn);
    });
  }

  async appendFailure(previous:Conversation|undefined,input:ConversationScope&{question:string},error:Failure) {
    const {question,...scope}=input,now=new Date().toISOString();
    const turn:NewTurn={id:randomUUID(),question,scope,version:1,status:'failed',error,createdAt:now};
    return await this.write(previous,turn);
  }

  private async messageRow(id:string){const row=await this.store.db.get('SELECT conversation_id,json::text FROM conversation_turns WHERE id=$1 FOR UPDATE',[id]) as {conversation_id:string;json:string}|undefined;if(!row)throw new StoreError('Conversation message not found',404);return row;}
  private async nextSeq(conversationId:string){return Number((await this.store.db.get("SELECT greatest(coalesce((SELECT (json->>'nextSeq')::integer FROM conversations WHERE id=$1),0),coalesce(max(idx),-1)+1) AS n FROM conversation_turns WHERE conversation_id=$2",[conversationId,conversationId]))?.n??0);}
  private async previousTurns(conversationId:string,exclude:string){return (await this.store.db.all(`SELECT json::text FROM conversation_turns WHERE conversation_id=$1 AND idx<(SELECT idx FROM conversation_turns WHERE id=$2) AND ${terminalStatus} ORDER BY idx`,[conversationId,exclude])).map(row=>JSON.parse(String(row.json)) as ConversationTurn);}
  private async rewrite(conversationId:string,message:ConversationTurn,previous:string){
    const json=JSON.stringify(message),growth=Buffer.byteLength(json)-Buffer.byteLength(JSON.stringify(JSON.parse(previous)));
    await this.store.db.run('UPDATE conversation_turns SET json=$1 WHERE id=$2',[json,message.id]);
    await this.store.db.run(`UPDATE conversations SET json=json||jsonb_build_object(
      'bytes',coalesce((json->>'bytes')::bigint,0)+$1::bigint,
      'status',(SELECT coalesce(json->>'status','completed') FROM conversation_turns WHERE conversation_id=$2 ORDER BY idx DESC LIMIT 1)) WHERE id=$2`,[growth,conversationId]);
    await recordConversationLifecycleEvent(this.store.db,conversationId);
    return message;
  }
  private async rewriteTerminal(conversationId:string,message:ConversationTurn,previous:string){
    const now=new Date().toISOString(),json=JSON.stringify(message),growth=Buffer.byteLength(json)-Buffer.byteLength(JSON.stringify(JSON.parse(previous)));
    await this.store.db.run('UPDATE conversation_turns SET json=$1 WHERE id=$2',[json,message.id]);
    const currentScope=await this.newestIndependentScope(conversationId)??JSON.stringify(message.scope);
    await this.store.db.run(`UPDATE conversations SET updated_at=$1,json=json||jsonb_build_object(
      'scope',$2::jsonb,'bytes',coalesce((json->>'bytes')::bigint,0)+$3::bigint,'turnCount',coalesce((json->>'turnCount')::integer,0)+1,
      'status',(SELECT coalesce(json->>'status','completed') FROM conversation_turns WHERE conversation_id=$4 ORDER BY idx DESC LIMIT 1),
      'revision',coalesce((json->>'revision')::bigint,0)+1) WHERE id=$4`,[now,currentScope,growth,conversationId]);
    await recordConversationLifecycleEvent(this.store.db,conversationId,now);
    await inheritRetiredConversationRoots(this.store,conversationId,message);
    if(message.status!=='cancelled')await this.onTurnReceived?.(message.id,conversationId);
    await publishQueryChange(this.store,message.id);
    return message;
  }
  private async newestIndependentScope(conversationId:string){
    const row=await this.store.db.get(`SELECT json->>'scope' AS scope FROM conversation_turns WHERE conversation_id=$1
      AND ${terminalStatus} AND json->>'steering' IS NULL AND json->>'taskSteering' IS NULL
      AND json->>'supplementTask' IS NULL ORDER BY idx DESC LIMIT 1`,[conversationId]);
    return typeof row?.scope==='string'?row.scope:undefined;
  }
  /** A command can update related turns and their model authority together.
   * Notify the queue only after the outer command has become durable. */
  changeTurns<T>(change:()=>Promise<T>,published?:()=>void):Promise<T>{
    return writeConversation(this.store,async tx=>{
      const value=await change();
      if(published)tx.afterCommit(published);
      return value;
    });
  }

  private async write(previous:Conversation|undefined,turn:NewTurn) {
    const now=turn.createdAt;
    const question=turn.question;
    const id=previous?.id??randomUUID(),title=previous?.title||Array.from(question).slice(0,80).join('');
    return await this.changeTurns(async()=>{
      const existing=await this.store.db.get('SELECT json::text,updated_at FROM conversations WHERE id=$1 FOR UPDATE',[id]) as {json:string;updated_at:Date}|undefined;
      const meta=existing?JSON.parse(String(existing.json)) as {turnCount?:number;bytes?:number;revision?:number;workingContextStartSeq?:number;workingContextVersion?:number}:undefined;
      if(previous&&(!meta||meta.turnCount!==previous.turnCount||meta.revision!==previous.revision||existing!.updated_at.toISOString()!==previous.updatedAt))throw new StoreError('Conversation changed during this answer; reload and retry',409);
      const count=meta?.turnCount??0,seq=await this.nextSeq(id),stored={...turn,seq} as ConversationTurn,json=JSON.stringify(stored),size=Buffer.byteLength(json);
      await this.store.db.run("INSERT INTO conversations(id,title,created_at,updated_at,json) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET title=CASE WHEN conversations.title='' THEN excluded.title ELSE conversations.title END,updated_at=excluded.updated_at,json=excluded.json",[id,title,previous?.createdAt??now,now,JSON.stringify({scope:stored.scope,turnCount:count+1,status:stored.status,bytes:(meta?.bytes??0)+size,revision:(meta?.revision??0)+1,nextSeq:seq+1,...(meta?.workingContextStartSeq!==undefined?{workingContextStartSeq:meta.workingContextStartSeq}:{}),...(meta?.workingContextVersion!==undefined?{workingContextVersion:meta.workingContextVersion}:{})})]);
      await recordConversationLifecycleEvent(this.store.db,id,now);
      await this.store.db.run('INSERT INTO conversation_turns(conversation_id,idx,id,json) VALUES($1,$2,$3,$4)',[id,seq,stored.id,json]);
      await inheritRetiredConversationRoots(this.store,id,stored);
      await this.onTurnReceived?.(stored.id,id);
      await publishQueryChange(this.store,stored.id);
      return {conversationId:id,turnId:stored.id};
    });
  }

  private async deleteOwnerMessageOriginals(id:string){
    const turns=await this.store.db.all('SELECT id FROM conversation_turns WHERE conversation_id=$1',[id]);
    for(const original of await this.store.evidenceMetadata(turns.map(turn=>String(turn.id)))){
      if(original.source==='message'&&original.provenance?.sourceId===moteConversationSourceId&&original.provenance.externalId===original.id){
        await this.store.deleteInTransaction(original.id);
      }
    }
  }

  async delete(id:string) {
    const db=this.store.db;
    return await this.changeTurns(async()=>{
      await this.deleteOwnerMessageOriginals(id);
      await db.run("DELETE FROM query_runs WHERE json->>'conversationId'=$1",[id]);
      const turns=await db.all<{id:string;conversation_id:string}>('SELECT id,conversation_id FROM conversation_turns WHERE conversation_id=$1',[id]);
      if(turns.length)await onConversationTurnsDeleted(db,turns);
      const deleted=(await db.run('DELETE FROM conversations WHERE id=$1',[id])).changes;
      if(deleted)await db.run('DELETE FROM runtime_state WHERE key=$1',['wm:'+id]);
      await db.run('DELETE FROM conversation_retired_roots WHERE NOT EXISTS(SELECT 1 FROM conversation_retired_turn_roots r WHERE r.evidence_id=conversation_retired_roots.id)');
      return {deleted};
    });
  }

  historyContext(conversation:Conversation,turns:readonly ConversationTurn[]=conversation.turns):NonNullable<QueryInput['historyContext']>{
    const active=turns.filter(turn=>turn.result&&!turn.evidenceDeleted);
    return {conversationId:conversation.id,revision:this.historyRevision(active),turns:active.map(turn=>({id:turn.id,runId:turn.result!.runId})),evidenceDependencies:combineDependencies(active.map(turn=>turn.historyEvidenceDependencies))??{version:1,complete:!active.length,ids:[]}};
  }
  private historyRevision(turns:readonly ConversationTurn[]){return Number.parseInt(createHash('sha256').update(JSON.stringify(turns)).digest('hex').slice(0,13),16);}
  private async revisionCurrent(id:string,revision:number|undefined){
    return Boolean(await this.store.db.get("SELECT 1 FROM conversations WHERE id=$1 AND (json->>'revision')::bigint IS NOT DISTINCT FROM $2::bigint",[id,revision]));
  }
  async assertHistoryContext(snapshot:NonNullable<QueryInput['historyContext']>){
    const row=await this.store.db.get<{revision:number}>("SELECT (json->>'revision')::bigint revision FROM conversations WHERE id=$1",[snapshot.conversationId]);
    if(!row)throw new StoreError('Conversation changed; its context is no longer available',409);
    if(!Array.isArray(snapshot.turns)||new Set(snapshot.turns.map(turn=>turn.id)).size!==snapshot.turns.length)throw new StoreError('Invalid conversation history receipt',409);
    const selected=await this.store.db.all('SELECT id,json::text FROM conversation_turns WHERE conversation_id=$1 AND id=ANY($2)',[snapshot.conversationId,snapshot.turns.map(turn=>turn.id)]);
    const byId=new Map(await asyncMap(selected,async value=>[String(value.id),await this.visibleTurn(JSON.parse(String(value.json)) as ConversationTurn)]));
    const turns=snapshot.turns.map(pin=>byId.get(pin.id));
    if(turns.some((turn,index)=>!turn||turn.evidenceDeleted||!turn.result||snapshot.turns[index].runId!==turn.result.runId))throw new StoreError('Conversation history lineage changed',409);
    const current=turns as ConversationTurn[];
    const expected=combineDependencies(current.map(turn=>turn.historyEvidenceDependencies))??{version:1,complete:!current.length,ids:[]};
    if(snapshot.evidenceDependencies.version!==1||snapshot.evidenceDependencies.complete!==expected.complete||JSON.stringify([...new Set(snapshot.evidenceDependencies.ids)].sort())!==JSON.stringify([...new Set(expected.ids)].sort()))throw new StoreError('Conversation history lineage changed',409);
    if(this.historyRevision(current)!==snapshot.revision)throw changedContext();
    const retired=new Set((await this.store.db.all(`SELECT DISTINCT r.evidence_id FROM conversation_retired_turn_roots r JOIN conversation_turns t ON t.id=r.turn_id
      WHERE r.conversation_id=$1 AND r.turn_id=ANY($2) AND r.result_run_id=t.json#>>'{result,runId}'
       AND (t.json#>'{historyEvidenceDependencies,ids}') ? r.evidence_id`,[snapshot.conversationId,snapshot.turns.map(turn=>turn.id)])).map(value=>String(value.evidence_id)));
    if(!await this.revisionCurrent(snapshot.conversationId,row.revision))throw changedContext();
    return retired;
  }

  /** Raw roles remain separate when the same history also contains Memory.
   * Unknown old receipts retain their original strict history dependency set. */
  async historyOriginalDependencies(snapshot:NonNullable<QueryInput['historyContext']>){
    const rows=await this.store.db.all('SELECT json::text FROM conversation_turns WHERE conversation_id=$1 AND id=ANY($2)',[snapshot.conversationId,snapshot.turns.map(turn=>turn.id)]);
    await this.assertHistoryContext(snapshot);
    return combineDependencies(rows.map(row=>{const turn=JSON.parse(String(row.json)) as ConversationTurn;return turn.result?.originalEvidenceDependencies?.complete===true?turn.result.originalEvidenceDependencies:turn.historyEvidenceDependencies;}))??{version:1 as const,complete:!rows.length,ids:[]};
  }

  async retiredSelection(snapshot:NonNullable<QueryInput['historyContext']>,ids:readonly string[]){
    const proofs=await this.assertHistoryContext(snapshot);
    return new Set(ids.filter(id=>proofs.has(id)));
  }

  async context(conversation:Conversation,maxTurns=20,maxCharacters=60000):Promise<NonNullable<QueryInput['conversation']>> {
    const turns:NonNullable<QueryInput['conversation']>['turns']=[];
    const dependencies:QueryResult['evidenceDependencies'][]=[];
    const sourcePins:QueryResult['sourceContextDependencies'][]=[];
    const selected:ConversationTurn[]=[];
    let length=0;
    const completedTurns=conversation.turns.filter(turn=>turn.status!=='failed'&&turn.result).length;
    for(const turn of [...conversation.turns].reverse()) {
      if(turn.status==='failed'||!turn.result)continue;

      const contextStale=!await sourceContextDependenciesCurrent(this.sourceContexts,turn.result.sourceContextDependencies);
      const answer=turn.result.answer.slice(0,20000);
      const value={question:turn.question,answer,scope:turn.scope,createdAt:turn.createdAt,...(answer.length<turn.result.answer.length?{answerTruncated:true}:{}),...(contextStale?{contextStale:true}:{}),...(turn.evidenceStale?{evidenceStale:true}:{}),...(turn.evidenceUnavailable?{evidenceUnavailable:true}:{}),...(turn.evidenceDeleted?{evidenceDeleted:true}:{}),...(turn.attachments?.length?{attachments:turn.attachments}:{})};
      const size=JSON.stringify(value).length;
      if(turns.length===maxTurns||length+size>maxCharacters)break;
      turns.unshift(value);selected.push(turn);length+=size;
      dependencies.push(turn.evidenceDeleted?{version:1,complete:true,ids:[]}:turn.result.evidenceDependencies);
      if(!turn.evidenceDeleted&&!contextStale)sourcePins.push(turn.result.sourceContextDependencies);
    }
    const evidenceDependencies=combineDependencies(dependencies);
    const sourceContextDependencies=combineSourceContextDependencies(sourcePins);
    return {turns,omittedTurns:completedTurns-turns.length,historyContext:this.historyContext(conversation,selected),...(evidenceDependencies?{evidenceDependencies}:{}),...(sourceContextDependencies.length?{sourceContextDependencies}:{})};
  }
}
