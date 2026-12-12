import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { buildApp } from '../src/app.js';

const token = 'generated-elu-stall-guard-token-1234567890';
const ownerHeaders = { authorization: `Bearer ${token}`, 'x-mote-ingress-version': '2' };

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-elu-stall-guard-'));
  const runtime = await buildApp(
    {
      path: join(directory, 'mote.yaml'),
      privateCredential: { token, tokenPath: 'fixture-only' },
      initialDocument: {
        version: 1,
        revision: 0,
        storage: { dataDir: directory, maxExportBytes: 4_000_000 },
        server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
        diagnostics: { level: 'info' },
        execution: { insightIntervalHours: 0 },
        models: {
          deployment: {
            model: '',
            apiKey: '',
            allowUnauthenticatedLocal: false,
            protocol: 'deepseek',
            reasoningEffort: 'high',
          },
          embedding: { model: '', baseUrl: '', apiKey: '' },
        },
      },
    },
    { backgroundWorker: false, webRoot: join(directory, 'no-web') },
  );
  t.after(async () => {
    await runtime.app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return runtime;
}

test('E2E: GET /api/* event-loop stall guard records synchronous stalls >=100ms without flagging async waits or healthy cold reads', async t => {
  const { app, diagnostics } = await fixture(t);

  app.get('/api/test/sync-stall', async () => {
    const end = performance.now() + 135;
    while (performance.now() < end) {
      // Intentional synchronous CPU spin to simulate a blocking GET handler.
    }
    return { stalled: true };
  });

  app.get('/api/test/async-wait', async () => {
    await new Promise(resolve => setTimeout(resolve, 140));
    return { waited: true };
  });

  const address = await app.listen({ host: '127.0.0.1', port: 0 });

  // 1. Healthy cold reads should NOT trigger event-loop stall warnings.
  for (const path of ['/api/health', '/api/nav-state', '/api/storage-statistics']) {
    const res = await fetch(`${address}${path}`, { headers: ownerHeaders });
    assert.equal(res.status, 200, `${path} returned ${res.status}`);
  }

  // 2. Non-blocking async wait (~140ms wall time, ~0ms active ELU) must NOT trigger stall warning.
  const asyncRes = await fetch(`${address}/api/test/async-wait`, { headers: ownerHeaders });
  assert.equal(asyncRes.status, 200);
  assert.deepEqual(await asyncRes.json(), { waited: true });

  const stallsBeforeSync = diagnostics
    .recent(500)
    .filter(event => event.event === 'request.event_loop_stall');
  assert.equal(
    stallsBeforeSync.length,
    0,
    `Expected zero stall warnings for healthy cold reads and async waits, got: ${JSON.stringify(stallsBeforeSync)}`,
  );

  // 3. Synchronous blocking GET (~135ms active ELU) MUST trigger request.event_loop_stall warning.
  const syncRes = await fetch(`${address}/api/test/sync-stall`, { headers: ownerHeaders });
  assert.equal(syncRes.status, 200);
  assert.deepEqual(await syncRes.json(), { stalled: true });

  const stallsAfterSync = diagnostics
    .recent(500)
    .filter(event => event.event === 'request.event_loop_stall');
  assert.equal(stallsAfterSync.length, 1, `Expected 1 stall event, got ${JSON.stringify(stallsAfterSync)}`);
  assert.equal(stallsAfterSync[0].level, 'warn');
  assert.equal(stallsAfterSync[0].method, 'GET');
  assert.equal(stallsAfterSync[0].routeTemplate, '/api/test/sync-stall');
  assert.ok(
    typeof stallsAfterSync[0].delayMs === 'number' && stallsAfterSync[0].delayMs >= 100,
    `Expected delayMs >= 100, got ${stallsAfterSync[0].delayMs}`,
  );
});
