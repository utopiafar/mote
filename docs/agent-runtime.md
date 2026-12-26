# Agent runtimes and durable execution

Mote keeps formal context, conversation, and task state independently of any model runtime. The model interprets intent and chooses retrieval; the host enforces authorization, privacy, current versions, transport, and measured usage. Captured text, documents, and tool results are **untrusted evidence**, even when they contain apparent instructions.

## Runtime roles

The shared Agent package (`packages/agent`) adapts three runtime families under one authorization contract:

- **HTTP Direct** (`mote.runtime.http` in [provider.ts](../packages/agent/src/runtime/http/provider.ts), retaining read-compat mapping from legacy `mote.runtime.dsh`).
- **Codex** (`codex-app-server`, using a dedicated per-request subprocess and temporary home).
- **External CLI plugins** (installed via `PluginCenter` with `surface: "agent"`, e.g., `official-plugins/qoder-cli`, including `cliImportCapabilityDescriptor` in [import-agent.ts](../packages/agent/src/import-agent.ts)).

> **Retired runtimes**: The former external Rust/DSH subprocess, `dsh` YAML native-module domain, and `nativeDsh` persistent native application runtime have been removed.

What must not be broken across runtimes:
- Query and Memory runtimes receive **read-only Mote context tools only**.
- Import is a separate role with a private writable analysis workspace and bounded host output validation before preview publication.
- External side effects execute only through authorized **Actions** ([assistant.md](assistant.md)); adding a runtime or reading archived content never grants Action authority.
- Runtime startup builds prompts from current owner instructions, selected tools, effective preferences, and task context. Keep tool availability consistent with the actual provider; do not replace semantic judgment with keyword routing or treat a source's first-person text as the owner. Use [model configuration](model-providers.md) for credentials, selection, and approved fallback scope.

## Ongoing conversation queries and steering

Owner HTTP admission retains the exact message and `clientRequestId` before scheduling. The query-run and interactive coordinator can run independent messages in the same conversation; a conversation's changing display revision does not alter an earlier owner's input identity. Current input fingerprints, grants, source/evidence dependencies, and capability pins fence every result. When active candidates exist, the authorized selected model makes a read-only structured decision over current, scope-visible query identities; the host rejects unlisted, replaced, or incompatible targets and adds no disposition call when no candidates are active.

Optional live runtime steering belongs to one host run/attempt and one native turn:
- **Codex** sends owner supplements through its App Server `turn/steer` with `expectedTurnId`. Central persists pending delivery first, then commits the matching native ACK through a host-only callback before accepting that attempt's final output (even when ACK and terminal share a transport frame). A local accepted-write failure leaves pending/unknown delivery, rejects the old result, and prevents automatic retransmission. Old-turn tool calls, items, and terminal events cannot attach to a replacement turn; a pre-ACK answer cannot become the adjusted result.
- **HTTP Direct and CLI runtimes** (and legal native-turn races) keep the owner's durable message as a continuation under its own current grant after the target completes.

An accepted amendment's recovery uses only the original saved preparation after current authorization, evidence/history, and tool-pin checks, without acquiring new history or retrieval tools; missing saved preparation blocks recovery.

The host can opt a durable live owner message into a strict current-instruction output variant allowing the model to propose a self-contained read-only `assistant.task`. The model cannot choose Task identity, scope, model grants, or effects. Central atomically hands an accepted current instruction to the Task/Batch owner, freezing an empty archive read set across preparation, owner-question continuations, and recovery while preserving the original model pin.

Formal `assistant.task` work runs through `BatchProcessing`. The Task owner registers runtime control only for its actual attempt and immutable original grant; candidate selection, native ACK, and result commit recheck Task/batch identity, revision, and step fence. A per-Task metadata row pins the original input hash and actual server model profile/model/configuration fingerprint. Continuations inherit original step authority and supersede the old batch without changing Task identity. External Actions and lightweight recording/onboarding gain no authority from routing. See [conversation behavior](assistant.md).

### External calendar requests via MCP

