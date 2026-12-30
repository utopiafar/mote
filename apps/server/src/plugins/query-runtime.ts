import {chatCalendarAnswer} from '../chat-calendar-answer.js';
import {withQueryAuthority} from '../query-authority.js';
import {asyncFlatMap} from '../async-collections.js';
import {modelPrompt} from '../model-prompt.js';
import {randomUUID} from 'node:crypto';
import {ConversationRuntimeControls} from '../conversation-runtime-controls.js';
import type {PluginLifecycle,StopReason} from '@mote/shared/plugin-contracts';
import {AgentNotConfiguredError,AgentResponseError,AgentTimeoutError,AgentYieldError,createHostReportFiles,prepareTaskContext,type AgentAnswer,type AgentProgress,type AgentTraceEvent,type QueryInput} from '@mote/agent';
import {ProviderFailure,errorDiagnostics,type InsightSnapshot,type QueryResult} from '@mote/shared';
import type {QueryScope as ReaderQueryScope} from '../query-scope.js';
import type {AgentRunFinalizer,ModelQueryInput,QueryRunLease} from '../query-agent.js';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import type {ExecutionEngine} from '../execution-engine.js';
import {ExecutionFailure} from '../execution-engine.js';
import {modelConfiguration} from '../model-configuration.js';
import {queryModelBudget,type CliWindowHost} from '../query-model-budget.js';
import {createMemoryModelAuthorityJobReader} from '../memory-model-authority.js';
import {createHostRunUsageObserver} from '../agent-runtime-events.js';
import {retainFailureContext} from '../execution-failures.js';

/** Own only this host deadline; an earlier caller cancellation keeps its reason. */
export function agentDeadline(parent:AbortSignal|undefined,timeoutMs:number|null):{signal:AbortSignal|undefined;dispose:()=>void}{
  const control=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  const dispose=()=>{if(timer!==undefined){clearTimeout(timer);timer=undefined;}parent?.removeEventListener('abort',cancel);};
  const cancel=()=>{dispose();control.abort(parent!.reason);};
  if(parent?.aborted)cancel();
  else {
    parent?.addEventListener('abort',cancel,{once:true});
    if(timeoutMs!==null){timer=setTimeout(()=>{dispose();control.abort(new AgentTimeoutError());},timeoutMs);timer.unref();}
  }
  return {signal:control.signal,dispose};
}
import {resolveDependencies,combineDependencies} from '../conversation-lineage.js';
import {assertSourceContextDeclarationsIntact,assertSourceContextDependencies,combineSourceContextDependencies} from '../source-context-lineage.js';
import {moteText,requestLocale} from '../i18n.js';
import {insightOutputFormat,insightResult,validateInsightOutput} from '../insights.js';
import {contextFailure} from '../model-evidence-authority.js';
import type {QueryScope} from '../query-scope.js';
import {safeError,type ServerDiagnostics,type AgentTraceContext} from '../diagnostics.js';
import type {ServerLifecycle} from '../assembly/lifecycle.js';
import type {ConcurrencyGate} from '../concurrency.js';
import type {ModelSettingsStore} from '../model-settings.js';
import type {AgentRuntimeRegistry} from '../agent-runtime-registry.js';
import type {BackgroundModelAuthorization,AutomaticModelPurpose} from '../background-model-authorization.js';
import {sourceModelIdentity} from '../model-authorization-host.js';
import type {ModelAuthorizationHost} from '../model-authorization-host.js';
import type {createModelEvidenceAuthority} from '../model-evidence-authority.js';
import type {SourceContextStore} from '../source-context.js';
import type {Conversations} from '../conversations.js';
import type {ObservabilityAssembly} from './observability-platform.js';
import {assistantDraftScope,currentArchiveTaskScope,type AssistantDrafts} from '../assistant-drafts.js';
import {currentInstructionRequestId} from '../assistant-current-instruction.js';
import type {ConversationActionHandoff} from '../owner-calendar-control.js';
import type {QueryDomain} from './central-contracts.js';

/** PostgreSQL session owned by the vault. Query preparation and publication read
 * evidence revisions and execution fences through this borrowed repository. */
export type QueryRuntimeStore=Store;

/** Interactive chat answers one question, so it converges on a bounded tool
 * budget instead of spending the adapter's full turn allowance on idle rounds.
 * Insight and memory batches keep the adapter default. */
const INTERACTIVE_CHAT_TOOL_CALLS=20;

