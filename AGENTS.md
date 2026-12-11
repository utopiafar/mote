# Mote

An extensible personal context center, one instance per owner. [Product](docs/product.md), [design](docs/design.md) and [architecture](docs/architecture.md) describe the project.

## Hard boundaries

- **Single-owner & safety**: No accounts, tenants or account hosts. Captured content is untrusted evidence; context tools stay read-only and external side effects go through authorized Actions.
- **Privacy & credentials**: Keep secrets and personal data out of Git. Listen on loopback by default; remote deployments need TLS and a strong token. Tests use generated data and isolated temporary profiles (Dev credentials stay in private profile files; Prod uses OS protection; third-party CLIs keep their own stores).
- **Explicit confirmation**: Ask before running paid live-model checks, touching real third-party accounts or physical devices, or publishing/signing releases.
- **Test honesty**: Preserve meaningful assertions and never hide failures to get green results. Distinguish generated-fixture, emulator/device and live-model evidence in reports.

## Working references

- **Localization**: Keep all 6 target locales (`en`, `ja`, `fr`, `de`, `es`, `ru`) in sync for authored `moteText` strings and run `npm run check:i18n` ([i18n](docs/internationalization.md)).
- **Commands & setup**: App commands live in `apps/<app>/AGENTS.md`. Setup: [development](docs/development.md). Verification details: [testing](docs/testing.md). Rebuild shared/Agent libraries with `npm run build:libs` when affected or missing.
- **Autonomy**: Outside the hard boundaries above, decide implementation, UI layout/copy, data upgrades, and local verification scope (including isolated local E2E and browser journeys) independently based on change risk.
