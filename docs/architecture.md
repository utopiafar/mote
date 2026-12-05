# Current architecture map

**English** · [简体中文](architecture.zh-CN.md)

These responsibility groups map current code. [Product](product.md) and [Design](design.md) describe the long-term direction.

Central owns the shared archive, processing and retrieval, and submitted conversation, task and action state. Clients own local collection, privacy processing, offline persistence and synchronization, and authorized device capabilities.

```mermaid
flowchart LR
  I[Collection and intake] --> A[Archive and processing]
  A --> R[Original and memory retrieval]
  R --> P[Applications and agents]
  P --> X[Authorized actions]
  X --> P
```

Material can be retrieved directly while Memory and interpretations are produced under authorization. Plugins, models, configuration, execution and diagnostics support the entire path.

## Client navigation

Web and the Mac main window render the same Central workspace. They open to Chat and render the nine built-in entries from the shared catalog. The Mac local window handles capture, sources and device settings. Android opens to native Chat, puts the five daily destinations in its bottom bar and opens the management destinations from the `m` menu. Device capture and sync controls stay local. The experimental iOS client received label changes in this iteration. [Shared catalog](../packages/shared/src/ui-navigation.ts) · [Web shell](../apps/web/src/WorkspaceSidebar.tsx) · [Mac main window](../apps/desktop/src/main.ts) · [Android navigation](../apps/android/app/src/main/java/dev/mote/collector/PrimaryNavigation.kt)

| Group | Entry | Current destination |
| --- | --- | --- |
| Daily | Chat | One main conversation for questions, records and background work. |
| Daily | Feed | Recent changes, recaps and activity history. |
| Daily | Ideas | Suggestions, questions that need the owner's input, and accepted work. |
| Daily | Goals | Commitments, matters, to-dos, calendars and follow-up. |
| Daily | Library | Materials, records, files, screenshots, recordings, import and device sources. |
| Manage | Memory | Memory, people, topics and items awaiting review. |
| Manage | Skills | Installed plugins, the official catalog and routine services. |
| Manage | Connections | External sources, AI access and “Get to know me.” |
| Manage | Settings | Model and service configuration, appearance, storage, usage, diagnostics and app settings. |

## Responsibilities and entry points

| Responsibility | Current content | Code entry points |
| --- | --- | --- |
| Collection and intake | Mac / Android collection, explicit records, source synchronization and Central intake | [desktop](../apps/desktop), [android](../apps/android), [ingress.ts](../apps/server/src/ingress.ts), [sources.ts](../apps/server/src/sources.ts) |
| Archive and processing | Originals and versions, Material, decoding, image and audio processing | [materials.ts](../apps/server/src/materials.ts), [evidence-archive.ts](../apps/server/src/evidence-archive.ts), [plugins](../apps/server/src/plugins) |
| Memory and retrieval | Memory extraction, review and publication; material, memory and original reads | [memory-pipeline.ts](../apps/server/src/memory-pipeline.ts), [context-query.ts](../apps/server/src/context-query.ts), [evidence-reader.ts](../apps/server/src/evidence-reader.ts), [agent](../packages/agent) |
| Assistant applications | Main conversation, tasks, matters, suggestions, feedback and notifications | [web](../apps/web), [assistant-tasks.ts](../apps/server/src/assistant-tasks.ts), [assistant-notifications.ts](../apps/server/src/assistant-notifications.ts) |
| Action execution | Connected Todo, calendar and messaging product commands, authorization, targets and results | [assistant-actions.ts](../apps/server/src/assistant-actions.ts), [assistant-drafts.ts](../apps/server/src/assistant-drafts.ts), [actions.ts](../apps/server/src/actions.ts) |
| Shared foundations | Plugin contracts and host, models, configuration, execution and shared types | [plugin-host](../packages/plugin-host), [plugin-api](../packages/plugin-api), [model-agent.ts](../apps/server/src/model-agent.ts), [execution-engine.ts](../apps/server/src/execution-engine.ts), [shared](../packages/shared) |

[host.ts](../apps/server/src/host.ts) is the Central composition root. Central collects HTTP routes from the selected domain declarations in a defined order. Each domain loads its resources through PluginHost. Extensions reuse the existing models and task infrastructure.

The owner feature inventory uses the selected [inventory domain declaration](../apps/server/src/plugins/feature-inventory-domain.ts). Its activation owns the HTTP route and acquires only a live inventory reader function through the common PluginHost; requests project the current HTTP, Agent and connector contributions. Omitting the feature or its owner opens neither the reader provider nor the route, and withdrawal makes the mounted route unavailable. This read-only surface opens no schema, timer or persistence adapter.

