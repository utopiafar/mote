import {asyncFilter,asyncMap} from './async-collections.js';
import {agentModelConnection} from './model-authorization-host.js';
import {isDeepStrictEqual} from 'node:util';
import {conversationMessageSchema,type ConversationMessageInput} from '@mote/shared';
import {scopeRecord} from './evidence-scope-record.js';
import {withinEvidenceScope} from './evidence-reader.js';
import {EvidenceExposurePolicy} from './evidence-exposure.js';
import {resolveDependencies} from './conversation-lineage.js';
import {safeError} from './diagnostics.js';
import {StoreError} from './evidence-store.js';
import type {ConversationMessage} from './conversations.js';
import type {QueryRunDependencies} from './plugins/query-runs.js';
import type {QueryRuns} from './query-runs.js';

type QueueDependencies=Pick<QueryRunDependencies,'store'|'evidenceReader'|'modelEvidenceAuthority'|'files'|'conversations'|
  'modelAuthorizationHost'|'availableModelConnections'|'taskSteering'>&{diagnostics?:QueryRunDependencies['diagnostics'];modelSettings:Pick<QueryRunDependencies['modelSettings'],'select'>};

/** Convert a persisted product scope to the existing query input. An explicit
 * empty intersection stays empty, and no source list becomes a bulk prompt. */
export async function conversationQueryInput(dependencies:QueueDependencies,message:ConversationMessage){
  // Explicit supplements go to the Task's existing execution grant. The
  // message's query receipt has no archive input or semantic routing call.
  if(message.supplementTask)return {conversationId:message.conversationId,question:message.question,...message.supplementTask.model,evidenceIds:[],anchorEvidenceIds:null,anchorMaterialRef:null};
  const {store,evidenceReader}=dependencies,{kind,sourceIds,anchorEvidenceIds,anchorMaterialRef,evidenceIds,...range}=message.scope;
  let ids=evidenceIds&&[...new Set(evidenceIds)];
  if(kind==='selection'&&sourceIds!==undefined){
    const sources=new Set(await dependencies.modelEvidenceAuthority.selectedQuerySources(sourceIds)),policy=new EvidenceExposurePolicy([],context=>sources.has(context.sourceId??''));
    if(ids)ids=await asyncFilter(ids,async id=>{
      const record=await scopeRecord(store,id),lineage=await resolveDependencies(store,{version:1,complete:true,ids:[id]});
      return Boolean((!record||withinEvidenceScope(record,range))&&lineage&&await evidenceReader.contextDependenciesAllowed(lineage.ids,policy));
    });
    else if(!sourceIds.length)ids=[];
  }
  if(ids&&ids.length>30)throw new StoreError('Selected evidence exceeds the current 30-original query limit',413);
  if(anchorEvidenceIds&&ids!==undefined&&anchorEvidenceIds.some(id=>!ids!.includes(id)))throw new StoreError('Reference is outside the selected scope',409);
  if(message.attachments?.some(item=>ids!==undefined&&!ids.includes(item.id)))throw new StoreError('Attachment is outside the selected scope',409);
  return {conversationId:message.conversationId,question:message.question,...range,
    ...(kind==='selection'&&sourceIds!==undefined?{sourceIds:[...new Set(sourceIds)]}:{}),
    ...(message.modelProfileId?{modelProfileId:message.modelProfileId}:{}),...(message.modelOverride?{modelOverride:message.modelOverride}:{}),
    evidenceIds:ids??null,anchorEvidenceIds:anchorEvidenceIds??null,anchorMaterialRef:anchorMaterialRef??null,
    ...(message.attachments?.length?{attachmentIds:message.attachments.map(item=>item.id)}:{})};
}

/** Product ordering only. Execution, durable work and model slots remain owned
 * by the existing query runner. The turn itself is the durable queue entry. */