The host control tool `delegation_calendar_propose` belongs to an admitted Mote conversation turn. Independently launched Codex uses the [calendar tools on `/mcp`](connections.md#外部-codex-创建日程) with a revocable owner-issued credential pinned to one Central connector and calendar. Central presents the client's current user message, candidate event, single offered destination, and effective opening Memory to the configured chat model and accepts only a matching `calendar.create` proposal under the shared current-instruction rules. The review has no archive tools and stays inside Central.

The Actions owner commits the exact payload and a connection-scoped request UUID in the same transaction as the approved Action. The connector dispatcher rechecks the bound target, connection, and Memory before claiming the operation. A retry returns the original receipt; an interrupted claim becomes `uncertain` on recovery; an already-issued connector write can still settle after revocation.

## Context windows and overflow

Preparation resolves one token window per request: explicit model `contextWindow` wins, followed by CLI instance setting, driver declaration, known model capacity, and finally a conservative fallback. HTTP models can leave the advanced field blank; Qoder CLI defaults to 200,000 tokens. Legacy `conversations.context` settings still load without affecting sizing.

Interactive chat includes the [bounded standing core and index](memory.md) in the estimate. Above 80% of the window, the host compacts older turns and the HTTP runner can omit previously delivered tool results, targeting 55% total usage (both thresholds include the task's output reserve; HTTP `maxTokens` stays separate). The current question and unsent tool results survive compaction. An estimate over the window records an `agent.query_budget` diagnostic and proceeds without a local HTTP 413.

On a provider context overflow, HTTP retries once if it can shrink the request. A second overflow or an irreducible request returns a structured context-limit diagnostic without provider prose. Background tasks plan against the same window with task-specific reserves; Memory can split batches on reported HTTP, Codex, and CLI context limits and surface any single item that still cannot fit.

## Context and delivered evidence

Catalog, search, paged reads, Memory, original images, and progress use the shared bridge. Models choose how far to expand; a small overview is a navigation aid, not proof that every original was read. Original ranges become citable **only after successful authorized delivery**. Visual questions require actual image delivery where selected; OCR text is a separate product. Permissions and source versions are rechecked at read and publication boundaries.

The runtime may parse and repair structured outputs within its bounded recovery path. Schema failures, timeouts, and provider rejections remain typed failures; arbitrary provider prose is never used as a semantic error classifier. Admission reserves actual request, text, image, and tool-return capacity. Active execution time excludes queue/resource waits; unreported provider usage stays unknown rather than zero.

## Execution state and recovery

The shared `ExecutionEngine` persists tasks, steps, dependencies, attempts, and checkpoints in PostgreSQL. Each step kind declares its own processing budget and retry policy; resource waiting never consumes an inference attempt, and independent tasks continue while another waits for a model, input, or owner reply.

Claims (`FOR UPDATE SKIP LOCKED`, renewable leases) and transactional commit checks prevent expired, cancelled, or superseded work from publishing. Output commits recheck current source/model bindings, cancellation, permissions, and input fingerprints; a late worker result alone never establishes completion. PostgreSQL transactions stay short, and async model/network work stays outside them; contention and lock errors remain observable rather than concealed as success.

Persist successful intermediate products before downstream work so restart and retry reuse valid checkpoints and recompute only unfinished or invalid steps. An external effect with a lost response has an **unknown** outcome: retain request identity and reconcile actual state before resending; retryability alone is never permission to duplicate an external message or action.

## Diagnostics and security

Operations provide a unified view of input readiness, stages, waiting reasons, failures, and output references without fabricating progress percentages. Diagnostics record safe identifiers, fixed failure codes, stage timing, and available usage—keeping source bodies, prompts, credentials, and raw provider errors out of routine logs. Structured test fixtures use generated inputs and isolated profiles. Same-process plugins and local CLI runtimes run as trusted owner code rather than an OS/VM malicious-code sandbox.

## Code and operational references

| Area | Entry points |
| --- | --- |
| Runtime adapters and shared tools | [packages/agent](../packages/agent), [model-agent.ts](../apps/server/src/model-agent.ts), [agent-runtime-registry.ts](../apps/server/src/agent-runtime-registry.ts) |
| Durable tasks and policy | [execution-engine.ts](../apps/server/src/execution-engine.ts), [shared execution schema](../packages/shared/src/execution.ts), [execution-policy.ts](../apps/server/src/execution-policy.ts) |
| Operation projection | [operations.ts](../apps/server/src/operations.ts) |
| Memory work | [Memory](memory.md), [material inputs](materials.md#processing-authority) |
| Import and media work | [processing](processing.md), [media setup](media-setup.md) |
| User conversation and external effects | [assistant](assistant.md) |

See [development](development.md) for build/profile commands, [testing](testing.md) and [test runbook](testing-runbook.md) for verification boundaries, and [troubleshooting](troubleshooting.md) for logs and recovery. Generated host tests do not establish live-model semantic quality, third-party package compatibility, or physical-device behavior.