export interface QueryRuntimeDependencies {
  readonly store:QueryRuntimeStore;
  readonly lifecycle:ServerLifecycle;
  readonly diagnostics:ServerDiagnostics;
  readonly modelAuthorization:Pick<BackgroundModelAuthorization,'bindCurrentStep'|'assertCurrent'>;
  readonly modelAuthorizationHost:Pick<ModelAuthorizationHost,'automatic'|'evidenceTriggers'|'queryTriggers'|'manual'>;
  readonly executor:Pick<ExecutionEngine,'get'>;
  readonly modelSettings:Pick<ModelSettingsStore,'select'|'view'>;
  readonly cliRuntimeHost?:CliWindowHost;
  readonly agent:Pick<AgentRuntimeRegistry,'configured'|'query'> & Partial<Pick<AgentRuntimeRegistry,'loginSignal'>>;
  readonly observabilityAssembly:Pick<ObservabilityAssembly,'admittedUsage'>;
  readonly modelEvidenceAuthority:Pick<ReturnType<typeof createModelEvidenceAuthority>,'contextDependencies'|'sourceContextDependencies'|'ownerChatMemoryScope'|'assertOwnerChatMemoryBodies'|'answerNeedsQualification'|'pinProcessingEvidence'|'selectedQuerySources'>;
  readonly assertModelEvidence:(input:QueryInput|undefined)=>Promise<void>;
  readonly sourceContexts:SourceContextStore;
  readonly conversations:Pick<Conversations,'assertHistoryContext'|'historyOriginalDependencies'|'message'|'messageForRun'>;
  readonly assistantDrafts:Pick<AssistantDrafts,'capabilities'|'issue'>;
  readonly conversationAction?:()=>Pick<ConversationActionHandoff,'offer'>|undefined;
}

export interface QueryRuntime {
  readonly controls:ConversationRuntimeControls;
  readonly activeQueries:ReadonlySet<Promise<QueryResult>>;
  withQueryModelAuthority:<T>(input:QueryInput,moduleId:string,task:(signal:AbortSignal)=>Promise<T>)=>Promise<T>;
  queryAgent:(input:QueryInput,operation?:'query'|'insight',moduleId?:string,usageOwner?:'query'|'caller')=>Promise<QueryResult>;
  insight:(range:QueryScope&{prompt?:string;modelProfileId?:string},onProgress?:QueryInput['onProgress'],signal?:AbortSignal,operationId?:string,snapshot?:InsightSnapshot)=>Promise<ReturnType<typeof insightResult>>;
  /** Settle every accepted model run before the owning activation is released. */
  close():Promise<void>;
}

/** The admitted query path: automatic model authority, per-query run
 * accounting, trace/usage observation and the insight entry. Preparation and
 * receipts enter through the same plugin activation. */
