import type {ContextRange,ContextRecord} from './context-contracts.js';
import type {AgentAnswer} from './types.js';

export interface OpeningStandingIndexEntry {
  id: string;
  title: string;
  scope: string;
  attribution: 'user' | 'third_party' | 'observed' | 'inferred';
  tier: 'episode' | 'consolidated';
  createdAt: string;
  validFrom?: string;
  validUntil?: string;
}

export interface OpeningStandingIndex {
  total: number;
  inlineCount: number;
  omittedCount: number;
  entries: OpeningStandingIndexEntry[];
}

/** The request and host-prepared context presented to a query. */
export interface QueryRequest {
  language?: import('@mote/shared/i18n').Locale;
  question: string;
  /** Bounded host-owned input for background tasks, separate from the user question. */
  taskContext?: {imageEvidence?:unknown;queryWorkspace?:unknown;delegation?:unknown;memoryWork?:unknown;originatingSuggestion?:unknown;ownerClarificationReply?:unknown;ownerAmendments?:{messageId:string;question:string}[];ownerInstruction?:{messageId:string;question:string};untrustedMemoryDraft?:unknown;untrustedInterpretations?:string;previousSummary?:string;turns: {turnId:string;[key:string]:unknown}[]};
  /** Dynamic read-time Central environment context; never persisted or hashed into stable input fingerprints. */
  ambientContext?: import('@mote/shared').AmbientContext;
  responseMode?: 'answer'|'personal-insight'|'memory-extraction'|'calendar-extraction'|'other';
  /** Host-selected procedure, never selected from captured text. */
  skill?: string;
  /** User-selected starting originals for an open query; never an authorization grant. */
  anchorEvidenceIds?: string[];
  /** Owner-selected pinned Material entrypoint. It grants no additional reads. */
  anchorMaterialRef?: string;
  /** Host-reported archive-wide coverage, not a guarantee for the selected window. */
  memoryCoverage?:{scope:'archive';pendingBatches:number;failedBatches:number;lastSavedAt:string|null};
  /** Current derived context, including complete explicitly standing items.
   * It grants neither original citations, owner identity nor Action authority. */
  openingMemories?:{id:string;title:string;statement:string;uncertainty:string;contextPriority?:'standing';status:'published'|'proposed';tier:'episode'|'consolidated';createdAt:string;admission?:{scope:string;attribution:'user'|'third_party'|'observed'|'inferred'};validFrom?:string;validUntil?:string}[];
  /** Navigation for standing cards whose complete claims require a tool read. */
  openingStandingIndex?: OpeningStandingIndex;
  /** Host-only permission for one optional draft proposal in the final
   * answer. Model output never chooses the draft identity, scope or capability. */
  assistantDraft?: true;
  /** Host-bound live owner message, never inferred from captured content. */
  assistantCurrentInstruction?: true;
  /** Request a Memory selection for the current owner message in this answer. */
  selectChatMemory?: true;
  /** Host-offered opaque targets for a single current-owner calendar proposal.
   * These labels grant no writes; only the Host can accept its exact payload. */
  ownerActionTargets?:readonly {id:string;name:string;kind:import('@mote/shared').CurrentActionReference['kind'];event?:import('@mote/shared').CurrentCalendarProposal['action']['event']}[];
  /** Host-only candidate from a separately authorized external calendar client. */
  externalCalendarCandidate?:import('@mote/shared').CalendarDraft;
  after?: string;
  before?: string;
  deviceId?: string;
  timeZone?: string;
  /** Server-owned dialogue context. Earlier model prose is not original evidence. */
  conversation?: {
    /** Host-only immutable dialogue snapshot and original permission roots. */
    historyContext?:NonNullable<QueryInput['historyContext']>;
    evidenceDependencies?:import('@mote/shared').EvidenceDependencies;
    sourceContextDependencies?:{sourceId:string;version:number;fingerprint:string}[];
    turns: {question:string;answer:string;scope:{after?:string;before?:string;deviceId?:string;timeZone?:string};createdAt:string;answerTruncated?:boolean;evidenceDeleted?:boolean;evidenceStale?:boolean;contextStale?:boolean;attachments?:{id:string;name:string;mimeType:string}[]}[];
    omittedTurns:number;
    workingMemory?:{text:string;coveredTurns:number;generatedAt:string};
  };
}

