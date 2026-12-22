import {serviceContract, type ReplacementPolicy} from '@mote/shared/plugin-contracts';
import type {QueryInput} from '@mote/agent';
import type {CaptureInput, InsightSnapshot, QueryResult} from '@mote/shared';
import type {CaptureRead, CaptureContextRead, MaterialRead, MemoryRead, MemoryInputSelection, MemoryRecordRead} from '../evidence-read-ports.js';
import type {insightResult} from '../insights.js';
import type {QueryScope} from '../query-scope.js';
import type {EvidenceReader} from '../evidence-reader.js';
import type {ContextQuery} from '../context-query.js';
import type {ContextTreeRegistry} from '../context-trees.js';
import type {registerEvidenceRoutes} from '../evidence-routes.js';
import type {IngressService} from '../ingress.js';
import type {MaterialStore} from '../materials.js';
import type {MaterialIndexRuntime} from '../material-index.js';
import type {Indexer} from '../indexer.js';
import type {SourceStore} from '../sources.js';
import type {SourcePipelineRuntime} from '../source-pipelines.js';
import type {ExecutionEngine} from '../execution-engine.js';
import type {BackgroundModelAuthorization} from '../background-model-authorization.js';
import type {ModelAuthorizationHost} from '../model-authorization-host.js';
import type {ArchivedFileStore} from '../archived-files.js';
import type {FileRawReader} from '../file-raw-reader.js';
import type {UsageLedger} from '../usage.js';
import type {PluginCenter} from '../plugin-center.js';
import type {ProcessingRuntime} from '../processing-runtime.js';
import type {MaterialMemoryWork} from '../material-memory-work.js';
import type {MediaAssets} from '../media-assets.js';
import type {MediaPreparation} from '../media-preparation.js';
import type {ImageProcessingPort} from './image-processing-service.js';
import type {MemoryOwnerPublication} from '../features/memory/publication.js';
import type {MemoryAutomation} from '../memory-automation.js';
import type {Conversations} from '../conversations.js';
import type {MemoryTopicsHost} from '../memory-topics-host.js';
import type {AutomaticTopics} from '../automatic-topics.js';
import type {OwnerQuestions} from '../owner-questions.js';
import type {MemoryBindingView} from '@mote/shared';
import type {MemoryStrategiesPort} from '../memory-strategies.js';
import type {MemoryRecipeSettingsPort} from '../memory-recipe-settings.js';
import type {MemoryIntegrationSettingsPort} from '../memory-integration-settings.js';
import type {MemoryPhasePipelinePort} from './memory-phase-pipeline.js';
import type {MemoryLifecycleServicePort} from './memory-lifecycle-service.js';

/** Central-local capabilities. These handles/callbacks are never serialized to Web/Kotlin.
 * Domain owners implement their providers; the host owns loading, selection and lifecycle. This file
 * neither constructs current services nor registers a second host or Manifest. */

declare const commitAuthorityBrand: unique symbol;
/** An opaque reference issued by the authorization platform, never a constructor, callback, serialized grant or proof
 * of permission. Its private brand prevents accidental structural substitution only. */
export interface CommitAuthority { readonly [commitAuthorityBrand]: true }
/** Trusted assembly fixes this authorization service in each writer; consumers cannot supply or
 * select a verifier/issuer with a write call. The authorization platform owns issuance/provenance storage.
 * No issuer registry or runtime authorization implementation is introduced by these contracts. */
export interface CommitAuthorization {
  /** Capture the already admitted request/job's domain grant, never a caller validator. */
  capture(): CommitAuthority;
  /** Synchronously reject unknown, forged, cross-issuer and invalidated references and
   * revalidate the admitted domain grant/fence in trusted context. Writers must also keep
   * resource/action/owner checks against the actual write input in that same transaction;
   * reference validity is not their substitute. Never invoke a consumer-carried validator. */
  assertCurrent(authority: CommitAuthority): void;
}

/** The vault owns SQLite/locks. Repository implementations close over their private SQL;
 * callers receive typed repositories separately, never a database argument or service bag.
 * The writer checks authority via the authorization platform's fixed CommitAuthorization, not a method on
 * the handle. No asynchronous work may run between that domain/fence check and commit. */
