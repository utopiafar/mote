import {isDeepStrictEqual} from 'node:util';
import {openingMemoryLead,openingMemoryStandingIndexEntry} from './opening-memory.js';
import {retiredConversationRoot} from './conversation-retention.js';
import type {StatementSync} from 'node:sqlite';
import {z} from 'zod';
import {materialDependencyStatus,type MaterialInputPin} from './material-readiness.js';
import {scopeRecord,scopeRecords,withinEvidenceScope} from './evidence-scope-record.js';
import {CODING_DIALOGUE_SCHEMA_VERSION,attributionContextMetadata,attributionContextSchema,sourceContentTime,sourceContextPins,parseEvidenceRef,evidenceRefId,formatEvidenceRef,formatArtifactRef,parseArtifactRef,sourceItemKinds,sourceTextFormat,decodeSourceText,codingMessageBodySegments,moteConversationSourceId,type AttributionContext,type SourceContextDeclaration,type CaptureRecord,type QueryScope} from '@mote/shared';
import {ContextToolError,createFactAnchorScope,episodeMemberReadKind,type ContextReader,type OpeningStandingIndexEntry,type QueryInput} from '@mote/agent';
import {ContextReadService} from './context-read-service.js';
import {captureMemoryFunnelInput,createCaptureMemoryFunnel,isSystemInterface} from './capture-memory-funnel.js';
import {isSystemScreenshotSurface} from './screenshot-ocr-policy.js';
import {StoreError,type EvidenceStore as Store,type Range} from './evidence-store.js';
import {memoryEvidenceFingerprint,type MemoryStore} from './memory.js';
import {openEvidenceMemoryRecords} from './memory.js';
import type {SourceStore} from './sources.js';
import type {FileStore} from './files.js';
import type {Indexer} from './indexer.js';
import type {FileEvidence} from './file-evidence.js';
import type {ServerDiagnostics} from './diagnostics.js';
import {materialId,parseMaterialRef,type MaterialStore,type MaterialMember,type MaterialRecord} from './materials.js';
import {materialDerivationAllowed} from './material-derivation.js';
import {contextIndex,contextIndexAsync} from './context-index.js';
import {browseSourceContexts,parseSourceContextRef} from './source-context-catalog.js';
import {SourceContextStore} from './source-context.js';
import {browseSourceCatalog} from './source-catalog.js';
import {defaultEvidenceExposurePolicy,type EvidenceExposurePolicy,type EvidenceExposureContext,type EvidenceOperation,type EvidencePhase,type EvidenceRepresentation,type RecipeExposureRoute} from './evidence-exposure.js';
import {CODING_EXPOSURE_ROUTES} from './coding-conversation.js';
import type {SourcePipelineRuntime} from './source-pipelines.js';
import type {SourceItemRecipeCatalog} from './source-item-recipe.js';
import {createHash} from 'node:crypto';
import {ArchivedFileStore} from './archived-files.js';
import {readEvidenceImage} from './evidence-image.js';
import {memoryImageOriginal,type MemoryImageGrant} from './memory-image-grants.js';
import {queryActivitySummaryReadModel,queryCommitmentReadModel,querySpendingAndComparisonReadModel,type FactReadOptions,type FactReadRange,type FactReadStore} from './fact-read-models.js';

const FACTS_DOMAINS=['spending','commitments','activity'] as const;
export type FactsDomain=(typeof FACTS_DOMAINS)[number];
export interface FactsReadArgs extends FactReadRange{
  readonly domain:FactsDomain;
  readonly sourceIds?:readonly string[];
}
const FACTS_DEFAULT_WINDOW_MS=7*24*3600_000;
const FACTS_CITATION_NOTE='Deterministic structured projection over the scanned range. To quote original text, expand the returned evidenceIds with the evidence tool; only those IDs are valid discovery anchors.';

/** Read-only topic projections. An omitted window defaults to the last 7 days so
 * a bare call never scans the whole archive. */
function readFactsModel(store:FactReadStore,args:FactsReadArgs){
  if(!FACTS_DOMAINS.includes(args.domain))throw new StoreError('Unknown facts domain',400);
  const before=args.before??new Date().toISOString();
  const after=args.after??new Date(Date.parse(before)-FACTS_DEFAULT_WINDOW_MS).toISOString();
  // The Host grant travels beside the range; the strict range schema takes only
  // its own fields.
  const range:FactReadRange={
    after,before,
    ...(args.timeZone===undefined?{}:{timeZone:args.timeZone}),
    ...(args.deviceId===undefined?{}:{deviceId:args.deviceId}),
    ...(args.appId===undefined?{}:{appId:args.appId}),
    ...(args.limit===undefined?{}:{limit:args.limit}),
    ...(args.topN===undefined?{}:{topN:args.topN}),
  };
  const options:FactReadOptions=args.sourceIds===undefined?{}:{sourceIds:args.sourceIds};
  const model=args.domain==='spending'?querySpendingAndComparisonReadModel(store,range,options)
    :args.domain==='commitments'?queryCommitmentReadModel(store,range,options)
    :queryActivitySummaryReadModel(store,range,options);
  return {...model,domain:args.domain,projection:'deterministic_structured_read_model' as const,note:FACTS_CITATION_NOTE};
}
import {fileAttachmentAvailable,fileAttachmentParent,fileAttachmentVersions} from './file-attachments.js';
import {materialSourcePin,materialSourceCurrent,type MaterialSourcePin} from './material-source-pin.js';
import {authoredRecordProjection,SOURCE_ITEM_ORGANIZER_VERSION} from './material-organizers.js';
import {memorySchema,type Memory} from './memory-schema.js';
import type {MemoryRecipeBinding} from './memory-strategy-contract.js';
import type {ManualMemoryInputPlanRequest} from './memory-input-plans.js';
import {releasedMemoryOriginal,memoryWithOriginalAvailability} from './memory-original-retention.js';
import {combineSourceContextDependencies,sourceContextDeclarationsIntact,sourceContextDependenciesCurrent} from './source-context-lineage.js';
import {isQueryOnly} from './schema-installation.js';
import {installAssistantCardMaterialVisibility} from './assistant-card-storage.js';
import type {projectWorkPage} from './assistant-understanding.js';
import type {CaptureRead,CaptureContextRead,SourceFileCatalogRead,MaterialRead,MemoryRead,MemoryReadQuery,MemoryReadExposure,MemoryCategoryFilter,MemoryInputAccess,MemoryCatalogMetadataReceipt} from './evidence-read-ports.js';
export type {MemoryCatalogMetadataReceipt} from './evidence-read-ports.js';
const attributionMetadata=(context:AttributionContext)=>JSON.stringify(attributionContextMetadata(context));
function sameNonSourceAttribution(current:AttributionContext|undefined,recorded:AttributionContext|undefined):boolean {
  const strip=(value:AttributionContext|undefined)=>{
    if(!value)return null;
    const {ownerAccount:_,sourceDeclaration:__,sourceContexts:___,ownerRelation,basis,...rest}=value;
    const materialOwned=basis==='owner_material'||Boolean(rest.correction)||Boolean(rest.materialDeclarations)||Boolean(rest.itemAnnotations?.length);
    return {...rest,...(materialOwned?{ownerRelation,basis}:{})};
  };
  const a=strip(current),b=strip(recorded);
  const empty=(v:Record<string,unknown>|null)=>!v||Object.entries(v).every(([k,val])=>k==='version'||val===undefined||(Array.isArray(val)&&!val.length));
  if(empty(a)&&empty(b))return true;
  return JSON.stringify(a)===JSON.stringify(b);
}
function memoryEvidenceProofMatches(anchor:CaptureRecord&{fileEvidence?:unknown},proof:Pick<Memory['evidence'][number],'id'|'contentHash'|'attributionContext'>,fingerprints?:Map<CaptureRecord,string>):boolean {
  let hash=fingerprints?.get(anchor);
  if(hash===undefined){hash=memoryEvidenceFingerprint(anchor);fingerprints?.set(anchor,hash);}
  if(hash===proof.contentHash)return true;
  if(!sameNonSourceAttribution(anchor.attributionContext,proof.attributionContext))return false;
  return memoryEvidenceFingerprint({...anchor,attributionContext:proof.attributionContext})===proof.contentHash;
}

/** One range can encounter the same original through several Materials and
 * again in the raw stream. Only its first evaluation should affect deduplication. */
function rangeCaptureAdmission(store:Store){
  const funnel=createCaptureMemoryFunnel(),memberDecisions=new Map<string,boolean>();
  const capture=(record:CaptureRecord)=>memberDecisions.get(record.id)??funnel.evaluate(captureMemoryFunnelInput(record)).admit;
  const material=(members:readonly MaterialMember[])=>{
    // An aggregate block can quote more than its named anchor. Check every
    // capture before admitting any of the Material's blocks or recipe plans.
    const ids=members.flatMap(member=>member.kind==='capture'?[evidenceRefId(member.ref,'capture')!]:[]);
    const unread=ids.filter(id=>!memberDecisions.has(id));
    for(let offset=0;offset<unread.length;offset+=200){
      for(const record of store.evidence(unread.slice(offset,offset+200)))memberDecisions.set(record.id,capture(record));
    }
    return ids.every(id=>memberDecisions.get(id));
  };
  return {capture,material};
}

// Bound to one scope in a synchronous read. Preloaded originals and access
// decisions are populated only by the topic snapshot, never by a caller.
type EvidenceBatchViews={
  scoped:Map<string,MaterialMember[]|undefined>;heads:Map<string,CaptureRecord|undefined>;
  parts?:ReturnType<MemoryStore['lineageEvidence']>['parts'];
  currentMaterials?:ReadonlySet<string>;
  nonFiles?:ReadonlySet<string>;
  sourceKinds?:Map<string,string>;
  captures?:ReadonlyMap<string,CaptureRecord>;
  membersAllowed?:Map<string,boolean>;
};
type MemoryLineageBatch={
  materialAccess:Map<string,boolean>;batchViews:EvidenceBatchViews;paused?:ReadonlySet<string>;
  declarations:{sources:Map<string,boolean>;intact:Map<string,boolean>};
  current:Map<string,boolean>;ancestors:Map<string,string[]>;
  proofs?:ReturnType<MemoryStore['lineageEvidence']>;
  metadata?:Map<string,CaptureRecord>;
  receipts?:Set<string>;
  allowed?:Map<CaptureRecord,Map<EvidenceOperation,boolean>>;
  fingerprints?:Map<CaptureRecord,string>;
};
function memoryLineageBatch():MemoryLineageBatch {
  return {materialAccess:new Map(),batchViews:{scoped:new Map(),heads:new Map()},
    declarations:{sources:new Map(),intact:new Map()},current:new Map(),ancestors:new Map()};
}
const ownerChatMemory=Symbol('owner chat Memory');
export type MemoryPageArgs=MemoryReadQuery;
export type MemoryExposure=MemoryReadExposure&{[ownerChatMemory]?:true};
export class MemoryOriginalWithdrawn extends StoreError {
  constructor(){super('Memory invalidated by original deletion',410);}
}

export {parseEvidenceRef} from '@mote/shared';
export {withinEvidenceScope} from './evidence-scope-record.js';
/** Trusted hosting callbacks for one agent view. The view still rechecks
 * exposure, currentness and source authority on every read. */
export interface EvidenceReaderAgentOptions {
  assertSources?:(ids:readonly string[])=>void;
  assertEvidence?:(ids:readonly string[])=>void;
  diagnostics:ServerDiagnostics;
  allowQueryImages?:()=>boolean;
  exposurePolicy?:EvidenceExposurePolicy;
  currentOperation?:()=> 'query'|'memory';
  currentContextTime?:()=>string|undefined;
  currentGrantContext?:()=>object|undefined;
  currentOwnerChat?:()=>boolean;
  currentProcessingEvidence?:()=>Readonly<Record<string,string>>|undefined;
  currentMaterialInputs?:()=>readonly MaterialInputPin[]|undefined;
  materialWorkPage?:(material:MaterialRecord,scope:QueryScope,ranges:{id:string;offset:number;length:number}[])=>ReturnType<typeof projectWorkPage>|undefined;
}

export type ReadExposureSnapshot={
  declared:string[];
  sources:Array<[string,readonly RecipeExposureRoute[]|undefined]>;
};

/** Long-lived read-only service. Never stores credentials or a previous request's scope. */
export class EvidenceReader implements CaptureRead,CaptureContextRead,SourceFileCatalogRead,MaterialRead,MemoryRead,MemoryInputAccess {
  readonly memories:MemoryStore;
  memoryCategoryMembers?:()=>{personIds:ReadonlySet<string>;matterEvidenceIds:ReadonlySet<string>};
  private readonly archivedFiles:ArchivedFileStore;
  private lifecycleDisposed=false;
  private readonly derivedChecks=new Set<string>();
  private releaseDerivedRead?:()=>void;
  private readonly dependencyAnchorStatements=new Map<boolean,StatementSync>();
  private dependencyFileChunksStatement?:StatementSync;
  private dependencyDerivedStatement?:StatementSync;
  private dependencyTombstoneStatement?:StatementSync;
  private dependencyMemoriesStatement?:StatementSync;
  private readonly ownerMemoryTotalCache=new Map<string,{total:number;expiresAt:number}>();
  constructor(readonly store:Store,readonly sources:SourceStore,readonly files?:FileStore,private readonly indexer?:Pick<Indexer,'search'>,private readonly fileEvidence?:FileEvidence,private readonly materials?:MaterialStore,private readonly sourcePipelines?:SourcePipelineRuntime,private readonly sourceItemRecipes?:SourceItemRecipeCatalog,private readonly materialMemoryReady?:(ref:string)=>boolean,private readonly sourceContexts:SourceContextStore=new SourceContextStore(store),memory?:{records?:MemoryStore}){
    this.archivedFiles=new ArchivedFileStore(store);
    if(materials&&!isQueryOnly(store.db))installAssistantCardMaterialVisibility(store.db);
    this.memories=memory?.records??openEvidenceMemoryRecords(store,materials,files);
  }
  private assertOpen(){if(this.lifecycleDisposed)throw new StoreError('Evidence context reader is unavailable',503);}
  private isSourceTombstoned(sourceId?:string,externalId?:string):boolean {
    if(!sourceId||!externalId)return false;
    return Boolean((this.dependencyTombstoneStatement??=this.store.db.prepare("SELECT CASE WHEN current=0 THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=?")).get(sourceId,externalId)?.deleted);
  }
  /** The production Evidence owner binds this once, alongside its real ports. */
  bindDerivedMaterials(){this.releaseDerivedRead??=this.materials?.bindDerivedReadPolicy(material=>this.derivedMaterialAllowed(material,defaultEvidenceExposurePolicy));}
  private derivedMaterialAllowed(material:MaterialRecord,policy:EvidenceExposurePolicy):boolean {
    const derivation=this.materials?.derivation(material.ref);if(!derivation)return true;
    if(this.derivedChecks.has(material.ref))return false;
    this.derivedChecks.add(material.ref);
    try{return materialDerivationAllowed({store:this.store,sourceContexts:this.sourceContexts,sourceId:material.origin.sourceId,externalId:material.origin.externalId,derivation,evidenceAllowed:ids=>this.contextDependencyGroups(ids).every(group=>this.contextDependenciesAllowed(group,policy))});}
    finally{this.derivedChecks.delete(material.ref);}
  }
  imageReference(ref:string,scope:Range={}){
    const id=evidenceRefId(ref,'capture');if(!id)return;
    const metadata=scopeRecord(this.store,id);if(!metadata||!withinEvidenceScope(metadata,scope))return;
    const value=this.store.imageReference(id);return value?{...value,id,source:metadata.source}:undefined;
  }
  evidence(refs:string[],scope:Range={}){
    return this.readEvidence(refs,scope,false);
  }
  private evidenceById(ids:string[],scope:Range={},batchViews?:EvidenceBatchViews){return this.readEvidence(ids.map(id=>formatEvidenceRef('capture',z.string().uuid().parse(id))),scope,false,batchViews);}
  /** Owner archive views may inspect retained old quotes; model tools stay current-only. */
  archivedEvidence(refs:string[],scope:Range={}){
    return this.readEvidence(refs,scope,true);
  }
  withReadMetadata<T>(read:()=>T):T {
    return this.materials?this.materials.withReadMetadata(read):read();
  }
  authorityEpoch():string {
    return `${this.sources.authorityEpoch()}:${this.sourcePipelines?.authorityEpoch()??''}`;
  }
  hasCodingOriginals(ids:string[]){return this.materials?.hasCodingOriginals(ids)??false;}
  private static isEmptyRange(scope:Range):boolean {
    return scope.deviceId===undefined&&scope.source===undefined&&scope.sourceId===undefined&&scope.sourceIds===undefined&&
      scope.projectKey===undefined&&scope.repositoryKey===undefined&&scope.provider===undefined&&scope.sessionId===undefined&&
      scope.after===undefined&&scope.before===undefined&&scope.appId===undefined&&scope.collection===undefined&&scope.ocrStatus===undefined;
  }
  private readEvidence(refs:string[],scope:Range,includeHistorical:boolean,batchViews?:EvidenceBatchViews,mode:'full'|'metadata'|'membership'='full'){
    const ids=[...new Set(refs.map(ref=>parseEvidenceRef(ref)).filter(ref=>ref?.kind==='capture').map(ref=>ref!.id))];
    // Only the archive membership counter may consume id-only records.
    // Lineage also needs privacy and provenance for paused, unbounded sources.
    const metadataOnly=mode!=='full';
    const fastOwnerMembership=mode==='membership'&&includeHistorical&&EvidenceReader.isEmptyRange(scope);
    const parts=metadataOnly?batchViews?.parts:undefined,selectedIds=parts&&new Set(ids);
    const rawMaterialRecords=parts?parts.materials.filter(record=>selectedIds!.has(record.id)):this.materials?.evidence(ids,false,metadataOnly)??[];
    const currentMaterialIds=batchViews?.currentMaterials??(rawMaterialRecords.length?this.materials?.currentEvidenceIds(rawMaterialRecords.map(record=>record.id)):undefined);
    const materialRecords=rawMaterialRecords.flatMap(record=>{
      const ref=record.provenance?.uri?.split('#')[0];if(!ref)return [];
      const prior=this.materials?.get(ref),current=prior&&this.materials?.get(prior.id);
      const active=current&&(fastOwnerMembership&&prior?.ref===current.ref?(currentMaterialIds?.has(record.id)?record:undefined):this.currentMaterialAnchor(record,current,metadataOnly,currentMaterialIds));
      const material=active?current:includeHistorical?prior:undefined;
      if(!material)return [];
      if(batchViews&&!batchViews.scoped.has(material.ref))batchViews.scoped.set(material.ref,this.scopedMaterial(material.ref,scope,batchViews.captures)?.members);
      const members=batchViews?batchViews.scoped.get(material.ref):this.scopedMaterial(material.ref,scope)?.members;
      if(!members)return [];
      const selected=active??record;
      if(fastOwnerMembership)return [selected];
      if(batchViews&&!batchViews.heads.has(material.ref))batchViews.heads.set(material.ref,this.materialHead(material,scope,members));
      const head=batchViews?batchViews.heads.get(material.ref):this.materialHead(material,scope);
      return [head?this.materialCard(material,head,undefined,selected)??selected:selected];
    });
    const captureRecords=fastOwnerMembership
      ?(ids.length?(this.store.db.prepare('SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?)) AND fingerprint IS NOT NULL AND deleted_at IS NULL').all(JSON.stringify(ids)) as {id:string}[]).map(row=>({id:row.id} as CaptureRecord)):[])
      :metadataOnly?scopeRecords(this.store,ids):this.store.evidence(ids);
    const chunks=parts?parts.files.filter(record=>selectedIds!.has(record.id)):this.files?.evidence(ids,metadataOnly)??[];
    const records=[...captureRecords,...materialRecords,...chunks];
    if(fastOwnerMembership)return records;
    const contexts=metadataOnly?undefined:this.materials?.contextsForEvidence(records);
    return records.map((record,index)=>({...record,...(contexts?{attributionContext:contexts[index]}:{})})).filter(record=>{
      if(!withinEvidenceScope(record,scope))return false;if(includeHistorical)return true;
      const file=!batchViews?.nonFiles?.has(record.id)&&this.files?.fileForRead(record.id);if(file)return Boolean(this.files!.readableFile(record.id));
      const p=record.provenance;return !this.isSourceTombstoned(p?.sourceId,p?.externalId);
    });
  }
  /** An unchanged block can reuse an anchor created by an earlier revision. Bind
   * it to the active block in the current head before exposing it to a model. */
  private currentMaterialAnchor(record:CaptureRecord,current:MaterialRecord,metadataOnly=false,currentMaterialIds?:ReadonlySet<string>):CaptureRecord|undefined {
    const isCurrent=currentMaterialIds?currentMaterialIds.has(record.id):Boolean(this.materials?.isCurrentEvidence(record.id));
    if(!isCurrent||!record.provenance?.uri)return;
    const oldRef=record.provenance.uri.split('#')[0];
    const active=(metadataOnly
      ?this.store.db.prepare(`SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,'' text FROM material_state b
        WHERE b.kind='material_block_version' AND b.item_id=? AND json_extract(b.metadata_json,'$.anchor_id')=? AND CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=? AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>?)
        UNION ALL SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,'' text FROM material_state b
        WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND json_extract(b.metadata_json,'$.anchor_id')=? LIMIT 1`)
      :this.store.db.prepare(`SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,COALESCE(sc.text,p.content_text,'') AS text FROM material_state b
        LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
        LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
        WHERE b.kind='material_block_version' AND b.item_id=? AND json_extract(b.metadata_json,'$.anchor_id')=?
          AND CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=? AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>?)
        UNION ALL SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,COALESCE(sc.text,p.content_text,'') AS text FROM material_state b
        LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
        LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
          WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND json_extract(b.metadata_json,'$.anchor_id')=? LIMIT 1`)
    ).get(current.id,record.id,current.sequence,current.sequence,current.id,current.revision,record.id) as {block_id:string;text:string}|undefined;
    if(oldRef!==current.ref&&!active)return;
    return {...record,ocrText:metadataOnly?'':(active?.text??record.ocrText),windowTitle:current.title,appName:current.title,
      provenance:{...record.provenance,revision:current.revision,
        uri:`${current.ref}#${active?.block_id??record.provenance.uri.slice(oldRef.length+1)}`}};
  }
  memory(ref:string,scope:Range={},ownerArchive=false){
    this.assertOpen();
    const parsed=parseEvidenceRef(ref);if(parsed?.kind!=='memory')return;
    if(!this.memoryDetailVisible(parsed.id,scope,ownerArchive,{policy:defaultEvidenceExposurePolicy,operation:'expand',reportWithdrawn:true},true))return;
    return memoryWithOriginalAvailability(this.store,this.memories.get(parsed.id));
  }
  memoryPage(args:MemoryPageArgs={},ownerArchive=false){
    this.assertOpen();
    return this.memoryCatalogPage(args,ownerArchive);
  }
  async memoryAsync(ref:string,scope:Range={},ownerArchive=false,exposure:MemoryExposure={policy:defaultEvidenceExposurePolicy,operation:'expand'}):Promise<Memory|undefined>{
    this.assertOpen();
    const parsed=parseEvidenceRef(ref);if(parsed?.kind!=='memory')return;
    if(!this.memoryDetailVisible(parsed.id,scope,ownerArchive,exposure,exposure.operation==='memory'))return;
    return memoryWithOriginalAvailability(this.store,memorySchema.parse(this.memories.get(parsed.id)));
  }
  async memoryPageAsync(args:MemoryPageArgs={},ownerArchive=false,exposure:MemoryExposure={policy:defaultEvidenceExposurePolicy,operation:'discover'}){
    this.assertOpen();
    const page=ownerArchive
      ?this.ownerMemoryPage(args)
      :this.agentMemoryPage(args,exposure);
    if(args.level!=='detail')return page;
    const items:Memory[]=[];
    for(const metadata of page.items){
      try{items.push(memoryWithOriginalAvailability(this.store,ownerArchive?this.memories.get(metadata.id):metadata));}
      catch(error){if(!(error instanceof StoreError&&error.statusCode===404))throw error;}
    }
    const present=this.memoryListStillPresent(items,ownerArchive||exposure[ownerChatMemory]===true);
    const pageTotal='total' in page&&typeof page.total==='number'?page.total:undefined;
    const total=pageTotal===undefined?undefined:Math.max(0,pageTotal-(page.items.length-present.length));
    return {...page,items:present,...(total===undefined?{}:{total})};
  }
  ownerChatMemoryPage(args:MemoryPageArgs={}){
    return this.memoryPageAsync(args,false,{policy:defaultEvidenceExposurePolicy,operation:'discover',[ownerChatMemory]:true});
  }
  assertMemoryReadable(cards:readonly Memory[],policy?:EvidenceExposurePolicy){
    this.assertOpen();
    this.assertMemoryDisclosure(cards,policy);
  }
  /** The topic directory intersects three independent reads: live expansion,
   * strict Memory disclosure, and (for navigation) owner archive membership.
   * There is no await or reuse of authority outside this synchronous pass. */
  topicInputs(groups:readonly string[][],scope?:Range):ReadonlyMap<string,Memory>{
    this.assertOpen();
    const result=new Map<string,Memory>();
    if(!groups.length)return result;
    // An omitted scope is a direct host read. An empty scope still needs the
    // archive's current validity window and exactly one original for each link.
    const cards=this.memories.getMany(groups.flat(),{...scope,status:'published',excludeWithdrawn:true,includeHistory:scope===undefined});
    const eligible=groups.filter(group=>group.every(id=>{
      const card=cards.get(id);
      return card?.status==='published'&&!card.supersededBy;
    }));
    const revoked=this.memorySourceRevokedIds([...new Set(eligible.flat())]);
    const ids=[...new Set(eligible.filter(group=>group.every(id=>!revoked.has(id))).flat())];
    if(!ids.length)return result;
    return this.withReadMetadata(()=>{
      const links=this.memoryDependencyIds(ids);
      const originals=[...new Set([...links.values()].flat())];
      const batch=this.topicLineageBatch(ids.map(id=>cards.get(id)!),originals);
      // Scoped archive membership must not borrow the unscoped live view.
      const views=scope&&EvidenceReader.isEmptyRange(scope)?batch.batchViews:undefined;
      const membership=scope&&this.memoryOriginalsInScope(originals,scope,true,views);
      const policy=defaultEvidenceExposurePolicy;
      for(const id of ids){
        const card=cards.get(id)!,dependencies=links.get(id);
        if(!dependencies?.length||membership&&!dependencies.every(id=>membership.get(id)===1))continue;
        const lineage=this.memoryLineage(card,dependencies);
        try{
          if(!this.memoryLineageVisible(card,lineage,{},false,{policy,operation:'expand'},false,batch)||
             !this.memoryLineageVisible(card,lineage,{},false,{policy,operation:'memory'},true,batch))continue;
          // Expansion normally returns the canonical proof unchanged. A
          // release projection must never pass as the original pinned body.
          if(card.evidence.some(e=>e.originalAvailable===false||batch.receipts.has(e.id))&&
            !isDeepStrictEqual(card,memoryWithOriginalAvailability(this.store,card)))continue;
          result.set(id,card);
        }catch(error){if(!(error instanceof StoreError&&[404,409].includes(error.statusCode)))throw error;}
      }
      return result;
    });
  }

