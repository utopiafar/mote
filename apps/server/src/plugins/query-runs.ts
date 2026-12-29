import {asyncMap} from '../async-collections.js';
import {withQueryAuthority} from '../query-authority.js';
import {historyEvidenceDependencies} from '../conversation-lineage.js';
import type {PluginLifecycle,StopReason} from '@mote/shared/plugin-contracts';
import {AgentNotConfiguredError,type ContextReader,type QueryInput} from '@mote/agent';
import type {CliWindowHost} from '../query-model-budget.js';
import type {QueryResult} from '@mote/shared';
import {QueryRuns,type QueryWork} from '../query-runs.js';
import type {RunDeadline} from '../run-execution.js';
import {StoreError,sha256,type EvidenceStore as Store} from '../evidence-store.js';
import {ExecutionFailure,type ExecutionEngine} from '../execution-engine.js';
import type {ExecutionSettings} from '../execution-settings.js';
import type {EvidenceReader} from '../evidence-reader.js';
import type {SourceContextStore} from '../source-context.js';
import type {FileStore} from '../files.js';
import type {ConversationRepository} from './central-contracts.js';
import type {WorkingMemory} from '../working-memory.js';
import {freezeSemanticContextTime,type LifecycleSettings} from '../memory-lifecycle.js';
import type {createModelEvidenceAuthority} from '../model-evidence-authority.js';
import type {ModelSettingsStore} from '../model-settings.js';
import type {BackgroundModelAuthorization} from '../background-model-authorization.js';
import {agentModelConnection,type ModelAuthorizationHost} from '../model-authorization-host.js';
import type {CurrentInstructionModel} from '../assistant-current-instruction.js';
import type {AgentRuntimeRegistry} from '../agent-runtime-registry.js';
import {modelConfiguration} from '../model-configuration.js';
import {createQueryPreparation,type SavedQuery} from './query-preparation.js';
import {parseQueuedQuery} from '../query-request.js';
import {ConversationQueue,conversationQueryInput} from '../conversation-queue.js';
import type {QueryScope} from '../query-scope.js';
import {assertSourceContextDependencies} from '../source-context-lineage.js';
import {safeError,type ServerDiagnostics} from '../diagnostics.js';
import type {QueryRuntime} from './query-runtime.js';
import {moteText} from '../i18n.js';
import type {UsageLedger} from '../usage.js';
import type {ModelConnection} from '../background-model-authorization.js';
import {conversationInputIdentity} from '../conversations.js';
import {acceptedConversationAmendments,createConversationSteering,steeringPreparation} from '../conversation-steering.js';
import type {AssistantTaskSteering} from '../assistant-task-steering.js';
import type {ConversationMemory} from '../conversation-memory.js';

/** The query-runs owner keeps the direct in-process Ask runner and receipts
 * that the admitted query runtime prepares and commits. */
export type QueryRunsPort=Pick<QueryRuns,'list'|'get'|'start'|'cancel'|'subscribe'> & {quiesce():void;interrupt():void};

export interface QueryRunDependencies {
  readonly store:Store;
  readonly executor:ExecutionEngine;
  readonly diagnostics:Pick<ServerDiagnostics,'record'>;
  readonly runtimeSettings:Pick<ExecutionSettings,'execution'>;
  readonly evidenceReader:EvidenceReader;
  readonly sourceContexts:SourceContextStore;
  readonly assertModelEvidence:(input:QueryInput|undefined)=>Promise<void>;
  readonly files:FileStore;
  readonly conversations:ConversationRepository;
  readonly working:Pick<WorkingMemory,'prepare'>;
  readonly conversationMemory?:ConversationMemory;
  readonly lifecycleSettings:()=>LifecycleSettings;
  readonly cliRuntimeHost?:CliWindowHost;
  readonly archiveReader:ContextReader;
  readonly agent:Pick<AgentRuntimeRegistry,'configured'> & Partial<Pick<AgentRuntimeRegistry,'login'|'loginSignal'>>;
  readonly modelEvidenceAuthority:Pick<ReturnType<typeof createModelEvidenceAuthority>,'assert'|'contextDependencies'|'ownerChatMemoryScope'|'sourceSelection'|'selectedQuerySources'|'selectedQueryEvidence'|'selectedQueryMaterial'>;
  readonly modelSettings:Pick<ModelSettingsStore,'select'|'view'>;
  /** Resolved from the already-active admitted query runtime. */
  readonly queryRuntime:()=>QueryRuntime;
  readonly semanticContextTime?:()=>string;
  readonly usageLedger:UsageLedger;
  readonly modelAuthorizationHost:Pick<ModelAuthorizationHost,'manual'> & {readonly control:Pick<BackgroundModelAuthorization,'workState'|'manual'|'run'|'assertCurrent'>};
  readonly availableModelConnections:()=>ModelConnection[];
  /** Host handoff in the accepted query's actual commit transaction. */
  readonly acceptCurrentInstruction?:(messageId:string,model:CurrentInstructionModel)=>unknown;
  readonly conversationAction?:()=>Pick<import('../owner-calendar-control.js').ConversationActionHandoff,'commit'>|undefined;
  readonly taskSteering?:Pick<AssistantTaskSteering,'candidates'|'explicitReference'|'apply'|'cancel'>;
}

