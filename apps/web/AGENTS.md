# Central web

- Focused test (repo root): `npm run test:file -w @mote/web -- test/api.test.ts`.
- Typecheck (repo root): `npm run typecheck -w @mote/web`
- Use generated content and isolated profiles for browser checks; background fixture helpers live in [testing runbook](../../docs/testing-runbook.md#background-testing).
- DOM fixtures don't cover native-client or external-model behavior.