  private topicLineageBatch(cards:Memory[],dependencies:string[]){
    const anchors=[...new Set(cards.flatMap(card=>card.evidenceIds))];
    const proofs=this.memories.lineageEvidence(anchors,dependencies);
    const ids=new Set([...dependencies,...anchors]);
    for(const card of cards)for(const reference of card.evidence)ids.add(reference.id);
    const receipts=new Set(this.store.db.prepare('SELECT id FROM memory_provider_evidence_revocations WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify([...ids])).map(row=>String(row.id)));
    const captures=new Map(scopeRecords(this.store,dependencies).map(record=>[record.id,record]));
    const batchViews:EvidenceBatchViews={
      parts:proofs.parts,captures,scoped:new Map(),heads:new Map(),sourceKinds:new Map(),membersAllowed:new Map(),
      nonFiles:this.files?.nonFileEvidenceIds([...ids]),
      currentMaterials:this.materials?.currentEvidenceIds(proofs.parts.materials.map(m=>m.id)),
    };
    // Keep scopeRecord's precedence over Material and file representations.
    // The archive still counts *all* representations to reject ambiguity.
    const metadata=new Map(captures);
    const refs=dependencies.filter(id=>!captures.has(id)).map(id=>formatEvidenceRef('capture',id));
    for(const record of this.readEvidence(refs,{},false,batchViews,'metadata')){
      if(!metadata.has(record.id))metadata.set(record.id,record);
    }
    return {...memoryLineageBatch(),batchViews,proofs,metadata,receipts,current:proofs.current,ancestors:proofs.ancestors,
      allowed:new Map<CaptureRecord,Map<EvidenceOperation,boolean>>(),fingerprints:new Map<CaptureRecord,string>()};
  }

  private hasMaterialSource(record:CaptureRecord,scope:Range,authored:ReadonlySet<string>){
    if(authored.has(record.id)||this.sourceItemMaterial(record,scope)||record.provenance?.document?.coding)return true;
    const sourceId=record.provenance?.sourceId;
    return Boolean(sourceId&&record.source!=='screen'&&record.source!=='ui_page'&&this.store.db.prepare("SELECT 1 FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId));
  }
  materialAllowedForMemory(ref:string,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,required?:readonly string[],selectionReady?:boolean){
    return this.materials?.withReadMetadata(()=>{
      const material=this.materials!.get(ref);
      return Boolean(material&&this.materials!.get(material.id)?.ref===material.ref&&this.materialExposure(material,'memory',policy,required,false,selectionReady));
    })??false;
  }
  materialPlanAllowed(id:string,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy){
    const material=this.materials?.get(id);
    return Boolean(material&&this.materialExposure(material,'memory',policy,undefined,true));
  }
  materialSourceCurrent(pin:MaterialSourcePin,id:string){
    return Boolean(this.materials&&materialSourceCurrent(this.store,this.materials,pin,id,this.sourcePipelines));
  }
  memoryPlanSelection(scope:Range,bindings:readonly MemoryRecipeBinding[],policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,evidenceIds?:readonly string[],maximum=20000){
    const manualPlans:ManualMemoryInputPlanRequest[]=[],raw=new Set<string>(),unavailable:string[]=[],materialOriginals=new Set<string>();
    const admission=rangeCaptureAdmission(this.store);
    const addMaterial=(material:MaterialRecord,allowList?:string[])=>{
      const scoped=this.scopedMaterial(material.ref,scope);
      if(!scoped||!this.materialPlanAllowed(material.id,policy)){unavailable.push(material.ref);return;}
      if(!evidenceIds&&!admission.material(scoped.members))return;
      const sourcePin=materialSourcePin(this.store,this.materials!,material,this.sourcePipelines);
      for(const strategy of bindings){
        const required=[...(strategy.requires??(allowList?this.materials!.requirementsForEvidence(material.ref,allowList):this.sourcePipelines?.memoryWork.sourceRequirements(material.ref))??['material'])];
        manualPlans.push({materialId:material.id,selectedRef:material.ref,sourcePin,strategy,required,...(allowList?{evidenceAllowList:allowList}:{})});
      }
      const original=this.authoredMaterialOriginal(material);
      if(original)materialOriginals.add(original.id);
      if(manualPlans.length>2000||manualPlans.length+raw.size>maximum)throw new StoreError('Choose a smaller range or fewer recipes for memory extraction',413);
    };
    if(evidenceIds){
      const selected=new Map<string,{material:MaterialRecord;ids:string[]}>();
      for(const id of new Set(evidenceIds)){
        const record=this.memories.readEvidence([id])[0];
        if(!record||!withinEvidenceScope(record,scope)||!this.memories.isCurrentEvidence(id))throw new StoreError('Selected evidence is missing or outside the selected range',409);
        const anchor=this.materials&&this.store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id=? AND kind='material_evidence'").get(`me:${id}`);
        const material=anchor?this.materials!.get(String(anchor.material_id)):undefined;
        if(material){const entry=selected.get(material.id)??{material,ids:[]};entry.ids.push(id);selected.set(material.id,entry);}
        else raw.add(id);
      }
      for(const {material,ids} of selected.values())addMaterial(material,ids);
      for(const id of materialOriginals)raw.delete(id);
    }else{
      let cursor:string|undefined;
      do{const page=this.materialCatalog({...scope,cursor,limit:100});for(const material of page.items)addMaterial(material);cursor=page.nextCursor??undefined;}while(cursor);
      do{const page=this.store.list({...scope,cursor,limit:200});
        for(const record of page.items){
          if(this.hasMaterialSource(record,scope,materialOriginals))continue;
          if(bindings.every(binding=>binding.requires!==undefined)||record.ocr?.status==='pending'||record.ocr?.status==='failed')continue;
          if(record.ocrText.length&&this.memories.isCurrentEvidence(record.id)&&record.provenance?.layer!=='reference'&&record.provenance?.document?.fileIndex?.coverage!=='lightweight'&&
            this.captureExposure(record,'memory',policy,'capture')&&admission.capture(record))raw.add(record.id);
          if(manualPlans.length+raw.size>maximum)throw new StoreError('Choose a smaller range or fewer recipes for memory extraction',413);
        }
        cursor=page.nextCursor??undefined;
      }while(cursor);
    }
    return {manualPlans,evidenceIds:[...raw],unavailable};
  }
  memorySelection(scope:Range={},maximum=20000,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,requirements:readonly (readonly string[]|undefined)[]=[undefined]){
    const ids=new Set<string>(),waiting:string[]=[],unavailable:string[]=[],materialOriginals=new Set<string>();
    const admission=rangeCaptureAdmission(this.store);
    const add=(id:string)=>{const record=this.memories.readEvidence([id])[0];
      if(record&&withinEvidenceScope(record,scope)&&this.memories.isCurrentEvidence(id)&&record.ocrText.length&&record.provenance?.layer!=='reference'&&record.provenance?.document?.fileIndex?.coverage!=='lightweight')ids.add(id);
      if(ids.size>maximum)throw new StoreError('Choose a smaller range or fewer recipes for memory extraction',413);
    };
    let cursor:string|undefined;
    do{const page=this.materialCatalog({...scope,cursor,limit:100});
      for(const material of page.items){
        const selections=requirements.map(required=>({required,input:required?this.materials!.input(material.ref,required):undefined}));
        if(selections.some(({required})=>!this.materialAllowedForMemory(material.ref,policy,required))){
          const pending=selections.some(({required,input})=>required?input?.dependencies.some(d=>d.state==='pending'):material.coverage.state!=='complete');
          (pending?waiting:unavailable).push(material.ref);continue;
        }
        const scoped=this.scopedMaterial(material.ref,scope);
        if(!scoped||!admission.material(scoped.members))continue;
        const original=this.authoredMaterialOriginal(material);
        if(original)materialOriginals.add(original.id);
        const anchors=[...new Set(selections.flatMap(({input})=>input?.evidenceIds??this.materials!.evidenceIds(material.ref)))];
        if(anchors.length){anchors.forEach(add);continue;}
        for(const member of scoped.members){const id=evidenceRefId(member.ref,'capture');if(id)add(id);}
      }
      cursor=page.nextCursor??undefined;
    }while(cursor);
    cursor=undefined;
    do{const page=this.store.list({...scope,cursor,limit:200});
      for(const record of page.items){
        if(this.hasMaterialSource(record,scope,materialOriginals))continue;
        if(requirements.some(required=>required!==undefined)){unavailable.push(record.id);continue;}
        if(record.ocr?.status==='pending'){waiting.push(record.id);continue;}
        if(record.ocr?.status==='failed'){unavailable.push(record.id);continue;}
        if(this.captureExposure(record,'memory',policy,'capture')&&admission.capture(record))add(record.id);
      }
      cursor=page.nextCursor??undefined;
    }while(cursor);
    return {evidenceIds:[...ids],waiting,unavailable};
  }

  /** The release receipt is written before the original disappears and names
   * the exact affected fingerprints. It also survives portable restore. */
  private withdrawnMemoryIds(ids:readonly string[]){
    if(!ids.length)return new Set<string>();
    return new Set(this.store.db.prepare(`SELECT m.id FROM json_each(?) wanted JOIN memories m ON m.id=wanted.value
      WHERE EXISTS(SELECT 1 FROM evidence_links d JOIN memory_provider_evidence_revocations r ON r.id=d.target_id
        WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=m.id AND json_extract(r.json,'$.releasedOriginal.memoryFingerprints.'||m.id)=json_extract(m.json,'$.fingerprint'))`)
      .all(JSON.stringify(ids)).map(row=>String(row.id)));
  }
  hasWithdrawnMemory(ids:readonly string[]){return this.withdrawnMemoryIds(ids).size>0;}
  private memoryDependencyIds(ids:readonly string[]){
    const result=new Map<string,string[]>();
    if(!ids.length)return result;
    for(const row of this.store.db.prepare("SELECT owner_id AS memory_id,target_id AS evidence_id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence' AND owner_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids))){
      const id=String(row.memory_id),dependencies=result.get(id)??[];
      dependencies.push(String(row.evidence_id));result.set(id,dependencies);
    }
    return result;
  }
  private memorySourceRevokedIds(ids:readonly string[]){
    if(!ids.length)return new Set<string>();
    // Avoid walking every evidence link if no registered source can revoke
    // a card. This is a live read, in the same snapshot as the bulk check.
    if(ids.length>100&&this.store.db.isTransaction&&!this.store.db.prepare(`SELECT 1 FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL
      AND (json_extract(config_json,'$.enabled')=0 OR json_extract(config_json,'$.retention')='reference') LIMIT 1`).get())return new Set<string>();
    // A source's saved grant is itself a write-time mark. Archive reads stay
    // available to the owner when a source is paused.
    return new Set(this.store.db.prepare(`SELECT DISTINCT d.owner_id AS memory_id FROM json_each(?) wanted
      CROSS JOIN evidence_links d ON d.owner_type='memory' AND d.owner_id=wanted.value AND d.target_type IN ('item','capture') AND d.role='evidence'
      LEFT JOIN item_chunks chunk ON chunk.id=d.target_id
      LEFT JOIN items c ON c.id=coalesce(chunk.item_id,d.target_id) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
      ${this.materials?"LEFT JOIN material_state e ON e.id='me:'||d.target_id AND e.kind='material_evidence' LEFT JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'":''}
      JOIN sources s ON (s.id=json_extract(c.payload_json,'$.provenance.sourceId') ${this.materials?'OR s.id=h.content_text':''}) AND json_extract(s.config_json,'$.id') IS NOT NULL
      WHERE (json_extract(s.config_json,'$.enabled')=0
        OR (json_extract(s.config_json,'$.retention')='reference' AND coalesce(json_extract(c.payload_json,'$.provenance.layer'),'')!='reference'))`)
      .all(JSON.stringify(ids)).map(row=>String(row.memory_id)));
  }
  private memoryOriginalsInScope(ids:readonly string[],scope:Range,ownerArchive:boolean,batchViews?:EvidenceBatchViews,cache?:Map<string,number>){
    const counts=new Map<string,number>(),missing:string[]=[];
    for(const id of new Set(ids)){
      const cached=cache?.get(id);
      if(cached!==undefined){if(cached>0)counts.set(id,cached);}
      else missing.push(id);
    }
    if(missing.length){
      const fetched=new Map<string,number>();
      const refs=missing.map(id=>formatEvidenceRef('capture',id));
      for(const record of this.readEvidence(refs,scope,ownerArchive,batchViews??{scoped:new Map(),heads:new Map()},'membership'))fetched.set(record.id,(fetched.get(record.id)??0)+1);
      for(const id of missing){
        const value=fetched.get(id)??0;
        if(value>0)counts.set(id,value);
        cache?.set(id,value);
      }
    }
    return counts;
  }
  private ownerMemoryPage(args:MemoryPageArgs){
    if(args.cursor&&args.offset!==undefined)throw new StoreError('Cannot combine memory cursor and offset',400);
    const id=args.id===undefined?undefined:evidenceRefId(args.id,'memory');
    const needTotal=args.includeTotal===true&&!args.cursor;
    const empty=()=>({items:[] as Memory[],nextCursor:null as string|null,...(needTotal?{total:0}:{})});
    if(args.id!==undefined&&!id)return empty();
    const category=args.category;
    if(category==='proposed'&&args.status&&args.status!=='proposed')return empty();
    if(category&&category!=='proposed'&&args.status==='proposed')return empty();
    const sqlStatus=args.status??(category==='proposed'?'proposed':!args.includeStale&&category?'published':undefined);
    const sqlContextPriority=args.contextPriority??(category==='standing'?'standing':undefined);
    const queryArgs={...args,id,status:sqlStatus,contextPriority:sqlContextPriority,offset:undefined,excludeWithdrawn:true,includeTotal:false};
    const limit=Math.min(100,Math.max(1,args.limit??30));
    const offset=args.offset===undefined?0:Math.max(0,Math.trunc(args.offset));
    const scan=()=>{
      const members=category==='people'||category==='matters'||category==='preference'
        ?(this.memoryCategoryMembers?.()??{personIds:new Set<string>(),matterEvidenceIds:new Set<string>()})
        :undefined;
      if(category==='people'&&members!.personIds.size===0||category==='matters'&&members!.matterEvidenceIds.size===0)return empty();
      const batchViews={scoped:new Map<string,MaterialMember[]|undefined>(),heads:new Map<string,CaptureRecord|undefined>()};
      const originalsCache=new Map<string,number>();
      const declarationCache={sources:new Map<string,boolean>(),intact:new Map<string,boolean>()};
      const items:Memory[]=[];
      let lastCursor:string|null=null,matched=0,hasMore=false;
      const consume=(entries:{item:Memory;cursor:string}[])=>{
        const cursorById=new Map(entries.map(entry=>[entry.item.id,entry.cursor]));
        const visible=this.ownerMemoryListVisible(entries.map(entry=>entry.item),args,batchViews,originalsCache,category,members,declarationCache);
        for(const item of visible){
          if(matched>=offset&&items.length<limit){items.push(item);lastCursor=cursorById.get(item.id)??null;}
          else if(matched>=offset+limit)hasMore=true;
          matched++;
        }
      };
      const first=this.memories.page({...queryArgs,level:'overview',limit:Math.min(200,offset+limit+1)});
      const visible=this.ownerMemoryListVisible(first.items,args,batchViews,originalsCache,category,members,declarationCache);
      for(const item of visible){
        if(matched>=offset&&items.length<limit)items.push(item);
        else if(matched>=offset+limit)hasMore=true;
        matched++;
      }
      if(!hasMore&&first.nextCursor){
        for(const chunk of this.memories.iterateOverview({...queryArgs,cursor:first.nextCursor},200)){
          consume(chunk);
          if(hasMore)break;
        }
      }
      const last=items.at(-1);
      const nextCursor=hasMore&&last?(lastCursor??this.memories.cursorFor(last.id)):null;
      if(!needTotal)return {items,nextCursor};
      if(!hasMore)return {items,nextCursor:null,total:matched};
      const total=this.ownerMemoryTotal(args,queryArgs,batchViews,originalsCache,category,members,declarationCache);
      return {items,nextCursor,total};
    };
    return this.materials?this.materials.withReadMetadata(scan):scan();
  }
  private ownerMemoryDomainVersionKey(members?:{personIds:ReadonlySet<string>;matterEvidenceIds:ReadonlySet<string>}):string{
    const db=this.store.db;
    const hasTable=(name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const schema=Number((db.prepare('PRAGMA schema_version').get() as {schema_version:number}).schema_version);
    const data=Number((db.prepare('PRAGMA data_version').get() as {data_version:number}).data_version);
    const del=this.store.deletionRevision();
    const mem=db.prepare("SELECT COUNT(*) AS c,COALESCE(SUM(json_extract(json,'$.version')),0) AS v FROM memories").get() as {c:number;v:number};
    const src=hasTable('sources')?db.prepare("SELECT COUNT(*) AS c,COALESCE(MAX(json_extract(config_json,'$.updatedAt')),'') AS u FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL").get() as {c:number;u:string}:{c:0,u:''};
    const heads=hasTable('connector_sync_state')?db.prepare("SELECT COUNT(*) AS c,COALESCE(SUM(CASE WHEN current=0 THEN 1 ELSE 0 END),0) AS d FROM connector_sync_state WHERE kind='source_head'").get() as {c:number;d:number}:{c:0,d:0};
    const mats=hasTable('material_state')?db.prepare("SELECT COUNT(*) AS c,COALESCE(SUM(CASE WHEN current=0 THEN 1 ELSE 0 END),0) AS r,COALESCE(MAX(updated_at),'') AS u FROM material_state WHERE kind='material_head'").get() as {c:number;r:number;u:string}:{c:0,r:0,u:''};
    const ctx=hasTable('context_annotations')?db.prepare("SELECT COUNT(*) AS c,COALESCE(MAX(updated_at),'') AS u FROM context_annotations").get() as {c:number;u:string}:{c:0,u:''};
    const excl=db.prepare("SELECT COUNT(*) AS c,COALESCE(MAX(id),'') AS m FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND privacy_excluded=1").get() as {c:number;m:string};
    const files=hasTable('file_control_state')?db.prepare("SELECT COUNT(*) AS c,COALESCE(MAX(rowid),0) AS r FROM file_control_state WHERE kind='file_version'").get() as {c:number;r:number}:{c:0,r:0};
    const revocations=hasTable('memory_provider_evidence_revocations')?Number((db.prepare('SELECT COUNT(*) AS c FROM memory_provider_evidence_revocations').get() as {c:number}).c):0;
    const memberKey=members?[...members.personIds].sort().join(',')+'|'+[...members.matterEvidenceIds].sort().join(','):'';
    return JSON.stringify([schema,data,del,mem,src,heads,mats,ctx,excl,files,revocations,memberKey]);
  }
  private ownerMemoryTotal(
    args:MemoryPageArgs,
    queryArgs:NonNullable<Parameters<MemoryStore['page']>[0]>,
    batchViews:EvidenceBatchViews,
    originalsCache:Map<string,number>,
    category:MemoryCategoryFilter|undefined,
    members:{personIds:ReadonlySet<string>;matterEvidenceIds:ReadonlySet<string>}|undefined,
    declarationCache:{sources:Map<string,boolean>;intact:Map<string,boolean>},
  ):number{
    const db=this.store.db,now=Date.now();
    const {limit:_limit,offset:_offset,level:_level,cursor:_cursor,includeTotal:_includeTotal,...filterArgs}=queryArgs;
    const cacheKey=!db.isTransaction?JSON.stringify([this.ownerMemoryDomainVersionKey(members),category??null,filterArgs]):undefined;
    if(cacheKey){
      const cached=this.ownerMemoryTotalCache.get(cacheKey);
      if(cached&&now<cached.expiresAt)return cached.total;
    }
    let total=0;
    for(const chunk of this.memories.iterateVisibilityMeta(queryArgs,500)){
      const ids=chunk.map(row=>row.id),dependencies=this.memoryDependencyIds(ids);
      const originals=this.memoryOriginalsInScope([...dependencies.values()].flat(),args,true,batchViews,originalsCache);
      for(const row of chunk){
        const lineage=dependencies.get(row.id);
        if(!lineage?.length||!lineage.every(id=>originals.get(id)===1))continue;
        if(!this.memoryDeclarationsCurrent(JSON.parse(row.evidence) as Memory['evidence'],declarationCache))continue;
        if(category){
          const evidenceIds=row.evidenceIds?JSON.parse(row.evidenceIds) as string[]:[];
          const resolved=row.status==='proposed'?'proposed'
            :row.contextPriority==='standing'?'standing'
            :members?.personIds.has(row.id)?'people'
            :row.codingKind==='preference'?'preference'
            :evidenceIds.some(id=>members?.matterEvidenceIds.has(id))?'matters'
            :row.domain==='personal'?'preference':'all';
          if(resolved!==category)continue;
        }
        total++;
      }
    }
    if(cacheKey){
      const boundary=!queryArgs.includeHistory&&!queryArgs.asOf?this.memories.nextTimedVisibilityBoundary(new Date(now).toISOString()):Infinity;
      this.ownerMemoryTotalCache.delete(cacheKey);
      this.ownerMemoryTotalCache.set(cacheKey,{total,expiresAt:Math.min(boundary,now+60_000)});
      if(this.ownerMemoryTotalCache.size>64){
        const oldest=this.ownerMemoryTotalCache.keys().next().value;
        if(oldest!==undefined)this.ownerMemoryTotalCache.delete(oldest);
      }
    }
    return total;
  }
  private memoryCatalogPage(args:MemoryPageArgs,ownerArchive:boolean,visibility:'available'|'withdrawn'='available'){
    const id=args.id===undefined?undefined:evidenceRefId(args.id,'memory');
    if(args.id!==undefined&&!id)return {items:[],nextCursor:null};
    const withdrawnOnly=visibility==='withdrawn';
    const page=this.memories.page({...args,id,excludeWithdrawn:!withdrawnOnly,includeTotal:false,level:'overview'});
    const items=this.memoryCatalogCandidates(page.items,args,ownerArchive,withdrawnOnly);
    return {...page,items:!withdrawnOnly&&args.level==='detail'?items.map(value=>memoryWithOriginalAvailability(this.store,this.memories.get(value.id))):items};
  }
  private memoryCatalogCandidates<T extends {id:string}>(cards:T[],args:Range,ownerArchive:boolean,withdrawnOnly=false){
    const ids=cards.map(value=>value.id);
    const withdrawn=this.withdrawnMemoryIds(ids);
    const revoked=ownerArchive?new Set<string>():this.memorySourceRevokedIds(ids);
    const candidates=cards.filter(value=>withdrawn.has(value.id)===withdrawnOnly&&!revoked.has(value.id));
    // Every dependency must remain in scope, including filters not indexed by MemoryStore.
    const scoped=['deviceId','source','sourceId','appId','collection','projectKey','repositoryKey','provider','sessionId','after','before','ocrStatus'].some(key=>args[key as keyof Range]!==undefined);
    let items=candidates;
    if(scoped){
      const dependencies=this.memoryDependencyIds(candidates.map(value=>value.id));
      const originals=this.memoryOriginalsInScope([...dependencies.values()].flat(),args,ownerArchive);
      items=candidates.filter(value=>{
        const originalsOfMemory=dependencies.get(value.id);
        return originalsOfMemory?.length&&originalsOfMemory.every(id=>originals.has(id)||withdrawnOnly&&(()=>{
          const release=releasedMemoryOriginal(this.store,id);
          return release?.memoryFingerprints[value.id]===this.memories.get(value.id).fingerprint&&withinEvidenceScope(release.record,args);
        })());
      });
    }
    return items;
  }
  get disposed(){return this.lifecycleDisposed;}
  /** Release only this reader's retained snapshots. Borrowed Store/source/file/
   * Material/indexer handles keep their own lifetime and are never closed here. */
  dispose(){
    if(this.lifecycleDisposed)return;
    this.lifecycleDisposed=true;
    this.releaseDerivedRead?.();this.releaseDerivedRead=undefined;
  }
  private memoryLineage(card:Memory,dependencyIds?:string[]){
    dependencyIds??=this.store.db.prepare("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence' AND owner_id=?").all(card.id).map(row=>String(row.evidence_id));
    return {dependencyIds,evidenceIds:card.evidenceIds,evidence:card.evidence.map(value=>({id:value.id,contentHash:value.contentHash,attributionContext:value.attributionContext})),scopeRefs:card.scopeRefs};
  }
  private memoryDetailVisible(id:string,scope:Range,ownerArchive:boolean,exposure:MemoryExposure,strictProof:boolean){
    const args={...scope,query:undefined,cursor:undefined,id:formatEvidenceRef('memory',id),includeStale:true,includeHistory:true,level:'overview' as const,limit:1};
    const available=this.memoryCatalogPage(args,ownerArchive||exposure[ownerChatMemory]===true).items.length>0;
    if(!available){
      // A release receipt can only produce a scoped Gone error.
      if(!ownerArchive&&!exposure.reportWithdrawn)return false;
      if(!this.memoryCatalogPage(args,ownerArchive,'withdrawn').items.length)return false;
    }
    if(!ownerArchive){
      const card=this.memories.get(id);
      if(!this.memoryLineageVisible(card,this.memoryLineage(card),scope,false,exposure,strictProof))return false;
    }
    if(!available)throw new MemoryOriginalWithdrawn();
    return true;
  }
  /** One visibility rule for live cards and integration admission.
   * An ancestor is a revocation dependency, not a grant to read its raw body.
   * Only the exact current evidence cited by this card can cover that ancestor. */
  private memoryLineageVisible(card:Memory,lineage:ReturnType<EvidenceReader['memoryLineage']>,scope:Range,ownerArchive:boolean,exposure:MemoryExposure,strictProof=true,batch?:MemoryLineageBatch){
    const memoryId=card.id,materialAccess=batch?.materialAccess??new Map<string,boolean>();
    const ids=[...new Set(lineage.dependencyIds)];if(!ids.length)return false;
    if(!this.memoryCodingScopeMatches(scope,lineage.scopeRefs))return false;
    const retained=(id:string,representation?:EvidenceRepresentation)=>{
      const release=releasedMemoryOriginal(this.store,id);if(!release||release.memoryFingerprints[memoryId]!==card.fingerprint||!withinEvidenceScope(release.record,scope))return false;
      if(!ownerArchive&&release.restoredArchive)return false;
      if(!ownerArchive&&(card.status!=='published'||Boolean(card.supersededBy)))return false;
      const sourceId=release.record.provenance?.sourceId,source=sourceId?this.store.db.prepare("SELECT kind FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId):undefined;
      if(release.sourceRegistered&&(!source||source.kind!==release.sourceKind))return false;
      if(!ownerArchive){
        const externalId=release.record.provenance?.externalId,head=sourceId&&externalId?this.store.db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=?").get(sourceId,externalId):undefined;
        if(head&&!release.identity.origins.includes(String(head.capture_id)))return false;
        if(release.file){let fileSource;try{fileSource=this.sources.getSource(release.file.sourceId);}catch{return false;}if(!fileSource.enabled||fileSource.retention==='reference')return false;}
      }
      return ownerArchive||this.exposureAllows({sourceKind:source?String(source.kind):release.sourceKind,sourceId,deviceId:release.record.deviceId,representation:representation??release.representation,operation:exposure.operation,phase:release.phase},exposure.policy);
    };
    if(!this.memoryDeclarationsCurrent(card.evidence,batch?.declarations))return false;
    if(ownerArchive)return ids.every(id=>this.archivedEvidence([formatEvidenceRef('capture',id)],scope).length===1||retained(id));
    const allowPausedSource=exposure[ownerChatMemory]===true&&(batch?.paused??this.memorySourceRevokedIds([memoryId])).has(memoryId);
    const readableFile=(id:string)=>allowPausedSource?this.files?.retainedMemoryFile(id):this.files?.readableFile(id);
    const currentEvidence=(id:string)=>{
      const current=batch?.current.get(id)??this.memories.isCurrentEvidence(id);
      batch?.current.set(id,current);
      return current||allowPausedSource&&Boolean(readableFile(id));
    };
    const captureAllowed=(record:CaptureRecord,operation=exposure.operation,metadataOnly=false)=>{
      if(!batch?.allowed||metadataOnly)return this.captureExposure(record,operation,exposure.policy,'capture',metadataOnly,materialAccess,allowPausedSource);
      let checks=batch.allowed.get(record);
      if(!checks)batch.allowed.set(record,checks=new Map());
      if(!checks.has(operation))checks.set(operation,this.captureExposure(record,operation,exposure.policy,'capture',false,materialAccess,allowPausedSource,batch.batchViews));
      return checks.get(operation)!;
    };
    const proofs=batch?.proofs;
    let anchors:ReturnType<MemoryStore['readEvidenceIfCurrent']>;
    if(allowPausedSource)anchors=this.memories.readEvidence(lineage.evidenceIds);
    else if(proofs&&!lineage.evidenceIds.some(id=>proofs.ambiguous.has(id))){
      // A missing record may have a release receipt. A returned stale record
      // must be rejected, exactly as in readEvidenceIfCurrent.
      if(lineage.evidenceIds.some(id=>proofs.current.get(id)===false))return false;
      anchors=lineage.evidenceIds.flatMap(id=>proofs.byId.get(id)??[]);
    }else anchors=this.memories.readEvidenceIfCurrent(lineage.evidenceIds);
    if(!anchors||lineage.evidenceIds.some(id=>!anchors.some(anchor=>anchor.id===id)&&!retained(id))||anchors.some(anchor=>anchor.privacy.excluded))return false;
    if(lineage.evidence.some(proof=>{const anchor=anchors.find(value=>value.id===proof.id);return anchor?(strictProof||allowPausedSource||anchor.provenance?.uri?.startsWith('material:'))&&!memoryEvidenceProofMatches(anchor,proof,batch?.fingerprints):!retained(proof.id);}))return false;
    const materialAncestors=new Set<string>();
    for(const id of lineage.evidenceIds){if(batch?.receipts&&!batch.receipts.has(id))continue;const release=releasedMemoryOriginal(this.store,id);if(release?.materialId)for(const original of release.identity.origins)materialAncestors.add(original);}
    for(const anchor of anchors){
      if(allowPausedSource&&!currentEvidence(anchor.id)||!captureAllowed(anchor))return false;
      // readEvidenceIfCurrent checked this exact canonical record already.
      if(!allowPausedSource)batch?.current.set(anchor.id,true);
      if(anchor.provenance?.uri?.startsWith('material:')){
        const parents=batch?.ancestors.get(anchor.id)??this.memories.dependencyIds(anchor.id);
        batch?.ancestors.set(anchor.id,parents);
        for(const id of parents)materialAncestors.add(id);
      }
    }
    const direct=new Set(lineage.evidenceIds);
    for(const id of ids){
      // Raw lineage checks do not load the archived JSON/text/image payload.
      const record=batch?.metadata?batch.metadata.get(id):scopeRecord(this.store,id)??this.readEvidence([formatEvidenceRef('capture',id)],scope,allowPausedSource,batch?.batchViews,'metadata')[0];
      if(!record){if(retained(id,!direct.has(id)&&materialAncestors.has(id)?'material':undefined))continue;return false;}
      if(record.privacy.excluded||!withinEvidenceScope(record,scope)||!currentEvidence(id))return false;
      if(!batch?.batchViews.nonFiles?.has(id)&&!fileAttachmentAvailable(this.store,id,true))return false;
      const p=record.provenance;
      if(this.isSourceTombstoned(p?.sourceId,p?.externalId)&&!readableFile(id))return false;
      if(direct.has(id)||!materialAncestors.has(id)){
        if(!captureAllowed(record))return false;
      }else if(record.source==='screen'||record.source==='ui_page'){
        if(!captureAllowed(record,exposure.operation==='discover'?'expand':exposure.operation,true))return false;
      }else{
        // Source-wide policy still applies to every ancestor; raw-representation
        // denials do not revoke its separately permitted canonical Material.
        const sourceKind=p?.document?.coding?'coding-agent':this.sourceKind(p?.sourceId,record.source,batch?.batchViews.sourceKinds);
        if(!exposure.policy.allows({sourceKind,sourceId:p?.sourceId,deviceId:record.deviceId,representation:'material',operation:exposure.operation,phase:'complete'}))return false;
      }
    }
    return true;
  }
  private memoryDeclarationsCurrent(evidence:Memory['evidence'],cache?:{sources:Map<string,boolean>;intact:Map<string,boolean>}){
    const pins=evidence.flatMap(value=>sourceContextPins(value.attributionContext));
    if(pins.length){
      if(cache){
        for(const pin of pins){
          const key=JSON.stringify([pin.sourceId,pin.version,pin.fingerprint]);
          let ok=cache.intact.get(key);
          if(ok===undefined){ok=sourceContextDeclarationsIntact(this.sources.contexts,[pin]);cache.intact.set(key,ok);}
          if(!ok)return false;
        }
      }else if(!sourceContextDeclarationsIntact(this.sources.contexts,pins))return false;
    }
    for(const reference of evidence){
      const declaration=reference.attributionContext?.sourceDeclaration;
      if(!declaration)continue;
      if(cache){
        let ok=cache.sources.get(declaration.sourceId);
        if(ok===undefined){
          try{this.sources.getSource(declaration.sourceId);ok=true;}catch{ok=false;}
          cache.sources.set(declaration.sourceId,ok);
        }
        if(!ok)return false;
      }else{
        try{this.sources.getSource(declaration.sourceId);}catch{return false;}
      }
    }
    return true;
  }
  private ownerMemoryListVisible(items:Memory[],scope:Range,batchViews?:EvidenceBatchViews,originalsCache?:Map<string,number>,category?:MemoryCategoryFilter,members?:{personIds:ReadonlySet<string>;matterEvidenceIds:ReadonlySet<string>},declarationCache?:{sources:Map<string,boolean>;intact:Map<string,boolean>}){
    if(!items.length)return items;
    const ids=items.map(value=>value.id),dependencies=this.memoryDependencyIds(ids);
    const originals=this.memoryOriginalsInScope([...dependencies.values()].flat(),scope,true,batchViews,originalsCache);
    const facts=new Map(this.store.db.prepare(`SELECT id,json_extract(json,'$.evidence') evidence,json_extract(json,'$.evidenceIds') evidence_ids,json_extract(json,'$.staleReason') stale_reason,
      json_extract(json,'$.updatedAt') updated_at FROM memories WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)).map(row=>[String(row.id),row]));
    return items.flatMap(value=>{
      const lineage=dependencies.get(value.id),stored=facts.get(value.id);
      if(!lineage?.length||!stored||!lineage.every(id=>originals.get(id)===1)||!this.memoryDeclarationsCurrent(JSON.parse(String(stored.evidence)),declarationCache))return [];
      if(category){
        const evidenceIds=stored.evidence_ids?JSON.parse(String(stored.evidence_ids)) as string[]:[];
        const resolved=value.status==='proposed'?'proposed'
          :value.contextPriority==='standing'?'standing'
          :members?.personIds.has(value.id)?'people'
          :value.coding?.kind==='preference'?'preference'
          :evidenceIds.some(id=>members?.matterEvidenceIds.has(id))?'matters'
          :value.domain==='personal'?'preference':'all';
        if(resolved!==category)return [];
      }
      return [{...value,...(stored.stale_reason?{staleReason:String(stored.stale_reason)}:{}),...(stored.updated_at?{updatedAt:String(stored.updated_at)}:{})} as Memory];
    });
  }
  private memoryCodingScopeMatches(scope:Range,refs:Memory['scopeRefs']){
    return (['projectKey','repositoryKey','provider','sessionId'] as const).every(key=>!scope[key]||Boolean(refs?.length&&refs.every(ref=>ref[key]===scope[key])));
  }
  /** Host preflight/transport check. Reads only the selected card's exact proof;
   * no source route is added, no unused raw body is loaded, and no model is run. */
  private assertMemoryDisclosure(cards:readonly Memory[],policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy){
    const check=()=>{
      // Topic and integration guards often receive many exact anchors from
      // one recording. Share its route check only inside this synchronous
      // pass. Every send still checks the current source and anchor proofs.
      const batch=memoryLineageBatch();
      for(const card of cards){
        if(!this.memoryLineageVisible(this.memories.get(card.id),this.memoryLineage(card),{},false,{policy,operation:'memory'},true,batch))throw new StoreError('Integration Memory or its exact original proof is not readable',409);
      }
    };
    if(this.materials)this.materials.withReadMetadata(check);
    else check();
  }
  currentMemoryLeadsAllowed(leads:NonNullable<QueryInput['openingMemories']>,asOf?:string,ownerChatScope?:Range){
    return this.currentOpeningCardsAllowed(leads,openingMemoryLead,asOf,ownerChatScope);
  }
  currentStandingIndexAllowed(entries:OpeningStandingIndexEntry[],asOf?:string,ownerChatScope?:Range){
    return this.currentOpeningCardsAllowed(entries,openingMemoryStandingIndexEntry,asOf,ownerChatScope);
  }
  /** Recheck the exact disclosed projection and current visibility in batches
   * before model use and publication, including for saved queries. */
  private currentOpeningCardsAllowed<T extends {id:string}>(entries:T[],project:(card:Memory)=>T|undefined,asOf?:string,ownerChatScope?:Range){
    if(!entries.length)return true;
    const ids=entries.map(entry=>entry.id);
    const cards=this.memories.getMany(ids,{...ownerChatScope,status:'published',asOf,excludeWithdrawn:true});
    const visible=this.memoryCatalogCandidates([...cards.values()],ownerChatScope??{},ownerChatScope!==undefined);
    if(visible.length!==cards.size)return false;
    // A privacy change can precede derived-card invalidation. Check the
    // current originals (including chunk parents) again at each boundary.
    if(this.store.db.prepare(`SELECT 1 FROM json_each(?) wanted
      CROSS JOIN evidence_links d ON d.owner_type='memory' AND d.owner_id=wanted.value AND d.target_type IN ('item','capture') AND d.role='evidence'
      LEFT JOIN item_chunks chunk ON chunk.id=d.target_id
      CROSS JOIN items c ON c.id=coalesce(chunk.item_id,d.target_id) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
      WHERE c.privacy_excluded=1 LIMIT 1`).get(JSON.stringify(ids)))return false;
    return entries.every(entry=>{
      const memory=cards.get(entry.id);
      return memory!==undefined&&(!memory.supersededBy||Date.parse(memory.supersededAt??'')>Date.now())&&
        isDeepStrictEqual(project(memory),entry);
    });
  }
  /** Final synchronous fence for lists assembled across asynchronous reads. */
  memoryListStillPresent(items:Memory[],ownerArchive:boolean){
    const ids=items.map(memory=>memory.id);if(!ids.length)return items;
    const live=new Set(this.store.db.prepare('SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)).map(row=>String(row.id)));
    const withdrawn=this.withdrawnMemoryIds(ids);
    const revoked=ownerArchive?new Set<string>():this.memorySourceRevokedIds(ids);
    return items.filter(memory=>live.has(memory.id)&&!withdrawn.has(memory.id)&&!revoked.has(memory.id));
  }
  context(records:CaptureRecord[]){
    const fileViews=new Map<string,ReturnType<FileStore['fileView']>>();
    const contexts=this.materials?.contextsForEvidence(records);
    return records.map((record,index)=>{
    const formal=this.materials&&this.store.db.prepare("SELECT 1 FROM material_state WHERE id=? AND kind='material_evidence'").get(`me:${record.id}`);
    const nativeFile=this.files&&this.store.db.prepare("SELECT item_id AS capture_id FROM file_control_state WHERE id=? AND kind='file_version' UNION SELECT item_id AS capture_id FROM item_chunks WHERE id=? LIMIT 1").get(`fv:${record.id}`,record.id);
    const chatOriginal=record.source==='message'&&record.provenance?.sourceId===moteConversationSourceId&&record.provenance.externalId===record.id;
    const current=formal?this.materials!.isCurrentEvidence(record.id):nativeFile?this.files!.isCurrentEvidence(record.id)||Boolean(this.store.db.prepare("SELECT 1 FROM file_control_state WHERE item_id=? AND kind='file_head'").get(record.id)):chatOriginal?this.store.isCurrentEvidence(record.id):record.provenance?.externalId&&this.sources.getItem(record.provenance.sourceId,record.provenance.externalId)?.captureId===record.id;
    // The built-in organizer declares these JSON wrappers. Neither raw capture
    // prose nor a custom organizer acquires a presentation type by looking like JSON.
    let evidencePresentation:ReturnType<typeof sourceTextFormat>;
    let evidencePresentationSpans:{start:number;end:number}[]|undefined;
    const ref=formal&&record.provenance?.uri?.split('#')[0],material=ref?this.materials!.get(ref):undefined;
    if(material&&[1,2].includes(material.schemaVersion)&&sourceItemKinds.some(kind=>material.kind==='mote.'+kind)){
      const owners=this.store.db.prepare("SELECT revision AS organizer_id,json_extract(metadata_json,'$.version') AS version FROM pipeline_work_queue WHERE kind='mo_group' AND item_id=? AND current=1").all(material.id);
      const version=owners.length===1&&owners[0].organizer_id==='mote.source-item'?Number(owners[0].version):NaN;
      if(Number.isSafeInteger(version)&&(version>=12&&version<=SOURCE_ITEM_ORGANIZER_VERSION||material.schemaVersion===1&&version===11)){
        const block=this.store.db.prepare(`SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,json_extract(b.metadata_json,'$.format') AS format,json_extract(b.metadata_json,'$.locator') AS locator,COALESCE(sc.text,p.content_text,'') AS text FROM material_state b
          LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
          LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
          WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND json_extract(b.metadata_json,'$.anchor_id')=?`).get(material.id,material.revision,record.id);
        if(block&&block.text===record.ocrText){
          const format=sourceTextFormat({id:String(block.block_id),format:typeof block.format==='string'?block.format:undefined,...(block.locator?{locator:JSON.parse(String(block.locator))}:{} )});
          if(format&&decodeSourceText(format,record.ocrText))evidencePresentation=format;
        }
      }
    }else if(material&&material.kind==='mote.coding-session'){
      const block=(this.store.db.prepare(`SELECT json_extract(v.metadata_json,'$.block_id') AS block_id,json_extract(v.metadata_json,'$.format') AS format,json_extract(v.metadata_json,'$.locator') AS locator,COALESCE(sc.text,p.content_text,'') AS text FROM material_state v
        JOIN material_state h ON h.id='mh:'||v.item_id AND h.kind='material_head'
        LEFT JOIN item_chunks sc ON sc.id=json_extract(v.metadata_json,'$.source_chunk_id')
        LEFT JOIN material_state p ON p.id='mp:'||v.content_text AND p.kind='material_payload'
        WHERE v.kind='material_block_version' AND v.item_id=? AND json_extract(v.metadata_json,'$.anchor_id')=? AND CAST(json_extract(v.metadata_json,'$.from_sequence') AS INTEGER)<=CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER) AND (json_extract(v.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(v.metadata_json,'$.until_sequence') AS INTEGER)>CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)) LIMIT 1`).get(material.id,record.id)
        ??this.store.db.prepare(`SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,json_extract(b.metadata_json,'$.format') AS format,json_extract(b.metadata_json,'$.locator') AS locator,COALESCE(sc.text,p.content_text,'') AS text FROM material_state b
          LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
          LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
          WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND json_extract(b.metadata_json,'$.anchor_id')=? LIMIT 1`).get(material.id,material.revision,record.id)) as {block_id?:unknown;format?:unknown;locator?:unknown;text?:unknown}|undefined;
      if(block&&block.text===record.ocrText){
        const locator=block.locator?JSON.parse(String(block.locator)) as Record<string,unknown>:undefined;
        const format=sourceTextFormat({id:String(block.block_id),format:typeof block.format==='string'?block.format:undefined,...(locator?{locator}:{})});
        if(format==='coding-dialogue-v1'){
          const rawMessages=Array.isArray(locator?.codingMessages)?locator.codingMessages as {start?:unknown;end?:unknown}[]:undefined;
          const spans=rawMessages?.every(msg=>typeof msg.start==='number'&&typeof msg.end==='number')
            ?rawMessages.map(msg=>({start:msg.start as number,end:msg.end as number})):undefined;
          if(spans&&codingMessageBodySegments(record.ocrText,spans)){
            evidencePresentation=format;
            evidencePresentationSpans=spans;
          }else if(decodeSourceText(format,record.ocrText)){
            evidencePresentation=format;
          }
        }
      }
    }
    const fileId=this.files?.readableFile(record.id);
    let fileView=fileId?fileViews.get(fileId):undefined;
    if(fileId&&!fileView){
      // Each chunk still proves its current read authority. Related chunks in
      // this synchronous projection can share the parent navigation view.
      const view=this.files!.fileView(fileId);
      const item=view.item.text?{...view.item,text:'',...(view.item.document?{document:{...view.item.document,fileIndex:undefined}}:{})}:view.item;
      fileView={...view,item};fileViews.set(fileId,fileView);
    }
    return {...record,...(fileView?{fileView,provenance:{...record.provenance!,originalAvailable:fileView.canOpenOriginal}}:{}),...(contexts?{attributionContext:contexts[index]}:{}),ref:formatEvidenceRef('capture',record.id),sourceType:record.source,...(record.provenance?{revisionState:current?'current':'historical'}:{}),evidencePresentation,...(evidencePresentationSpans?{evidencePresentationSpans}:{})};
    });
  }
  records(args:Range&{query?:string},search=false){
    const base=search&&args.query?this.store.searchPage({...args,includeTotal:false}):this.store.list({...args,includeTotal:false});
    const chunks=search&&args.query?this.files?.searchPage(args):undefined;
    const metadata=search&&args.query?this.files?.searchMetadataPage(args):undefined;
    const items=[...new Map([...base.items,...(chunks?.items??[]),...(metadata?.items??[])].filter(record=>!this.files?.fileForRead(record.id)||this.files.readableFile(record.id)).map(record=>[record.id,record])).values()].sort((a,b)=>sourceContentTime(b).localeCompare(sourceContentTime(a))||b.id.localeCompare(a.id));
    return {items:this.context(items),more:Boolean(base.nextCursor||chunks?.nextCursor||metadata?.nextCursor),scanned:items.length};
  }
  async search(args:Range&{query?:string}){
    const result=this.indexer?await this.indexer.search(args):Object.assign(this.records(args,true).items.slice(0,args.limit??50),{retrieval:{mode:'lexical',degraded:Boolean(args.query),...(args.query?{reason:'embedding_not_configured'}:{})}});
    const visible=result.filter(record=>!this.files?.fileForRead(record.id)||this.files.readableFile(record.id));
    return Object.assign(this.context(visible),{retrieval:result.retrieval});
  }
  timeline(args:Range){return this.store.list(args);}
  catalog(args:Range&{path?:string;query?:string}={}){return contextIndex(this.store,{page:args=>this.memoryPage(args)},this.sources,args,args=>this.segments(args));}
  catalogAsync(args:Range&{path?:string;query?:string}={}){return contextIndexAsync(this.store,{page:scope=>this.memoryPageAsync(scope,false)},this.sources,args,scope=>this.segments(scope));}
  fileCatalog(sourceId:string,args:Parameters<typeof browseSourceCatalog>[2]){
    this.sources.getSource(sourceId);
    return browseSourceCatalog(this.store.db,sourceId,args,id=>Boolean(fileAttachmentAvailable(this.store,id)&&this.evidenceById([id],args).length));
  }
  private artifactMembers(id:string,revision:string,scope:Range={}){
    const pending=[{id,revision}],seen=new Set<string>(),directMembers=new Set<string>(),materialRefs=new Map<string,{ref:string;offset?:number;length?:number}[]>();
    while(pending.length){
      const ref=pending.pop()!,key=JSON.stringify(ref);if(seen.has(key))continue;seen.add(key);
      const row=this.store.db.prepare("SELECT revision,metadata_json AS json FROM item_outputs WHERE id=? AND kind='ctx_artifact'").get(ref.id);
      if(!row||row.revision!==ref.revision)return;
      const value=JSON.parse(String(row.json)) as {members:string[];parents?:{id:string;revision:string}[];materialInputs?:{ref:string;offset?:number;length?:number}[]};
      for(const member of value.members)directMembers.add(member);
      for(const input of value.materialInputs??[]){const pages=materialRefs.get(input.ref)??[];pages.push(input);materialRefs.set(input.ref,pages);}
      pending.push(...value.parents??[]);
    }
    if(!directMembers.size&&!materialRefs.size)return;
    // A material-only artifact still has original captures. The material source
    // ID can be logical (screen/state groups), so its members use the same
    // source-scope rule as material_read rather than the direct-capture rule.
    const members=new Set(directMembers),archiveTimes=new Map<string,{firstAt?:string;lastAt?:string}>();
    for(const [ref,inputs] of materialRefs){
      if(!this.materials)return;
      let material:MaterialRecord|undefined;
      try{material=this.materials.get(ref);}catch{return;}
      if(!material||material.ref!==ref||this.materials.get(material.id)?.revision!==material.revision)return;
      const scoped=this.scopedMaterial(ref,scope);if(!scoped)return;
      if(scoped.members[0]?.kind==='archive'){
        const add=(id:string)=>{members.add(id);archiveTimes.set(id,{firstAt:material.origin.firstAt,lastAt:material.origin.lastAt});};
        if(material.kind==='mote.coding-session'&&inputs.every(input=>Number.isSafeInteger(input.offset)&&Number.isSafeInteger(input.length))){
          for(const input of inputs){let page;try{page=this.materials.read(ref,{offset:input.offset,length:input.length});}catch{return;}
            for(const span of page.spans){if(!span.evidenceId)return;add(span.evidenceId);}}
        }else for(const id of this.materials.evidenceIds(ref))add(id);
        continue;
      }
      for(const member of scoped.members){
        const captureId=evidenceRefId(member.ref,'capture');if(!captureId)return;
        members.add(captureId);
      }
    }
    let firstAt:string|undefined,lastAt:string|undefined;
    for(const member of members){
      const record=scopeRecord(this.store,member)??this.materials?.evidence([member])[0];if(!record||directMembers.has(member)&&!withinEvidenceScope(record,scope))return;
      const time=archiveTimes.get(member),start=time?.firstAt??sourceContentTime(record),end=time?.lastAt??record.stateSeries?.samples.at(-1)?.at??start;
      if(scope.after&&Date.parse(start)<Date.parse(scope.after)||scope.before&&Date.parse(end)>=Date.parse(scope.before))return;
      if(!firstAt||Date.parse(start)<Date.parse(firstAt))firstAt=start;
      if(!lastAt||Date.parse(end)>Date.parse(lastAt))lastAt=end;
    }
    return {members:[...members],firstAt:firstAt!,lastAt:lastAt!};
  }
  private artifactAttribution(members:readonly string[]){
    return Object.fromEntries(members.flatMap(id=>{
      const record=scopeRecord(this.store,id)??this.materials?.evidence([id])[0];
      return record&&this.materials?[[id,this.materials.contextForEvidence(record)]]:[];
    }));
  }
  /** Host-only full lineage for consumers which must authorize every original,
   * including members beyond the bounded artifact navigation projection. */
  artifactDependencies(ref:string,scope:Range={}){
    const parsed=parseArtifactRef(ref);
    return parsed?this.artifactMembers(parsed.id,parsed.revision,scope):undefined;
  }
  artifact(ref:string,scope:Range={}){
    const parsed=parseArtifactRef(ref);if(!parsed)return;
    const originals=this.artifactMembers(parsed.id,parsed.revision,scope);if(!originals)return;
    const value=this.store.archive.get(parsed.id),members=originals.members.slice(0,30);return value?{...value,ref:formatArtifactRef(value.id,value.revision),...originals,members,evidenceCount:originals.members.length,membersTruncated:originals.members.length>30,attributionContexts:this.artifactAttribution(members)}:undefined;
  }
  segments(args:NonNullable<Parameters<Store['archive']['page']>[0]>={}){
    const parsed=args.id?.startsWith('artifact:')?parseArtifactRef(args.id):undefined;
    if(args.id?.startsWith('artifact:')&&!parsed)throw new StoreError('Invalid artifact reference');
    // Preserve scope in the cursor, then check authored times through every original dependency.
    const page=this.store.archive.page({...args,id:parsed?.id??args.id,originalTimeScope:true});
    return {...page,items:page.items.flatMap(item=>{
      if(!item||parsed&&item.revision!==parsed.revision)return [];
      const originals=this.artifactMembers(item.id,item.revision,args);if(!originals)return [];
      const {members}=originals,limit=args.id?30:3;
      return [{...item,...originals,ref:formatArtifactRef(item.id,item.revision),members:members.slice(0,limit),attributionContexts:this.artifactAttribution(members.slice(0,limit)),evidenceCount:members.length,membersTruncated:members.length>limit}];
    })};
  }
  chunks(args:Range&{id:string;offset?:number}){
    if(!this.files)return [];
    const id=evidenceRefId(args.id,'capture');if(!id)return [];
    const v=this.files.version(id),parent=this.evidenceById([v.capture_id],args)[0];
    return parent?this.context(this.files.chunks(id,args.offset??0,30)):[];
  }
  async readFileEvidence(args:Range&{id:string;offset:number;length:number}){
    const id=evidenceRefId(args.id,'capture');
    if(!id||!this.fileEvidence||!this.evidenceById([id],args).length)return {status:'unavailable'};
    const result=await this.fileEvidence.read(id,args.offset,args.length);
    // Recheck after the asynchronous excerpt write; removal must not disclose a late response.
    if(!this.evidenceById([id],args).length)return {status:'unavailable'};
    return result.record?{status:'ready',record:this.context([result.record])[0]}:result;
  }
  sourceHistory(args:Range&{id:string}){
    const id=evidenceRefId(args.id,'capture');if(!id)return [];const p=this.evidenceById([id],args)[0]?.provenance;if(!p)return [];
    const materialRef=p.uri?.startsWith('material:')?p.uri.split('#')[0]:undefined;
    const material=materialRef?this.materials?.get(materialRef):undefined;
    const sourceId=material?.origin.sourceId??p.sourceId,externalId=material?.origin.externalId??p.externalId;
    return this.context(this.evidenceById(this.sources.history(sourceId,externalId).map(i=>i.captureId),args));
  }
  /** A formal material is visible only when every original member remains in scope. */
  private scopedMaterial(ref:string,scope:Range,captures?:ReadonlyMap<string,CaptureRecord>):{material:MaterialRecord;members:MaterialMember[]}|undefined {
    const material=this.materials?.get(ref);if(!material)return;
    if(scope.sourceId&&material.origin.sourceId!==scope.sourceId)return;
    if(scope.sourceIds!==undefined&&!scope.sourceIds.includes(material.origin.sourceId))return;
    // Material source IDs are logical identities. Screen/state/authored records
    // need not carry the same ID in capture provenance.
    const firstPage=this.materials!.members(material.ref,{limit:200});
    const archiveMember=firstPage.items[0];
    if(material.memberCount===1&&archiveMember?.kind==='archive'){
      if(scope.deviceId&&scope.deviceId!==material.origin.deviceId||scope.after&&(!material.origin.firstAt||Date.parse(material.origin.firstAt)<Date.parse(scope.after))||scope.before&&(!material.origin.lastAt||Date.parse(material.origin.lastAt)>=Date.parse(scope.before))||scope.collection==='activity'||scope.appId&&scope.appId!=='mote.material'||scope.source&&scope.source!=='message'||scope.ocrStatus)return;
      for(const key of ['provider','projectKey','repositoryKey','sessionId'] as const)if(scope[key]&&material.origin[key]!==scope[key])return;
      return {material,members:[archiveMember]};
    }
    const memberScope={...scope,sourceId:undefined,sourceIds:undefined};
    const members:MaterialMember[]=[];
    for(let offset=0;offset<material.memberCount;offset+=200){
      const page=offset?this.materials!.members(material.ref,{offset,limit:200}):firstPage;
      for(const member of page.items){
        if(member.kind!=='capture')return;
        const id=evidenceRefId(member.ref,'capture');if(!id)return;
        const record=captures?.get(id)??scopeRecord(this.store,id);
        if(!record||!withinEvidenceScope(record,memberScope)||this.files?.fileForRead(id)&&!this.files.readableFile(id))return;
        const first=sourceContentTime(record),last=record.stateSeries?.samples.at(-1)?.at??first;
        if(scope.after&&Date.parse(first)<Date.parse(scope.after)||scope.before&&Date.parse(last)>=Date.parse(scope.before))return;
        members.push(member);
      }
    }
    return members.length?{material,members}:undefined;
  }
  /** A selected locator is metadata only; actual pages retain normal read gates. */
  queryMaterialReference(ref:string,scope:Range={},policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):boolean {
    const scoped=this.scopedMaterial(ref,scope);
    return Boolean(scoped&&this.materials?.get(scoped.material.id)?.ref===ref&&
      this.materialExposure(scoped.material,'discover',policy)&&this.materialExposure(scoped.material,'expand',policy));
  }
  materialCatalog(args:Range&{sourceId?:string;kind?:string;query?:string}={}){
    if(!this.materials)return {items:[],nextCursor:null};
    const page=this.materials.list({query:args.query,sourceIds:args.sourceIds,sourceId:args.sourceId,kind:args.kind,deviceId:args.deviceId,after:args.after,before:args.before,limit:args.limit,cursor:args.cursor});
    return {...page,items:page.items.filter(item=>Boolean(this.scopedMaterial(item.ref,args)))};
  }
  /** Record all metadata/body contributors without loading their text or
   * expanding model read grants. Only genuinely missing lineage is incomplete. */
  private materialDisclosureDependencies(refs:readonly string[]){
    const ids=new Set<string>();let complete=true;
    for(const ref of refs){
      const material=this.materials?.get(ref);if(!material){complete=false;continue;}
      const anchors=this.materials!.evidenceIds(ref);
      for(const id of anchors)ids.add(id);
      if(!material.memberCount)complete=false;
      for(let offset=0;offset<material.memberCount;offset+=200){
        const page=this.materials!.members(ref,{offset,limit:200});
        for(const member of page.items){
          if(member.kind==='archive'){if(!anchors.length)complete=false;continue;}
          const id=member.kind==='capture'?evidenceRefId(member.ref,'capture'):undefined;
          if(id)ids.add(id);else complete=false;
        }
      }
    }
    return {version:1 as const,complete,ids:[...ids]};
  }
  materialRead(args:Range&{ref:string;offset?:number;length?:number}){
    const scoped=this.scopedMaterial(args.ref,args);if(!scoped||!this.materials)throw new StoreError('Material not found in selected scope',404);
    const page=this.materials.read(scoped.material.ref,{offset:args.offset,length:args.length});
    const relevant=new Set(page.spans.flatMap(span=>span.memberIds));
    if(scoped.members[0]?.kind==='archive'){
      const blocks=[...new Set(page.spans.map(span=>span.blockId))];
      const ids=blocks.length?this.store.db.prepare(`SELECT json_extract(metadata_json,'$.anchor_id') AS anchor_id FROM material_state WHERE kind='material_block_version' AND item_id=?
        AND CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER)<=? AND (json_extract(metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER)>?)
        AND json_extract(metadata_json,'$.block_id') IN (${blocks.map(()=>'?').join(',')}) AND json_extract(metadata_json,'$.anchor_id') IS NOT NULL ORDER BY CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`)
        .all(page.material.id,page.material.sequence,page.material.sequence,...blocks).map(row=>String(row.anchor_id)):[];
      return {...page,originalRefs:ids.slice(0,30).map(id=>formatEvidenceRef('capture',id)),originalRefsTotal:ids.length,originalRefsTruncated:ids.length>30};
    }
    const originals=scoped.members.filter(member=>relevant.has(member.id)).map(member=>evidenceRefId(member.ref,'capture')).filter((id):id is string=>Boolean(id));
    return {...page,originalRefs:originals.slice(0,30).map(id=>formatEvidenceRef('capture',id)),originalRefsTotal:originals.length,originalRefsTruncated:originals.length>30};
  }
  private sourceKind(sourceId:string|undefined,fallback:string,kinds?:Map<string,string>){
    if(!sourceId)return fallback;
    const known=kinds?.get(sourceId);if(known)return known;
    try{const kind=this.sources.getSource(sourceId).kind;kinds?.set(sourceId,kind);return kind;}catch{return fallback;}
  }
  private materialKind(material:MaterialRecord){
    const builtin=material.kind==='mote.screen-segment'?'screen':material.kind==='mote.coding-session'?'coding-agent':'material';
    return this.sourceKind(material.origin.sourceId,builtin);
  }
  private workerRoutes?:{declared:Set<string>;sources:Map<string,readonly RecipeExposureRoute[]|undefined>};
  // Only trusted policy declarations cross the worker boundary. A missing or
  // stopped provider must retain its deny-by-default semantics on disk reads.
  readExposureSnapshot():ReadExposureSnapshot{
    return {declared:this.sourcePipelines?.registry.declaredSourceKinds()??[],
      sources:this.sources.listSources().map(source=>[source.id,this.recipeRoutes(source.kind,source.id)])};
  }
  bindReadExposure(snapshot:ReadExposureSnapshot){
    if(!isQueryOnly(this.store.db))throw new Error('Expected read-only SQLite');
    this.workerRoutes={declared:new Set(snapshot.declared),sources:new Map(snapshot.sources)};
  }
  private recipeRoutes(sourceKind:string,sourceId:string|undefined):readonly RecipeExposureRoute[]|undefined {
    if(this.workerRoutes){
      if(sourceId&&this.workerRoutes.sources.has(sourceId))return this.workerRoutes.sources.get(sourceId);
      return this.workerRoutes.declared.has(sourceKind)?[]:undefined;
    }
    const runtime=this.sourcePipelines;
    if(!sourceId)return runtime?.registry.declared(sourceKind)?[]:undefined;
    let source;
    try{source=this.sources.getSource(sourceId);}catch{return runtime?.registry.declared(sourceKind)?[]:undefined;}
    try{
      const pipeline=runtime?.selectionForRead(source);
      if(pipeline?.storage==='conversation'&&source.kind==='coding-agent')return CODING_EXPOSURE_ROUTES;
      if(pipeline?.storage==='conversation')return [];
      if(this.sourceItemRecipes)return this.sourceItemRecipes.routesForSourceId(sourceId);
      return runtime?.registry.declared(sourceKind)?[]:undefined;
    }catch{return [];}
  }
  private exposureAllows(context:EvidenceExposureContext,policy:EvidenceExposurePolicy){
    return policy.allows(context,this.recipeRoutes(context.sourceKind,context.sourceId));
  }
  /** Owner deletion rules carry derived text, not a grant to seed raw originals.
   * Check their retained lineage against current source revocation. */
  deletionContextAllowed(id:string,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):boolean {
    const record=this.memories.readEvidence([id])[0];if(!record){
      if(!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_links'").get()||!this.store.db.prepare("SELECT 1 FROM evidence_links WHERE owner_type='memory_deletion' AND target_type='item' AND target_id=? LIMIT 1").get(id))return false;
      const release=releasedMemoryOriginal(this.store,id);if(!release||release.restoredArchive)return false;
      const sourceId=release.record.provenance?.sourceId;let kind=release.sourceKind;
      if(release.sourceRegistered){let source;try{source=this.sources.getSource(sourceId!);}catch{return false;}if(source.kind!==kind)return false;kind=source.kind;}
      if(release.file){let source;try{source=this.sources.getSource(release.file.sourceId);}catch{return false;}if(!source.enabled||source.retention==='reference')return false;}
      return this.exposureAllows({sourceKind:kind,sourceId,deviceId:release.record.deviceId,representation:release.representation,operation:'expand',phase:release.phase},policy);
    }
    if(!fileAttachmentAvailable(this.store,id))return false;
    if(this.files?.fileForRead(id)&&!this.files.readableFile(id))return false;
    const p=record.provenance;
    if(this.isSourceTombstoned(p?.sourceId,p?.externalId)&&!this.files?.readableFile(id))return false;
    const anchor=this.materials&&this.store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id=? AND kind='material_evidence'").get(`me:${id}`);
    const material=anchor?this.materials?.get(String(anchor.material_id)):p?.sourceId&&p.externalId&&this.materials?this.materials.get(materialId(p.sourceId,p.externalId)):undefined;
    if(material)return this.materialExposure(material,'expand',policy)&&policy.allows({sourceKind:this.materialKind(material),sourceId:material.origin.sourceId,representation:'material',operation:'expand',phase:material.coverage.state});
    return this.captureExposure(record,'expand',policy,'capture');
  }
  /** Keep a retained card and its released ancestry together during paged
   * authorization. Original delivery receipts must be checked separately: this
   * groups derived claims and never grants a read of the original body. */
  contextDependencyGroups(ids:readonly string[],ownerChat=false):string[][] {
    const remaining=new Set(ids),groups:string[][]=[],encoded=JSON.stringify([...remaining]);
    const paused=ownerChat?this.memorySourceRevokedIds(ids):undefined;
    const cards=this.store.db.prepare('SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id').all(encoded);
    const originals=this.memoryDependencyIds(cards.map(row=>String(row.id)));
    for(const row of cards){
      const id=String(row.id),dependencies=originals.get(id)??[];
      if(!paused?.has(id)&&!dependencies.some(id=>releasedMemoryOriginal(this.store,id)))continue;
      const group=[id,...dependencies];groups.push([...new Set(group)]);for(const member of group)remaining.delete(member);
    }
    const rest=[...remaining];if(rest.length)groups.push(rest);return groups;
  }
  /** Validate every disclosed dependency without loading its body. Reuse only
   * within this synchronous check: the next external request/commit gets a fresh
   * view, including current source tombstones and attachment/Material policy. */
  contextDependenciesAllowed(ids:readonly string[],policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,historical=false,retiredIds?:ReadonlySet<string>,releasedDeletionContextIds?:ReadonlySet<string>,ownerChatScope?:Range):boolean {
    const selected=[...new Set(ids)],encoded=JSON.stringify(selected),db=this.store.db;
    if(!selected.length)return true;
    let anchorStatement=this.dependencyAnchorStatements.get(historical);
    if(this.materials&&!anchorStatement){
      anchorStatement=db.prepare(`SELECT e.content_text AS id,e.item_id AS material_id,e.revision,json_extract(e.metadata_json,'$.block_id') AS block_id FROM json_each(?) wanted
      CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
      CROSS JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
      CROSS JOIN material_state r ON r.id='mr:'||e.item_id||'@'||e.revision AND r.kind='material_revision'
      WHERE h.current=1 AND ${historical?'1':"CAST(json_extract(r.metadata_json,'$.sequence') AS INTEGER)>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER)"} AND (
        EXISTS(SELECT 1 FROM material_state b WHERE b.kind='material_block' AND b.item_id=e.item_id AND b.revision=e.revision AND json_extract(b.metadata_json,'$.block_id')=json_extract(e.metadata_json,'$.block_id'))
        OR EXISTS(SELECT 1 FROM material_state b WHERE b.kind='material_block_version' AND b.item_id=e.item_id AND b.revision=e.revision AND json_extract(b.metadata_json,'$.block_id')=json_extract(e.metadata_json,'$.block_id') AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text))`);
      this.dependencyAnchorStatements.set(historical,anchorStatement);
    }
    const anchors=(anchorStatement?.all(encoded)??[]) as {id:string;material_id:string;revision:string;block_id:string}[];
    const fileChunks=this.files?(this.dependencyFileChunksStatement??=db.prepare(`SELECT c.id,c.item_id AS capture_id FROM json_each(?) wanted JOIN item_chunks c ON c.id=wanted.value
      JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact'
      JOIN file_control_state v ON v.id='fv:'||c.item_id AND v.kind='file_version' WHERE a.current=1`))
      .all(encoded) as {id:string;capture_id:string}[]:[];
    const captureIds=[...new Set([...selected,...fileChunks.map(chunk=>chunk.capture_id)])];
    const captures=new Map(this.store.evidenceMetadata(captureIds).map(record=>[record.id,record]));
    const attachments=this.files?fileAttachmentVersions(this.store,captureIds):undefined;
    const anchorMap=new Map(anchors.map(anchor=>[anchor.id,anchor])),chunkMap=new Map(fileChunks.map(chunk=>[chunk.id,chunk]));
    const derived=new Set((this.dependencyDerivedStatement??=db.prepare(`SELECT wanted.value id FROM json_each(?) wanted WHERE
      EXISTS(SELECT 1 FROM memories m WHERE m.id=wanted.value) OR EXISTS(SELECT 1 FROM item_outputs a WHERE a.id=wanted.value AND a.kind IN ('ctx_artifact','file_artifact'))`)).all(encoded).map(row=>String(row.id)));
    const metadata=new Map<string,MaterialRecord|undefined>(),materialAllowed=new Map<string,boolean>(),fileAllowed=new Map<string,boolean>(),attachmentAllowed=new Map<string,boolean>(),headDeleted=new Map<string,boolean>();
    const material=(ref:string)=>{if(!metadata.has(ref))metadata.set(ref,this.materials?.authorizationMetadata(ref));return metadata.get(ref);};
    const attachment=(id:string)=>{
      if(!attachments)return fileAttachmentAvailable(this.store,id,true);
      const capture=attachments.get(id);if(!capture)return true;
      if(!attachmentAllowed.has(capture))attachmentAllowed.set(capture,Boolean(fileAttachmentParent(this.store,capture,true)));
      return attachmentAllowed.get(capture)!;
    };
    const tombstone=(sourceId:string,externalId:string)=>{
      const key=JSON.stringify([sourceId,externalId]);
      if(!headDeleted.has(key))headDeleted.set(key,this.isSourceTombstoned(sourceId,externalId));
      return headDeleted.get(key)!;
    };
    const allowMaterial=(current:MaterialRecord)=>{if(!materialAllowed.has(current.ref))materialAllowed.set(current.ref,this.materialExposure(current,'expand',policy,undefined,false,undefined,true)&&policy.allows({sourceKind:this.materialKind(current),sourceId:current.origin.sourceId,representation:'material',operation:'expand',phase:current.coverage.state}));return materialAllowed.get(current.ref)!;};
    const allowRecord=(record:CaptureRecord,attachmentId=record.id)=>{
      if(record.privacy.excluded||!attachment(attachmentId))return false;
      if(this.files?.fileForRead(attachmentId)&&!this.files.readableFile(attachmentId)){
        if(!historical||!this.fileHistoricalObservationAllowed(attachmentId,{kind:'all'},policy))return false;
      }
      const p=record.provenance;if(p?.sourceId&&p.externalId&&tombstone(p.sourceId,p.externalId))return Boolean(this.files?.readableFile(record.id)&&this.captureExposure(record,'expand',policy,'capture',true));
      const current=p?.sourceId&&p.externalId?material(materialId(p.sourceId,p.externalId)):undefined;
      return current?allowMaterial(current):this.captureExposure(record,'expand',policy,'capture',true);
    };
    const retainedClaims=new Set<string>();
    const pausedClaims=new Set<string>();
    const paused=ownerChatScope?this.memorySourceRevokedIds(selected):undefined;
    const withdrawn=ownerChatScope?this.withdrawnMemoryIds(selected):undefined;
    const cards=(this.dependencyMemoriesStatement??=db.prepare('SELECT id,json FROM memories WHERE id IN (SELECT value FROM json_each(?))')).all(encoded);
    const originals=this.memoryDependencyIds(cards.map(row=>String(row.id)));
    for(const row of cards){
      const card=memorySchema.parse(JSON.parse(String(row.json)));
      const dependencies=originals.get(card.id)??[];
      if(ownerChatScope&&paused?.has(card.id)&&!withdrawn?.has(card.id)){
        if(card.status!=='published'||card.supersededBy||!this.memoryLineageVisible(card,this.memoryLineage(card,dependencies),ownerChatScope,false,{policy,operation:'expand',[ownerChatMemory]:true}))return false;
        for(const id of dependencies)pausedClaims.add(id);
        continue;
      }
      if(!dependencies.some(id=>releasedMemoryOriginal(this.store,id)))continue;
      if(card.status!=='published'||card.supersededBy||!this.memoryLineageVisible(card,this.memoryLineage(card,dependencies),{},false,{policy,operation:'expand'}))return false;
      for(const id of dependencies)if(releasedMemoryOriginal(this.store,id))retainedClaims.add(id);
    }
    for(const id of selected){
      // These ancestors support a verified Memory body. Actual original
      // deliveries have their own check without the owner chat Memory grant.
      if(pausedClaims.has(id))continue;
      const retired=historical&&retiredIds?.has(id)?retiredConversationRoot(this.store,id):undefined;
      if(retired){
        const source=retired.scope.sourceId?db.prepare("SELECT kind FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(retired.scope.sourceId):undefined;
        if(retired.sourceRegistered&&(!source||source.kind!==retired.scope.sourceKind))return false;
        if(!this.exposureAllows(retired.scope,policy))return false;
        continue;
      }
      const capture=captures.get(id);if(capture){if(!allowRecord(capture))return false;continue;}
      const anchor=anchorMap.get(id);
      if(anchor){const prior=material(historical?anchor.material_id:`material:${anchor.material_id}@${anchor.revision}`),current=prior&&material(prior.id);
        if(!prior||!current||!attachment(id)||tombstone(prior.origin.sourceId,prior.id)||!allowMaterial(current))return false;continue;}
      const chunk=chunkMap.get(id);
      if(chunk){if(!fileAllowed.has(chunk.capture_id)){const parent=captures.get(chunk.capture_id);fileAllowed.set(chunk.capture_id,Boolean(parent&&allowRecord({...parent,id,provenance:parent.provenance?{...parent.provenance,layer:'derived'}:undefined},chunk.capture_id)));}if(!fileAllowed.get(chunk.capture_id))return false;continue;}
      if(retainedClaims.has(id)||releasedDeletionContextIds?.has(id)&&this.deletionContextAllowed(id,policy))continue;
      if(!derived.has(id))return false;
    }
    return true;
  }
  private fileObservationAllowed(id:string,scope:QueryScope,policy:EvidenceExposurePolicy,mode:'reference'|'historical'|'tombstone'):boolean {
    const record=this.store.evidenceMetadata([id])[0],p=record?.provenance;
    if(!record||record.source!=='file'||record.privacy.excluded||!p||(mode==='tombstone'?!p.deleted:p.deleted)||!withinEvidenceScope(record,scope)||
      scope.kind==='selection'&&scope.sourceIds!==undefined&&!scope.sourceIds.includes(p.sourceId)||
      scope.evidenceIds!==undefined&&!scope.evidenceIds.includes(id)||!fileAttachmentAvailable(this.store,id,true))return false;
    if(mode==='historical'&&!this.files?.readableHistoricalFile(id))return false;
    const head=this.store.db.prepare("SELECT content_text AS capture_id,CASE WHEN current=0 THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=?").get(p.sourceId,p.externalId);
    if(!head||(mode==='tombstone'?head.capture_id!==id||!head.deleted:mode==='reference'?head.capture_id!==id||head.deleted:head.deleted))return false;
    let source:ReturnType<SourceStore['getSource']>;
    try{source=this.sources.getSource(p.sourceId);}catch{return false;}
    if(!source.enabled||(mode==='reference'&&source.retention!=='reference'&&p.layer!=='reference'))return false;
    const context={sourceKind:source.kind,sourceId:p.sourceId,deviceId:record.deviceId,operation:'expand' as const,phase:'complete' as const};
    return this.exposureAllows({...context,representation:'capture'},policy)&&this.exposureAllows({...context,representation:'material'},policy);
  }
  fileReferenceObservationAllowed(id:string,scope:QueryScope,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):boolean {
    return this.fileObservationAllowed(id,scope,policy,'reference');
  }
  fileHistoricalObservationAllowed(id:string,scope:QueryScope,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):boolean {
    return this.fileObservationAllowed(id,scope,policy,'historical');
  }
  fileTombstoneMetadataAllowed(id:string,scope:QueryScope,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):boolean {
    return this.fileObservationAllowed(id,scope,policy,'tombstone');
  }
  /** Revalidate a restricted Memory read immediately before model transport.
   * A loaded seed is not a retained permission. All records and Formal output
   * selections are fresh; reuse is confined to this synchronous check. */
  processingEvidenceAllowed(ids:readonly string[],fingerprints:Readonly<Record<string,string>>|undefined,inputs:readonly MaterialInputPin[]|undefined,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):boolean {
    const selected=[...new Set(ids)],selectedIds=new Set(selected);
    if(!selected.length)return true;
    if(!fingerprints||selected.some(id=>!fingerprints[id]))return false;
    const records=new Map(this.memories.readCurrentEvidence(selected).map(record=>[record.id,record]));
    const materialPermissions=new Map<string,boolean>(),materials=new Map<string,MaterialRecord|undefined>(),granted=new Map<string,Set<string>>();
    const material=(id:string)=>{if(!materials.has(id))materials.set(id,this.materials?.get(id));return materials.get(id);};
    for(const pin of inputs??[]){
      // A future context read grant is not an already-disclosed original.
      // Unused independent originals can change without retiring this seed.
      if(!pin.evidenceIds.some(id=>selectedIds.has(id)))continue;
      const current=material(pin.materialId),selection=current&&this.materials?.input(current.ref,pin.required);
      if(!current||!selection?.ready||selection.fingerprint!==pin.fingerprint||!this.materialExposure(current,'memory',policy,pin.required,false,true))return false;
      const currentIds=new Set(selection.evidenceIds);if(pin.evidenceIds.some(id=>!currentIds.has(id)))return false;
      const permissions=granted.get(pin.materialId)??new Set<string>();for(const id of pin.evidenceIds)permissions.add(id);granted.set(pin.materialId,permissions);
    }
    for(const id of selected){
      const record=records.get(id);if(!record||memoryEvidenceFingerprint(record)!==fingerprints[id])return false;
      const ref=record.provenance?.uri?.startsWith('material:')?record.provenance.uri.split('#')[0]:undefined;
      if(ref){
        const prior=material(ref),current=prior&&material(prior.id);if(!current)return false;
        if(inputs?.length){if(!granted.get(current.id)?.has(id))return false;}
        else{if(!materialPermissions.has(current.ref))materialPermissions.set(current.ref,this.materialExposure(current,'memory',policy));if(!materialPermissions.get(current.ref))return false;}
      }else if(!this.captureExposure(record,'memory',policy,'capture'))return false;
    }
    return true;
  }
  /** These are the host member vectors actually serialized in memoryWork,
   * including declaration prose shared by the lossless wire dictionaries. */
  memoryCatalogMetadata(task:unknown):MemoryCatalogMetadataReceipt|undefined {
    if(!task||typeof task!=='object'||Array.isArray(task))return;
    const work=(task as {memoryWork?:unknown}).memoryWork;if(!work||typeof work!=='object'||Array.isArray(work))return;
    const w=work as Record<string,unknown>,history=(value:unknown)=>Array.isArray(value)?value.flatMap(item=>item&&typeof item==='object'?[...(Array.isArray(item.targets)?item.targets:[]),...(Array.isArray(item.contextMembers)?item.contextMembers:[])]:[]):[];
    const feedback=w.feedback&&typeof w.feedback==='object'?w.feedback as Record<string,unknown>:undefined;
    const rows=[...(['members','contextMembers','authorizedMembers'] as const).flatMap(key=>Array.isArray(w[key])?w[key]:[]),...history(w.history),
      ...(feedback? [...(Array.isArray(feedback.targets)?feedback.targets:[]),...(Array.isArray(feedback.authorized)?feedback.authorized:[]),...history(feedback.history)]:[])];
    if(!rows.length)return;
    const members=new Map<string,MemoryCatalogMetadataReceipt['members'][number]>(),pins:SourceContextDeclaration[][]=[];let complete=true;
    for(const value of rows){
      if(!value||typeof value!=='object'||!z.string().uuid().safeParse(value.id).success){complete=false;continue;}
      const row=value as Record<string,unknown>,attribution=row.attributionContext===undefined?undefined:attributionContextSchema.safeParse(row.attributionContext);
      if(attribution&&!attribution.success){complete=false;continue;}
      let materialId:string|undefined;
      try{if(row.materialRef!==undefined){if(typeof row.materialRef!=='string')throw Error();materialId=parseMaterialRef(row.materialRef).id;}}catch{complete=false;continue;}
      const member={id:row.id as string,...(materialId?{materialId}:{}),...(typeof row.sourceId==='string'?{sourceId:row.sourceId}:{}),...(attribution?.success?{attribution:attributionMetadata(attribution.data)}:{})};
      members.set(JSON.stringify(member),member);
      if(attribution?.success)pins.push(sourceContextPins(attribution.data));
    }
    const sourceContextDependencies=combineSourceContextDependencies(pins);
    const liveSourceContextDependencies=sourceContextDependencies.filter(pin=>sourceContextDependenciesCurrent(this.sources.contexts,[pin]));
    return {complete,members:[...members.values()],sourceContextDependencies,liveSourceContextDependencies};
  }
  /** Fresh metadata only: a new unread body revision can retire its old read
   * grant without changing a still-readable source/Material declaration. */
  memoryCatalogMetadataAllowed(receipt:MemoryCatalogMetadataReceipt,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):boolean {
    if(!receipt.complete||!sourceContextDeclarationsIntact(this.sources.contexts,receipt.sourceContextDependencies)||!sourceContextDependenciesCurrent(this.sources.contexts,receipt.liveSourceContextDependencies))return false;
    const ids=[...new Set(receipt.members.map(member=>member.id))],encoded=JSON.stringify(ids),db=this.store.db;
    const anchors=new Map(this.materials?db.prepare("SELECT e.content_text AS id,e.item_id AS material_id FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'").all(encoded).map(row=>[String(row.id),String(row.material_id)]):[]);
    const chunks=new Map(this.files?db.prepare('SELECT c.id,c.item_id AS capture_id FROM json_each(?) wanted JOIN item_chunks c ON c.id=wanted.value').all(encoded).map(row=>[String(row.id),String(row.capture_id)]):[]);
    const captures=new Map(this.store.evidenceMetadata([...ids,...chunks.values()]).map(record=>[record.id,record]));
    const currentMaterials=new Map<string,MaterialRecord|undefined>(),permissions=new Map<string,boolean>();
    const material=(id:string)=>{if(!currentMaterials.has(id))currentMaterials.set(id,this.materials?.authorizationMetadata(id));return currentMaterials.get(id);};
    const rawIds:string[]=[];
    for(const member of receipt.members){
      const materialId=anchors.get(member.id);
      if(member.materialId&&member.materialId!==materialId)return false;
      if(materialId){
        const current=material(materialId);if(!current||member.sourceId&&member.sourceId!==current.origin.sourceId)return false;
        if(!permissions.has(materialId))permissions.set(materialId,this.materialExposure(current,'memory',policy,undefined,true,undefined,true));
        if(!permissions.get(materialId))return false;
      }else rawIds.push(member.id);
    }
    if(!this.contextDependenciesAllowed(rawIds,policy))return false;
    // The existing resolver joins only current manifests/declaration stores;
    // these placeholder records never load original or derived body payloads.
    const records=ids.map(id=>({...captures.get(id)??captures.get(chunks.get(id)??''),id,ocrText:''}) as CaptureRecord),contexts=this.materials?.contextsForEvidence(records);
    if(!contexts&&receipt.members.some(member=>member.attribution!==undefined))return false;
    const currentContexts=new Map(ids.map((id,index)=>[id,contexts?.[index]&&attributionMetadata(attributionContextSchema.parse(contexts[index]))]));
    return receipt.members.every(member=>member.attribution===undefined||member.attribution===currentContexts.get(member.id));
  }
  private materialMembersAvailable(material:MaterialRecord,metadataOnly=false,allowPausedSource=false,members?:MaterialMember[]):boolean {
    if(!this.materials)return false;
    for(let offset=0;offset<material.memberCount;offset+=200){
      const items=members?.length===material.memberCount?members.slice(offset,offset+200):this.materials.members(material.ref,{offset,limit:200}).items;
      if(!items.length)return false;
      for(const member of items){
        if(member.kind==='capture'){
          const id=evidenceRefId(member.ref,'capture');if(!id||!fileAttachmentAvailable(this.store,id,metadataOnly))return false;
          if(this.files?.fileForRead(id)&&!(allowPausedSource?this.files.retainedMemoryFile(id):this.files.readableFile(id)))return false;
        }
      }
    }
    return true;
  }
  private captureExposure(record:CaptureRecord,operation:EvidenceOperation,policy:EvidenceExposurePolicy,representation:EvidenceRepresentation='capture',metadataOnly=false,materialAccess?:Map<string,boolean>,allowPausedSource=false,batch?:EvidenceBatchViews){
    const nonFile=batch?.nonFiles?.has(record.id);
    if(!nonFile&&!fileAttachmentAvailable(this.store,record.id,metadataOnly))return false;
    const fileId=nonFile?undefined:this.files?.fileForRead(record.id);
    // An exact image id can name a retained immutable historical original.
    // This does not admit historical files into discovery or redirect to the
    // latest version; the existing source/retention authority still decides.
    if(fileId&&!(allowPausedSource?this.files!.retainedMemoryFile(record.id):this.files!.readableFile(record.id))&&!(representation==='image'&&fileId===record.id&&this.files!.readableHistoricalFile(fileId)))return false;
    const provenance=record.provenance,materialRef=provenance?.uri?.startsWith('material:')?provenance.uri.split('#')[0]:undefined;
    const material=materialRef?this.materials?.get(materialRef):undefined;
    if(materialRef){
      // A pinned old Material body remains in the owner archive, but a model
      // can read only anchors still active in the current formal revision.
      // Coding append keeps unchanged prefix anchors active across revisions.
      if(!material)return false;
      const current=this.materials?.get(material.id);
      if(!current||!batch?.currentMaterials?.has(record.id)&&!this.materials?.isCurrentEvidence(record.id))return false;
      // A single synchronous evidence read can share the current Material's
      // policy result. Each anchor still proves its own currentness.
      const key=JSON.stringify([current.ref,operation,metadataOnly,allowPausedSource]);
      const cached=materialAccess?.get(key);if(cached!==undefined)return cached;
      const allowed=this.materialExposure(current,operation,policy,undefined,false,undefined,metadataOnly,allowPausedSource,batch);
      materialAccess?.set(key,allowed);return allowed;
    }
    // A tombstone revokes model access to every historical revision of that
    // source item. Owner archive/history APIs can still inspect those bytes.
    if(this.isSourceTombstoned(provenance?.sourceId,provenance?.externalId)&&(!fileId||representation==='image'))return false;
    const sourceKind=record.source==='screen'||record.source==='ui_page'?'screen':provenance?.document?.coding?'coding-agent':this.sourceKind(provenance?.sourceId,record.source);
    const phase:EvidencePhase=record.ocr?.status==='pending'?'pending':record.ocr?.status==='failed'?'partial':'complete';
    return this.exposureAllows({sourceKind,sourceId:provenance?.sourceId,deviceId:record.deviceId,representation,operation,phase},policy);
  }
  /** The built-in authored organizer binds a logical Material to one current
   * owner capture. A string prefix alone is never an authorization claim. */
  private authoredMaterialOriginal(material:MaterialRecord,metadataOnly=false):CaptureRecord|undefined {
    if(!this.materials||material.memberCount!==1)return;
    const owners=this.store.db.prepare("SELECT revision AS organizer_id,json_extract(metadata_json,'$.version') AS version,json_extract(metadata_json,'$.group_json') AS group_json FROM pipeline_work_queue WHERE kind='mo_group' AND item_id=? AND current=1").all(material.id) as
      {organizer_id:string;version:string;group_json:string}[];
    if(owners.length!==1||owners[0].organizer_id!=='mote.authored-record'||!['3','4'].includes(owners[0].version))return;
    let group:{deviceId?:unknown;captureId?:unknown};
    try{group=JSON.parse(owners[0].group_json);}catch{return;}
    if(typeof group.deviceId!=='string'||typeof group.captureId!=='string')return;
    const expectedSource='authored:'+createHash('sha256').update(JSON.stringify(group.deviceId)).digest('hex');
    if(material.origin.sourceId!==expectedSource||material.origin.externalId!==group.captureId||
      material.origin.deviceId!==group.deviceId||material.id!==materialId(expectedSource,group.captureId))return;
    const members=this.materials.members(material.ref,{limit:2}).items;
    if(members.length!==1||members[0].kind!=='capture'||evidenceRefId(members[0].ref,'capture')!==group.captureId)return;
    const original=(metadataOnly?this.store.evidenceMetadata([group.captureId]):this.store.evidence([group.captureId]))[0];
    if(!original||!this.store.isCurrentEvidence(original.id)||original.deviceId!==group.deviceId||
      original.provenance||material.kind!==`mote.${original.source}`)return;
    return original;
  }
  private materialExposure(material:MaterialRecord,operation:EvidenceOperation,policy:EvidenceExposurePolicy,required?:readonly string[],planning=false,selectionReady?:boolean,metadataOnly=false,allowPausedSource=false,batch?:EvidenceBatchViews){
    if(!this.derivedMaterialAllowed(material,policy))return false;
    // Reject a Coding projection that does not declare the current clean
    // dialogue contract before any model exposure.
    if(material.kind==='mote.coding-session'&&material.schemaVersion<CODING_DIALOGUE_SCHEMA_VERSION)return false;
    const available=batch?.membersAllowed?.get(material.ref)??this.materialMembersAvailable(material,metadataOnly,allowPausedSource,batch?.scoped.get(material.ref));
    batch?.membersAllowed?.set(material.ref,available);
    if(!available)return false;
    if(!planning&&required&&!(selectionReady??this.materials?.input(material.ref,required)?.ready))return false;
    if(operation==='memory'&&this.sourceItemRecipes){
      const original=this.authoredMaterialOriginal(material,metadataOnly);
      if(original){
        if(!this.captureExposure(original,'memory',policy,'capture',metadataOnly))return false;
      }else{
        try{
          const source=this.sources.getSource(material.origin.sourceId),pipeline=this.sourcePipelines?.selectionForRead(source);
          if(!planning&&!required){
            if(pipeline&&!materialDependencyStatus(material,this.sourcePipelines!.options(source.id).memoryDependencies??pipeline.memoryDependencies??['material']).ready)return false;
            if(pipeline?.storage!=='conversation'&&!this.materialMemoryReady?.(material.ref))return false;
          }
        }catch{return false;}
      }
    }
    // A ready field body is the entire authorized visible-window input, while
    // the source document remains partial. Do not grant whole-material reads
    // or change query coverage merely to admit this bounded Memory input.
    const readyPageBody=operation==='memory'&&['mote.ui-page-object','mote.capture-event','mote.activity-window'].includes(material.kind)&&
      material.coverage.state==='partial'&&material.coverage.reason==='visible_window'&&
      required?.length===1&&['source-body','daily-events'].includes(required[0]);
    const phase=planning||readyPageBody?'complete':required&&material.coverage.state==='pending'?'partial':material.coverage.state;
    return this.exposureAllows({sourceKind:this.materialKind(material),sourceId:material.origin.sourceId,representation:'material',operation,phase},policy);
  }
  private agentSegments(input:Parameters<Store['archive']['page']>[0],policy:EvidenceExposurePolicy,operation:EvidenceOperation='discover'){
    const args=input??{};
    const page=this.segments(args);
    return {...page,items:page.items.filter(item=>{
      const originals=this.artifactMembers(item.id,item.revision,args);if(!originals)return false;
      const phase:EvidencePhase=item.metadata?.complete===true?'complete':'partial';
      return originals.members.every(id=>{
        const record=scopeRecord(this.store,id)??this.materials?.evidence([id])[0];
        if(!record)return false;
        const anchor=this.materials&&this.store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id=? AND kind='material_evidence'").get(`me:${id}`);
        const material=anchor&&this.materials?.get(String(anchor.material_id));
        if(material?.kind==='mote.coding-session'&&material.schemaVersion<CODING_DIALOGUE_SCHEMA_VERSION)return false;
        const sourceKind=record.source==='screen'||record.source==='ui_page'?'screen':record.provenance?.document?.coding?'coding-agent':this.sourceKind(record.provenance?.sourceId,record.source);
        return this.exposureAllows({sourceKind,sourceId:record.provenance?.sourceId,representation:'segment',operation,phase},policy);
      });
    })};
  }
  /** An ordinary source item is represented by its Material only after the
   * published revision includes the current source head. A newer receipt is
   * still discoverable as raw evidence while its organizer job catches up. */
  private sourceItemMaterial(record:CaptureRecord,scope:Range):MaterialRecord|undefined {
    const original=(record as CaptureRecord&{fileEvidence?:{captureId:string}}).fileEvidence?.captureId??record.id;
    const linked=fileAttachmentParent(this.store,original),p=linked?.record.provenance??record.provenance;
    if(!this.materials||!p||p.document?.coding||p.uri?.startsWith('material:'))return;
    try{
      const head=this.sources.getItem(p.sourceId,p.externalId);
      const parent=linked?.record.id??original;
      if(!head||head.deleted||head.captureId!==parent)return;
      const material=this.materials.get(materialId(p.sourceId,p.externalId));
      if(!material||material.origin.sourceId!==p.sourceId||material.origin.externalId!==p.externalId)return;
      return this.materialHead(material,scope)?.id===head.captureId?material:undefined;
    }catch{return;}
  }
  /** Image products are formal navigation, including when OCR is empty. Keep
   * ordinary native files on their existing file/chunk path; an image card
   * still needs evidence expansion and a separate authorized pixel read. */
  private queryItemMaterial(record:CaptureRecord,scope:Range):MaterialRecord|undefined {
    const file=this.files?.fileForRead(record.id);
    if(file&&!fileAttachmentParent(this.store,file)&&!this.files!.detail(file,false).item.mimeType.startsWith('image/'))return;
    return this.sourceItemMaterial(record,scope);
  }
  /** Owner navigation uses current stored anchor or source-head relationships.
   * Neither an upstream URI nor captured prose can name another Material. */
  currentMemoryMaterialRef(record:CaptureRecord):string|undefined {
    const anchor=this.materials&&this.store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id=? AND kind='material_evidence'").get(`me:${record.id}`);
    if(anchor){const material=this.materials!.get(String(anchor.material_id));return material&&this.materials!.isCurrentEvidence(record.id)?material.ref:undefined;}
    return this.sourceItemMaterial(record,{})?.ref;
  }
  private materialHead(material:MaterialRecord,scope:Range,scopedMembers?:MaterialMember[]):CaptureRecord|undefined {
    if(!this.materials||material.memberCount>101)return;
    const members=scopedMembers??this.scopedMaterial(material.ref,scope)?.members;
    if(!members)return;
    try{
      // Only the current source identity is needed. Scope and provenance
      // still come from the live capture, without opening its body or OCR.
      const head=this.store.db.prepare("SELECT content_text AS captureId FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=? AND current=1").get(material.origin.sourceId,material.origin.externalId) as {captureId:string}|undefined;
      if(!head)return;
      if(members.length!==material.memberCount||!members.some(member=>member.kind==='capture'&&evidenceRefId(member.ref,'capture')===head.captureId))return;
      for(const member of members){const id=member.kind==='capture'&&evidenceRefId(member.ref,'capture');if(!id||id!==head.captureId&&fileAttachmentParent(this.store,id)?.record.id!==head.captureId)return;}
      const record=scopeRecord(this.store,head.captureId,true);
      return record?.provenance&&withinEvidenceScope(record,scope)?record:undefined;
    }catch{return;}
  }
  private pickMaterialAnchor(material:MaterialRecord,query?:string,selected?:CaptureRecord):CaptureRecord|undefined {
    if(!this.materials)return;
    if(selected)return selected;
    const candidates=this.materials.evidence(this.materials.cardEvidenceIds(material.ref).filter(id=>this.materials!.isCurrentEvidence(id)).slice(0,query?64:1))
      .flatMap(record=>{const current=this.currentMaterialAnchor(record,material);return current?[current]:[];});
    const needle=query?.trim().toLocaleLowerCase();
    return (needle?candidates.find(row=>row.ocrText.toLocaleLowerCase().includes(needle)):undefined)??candidates[0];
  }
  private materialCard(material:MaterialRecord,head:CaptureRecord,query?:string,selected?:CaptureRecord):CaptureRecord|undefined {
    const anchor=this.pickMaterialAnchor(material,query,selected);
    if(!anchor?.provenance?.uri||!head.provenance)return;
    const p=head.provenance;
    return {...anchor,deviceId:head.deviceId,deviceName:head.deviceName,platform:head.platform,
      capturedAt:head.capturedAt,durationMs:head.durationMs,source:head.source,appId:head.appId,appName:head.appName,
      windowTitle:material.title,privacy:head.privacy,
      provenance:{sourceId:p.sourceId,externalId:p.externalId,revision:p.revision,layer:'derived',deleted:false,
        uri:anchor.provenance.uri,...(p.calendar?{calendar:p.calendar}:{}),...(p.document?{document:p.document}:{})}};
  }
  private materialView(material:MaterialRecord,scope:Range,query?:string):CaptureRecord|undefined {
    if(!this.scopedMaterial(material.ref,scope)||!this.materials)return;
    const head=this.materialHead(material,scope);
    if(head)return this.materialCard(material,head,query);
    const anchor=this.pickMaterialAnchor(material,query);
    if(!anchor?.provenance?.uri)return;
    return {...anchor,source:material.kind==='mote.screen-segment'?'screen':anchor.source,
      windowTitle:material.title,appName:material.title,
      provenance:{...anchor.provenance,externalId:material.origin.externalId,layer:'derived'}};
  }
  private materialIndexedForQuery(material:MaterialRecord,query:string){
    if(material.coverage.reason==='source_evidence_changed')return false;
    const row=this.store.db.prepare(`SELECT h.rowid AS rowid FROM material_state h JOIN material_state s ON s.id='mat_srch:'||h.item_id AND s.kind='material_searchable'
      WHERE h.id=? AND h.kind='material_head' AND h.revision=? AND h.current=1`).get(`mh:${material.id}`,material.revision) as {rowid:number}|undefined;
    if(!row)return false;
    for(const term of query.trim().split(/\s+/u).filter(Boolean)){
      const matched=[...term].length>=3?
        this.store.db.prepare("SELECT 1 FROM items_fts WHERE item_id=? AND kind='material' AND items_fts MATCH ?").get(material.id,'"'+term.replaceAll('"','""')+'"'):
        this.store.db.prepare(`SELECT 1 FROM material_state b
          LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
          LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
          WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND instr(COALESCE(sc.text,p.content_text,''),?)>0 LIMIT 1`).get(material.id,material.revision,term);
      if(!matched)return false;
    }
    return true;
  }
  /** Stateless, scope-bound model query pages. Formal Materials are visited first,
   * then current raw captures, then unassembled file chunks. Every candidate is
   * checked against the same query audience policy before it enters a page. */
  queryPage(args:Range&{query?:string},mode:'browse'|'search'|'retrieve'='search'){
    const query=args.query?.trim().normalize('NFC')??'',limit=Math.min(100,Math.max(1,args.limit??30));
    const scope={mode,query,sourceId:args.sourceId,projectKey:args.projectKey,repositoryKey:args.repositoryKey,
      provider:args.provider,sessionId:args.sessionId,after:args.after?new Date(args.after).toISOString():undefined,
      before:args.before?new Date(args.before).toISOString():undefined,deviceId:args.deviceId,appId:args.appId,
      source:args.source,collection:args.collection,ocrStatus:args.ocrStatus};
    const hash=createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    type Phase='material'|'capture'|'file';
    let phase:Phase=this.materials?'material':'capture',inner:string|null=null;
    if(args.cursor){
      try{
        const decoded=JSON.parse(Buffer.from(args.cursor,'base64url').toString()) as {v?:unknown;hash?:unknown;phase?:unknown;inner?:unknown};
        if(decoded.v!==1||decoded.hash!==hash||!['material','capture','file'].includes(String(decoded.phase))||
          decoded.inner!==null&&typeof decoded.inner!=='string')throw Error();
        phase=decoded.phase as Phase;inner=decoded.inner as string|null;
      }catch{throw new StoreError('Invalid query cursor',400);}
    }
    const selected:CaptureRecord[]=[];let scanned=0,done=false;
    const position=(record:CaptureRecord)=>Buffer.from(JSON.stringify({t:new Date(sourceContentTime(record)).toISOString(),id:record.id})).toString('base64url');
    const materialPosition=(material:MaterialRecord)=>Buffer.from(JSON.stringify({u:material.updatedAt,id:material.id})).toString('base64url');
    const range={...args,query:query||undefined,cursor:undefined,limit:200,includeTotal:false};
    while(selected.length<limit&&!done){
      if(phase==='material'){
        const page=this.materials!.list({query:query||undefined,sourceId:args.sourceId,deviceId:args.deviceId,
          after:args.after,before:args.before,cursor:inner??undefined,limit:100});
        if(!page.items.length){phase='capture';inner=null;continue;}
        for(const material of page.items){
          scanned++;inner=materialPosition(material);
          if(this.materialExposure(material,'discover',defaultEvidenceExposurePolicy)){
            const card=this.materialView(material,args,query||undefined);
            if(card&&this.captureExposure(card,'discover',defaultEvidenceExposurePolicy))selected.push(card);
          }
          if(selected.length===limit)break;
        }
        if(inner===materialPosition(page.items.at(-1)!)&&!page.nextCursor){phase='capture';inner=null;}
        continue;
      }
      if(phase==='capture'){
        const page=query?this.store.searchPage({...range,cursor:inner??undefined}):this.store.list({...range,cursor:inner??undefined});
        if(!page.items.length){phase='file';inner=null;continue;}
        for(const record of page.items){
          scanned++;inner=position(record);
          const material=this.sourceItemMaterial(record,args);
          if(material){
            if(query&&!this.materialIndexedForQuery(material,query)){
              const card=this.materialCard(material,record,query);
              if(card&&withinEvidenceScope(card,args)&&this.captureExposure(card,'discover',defaultEvidenceExposurePolicy))selected.push(card);
            }
          }else if(this.captureExposure(record,'discover',defaultEvidenceExposurePolicy))selected.push(record);
          if(selected.length===limit)break;
        }
        if(inner===position(page.items.at(-1)!)&&!page.nextCursor){phase='file';inner=null;}
        continue;
      }
      const page=this.files?.searchPage({...range,cursor:inner??undefined});
      if(!page?.items.length){done=true;break;}
      for(const record of page.items){
        scanned++;inner=position(record);
        if(!this.sourceItemMaterial(record,args)&&this.captureExposure(record,'discover',defaultEvidenceExposurePolicy))selected.push(record);
        if(selected.length===limit)break;
      }
      if(inner===position(page.items.at(-1)!)&&!page.nextCursor)done=true;
    }
    const nextCursor=done?null:Buffer.from(JSON.stringify({v:1,hash,phase,inner})).toString('base64url');
    return {items:this.context(selected),nextCursor,truncated:nextCursor!==null,scanned,
      retrieval:{mode:'paged-lexical' as const,degraded:false,exposure:{policy:'declared',scannedCandidates:scanned}}};
  }
  private async agentSearch(args:Range&{query?:string},policy:EvidenceExposurePolicy,operation:EvidenceOperation='discover'){
    const limit=Math.min(200,Math.max(1,args.limit??50));
    // Overfetch a bounded candidate set so suppressed samples do not consume the
    // entire result page. The original search remains available to owner APIs.
    const results=await this.search({...args,limit:200});
    const materialViews:CaptureRecord[]=[],fallback:CaptureRecord[]=[],seen=new Set<string>();
    let excluded=0,suppressed=0;
    const addMaterial=(material:MaterialRecord)=>{
      if(seen.has(material.ref)||!this.materialExposure(material,operation,policy))return;
      const card=this.materialView(material,args,args.query);
      if(!card||!this.captureExposure(card,operation,policy))return;
      seen.add(material.ref);materialViews.push(card);
    };
    for(const record of results){
      const material=this.queryItemMaterial(record,args);
      if(material){
        suppressed++;
        addMaterial(material);
      }else if(this.captureExposure(record,operation,policy))fallback.push(record);
      else excluded++;
    }
    // A processed text block may match even when the original capture did not.
    // Query the formal Material index as a separate, scoped retrieval channel.
    if(args.query&&this.materials){
      const page=this.materialCatalog({...args,query:args.query,limit:100});
      for(const material of page.items){
        addMaterial(material);
      }
    }
    const visible=[...materialViews,...fallback].slice(0,limit);
    return Object.assign(visible,{retrieval:{...results.retrieval,
      exposure:{policy:'declared',candidateLimit:200,excludedCandidates:excluded,suppressedByMaterial:suppressed},
      ...(materialViews.length?{materialCatalog:{tool:'material_catalog',matchedRefs:materialViews.slice(0,20).map(row=>row.provenance?.uri?.split('#')[0]),
        sourceIds:[...new Set(materialViews.slice(0,20).map(row=>row.provenance?.sourceId).filter((id):id is string=>Boolean(id)))]}}:{})}});
  }
  private agentTimeline(args:Range,policy:EvidenceExposurePolicy,operation:EvidenceOperation='discover'){
    const limit=Math.min(100,Math.max(1,args.limit??50)),items:CaptureRecord[]=[];
    let cursor=args.cursor,nextCursor:string|null=null;
    // A raw capture cursor remains valid after filtering. Stop after a bounded
    // scan and return the cursor even when a window contains only screenshots.
    for(let scan=0;scan<20;scan++){
      const page=this.store.list({...args,cursor,limit:200,includeTotal:false});
      for(let index=0;index<page.items.length;index++){
        const record=page.items[index];
        const material=this.queryItemMaterial(record,args);
        // Visit a composed source once at its parent position, including across
        // page boundaries. Attachment processing receipts are not new activity.
        if(material&&fileAttachmentParent(this.store,record.id))continue;
        const view=material?this.materialCard(material,record):record;
        if(!view||!this.captureExposure(view,operation,policy))continue;
        items.push(view);
        if(items.length===limit){
          const more=index<page.items.length-1||page.nextCursor!==null;
          nextCursor=more?Buffer.from(JSON.stringify({t:new Date(sourceContentTime(record)).toISOString(),id:record.id})).toString('base64url'):null;
          return {items,nextCursor};
        }
      }
      cursor=page.nextCursor??undefined;
      if(!cursor)return {items,nextCursor:null};
    }
    return {items,nextCursor:cursor??null};
  }
  private codingActivitySummary(sourceId:string,scope:Range,policy:EvidenceExposurePolicy,op:EvidenceOperation){
    if(!this.materials)return;
    let totalSessions=0,interactiveSessions=0,singleTurnSessions=0,emptySessions=0,cursor:string|undefined,truncated=false;
    const refs:string[]=[];
    for(let pages=0;pages<2;pages++){
      const page=this.materialCatalog({...scope,sourceId,kind:'mote.coding-session',cursor,limit:100});
      const visible=page.items.filter(material=>this.materialExposure(material,op,policy));
      if(visible.length){
        const ids=visible.map(material=>material.id);
        const byMaterial=new Map<string,string[]>();
        const versionRows=this.store.db.prepare(`SELECT v.item_id AS material_id,json_extract(v.metadata_json,'$.locator') AS locator FROM material_state v
          JOIN material_state h ON h.id='mh:'||v.item_id AND h.kind='material_head'
          WHERE v.kind='material_block_version' AND v.item_id IN (SELECT value FROM json_each(?))
            AND CAST(json_extract(v.metadata_json,'$.from_sequence') AS INTEGER)<=CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER) AND (json_extract(v.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(v.metadata_json,'$.until_sequence') AS INTEGER)>CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER))`).all(JSON.stringify(ids)) as {material_id:string;locator?:unknown}[];
        for(const row of versionRows){
          if(typeof row.locator!=='string')continue;
          const list=byMaterial.get(row.material_id)??[];
          list.push(row.locator);byMaterial.set(row.material_id,list);
        }
        const missing=visible.filter(material=>!byMaterial.has(material.id));
        if(missing.length){
          const fallbackRows=this.store.db.prepare(`SELECT b.item_id AS material_id,b.revision,json_extract(b.metadata_json,'$.locator') AS locator FROM material_state b
            WHERE b.kind='material_block' AND b.item_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(missing.map(m=>m.id))) as {material_id:string;revision:string;locator?:unknown}[];
          const revMap=new Map(missing.map(m=>[m.id,m.revision]));
          for(const row of fallbackRows){
            if(revMap.get(row.material_id)!==row.revision||typeof row.locator!=='string')continue;
            const list=byMaterial.get(row.material_id)??[];
            list.push(row.locator);byMaterial.set(row.material_id,list);
          }
        }
        for(const material of visible){
          totalSessions++;refs.push(material.ref);
          const locators=byMaterial.get(material.id)??[];
          const seenUserEvents=new Set<string>();
          for(let bIndex=0;bIndex<locators.length;bIndex++){
            try{
              const parsed=JSON.parse(locators[bIndex]) as {codingMessages?:{speaker?:unknown;eventId?:unknown}[]};
              const messages=parsed.codingMessages??[];
              for(let mIndex=0;mIndex<messages.length;mIndex++){
                const message=messages[mIndex];
                if(message.speaker!=='user')continue;
                const key=typeof message.eventId==='string'&&message.eventId.length?`event:${message.eventId}`:`pos:${bIndex}:${mIndex}`;
                seenUserEvents.add(key);
              }
            }catch{}
          }
          if(seenUserEvents.size>=2)interactiveSessions++;
          else if(seenUserEvents.size===1)singleTurnSessions++;
          else emptySessions++;
        }
      }
      if(!page.nextCursor)break;
      if(pages===1){truncated=true;break;}
      cursor=page.nextCursor;
    }
    return {summary:{totalSessions,interactiveSessions,singleTurnSessions,...(emptySessions?{emptySessions}:{}),...(truncated?{truncated:true}:{})},refs};
  }
  private agentMemoryPage(args:MemoryPageArgs,exposure:MemoryExposure){
    return this.withReadMetadata(()=>{
      const limit=Math.min(100,Math.max(1,args.limit??30));
      const items:ReturnType<EvidenceReader['memoryPage']>['items']=[];
      const ownerChat=exposure[ownerChatMemory]===true;
      const batch=memoryLineageBatch();
      let cursor=args.cursor;
      for(let scan=0;scan<20;scan++){
        const page=this.memoryCatalogPage({...args,level:'overview',cursor,limit:100},ownerChat);
        const ids=page.items.map(item=>item.id),dependencies=this.memoryDependencyIds(ids);
        const cards=this.memories.getMany(ids);
        if(ownerChat)batch.paused=this.memorySourceRevokedIds(ids);
        for(let index=0;index<page.items.length;index++){
          const memory=page.items[index],card=cards.get(memory.id);
          if(!card)continue;
          const lineage=this.memoryLineage(card,dependencies.get(card.id)??[]);
          if(!this.memoryLineageVisible(card,lineage,args,false,exposure,exposure.operation==='memory',batch))continue;
          // Reuse the canonical card validated in this synchronous pass.
          items.push(args.level==='detail'?card:memory);
          if(items.length===limit){
            const more=index<page.items.length-1||page.nextCursor!==null;
            return {items,nextCursor:more?this.memories.cursorFor(memory.id,args.order):null};
          }
        }
        cursor=page.nextCursor??undefined;
        if(!cursor)return {items,nextCursor:null};
      }
      return {items,nextCursor:cursor??null};
    });
  }
  agent(options:EvidenceReaderAgentOptions):ContextReader {
    const fenced=<T>(read:()=>T):T=>{
      this.assertOpen();
      const value=read();
      if(value&&typeof (value as {then?:unknown}).then==='function')return Promise.resolve(value).then(result=>{this.assertOpen();return result;}) as T;
      return value;
    };
    this.assertOpen();
    const {store,sources}=this,{diagnostics}=options;
    const policy=options.exposurePolicy??defaultEvidenceExposurePolicy;
    const operation=(normal:'discover'|'expand'):EvidenceOperation=>options.currentOperation?.()==='memory'?'memory':normal;
    const processingPinAllowed=(id:string,canonicalRecord?:CaptureRecord)=>{
      const pins=options.currentProcessingEvidence?.();
      if(!pins||!Object.hasOwn(pins,id))return true;
      const canonical=canonicalRecord??this.memories.readEvidence([id])[0];
      return Boolean(canonical&&memoryEvidenceFingerprint(canonical)===pins[id]);
    };
    const episodeAllowed=(record:CaptureRecord)=>operation('discover')==='discover'&&!record.privacy.excluded&&
      this.captureExposure(record,'discover',policy,'segment',true)&&this.captureExposure(record,'expand',policy,'capture',true);
    const contextItems=new ContextReadService(store.db);
    const factAnchors=createFactAnchorScope();
    const originalAllowed=(record:CaptureRecord,canonicalRecord?:CaptureRecord)=>{
      const member=episodeMemberReadKind(record.id);
      if(member||(record.source==='screen'&&factAnchors.allows(record.id))){
        // A delivered locator still needs live discovery and expansion access,
        // including when re-reading the original to deliver pixels.
        if(member&&(member==='screen')!==(record.source==='screen'))return false;
        if(isSystemInterface(record.appId,record.windowTitle??'',Boolean(record.ocrText?.trim()))||
          isSystemScreenshotSurface({appId:record.appId,appName:record.appName,activityName:record.metadata?.activityName||record.metadata?.uiPage?.activity}))return false;
        return episodeAllowed(record)&&store.isCurrentEvidence(record.id)&&contextItems.getById(record.id)?.canonicalItemId===null;
      }
      if(record.source!=='screen')return true;
      const pins=options.currentProcessingEvidence?.();
      if(pins&&Object.hasOwn(pins,record.id))return processingPinAllowed(record.id,canonicalRecord);
      if(this.materials&&this.store.db.prepare("SELECT 1 FROM evidence_links m JOIN material_state h ON h.id='mh:'||json_extract(m.metadata_json,'$.material_id') AND h.kind='material_head' AND h.revision=json_extract(m.metadata_json,'$.revision') WHERE m.owner_type='material_rev' AND m.target_type='capture' AND m.target_id=? AND h.current=1 LIMIT 1").get('capture:'+record.id))return true;
      return Boolean(this.store.db.prepare("SELECT 1 FROM item_outputs a,json_each(a.metadata_json,'$._inputs') i WHERE a.kind='ctx_artifact' AND json_extract(i.value,'$.id')=? LIMIT 1").get(record.id));
    };
    const boundedEvidenceAllowed=(record:CaptureRecord,batch?:{canonical:Map<string,CaptureRecord>;selections:Map<MaterialInputPin,boolean>;materialAccess:Map<string,boolean>;inputs?:readonly MaterialInputPin[]})=>{
      const inputs=batch?batch.inputs:options.currentMaterialInputs?.();
      const imageGrant=(options.currentGrantContext?.() as {processingImages?:readonly MemoryImageGrant[]}|undefined)?.processingImages?.find(grant=>grant.id===record.id);
      if((operation('expand')==='memory'||imageGrant)&&inputs?.length&&record.provenance?.uri?.startsWith('material:')){
        const expected=options.currentProcessingEvidence?.()?.[record.id],canonical=expected&&(batch?batch.canonical.get(record.id):this.memories.readEvidence([record.id])[0]);
        if(!canonical||memoryEvidenceFingerprint(canonical)!==expected)return false;
        return inputs.some(pin=>{
          if(!pin.evidenceIds.includes(record.id))return false;
          if(imageGrant&&(pin.materialId!==imageGrant.materialId||pin.fingerprint!==imageGrant.fingerprint||JSON.stringify(pin.required)!==JSON.stringify(imageGrant.required)))return false;
          if(batch?.selections.has(pin))return batch.selections.get(pin)!;
          const material=this.materials?.get(pin.materialId),selection=material&&this.materials?.input(material.ref,pin.required);
          const allowed=Boolean(selection?.ready&&selection.fingerprint===pin.fingerprint&&material&&this.materialExposure(material,'memory',policy,pin.required));
          batch?.selections.set(pin,allowed);return allowed;
        });
      }
      if(!processingPinAllowed(record.id,batch?.canonical.get(record.id))||!originalAllowed(record,batch?.canonical.get(record.id)))return false;
      return this.captureExposure(record,operation('expand'),policy,'capture',false,batch?.materialAccess);
    };
    const view:ContextReader={
      catalog:async args=>{
        const exposure:MemoryExposure={policy,operation:operation('discover')};
        if(exposure.operation!=='memory'&&options.currentOwnerChat?.())exposure[ownerChatMemory]=true;
        const overviewMaterialRefs:string[]=[],ids=new Set<string>();
        const page=await contextIndexAsync(this.store,{page:scope=>this.memoryPageAsync({...scope,asOf:scope?.asOf??options.currentContextTime?.()},false,exposure)},this.sources,args,scope=>this.agentSegments(scope,policy,operation('discover')),{
          captureAccess:{allows:episodeAllowed,onMembers:members=>{for(const id of members)ids.add(id);}},
          codingActivity:(sourceId,scope)=>{
            const stats=this.codingActivitySummary(sourceId,scope,policy,operation('discover'));
            if(!stats)return;
            overviewMaterialRefs.push(...stats.refs);
            return stats.summary;
          },
        });
        if(ids.size)options.assertEvidence?.([...ids]);
        let complete=true;
        const recordMemoryDeps=(memoryId:string)=>{
          const dependencies=this.store.db.prepare("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence' AND owner_id=?").all(memoryId);
          if(!dependencies.length){complete=false;return;}
          ids.add(memoryId);for(const row of dependencies)for(const id of this.memories.dependencyIds(String(row.evidence_id)))ids.add(id);
        };
        for(const value of page.entries){const entry=value as {layer?:string;id?:string;sourceId?:string;revision?:string;recentItems?:{id?:string}[]};
          if(entry.layer==='source'){if(entry.id)options.assertSources?.([entry.id]);continue;}
          if(entry.layer==='source_overview'||entry.layer==='memory_overview'){
            if(entry.layer==='source_overview'&&entry.sourceId)options.assertSources?.([entry.sourceId]);
            for(const item of entry.recentItems??[])if(item.id)recordMemoryDeps(item.id);
            continue;
          }
          if(!entry.id)continue;
          if(entry.layer==='memory'){recordMemoryDeps(entry.id);}
          else if(entry.revision){const originals=this.artifactMembers(entry.id,entry.revision,args);if(!originals){complete=false;continue;}for(const id of originals.members)for(const dependency of this.memories.dependencyIds(id))ids.add(dependency);
          }else complete=false;
        }
        if(overviewMaterialRefs.length){
          const matDeps=this.materialDisclosureDependencies(overviewMaterialRefs);
          if(!matDeps.complete)complete=false;
          for(const id of matDeps.ids)ids.add(id);
        }
        return {...page,disclosureDependencies:{version:1 as const,complete,ids:[...ids]}};
      },
      materialCatalog:async args=>{const page=this.materialCatalog(args),items=page.items.filter(material=>this.materialExposure(material,operation('discover'),policy));return {...page,items,disclosureDependencies:this.materialDisclosureDependencies(items.map(item=>item.ref))};},
      materialRead:async args=>{
        const material=this.materials?.get(args.ref);if(!material||this.materials?.get(material.id)?.ref!==material.ref||!this.materialExposure(material,operation('expand'),policy))throw new StoreError('Material not found in selected scope',404);
        const page=this.materialRead(args);
        // Compressed screen blocks do not declare a capture OCR offset map.
        const mappedRefs=material.kind==='mote.screen-segment'?[]:page.spans.flatMap(span=>span.evidenceId?[formatEvidenceRef('capture',span.evidenceId)]:[]);
        const originalRefs=[...new Set([...mappedRefs,...page.originalRefs])].slice(0,30);
        const originals=this.context(this.evidence(originalRefs,args).filter(record=>boundedEvidenceAllowed(record)));
        const sourceSpans=page.spans.flatMap(span=>{
          const record=originals.find(record=>record.id===span.evidenceId),offset=span.evidenceOffset;
          // The organizer's immutable block mapping identifies source offsets.
          // Derived summaries/interpretations and mapping-less capture members
          // remain navigation only and require a separate original read.
          if(!record||record.provenance?.document?.contentRole==='summary'||!Number.isSafeInteger(offset)||offset!<0)return [];
          const body=page.text.slice(span.pageRange.start,span.pageRange.end),length=Math.min(body.length,record.ocrText.length-offset!);
          if(length<1||record.ocrText.slice(offset!,offset!+length)!==body.slice(0,length))return [];
          return [{record,offset:offset!,length}];
        });
        const originalRefsTotal=Math.max(page.originalRefsTotal,new Set([...mappedRefs,...page.originalRefs]).size);
        const originalDependencies=this.materialDisclosureDependencies([material.ref]);
        const {after,before,deviceId,sourceIds}=args as typeof args&Range;
        const scope:QueryScope={...(sourceIds===undefined?{kind:'all'}:{kind:'selection',sourceIds:[...sourceIds]}),after,before,deviceId};
        const work=args.includeWorkRecords&&sourceSpans.length?options.materialWorkPage?.(material,scope,sourceSpans.map(({record,offset,length})=>({id:record.id,offset,length}))):undefined;
        if(work?.workRecords.length)options.assertEvidence?.(work.disclosureDependencies.ids);
        return {...page,originalRefs,originalRefsTotal,originalRefsTruncated:page.originalRefsTruncated||originalRefsTotal>originalRefs.length,sourceSpans,
          ...(work?.workRecords.length?{workRecords:work.workRecords,sourceContextDependencies:work.sourceContextDependencies}:{}),
          disclosureDependencies:work?.workRecords.length?{version:1 as const,complete:originalDependencies.complete&&work.disclosureDependencies.complete,
            ids:[...new Set([...originalDependencies.ids,...work.disclosureDependencies.ids])]}:originalDependencies};
      },
      readImage:async (input)=>{
        const {id,attachmentId}=input;
        options.assertEvidence?.([id]);
        if(!options.allowQueryImages?.())throw new ContextToolError('image_disclosure_disabled','Original-image access for queries is off. The owner must enable on-demand image access in Central Perception settings before a new query. Do not repeat this image request.','stop');
        const context=options.currentGrantContext?.() as {processingImages?:readonly MemoryImageGrant[]}|undefined;
        if(context?.processingImages?.length){
          const grant=context?.processingImages?.find(grant=>grant.id===id);
          const authorized=()=>{
            if(!grant||attachmentId!==undefined||!this.materials||!options.allowQueryImages?.())return;
            const material=this.materials.get(grant.materialId),selection=material&&this.materials.input(material.ref,grant.required);
            if(!selection?.ready||selection.fingerprint!==grant.fingerprint||!selection.evidenceIds.includes(id)||
              !this.materialExposure(material!,'memory',policy,grant.required))return;
            return memoryImageOriginal(store,grant);
          };
          const original=authorized();if(!original)throw new StoreError('Image is outside the frozen Memory original scope',404);
          return readEvidenceImage(store,this.files,this.archivedFiles,{...input,id:original,expectedImageSha256:grant!.originalSha256},()=>authorized()===original);
        }
        const captureId=z.string().uuid().safeParse(id);if(!captureId.success)throw new StoreError('Invalid capture reference');
        const parent=()=>{
          const original=scopeRecord(store,captureId.data);if(original)return original;
          // A source-item Material anchor carries the same attachment metadata.
          // Resolve a current root plus only its host-verified attachment members.
          const anchor=this.evidenceById([captureId.data])[0],ref=anchor?.provenance?.uri?.split('#')[0],material=ref&&this.materials?.get(ref);
          if(!anchor||!material||!this.materials?.isCurrentEvidence(captureId.data)||!this.captureExposure(anchor,operation('expand'),policy))return;
          return this.materialHead(material,{});
        };
        const selected=parent();if(!selected)throw new StoreError('Image not found in authorized evidence',404);
        return readEvidenceImage(store,this.files,this.archivedFiles,{...input,id:selected.id,attachmentId},()=>{
          const record=parent();return Boolean(options.allowQueryImages?.()&&record&&record.id===selected.id&&
            processingPinAllowed(record.id)&&originalAllowed(record)&&this.captureExposure(record,operation('expand'),policy,'image'));
        });
      },
      readFileEvidence:async args=>{const requested=z.string().uuid().parse(args.id),id=this.files?.readableFile(requested);if(!id)return {status:'unavailable'};const original=this.evidenceById([id],args)[0];if(!original||!this.captureExposure(original,operation('expand'),policy))return {status:'unavailable'};const result=await this.readFileEvidence({...args,id:formatEvidenceRef('capture',id)});return this.files?.readableFile(requested)===id?result:{status:'unavailable'};},
      fileChunks:async args=>{const parsed=z.string().uuid().safeParse(args.id);if(!parsed.success||!this.files)return [];const id=this.files.readableFile(parsed.data);if(!id)return [];const parent=this.evidenceById([id],args)[0];if(!parent||!this.captureExposure(parent,operation('expand'),policy))return [];return this.chunks({...args,id:formatEvidenceRef('capture',id)}).filter(record=>this.captureExposure(record,operation('expand'),policy));},
      mediaActivity:async args=>diagnostics.measure('source','activity',()=>{const ids=new Set<string>(),result=store.mediaActivity(args,id=>ids.add(id));options.assertEvidence?.([...ids]);return {...result,disclosureDependencies:{version:1 as const,complete:true,ids:[...ids]}};},result=>({count:result.observations})),
      sourceHistory:async args=>this.sourceHistory({...args,id:formatEvidenceRef('capture',z.string().uuid().parse(args.id))}).filter(record=>this.captureExposure(record,operation('expand'),policy)),
      sources:async args=>{const page=browseSourceContexts(store,sources,args);options.assertSources?.(page.items.map(item=>item.id));return page;},
      sourceContext:async (args:Parameters<NonNullable<ContextReader['sourceContext']>>[0]&Range)=>{
        const pin=parseSourceContextRef(args.sourceContextRef);if(!pin)throw new StoreError('Invalid source context reference');
        if(args.sourceIds!==undefined&&!args.sourceIds.includes(pin.sourceId))throw new StoreError('Source context is outside the selected scope',404);
        options.assertSources?.([pin.sourceId]);
        const source=sources.getSource(pin.sourceId);if(args.deviceId&&source.deviceId!==args.deviceId)throw new StoreError('Source context is outside the selected scope',404);
        const contexts=this.sourceContexts,current=contexts.identity(pin.sourceId);
        if(!current||current.version!==pin.version||current.fingerprint!==pin.fingerprint)throw new ContextToolError('attribution_context_changed','The source description changed. Discover its current sourceContextRef and restart; do not combine versions.','correct_arguments');
        const ownerRelation=source.ownerRelation??'unknown',basis=source.ownerRelation?'owner_source' as const:'default' as const;
        const opened=contexts.open([pin]);
        return {attributionContext:{version:1,ownerRelation,basis,sourceContexts:opened.length?opened:[pin]}};
      },
      // listItems applies calendar overlap / authored-time semantics; do not replace planned time with capture time.
      sourceItems:async (args:Parameters<NonNullable<ContextReader['sourceItems']>>[0]&Range)=>{const page=sources.listItems(args),scope={...args};
        const visible=this.evidenceById(page.items.map(i=>i.captureId),{deviceId:args.deviceId,sourceIds:args.sourceIds}).flatMap(record=>{
          const material=this.queryItemMaterial(record,scope);
          const view=material?this.materialCard(material,record):record;
          return view&&this.captureExposure(view,operation('discover'),policy)?[view]:[];
        });
        return {...page,totalCount:undefined,items:this.context(visible)};},
      segments:async args=>this.agentSegments(args,policy,operation('discover')) as any,
      memories:async args=>{
        if(args.sourceId)options.assertSources?.([args.sourceId]);
        const id=args.id===undefined?undefined:formatEvidenceRef('memory',z.string().uuid().parse(args.id));
        const exposure:MemoryExposure={policy,operation:operation('discover')};
        if(exposure.operation!=='memory'&&options.currentOwnerChat?.())exposure[ownerChatMemory]=true;
        const page=await this.memoryPageAsync({...args,id,asOf:args.asOf??options.currentContextTime?.(),level:args.id?'detail':'overview'},false,exposure);
        const refs:Memory['evidence']=args.id?page.items.flatMap(item=>item.evidence??[]):[];
        const references=refs.map(e=>({id:e.id,capturedAt:e.capturedAt,characters:e.length??0}));
        if(id&&exposure[ownerChatMemory]&&this.memorySourceRevokedIds(page.items.map(item=>item.id)).size){
          const items=page.items.map((item:Memory)=>({...item,evidence:item.evidence.map(({quote,offset,length,image,fileEvidence,fileIndex,...proof})=>({...proof,originalAvailable:false}))}));
          return {...page,items,references,...(args.includeEvidence?{sourceSpans:[],sourceCoverage:{references:refs.length,delivered:0,partial:refs.length>0}}:{})};
        }
        if(!args.id||!args.includeEvidence)return {...page,references};
        const sourceSpans:import('@mote/agent').MemorySourceSpan[]=[];
        let partial=false;
        for(const ref of refs){
          if(sourceSpans.length===3){partial=true;break;}
          const record=this.evidenceById([ref.id],args)[0],canonical=this.memories.readEvidence([ref.id])[0];
          const offset=ref.offset,quotedLength=ref.length;
          // Verify the stored locator against the original now, not a saved quote.
          // Historical immutable originals remain labelled historical by context().
          if(!record||!canonical||!boundedEvidenceAllowed(record)||!memoryEvidenceProofMatches(canonical,ref)||canonical.ocrText!==record.ocrText||
            typeof offset!=='number'||typeof quotedLength!=='number'||!Number.isSafeInteger(offset)||!Number.isSafeInteger(quotedLength)||offset<0||quotedLength<1||
            offset+quotedLength>record.ocrText.length||ref.quote!==record.ocrText.slice(offset,offset+quotedLength)){
            partial=true;continue;
          }
          const length=Math.min(quotedLength,2000);if(length<quotedLength)partial=true;
          sourceSpans.push({record:this.context([record])[0],offset,length});
        }
        return {...page,references,sourceSpans,sourceCoverage:{references:refs.length,delivered:sourceSpans.length,partial}};
      },
      search:async args=>diagnostics.measure('source','search',async()=>{const results=await this.agentSearch(args,policy,operation('discover'));return Object.assign(this.context(results),{retrieval:results.retrieval});},rows=>({count:rows.length})),timeline:async args=>diagnostics.measure('source','timeline',()=>{const page=this.agentTimeline(args,policy,operation('discover'));return {...page,items:this.context(page.items)};},page=>({count:page.items.length})),evidence:async args=>diagnostics.measure('source','evidence',()=>{
        const read=()=>{
          const inputs=options.currentMaterialInputs?.(),canonical=new Map<string,CaptureRecord>();
          if(inputs?.length)for(const record of this.memories.readEvidence(args.ids.map(ref=>evidenceRefId(ref,'capture')??ref)))if(!canonical.has(record.id))canonical.set(record.id,record);
          const batch={inputs,canonical,selections:new Map<MaterialInputPin,boolean>(),materialAccess:new Map<string,boolean>()};
          return this.context(this.evidenceById(args.ids,args,{scoped:new Map(),heads:new Map()}).filter(record=>boundedEvidenceAllowed(record,batch)));
        };
        return this.materials?this.materials.withReadMetadata(read):read();
      },rows=>({count:rows.length})),
      activity:async args=>diagnostics.measure('source','activity',()=>{const ids=new Set<string>(),result=store.activity(args,id=>ids.add(id));options.assertEvidence?.([...ids]);return {...result,disclosureDependencies:{version:1 as const,complete:true,ids:[...ids]}};},result=>({count:result.captures})),
      facts:async args=>diagnostics.measure('source','facts',()=>{
        const result=readFactsModel(store,args as FactsReadArgs),ids=[...new Set(result.evidenceIds)];
        options.assertEvidence?.(ids);
        return factAnchors.issue({...result,disclosureDependencies:{version:1 as const,complete:true,ids}});
      },result=>({count:result.scannedFacts})),
      devices:async(args:Range={})=>diagnostics.measure('source','devices',()=>{
        // A device's latest name/health can come from any of its sources. A
        // source-list grant conveys no authority over that global directory.
        const items=args.sourceIds===undefined?store.devices():[];
        options.assertSources?.(items.map(item=>'device:'+item.deviceId));
        return {items,observedAt:new Date().toISOString(),disclosureDependencies:{version:1 as const,complete:true,ids:[]}};
      },page=>({count:page.items.length}))};
    const guarded={} as ContextReader;
    for(const key of Object.keys(view) as (keyof ContextReader)[]){
      const value=view[key];
      if(typeof value!=='function')continue;
      Object.defineProperty(guarded,key,{enumerable:true,value:(...args:unknown[])=>fenced(()=>(value as (...values:unknown[])=>unknown).apply(view,args))});
    }
    return guarded;
  }
}

