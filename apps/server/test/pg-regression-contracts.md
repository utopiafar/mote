# Server regression contracts for Epoch 8

Each generated directory owns its database. `openTestStore` in
[the PostgreSQL harness](helpers/pg-test-harness.ts) reuses that database
on reopen. The harness creates databases from an installed template, or
from `template0` for first-install probes. The fast cluster disables
`fsync`, `synchronous_commit` and `full_page_writes`. Restoring a dump
into another clone verifies logical recovery. Tests of disk durability
use separate managed clusters with those settings enabled.
Startup, private path, legacy refusal and postmaster shutdown tests
use the managed runtime directly.
The test preload clears inherited connection targets. Explicit peer tests
connect through the disposable cluster's Unix socket.

## Storage checks

| Former SQLite check | PostgreSQL invariant and executable example |
| --- | --- |
| The four retired test files | `sqlite-database` → [pg-database](pg-database.test.ts), `sqlite-process-locks` → [pg-process-locks](pg-process-locks.test.ts), `sqlite-import-http` → [pg-import-http](pg-import-http.test.ts), `pr3-sqlite-indexes-and-pollers` → [pr3-postgres-indexes-and-pollers](pr3-postgres-indexes-and-pollers.test.ts). |
| Temporary topic views and update triggers | [Automatic topics](automatic-topics.test.ts) checks the actual queue, control and item rows. A privacy change updates the JSONB payload and indexed exclusion flag together. |
| Reused chunk rowids | [Actions](actions.test.ts) processes an unchanged chunk once, then discovers a new chunk at the same sequence under a different ID. |
| Rowids, insertion receipts and FTS shadow keys | [pg-database](pg-database.test.ts) checks explicit keys, `RETURNING`, row counts and exact integers on both sides of the JavaScript safe range. Trigram index maintenance preserves those keys. |
| Statement LRU, iterator isolation and schema invalidation | [pg-database](pg-database.test.ts) repeats named and unnamed reads on one backend through interleaving, rollback, savepoints and DDL. A named plan can be reused without reusing a result. |
| WAL descriptor lifetime, busy errors and competing writers | [pg-process-locks](pg-process-locks.test.ts) uses a child process and `FOR UPDATE NOWAIT`. The row remains locked across a second pool's open and close, then becomes writable after rollback. [Task revisions](task-records.test.ts) also probe advisory lock ownership. |
| Single-writer ordering of job state, evidence and operation changes | [Job transitions](pg-jobs.test.ts) use a second session and `FOR UPDATE NOWAIT` to check that the evidence change precedes the operation journal lock on enqueue, failure, retry and cancellation. [Shutdown and restart](shutdown-execution.test.ts) resumes 180 model waits alongside a queued file and preserves failed, deferred and cancelled work. |
| Savepoints, abort triggers and a full disk | [Generated write failures](fixtures/pg-writer.ts) exercise real transactions. [pg-foundation](pg-foundation.test.ts) checks SQLSTATE 53100 and [Memory cancellation](memory-background-state.test.ts) forces a serialization retry after earlier writes. |
| Schema pragmas, authorizer refusal and installation retries | [Catalog checks](helpers/pg-catalog.ts) compare installed definitions and constraints, reject a selected index with SQLSTATE 42501, and check rollback, outer transaction survival and idempotent retry. [Schema fingerprint](schema-fingerprint.test.ts) guards owner data. |
| Ordered installer lists and owner dependency checks | [Schema installation](schema-installation.test.ts) races first opens, checks the complete catalog, validates every constraint and compares exact projection seeds. [Memory installation](memory-search-schema.test.ts) rejects incompatible upstream storage, repeats late failures with and without retained receipts, and covers outer transactions. |
| SQLite workers, thread IDs and queue overflow | [Concurrent scans](perf-p2-worker-isolation-journey.test.ts) use PostgreSQL backend PIDs, preserve the 40 ms p95 and 150 ms maximum HTTP budgets and check request context, abort, timeout and backend replacement. [Pool saturation](perf-worker-thread-isolation-sync.test.ts) exercises a real single-session pool, bounded waits and shutdown. |
| Interactive feed worker calls | [Assistant journey](perf-p1-assistant-journey.test.ts) and [Wave A](perf-wave-a.test.ts) count calls to the async feed. Hot reads and HTTP 304 reuse the cached response. A write or privacy change invalidates it. |
| FTS triggers, token maps, rebuilds, WAL checkpoint tuning and poller change counts | [PR-3](pr3-postgres-indexes-and-pollers.test.ts) checks insert, replacement, deletion, native GIN reinstall, flushed commits and idle pollers. A row trigger with a nontransactional sequence detects even rolled-back writes across backends. [HTTP import](pg-import-http.test.ts) covers failure, retry and restart. |
| Query-plan scans, affinity, covering indexes and temporary sorts | [Query journeys](query-indexes-e2e.test.ts) and [PR-3](pr3-postgres-indexes-and-pollers.test.ts) run planner-selected `EXPLAIN (ANALYZE, BUFFERS)` on generated history. Ordered reads reject extra sorts. Covering probes freeze visibility and require zero heap fetches. |
| Read-only probes and statement counts | [Read hygiene](read-path-hygiene.test.ts) checks physical writes. [Query journeys](query-indexes-e2e.test.ts) count pool and transaction calls, including named statements. [Memory polling](memory-background-state.test.ts) compares tuple versions and values. |
| Database file copies, missing lazy tables and stale execution leases | [Combined recovery](combined-backup-recovery.test.ts) restores two independent custom dumps and immutable chunks. Eager job tables must be empty in the early snapshot. Later recovery preserves completed work and attempt counts, expires old claims and rebases import paths. [Import backup](import-backup.test.ts) and [plugin backup](plugin-memory-backup.test.ts) keep CLI manifest and package checks separate from native recovery. |

