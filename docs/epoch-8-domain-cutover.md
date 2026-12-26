# Domain and storage boundaries (Epoch 8)

This document is the authoritative contract for Central's Epoch 8 PostgreSQL storage model, domain ownership, async plugin/consumer boundaries, and transactional invariants.

## Why these boundaries exist

1. **Single-owner data safety**: An accidental migration, partial wipe, or stale background callback must never destroy, silently convert, or leak the owner's archive.
2. **Async PostgreSQL concurrency**: Unlike synchronous in-process SQLite calls, PostgreSQL reads and writes yield across `await` boundaries where revocation, source pauses, scope edits, or competing writers can interleave. Every domain operation must therefore pin and recheck authority inside the committing transaction rather than trusting earlier reads.
3. **Plugin and consumer isolation**: Keeping SQL, locks, transaction scopes, and filesystem paths strictly inside domain storage implementations lets orchestration code and Cordis plugins evolve safely without breaking lock order, visibility revisions, or audit receipts.

## Vault and epoch contract (must not break)

- Central owns **one vault** per instance, using either a private managed PostgreSQL 18 (minimum 17) cluster over a Unix socket or an explicitly configured external PostgreSQL target (`databaseUrlEnv` in `profile.json`, paired to `files/.vault-id`).
- A new profile starts empty. Detecting a prior epoch, legacy SQLite file (`mote.db` / `*.sqlite`), or sidecar is a hard stop that **must leave the legacy directory completely intact**. Starting, updating, restoring, or resetting a profile must never auto-convert or silently clear a legacy vault.
- **Unified ingest & single storage track**: All four envelope modalities (`event`, `document`, `conversation`, `blob`) enter through [IngestPipeline](../apps/server/src/ingest-pipeline.ts). [ContextReadService](../apps/server/src/context-read-service.ts) owns read visibility, [DeletionService](../apps/server/src/deletion-service.ts) owns hide/release/forgetting and cross-source canonical promotion, and [assets.ts](../apps/server/src/assets.ts) owns shared content-addressed `.plain` chunk GC.
- **Clean storage separation**: Runtime queues, dirty flags, and GC leases must stay in control/queue tables, never inside derived-output or artifact tables. Retired v1 tables and business SQL triggers are forbidden (`npm run check:architecture`).

## Allowed dependencies and async plugin boundary

- **Client boundary**: Web, Mac, Android, and experimental iOS communicate with Central solely over HTTP/SSE/MCP protocols and serializable `@mote/shared` types. Client local queues (`apps/desktop` via `node:sqlite`, `apps/android` via `SQLiteOpenHelper`) and external Coding sources (Codex/OpenCode/Hermes SQLite) are independent of Central's PostgreSQL vault.
- **Plugin & orchestration boundary**: Official packages and external `runtime: "service"` plugins use only the async, serializable Cordis host services granted to their activation (`moteContext`, `moteStorage`, `moteIngest`, `moteConnectors`, `moteOutboundExport`, `moteAgent`, `motePluginModel`, `motePluginRoutes`, `motePluginPages`, `motePluginJobs`). A bare source ID, item ID, or old cursor conveys no authority.
- **Private persistence**: Orchestration code chooses the operation and scope and awaits domain authorization before delivering content or announcing completion. Only the trusted server composition root ([host.ts](../apps/server/src/host.ts)) wires storage implementations. The Cordis-facing surface returns values, records, and typed domain failures—**never** raw PostgreSQL `db`/pool/transaction handles, driver errors, filesystem paths, or encoded rows.
- **Storage layer ownership**: Domain storage implementations own SQL, lock order, revision checks, commits, and post-commit notifications. Server startup, storage maintenance, offline backup, and generated storage fixtures may use native PostgreSQL facilities; journey tests should assert caller-visible receipts, delivered content, or denials rather than raw row internals.

## Transactional, visibility, and revocation invariants

These cross-boundary rules must remain intact across refactors:

