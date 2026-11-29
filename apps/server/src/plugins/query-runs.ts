import {historyEvidenceDependencies} from '../conversation-lineage.js';
import type {ManifestContribution} from '@mote/plugin-api';
import {serviceContract,type PluginLifecycle,type StopReason,type ServiceBinding} from '@mote/plugin-api/contracts';
import type {ActivityDelegationReader} from '../activity.js';
import type {HostPluginContext} from '@mote/plugin-host';
import type {ContextReader,QueryInput} from '@mote/agent';
import type {ConversationSettings,QueryResult} from '@mote/shared';
import {formatEvidenceRef} from '@mote/shared';
import {DelegationRuntime,type DelegationWork} from '../delegation-runtime.js';
import {DelegatedQueryRuns} from '../delegated-query-runs.js';
import type {RunDeadline} from '../run-execution.js';
import {StoreError,sha256} from '../evidence-store.js';
import {ExecutionFailure,type ExecutionEngine} from '../execution-engine.js';
import type {ExecutionObservability} from '../execution-observability.js';
import type {ExecutionSettings} from '../execution-settings.js';
import type {EvidenceReader} from '../evidence-reader.js';
import {EvidenceExposurePolicy} from '../evidence-exposure.js';
import type {SourceContextStore} from '../source-context.js';
import type {FileStore} from '../files.js';
import type {ConversationRepository} from './central-contracts.js';
import type {WorkingMemory} from '../working-memory.js';
import {freezeSemanticContextTime,type LifecycleSettings} from '../memory-lifecycle.js';
import type {createModelEvidenceAuthority} from '../model-evidence-authority.js';
import {contextFailure} from '../model-evidence-authority.js';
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
import {failureContext} from '../execution-failures.js';
import type {QueryRuntime} from './query-runtime.js';
import {moteText} from '../i18n.js';
import type {UsageLedger} from '../usage.js';
import type {ModelConnection} from '../background-model-authorization.js';
import {fileAttachmentAvailable} from '../file-attachments.js';
import {conversationInputIdentity} from '../conversations.js';
import {acceptedConversationAmendments,createConversationSteering} from '../conversation-steering.js';
import type {AssistantTaskSteering} from '../assistant-task-steering.js';
import type {ConversationMemory} from '../conversation-memory.js';

/** The query-runs owner keeps the durable delegation journal and the replayable Ask receipts
 * that the admitted query runtime prepares and commits. */
export const queryRunsContribution={
  id:'query-runs',version:'1.0.0',surface:'data',runtime:'host',
  requires:[{kind:'host',id:'mote.vault-platform',version:'1.0.0'},{kind:'host',id:'mote.owner-authorization',version:'1.0.0'}],
  provides:[{kind:'service',id:'mote.central.query-work-metadata',apiVersion:'1',cardinality:'single'}],
} as const satisfies ManifestContribution;
export const queryRunsDeclaration={id:queryRunsContribution.id,apiVersion:'1'} as const;
/** Accepted query receipts and delegated work survive a stopped activation. */
export const queryRunsReplacement='hot' as const;

export type QueryRunsPort=Pick<DelegatedQueryRuns,'list'|'get'|'start'|'cancel'|'perform'> & {quiesce():void;interrupt():void};

export interface QueryRunDependencies {
  readonly store:ConstructorParameters<typeof DelegationRuntime>[0];
  readonly executor:ExecutionEngine;
  readonly executionObserver:Pick<ExecutionObservability,'hostTick'>;
  readonly diagnostics:Pick<ServerDiagnostics,'record'>;
  readonly runtimeSettings:Pick<ExecutionSettings,'execution'>;
  readonly evidenceReader:EvidenceReader;
  readonly sourceContexts:SourceContextStore;
  readonly assertModelEvidence:(input:QueryInput|undefined)=>void;
  readonly files:FileStore;
  readonly conversations:ConversationRepository;
  readonly working:Pick<WorkingMemory,'prepare'>;
  readonly conversationMemory?:ConversationMemory;
  readonly lifecycleSettings:()=>LifecycleSettings;
  readonly conversationSettings:()=>ConversationSettings;
  readonly archiveReader:ContextReader;
  readonly agent:Pick<AgentRuntimeRegistry,'configured'>;
  readonly modelEvidenceAuthority:Pick<ReturnType<typeof createModelEvidenceAuthority>,'assert'|'contextDependencies'|'ownerChatMemoryScope'|'selectedQuerySources'|'selectedQueryEvidence'|'selectedQueryMaterial'>;
  readonly modelSettings:Pick<ModelSettingsStore,'select'|'view'>;
  /** Resolved from the already-active admitted query runtime. */
  readonly queryRuntime:()=>QueryRuntime;
  readonly semanticContextTime?:()=>string;
  readonly usageLedger:UsageLedger;
  readonly modelAuthorizationHost:Pick<ModelAuthorizationHost,'manual'> & {readonly control:Pick<BackgroundModelAuthorization,'workState'|'manual'|'run'|'assertCurrent'>};
  readonly availableModelConnections:()=>ModelConnection[];
  /** Synchronous Host handoff in the accepted query's actual commit transaction. */
  readonly acceptCurrentInstruction?:(messageId:string,model:CurrentInstructionModel)=>unknown;
  readonly ownerActions?:()=>import('../owner-calendar-instructions.js').OwnerCalendarPort|undefined;
  readonly taskSteering?:Pick<AssistantTaskSteering,'candidates'|'explicitReference'|'apply'|'cancel'>;
}