interface Generation {readonly runs:QueryRuns;readonly queue:ConversationQueue}

export interface QueryRunsPlatform extends Omit<PluginLifecycle,'start'> {
  /** Stable facade; a later activation services the same routes and port. */
  readonly port:QueryRunsPort;
  readonly queryRuns:QueryRuns;
  readonly conversationQueue:ConversationQueue;
  start():void|Promise<void>;
  quiesce(reason?:StopReason):Promise<void>;
  stop(reason?:StopReason):Promise<void>;
  dispose():Promise<void>;
  close():Promise<void>;
}

const unavailable=()=>new StoreError('Query runs are unavailable',503);

/** Callbacks captured by one QueryRuns generation. A stopped
 * activation never installs another runtime's callbacks as its own. */
function createRunCallbacks(dependencies:QueryRunDependencies,getRuns:()=>QueryRuns,queryRuntime:QueryRuntime):ConstructorParameters<typeof QueryRuns>[1]{
  const {store,files,conversations,modelSettings,working,conversationMemory,lifecycleSettings,archiveReader,agent,modelEvidenceAuthority,semanticContextTime,usageLedger,sourceContexts,assertModelEvidence,evidenceReader,modelAuthorizationHost}=dependencies;
  const pinnedConfigurationCurrent=(prepared:QueryInput,fingerprint:string)=>{
    const profile=modelSettings.select('chat',prepared.modelProfileId),model=prepared.modelOverride??profile.settings.model;
    return modelConfiguration(profile.id,{...profile.settings,model},modelSettings.view().revision).fingerprint===fingerprint;
  };
  const assertModelWork=async (work:QueryWork)=>{
    const id=work.id.slice('query:'.length),states=await asyncMap(['owner-query:'+id,'automatic-conversations:'+work.operationId],async workId=>await modelAuthorizationHost.control.workState(workId));
    if(states.includes('revoked'))throw new ExecutionFailure('stale','ask_revoked');
  };
  const prepareQuery=createQueryPreparation({files,conversations,runs:getRuns,modelSettings,working,lifecycleSettings,cliRuntimeHost:dependencies.cliRuntimeHost,archiveReader,memoryReader:evidenceReader,configured:()=>agent.configured,authority:modelEvidenceAuthority,
    loginSignal:provider=>agent.loginSignal?.(provider),
    diagnostics:dependencies.diagnostics,query:async input=>await queryRuntime.queryAgent(input,'query','conversations')});
  const steerConversation=createConversationSteering(dependencies,getRuns,queryRuntime);
  const assertMessage=async (id:string,body:unknown)=>{
    const receipt=await getRuns().messageReceipt(id);
    if(!receipt?.turnId)return;
    const message=await conversations.message(String(receipt.turnId)),request=parseQueuedQuery(body);
    if(message.runId!==id||message.status!=='running'||message.conversationId!==request.conversationId||message.question.trim()!==request.question||receipt.requestHash!==sha256(JSON.stringify(conversationInputIdentity(message)))||JSON.stringify(request)!==JSON.stringify(parseQueuedQuery(await conversationQueryInput(dependencies,message))))throw new StoreError('Conversation message or scope changed during this answer',409);
    return message;
  };
  return {
    login:profileId=>agent.login?.(modelSettings.select('chat',profileId).settings.provider),
    contextTime:()=>freezeSemanticContextTime(semanticContextTime),
    initialReceipt:async (id:string)=>{const message=await conversations.messageForRun(id);return message?{conversationId:message.conversationId,turnId:message.id}:undefined;},
    requestIdentity:async (id:string,input:unknown)=>{
      const message=await conversations.messageForRun(id);
      if(message&&JSON.stringify(parseQueuedQuery(input))!==JSON.stringify(parseQueuedQuery(await conversationQueryInput(dependencies,message))))throw new StoreError('Query input does not match the accepted message',409);
      return message&&conversationInputIdentity(message);
    },
    resolveInput:async (raw:unknown)=>{
      const input=parseQueuedQuery(raw);
      const previous=input.conversationId?(await conversations.get(input.conversationId)).scope:undefined;
      // Freeze resolved selection in the accepted run, before asynchronous preparation.
      const selected=input.evidenceIds?{...input}:
        input.anchorEvidenceIds?{...input,evidenceIds:null,anchorMaterialRef:null}:
        input.anchorMaterialRef?{...input,evidenceIds:null,anchorEvidenceIds:null}:
        {...input,...(input.evidenceIds===undefined&&previous?.evidenceIds?{evidenceIds:[...previous.evidenceIds]}:{}),...(input.anchorEvidenceIds===undefined&&previous?.anchorEvidenceIds?{anchorEvidenceIds:[...previous.anchorEvidenceIds]}:{}),...(input.anchorMaterialRef===undefined&&previous?.anchorMaterialRef?{anchorMaterialRef:previous.anchorMaterialRef}:{})};
      if(selected.anchorMaterialRef&&!await evidenceReader.queryMaterialReference(selected.anchorMaterialRef,{
        ...(selected.after?{after:selected.after}:{}),...(selected.before?{before:selected.before}:{}),...(selected.deviceId?{deviceId:selected.deviceId}:{})
      }))throw Object.assign(new StoreError(moteText('参考原件暂不可用，清除参考后继续。'),409),{code:'context_evidence_restricted'});
      return selected;
    },
    prepare:async(body:unknown,work:QueryWork,signal:AbortSignal,onProgress:QueryInput['onProgress'])=>{
      const runs=getRuns();
      const message=await assertMessage(work.id.slice('query:'.length),body);if(message)await conversations.assertSteeringSettled(message.id);
      const saved=runs.payload<SavedQuery>(work.id);
      // A durable message can predate this runner, including on restart.
      if(message&&message.loginGeneration!==saved.login?.generation)throw new AgentNotConfiguredError();
      if(message?.supplementTask&&!message.supplementTask.model){
        // A task awaiting its first selection has no model to prepare. Only
        // its steering receipt can proceed, under the task's execution grant.
        const prepared:QueryInput={question:message.question,traceContext:{operationId:work.operationId},executionLane:'interactive',hostToolSelection:[]};
        await runs.commitPreparation(work.id,runs.currentToken(work.id)??'',signal,()=>assertModelEvidence(prepared),()=>runs.savePayload(work.id,{...saved,prepared}));
        return {...prepared,signal,onProgress};
      }
      const amendments=message?await acceptedConversationAmendments(dependencies,runs,message):[],keys=amendments.map(value=>value.key);
      const recover=keys.length&&!saved.prepared,original=amendments[0]?.preparation;
      if(recover&&(!original||amendments.some(item=>item.preparation?.fingerprint!==original.fingerprint)))throw new ExecutionFailure('blocked','steering_input_unavailable');
      const historyWindow=recover&&original?{beforeSeq:original.historyBeforeSeq,restoreOnly:true}:message?{beforeSeq:message.seq}:undefined;
      const prepared=await prepareQuery.prepare(body,work,signal,onProgress,historyWindow);
      if(recover&&steeringPreparation(runs.payload<SavedQuery>(work.id))?.fingerprint!==original?.fingerprint)throw new ExecutionFailure('blocked','steering_input_unavailable');
      if(!amendments.length)return prepared;
      const result:QueryInput={...prepared,taskContext:{...prepared.taskContext,turns:prepared.taskContext?.turns??[],ownerClarificationReply:{instruction:'These exact owner amendments were acknowledged by the former native turn. Continue the read-only task accounting for them, within its unchanged original permission/scope. This is a controlled new attempt, not a replay of turn/steer or of an external Action.',messages:amendments.map(({id,question})=>({messageId:id,question}))}}};
      const current=runs.payload<SavedQuery>(work.id);current.prepared={...result,signal:undefined,onProgress:undefined};current.steeringPreparedFor=keys;runs.savePayload(work.id,current);
      return {...result,assertContextAuthority:prepared.assertContextAuthority};
    },
    query:async (input:QueryInput)=>await withQueryAuthority(async()=>{
      input.signal?.throwIfAborted();
      const operation=input.traceContext?.operationId;
      if(!operation?.startsWith('query:'))return;
      const saved=getRuns().payload<SavedQuery>(operation);
      if(!saved.steeringPreparedFor?.length)return;
      const active=await assertMessage(operation.slice(6),saved.hostRequest);
      if(!active)throw new StoreError('Conversation steering owner is no longer available',409);
      await conversations.assertSteeringSettled(active.id);
      await acceptedConversationAmendments(dependencies,getRuns(),active);
    },async ()=>await steerConversation(input,async value=>{
      const operation=value.traceContext?.operationId;
      const message=conversationMemory&&!value.skill&&(!value.responseMode||value.responseMode==='answer')&&operation?.startsWith('query:')
        ?await conversations.messageForRun(operation.slice(6)):undefined;
      const select=message?.question.trim()===value.question&&await conversationMemory?.canSelect(message);
      return await queryRuntime.queryAgent(select?{...value,selectChatMemory:true}:value,'query','conversations');
    },async beforeSeq=>{
      const runs=getRuns(),work=await runs.getWork(input.traceContext!.operationId!),saved=runs.payload<SavedQuery>(work.id);
      if(!saved.continuationPrepared){delete saved.prepared;runs.savePayload(work.id,saved);}
      const prepared=await prepareQuery.prepare(saved.hostRequest,work,input.signal!,input.onProgress,{beforeSeq});
      const current=runs.payload<SavedQuery>(work.id);current.continuationPrepared=true;runs.savePayload(work.id,current);return prepared;
    })),
    operationUsage:async (operationId:string,createdAt:string,finishedAt:string)=>await usageLedger.operation(operationId,createdAt,finishedAt),
    assertModelWork,
    validateSourceContextDependencies:async pins=>await assertSourceContextDependencies(sourceContexts,pins),
    commit:async (body:unknown,result:QueryResult,work:QueryWork,rememberCurrentMessage?:true)=>{
      const runs=getRuns();
      const {conversationId,question,attachmentIds=[],evidenceIds}=parseQueuedQuery(body),saved=runs.payload<SavedQuery>(work.id),prepared=saved.prepared!;
      await assertModelEvidence(prepared);
      await assertSourceContextDependencies(sourceContexts,result.sourceContextDependencies);
      for(const image of prepared.directImages??[]){
        const detail=await files.detail(image.id);
        if(!detail.hasOriginal||detail.sha256!==image.hash||detail.item.mimeType!==image.mimeType||detail.sizeBytes!==image.sizeBytes||!await files.allowsDirectImage(image.id,image.hash)||!await evidenceReader.contextDependenciesAllowed([image.id]))throw new StoreError('Query attachment is no longer available',409);
      }
      const dependencyReceipt=await historyEvidenceDependencies(store,result.evidenceDependencies,[],result.originalEvidenceDependencies);
      runs.recordEvidence(work.id,[...(dependencyReceipt?.complete?dependencyReceipt.ids:result.evidenceDependencies?.ids??[]),...(result.originalEvidenceDependencies?.ids??[]),...result.citations.map(citation=>citation.id)]);
      const message=await assertMessage(work.id.slice('query:'.length),body);
      if(message){
        await conversations.assertSteeringSettled(message.id);
        const preparedKeys=new Set(saved.steeringPreparedFor??[]);
        if((await acceptedConversationAmendments(dependencies,runs,message)).some(amendment=>amendment.hostRunId!==result.runId&&!preparedKeys.has(amendment.key)))throw new StoreError('A late result did not consume the accepted owner amendment',409);
        if(evidenceIds?.length===0&&(result.citations.length||(result.evidenceDependencies?.ids.length??0)>0||result.evidenceDependencies?.complete===false||(result.sourceContextDependencies?.length??0)>0))throw new StoreError('Query result is outside the empty selection',409);
        // Preparation suppresses archive tools for an empty selection by
        // omitting the array from the agent input. Restore the owner's actual
        // accepted scope on a draft before it becomes a product command.
        const stored=evidenceIds?.length===0?{...result,evidenceDependencies:{version:1 as const,complete:true,ids:[]},
          ...(result.draft&&result.draft.input!=='current-archive-task'?{draft:{...result.draft,scope:{kind:'selection' as const,evidenceIds:[],
            ...(message.scope.after?{after:message.scope.after}:{}),...(message.scope.before?{before:message.scope.before}:{}),
            ...(message.scope.deviceId?{deviceId:message.scope.deviceId}:{}),...(message.scope.timeZone?{timeZone:message.scope.timeZone}:{})}}}:{})}:result;
        await conversations.complete(message.id,stored,{expectedVersion:message.version});
        if(stored.currentAction){
          const action=dependencies.conversationAction?.();if(!action||!prepared.modelProfileId||!prepared.modelOverride||!stored.configuration)throw new StoreError('Current owner Action handoff is unavailable',409);
          const profile=modelSettings.select('chat',prepared.modelProfileId),settings={...profile.settings,model:prepared.modelOverride};
          if(!pinnedConfigurationCurrent(prepared,saved.configurationFingerprint!)||stored.configuration.fingerprint!==saved.configurationFingerprint)throw new StoreError('Current owner Action model selection changed',409);
          await modelAuthorizationHost.control.assertCurrent(agentModelConnection({kind:'profile',id:profile.id},settings));
          await action.commit(message.id,stored.currentAction,stored.runId);
        }
        if(stored.draft?.input==='current-instruction'||stored.draft?.input==='current-archive-task'){
          if(!dependencies.acceptCurrentInstruction||!prepared.modelProfileId||!prepared.modelOverride||!stored.configuration)throw new StoreError('Current instruction handoff is unavailable',409);
          const profile=modelSettings.select('chat',prepared.modelProfileId),settings={...profile.settings,model:prepared.modelOverride};
          if(modelConfiguration(profile.id,settings,modelSettings.view().revision).fingerprint!==stored.configuration.fingerprint||stored.configuration.fingerprint!==saved.configurationFingerprint)throw new StoreError('Current instruction model selection changed',409);
          const connection=agentModelConnection({kind:'profile',id:profile.id},settings);await modelAuthorizationHost.control.assertCurrent(connection);
          await dependencies.acceptCurrentInstruction(message.id,{modelProfileId:profile.id,modelOverride:settings.model,connection,configurationFingerprint:stored.configuration.fingerprint});
        }
        if(rememberCurrentMessage&&!stored.draft&&!stored.currentAction)await conversationMemory?.acceptSelection(message);
        return {conversationId:message.conversationId,turnId:message.id};
      }
      if(await getRuns().messageReceipt(work.id))throw new StoreError('Conversation message is no longer available',409);
      const previous=conversationId?await conversations.get(conversationId):undefined,scope:QueryScope={};for(const key of ['after','before','deviceId','timeZone','evidenceIds','anchorEvidenceIds','anchorMaterialRef'] as const)if(prepared[key]!==undefined)Object.assign(scope,{[key]:prepared[key]});
      if(prepared.historicalSelection)Object.assign(scope,prepared.historicalSelection);
      return await conversations.append(previous,{question,...scope,attachments:prepared.directImages?.filter(image=>attachmentIds.includes(image.id)).map(({id,name,mimeType})=>({id,name,mimeType}))},result);
    },
    failure:async (body:unknown,error:unknown,work:QueryWork)=>{
      const {conversationId,question,evidenceIds,anchorEvidenceIds,anchorMaterialRef,...selected}=parseQueuedQuery(body),scope:QueryScope={...(evidenceIds?{evidenceIds}:{}),...(anchorEvidenceIds?{anchorEvidenceIds}:{}),...(anchorMaterialRef?{anchorMaterialRef}:{})};for(const key of ['after','before','deviceId','timeZone'] as const)if(selected[key]!==undefined&&selected[key]!==null)scope[key]=selected[key]!;
      const failure=safeError(error),message=await assertMessage(work.id.slice('query:'.length),body);
      if(message){
        await conversations.fail(message.id,{code:failure.category,message:failure.message},{expectedVersion:message.version});
        return {conversationId:message.conversationId,turnId:message.id};
      }
      if(await getRuns().messageReceipt(work.id))throw new StoreError('Conversation message is no longer available',409);
      return await conversations.appendFailure(conversationId?await conversations.get(conversationId):undefined,{question,...scope},{code:failure.category,message:failure.message});
    },
  };
}

