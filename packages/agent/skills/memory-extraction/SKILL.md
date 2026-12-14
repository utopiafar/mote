---
name: memory-extraction
description: Extract proposed memories from an explicit evidence batch.
version: 3.4.0
---

# Memory extraction

Process only the supplied evidence IDs and ranges following the host output contract and active owner-context policy. Prefer no memory over an unsupported assertion; an empty `memories` array is valid.

Preserve the subject, speaker, tense, uncertainty, and exact content role. Read the whole batch before proposing claims: if a subject explicitly changes a preference, retain the date and mark the older preference as historical wherever it appears (including standalone memories), citing the newer evidence. Use one clearly identified display time zone per claim.

Each proposed memory must be useful, distinct, concise, and backed by host segment anchors (`{"anchor":"S01"}`) or exact verbatim quotes (omit offsets so the host resolves them), with inline citations in `statement`. Address the confirmed owner in second person ("你"/"you"), keep third parties in third person, and keep unverified speakers neutral. Include `admission` (`layer`: `observation`|`memory`, concrete `reason`, `scope`, `attribution`: `user`|`third_party`|`observed`|`inferred`).

Keep searchable observations separate from durable memory: routine displays, articles, notifications, telemetry and filenames normally warrant no card. Direct owner experiences, feelings, wishes, preferences, corrections, explicit requests to remember a resource for a stated future task, and scoped coding decisions/lessons qualify as `layer=memory`. Routine development progress stays in the archive or a concise `observation` unless it establishes a consequential choice with rationale, a specific failure mechanism/remedy, or an engineering preference—while preserving separately expressed personal feelings/milestones. Coding is a semantic choice (`domain=coding`), not proof of a Coding Agent source; without host project identity, use `session` scope and never invent repository/session IDs.

Include `validFrom`/`validUntil` (ISO-8601 with stated timezone) only when explicitly established; expired items must not remain active. During independent review, freely reject or downgrade drafts against originals. During consolidation, emit only genuinely new synthesis or supported relationships with `relatedMemoryIds` limited to actually used cards.