export function createQueryRuntime(dependencies:QueryRuntimeDependencies):QueryRuntime {
  const {store,lifecycle,diagnostics,modelAuthorization,modelAuthorizationHost,executor,modelSettings,agent,observabilityAssembly,assertModelEvidence,sourceContexts,assistantDrafts,conversations}=dependencies;
  const {contextDependencies,sourceContextDependencies,ownerChatMemoryScope,assertOwnerChatMemoryBodies,pinProcessingEvidence}=dependencies.modelEvidenceAuthority;
  const memoryModelAuthorityJobs=createMemoryModelAuthorityJobReader(store);
  const activeQueries=new Set<Promise<QueryResult>>();
  const controls=new ConversationRuntimeControls();
  async function withQueryModelAuthority<T>(input:QueryInput,moduleId:string,task:(signal:AbortSignal)=>Promise<T>){
    const job=input.traceContext?.jobId?await memoryModelAuthorityJobs.modelAuthorityJob(input.traceContext.jobId):undefined;
    const grants=job?.automaticGrants??[];
    const candidates=()=>grants.length?grants.map(grant=>sourceModelIdentity(grant.sourceId,grant.inputKey)):job?modelAuthorizationHost.evidenceTriggers(job.evidenceIds):modelAuthorizationHost.queryTriggers(input);
    // Each owner-selected recipe is an independent prospective consumer. Its
    // immutable input grant scope prevents one sibling from consuming another's
    // trigger, without letting retries mint a new purpose from their job ID.
    const memoryScope=grants[0]?.scope;
    if(memoryScope&&grants.some(grant=>grant.scope!==memoryScope))throw new StoreError('Memory job mixes recipe authorization scopes',409);
    const purpose:AutomaticModelPurpose=moduleId==='memories'&&memoryScope?`memory:${memoryScope}`:moduleId==='activity'?'activity':moduleId==='actions'?'actions':moduleId==='insights'?'insight':moduleId==='memories'?'memory':moduleId==='semantic'?'semantic':'working';
    const id=job?'automatic-memory:'+job.id:'automatic-'+moduleId+':'+(input.traceContext?.operationId??randomUUID());
    return modelAuthorizationHost.automatic(id,purpose,candidates,async signal=>{
      const batch=input.traceContext?.batchId?await executor.get(input.traceContext.batchId):undefined;
      if(job&&batch?.kind==='memory.batch'&&batch.input.jobId===job.id)await modelAuthorization.bindCurrentStep(batch);
      return task(signal);
    },input.signal);
  }
  function queryAgent(input:QueryInput,operation:'query'|'insight'='query',moduleId='conversations',usageOwner:'query'|'caller'='query') {
    return withQueryModelAuthority(input,moduleId,signal=>queryAgentAuthorized({...input,signal},operation,moduleId,usageOwner));
  }
  async function queryAgentAuthorized(input:QueryInput,operation:'query'|'insight'='query',moduleId='conversations',usageOwner:'query'|'caller'='query') {
    if(lifecycle.isClosing())throw new StoreError('Central node is shutting down',503);
    input=await pinProcessingEvidence(input);
    if(input.skill==='personal-insight'&&!input.validateOutput)input={...input,validateOutput:answer=>validateInsightOutput(answer,input.reportFiles?.read()),
      ...(operation==='insight'&&!input.structuredAnswer?{structuredAnswer:{allowBare:true,instructions:insightOutputFormat}}:{})};
    // Ordinary interactive answers can carry a Host-issued draft. The separate
    // current-owner control below only prepares that same proposal.
    let draftScope:ReturnType<typeof assistantDraftScope>;
    let actionHandoff:Awaited<ReturnType<ConversationActionHandoff['offer']>>|undefined;
    const chat=operation==='query'&&moduleId==='conversations'&&input.executionLane!=='background';
    const conversationAction=chat?dependencies.conversationAction?.():undefined;
    if(chat&&(assistantDrafts.capabilities().length||conversationAction)){
      const scope=assistantDraftScope(input);
      // Resolve the original task before opting into answer-draft selection;
      // specialized tasks may share its priority and never offer a draft.
      if(scope&&prepareTaskContext(input).responseMode==='answer'){
        const prepared=prepareTaskContext({...input,assistantDraft:true});
        if(prepared.responseMode==='answer'&&Object.hasOwn((prepared.outputSchema.properties??{}) as Record<string,unknown>,'draft')){
          draftScope=scope;const operation=input.traceContext?.operationId,current=operation?.startsWith('query:')?await conversations.messageForRun(operation.slice(6)):undefined;
          const live=current?.status==='running'&&current.question.trim()===input.question&&!current.attachments?.length&&
            !current.supersededBy?.length&&!current.amendedBy?.length&&!current.steering&&!current.taskSteering&&!current.supplementTask&&
            (assistantDrafts.capabilities().includes('assistant.task.start')||conversationAction);
          input={...input,assistantDraft:true,...(live?{assistantCurrentInstruction:true}:{})};
          if(live&&conversationAction){
            actionHandoff=await conversationAction.offer(current!.id,input,(input as ReaderQueryScope).sourceIds);
            input=actionHandoff.input;
          }
        }
      }
    }
    const markdownChat=chat&&input.streamMarkdown&&!input.structuredAnswer&&!input.externalCalendarCandidate&&
      (input.responseMode??(input.skill?'other':'answer'))==='answer';
    const chatAnswer=actionHandoff||markdownChat?chatCalendarAnswer(input):undefined;
    if(chatAnswer)input={...input,...chatAnswer.stream};
    const feature=input.responseMode==='memory-extraction'||input.skill==='memory-extraction'||input.skill==='coding-memory'||moduleId==='memories'?'memory':input.skill==='personal-insight'?'insight':'chat';
    if(input.maxToolCalls===undefined&&feature==='chat'&&input.executionLane!=='background')input={...input,maxToolCalls:INTERACTIVE_CHAT_TOOL_CALLS};
    const profile=modelSettings.select(feature,input.modelProfileId);
    const login=agent.loginSignal?.(profile.settings.provider);
    if(login)input={...input,signal:input.signal?AbortSignal.any([input.signal,login]):login};
    const resolvedModel=input.modelOverride??profile.settings.model;
    if(!input.modelBudget&&(moduleId==='conversations'||profile.settings.protocol==='cli-plugin')){
      const taskKind=feature==='chat'&&input.executionLane==='background'?'followup':feature;
      input={...input,modelBudget:queryModelBudget({...profile.settings,model:resolvedModel},dependencies.cliRuntimeHost,taskKind)};
    }
    input={...input,language:input.language??requestLocale.getStore()??'zh-CN',modelProfileId:profile.id,modelOverride:resolvedModel};
    if(input.contextEvidenceDependencies)input={...input,contextEvidenceDependencies:await resolveDependencies(store,input.contextEvidenceDependencies)};
    const settings={...profile.settings,model:input.modelOverride!};
    const configuration=modelConfiguration(profile.id,settings,modelSettings.view().revision);
    const traceContext:AgentTraceContext={...input.traceContext,traceId:randomUUID(),requestId:diagnostics.requestId(),operation,moduleId,profileId:profile.id,provider:profile.settings.provider,protocol:profile.settings.protocol,model:input.modelOverride??profile.settings.model};
    const startedAt=Date.now();let lastActivity=startedAt,failureRunId:string|undefined;
    const trace=(event:AgentTraceEvent)=>{
      if(event.runId)failureRunId=event.runId;
      lastActivity=Date.now();diagnostics.agentTrace(event,traceContext);
      if(event.type==='tool.rejected'){
        const payload=(event.payload??{}) as Record<string,unknown>;
        diagnostics.record('agent.tool_rejected',{requestId:traceContext.requestId,jobId:traceContext.jobId,batchId:traceContext.batchId,batchIndex:traceContext.batchIndex,attempt:traceContext.attempt,runId:event.runId,
          toolErrorCode:typeof payload.code==='string'?payload.code:undefined,
          remainingCalls:typeof payload.remainingCalls==='number'?payload.remainingCalls:undefined,
          remainingCharacters:typeof payload.remainingCharacters==='number'?payload.remainingCharacters:undefined,
          repeatCount:typeof payload.repeatCount==='number'?payload.repeatCount:undefined},'warn');
      }
      input.onTrace?.(event);
    };
    trace({type:'query.started',stage:'starting',payload:{question:input.question,taskContext:input.taskContext??null,conversation:input.conversation??null,evidenceIds:input.evidenceIds??null,evidenceRanges:input.evidenceRanges??null,evidenceReadRanges:input.evidenceReadRanges??null,scope:{after:input.after??null,before:input.before??null,deviceId:input.deviceId??null,timeZone:input.timeZone??null},skill:input.skill??null,responseMode:input.responseMode??'answer'}});
    const revision=await store.deletionRevision();
    const livePin=await sourceContexts.queryPinSnapshot();
    const historicalPins=new Map<string,import('@mote/shared').SourceContextDeclaration>();
    const usageAttribution={agentId:'context-query',moduleId,skillId:input.skill??null,operationId:input.traceContext?.operationId,jobId:input.traceContext?.jobId,requestId:diagnostics.requestId()};
    // Trusted per-query run accounting. Only app callbacks mutate this state and
    // none of them throw: observation isolation must not govern execution.
    const runState:{mode?:AgentRunFinalizer;runId?:string;hostTerminal:boolean;violation?:string}={hostTerminal:false};
    // The Host run session owns usage through one C06 receipt; capture its
    // terminal receipt so the response reports the finalized sample without a
    // second finalize. Constructing this meter writes nothing until a model starts.
    const hostMeterBase=usageOwner==='query'?observabilityAssembly.admittedUsage(profile.settings.provider,input.modelOverride??profile.settings.model,input.skill??operation,usageAttribution):undefined;
    let hostReceipt:Promise<import('@mote/shared').UsageReceipt>|undefined;
    const hostMeter=hostMeterBase&&{...hostMeterBase,complete:()=>hostReceipt=hostMeterBase.complete(),fail:()=>hostReceipt=hostMeterBase.fail()};
    let hostObserver:ReturnType<typeof createHostRunUsageObserver>|undefined;
    // Latch violations always reject. A missing Host terminal is only a success
    // gap: an early failure or pre-cancel must keep its original error instead
    // of being rewritten into a terminal gap.
    const runViolation=()=>runState.violation?new StoreError('Agent run accounting contradiction',409):undefined;
    const runSuccessGap=()=>runState.mode==='host'&&!runState.hostTerminal?new StoreError('Agent run terminal is missing',409):undefined;
    const runLease:QueryRunLease={onFinalizer:()=>{runState.mode='host';}};
    // Agent implementations account admitted model/tool/repair work. A second
    // wall-clock deadline here would charge host resource-gate waiting again.
    const deadline=agentDeadline(input.signal,null),taskSignal=deadline.signal;
    let disclosedSourcePins=sourceContextDependencies(input);
    // Drafts can carry excerpts across model sessions. Keep the processing
    // fence across sends without seeding the new session's quote receipts.
    const carried=(input as QueryInput&{processingDisclosedEvidenceIds?:string[]}).processingDisclosedEvidenceIds;
    const disclosedProcessingIds=input.responseMode==='memory-extraction'?[...new Set(carried)]:[];
    const processingIds=new Set(disclosedProcessingIds),originalIds=new Set([...(input.directImages?.map(image=>image.id)??[]),...(input.executionLane==='interactive'?[...(input.evidenceIds??[]),...(input.anchorEvidenceIds??[])]:[])]);let originalReceiptObserved=false;
    // Confirmed body/image delivery is a separate role from derived Memory
    // ancestry. It can never borrow a card's released-original allowance.
    const assertOriginalDeliveries=async()=>{if(originalIds.size)await assertModelEvidence({question:'',...((input as ReaderQueryScope).sourceIds!==undefined?{sourceIds:(input as ReaderQueryScope).sourceIds}:{}),contextEvidenceDependencies:{version:1,complete:true,ids:[...originalIds]}});};
    const ownerChatScope=ownerChatMemoryScope(input);
    const ownerChatContext=ownerChatScope?{...ownerChatScope,traceContext:input.traceContext}:{};
    const memoryPins=new Map<string,{version?:number;fingerprint:string}>();
    const assertMemoryPins=async()=>{
      if(!await store.currentMemoryPins(memoryPins))throw contextFailure('context_evidence_restricted');
    };
    const observed:ModelQueryInput&{processingDisclosedEvidenceIds?:string[]}={...input,contextSourceContextDependencies:disclosedSourcePins,signal:taskSignal,traceContext,
      assertContextAuthority:()=>{taskSignal?.throwIfAborted();input.assertContextAuthority?.();},
      onMemoryBodies:cards=>{for(const card of cards){const prior=memoryPins.get(card.id);if(prior&&(prior.fingerprint!==card.fingerprint||prior.version!==card.version))throw contextFailure('context_evidence_restricted');memoryPins.set(card.id,{version:card.version,fingerprint:card.fingerprint});}input.onMemoryBodies?.(cards);},
      ...(input.responseMode==='memory-extraction'&&input.evidenceIds!==undefined?{processingDisclosedEvidenceIds:disclosedProcessingIds}:{}),
      onEvidence:(records:readonly import('@mote/agent').ContextRecord[])=>{
        originalReceiptObserved=true;
        for(const record of records){originalIds.add(record.id);if(!processingIds.has(record.id)){processingIds.add(record.id);disclosedProcessingIds.push(record.id);}}
        chatAnswer?.observe(records);
        input.onEvidence?.(records);
      },
      onSourceContextDependencies:pins=>{
        const next=combineSourceContextDependencies([disclosedSourcePins,pins]);
        taskSignal?.throwIfAborted();
        disclosedSourcePins=next;observed.contextSourceContextDependencies=next;
        input.onSourceContextDependencies?.(pins);
      },
      isLiveSourceContextPin:pin=>{
        if(livePin(pin))return true;
        historicalPins.set(JSON.stringify([pin.kind,pin.sourceId,pin.version,pin.fingerprint]),pin);
        return false;
      },
      onProgress:(event:AgentProgress)=>{trace({type:'progress',stage:event.stage,phase:event.phase,step:event.step,tool:event.tool,payload:event});input.onProgress?.(event);},
      onTrace:(event:AgentTraceEvent)=>{
        // The Host session owns the actual model-start boundary; an attempt that
        // fails before reporting usage still owns its one failed receipt.
        if(event.type==='model.started')hostMeter?.modelStarted();
        trace(event);
      },
      onUsage:(tokens:import('@mote/shared').TokenUsage)=>{input.onUsage?.(tokens);},
      onHostRunEvent:(envelope)=>{
        // Bind from the first trusted Host identity only; never infer it from
        // an event. Every runtime now meters through its Host run session.
        const identity=envelope?.identity;
        const runId=identity&&typeof identity==='object'&&typeof identity.runId==='string'?identity.runId:undefined;
        if(!runId){runState.violation??='invalid_host_identity';return;}
        if(runState.runId===undefined)runState.runId=runId;
        else if(runState.runId!==runId){runState.violation??='run_identity_contradiction';return;}
        if(envelope.event.type==='run.terminal')runState.hostTerminal=true;
        if(envelope.event.type==='opencode.request_usage'&&profile.settings.provider==='opencode-go'){
          diagnostics.record('agent.opencode_request_usage',{...envelope.event.usage,runId,
            attemptId:envelope.attemptId??undefined,operationId:traceContext.operationId,requestId:traceContext.requestId,
            jobId:traceContext.jobId,batchId:traceContext.batchId,batchIndex:traceContext.batchIndex,
            ...(feature==='memory'?{memoryPhase:traceContext.phase}:{})});
        }
        if(hostMeter)(hostObserver??=createHostRunUsageObserver({runId,meter:hostMeter,diagnostics}))(envelope);
      }};
    const validateDisclosures=async()=>{
      observed.assertContextAuthority?.();
      await assertMemoryPins();
      try{
        await assertSourceContextDeclarationsIntact(sourceContexts,[...historicalPins.values()]);
        await assertSourceContextDependencies(sourceContexts,disclosedSourcePins);
        await assertOriginalDeliveries();
      }catch(error){
        // Runtime adapters preserve typed host denials. A revoked original
        // must never become a retryable, generic transport failure.
        if(input.responseMode==='memory-extraction'&&error instanceof StoreError&&'code' in error){
          if(error.code==='context_evidence_restricted')throw new ProviderFailure({category:'blocked',code:error.code});
          // Like a replaced catalog member, a changed source declaration
          // permanently invalidates this already assembled extraction.
          if(error.code==='source_context_changed')throw new ProviderFailure({category:'permanent',code:'context_evidence_restricted'});
        }
        throw error;
      }
      if(memoryPins.size)await assertOwnerChatMemoryBodies([...memoryPins.keys()],input);
      if(observed.conversation?.historyContext)await conversations.assertHistoryContext(observed.conversation.historyContext);
    };
    // Standalone extraction and consolidation have no batch history. Record
    // the same allowlisted failure once here unless the product owns it.
    if(!input.onOutputValidation&&(input.responseMode==='memory-extraction'||input.structuredAnswer?.strictAnchorQuotes)){
      let issue:import('@mote/agent').HostOutputIssue|undefined;
      if(input.validateOutput)observed.validateOutput=async result=>{
        issue=await input.validateOutput!(result);
        return issue;
      };
      observed.onOutputValidation=event=>{
        if(event.phase==='started'){issue=undefined;return;}
        const details=issue&&'details' in issue?issue.details as {fieldPath?:string;problem?:string}|undefined:undefined;
        diagnostics.record('agent.memory_validation_failed',{
          jobId:traceContext.jobId,batchId:traceContext.batchId,runId:event.runId,attempt:traceContext.attempt,
          validationPhase:traceContext.phase==='review'?'review':'extract',
          validationCode:issue?.code??event.reason,origin:event.origin,problem:details?.problem??event.problem,
          fieldPath:details?.fieldPath,repairAttempt:event.repairAttempt,repairLimit:event.repairLimit,terminal:event.terminal,
        },'warn');
      };
    }
    if(moduleId==='conversations'&&observed.executionLane==='interactive'&&observed.traceContext?.operationId?.startsWith('query:')&&(!observed.responseMode||observed.responseMode==='answer')){
      const operationId=observed.traceContext.operationId,previous=observed.onRuntimeControl;
      observed.validateOutput=async answer=>{
        const issue=await input.validateOutput?.(answer);
        if(issue)return issue;
        const exposed=[...new Set([...memoryPins.keys(),...(answer.evidenceDependencies?.ids??[])])];
        if(await dependencies.modelEvidenceAuthority.answerNeedsQualification(exposed,answer.answer,input.question))
          return {code:'scope',feedback:'The retrieved attribution is tentative. Describe the possible match with its uncertainty and scope, or leave the speaker unknown. Do not state an inferred identity as fact.'};
      };
      observed.onRuntimeControl=control=>{
        const release=controls.register(operationId,control,async()=>{observed.signal?.throwIfAborted();await modelAuthorization.assertCurrent();await validateDisclosures();await assertModelEvidence(observed);});
        let other:(()=>void)|void;try{other=previous?.(control);}catch(error){release();throw error;}
        return()=>{release();other?.();};
      };
    }
    const heartbeat=setInterval(()=>diagnostics.record('agent.heartbeat',{jobId:input.traceContext?.jobId,elapsedMs:Date.now()-startedAt,idleMs:Date.now()-lastActivity,activeQueries:activeQueries.size},'info'),30000);heartbeat.unref();
    const promise=diagnostics.measure('agent',operation,()=>withQueryAuthority(validateDisclosures,async()=>{
      await assertModelEvidence(observed);
      return agent.query(observed,runLease);
    }).then(async result=>{
      taskSignal?.throwIfAborted();
      for(const citation of result.citations)originalIds.add(citation.id);
      await validateDisclosures();
      await assertModelEvidence(observed);
      if(observed.executionLane==='interactive'&&observed.evidenceIds&&result.citations.some(citation=>![...observed.evidenceIds!,...(observed.directImages?.map(image=>image.id)??[])].includes(citation.id)))throw contextFailure('context_evidence_restricted');
      const selectedDependencies=observed.executionLane==='interactive'&&observed.evidenceIds?{version:1 as const,complete:true,ids:[...observed.evidenceIds,...(observed.directImages?.map(image=>image.id)??[])]}:undefined;
      const baseDependencies=combineDependencies([await contextDependencies(input),result.evidenceDependencies??selectedDependencies,
        ...(input.directImages?.length?[{version:1 as const,complete:true,ids:input.directImages.map(image=>image.id)}]:[])]);
      const observedIds=[...originalIds,...memoryPins.keys()];
      const evidenceDependencies=await resolveDependencies(store,baseDependencies?combineDependencies([baseDependencies,{version:1,complete:true,ids:observedIds}]):observedIds.length?{version:1,complete:false,ids:observedIds}:undefined);
      // Metadata/declaration reads also pin their original Material lineage.
      // They need correction fences even when no original quote was expanded.
      if(evidenceDependencies){
        const historicalIds=new Set([...(input.conversation?.historyContext?input.conversation.evidenceDependencies?.ids??[]:[]),...(input.historyContext?input.contextEvidenceDependencies?.ids??[]:[])]);
        await assertModelEvidence({question:'',...ownerChatContext,...((input as ReaderQueryScope).sourceIds!==undefined?{sourceIds:(input as ReaderQueryScope).sourceIds}:{}),contextEvidenceDependencies:{...evidenceDependencies,ids:evidenceDependencies.ids.filter(id=>!historicalIds.has(id))}});
      }
      // Overwrite any Agent-supplied role claim. Only complete, observed Host
      // delivery plus pinned prior history can prove an empty original set.
      const originalEvidenceDependencies=await resolveDependencies(store,combineDependencies([
        {version:1,complete:originalReceiptObserved&&evidenceDependencies?.complete===true,ids:[...originalIds]},
        ...await asyncFlatMap([input.historyContext,input.conversation?.historyContext],async snapshot=>snapshot?[await conversations.historyOriginalDependencies(snapshot)]:[]),
      ]))!;
      const sourcePins=combineSourceContextDependencies([disclosedSourcePins,result.sourceContextDependencies]);
      await assertSourceContextDependencies(sourceContexts,sourcePins);
      const selectedSources=(input as ReaderQueryScope).sourceIds;
      if(selectedSources!==undefined)await assertModelEvidence({question:'',...{sourceIds:selectedSources},executionLane:'interactive',evidenceIds:result.citations.map(citation=>citation.id),contextSourceContextDependencies:sourcePins});
      // A long-running review may overlap routine imports and derived-layer updates.
      // Only an original actually disclosed to this run being deleted can make
      // its answer unsafe to publish; other archive changes belong to later runs.
      if(await store.deletionRevision()!==revision){
        const originals=await resolveDependencies(store,{version:1,complete:true,ids:[...originalIds]}),unknownUsed=new Set([...((await contextDependencies(input))?.ids??[]),...(evidenceDependencies?.ids??[])]);
        for(const id of await store.deletedSince(revision)){
          if(!evidenceDependencies?.complete||originals?.ids.includes(id)||!originalReceiptObserved&&unknownUsed.has(id))throw new StoreError('Evidence used by this answer was deleted during the run',409);
        }
      }
      // A contradiction or a Host success without its terminal latches before
      // any success finalize or product commit.
      const accounting=runViolation()??runSuccessGap();
      if(accounting)throw accounting;
      const completedUsage=runState.mode==='host'?await hostReceipt:undefined;
      // A semantic model proposal becomes a host-bound draft only inside this
      // ordinary conversation answer. The proposal itself is never persisted.
      const {draftProposal,currentAction:_untrustedAction,rememberCurrentMessage,...answerResult}=result as QueryResult & Pick<AgentAnswer,'draftProposal'|'rememberCurrentMessage'>;
      let draft:import('@mote/shared').AssistantDraft|undefined;
      const currentAction=await actionHandoff?.propose(draftProposal,result.runId,async()=>{
        const operation=input.traceContext?.operationId,message=operation?.startsWith('query:')?await conversations.messageForRun(operation.slice(6)):undefined;
        if(!input.assistantCurrentInstruction||message?.status!=='running'||message.question.trim()!==input.question)throw new StoreError('A current owner message is required for this Action proposal',409);
      });
      if(!currentAction&&draftProposal?.input==='current-action')throw new StoreError('A current owner message is required for this Action proposal',409);
      const proposal=draftProposal;
      if(!currentAction&&proposal&&proposal.input!=='current-action'&&input.assistantDraft&&draftScope)try{
        const operation=input.traceContext?.operationId,message=operation?.startsWith('query:')?await conversations.messageForRun(operation.slice(6)):undefined;
        const current=input.assistantCurrentInstruction&&message?.status==='running'&&message.question.trim()===input.question&&
          assistantDrafts.capabilities().includes('assistant.task.start')&&!message.supersededBy?.length&&!message.amendedBy?.length&&
          !message.steering&&!message.taskSteering&&!message.supplementTask;
        if(proposal.input==='current-archive-task'){
          const upper=current?assistantDraftScope(message.scope):undefined;
          const scope=upper&&await currentArchiveTaskScope(upper,proposal.archiveScope,dependencies.modelEvidenceAuthority.selectedQuerySources);
          if(scope&&current)draft=assistantDrafts.issue({goal:proposal.goal,scope,currentInstruction:{requestId:currentInstructionRequestId(message),input:proposal.input}});
          else answerResult.answer=moteText('要整理哪些资料？');
        }else draft=assistantDrafts.issue({goal:proposal.goal,scope:draftScope,...(current&&proposal.input==='current-instruction'?{currentInstruction:{requestId:currentInstructionRequestId(message)}}:{})});
      }catch{/* A malformed proposal cannot fail a valid answer. */}
      if(chatAnswer)answerResult.answer=chatAnswer.finish(answerResult,currentAction);
      trace({type:'query.completed',stage:'validating',phase:'completed',status:'succeeded',payload:{answer:answerResult.answer,citations:result.citations,trace:result.trace,contextUsage:(result as QueryResult & {contextUsage?:unknown}).contextUsage}});
      return {...answerResult,...(input.responseMode==='memory-extraction'?{processingDisclosedEvidenceIds:disclosedProcessingIds}:{}),originalEvidenceDependencies,...(draft?{draft}:{}),...(currentAction?{currentAction}:{}),...(evidenceDependencies?{evidenceDependencies}:{}),...(sourcePins.length?{sourceContextDependencies:sourcePins}:{}),configuration,...(completedUsage?{usage:completedUsage}:{}),
        ...(input.selectChatMemory&&rememberCurrentMessage===true?{rememberCurrentMessage}:{}),
      };
    }).catch(async error=>{
      // A retry or yield can resume immediately. Settle just this attempt's
      // reported terminal before handing control back. A missing terminal
      // must never manufacture a receipt or finalize the meter here.
      if(hostReceipt)try{await hostReceipt;}catch(receiptError){
        if(receiptError!==error)diagnostics.record('agent.usage_failed',{requestId:traceContext.requestId,category:'internal'},'error');
      }
      // A latched contradiction replaces the outcome after the Host has settled.
      if(error instanceof AgentYieldError){
        const accounting=runViolation();
        if(accounting)throw accounting;
        const gap=runSuccessGap();
        if(gap)throw gap;
        trace({type:'query.yielded',status:'waiting'});throw error;
      }
      const wait=error instanceof ProviderFailure&&(error.details.admissionWaiting===true||error.details.category==='transient'&&error.details.code==='rate_limited')?{code:error.details.code,retryAfterMs:error.details.retryAfterMs}:error instanceof ExecutionFailure&&error.category==='waiting'?{code:error.code,retryAfterMs:error.retryAfterMs}:undefined;
      const accounting=runViolation();
      if(accounting)throw accounting;
      const failure=safeError(error,{includeUpstreamRequestId:true});
      // Only the typed exception and the diagnostic allowlist establish a
      // response cause. Never retain model feedback or arbitrary error text.
      retainFailureContext(error,{runId:failureRunId,phase:input.traceContext?.phase,jobId:input.traceContext?.jobId,batchId:input.traceContext?.batchId,
        ...(error instanceof ProviderFailure?{causeCode:errorDiagnostics(error).code}:
          error instanceof AgentResponseError&&failure.category==='agent_response'?{causeCode:failure.reason}:{})});
      trace(wait?{type:'query.waiting',runId:failureRunId,status:'waiting',payload:wait}:{type:'query.failed',runId:failureRunId,status:'failed',
        payload:{category:failure.category,reason:failure.reason,diagnostic:failure.diagnostic}});throw error;
    }),result=>({citations:result.citations.length,toolCalls:result.trace.length,activeQueries:activeQueries.size}),
    moduleId==='conversations'?{operationId:traceContext.operationId,taskKey:traceContext.taskKey,attempt:traceContext.attempt}:undefined);
    activeQueries.add(promise);void promise.finally(()=>{deadline.dispose();clearInterval(heartbeat);activeQueries.delete(promise);}).catch(()=>{});return promise;
  }

  async function insight(range:QueryScope&{prompt?:string;modelProfileId?:string},onProgress?:QueryInput['onProgress'],signal?:AbortSignal,operationId='insight:'+randomUUID(),snapshot?:InsightSnapshot) {
    if(!agent.configured)throw new AgentNotConfiguredError();
    const {prompt,...scope}=range;
    const reportFiles=createHostReportFiles();
    try{
      const raw=await queryAgent({
        question:prompt||modelPrompt('defaultInsight'),
        skill:'personal-insight',
        reportFiles,
        structuredAnswer:{allowBare:true,instructions:insightOutputFormat},
        validateOutput:answer=>validateInsightOutput(answer,reportFiles.read()),
        ...scope,
        ...(snapshot?{...snapshot.scope,contextTime:snapshot.asOf,insightSnapshot:snapshot}:{}),
        onProgress,signal,traceContext:{operationId},
      },'insight','insights');
      const result=insightResult(raw,reportFiles.read());
      signal?.throwIfAborted();return {...result,...(snapshot?{snapshot}:{})};
    }finally{reportFiles.cleanup();}
  }
  const close=async()=>{await Promise.allSettled([...activeQueries]);};
  return Object.freeze({activeQueries,controls,withQueryModelAuthority,queryAgent,insight,close});
}

