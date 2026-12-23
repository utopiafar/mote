import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  defaultSpendingViewPreferences, SPENDING_LEDGER_BUILD_ID,
  type SpendingLedgerSummaryResponse,
} from '@mote/shared/spending-ledger';
import { buildApp } from '../src/app.js';

test('spending preferences are owner-only, durable and independent of the configured budget', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-ledger-prefs-'));
  const token = randomUUID();
  const headers = { authorization: `Bearer ${token}` };
  const start = () => buildApp({
    path: join(dir, 'mote.yaml'),
    privateCredential: { token, tokenPath: 'fixture' },
    initialDocument: {
      version: 1, revision: 0,
      storage: { dataDir: dir, maxExportBytes: 1_000_000 },
      server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
      execution: { insightIntervalHours: 0 }, diagnostics: { level: 'silent' },
    },
  }, { backgroundWorker: false });
  let node = await start();
  t.after(async () => {
    await node.app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = '/api/plugins/spending-ledger/preferences';
  const put = (payload: object) => node.app.inject({ url, headers, method: 'PUT', payload });
  const summary = async () => {
    const result = await node.app.inject({ url: '/api/plugins/spending-ledger/summary', headers });
    assert.equal(result.statusCode, 200, result.body);
    return result.json<SpendingLedgerSummaryResponse>();
  };
  const build = `/api/plugin-builds/${encodeURIComponent(SPENDING_LEDGER_BUILD_ID)}`;
  const { revision } = (await node.app.inject({ url: build, headers })).json();
  const configured = await node.app.inject({
    url: build + '/configuration', method: 'PATCH', headers,
    payload: { expectedRevision: revision, operationId: randomUUID(), configuration: { monthlyBudget: 6000, defaultCurrency: 'USD' } },
  });
  assert.equal(configured.statusCode, 200, configured.body);
  const initial = await summary();
  assert.equal(initial.monthlyBudget, 6000);
  assert.equal(initial.defaultCurrency, 'USD');
  assert.deepEqual(initial.viewPreferences, defaultSpendingViewPreferences());
  assert.equal((await node.app.inject({ url, method: 'PUT', payload: { monthlyBudget: 0 } })).statusCode, 401);

  const item = { id: 'time-heatmap', enabled: true, span: 'full' };
  for (const bad of [
    {}, { foo: true }, { preset: 'unknown' }, { monthlyBudget: -1 }, { monthlyBudget: 10_000_001 },
    { monthlyBudget: '10' }, { inlineEdit: 0 }, { heatmapColor: 'blue' }, { timeHeatmapMetric: 'sum' },
    { layout: [] }, { layout: [item, item] }, { layout: [{ ...item, id: 'unknown' }] },
    { layout: [{ ...item, span: 'wide' }] }, { layout: [{ ...item, unknown: 1 }] },
  ]) {
    const result = await put(bad);
    assert.equal(result.statusCode, 400, JSON.stringify(bad) + result.body);
  }
  const change = {
    preset: 'custom', layout: [item, { id: 'pulse-gauge', enabled: false, span: 'half' }],
    heatmapMode: 'year', heatmapColor: 'count', timeHeatmapMetric: 'count', structureView: 'bubble',
    inlineEdit: true, monthlyBudget: 8123.45,
  };
  const saved = await put(change);
  assert.equal(saved.statusCode, 200, saved.body);
  const prefs = saved.json();
  assert.equal(prefs.layout.length, 9);
  assert.deepEqual({ ...prefs, layout: prefs.layout.slice(0, 2) }, change);
  await node.app.close();
  node = await start();
  const restored = await summary();
  assert.equal(restored.monthlyBudget, 6000);
  assert.deepEqual(restored.viewPreferences, prefs);
  assert.deepEqual((await put({ monthlyBudget: 0 })).json(), { ...prefs, monthlyBudget: 0 });
  const reset = await put({ monthlyBudget: null });
  assert.equal(reset.statusCode, 200);
  delete prefs.monthlyBudget;
  assert.deepEqual(reset.json(), prefs);
  const final = await summary();
  assert.deepEqual(final.viewPreferences, prefs);
  assert.equal(final.viewPreferences?.monthlyBudget ?? final.monthlyBudget, 6000);
});
