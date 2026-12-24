# Epoch 8 PostgreSQL storage verification

This snapshot covers the changes from `76957158a` through `315d8466b`. The storage tests pass. The server still fails compilation and cannot be started as an integrated application at this revision.

## Reproduce from the repository root

```sh
env -u LANG -u LC_ALL -u LC_CTYPE NODE_OPTIONS=--no-experimental-sqlite npm run test:file -w @mote/server -- test/pg-{foundation,assets,ingest,projections,evidence,files}.test.ts
npm run check:i18n
npm run check:config-example
npm run typecheck -w @mote/server
npm run build -w @mote/server
```

The test command uses shell brace expansion in zsh or bash. All 42 tests passed, with zero skipped or cancelled. The localization and configuration checks passed. Typecheck and build each exited 1 with 3,559 TypeScript diagnostics in 165 modules. The build stops before asset generation. Each column below counts compiler diagnostics at source locations once per run. Both runs reported the same counts in every file. Six edited modules account for 562 diagnostics in each run. The other 2,997 are in unchanged modules.

Fixtures ran against isolated PostgreSQL 18 clusters with generated data, including URL mode pointed at a test cluster over its own socket. They covered startup without locale variables, Unicode trigrams, the SQLite preservation guard, custom-format backup and restore, concurrent writers, partial batch rollback, restart, scope changes, racing deletion and after-commit notifications. The tests exercise the storage APIs directly. No live model, third-party service, external database, full host or legacy suite was exercised.

At the independent startup fix `1344cdcbb`, the regression removed and restored all three locale variables inside the test. It failed on the old runtime. The following checks passed before the storage migration began.

```sh
env -u LANG -u LC_ALL -u LC_CTYPE npm run test:file -w @mote/server -- test/pg-foundation.test.ts
npm run build -w @mote/server
npm run typecheck -w @mote/server
```

## Integration still required

- Open and close the async EvidenceStore in the host, replace synchronous permissions and storage adapters, and update Cordis wiring including the spending plugin. The host and sibling integration files were out of bounds.
- Port the high-level EvidenceReader, materials and material index, processing, imports, job execution, memory pipeline and deletion ledger, conversations, assistant, actions, and dependent routes to await reads, authorization, mutations and transaction hooks. The file and memory storage primitives are already async. The consumers listed below still include SQLite assumptions and unawaited calls.
- Connect the archive HTTP routes. The derived evidence archive, portable attachment operations and PostgreSQL backup and restore have isolated tests. Cross-feature JSON transfer and the HTTP bundle still require integration with materials, memories, rejection receipts, todos and processing. The old JSON endpoint calls methods absent from the new store. No SQLite migration or legacy compatibility path was added.
- Remove the remaining SQLite installers, query workers and fences once their callers move. The remaining worker requests cover maintenance, assistant feeds and follow-up, job discovery, material organizers, navigation and insight date state. Complete operations and full-suite fixture migration in phase 4.
- Daily counts use current, timezone-bounded PostgreSQL reads to avoid rewriting buckets on memory publication. Short CJK patterns can require scans. Vector scoring uses exact model-scoped pgvector cosine distance. Large-vault latency and live-model quality have not been measured.

## Per-module diagnostic counts

Paths are relative to `apps/server`. The last column identifies modules changed since the base commit. One defect may produce diagnostics at several locations.

