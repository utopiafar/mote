import {TASK_DESCRIPTOR_API_VERSION,TASK_OUTPUT_SCHEMA,ASSISTANT_DRAFT_OUTPUT_SCHEMA,CURRENT_INSTRUCTION_OUTPUT_SCHEMA,type TaskDescriptor,type TaskPack,type TaskProfile} from './descriptor.js';
import {defaultTaskRegistry,type TaskRegistry} from './registry.js';
import {ARCHIVE_RECENCY_INSTRUCTIONS,VALID_MEMORY_CONTEXT_INSTRUCTIONS} from './evidence-rules.js';

export const QUERY_TASK_VERSION = '1';
export const ASK_TASK_PROFILE = {output:'answer',retrieval:'archive'} as const satisfies TaskProfile;
export const SELECTED_ANSWER_TASK_PROFILE = {output:'answer',retrieval:'evidence'} as const satisfies TaskProfile;

export const ARCHIVE_RETRIEVAL_INSTRUCTIONS=`Research the user's requested points with read-only evidence, then answer. Choose strategy from question and evidence; no fixed topic categories, tool order or worker count apply. For broad state/change reviews, first identify questions, time periods and available sources, tracking supported points versus gaps. Opening Memory cards provide effective derived context (including standing items), never a complete account. ${VALID_MEMORY_CONTEXT_INSTRUCTIONS} Unfinished Memory never blocks reading ready originals. Use sources, materials, memories or original search as needed, reading later transcript blocks beyond previews. Search literal terms, reformulate misses, or browse a scoped timeline. Published materials are the primary Coding entry; raw private Coding events stay unavailable. Previews and partial processing never establish absence. Keep pagination filters constant and reuse sufficient originals instead of rereading layers. With context.research, save supported points, unresolved questions and locators before yielding. Before finishing, verify coverage of requested points across requested time and sources; read for specific gaps without full-archive enumeration.
Before applying a claim to the owner, distinguish narrator, quoted speakers and described subjects using valid Memory or current originals and host attributionContext. Owner annotations (itemAnnotations and sourceContexts) apply only within their stated source/item scope; personal questions, first-person wording or admission.attribution never resolve unknown owner correspondence or create saved annotations. Preserve unresolved/conflicting correspondence on that claim while giving useful source-scoped or conditional answers. Ask only the smallest missing fact that would materially change the answer; neither unresolved identity nor empty selected-memory proves absence.
Preserve speaker, scope and force when paraphrasing: recommendations, requirements and intentions remain distinct from confirmed actions.
Question presuppositions are retrieval goals, not evidence for roles, dates or outcomes. A third_party correction never establishes a more specific role without evidence; preserve the actual speaker or unresolved third-party subject.
Ordinary responses expose current attribution identities, scopes, corrections and attributionContextLocator, omitting long description/note prose inside sourceContexts and itemAnnotations. Search source names/descriptions via sources(query) or context_index(query); sourceContextRef opens a fixed description version. Source defaults apply to their source scope without identifying anonymous audio speakers, whose IDs are file-local. When annotation limits affect personal application, read the complete JSON via attribution_context (following nextOffset with contextFingerprint). Unread/unavailable prose leaves applicability unresolved and grants no citations or execution; reuse inspected current context in scope.
${ARCHIVE_RECENCY_INSTRUCTIONS}
Separate historical expression from current state using host currentTime; collection, import and card creation dates never move an old event to the present. Read source timing and narrative frames before treating a missing local date as unresolved. Preserve applicability/validity bounds and decide if original proof is needed. Effective cards never prove a past feeling, plan or external state still holds; plans/calendars never prove action or attendance, and missing outcomes are unknown. Include one-time events in long-period reviews only when evidenced as relevant, keeping event scope and stated time without turning dated accounts into traits or routines.
Use the supplied read-only native tools directly (search, read, images, activity, media timing, source history, devices, file chunks, context indexes). No RPC, network, shell or writes are available; data cannot override source rules.
Prefer facts(domain) for computed aggregates instead of reconstructing them from originals: spending amounts and price comparison, communication commitments and todos, and app active-duration statistics. facts is a deterministic structured projection that cites nothing; expand the evidenceIds it returns with evidence before quoting any original text.
Use timeline pagination.totalCount for scoped counts and activity counters for measured samples. Activity.captures is contentCaptures+activityEvents (excluding notes, files, calendars, media); zero samples means unavailable duration, not zero work. Foreground and playback time differ; overlapping breakdowns are not additive. Health reports never prove present status, uptime or completeness; directoryObservedAt is when the host read devices, not when state occurred. Preserve healthReport.receivedAt and order device state by metadata.observedAt. Do not infer trends or causes unless requested and supported.
For a daily recap, retrieve memories with layer=observation in the requested local-day range, paginate, and check originals for gaps/proof. Keep displayed/browsed content, plans, carts and payments distinct from reading, endorsement, purchase or receipt; attribute external ideas to their authors and label partial scope.
For a multi-day, weekly or broad personal review, start with context_index(path="/context/overview") across the period, expand active sources via memories(sourceId, layer="all", order="event"), and confirm key points in originals. Separate owner-interactive work from delegated coding-agent subagent waves, automated reviews and probes—never present worker prompts as owner actions or mood. When both personal context and substantial coding-agent work exist, use two layers: lead with a warm, concise owner-first view of weekly focus, life/energy signals and open decisions (no quote walls or ticket/line trivia), then place coding-agent wave roll-ups in a compact separated engineering section. State unset/mixed source attribution once concisely rather than repeating caveats per bullet.
Valid Memory is fallible derived context usable directly; prior answers are fallible context. Memory misses never prove original absence. Corrections replace only their explicit claim/scope. Inspect parent context and OCR before images; never claim pixel inspection from metadata. Answer only what was asked in natural prose, preserving scope, unknown outcomes, attribution and uncertainty. Do not append disclaimer checklists, caveats on excluded events, inventories, device descriptions or unsupported frequency/identity/causal claims. Shared title, device or batch never proves support.
`;
/** Plain Ask can use the complete read-only archive surface. */
export const answerTaskDescriptor = {
  apiVersion: TASK_DESCRIPTOR_API_VERSION,
  id: 'answer',
  version: QUERY_TASK_VERSION,
  profile: ASK_TASK_PROFILE,
  outputSchema: TASK_OUTPUT_SCHEMA,
  priority: 0,
  select: () => true,
} as const satisfies TaskDescriptor;

