# Testing

**English** · [简体中文](testing.zh-CN.md)

Choose verification proportional to the change risk — from focused unit tests and real producer/consumer integration to local isolated E2E and browser journeys.

<a id="daily-feedback"></a>
<a id="test-layers"></a>

## Check selection

Pick checks that actually exercise the changed behavior. `npm run check:affected -- --dry-run` can preview affected modules, though a dry-run is not passing evidence.

<a id="risk-based-review"></a>
<a id="regression-test-design"></a>

## Test quality and honesty

- Prefer real domain objects and public entrypoints; mock external services or unavailable platform boundaries.
- Use generated data and isolated temporary profiles; never touch personal profiles, real accounts or everyday devices in automated tests.
- Never weaken assertions, shrink required inputs, loosen timeouts, or bypass entrypoints to get green results.

<a id="early-integration-and-candidate-checks"></a>

## Local journeys vs explicit confirmation

- **Model-decided (local & isolated)**: unit/integration suites, full workspace runs, and local isolated E2E or browser user journeys using generated data.
- **Explicit user confirmation required**: paid live-model runs, real third-party accounts/tenants, physical devices, and release signing/publishing.

<a id="logs"></a>

## Evidence reporting

Report what was actually run and distinguish generated fixtures, emulators, physical devices, third-party accounts and live models. Successful builds do not establish device behavior or model quality.

<a id="manual-plugin-stage-and-release-journeys"></a>
<a id="reusable-synthetic-persona"></a>

References: [CI](ci.md), [test runbook](testing-runbook.md), [generated fixtures](synthetic-persona-dataset.md).