export class ConversationQueue {
  private active=new Set<string>();
  private suspended=new Set<string>();
  private scheduled=false;
  private closed=true;
  private scanning?:Promise<void>;
  constructor(private readonly dependencies:QueueDependencies,private readonly runs:QueryRuns){}

  start(){this.closed=false;this.wake();}
  close(){this.closed=true;return this.scanning;}
  wake(){
    if(this.closed||this.scheduled)return;
    this.scheduled=true;
    setImmediate(()=>{
      this.scheduled=false;
      if(this.closed)return;
      this.scanning=(this.scanning??Promise.resolve()).then(()=>this.scan()).catch(error=>{
        // Keep the durable queue for the next admission or restart.
        this.dependencies.diagnostics?.record('conversation.queue_failed',{category:safeError(error).category},'warn');
      });
    });
  }
  private async scan(){
    for(const message of await this.dependencies.conversations.pendingHeads({parallel:true})){
      if(this.closed)return;
      if(this.active.has(message.id)||this.suspended.has(message.id))continue;
      this.active.add(message.id);
      void this.run(message).finally(()=>{this.active.delete(message.id);this.wake();});
    }
  }
  async admit(input:ConversationMessageInput){
    const {store,files,conversations,modelAuthorizationHost,modelSettings,evidenceReader}=this.dependencies;
    const prior=await conversations.messageByClientRequestId(input.clientRequestId);
    if(prior){
      const {anchorEvidenceIds,anchorMaterialRef,...priorScope}=prior.scope;
      if(prior.conversationId!==input.conversationId||prior.question!==input.question||prior.modelProfileId!==input.modelProfileId||prior.modelOverride!==input.modelOverride||!isDeepStrictEqual(priorScope,input.scope)||!isDeepStrictEqual(anchorEvidenceIds,input.anchorEvidenceIds)||anchorMaterialRef!==input.anchorMaterialRef||!isDeepStrictEqual(prior.attachments?.map(item=>item.id)??[],input.attachmentIds??[])||prior.supplementTask?.targetTaskId!==input.supplementTaskId)throw new StoreError('clientRequestId belongs to a different message',409);
      this.suspended.clear();this.wake();return await this.view(prior);
    }
    if(this.closed)throw new StoreError('Conversation query admission is unavailable',503);
    const scope={...input.scope,...(input.anchorEvidenceIds?{anchorEvidenceIds:input.anchorEvidenceIds}:{}),...(input.anchorMaterialRef?{anchorMaterialRef:input.anchorMaterialRef}:{})};
    if(input.anchorMaterialRef&&input.scope.kind==='selection'){
      // A single pinned Material is an explicit selection, not permission to
      // research the rest of its source. Preparation keeps only its readers.
      if(input.scope.evidenceIds!==undefined||input.scope.sourceIds?.length!==1||input.attachmentIds?.length)throw new StoreError('Choose one Material and its source',400);
      await this.dependencies.modelEvidenceAuthority.selectedQueryMaterial({...input.scope,sourceIds:await this.dependencies.modelEvidenceAuthority.selectedQuerySources(input.scope.sourceIds),anchorMaterialRef:input.anchorMaterialRef},true);
    }else if(input.anchorMaterialRef&&input.scope.evidenceIds!==undefined)throw new StoreError('A material reference cannot be combined with an evidence selection',400);
    const attachments=await asyncMap((input.attachmentIds??[]),async id=>{
      const record=await scopeRecord(store,id);
      if(!record||!await evidenceReader.contextDependenciesAllowed([id])||!withinEvidenceScope(record,input.scope)||input.scope.evidenceIds!==undefined&&!input.scope.evidenceIds.includes(id)||input.scope.kind==='selection'&&input.scope.sourceIds!==undefined&&!input.scope.sourceIds.includes(record.provenance?.sourceId??''))throw new StoreError('Attachment is outside the selected scope',409);
      await files.detail(id);
      // The user's immutable input contains the ID, not a cached filename or
      // MIME description that could survive withdrawal of the original.
      return {id,name:'',mimeType:''};
    });
    // This turn can wait in the product queue before QueryRuns sees it.
    const admission=(model?:Pick<ConversationMessageInput,'modelProfileId'|'modelOverride'>)=>{
      if(!model)return {connections:[],loginGeneration:undefined};
      const profile=modelSettings.select('chat',model.modelProfileId);
      const connection=agentModelConnection({kind:'profile',id:profile.id},{...profile.settings,model:model.modelOverride??profile.settings.model});
      return {connections:input.supplementTaskId?[connection]:[...this.dependencies.availableModelConnections(),connection],loginGeneration:this.runs.captureLogin(profile.id)?.generation};
    };
    const chat=input.supplementTaskId?undefined:admission(input);
    const message=await conversations.changeTurns(async()=>{
      const supplementTask=input.supplementTaskId?await this.dependencies.taskSteering?.explicitReference(input.supplementTaskId,input.conversationId,input.scope):undefined;
      if(input.supplementTaskId&&!supplementTask)throw new StoreError('Task cannot receive a supplement',409);
      const {connections,loginGeneration}=chat??admission(supplementTask?.model);
      let saved=await conversations.receive({conversationId:input.conversationId,clientRequestId:input.clientRequestId,question:input.question,loginGeneration,...scope,...(input.modelProfileId?{modelProfileId:input.modelProfileId}:{}),...(input.modelOverride?{modelOverride:input.modelOverride}:{}),...(attachments.length?{attachments}:{}),...(supplementTask?{supplementTask}:{})});
      // This owner command and its manual model authority commit together. A
      // restart can resume it without inventing automatic permission.
      modelAuthorizationHost.control.manual('owner-query:'+saved.id,'manual',[],connections);
      if(saved.status==='accepted'&&await conversations.hasEarlierPending(saved))saved=await conversations.queue(saved.id,{expectedVersion:saved.version});
      return saved;
    },()=>{this.suspended.clear();this.wake();});
    return await this.view(message);
  }

