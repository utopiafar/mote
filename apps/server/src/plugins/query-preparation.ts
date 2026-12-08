import {AgentNotConfiguredError,assembleHostContext,calculateContextBudget,estimateSerializedTokens,originalEvidenceReceipt,type ContextReader,type QueryInput} from '@mote/agent';
import type {ConversationSettings} from '@mote/shared';
import type {QueryResult} from '@mote/shared';
import {StoreError} from '../evidence-store.js';
import type {FileStore} from '../files.js';
import {fileAttachmentAvailable} from '../file-attachments.js';
import type {Conversations} from '../conversations.js';
import type {DelegationRuntime,DelegationWork} from '../delegation-runtime.js';
import type {ExecutionEngine} from '../execution-engine.js';
import type {WorkingMemory} from '../working-memory.js';
import type {LifecycleSettings} from '../memory-lifecycle.js';
import type {ModelSettingsStore} from '../model-settings.js';
import {modelConfiguration} from '../model-configuration.js';
import {queryModelBudget} from '../query-model-budget.js';
import {memoryEvidenceFingerprint} from '../memory.js';
import {openingMemoryContext} from '../opening-memory.js';
import {readCurrentMemoryPage} from '../current-memory.js';
import type {EvidenceReader} from '../evidence-reader.js';
import {parseQueuedQuery,insightSchema} from '../query-request.js';
import {hasTimeOrDeviceScope,scopedHistoryTurns,type QueryScope} from '../query-scope.js';
import type {createModelEvidenceAuthority} from '../model-evidence-authority.js';

type QueryPreparationStore=ConstructorParameters<typeof DelegationRuntime>[0];

