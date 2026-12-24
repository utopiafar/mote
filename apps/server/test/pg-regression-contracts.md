# Server regression contracts for Epoch 8

Each generated directory owns its database. `openTestStore` in
[the PostgreSQL harness](helpers/pg-test-harness.ts) reuses that database
on reopen. The harness creates databases from an installed template, or
from `template0` for first-install probes. Tests of startup, private paths,
legacy refusal and postmaster shutdown use the managed runtime directly.
The test preload clears inherited connection targets. Explicit peer tests
connect through the disposable cluster's Unix socket.

## Storage checks

| Former SQLite check | PostgreSQL invariant and executable example |
| --- | --- |
| Rowids, insertion receipts and FTS shadow keys | [pg-database](pg-database.test.ts) checks explicit keys, `RETURNING`, row counts and exact integers on both sides of the JavaScript safe range. Trigram index maintenance preserves those keys. |
| Statement LRU, iterator isolation and schema invalidation | [pg-database](pg-database.test.ts) repeats named and unnamed reads on one backend through interleaving, rollback, savepoints and DDL. A named plan can be reused without reusing a result. |
| WAL descriptor lifetime, busy errors and competing writers | [pg-process-locks](pg-process-locks.test.ts) uses a child process and `FOR UPDATE NOWAIT`. The row remains locked across a second pool's open and close, then becomes writable after rollback. [Task revisions](task-records.test.ts) also probe advisory lock ownership. |
| Savepoints, abort triggers and a full disk | [Generated write failures](fixtures/pg-writer.ts) exercise real transactions. [pg-foundation](pg-foundation.test.ts) checks SQLSTATE 53100 and [Memory cancellation](memory-background-state.test.ts) forces a serialization retry after earlier writes. |
| Schema pragmas, authorizer refusal and installation retries | [Catalog checks](helpers/pg-catalog.ts) compare installed definitions and constraints, reject a selected index with SQLSTATE 42501, and check rollback, outer transaction survival and idempotent retry. [Schema fingerprint](schema-fingerprint.test.ts) guards owner data. |
| FTS triggers, token maps, rebuilds, WAL checkpoint tuning and poller change counts | [PR-3](pr3-postgres-indexes-and-pollers.test.ts) checks insert, replacement, deletion, native GIN reinstall, flushed commits and idle pollers. A row trigger with a nontransactional sequence detects even rolled-back writes across backends. [HTTP import](pg-import-http.test.ts) covers failure, retry and restart. |
| Query-plan scans, affinity, covering indexes and temporary sorts | [Query journeys](query-indexes-e2e.test.ts) and [PR-3](pr3-postgres-indexes-and-pollers.test.ts) run planner-selected `EXPLAIN (ANALYZE, BUFFERS)` on generated history. Ordered reads reject extra sorts. Covering probes freeze visibility and require zero heap fetches. |
| Read-only probes and statement counts | [Read hygiene](read-path-hygiene.test.ts) checks physical writes. [Query journeys](query-indexes-e2e.test.ts) count pool and transaction calls, including named statements. [Memory polling](memory-background-state.test.ts) compares tuple versions and values. |
| Database file copies, missing lazy tables and stale execution leases | [Combined recovery](combined-backup-recovery.test.ts) restores two independent custom dumps and immutable chunks. Eager job tables must be empty in the early snapshot. Later recovery preserves completed work and attempt counts, expires old claims and rebases import paths. [Import backup](import-backup.test.ts) and [plugin backup](plugin-memory-backup.test.ts) keep CLI manifest and package checks separate from native recovery. |

## Legacy and evidence boundaries

[Backend epoch](backend-epoch.test.ts), [store](store.test.ts),
[legacy insights](insight-legacy-migration.test.ts), [feedback](memory-feedback.test.ts)
and [configuration](config-ssot-and-cli.test.ts) use generated legacy inputs to
exercise refusal without adoption. SQLite inputs in the OpenCode tests model
the external source format. All server writes use PostgreSQL.

Memory fixtures publish originals and select the material's actual evidence
IDs through [the normal admission path](fixtures/memory-source.ts). Deletion,
privacy and revision tests retain the original IDs separately. A paused
source retains its grant while new processing waits for resume. Owner archive
visibility and model authorization are checked independently.

## Running the tests

From `apps/server`, use a disposable home and temporary directory, local
PostgreSQL binaries and the project worker dependencies. The server runner
bounds file concurrency at four. The PostgreSQL subset also runs with
Node's SQLite module disabled.

```sh
npm run typecheck
npm run build
NODE_OPTIONS=--no-experimental-sqlite npm run test:file -- --test-reporter=tap test/pg-*.test.ts
```

For all generated journeys, set `MOTE_TIMING_TESTS=1`, `MOTE_PERSONA_REPLAY=1`,
`MOTE_TEST_AGENT_STARTUP_JOURNEY=1` and `MOTE_CALENDAR_TEST_CODEX` to the installed
Codex executable before `npm test`. The calendar test gives the app server
its own generated configuration and uses local MCP tools. The opt-in live
Memory script and Android upload host are separate from this suite.