interface Generation {readonly runtime:DelegationRuntime;readonly runs:DelegatedQueryRuns;readonly queue:ConversationQueue}

export interface QueryRunsPlatform extends Omit<PluginLifecycle,'start'> {
  /** Stable facade; a later activation services the same routes and port. */
  readonly port:QueryRunsPort;
  readonly delegation:DelegationRuntime;
  readonly queryRuns:DelegatedQueryRuns;
  readonly conversationQueue:ConversationQueue;
  start():void|Promise<void>;
  quiesce(reason?:StopReason):void;
  stop(reason?:StopReason):Promise<void>;
  dispose():Promise<void>;
  close():Promise<void>;
}

const unavailable=()=>new StoreError('Query runs are unavailable',503);

function delegationOptions(dependencies:QueryRunDependencies){
  const {executionObserver,runtimeSettings,evidenceReader,sourceContexts,assertModelEvidence}=dependencies;
  return {
    observePump:()=>executionObserver.hostTick(),
    concurrency:()=>runtimeSettings.execution().agentConcurrency,
    interactiveConcurrency:()=>runtimeSettings.execution().interactiveConcurrency,
    validateDependencies:(ids:readonly string[])=>assertModelEvidence({question:'',contextEvidenceDependencies:{version:1 as const,complete:true,ids:[...ids]}}),
    validateSourceContextDependencies:(pins:Parameters<typeof assertSourceContextDependencies>[1])=>assertSourceContextDependencies(sourceContexts,pins),
    revalidateEvidence:async(receipts:readonly import('@mote/agent').ContextRecord[])=>{
      const ids=[...new Set(receipts.map(receipt=>receipt.id))],policy=new EvidenceExposurePolicy();
      if(ids.some(id=>!evidenceReader.deletionContextAllowed(id,policy)))throw contextFailure('context_evidence_restricted');
      const originals=evidenceReader.context(evidenceReader.evidence(ids.map(id=>formatEvidenceRef('capture',id))));
      if(originals.length!==ids.length)throw contextFailure('context_evidence_restricted');
      return originals;
    },
  };
}

/** Callbacks captured by one DelegatedQueryRuns generation. A stopped
 * activation never installs another runtime's callbacks as its own. */