  async view(message:ConversationMessage){
    const {anchorEvidenceIds,anchorMaterialRef,kind,sourceIds,...filters}=message.scope;
    const attachmentIds=(await asyncFilter(message.attachments??[],async item=>await this.dependencies.evidenceReader.contextDependenciesAllowed([item.id]))).map(item=>item.id);
    return conversationMessageSchema.parse({id:message.id,conversationId:message.conversationId,clientRequestId:message.clientRequestId,question:message.question,
      scope:{kind:kind??'all',...filters,...(kind==='selection'&&sourceIds!==undefined?{sourceIds}:{})},revision:message.version,status:message.status,seq:message.seq,createdAt:message.createdAt,
      ...(anchorEvidenceIds?{anchorEvidenceIds}:{}),...(anchorMaterialRef?{anchorMaterialRef}:{}),...(attachmentIds?.length?{attachmentIds}:{}),
      ...(message.modelProfileId?{modelProfileId:message.modelProfileId}:{}),...(message.modelOverride?{modelOverride:message.modelOverride}:{}),
      ...(message.supplementTask?{supplementTaskId:message.supplementTask.targetTaskId}:{}),
      ...(message.steering?{steering:{targetMessageId:message.steering.targetMessageId,targetRunId:message.steering.targetRunId,state:message.steering.state}}:{}),...(message.amendedBy?{amendedBy:message.amendedBy}:{}),...(message.supersededBy?{supersededBy:message.supersededBy}:{}),
      ...(message.taskSteering?{taskSteering:{targetTaskId:message.taskSteering.targetTaskId,targetOperationId:message.taskSteering.targetOperationId,targetRevision:message.taskSteering.targetRevision,scope:message.taskSteering.scope,...(message.taskSteering.origin?{origin:message.taskSteering.origin}:{}),state:message.taskSteering.state}}:{}),
      ...(message.runId?{runId:message.runId}:{}),...(message.evidenceDeleted?{evidenceDeleted:true}:{}),...(message.evidenceStale?{evidenceStale:true}:{}),...(message.evidenceUnavailable?{evidenceUnavailable:true}:{}),...(message.historyEvidenceDependencies?{historyEvidenceDependencies:message.historyEvidenceDependencies}:{})});
  }
  async get(conversationId:string,id:string){const message=await this.dependencies.conversations.message(id);if(message.conversationId!==conversationId)throw new StoreError('Conversation message not found',404);return await this.view(message);}
  async cancel(conversationId:string,id:string){
    return await this.dependencies.conversations.changeTurns(async()=>{
      const message=await this.dependencies.conversations.message(id);if(message.conversationId!==conversationId)throw new StoreError('Conversation message not found',404);
      const cancelled=message.taskSteering&&this.dependencies.taskSteering?await this.dependencies.taskSteering.cancel(message):await this.dependencies.conversations.cancel(id);
      if(cancelled.runId&&await this.runs.status(cancelled.runId)==='running')await this.runs.cancel(cancelled.runId);
      if(message.steering&&['pending','accepted','unknown'].includes(message.steering.state)){
        // Already delivered words cannot be recalled. Withdraw the affected
        // current task/result rather than pretending the provider forgot them.
        const target=await this.dependencies.conversations.message(message.steering.targetMessageId);
        if(target.conversationId===conversationId&&target.runId===message.steering.targetRunId&&['accepted','queued','running'].includes(target.status)){
          await this.dependencies.conversations.cancel(target.id);
          if(target.runId&&await this.runs.status(target.runId)==='running')await this.runs.cancel(target.runId);
        }
      }
      return await this.view(cancelled);
    },()=>{this.suspended.clear();this.wake();});
  }

