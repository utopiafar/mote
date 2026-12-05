# Plugin development

Mote Central supports packaged plugins for **ingress connectors** (`surface: "ingress"`, `runtime: "service"`), **processing / outbound export extensions** (`surface: "processing"`, `runtime: "service"`), and **external worker packages** (`runtime: "worker"`).

> The retired `@mote/plugin-sdk`, `examples/` templates, `plugin-dev` CLI, and unused `domainService`, `nativeDsh`, and `webPresentation` runtimes have been removed. Official built-in reference packages live under `official-plugins/` (`notion`, `slack`, `feishu-session`, `markdown-export`).

## Packaging and validation

1. Author a `mote-plugin.json` manifest matching the Central release schema (`apps/server/src/plugin-release.ts`) with either:
   - `runtime: "service"` declaring `ingress` and/or `processing` service contributions, or
   - `runtime: "worker"` for an isolated worker package.
2. Pack a deterministic archive and complete its SHA-256 digest:

```sh
node scripts/mote.mjs plugin-pack --manifest ./mote-plugin.json --payload ./payload --out ./dist
```

3. Validate the manifest, archive digest, and compatibility before publishing a release:

```sh
node scripts/mote.mjs plugin-validate --manifest ./dist/mote-plugin.json --zip ./dist/plugin.zip
```

## Runtime boundaries

- **Ingress (`surface: "ingress"`, `runtime: "service"`)**: exports `connector` (or default) matching Central's `ConnectorManifest` (`apiVersion: 1`, `id`, `sourceKinds`, `create`).
- **Processing & outbound export (`surface: "processing"`, `runtime: "service"`)**: exports `backendPlugin` (for processing packs) or `outboundExport` (for Markdown outbound export descriptors).
- **Security**: Central never executes package install hooks, verifies archive SHA-256 digests before loading, and keeps credentials behind secret references.