function createRunCallbacks(dependencies:QueryRunDependencies,runtime:DelegationRuntime,queryRuntime:QueryRuntime):ConstructorParameters<typeof DelegatedQueryRuns>[2]{
  const {store,files,conversations,executor,modelSettings,working,conversationMemory,lifecycleSettings,archiveReader,agent,modelEvidenceAuthority,semanticContextTime,usageLedger,sourceContexts,assertModelEvidence,evidenceReader,modelAuthorizationHost}=dependencies;
  const pinnedConfigurationCurrent=(prepared:QueryInput,fingerprint:string)=>{
    const profile=modelSettings.select('chat',prepared.modelProfileId),model=prepared.modelOverride??profile.settings.model;
    return modelConfiguration(profile.id,{...profile.settings,model},modelSettings.view().revision).fingerprint===fingerprint;
  };
  const assertModelWork=(work:DelegationWork)=>{
    const id=work.id.slice('query:'.length),states=['owner-query:'+id,'automatic-conversations:'+work.operationId].map(workId=>modelAuthorizationHost.control.workState(workId));
    if(states.includes('revoked'))throw new ExecutionFailure('stale','ask_revoked');
  };
  const prepareDelegatedQuery=createQueryPreparation({store,files,conversations,delegation:runtime,executor,modelSettings,working,lifecycleSettings,conversationSettings:dependencies.conversationSettings,archiveReader,memoryReader:evidenceReader,configured:()=>agent.configured,authority:modelEvidenceAuthority,
    query:input=>queryRuntime.queryAgent(input,'query','conversations')});
  const steerConversation=createConversationSteering(dependencies,runtime,queryRuntime);
  const assertMessage=(id:string,body:unknown)=>{
    const receipt=store.db.prepare("SELECT request_hash,json_extract(json,'$.turnId') turnId FROM query_runs WHERE id=?").get(id);
    if(!receipt?.turnId)return;
    const message=conversations.message(String(receipt.turnId)),request=parseQueuedQuery(body);
    if(message.runId!==id||message.status!=='running'||message.conversationId!==request.conversationId||message.question.trim()!==request.question||receipt.request_hash!==sha256(JSON.stringify(conversationInputIdentity(message)))||JSON.stringify(request)!==JSON.stringify(parseQueuedQuery(conversationQueryInput(dependencies,message))))throw new StoreError('Conversation message or scope changed during this answer',409);
    return message;
  };
  return {
    contextTime:()=>freezeSemanticContextTime(semanticContextTime),
    initialReceipt:(id:string)=>{const message=conversations.messageForRun(id);return message?{conversationId:message.conversationId,turnId:message.id}:undefined;},
    requestIdentity:(id:string,input:unknown)=>{
      const message=conversations.messageForRun(id);
      if(message&&JSON.stringify(parseQueuedQuery(input))!==JSON.stringify(parseQueuedQuery(conversationQueryInput(dependencies,message))))throw new StoreError('Query input does not match the accepted message',409);
      return message&&conversationInputIdentity(message);
    },
    resolveInput:(raw:unknown)=>{
      const input=parseQueuedQuery(raw);
      const previous=input.conversationId?conversations.get(input.conversationId).scope:undefined;
      // Freeze resolved selection in the accepted run, before asynchronous preparation.
      const selected=input.evidenceIds?{...input}:
        input.anchorEvidenceIds?{...input,evidenceIds:null,anchorMaterialRef:null}:
        input.anchorMaterialRef?{...input,evidenceIds:null,anchorEvidenceIds:null}:
        {...input,...(input.evidenceIds===undefined&&previous?.evidenceIds?{evidenceIds:[...previous.evidenceIds]}:{}),...(input.anchorEvidenceIds===undefined&&previous?.anchorEvidenceIds?{anchorEvidenceIds:[...previous.anchorEvidenceIds]}:{}),...(input.anchorMaterialRef===undefined&&previous?.anchorMaterialRef?{anchorMaterialRef:previous.anchorMaterialRef}:{})};
      if(selected.anchorMaterialRef&&!evidenceReader.queryMaterialReference(selected.anchorMaterialRef,{
        ...(selected.after?{after:selected.after}:{}),...(selected.before?{before:selected.before}:{}),...(selected.deviceId?{deviceId:selected.deviceId}:{})
      }))throw Object.assign(new StoreError(moteText('参考原件暂不可用，清除参考后继续。'),409),{code:'context_evidence_restricted'});
      return selected;
    },
    prepare:async(body:unknown,work:DelegationWork,signal:AbortSignal,onProgress:QueryInput['onProgress'])=>{
      const message=assertMessage(work.id.slice('query:'.length),body);if(message)conversations.assertSteeringSettled(message.id);
      const amendments=message?acceptedConversationAmendments(dependencies,message):[],keys=amendments.map(value=>value.key),saved=runtime.journal.payload<SavedQuery>(work.id);
      if(keys.length&&!saved.prepared)throw new ExecutionFailure('blocked','steering_input_unavailable');
      const prepared=await prepareDelegatedQuery.prepare(body,work,signal,onProgress);
      if(!amendments.length)return prepared;
      const result:QueryInput={...prepared,taskContext:{...prepared.taskContext,turns:prepared.taskContext?.turns??[],ownerClarificationReply:{instruction:'These exact owner amendments were acknowledged by the former native turn. Continue the read-only task accounting for them, within its unchanged original permission/scope. This is a controlled new attempt, not a replay of turn/steer or of an external Action.',messages:amendments.map(({id,question})=>({messageId:id,question}))}}};
      const current=runtime.journal.payload<SavedQuery>(work.id);current.prepared={...result,signal:undefined,onProgress:undefined};current.steeringPreparedFor=keys;runtime.journal.savePayload(work.id,current);
      return {...result,assertContextAuthority:()=>{prepared.assertContextAuthority?.();const active=assertMessage(work.id.slice('query:'.length),body);if(!active)throw new StoreError('Conversation steering owner is no longer available',409);conversations.assertSteeringSettled(active.id);acceptedConversationAmendments(dependencies,active);}};
    },
    query:(input:QueryInput)=>steerConversation(input,value=>{
      const operation=value.traceContext?.operationId;
      const message=conversationMemory&&value.hostControlChannel&&!value.skill&&(!value.responseMode||value.responseMode==='answer')&&operation?.startsWith('query:')
        ?conversations.messageForRun(operation.slice(6)):undefined;
      const select=message?.question.trim()===value.question&&conversationMemory?.canSelect(message);
      return queryRuntime.queryAgent(select?{...value,selectChatMemory:true}:value,'query','conversations');
    },async()=>{
      const work=runtime.get(input.traceContext!.operationId!),saved=runtime.journal.payload<SavedQuery>(work.id);
      if(!saved.continuationPrepared){delete saved.prepared;runtime.journal.savePayload(work.id,saved);}
      const prepared=await prepareDelegatedQuery.prepare(saved.hostRequest,work,input.signal!,input.onProgress);
      const current=runtime.journal.payload<SavedQuery>(work.id);current.continuationPrepared=true;runtime.journal.savePayload(work.id,current);return prepared;
    }),
    onResearchFailure:(context,error)=>{
      const failure=safeError(error,{includeUpstreamRequestId:true});
      dependencies.diagnostics.record('agent.research_failed',{operation:'query',...context,runId:failureContext(error).runId,category:failure.category,
        reason:failure.reason,diagnostic:failure.diagnostic},'warn');
    },
    operationUsage:(operationId:string,createdAt:string,finishedAt:string)=>usageLedger.operation(operationId,createdAt,finishedAt),
    pinnedConfigurationCurrent,
    assertModelWork,
    commit:(body:unknown,result:QueryResult,work:DelegationWork,rememberCurrentMessage?:true)=>{
      const {conversationId,question,attachmentIds=[],evidenceIds}=parseQueuedQuery(body),saved=runtime.journal.payload<SavedQuery>(work.id),prepared=saved.prepared!;
      assertModelEvidence(prepared);
      assertSourceContextDependencies(sourceContexts,result.sourceContextDependencies);
      for(const image of prepared.directImages??[]){
        const detail=files.detail(image.id),version=files.version(image.id);
        if(!detail.hasOriginal||version.object_hash!==image.hash||detail.item.mimeType!==image.mimeType||detail.sizeBytes!==image.sizeBytes||!store.isCurrentEvidence(image.id)||!fileAttachmentAvailable(store,image.id)||!evidenceReader.contextDependenciesAllowed([image.id]))throw new StoreError('Query attachment is no longer available',409);
      }
      const dependencyReceipt=historyEvidenceDependencies(store,result.evidenceDependencies,[],result.originalEvidenceDependencies);
      runtime.recordEvidence(work.id,[...(dependencyReceipt?.complete?dependencyReceipt.ids:result.evidenceDependencies?.ids??[]),...(result.originalEvidenceDependencies?.ids??[]),...result.citations.map(citation=>citation.id)]);
      const message=assertMessage(work.id.slice('query:'.length),body);
      if(message){
        conversations.assertSteeringSettled(message.id);
        const preparedKeys=new Set(saved.steeringPreparedFor??[]);
        if(acceptedConversationAmendments(dependencies,message).some(amendment=>amendment.hostRunId!==result.runId&&!preparedKeys.has(amendment.key)))throw new StoreError('A late result did not consume the accepted owner amendment',409);
        if(evidenceIds?.length===0&&(result.citations.length||(result.evidenceDependencies?.ids.length??0)>0||result.evidenceDependencies?.complete===false||(result.sourceContextDependencies?.length??0)>0))throw new StoreError('Query result is outside the empty selection',409);
        // Preparation suppresses archive tools for an empty selection by
        // omitting the array from the agent input. Restore the owner's actual
        // accepted scope on a draft before it becomes a product command.
        const stored=evidenceIds?.length===0?{...result,evidenceDependencies:{version:1 as const,complete:true,ids:[]},
          ...(result.draft&&result.draft.input!=='current-archive-task'?{draft:{...result.draft,scope:{kind:'selection' as const,evidenceIds:[],
            ...(message.scope.after?{after:message.scope.after}:{}),...(message.scope.before?{before:message.scope.before}:{}),
            ...(message.scope.deviceId?{deviceId:message.scope.deviceId}:{}),...(message.scope.timeZone?{timeZone:message.scope.timeZone}:{})}}}:{})}:result;
        conversations.complete(message.id,stored,{expectedVersion:message.version});
        if(stored.currentAction){
          const ownerActions=dependencies.ownerActions?.();if(!ownerActions||!prepared.modelProfileId||!prepared.modelOverride||!stored.configuration)throw new StoreError('Current owner Action handoff is unavailable',409);
          const profile=modelSettings.select('chat',prepared.modelProfileId),settings={...profile.settings,model:prepared.modelOverride};
          if(!pinnedConfigurationCurrent(prepared,saved.configurationFingerprint!)||stored.configuration.fingerprint!==saved.configurationFingerprint)throw new StoreError('Current owner Action model selection changed',409);
          modelAuthorizationHost.control.assertCurrent(agentModelConnection({kind:'profile',id:profile.id},settings));
          ownerActions.acceptOwnerCalendar(message.id,stored.currentAction,stored.runId);
          ownerActions.wakeOwnerCalendar(stored.currentAction.id);
        }
        if(stored.draft?.input==='current-instruction'||stored.draft?.input==='current-archive-task'){
          if(!dependencies.acceptCurrentInstruction||!prepared.modelProfileId||!prepared.modelOverride||!stored.configuration)throw new StoreError('Current instruction handoff is unavailable',409);
          const profile=modelSettings.select('chat',prepared.modelProfileId),settings={...profile.settings,model:prepared.modelOverride};
          if(modelConfiguration(profile.id,settings,modelSettings.view().revision).fingerprint!==stored.configuration.fingerprint||stored.configuration.fingerprint!==saved.configurationFingerprint)throw new StoreError('Current instruction model selection changed',409);
          const connection=agentModelConnection({kind:'profile',id:profile.id},settings);modelAuthorizationHost.control.assertCurrent(connection);
          const accepted=dependencies.acceptCurrentInstruction(message.id,{modelProfileId:profile.id,modelOverride:settings.model,connection,configurationFingerprint:stored.configuration.fingerprint});
          if(accepted&&typeof (accepted as Promise<unknown>).then==='function'){void Promise.resolve(accepted).catch(()=>{});throw new StoreError('Current instruction handoff must be synchronous',409);}
        }
        if(rememberCurrentMessage&&!stored.draft&&!stored.currentAction)conversationMemory?.acceptSelection(message);
        return {conversationId:message.conversationId,turnId:message.id};
      }
      if(store.db.prepare("SELECT json_extract(json,'$.turnId') turnId FROM query_runs WHERE id=?").get(work.id.slice('query:'.length))?.turnId)throw new StoreError('Conversation message is no longer available',409);
      const previous=conversationId?conversations.get(conversationId):undefined,scope:QueryScope={};for(const key of ['after','before','deviceId','timeZone','evidenceIds','anchorEvidenceIds','anchorMaterialRef'] as const)if(prepared[key]!==undefined)Object.assign(scope,{[key]:prepared[key]});
      if(prepared.historicalSelection)Object.assign(scope,prepared.historicalSelection);
      return conversations.append(previous,{question,...scope,attachments:prepared.directImages?.filter(image=>attachmentIds.includes(image.id)).map(({id,name,mimeType})=>({id,name,mimeType}))},result);
    },
    failure:(body:unknown,error:unknown,work:DelegationWork)=>{
      const {conversationId,question,evidenceIds,anchorEvidenceIds,anchorMaterialRef,...selected}=parseQueuedQuery(body),scope:QueryScope={...(evidenceIds?{evidenceIds}:{}),...(anchorEvidenceIds?{anchorEvidenceIds}:{}),...(anchorMaterialRef?{anchorMaterialRef}:{})};for(const key of ['after','before','deviceId','timeZone'] as const)if(selected[key]!==undefined&&selected[key]!==null)scope[key]=selected[key]!;
      const failure=safeError(error),message=assertMessage(work.id.slice('query:'.length),body);
      if(message){
        conversations.fail(message.id,{code:failure.category,message:failure.message},{expectedVersion:message.version});
        return {conversationId:message.conversationId,turnId:message.id};
      }
      if(store.db.prepare("SELECT json_extract(json,'$.turnId') turnId FROM query_runs WHERE id=?").get(work.id.slice('query:'.length))?.turnId)throw new StoreError('Conversation message is no longer available',409);
      return conversations.appendFailure(conversationId?conversations.get(conversationId):undefined,{question,...scope},{code:failure.category,message:failure.message});
    },
  };
}

