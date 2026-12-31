# Documentation

Start here to locate Mote's module responsibilities, core business contracts, code entry points, and operational guides. [Product](product.md) and [Design](design.md) describe long-term direction; [Architecture](architecture.md) maps current code and distinguishes vision from current implementation and remaining gaps.

## Project map & direction

| Need | Authoritative entry |
| --- | --- |
| Product vision & experience principles | [Product](product.md) · [Design](design.md) |
| Current modules, navigation, code paths & gaps | [Architecture map](architecture.md) |
| Working rules & contributor guardrails | [AGENTS.md](../AGENTS.md) · [Development](development.md) |

## Core business contracts

Each contract has one authoritative home explaining **why** the boundary exists and **what must not be broken**:

| Contract | Authoritative doc(s) | Scope |
| --- | --- | --- |
| Data ownership, storage & unified ingest | [Domain & storage boundaries](epoch-8-domain-cutover.md) · [Materials](materials.md) · [Content storage](content-storage.md) | Epoch 8 PostgreSQL vault ownership, legacy SQLite refusal, 4-modality `IngestPipeline`, `ContextReadService`, `DeletionService`, immutable revisions, and content-addressed `.plain` chunks |
| Sync, retry, revocation & visibility | [Collection & sync](collection-and-sync.md) · [Files](files.md) · [Protocol](protocol.md) · [Wire contract](../protocol/README.md) · [Connections](connections.md) | Offline queues, idempotent ACK/part receipts, scope/access version fencing, deletion tombstones vs forgetting, and credential scoping |
| Privacy & metadata | [Privacy & metadata](privacy-and-metadata.md) | Local-first exact filtering, review holds, untrusted-evidence rules, metadata honesty, and read/publication revalidation |
| Plugins & async domain interfaces | [Domain & storage boundaries](epoch-8-domain-cutover.md) · [Plugin Center](plugin-center.md) · [Plugin development](plugin-development.md) | Unified Cordis spine, async/serializable host ports, private DB handles, atomic `fiber.dispose()`, and static architecture gates |
| Agent runtimes, Memory & side-effectful Actions | [Agent runtime](agent-runtime.md) · [Memory](memory.md) · [Assistant & actions](assistant.md) | Read-only context tools, model/context budgets, Memory provenance & forgetting, durable execution, and committed-claim Actions without duplicate external sends |

## Use, sources & operations

- **Install & host operations**: [Agent install](agent-install.md) · [Deployment, backup & restore](deployment.md) · [Updates & rollback](updating.md) · [Server configuration](server-configuration.md) · [Local media setup](media-setup.md) · [Troubleshooting & logs](troubleshooting.md)
- **Clients**: [Mote Browser](browser.md) · [Mac](desktop.md) · [Android](android.md) · [Experimental iOS](ios.md) · [Connections & pairing](connections.md)
- **Sources, connectors & processing**: [Connectors & MCP](connectors.md) · [Gmail](gmail.md) · [Lark / Feishu](lark-integration.md) · [Coding conversations](coding-agent-memory.md) · [Recording services](recording-connectors.md) · [File, image & audio processing](processing.md) · [Model providers & authorization](model-providers.md) · [Webhooks & Developer API](developer-webhooks.md)

## Development, testing & release

- **Engineering & i18n**: [Development](development.md) · [Internationalization](internationalization.md) · [Plugin development](plugin-development.md)
- **Verification & release**: [Testing policy](testing.md) · [Test runbook](testing-runbook.md) · [PostgreSQL regression contracts](../apps/server/test/pg-regression-contracts.md) · [Synthetic persona datasets](synthetic-persona-dataset.md) · [CI reference](ci.md) · [Releasing](releasing.md)

Code and schemas define concrete interfaces. Historical release notes (`release/notes/`) and Git history record their own revisions.
