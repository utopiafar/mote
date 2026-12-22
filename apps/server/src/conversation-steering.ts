import {z} from 'zod';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import type {QueryRunDependencies} from './plugins/query-runs.js';
import type {SavedQuery} from './plugins/query-preparation.js';
import type {QueryRuntime} from './plugins/query-runtime.js';
import type {QueryRuns} from './query-runs.js';
import type {ConversationMessage,ConversationSteering} from './conversations.js';
import {conversationInputIdentity} from './conversations.js';
import {scopeContainsHistory} from './query-scope.js';
import {ExecutionFailure} from './execution-engine.js';
import {StoreError,sha256} from './evidence-store.js';
import {isDeepStrictEqual} from 'node:util';
import {modelConfiguration} from './model-configuration.js';
import {moteText} from './i18n.js';

const decisionSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('independent'),reason:z.string().max(2000).nullable().optional()}).strict(),
  z.object({kind:z.literal('supplement'),targetMessageId:z.string().uuid(),reply:z.string().min(1),reason:z.string().max(2000).nullable().optional()}).strict(),
  z.object({kind:z.literal('task-supplement'),targetTaskId:z.string().uuid(),reply:z.string().min(1),reason:z.string().max(2000).nullable().optional()}).strict(),
]);
const strictSelection=(scope:ConversationMessage['scope'])=>scope.evidenceIds??(scope.kind==='selection'&&scope.sourceIds?.length===0?[]:undefined);
export const conversationSteeringScopeContains=(current:ConversationMessage['scope'],prior:ConversationMessage['scope'])=>scopeContainsHistory(current,prior)&&
  (strictSelection(current)===undefined||strictSelection(prior)!==undefined&&isDeepStrictEqual([...(strictSelection(current)??[])].sort(),[...(strictSelection(prior)??[])].sort()));
const visibleScope=(current:ConversationMessage,prior:ConversationMessage)=>conversationSteeringScopeContains(current.scope,prior.scope);

// The live query payload is in memory. Pin the original input at ACK time
// without copying prompt bodies, attachments or credentials into the receipt.
export function steeringPreparation(saved:SavedQuery){
  if(!saved.prepared||!saved.configurationFingerprint||saved.historyBeforeSeq===undefined)return;
  return {historyBeforeSeq:saved.historyBeforeSeq,fingerprint:sha256(JSON.stringify([saved.configurationFingerprint,saved.historyBeforeSeq,saved.prepared]))};
}

export function acceptedConversationAmendments(dependencies:QueryRunDependencies,message:ConversationMessage){
  const amendments=(message.amendedBy??[]).map(id=>dependencies.conversations.message(id)).sort((a,b)=>a.seq-b.seq);
  return amendments.map(amendment=>{
    const steering=amendment.steering,decision=amendment.disposition,inputHash=sha256(JSON.stringify(conversationInputIdentity(amendment)));
    const row=amendment.runId?dependencies.store.db.prepare('SELECT request_hash FROM query_runs WHERE id=?').get(amendment.runId):undefined;
    if(amendment.conversationId!==message.conversationId||amendment.seq<=message.seq||!['running','completed'].includes(amendment.status)||steering?.state!=='accepted'||steering.targetMessageId!==message.id||steering.targetRunId!==message.runId||decision?.kind!=='supplement'||decision.targetRunId!==message.runId||decision.targetVersion>=message.version||!steering.receipt||!isDeepStrictEqual(steering.target,steering.receipt)||row?.request_hash!==inputHash||!visibleScope(message,amendment)||dependencies.modelAuthorizationHost.control.workState('owner-query:'+amendment.runId)!=='current')throw new StoreError('Accepted conversation steering is no longer current',409);
    return {id:amendment.id,question:amendment.question,preparation:steering.preparation,hostRunId:steering.receipt.identity.runId,key:sha256(JSON.stringify([amendment.id,inputHash,decision.targetVersion,steering.receipt]))};
  });
}

/** One phase of an existing durable query. Semantic disposition uses the
 * selected authorized model; waiting returns to the existing ExecutionEngine.
 * Nothing here holds a model slot while another work item is running. */
