# Current architecture map

This page maps Mote's current modules, code entry points, storage boundaries, and gaps against the long-term direction in [Product](product.md) and [Design](design.md).

Central owns the shared archive, processing, retrieval, and submitted conversation, task, and Action state. Clients own local collection, local privacy filtering, offline persistence and synchronization, and authorized device capabilities.

```mermaid
flowchart LR
  I[Collection & intake] --> A[Archive & processing]
  A --> R[Original & memory retrieval]
  R --> P[Applications & agents]
  P --> X[Authorized actions]
  X --> P
```

Authorized archived material can be retrieved directly without waiting for Memory extraction. Plugins, model providers, configuration, durable execution, and diagnostics support the entire path.

## Client navigation

Web and the Mac main window render the same Central workspace. They open to **Chat** and render the **eight built-in entries** from the shared catalog (5 Daily + 3 Manage), plus any owner-pinned plugin pages appended to Daily. Plugin Center / Extensions is managed under **Settings** (and Android's `m` menu also renders server-declared plugin pages plus a **Plugins & extensions** entry). The Mac local window handles local capture, sources, and device settings.

Android opens to native Chat, places the five daily entries in its bottom bar, opens the management entries and plugin pages from the `m` menu, and hosts the bundled offline Central Web shell (`CentralPluginWebActivity`). iOS ships `CapturePolicySync` and the bundled offline `WKWebView` Central Web shell (`CentralWebShellView`) exposing Central and server-declared plugin pages via `window.moteNative`. Device capture and sync controls stay native on each collector.

Code entry points: [Shared catalog](../packages/shared/src/ui-navigation.ts) · [Web shell](../apps/web/src/WorkspaceSidebar.tsx) · [Mac main window](../apps/desktop/src/main.ts) · [Android navigation](../apps/android/app/src/main/java/dev/mote/collector/PrimaryNavigation.kt) · [iOS Web shell](../apps/ios/App/CentralWebShellView.swift)

| Group | Entry | Current destination |
| --- | --- | --- |
| Daily | Chat | Continuing main conversation for questions, records, and background work. |
| Daily | Feed | Recent changes, recaps, and activity history. |
| Daily | Ideas | Suggestions, questions needing owner input, and accepted work. |
| Daily | Goals | Commitments, matters, to-dos, calendars, routines, and follow-up. |
| Daily | Library | Materials, records, files, screenshots, recordings, import, and device sources. |
| Manage | Memory | Memory cards, people, topics, and items awaiting review. |
| Manage | Connections | Devices, external services, AI access (MCP/Webhooks/Developer API), and "Get to know me." |
| Manage | Settings | Models, plugins & extensions, media preparation, appearance, storage, usage, diagnostics, and app settings. |

## Responsibilities and code entry points

| Responsibility | Current scope | Code entry points |
| --- | --- | --- |
| Collection & intake | Mac / Android / experimental iOS capture, explicit notes, source sync, built-in & plugin connectors, unified 4-modality intake | [desktop](../apps/desktop), [android](../apps/android), [ios](../apps/ios), [ingress.ts](../apps/server/src/ingress.ts), [ingest-pipeline.ts](../apps/server/src/ingest-pipeline.ts), [sources.ts](../apps/server/src/sources.ts), [connectors](../apps/server/src/connectors) |
| Archive & processing | PostgreSQL vault, content-addressed `.plain` chunks, versioned Materials, file/image/audio processing, managed Python workers | [evidence-store.ts](../apps/server/src/evidence-store.ts), [assets.ts](../apps/server/src/assets.ts), [materials.ts](../apps/server/src/materials.ts), [evidence-archive.ts](../apps/server/src/evidence-archive.ts), [file-processing.ts](../apps/server/src/file-processing.ts), [image-processing.ts](../apps/server/src/image-processing.ts), [workers](../workers) |
| Memory, visibility & retrieval | `ContextReadService` & `DeletionService`, `EvidenceReader`, `pg_trgm`/BM25/optional `pgvector` hybrid retrieval, Memory extraction/review/publication | [context-read-service.ts](../apps/server/src/context-read-service.ts), [deletion-service.ts](../apps/server/src/deletion-service.ts), [evidence-reader.ts](../apps/server/src/evidence-reader.ts), [context-query.ts](../apps/server/src/context-query.ts), [pg-retrieval.ts](../apps/server/src/pg-retrieval.ts), [memory-pipeline.ts](../apps/server/src/memory-pipeline.ts), [packages/agent](../packages/agent) |
| Assistant applications & live updates | Main conversation, tasks, matters, suggestions, feedback, notifications, foreground SSE revision stream (`/api/events`) | [apps/web](../apps/web), [conversations.ts](../apps/server/src/conversations.ts), [assistant-tasks.ts](../apps/server/src/assistant-tasks.ts), [assistant-notifications.ts](../apps/server/src/assistant-notifications.ts), [events-sse.ts](../apps/server/src/events-sse.ts) |
| Action execution | Connected Todo, calendar, and messaging product commands, owner & external MCP calendar authorization, committed claims, receipts | [actions.ts](../apps/server/src/actions.ts), [action-storage.ts](../apps/server/src/action-storage.ts), [assistant-actions.ts](../apps/server/src/assistant-actions.ts), [assistant-drafts.ts](../apps/server/src/assistant-drafts.ts), [owner-calendar-instructions.ts](../apps/server/src/owner-calendar-instructions.ts), [external-calendar-actions.ts](../apps/server/src/external-calendar-actions.ts) |
| Plugins & shared foundations | Cordis server plugin spine, bundled & official external service plugins, configuration, durable execution, diagnostics, shared contracts | [host.ts](../apps/server/src/host.ts), [foundation.ts](../apps/server/src/foundation.ts), [assembly](../apps/server/src/assembly), [plugin-center.ts](../apps/server/src/plugin-center.ts), [cordis-services.ts](../apps/server/src/plugins/cordis-services.ts), [config-service.ts](../apps/server/src/config-service.ts), [execution-engine.ts](../apps/server/src/execution-engine.ts), [scheduler.ts](../apps/server/src/scheduler.ts), [packages/shared](../packages/shared), [official-plugins](../official-plugins) |

[host.ts](../apps/server/src/host.ts) is the Central composition root backed by [foundation.ts](../apps/server/src/foundation.ts) and modular wiring in [apps/server/src/assembly/](../apps/server/src/assembly). Central wires built-in domains directly in TypeScript, collects HTTP routes in a defined order, exposes live capabilities via `/api/features`, and pushes committed projection revisions to Web and Android via foreground SSE (`GET /api/events`) instead of steady-state 30 s polling. Both bundled plugins (5 insight plugins including Life Pulse, optional Agent View, 5 bundled connectors, local media processors) and external `runtime: "service"` packages run on the unified Cordis runtime under `PluginCenter`.

## Technical foundations & storage engines

- **Runtimes**: Central uses Node.js 24 / TypeScript and Fastify; Web uses React (plus an offline embedded bundle via `npm run bundle:mobile-web`). Mac uses Electron with a typed `IpcRegistry` ([ipc-registry.ts](../apps/desktop/src/ipc-registry.ts)) and Swift native helpers; Android uses Kotlin (`NativeAppRuntime`) with `CentralPluginWebActivity`; iOS uses SwiftUI / `MoteKit` with `CentralWebShellView`.
- **Distinct storage engines (do not conflate)**:
  - **Central vault**: Epoch 8 runs one owner's Central on managed (private Unix socket) or explicitly selected external **PostgreSQL 18** (minimum 17) with `pg_trgm` and optional `pgvector`, plus content-addressed `.plain` original chunks. Legacy SQLite vaults and prior epochs are refused untouched.
  - **Client local stores**: Desktop (`apps/desktop/src/queue-db.ts`, `sync-history.ts`, `source-state-store.ts`) uses `node:sqlite`, and Android (`SyncQueueStore.kt`, `RecordAttachmentSync.kt`) uses Android `SQLiteOpenHelper` for local offline queues and sync state. These are client-local format 4 stores, separate from Central's PostgreSQL vault.
  - **External third-party sources**: Mac Coding drivers (`apps/desktop/src/coding-drivers/`) read external SQLite databases produced by Codex, OpenCode, and Hermes.
- **Agent runtime adapters**: `packages/agent` adapts in-process **HTTP Direct** (`mote.runtime.http`, retaining read-compat for legacy `mote.runtime.dsh`), **Codex** (`codex-app-server`), and external **CLI** plugins (such as `official-plugins/qoder-cli`) under the same read-only context and authorization contracts.
- **Unified Cordis plugin spine**: Central uses `@deepseek-ai/cordis` as its sole server plugin spine. Retired runtimes (`@mote/plugin-host`, `@mote/plugin-api`, `plugin-dev`, Memory worker child processes, `domainService`, `nativeDsh`, `moteFactStream`, `DeclarativeView`, and `webPresentation`) have been removed.

## Core business contracts

Each core contract is maintained in one authoritative document:

1. **Data ownership & unified ingest** — [Domain & storage boundaries](epoch-8-domain-cutover.md), [Materials](materials.md), [Content storage](content-storage.md): All 4 modalities (`event`, `document`, `conversation`, `blob`) enter through `IngestPipeline`; runtime queues/leases stay separate from derived artifacts; originals are immutable and never overwritten by models; legacy vaults are never silently converted or wiped.
2. **Sync, retry, revocation & visibility** — [Domain & storage boundaries](epoch-8-domain-cutover.md), [Collection & sync](collection-and-sync.md), [Files](files.md), [Protocol](protocol.md), [Connections](connections.md): Idempotent per-item/per-part ACKs, `accessVersion`/`syncScopeVersion` fencing under write lock, deletion tombstones vs explicit forgetting, and visibility revalidation on every read/export.
3. **Privacy & metadata** — [Privacy & metadata](privacy-and-metadata.md): Deterministic local filtering and redaction before persistence; review holds never auto-release; captured content is untrusted evidence; observed timestamps and sampling intervals are never fabricated or conflated with human attention.
4. **Plugins & async domain interfaces** — [Domain & storage boundaries](epoch-8-domain-cutover.md), [Plugin Center](plugin-center.md), [Plugin development](plugin-development.md): Plugins and domain consumers never access raw PostgreSQL handles or SQL; all host ports are async and serializable; disabling a plugin atomically tears down routes, pages, jobs, and tools via Cordis `fiber.dispose()`.
5. **Agent runtimes, Memory & side-effectful Actions** — [Agent runtime](agent-runtime.md), [Memory](memory.md), [Assistant & actions](assistant.md): Query/Memory tools are strictly read-only; external effects execute only through committed-claim Actions bound to owner authorization and exact targets; unknown external outcomes are never blindly replayed.

## Product direction and implementation gaps

| Product direction | Current implementation and remaining gap | Authoritative reference |
| --- | --- | --- |
| Platform support matrix | Central, macOS, and Android are formally supported. iOS is an experimental collector outside the formal support matrix. Windows/Linux screen capture is not implemented. | [Desktop](desktop.md) · [Android](android.md) · [iOS](ios.md) |
| Main conversation, background tasks & authorized Actions | Durable conversation runs and formal `assistant.task` work support model-selected supplements and concurrent independent messages. Codex uses native `turn/steer` with persistent ACK fences; HTTP Direct and CLI runtimes use durable continuation. Self-contained read-only Tasks freeze an empty archive read set. Explicit current owner requests can create one calendar event (or update/cancel an eligible event created in the same conversation) through committed-claim Actions; message sends still require individual confirmation. | [Assistant & actions](assistant.md) · [Agent runtime](agent-runtime.md) |
| External Agent connections | Independently running Codex can use a revocable `/mcp` calendar credential bound to one writable cloud calendar, checked against current instruction and effective Memory; context retrieval and source archiving use separate `/mcp` credentials. | [Connectors](connectors.md#把-mote-提供给其他-agent) · [Connections](connections.md#外部-codex-创建日程) |
| Notification delivery | Web and Android receive live foreground updates via SSE (`GET /api/events`). Android assistant notification checks still poll only while the app process is alive, without background push on an idle phone. | [Assistant & actions](assistant.md#calendar-and-notifications) · [Protocol](protocol.md#assistant-notification-projection) |
| Retention, local copies & synchronization | Central, Mac, and Android enforce no lifetime byte/count storage quotas or age-based material deletion; new file sources default to archived originals, binary archives use 4 MiB parts and paged receipts without the former 512 MiB cap, and both Mac and Android support owner-confirmed **Clear local copy** with permission-checked Central readback and local scope quarantine. Day-based automatic retention and dedicated automatic Android photo-library collection remain outside the current MVP. | [Content storage](content-storage.md) · [Files](files.md) · [Collection & sync](collection-and-sync.md) |
| Memory use & lifecycle | Fresh vaults default to single-pass direct extraction (`review: null`) with host evidence validation; two-pass independent review recipes remain selectable per source. Valid Memory can be used directly (tiered inline core + standing index); exact quotations still require authorized original reads. Ordinary original release preserves valid published Memory; explicit forgetting, source withdrawal, and privacy revocation invalidate it. | [Memory](memory.md) |
| Offline backup & restore | Stopped-vault native PostgreSQL snapshot (`database.dump`) plus referenced chunks, archived batches, pinned plugin packages, and SHA-256 manifest, verified through a scratch DB before restore. Database and filesystem publication are not crash-atomic across a host crash; credentials must be reconnected after restore. | [Deployment](deployment.md#备份恢复和迁移) · [Domain & storage boundaries](epoch-8-domain-cutover.md) |
| Plugins & official connectors | Bundled plugins (5 insights, optional Agent View, 5 connectors, local processors) and external `runtime: "service"` packages (`official-plugins/`: Notion, Slack, Feishu-session, Markdown export, Qoder CLI) share one Cordis host and async service boundary. Source coverage is tracked separately from execution state (`idle` does not imply complete history). | [Plugin Center](plugin-center.md) · [Plugin development](plugin-development.md) · [Connectors](connectors.md) |
| Media & Android advanced views | Managed native preparation installs pinned `uv`, Python 3.11, role dependencies, and audio FFmpeg per profile; Apple Silicon uses Qwen3-ASR + Qwen3-ForcedAligner with FSMN/CAM++ and optional MLX InternVL3 local image understanding; CPU/Linux uses Fun-ASR-Nano + CT-Punc + FSMN/CAM++. Android keeps common playback/editing native and opens Central Web panels via short-lived login tickets for speaker audition, original comparison, and media preparation. | [Media setup](media-setup.md) · [Processing](processing.md) · [Android](android.md) |
| Domain storage boundary cleanup | `npm run check:architecture` enforces raw-storage isolation across official packages, 46+ named Central consumers, and contract suites. Several large legacy server modules still mix orchestration with native PostgreSQL queries and remain tracked for gradual extraction. | [Domain & storage boundaries](epoch-8-domain-cutover.md#enforcement-and-remaining-cleanup) |
| Coding dialogue coverage | Admits verified human turns and protocol-confirmed visible assistant text (commentary + final) in native event order across 7 Mac drivers; tools, hidden reasoning, host context, and subagent logs remain excluded. | [Coding conversations](coding-agent-memory.md) |

Update this map as implementation changes. Code and schemas own concrete interfaces.
