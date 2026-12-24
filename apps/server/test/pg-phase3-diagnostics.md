# PostgreSQL 18 Epoch 8 consumer verification

The phase 3 changes run from `504a4ca20` through `27cb213bd` on `feat/postgres-epoch8`. All 83 implementation and test commits are included in the final run. The separate verification commit only records these results.

## Results

| Check | Result |
| --- | --- |
| Server typecheck and build | Both exited successfully with zero TypeScript diagnostics |
| Independent server typecheck with incremental compilation disabled | Passed |
| PostgreSQL suites | 187 passed across 29 files, zero failed, skipped, cancelled or pending |
| Separate TypeScript diagnostics for PostgreSQL fixtures | Zero across all 29 files |
| Localization and configuration example | Both passed |
| Git whitespace and scope | Clean across the range. All changes are under `apps/server/src` and `apps/server/test` |

The phase 2 inventory recorded 3,559 diagnostics across 165 server modules. No server compiler errors remain. The PostgreSQL fixtures used generated identities, content, credentials and private temporary clusters. The URL-mode fixture targets its own generated cluster. Model and connector responses in these tests are synthetic. The full host uses Fastify injection and Cordis with no configured model. No production profile, external database, real account, paid model or physical device was used.

## Reproduce

Run from the repository root with the shared and Agent packages built and PostgreSQL 18 with the required extensions installed.

```sh
npm run check:i18n
npm run check:config-example
cd apps/server
export NODE_OPTIONS=--no-experimental-sqlite
env -u LANG -u LC_ALL -u LC_CTYPE MOTE_DATABASE_URL='' npm run test:file -- test/pg-*.test.ts
npm run typecheck
npm run build
../../node_modules/.bin/tsc -p tsconfig.check.json --noEmit --incremental false
git diff --check 504a4ca20..HEAD
git diff --check
```

## Evidence by boundary

| Boundary | Main tests and observations |
| --- | --- |
| Authorization and original reads | `pg-reader`, `pg-authority`, `pg-files` and `pg-materials` exercise revoked grants during hydration, disposed readers, historical pins, deferred bytes, correction races and rollback. |
| Execution | `pg-jobs` covers concurrent idempotent submissions, conflicting identities, skipping a locked row, renewable leases, expired claims, stale completions, receipt rollback, postcommit revocation and waiting for child admission. |
| Memory and processing | `pg-memory`, `pg-lifecycle`, `pg-processing`, `pg-coding` and `pg-audio` cover generated answers, withdrawn grants, plans, durable settlement, classifier and processor lifecycles, OCR and corrections. |
| Imports and portable transfer | `pg-imports` and `pg-transfer` exercise streaming, unified ingest, cancellation, late failure rollback, replay, restricted export, attachment checks and inactive restored sources. |
| Feature modules and conversation delivery | Tasks, questions, cards, follow-up, actions, insights, connectors, queries and conversations have generated integration cases for their async lifecycles, history and permissions. |
| Host and plugin wiring | `pg-host` and `pg-plugins` cover independently composed services and scope retirement. `pg-app` boots Central, checks authenticated HTTP payloads, exercises Agent View deactivation during delivery, starts deferred work, joins accepted sweeps, and performs an owned PostgreSQL stop and restart with one durable Todo receipt. |
| Retrieval | `pg-evidence` checks a single indexing pass with deferred queue admission and a generated embedding. It also checks literal wildcard escapes, mandatory terms during Chinese fallback, exact-match priority and forgotten results. |

## Scope and outstanding work

- The migration targets clean Epoch 8 installations. No existing SQLite data was converted. The old database path remains in the configuration response for compatibility. The startup refusal for an existing SQLite profile and the legacy encryption probe used by profile and backup tooling remain. Runtime SQLite workers, database adapters and replaced schema installers were removed.
- The PostgreSQL run excludes 567 other `.test.ts` files. A static scan of tracked test sources found 35 files importing removed modules, 393 containing `node:sqlite` or `.db.prepare(`, and 298 using a direct `new Store(` or `new EvidenceStore(` constructor. The categories overlap in a union of 456 files. The static scan identifies migration candidates. The number of failing legacy tests remains unknown. None of the 29 PostgreSQL test files matched. Legacy SQL assertions and non-PostgreSQL fixtures still need phase 4 work.
- Archive export rejects the entire request with HTTP 409 if the snapshot contains restricted captures or if covered rows change during hydration. This conservative policy can require a retry. Restored sources remain disabled. An outbound filesystem rename and its PostgreSQL receipt cannot share a single crash-atomic transaction.
- Material text is reindexed as a whole, including Coding appends. No production-scale latency or throughput benchmark was run. The operations API retains numeric cursors and orders shared jobs deterministically. Removing older operations between requests can shift ordinal positions.
- No live-service, real-device, deployment or release verification was performed. These results cover the server and generated PostgreSQL fixtures.

