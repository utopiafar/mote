import {isAbsentSource} from './sources.js';
import {projectionFence,LIBRARY_REVISION,MEMORY_RESULTS_REVISION,CONNECTIONS_REVISION,IDEAS_BASE_REVISION} from './projection-revisions.js';
import {archiveSourceVisibleSql,historicalCaptureSql} from './file-access.js';
import {sourceCaptureCurrentSql} from './unified-storage.js';
import {needsMarketTree} from './mobile-layout-parsers/surfaces.js';
import {asyncEvery,asyncFilter,asyncFlatMap,asyncMap,asyncSome} from './async-collections.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {isDeepStrictEqual} from 'node:util';
import {openingMemoryLead,openingMemoryStandingIndexEntry} from './opening-memory.js';
import {retiredConversationRoot} from './conversation-retention.js';
import {z} from 'zod';
import {materialDependencyStatus,type MaterialInputPin} from './material-readiness.js';
import {scopeRecord,scopeRecords,withinEvidenceScope} from './evidence-scope-record.js';
import {CODING_DIALOGUE_SCHEMA_VERSION,attributionContextMetadata,attributionContextSchema,sourceContentTime,sourceContextPins,parseEvidenceRef,evidenceRefId,formatEvidenceRef,formatArtifactRef,parseArtifactRef,sourceItemKinds,sourceTextFormat,decodeSourceText,codingMessageBodySegments,moteConversationSourceId,type AttributionContext,type SourceContextDeclaration,type CaptureRecord,type QueryScope} from '@mote/shared';
import {ContextToolError,createFactAnchorScope,episodeMemberReadKind,type ContextReader,type OpeningStandingIndexEntry,type QueryInput} from '@mote/agent';
import {ContextReadService} from './context-read-service.js';
import {readCurrentMemoryDetails} from './current-memory.js';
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
import type {SourcePipeline,SourcePipelineRuntime} from './source-pipelines.js';
import type {SourceItemRecipeCatalog} from './source-item-recipe.js';
import {createHash} from 'node:crypto';
import {ArchivedFileStore} from './archived-files.js';
import {readEvidenceImage} from './evidence-image.js';
import {memoryImageOriginal,type MemoryImageGrant} from './memory-image-grants.js';
import {queryActivitySummaryReadModel,queryCommitmentReadModel,querySpendingAndComparisonReadModel,type FactReadOptions,type FactReadRange,type FactReadStore} from './fact-read-models.js';

const FACTS_DOMAINS=['spending','commitments','activity'] as const;
const MATERIAL_ORIGINAL_LIMIT=30;
export type FactsDomain=(typeof FACTS_DOMAINS)[number];
export interface FactsReadArgs extends FactReadRange{
  readonly domain:FactsDomain;
  readonly sourceIds?:readonly string[];
}
const FACTS_DEFAULT_WINDOW_MS=7*24*3600_000;
const FACTS_CITATION_NOTE='Deterministic structured projection over the scanned range. To quote original text, expand the returned evidenceIds with the evidence tool; only those IDs are valid discovery anchors.';

/** Read-only topic projections. An omitted window defaults to the last 7 days so
 * a bare call never scans the whole archive. */