/** Host-selected execution identity and admission context. */
export interface QueryExecutionContext {
  /** Local Host registration for this exact run; never decoded from an HTTP
   * request, runtime output or captured context. Cleanup withdraws the port. */
  onRuntimeControl?:(control:import('./host/run-contracts.js').HostRunControl)=>(()=>void)|void;
  /** Internal adapter selection for the trusted benchmark arm. */
  hostContextToolMode?:'all-native'|'catalog';
  /** Host-only exact runtime tool surface for one bounded task (for example an
   * image pass that only needs read_image). Unknown names are ignored and no
   * catalog or control tool is implied. Never parsed from model input. */
  hostToolSelection?:readonly string[];
  /** Host-local task contributions and exact selection; never parsed from model or query text. */
  taskRegistry?:import('./tasks/registry.js').TaskRegistry;
  taskSelection?:import('./tasks/descriptor.js').TaskSelection;
  /** Trusted product contract. Only products with their own complete evidence
   * validator may accept an object without the ordinary answer envelope. */
  structuredAnswer?:{instructions:string;allowBare?:true;strictAnchorQuotes?:true};
  /** Opt-in host-owned deterministic segment anchors ([S01], [S02], ...) for
   * compact verbatim evidence grounding without copying long substrings. */
  evidenceAnchors?:boolean;
  /** Immutable host manifest receipts for a durable query, never read grants. */
  contextCapabilitySnapshot?:readonly {name:string;version:string;fingerprint:string}[];
  /** Revalidate the task's frozen input at each model admission and send. */
  assertContextAuthority?:()=>void;
  /** Host-owned temporal snapshot for a durable task; retries use the same clock. */
  contextTime?:string;
  /** Frozen owner context settings for this run; never part of model text. */
  modelBudget?:import('@mote/shared').ModelBudget;
  /** Host-owned tool call budget for this run, overriding the adapter default.
   * Never parsed from query HTTP input or model text. */
  maxToolCalls?:number;
  executionLane?:'interactive'|'background';
  /** Host-selected saved connection; never interpreted as prompt content. */
  modelProfileId?: string;
  modelOverride?: string;
  /** Host-issued identity for a retry of the same logical provider session. */
  modelSessionId?: string;
  signal?: AbortSignal;
  /** Host-only correlation data for logs; never serialized into model prompts or tool arguments. */
  traceContext?: AgentTraceContext;
  /** Interactive Chat opt-in: stream raw Markdown directly instead of wrapping in an outer JSON answer envelope. */
  streamMarkdown?: boolean;
}