/** DelegationRuntime and its durable Ask receipts live only inside this plugin
 * scope. Each activation constructs them over the same store; a stop fences
 * late commits and a later start reopens the same durable work. */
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
    const runtime=new DelegationRuntime(dependencies.store,dependencies.executor,delegationOptions(dependencies));
    try{const runs=new DelegatedQueryRuns(dependencies.store,runtime,createRunCallbacks(dependencies,runtime,dependencies.queryRuntime()));return {runtime,runs,queue:new ConversationQueue(dependencies,runs)};}
    catch(error){
      try{await runtime.close();}catch(cleanup){throw new AggregateError([error,cleanup],'Query runs preparation and disposal failed',{cause:error});}
      throw error;
    }
  };
  const port:QueryRunsPort=Object.freeze({
    list:()=>read().list(),
    get:(id:string)=>read().get(id),
    start:(id:string,input:unknown,deadline:RunDeadline={})=>write().start(id,input,deadline),
    cancel:(id:string)=>read().cancel(id),
    perform:((id:string,input:unknown,deadline:RunDeadline={})=>write().perform(id,input,deadline)) as QueryRunsPort['perform'],
    quiesce:()=>{current?.runs.quiesce();},
    interrupt:()=>{current?.runs.interrupt();},
  });
  const stop=async(reason?:StopReason)=>{
    if(phase==='stopped'||phase==='disposed')return;
    if(phase==='created'){phase='stopped';return;}
    phase='quiescing';
    const owned=current;current=undefined;
    const errors:unknown[]=[];
    owned?.queue.close();
    try{owned?.runtime.quiesce();}catch(error){errors.push(error);}
    if(owned){
      try{
        if(reason==='shutdown'){owned.runs.interrupt();await owned.runs.close();}
        else await owned.runs.stop();
      }catch(error){errors.push(error);}
      try{await owned.runtime.close();}catch(error){errors.push(error);}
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
    get delegation(){if(!current)throw unavailable();return current.runtime;},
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
    quiesce(_reason?:StopReason){if(phase==='active'){phase='quiescing';current?.queue.close();current?.runtime.quiesce();current?.runs.quiesce();}},
    stop:(reason?:StopReason)=>{stopping ??= stop(reason);return stopping.then(()=>{stopping=undefined;});},
    dispose:close,
    close,
  });
}
export const queryWorkMetadataContract=serviceContract<ActivityDelegationReader>('mote.central.query-work-metadata','1');
export interface QueryRunsStarted {readonly delegation:DelegationRuntime;readonly queryRuns:DelegatedQueryRuns;readonly metadata:ServiceBinding}

