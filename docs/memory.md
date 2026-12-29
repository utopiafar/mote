# Memory and evidence retrieval

Memory is selected, model-derived context with a subject, scope, time, provenance and uncertainty. It may describe a preference, subjective experience, provisional interpretation or engineering decision. Automatic publication does not make it independently verified fact. Retained originals remain retrievable whether or not they produce Memory; an owner can release an original independently of its valid published Memory.

The [product principles](product.md) define the direction; the [architecture gaps](architecture.md#product-direction-and-implementation-gaps) distinguish it from current code. In particular, the model may use valid Memory directly and decide when to verify it. Extra semantic review follows the selected Memory recipe: a pinned reviewer requests an independent pass, while explicit `review: null` uses host-validated extraction directly. No keyword routing chooses between these paths.

## Classification and attribution

`admission.layer` separates `observation` (events, document summaries and task leads) from `memory` (selected useful context). Its reason, scope and attribution explain what the result is for and whose statement it represents. Domain, extraction/consolidation tier, kind and publication status are separate fields; a published observation is not thereby a personal fact.

Models interpret meaning using continuous source context and owner-provided background. Source type does not determine meaning: a Coding Agent conversation can contain personal experience, technical decisions and an ordinary task lead. A third-party interview in the owner's archive is not the owner's opinion. Repeated experiences can be useful without becoming a permanent personality label. Reported fixes and Agent claims keep their unverified status.

Source project identity is structured metadata: workspace, session fallback or unknown. It does not assert that every discussed project is the source repository. Preserve subject and source rather than inventing a dedicated identity-confirmation flow. Background uncertainty can remain recorded; clarify when it matters to the current answer or action, remembering earlier answers and constraints.

## Current processing path

1. A durable manual request or automatic receipt authorizes exact inputs and pins the recipe, strategy versions and source state.
2. Extraction reads bounded targets and may request relevant interpretation context within that grant. Models select useful candidates; zero candidates is valid.
3. A recipe with a reviewer independently reviews the candidate set and coverage, including empty results. A recipe with `review: null` validates extraction directly and still checks applicable deletion intent. A native implementation using this path must already return the canonical Mote output contract. Integration recipes retain their selected reviewer.
4. The host checks current permissions, original versions, exact quotes/ranges, dependency validity and deletion state, then commits publication and checkpoints atomically.

Coverage names the target ranges actually assessed. `checked` and `no_candidates` mean complete assessment of those targets, not of an entire file or session. Unread, truncated or unavailable content remains incomplete. No candidate-count quota or keyword semantic classifier substitutes for model judgment. Interpretation context does not itself authorize candidates or count as target coverage.

Saved quotes require exact support, not fuzzy matching or OCR correction. The host may locate an omitted offset only when the identical substring is unique in the permitted range. Current Memory uses the strict schema, including classification, version, fingerprint and evidence content hashes; readers do not manufacture missing metadata for old records.

New accepted results become effective without owner approval of every card. The owner can correct, explicitly publish an eligible proposal or delete results. Those commands recheck current evidence and deletion intent; they are not a compatibility route for malformed old records.

## Jobs, recipes and recovery

Strategies and recipes are replaceable through [memory-strategy-contract.ts](../apps/server/src/memory-strategy-contract.ts). Definitions, fingerprints, input requirements and receipts are pinned. The review decision is part of the recipe and binding fingerprints. A changed reviewer can reuse an extraction draft but needs a new matching review; changing the decision cannot change an already pinned task or authorize its late result. New defaults do not rewrite an existing task or retrospectively authorize old inputs.

Fresh vaults default to single-pass direct extraction: `mote.personal-memory-direct@1` for general defaults, plus `mote.daily-event-memory-direct@1` for capture and Feishu document category defaults (both `review: null`, `workContract: range-evaluation@1`). Automatic chat memory (`mote-chat:*`) and manual `POST /api/memories/extract` also run single-pass direct extraction by default (`POST /api/memories/extract` accepts `review: true` to opt into an extra independent review). Existing vaults retain their saved selections as `memory_recipe_setting` records in `memory_control_state` across restarts and upgrades. The two-pass recipes (`mote.personal-memory@5`, `mote.daily-event-memory@2` and `mote.coding-memory@3`) remain installed and selectable through `/api/memory-recipes` and `/api/memory-recipe-settings`, including per-source overrides. Direct publication records `decision: not_required` and `validation: host-evidence@1` (with `policy: recipe-selected-review@1` plus the recipe pin for direct recipes, or `policy: direct-extraction@1` for direct manual extraction), with no reviewer run ID. It remains model-derived context, not independently verified fact. Deterministic provenance-matched deletion checks still suppress deleted conclusions without adding a fixed per-batch review call.

Memory work packages put the exact target originals and their stable context before the stage instructions and draft. Optional original ranges stay in the authorized catalog. The reviewer starts with the same target originals and reads any needed background through its own authorized context tools. Previously published cards and completed checkpoints remain usable under their current source and policy pins. A source revision invalidates dependent work and cards for the affected ranges.

A bounded validation error can request a replacement for one candidate, coverage row or evidence entry. Central assembles the result with the other rows and repeats the full validation before publication. Reviewed text recipes can return edits to a non-empty, validated draft when candidate order and coverage identities stay fixed. Changes to the candidate set can use the full output. Every independent review still validates the complete target set, including an empty draft. Use source recipe overrides to compare independent review and direct publication on representative originals before changing their defaults.

Manual input plans separate an original source pin from derived readiness. Each material/recipe pair uses a durable `memory.input` execution step. Pending OCR/transcription waits before claiming a model attempt; failed inputs need explicit retry, and retrying Memory does not start media processing. Completed independent batches remain reusable. Cancellation, an explicit job pause, source replacement or revoked permission prevent unfinished work and late publication. Metadata binding and step creation share one fenced transaction.

Newly authorized ready inputs use rolling packages; older lifecycle windows retain their own cursors and bounded drain policy. Ordinary pause closes new Memory intake while previously authorized original receipts, claimed jobs and frozen lifecycle rounds can drain across restart. Resume retains those exact grants and their checkpoints. Unregistered lifecycle events, including the paused gap, are retired after any retained finite round; they are not reported as completed work. A duplicate delivery or resume command cannot authorize previously denied Memory input. Immediate stop revokes existing automatic receipts and the unfinished round, cancels its active work and fences late publication; independent manual work remains authorized.

The `memory_events` journal survives restarts. Episode and conversation events share one append-only rowid sequence. If an older installation recreated that journal, a lifecycle cursor or integration cutoff above its global maximum resets to zero. An empty journal has a maximum of zero, so its first new event is eligible. Recovery preserves valid offsets, recipe selections and the separate evidence stream. It can process surviving events but cannot reconstruct erased rows.

Memory intake authorization is separate from source reading and background model disclosure. Recovery rechecks current source state, privacy, recipe pins and model permissions. It does not scan historical originals or mint replacement receipts. Integration, insights and working context retain separate schedules. Waiting inputs and owner questions do not occupy model slots. Persistent checkpoints survive restarts; a timeout may recompute unfinished work while retaining completed valid stages and the original bounded retry budget.

Ready-input packages use capacity packing through [memory-pipeline.ts](../apps/server/src/memory-pipeline.ts) and [memory-input-plans.ts](../apps/server/src/memory-input-plans.ts) without a mandatory extra planning model call. Memory product operations report real input, batch, and phase steps on the shared execution projection so an incomplete product is never marked complete. Failed batches can be retried explicitly while retaining already-succeeded stages and honoring model budgets and current source/policy pins.

The existing shared owner-question service retains versioned questions and responses. Obsolete source, binding or authorization state retires a question. An answer can support a continuation; it cannot certify identity or publish a draft by itself. This service should support necessary clarification without interrupting every uncertain background interpretation.

### Attribution assessment

The recipe's deciding agent interprets a structurally complete untyped or attribution question in context. An ordinary successful extraction keeps its usual number of calls. Explicit decisions, permissions, external actions and personal declarations stay with the owner. They cannot be removed by assessing another target.

The agent receives proposals in `memoryWork.untrustedAttribution`. Each entry includes the target, prompt, supplied purpose, ordered choices, evidence and explanation. The question's own explanation takes precedence over the member's explanation. The input preserves both the source and any separate member text. Replay supplies the displayed proposal separately from every waiting link. This material carries no authority.

The deciding result must include exactly one `attributionAssessments` entry per challenged target and one additional `presented` entry on replay. Each entry has a `target` and a `disposition`. Only unanimous `attribution_only` can close a replay. Each challenged target also requires explicit, verified `checked` or `no_candidates` coverage. An empty list of memories or missing coverage cannot close a question. An `owner_decision`, `permission`, `external_action`, `mixed` or `unclear` result keeps the question open.

Independent observations can remain neutral. Tentative inference still requires distinct authorized originals, exact support, uncertainty and narrow scope. An assessment cannot supply an owner reply, establish authorship, authorize a tool or change a grant. Publication rechecks the question and links, current originals, common scope, permissions and checkpoints in the same transaction. A retry can reuse a current validated assessment after rollback. Earlier replay outputs without the required judgments cannot supply one. Unrelated ordinary extraction receipts keep their original identity.

### Read-only attribution review after an upgrade

Use the candidate server build on an authorized, immutable snapshot. Keep the displayed question as `proposal` and the complete memory job as `job` in memory. Order batches by index and then ID, keeping coverage order within each batch. Include every waiting link for the question, even when multiple links look alike.

```js
import { classifyAttributionAssessment } from './apps/server/dist/memory-attribution.js'

const linked = job.batches.flatMap(batch => batch.coverage ?? [])
  .filter(row => row.state === 'needs_owner_input' && row.questionId === proposal.id)
const { presented, members, matched, disposition } = classifyAttributionAssessment(proposal, linked)
```

`members` follows input order. `matched` requires one origin with the exact prompt, ordered choice IDs, labels and submitted answers or declarations, and effective explanation. Preserve absent fields. A free response has an explicit empty choices array. Purpose is checked separately on both sides. Malformed or missing inputs are `ineligible`. Any explicit owner protection in a complete group yields `owner_required`. Otherwise a matching origin is necessary for `assess`.

The function checks structure only. Compare the pinned baseline's `classifyAttributionReplay(...).attributionOnly` on the same inputs and report only aggregate transitions. Independently verify the complete link set, operation, provider, open unanswered revision, material freshness, strategy, original grants, common scope and checkpoints. Stop on drift or unexplained exclusions. Never probe by submitting a retry or an answer. See the [older assertion inventory](memory-attribution-assertions.md) for the behavioral protections to retain when updating fixtures.

## Query and disclosure

`EvidenceReader` is shared by Web, MCP and the Agent bridge. It does not remember prior authorization; every read applies current credentials, source/device/time scope, privacy and deletion state. Context navigation refs describe a query, not a grant. Reconstructing one still checks the original anchor, and a deleted anchor cannot silently resolve to a newer head.

| Read | Result |
| --- | --- |
| Memory list | Bounded cards, metadata and continuation cursor. |
| Memory detail | Statement, uncertainty and source locators. |
| Optional source evidence | Verified original ranges with offsets, delivery provenance and explicit partial-coverage information. |
| Original/material read | Paged current or pinned evidence; unavailable retained text returns its known location and reason without reading an offline device. |

Public evidence refs use explicit `capture:<UUID>` or `memory:<UUID>` namespaces. Resource URLs whose schema declares an ID still use UUIDs; adapters perform the conversion. Derived artifact refs pin `artifact:<encoded-id>:<encoded-revision>`. Ref spelling or a saved locator grants neither access nor citation authority.

A model can reason directly from useful valid Memory within its subject, attribution, applicability, time and uncertainty. It decides when a material gap, conflict, potentially outdated state or visual question needs deeper reading. A quotation or claim about what a particular source says needs that authorized original content. Exact quotations and original citations require the actual authorized original range to have been delivered successfully in this run. A Memory locator or an old stored quote does not establish that delivery. There is no compulsory traversal through every layer or redundant read of an already delivered range.

Dependency checks include every original behind Memory and derived artifacts. An exact current Material anchor can prove delivery without exposing raw recording ancestors, while their source/privacy/deletion permissions still apply. The reader does not treat one covered member as covering every separate citation. Literal search supports stable exhaustive pagination; ranked retrieval is bounded and may be incomplete. Empty or filtered pages are not proof of absence.

Image disclosure is a separate host setting and is disabled by default. A selected image target must actually reach the relevant model, including an independent reviewer when that review is used; text/OCR does not establish visual coverage. Context-only images remain optional. Missing capability, disabled disclosure or failed delivery stays explicit, rather than dropping the target or claiming it was assessed. See [processing](processing.md#images).

## Publication, deletion and replacement

Reserve `contextPriority: "standing"` for enduring owner identity or roles, stable global preferences and hard rules that matter across most unrelated future chats. Routine experiences, one-off events or feelings, project or session details and restatements stay ordinary `layer: "memory"` cards when worth saving. They remain searchable with `memories`. Extraction and review apply this rule explicitly. The priority participates in the Memory fingerprint and survives direct publication and owner correction. An owner can clear it with `contextPriority: null`. Existing cards keep their priority.

Opening context pages all authorized, currently effective standing cards within scope. Consolidated and owner-corrected cards come first, then the newest cards within each group. A separate ordinary sample cannot displace them.

- **Inline core.** Up to 20 cards and 6,000 estimated serialized tokens appear in `openingMemories` with complete statements, scope, attribution, uncertainty and validity. A small vault needs no extra call.
- **Standing index.** Cards that do not fit, including oversized individual claims, enter `openingStandingIndex` up to 250 entries and 12,000 estimated tokens. Each entry carries the ID, title, scope, attribution, tier, creation time and any validity bounds. The index is absent when everything fits inline. Otherwise `total = inlineCount + entries.length + omittedCount`.
- **On demand.** A title is a lead. Read the full claim and qualifications with `memories({ ids: [...] })` for up to 15 IDs per call. Use `memories({ contextPriority: "standing" })` and the returned cursor to page the whole authorized set, including any cards counted in `omittedCount`. No statement is clipped to fit.

Both disclosed tiers carry card and original evidence dependencies. Current permissions, source revisions, validity, corrections and deletion are rechecked before model use and publication. Count-only omissions disclose no card details. Parent research continuations retain the opening context and child research stays isolated.

Standing context shares the model window with the current question, instructions, tools, history and output reserve. Above 80% estimated use, chat compacts older history and previously delivered tool results toward 55%. If the required content alone exceeds the estimate, chat still sends it to the provider. HTTP can retry a real overflow once with a smaller request. Background Memory processing sizes work to the same window and splits oversized batches on a reported context limit.

Standing context is derived evidence, not an owner system instruction or Action authorization. A third-party constraint remains attributed to that person and its stated scope. Background uncertainty can remain recorded; the model asks only when a missing fact materially affects the current user goal and respects applicable prior answers and refusals.

Ordinary Agent queries read currently valid published Memory. Owners can open eligible historical, proposed and stale cards explicitly. Current source revision changes make dependent cards stale. Deleting a capture original, its complete authored Material alias or a central file archive releases the original bytes and parsed text. Central keeps the exact published Memory revision for eligible history and later forgetting. The release fences unfinished extraction and query work. Central file history deletion rejects deleted and already-admitted old versions while accepting genuinely future versions. Explicit file forgetting also suppresses future versions until allowed again.

The release transaction records published Memory IDs and fingerprints and the original source, device, time, collection and authorization identity in the evidence-revocation outbox. New owner detail reads return 410 for affected cards, and ordinary Memory lists and new queries omit them. Eligible history must prove that it received only the exact published Memory and that its scope, source identity, exposure rules and source declarations still permit it. Original text and pixels remain unavailable.

Interactive queries record Host-computed `originalEvidenceDependencies` separately from Memory ancestry, including a positive empty set only when complete Host delivery was observed. Confirmed original text and image delivery still require strict current checks, even when the same original also supports a valid Memory and the final answer has no citations. The Host overwrites any Agent-supplied role receipt. Saved dialogue retains Memory refs for proven Memory-only context; its original roles independently follow the existing history/retired-proof policy and current permissions. Unknown older receipts keep their conservative original dependency behavior.

Deleting a Memory remains an explicit refusal to regenerate that conclusion, including when its originals have already been released. The existing deletion ledger retains identity and derived intent without retaining original quote text. Explicit file/source/Material forgetting and privacy invalidation still revoke matching Memory, including dependencies whose original rows are gone. Deleting the last owning import also withdraws its source and Memory; a different import sharing that source retains its existing originals and Memory. Corrections and source replacements withdraw the former claim from current use.

Portable archive version 2 includes the canonical `memoryOriginalReleases` metadata section. It preserves scope and deletion identity without restoring original bytes. Imported Memory remains stale, as with other portable Memory; imported release metadata cannot authorize original reads, Agent use or publication. The current MVP has no day-based cleanup scheduler.

Deletion intent survives retries and regeneration. Deleting one card invalidates dependent cards; it does not erase unrelated source originals.

## Entry points

Implementation: [memory-pipeline.ts](../apps/server/src/memory-pipeline.ts), [memory.ts](../apps/server/src/memory.ts), [memory-original-retention.ts](../apps/server/src/memory-original-retention.ts), [memory-lifecycle.ts](../apps/server/src/memory-lifecycle.ts), [memory-review.ts](../apps/server/src/memory-review.ts), [evidence-reader.ts](../apps/server/src/evidence-reader.ts) and [context-query.ts](../apps/server/src/context-query.ts).

Owner routes include `/api/memories`, `/:id`, `/:id/evidence` and `/:id/text`; concrete request and response fields live in [evidence-routes.ts](../apps/server/src/evidence-routes.ts) and the shared schemas. Topic indexes are derived navigation over Memory with platform readers, not a second fact store. Use [testing](testing.md) to choose meaningful generated checks; live semantic quality and device behavior require separate evidence.
