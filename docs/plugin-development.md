# Plugin development

Mote Central runs both bundled insight plugins and installable external service packages on a unified **Cordis** backend runtime (`@deepseek-ai/cordis`) controlled by `PluginCenter`.

Installable packages declare `runtime: "service"` with one or more supported contribution surfaces:
- **Ingress connectors** (`surface: "ingress"`, capability `source.connector`),
- **Processing & outbound export** (`surface: "processing"`, capabilities `processing.pack` / `outbound.export`),
- **Agent CLI runtimes & read-only tools** (`surface: "agent"`, capabilities `agent.runtime*` / `agent.tools` / `agent.plugin`).

> Retired runtimes (`@mote/plugin-sdk`, `@mote/plugin-host`, `@mote/plugin-api`, `plugin-dev` CLI, Memory worker child processes, `domainService`, `nativeDsh`, `moteFactStream`, `DeclarativeView`, and `webPresentation` web iframes) have been removed. Official reference packages live under `official-plugins/` (`notion`, `slack`, `feishu-session`, `markdown-export`, `qoder-cli`).

## Packaging and validation

1. Author a `mote-plugin.json` manifest matching the Central release schema (`apps/server/src/plugin-release.ts`) with `runtime: "service"` and explicit `contributions`, `capabilities`, `configuration`, `dependencies`, and `access`.
2. Export a standard Cordis plugin (`name`, `inject`, `apply(ctx, config)` plus default export `{ name, inject, apply }`):
   - **Ingress (`surface: "ingress"`)**: `export const inject = ['moteConnectors'];` and call `ctx.moteConnectors.register(connector)` inside `apply(ctx)`.
   - **Outbound export (`outbound.export`)**: `export const inject = ['moteOutboundExport'];` and call `ctx.moteOutboundExport.register(outboundExport)` inside `apply(ctx)`.
   - **Agent CLI runtime (`agent.runtime*`)**: `export const inject = ['moteAgent'];` and call `ctx.moteAgent.registerCliDriver(cliRuntimeDriver)` inside `apply(ctx)`.
   - **Agent read-only tools (`agent.tools` / `agent.plugin`)**: `export const inject = ['moteAgent'];` and call `ctx.moteAgent.registerTool(...)` / `registerTools(...)` inside `apply(ctx)`.
   - **Processing pack (`processing.pack`)**: export `apply` / `backendPlugin` mounted via Cordis fiber (`createProcessingPackageHost` in `apps/server/src/plugins/service-plugin-loader.ts`).
3. Pack a deterministic archive and complete its SHA-256 digest:

```sh
node scripts/mote.mjs plugin-pack --manifest ./mote-plugin.json --payload ./payload --out ./dist
```

4. Validate the manifest, archive digest, and compatibility before publishing a release:

```sh
node scripts/mote.mjs plugin-validate --manifest ./dist/mote-plugin.json --zip ./dist/plugin.zip
```

## Runtime boundaries and capability gating

- **Bundled/external Cordis parity**: Both bundled plugins (`MotePluginRegistration`) and external `runtime: "service"` packages run on Central's unified Cordis `backendContext` with the same async, serializable host services (`moteContext`, `moteStorage`, `moteIngest`, `moteConnectors`, `moteOutboundExport`, `moteAgent`, `motePluginModel`, `motePluginRoutes`, `motePluginPages`, `motePluginJobs`) and `{ configuration, onReconfigure }` live-update callback. The host keeps PostgreSQL database handles and transaction scopes private (enforced statically across `official-plugins/` by `npm run check:architecture`; see [domain and storage boundaries](epoch-8-domain-cutover.md)). All source and state calls return promises; await authorization at the point of use and propagate unexpected read failures. Only `source_not_found` identifies an absent source. The retired service `moteFactStream` has been replaced by `moteContext` (which enforces `excludedSourceIds`, background authorization, and cross-source dedup).
- **Atomic Cordis disposal & guardrails**: Every resource registered during `apply(ctx)` binds to the plugin's Cordis fiber via `ctx.effect(...)`. Disabling or shutting down a plugin calls `fiber.dispose()`, immediately stopping connectors, deactivating outbound exports/CLI runtimes, aborting in-flight work, and unloading read-only Agent tools. `PluginCrashLoopGuard`, `PluginCircuitBreaker`, and `.node` native addon rejection protect the host process.
- **Bundled plugins**: Central's bundled insight plugins (`mote.climate-map`, `mote.browsing-footprint`, `mote.spending-ledger`, `mote.time-allocation`, `mote.life-pulse`), optional Agent View, 5 bundled connectors, and local processors all use `MotePluginRegistration` and share declarative `configurationSchema` validation with external packages. See [Plugin Center](plugin-center.md) for control-plane states and APIs.
- **Security**: Central never executes package install hooks, verifies archive SHA-256 digests before loading, and keeps credentials behind opaque secret references.
