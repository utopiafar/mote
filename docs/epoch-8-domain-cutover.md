# Epoch 8 domain and storage boundaries

Central owns one vault. The process either starts a private managed PostgreSQL cluster or receives an explicit external target. A new profile starts empty. Finding a previous epoch, SQLite file or sidecar is a reason to stop and leave the directory intact. Starting, updating, restoring and resetting a profile must never convert or clear a legacy vault.

## Allowed dependencies

* Web, mobile and desktop use the HTTP protocol and serializable `@mote/shared` types. An official package uses the capabilities granted to its Cordis activation. A source ID, item ID or old cursor alone conveys no authority.
* Orchestration code chooses the requested operation and its scope. It awaits the domain result, including authorization, before sending content or announcing completion. Only the trusted server composition root supplies storage implementations. The Cordis-facing surface may return values, records and typed domain failures. It must never expose connections, transaction handles, driver errors, paths or encoded rows.
* A domain's storage implementation owns native queries, lock order, revision checks, the commit and any resulting notifications. Server startup, storage maintenance, offline backup and the generated storage fixtures may also use native PostgreSQL facilities. Keep assertions about rows, query plans, process locks, replayed sequences and rollback there. Journey tests assert the receipt, delivered content or denial seen by the caller.
* The database runtime owns connection lifetime, nesting, rollback, and before/after commit hooks. Evidence changes precede operation-journal publication. Pending revision increments respect savepoint rollback and flush in a canonical order before commit. Only committed revisions notify observers. A transaction that can write a file or reach a provider cannot be automatically replayed.

## How requests cross the boundary

Source selection awaits the registration or lookup. Only `source_not_found` means a source is absent. Pausing leaves the owner's historical records and cursor intact. It advances the access version so that resuming cannot make an earlier scan current again. A change to the authorized range has its own scope version. The connector pins the selection and authority for each scan. It rechecks before delivery, status and cursor changes. Source storage checks again under the write lock during unified ingest. A missing, revoked or expired selection cannot authorize a late checkpoint. A successful retry can replay an already delivered page without duplicating an original.

Context reads bind the visibility revision to the exclusions used for the read. A changed revision invalidates bodies and aggregates together. The library reuses at most one matching set of catalog facets per catalog instance. It still verifies delivery and generation for the page. Outbound export checks the selected source, material version and visibility at publication and records the receipt in the same storage operation. An interrupted worker retains replayable intent. Owner cancellation is a separate durable transition.

Offline backup acquires the stopped-vault guard and takes a native data snapshot. A private scratch database validates the epoch and removes reconnectable credentials, transient uploads, previews and machine-local package paths. The resulting snapshot supplies the chunk and pinned package inventory. SHA-256 checks cover the dump, referenced chunks, archived batches and package files. The manifest is written last. Host configuration, credential files and the running cluster directory are outside the archive. Backup still contains private originals and application state. Protect it as carefully as the vault.

Restore verifies the manifest and file types, stages into a fresh cluster and checks the application schema and references before publication. Managed restore publishes the newly initialized directory. External restore requires an empty database and uses a native transaction, with staged files withdrawn on a reported failure. The database and filesystem do not share a crash-atomic commit. Inspect both before retrying after a process or machine failure during publication. Use a fresh empty target for recovery and retain the source. Reconnect providers before resuming sync. This approach costs scratch space, local PostgreSQL binaries and an extra dump/restore pass even with external storage.

## Concrete changes

Line numbers compare `51c25269c` with this cutover. Server paths are relative to `apps/server/src/`. Paths beginning with `official-plugins/`, `scripts/`, `ops/` or `apps/` are repository-relative.