| Module | Typecheck | Build | Edited |
| --- | ---: | ---: | --- |
| `src/action-input-scope.ts` | 12 | 12 |  |
| `src/action-service-inputs.ts` | 2 | 2 |  |
| `src/actions.ts` | 77 | 77 |  |
| `src/activity.ts` | 68 | 68 |  |
| `src/ambient-context.ts` | 8 | 8 |  |
| `src/assembly/memory.ts` | 4 | 4 |  |
| `src/assembly/processing.ts` | 8 | 8 |  |
| `src/assembly/sources.ts` | 8 | 8 |  |
| `src/assistant-actions.ts` | 10 | 10 |  |
| `src/assistant-card-storage.ts` | 13 | 13 |  |
| `src/assistant-cards.ts` | 80 | 80 |  |
| `src/assistant-change-feed.ts` | 76 | 76 |  |
| `src/assistant-commitment-storage.ts` | 4 | 4 |  |
| `src/assistant-commitments.ts` | 29 | 29 |  |
| `src/assistant-followup.ts` | 78 | 78 |  |
| `src/assistant-goals.ts` | 14 | 14 |  |
| `src/assistant-ideas.ts` | 54 | 54 |  |
| `src/assistant-matters.ts` | 16 | 16 |  |
| `src/assistant-onboarding.ts` | 23 | 23 |  |
| `src/assistant-routines.ts` | 19 | 19 |  |
| `src/assistant-task-acceptance.ts` | 11 | 11 |  |
| `src/assistant-task-steering.ts` | 23 | 23 |  |
| `src/assistant-tasks.ts` | 51 | 51 |  |
| `src/assistant-understanding.ts` | 20 | 20 |  |
| `src/assistant-workbench.ts` | 18 | 18 |  |
| `src/automatic-topics.ts` | 11 | 11 |  |
| `src/background-model-authorization.ts` | 27 | 27 |  |
| `src/batch-processing.ts` | 16 | 16 |  |
| `src/capture-admission.ts` | 4 | 4 |  |
| `src/capture-browser.ts` | 18 | 18 |  |
| `src/capture-context.ts` | 13 | 13 |  |
| `src/capture-memory-intake.ts` | 2 | 2 |  |
| `src/capture-raw-reader.ts` | 6 | 6 |  |
| `src/coding-conversation.ts` | 10 | 10 |  |
| `src/connection-services.ts` | 2 | 2 |  |
| `src/connections.ts` | 7 | 7 |  |
| `src/connectors/gmail-state.ts` | 5 | 5 |  |
| `src/connectors/gmail.ts` | 22 | 22 |  |
| `src/connectors/google.ts` | 8 | 8 |  |
| `src/connectors/lark-documents.ts` | 3 | 3 |  |
| `src/connectors/lark-state.ts` | 15 | 15 |  |
| `src/connectors/lark.ts` | 16 | 16 |  |
| `src/connectors/mcp-context.ts` | 2 | 2 |  |
| `src/connectors/mcp-import-state.ts` | 4 | 4 |  |
| `src/connectors/mcp.ts` | 32 | 32 |  |
| `src/connectors/recording-state.ts` | 32 | 32 |  |
| `src/connectors/recordings.ts` | 8 | 8 |  |
| `src/context-index.ts` | 6 | 6 |  |
| `src/context-query.ts` | 3 | 3 |  |
| `src/context-recall.ts` | 3 | 3 |  |
| `src/context-trees.ts` | 1 | 1 |  |
| `src/conversation-history.ts` | 2 | 2 |  |
| `src/conversation-lineage.ts` | 11 | 11 |  |
| `src/conversation-queue.ts` | 9 | 9 |  |
| `src/conversation-steering.ts` | 4 | 4 |  |
| `src/conversations.ts` | 72 | 72 |  |
| `src/developer-access.ts` | 17 | 17 |  |
| `src/device-library.ts` | 9 | 9 |  |
| `src/evidence-image.ts` | 15 | 15 |  |
| `src/evidence-reader.ts` | 279 | 279 |  |
| `src/evidence-routes.ts` | 2 | 2 |  |
| `src/external-calendar-actions.ts` | 3 | 3 |  |
| `src/features/memory/runtime.ts` | 11 | 11 |  |
| `src/features/notes.ts` | 4 | 4 |  |
| `src/features/processing/processing-services.ts` | 1 | 1 |  |
| `src/file-evidence.ts` | 11 | 11 |  |
| `src/file-export.ts` | 11 | 11 |  |
| `src/file-extraction-cache.ts` | 6 | 6 |  |
| `src/file-observations.ts` | 26 | 26 |  |
| `src/file-processing.ts` | 252 | 252 | Yes |
| `src/file-raw-reader.ts` | 35 | 35 |  |
| `src/file-reviews.ts` | 67 | 67 |  |
| `src/file-routes.ts` | 17 | 17 |  |
| `src/file-summary-lineage.ts` | 8 | 8 |  |
| `src/first-device-data.ts` | 8 | 8 |  |
| `src/host.ts` | 44 | 44 |  |
| `src/hotwords.ts` | 25 | 25 |  |
| `src/image-inputs.ts` | 11 | 11 |  |
| `src/image-materials.ts` | 9 | 9 |  |
| `src/image-processing.ts` | 119 | 119 |  |
| `src/import-memory-progress.ts` | 6 | 6 |  |
| `src/import-uploads.ts` | 2 | 2 |  |
| `src/imports.ts` | 73 | 73 |  |
| `src/insight-runs.ts` | 12 | 12 |  |
| `src/insight-snapshots.ts` | 11 | 11 |  |
| `src/job-queue.ts` | 72 | 72 | Yes |
| `src/library-source-view.ts` | 6 | 6 |  |
| `src/lifecycle-extensions.ts` | 5 | 5 |  |
| `src/maintenance.ts` | 11 | 11 |  |
| `src/managed-calendar.ts` | 7 | 7 |  |
| `src/material-catalog.ts` | 5 | 5 |  |
| `src/material-derivation.ts` | 3 | 3 |  |
| `src/material-index.ts` | 16 | 16 |  |
| `src/material-memory-work.ts` | 33 | 33 |  |
| `src/material-note-deletion.ts` | 8 | 8 |  |
| `src/material-organizers.ts` | 75 | 75 |  |
| `src/material-portable.ts` | 62 | 62 |  |
| `src/material-source-pin.ts` | 3 | 3 |  |
| `src/materials.ts` | 181 | 181 | Yes |
| `src/memory-control.ts` | 7 | 7 |  |
| `src/memory-image-grants.ts` | 9 | 9 |  |
| `src/memory-input-admission.ts` | 5 | 5 |  |
| `src/memory-input-authorization.ts` | 16 | 16 |  |
| `src/memory-input-plans.ts` | 5 | 5 |  |
| `src/memory-integration-settings.ts` | 9 | 9 |  |
| `src/memory-integration.ts` | 3 | 3 |  |
| `src/memory-lifecycle.ts` | 30 | 30 |  |
| `src/memory-model-authority.ts` | 1 | 1 |  |
| `src/memory-owner-questions.ts` | 7 | 7 |  |
| `src/memory-phase-outputs.ts` | 18 | 18 |  |
| `src/memory-pipeline.ts` | 169 | 169 |  |
| `src/memory-recipe-settings.ts` | 8 | 8 |  |
| `src/memory-topics-host.ts` | 2 | 2 |  |
| `src/memory.ts` | 54 | 54 | Yes |
| `src/model-authorization-host.ts` | 14 | 14 |  |
| `src/model-evidence-authority.ts` | 6 | 6 |  |
| `src/nav-state.ts` | 5 | 5 |  |
| `src/operations.ts` | 17 | 17 |  |
| `src/owner-calendar-instructions.ts` | 8 | 8 |  |
| `src/owner-identity-reprocess.ts` | 23 | 23 |  |
| `src/owner-identity.ts` | 10 | 10 |  |
| `src/owner-library-browse.ts` | 12 | 12 |  |
| `src/owner-questions-schema.ts` | 8 | 8 |  |
| `src/owner-questions.ts` | 19 | 19 |  |
| `src/plugin-center.ts` | 6 | 6 |  |
| `src/plugin-control-storage.ts` | 13 | 13 |  |
| `src/plugin-instance-state-storage.ts` | 10 | 10 |  |
| `src/plugins/action-capabilities.ts` | 14 | 14 |  |
| `src/plugins/agent-view-routes.ts` | 1 | 1 |  |
| `src/plugins/archive-export.ts` | 16 | 16 |  |
| `src/plugins/authorization-platform.ts` | 1 | 1 |  |
| `src/plugins/auxiliary-asr.ts` | 4 | 4 |  |
| `src/plugins/c10-integration.ts` | 2 | 2 |  |
| `src/plugins/import-services.ts` | 2 | 2 |  |
| `src/plugins/insight-auto-analyzer.ts` | 1 | 1 | Yes |
| `src/plugins/insight-legacy-migration.ts` | 2 | 2 |  |
| `src/plugins/media-execution-facts.ts` | 11 | 11 |  |
| `src/plugins/memory-deletions.ts` | 19 | 19 |  |
| `src/plugins/query-context.ts` | 1 | 1 |  |
| `src/plugins/query-preparation.ts` | 15 | 15 |  |
| `src/plugins/query-runs.ts` | 7 | 7 |  |
| `src/plugins/query-runtime.ts` | 2 | 2 |  |
| `src/plugins/sync-ingress.ts` | 2 | 2 |  |
| `src/plugins/vault-platform.ts` | 2 | 2 |  |
| `src/plugins/vault-storage-routes.ts` | 2 | 2 | Yes |
| `src/processing-runtime.ts` | 28 | 28 |  |
| `src/query-runs.ts` | 19 | 19 |  |
| `src/retirement-hooks.ts` | 30 | 30 |  |
| `src/run-execution.ts` | 5 | 5 |  |
| `src/semantic-extraction.ts` | 10 | 10 |  |
| `src/session-episode-folder.ts` | 5 | 5 |  |
| `src/source-context-catalog.ts` | 14 | 14 |  |
| `src/source-context-lineage.ts` | 4 | 4 |  |
| `src/source-item-recipe.ts` | 1 | 1 |  |
| `src/source-pipelines.ts` | 27 | 27 |  |
| `src/source-routes.ts` | 7 | 7 |  |
| `src/source-runtime-storage.ts` | 1 | 1 |  |
| `src/task-evidence.ts` | 7 | 7 |  |
| `src/task-records.ts` | 20 | 20 |  |
| `src/todos.ts` | 8 | 8 |  |
| `src/transcript-refinement.ts` | 4 | 4 |  |
| `src/usage-statistics.ts` | 23 | 23 |  |
| `src/usage.ts` | 7 | 7 |  |
| `src/voiceprints.ts` | 43 | 43 |  |
| `src/working-memory.ts` | 17 | 17 |  |
| **Total** | **3559** | **3559** | |