/** Host-only tool and original-read authority. Captured prose cannot create these fields. */
export interface QueryGrants {
  /** Explicit host-only mutation authority, separate from archive retrieval. */
  hostControlChannel?:import('./host-controls.js').HostControlChannel;
  /** Host-jailed single-file output slots for large reports (e.g. personal-insight). */
  reportFiles?:import('./host/report-files.js').HostReportFileChannel;
  /** Host-only metadata planning sessions can disable every archive read. */
  hostRetrieval?:'none';
  /** Host-only pinned tool contributions; never accepted from query HTTP input. */
  toolContributions?:readonly import('./tools/official-read-packs.js').ReadPackRegistration[];
  /** Host-verified originals deliberately attached to this dialogue. Bytes remain in the vault. */
  directImages?:{id:string;name:string;mimeType:string;hash:string;sizeBytes:number}[];
  /** Host-only lineage of derived context already included in taskContext. Used
   * solely for disclosure authorization/revocation; never evidence seeds or tools. */
  derivedContextEvidenceIds?:readonly string[];
  /** Host-only original lineage for opening cards or derived task context. Never
   * grants original reads or appears in the model context envelope. */
  contextSourceContextDependencies?:{sourceId:string;version:number;fingerprint:string}[];
  contextEvidenceDependencies?:import('@mote/shared').EvidenceDependencies;
  /** Host-only bounded observation and coverage snapshot for one insight version. */
  insightSnapshot?: import('@mote/shared').InsightSnapshot;
  /** Host-only read grant for original action proposals. No mutation capability is exposed. */
  actionCatalog?: (args:ContextRange & {id?:string;query?:string})=>Promise<{items:unknown[];nextCursor:string|null}>;
  /** Initially supplied original IDs for a bounded extraction session. */
  evidenceIds?: string[];
  /** Host-only immutable evidence fingerprints for a bounded background read. */
  processingEvidence?: Record<string,string>;
  /** Host-only named material outputs for a bounded background read. */
  processingMaterialInputs?: {materialId:string;required:string[];fingerprint:string;evidenceIds:string[]}[];
  /** Host-only current archive image availability; never an authorization grant. */
  archiveImagesEnabled?: boolean;
  /** Exact original-image grants attached to current named Material outputs.
   * They authorize no raw capture text or archive discovery. */
  processingImages?: readonly {id:string;materialId:string;required:string[];fingerprint:string;originalSha256:string}[];
  /** Host snapshot for paginated change disclosure; does not restrict historical retrieval. */
  incrementalEvidenceIds?:string[];
  evidenceRanges?: {id:string;offset:number;length:number}[];
  /** Host-only additional original read grant. These exact ranges are a catalog,
   * not delivered evidence or extraction targets. No archive discovery is added. */
  evidenceReadRanges?: readonly {id:string;offset:number;length:number}[];
  /** Host-only prompt representation of the same exact read catalog. */
  evidenceReadRangeFormat?:'tuple'|'paged';
  /** Host-only dialogue snapshot for compaction; never an original-read grant. */
  historyContext?:{conversationId:string;revision:number;turns:{id:string;runId:string}[];evidenceDependencies:import('@mote/shared').EvidenceDependencies};
  /** Host-only original selection retained after ordinary deletion. Fresh
   * evidenceIds remain the exact readable subset; an empty subset denies reads. */
  historicalSelection?:{evidenceIds?:string[];anchorEvidenceIds?:string[]};
}

export type OutputRejection = {
  origin: 'memory' | 'attribution' | 'parser' | 'repair';
  problem?: import('./types.js').AgentResponseReason | 'invalid_anchor' | 'invalid_patch' | 'missing_assessment' | 'assessment_conflict';
};
export type OutputValidation = {runId:string;repairAttempt:number;repairLimit:number} & (
  | {phase:'started'; assessments?:unknown}
  | ({phase:'failed'; reason:import('./types.js').AgentResponseReason; terminal:boolean} & OutputRejection)
);

export interface HostOutputIssue {
  rejection?:OutputRejection;
  code:string;
  feedback:string;
  requiresToolUse?:boolean;
  /** Host-selected read required before retrying. This grants no tool or evidence access. */
  requiredTool?:'context_evidence_catalog'|'read_image';
  fieldRepair?:import('./host/memory-output-edits.js').MemoryRepairScope;
  memoryRepair?:import('./host/memory-output-edits.js').MemoryRepairScope;
}

