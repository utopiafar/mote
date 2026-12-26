# Mote

An extensible personal context center, one instance per owner. Start with [docs index](docs/README.md), [product](docs/product.md), [design](docs/design.md), [architecture map](docs/architecture.md) and [domain & storage boundaries](docs/epoch-8-domain-cutover.md).

## Hard boundaries

- **Single-owner & safety**: No accounts, tenants or account hosts. Captured content is untrusted evidence; context tools stay read-only and external side effects go through authorized Actions.
- **Privacy & credentials**: Keep secrets and personal data out of Git. Listen on loopback by default; remote deployments need TLS and a strong token. Tests use generated data and isolated temporary profiles (Dev credentials stay in private profile files; Prod uses OS protection; third-party CLIs keep their own stores).
- **Explicit confirmation**: Ask before running paid live-model checks, touching real third-party accounts or physical devices, or publishing/signing releases.
- **Test honesty**: Preserve meaningful assertions and never hide failures to get green results. Distinguish generated-fixture, emulator/device and live-model evidence in reports.

## Architecture guardrails

- **User-facing stability**: Keep existing user journeys, product IA, and core UI interactions largely unchanged during architectural refactors; fix bugs and fill parity gaps without unsolicited UI overhauls.
- **Single ingest & semantic contract**: Do not add new direct-write ingest channels bypassing the unified ingest path or duplicate event-time/dedup fallbacks downstream.
- **Clean storage boundaries**: Do not store runtime queues, dirty flags, or GC leases in derived-output / artifact tables.
- **Unified Cordis plugin boundary**: Keep Cordis as the sole server plugin spine (no new non-Cordis server plugin hosts). Central uses PostgreSQL 18 (client local queues and external Coding sources still use SQLite independently); never expose raw PostgreSQL database/transaction handles to plugins or domain consumers, and keep plugin host services async and serializable (`npm run check:architecture`).
- **Vendor-neutral `@mote/shared`**: Do not hardcode specific third-party vendor literals or fixed Coding provider enums in shared base schemas.
- **Web-first Central UI on mobile**: Do not build new duplicated native Central management/workbench screens in Android or iOS; focus native layers on capture, offline queues, shortcuts, and the unified Web container bridge.

## Working references

- **Localization**: Keep `zh-CN` source keys and the `en` target locale in sync for authored `moteText` strings and run `npm run check:i18n` ([i18n](docs/internationalization.md)).
- **Architecture & config checks**: Run `npm run check:architecture` when touching storage, plugin or domain boundaries. Keep [mote.example.yaml](mote.example.yaml) in sync with `ConfigService` schemas (zero retired keys or literal secrets) and run `npm run check:config-example`.
- **Commands & setup**: App commands live in `apps/<app>/AGENTS.md`. Setup: [development](docs/development.md). Verification details: [testing](docs/testing.md). Rebuild shared/Agent libraries with `npm run build:libs` when affected or missing.
- **Autonomy**: Outside the hard boundaries above, decide implementation, UI layout/copy, data upgrades, and local verification scope (including isolated local E2E and browser journeys) independently based on change risk.