export function createConversationSteering(dependencies:QueryRunDependencies,getRuns:()=>QueryRuns,queryRuntime:QueryRuntime){
  const {conversations,assertModelEvidence}=dependencies;
  return async(input:QueryInput,execute:(input:QueryInput)=>Promise<QueryResult>,reprepare:()=>Promise<QueryInput>)=>{
    const perform=async(prepared:QueryInput)=>{
      try{return await execute(prepared);}
      catch(error){if(error instanceof StoreError&&error.statusCode===409&&(error as StoreError&{code?:string}).code==='native_application_busy')throw new ExecutionFailure('waiting','native_application_busy',1000);throw error;}
    };
    if(input.executionLane==='background'||input.skill||input.responseMode&&input.responseMode!=='answer')return perform(input);
    const operationId=input.traceContext?.operationId,id=operationId?.startsWith('query:')?operationId.slice(6):undefined;
    const initial=id&&conversations.messageForRun(id);
    if(!initial)return perform(input);
    const runs=getRuns(),work=runs.getWork('query:'+id),token=runs.currentToken(id)??'';
    const assertCurrent=()=>{
      input.signal?.throwIfAborted();if(!token||!runs.isCurrentRun(id,token))throw new StoreError('Conversation steering admission expired',409);
      const current=conversations.message(initial.id);if(current.status!=='running'||current.runId!==id)throw new StoreError('Conversation steering message changed',409);
      assertModelEvidence(input);return current;
    };
    const compatible=(candidate:ConversationMessage)=>{
      if(candidate.id===initial.id||candidate.conversationId!==initial.conversationId||candidate.seq>=initial.seq||candidate.status!=='running'||!candidate.runId||candidate.disposition?.kind!=='independent'||!visibleScope(initial,candidate))return false;
      if(dependencies.modelAuthorizationHost.control.workState('owner-query:'+candidate.runId)==='revoked')return false;
      try{
        const saved=runs.payload<{prepared?:QueryInput;configurationFingerprint?:string}>('query:'+candidate.runId),prepared=saved.prepared;if(!prepared)return false;
        if(prepared.modelProfileId!==input.modelProfileId||prepared.modelOverride!==input.modelOverride)return false;
        if(!saved.configurationFingerprint||saved.configurationFingerprint!==runs.payload<{configurationFingerprint?:string}>(work.id).configurationFingerprint)return false;
        assertModelEvidence(prepared);queryRuntime.controls.get('query:'+candidate.runId)?.current();return true;
      }catch{return false;}
    };
    let message=assertCurrent();
    if(message.supplementTask&&!message.disposition){
      const acknowledgement:QueryResult={runId:id!,answer:moteText('已应用'),citations:[],trace:[],evidenceDependencies:{version:1,complete:true,ids:[]}};
      message=conversations.disposition(message.id,{kind:'task-supplement',...message.supplementTask,acknowledgement});
    }
    if(!message.disposition){
      const candidates=conversations.pendingHeads({parallel:true}).filter(compatible);
      const tasks=dependencies.taskSteering?.candidates(message,input,runs.payload<{configurationFingerprint?:string}>(work.id).configurationFingerprint)??[];
      if(!candidates.length&&!tasks.length){conversations.disposition(message.id,{kind:'independent'});return perform(input);}
      const question=JSON.stringify({task:'mote.conversation-disposition',instruction:'Decide whether this owner message supplements/corrects one listed current work item, or is an independent request. Interpret meaning from the actual message, visible conversation and work. Do not classify by keywords. Return answer as one JSON object: {kind:"independent"}; for a query candidate {kind:"supplement",targetMessageId:exact candidate id,reply:brief acknowledgement}; for an assistant.task candidate {kind:"task-supplement",targetTaskId:exact candidate id,reply:brief acknowledgement}. Keep the acknowledgement neutral and tentative; never claim a queued continuation has already been applied. Choose only a listed identity; no tools, actions or citations.',message:{id:message.id,question:message.question,scope:message.scope},candidates:[...candidates.map(candidate=>({kind:'query',id:candidate.id,runId:candidate.runId,version:candidate.version,question:candidate.question,status:candidate.status})),...tasks.map(({reference:_,...metadata})=>metadata)]});
      const parse=(result:QueryResult)=>decisionSchema.parse(JSON.parse(result.answer.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,'')));
      const steeringInput:QueryInput={
        question,responseMode:'other',hostRetrieval:'none',hostToolSelection:[],
        ...(input.language!==undefined?{language:input.language}:{}),
        ...(input.contextTime!==undefined?{contextTime:input.contextTime}:{}),
        ...(input.timeZone!==undefined?{timeZone:input.timeZone}:{}),
        ...(input.executionLane!==undefined?{executionLane:input.executionLane}:{}),
        ...(input.modelProfileId!==undefined?{modelProfileId:input.modelProfileId}:{}),
        ...(input.modelOverride!==undefined?{modelOverride:input.modelOverride}:{}),
        ...(input.modelBudget!==undefined?{modelBudget:input.modelBudget}:{}),
        ...(input.modelSessionId!==undefined?{modelSessionId:input.modelSessionId}:{}),
        ...(input.traceContext!==undefined?{traceContext:input.traceContext}:{}),
        ...(input.signal!==undefined?{signal:input.signal}:{}),
        ...(input.onUsage!==undefined?{onUsage:input.onUsage}:{}),
        ...(input.onTrace!==undefined?{onTrace:input.onTrace}:{}),
        ...(input.onProgress!==undefined?{onProgress:input.onProgress}:{}),
        ...(input.assertContextAuthority!==undefined?{assertContextAuthority:input.assertContextAuthority}:{}),
        ...(input.contextEvidenceDependencies!==undefined?{contextEvidenceDependencies:input.contextEvidenceDependencies}:{}),
        ...(input.contextSourceContextDependencies!==undefined?{contextSourceContextDependencies:input.contextSourceContextDependencies}:{}),
        validateOutput:result=>{
          try{const decision=parse(result);if(decision.kind==='supplement'&&!candidates.some(candidate=>candidate.id===decision.targetMessageId)||decision.kind==='task-supplement'&&!tasks.some(candidate=>candidate.id===decision.targetTaskId))throw Error();if(result.citations.length)throw Error();}
          catch{return {code:'conversation_disposition',feedback:'Return only the requested JSON decision in answer, using an exact listed target id and no citations.'};}
        },
      };
      const routed=await perform(steeringInput);
      assertCurrent();const decision=parse(routed);
      if(decision.kind==='independent'){conversations.disposition(message.id,decision);return perform(input);}
      if(decision.kind==='task-supplement')message=conversations.disposition(message.id,{kind:'task-supplement',...tasks.find(candidate=>candidate.id===decision.targetTaskId)!.reference,acknowledgement:{...routed,answer:decision.reply}});
      else{const candidate=candidates.find(candidate=>candidate.id===decision.targetMessageId)!;
       message=conversations.disposition(message.id,{kind:'supplement',targetMessageId:candidate.id,targetRunId:candidate.runId!,targetVersion:candidate.version,acknowledgement:{...routed,answer:decision.reply}});}
    }
    const decision=message.disposition!;if(decision.kind==='independent')return perform(input);
    if(decision.kind==='task-supplement'){
      if(!dependencies.taskSteering)throw new ExecutionFailure('blocked','assistant_task_unavailable');
      return dependencies.taskSteering.apply(message,input,assertCurrent,runs.payload<{configurationFingerprint?:string}>(work.id).configurationFingerprint,(profileId,model,fingerprint)=>{
        const profile=dependencies.modelSettings.select('chat',profileId);
        if(modelConfiguration(profile.id,{...profile.settings,model},dependencies.modelSettings.view().revision).fingerprint!==fingerprint)throw new StoreError('Assistant task model selection changed',409);
      });
    }
    const target=conversations.message(decision.targetMessageId),base={targetMessageId:target.id,targetRunId:decision.targetRunId};
    if(message.steering?.state==='pending'){
      conversations.recordSteering(message.id,{...message.steering,state:'unknown'});throw new ExecutionFailure('permanent','steering_delivery_unknown');
    }
    if(message.steering?.state==='unknown'||message.steering?.state==='cancelled')throw new ExecutionFailure('permanent','steering_delivery_unknown');
    if(message.steering?.state==='accepted')return decision.acknowledgement;
    if(!message.steering){
      const control=queryRuntime.controls.get('query:'+target.runId),native=control?.current();
      const canApply=compatible(target)&&visibleScope(target,message)&&!message.attachments?.length&&!message.scope.anchorEvidenceIds?.length&&!message.scope.anchorMaterialRef&&target.version===decision.targetVersion;
      if(canApply&&control?.supported&&!native)throw new ExecutionFailure('waiting','steering_turn_pending',100);
      if(canApply&&native&&control){
        const pending:ConversationSteering={...base,state:'pending',registrationId:control.registrationId,target:native};
        conversations.recordSteering(message.id,pending);
        try{
          assertCurrent();await control.steer(native,message.question,receipt=>{
            assertCurrent();if(queryRuntime.controls.get('query:'+target.runId)!==control)throw new StoreError('Conversation runtime was replaced',409);
            const current=conversations.message(target.id);if(current.status!=='running'||current.runId!==base.targetRunId)throw new StoreError('Conversation target settled before steering',409);
            const preparation=acceptedConversationAmendments(dependencies,current)[0]?.preparation??steeringPreparation(runs.payload<SavedQuery>('query:'+target.runId));
            conversations.recordSteering(message.id,{...pending,state:'accepted',receipt,preparation});
          });
          assertCurrent();return decision.acknowledgement;
        }catch(error){
          // pending was durable before I/O. Even when the accepted write fails,
          // the remote input may exist; no retry is allowed to send it again.
          try{const current=conversations.message(message.id);if(current.status==='running'&&current.steering?.state==='pending')conversations.recordSteering(message.id,{...pending,state:'unknown'});}catch{/* Preserve the original failure and durable pending fact. */}
          throw Object.assign(new ExecutionFailure('permanent','steering_delivery_unknown'),{cause:error});
        }
      }
      message=conversations.recordSteering(message.id,{...base,state:'continuation'});
    }
    const current=conversations.message(target.id);
    if(['accepted','queued','running'].includes(current.status))throw new ExecutionFailure('waiting','conversation_continuation',100);
    if(current.status!=='completed')throw new ExecutionFailure('permanent','steering_target_unavailable');
    assertCurrent();const prepared=await reprepare();assertCurrent();return perform(prepared);
  };
}