| Journey | Before | Domain owner and call sites after the change |
| --- | --- | --- |
| Slack | `official-plugins/slack/plugin.mjs:150,515,593` treated a lookup as the source | `official-plugins/slack/plugin.mjs:151,534,629` awaits selection, scan and read authorization |
| Notion and Feishu | `official-plugins/notion/plugin.mjs:223,603` and `official-plugins/feishu-session/plugin.mjs:149,199,467,533` used unresolved reads | `official-plugins/notion/plugin.mjs:224,623` and `official-plugins/feishu-session/plugin.mjs:150,200,481,638` await the host. `sources.ts:111,197,236,339` owns pause, scope, owner history and commit checks |
| CLI and profile backup | `ops/backup.ts:74–75` inspected a SQLite file | `ops/backup.ts:19` enters the same path as profile backup. `scripts/vault-backup.mjs:89,147,173,201` owns staging and publication. `pg-backup.ts:81,100,106` owns native storage |
| Plugin control and context | `plugin-center.ts:111,145` and `plugins/plugin-context-service.ts:55,106` reached into the database | `plugin-center.ts:113` consumes plugin control. `plugins/plugin-context-service.ts:110` wires `plugin-context-storage.ts:64–70` to one visibility snapshot |
| Ask, import and Memory | `plugins/query-preparation.ts:49,103,116`, `plugins/import-services.ts:89,154` and `features/memory/runtime.ts:62,120,145` manipulated persisted work | `query-runs.ts:223` owns preparation commit, `background-model-authorization.ts:453` binds import work, and `features/memory/runtime.ts:62,116,168` uses domain operations |
| Actions and export | `plugins/action-capabilities.ts:18–21` and `plugins/outbound-export-host.ts:209,231` used raw storage | `plugin-control-storage.ts:116–136` owns capability records. `plugins/outbound-export-host.ts:201` calls `outbound-exports.ts:70` for final authority and publication |
| Library and batches | `owner-library-browse.ts:32,40,58` and `batch-processing.ts:87,91` knew storage layouts | `owner-library-browse.ts:80–82` asks the catalog and checks delivery. `batch-processing.ts:152,187,283` reads through the execution engine |
| Insights and projection updates | `plugins/insight-auto-analyzer.ts:292,457,554` owned retry rows and locks. `projection-revisions.ts:81` updated revisions during writes | `insight-runs.ts:148,178` owns schedule identity, retry and publication. `projection-revisions.ts:91–96` stages increments through `pg-database.ts:204` |

## Scope of enforcement and remaining work

Run `npm run check:architecture` and `node --test scripts/check-dependencies-tests.mjs`. The domain check in `scripts/check-dependencies.mjs:185` scans official package code, the named migrated consumers and selected server and Web journeys. It rejects raw persistence access, SQL, and common unawaited source, state, binding and pin reads, including statically named aliases. It cannot establish authority across dynamically computed calls. Behavioral tests still need revocation during a suspended read, mutation and restart.

The following inventory command found 200 server source files at the common base and 182 after the changes. These are candidates for inspection, including legitimate storage implementations. Run it again with the revision before `--` to compare.

```sh
git grep -lE '(\.db([^a-zA-Z0-9_]|$)|PgDatabase|PgTransaction|SELECT |INSERT INTO |DELETE FROM |UPDATE [a-z_]+ SET )' -- 'apps/server/src/*.ts'
```

The boundary is incomplete. Action policy and follow-up still share files with native access in `actions.ts:63` and `assistant-followup.ts:331`. Memory planning, material organization and evidence reading remain mixed in `memory-pipeline.ts:318`, `material-organizers.ts:163` and `evidence-reader.ts:201`. Media processing still owns queue queries in `image-processing.ts:125` and `file-processing.ts:178`. Splitting those operations requires retaining each owner's existing checkpoint and authority transaction. New callers should use their public capabilities.

Trusted assembly still injects a database at `host.ts:1064` and `plugins/cordis-services.ts:490,518`. Boot protection keeps its private handle at `plugins/plugin-guardrails.ts:36`. These are server-internal edges. They must not propagate through plugin contexts. Generated fixture setup in `apps/server/test/fixtures/generated-history.ts` still inserts historical receipts and inspects durable checkpoints for the Web journeys. Changes to those row layouts belong in the storage fixture.