/** Trusted construction input for the single Material/Evidence reader. It is
 * consumed only by assembly; the plugin receives the fixed facade below. */
export interface EvidenceReaderAssemblyDependencies {
  readonly store:Store;
  readonly sources:SourceStore;
  readonly files?:FileStore;
  readonly indexer?:Pick<Indexer,'search'>;
  readonly fileEvidence?:FileEvidence;
  readonly materials?:MaterialStore;
  readonly sourcePipelines?:SourcePipelineRuntime;
  readonly sourceItemRecipes?:SourceItemRecipeCatalog;
  readonly materialMemoryReady?:(ref:string)=>boolean;
  readonly sourceContexts?:SourceContextStore;
  readonly memoryRecords?:MemoryStore;
}

const evidenceReaderUnavailable=()=>new StoreError('Evidence context reader dependencies are unavailable',503);

/** Validate the borrowed roots and construct the one reader at the original
 * assembly point. */
export function createEvidenceReaderForAssembly(deps:EvidenceReaderAssemblyDependencies){
  const {store,sources}=deps;
  if(sources.store!==store||deps.files&&deps.files.store!==store||deps.materials&&deps.materials.store!==store||deps.sourcePipelines&&deps.sourcePipelines.store!==store||deps.memoryRecords&&deps.memoryRecords.store!==store)throw evidenceReaderUnavailable();
  const sourceContexts=deps.sourceContexts??sources.contexts;
  const reader=new EvidenceReader(store,sources,deps.files,deps.indexer,deps.fileEvidence,deps.materials,deps.sourcePipelines,deps.sourceItemRecipes,deps.materialMemoryReady,sourceContexts,{records:deps.memoryRecords});
  reader.bindDerivedMaterials();
  return reader;
}