export type SavedQuery={hostRequest:unknown;language?:QueryInput['language'];prepared?:QueryInput;configurationFingerprint?:string;historyBeforeSeq?:number;steeringPreparedFor?:string[];continuationPrepared?:boolean;queryCapabilitySnapshot?:QueryInput['contextCapabilitySnapshot']};
export interface QueryPreparationDependencies {
  store:QueryPreparationStore;
  files:Pick<FileStore,'detail'|'version'>;
  conversations:Pick<Conversations,'get'|'context'|'historyContext'|'retiredSelection'>;
  delegation:Pick<DelegationRuntime,'journal'|'recordEvidence'>;
  executor:Pick<ExecutionEngine,'isCurrentGrant'>;
  modelSettings:Pick<ModelSettingsStore,'select'|'view'>;
  working:Pick<WorkingMemory,'prepare'>;
  lifecycleSettings:()=>LifecycleSettings;
  conversationSettings:()=>ConversationSettings;
  archiveReader:ContextReader;
  memoryReader:Pick<EvidenceReader,'memoryPageAsync'|'ownerChatMemoryPage'>;
  configured:()=>boolean;
  authority:Pick<ReturnType<typeof createModelEvidenceAuthority>,'assert'|'contextDependencies'|'ownerChatMemoryScope'|'selectedQuerySources'|'selectedQueryEvidence'|'selectedQueryMaterial'>;
  query:(input:QueryInput)=>Promise<QueryResult>;
}
/** Prepare and pin the accepted request under its current coordinator lease. */
export function createQueryPreparation(dependencies:QueryPreparationDependencies){
  const {store,files,conversations,delegation,executor,modelSettings,working,lifecycleSettings,conversationSettings,archiveReader,memoryReader,configured,authority,query}=dependencies;
  const {assert:assertModelEvidence,contextDependencies,selectedQueryEvidence,selectedQueryMaterial}=authority;
  const queryImages=(ids:string[])=>ids.map(id=>{
    const detail=files.detail(id),version=files.version(id),mimeType=detail.item.mimeType;
    if(!detail.hasOriginal||!version.object_hash||!['image/png','image/jpeg','image/webp'].includes(mimeType??'')||detail.sizeBytes<1||detail.sizeBytes>8*1024*1024)throw new StoreError('Query attachment must be an archived image up to 8 MiB',400);
    return {id,name:detail.item.title||'Attached image',mimeType:mimeType!,hash:version.object_hash,sizeBytes:detail.sizeBytes};
  });
  async function prepare(body:unknown,work:DelegationWork,signal:AbortSignal,onProgress:QueryInput['onProgress']):Promise<QueryInput>{
    signal.throwIfAborted();if(!configured())throw new AgentNotConfiguredError();
    const saved=delegation.journal.payload<SavedQuery>(work.id);
    if(saved.prepared){
      // An accepted run keeps the model identity pinned by its first
      // preparation. An ordinary model-settings switch affects only new runs;
      // the preparation fingerprint stays for the durable generation pin, not
      // a transport fence on the durable run.
      assertModelEvidence(saved.prepared);return {...saved.prepared,signal,onProgress};
    }
    const {conversationId,question,modelProfileId,modelOverride,sourceIds:requestedSources,evidenceIds:selectedIds,anchorEvidenceIds:anchorIds,anchorMaterialRef,attachmentIds=[],...selected}=parseQueuedQuery(body);
    const sourceIds=requestedSources===undefined?undefined:authority.selectedQuerySources(requestedSources);
    const previous=conversationId?conversations.get(conversationId):undefined;
    const historyBeforeSeq=previous?.turns.reduce((before,turn)=>Math.max(before,turn.seq+1),0);
    const scope:QueryScope={};for(const key of ['after','before','deviceId','timeZone'] as const){const value=key==='timeZone'&&selected.timeZone===undefined?previous?.scope.timeZone:selected[key];if(value!==undefined&&value!==null)scope[key]=value;}
    insightSchema.parse(scope);
    if(sourceIds!==undefined)scope.sourceIds=sourceIds;
    if(selectedIds)scope.evidenceIds=selectedIds;
    if(anchorIds)scope.anchorEvidenceIds=anchorIds;
    if(anchorMaterialRef)scope.anchorMaterialRef=anchorMaterialRef;
    selectedQueryMaterial(scope,true);
    const materialOnly=Boolean(anchorMaterialRef&&sourceIds!==undefined);
    const bounded=hasTimeOrDeviceScope(scope);
    const restricted=scope.evidenceIds!==undefined||sourceIds!==undefined||bounded;
    const scopedPrevious=previous&&restricted?{...previous,turns:scopedHistoryTurns(previous.turns,scope,attachmentIds).filter(turn=>{
      if(materialOnly&&turn.scope.anchorMaterialRef!==anchorMaterialRef)return false;
      if(sourceIds===undefined)return true;
      // A saved turn's retained roots can be wider than its declared scope
      // (for example through earlier derived dialogue). Omit that turn rather
      // than disclosing it or failing an otherwise valid source-only question.
      try{assertModelEvidence({question:'',...{sourceIds},conversation:conversations.context({...previous,turns:[turn]})});return true;}catch{return false;}
    })}:undefined;
    const historySnapshot=previous?conversations.historyContext(scopedPrevious??previous):undefined;
    const retired=historySnapshot?conversations.retiredSelection(historySnapshot,[...(selectedIds??[]),...(anchorIds??[])]):new Set<string>();
    const historicalSelection=retired.size?{...(selectedIds?{evidenceIds:[...selectedIds]}:{}),...(anchorIds?{anchorEvidenceIds:[...anchorIds]}:{})}:undefined;
    if(scope.evidenceIds)scope.evidenceIds=scope.evidenceIds.filter(id=>!retired.has(id));
    if(scope.anchorEvidenceIds)scope.anchorEvidenceIds=scope.anchorEvidenceIds.filter(id=>!retired.has(id));
    const selectedRecords=selectedQueryEvidence({question,...scope,executionLane:'interactive'});
    const profile=modelSettings.select('chat',modelProfileId),model=modelOverride??profile.settings.model,contextTime=work.scope.contextTime!;
    if((bounded||sourceIds!==undefined)&&attachmentIds.length){
      const visible=new Set(selectedQueryEvidence({question,...scope,evidenceIds:attachmentIds,executionLane:'interactive'}).map(record=>record.id));
      if(attachmentIds.some(id=>!visible.has(id)))throw new StoreError('Query attachment is outside the selected scope',409);
    }
    const previousIds=restricted?[]:previous?.turns.slice(-20).flatMap(turn=>turn.attachments?.map(attachment=>attachment.id)??[])??[],previousAvailable=previousIds.filter(id=>{try{return Boolean(files.detail(id).hasOriginal);}catch{return false;}});
    const directImages=queryImages([...new Set([...attachmentIds,...previousAvailable.slice(-4)])]);
    const stepId=work.id+':coordinator:'+work.revision,fence=String(store.db.prepare('SELECT fence FROM execution_steps WHERE id=?').get(stepId)?.fence??'');
    const commit=<T>(write:()=>T):T=>{signal.throwIfAborted();const own=!store.db.isTransaction;if(own)store.db.exec('BEGIN IMMEDIATE');try{if(!fence||!executor.isCurrentGrant(stepId,fence))throw new StoreError('Query preparation grant expired',409);const result=write();if(own)store.db.exec('COMMIT');return result;}catch(error){if(own&&store.db.isTransaction)store.db.exec('ROLLBACK');throw error;}};
    const ownerChat=authority.ownerChatMemoryScope({question,...scope,traceContext:{operationId:work.operationId}});
    const openingReader=ownerChat?{memoryPageAsync:memoryReader.ownerChatMemoryPage.bind(memoryReader)}:memoryReader;
    const includeCodingStanding=Boolean(sourceIds?.length&&sourceIds.every(id=>{
      const row=store.db.prepare("SELECT json_extract(json,'$.kind') kind FROM source_connections WHERE id=?").get(id) as {kind?:unknown}|undefined;
      return row?.kind==='coding-agent';
    }));
    const opening=materialOnly?{leads:[],evidenceDependencies:{version:1 as const,complete:true,ids:[]}}:await openingMemoryContext({memories:async args=>{
        const page=await readCurrentMemoryPage(openingReader,{
          kind:scope.evidenceIds!==undefined||sourceIds!==undefined?'selection':'all',...(sourceIds!==undefined?{sourceIds}:{}),...(scope.evidenceIds!==undefined?{evidenceIds:scope.evidenceIds}:{}),
          ...(scope.after?{after:scope.after}:{}),...(scope.before?{before:scope.before}:{}),...(scope.deviceId?{deviceId:scope.deviceId}:{}),
        },{id:args.id,query:args.query,contextPriority:args.contextPriority,tier:args.tier,kind:args.kind,layer:args.layer,order:args.order,asOf:args.asOf,cursor:args.cursor,limit:args.limit,level:args.id?'detail':'overview'});
        if(ownerChat)return page;
        if(!archiveReader.memories)return {...page,items:[]};
        // Retain the existing per-run disclosure policy as well as the new
        // exact-selection filter; neither an archive row nor a scope grants it.
        const visible=await Promise.all(page.items.map(item=>archiveReader.memories!({...args,id:item.id,query:undefined,cursor:undefined,limit:1})));
        return {...page,items:page.items.filter((item,index)=>visible[index].items.some(value=>Boolean(value&&typeof value==='object'&&(value as {id?:unknown}).id===item.id)))};
      }},question,{...scope,contextTime,includeCodingStanding});
    const preferences=conversationSettings().context;
    const modelBudget=queryModelBudget(profile.settings.maxTokens,preferences);
    // Estimate fixed and current portions before preparing the history tail.
    // The transport subsequently checks the actual serialized provider body.
    const emptySelection=(scope.evidenceIds?.length===0||sourceIds?.length===0)&&!historicalSelection;
    const preparedScope=emptySelection?{...scope,evidenceIds:undefined}:scope;
    const toolSelection=materialOnly?['material_read','evidence']:emptySelection?[]:undefined;
    const preliminary:QueryInput={question,...preparedScope,...(toolSelection?{hostToolSelection:toolSelection}:{}),...(historicalSelection?.evidenceIds&&scope.evidenceIds?.length===0?{hostRetrieval:'none' as const}:{}),contextTime,language:saved.language??'zh-CN',executionLane:'interactive',directImages,openingMemories:opening.leads};
    const seeds=scope.evidenceIds!==undefined?selectedRecords.map(record=>originalEvidenceReceipt(record,0,12000,scope.timeZone)):[];
    const assembled=assembleHostContext(preliminary,seeds,modelBudget.maxTokens);
    const budget=calculateContextBudget({contextWindow:modelBudget.contextWindow,outputLimit:modelBudget.maxTokens,configuration:{historyRatio:modelBudget.historyRatio,lowWatermarkRatio:modelBudget.lowWatermarkRatio},usage:{
      systemTokens:estimateSerializedTokens(assembled.system).tokens,toolSchemaTokens:estimateSerializedTokens(assembled.tools).tokens*2+512,
      currentInputTokens:estimateSerializedTokens(assembled.prompt).tokens,toolReserveTokens:Math.min(1024,Math.floor(modelBudget.contextWindow*0.05)),historyTokens:0,
    }});
    if(budget.request.currentInputExceedsBudget||budget.reserves.total>budget.contextWindow)throw Object.assign(new StoreError('Current input or required reserves exceed the context budget',413),{diagnostic:{source:'runtime',stage:'validation',code:'contextWindowExceeded'}});
    const scopedConversation=()=>{
      if(!scopedPrevious)return undefined;
      const characters=Math.max(0,Math.min(lifecycleSettings().contextCharacters-question.length,budget.history.target));
      let result=conversations.context(scopedPrevious,20,characters);
      while(result.turns.length&&estimateSerializedTokens({turns:result.turns}).tokens>budget.history.target)
        result=conversations.context(scopedPrevious,result.turns.length-1,characters);
      return result;
    };
    const conversation=!previous?.turns.length?undefined:scopedPrevious?scopedConversation():await working.prepare(previous,lifecycleSettings(),question,input=>query({...input,modelBudget,contextTime,traceContext:{...input.traceContext,operationId:work.operationId},executionLane:'interactive',modelProfileId:profile.id,modelOverride:model,signal}),{signal,commit},budget);
    // Empty product selections must still answer the owner's text, but cannot
    // expose archive tools or seed the agent's nonempty extraction session.
    const prepared:QueryInput={traceContext:{operationId:work.operationId},language:saved.language??'zh-CN',executionLane:'interactive',question,modelBudget,...preparedScope,...(toolSelection?{hostToolSelection:toolSelection}:{}),...(historicalSelection?{historicalSelection}:{}),...(historicalSelection?.evidenceIds&&scope.evidenceIds?.length===0?{hostRetrieval:'none' as const}:{}),...(selectedRecords.length?{processingEvidence:Object.fromEntries(selectedRecords.map(record=>[record.id,memoryEvidenceFingerprint(record)]))}:{}),contextTime,modelProfileId:profile.id,modelOverride:model,directImages,openingMemories:opening.leads,contextEvidenceDependencies:{...opening.evidenceDependencies,ids:[...new Set([...opening.evidenceDependencies.ids,...(scope.evidenceIds??[]),...(scope.anchorEvidenceIds??[])])]},...(conversation?{conversation}:{})};
    commit(()=>{
      assertModelEvidence(prepared);
      const freshImages=queryImages(directImages.map(image=>image.id));
      if(freshImages.some((image,index)=>image.hash!==directImages[index].hash||image.mimeType!==directImages[index].mimeType||image.sizeBytes!==directImages[index].sizeBytes))throw new StoreError('Query attachment changed during preparation',409);
      for(const image of directImages){const version=files.version(image.id);if(!store.evidence([image.id]).length||!fileAttachmentAvailable(store,image.id)||store.db.prepare('SELECT deleted FROM source_heads WHERE source_id=? AND external_id=?').get(version.source_id,version.external_id)?.deleted)throw new StoreError('Query attachment is no longer available',409);}
      delegation.recordEvidence(work.id,[...opening.leads.map(memory=>memory.id),...(conversation?.historyContext?.evidenceDependencies.ids??conversation?.evidenceDependencies?.ids??[]),...(scope.evidenceIds??[]),...(scope.anchorEvidenceIds??[]),...directImages.map(image=>image.id)]);
      delegation.journal.savePayload(work.id,{...saved,prepared,...(historyBeforeSeq===undefined?{}:{historyBeforeSeq}),configurationFingerprint:modelConfiguration(profile.id,{...profile.settings,model},modelSettings.view().revision).fingerprint});
    });
    return {...prepared,signal,onProgress};
  }
  return {prepare};
}