- **Database runtime & commit order** ([pg-database.ts](../apps/server/src/pg-database.ts), [projection-revisions.ts](../apps/server/src/projection-revisions.ts)): The database runtime owns connection lifetime, savepoint nesting, rollback, and before/after-commit hooks. Evidence changes precede operation-journal publication; pending projection-revision increments respect savepoint rollback and flush in canonical order before commit; **only committed revisions notify SSE/observers**. A transaction that writes external files or calls an external provider must never be automatically replayed.
- **Sources & connector scanning** ([sources.ts](../apps/server/src/sources.ts), [connectors/lark.ts](../apps/server/src/connectors/lark.ts), [connectors/lark-state.ts](../apps/server/src/connectors/lark-state.ts), [plugin-instance-state-storage.ts](../apps/server/src/plugin-instance-state-storage.ts)):
  - Source selection awaits registration or lookup; only typed `source_not_found` means absence (unexpected errors must propagate).
  - Pausing keeps historical records and cursors intact while advancing `accessVersion`, so resuming cannot make an earlier scan current again; scope edits advance `syncScopeVersion`.
  - Connectors pin selection and authority for each scan, recheck before delivery/status/cursor updates, and recheck under the source write lock during unified ingest and state writes. A missing, revoked, or stale selection cannot authorize a late checkpoint; a clean retry may replay an already-delivered page without duplicating an original.
  - Instance state writes copy submitted cursor/version inputs before yielding, hold the source row lock through commit, and verify outer-transaction activation.
  - Disconnect failures preserve unexpected pause errors, still attempt remaining sources, and keep the connector disabled for owner retry.