/** Direct in-process QueryRuns and its Ask receipts live only inside this plugin
 * scope. Each activation constructs them over the same store; a stop fences
 * late commits and a later start reopens the same durable receipts. */
export function createQueryRunsPlatform(dependencies:QueryRunDependencies):QueryRunsPlatform{
  let phase:'created'|'prepared'|'active'|'quiescing'|'stopped'|'disposed'='created';
  let current:Generation|undefined,closing:Promise<void>|undefined,stopping:Promise<void>|undefined,starting:Promise<void>|undefined;
  const read=()=>{
    if(!current||!['prepared','active','quiescing'].includes(phase))throw unavailable();
    return current.runs;
  };
  const write=()=>{
    if(!current||phase!=='active')throw unavailable();
    return current.runs;
  };
  const open=async():Promise<Generation>=>{
    let runs!:QueryRuns;
    runs=new QueryRuns(dependencies.store,createRunCallbacks(dependencies,()=>runs,dependencies.queryRuntime()),{
      interactiveConcurrency:()=>dependencies.runtimeSettings.execution().interactiveConcurrency,
    });
    await runs.initialize();
    return {runs,queue:new ConversationQueue(dependencies,runs)};
  };
  const port:QueryRunsPort=Object.freeze({
    list:()=>read().list(),
    get:(id:string)=>read().get(id),
    subscribe:(id:string,listener:Parameters<QueryRuns['subscribe']>[1])=>read().subscribe(id,listener),
    start:(id:string,input:unknown,deadline:RunDeadline={})=>write().start(id,input,deadline),
    cancel:(id:string)=>read().cancel(id),
    quiesce:()=>{current?.runs.quiesce();},
    interrupt:()=>{current?.runs.interrupt();},
  });
  const stop=async(reason?:StopReason)=>{
    if(phase==='stopped'||phase==='disposed')return;
    if(phase==='created'){phase='stopped';return;}
    phase='quiescing';
    const owned=current;current=undefined;
    const errors:unknown[]=[];
    await owned?.queue.close();
    if(owned){
      try{
        if(reason==='shutdown'){owned.runs.interrupt();await owned.runs.close();}
        else await owned.runs.stop();
      }catch(error){errors.push(error);}
    }
    phase='stopped';
    if(errors.length)throw new AggregateError(errors,'Query runs stop failed');
  };
  const close=()=>closing??=(async()=>{
    const errors:unknown[]=[];
    try{await stop('shutdown');}catch(error){errors.push(error);}
    phase='disposed';
    if(errors.length)throw new AggregateError(errors,'Query runs disposal failed');
  })();
  return Object.freeze({
    port,
    get queryRuns(){if(!current)throw unavailable();return current.runs;},
    get conversationQueue(){if(!current||!['active','quiescing'].includes(phase))throw unavailable();return current.queue;},
    async prepare(){
      if(phase!=='created')throw unavailable();
      try{current=await open();phase='prepared';}
      catch(error){current=undefined;throw error;}
    },
    start(){
      if(phase==='active')return;
      if(phase==='prepared'){phase='active';current!.queue.start();return;}
      if(phase==='stopped'){
        // Reopen over the same durable receipts; routes and the facade stay mounted.
        return starting ??=open().then(generation=>{current=generation;phase='active';generation.queue.start();}).finally(()=>{starting=undefined;});
      }
      throw unavailable();
    },
    async quiesce(_reason?:StopReason){if(phase==='active'){phase='quiescing';const drained=current?.queue.close();current?.runs.quiesce();await drained;}},
    stop:(reason?:StopReason)=>{stopping ??= stop(reason);return stopping.then(()=>{stopping=undefined;});},
    dispose:close,
    close,
  });
}
