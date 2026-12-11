# Desktop

Owns local permissions and privacy, durable uploads and the full owner client. Local folder sources belong to the Mac that selected them.

- Focused test (repo root): `npm run test -w @mote/desktop -- test/config.test.ts` (Vitest accepts file filters).
- Typecheck (repo root): `npm run typecheck -w @mote/desktop`
- Dev must not call `safeStorage`; Prod keeps OS protection.
- Background UI fixtures load `scripts/fixture-background.cjs` before Electron/product imports and use isolated generated profiles ([testing runbook](../../docs/testing-runbook.md#background-testing)).
- Native capture, OS permissions and packaging need macOS; hidden fixture results don't cover native focus or system authorization.
