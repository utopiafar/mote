import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';

test('GET /api/ui/plugin-pages projects enabled bundled plugin pages and pinnedPages live', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-plugin-pages-'));
  const token = 'owner-token-' + 'a'.repeat(32);
  const config: ConfigurationPlatformOptions = {
    path: join(dir, 'mote.yaml'),
    privateCredential: { token, tokenPath: 'fixture' },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: dir, maxExportBytes: 1_000_000 },
      server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
      execution: { insightIntervalHours: 0 },
      models: {
        deployment: { model: 'gen', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
        embedding: { model: '', baseUrl: '', apiKey: '' },
      },
      diagnostics: { level: 'silent' },
    },
  };
  const node = await buildApp(config, {
    backgroundWorker: false,
  });
  t.after(async () => {
    await node.app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await node.app.ready();

  const headers = { authorization: `Bearer ${token}` };

  // Unauthenticated access is rejected.
  const unauth = await node.app.inject({ method: 'GET', url: '/api/ui/plugin-pages' });
  assert.equal(unauth.statusCode, 401);

  // Initial snapshot lists all 5 bundled insight plugin pages as enabled.
  const res1 = await node.app.inject({ method: 'GET', url: '/api/ui/plugin-pages', headers });
  assert.equal(res1.statusCode, 200, res1.body);
  const body1 = res1.json() as {
    schemaVersion: number;
    revision: number;
    pinnedPages: string[];
    pages: Array<{ pageId: string; packageId: string; buildId: string; route: string; label: string; navLabel?: string; icon?: string; group: string; pinnable: boolean; enabled: boolean }>;
  };
  assert.equal(body1.schemaVersion, 1);
  assert.deepEqual(body1.pinnedPages, []);
  const ids = body1.pages.map(p => p.pageId).sort();
  assert.deepEqual(ids, ['browsing-footprint', 'climate-map', 'life-pulse', 'spending-ledger', 'time-allocation']);
  assert.ok(body1.pages.every(p => p.enabled && p.pinnable && p.route.startsWith('#/')));
  // Each insight page declares a rail-sized short name and a closed-set icon.
  const compact = Object.fromEntries(body1.pages.map(p => [p.pageId, [p.navLabel, p.icon]]));
  assert.deepEqual(compact, {
    'browsing-footprint': ['足迹', 'footprints'],
    'climate-map': ['心情', 'cloud-sun'],
    'spending-ledger': ['账本', 'receipt'],
    'life-pulse': ['看板', 'chart-pie'],
    'time-allocation': ['时间', 'clock'],
  });
  assert.ok(body1.pages.every(p => p.label.length > (p.navLabel ?? '').length));

  // Pinning a page via PUT /api/configuration/ui updates revision & pinnedPages.
  const pinRes = await node.app.inject({
    method: 'PUT',
    url: '/api/configuration/ui',
    headers,
    payload: { revision: body1.revision, value: { pinnedPages: ['spending-ledger', 'climate-map'] } },
  });
  assert.equal(pinRes.statusCode, 200, pinRes.body);

  // Disabling one bundled plugin build immediately flips enabled -> false in /api/ui/plugin-pages.
  const spending = body1.pages.find(p => p.pageId === 'spending-ledger')!;
  const buildView = await node.app.inject({ method: 'GET', url: `/api/plugin-builds/${encodeURIComponent(spending.buildId)}`, headers });
  assert.equal(buildView.statusCode, 200, buildView.body);
  const disableRes = await node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(spending.buildId)}`,
    headers,
    payload: {
      operationId: randomUUID(),
      expectedRevision: buildView.json().revision,
      selection: null,
    },
  });
  assert.equal(disableRes.statusCode, 200, disableRes.body);

  const res2 = await node.app.inject({ method: 'GET', url: '/api/ui/plugin-pages', headers });
  assert.equal(res2.statusCode, 200, res2.body);
  const body2 = res2.json() as typeof body1;
  assert.deepEqual(body2.pinnedPages, ['spending-ledger', 'climate-map']);
  assert.ok(body2.revision > body1.revision);
  assert.equal(body2.pages.find(p => p.pageId === 'spending-ledger')?.enabled, false);
  assert.equal(body2.pages.find(p => p.pageId === 'climate-map')?.enabled, true);
});
