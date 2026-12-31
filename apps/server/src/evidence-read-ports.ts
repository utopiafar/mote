import type {CaptureRecord, SourceContextDeclaration} from '@mote/shared';
import type {Range, EvidenceStore as Store} from './evidence-store.js';
import type {MaterialPage, MaterialReadPage} from './materials.js';
import type {Memory} from './memory-schema.js';
import type {MemoryStore,MemoryPageOptions} from './memory.js';
import type {MemoryRecipeBinding} from './memory-strategy-contract.js';
import type {ManualMemoryInputPlanRequest} from './memory-input-plans.js';
import type {MaterialSelection,MaterialSourcePin} from './material-source-pin.js';
import type {EvidenceExposurePolicy, EvidenceOperation} from './evidence-exposure.js';
import type {browseSourceCatalog} from './source-catalog.js';

/** Host archive reads. These are not Agent/MCP disclosure capabilities: those
 * audiences must use the ContextReader adapter and its EvidenceExposure checks. */
export interface CaptureRead {
  evidence(refs:string[], scope?:Range):Promise<CaptureRecord[]>;
  archivedEvidence(refs:string[], scope?:Range):Promise<CaptureRecord[]>;
  imageReference(ref:string, scope?:Range):Promise<(NonNullable<Awaited<ReturnType<Store['imageReference']>>> & {id:string;source:CaptureRecord['source']}) | undefined>;
  context(records:CaptureRecord[]):Promise<CaptureRecord[]>;
}

/** Owner context browsing and exact expansion. Query audiences still require
 * the ContextReader adapter and its disclosure checks. */
export interface CaptureContextRead extends Pick<CaptureRead,'evidence'> {
  records(args:Range & {query?:string}, search?:boolean):Promise<{items:CaptureRecord[];more:boolean;scanned:number}>;
  search(args:Range & {query?:string}):Promise<CaptureRecord[] & {retrieval:{mode:string;degraded:boolean}}>;
  artifact(ref:string, scope?:Range):Promise<{id:string;ref:string;text:string;members:string[]} | undefined>;
}

/** Source catalog reads do not grant capture, Material or Memory bodies. */
export interface SourceFileCatalogRead {
  fileCatalog(sourceId:string, args:Parameters<typeof browseSourceCatalog>[2]):ReturnType<typeof browseSourceCatalog>;
}

/** Formal Material reads keep their existing scoped, revision-pinned identity. */
export interface MaterialRead {
  materialCatalog(args?:Range & {sourceId?:string;kind?:string;query?:string}):Promise<MaterialPage>;
  materialRead(args:Range & {ref:string;offset?:number;length?:number}):Promise<MaterialReadPage & {originalRefs:string[];originalRefsTotal:number;originalRefsTruncated:boolean}>;
}

export type MemoryReadExposure={
  policy:EvidenceExposurePolicy;
  operation:EvidenceOperation;
  /** Let single contextual reads report a scoped original withdrawal as Gone. */
  reportWithdrawn?:boolean;
};
export type MemoryCategoryFilter='standing'|'people'|'matters'|'preference'|'proposed';
export type MemoryReadQuery=MemoryPageOptions & Range & {category?:MemoryCategoryFilter};
export type ContextMemoryRevision={results:string;authority:string;startedAt:number;expiresAt:number};
/** Host-only metadata receipt; it grants neither body disclosure nor extraction. */
export type MemoryCatalogMetadataReceipt={complete:boolean;members:{id:string;materialId?:string;sourceId?:string;attribution?:string}[];sourceContextDependencies:SourceContextDeclaration[];liveSourceContextDependencies?:SourceContextDeclaration[]};

/** The explicit ownerArchive argument preserves owner history access. Query
 * callers retain the current-only defaults and the shared exposure policy. */
export interface MemoryRead {
  memory(ref:string, scope?:Range, ownerArchive?:boolean):Promise<Memory | undefined>;
  memoryPage(args?:MemoryReadQuery, ownerArchive?:boolean):Promise<Awaited<ReturnType<MemoryStore['page']>>>;
  memoryAsync(ref:string, scope?:Range, ownerArchive?:boolean, exposure?:MemoryReadExposure):Promise<Memory | undefined>;
  memoryPageAsync(args?:MemoryReadQuery, ownerArchive?:boolean, exposure?:MemoryReadExposure):Promise<Awaited<ReturnType<MemoryStore['page']>>>;
  assertMemoryReadable(cards:readonly Memory[], policy?:EvidenceExposurePolicy):Promise<void>;
}

export interface MemoryRecordHostState { status:Memory['status']; staleReason?:Memory['staleReason']; updatedAt?:string }
/** Record reads over the canonical stored bodies and their read-only catalog projection. */
export interface MemoryRecordRead {
  memoryRecord(id:string):Promise<Memory>;
  memoryRecordPage(args?:Parameters<MemoryStore['page']>[0]):ReturnType<MemoryStore['page']>;
  memoryRecordCount():Promise<number>;
  memoryRecordText(id:string):Promise<string>;
}

/** Selection validates a fixed host input; it does not grant model disclosure. */
export interface MemoryInputSelection {
  memoryPlanSelection(scope:Range, bindings:readonly MemoryRecipeBinding[], policy?:EvidenceExposurePolicy, evidenceIds?:readonly string[], maximum?:number):Promise<{manualPlans:ManualMemoryInputPlanRequest[];evidenceIds:string[];unavailable:string[]}>;
  memorySelection(scope?:Range, maximum?:number, policy?:EvidenceExposurePolicy, requirements?:readonly (readonly string[] | undefined)[]):Promise<{evidenceIds:string[];waiting:string[];unavailable:string[]}>;
}

export type MemoryMaterialRequest={ref:string;required?:readonly string[]};

/** Live checks made by Memory admission before planning or sending originals. */
export interface MemoryInputAccess extends MemoryInputSelection {
  materialSourcesCurrent(selections:readonly MaterialSelection[]):Promise<boolean[]>;
  materialSourceCurrent(pin:MaterialSourcePin,id:string):Promise<boolean>;
  materialPlanAllowed(id:string,policy?:EvidenceExposurePolicy):Promise<boolean>;
  materialsAllowedForMemory(requests:readonly MemoryMaterialRequest[],policy?:EvidenceExposurePolicy):Promise<boolean>;
  deletionContextAllowed(id:string,policy?:EvidenceExposurePolicy):Promise<boolean>;
}

/** Canonical host lineage/currentness only. A current record is not an
 * authorization to disclose it through a model tool or external transport. */
export interface MemoryEvidenceLineage {
  readEvidence(ids:string[]):Promise<Array<CaptureRecord & {fileEvidence?:unknown}>>;
  readCurrentEvidence(ids:readonly string[]):Promise<Array<CaptureRecord & {fileEvidence?:unknown}>>;
  isCurrentEvidence(id:string):Promise<boolean>;
  dependencyIds(id:string):Promise<string[]>;
}