- **Import admission** ([imports.ts](../apps/server/src/imports.ts)): Local request reservation covers admission only and serializes under the job lock with durable edits and cancellation. Preparation, confirmation, and retry derive their phase from the locked job; a cancelled parser requires explicit retry. Shutdown awaits in-flight submissions before its final scan.
- **Context visibility, library & outbound export** ([plugin-context-storage.ts](../apps/server/src/plugin-context-storage.ts), [owner-library-browse.ts](../apps/server/src/owner-library-browse.ts), [outbound-exports.ts](../apps/server/src/outbound-exports.ts)): Context reads bind visibility revisions to the exact exclusions used for the read so any privacy/exclusion change invalidates bodies and aggregates together. Card and Memory dependency checks resolve inside that visibility snapshot. Outbound export rechecks selected source, material version, and visibility at publication and records the receipt in the same storage operation; owner cancellation is a separate durable transition.
- **Actions & external dispatch** ([action-storage.ts](../apps/server/src/action-storage.ts), [plugins/action-capabilities.ts](../apps/server/src/plugins/action-capabilities.ts)): Actions storage owns proposal locks, draft links, replay receipts, extraction cursors, and publication. Owner and external calendar admission share the proposal transaction. External calls require a committed claim, recheck active grants and revisions after provider discovery, and distinguish confirmed withdrawal from transient authority read errors. A completed external send whose local receipt write fails must surface the failure **without sending a second time**.
- **Conversations & follow-up** ([conversations.ts](../apps/server/src/conversations.ts), [query-runs.ts](../apps/server/src/query-runs.ts), [assistant-followup-storage.ts](../apps/server/src/assistant-followup-storage.ts), [assistant-change-feed.ts](../apps/server/src/assistant-change-feed.ts)): The conversation writer belongs to storage and serializes settlement, steering, cancellation, and working-context updates (keeping model inference and usage waits outside the writer lock). Follow-up polls share one drain; change-feed retry eligibility is checked inside the transaction detaching claimed work.
- **Host settlement & usage ledger** ([plugins/query-runtime.ts](../apps/server/src/plugins/query-runtime.ts), [usage-storage.ts](../apps/server/src/usage-storage.ts)): Host attempt settlement awaits an existing terminal receipt on failure/yield as well as success without masking the original provider error. Usage views serialize receipt writes per meter, recheck caller authorization before admitting copied attribution, and verify leases before submitting outer commits.
- **Offline backup & restore** ([scripts/vault-backup.mjs](../scripts/vault-backup.mjs), [pg-backup.ts](../apps/server/src/pg-backup.ts), [ops/backup.ts](../ops/backup.ts)): Backup requires the stopped-vault guard, validates the Epoch 8 dump in a private scratch PostgreSQL cluster, strips reconnectable credentials, transient uploads, previews, and machine-local package paths, checksums all referenced chunks/batches/packages with SHA-256, and writes the manifest last. Restore verifies manifest, types, schema, and references in a scratch cluster before publication (external restore uses a single native transaction). Because PostgreSQL and filesystem publication do not share a crash-atomic commit, inspect both before retrying after an abrupt crash and always restore into a fresh empty target. Operational commands live in [Deployment](deployment.md#备份恢复和迁移).

## Enforcement and remaining cleanup

Run the static architecture gate and its self-tests from the repository root:

```sh
npm run check:architecture
node --test scripts/check-dependencies-tests.mjs
```

[scripts/check-dependencies.mjs](../scripts/check-dependencies.mjs) enforces six gates:

1. **Gate 1 (`zero-business-triggers`)**: Rejects business SQL triggers (allowing only explicit search-sync prefixes).
2. **Gate 2 (`ambient-isolation`)**: Prevents read-time ambient identity/speaker symbols from leaking into persisted annotations, hashes, or input stamps.
3. **Gate 3 (`single-track-v2`)**: Forbids SQL references to retired v1 tables (`captures`, `settings`, `file_*`, `material_*`, legacy edge/declaration tables).
4. **Gate 4 (`domain-boundary`)**: Scans `official-plugins/`, 46+ named Central consumers, and cross-client contract/journey suites to reject raw storage access (`db`, `sqlitePath`, `pgdata`, `poolConfig`), driver imports (`pg`, `node:sqlite`, `better-sqlite3`), inline SQL, and unawaited plugin source/state/binding/pin calls. (Dynamic computed calls are additionally covered by behavioral revocation tests; see [PostgreSQL regression contracts](../apps/server/test/pg-regression-contracts.md).)
5. **Gate 5 (`vault`)**: Restricts `restoreDatabase` and direct `DELETE FROM assets` to their sole storage owners (`pg-backup.ts`, `assets.ts`).
6. **Gate 6 (`authority`)**: Forbids direct `SELECT fence FROM jobs` bypasses outside `job-queue.ts`.

### Known server-internal edges and remaining splits

- **Trusted assembly edges** (must never leak into plugin contexts): [host.ts](../apps/server/src/host.ts), [plugins/cordis-services.ts](../apps/server/src/plugins/cordis-services.ts), and [plugins/plugin-guardrails.ts](../apps/server/src/plugins/plugin-guardrails.ts) hold server-internal database references for wiring and boot protection.
- **Mixed orchestration/storage modules** (new callers must use their public capabilities rather than adding raw SQL): [assistant-tasks.ts](../apps/server/src/assistant-tasks.ts), [memory-pipeline.ts](../apps/server/src/memory-pipeline.ts), [material-organizers.ts](../apps/server/src/material-organizers.ts), [evidence-reader.ts](../apps/server/src/evidence-reader.ts), [image-processing.ts](../apps/server/src/image-processing.ts), [file-processing.ts](../apps/server/src/file-processing.ts), and [image-materials.ts](../apps/server/src/image-materials.ts).
- **Test fixtures**: [apps/server/test/fixtures/generated-history.ts](../apps/server/test/fixtures/generated-history.ts) seeds storage fixtures directly for Web journeys; [apps/server/test/fixtures/offline-vault.ts](../apps/server/test/fixtures/offline-vault.ts) uses SQLite solely to synthesize legacy refusal fixtures; some older server tests still inspect rows directly outside Gate 4.
