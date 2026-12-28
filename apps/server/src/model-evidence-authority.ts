import {isAbsentSource} from './sources.js';
import {assertQueryAuthority} from './query-authority.js';
import {asyncMap,asyncSome} from './async-collections.js';
import type {QueryInput} from '@mote/agent';
import {ProviderFailure,type CaptureRecord,type EvidenceDependencies} from '@mote/shared';
import type {EvidenceReader,MemoryCatalogMetadataReceipt} from './evidence-reader.js';
import type {Conversations} from './conversations.js';
import type {BackgroundModelAuthorization} from './background-model-authorization.js';
import type {ModelAuthorizationHost} from './model-authorization-host.js';
import type {SourceContextStore} from './source-context.js';
import {assertSourceContextDependencies,combineSourceContextDependencies} from './source-context-lineage.js';
import {combineDependencies} from './conversation-lineage.js';
import {EvidenceExposurePolicy} from './evidence-exposure.js';
import {memoryEvidenceFingerprint} from './memory.js';
import {StoreError} from './evidence-store.js';
import {querySourcePolicy} from './query-source-scope.js';
import type {QueryScope} from './query-scope.js';

export const contextFailure=(code:'context_lineage_incomplete'|'context_evidence_restricted')=>Object.assign(new StoreError(code,409),{code});
export interface ModelEvidenceAuthorityDependencies {
  resolveLineage:(value:EvidenceDependencies|undefined)=>Promise<EvidenceDependencies|undefined>;
  reader:Pick<EvidenceReader,'sources'|'deletionContextAllowed'|'contextDependenciesAllowed'|'contextDependencyGroups'|'currentMemoryLeadsAllowed'|'currentStandingIndexAllowed'|'memories'|'hasWithdrawnMemory'|'evidence'|'memoryCatalogMetadataAllowed'|'processingEvidenceAllowed'|'memoryCatalogMetadata'|'queryMaterialReference'>;
  conversations:Pick<Conversations,'assertHistoryContext'|'historyOriginalDependencies'|'retiredSelection'>;
  sourceContexts:SourceContextStore;
  authorization:Pick<BackgroundModelAuthorization,'currentId'|'currentKind'|'assertDisclosure'|'allowsDisclosure'>;
  host:Pick<ModelAuthorizationHost,'assertEvidence'>;
  readEvidence:(ids:string[])=>Promise<CaptureRecord[]>;
}
/** One authority fence shared by preparation, outbound model requests and publication. */
export function createModelEvidenceAuthority(dependencies:ModelEvidenceAuthorityDependencies){
  const {resolveLineage,reader:evidenceReader,conversations,sourceContexts,authorization:modelAuthorization,host:modelAuthorizationHost,readEvidence}=dependencies;
  const allowedSource=async(id:string)=>{
    try{
      const source=await evidenceReader.sources.getSource(id);
      if(!source.enabled||source.retention==='reference'||modelAuthorization.currentId&&!await modelAuthorization.allowsDisclosure({sourceId:id}))return;
      return source;
    }catch(error){if(!isAbsentSource(error))throw error;}
  };
  const sourceSelection=async(ids:readonly string[])=>{
    const sources=(await asyncMap([...new Set(ids)],allowedSource)).filter(source=>source!==undefined);
    return {ids:sources.map(source=>source.id),codingOnly:sources.length>0&&sources.every(source=>source.kind==='coding-agent')};
  };
  const selectedQuerySources=async(ids:readonly string[])=>(await sourceSelection(ids)).ids;
  const policyFor=async(scope:QueryScope|undefined)=>{
    if(scope?.sourceIds===undefined)return querySourcePolicy(scope);
    // The representation predicate is synchronous. Resolve the live selection
    // for this boundary before constructing it, including an empty selection.
    return querySourcePolicy({...scope,sourceIds:await selectedQuerySources(scope.sourceIds)});
  };
  const ownerChatMemoryScope=(input:QueryInput|undefined)=>{
    const operation=input?.traceContext?.operationId,scope=input as QueryScope|undefined;
    // Only the accepted Ask run's manual model authority can opt in. Explicit
    // source and original selections retain their own live read grants.
    if(modelAuthorization.currentKind!=='manual'||!operation?.startsWith('query:')||modelAuthorization.currentId!==`owner-${operation}`||
      !scope||scope.sourceIds!==undefined||scope.evidenceIds!==undefined||scope.anchorEvidenceIds!==undefined||scope.anchorMaterialRef)return;
    return {after:scope.after,before:scope.before,deviceId:scope.deviceId};
  };
  const contextDependencies=async (input:QueryInput|undefined)=>await resolveLineage(combineDependencies([
    ...(input?.conversation?[input.conversation.evidenceDependencies??{version:1 as const,complete:false,ids:[]}]:[]),
    ...(input?.contextEvidenceDependencies?[input.contextEvidenceDependencies]:[]),
    ...(input?.derivedContextEvidenceIds?[{version:1 as const,complete:true,ids:[...input.derivedContextEvidenceIds]}]:[]),
  ]));
  const sourceContextDependencies=(input:QueryInput|undefined)=>combineSourceContextDependencies([input?.conversation?.sourceContextDependencies,input?.contextSourceContextDependencies]);
  const modelContextGroups=async (input:QueryInput|undefined)=>{
    const historicalIds=new Set(input?.conversation?.historyContext?input.conversation.evidenceDependencies?.ids:[]);
    return await asyncMap([
    ...(input?.conversation?[{ids:(input.conversation.historyContext?.evidenceDependencies??input.conversation.evidenceDependencies)?.ids??[],historical:Boolean(input.conversation.historyContext),snapshot:input.conversation.historyContext}]:[]),
    ...(input?.contextEvidenceDependencies?[{ids:input.historyContext?input.historyContext.evidenceDependencies.ids:input.contextEvidenceDependencies.ids.filter(id=>!historicalIds.has(id)),historical:Boolean(input.historyContext),snapshot:input.historyContext}]:[]),
    ...(input?.derivedContextEvidenceIds?[{ids:input.derivedContextEvidenceIds,historical:false,snapshot:undefined}]:[]),
    ],async group=>({...group,ids:(await resolveLineage({version:1,complete:true,ids:[...group.ids]}))!.ids}));
  };
  const assertOpeningContext=async (input:QueryInput,scope:ReturnType<typeof ownerChatMemoryScope>)=>{
    if(input.openingMemories?.length&&!await evidenceReader.currentMemoryLeadsAllowed(input.openingMemories,input.contextTime,scope))throw contextFailure('context_evidence_restricted');
    const entries=input.openingStandingIndex?.entries;
    if(entries?.length&&!await evidenceReader.currentStandingIndexAllowed(entries,input.contextTime,scope))throw contextFailure('context_evidence_restricted');
  };
  const assertModelContext=async (input:QueryInput|undefined)=>{
    for(const snapshot of [input?.historyContext,input?.conversation?.historyContext])if(snapshot){await conversations.assertHistoryContext(snapshot);if(!snapshot.evidenceDependencies.complete)throw contextFailure('context_lineage_incomplete');}
    if(input?.historicalSelection){
      const snapshot=input.conversation?.historyContext;if(!snapshot)throw contextFailure('context_lineage_incomplete');
      const removed=[...(input.historicalSelection.evidenceIds??[]).filter(id=>!input.evidenceIds?.includes(id)),...(input.historicalSelection.anchorEvidenceIds??[]).filter(id=>!input.anchorEvidenceIds?.includes(id))];
      const permitted=await conversations.retiredSelection(snapshot,removed);
      if(removed.some(id=>!permitted.has(id))||input.historicalSelection.evidenceIds&&input.evidenceIds===undefined)throw contextFailure('context_evidence_restricted');
    }
    await assertSourceContextDependencies(sourceContexts,sourceContextDependencies(input));
    const sources=(input as QueryScope|undefined)?.sourceIds;
    if(sources!==undefined&&await asyncSome(sourceContextDependencies(input),async pin=>!sources.includes(pin.sourceId)||!await allowedSource(pin.sourceId)))throw contextFailure('context_evidence_restricted');
    if(await asyncSome(input?.derivedContextEvidenceIds??[],async id=>!await evidenceReader.deletionContextAllowed(id,new EvidenceExposurePolicy())))throw new StoreError('Derived context evidence is no longer permitted for this model',409);
    const conversationText=Boolean(input?.conversation?.workingMemory?.text||input?.conversation?.turns.some(turn=>!turn.evidenceDeleted&&turn.answer));
    const taskText=Boolean(input?.taskContext?.previousSummary||input?.taskContext?.turns?.length);
    const hasOpening=Boolean(input?.openingMemories?.length||input?.openingStandingIndex?.entries.length);
    if(conversationText&&input?.conversation?.evidenceDependencies?.complete!==true||
      (taskText||hasOpening)&&input?.contextEvidenceDependencies?.complete!==true||
      hasOpening&&!input?.contextEvidenceDependencies?.ids.length)throw contextFailure('context_lineage_incomplete');
    if(input&&hasOpening)await assertOpeningContext(input,ownerChatMemoryScope(input));
  };
  // Exact public selections use the normal current-original exposure policy and
  // retain a content pin across preparation, outbound calls and publication.
  const selectedQueryEvidence=async(input:QueryInput)=>{
    const ids=input.evidenceIds??input.anchorEvidenceIds;
    if(input.executionLane!=='interactive'||ids===undefined||input.responseMode==='memory-extraction')return [];
    if(!await evidenceReader.contextDependenciesAllowed(ids,await policyFor(input)))throw contextFailure('context_evidence_restricted');
    const records=await evidenceReader.evidence(ids.map(id=>'capture:'+id),input);
    if(records.length!==ids.length||input.processingEvidence&&records.some(record=>input.processingEvidence![record.id]!==memoryEvidenceFingerprint(record)))throw contextFailure('context_evidence_restricted');
    return records;
  };
  const selectedQueryMaterial=async (input:Pick<QueryScope,'anchorMaterialRef'|'after'|'before'|'deviceId'|'sourceIds'>,scoped=false)=>{
    // Admission/preparation check the whole selected range. A delegated child
    // can narrow that range; its actual reads still enforce the narrower scope,
    // while every model boundary keeps checking the selected version/exposure.
    if(input.anchorMaterialRef&&!await evidenceReader.queryMaterialReference(input.anchorMaterialRef,scoped?input:{}))throw contextFailure('context_evidence_restricted');
  };
  const assertModelEvidence=async(input:QueryInput|undefined)=>{
    if(input)await selectedQueryMaterial(input);
    if(modelAuthorization.currentId){
      // Source exclusion resolves lineage only when the active grant needs it.
      await modelAuthorizationHost.assertEvidence(async ()=>[...(input?.evidenceIds??[]),...(await modelContextGroups(input)).flatMap(group=>group.ids)]);
      await modelAuthorization.assertDisclosure(sourceContextDependencies(input).map(pin=>({sourceId:pin.sourceId})));
      const catalog=(input as QueryInput&{memoryCatalogMetadata?:MemoryCatalogMetadataReceipt}|undefined)?.memoryCatalogMetadata;
      if(catalog)await modelAuthorization.assertDisclosure(catalog.members.flatMap(member=>member.sourceId?[{sourceId:member.sourceId}]:[]));
      if((input?.taskContext as {turns?:unknown[]}|undefined)?.turns?.length)await modelAuthorization.assertDisclosure([{sourceId:'mote.conversations'}]);
    }
    if(input)await selectedQueryEvidence(input);
    await assertQueryAuthority();
    await input?.assertContextAuthority?.();
    const catalog=(input as (QueryInput&{memoryCatalogMetadata?:MemoryCatalogMetadataReceipt})|undefined)?.memoryCatalogMetadata;
    if(catalog&&!await evidenceReader.memoryCatalogMetadataAllowed(catalog,new EvidenceExposurePolicy()))throw Object.assign(new ProviderFailure({category:'permanent',code:'context_evidence_restricted'}),{statusCode:409,code:'context_evidence_restricted'});
    await assertModelContext(input);
    if(input?.processingImages?.length){
      if(!await evidenceReader.processingEvidenceAllowed(input.processingImages.map(image=>image.id),input.processingEvidence,input.processingMaterialInputs,new EvidenceExposurePolicy()))throw contextFailure('context_evidence_restricted');
    }
    // Derived nodes remain in the fence alongside every original ancestor.
    // Private metadata checks never disclose bodies or grant raw reads.
    const ownerChatScope=ownerChatMemoryScope(input);
    const policy=await policyFor(input),deletionContextIds=new Set(input?.derivedContextEvidenceIds??[]);
    for(const group of await modelContextGroups(input)){
      const retired=group.snapshot?await conversations.assertHistoryContext(group.snapshot):undefined;
      if(group.snapshot){const originals=await conversations.historyOriginalDependencies(group.snapshot);if(!originals.complete||!await evidenceReader.contextDependenciesAllowed(originals.ids,policy,true,retired))throw contextFailure('context_evidence_restricted');}
      for(const ids of await evidenceReader.contextDependencyGroups(group.ids,ownerChatScope!==undefined))if(!await evidenceReader.contextDependenciesAllowed(ids,policy,group.historical,retired,deletionContextIds,ownerChatScope))throw contextFailure('context_evidence_restricted');
    }
    // The bridge may already hold restricted originals while deletion or a
    // Formal input/owner declaration changes. Check the frozen Memory grant at
    // every outbound request as well as before entering the agent; publication
    // validation alone cannot recall a seed already sent to the provider.
    if(input?.responseMode==='memory-extraction'&&input.evidenceIds!==undefined&&!await evidenceReader.processingEvidenceAllowed(
      [...input.evidenceIds,...((input as QueryInput&{processingDisclosedEvidenceIds?:string[]}).processingDisclosedEvidenceIds??[])],input.processingEvidence,input.processingMaterialInputs,new EvidenceExposurePolicy(),
    ))throw Object.assign(new ProviderFailure({category:'permanent',code:'context_evidence_restricted'}),{statusCode:409,code:'context_evidence_restricted'});
  };
  const assertModelEvidenceAsync=async(input:QueryInput)=>{
    input.signal?.throwIfAborted();
    await selectedQueryMaterial(input);
    await selectedQueryEvidence(input);
    await assertQueryAuthority();
    await input.assertContextAuthority?.();
    await assertModelContext(input);
    const policy=await policyFor(input);
    const ownerChatScope=ownerChatMemoryScope(input),deletionContextIds=new Set(input.derivedContextEvidenceIds??[]);
    for(const group of await modelContextGroups(input)){
      const retired=group.snapshot?await conversations.assertHistoryContext(group.snapshot):undefined;
      if(group.snapshot){
        const originals=await conversations.historyOriginalDependencies(group.snapshot);
        if(!originals.complete||!await evidenceReader.contextDependenciesAllowed(originals.ids,policy,true,retired))throw contextFailure('context_evidence_restricted');
      }
      for(const ids of await evidenceReader.contextDependencyGroups(group.ids,ownerChatScope!==undefined)){
        if(!await evidenceReader.contextDependenciesAllowed(ids,policy,group.historical,retired,deletionContextIds,ownerChatScope))throw contextFailure('context_evidence_restricted');
      }
    }
    if(ownerChatScope)await assertOpeningContext(input,ownerChatScope);
    input.signal?.throwIfAborted();
  };
  const assertOwnerChatMemoryBodies=async (ids:string[],input:QueryInput)=>{
    const scope=ownerChatMemoryScope(input);
    if(!scope||!ids.length)return;
    if(await evidenceReader.hasWithdrawnMemory(ids))throw contextFailure('context_evidence_restricted');
    await assertModelEvidence({question:'',...scope,traceContext:input.traceContext,contextEvidenceDependencies:{version:1,complete:true,ids}});
  };
  const pinProcessingEvidence=async (input:QueryInput):Promise<QueryInput>=>{
    const supplied=input as QueryInput&{memoryCatalogMetadata?:MemoryCatalogMetadataReceipt};
    if(!supplied.memoryCatalogMetadata){const receipt=await evidenceReader.memoryCatalogMetadata(input.taskContext);if(receipt)input={...input,memoryCatalogMetadata:receipt,contextSourceContextDependencies:combineSourceContextDependencies([input.contextSourceContextDependencies,receipt.liveSourceContextDependencies??[]])} as QueryInput;}
    if(!input.evidenceIds||input.executionLane==='interactive')return input;
    const missing=input.evidenceIds.filter(id=>!input.processingEvidence?.[id]);
    return missing.length?{...input,processingEvidence:{...Object.fromEntries((await readEvidence(missing)).map(record=>[record.id,memoryEvidenceFingerprint(record)])),...input.processingEvidence}}:input;
  };
  const answerNeedsQualification=(ids:string[],answer:string,question:string)=>evidenceReader.memories.answerNeedsQualification(ids,answer,question);
  return {answerNeedsQualification,contextDependencies,sourceContextDependencies,ownerChatMemoryScope,assertOwnerChatMemoryBodies,sourceSelection,selectedQuerySources,selectedQueryEvidence,selectedQueryMaterial,pinProcessingEvidence,assert:assertModelEvidence,assertAsync:assertModelEvidenceAsync};
}