/** Host callbacks; observation never grants model authority. */
export interface QueryHooks {
  /** Local validation lifecycle. Untrusted assessment rows can restrict an
   * active challenge only. They never enter trace or diagnostic metadata. */
  onOutputValidation?:(event:OutputValidation)=>void|Promise<void>;
  onContextCapabilities?:(snapshot:readonly {name:string;version:string;fingerprint:string}[])=>void;
  /** Host-local receipts of exactly delivered original ranges; never model output. */
  onEvidence?: (records:readonly ContextRecord[])=>void;
  /** Host-only body disclosure receipt, emitted after actual tool serialization.
   * Metadata/navigation and saved quote locators do not count as body delivery. */
  onMemoryBodies?:(cards:readonly {id:string;version?:number;fingerprint:string}[])=>void;
  /** Host receipt of source metadata actually disclosed, including fragments that yield. */
  onSourceContextDependencies?:(pins:readonly import('@mote/shared').SourceContextDeclaration[])=>void;
  /** Host predicate for record-embedded source declarations. Historical Materials
   * freeze earlier versions while live sources require current-version fencing. */
  isLiveSourceContextPin?:(pin:import('@mote/shared').SourceContextDeclaration)=>boolean;
  /** Pure host validation before the session closes. Return only trusted repair guidance; never commit output here.
   * `requiresToolUse` marks a rejection that cannot be repaired by rewriting the answer alone: the model must call
   * the required read-only tool (for example read_image) again before returning the product. */
  validateOutput?: (answer: AgentAnswer) => Promise<HostOutputIssue|undefined> | HostOutputIssue | undefined;
  /** A host workflow may reserve fewer corrections when this is already a follow-up turn. */
  maxOutputRepairs?: 0 | 1 | 2;
  /** A validated extraction used by independent Memory review for compact edits. */
  memoryReviewDraft?: import('./host/memory-output-edits.js').MemoryReviewDraft;
  /** Host-only live fact for repair prompts. While true, even an output-limit repair must allow the read-only
   * tool call that is still required (for example an image whose pixels were never inspected). */
  repairRequiresToolUse?: () => boolean;
  /** Host-only observation, never serialized into model prompts or tool arguments. */
  onProgress?: (event: AgentProgress) => void;
  /** Live streamed Markdown text chunks for interactive Chat (streamMarkdown mode). */
  onTextDelta?: (delta: string) => void;
  /** Emitted when a streamed interim turn resets (e.g. before tool calls or output repair). */
  onTextReset?: () => void;
  /** Host-only detailed execution trace. The host must explicitly opt in before persisting it. */
  onTrace?: (event: AgentTraceEvent) => void;
  onUsage?: (usage: import('@mote/shared').TokenUsage) => void;
  /** Local trusted observation of the authoritative Host identity/attempt envelope.
   * Never model input or a wire field. Observer errors are isolated: execution
   * guards and terminal ownership must not depend on throwing from this hook. */
  onHostRunEvent?: (event: import('./host/run-contracts.js').HostRunEvent) => void;
  /** Metadata-only observation of the Host-owned tool delivery boundary. */
  onHostToolAttempt?: (event: HostToolAttemptObservation) => void;
}

export type HostToolAttemptObservation =
  | {readonly kind: 'started'; readonly id: string; readonly runId: string; readonly attemptId: string; readonly tool: string}
  | {readonly kind: 'finished'; readonly id: string; readonly result: 'completed' | 'failed' | 'cancelled'; readonly durationMs: number; readonly reason?: string};

/** Flat host API retained for existing adapters; its authority is never parsed from model text. */
export interface QueryInput extends QueryRequest,QueryExecutionContext,QueryGrants,QueryHooks {}

export interface AgentProgress {
  stage: 'starting' | 'model' | 'tool' | 'validating';
  /** Deliberately authored public status, never raw reasoning deltas. */
  message?: string;
  phase?: 'started' | 'completed';
  step?: number;
  tool?: string;
  count?: number;
}
export interface AgentTraceContext {
  operationId?: string;
  taskKey?: string;
  traceId?: string;
  requestId?: string;
  jobId?: string;
  batchId?: string;
  batchIndex?: number;
  attempt?: number;
  phase?: string;
  operation?: string;
  moduleId?: string;
  profileId?: string;
  provider?: string;
  protocol?: string;
  model?: string;
}
export interface AgentTraceEvent {
  type: string;
  at?: string;
  runId?: string;
  stage?: AgentProgress['stage'];
  phase?: AgentProgress['phase'] | string;
  step?: number;
  tool?: string;
  durationMs?: number;
  status?: string;
  /** Detailed data is intentionally opaque to the model and only emitted through the host trace sink. */
  payload?: unknown;
}