## Supplemental fixture type check

The server project excludes the test files. The following separate check found zero diagnostics in the six PostgreSQL test sources. The server-wide failures are recorded above.

```sh
cd apps/server && node --input-type=module <<'NODE'
import ts from 'typescript'
import path from 'node:path'
import fs from 'node:fs'
const cfg=ts.readConfigFile('tsconfig.json',ts.sys.readFile)
const parsed=ts.parseJsonConfigFileContent(cfg.config,ts.sys,process.cwd())
const tests=fs.readdirSync('test').filter(f=>f.startsWith('pg-')&&f.endsWith('.test.ts')).map(f=>path.resolve('test',f))
const program=ts.createProgram({rootNames:tests,options:{...parsed.options,rootDir:process.cwd(),noEmit:true,incremental:false,tsBuildInfoFile:undefined},projectReferences:parsed.projectReferences})
let total=0
for(const f of tests){
 const source=program.getSourceFile(f);
 for(const d of [...program.getSyntacticDiagnostics(source),...program.getSemanticDiagnostics(source)]){
   ++total;console.log(path.basename(f),1+source.getLineAndCharacterOfPosition(d.start).line,d.code,ts.flattenDiagnosticMessageText(d.messageText,' ').slice(0,205))
 }
}
console.log(tests.length,'test files',total,'diagnostics')
process.exitCode=total?1:0
NODE
```