Activity uses the executable [activity-services declaration](../apps/server/src/plugins/activity-services.ts) and the common PluginHost domain loader. Selecting the feature and plugin opens its projection, prospective capture hook, automatic-understanding handler and poll; deselection opens none of those resources. Canonical Memory, Query and execution state keep their own owners. The 13 Activity Memory subscriptions are SQLite TEMP triggers owned by the active connection; close withdraws them, while a later selected activation rebuilds only disposable projection metadata. Opening an older profile retires the known persistent Activity subscriptions before new work, retaining historical tables and canonical products. Agent View has a separate read-only declaration, and Activity reads delegated work through the current QueryRuns metadata lease without receiving private payloads or answers.

Devices uses the executable [devices-source declaration](../apps/server/src/plugins/devices-domain.ts). Its PluginHost activation creates, starts and closes the source and owns its HTTP contribution; omitting the feature or plugin opens no source. Trusted source assembly supplies a private constructor capability with narrow device operations and the existing Notes/Capture request authority. Heartbeats and first-data views retain current request pins, and closing the HTTP scope withdraws the actual owner. The shared persisted `devices` table remains Vault state used by capture intake; this domain owns no separate schema or timer.

## Technical foundations

- Central uses Node.js / TypeScript and Fastify; Web uses React. Mac uses Electron and native helpers; Android uses a native Kotlin client.
- The MVP defaults to SQLite and file archives, with FTS5 full-text search and optional semantic retrieval. Keep originals, published Memory and task state distinct from rebuildable indexes, retaining the existing storage and retrieval extension boundaries.
- Runtime adapters connect DSH and Codex under the same Mote context and authorization principles. DSH ecosystem compatibility prioritizes unchanged packages, followed by general configuration and composition adapters. Native applications may retain internal sessions and workflows, with Mote connecting authorized context, visible state and artifacts.
- Plugins use the existing Cordis and PluginHost contracts. Composition depends on actual platform support and dependencies; new OS primitives ship with client builds.

## Current boundaries

- Central, macOS and Android are formally supported. iOS has an experimental client outside the formal support matrix.
- Originals, structured material, Memory, conversations and task state are distinct. Receipt does not establish parsing, indexing or Memory completion.
- Queries, Memory and insights currently use read-only context tools. Product commands and Actions perform external effects. Dedicated runtimes such as import have their own tool boundaries.
- A module or request selects its model configuration. Central stores metadata, indexes and archives, with source identity, versions and current permissions controlling reads and publication.

## Product direction and implementation gaps