## Legacy and evidence boundaries

[Backend epoch](backend-epoch.test.ts), [store](store.test.ts),
[legacy insights](insight-legacy-migration.test.ts), [feedback](memory-feedback.test.ts)
and [configuration](config-ssot-and-cli.test.ts) use generated legacy inputs to
exercise refusal without adoption. [MVP baseline](mvp-baseline.test.ts) also
checks that a synthetic Epoch 3 file remains byte-for-byte unchanged. SQLite
inputs in the OpenCode tests model the external source format. All server
writes use PostgreSQL.

[Single-memory reads](memory-read-snapshot.test.ts) require key predicates on
every captured body read and check statement growth from 2,500 to 10,000
records. [Daily projections](perf-p2-materialized-daily-journey.test.ts) compare
visible records and require indexed time and publication-state predicates.

Memory fixtures publish originals and select the material's actual evidence
IDs through [the normal admission path](fixtures/memory-source.ts). Deletion,
privacy and revision tests retain the original IDs separately. The
[paused-source case](automatic-memory-recipes.test.ts) preserves an existing
intake grant, requires zero jobs while paused and verifies exactly one replay
on resume. [Ideas](perf-ideas-owner-questions.test.ts) checks that a newly
excluded quote disappears from the badge even when a peer changes privacy
after the cache is warm. Owner archive visibility and model authorization
are checked independently.

[Material publication](pg-materials.test.ts) checks the lock order against
a second writer. A replacement reserves its change sequence before
invalidating follow-up projections. The previous anchor stays current
until the replacement commits. Revised transcripts of 257 and 1,001 segments
must keep every unchanged evidence ID and chunk link. An invalid final link must
roll back earlier pages. Image locators and capture membership come from
one statement snapshot and a deleted membership revokes the next read.

[Batch admission](batch-processing.test.ts) freezes 14,200 anchors plus
their original. Body and permission reads require the same Material,
revision, block name and anchor. A stale binding with the correct block
name must yield neither a body nor a disclosure grant.

[Memory disclosure](pg-materials.test.ts) holds a withdrawal open in one
session. A second session must wait for the Material head before it can
authorize a model request. Commit denies the request and rollback preserves
the original grant. [The admission tests](memory-context-grant.test.ts)
also cancel during the final asynchronous check. The generated agent must
receive zero calls after cancellation, deletion or withdrawal.

[Agent deadlines](agent-deadline.test.ts) verify the caller's cancellation
reason before waiting for the generated provider's terminal event and
the durable usage receipt. [CLI restart](plugin-official-qoder-cli.test.ts)
uses a generated executable and counts Cordis boots. Restoring the active
selection must preserve the runtime already mounted during early startup.

[Admission waits](foreground-capacity-wait.test.ts) compare the committed
partial receipt before cooldown and after retry. [Usage scopes](usage-scope.test.ts)
revoke one consumer while its write and a sibling read are in flight.
The revoked writer must get a 503 and the sibling sees only committed work.
A PostgreSQL check violation must reach both callers with SQLSTATE 23514.

