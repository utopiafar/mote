import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import type { EventLoopSnapshot } from '../src/plugins/observability-platform.js';

const token = 'generated-perf-p2-owner-token-1234567890';
const headers = { authorization: `Bearer ${token}`, 'x-mote-ingress-version': '2' };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function config(directory: string): ConfigurationPlatformOptions {
  return {
    path: join(directory, 'mote.yaml'),
    privateCredential: { token, tokenPath: 'fixture-only' },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: directory, maxExportBytes: 2_000_000 },
      server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
      execution: { insightIntervalHours: 0 },
      models: {
        deployment: { model: '', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
        embedding: { model: '', baseUrl: '', apiKey: '' },
      },
      diagnostics: { level: 'silent' },
    },
  };
}

async function readEventLoop(url: string): Promise<EventLoopSnapshot> {
  const response = await fetch(`${url}/api/observability/event-loop`, { headers });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as { eventLoop: EventLoopSnapshot };
  assert.deepEqual(Object.keys(body.eventLoop).sort(), ['maxMs', 'meanMs', 'overloaded', 'p50Ms', 'p95Ms', 'p99Ms']);
  for (const key of ['p50Ms', 'p95Ms', 'p99Ms', 'maxMs', 'meanMs'] as const) {
    assert.ok(Number.isFinite(body.eventLoop[key]) && body.eventLoop[key] >= 0, `${key} must be a finite non-negative millisecond value`);
  }
  return body.eventLoop;
}

test('P2 observability journey captures an injected synchronous event-loop stall over real HTTP', async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-perf-p2-telemetry-'));
  const node = await buildApp(config(directory), {
    backgroundWorker: false,
    webRoot: join(directory, 'no-web'),
    agent: {
      configured: false,
      query: async () => { throw Error('Unexpected model call'); },
      close: async () => {},
    },
  });
  t.after(async () => {
    await node.app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await node.app.ready();
  node.observabilityAssembly.eventLoop.reset();
  const initialized = node.observabilityAssembly.eventLoopSnapshot();
  assert.deepEqual(initialized, { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0, overloaded: false });
  assert.ok(Object.isFrozen(initialized));
  await delay(100);
  await node.app.listen({ host: '127.0.0.1', port: 0 });
  const address = node.app.server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}`;

  const idle = await readEventLoop(url);
  assert.ok(idle.p95Ms < 50, `idle event-loop P95 ${idle.p95Ms}ms must stay below 50ms`);
  assert.equal(idle.overloaded, false);

  const blockedAt = performance.now();
  while (performance.now() - blockedAt < 120) {
    // Intentional synchronous CPU fault injection; the monitor must observe it.
  }
  const injectedMs = performance.now() - blockedAt;
  await delay(100);
  const stalled = await readEventLoop(url);
  assert.ok(injectedMs >= 120);
  assert.ok(stalled.maxMs >= 80, `120ms synchronous stall was not captured: max=${stalled.maxMs}ms`);
  assert.ok(stalled.maxMs > idle.maxMs, 'the injected stall must create a new event-loop maximum');
  t.diagnostic(`Event-loop idle: ${JSON.stringify(idle)}; after ${injectedMs.toFixed(2)}ms CPU block: ${JSON.stringify(stalled)}`);
});