const unavailable=()=>new StoreError('Query runtime is unavailable',503);

export interface QueryRuntimePlatform extends Omit<PluginLifecycle,'start'> {
  /** Stable facade; a later activation services the same routes and port. */
  readonly query:QueryDomain;
  readonly runtime:QueryRuntime;
  start():void;
  quiesce(reason?:StopReason):void;
  stop(reason?:StopReason):Promise<void>;
  dispose():Promise<void>;
  close():Promise<void>;
}

/** The admitted query activation. A stop settles accepted runs and a later
 * start opens a fresh runtime over the same durable evidence and receipts. */
export function createQueryRuntimePlatform(dependencies:QueryRuntimeDependencies):QueryRuntimePlatform{
  let phase:'created'|'prepared'|'active'|'quiescing'|'stopped'|'disposed'='created';
  let current:QueryRuntime|undefined,closing:Promise<void>|undefined,stopping:Promise<void>|undefined;
  const read=()=>{
    if(!current||!['prepared','active','quiescing'].includes(phase))throw unavailable();
    return current;
  };
  const active=()=>{
    if(!current||phase!=='active')throw unavailable();
    return current;
  };
  const query:QueryDomain=Object.freeze({
    activeQueries:()=>current&&['prepared','active','quiescing'].includes(phase)?current.activeQueries.size:0,
    withQueryModelAuthority:<T>(input:QueryInput,moduleId:string,task:(signal:AbortSignal)=>Promise<T>)=>active().withQueryModelAuthority(input,moduleId,task),
    queryAgent:(input:QueryInput,operation?:'query'|'insight',moduleId?:string,usageOwner?:'query'|'caller')=>active().queryAgent(input,operation,moduleId,usageOwner),
    insight:(range:QueryScope&{prompt?:string;modelProfileId?:string},onProgress:QueryInput['onProgress'],signal:AbortSignal|undefined,operationId:string|undefined,snapshot:InsightSnapshot|undefined)=>active().insight(range,onProgress,signal,operationId,snapshot),
  });
  const stop=async()=>{
    if(phase==='stopped'||phase==='disposed')return;
    if(phase==='created'){phase='stopped';return;}
    phase='quiescing';
    const owned=current;current=undefined;
    const errors:unknown[]=[];
    if(owned)try{await owned.close();}catch(error){errors.push(error);}
    phase='stopped';
    if(errors.length)throw new AggregateError(errors,'Query runtime stop failed');
  };
  const close=()=>closing??=(async()=>{
    const errors:unknown[]=[];
    try{await stop();}catch(error){errors.push(error);}
    phase='disposed';
    if(errors.length)throw new AggregateError(errors,'Query runtime disposal failed');
  })();
  return Object.freeze({
    query,
    get runtime(){return read();},
    prepare(){
      if(phase!=='created')throw unavailable();
      current=createQueryRuntime(dependencies);phase='prepared';
    },
    start(){
      if(phase==='active')return;
      if(phase==='prepared'){phase='active';return;}
      if(phase==='stopped'){current=createQueryRuntime(dependencies);phase='active';return;}
      throw unavailable();
    },
    quiesce(_reason?:StopReason){if(phase==='active')phase='quiescing';},
    stop:(reason?:StopReason)=>{stopping??=stop().then(()=>{stopping=undefined;});void reason;return stopping;},
    dispose:close,
    close,
  });
}
export type QueryRuntimeServices=QueryRuntimePlatform;