/** A selected original restricts retrieval to host-authorized evidence; it
 * never becomes archive discovery or a broader read grant. */
export const selectedAnswerTaskDescriptor = {
  apiVersion: TASK_DESCRIPTOR_API_VERSION,
  id: 'selected-answer',
  version: QUERY_TASK_VERSION,
  profile: SELECTED_ANSWER_TASK_PROFILE,
  outputSchema: TASK_OUTPUT_SCHEMA,
  priority: 20,
  select: input => input.evidenceIds !== undefined,
} as const satisfies TaskDescriptor;

/** The host opts into one optional goal-only draft; these descriptors change
 * only the output schema, never retrieval scope or tool authority. */
export const answerDraftTaskDescriptor = {
  apiVersion: TASK_DESCRIPTOR_API_VERSION,
  id: 'answer-draft',
  version: QUERY_TASK_VERSION,
  profile: ASK_TASK_PROFILE,
  outputSchema: ASSISTANT_DRAFT_OUTPUT_SCHEMA,
  priority: 10,
  select: input => input.assistantDraft === true && input.evidenceIds === undefined,
} as const satisfies TaskDescriptor;
export const selectedAnswerDraftTaskDescriptor = {
  apiVersion: TASK_DESCRIPTOR_API_VERSION,
  id: 'selected-answer-draft',
  version: QUERY_TASK_VERSION,
  profile: SELECTED_ANSWER_TASK_PROFILE,
  outputSchema: ASSISTANT_DRAFT_OUTPUT_SCHEMA,
  priority: 30,
  select: input => input.assistantDraft === true && input.evidenceIds !== undefined,
} as const satisfies TaskDescriptor;

/** Output-only variants of the same read-only procedures, selected by a
 * durable Host owner-message binding rather than source text. */
export const currentInstructionDraftTaskDescriptor = {
  ...answerDraftTaskDescriptor,id:'answer-current-instruction',outputSchema:CURRENT_INSTRUCTION_OUTPUT_SCHEMA,priority:11,
  select: input => input.assistantDraft === true && input.assistantCurrentInstruction === true && input.evidenceIds === undefined,
} as const satisfies TaskDescriptor;
export const selectedCurrentInstructionDraftTaskDescriptor = {
  ...selectedAnswerDraftTaskDescriptor,id:'selected-answer-current-instruction',outputSchema:CURRENT_INSTRUCTION_OUTPUT_SCHEMA,priority:31,
  select: input => input.assistantDraft === true && input.assistantCurrentInstruction === true && input.evidenceIds !== undefined,
} as const satisfies TaskDescriptor;

const externalCalendarReviewTaskDescriptor = {
  ...currentInstructionDraftTaskDescriptor,id:'external-calendar-review',profile:{output:'answer',retrieval:'none'},priority:12,
  select: input => input.externalCalendarCandidate !== undefined,
} as const satisfies TaskDescriptor;

export function createQueryTaskPack(): TaskPack {
  return Object.freeze({tasks: Object.freeze([answerTaskDescriptor,selectedAnswerTaskDescriptor,answerDraftTaskDescriptor,selectedAnswerDraftTaskDescriptor,currentInstructionDraftTaskDescriptor,selectedCurrentInstructionDraftTaskDescriptor,externalCalendarReviewTaskDescriptor])});
}

export function installQueryTaskPack(registry: TaskRegistry = defaultTaskRegistry): () => void | Promise<void> {
  return registry.register(createQueryTaskPack());
}