[Organizer commits](material-organizers.test.ts) exercise a transcript
change between the engine grant check and publication. The old generation
must remain visible as superseded, with no stale text published.
[Offline persona replay](persona-dataset.test.ts) drains the remaining
changes and verifies that no pending, failed or blocked steps remain
before reopening the generated vault.

[Plugin evidence](pg-evidence.test.ts) binds each result to the source
exclusions used to read it. A temporary permission change forces a fresh
read. Direct item exclusion invalidates the revision even without a
projection event. Both cases check visible bodies and daily counts.

[Memory shutdown](shutdown-execution.test.ts) keeps the active checkpoint
and consumes no attempt. It must never send an owner cancellation.
[Explicit cancellation](lifecycle-execution.test.ts) remains terminal
until the owner requests a retry.

[Capture admission](pg-evidence.test.ts) takes the assistant projection
before follow-up and navigation, including registration of a new device.
A competing session must still be able to lock both later rows while the
assistant row is held. [Background import](memory-import-background.test.ts)
reviews a prefix of seven originals before the stream resumes and commits
the final original only after 999 independent checkpoints. The validated
input stream pauses before each write transaction so the executor can
renew the lease. The single commit attempt must finish all 1,000 records.

[Memory preparation](memory-background-state.test.ts) compares the queued
child's retained fence with the actual parent row in PostgreSQL. Polling
must release the parent lease without rewriting the frozen batch, and
revocation must still invalidate the child's input authority.

[Recovery health](processing-recovery-health.test.ts) starts a separate
Central process with 64 persisted jobs over 100 originals. An independent
HTTP client keeps its one-second deadline. A timer observes a partially
committed backlog outside the writer transaction. The parent checks for a
surviving postmaster before removing the generated vault if Central exits
abruptly. [Memory health](memory-processing-health.test.ts) uses the same
cleanup after its 51 jobs over 2,712 originals.

[Concurrent messages](conversation-queue.test.ts) finish an earlier turn
between preparation and routing. A refresh rechecks authority, includes
that answer and excludes a later turn that has already finished.
[Steering](conversation-steering.test.ts) keeps independent messages
concurrent and verifies pinned recovery of acknowledged amendments.

[Conversation pages](pg-conversations.test.ts) discard hydrated rows and
reload once if a turn completes or an original disappears during the read.
A second change fails with HTTP 409. Frozen history reads reject the first
change and old receipts cannot authorize a forgotten body.

[Draft replay](assistant-drafts.test.ts) advances the task in a second
PostgreSQL session between the metadata and input reads. An identical
command must return the original receipt through a progress change during
validation or acceptance. Cancellation still rejects it. The [J1 journey](assistant-j1-journey.test.ts)
drops the first HTTP reply, waits for the Web client's decoded receipt
and checks the one durable task and its citations across a restart.

[Navigation](swr-and-async-stream-e2e.test.ts) holds the application date
steady across a real feedback commit. The badge must change immediately,
keep its ETag through 149 ms and wake at 150 ms with unchanged revisions.

[Extraction recovery](file-extraction-reuse.test.ts) distinguishes an issued
request with a durable receipt from an interrupted in-process transform.
The first waits for explicit confirmation. The second can run again locally.
Both paths check that the late result never becomes a reusable artifact.

[Media intake](import-media.test.ts) exercises transcription and OCR
with optional transcript refinement and image understanding turned off.
A test-owned loopback listener counts requests to the file analysis endpoint
separately from the generated Memory agent. Every intake case requires
zero HTTP model requests. [Refinement](transcript-refinement.test.ts)
and [image processing](image-processing.test.ts) cover the optional stages.

The [agent startup journey](agent-plugin-startup.test.ts) checks the current
in-process HTTP adapter against a generated provider. The former subprocess
and private runtime directory checks now require both to stay absent.
The journey also checks the exact requests, persisted citations,
configuration receipts and shutdown of the database pool.

## Running the tests

From `apps/server`, use a disposable home and temporary directory, local
PostgreSQL binaries and the project worker dependencies. The server runner
runs the long PostgreSQL workloads and the cold timing probes serially.
It runs the remaining files with at most four workers. Both batches use
the same 120-second default test timeout. Failure in either batch fails
the command. The PostgreSQL subset also runs with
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
