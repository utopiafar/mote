import {asyncMap,asyncFilter,asyncFlatMap,asyncEvery} from '../async-collections.js';
import {AgentNotConfiguredError,assembleHostContext,calculateContextBudget,estimateSerializedTokens,originalEvidenceReceipt,type ContextReader,type QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import type {FileStore} from '../files.js';
import {fileAttachmentAvailable} from '../file-attachments.js';
import type {Conversations} from '../conversations.js';
import type {QueryRuns,QueryWork} from '../query-runs.js';
import {historyTokens,type WorkingMemory} from '../working-memory.js';
import type {LifecycleSettings} from '../memory-lifecycle.js';
import type {ModelSettingsStore} from '../model-settings.js';
import {modelConfiguration} from '../model-configuration.js';
import {queryModelBudget,type CliWindowHost} from '../query-model-budget.js';
import {memoryEvidenceFingerprint} from '../memory.js';
import {openingMemoryContext,openingMemoryFilters} from '../opening-memory.js';
import {readCurrentMemoryPage} from '../current-memory.js';
import type {EvidenceReader} from '../evidence-reader.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import {parseQueuedQuery,insightSchema} from '../query-request.js';
import {hasTimeOrDeviceScope,scopedHistoryTurns,type QueryScope} from '../query-scope.js';
import type {createModelEvidenceAuthority} from '../model-evidence-authority.js';

type QueryPreparationStore=Store;

export type SavedQuery={hostRequest:unknown;language?:QueryInput['language'];prepared?:QueryInput;configurationFingerprint?:string;historyBeforeSeq?:number;steeringPreparedFor?:string[];continuationPrepared?:boolean;queryCapabilitySnapshot?:QueryInput['contextCapabilitySnapshot']};
export interface QueryPreparationDependencies {
  diagnostics?:Pick<ServerDiagnostics,'record'>;
  store:QueryPreparationStore;
  files:Pick<FileStore,'detail'|'version'>;
  conversations:Pick<Conversations,'get'|'context'|'historyContext'|'retiredSelection'>;
  runs:()=>Pick<QueryRuns,'payload'|'savePayload'|'recordEvidence'|'currentToken'|'isCurrentRun'>;
  modelSettings:Pick<ModelSettingsStore,'select'|'view'>;
  working:Pick<WorkingMemory,'prepare'>;
  lifecycleSettings:()=>LifecycleSettings;
  cliRuntimeHost?:CliWindowHost;
  archiveReader:ContextReader;
  memoryReader:Pick<EvidenceReader,'memoryPageAsync'|'ownerChatMemoryPage'>;
  configured:()=>boolean;
  authority:Pick<ReturnType<typeof createModelEvidenceAuthority>,'assert'|'contextDependencies'|'ownerChatMemoryScope'|'selectedQuerySources'|'selectedQueryEvidence'|'selectedQueryMaterial'>;
  query:(input:QueryInput)=>Promise<QueryResult>;
}
/** Prepare and pin the accepted request under its active query run token. */
export function createQueryPreparation(dependencies:QueryPreparationDependencies){
  const {store,files,conversations,runs,modelSettings,working,lifecycleSettings,cliRuntimeHost,archiveReader,memoryReader,configured,authority,query}=dependencies;
  const {assert:assertModelEvidence,selectedQueryEvidence,selectedQueryMaterial}=authority;
  const queryImages=async (ids:string[])=>await asyncMap(ids,async id=>{
    const detail=await files.detail(id),version=await files.version(id),mimeType=detail.item.mimeType;
    if(!detail.hasOriginal||!version.object_hash||!['image/png','image/jpeg','image/webp'].includes(mimeType??'')||detail.sizeBytes<1||detail.sizeBytes>8*1024*1024)throw new StoreError('Query attachment must be an archived image up to 8 MiB',400);
    if(!(await store.evidence([id])).length||!await fileAttachmentAvailable(store,id)||(await store.db.get("SELECT current FROM connector_sync_state WHERE kind='source_head' AND item_id=$1 AND revision=$2",[version.source_id,version.external_id]))?.current===false)throw new StoreError('Query attachment is no longer available',409);
    return {id,name:detail.item.title||'Attached image',mimeType:mimeType!,hash:version.object_hash,sizeBytes:detail.sizeBytes};
  });
  async function prepare(body:unknown,work:QueryWork,signal:AbortSignal,onProgress:QueryInput['onProgress'],restoreBeforeSeq?:number):Promise<QueryInput>{
    signal.throwIfAborted();if(!configured())throw new AgentNotConfiguredError();
    const runStore=runs();
    const saved=runStore.payload<SavedQuery>(work.id);
    if(saved.prepared){
      // An accepted run keeps the model identity pinned by its first
      // preparation. An ordinary model-settings switch affects only new runs;
      // the preparation fingerprint stays for the durable generation pin, not
      // a transport fence on the durable run.
      await assertModelEvidence(saved.prepared);return {...saved.prepared,signal,onProgress};
    }
    const {conversationId,question,modelProfileId,modelOverride,sourceIds:requestedSources,evidenceIds:selectedIds,anchorEvidenceIds:anchorIds,anchorMaterialRef,attachmentIds=[],...selected}=parseQueuedQuery(body);
    const sourceIds=requestedSources===undefined?undefined:await authority.selectedQuerySources(requestedSources);
    const current=conversationId?await conversations.get(conversationId):undefined;
    const previous=current&&restoreBeforeSeq!==undefined?{...current,turns:current.turns.filter(turn=>turn.seq<restoreBeforeSeq)}:current;
    const historyBeforeSeq=previous?.turns.reduce((before,turn)=>Math.max(before,turn.seq+1),0);
    const scope:QueryScope={};for(const key of ['after','before','deviceId','timeZone'] as const){const value=key==='timeZone'&&selected.timeZone===undefined?previous?.scope.timeZone:selected[key];if(value!==undefined&&value!==null)scope[key]=value;}
    insightSchema.parse(scope);
    if(sourceIds!==undefined)scope.sourceIds=sourceIds;
    if(selectedIds)scope.evidenceIds=selectedIds;
    if(anchorIds)scope.anchorEvidenceIds=anchorIds;
    if(anchorMaterialRef)scope.anchorMaterialRef=anchorMaterialRef;
    await selectedQueryMaterial(scope,true);
    const materialOnly=Boolean(anchorMaterialRef&&sourceIds!==undefined);
    const bounded=hasTimeOrDeviceScope(scope);
    const restricted=scope.evidenceIds!==undefined||sourceIds!==undefined||bounded;
    const scopedPrevious=previous&&restricted?{...previous,turns:await asyncFilter(scopedHistoryTurns(previous.turns,scope,attachmentIds),async turn=>{
      if(materialOnly&&turn.scope.anchorMaterialRef!==anchorMaterialRef)return false;
      if(sourceIds===undefined)return true;
      // A saved turn's retained roots can be wider than its declared scope
      // (for example through earlier derived dialogue). Omit that turn rather
      // than disclosing it or failing an otherwise valid source-only question.
      try{await assertModelEvidence({question:'',...{sourceIds},conversation:await conversations.context({...previous,turns:[turn]})});return true;}catch{return false;}
    })}:undefined;
    const historySnapshot=previous?conversations.historyContext(scopedPrevious??previous):undefined;
    const retired=historySnapshot?await conversations.retiredSelection(historySnapshot,[...(selectedIds??[]),...(anchorIds??[])]):new Set<string>();
    const historicalSelection=retired.size?{...(selectedIds?{evidenceIds:[...selectedIds]}:{}),...(anchorIds?{anchorEvidenceIds:[...anchorIds]}:{})}:undefined;
    if(scope.evidenceIds)scope.evidenceIds=scope.evidenceIds.filter(id=>!retired.has(id));
    if(scope.anchorEvidenceIds)scope.anchorEvidenceIds=scope.anchorEvidenceIds.filter(id=>!retired.has(id));
    const selectedRecords=await selectedQueryEvidence({question,...scope,executionLane:'interactive'});
    const profile=modelSettings.select('chat',modelProfileId),model=modelOverride??profile.settings.model,contextTime=work.scope.contextTime!;
    if((bounded||sourceIds!==undefined)&&attachmentIds.length){
      const visible=new Set((await selectedQueryEvidence({question,...scope,evidenceIds:attachmentIds,executionLane:'interactive'})).map(record=>record.id));
      if(attachmentIds.some(id=>!visible.has(id)))throw new StoreError('Query attachment is outside the selected scope',409);
    }
    const previousIds=restricted?[]:previous?.turns.slice(-20).flatMap(turn=>turn.attachments?.map(attachment=>attachment.id)??[])??[];
    const previousImages=(await asyncFlatMap(previousIds,async id=>{try{return await queryImages([id]);}catch{return [];}})).slice(-4);
    const explicitImages=await queryImages([...new Set(attachmentIds)]);
    const seenImageIds=new Set(explicitImages.map(image=>image.id));
    const directImages=[...explicitImages,...previousImages.filter(image=>!seenImageIds.has(image.id))];
    const token=runStore.currentToken(work.id)??'';
    const commit=async <T>(write:()=>T|Promise<T>)=>await store.db.transaction(async()=>{
      const check=async()=>{
        signal.throwIfAborted();
        if(!token||!await runStore.isCurrentRun(work.id,token))throw new StoreError('Query preparation grant expired',409);
      };
      await check();
      const result=await write();
      await check();
      return result;
    });
    const ownerChat=authority.ownerChatMemoryScope({question,...scope,traceContext:{operationId:work.operationId}});
    const openingReader=ownerChat?{memoryPageAsync:memoryReader.ownerChatMemoryPage.bind(memoryReader)}:memoryReader;
    const includeCodingStanding=Boolean(sourceIds?.length&&await asyncEvery(sourceIds,async id=>{
      const row=await store.db.get("SELECT kind FROM sources WHERE id=$1 AND config_json->>'id' IS NOT NULL",[id]);
      return row?.kind==='coding-agent';
    }));
    const opening=materialOnly?{leads:[],evidenceDependencies:{version:1 as const,complete:true,ids:[]}}:await openingMemoryContext({memories:async args=>{
        signal.throwIfAborted();
        const page=await readCurrentMemoryPage(openingReader,{
          kind:scope.evidenceIds!==undefined||sourceIds!==undefined?'selection':'all',...(sourceIds!==undefined?{sourceIds}:{}),...(scope.evidenceIds!==undefined?{evidenceIds:scope.evidenceIds}:{}),
          ...(scope.after?{after:scope.after}:{}),...(scope.before?{before:scope.before}:{}),...(scope.deviceId?{deviceId:scope.deviceId}:{}),
        },{id:args.id,query:args.query,contextPriority:args.contextPriority,tier:args.tier,kind:args.kind,layer:args.layer,order:args.order,asOf:args.asOf,cursor:args.cursor,limit:args.limit,
          ...openingMemoryFilters(args,includeCodingStanding),level:args.id||ownerChat&&args.contextPriority==='standing'?'detail':'overview'});
        if(ownerChat)return page;
        if(!archiveReader.memories)return {...page,items:[]};
        // Retain the existing per-run disclosure policy as well as the new
        // exact-selection filter; neither an archive row nor a scope grants it.
        const visible=await Promise.all(page.items.map(async item=>await archiveReader.memories!({...args,id:item.id,query:undefined,cursor:undefined,limit:1})));
        return {...page,items:page.items.filter((item,index)=>visible[index].items.some(value=>Boolean(value&&typeof value==='object'&&(value as {id?:unknown}).id===item.id)))};
      }},question,{...scope,contextTime,includeCodingStanding});
    const modelBudget=queryModelBudget({...profile.settings,model},cliRuntimeHost);
    // Estimate fixed and current portions before preparing the history tail.
    // The transport subsequently checks the actual serialized provider body.
    const emptySelection=(scope.evidenceIds?.length===0||sourceIds?.length===0)&&!historicalSelection;
    const preparedScope=emptySelection?{...scope,evidenceIds:undefined}:scope;
    const toolSelection=materialOnly?['material_read','evidence']:emptySelection?[]:undefined;
    const preliminary:QueryInput={question,...preparedScope,...(toolSelection?{hostToolSelection:toolSelection}:{}),...(historicalSelection?.evidenceIds&&scope.evidenceIds?.length===0?{hostRetrieval:'none' as const}:{}),contextTime,language:saved.language??'zh-CN',executionLane:'interactive',streamMarkdown:true,directImages,openingMemories:opening.leads,openingStandingIndex:opening.standingIndex};
    const seeds=scope.evidenceIds!==undefined?selectedRecords.map(record=>originalEvidenceReceipt(record,0,12000,scope.timeZone)):[];
    const assembled=assembleHostContext(preliminary,seeds,modelBudget.maxTokens);
    const budget=calculateContextBudget({contextWindow:modelBudget.contextWindow,outputLimit:modelBudget.maxTokens,outputReserveTokens:modelBudget.outputReserve,
      usage:{
      systemTokens:estimateSerializedTokens(assembled.system).tokens,toolSchemaTokens:estimateSerializedTokens(assembled.tools).tokens*2+512,
      currentInputTokens:estimateSerializedTokens(assembled.prompt).tokens,toolReserveTokens:Math.min(1024,Math.floor(modelBudget.contextWindow*0.05)),historyTokens:0,
    }});
    const scopedConversation=async ()=>{
      if(!scopedPrevious)return undefined;
      // A restricted selection cannot reuse or replace the whole-conversation
      // summary. Keep the newest authorized tail and rebuild its disclosure pins.
      const characters=Math.max(0,lifecycleSettings().contextCharacters-question.length);
      let result=await conversations.context(scopedPrevious,20,characters);
      if(historyTokens(result)>budget.history.target||result.omittedTurns||result.turns.some(turn=>turn.answerTruncated)){
        while(result.turns.length&&historyTokens(result)>budget.history.lowWatermark)
          result=await conversations.context(scopedPrevious,result.turns.length-1,characters);
      }
      return result;
    };
    const conversation=!previous?.turns.length?undefined:scopedPrevious?await scopedConversation():await working.prepare(previous,lifecycleSettings(),question,async input=>{
      return await query({...input,modelBudget,contextTime,traceContext:{...input.traceContext,operationId:work.operationId},executionLane:'interactive',modelProfileId:profile.id,modelOverride:model,signal});
    },{signal,commit,restoreOnly:restoreBeforeSeq!==undefined},budget);
    const history=historyTokens(conversation),totalTokens=budget.reserves.total+history;
    if(totalTokens>budget.contextWindow){
      const standingLeadCount=opening.leads.filter(lead=>lead.contextPriority==='standing').length;
      dependencies.diagnostics?.record('agent.query_budget',{operation:'query',sizes:{
        contextWindow:budget.contextWindow,maxTokens:budget.outputLimit,outputReserve:budget.outputReserve,
        systemTokens:budget.reserves.system,toolSchemaTokens:budget.reserves.tools,currentInputTokens:budget.reserves.currentInput,
        toolReserveTokens:budget.reserves.toolReserve,historyTokens:history,totalTokens,inputBudget:budget.request.inputBudget,overflow:totalTokens-budget.contextWindow,
        standingIndexCount:opening.standingIndex?.entries.length??0,standingIndexTokens:opening.standingIndex?estimateSerializedTokens(opening.standingIndex).tokens:0,
        standingLeadCount,ordinaryLeadCount:opening.leads.length-standingLeadCount,leadsTokens:estimateSerializedTokens(opening.leads).tokens,
      }},'warn');
    }
    // Empty product selections must still answer the owner's text, but cannot
    // expose archive tools or seed the agent's nonempty extraction session.
    const prepared:QueryInput={traceContext:{operationId:work.operationId},language:saved.language??'zh-CN',executionLane:'interactive',streamMarkdown:true,question,modelBudget,...preparedScope,...(toolSelection?{hostToolSelection:toolSelection}:{}),...(historicalSelection?{historicalSelection}:{}),...(historicalSelection?.evidenceIds&&scope.evidenceIds?.length===0?{hostRetrieval:'none' as const}:{}),...(selectedRecords.length?{processingEvidence:Object.fromEntries(selectedRecords.map(record=>[record.id,memoryEvidenceFingerprint(record)]))}:{}),contextTime,modelProfileId:profile.id,modelOverride:model,directImages,openingMemories:opening.leads,openingStandingIndex:opening.standingIndex,contextEvidenceDependencies:{...opening.evidenceDependencies,ids:[...new Set([...opening.evidenceDependencies.ids,...(scope.evidenceIds??[]),...(scope.anchorEvidenceIds??[])])]},...(conversation?{conversation}:{})};
    await commit(async()=>{
      await assertModelEvidence(prepared);
      runStore.recordEvidence(work.id,[...opening.leads.map(memory=>memory.id),...(opening.standingIndex?.entries.map(entry=>entry.id)??[]),...(conversation?.historyContext?.evidenceDependencies.ids??conversation?.evidenceDependencies?.ids??[]),...(scope.evidenceIds??[]),...(scope.anchorEvidenceIds??[]),...directImages.map(image=>image.id)]);
      store.db.afterCommit(()=>runStore.savePayload(work.id,{...saved,prepared,...(historyBeforeSeq===undefined?{}:{historyBeforeSeq}),configurationFingerprint:modelConfiguration(profile.id,{...profile.settings,model},modelSettings.view().revision).fingerprint}));
    });
    return {...prepared,signal,onProgress};
  }
  return {prepare};
}