  private async run(initial:ConversationMessage){
    const {conversations,modelAuthorizationHost}=this.dependencies;
    try{
      let message=await conversations.message(initial.id);
      if(!['accepted','queued','running'].includes(message.status))return;
      if(!message.runId)message=await conversations.attachRun(message.id,message.id,{expectedVersion:message.version});
      if(message.status==='queued')message=await conversations.running(message.id,{expectedVersion:message.version});
      const id=message.runId!;
      const status=await this.runs.status(id);
      if(status===undefined||status==='running'&&!this.runs.isActive(id)){
        const input=await conversationQueryInput(this.dependencies,message);
        await modelAuthorizationHost.control.run('owner-query:'+id,async()=>{if(this.closed)return;await this.runs.start(id,input,{},message.supplementTask);});
        if(this.closed)return;
      }
      const settled=await this.runs.waitForSettlement(id);if(this.closed)return;
      const current=await conversations.message(message.id);
      if(!['accepted','queued','running'].includes(current.status))return;
      if(settled.status==='cancelled')await conversations.cancel(current.id);
      else if(settled.status==='failed')await conversations.fail(current.id,{code:settled.error?.code??'query_failed',message:settled.error?.message??'Query did not complete'},{expectedVersion:current.version});
    }catch(error){
      if(this.closed)return;
      // The server interrupts query waiters before plugin disposal. Preserve
      // the accepted turn so the next activation can resume its durable run.
      if(error instanceof StoreError&&error.statusCode===503&&await modelAuthorizationHost.control.workState('owner-query:'+(initial.runId??initial.id))!=='missing'){this.closed=true;return;}
      try{
        const current=await conversations.message(initial.id);
        if(!['accepted','queued','running'].includes(current.status))return;
        const failure=safeError(error);await conversations.fail(current.id,{code:failure.category,message:failure.message},{expectedVersion:current.version});
      }catch{
        // A failed terminal write (for example a full vault) must not create
        // an unbounded microtask loop. Preserve the turn for a later wake or
        // restart; deletion and shutdown likewise need no product write.
        this.suspended.add(initial.id);
      }
    }
  }
}
