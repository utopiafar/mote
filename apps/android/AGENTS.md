# Android

Kotlin owns capture permissions, lifecycle and durable transport.

- Focused JVM test (repo root, no emulator needed): `apps/android/gradlew -p apps/android --no-daemon :app:testDebugUnitTest --tests 'actual.package.TestClass'`.
- Light contract against real Central responses (repo root): `node --import tsx apps/android/test-fixtures/central-kotlin-contract.ts` (add `--all-unit-tests` to include ordinary JVM units). Needs built shared/Agent libraries and a matching Node SQLite ABI ([runbook](../../docs/testing-runbook.md#android-intake-contract)).
- Dev does not use Keystore; Prod does.
- Emulator runs use isolated generated data (`-no-window -no-audio` is recommended for background runs); instrumentation needs an explicit device serial ([runbook](../../docs/testing-runbook.md#android-emulator), [Android](../../docs/android.md)).
- JVM results don't cover native permissions, background capture or physical-device behavior.