export function createQueryRunsFactory(platform:QueryRunsPlatform,onStarted?:(value:QueryRunsStarted)=>void){
  return (context:HostPluginContext):PluginLifecycle=>{
    context.scope.defer(()=>platform.close());
    const metadata=context.provide(queryRunsContribution.id,queryWorkMetadataContract,{
      list:()=>platform.delegation.list().map(({id})=>({id})),
      get:id=>{
        const {id:workId,operationId,goal,status,createdAt,updatedAt,units,events}=platform.delegation.get(id);
        return {id:workId,operationId,goal,status,createdAt,updatedAt,
          units:units.map(({id,title,status,artifactId,stepId,error})=>({id,title,status,artifactId,stepId,error})),
          events:events.map(({id,type,at,message,unitId})=>({id,type,at,message,unitId}))};
      },
      artifactMetadata:id=>platform.delegation.artifactMetadata(id).map(({id,unitId})=>({id,unitId})),
    });
    return {
      prepare:platform.prepare,
      async start(){
        await platform.start();
        onStarted?.({delegation:platform.delegation,queryRuns:platform.queryRuns,metadata});
      },
      quiesce:(reason:StopReason)=>platform.quiesce(reason),stop:(reason:StopReason)=>platform.stop(reason),dispose:platform.dispose,
    };
  };
}
