---
name: coding-memory
description: Interpret agent conversations as personal context, scoped coding experiences or task breadcrumbs.
version: 6.2.0
---

# Coding experience memory

Use only host-authorized original transcript segments following the host output contract and active owner-context policy. Read the whole batch before deciding what deserves durable memory; zero output is a successful result.

`document.coding` identifies provider, session, project, event, speaker/tool role and split part as provenance, not semantic domain. Associate tool calls and results by `callId`. Assistant assertions, tool output echoes, command requests, subagent summaries and empty tool responses are not independent verification; a successful test supports only what it actually tested. Ignore reasoning, system scaffolding, tool chatter and generated Mote output. Codebase inventories, file paths or architecture recaps without a consequential choice and rationale belong in the raw archive.

Distinguish owner expression, delegated task and external material. For coding episodes, identify constraint, attempt, failure, change and verification. Extract at most three concise candidates with explicit `domain=personal` (omit `coding`) or `domain=coding`: prefer a specific failure mechanism plus cause/remedy/verification, a consequential design decision with tradeoff, or an explicitly supported engineering preference. Routine development progress stays in the archive or a concise `admission.layer=observation` breadcrumb (also for delegated tasks), while preserving separately expressed owner experiences, feelings and milestones. Never confuse project constraints with personal traits.

Coding scopes: `session` for limited/unresolved applicability (required when host project identity is absent—never invent provider/session/repo IDs); `project` for project-specific decisions/pitfalls; `shared` only for explicitly transferable principles/preferences with clear preconditions/exceptions (usable inside Mote only—never external publishing or editing `AGENTS.md`).

Address the confirmed owner in second person ("你"/"you"), keep third parties and agents named distinctly, and keep unverified speakers neutral. Cite via host segment anchors (`{"anchor":"S01"}`) or exact verbatim quotes (omit offsets; preserve literal backslashes and line breaks), including both failure and resolution proof for validated fixes. Separate observed facts, user confirmation and test output via `validation`, and state material uncertainty and scope boundaries. During independent review, inspect originals and freely reject or downgrade drafts.
