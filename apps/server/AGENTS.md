# Central server

Owns HTTP/MCP, evidence, processing, Memory, Ask and Actions for the instance owner. Never add an account host.

- Focused test (repo root): `npm run test:file -w @mote/server -- test/connections.test.ts`. Pick an existing affected file; the script keeps the required concurrency and 120 s timeout.
- Typecheck (repo root): `npm run typecheck -w @mote/server`
- Use the PostgreSQL test harness with generated profiles and disposable databases. Install a complete PostgreSQL 18 toolchain including pg_dump, pg_restore and psql. Keep MOTE_DATABASE_URL unset for ordinary tests.
- Generated PostgreSQL/HTTP fixtures don't cover external-model quality.