export interface VaultTransactions {
  transaction<T>(authority: CommitAuthority, work: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T;
}
export type ArchivedContentRead = Pick<ArchivedFileStore, 'get' | 'read' | 'listForCapture'>;
/** Exact originals, browsing, navigation and tree reads remain independently grantable.
 * The inventory projection contains only the actual ContextQuery's archive/source summaries
 * and latest-Memory timestamp callback, not their underlying repositories or database. */
export type CaptureImageRead = Parameters<typeof registerEvidenceRoutes>[1]['store'];
export type ContextNavigationRead = Pick<EvidenceReader, 'segments' | 'catalogAsync'>;
export type ContextInventoryRead = ConstructorParameters<typeof ContextQuery>[2];
export type ContextTreesRead = Pick<ContextTreeRegistry, 'catalog' | 'page'>;

declare const requestAuthorityBrand: unique symbol;
/** A request reference issued by the authorization platform. The host rejects disallowed routes before dispatch;
 * source content cannot mint a reference and a callback is never its verifier. */
export interface RequestAuthority extends CommitAuthority { readonly [requestAuthorityBrand]: true }
export interface RequestAuthorization {
  authenticate(authorization: string | undefined): RequestAuthority | undefined;
  assertCurrent(authority: RequestAuthority): void;
  assertCapture(authority: RequestAuthority, input: CaptureInput): void;
  assertOwnSource(authority: RequestAuthority, sourceId: string): void;
  assertOwnDevice(authority: RequestAuthority, input: {deviceId: string}): void;
  /** Existing collector platform identity check; this does not admit a write. */
  assertOwnPlatform(authority: RequestAuthority, platform: unknown): void;
}
export type ModelAuthority = Pick<BackgroundModelAuthorization, 'capture' | 'assertCurrent' | 'run'>;
export type ModelAdmission = Pick<ModelAuthorizationHost, 'manual' | 'automatic' | 'assertEvidence' | 'evidenceTriggers'>;

/** The returned v2 receipt means recoverable intake, not processing/Material/Memory readiness.
 * Preserve RecordContext binding in the same transaction as the capture and final authorization
 * domain/fence verification. A consumer callback or consumer-selected issuer is not used. */
export interface CaptureIntake {
  capture(input: CaptureInput, authority: CommitAuthority): ReturnType<IngressService['capture']>;
  captureSettled(inputs: CaptureInput[], authority: CommitAuthority): ReturnType<IngressService['captureSettled']>;
  /** Sync transport: captures whose image bytes are already admitted as
   * content-addressed blobs. The inputs carry the shared policy sentinel view
   * (`imageBase64:'blob'`) for blob-backed items; preparation resolves the
   * referenced blob instead of decoding inline bytes. */
  captureSettledBlobs(inputs: CaptureInput[], blobHashes: ReadonlyMap<string, string>, authority: CommitAuthority): ReturnType<IngressService['captureSettledBlobs']>;
}
export interface SourceIntake {
  sourceItem(sourceId: string, input: Parameters<IngressService['sourceItem']>[1], authority: CommitAuthority): ReturnType<IngressService['sourceItem']>;
  sourceBatch(sourceId: string, input: Parameters<IngressService['sourceBatch']>[1], authority: CommitAuthority): ReturnType<IngressService['sourceBatch']>;
}
export type SourceRepository = Pick<SourceStore, 'register' | 'getSource' | 'listSources' | 'getItem' | 'listItems' | 'history'>;
export type SourceBindings = Pick<SourcePipelineRuntime, 'options' | 'configure' | 'memoryAllowed'>;

export type MaterialRepositoryRead = Pick<MaterialStore, 'get' | 'read' | 'members' | 'input' | 'isCurrentEvidence' | 'contextForEvidence'>;
/** The retrieval/index surface: hybrid search status and reads plus the
 * new-work submission points. Embedding construction and close stay with the
 * retrieval-index owner; consumers receive this port, never the engine. */
export type RetrievalIndex = Pick<Indexer, 'configured' | 'search' | 'tick' | 'retry'>;
/** Durable material FTS work: drain queued index requests or explicitly retry
 * a failed input. The owner binds the per-engine runtime on the MaterialStore. */
export type MaterialIndexWork = Pick<MaterialIndexRuntime, 'tick' | 'retry'>;
export interface MaterialPublication {
  /** The provider's fixed authorization verifier checks the grant/fence within atomic publication. */
  publish(draft: Parameters<MaterialStore['publish']>[0], options: Parameters<MaterialStore['publish']>[1], authority: CommitAuthority): ReturnType<MaterialStore['publish']>;
}
export type FileOriginalRead = Pick<FileRawReader, 'read' | 'readFull'>;
export type ExecutionSubmission = Pick<ExecutionEngine, 'enqueue' | 'get' | 'drain'>;
/** Handler ownership is granted to providers, independently of ordinary enqueue consumers. */
export type ExecutionHandlers = Pick<ExecutionEngine, 'register'>;
/** The configuration owner binds one domain and schema to the handle before acquisition. The provider validates
 * updates and returns detached values; callers cannot choose another domain or read secrets
 * from a global configuration document. Values remain local until a domain defines its DTO. */
export interface ConfigurationDomain<Value> {
  snapshot(): {revision: number; value: Value};
  update(value: Partial<Value>, expectedRevision: number): Promise<{revision: number; value: Value}>;
  subscribe(listener: (snapshot: {revision: number; value: Value}) => void): () => void;
}
export type UsageRecording = Pick<UsageLedger, 'start' | 'operation'>;
export type PluginControlRead = Pick<PluginCenter, 'view' | 'instanceView'>;
/** The memory control owner's durable pause/freeze admission. Callbacks that project local stop/resume
 * work remain on the trusted assembly bridge, never this control port. */
export type MemoryAdmission = Pick<MemoryAutomation, 'state' | 'view' | 'accepting' | 'command' | 'freeze' | 'release' | 'touch'>;
/** The built-in memory binding view and control projections. */
export interface MemoryBindingControl {
  view(): MemoryBindingView;
  accepting(): boolean;
  pendingTail(): number;
}
export type ProcessingSubmission = Pick<ProcessingRuntime, 'enqueue' | 'view' | 'retry' | 'cancel'>;
export type MaterialMemoryCandidates = Pick<MaterialMemoryWork, 'observe' | 'withdraw' | 'planningInput' | 'sourceRequirements' | 'authorized'>;
/** Read-only managed-asset state. Installs, imports, cancellation and the
 * managed directory itself stay with the media owner, never the port. */
export type MediaAssetsRead = Pick<MediaAssets, 'ready' | 'status' | 'statuses'>;
export type ConversationRepository = Pick<Conversations, 'get' | 'page' | 'main' | 'message' | 'hasMessage' | 'messageByClientRequestId' | 'messageForRun' | 'receive' | 'pendingHeads' | 'disposition' | 'recordSteering' | 'recordTaskSteering' | 'assertSteeringSettled' | 'queue' | 'attachRun' | 'running' | 'cancel' | 'complete' | 'fail' | 'referenceAvailability' | 'append' | 'appendFailure' | 'context' | 'historyContext' | 'assertHistoryContext' | 'historyOriginalDependencies' | 'retiredSelection'>;
/** The query activation owns admitted model runs, their preparation receipts
 * and the insight entry. Consumers receive this facade, never the Agent
 * runtime, evidence reader or metering factory. */
export interface QueryDomain {
  activeQueries(): number;
  withQueryModelAuthority<T>(input: QueryInput, moduleId: string, task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  queryAgent(input: QueryInput, operation?: 'query' | 'insight', moduleId?: string, usageOwner?: 'query' | 'caller'): Promise<QueryResult>;
  insight(range: QueryScope & {prompt?: string; modelProfileId?: string}, onProgress?: QueryInput['onProgress'], signal?: AbortSignal, operationId?: string, snapshot?: InsightSnapshot): Promise<ReturnType<typeof insightResult>>;
}
/** Durable topic work enqueued from a Memory publication plus the derived
 * automatic-topic index the context catalog reads. Classification authority
 * still comes from the model admission fence on every call. */
export interface MemoryTopics {
  enqueue: MemoryTopicsHost['enqueue'];
  register: AutomaticTopics['register'];
  classify: AutomaticTopics['classify'];
  trees: AutomaticTopics['trees'];
  state: AutomaticTopics['state'];
}
/** The durable owner-question ledger and provider registry. Explanations and continuation
 * writes stay with their installed providers; this port never interprets text. */
export type OwnerQuestionsPort = Pick<OwnerQuestions, 'register' | 'create' | 'get' | 'page' | 'reply' | 'ignore' | 'supersede' | 'resolveWhere' | 'invalidation'>;

export const centralServices = {
  pluginControlRead: serviceContract<PluginControlRead>('mote.central.plugin-control-read', '1'),
} as const;
export type CentralService = keyof typeof centralServices;