| Product direction | Current implementation and gap |
| --- | --- |
| Main conversation, background tasks and authorized actions | Durable conversation runs and formal assistant Tasks support model-selected supplements and independent messages while work is active. Codex uses native turn steering with persistent ACK fences. Other runtimes use controlled continuation where necessary, and persistent DSH applications retain single-writer waits. Explicit self-contained instructions can start a read-only Task from private owner input. Recovery and supplements retain its empty archive read set. When the model identifies a persisted owner message as recording-only, the main conversation can acknowledge it briefly. “Get to know me” starts in Connections with selected sources and a time range. Scan progress appears in Chat, and results go to Memory, Ideas and Feed according to the existing publication and review rules. An explicit current request can create one calendar event, or update or cancel an eligible event previously created in the same conversation. Central binds the original owner message and exact target, dispatches through Actions after commit, and shows the original receipt. Unknown outcomes are never replayed automatically. Message sends still require individual confirmation. See [conversation behavior](assistant.md). |
| External Agent connections | The Agent SDK inside Mote can propose calendar creation for an active owner message. Independently running Codex uses a revocable `/mcp` credential bound to one selected writable calendar. Central checks the current instruction and effective Memory before accepting an Action. The credential can create events on that calendar and read the connection’s own receipts. Context retrieval and source archiving use separate credentials. See [connectors](connectors.md#把-mote-提供给其他-agent). |
| Notification delivery | The current MVP retains Android polling while the app process is alive, without background push. Online presentation does not establish timely delivery while the phone is idle. |
| Default retention and synchronization | Central has no total-content quota or age-based material deletion; new file sources default to archived originals while existing explicit choices are retained. Incomplete uploads and retryable processing inputs survive by age; successful processing, explicit cancellation and acknowledged transport copies keep their release paths. Central history deletion rejects deleted/admitted old revisions while permitting future source versions; upload sessions persist the existing Central scope generation, and Desktop binary queues isolate confirmed deleted versions without blocking successors. See [files](files.md). Original archives now use safe-integer sizes, fixed parts, paged receipts and streaming read/backup beyond the former 512 MiB cap; parsing and Buffer/portable formats keep separate budgets. Mac formal captures and meeting audio now retain local bytes after exact ACKs without lifetime quotas or age cleanup; new file sources default to archive, source-only staging is released on exact whole ACK, and local scope withdrawals isolate old input and fence request leases. Android formal captures and meeting audio also retain local originals after exact ACKs without lifetime quotas or age cleanup. File-source spool is released only after an exact whole-file ACK; source admission and connection-generation fences preserve isolated old inputs across scope changes and restarts. Mac owner-confirmed cleanup leaves receipt-only records and uses existing permission-checked APIs to read the original Central, including streamed meeting-original saves; pending/isolated input, unproven receipts and selected files are excluded. Android owner-confirmed cleanup likewise keeps lightweight receipt records and reads body/images from the original Central under current permission and connection-generation checks; meeting originals are streamed and verified before opening the save destination. Day-based material retention is outside the current MVP scope. |
| Memory use and lifecycle | Extra review follows the pinned recipe: an independent reviewer or explicit no-review decision, with the same host validation and no handcrafted semantic routing. Valid Memory can be used directly; explicit standing context remains visible within current permissions and the actual model budget. Original quotation and source-specific claims still require the relevant originals. Ordinary pause/resume preserves authorized receipts, jobs and finite lifecycle rounds across restart; denied input and unregistered gaps gain no authority, and immediate stop withdraws the automatic tail. Ordinary original release preserves already-published valid Memory under current scope; forgetting, source withdrawal and privacy revocation still invalidate it. Host delivery receipts distinguish Memory ancestry from actual original reads in ongoing queries and saved dialogue. See [Memory lifecycle](memory.md). |
| Offline backup and restore rehearsal | Native and Docker profiles support optional `backup-schedule` commands that run due backups on demand or through foreground polling, retain verified scheduled backups, and rehearse restoration in an isolated directory. The schedule is disabled by default and requires an explicit runner. Offline backups preserve the SQLite database, referenced plaintext originals, source archives, and stopped plugin artifacts. See [optional offline backup policy](deployment.md#可选的离线备份策略). |
| Plugin production activation | Central activates ingress connector and processing/outbound-export service packages plus worker packages; declarations validate before explicit enablement, failures block activation, and disable fences late outputs. Retired zero-plugin runtimes (`domainService`, `nativeDsh`, `webPresentation`) are not supported. See [Plugin Center](plugin-center.md). |
| Source connection and coverage | With the Notion, Slack, and Feishu-session plugins installed and enabled, the Web can request read authorization, save content and history ranges, start synchronization, and manage source details. Source coverage is separate from execution state. Notion database enumeration, page bodies and child blocks resume from bounded durable checkpoints and reject stale scope writes. Retained body prefixes and unsupported content report partial coverage in both sources and Materials. Slack and Feishu-session history and thread replies resume durably within fixed windows and bounded rounds; archives precede conditional checkpoints, and coverage advances only after the window completes. Selected writable Google and Lark calendars can enter the Action registry after separate connector write consent. Automatic execution from an input source also requires an explicit grant for the target calendar and that source. See [connectors](connectors.md). |
| Media preparation | On supported Macs, local-image pages prepare dependencies and model assets; optional inference is enabled separately through the plugin. Default audio pages follow FunASR/CAM++ and no longer offer unsupported WeSpeaker installation. Full journey, real-model quality and platform evidence remain separate. |
| Android advanced media operations | Common reading, playback and text correction stay native. Contextual entries open the exact Central recording's Web speaker audition/naming, original comparison or raw transcription, and the corresponding media preparation panel without changing model authority or processing selection. Short-lived tickets retain the current owner session; logout, node/object changes and late results are fenced. [Generated Central → Kotlin → Web evidence](testing-runbook.md#android-advanced-web-contract) covers actual consumers, without device/browser-launch or live-model claims. Dedicated automatic photo-library collection remains a later roadmap item beyond manual photo/file intake. |
| Coding dialogue coverage | The conversation projection admits verified human messages and protocol-confirmed visible assistant text, including intermediate explanations. Native event order, speaker and provider remain attached; tools, hidden reasoning, host context and subagent output stay excluded. |
| Execution and extensions | Generic batch processing and older delegation coexist. Reuse task foundations and consolidate duplicate state progressively as real work requires. MVP interfaces may evolve without blanket host, delegation or interface freezes. |

Update this map as implementation changes. Keep necessary short references for protocols, configuration, deployment and verification; code and schemas own concrete interfaces.

Technical references: [material and sources](materials.md#publication-and-extension), [Memory](memory.md), [execution](agent-runtime.md#execution-state-and-recovery), [protocol](protocol.md), [configuration](server-configuration.md), [content storage](content-storage.md).