## Tested commit sequence

The full run covers the combined tree at the final code commit. During development each slice also received targeted verification. The fixtures column lists PostgreSQL tests changed by that commit. A dash indicates that the slice used existing tests.

| Commit | Change | Fixtures changed |
| --- | --- | --- |
| `7497330f1` | Await evidence exposure, lineage, context and original read policies on PostgreSQL | reader |
| `77339e820` | Claim active jobs with SKIP LOCKED, renewable leases and transactional fenced settlement | jobs |
| `c3b9c6060` | Transact memory extraction, publication, corrections and rejection lineage in PostgreSQL | memory |
| `df5923368` | Serialize memory input grants, persist plans and fence phase outputs on PostgreSQL | memory |
| `770c03bae` | Wait for queue admission before sampling active tasks in drain | jobs |
| `aec2aaf04` | Run memory planning, activation, model phases and durable settlement asynchronously on PostgreSQL | memory |
| `e01a4aa91` | Publish and index versioned materials on PostgreSQL and revalidate derived reads at delivery | materials |
| `9ce547a39` | Fence transcript edits and file review receipts with asynchronous source checks | files |
| `c7cc39cc8` | Await file observation scopes, preview visibility and deferred image input checks | processing |
| `7192ac6e0` | Run Cordis processing DAGs with awaited grants, dependency reads and transactional output publication | processing |
| `2e8a9d0d5` | Fence PostgreSQL import receipts, stream verified inputs and await original attachment commits | imports |
| `8046171c8` | Revalidate model grants and publish transaction-local authority only after PostgreSQL commit | authority |
| `cd8a15eab` | Await vault lifecycle, scoped job commits and import service activation in the host | host |
| `ee5316649` | Await source, attachment and blob authorization throughout request and commit admission | host |
| `3a9059e84` | Serialize material memory planners and claim each input with the PostgreSQL job receipt | materials |
| `51c1f267a` | Persist conversation lineage and task receipts with PostgreSQL revalidation and cascading retirement | conversations |
| `3f5e47487` | Await live model source grants and history proofs at each query boundary | authority |
| `28a19480c` | Read paged operations, shared job detail and waiting reasons on PostgreSQL | host |
| `34389d44f` | Restore version 2 archives through PostgreSQL ingest and fence bundle delivery against concurrent withdrawal | transfer |
| `3e7bfae20` | Serialize local task requests, preserve edits on transfer and retire replaced vault installers | transfer |
| `fcbdf4d4d` | Run scheduled maintenance against the owned PostgreSQL pool and await shutdown | host |
| `c29da1290` | Persist admitted usage in order and await PostgreSQL recovery and terminal receipts | host |
| `dcd173ee8` | Fence lifecycle checkpoints, automatic admission and working summaries with PostgreSQL transactions | conversations, lifecycle |
| `b2fcf1cfb` | Await Cordis lifecycle activation, frozen integration reads and review receipts | lifecycle |
| `b108230a0` | Resolve deletion capabilities asynchronously and recheck note aliases under the capture lock | materials |
| `49d48d099` | Route Coding batches through PostgreSQL ingest with atomic head, material and consumer receipts | coding, materials |
| `52b73b0a7` | Recheck PostgreSQL source heads and async collection grants on each raw delivery | reader |
| `3920efb89` | Build and revalidate material organizer outputs from PostgreSQL changes and capture receipts | materials |
| `91fe9aa98` | Measure PostgreSQL tool and turn activity with ordered observations and civil-day cursors | host |
| `d33adec6a` | Serialize assistant matter edits and admit due routines with transactional task receipts | assistant |
| `e8b66a72e` | Fence Cordis state CAS, command receipts and plugin boot recovery on PostgreSQL | plugins |
| `964b23b96` | Await Cordis build control and fence processing, activation and selection on committed intent | plugins |
| `5e1f913fe` | Revalidate material authority and preserve owner edits on asynchronous outbound export | materials |
| `8e4f6b711` | Journal developer events in commit order and revalidate grants at delivery | plugins |
| `315ce9613` | Recheck owner questions after provider waits and commit reply effects and receipts together | assistant |
| `91b416f0e` | Repin authorized material ranges and await memory owner clarification effects through Cordis | materials |
| `de0808fa7` | Admit and settle PostgreSQL batches and await live disclosure checks at model boundaries | memory |
| `9a65d807a` | Admit owner drafts and fence assistant task execution and steering receipts on PostgreSQL | tasks |
| `872b88241` | Serialize assistant change polling and revalidate PostgreSQL discovery on admission | tasks |
| `c79cd4a27` | Use transactional voiceprint attribution and retire the legacy audio and insight installers | audio |
| `8c621d46f` | Serialize media execution observations and await receipts before local processing requests | processing |
| `d3125a72d` | Run file recipes, processing grants and artifact receipts through the native PostgreSQL queue | processing |
| `65a6e693e` | Fence image processing, client OCR and historical replay with asynchronous grants and native receipts | processing |
| `7f94eaf82` | Project memory coverage, operation membership and activity pages from PostgreSQL receipts | host, memory |
| `9eb4278bb` | Fence insight execution, serialize report versions and publish snapshot receipts through PostgreSQL | insights |
| `6398d5ba6` | Serialize action confirmations and leases, scrub deleted evidence and fence calendar extraction in PostgreSQL | actions |
| `737854dda` | Await scoped plugin grants, recheck action claims and commit managed receipts atomically | actions |
| `8b8b4b815` | Join assistant task authorization, Todo creation and action link replay in one PostgreSQL transaction | tasks |
| `0b5d00f79` | Revalidate owner history and external calendar receipts before postcommit dispatch | actions |
| `48fe3e8cc` | Store connector snapshots, scoped aliases and recording checkpoints in PostgreSQL | connectors |
| `39c1835ab` | Await connector receipts and stabilize original and source identities across JSONB round trips | connectors |
| `bcfce3b54` | Await Cordis memory phase registration and startup under host resource ownership | — |
| `f5bebc012` | Await Lark discovery and MCP read scopes, rechecking credentials before delivery | connectors |
| `5afbcee0e` | Persist query admission, progress and settlement with PostgreSQL receipts and postcommit activation | queries |
| `798b79049` | Await Ask preparation, steering and authorization through query activation and terminal delivery | queries |
| `2c08fb272` | Validate raw source snapshots with the same canonical hash used at ingest | — |
| `8d78144da` | Resolve assistant cards, activity and feedback with live PostgreSQL scope and version checks | cards |
| `15588319d` | Revalidate original material and retire dependent commitment corrections on PostgreSQL | cards, materials |
| `6cd8c9028` | Page active follow-up changes on PostgreSQL and compact settled automatic reviews at activation | followup |
| `3d3125de8` | Await follow-up analysis, review lineage, policy checks and automatic settlement on PostgreSQL | followup |
| `a3148c1b1` | Fence onboarding selections and checkpoints, and await committed source withdrawals | followup |
| `f0d0e1061` | Serialize PostgreSQL insight scans and await plugin day receipts and committed invalidations | insights |
| `e66d41d49` | Load owner attribution at startup and publish identity and reprocessing changes after commit | assistant |
| `766e37680` | Serve live Ideas and navigation projections, retire SQLite workers and boot full Central on PostgreSQL | app, cards |
| `e30948be3` | Await Goals and Workbench reads and serialize follow, restore and stale-item archival | app, cards |
| `6a03f8895` | Await ambient evidence enrichment and fence Agent View reads through Cordis delivery | app |
| `7abf59856` | Resolve live source restrictions and pin only authorized historical conversation turns | conversations, reader |
| `9e30b794b` | Await Memory HTTP selection, publication checks, lifecycle and native retry scans | app |
| `2b8f97364` | Publish authorized topic classifications and recheck every dependency during tree browsing | app, memory |
| `d44cbc4b0` | Serialize PostgreSQL hotword admission and recheck auxiliary transcription before dispatch | app, audio |
| `867182476` | Await capture, note and device library reads and thumbnail retention checks | app |
| `7ee6ad25e` | Await collector bindings, source route authorization and sync batch admission | app, plugins |
| `c36fc7b5b` | Revalidate file requests, ranged playback, maintenance selection and retained transcript exports | app, files |
| `ef4522aeb` | Serve version-pinned library pages, source matches and material views on PostgreSQL | app, materials |
| `cdab83cf4` | Await active Action providers, connection services, task and processing responses | actions, app |
| `abb736f2f` | Await Coding and segment evidence validation and fence completed workflow handoffs | coding, processing |
| `eb6b550eb` | Resolve host policy, owner annotations, diagnostics and time zones before delivery | app, evidence |
| `02aab2571` | Await native fact windows, commitment pages and queue snapshots before HTTP serialization | app |
| `6cc7ce9a9` | Drain index admission and job projection before finishing an embedding tick | evidence |
| `f79b55123` | Join configuration observers, Cordis publications and in-flight work through host shutdown | app |
| `0d1c1bba8` | Keep explicit search constraints across PostgreSQL CJK fallback and rank only recalled terms | evidence |
| `ff33c33b3` | Validate plugin receipts and await typed vault and evidence contracts | — |
| `27cb213bd` | Exercise owned PostgreSQL startup, durable HTTP replay and clean host restart | app |