async function readFactsModel(store:FactReadStore,args:FactsReadArgs){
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
  const model=args.domain==='spending'?await querySpendingAndComparisonReadModel(store,range,options)
    :args.domain==='commitments'?await queryCommitmentReadModel(store,range,options)
    :await queryActivitySummaryReadModel(store,range,options);
  return {...model,domain:args.domain,projection:'deterministic_structured_read_model' as const,note:FACTS_CITATION_NOTE};
}
import {fileAttachmentAvailable,fileAttachmentParent,fileAttachmentVersions} from './file-attachments.js';
import {materialSourcePin,materialSourceCurrent,materialSourcesCurrent,type MaterialSelection,type MaterialSourcePin} from './material-source-pin.js';
import {authoredRecordProjection,SOURCE_ITEM_ORGANIZER_VERSION} from './material-organizers.js';
import {memorySchema,type Memory} from './memory-schema.js';
import type {MemoryRecipeBinding} from './memory-strategy-contract.js';
import type {ManualMemoryInputPlanRequest} from './memory-input-plans.js';
import {releasedMemoryOriginal,memoryOriginalAvailabilityBatch,memoryWithOriginalAvailability} from './memory-original-retention.js';
import {combineSourceContextDependencies,sourceContextDeclarationsIntact,sourceContextDependenciesCurrent} from './source-context-lineage.js';
import type {projectWorkPage} from './assistant-understanding.js';
import type {CaptureRead,CaptureContextRead,ContextMemoryRevision,SourceFileCatalogRead,MaterialRead,MemoryRead,MemoryReadQuery,MemoryReadExposure,MemoryCategoryFilter,MemoryInputAccess,MemoryMaterialRequest,MemoryCatalogMetadataReceipt} from './evidence-read-ports.js';
export type {MemoryCatalogMetadataReceipt} from './evidence-read-ports.js';
const attributionMetadata=(context:AttributionContext)=>JSON.stringify(attributionContextMetadata(context));
function sameNonSourceAttribution(current:AttributionContext|undefined,recorded:AttributionContext|undefined):boolean {
  const strip=(value:AttributionContext|undefined)=>{
    if(!value)return null;
    const {ownerAccount:_,sourceDeclaration:__,sourceContexts:___,ownerRelation,basis,...rest}=attributionContextSchema.parse(value);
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
  const capture=async(record:CaptureRecord)=>{
    const prior=memberDecisions.get(record.id);
    if(prior!==undefined)return prior;
    const input=needsMarketTree(record.appId,record.metadata?.activityName)?await store.layoutCapture(record.id):record;
    return Boolean(input&&funnel.evaluate(captureMemoryFunnelInput(input)).admit);
  };
  const material=async (members:readonly MaterialMember[])=>{
    // An aggregate block can quote more than its named anchor. Check every
    // capture before admitting any of the Material's blocks or recipe plans.
    const ids=members.flatMap(member=>member.kind==='capture'?[evidenceRefId(member.ref,'capture')!]:[]);
    const unread=ids.filter(id=>!memberDecisions.has(id));
    for(let offset=0;offset<unread.length;offset+=200){
      for(const record of await store.evidence(unread.slice(offset,offset+200)))memberDecisions.set(record.id,await capture(record));
    }
    return ids.every(id=>memberDecisions.get(id));
  };
  return {capture,material};
}

// Bound to one scope in one read. Preloaded originals and access
// decisions are populated only by the host for this read, never by a caller.
type EvidenceBatchViews={
  scoped:Map<string,MaterialMember[]|undefined>;heads:Map<string,CaptureRecord|undefined>;
  workbenchMembers?:true;
  parts?:Awaited<ReturnType<MemoryStore['lineageEvidence']>>['parts'];
  currentMaterials?:ReadonlySet<string>;
  nonFiles?:ReadonlySet<string>;
  sourceKinds?:Map<string,string>;
  routes?:Map<string,readonly RecipeExposureRoute[]|undefined>;
  captures?:ReadonlyMap<string,CaptureRecord>;
  membersAllowed?:Map<string,boolean>;
  memoryRoutes?:Map<string,{kind:string;routes:readonly RecipeExposureRoute[]|undefined}>;
};
type MemoryLineageBatch={
  materialAccess:Map<string,boolean>;batchViews:EvidenceBatchViews;paused?:ReadonlySet<string>;
  declarations:{sources:Map<string,boolean>;intact:Map<string,boolean>};
  current:Map<string,boolean>;ancestors:Map<string,string[]>;
  proofs?:Awaited<ReturnType<MemoryStore['lineageEvidence']>>;
  metadata?:Map<string,CaptureRecord>;
  receipts?:Set<string>;
  directCaptures?:{tombstoned:(sourceId:string,externalId:string)=>boolean};
  allowed?:Map<CaptureRecord,Map<EvidenceOperation,boolean>>;
  fingerprints?:Map<CaptureRecord,string>;
};
function memoryLineageBatch():MemoryLineageBatch {
  return {materialAccess:new Map(),batchViews:{scoped:new Map(),heads:new Map()},
    declarations:{sources:new Map(),intact:new Map()},current:new Map(),ancestors:new Map()};
}
const ownerChatMemory=Symbol('owner chat Memory');
const contextDiscovery:MemoryReadExposure=Object.freeze({policy:defaultEvidenceExposurePolicy,operation:'discover'});
const contextMemoryFilter={status:'published',layer:'memory',includeHistory:false,includeStale:false,excludeWithdrawn:true,asOf:undefined} as const;
const workbenchDiscovery=Symbol('workbench Memory discovery');
const MEMORY_SCAN_PAGES=20;
const WORKBENCH_MEMORY_MIN_BATCH=20;
type MemoryListItem=Awaited<ReturnType<MemoryStore['page']>>['items'][number];
export type MemoryPageArgs=MemoryReadQuery;
export type MemoryExposure=MemoryReadExposure&{[ownerChatMemory]?:true;[workbenchDiscovery]?:{pagesLeft:number}};
export class MemoryOriginalWithdrawn extends StoreError {
  constructor(){super('Memory invalidated by original deletion',410);}
}

export {parseEvidenceRef} from '@mote/shared';
export {withinEvidenceScope} from './evidence-scope-record.js';
/** Trusted hosting callbacks for one agent view. The view still rechecks
 * exposure, currentness and source authority on every read. */
export interface EvidenceReaderAgentOptions {
  assertSources?:(ids:readonly string[])=>void|Promise<void>;
  assertEvidence?:(ids:readonly string[])=>void|Promise<void>;
  diagnostics:ServerDiagnostics;
  allowQueryImages?:()=>boolean;
  exposurePolicy?:EvidenceExposurePolicy;
  currentOperation?:()=> 'query'|'memory';
  currentContextTime?:()=>string|undefined;
  currentGrantContext?:()=>object|undefined;
  currentOwnerChat?:()=>boolean;
  currentProcessingEvidence?:()=>Readonly<Record<string,string>>|undefined;
  currentMaterialInputs?:()=>readonly MaterialInputPin[]|undefined;
  materialWorkPage?:(material:MaterialRecord,scope:QueryScope,ranges:{id:string;offset:number;length:number}[])=>Promise<ReturnType<typeof projectWorkPage>|undefined>;
}

export type ReadExposureSnapshot={
  declared:string[];
  sources:Array<[string,readonly RecipeExposureRoute[]|undefined]>;
};

/** Long-lived read-only service. Never stores credentials or a previous request's scope. */
export class EvidenceReader implements CaptureRead,CaptureContextRead,SourceFileCatalogRead,MaterialRead,MemoryRead,MemoryInputAccess {
  readonly memories:MemoryStore;
  memoryCategoryMembers?:()=>Promise<{personIds:ReadonlySet<string>;matterEvidenceIds:ReadonlySet<string>}>;
  private readonly archivedFiles:ArchivedFileStore;
  private lifecycleDisposed=false;
  private readonly derivedChecks=new AsyncLocalStorage<ReadonlySet<string>>();
  private releaseDerivedRead?:()=>void;
  constructor(readonly store:Store,readonly sources:SourceStore,readonly files?:FileStore,private readonly indexer?:Pick<Indexer,'search'>,private readonly fileEvidence?:FileEvidence,private readonly materials?:MaterialStore,private readonly sourcePipelines?:SourcePipelineRuntime,private readonly sourceItemRecipes?:SourceItemRecipeCatalog,private readonly materialMemoryReady?:(ref:string)=>boolean|Promise<boolean>,private readonly sourceContexts:SourceContextStore=new SourceContextStore(store),memory?:{records?:MemoryStore}){
    this.archivedFiles=new ArchivedFileStore(store);
    this.memories=memory?.records??openEvidenceMemoryRecords(store,materials,files);
  }
  private assertOpen(){if(this.lifecycleDisposed)throw new StoreError('Evidence context reader is unavailable',503);}
  private async isSourceTombstoned(sourceId?:string,externalId?:string):Promise<boolean> {
    if(!sourceId||!externalId)return false;
    return Boolean((await this.store.db.get("SELECT CASE WHEN NOT current THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND item_id=$1 AND revision=$2",[sourceId,externalId]))?.deleted);
  }
  /** The production Evidence owner binds this once, alongside its real ports. */
  bindDerivedMaterials(){this.releaseDerivedRead??=this.materials?.bindDerivedReadPolicy(async material=>await this.derivedMaterialAllowed(material,defaultEvidenceExposurePolicy));}
  private async derivedMaterialAllowed(material:MaterialRecord,policy:EvidenceExposurePolicy):Promise<boolean> {
    const derivation=await this.materials?.derivation(material.ref);if(!derivation)return true;
    const path=this.derivedChecks.getStore()??new Set<string>();
    if(path.has(material.ref))return false;
    return await this.derivedChecks.run(new Set([...path,material.ref]),async()=>{
      return await materialDerivationAllowed({store:this.store,sourceContexts:this.sourceContexts,sourceId:material.origin.sourceId,externalId:material.origin.externalId,derivation,
        evidenceAllowed:async ids=>{
          for(const group of await this.contextDependencyGroups(ids))if(!await this.contextDependenciesAllowed(group,policy))return false;
          return true;
        }});
    });
  }
  async imageReference(ref:string,scope:Range={}){
    const id=evidenceRefId(ref,'capture');if(!id)return;
    const metadata=await scopeRecord(this.store,id);if(!metadata||!withinEvidenceScope(metadata,scope))return;
    const value=await this.store.imageReference(id);return value?{...value,id,source:metadata.source}:undefined;
  }
  async evidence(refs:string[],scope:Range={}){
    return await this.readEvidence(refs,scope,false);
  }
  private async evidenceById(ids:string[],scope:Range={},batchViews?:EvidenceBatchViews){return await this.readEvidence(ids.map(id=>formatEvidenceRef('capture',z.string().uuid().parse(id))),scope,false,batchViews);}
  /** Owner archive views may inspect retained old quotes; model tools stay current-only. */
  async archivedEvidence(refs:string[],scope:Range={},mode:'full'|'metadata'='full'){
    const records=await this.readEvidence(refs,scope,true,undefined,mode);
    const sources=new Set(records.flatMap(record=>record.provenance?.sourceId?[record.provenance.sourceId]:[]));
    if(!sources.size)return records;
    // Retained proofs may still verify a Memory internally. Delivering the
    // original, a chunk or a material excerpt requires a live reader grant.
    const denied=await this.store.db.all<{id:string}>(`SELECT id FROM unnest($1::text[]) s(id)
      WHERE NOT ${archiveSourceVisibleSql('s.id')}`,[[...sources]]);
    const hidden=new Set(denied.map(row=>row.id));
    return records.filter(record=>!hidden.has(record.provenance?.sourceId??''));
  }
  withReadMetadata<T>(read:()=>T,fresh=false):T {
    return this.materials?this.materials.withReadMetadata(read,fresh):read();
  }
  authorityEpoch():string {
    return `${this.sources.authorityEpoch()}:${this.sourcePipelines?.authorityEpoch()??''}`;
  }
  async hasCodingOriginals(ids:string[]){return await this.materials?.hasCodingOriginals(ids)??false;}
  private static isEmptyRange(scope:Range):boolean {
    return scope.deviceId===undefined&&scope.source===undefined&&scope.sourceId===undefined&&scope.sourceIds===undefined&&
      scope.projectKey===undefined&&scope.repositoryKey===undefined&&scope.provider===undefined&&scope.sessionId===undefined&&
      scope.after===undefined&&scope.before===undefined&&scope.appId===undefined&&scope.collection===undefined&&scope.ocrStatus===undefined;
  }
  private async readEvidence(refs:string[],scope:Range,includeHistorical:boolean,batchViews?:EvidenceBatchViews,mode:'full'|'metadata'|'membership'='full'){
    const ids=[...new Set(refs.map(ref=>parseEvidenceRef(ref)).filter(ref=>ref?.kind==='capture').map(ref=>ref!.id))];
    // Only the archive membership counter may consume id-only records.
    // Lineage also needs privacy and provenance for paused, unbounded sources.
    const metadataOnly=mode!=='full';
    const fastOwnerMembership=mode==='membership'&&includeHistorical&&EvidenceReader.isEmptyRange(scope);
    const parts=metadataOnly?batchViews?.parts:undefined,selectedIds=parts&&new Set(ids);
    const rawMaterialRecords=parts?parts.materials.filter(record=>selectedIds!.has(record.id)):await this.materials?.evidence(ids,false,metadataOnly)??[];
    const currentMaterialIds=batchViews?.currentMaterials??(rawMaterialRecords.length?await this.materials?.currentEvidenceIds(rawMaterialRecords.map(record=>record.id)):undefined);
    const materialRecords=await asyncFlatMap(rawMaterialRecords,async record=>{
      const ref=record.provenance?.uri?.split('#')[0];if(!ref)return [];
      const prior=await this.materials?.get(ref),current=prior&&await this.materials?.get(prior.id);
      const active=current&&(fastOwnerMembership&&prior?.ref===current.ref?(currentMaterialIds?.has(record.id)?record:undefined):await this.currentMaterialAnchor(record,current,metadataOnly,currentMaterialIds));
      const material=active?current:includeHistorical?prior:undefined;
      if(!material)return [];
      if(batchViews&&!batchViews.scoped.has(material.ref))batchViews.scoped.set(material.ref,(await this.scopedMaterial(material.ref,scope,batchViews))?.members);
      const members=batchViews?batchViews.scoped.get(material.ref):(await this.scopedMaterial(material.ref,scope))?.members;
      if(!members)return [];
      const selected=active??record;
      if(fastOwnerMembership)return [selected];
      if(batchViews&&!batchViews.heads.has(material.ref))batchViews.heads.set(material.ref,await this.materialHead(material,scope,members));
      const head=batchViews?batchViews.heads.get(material.ref):await this.materialHead(material,scope);
      return [head?await this.materialCard(material,head,undefined,selected)??selected:selected];
    });
    const captureRecords=fastOwnerMembership
      ?(ids.length?(await this.store.db.all<{id:string}>(`SELECT i.id FROM items i
        WHERE i.id=ANY($1) AND i.fingerprint IS NOT NULL AND i.deleted_at IS NULL
          AND (NOT (i.provider_meta_json ? 'browser') OR ${archiveSourceVisibleSql('i.source_id')})`,
        [ids])).map(row=>({id:row.id} as CaptureRecord)):[])
      :includeHistorical&&mode==='metadata'?await this.store.ownerArchiveEvidence(ids,true)
      :metadataOnly?await scopeRecords(this.store,ids):includeHistorical?await this.store.ownerArchiveEvidence(ids):await this.store.evidence(ids);
    const chunks=parts?parts.files.filter(record=>selectedIds!.has(record.id)):await this.files?.evidence(ids,metadataOnly,includeHistorical)??[];
    const records=[...captureRecords,...materialRecords,...chunks];
    if(fastOwnerMembership)return records;
    const browserIds=includeHistorical&&mode==='membership'?captureRecords.filter(row=>row.provenance?.providerMeta?.browser).map(row=>row.id):[];
    const liveBrowser=browserIds.length?await this.store.currentEvidenceIds(browserIds):undefined;
    const contexts=metadataOnly?undefined:await this.materials?.contextsForEvidence(records);
    const visible=await asyncFilter(records.map((record,index)=>({...record,...(contexts?{attributionContext:contexts[index]}:{})})),async record=>{
      if(!withinEvidenceScope(record,scope))return false;
      if(includeHistorical)return !liveBrowser||!record.provenance?.providerMeta?.browser||liveBrowser.has(record.id);
      const file=!batchViews?.nonFiles?.has(record.id)&&await this.files?.fileForRead(record.id);if(file)return Boolean(await this.files!.readableFile(record.id));
      const p=record.provenance;return !await this.isSourceTombstoned(p?.sourceId,p?.externalId);
    });
    if(includeHistorical||!visible.length)return visible;
    const captures=new Set(captureRecords.map(record=>record.id));
    // A still-published block may outlive its source head while the organizer
    // catches up. Check its exact Browser receipt in the same live batch.
    const originals=visible.flatMap(record=>record.browserOrigin?[record.browserOrigin.originalId]:[]);
    const current=await this.store.currentEvidenceIds([...new Set([...captures,...originals])]);
    return visible.filter(record=>(!captures.has(record.id)||current.has(record.id))&&
      (!record.browserOrigin||current.has(record.browserOrigin.originalId)));
  }
  /** An unchanged block can reuse an anchor created by an earlier revision. Bind
   * it to the active block in the current head before exposing it to a model. */
  private async currentMaterialAnchor(record:CaptureRecord,current:MaterialRecord,metadataOnly=false,currentMaterialIds?:ReadonlySet<string>):Promise<CaptureRecord|undefined> {
    const isCurrent=currentMaterialIds?currentMaterialIds.has(record.id):Boolean(await this.materials?.isCurrentEvidence(record.id));
    if(!isCurrent||!record.provenance?.uri)return;
    const oldRef=record.provenance.uri.split('#')[0];
    const active=await this.store.db.get(metadataOnly
      ?`SELECT (b.metadata_json#>>'{block_id}') AS block_id,'' text FROM material_state b
        WHERE b.kind='material_block_version' AND b.item_id=$1 AND (b.metadata_json#>>'{anchor_id}')=$2 AND CAST((b.metadata_json#>>'{from_sequence}') AS INTEGER)<=$3 AND ((b.metadata_json#>>'{until_sequence}') IS NULL OR CAST((b.metadata_json#>>'{until_sequence}') AS INTEGER)>$3)
        UNION ALL SELECT (b.metadata_json#>>'{block_id}') AS block_id,'' text FROM material_state b
        WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$4 AND (b.metadata_json#>>'{anchor_id}')=$2 LIMIT 1`
      :`SELECT (b.metadata_json#>>'{block_id}') AS block_id,COALESCE(sc.content_text,p.content_text,'') AS text FROM material_state b
        LEFT JOIN item_chunks sc ON sc.id=(b.metadata_json#>>'{source_chunk_id}')
        LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
        WHERE b.kind='material_block_version' AND b.item_id=$1 AND (b.metadata_json#>>'{anchor_id}')=$2
          AND CAST((b.metadata_json#>>'{from_sequence}') AS INTEGER)<=$3 AND ((b.metadata_json#>>'{until_sequence}') IS NULL OR CAST((b.metadata_json#>>'{until_sequence}') AS INTEGER)>$3)
        UNION ALL SELECT (b.metadata_json#>>'{block_id}') AS block_id,COALESCE(sc.content_text,p.content_text,'') AS text FROM material_state b
        LEFT JOIN item_chunks sc ON sc.id=(b.metadata_json#>>'{source_chunk_id}')
        LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
          WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$4 AND (b.metadata_json#>>'{anchor_id}')=$2 LIMIT 1`,[current.id,record.id,current.sequence,current.revision]) as {block_id:string;text:string}|undefined;
    if(oldRef!==current.ref&&!active)return;
    return {...record,ocrText:metadataOnly?'':(active?.text??record.ocrText),windowTitle:current.title,appName:current.title,
      provenance:{...record.provenance,revision:current.revision,
        uri:`${current.ref}#${active?.block_id??record.provenance.uri.slice(oldRef.length+1)}`}};
  }
  async memory(ref:string,scope:Range={},ownerArchive=false){
    this.assertOpen();
    const parsed=parseEvidenceRef(ref);if(parsed?.kind!=='memory')return;
    if(!await this.memoryDetailVisible(parsed.id,scope,ownerArchive,{policy:defaultEvidenceExposurePolicy,operation:'expand',reportWithdrawn:true},true))return;
    return await memoryWithOriginalAvailability(this.store,await this.memories.get(parsed.id));
  }
  async memoryPage(args:MemoryPageArgs={},ownerArchive=false){
    this.assertOpen();
    return this.memoryPageAsync(args,ownerArchive);
  }
  async memoryAsync(ref:string,scope:Range={},ownerArchive=false,exposure:MemoryExposure={policy:defaultEvidenceExposurePolicy,operation:'expand'}):Promise<Memory|undefined>{
    this.assertOpen();
    const parsed=parseEvidenceRef(ref);if(parsed?.kind!=='memory')return;
    if(!await this.memoryDetailVisible(parsed.id,scope,ownerArchive,exposure,exposure.operation==='memory'))return;
    return await memoryWithOriginalAvailability(this.store,memorySchema.parse(await this.memories.get(parsed.id)));
  }
  async memoryPageAsync(args:MemoryPageArgs={},ownerArchive=false,exposure:MemoryExposure={policy:defaultEvidenceExposurePolicy,operation:'discover'}){
    this.assertOpen();
    const page=ownerArchive
      ?await this.ownerMemoryPage(args)
      :await this.agentMemoryPage(args,exposure);
    if(args.level!=='detail')return page;
    const availability=exposure[workbenchDiscovery]?await memoryOriginalAvailabilityBatch(this.store,
      page.items.flatMap(item=>'evidence' in item?item.evidence.map(proof=>proof.id):[])):undefined;
    const items:Memory[]=[];
    for(const metadata of page.items){
      try{
        const card=ownerArchive||!('evidence' in metadata)?await this.memories.get(metadata.id):metadata;
        items.push(await memoryWithOriginalAvailability(this.store,card,availability));
      }catch(error){if(!(error instanceof StoreError&&error.statusCode===404))throw error;}
    }
    const present=await this.memoryListStillPresent(items,ownerArchive||exposure[ownerChatMemory]===true);
    const pageTotal='total' in page&&typeof page.total==='number'?page.total:undefined;
    const total=pageTotal===undefined?undefined:Math.max(0,pageTotal-(page.items.length-present.length));
    return {...page,items:present,...(total===undefined?{}:{total})};
  }
  async ownerChatMemoryPage(args:MemoryPageArgs={}){
    return await this.memoryPageAsync(args,false,{policy:defaultEvidenceExposurePolicy,operation:'discover',[ownerChatMemory]:true});
  }
  /** Context owns the scan budget. Yield even an empty catalog page so it
   * can charge filtered candidates and size the prefix before another read. */
  async contextMemoryPage(args:Range&{query?:string}){
    return this.memoryPageAsync({...args,...contextMemoryFilter,level:'detail'},false,contextDiscovery);
  }
  private async contextMemoryFence(){
    this.assertOpen();
    const [results,excluded]=await projectionFence(this.store.db,[MEMORY_RESULTS_REVISION]);
    if(!results||!excluded)throw new StoreError('Memory revision unavailable',409);
    return {results,authority:JSON.stringify([excluded,this.authorityEpoch(),this.store.invalidation.authorityVersion()])};
  }
  async contextMemoryRevision(scope:Range&{query?:string}):Promise<ContextMemoryRevision>{
    const fence=await this.contextMemoryFence(),startedAt=Date.now();
    const expiresAt=await this.memories.nextTimedVisibilityBoundary(new Date(startedAt).toISOString(),{...scope,...contextMemoryFilter});
    return {...fence,startedAt,expiresAt};
  }
  /** Reauthorize the delivered prefix independently of discovery. A catalog
   * change can also affect ordering or continuation outside these IDs. */
  async contextMemoriesCurrent(items:Memory[],scope:Range&{query?:string},revision:ContextMemoryRevision){
    this.assertOpen();
    return this.withReadMetadata(async()=>{
      const candidates=await this.memoryCatalogCandidates(items,scope,false);
      if(candidates.length!==items.length)return false;
      const ids=items.map(card=>card.id),links=await this.memoryDependencyIds(ids),batch=memoryLineageBatch();
      for(const card of candidates){
        if(!await this.memoryPageCardVisible(card,links.get(card.id),scope,contextDiscovery,batch))return false;
      }
      const present=await this.memoryListStillPresent(candidates,false);
      if(present.length!==items.length)return false;
      // Read current validity after all presence and policy checks. Match the
      // entire authorized detail, including its version and fingerprint.
      const latest=await this.memories.getMany(ids,{...scope,...contextMemoryFilter});
      if(!items.every(card=>isDeepStrictEqual(card,latest.get(card.id))))return false;
      const current=await this.contextMemoryFence();
      if(current.authority!==revision.authority)return false;
      if(current.results!==revision.results){
        // Prove the entire catalog delta misses the query, including cards
        // preceding the pins and the lookahead, without another catalog page.
        if(!await this.memories.changesOutsideSearch(revision.results,current.results,scope.query,scope.deviceId)||
          !isDeepStrictEqual(current,await this.contextMemoryFence()))return false;
      }
      const now=Date.now();
      return now>=revision.startedAt&&now<revision.expiresAt;
    },true);
  }
  async assertMemoryReadable(cards:readonly Memory[],policy?:EvidenceExposurePolicy){
    this.assertOpen();
    await this.assertMemoryDisclosure(cards,policy);
  }
  /** The topic directory intersects three independent reads: live expansion,
   * strict Memory disclosure, and (for navigation) owner archive membership.
   * Authority is rechecked on each invocation. */
  async topicInputs(groups:readonly string[][],scope?:Range):Promise<ReadonlyMap<string,Memory>>{
    this.assertOpen();
    const result=new Map<string,Memory>();
    if(!groups.length)return result;
    // An omitted scope is a direct host read. An empty scope still needs the
    // archive's current validity window and exactly one original for each link.
    const cards=await this.memories.getMany(groups.flat(),{...scope,status:'published',excludeWithdrawn:true,includeHistory:scope===undefined});
    const eligible=groups.filter(group=>group.every(id=>{
      const card=cards.get(id);
      return card?.status==='published'&&!card.supersededBy;
    }));
    const revoked=await this.memorySourceRevokedIds([...new Set(eligible.flat())]);
    const ids=[...new Set(eligible.filter(group=>group.every(id=>!revoked.has(id))).flat())];
    if(!ids.length)return result;
    return await this.withReadMetadata(async ()=>{
      const links=await this.memoryDependencyIds(ids);
      const originals=[...new Set([...links.values()].flat())];
      const batch=await this.prepareMemoryLineageBatch(ids.map(id=>cards.get(id)!),originals,{});
      // Scoped archive membership must not borrow the unscoped live view.
      const views=scope&&EvidenceReader.isEmptyRange(scope)?batch.batchViews:undefined;
      const membership=scope&&await this.memoryOriginalsInScope(originals,scope,true,views);
      const policy=defaultEvidenceExposurePolicy;
      for(const id of ids){
        const card=cards.get(id)!,dependencies=links.get(id);
        if(!dependencies?.length||membership&&!dependencies.every(id=>membership.get(id)===1))continue;
        const lineage=await this.memoryLineage(card,dependencies);
        try{
          if(!await this.memoryLineageVisible(card,lineage,{},false,{policy,operation:'expand'},false,batch)||
             !await this.memoryLineageVisible(card,lineage,{},false,{policy,operation:'memory'},true,batch))continue;
          // Expansion normally returns the canonical proof unchanged. A
          // release projection must never pass as the original pinned body.
          if(card.evidence.some(e=>e.originalAvailable===false||batch.receipts.has(e.id))&&
            !isDeepStrictEqual(card,await memoryWithOriginalAvailability(this.store,card)))continue;
          result.set(id,card);
        }catch(error){if(!(error instanceof StoreError&&[404,409].includes(error.statusCode)))throw error;}
      }
      return result;
    });
  }

  /** Each batch belongs to one visibility pass and one scope. Only cited
   * anchors need bodies, while the remaining links need scoped metadata. */
  private async prepareMemoryLineageBatch(cards:readonly Memory[],dependencies:string[],scope:Range,batch=memoryLineageBatch()){
    const anchors=[...new Set(cards.flatMap(card=>card.evidenceIds))];
    const proofs=await this.memories.lineageEvidence(anchors,dependencies);
    const ids=new Set([...dependencies,...anchors]);
    for(const card of cards)for(const reference of card.evidence)ids.add(reference.id);
    const receipts=new Set((await this.store.db.all('SELECT id FROM memory_provider_evidence_revocations WHERE id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))',[JSON.stringify([...ids])])).map(row=>String(row.id)));
    const captures=new Map((await scopeRecords(this.store,dependencies)).map(record=>[record.id,record]));
    const batchViews:EvidenceBatchViews={
      parts:proofs.parts,captures,scoped:new Map(),heads:new Map(),sourceKinds:new Map(),membersAllowed:new Map(),
      nonFiles:await this.files?.nonFileEvidenceIds([...ids]),
      currentMaterials:await this.materials?.currentEvidenceIds(proofs.parts.materials.map(m=>m.id)),
    };
    // Keep scopeRecord's precedence over Material and file representations.
    // The archive still counts *all* representations to reject ambiguity.
    const metadata=new Map(captures);
    const refs=dependencies.filter(id=>!captures.has(id)).map(id=>formatEvidenceRef('capture',id));
    for(const record of await this.readEvidence(refs,scope,false,batchViews,'metadata')){
      if(!metadata.has(record.id))metadata.set(record.id,record);
    }
    return {...batch,batchViews,proofs,metadata,receipts,current:proofs.current,ancestors:proofs.ancestors,
      allowed:new Map<CaptureRecord,Map<EvidenceOperation,boolean>>(),fingerprints:new Map<CaptureRecord,string>()};
  }

  private async hasMaterialSource(record:CaptureRecord,scope:Range,authored:ReadonlySet<string>){
    if(authored.has(record.id)||await this.sourceItemMaterial(record,scope)||record.provenance?.document?.coding)return true;
    const sourceId=record.provenance?.sourceId;
    return Boolean(sourceId&&record.source!=='screen'&&record.source!=='ui_page'&&await this.store.db.get("SELECT 1 FROM sources WHERE id=$1 AND (config_json#>>'{id}') IS NOT NULL",[sourceId]));
  }
  private async memoryBatch(materials:readonly MaterialRecord[]):Promise<EvidenceBatchViews>{
    const bounded=materials.filter(material=>material.memberCount<=200);
    const scoped=await this.materials!.memberPages(bounded);
    const ids=new Set<string>();
    for(const members of scoped.values())for(const member of members){
      const id=member.kind==='capture'&&evidenceRefId(member.ref,'capture');
      if(id)ids.add(id);
    }
    return {scoped,heads:new Map(),membersAllowed:new Map(),memoryRoutes:new Map(),
      nonFiles:ids.size?await this.files?.nonFileEvidenceIds([...ids]):undefined};
  }
  async materialsAllowedForMemory(requests:readonly MemoryMaterialRequest[],policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy){
    if(!this.materials)return false;
    return this.materials.withReadMetadata(async()=>{
      const selected:MaterialRecord[]=[];
      for(const {ref} of requests){
        const material=await this.materials!.get(ref);
        if(!material||(await this.materials!.get(material.id))?.ref!==material.ref)return false;
        selected.push(material);
      }
      const batch=await this.memoryBatch(selected);
      for(const [i,{required}] of requests.entries()){
        if(!await this.materialExposure(selected[i],'memory',policy,required,false,undefined,false,false,batch))return false;
      }
      return true;
    });
  }
  async materialAllowedForMemory(ref:string,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,required?:readonly string[],selectionReady?:boolean){
    return await this.materials?.withReadMetadata(async ()=>{
      const material=await this.materials!.get(ref);
      return Boolean(material&&(await this.materials!.get(material.id))?.ref===material.ref&&await this.materialExposure(material,'memory',policy,required,false,selectionReady));
    })??false;
  }
  async materialPlanAllowed(id:string,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy){
    const material=await this.materials?.get(id);
    return Boolean(material&&await this.materialExposure(material,'memory',policy,undefined,true));
  }
  async materialSourcesCurrent(selections:readonly MaterialSelection[]){
    return this.materials?materialSourcesCurrent(this.store,this.materials,selections,this.sourcePipelines):selections.map(()=>false);
  }
  async materialSourceCurrent(pin:MaterialSourcePin,id:string){
    return Boolean(this.materials&&await materialSourceCurrent(this.store,this.materials,pin,id,this.sourcePipelines));
  }
  async memoryPlanSelection(scope:Range,bindings:readonly MemoryRecipeBinding[],policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,evidenceIds?:readonly string[],maximum=20000){
    const manualPlans:ManualMemoryInputPlanRequest[]=[],raw=new Set<string>(),unavailable:string[]=[],materialOriginals=new Set<string>();
    const admission=rangeCaptureAdmission(this.store);
    const addMaterial=async (material:MaterialRecord,allowList?:string[])=>{
      const scoped=await this.scopedMaterial(material.ref,scope);
      if(!scoped||!await this.materialPlanAllowed(material.id,policy)){unavailable.push(material.ref);return;}
      if(!evidenceIds&&!await admission.material(scoped.members))return;
      const sourcePin=await materialSourcePin(this.store,this.materials!,material,this.sourcePipelines);
      for(const strategy of bindings){
        const required=[...(strategy.requires??(allowList?await this.materials!.requirementsForEvidence(material.ref,allowList):await this.sourcePipelines?.memoryWork.sourceRequirements(material.ref))??['material'])];
        manualPlans.push({materialId:material.id,selectedRef:material.ref,sourcePin,strategy,required,...(allowList?{evidenceAllowList:allowList}:{})});
      }
      const original=await this.authoredMaterialOriginal(material);
      if(original)materialOriginals.add(original.id);
      if(manualPlans.length>2000||manualPlans.length+raw.size>maximum)throw new StoreError('Choose a smaller range or fewer recipes for memory extraction',413);
    };
    if(evidenceIds){
      const selected=new Map<string,{material:MaterialRecord;ids:string[]}>();
      for(const id of new Set(evidenceIds)){
        const record=(await this.memories.readEvidence([id]))[0];
        if(!record||!withinEvidenceScope(record,scope)||!await this.memories.isCurrentEvidence(id))throw new StoreError('Selected evidence is missing or outside the selected range',409);
        const anchor=this.materials&&await this.store.db.get("SELECT item_id AS material_id FROM material_state WHERE id=$1 AND kind='material_evidence'",[`me:${id}`]);
        const material=anchor?await this.materials!.get(String(anchor.material_id)):undefined;
        if(material){const entry=selected.get(material.id)??{material,ids:[]};entry.ids.push(id);selected.set(material.id,entry);}
        else raw.add(id);
      }
      for(const {material,ids} of selected.values())await addMaterial(material,ids);
      for(const id of materialOriginals)raw.delete(id);
    }else{
      let cursor:string|undefined;
      do{const page=await this.materialCatalog({...scope,cursor,limit:100});for(const material of page.items)await addMaterial(material);cursor=page.nextCursor??undefined;}while(cursor);
      do{const page=await this.store.list({...scope,cursor,limit:200});
        for(const record of page.items){
          if(await this.hasMaterialSource(record,scope,materialOriginals))continue;
          if(bindings.every(binding=>binding.requires!==undefined)||record.ocr?.status==='pending'||record.ocr?.status==='failed')continue;
          if(record.ocrText.length&&await this.memories.isCurrentEvidence(record.id)&&record.provenance?.layer!=='reference'&&record.provenance?.document?.fileIndex?.coverage!=='lightweight'&&
            await this.captureExposure(record,'memory',policy,'capture')&&await admission.capture(record))raw.add(record.id);
          if(manualPlans.length+raw.size>maximum)throw new StoreError('Choose a smaller range or fewer recipes for memory extraction',413);
        }
        cursor=page.nextCursor??undefined;
      }while(cursor);
    }
    return {manualPlans,evidenceIds:[...raw],unavailable};
  }
  async memorySelection(scope:Range={},maximum=20000,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,requirements:readonly (readonly string[]|undefined)[]=[undefined]){
    const ids=new Set<string>(),waiting:string[]=[],unavailable:string[]=[],materialOriginals=new Set<string>();
    const admission=rangeCaptureAdmission(this.store);
    const add=async (id:string)=>{const record=(await this.memories.readEvidence([id]))[0];
      if(record&&withinEvidenceScope(record,scope)&&await this.memories.isCurrentEvidence(id)&&record.ocrText.length&&record.provenance?.layer!=='reference'&&record.provenance?.document?.fileIndex?.coverage!=='lightweight')ids.add(id);
      if(ids.size>maximum)throw new StoreError('Choose a smaller range or fewer recipes for memory extraction',413);
    };
    let cursor:string|undefined;
    do{const page=await this.materialCatalog({...scope,cursor,limit:100});
      for(const material of page.items){
        const selections=await asyncMap(requirements,async required=>({required,input:required?await this.materials!.input(material.ref,required):undefined}));
        if(await asyncSome(selections,async ({required})=>!await this.materialAllowedForMemory(material.ref,policy,required))){
          const pending=selections.some(({required,input})=>required?input?.dependencies.some(d=>d.state==='pending'):material.coverage.state!=='complete');
          (pending?waiting:unavailable).push(material.ref);continue;
        }
        const scoped=await this.scopedMaterial(material.ref,scope);
        if(!scoped||!await admission.material(scoped.members))continue;
        const original=await this.authoredMaterialOriginal(material);
        if(original)materialOriginals.add(original.id);
        const anchors=[...new Set(await asyncFlatMap(selections,async ({input})=>input?.evidenceIds??await this.materials!.evidenceIds(material.ref)))];
        if(anchors.length){for(const id of anchors)await add(id);continue;}
        for(const member of scoped.members){const id=evidenceRefId(member.ref,'capture');if(id)await add(id);}
      }
      cursor=page.nextCursor??undefined;
    }while(cursor);
    cursor=undefined;
    do{const page=await this.store.list({...scope,cursor,limit:200});
      for(const record of page.items){
        if(await this.hasMaterialSource(record,scope,materialOriginals))continue;
        if(requirements.some(required=>required!==undefined)){unavailable.push(record.id);continue;}
        if(record.ocr?.status==='pending'){waiting.push(record.id);continue;}
        if(record.ocr?.status==='failed'){unavailable.push(record.id);continue;}
        if(await this.captureExposure(record,'memory',policy,'capture')&&await admission.capture(record))await add(record.id);
      }
      cursor=page.nextCursor??undefined;
    }while(cursor);
    return {evidenceIds:[...ids],waiting,unavailable};
  }

  /** The release receipt is written before the original disappears and names
   * the exact affected fingerprints. It also survives portable restore. */
  private async withdrawnMemoryIds(ids:readonly string[]){
    if(!ids.length)return new Set<string>();
    return new Set((await this.store.db.all(`SELECT m.id FROM jsonb_array_elements_text($1::jsonb) wanted JOIN memories m ON m.id=wanted.value
      WHERE EXISTS(SELECT 1 FROM evidence_links d JOIN memory_provider_evidence_revocations r ON r.id=d.target_id
        WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=m.id AND r.json#>>ARRAY['releasedOriginal','memoryFingerprints',m.id]=m.fingerprint)`,[JSON.stringify(ids)])).map(row=>String(row.id)));
  }
  async hasWithdrawnMemory(ids:readonly string[]){return (await this.withdrawnMemoryIds(ids)).size>0;}
  private async memoryDependencyIds(ids:readonly string[]){
    const result=new Map<string,string[]>();
    if(!ids.length)return result;
    for(const row of await this.store.db.all("SELECT owner_id AS memory_id,target_id AS evidence_id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence' AND owner_id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))",[JSON.stringify(ids)])){
      const id=String(row.memory_id),dependencies=result.get(id)??[];
      dependencies.push(String(row.evidence_id));result.set(id,dependencies);
    }
    return result;
  }
  private async memorySourceRevokedIds(ids:readonly string[]){
    if(!ids.length)return new Set<string>();
    // A source's saved grant is itself a write-time mark. Archive reads stay
    // available to the owner when a source is paused.
    return new Set((await this.store.db.all(`SELECT DISTINCT d.owner_id AS memory_id FROM jsonb_array_elements_text($1::jsonb) wanted
      JOIN evidence_links d ON d.owner_type='memory' AND d.owner_id=wanted.value AND d.target_type IN ('item','capture') AND d.role='evidence'
      LEFT JOIN item_chunks chunk ON chunk.id=d.target_id
      LEFT JOIN items c ON c.id=coalesce(chunk.item_id,d.target_id) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
      ${this.materials?"LEFT JOIN material_state e ON e.id='me:'||d.target_id AND e.kind='material_evidence' LEFT JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'":''}
      JOIN sources s ON (s.id=(c.payload_json#>>'{provenance,sourceId}') ${this.materials?'OR s.id=h.content_text':''}) AND (s.config_json#>>'{id}') IS NOT NULL
      WHERE (NOT s.enabled OR s.excluded
        OR ((s.config_json#>>'{retention}')='reference' AND coalesce((c.payload_json#>>'{provenance,layer}'),'')!='reference'))`,[JSON.stringify(ids)])).map(row=>String(row.memory_id)));
  }
  private async memoryOriginalsInScope(ids:readonly string[],scope:Range,ownerArchive:boolean,batchViews?:EvidenceBatchViews,cache?:Map<string,number>){
    const counts=new Map<string,number>(),missing:string[]=[];
    for(const id of new Set(ids)){
      const cached=cache?.get(id);
      if(cached!==undefined){if(cached>0)counts.set(id,cached);}
      else missing.push(id);
    }
    if(missing.length){
      const fetched=new Map<string,number>();
      const refs=missing.map(id=>formatEvidenceRef('capture',id));
      for(const record of await this.readEvidence(refs,scope,ownerArchive,batchViews??{scoped:new Map(),heads:new Map()},'membership'))fetched.set(record.id,(fetched.get(record.id)??0)+1);
      for(const id of missing){
        const value=fetched.get(id)??0;
        if(value>0)counts.set(id,value);
        cache?.set(id,value);
      }
    }
    return counts;
  }
  private ownerTotal?:{key:string;total:number};
  private async ownerMemoryPage(args:MemoryPageArgs){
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
    const scan=async ()=>{
      const members=category==='people'||category==='matters'||category==='preference'
        ?(await this.memoryCategoryMembers?.()??{personIds:new Set<string>(),matterEvidenceIds:new Set<string>()})
        :undefined;
      if(category==='people'&&members!.personIds.size===0||category==='matters'&&members!.matterEvidenceIds.size===0)return empty();
      const batchViews={scoped:new Map<string,MaterialMember[]|undefined>(),heads:new Map<string,CaptureRecord|undefined>()};
      const originalsCache=new Map<string,number>();
      const declarationCache={sources:new Map<string,boolean>(),intact:new Map<string,boolean>()};
      const items:MemoryListItem[]=[];
      let lastCursor:string|null=null,matched=0,hasMore=false;
      const consume=async (entries:{item:MemoryListItem;cursor:string}[])=>{
        const cursorById=new Map(entries.map(entry=>[entry.item.id,entry.cursor]));
        const visible=await this.ownerMemoryListVisible(entries.map(entry=>entry.item),args,batchViews,originalsCache,category,members,declarationCache);
        for(const item of visible){
          if(matched>=offset&&items.length<limit){items.push(item);lastCursor=cursorById.get(item.id)??null;}
          else if(matched>=offset+limit)hasMore=true;
          matched++;
        }
      };
      const first=await this.memories.page({...queryArgs,level:'overview',limit:Math.min(200,offset+limit+1)});
      const visible=await this.ownerMemoryListVisible(first.items,args,batchViews,originalsCache,category,members,declarationCache);
      for(const item of visible){
        if(matched>=offset&&items.length<limit)items.push(item);
        else if(matched>=offset+limit)hasMore=true;
        matched++;
      }
      if(!hasMore&&first.nextCursor){
        for await(const chunk of this.memories.iterateOverview({...queryArgs,cursor:first.nextCursor},200)){
          await consume(chunk);
          if(hasMore)break;
        }
      }
      const last=items.at(-1);
      const nextCursor=hasMore&&last?(lastCursor??await this.memories.cursorFor(last.id)):null;
      if(!needTotal)return {items,nextCursor};
      if(!hasMore)return {items,nextCursor:null,total:matched};
      // A page with category membership or a private transaction snapshot
      // cannot share a total with another owner read.
      const cacheable=!category&&!this.store.db.inTransaction;
      const totalKey=async()=>JSON.stringify([queryArgs,this.authorityEpoch(),await projectionFence(this.store.db,
        [LIBRARY_REVISION,MEMORY_RESULTS_REVISION,CONNECTIONS_REVISION,IDEAS_BASE_REVISION])]);
      const key=cacheable?await totalKey():undefined;
      if(key&&this.ownerTotal?.key===key)return {items,nextCursor,total:this.ownerTotal.total};
      const total=await this.ownerMemoryTotal(args,queryArgs,batchViews,originalsCache,category,members,declarationCache);
      if(key&&key===await totalKey())this.ownerTotal={key,total};
      return {items,nextCursor,total};
    };
    return this.materials?await this.materials.withReadMetadata(scan):await scan();
  }
  private async ownerMemoryTotal(
    args:MemoryPageArgs,
    queryArgs:NonNullable<Parameters<MemoryStore['page']>[0]>,
    batchViews:EvidenceBatchViews,
    originalsCache:Map<string,number>,
    category:MemoryCategoryFilter|undefined,
    members:{personIds:ReadonlySet<string>;matterEvidenceIds:ReadonlySet<string>}|undefined,
    declarationCache:{sources:Map<string,boolean>;intact:Map<string,boolean>},
  ):Promise<number>{
    let total=0;
    for await(const chunk of this.memories.iterateVisibilityMeta(queryArgs,500)){
      const ids=chunk.map(row=>row.id),dependencies=await this.memoryDependencyIds(ids);
      const originals=await this.memoryOriginalsInScope([...dependencies.values()].flat(),args,true,batchViews,originalsCache);
      for(const row of chunk){
        const lineage=dependencies.get(row.id);
        if(!lineage?.length||!lineage.every(id=>originals.get(id)===1))continue;
        if(!await this.memoryDeclarationsCurrent(JSON.parse(row.evidence) as Memory['evidence'],declarationCache))continue;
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
    return total;
  }
  private async memoryCatalogPage(args:MemoryPageArgs,ownerArchive:boolean,visibility:'available'|'withdrawn'='available'){
    const id=args.id===undefined?undefined:evidenceRefId(args.id,'memory');
    if(args.id!==undefined&&!id)return {items:[],nextCursor:null};
    const withdrawnOnly=visibility==='withdrawn';
    const page=await this.memories.page({...args,id,excludeWithdrawn:!withdrawnOnly,includeTotal:false,level:'overview'});
    const items=await this.memoryCatalogCandidates(page.items,args,ownerArchive,withdrawnOnly);
    return {...page,items:!withdrawnOnly&&args.level==='detail'?await asyncMap(items,async value=>await memoryWithOriginalAvailability(this.store,await this.memories.get(value.id))):items};
  }
  private async memoryCatalogCandidates<T extends {id:string}>(cards:T[],args:Range,ownerArchive:boolean,withdrawnOnly=false){
    const ids=cards.map(value=>value.id);
    const withdrawn=await this.withdrawnMemoryIds(ids);
    const revoked=ownerArchive?new Set<string>():await this.memorySourceRevokedIds(ids);
    const candidates=cards.filter(value=>withdrawn.has(value.id)===withdrawnOnly&&!revoked.has(value.id));
    // Every dependency must remain in scope, including filters not indexed by MemoryStore.
    const scoped=['deviceId','source','sourceId','appId','collection','projectKey','repositoryKey','provider','sessionId','after','before','ocrStatus'].some(key=>args[key as keyof Range]!==undefined);
    let items=candidates;
    if(scoped){
      const dependencies=await this.memoryDependencyIds(candidates.map(value=>value.id));
      const originals=await this.memoryOriginalsInScope([...dependencies.values()].flat(),args,ownerArchive);
      items=await asyncFilter(candidates,async value=>{
        const originalsOfMemory=dependencies.get(value.id);
        return originalsOfMemory?.length&&await asyncEvery(originalsOfMemory,async id=>originals.has(id)||withdrawnOnly&&await (async ()=>{
          const release=await releasedMemoryOriginal(this.store,id);
          return release?.memoryFingerprints[value.id]===(await this.memories.get(value.id)).fingerprint&&release!==undefined&&withinEvidenceScope(release.record,args);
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
  private async memoryLineage(card:Memory,dependencyIds?:string[]){
    dependencyIds??=(await this.store.db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence' AND owner_id=$1",[card.id])).map(row=>String(row.evidence_id));
    return {dependencyIds,evidenceIds:card.evidenceIds,evidence:card.evidence.map(value=>({id:value.id,contentHash:value.contentHash,attributionContext:value.attributionContext})),scopeRefs:card.scopeRefs};
  }
  private async memoryDetailVisible(id:string,scope:Range,ownerArchive:boolean,exposure:MemoryExposure,strictProof:boolean){
    const args={...scope,query:undefined,cursor:undefined,id:formatEvidenceRef('memory',id),includeStale:true,includeHistory:true,level:'overview' as const,limit:1};
    const available=(await this.memoryCatalogPage(args,ownerArchive||exposure[ownerChatMemory]===true)).items.length>0;
    if(!available){
      // A release receipt can only produce a scoped Gone error.
      if(!ownerArchive&&!exposure.reportWithdrawn)return false;
      if(!(await this.memoryCatalogPage(args,ownerArchive,'withdrawn')).items.length)return false;
    }
    if(!ownerArchive){
      const card=await this.memories.get(id);
      if(!await this.memoryLineageVisible(card,await this.memoryLineage(card),scope,false,exposure,strictProof))return false;
    }
    if(!available)throw new MemoryOriginalWithdrawn();
    return true;
  }
  /** One visibility rule for live cards and integration admission.
   * An ancestor is a revocation dependency, not a grant to read its raw body.
   * Only the exact current evidence cited by this card can cover that ancestor. */
  private async memoryLineageVisible(card:Memory,lineage:Awaited<ReturnType<EvidenceReader['memoryLineage']>>,scope:Range,ownerArchive:boolean,exposure:MemoryExposure,strictProof=true,batch?:MemoryLineageBatch){
    const memoryId=card.id,materialAccess=batch?.materialAccess??new Map<string,boolean>();
    const ids=[...new Set(lineage.dependencyIds)];if(!ids.length)return false;
    if(!this.memoryCodingScopeMatches(scope,lineage.scopeRefs))return false;
    const retained=async (id:string,representation?:EvidenceRepresentation)=>{
      const release=await releasedMemoryOriginal(this.store,id);if(!release||release.memoryFingerprints[memoryId]!==card.fingerprint||!withinEvidenceScope(release.record,scope))return false;
      if(!ownerArchive&&release.restoredArchive)return false;
      if(!ownerArchive&&(card.status!=='published'||Boolean(card.supersededBy)))return false;
      const sourceId=release.record.provenance?.sourceId??undefined,source=sourceId?await this.store.db.get("SELECT kind FROM sources WHERE id=$1 AND (config_json#>>'{id}') IS NOT NULL",[sourceId]):undefined;
      if(release.sourceRegistered&&(!source||source.kind!==release.sourceKind))return false;
      if(!ownerArchive){
        const externalId=release.record.provenance?.externalId,head=sourceId&&externalId?await this.store.db.get("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_head' AND item_id=$1 AND revision=$2",[sourceId,externalId]):undefined;
        if(head&&!release.identity.origins.includes(String(head.capture_id)))return false;
        if(release.file){let fileSource;try{fileSource=await this.sources.getSource(release.file.sourceId);}catch(error){if(!isAbsentSource(error))throw error;return false;}if(!fileSource.enabled||fileSource.retention==='reference')return false;}
      }
      return ownerArchive||await this.exposureAllows({sourceKind:source?String(source.kind):release.sourceKind,sourceId,deviceId:release.record.deviceId,representation:representation??release.representation,operation:exposure.operation,phase:release.phase},exposure.policy);
    };
    if(!await this.memoryDeclarationsCurrent(card.evidence,batch?.declarations))return false;
    if(ownerArchive)return await asyncEvery(ids,async id=>(await this.readEvidence([formatEvidenceRef('capture',id)],scope,true)).length===1||await retained(id));
    const allowPausedSource=exposure[ownerChatMemory]===true&&(batch?.paused??await this.memorySourceRevokedIds([memoryId])).has(memoryId);
    // A derived identity hypothesis cannot survive a correction or borrow
    // owner chat's retained-card exception for a revoked source.
    if(card.admission.layer==='observation'&&card.admission.attribution==='inferred'&&(allowPausedSource||card.supersededBy))return false;
    const readableFile=async (id:string)=>allowPausedSource?await this.files?.retainedMemoryFile(id):await this.files?.readableFile(id);
    const currentEvidence=async (id:string)=>{
      const current=batch?.current.get(id)??await this.memories.isCurrentEvidence(id);
      batch?.current.set(id,current);
      if(current||!allowPausedSource)return current;
      if(await readableFile(id))return true;
      // Manual owner chat may present the verified Memory. Its retained
      // non-file original must still be the registered source's live head.
      // Direct evidence delivery keeps its separate current-read check.
      return Boolean(await this.store.db.get(`SELECT FROM items i JOIN sources s ON s.id=i.source_id
        WHERE i.id=$1 AND i.capture_source<>'file' AND i.canonical_item_id IS NULL
          AND (NOT s.enabled OR s.config_json->>'retention'='reference')
          AND ${historicalCaptureSql(this.store.db,true)} AND ${sourceCaptureCurrentSql('i.id')}`,[id]));
    };
    const captureAllowed=async (record:CaptureRecord,operation=exposure.operation,metadataOnly=false)=>{
      if(!batch?.allowed||metadataOnly)return await this.captureExposure(record,operation,exposure.policy,'capture',metadataOnly,materialAccess,allowPausedSource,
        batch?.batchViews.workbenchMembers?batch.batchViews:undefined);
      let checks=batch.allowed.get(record);
      if(!checks)batch.allowed.set(record,checks=new Map());
      if(!checks.has(operation)){
        if(batch.directCaptures){
          // This window proved both representations are direct non-file captures.
          const p=record.provenance;
          if(p?.sourceId&&p.externalId&&batch.directCaptures.tombstoned(p.sourceId,p.externalId))return false;
          checks.set(operation,await this.capturePolicy(record,operation,exposure.policy,'capture',batch.batchViews));
        }else checks.set(operation,await this.captureExposure(record,operation,exposure.policy,'capture',false,materialAccess,allowPausedSource,batch.batchViews));
      }
      return checks.get(operation)!;
    };
    const proofs=batch?.proofs;
    let anchors:Awaited<ReturnType<MemoryStore['readEvidenceIfCurrent']>>;
    if(allowPausedSource)anchors=await this.readEvidence(lineage.evidenceIds.map(id=>formatEvidenceRef('capture',id)),scope,true);
    else if(proofs&&!lineage.evidenceIds.some(id=>proofs.ambiguous.has(id))){
      // A missing record may have a release receipt. A returned stale record
      // must be rejected, exactly as in readEvidenceIfCurrent.
      if(lineage.evidenceIds.some(id=>proofs.current.get(id)===false))return false;
      anchors=lineage.evidenceIds.flatMap(id=>proofs.byId.get(id)??[]);
    }else anchors=await this.memories.readEvidenceIfCurrent(lineage.evidenceIds);
    if(!anchors||await asyncSome(lineage.evidenceIds,async id=>!anchors.some(anchor=>anchor.id===id)&&!await retained(id))||anchors.some(anchor=>anchor.privacy.excluded))return false;
    // Archive cards decorate a block with its source heading and timing.
    // Verify the original signed-off block, while retaining the scoped card
    // for the separate exposure and currentness checks below.
    const formal=allowPausedSource?anchors.filter(anchor=>anchor.provenance?.uri?.startsWith('material:')):[];
    const canonical=formal.length?await this.memories.readEvidence(formal.map(record=>record.id)):[];
    if(await asyncSome(lineage.evidence,async proof=>{
      const anchor=anchors.find(value=>value.id===proof.id);
      if(!anchor)return !await retained(proof.id);
      if(formal.includes(anchor)){
        const record=canonical.find(value=>value.id===proof.id);
        return !record||record.ocrText!==anchor.ocrText||!memoryEvidenceProofMatches(record,proof,batch?.fingerprints);
      }
      return (strictProof||allowPausedSource||anchor.provenance?.uri?.startsWith('material:'))&&!memoryEvidenceProofMatches(anchor,proof,batch?.fingerprints);
    }))return false;
    const materialAncestors=new Set<string>();
    // A direct window has no indirect dependencies to cover with a Material receipt.
    if(!batch?.directCaptures)for(const id of lineage.evidenceIds){
      if(batch?.receipts&&!batch.receipts.has(id))continue;
      const release=await releasedMemoryOriginal(this.store,id);
      if(release?.materialId)for(const original of release.identity.origins)materialAncestors.add(original);
    }
    for(const anchor of anchors){
      if(allowPausedSource&&!await currentEvidence(anchor.id)||!await captureAllowed(anchor))return false;
      // readEvidenceIfCurrent checked this exact canonical record already.
      if(!allowPausedSource)batch?.current.set(anchor.id,true);
      if(anchor.provenance?.uri?.startsWith('material:')){
        const parents=batch?.ancestors.get(anchor.id)??await this.memories.dependencyIds(anchor.id);
        batch?.ancestors.set(anchor.id,parents);
        for(const id of parents)materialAncestors.add(id);
      }
    }
    const direct=new Set(lineage.evidenceIds);
    for(const id of ids){
      // Raw lineage checks do not load the archived JSON/text/image payload.
      const record=batch?.metadata&&!allowPausedSource?batch.metadata.get(id):await scopeRecord(this.store,id)??(await this.readEvidence([formatEvidenceRef('capture',id)],scope,allowPausedSource,allowPausedSource?undefined:batch?.batchViews,'metadata'))[0];
      if(!record){if(await retained(id,!direct.has(id)&&materialAncestors.has(id)?'material':undefined))continue;return false;}
      if(record.privacy.excluded||!withinEvidenceScope(record,scope)||!await currentEvidence(id))return false;
      if(!batch?.batchViews.nonFiles?.has(id)&&!await fileAttachmentAvailable(this.store,id,true))return false;
      const p=record.provenance;
      if(!batch?.directCaptures&&await this.isSourceTombstoned(p?.sourceId,p?.externalId)&&!await readableFile(id))return false;
      if(direct.has(id)||!materialAncestors.has(id)){
        if(!await captureAllowed(record))return false;
      }else if(record.source==='screen'||record.source==='ui_page'){
        if(!await captureAllowed(record,exposure.operation==='discover'?'expand':exposure.operation,true))return false;
      }else{
        // Source-wide policy still applies to every ancestor; raw-representation
        // denials do not revoke its separately permitted canonical Material.
        const sourceKind=p?.document?.coding?'coding-agent':await this.sourceKind(p?.sourceId,record.source,batch?.batchViews.sourceKinds);
        if(!await exposure.policy.allows({sourceKind,sourceId:p?.sourceId,deviceId:record.deviceId,representation:'material',operation:exposure.operation,phase:'complete'}))return false;
      }
    }
    return true;
  }
  private async memoryDeclarationsCurrent(evidence:Memory['evidence'],cache?:{sources:Map<string,boolean>;intact:Map<string,boolean>}){
    const pins=evidence.flatMap(value=>sourceContextPins(value.attributionContext));
    if(pins.length){
      if(cache){
        for(const pin of pins){
          const key=JSON.stringify([pin.sourceId,pin.version,pin.fingerprint]);
          let ok=cache.intact.get(key);
          if(ok===undefined){ok=await sourceContextDeclarationsIntact(this.sources.contexts,[pin]);cache.intact.set(key,ok);}
          if(!ok)return false;
        }
      }else if(!await sourceContextDeclarationsIntact(this.sources.contexts,pins))return false;
    }
    for(const reference of evidence){
      const declaration=reference.attributionContext?.sourceDeclaration;
      if(!declaration)continue;
      if(cache){
        let ok=cache.sources.get(declaration.sourceId);
        if(ok===undefined){
          try{await this.sources.getSource(declaration.sourceId);ok=true;}catch(error){if(!isAbsentSource(error))throw error;ok=false;}
          cache.sources.set(declaration.sourceId,ok);
        }
        if(!ok)return false;
      }else{
        try{await this.sources.getSource(declaration.sourceId);}catch(error){if(!isAbsentSource(error))throw error;return false;}
      }
    }
    return true;
  }
  private async ownerMemoryListVisible(items:MemoryListItem[],scope:Range,batchViews?:EvidenceBatchViews,originalsCache?:Map<string,number>,category?:MemoryCategoryFilter,members?:{personIds:ReadonlySet<string>;matterEvidenceIds:ReadonlySet<string>},declarationCache?:{sources:Map<string,boolean>;intact:Map<string,boolean>}){
    if(!items.length)return items;
    const ids=items.map(value=>value.id),dependencies=await this.memoryDependencyIds(ids);
    const originals=await this.memoryOriginalsInScope([...dependencies.values()].flat(),scope,true,batchViews,originalsCache);
    const facts=new Map((await this.store.db.all(`SELECT id,(json#>>'{evidence}') evidence,(json#>>'{evidenceIds}') evidence_ids,(json#>>'{staleReason}') stale_reason,
      (json#>>'{updatedAt}') updated_at FROM memories WHERE id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))`,[JSON.stringify(ids)])).map(row=>[String(row.id),row]));
    return await asyncFlatMap(items,async value=>{
      const lineage=dependencies.get(value.id),stored=facts.get(value.id);
      if(!lineage?.length||!stored||!lineage.every(id=>originals.get(id)===1)||!await this.memoryDeclarationsCurrent(JSON.parse(String(stored.evidence)),declarationCache))return [];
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
      return [{...value,...(stored.stale_reason?{staleReason:memorySchema.shape.staleReason.parse(stored.stale_reason)}:{}),...(stored.updated_at?{updatedAt:String(stored.updated_at)}:{})}];
    });
  }
  private memoryCodingScopeMatches(scope:Range,refs:Memory['scopeRefs']){
    return (['projectKey','repositoryKey','provider','sessionId'] as const).every(key=>!scope[key]||Boolean(refs?.length&&refs.every(ref=>ref[key]===scope[key])));
  }
  /** Host preflight/transport check. Reads only the selected card's exact proof;
   * no source route is added, no unused raw body is loaded, and no model is run. */
  private async assertMemoryDisclosure(cards:readonly Memory[],policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy){
    const check=async ()=>{
      // Topic and integration guards often receive many exact anchors from
      // one recording. Share its route check only inside this
      // pass. Every send still checks the current source and anchor proofs.
      const batch=memoryLineageBatch();
      for(const card of cards){
        if(!await this.memoryLineageVisible(await this.memories.get(card.id),await this.memoryLineage(card),{},false,{policy,operation:'memory'},true,batch))throw new StoreError('Integration Memory or its exact original proof is not readable',409);
      }
    };
    if(this.materials)await this.materials.withReadMetadata(check);
    else await check();
  }
  async currentMemoryLeadsAllowed(leads:NonNullable<QueryInput['openingMemories']>,asOf?:string,ownerChatScope?:Range){
    return await this.currentOpeningCardsAllowed(leads,openingMemoryLead,asOf,ownerChatScope);
  }
  async currentStandingIndexAllowed(entries:OpeningStandingIndexEntry[],asOf?:string,ownerChatScope?:Range){
    return await this.currentOpeningCardsAllowed(entries,openingMemoryStandingIndexEntry,asOf,ownerChatScope);
  }
  /** Recheck the exact disclosed projection and current visibility in batches
   * before model use and publication, including for saved queries. */
  private async currentOpeningCardsAllowed<T extends {id:string}>(entries:T[],project:(card:Memory)=>T|undefined,asOf?:string,ownerChatScope?:Range){
    if(!entries.length)return true;
    const ids=entries.map(entry=>entry.id);
    const cards=await this.memories.getMany(ids,{...ownerChatScope,status:'published',asOf,excludeWithdrawn:true});
    const visible=await this.memoryCatalogCandidates([...cards.values()],ownerChatScope??{},ownerChatScope!==undefined);
    if(visible.length!==cards.size)return false;
    // A privacy change can precede derived-card invalidation. Check the
    // current originals (including chunk parents) again at each boundary.
    if(await this.store.db.get(`SELECT 1 FROM jsonb_array_elements_text($1::jsonb) wanted
      JOIN evidence_links d ON d.owner_type='memory' AND d.owner_id=wanted.value AND d.target_type IN ('item','capture') AND d.role='evidence'
      LEFT JOIN item_chunks chunk ON chunk.id=d.target_id
      JOIN items c ON c.id=coalesce(chunk.item_id,d.target_id) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
      WHERE c.privacy_excluded LIMIT 1`,[JSON.stringify(ids)]))return false;
    return entries.every(entry=>{
      const memory=cards.get(entry.id);
      return memory!==undefined&&(!memory.supersededBy||Date.parse(memory.supersededAt??'')>Date.now())&&
        isDeepStrictEqual(project(memory),entry);
    });
  }
  /** Final availability check for lists assembled across asynchronous reads. */
  async memoryListStillPresent<T extends {id:string}>(items:T[],ownerArchive:boolean){
    const ids=items.map(memory=>memory.id);if(!ids.length)return items;
    const live=new Set((await this.store.db.all('SELECT id FROM memories WHERE id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))',[JSON.stringify(ids)])).map(row=>String(row.id)));
    const withdrawn=await this.withdrawnMemoryIds(ids);
    const revoked=ownerArchive?new Set<string>():await this.memorySourceRevokedIds(ids);
    return items.filter(memory=>live.has(memory.id)&&!withdrawn.has(memory.id)&&!revoked.has(memory.id));
  }
  async context(records:CaptureRecord[]){
    const fileViews=new Map<string,Awaited<ReturnType<FileStore['fileView']>>>();
    if(!records.length)return [];
    const contexts=await this.materials?.contextsForEvidence(records);
    const ids=records.map(record=>record.id);
    // Classify the page once. Formal anchors win over file aliases. A role
    // never grants access to a body or proves a revision is still current.
    const roles=new Map((this.materials||this.files?await this.store.db.all<{id:string;formal:boolean;native:boolean}>(`
      SELECT w.id,EXISTS(SELECT FROM material_state WHERE id='me:'||w.id AND kind='material_evidence') formal,
        (EXISTS(SELECT FROM file_control_state WHERE id='fv:'||w.id AND kind='file_version')
          OR EXISTS(SELECT FROM item_chunks WHERE id=w.id)) AS native
      FROM unnest($1::text[]) w(id)`,[ids]):[]).map(row=>[row.id,row]));
    const nonFiles=await this.files?.nonFileEvidenceIds(ids);
    return await asyncMap(records,async (record,index)=>{
    const role=roles.get(record.id);
    const formal=this.materials&&role?.formal,nativeFile=this.files&&role?.native;
    const chatOriginal=record.source==='message'&&record.provenance?.sourceId===moteConversationSourceId&&record.provenance.externalId===record.id;
    const current=formal?await this.materials!.isCurrentEvidence(record.id):nativeFile?await this.files!.isCurrentEvidence(record.id)||Boolean(await this.store.db.get("SELECT 1 FROM file_control_state WHERE item_id=$1 AND kind='file_head'",[record.id])):chatOriginal?await this.store.isCurrentEvidence(record.id):record.provenance?.externalId&&(await this.sources.getItem(record.provenance.sourceId,record.provenance.externalId))?.captureId===record.id;
    // The built-in organizer declares these JSON wrappers. Neither raw capture
    // prose nor a custom organizer acquires a presentation type by looking like JSON.
    let evidencePresentation:ReturnType<typeof sourceTextFormat>;
    let evidencePresentationSpans:{start:number;end:number}[]|undefined;
    const ref=formal&&record.provenance?.uri?.split('#')[0],material=ref?await this.materials!.get(ref):undefined;
    if(material&&[1,2].includes(material.schemaVersion)&&sourceItemKinds.some(kind=>material.kind==='mote.'+kind)){
      const owners=await this.store.db.all("SELECT revision AS organizer_id,(metadata_json#>>'{version}') AS version FROM pipeline_work_queue WHERE kind='mo_group' AND item_id=$1 AND current",[material.id]);
      const version=owners.length===1&&owners[0].organizer_id==='mote.source-item'?Number(owners[0].version):NaN;
      if(Number.isSafeInteger(version)&&(version>=12&&version<=SOURCE_ITEM_ORGANIZER_VERSION||material.schemaVersion===1&&version===11)){
        const block=await this.store.db.get(`SELECT (b.metadata_json#>>'{block_id}') AS block_id,(b.metadata_json#>>'{format}') AS format,(b.metadata_json#>>'{locator}') AS locator,COALESCE(sc.content_text,p.content_text,'') AS text FROM material_state b
          LEFT JOIN item_chunks sc ON sc.id=(b.metadata_json#>>'{source_chunk_id}')
          LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
          WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$2 AND (b.metadata_json#>>'{anchor_id}')=$3`,[material.id,material.revision,record.id]);
        if(block&&block.text===record.ocrText){
          const format=sourceTextFormat({id:String(block.block_id),format:typeof block.format==='string'?block.format:undefined,...(block.locator?{locator:JSON.parse(String(block.locator))}:{} )});
          if(format&&decodeSourceText(format,record.ocrText))evidencePresentation=format;
        }
      }
    }else if(material&&material.kind==='mote.coding-session'){
      const block=(await this.store.db.get(`SELECT (v.metadata_json#>>'{block_id}') AS block_id,(v.metadata_json#>>'{format}') AS format,(v.metadata_json#>>'{locator}') AS locator,COALESCE(sc.content_text,p.content_text,'') AS text FROM material_state v
        JOIN material_state h ON h.id='mh:'||v.item_id AND h.kind='material_head'
        LEFT JOIN item_chunks sc ON sc.id=(v.metadata_json#>>'{source_chunk_id}')
        LEFT JOIN material_state p ON p.id='mp:'||v.content_text AND p.kind='material_payload'
        WHERE v.kind='material_block_version' AND v.item_id=$1 AND (v.metadata_json#>>'{anchor_id}')=$2 AND CAST((v.metadata_json#>>'{from_sequence}') AS INTEGER)<=CAST((h.metadata_json#>>'{sequence}') AS INTEGER) AND ((v.metadata_json#>>'{until_sequence}') IS NULL OR CAST((v.metadata_json#>>'{until_sequence}') AS INTEGER)>CAST((h.metadata_json#>>'{sequence}') AS INTEGER)) LIMIT 1`,[material.id,record.id])
        ??await this.store.db.get(`SELECT (b.metadata_json#>>'{block_id}') AS block_id,(b.metadata_json#>>'{format}') AS format,(b.metadata_json#>>'{locator}') AS locator,COALESCE(sc.content_text,p.content_text,'') AS text FROM material_state b
          LEFT JOIN item_chunks sc ON sc.id=(b.metadata_json#>>'{source_chunk_id}')
          LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
          WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$2 AND (b.metadata_json#>>'{anchor_id}')=$3 LIMIT 1`,[material.id,material.revision,record.id])) as {block_id?:unknown;format?:unknown;locator?:unknown;text?:unknown}|undefined;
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
    const fileId=nonFiles?.has(record.id)?undefined:await this.files?.readableFile(record.id);
    let fileView=fileId?fileViews.get(fileId):undefined;
    if(fileId&&!fileView){
      // Each chunk still proves its current read authority. Related chunks in
      // this projection can share the parent navigation view.
      const view=await this.files!.fileView(fileId);
      const item=view.item.text?{...view.item,text:'',...(view.item.document?{document:{...view.item.document,fileIndex:undefined}}:{})}:view.item;
      fileView={...view,item};fileViews.set(fileId,fileView);
    }
    return {...record,...(fileView?{fileView,provenance:{...record.provenance!,originalAvailable:fileView.canOpenOriginal}}:{}),...(contexts?{attributionContext:contexts[index]}:{}),ref:formatEvidenceRef('capture',record.id),sourceType:record.source,...(record.provenance?{revisionState:current?'current':'historical'}:{}),evidencePresentation,...(evidencePresentationSpans?{evidencePresentationSpans}:{})};
    });
  }
  private async visibleRecords(records:CaptureRecord[]){
    if(!this.files||!records.length)return records;
    const nonFiles=await this.files.nonFileEvidenceIds(records.map(record=>record.id));
    return asyncFilter(records,async record=>nonFiles.has(record.id)||!await this.files!.fileForRead(record.id)||await this.files!.readableFile(record.id));
  }
  async records(args:Range&{query?:string},search=false){
    const base=search&&args.query?await this.store.searchPage({...args,includeTotal:false}):
      await this.store.list({...args,preferBrowser:!args.query,includeTotal:false});
    const chunks=search&&args.query?await this.files?.searchPage(args):undefined;
    const metadata=search&&args.query?await this.files?.searchMetadataPage(args):undefined;
    const visible=await this.visibleRecords([...base.items,...(chunks?.items??[]),...(metadata?.items??[])]);
    // Recall can rank by relevance. The merged context page and its
    // continuation use the same source-time and ID order across readers.
    const items=[...new Map(visible.map(record=>[record.id,record])).values()]
      .sort((a,b)=>sourceContentTime(b).localeCompare(sourceContentTime(a))||b.id.localeCompare(a.id));
    return {items:await this.context(items),more:Boolean(base.nextCursor||chunks?.nextCursor||metadata?.nextCursor),scanned:items.length};
  }
  async search(args:Range&{query?:string}){
    const result=this.indexer?await this.indexer.search(args):Object.assign((await this.records(args,true)).items.slice(0,args.limit??50),{retrieval:{mode:'lexical',degraded:Boolean(args.query),...(args.query?{reason:'embedding_not_configured'}:{})}});
    const visible=await this.visibleRecords(result);
    return Object.assign(await this.context(visible),{retrieval:result.retrieval});
  }
  async timeline(args:Range){return await this.store.list(args);}
  async catalog(args:Range&{path?:string;query?:string}={}){return await contextIndex(this.store,{page:async args=>await this.memoryPage(args)},this.sources,args,async args=>await this.segments(args));}
  async catalogAsync(args:Range&{path?:string;query?:string}={}){return await contextIndexAsync(this.store,{page:async scope=>await this.memoryPageAsync(scope,false)},this.sources,args,async scope=>await this.segments(scope));}
  async fileCatalog(sourceId:string,args:Parameters<typeof browseSourceCatalog>[2]){
    await this.sources.getSource(sourceId);
    return await browseSourceCatalog(this.store.db,sourceId,args,async id=>Boolean(await fileAttachmentAvailable(this.store,id)&&(await this.evidenceById([id],args)).length));
  }
  private async artifactMembers(id:string,revision:string,scope:Range={}){
    const pending=[{id,revision}],seen=new Set<string>(),directMembers=new Set<string>(),materialRefs=new Map<string,{ref:string;offset?:number;length?:number}[]>();
    while(pending.length){
      const ref=pending.pop()!,key=JSON.stringify(ref);if(seen.has(key))continue;seen.add(key);
      const row=await this.store.db.get("SELECT revision,metadata_json AS json FROM item_outputs WHERE id=$1 AND kind='ctx_artifact'",[ref.id]);
      if(!row||row.revision!==ref.revision)return;
      const value=row.json as {members:string[];parents?:{id:string;revision:string}[];materialInputs?:{ref:string;offset?:number;length?:number}[]};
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
      try{material=await this.materials.get(ref);}catch{return;}
      if(!material||material.ref!==ref||(await this.materials.get(material.id))?.revision!==material.revision)return;
      const scoped=await this.scopedMaterial(ref,scope);if(!scoped)return;
      if(scoped.members[0]?.kind==='archive'){
        const add=(id:string)=>{members.add(id);archiveTimes.set(id,{firstAt:material.origin.firstAt,lastAt:material.origin.lastAt});};
        if(material.kind==='mote.coding-session'&&inputs.every(input=>Number.isSafeInteger(input.offset)&&Number.isSafeInteger(input.length))){
          for(const input of inputs){let page;try{page=await this.materials.read(ref,{offset:input.offset,length:input.length});}catch{return;}
            for(const span of page.spans){if(!span.evidenceId)return;add(span.evidenceId);}}
        }else for(const id of await this.materials.evidenceIds(ref))add(id);
        continue;
      }
      for(const member of scoped.members){
        const captureId=evidenceRefId(member.ref,'capture');if(!captureId)return;
        members.add(captureId);
      }
    }
    let firstAt:string|undefined,lastAt:string|undefined;
    for(const member of members){
      const record=await scopeRecord(this.store,member)??(await this.materials?.evidence([member]))?.[0];if(!record||directMembers.has(member)&&!withinEvidenceScope(record,scope))return;
      const time=archiveTimes.get(member),start=time?.firstAt??sourceContentTime(record),end=time?.lastAt??record.stateSeries?.samples.at(-1)?.at??start;
      if(scope.after&&Date.parse(start)<Date.parse(scope.after)||scope.before&&Date.parse(end)>=Date.parse(scope.before))return;
      if(!firstAt||Date.parse(start)<Date.parse(firstAt))firstAt=start;
      if(!lastAt||Date.parse(end)>Date.parse(lastAt))lastAt=end;
    }
    return {members:[...members],firstAt:firstAt!,lastAt:lastAt!};
  }
  private async artifactAttribution(members:readonly string[]){
    return Object.fromEntries(await asyncFlatMap(members,async id=>{
      const record=await scopeRecord(this.store,id)??(await this.materials?.evidence([id]))?.[0];
      return record&&this.materials?[[id,await this.materials.contextForEvidence(record)]]:[];
    }));
  }
  /** Host-only full lineage for consumers which must authorize every original,
   * including members beyond the bounded artifact navigation projection. */
  async artifactDependencies(ref:string,scope:Range={}){
    const parsed=parseArtifactRef(ref);
    return parsed?await this.artifactMembers(parsed.id,parsed.revision,scope):undefined;
  }
  async artifact(ref:string,scope:Range={}){
    const parsed=parseArtifactRef(ref);if(!parsed)return;
    const originals=await this.artifactMembers(parsed.id,parsed.revision,scope);if(!originals)return;
    const value=await this.store.archive.get(parsed.id),members=originals.members.slice(0,30);return value?{...value,ref:formatArtifactRef(value.id,value.revision),...originals,members,evidenceCount:originals.members.length,membersTruncated:originals.members.length>30,attributionContexts:await this.artifactAttribution(members)}:undefined;
  }
  async segments(args:NonNullable<Parameters<Store['archive']['page']>[0]>={}){
    const parsed=args.id?.startsWith('artifact:')?parseArtifactRef(args.id):undefined;
    if(args.id?.startsWith('artifact:')&&!parsed)throw new StoreError('Invalid artifact reference');
    // Preserve scope in the cursor, then check authored times through every original dependency.
    const page=await this.store.archive.page({...args,id:parsed?.id??args.id,originalTimeScope:true});
    return {...page,items:await asyncFlatMap(page.items,async item=>{
      if(!item||parsed&&item.revision!==parsed.revision)return [];
      const originals=await this.artifactMembers(item.id,item.revision,args);if(!originals)return [];
      const {members}=originals,limit=args.id?30:3;
      return [{...item,...originals,ref:formatArtifactRef(item.id,item.revision),members:members.slice(0,limit),attributionContexts:await this.artifactAttribution(members.slice(0,limit)),evidenceCount:members.length,membersTruncated:members.length>limit}];
    })};
  }
  async chunks(args:Range&{id:string;offset?:number}){
    if(!this.files)return [];
    const id=evidenceRefId(args.id,'capture');if(!id)return [];
    const v=await this.files.version(id),parent=(await this.evidenceById([v.capture_id],args))[0];
    return parent?await this.context(await this.files.chunks(id,args.offset??0,30)):[];
  }
  async readFileEvidence(args:Range&{id:string;offset:number;length:number}){
    const id=evidenceRefId(args.id,'capture');
    if(!id||!this.fileEvidence||!(await this.evidenceById([id],args)).length)return {status:'unavailable'};
    const result=await this.fileEvidence.read(id,args.offset,args.length);
    // Recheck after the asynchronous excerpt write; removal must not disclose a late response.
    if(!(await this.evidenceById([id],args)).length)return {status:'unavailable'};
    return result.record?{status:'ready',record:(await this.context([result.record]))[0]}:result;
  }
  async sourceHistory(args:Range&{id:string}){
    const id=evidenceRefId(args.id,'capture');if(!id)return [];const p=(await this.evidenceById([id],args))[0]?.provenance;if(!p)return [];
    const materialRef=p.uri?.startsWith('material:')?p.uri.split('#')[0]:undefined;
    const material=materialRef?await this.materials?.get(materialRef):undefined;
    const sourceId=material?.origin.sourceId??p.sourceId,externalId=material?.origin.externalId??p.externalId;
    const history=await this.sources.history(sourceId,externalId);
    const ids=history.map(item=>item.captureId);
    // Explicit source history may expand superseded revisions. File bodies
    // still require a live file grant and the head must remain readable.
    if(this.files&&await asyncSome(ids,async member=>Boolean(await this.files!.fileForRead(member))))return this.context(await this.evidenceById(ids,args));
    const records=(await this.store.historicalEvidence(ids)).filter(record=>withinEvidenceScope(record,args));
    const result=await this.context(records);
    return (await this.evidenceById([id],args)).length?result:[];
  }
  // Resolve the whole page independently on each side of the policy lookup.
  // Files, chunks and file links keep the entire page on the per-member path.
  private async workbenchMemberPage(items:readonly MaterialMember[],stage:'availability'|'scope'){
    if(!this.files||!items.length)return;
    const ids:string[]=[];
    for(const member of items){
      const id=member.kind==='capture'&&evidenceRefId(member.ref,'capture');
      if(!id)return;
      ids.push(id);
    }
    const records=stage==='scope'?await scopeRecords(this.store,ids):undefined;
    const nonFiles=await this.files.nonFileEvidenceIds(ids);
    if(ids.every(id=>nonFiles.has(id)))return {captures:records&&new Map(records.map(record=>[record.id,record]))};
  }
  /** A formal material is visible only when every original member remains in scope. */
  private async scopedMaterial(ref:string,scope:Range,batch?:EvidenceBatchViews):Promise<{material:MaterialRecord;members:MaterialMember[]}|undefined> {
    const material=await this.materials?.get(ref);if(!material)return;
    if(scope.sourceId&&material.origin.sourceId!==scope.sourceId)return;
    if(scope.sourceIds!==undefined&&!scope.sourceIds.includes(material.origin.sourceId))return;
    // Material source IDs are logical identities. Screen/state/authored records
    // need not carry the same ID in capture provenance.
    const firstPage=await this.materials!.members(material.ref,{limit:200});
    const archiveMember=firstPage.items[0];
    if(material.memberCount===1&&archiveMember?.kind==='archive'){
      if(scope.deviceId&&scope.deviceId!==material.origin.deviceId||scope.after&&(!material.origin.firstAt||Date.parse(material.origin.firstAt)<Date.parse(scope.after))||scope.before&&(!material.origin.lastAt||Date.parse(material.origin.lastAt)>=Date.parse(scope.before))||scope.collection==='activity'||scope.appId&&scope.appId!=='mote.material'||scope.source&&scope.source!=='message'||scope.ocrStatus)return;
      for(const key of ['provider','projectKey','repositoryKey','sessionId'] as const)if(scope[key]&&material.origin[key]!==scope[key])return;
      return {material,members:[archiveMember]};
    }
    const memberScope={...scope,sourceId:undefined,sourceIds:undefined};
    const members:MaterialMember[]=[];
    for(let offset=0;offset<material.memberCount;offset+=200){
      const page=offset?await this.materials!.members(material.ref,{offset,limit:200}):firstPage;
      const ordinary=batch?.workbenchMembers?(await this.workbenchMemberPage(page.items,'scope'))?.captures:undefined;
      for(const member of page.items){
        if(member.kind!=='capture')return;
        const id=evidenceRefId(member.ref,'capture');if(!id)return;
        // A missing row in this page's live scope read is a denial.
        const record=ordinary?ordinary.get(id):batch?.captures?.get(id)??await scopeRecord(this.store,id);
        if(!record||!withinEvidenceScope(record,memberScope))return;
        if(!ordinary&&await this.files?.fileForRead(id)&&!await this.files!.readableFile(id))return;
        const first=sourceContentTime(record),last=record.stateSeries?.samples.at(-1)?.at??first;
        if(scope.after&&Date.parse(first)<Date.parse(scope.after)||scope.before&&Date.parse(last)>=Date.parse(scope.before))return;
        members.push(member);
      }
    }
    return members.length?{material,members}:undefined;
  }
  /** A selected locator is metadata only; actual pages retain normal read gates. */
  async queryMaterialReference(ref:string,scope:Range={},policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):Promise<boolean> {
    try{
      const scoped=await this.scopedMaterial(ref,scope);
      return Boolean(scoped&&(await this.materials?.get(scoped.material.id))?.ref===ref&&
        await this.materialExposure(scoped.material,'discover',policy)&&await this.materialExposure(scoped.material,'expand',policy));
    }catch(error){
      // Member delivery rechecks live grants. A withdrawn pin must reach
      // the same pre-model admission failure as a missing revision.
      if(error instanceof StoreError&&error.statusCode===404)return false;
      throw error;
    }
  }
  async materialCatalog(args:Range&{sourceId?:string;kind?:string;query?:string}={}){
    if(!this.materials)return {items:[],nextCursor:null};
    const page=await this.materials.list({query:args.query,sourceIds:args.sourceIds,sourceId:args.sourceId,kind:args.kind,deviceId:args.deviceId,after:args.after,before:args.before,limit:args.limit,cursor:args.cursor});
    return {...page,items:await asyncFilter(page.items,async item=>Boolean(await this.scopedMaterial(item.ref,args)))};
  }
  /** Record all metadata/body contributors without loading their text or
   * expanding model read grants. Only genuinely missing lineage is incomplete. */
  private async materialDisclosureDependencies(refs:readonly string[]){
    const ids=new Set<string>();let complete=true;
    for(const ref of refs){
      const material=await this.materials?.get(ref);if(!material){complete=false;continue;}
      const anchors=await this.materials!.evidenceIds(ref);
      for(const id of anchors)ids.add(id);
      if(!material.memberCount)complete=false;
      for(let offset=0;offset<material.memberCount;offset+=200){
        const page=await this.materials!.members(ref,{offset,limit:200});
        for(const member of page.items){
          if(member.kind==='archive'){if(!anchors.length)complete=false;continue;}
          const id=member.kind==='capture'?evidenceRefId(member.ref,'capture'):undefined;
          if(id)ids.add(id);else complete=false;
        }
      }
    }
    return {version:1 as const,complete,ids:[...ids]};
  }
  async materialRead(args:Range&{ref:string;offset?:number;length?:number},blockLimit?:number){
    const scoped=await this.scopedMaterial(args.ref,args);if(!scoped||!this.materials)throw new StoreError('Material not found in selected scope',404);
    const page=await this.materials.read(scoped.material.ref,{offset:args.offset,length:args.length},blockLimit);
    const relevant=new Set(page.spans.flatMap(span=>span.memberIds));
    if(scoped.members[0]?.kind==='archive'){
      const blocks=[...new Set(page.spans.map(span=>span.blockId))];
      const ids=blocks.length?(await this.store.db.all(`SELECT (metadata_json#>>'{anchor_id}') AS anchor_id FROM material_state WHERE kind='material_block_version' AND item_id=$1
        AND CAST((metadata_json#>>'{from_sequence}') AS INTEGER)<=$2 AND ((metadata_json#>>'{until_sequence}') IS NULL OR CAST((metadata_json#>>'{until_sequence}') AS INTEGER)>$2)
        AND (metadata_json#>>'{block_id}')=ANY($3) AND (metadata_json#>>'{anchor_id}') IS NOT NULL ORDER BY CAST((metadata_json#>>'{idx}') AS INTEGER)`
        ,[page.material.id,page.material.sequence,blocks])).map(row=>String(row.anchor_id)):[];
      return {...page,originalRefs:ids.slice(0,MATERIAL_ORIGINAL_LIMIT).map(id=>formatEvidenceRef('capture',id)),originalRefsTotal:ids.length,originalRefsTruncated:ids.length>MATERIAL_ORIGINAL_LIMIT};
    }
    const originals=scoped.members.filter(member=>relevant.has(member.id)).map(member=>evidenceRefId(member.ref,'capture')).filter((id):id is string=>Boolean(id));
    return {...page,originalRefs:originals.slice(0,MATERIAL_ORIGINAL_LIMIT).map(id=>formatEvidenceRef('capture',id)),originalRefsTotal:originals.length,originalRefsTruncated:originals.length>MATERIAL_ORIGINAL_LIMIT};
  }
  private async sourceKind(sourceId:string|undefined,fallback:string,kinds?:Map<string,string>){
    if(!sourceId)return fallback;
    const known=kinds?.get(sourceId);if(known)return known;
    try{const kind=(await this.sources.getSource(sourceId)).kind;kinds?.set(sourceId,kind);return kind;}catch(error){if(!isAbsentSource(error))throw error;return fallback;}
  }
  private async materialKind(material:MaterialRecord,kinds?:Map<string,string>){
    const builtin=material.kind==='mote.screen-segment'?'screen':material.kind==='mote.coding-session'?'coding-agent':'material';
    return await this.sourceKind(material.origin.sourceId,builtin,kinds);
  }
  // Only trusted policy declarations cross the worker boundary. A missing or
  // stopped provider must retain its deny-by-default semantics on disk reads.
  async readExposureSnapshot():Promise<ReadExposureSnapshot>{
    return {declared:this.sourcePipelines?.registry.declaredSourceKinds()??[],
      sources:await asyncMap((await this.sources.listSources()),async source=>[source.id,await this.recipeRoutes(source.kind,source.id)])};
  }
  private async recipeRoutes(sourceKind:string,sourceId:string|undefined):Promise<readonly RecipeExposureRoute[]|undefined> {
    const runtime=this.sourcePipelines;
    if(!sourceId)return runtime?.registry.declared(sourceKind)?[]:undefined;
    let source;
    try{source=await this.sources.getSource(sourceId);}catch(error){if(!isAbsentSource(error))throw error;return runtime?.registry.declared(sourceKind)?[]:undefined;}
    try{
      const pipeline=await runtime?.selectionForRead(source);
      return await this.selectedRoutes(sourceId,source.kind,pipeline,sourceKind);
    }catch(error){
      if(error instanceof StoreError?error.statusCode>=500:error instanceof Error&&'code' in error)throw error;
      return [];
    }
  }
  private async selectedRoutes(sourceId:string,kind:string,pipeline?:SourcePipeline,fallbackKind=kind):Promise<readonly RecipeExposureRoute[]|undefined>{
    if(pipeline?.storage==='conversation')return kind==='coding-agent'?CODING_EXPOSURE_ROUTES:[];
    if(this.sourceItemRecipes)return this.sourceItemRecipes.routesForSourceId(sourceId);
    return this.sourcePipelines?.registry.declared(fallbackKind)?[]:undefined;
  }
  private async exposureAllows(context:EvidenceExposureContext,policy:EvidenceExposurePolicy,routes?:EvidenceBatchViews['routes']){
    if(!routes)return policy.allows(context,await this.recipeRoutes(context.sourceKind,context.sourceId));
    const key=JSON.stringify([context.sourceKind,context.sourceId]);
    if(!routes.has(key))routes.set(key,await this.recipeRoutes(context.sourceKind,context.sourceId));
    return policy.allows(context,routes.get(key));
  }
  /** Owner deletion rules carry derived text, not a grant to seed raw originals.
   * Check their retained lineage against current source revocation. */
  async deletionContextAllowed(id:string,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):Promise<boolean> {
    const record=(await this.memories.readEvidence([id]))[0];if(!record){
      if(!await this.store.db.get("SELECT 1 FROM evidence_links WHERE owner_type='memory_deletion' AND target_type='item' AND target_id=$1 LIMIT 1",[id]))return false;
      const release=await releasedMemoryOriginal(this.store,id);if(!release||release.restoredArchive)return false;
      const sourceId=release.record.provenance?.sourceId??undefined;let kind=release.sourceKind;
      if(release.sourceRegistered){let source;try{source=await this.sources.getSource(sourceId!);}catch(error){if(!isAbsentSource(error))throw error;return false;}if(source.kind!==kind)return false;kind=source.kind;}
      if(release.file){let source;try{source=await this.sources.getSource(release.file.sourceId);}catch(error){if(!isAbsentSource(error))throw error;return false;}if(!source.enabled||source.retention==='reference')return false;}
      return await this.exposureAllows({sourceKind:kind,sourceId,deviceId:release.record.deviceId,representation:release.representation,operation:'expand',phase:release.phase},policy);
    }
    if(!await fileAttachmentAvailable(this.store,id))return false;
    if(await this.files?.fileForRead(id)&&!await this.files!.readableFile(id))return false;
    const p=record.provenance;
    if(await this.isSourceTombstoned(p?.sourceId,p?.externalId)&&!await this.files?.readableFile(id))return false;
    const anchor=this.materials&&await this.store.db.get("SELECT item_id AS material_id FROM material_state WHERE id=$1 AND kind='material_evidence'",[`me:${id}`]);
    const material=anchor?await this.materials?.get(String(anchor.material_id)):p?.sourceId&&p.externalId&&this.materials?await this.materials.get(materialId(p.sourceId,p.externalId)):undefined;
    if(material)return await this.materialExposure(material,'expand',policy)&&await policy.allows({sourceKind:await this.materialKind(material),sourceId:material.origin.sourceId,representation:'material',operation:'expand',phase:material.coverage.state});
    return await this.captureExposure(record,'expand',policy,'capture');
  }
  /** Keep a retained card and its released ancestry together during paged
   * authorization. Original delivery receipts must be checked separately: this
   * groups derived claims and never grants a read of the original body. */
  async contextDependencyGroups(ids:readonly string[],ownerChat=false):Promise<string[][]> {
    const remaining=new Set(ids),groups:string[][]=[],encoded=JSON.stringify([...remaining]);
    const paused=ownerChat?await this.memorySourceRevokedIds(ids):undefined;
    const cards=await this.store.db.all('SELECT id FROM memories WHERE id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb)) ORDER BY id',[encoded]);
    const originals=await this.memoryDependencyIds(cards.map(row=>String(row.id)));
    for(const row of cards){
      const id=String(row.id),dependencies=originals.get(id)??[];
      if(!paused?.has(id)&&!await asyncSome(dependencies,async id=>await releasedMemoryOriginal(this.store,id)))continue;
      const group=[id,...dependencies];groups.push([...new Set(group)]);for(const member of group)remaining.delete(member);
    }
    const rest=[...remaining];if(rest.length)groups.push(rest);return groups;
  }
  /** Never inherit another link's Material snapshots or retained claims. */
  async currentContextDependencyAllowed(id:string,policy:EvidenceExposurePolicy):Promise<boolean>{
    return await this.withReadMetadata(()=>this.memories.isCurrentEvidence(id),true)&&
      await this.withReadMetadata(()=>this.contextDependenciesAllowed([id],policy),true);
  }
  /** Resolve the live representation again after all async policy calls.
   * This includes a block's uncited Material members and a chunk's parent. */
  async currentScopedEvidenceIds(ids:readonly string[],scope:Range){
    if(!ids.length)return new Set<string>();
    const refs=ids.map(id=>formatEvidenceRef('capture',id));
    const records=await this.withReadMetadata(()=>this.readEvidence(refs,scope,false,undefined,'metadata'),true);
    return new Set(records.map(record=>record.id));
  }
  /** Batch only independent workbench display grants. Commands and complex
   * identities use the same single-record check, in delivery order. */
  async allowedContextDependencyIds(ids:readonly string[],policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,scope:Range={}):Promise<Set<string>>{
    const selected=[...new Set(ids)],allowed=new Set<string>();
    if(!selected.length)return allowed;
    const read=async()=>{
      const {check,live,captures,batchable}=await this.dependencyEvidence(selected,policy,'independent');
      const {derived}=await this.store.contextDerivedRows(selected);
      const simple=new Set(selected.filter(id=>!derived.has(id)&&batchable(id)));
      const current=await this.memories.currentEvidenceIds([...simple]);
      const singles:string[]=[],anchors:string[]=[];
      for(const id of selected){
        if(!simple.has(id)){
          if(await this.currentContextDependencyAllowed(id,policy))singles.push(id);
        }else if(current.has(id)&&await check(id)){
          if(captures.has(id))allowed.add(id);
          else anchors.push(id);
        }
      }
      const active=await live();
      for(const id of allowed)if(!active.has(id))allowed.delete(id);
      for(const id of await this.materials?.currentEvidenceIds(anchors)??[])allowed.add(id);
      for(const id of await this.currentScopedEvidenceIds(singles,scope))allowed.add(id);
      return allowed;
    };
    return this.withReadMetadata(read,true);
  }
  private async dependencyEvidence(selected:string[],policy:EvidenceExposurePolicy,mode:'independent'|'group'|'historical'){
    const historical=mode==='historical',independent=mode==='independent';
    const {anchors,fileChunks}=await this.store.contextDependencyRows(selected,{materials:!!this.materials,files:!!this.files,historical});
    const captureIds=[...new Set([...selected,...fileChunks.map(chunk=>chunk.capture_id)])];
    // Historical cards may cite a superseded source version. The historical
    // query still enforces source grants, exclusions, attachments and deletion.
    const metadataFor=async (ids:readonly string[])=>historical?this.store.historicalEvidence(ids,true):this.store.evidenceMetadata(ids);
    const captures=new Map((await metadataFor(captureIds)).map(record=>[record.id,record]));
    const anchorMap=new Map(anchors.map(anchor=>[anchor.id,anchor])),chunkMap=new Map(fileChunks.map(chunk=>[chunk.id,chunk]));
    const facts=independent?await this.dependencyFacts(captureIds,captures,anchors.filter(a=>!captures.has(a.id)&&!chunkMap.has(a.id))):undefined;
    const metadata=facts?.metadata??new Map<string,MaterialRecord|undefined>();
    const fileAccess=facts?.fileAccess;
    const attachments=this.files||independent?await fileAttachmentVersions(this.store,facts?.ids??captureIds):undefined;
    const materialAllowed=new Map<string,boolean>(),fileAllowed=new Map<string,boolean>(),attachmentAllowed=new Map<string,boolean>(),headDeleted=new Map<string,boolean>();
    const material=async (ref:string)=>{if(!metadata.has(ref))metadata.set(ref,await this.materials?.authorizationMetadata(ref));return metadata.get(ref);};
    const attachment=async (id:string)=>{
      if(!attachments)return await fileAttachmentAvailable(this.store,id,true);
      const capture=attachments.get(id);if(!capture)return true;
      if(!attachmentAllowed.has(capture))attachmentAllowed.set(capture,Boolean(await fileAttachmentParent(this.store,capture,true)));
      return attachmentAllowed.get(capture)!;
    };
    const tombstone=async (sourceId:string,externalId:string)=>{
      if(facts)return facts.deleted(sourceId,externalId);
      const key=JSON.stringify([sourceId,externalId]);
      if(!headDeleted.has(key))headDeleted.set(key,await this.isSourceTombstoned(sourceId,externalId));
      return headDeleted.get(key)!;
    };
    const nonFiles=new Set(facts?.ids.filter(id=>!fileAccess?.has(id)&&!attachments?.has(id)));
    const batch:EvidenceBatchViews|undefined=facts?{scoped:facts.scoped,heads:new Map(),sourceKinds:new Map(),routes:new Map(),
      membersAllowed:new Map(),nonFiles}:undefined;
    // Only direct captures (including readable file versions) and current
    // blocks of a single non-file capture have no further grants to resolve.
    const batchable=(id:string)=>{
      if(!facts||attachments?.has(id)||chunkMap.has(id))return false;
      const capture=captures.get(id),anchor=anchorMap.get(id);
      if(capture){
        const p=capture.provenance;
        return !anchor&&(nonFiles.has(id)||fileAccess?.get(id)===id)&&!p?.uri?.startsWith('material:')&&
          !(p?.sourceId&&p.externalId&&metadata.get(materialId(p.sourceId,p.externalId)));
      }
      if(!anchor||!nonFiles.has(id))return false;
      const head=metadata.get(anchor.material_id);
      if(!head||head.revision!==anchor.revision)return false;
      const member=facts.scoped.get(head.ref)?.[0];
      const original=member?.kind==='capture'&&evidenceRefId(member.ref,'capture');
      return Boolean(original&&nonFiles.has(original));
    };
    const allowMaterial=async (current:MaterialRecord)=>{
      if(!independent&&materialAllowed.has(current.ref))return materialAllowed.get(current.ref)!;
      const allowed=await this.materialExposure(current,'expand',policy,undefined,false,undefined,true,false,batch)&&
        await policy.allows({sourceKind:await this.materialKind(current,batch?.sourceKinds),sourceId:current.origin.sourceId,representation:'material',operation:'expand',phase:current.coverage.state});
      if(!independent)materialAllowed.set(current.ref,allowed);
      return allowed;
    };
    const allowRecord=async (record:CaptureRecord,attachmentId=record.id)=>{
      if(record.privacy.excluded||!await attachment(attachmentId))return false;
      if(!batch&&await this.files?.fileForRead(attachmentId)&&!await this.files!.readableFile(attachmentId)){
        if(!historical||!await this.fileHistoricalObservationAllowed(attachmentId,{kind:'all'},policy))return false;
      }
      const p=record.provenance;
      if(p?.sourceId&&p.externalId){
        if(await tombstone(p.sourceId,p.externalId)){
          if(!(fileAccess?fileAccess.get(record.id):await this.files?.readableFile(record.id)))return false;
        }else{
          const current=await material(materialId(p.sourceId,p.externalId));
          if(current)return allowMaterial(current);
        }
      }
      return batch?this.capturePolicy(record,'expand',policy,'capture',batch):this.captureExposure(record,'expand',policy,'capture',true);
    };
    // Only an unrecognized identity may fall through to a derived claim.
    // A failed capture, anchor or chunk proof is a definitive denial.
    const check=async (id:string):Promise<boolean|undefined>=>{
      const capture=captures.get(id);if(capture)return allowRecord(capture);
      const anchor=anchorMap.get(id);
      if(anchor){
        const prior=await material(historical?anchor.material_id:`material:${anchor.material_id}@${anchor.revision}`),current=prior&&await material(prior.id);
        return Boolean(prior&&current&&await attachment(id)&&!await tombstone(prior.origin.sourceId,prior.id)&&await allowMaterial(current));
      }
      const chunk=chunkMap.get(id);
      if(!chunk)return;
      if(fileAllowed.has(chunk.capture_id))return fileAllowed.get(chunk.capture_id)!;
      const parent=captures.get(chunk.capture_id);
      const allowed=Boolean(parent&&await allowRecord({...parent,id,provenance:parent.provenance?{...parent.provenance,layer:'derived'}:undefined},chunk.capture_id));
      fileAllowed.set(chunk.capture_id,allowed);
      return allowed;
    };
    const live=async()=>{
      // Batched memberPages require the same fresh delivery check as members().
      if(facts)await this.materials?.assertMetadataDeliveries(facts.bounded.filter(m=>batch?.membersAllowed?.has(m.ref)));
      return historical?new Set((await metadataFor([...captures.keys()])).map(r=>r.id)):this.store.currentEvidenceIds([...captures.keys()]);
    };
    return {check,live,captures,batchable};
  }
  private async dependencyFacts(captureIds:string[],captures:Map<string,CaptureRecord>,anchors:{material_id:string;revision:string}[]){
    const origins=[...captures.values()].flatMap(({provenance:p})=>p?.sourceId&&p.externalId?[{sourceId:p.sourceId,externalId:p.externalId}]:[]);
    const heads=new Set([...origins.map(p=>materialId(p.sourceId,p.externalId)),...anchors.map(a=>a.material_id)]);
    const pinned=new Set(anchors.map(a=>`material:${a.material_id}@${a.revision}`));
    const metadata=await this.materials?.authorizationMetadataFor([...heads,...pinned]);
    for(const ref of pinned){
      const prior=metadata?.get(ref);
      if(prior)origins.push({sourceId:prior.origin.sourceId,externalId:prior.id});
    }
    const bounded:MaterialRecord[]=[];
    for(const id of new Set(anchors.map(anchor=>anchor.material_id))){
      const head=metadata?.get(id);
      if(head?.memberCount===1&&!await this.materials?.derivation(head.ref))bounded.push(head);
    }
    const scoped=await this.materials?.memberPages(bounded)??new Map<string,MaterialMember[]>();
    const wanted=new Set(captureIds);
    for(const members of scoped.values())for(const member of members){
      const id=member.kind==='capture'&&evidenceRefId(member.ref,'capture');
      if(id)wanted.add(id);
    }
    const ids=[...wanted];
    return {metadata,bounded,scoped,ids,fileAccess:await this.files?.fileAccessForEvidence(ids),deleted:await this.sources.tombstonedItems(origins)};
  }
  /** Validate every disclosed dependency without loading its body. Reuse only
   * within this check: the next external request/commit gets a fresh
   * view, including current source tombstones and attachment/Material policy. */
  async contextDependenciesAllowed(ids:readonly string[],policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,historical=false,retiredIds?:ReadonlySet<string>,releasedDeletionContextIds?:ReadonlySet<string>,ownerChatScope?:Range):Promise<boolean> {
    const selected=[...new Set(ids)],db=this.store.db;
    if(!selected.length)return true;
    const {check,live,captures}=await this.dependencyEvidence(selected,policy,historical?'historical':'group');
    const pins=new Map<string,Memory>();
    const retainedClaims=new Set<string>();
    const pausedClaims=new Set<string>();
    const paused=ownerChatScope?await this.memorySourceRevokedIds(selected):undefined;
    const withdrawn=ownerChatScope?await this.withdrawnMemoryIds(selected):undefined;
    // A correction can commit during metadata or revocation checks.
    // Only cards used for exceptions must still be published at delivery.
    const {cards,derived}=await this.store.contextDerivedRows(selected);
    const originals=await this.memoryDependencyIds(cards.map(row=>row.id));
    for(const row of cards){
      const card=memorySchema.parse(row.json);
      const dependencies=originals.get(card.id)??[];
      if(ownerChatScope&&paused?.has(card.id)&&!withdrawn?.has(card.id)){
        if(card.status!=='published'||card.supersededBy||!await this.memoryLineageVisible(card,await this.memoryLineage(card,dependencies),ownerChatScope,false,{policy,operation:'expand',[ownerChatMemory]:true}))return false;
        pins.set(card.id,card);
        for(const id of dependencies)pausedClaims.add(id);
        continue;
      }
      if(!await asyncSome(dependencies,async id=>await releasedMemoryOriginal(this.store,id)))continue;
      if(card.status!=='published'||card.supersededBy||!await this.memoryLineageVisible(card,await this.memoryLineage(card,dependencies),{},false,{policy,operation:'expand'}))return false;
      pins.set(card.id,card);
      for(const id of dependencies)if(await releasedMemoryOriginal(this.store,id))retainedClaims.add(id);
    }
    for(const id of selected){
      // These ancestors support a verified Memory body. Actual original
      // deliveries have their own check without the owner chat Memory grant.
      if(pausedClaims.has(id))continue;
      const retired=historical&&retiredIds?.has(id)?await retiredConversationRoot(this.store,id):undefined;
      if(retired){
        const source=retired.scope.sourceId?await db.get("SELECT kind FROM sources WHERE id=$1 AND (config_json#>>'{id}') IS NOT NULL",[retired.scope.sourceId]):undefined;
        if(retired.sourceRegistered&&(!source||source.kind!==retired.scope.sourceKind))return false;
        if(!await this.exposureAllows(retired.scope,policy))return false;
        continue;
      }
      const allowed=await check(id);
      if(allowed!==undefined){if(!allowed)return false;continue;}
      if(retainedClaims.has(id)||releasedDeletionContextIds?.has(id)&&await this.deletionContextAllowed(id,policy))continue;
      if(!derived.has(id))return false;
    }
    const current=await live();
    if(![...captures.keys()].every(id=>current.has(id)))return false;
    return (await this.store.matchingMemoryPinIds(pins,'published')).size===pins.size;
  }
  private async fileObservationAllowed(id:string,scope:QueryScope,policy:EvidenceExposurePolicy,mode:'reference'|'historical'|'tombstone'):Promise<boolean> {
    const record=(await (mode==='reference'?this.store.ownerArchiveEvidence([id],true):this.store.historicalEvidence([id],true)))[0],p=record?.provenance;
    if(!record||record.source!=='file'||record.privacy.excluded||!p||(mode==='tombstone'?!p.deleted:p.deleted)||!withinEvidenceScope(record,scope)||
      scope.kind==='selection'&&scope.sourceIds!==undefined&&!scope.sourceIds.includes(p.sourceId)||
      scope.evidenceIds!==undefined&&!scope.evidenceIds.includes(id)||!await fileAttachmentAvailable(this.store,id,true))return false;
    if(mode==='historical'&&!await this.files?.readableHistoricalFile(id))return false;
    const head=await this.store.db.get("SELECT content_text AS capture_id,CASE WHEN NOT current THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND item_id=$1 AND revision=$2",[p.sourceId,p.externalId]);
    if(!head||(mode==='tombstone'?head.capture_id!==id||!head.deleted:mode==='reference'?head.capture_id!==id||head.deleted:head.deleted))return false;
    let source:Awaited<ReturnType<SourceStore['getSource']>>;
    try{source=await this.sources.getSource(p.sourceId);}catch(error){if(!isAbsentSource(error))throw error;return false;}
    if(!source.enabled||(mode==='reference'&&source.retention!=='reference'&&p.layer!=='reference'))return false;
    const context={sourceKind:source.kind,sourceId:p.sourceId,deviceId:record.deviceId,operation:'expand' as const,phase:'complete' as const};
    return await this.exposureAllows({...context,representation:'capture'},policy)&&await this.exposureAllows({...context,representation:'material'},policy);
  }
  async fileReferenceObservationAllowed(id:string,scope:QueryScope,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):Promise<boolean> {
    return await this.fileObservationAllowed(id,scope,policy,'reference');
  }
  async fileHistoricalObservationAllowed(id:string,scope:QueryScope,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):Promise<boolean> {
    return await this.fileObservationAllowed(id,scope,policy,'historical');
  }
  async fileTombstoneMetadataAllowed(id:string,scope:QueryScope,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):Promise<boolean> {
    return await this.fileObservationAllowed(id,scope,policy,'tombstone');
  }
  /** Revalidate a restricted Memory read immediately before model transport.
   * A loaded seed is not a retained permission. All records and Formal output
   * selections are fresh; reuse is confined to this check. */
  async processingEvidenceAllowed(ids:readonly string[],fingerprints:Readonly<Record<string,string>>|undefined,inputs:readonly MaterialInputPin[]|undefined,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):Promise<boolean> {
    const read=()=>this.checkProcessingEvidence(ids,fingerprints,inputs,policy);
    return this.materials?this.materials.withReadMetadata(read,true):read();
  }
  private async checkProcessingEvidence(ids:readonly string[],fingerprints:Readonly<Record<string,string>>|undefined,inputs:readonly MaterialInputPin[]|undefined,policy:EvidenceExposurePolicy){
    const selected=[...new Set(ids)],selectedIds=new Set(selected);
    if(!selected.length)return true;
    if(!fingerprints||selected.some(id=>!fingerprints[id]))return false;
    const records=new Map((await this.memories.readCurrentEvidence(selected)).map(record=>[record.id,record]));
    const materialPermissions=new Map<string,boolean>(),materials=new Map<string,MaterialRecord|undefined>(),granted=new Map<string,Set<string>>();
    const heads=new Map<string,string>();
    const material=async (ref:string)=>{
      if(!materials.has(ref)){
        const value=await this.materials?.get(ref);
        if(value?.id===ref)heads.set(ref,value.revision);
        materials.set(ref,value);
      }
      return materials.get(ref);
    };
    // A future context grant is not an already-disclosed original.
    const pins=inputs?.filter(pin=>pin.evidenceIds.some(id=>selectedIds.has(id)))??[];
    const selections=await this.materials?.inputs(pins.map(pin=>({ref:pin.materialId,required:pin.required})));
    const currentMaterials=await asyncMap(pins,async pin=>material(pin.materialId));
    const batch=pins.length&&this.materials?await this.memoryBatch(currentMaterials.flatMap(m=>m?[m]:[])):undefined;
    for(const [i,pin] of pins.entries()){
      const current=currentMaterials[i],selection=selections?.[i];
      if(!current||!selection?.ready||selection.fingerprint!==pin.fingerprint||!await this.materialExposure(current,'memory',policy,pin.required,false,true,false,false,batch))return false;
      const currentIds=new Set(selection.evidenceIds);if(pin.evidenceIds.some(id=>!currentIds.has(id)))return false;
      const permissions=granted.get(pin.materialId)??new Set<string>();for(const id of pin.evidenceIds)permissions.add(id);granted.set(pin.materialId,permissions);
    }
    for(const id of selected){
      const record=records.get(id);if(!record||memoryEvidenceFingerprint(record)!==fingerprints[id])return false;
      const ref=record.provenance?.uri?.startsWith('material:')?record.provenance.uri.split('#')[0]:undefined;
      if(ref){
        const prior=await material(ref),current=prior&&await material(prior.id);if(!current)return false;
        if(inputs?.length){if(!granted.get(current.id)?.has(id))return false;}
        else{if(!materialPermissions.has(current.ref))materialPermissions.set(current.ref,await this.materialExposure(current,'memory',policy));if(!materialPermissions.get(current.ref))return false;}
      }else if(!await this.captureExposure(record,'memory',policy,'capture'))return false;
    }
    return !heads.size||Boolean(await this.materials?.processingHeadsCurrent(heads));
  }
  /** These are the host member vectors actually serialized in memoryWork,
   * including declaration prose shared by the lossless wire dictionaries. */
  async memoryCatalogMetadata(task:unknown):Promise<MemoryCatalogMetadataReceipt|undefined> {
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
    const liveSourceContextDependencies=await asyncFilter(sourceContextDependencies,async pin=>await sourceContextDependenciesCurrent(this.sources.contexts,[pin]));
    return {complete,members:[...members.values()],sourceContextDependencies,liveSourceContextDependencies};
  }
  /** Fresh metadata only: a new unread body revision can retire its old read
   * grant without changing a still-readable source/Material declaration. */
  async memoryCatalogMetadataAllowed(receipt:MemoryCatalogMetadataReceipt,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy):Promise<boolean> {
    const read=()=>this.checkCatalogMetadata(receipt,policy);
    return this.materials?this.materials.withReadMetadata(read,true):read();
  }
  private async checkCatalogMetadata(receipt:MemoryCatalogMetadataReceipt,policy:EvidenceExposurePolicy){
    if(!receipt.complete||!await sourceContextDeclarationsIntact(this.sources.contexts,receipt.sourceContextDependencies)||!await sourceContextDependenciesCurrent(this.sources.contexts,receipt.liveSourceContextDependencies))return false;
    const ids=[...new Set(receipt.members.map(member=>member.id))],encoded=JSON.stringify(ids),db=this.store.db;
    const anchors=new Map(this.materials?(await db.all("SELECT e.content_text AS id,e.item_id AS material_id FROM jsonb_array_elements_text($1::jsonb) wanted JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'",[encoded])).map(row=>[String(row.id),String(row.material_id)]):[]);
    const chunks=new Map(this.files?(await db.all('SELECT c.id,c.item_id AS capture_id FROM jsonb_array_elements_text($1::jsonb) wanted JOIN item_chunks c ON c.id=wanted.value',[encoded])).map(row=>[String(row.id),String(row.capture_id)]):[]);
    const captures=new Map((await this.store.evidenceMetadata([...ids,...chunks.values()])).map(record=>[record.id,record]));
    const currentMaterials=await this.materials?.authorizationMetadataFor([...anchors.values()]);
    const batch=currentMaterials?await this.memoryBatch([...currentMaterials.values()].flatMap(m=>m?[m]:[])):undefined;
    const permissions=new Map<string,boolean>();
    const rawIds:string[]=[];
    for(const member of receipt.members){
      const materialId=anchors.get(member.id);
      if(member.materialId&&member.materialId!==materialId)return false;
      if(materialId){
        const current=currentMaterials?.get(materialId);if(!current||member.sourceId&&member.sourceId!==current.origin.sourceId)return false;
        if(!permissions.has(materialId))permissions.set(materialId,await this.materialExposure(current,'memory',policy,undefined,true,undefined,true,false,batch));
        if(!permissions.get(materialId))return false;
      }else rawIds.push(member.id);
    }
    if(!await this.contextDependenciesAllowed(rawIds,policy))return false;
    // The existing resolver joins only current manifests/declaration stores;
    // these placeholder records never load original or derived body payloads.
    const records=ids.map(id=>({...captures.get(id)??captures.get(chunks.get(id)??''),id,ocrText:''}) as CaptureRecord),contexts=await this.materials?.contextsForEvidence(records);
    if(!contexts&&receipt.members.some(member=>member.attribution!==undefined))return false;
    const currentContexts=new Map(ids.map((id,index)=>[id,contexts?.[index]&&attributionMetadata(attributionContextSchema.parse(contexts[index]))]));
    return receipt.members.every(member=>member.attribution===undefined||member.attribution===currentContexts.get(member.id));
  }
  private async materialMembersAvailable(material:MaterialRecord,metadataOnly=false,allowPausedSource=false,batch?:EvidenceBatchViews):Promise<boolean> {
    if(!this.materials)return false;
    const members=batch?.workbenchMembers?undefined:batch?.scoped.get(material.ref);
    for(let offset=0;offset<material.memberCount;offset+=200){
      const items=members?.length===material.memberCount?members.slice(offset,offset+200):(await this.materials.members(material.ref,{offset,limit:200})).items;
      if(items.length!==Math.min(200,material.memberCount-offset))return false;
      if(batch?.workbenchMembers&&await this.workbenchMemberPage(items,'availability'))continue;
      for(const member of items){
        if(member.kind==='capture'){
          const id=evidenceRefId(member.ref,'capture');if(!id)return false;
          if(batch?.nonFiles?.has(id))continue;
          if(!await fileAttachmentAvailable(this.store,id,metadataOnly))return false;
          if(await this.files?.fileForRead(id)&&!(allowPausedSource?await this.files!.retainedMemoryFile(id):await this.files!.readableFile(id)))return false;
        }
      }
    }
    return true;
  }
  private async captureExposure(record:CaptureRecord,operation:EvidenceOperation,policy:EvidenceExposurePolicy,representation:EvidenceRepresentation='capture',metadataOnly=false,materialAccess?:Map<string,boolean>,allowPausedSource=false,batch?:EvidenceBatchViews){
    const nonFile=batch?.nonFiles?.has(record.id);
    if(!nonFile&&!await fileAttachmentAvailable(this.store,record.id,metadataOnly))return false;
    const fileId=nonFile?undefined:await this.files?.fileForRead(record.id);
    // An exact image id can name a retained immutable historical original.
    // This does not admit historical files into discovery or redirect to the
    // latest version; the existing source/retention authority still decides.
    if(fileId&&!(allowPausedSource?await this.files!.retainedMemoryFile(record.id):await this.files!.readableFile(record.id))&&!(representation==='image'&&fileId===record.id&&await this.files!.readableHistoricalFile(fileId)))return false;
    const provenance=record.provenance,materialRef=provenance?.uri?.startsWith('material:')?provenance.uri.split('#')[0]:undefined;
    const material=materialRef?await this.materials?.get(materialRef):undefined;
    if(materialRef){
      // A pinned old Material body remains in the owner archive, but a model
      // can read only anchors still active in the current formal revision.
      // Coding append keeps unchanged prefix anchors active across revisions.
      if(!material)return false;
      const current=await this.materials?.get(material.id);
      if(!current||!batch?.currentMaterials?.has(record.id)&&!await this.materials?.isCurrentEvidence(record.id))return false;
      // A single synchronous evidence read can share the current Material's
      // policy result. Each anchor still proves its own currentness.
      const key=JSON.stringify([current.ref,operation,metadataOnly,allowPausedSource]);
      const cached=materialAccess?.get(key);if(cached!==undefined)return cached;
      const allowed=await this.materialExposure(current,operation,policy,undefined,false,undefined,metadataOnly,allowPausedSource,batch);
      materialAccess?.set(key,allowed);return allowed;
    }
    // A tombstone revokes model access to every historical revision of that
    // source item. Owner archive/history APIs can still inspect those bytes.
    if(await this.isSourceTombstoned(provenance?.sourceId,provenance?.externalId)&&(!fileId||representation==='image'))return false;
    return this.capturePolicy(record,operation,policy,representation);
  }
  private async capturePolicy(record:CaptureRecord,operation:EvidenceOperation,policy:EvidenceExposurePolicy,representation:EvidenceRepresentation,batch?:EvidenceBatchViews){
    const provenance=record.provenance;
    const sourceKind=record.source==='screen'||record.source==='ui_page'?'screen':provenance?.document?.coding?'coding-agent':await this.sourceKind(provenance?.sourceId,record.source,batch?.sourceKinds);
    const phase:EvidencePhase=record.ocr?.status==='pending'?'pending':record.ocr?.status==='failed'?'partial':'complete';
    return await this.exposureAllows({sourceKind,sourceId:provenance?.sourceId,deviceId:record.deviceId,representation,operation,phase},policy,batch?.routes);
  }
  /** The built-in authored organizer binds a logical Material to one current
   * owner capture. A string prefix alone is never an authorization claim. */
  private async authoredMaterialOriginal(material:MaterialRecord,metadataOnly=false):Promise<CaptureRecord|undefined> {
    if(!this.materials||material.memberCount!==1||!material.origin.sourceId.startsWith('authored:'))return;
    const owners=await this.store.db.all("SELECT revision AS organizer_id,(metadata_json#>>'{version}') AS version,(metadata_json#>>'{group_json}') AS group_json FROM pipeline_work_queue WHERE kind='mo_group' AND item_id=$1 AND current",[material.id]) as
      {organizer_id:string;version:string;group_json:string}[];
    if(owners.length!==1||owners[0].organizer_id!=='mote.authored-record'||!['3','4'].includes(owners[0].version))return;
    let group:{deviceId?:unknown;captureId?:unknown};
    try{group=JSON.parse(owners[0].group_json);}catch{return;}
    if(typeof group.deviceId!=='string'||typeof group.captureId!=='string')return;
    const expectedSource='authored:'+createHash('sha256').update(JSON.stringify(group.deviceId)).digest('hex');
    if(material.origin.sourceId!==expectedSource||material.origin.externalId!==group.captureId||
      material.origin.deviceId!==group.deviceId||material.id!==materialId(expectedSource,group.captureId))return;
    const members=(await this.materials.members(material.ref,{limit:2})).items;
    if(members.length!==1||members[0].kind!=='capture'||evidenceRefId(members[0].ref,'capture')!==group.captureId)return;
    const original=(metadataOnly?await this.store.evidenceMetadata([group.captureId]):await this.store.evidence([group.captureId]))[0];
    if(!original||!await this.store.isCurrentEvidence(original.id)||original.deviceId!==group.deviceId||
      original.provenance||material.kind!==`mote.${original.source}`)return;
    return original;
  }
  private async materialExposure(material:MaterialRecord,operation:EvidenceOperation,policy:EvidenceExposurePolicy,required?:readonly string[],planning=false,selectionReady?:boolean,metadataOnly=false,allowPausedSource=false,batch?:EvidenceBatchViews){
    if(!await this.derivedMaterialAllowed(material,policy))return false;
    // Reject a Coding projection that does not declare the current clean
    // dialogue contract before any model exposure.
    if(material.kind==='mote.coding-session'&&material.schemaVersion<CODING_DIALOGUE_SCHEMA_VERSION)return false;
    const available=batch?.membersAllowed?.get(material.ref)??await this.materialMembersAvailable(material,metadataOnly,allowPausedSource,batch);
    batch?.membersAllowed?.set(material.ref,available);
    if(!available)return false;
    if(!planning&&required&&!(selectionReady??(await this.materials?.input(material.ref,required))?.ready))return false;
    let selected:{kind:string;routes:readonly RecipeExposureRoute[]|undefined}|undefined;
    if(operation==='memory'&&this.sourceItemRecipes){
      const original=await this.authoredMaterialOriginal(material,metadataOnly);
      if(original){
        if(!await this.captureExposure(original,'memory',policy,'capture',metadataOnly))return false;
      }else if((planning||required)&&batch?.memoryRoutes?.has(material.origin.sourceId)){
        selected=batch.memoryRoutes.get(material.origin.sourceId);
      }else{
        try{
          const source=await this.sources.getSource(material.origin.sourceId),pipeline=await this.sourcePipelines?.selectionForRead(source);
          if(planning||required){
            // The named input is already checked. Resolve this source and
            // pipeline once for the decision, with a fresh recipe identity.
            selected={kind:source.kind,routes:await this.selectedRoutes(material.origin.sourceId,source.kind,pipeline)};
            batch?.memoryRoutes?.set(material.origin.sourceId,selected);
          }else{
            if(pipeline&&!materialDependencyStatus(material,(await this.sourcePipelines!.options(source.id)).memoryDependencies??pipeline.memoryDependencies??['material']).ready)return false;
            if(pipeline?.storage!=='conversation'&&!await this.materialMemoryReady?.(material.ref))return false;
          }
        }catch(error){
          if(error instanceof StoreError?error.statusCode>=500:error instanceof Error&&'code' in error)throw error;
          return false;
        }
      }
    }
    // A ready field body is the entire authorized visible-window input, while
    // the source document remains partial. Do not grant whole-material reads
    // or change query coverage merely to admit this bounded Memory input.
    const readyPageBody=operation==='memory'&&['mote.ui-page-object','mote.capture-event','mote.activity-window'].includes(material.kind)&&
      material.coverage.state==='partial'&&material.coverage.reason==='visible_window'&&
      required?.length===1&&['source-body','daily-events'].includes(required[0]);
    const phase=planning||readyPageBody?'complete':required&&material.coverage.state==='pending'?'partial':material.coverage.state;
    const context:EvidenceExposureContext={sourceKind:selected?.kind??await this.materialKind(material,batch?.sourceKinds),sourceId:material.origin.sourceId,representation:'material',operation,phase};
    return selected?await policy.allows(context,selected.routes):await this.exposureAllows(context,policy,batch?.routes);
  }
  private async agentSegments(input:Parameters<Store['archive']['page']>[0],policy:EvidenceExposurePolicy,operation:EvidenceOperation='discover'){
    const args=input??{};
    const page=await this.segments(args);
    return {...page,items:await asyncFilter(page.items,async item=>{
      const originals=await this.artifactMembers(item.id,item.revision,args);if(!originals)return false;
      const phase:EvidencePhase=item.metadata?.complete===true?'complete':'partial';
      return await asyncEvery(originals.members,async id=>{
        const record=await scopeRecord(this.store,id)??(await this.materials?.evidence([id]))?.[0];
        if(!record)return false;
        const anchor=this.materials&&await this.store.db.get("SELECT item_id AS material_id FROM material_state WHERE id=$1 AND kind='material_evidence'",[`me:${id}`]);
        const material=anchor&&await this.materials?.get(String(anchor.material_id));
        if(material?.kind==='mote.coding-session'&&material.schemaVersion<CODING_DIALOGUE_SCHEMA_VERSION)return false;
        const sourceKind=record.source==='screen'||record.source==='ui_page'?'screen':record.provenance?.document?.coding?'coding-agent':await this.sourceKind(record.provenance?.sourceId,record.source);
        return await this.exposureAllows({sourceKind,sourceId:record.provenance?.sourceId,representation:'segment',operation,phase},policy);
      });
    })};
  }
  /** An ordinary source item is represented by its Material only after the
   * published revision includes the current source head. A newer receipt is
   * still discoverable as raw evidence while its organizer job catches up. */
  private async sourceItemMaterial(record:CaptureRecord,scope:Range):Promise<MaterialRecord|undefined> {
    const original=(record as CaptureRecord&{fileEvidence?:{captureId:string}}).fileEvidence?.captureId??record.id;
    const linked=await fileAttachmentParent(this.store,original),p=linked?.record.provenance??record.provenance;
    if(!this.materials||!p||p.document?.coding||p.uri?.startsWith('material:'))return;
    try{
      const head=await this.sources.getItem(p.sourceId,p.externalId);
      const parent=linked?.record.id??original;
      if(!head||head.deleted||head.captureId!==parent)return;
      const material=await this.materials.get(materialId(p.sourceId,p.externalId));
      if(!material||material.origin.sourceId!==p.sourceId||material.origin.externalId!==p.externalId)return;
      return (await this.materialHead(material,scope))?.id===head.captureId?material:undefined;
    }catch{return;}
  }
  /** Image products are formal navigation, including when OCR is empty. Keep
   * ordinary native files on their existing file/chunk path; an image card
   * still needs evidence expansion and a separate authorized pixel read. */
  private async queryItemMaterial(record:CaptureRecord,scope:Range):Promise<MaterialRecord|undefined> {
    const file=await this.files?.fileForRead(record.id);
    if(file&&!await fileAttachmentParent(this.store,file)&&!(await this.files!.detail(file,false)).item.mimeType?.startsWith('image/'))return;
    return await this.sourceItemMaterial(record,scope);
  }
  /** Owner navigation uses current stored anchor or source-head relationships.
   * Neither an upstream URI nor captured prose can name another Material. */
  async currentMemoryMaterialRef(record:CaptureRecord):Promise<string|undefined> {
    const anchor=this.materials&&await this.store.db.get("SELECT item_id AS material_id FROM material_state WHERE id=$1 AND kind='material_evidence'",[`me:${record.id}`]);
    if(anchor){const material=await this.materials!.get(String(anchor.material_id));return material&&await this.materials!.isCurrentEvidence(record.id)?material.ref:undefined;}
    return (await this.sourceItemMaterial(record,{}))?.ref;
  }
  private async materialHead(material:MaterialRecord,scope:Range,scopedMembers?:MaterialMember[]):Promise<CaptureRecord|undefined> {
    if(!this.materials||material.memberCount>101)return;
    const members=scopedMembers??(await this.scopedMaterial(material.ref,scope))?.members;
    if(!members)return;
    try{
      // Only the current source identity is needed. Scope and provenance
      // still come from the live capture, without opening its body or OCR.
      const head=await this.store.db.get("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_head' AND item_id=$1 AND revision=$2 AND current",[material.origin.sourceId,material.origin.externalId]) as {capture_id:string}|undefined;
      if(!head)return;
      if(members.length!==material.memberCount||!members.some(member=>member.kind==='capture'&&evidenceRefId(member.ref,'capture')===head.capture_id))return;
      for(const member of members){const id=member.kind==='capture'&&evidenceRefId(member.ref,'capture');if(!id||id!==head.capture_id&&(await fileAttachmentParent(this.store,id))?.record.id!==head.capture_id)return;}
      const record=await scopeRecord(this.store,head.capture_id,true);
      return record?.provenance&&withinEvidenceScope(record,scope)?record:undefined;
    }catch{return;}
  }
  private async pickMaterialAnchor(material:MaterialRecord,query?:string,selected?:CaptureRecord):Promise<CaptureRecord|undefined> {
    if(!this.materials)return;
    if(selected)return selected;
    const candidates=await asyncFlatMap(await this.materials.evidence((await asyncFilter((await this.materials.cardEvidenceIds(material.ref)),async id=>await this.materials!.isCurrentEvidence(id))).slice(0,query?64:1)),async record=>{const current=await this.currentMaterialAnchor(record,material);return current?[current]:[];});
    const needle=query?.trim().toLocaleLowerCase();
    return (needle?candidates.find(row=>row.ocrText.toLocaleLowerCase().includes(needle)):undefined)??candidates[0];
  }
  private async materialCard(material:MaterialRecord,head:CaptureRecord,query?:string,selected?:CaptureRecord):Promise<CaptureRecord|undefined> {
    const anchor=await this.pickMaterialAnchor(material,query,selected);
    if(!anchor?.provenance?.uri||!head.provenance)return;
    const p=head.provenance;
    return {...anchor,deviceId:head.deviceId,deviceName:head.deviceName,platform:head.platform,
      capturedAt:head.capturedAt,durationMs:head.durationMs,source:head.source,appId:head.appId,appName:head.appName,
      windowTitle:material.title,privacy:head.privacy,
      provenance:{sourceId:p.sourceId,externalId:p.externalId,revision:p.revision,layer:'derived',deleted:false,
        uri:anchor.provenance.uri,...(p.calendar?{calendar:p.calendar}:{}),...(p.document?{document:p.document}:{})}};
  }
  private async materialView(material:MaterialRecord,scope:Range,query?:string):Promise<CaptureRecord|undefined> {
    if(!await this.scopedMaterial(material.ref,scope)||!this.materials)return;
    const head=await this.materialHead(material,scope);
    if(head)return await this.materialCard(material,head,query);
    const anchor=await this.pickMaterialAnchor(material,query);
    if(!anchor?.provenance?.uri)return;
    return {...anchor,source:material.kind==='mote.screen-segment'?'screen':anchor.source,
      windowTitle:material.title,appName:material.title,
      provenance:{...anchor.provenance,externalId:material.origin.externalId,layer:'derived'}};
  }
  private async materialIndexedForQuery(material:MaterialRecord,query:string){
    if(material.coverage.reason==='source_evidence_changed')return false;
    const row=await this.store.db.get(`SELECT h.id FROM material_state h JOIN material_state s ON s.id='mat_srch:'||h.item_id AND s.kind='material_searchable'
      WHERE h.id=$1 AND h.kind='material_head' AND h.revision=$2 AND h.current`,[`mh:${material.id}`,material.revision]) as {id:string}|undefined;
    if(!row)return false;
    for(const term of query.trim().split(/\s+/u).filter(Boolean)){
      const matched=
        await this.store.db.get(`SELECT 1 FROM material_state b
          LEFT JOIN item_chunks sc ON sc.id=(b.metadata_json#>>'{source_chunk_id}')
          LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
          WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$2 AND strpos(lower(COALESCE(sc.content_text,p.content_text,'')),lower($3))>0 LIMIT 1`,[material.id,material.revision,term]);
      if(!matched)return false;
    }
    return true;
  }
  /** Stateless, scope-bound model query pages. Formal Materials are visited first,
   * then current raw captures, then unassembled file chunks. Every candidate is
   * checked against the same query audience policy before it enters a page. */
  async queryPage(args:Range&{query?:string},mode:'browse'|'search'|'retrieve'='search'){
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
        const page=await this.materials!.list({query:query||undefined,sourceId:args.sourceId,deviceId:args.deviceId,
          after:args.after,before:args.before,cursor:inner??undefined,limit:100});
        if(!page.items.length){phase='capture';inner=null;continue;}
        for(const material of page.items){
          scanned++;inner=materialPosition(material);
          if(await this.materialExposure(material,'discover',defaultEvidenceExposurePolicy)){
            const card=await this.materialView(material,args,query||undefined);
            if(card&&await this.captureExposure(card,'discover',defaultEvidenceExposurePolicy))selected.push(card);
          }
          if(selected.length===limit)break;
        }
        if(inner===materialPosition(page.items.at(-1)!)&&!page.nextCursor){phase='capture';inner=null;}
        continue;
      }
      if(phase==='capture'){
        const page=query?await this.store.searchPage({...range,cursor:inner??undefined}):await this.store.list({...range,cursor:inner??undefined});
        if(!page.items.length){phase='file';inner=null;continue;}
        for(const record of page.items){
          scanned++;inner=position(record);
          const material=await this.sourceItemMaterial(record,args);
          if(material){
            if(query&&!await this.materialIndexedForQuery(material,query)){
              const card=await this.materialCard(material,record,query);
              if(card&&withinEvidenceScope(card,args)&&await this.captureExposure(card,'discover',defaultEvidenceExposurePolicy))selected.push(card);
            }
          }else if(await this.captureExposure(record,'discover',defaultEvidenceExposurePolicy))selected.push(record);
          if(selected.length===limit)break;
        }
        if(inner===position(page.items.at(-1)!)&&!page.nextCursor){phase='file';inner=null;}
        continue;
      }
      const page=await this.files?.searchPage({...range,cursor:inner??undefined});
      if(!page?.items.length){done=true;break;}
      for(const record of page.items){
        scanned++;inner=position(record);
        if(!await this.sourceItemMaterial(record,args)&&await this.captureExposure(record,'discover',defaultEvidenceExposurePolicy))selected.push(record);
        if(selected.length===limit)break;
      }
      if(inner===position(page.items.at(-1)!)&&!page.nextCursor)done=true;
    }
    const nextCursor=done?null:Buffer.from(JSON.stringify({v:1,hash,phase,inner})).toString('base64url');
    return {items:await this.context(selected),nextCursor,truncated:nextCursor!==null,scanned,
      retrieval:{mode:'paged-lexical' as const,degraded:false,exposure:{policy:'declared',scannedCandidates:scanned}}};
  }
  private async agentSearch(args:Range&{query?:string},policy:EvidenceExposurePolicy,operation:EvidenceOperation='discover'){
    const limit=Math.min(200,Math.max(1,args.limit??50));
    // Overfetch a bounded candidate set so suppressed samples do not consume the
    // entire result page. The original search remains available to owner APIs.
    const results=await this.search({...args,limit:200});
    const cards=new Map<string,{material:MaterialRecord;card:CaptureRecord}>(),fallback:CaptureRecord[]=[];
    let excluded=0,suppressed=0;
    const addMaterial=async (material:MaterialRecord)=>{
      if(cards.has(material.ref)||!await this.materialExposure(material,operation,policy))return;
      const card=await this.materialView(material,args,args.query);
      if(!card||!await this.captureExposure(card,operation,policy))return;
      cards.set(material.ref,{material,card});
    };
    for(const record of results){
      const material=await this.queryItemMaterial(record,args);
      if(material){
        suppressed++;
        await addMaterial(material);
      }else if(await this.captureExposure(record,operation,policy))fallback.push(record);
      else excluded++;
    }
    // A processed text block may match even when the original capture did not.
    // Query the formal Material index as a separate, scoped retrieval channel.
    if(args.query&&this.materials){
      const page=await this.materialCatalog({...args,query:args.query,limit:100});
      for(const material of page.items){
        await addMaterial(material);
      }
    }
    // Only an actual, authorized hit can replace a desktop result. Resolve
    // immutable membership before ranking, including for the catalog hints.
    const entries=[...cards.values()];
    const pages=[...entries.map(entry=>entry.card),...fallback].flatMap(record=>{
      const browser=record.browserOrigin?.evidence??record.provenance?.providerMeta?.browser;
      return browser&&browser.kind!=='message'?[record.browserOrigin?.originalId??record.id]:[];
    });
    const mirrored=pages.length?await this.materials?.mirroredDesktopRefs(entries.map(entry=>entry.material),pages,args):undefined;
    const materialViews=entries.filter(({material})=>!mirrored?.has(material.ref)).map(({card})=>card);
    const visible=[...materialViews,...fallback].slice(0,limit);
    return Object.assign(visible,{retrieval:{...results.retrieval,
      exposure:{policy:'declared',candidateLimit:200,excludedCandidates:excluded,suppressedByMaterial:suppressed},
      ...(materialViews.length?{materialCatalog:{tool:'material_catalog',matchedRefs:materialViews.slice(0,20).map(row=>row.provenance?.uri?.split('#')[0]),
        sourceIds:[...new Set(materialViews.slice(0,20).map(row=>row.provenance?.sourceId).filter((id):id is string=>Boolean(id)))]}}:{})}});
  }
  private async agentTimeline(args:Range,policy:EvidenceExposurePolicy,operation:EvidenceOperation='discover'){
    const limit=Math.min(100,Math.max(1,args.limit??50)),items:CaptureRecord[]=[];
    let cursor=args.cursor,nextCursor:string|null=null;
    // A raw capture cursor remains valid after filtering. Stop after a bounded
    // scan and return the cursor even when a window contains only screenshots.
    for(let scan=0;scan<20;scan++){
      const page=await this.store.list({...args,cursor,limit:200,includeTotal:false});
      for(let index=0;index<page.items.length;index++){
        const record=page.items[index];
        const material=await this.queryItemMaterial(record,args);
        // Visit a composed source once at its parent position, including across
        // page boundaries. Attachment processing receipts are not new activity.
        if(material&&await fileAttachmentParent(this.store,record.id))continue;
        const view=material?await this.materialCard(material,record):record;
        if(!view||!await this.captureExposure(view,operation,policy))continue;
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
  private async codingActivitySummary(sourceId:string,scope:Range,policy:EvidenceExposurePolicy,op:EvidenceOperation){
    if(!this.materials)return;
    let totalSessions=0,interactiveSessions=0,singleTurnSessions=0,emptySessions=0,cursor:string|undefined,truncated=false;
    const refs:string[]=[];
    for(let pages=0;pages<2;pages++){
      const page=await this.materialCatalog({...scope,sourceId,kind:'mote.coding-session',cursor,limit:100});
      const visible=await asyncFilter(page.items,async material=>await this.materialExposure(material,op,policy));
      if(visible.length){
        const ids=visible.map(material=>material.id);
        const byMaterial=new Map<string,string[]>();
        const versionRows=await this.store.db.all(`SELECT v.item_id AS material_id,(v.metadata_json#>>'{locator}') AS locator FROM material_state v
          JOIN material_state h ON h.id='mh:'||v.item_id AND h.kind='material_head'
          WHERE v.kind='material_block_version' AND v.item_id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))
            AND CAST((v.metadata_json#>>'{from_sequence}') AS INTEGER)<=CAST((h.metadata_json#>>'{sequence}') AS INTEGER) AND ((v.metadata_json#>>'{until_sequence}') IS NULL OR CAST((v.metadata_json#>>'{until_sequence}') AS INTEGER)>CAST((h.metadata_json#>>'{sequence}') AS INTEGER))`,[JSON.stringify(ids)]) as {material_id:string;locator?:unknown}[];
        for(const row of versionRows){
          if(typeof row.locator!=='string')continue;
          const list=byMaterial.get(row.material_id)??[];
          list.push(row.locator);byMaterial.set(row.material_id,list);
        }
        const missing=visible.filter(material=>!byMaterial.has(material.id));
        if(missing.length){
          const fallbackRows=await this.store.db.all(`SELECT b.item_id AS material_id,b.revision,(b.metadata_json#>>'{locator}') AS locator FROM material_state b
            WHERE b.kind='material_block' AND b.item_id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))`,[JSON.stringify(missing.map(m=>m.id))]) as {material_id:string;revision:string;locator?:unknown}[];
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
  private async visibleWorkbenchMemories(cards:readonly Memory[],links:ReadonlyMap<string,string[]>,scope:Range,exposure:MemoryExposure){
    const shared=new Map<string,MemoryLineageBatch>(),batch=memoryLineageBatch();
    const visible=(card:Memory)=>this.memoryPageCardVisible(card,links.get(card.id),scope,exposure,shared.get(card.id)??'workbenchCard');
    // A block's links need not include every member of its Material. Only
    // direct captures can share proofs, and only within this visibility pass.
    const direct=await asyncFilter(cards,async card=>{
      const ids=links.get(card.id);
      return ids?.length&&ids.length===card.evidenceIds.length&&ids.every(id=>card.evidenceIds.includes(id))&&
        !card.evidence.some(e=>!ids.includes(e.id)||e.fileId||e.fileEvidence||e.uri?.startsWith('material:'))&&
        this.memoryCodingScopeMatches(scope,card.scopeRefs)&&await this.memoryDeclarationsCurrent(card.evidence,batch.declarations);
    });
    if(!direct.length)return asyncFilter(cards,visible);
    const ids=[...new Set(direct.flatMap(card=>card.evidenceIds))];
    const prepared=await this.prepareMemoryLineageBatch(direct,ids,scope,batch);
    const {captures}=prepared.batchViews,{byId,ambiguous}=prepared.proofs;
    if(!this.files){
      // Readers without a file service still have to check attachment parents.
      const attachments=await fileAttachmentVersions(this.store,ids);
      prepared.batchViews.nonFiles=new Set(ids.filter(id=>!attachments.has(id)&&byId.get(id)?.source!=='file'));
    }
    for(const card of direct)if(card.evidenceIds.every(id=>{
      const record=byId.get(id),capture=captures?.get(id);
      return record&&capture&&!ambiguous.has(id)&&!record.provenance?.uri?.startsWith('material:')&&
        prepared.batchViews.nonFiles?.has(id)&&record.provenance?.sourceId===capture.provenance?.sourceId&&
        record.provenance?.externalId===capture.provenance?.externalId;
    }))shared.set(card.id,prepared);
    const sharedIds=(group:readonly Memory[])=>[...new Set(group.flatMap(card=>shared.has(card.id)?card.evidenceIds:[]))];
    const origins=sharedIds(direct).flatMap(id=>{
      const p=byId.get(id)?.provenance;
      return p?.sourceId&&p.externalId?[{sourceId:p.sourceId,externalId:p.externalId}]:[];
    });
    prepared.directCaptures={tombstoned:await this.sources.tombstonedItems(origins)};
    prepared.batchViews.routes=new Map();
    const allowed=await asyncFilter(cards,visible);
    // An earlier policy lookup can supersede a later capture in this window.
    // Check live IDs after authorization, before counting cards toward the limit.
    const current=await this.store.currentEvidenceIds(sharedIds(allowed));
    return allowed.filter(card=>!shared.has(card.id)||card.evidenceIds.every(id=>current.has(id)));
  }
  private async memoryPageCardVisible(card:Memory,dependencies:string[]|undefined,scope:Range,exposure:MemoryExposure,batch:MemoryLineageBatch|'workbenchCard'){
    const lineage=await this.memoryLineage(card,dependencies??[]);
    const isolated=batch==='workbenchCard',checks=isolated?memoryLineageBatch():batch;
    if(isolated)checks.batchViews.workbenchMembers=true;
    const read=()=>this.memoryLineageVisible(card,lineage,scope,false,exposure,exposure.operation==='memory',checks);
    return this.withReadMetadata(read,isolated);
  }
  async workbenchMemoryDetails(scope:QueryScope,options:{id?:string;limit:number}){
    // Refills share the catalog scan budget. Each pass still resolves fresh proofs.
    const budget={pagesLeft:MEMORY_SCAN_PAGES};
    const discovery:MemoryExposure=Object.freeze({policy:defaultEvidenceExposurePolicy,operation:'discover',[workbenchDiscovery]:budget});
    let items:Memory[]=[],cursor:string|undefined;
    for(;;){
      const page=await readCurrentMemoryDetails({
        memoryPageAsync:args=>this.memoryPageAsync(args,false,discovery),
      },scope,{...options,cursor,limit:options.limit-items.length});
      // A refill can also invalidate earlier pins. Recheck the assembled page
      // independently and resume after the last candidate consumed.
      items=await this.recheckCurrentMemories([...items,...page.items],scope);
      if(options.id||items.length===options.limit||!page.nextCursor||page.nextCursor===cursor||budget.pagesLeft===0)
        return {...page,items};
      cursor=page.nextCursor;
    }
  }
  /** Recheck the exact details without carrying original or authorization
   * snapshots across the async read. */
  private async recheckCurrentMemories(items:readonly Memory[],scope:QueryScope):Promise<Memory[]>{
    this.assertOpen();
    if(!items.length||scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0)return [];
    const {kind,...bounds}=scope;
    const filter:MemoryPageArgs={...bounds,status:'published',layer:'memory',includeHistory:false,includeStale:false,excludeWithdrawn:true};
    const exposure:MemoryExposure={policy:defaultEvidenceExposurePolicy,operation:'discover'};
    const matches=(card:Memory,pin?:Memory)=>pin!==undefined&&pin.version===card.version&&pin.fingerprint===card.fingerprint;
    const read=async()=>{
      const current=await this.memories.getMany(items.map(card=>card.id),filter);
      const candidates=await this.memoryCatalogCandidates(items.flatMap(pin=>{
        const card=current.get(pin.id);
        return card&&matches(card,pin)?[card]:[];
      }),filter,false);
      if(!candidates.length)return [];
      const links=await this.memoryDependencyIds(candidates.map(card=>card.id));
      const visible=await this.visibleWorkbenchMemories(candidates,links,filter,exposure);
      const present=await this.memoryListStillPresent(visible,false);
      // A correction or a validity boundary can intervene during lineage checks.
      // Let getMany evaluate the current time again and keep the original projection.
      const latest=await this.memories.getMany(present.map(card=>card.id),filter);
      return items.filter(card=>matches(card,latest.get(card.id)));
    };
    return this.withReadMetadata(read,true);
  }
  private async agentMemoryPage(args:MemoryPageArgs,exposure:MemoryExposure){
    return await this.withReadMetadata(async ()=>{
      const limit=Math.min(100,Math.max(1,args.limit??30));
      const items:MemoryListItem[]=[];
      const ownerChat=exposure[ownerChatMemory]===true,workbench=exposure[workbenchDiscovery];
      // Single-pass readers must check dependencies after anchor authorization
      // and skip retired cards before counting them towards the page limit.
      const batch=memoryLineageBatch();
      let cursor=args.cursor;
      const pages=exposure===contextDiscovery?1:(workbench?.pagesLeft??MEMORY_SCAN_PAGES);
      for(let scan=0;scan<pages;scan++){
        if(workbench)workbench.pagesLeft--;
        const page=await this.memoryCatalogPage({...args,level:'overview',cursor,limit:100},ownerChat);
        let index=0;
        while(index<page.items.length){
          // Batch sparse refills even for one slot. Advance only through consumed candidates below.
          const group=workbench?page.items.slice(index,index+Math.max(WORKBENCH_MEMORY_MIN_BATCH,limit-items.length)):page.items;
          const ids=group.map(item=>item.id),dependencies=await this.memoryDependencyIds(ids);
          // Hydration must respect the same validity window as the query.
          const cards=await this.memories.getMany(ids,{asOf:args.asOf,includeHistory:args.includeHistory,
            status:args.status,excludeWithdrawn:true});
          if(ownerChat)batch.paused=await this.memorySourceRevokedIds(ids);
          const visible=workbench?new Set(await this.visibleWorkbenchMemories(
            group.flatMap(item=>cards.get(item.id)??[]),dependencies,args,exposure)):undefined;
          for(const memory of group){
            index++;
            const card=cards.get(memory.id);
            if(!card)continue;
            const allowed=visible?.has(card)??await this.memoryPageCardVisible(card,dependencies.get(card.id),args,exposure,batch);
            if(!allowed)continue;
            items.push(args.level==='detail'?card:memory);
            if(items.length===limit){
              const more=index<page.items.length||page.nextCursor!==null;
              return {items,nextCursor:more?await this.memories.cursorFor(memory.id,args.order):null};
            }
          }
        }
        cursor=page.nextCursor??undefined;
        if(!cursor)return {items,nextCursor:null};
      }
      return {items,nextCursor:cursor??null};
    });
  }
  agent(options:EvidenceReaderAgentOptions):ContextReader {
    const fenced=async <T>(read:()=>T)=>{
      this.assertOpen();
      const value=await read();
      this.assertOpen();
      return value;
    };
    this.assertOpen();
    const {store,sources}=this,{diagnostics}=options;
    const policy=options.exposurePolicy??defaultEvidenceExposurePolicy;
    const operation=(normal:'discover'|'expand'):EvidenceOperation=>options.currentOperation?.()==='memory'?'memory':normal;
    const processingPinAllowed=async (id:string,canonicalRecord?:CaptureRecord)=>{
      const pins=options.currentProcessingEvidence?.();
      if(!pins||!Object.hasOwn(pins,id))return true;
      const canonical=canonicalRecord??(await this.memories.readEvidence([id]))[0];
      return Boolean(canonical&&memoryEvidenceFingerprint(canonical)===pins[id]);
    };
    const episodeAllowed=async (record:CaptureRecord)=>operation('discover')==='discover'&&!record.privacy.excluded&&
      await this.captureExposure(record,'discover',policy,'segment',true)&&await this.captureExposure(record,'expand',policy,'capture',true);
    const contextItems=new ContextReadService(store.db);
    const factAnchors=createFactAnchorScope();
    const originalAllowed=async (record:CaptureRecord,canonicalRecord?:CaptureRecord)=>{
      const member=episodeMemberReadKind(record.id);
      if(member||(record.source==='screen'&&factAnchors.allows(record.id))){
        // A delivered locator still needs live discovery and expansion access,
        // including when re-reading the original to deliver pixels.
        if(member&&(member==='screen')!==(record.source==='screen'))return false;
        if(isSystemInterface(record.appId,record.windowTitle??'',Boolean(record.ocrText?.trim()))||
          isSystemScreenshotSurface({appId:record.appId,appName:record.appName,activityName:record.metadata?.activityName||record.metadata?.uiPage?.activity}))return false;
        return await episodeAllowed(record)&&await store.isCurrentEvidence(record.id)&&(await contextItems.getById(record.id))?.canonicalItemId===null;
      }
      if(record.source!=='screen')return true;
      const pins=options.currentProcessingEvidence?.();
      if(pins&&Object.hasOwn(pins,record.id))return await processingPinAllowed(record.id,canonicalRecord);
      if(this.materials&&await this.store.db.get("SELECT 1 FROM evidence_links m JOIN material_state h ON h.id='mh:'||(m.metadata_json#>>'{material_id}') AND h.kind='material_head' AND h.revision=(m.metadata_json#>>'{revision}') WHERE m.owner_type='material_rev' AND m.target_type='capture' AND m.target_id=$1 AND h.current LIMIT 1",['capture:'+record.id]))return true;
      return Boolean(await this.store.db.get("SELECT 1 FROM item_outputs a,jsonb_array_elements(a.metadata_json->'_inputs') i WHERE a.kind='ctx_artifact' AND (i.value#>>'{id}')=$1 LIMIT 1",[record.id]));
    };
    const boundedEvidenceAllowed=async (record:CaptureRecord,batch?:{canonical:Map<string,CaptureRecord>;selections:Map<MaterialInputPin,boolean>;materialAccess:Map<string,boolean>;inputs?:readonly MaterialInputPin[]})=>{
      const inputs=batch?batch.inputs:options.currentMaterialInputs?.();
      const imageGrant=(options.currentGrantContext?.() as {processingImages?:readonly MemoryImageGrant[]}|undefined)?.processingImages?.find(grant=>grant.id===record.id);
      if((operation('expand')==='memory'||imageGrant)&&inputs?.length&&record.provenance?.uri?.startsWith('material:')){
        const expected=options.currentProcessingEvidence?.()?.[record.id],canonical=expected&&(batch?batch.canonical.get(record.id):(await this.memories.readEvidence([record.id]))[0]);
        if(!canonical||memoryEvidenceFingerprint(canonical)!==expected)return false;
        return await asyncSome(inputs,async pin=>{
          if(!pin.evidenceIds.includes(record.id))return false;
          if(imageGrant&&(pin.materialId!==imageGrant.materialId||pin.fingerprint!==imageGrant.fingerprint||JSON.stringify(pin.required)!==JSON.stringify(imageGrant.required)))return false;
          if(batch?.selections.has(pin))return batch.selections.get(pin)!;
          const material=await this.materials?.get(pin.materialId),selection=material&&await this.materials?.input(material.ref,pin.required);
          const allowed=Boolean(selection?.ready&&selection.fingerprint===pin.fingerprint&&material&&await this.materialExposure(material,'memory',policy,pin.required));
          batch?.selections.set(pin,allowed);return allowed;
        });
      }
      if(!await processingPinAllowed(record.id,batch?.canonical.get(record.id))||!await originalAllowed(record,batch?.canonical.get(record.id)))return false;
      return await this.captureExposure(record,operation('expand'),policy,'capture',false,batch?.materialAccess);
    };
    // Share a scope and exposure check across the anchors on one page. A
    // subsequent tool read gets a fresh batch, including its current heads.
    const readAllowedEvidence=async(ids:string[],scope:Range)=>{
      const read=async ()=>{
        const inputs=options.currentMaterialInputs?.(),canonical=new Map<string,CaptureRecord>();
        if(inputs?.length)for(const record of await this.memories.readEvidence(ids.map(ref=>evidenceRefId(ref,'capture')??ref)))if(!canonical.has(record.id))canonical.set(record.id,record);
        const batch={inputs,canonical,selections:new Map<MaterialInputPin,boolean>(),materialAccess:new Map<string,boolean>()};
        return await this.context(await asyncFilter((await this.evidenceById(ids,scope,{scoped:new Map(),heads:new Map()})),async record=>await boundedEvidenceAllowed(record,batch)));
      };
      return this.materials?await this.materials.withReadMetadata(read):await read();
    };
    const view:ContextReader={
      catalog:async args=>{
        const exposure:MemoryExposure={policy,operation:operation('discover')};
        if(exposure.operation!=='memory'&&options.currentOwnerChat?.())exposure[ownerChatMemory]=true;
        const overviewMaterialRefs:string[]=[],ids=new Set<string>();
        const page=await contextIndexAsync(this.store,{page:async scope=>await this.memoryPageAsync({...scope,asOf:scope?.asOf??options.currentContextTime?.()},false,exposure)},this.sources,args,async scope=>await this.agentSegments(scope,policy,operation('discover')),{
          captureAccess:{allows:episodeAllowed,onMembers:members=>{for(const id of members)ids.add(id);}},
          codingActivity:async (sourceId,scope)=>{
            const stats=await this.codingActivitySummary(sourceId,scope,policy,operation('discover'));
            if(!stats)return;
            overviewMaterialRefs.push(...stats.refs);
            return stats.summary;
          },
        });
        if(ids.size)await options.assertEvidence?.([...ids]);
        let complete=true;
        const recordMemoryDeps=async (memoryId:string)=>{
          const dependencies=await this.store.db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence' AND owner_id=$1",[memoryId]);
          if(!dependencies.length){complete=false;return;}
          ids.add(memoryId);for(const row of dependencies)for(const id of await this.memories.dependencyIds(String(row.evidence_id)))ids.add(id);
        };
        for(const value of page.entries){const entry=value as {layer?:string;id?:string;sourceId?:string;revision?:string;recentItems?:{id?:string}[]};
          if(entry.layer==='source'){if(entry.id)await options.assertSources?.([entry.id]);continue;}
          if(entry.layer==='source_overview'||entry.layer==='memory_overview'){
            if(entry.layer==='source_overview'&&entry.sourceId)await options.assertSources?.([entry.sourceId]);
            for(const item of entry.recentItems??[])if(item.id)await recordMemoryDeps(item.id);
            continue;
          }
          if(!entry.id)continue;
          if(entry.layer==='memory'){await recordMemoryDeps(entry.id);}
          else if(entry.revision){const originals=await this.artifactMembers(entry.id,entry.revision,args);if(!originals){complete=false;continue;}for(const id of originals.members)for(const dependency of await this.memories.dependencyIds(id))ids.add(dependency);
          }else complete=false;
        }
        if(overviewMaterialRefs.length){
          const matDeps=await this.materialDisclosureDependencies(overviewMaterialRefs);
          if(!matDeps.complete)complete=false;
          for(const id of matDeps.ids)ids.add(id);
        }
        return {...page,disclosureDependencies:{version:1 as const,complete,ids:[...ids]}};
      },
      materialCatalog:async args=>{const page=await this.materialCatalog(args),items=await asyncFilter(page.items,async material=>await this.materialExposure(material,operation('discover'),policy));return {...page,items,disclosureDependencies:await this.materialDisclosureDependencies(items.map(item=>item.ref))};},
      materialRead:async args=>{
        const material=await this.materials?.get(args.ref);if(!material||(await this.materials?.get(material.id))?.ref!==material.ref||!await this.materialExposure(material,operation('expand'),policy))throw new StoreError('Material not found in selected scope',404);
        // Each Browser message needs two addresses on the same tool page,
        // its exact block anchor and its received original. Have the normal
        // UTF-16 pager stop before either would fall outside the grant.
        const conversation=material.kind==='mote.browser-conversation';
        const page=await this.materialRead(args,conversation?MATERIAL_ORIGINAL_LIMIT/2:undefined);
        // Compressed screen blocks do not declare a capture OCR offset map.
        const mappedRefs=material.kind==='mote.screen-segment'?[]:page.spans.flatMap(span=>span.evidenceId?[formatEvidenceRef('capture',span.evidenceId)]:[]);
        const originalRefs=[...new Set([...mappedRefs,...page.originalRefs])].slice(0,MATERIAL_ORIGINAL_LIMIT);
        const originals=conversation
          ?await readAllowedEvidence(originalRefs.map(ref=>evidenceRefId(ref,'capture')!),args)
          :await this.context(await asyncFilter((await this.evidence(originalRefs,args)),async record=>await boundedEvidenceAllowed(record)));
        const sourceSpans=page.spans.flatMap(span=>{
          const record=originals.find(record=>record.id===span.evidenceId),offset=span.evidenceOffset;
          if(conversation){
            const origin=record?.browserOrigin;
            const receipt=originals.find(row=>row.id===origin?.originalId);
            const start=span.locator?.textStart??0;
            // Long messages can occupy multiple immutable blocks. Match the
            // declared interval on this receipt, never a search for equal text.
            const observed=receipt?.provenance?.providerMeta?.browser;
            if(!record||origin?.evidence.kind!=='message'||!receipt||observed?.kind!=='message'||
              observed.role!==origin.evidence.role||span.memberIds.length!==1||
              span.memberIds[0]!==receipt.id||typeof start!=='number'||!Number.isSafeInteger(start)||start<0||
              receipt.ocrText.slice(start,start+record.ocrText.length)!==record.ocrText)
              throw new StoreError('Browser message evidence changed during read',409);
          }
          // The organizer's immutable block mapping identifies source offsets.
          // Derived summaries/interpretations and mapping-less capture members
          // remain navigation only and require a separate original read.
          if(!record||record.provenance?.document?.contentRole==='summary'||!Number.isSafeInteger(offset)||offset!<0)return [];
          const body=page.text.slice(span.pageRange.start,span.pageRange.end),length=Math.min(body.length,record.ocrText.length-offset!);
          if(length<1||record.ocrText.slice(offset!,offset!+length)!==body.slice(0,length))return [];
          return [{record,offset:offset!,length}];
        });
        const originalRefsTotal=Math.max(page.originalRefsTotal,new Set([...mappedRefs,...page.originalRefs]).size);
        const originalDependencies=await this.materialDisclosureDependencies([material.ref]);
        const {after,before,deviceId,sourceIds}=args as typeof args&Range;
        const scope:QueryScope={...(sourceIds===undefined?{kind:'all'}:{kind:'selection',sourceIds:[...sourceIds]}),after,before,deviceId};
        const work=args.includeWorkRecords&&sourceSpans.length?await options.materialWorkPage?.(material,scope,sourceSpans.map(({record,offset,length})=>({id:record.id,offset,length}))):undefined;
        if(work?.workRecords.length)await options.assertEvidence?.(work.disclosureDependencies.ids);
        return {...page,originalRefs,originalRefsTotal,originalRefsTruncated:page.originalRefsTruncated||originalRefsTotal>originalRefs.length,sourceSpans,
          ...(work?.workRecords.length?{workRecords:work.workRecords,sourceContextDependencies:work.sourceContextDependencies}:{}),
          disclosureDependencies:work?.workRecords.length?{version:1 as const,complete:originalDependencies.complete&&work.disclosureDependencies.complete,
            ids:[...new Set([...originalDependencies.ids,...work.disclosureDependencies.ids])]}:originalDependencies};
      },
      readImage:async (input)=>{
        const {id,attachmentId}=input;
        await options.assertEvidence?.([id]);
        if(!options.allowQueryImages?.())throw new ContextToolError('image_disclosure_disabled','Original-image access for queries is off. The owner must enable on-demand image access in Central Perception settings before a new query. Do not repeat this image request.','stop');
        const context=options.currentGrantContext?.() as {processingImages?:readonly MemoryImageGrant[]}|undefined;
        if(context?.processingImages?.length){
          const grant=context?.processingImages?.find(grant=>grant.id===id);
          const authorized=async ()=>{
            if(!grant||attachmentId!==undefined||!this.materials||!options.allowQueryImages?.())return;
            const material=await this.materials.get(grant.materialId),selection=material&&await this.materials.input(material.ref,grant.required);
            if(!selection?.ready||selection.fingerprint!==grant.fingerprint||!selection.evidenceIds.includes(id)||
              !await this.materialExposure(material!,'memory',policy,grant.required))return;
            return await memoryImageOriginal(store,grant);
          };
          const original=await authorized();if(!original)throw new StoreError('Image is outside the frozen Memory original scope',404);
          return await readEvidenceImage(store,this.files,this.archivedFiles,{...input,id:original,expectedImageSha256:grant!.originalSha256},async ()=>await authorized()===original);
        }
        const captureId=z.string().uuid().safeParse(id);if(!captureId.success)throw new StoreError('Invalid capture reference');
        const parent=async ()=>{
          const original=await scopeRecord(store,captureId.data);if(original)return original;
          // A source-item Material anchor carries the same attachment metadata.
          // Resolve a current root plus only its host-verified attachment members.
          const anchor=(await this.evidenceById([captureId.data]))[0],ref=anchor?.provenance?.uri?.split('#')[0],material=ref&&await this.materials?.get(ref);
          if(!anchor||!material||!await this.materials?.isCurrentEvidence(captureId.data)||!await this.captureExposure(anchor,operation('expand'),policy))return;
          return await this.materialHead(material,{});
        };
        const selected=await parent();if(!selected)throw new StoreError('Image not found in authorized evidence',404);
        return await readEvidenceImage(store,this.files,this.archivedFiles,{...input,id:selected.id,attachmentId},async ()=>{
          const record=await parent();return Boolean(options.allowQueryImages?.()&&record&&record.id===selected.id&&
            await processingPinAllowed(record.id)&&await originalAllowed(record)&&await this.captureExposure(record,operation('expand'),policy,'image'));
        });
      },
      readFileEvidence:async args=>{const requested=z.string().uuid().parse(args.id),id=await this.files?.readableFile(requested);if(!id)return {status:'unavailable'};const original=(await this.evidenceById([id],args))[0];if(!original||!await this.captureExposure(original,operation('expand'),policy))return {status:'unavailable'};const result=await this.readFileEvidence({...args,id:formatEvidenceRef('capture',id)});return await this.files?.readableFile(requested)===id?result:{status:'unavailable'};},
      fileChunks:async args=>{const parsed=z.string().uuid().safeParse(args.id);if(!parsed.success||!this.files)return [];const id=await this.files!.readableFile(parsed.data);if(!id)return [];const parent=(await this.evidenceById([id],args))[0];if(!parent||!await this.captureExposure(parent,operation('expand'),policy))return [];return await asyncFilter((await this.chunks({...args,id:formatEvidenceRef('capture',id)})),async record=>await this.captureExposure(record,operation('expand'),policy));},
      mediaActivity:async args=>await diagnostics.measure('source','activity',async ()=>{const ids=new Set<string>(),result=await store.mediaActivity(args,id=>ids.add(id));await options.assertEvidence?.([...ids]);return {...result,disclosureDependencies:{version:1 as const,complete:true,ids:[...ids]}};},result=>({count:result.observations})),
      sourceHistory:async args=>await asyncFilter((await this.sourceHistory({...args,id:formatEvidenceRef('capture',z.string().uuid().parse(args.id))})),async record=>await this.captureExposure(record,operation('expand'),policy)),
      sources:async args=>{const page=await browseSourceContexts(store,sources,args);await options.assertSources?.(page.items.map(item=>item.id));return page;},
      sourceContext:async (args:Parameters<NonNullable<ContextReader['sourceContext']>>[0]&Range)=>{
        const pin=parseSourceContextRef(args.sourceContextRef);if(!pin)throw new StoreError('Invalid source context reference');
        if(args.sourceIds!==undefined&&!args.sourceIds.includes(pin.sourceId))throw new StoreError('Source context is outside the selected scope',404);
        await options.assertSources?.([pin.sourceId]);
        const source=await sources.getSource(pin.sourceId);if(args.deviceId&&source.deviceId!==args.deviceId)throw new StoreError('Source context is outside the selected scope',404);
        const contexts=this.sourceContexts,current=await contexts.identity(pin.sourceId);
        if(!current||current.version!==pin.version||current.fingerprint!==pin.fingerprint)throw new ContextToolError('attribution_context_changed','The source description changed. Discover its current sourceContextRef and restart; do not combine versions.','correct_arguments');
        const ownerRelation=source.ownerRelation??'unknown',basis=source.ownerRelation?'owner_source' as const:'default' as const;
        const opened=await contexts.open([pin]);
        return {attributionContext:{version:1,ownerRelation,basis,sourceContexts:opened.length?opened:[pin]}};
      },
      // listItems applies calendar overlap / authored-time semantics; do not replace planned time with capture time.
      sourceItems:async (args:Parameters<NonNullable<ContextReader['sourceItems']>>[0]&Range)=>{const page=await sources.listItems(args),scope={...args};
        const visible=await asyncFlatMap((await this.evidenceById(page.items.map(i=>i.captureId),{deviceId:args.deviceId,sourceIds:args.sourceIds})),async record=>{
          const material=await this.queryItemMaterial(record,scope);
          const view=material?await this.materialCard(material,record):record;
          return view&&await this.captureExposure(view,operation('discover'),policy)?[view]:[];
        });
        return {...page,totalCount:undefined,items:await this.context(visible)};},
      segments:args=>this.agentSegments(args,policy,operation('discover')),
      memories:async args=>{
        if(args.sourceId)await options.assertSources?.([args.sourceId]);
        const id=args.id===undefined?undefined:formatEvidenceRef('memory',z.string().uuid().parse(args.id));
        const exposure:MemoryExposure={policy,operation:operation('discover')};
        if(exposure.operation!=='memory'&&options.currentOwnerChat?.())exposure[ownerChatMemory]=true;
        const page=await this.memoryPageAsync({...args,id,asOf:args.asOf??options.currentContextTime?.(),level:args.id?'detail':'overview'},false,exposure);
        const refs:Memory['evidence']=args.id?page.items.flatMap(item=>'evidence' in item?item.evidence:[]):[];
        const references=refs.map(e=>({id:e.id,capturedAt:e.capturedAt,characters:e.length??0}));
        if(id&&exposure[ownerChatMemory]&&(await this.memorySourceRevokedIds(page.items.map(item=>item.id))).size){
          const items=page.items.map(item=>({...item,evidence:('evidence' in item?item.evidence:[]).map(({quote,offset,length,image,fileEvidence,fileIndex,...proof})=>({...proof,originalAvailable:false}))}));
          return {...page,items,references,...(args.includeEvidence?{sourceSpans:[],sourceCoverage:{references:refs.length,delivered:0,partial:refs.length>0}}:{})};
        }
        if(!args.id||!args.includeEvidence)return {...page,references};
        const sourceSpans:import('@mote/agent').MemorySourceSpan[]=[];
        let partial=false;
        for(const ref of refs){
          if(sourceSpans.length===3){partial=true;break;}
          const record=(await this.evidenceById([ref.id],args))[0],canonical=(await this.memories.readEvidence([ref.id]))[0];
          const offset=ref.offset,quotedLength=ref.length;
          // Verify the stored locator against the original now, not a saved quote.
          // Historical immutable originals remain labelled historical by context().
          if(!record||!canonical||!await boundedEvidenceAllowed(record)||!memoryEvidenceProofMatches(canonical,ref)||canonical.ocrText!==record.ocrText||
            typeof offset!=='number'||typeof quotedLength!=='number'||!Number.isSafeInteger(offset)||!Number.isSafeInteger(quotedLength)||offset<0||quotedLength<1||
            offset+quotedLength>record.ocrText.length||ref.quote!==record.ocrText.slice(offset,offset+quotedLength)){
            partial=true;continue;
          }
          const length=Math.min(quotedLength,2000);if(length<quotedLength)partial=true;
          sourceSpans.push({record:(await this.context([record]))[0],offset,length});
        }
        return {...page,references,sourceSpans,sourceCoverage:{references:refs.length,delivered:sourceSpans.length,partial}};
      },
      search:async args=>await diagnostics.measure('source','search',async()=>{const results=await this.agentSearch(args,policy,operation('discover'));return Object.assign(await this.context(results),{retrieval:results.retrieval});},rows=>({count:rows.length})),timeline:async args=>await diagnostics.measure('source','timeline',async ()=>{const page=await this.agentTimeline(args,policy,operation('discover'));return {...page,items:await this.context(page.items)};},page=>({count:page.items.length})),
      evidence:async args=>await diagnostics.measure('source','evidence',()=>readAllowedEvidence(args.ids,args),rows=>({count:rows.length})),
      activity:async args=>await diagnostics.measure('source','activity',async ()=>{const ids=new Set<string>(),result=await store.activity(args,id=>ids.add(id));await options.assertEvidence?.([...ids]);return {...result,disclosureDependencies:{version:1 as const,complete:true,ids:[...ids]}};},result=>({count:result.captures})),
      facts:async args=>await diagnostics.measure('source','facts',async ()=>{
        const result=await readFactsModel(store,args as FactsReadArgs),ids=[...new Set(result.evidenceIds)];
        await options.assertEvidence?.(ids);
        return factAnchors.issue({...result,disclosureDependencies:{version:1 as const,complete:true,ids}});
      },result=>({count:result.scannedFacts})),
      devices:async(args:Range={})=>await diagnostics.measure('source','devices',async ()=>{
        // A device's latest name/health can come from any of its sources. A
        // source-list grant conveys no authority over that global directory.
        const items=args.sourceIds===undefined?await store.devices():[];
        await options.assertSources?.(items.map(item=>'device:'+item.deviceId));
        return {items,observedAt:new Date().toISOString(),disclosureDependencies:{version:1 as const,complete:true,ids:[]}};
      },page=>({count:page.items.length}))};
    const guarded={} as ContextReader;
    for(const key of Object.keys(view) as (keyof ContextReader)[]){
      const value=view[key];
      if(typeof value!=='function')continue;
      Object.defineProperty(guarded,key,{enumerable:true,value:async (...args:unknown[])=>await fenced(()=>(value as (...values:unknown[])=>unknown).apply(view,args))});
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
  readonly materialMemoryReady?:(ref:string)=>boolean|Promise<boolean>;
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
