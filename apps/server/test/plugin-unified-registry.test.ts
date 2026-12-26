import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { AGENT_VIEW_BUILD_ID } from '@mote/shared/agent-view';
import { LIFE_PULSE_BUILD_ID } from '@mote/shared/life-pulse';
import { fileURLToPath } from 'node:url';
import type { PluginBuildView } from '@mote/shared';
import { BROWSING_FOOTPRINT_BUILD_ID } from '@mote/shared/browsing-footprint';
import { CLIMATE_MAP_BUILD_ID } from '@mote/shared/climate-map';
import { SPENDING_LEDGER_BUILD_ID } from '@mote/shared/spending-ledger';
import { TIME_ALLOCATION_BUILD_ID } from '@mote/shared/time-allocation';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/configuration.js';
import { bundledConnectors } from '../src/bundled-connectors.js';
import { OFFICIAL_PLUGIN_CATALOG } from '../src/official-plugin-catalog.js';
import { pluginManifestSchema } from '../src/plugin-release.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('T2-3 all 5 official-plugins manifests validate, plugin-center has zero bundledConnector/TrustedPluginBuild branches, and compiled-in plugins share one lifecycle', async t => {
  // 1. Validate all 5 standalone official-plugins/* manifests against pluginManifestSchema
  assert.equal(OFFICIAL_PLUGIN_CATALOG.length, 5);
  for (const entry of OFFICIAL_PLUGIN_CATALOG) {
    assert.ok(entry.localDirectory, `${entry.repository} declares localDirectory`);
    const raw = JSON.parse(readFileSync(join(repoRoot, entry.localDirectory!, 'mote-plugin.json'), 'utf8'));
    const parsed = pluginManifestSchema.parse(raw);
    assert.equal(parsed.id, entry.packageId);
    assert.equal(parsed.runtime, 'service');
  }

  // 2. Verify plugin-center.ts contains zero retired bundledConnector / TrustedPluginBuild / BundledPluginRegistration branches
  const pluginCenterSrc = readFileSync(join(repoRoot, 'apps/server/src/plugin-center.ts'), 'utf8');
  assert.equal(/bundledConnector\s*\(/.test(pluginCenterSrc), false, 'no bundledConnector() branch in plugin-center.ts');
  assert.equal(/\bTrustedPluginBuild\b/.test(pluginCenterSrc), false, 'no TrustedPluginBuild in plugin-center.ts');
  assert.equal(/\bBundledPluginRegistration\b/.test(pluginCenterSrc), false, 'no BundledPluginRegistration in plugin-center.ts');

  // 3. Verify the bundled connectors, insight plugins, Agent View and local processors
  //    register and toggle through the exact same unified MotePluginRegistration path in buildApp
  const dir = mkdtempSync(join(tmpdir(), 'mote-t2-3-unified-'));
  const token = 'generated-t2-3-' + randomUUID();
  const headers = { authorization: 'Bearer ' + token };
  const config: ConfigurationPlatformOptions = {
    path: join(dir, 'mote.yaml'),
    privateCredential: { token, tokenPath: join(dir, 'owner-token') },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: dir, maxExportBytes: 1024 * 1024 },
      server: { host: '127.0.0.1', port: 0, profile: 'test', allowedOrigins: [] },
      execution: { insightIntervalHours: 0 },
      models: {
        deployment: { model: '', baseUrl: 'https://api.deepseek.com', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
        embedding: { model: '', baseUrl: '', apiKey: '' },
      },
      diagnostics: { level: 'silent' },
      connectors: { directory: join(dir, 'connectors') },
    },
  };
  const node = await buildApp(config, { backgroundWorker: false });
  await node.app.ready();
  t.after(async () => { try { await node.app.close(); } finally { rmSync(dir, { recursive: true, force: true }); } });

  const builds = (await node.app.inject({ url: '/api/plugin-builds', headers })).json<PluginBuildView[]>();
  const byId = new Map(builds.map(b => [b.id, b]));
  for (const c of bundledConnectors) {
    const view = byId.get('bundled:' + c.id);
    assert.ok(view, `bundled connector bundled:${c.id} present in /api/plugin-builds`);
    assert.equal(view.sourceConnector, true);
    assert.equal(view.observed, 'active');
  }
  for (const id of [CLIMATE_MAP_BUILD_ID, BROWSING_FOOTPRINT_BUILD_ID, SPENDING_LEDGER_BUILD_ID, TIME_ALLOCATION_BUILD_ID, LIFE_PULSE_BUILD_ID, AGENT_VIEW_BUILD_ID, 'local-image']) {
    assert.ok(byId.has(id), `compiled-in plugin ${id} present in /api/plugin-builds`);
  }

  for (const id of [SPENDING_LEDGER_BUILD_ID, AGENT_VIEW_BUILD_ID, 'local-image', 'bundled:lark']) {
    const before = byId.get(id)!;
    const url = '/api/plugin-builds/' + encodeURIComponent(id);
    const invalid = await node.app.inject({
      method: 'PATCH', url, headers,
      payload: {
        operationId: randomUUID(), expectedRevision: before.revision,
        selection: { packageId: before.packageId, version: '999.0.0', configurationRevision: 0 },
      },
    });
    assert.equal(invalid.statusCode, 409, invalid.body);
    assert.deepEqual((await node.app.inject({ url, headers })).json(), before);
  }

  // Toggle voiceprint-identity & audio-auxiliary-asr via unified PATCH /api/plugin-builds/:id
  for (const [instanceId, packageId] of [
    ['voiceprint-identity', 'mote.voiceprint-identity'],
    ['audio-auxiliary-asr', 'mote.audio-auxiliary-asr'],
  ] as const) {
    const enableRes = await node.app.inject({
      method: 'PATCH',
      url: `/api/plugin-builds/${instanceId}`,
      headers,
      payload: {
        operationId: randomUUID(),
        expectedRevision: await node.pluginCenter.revision(),
        selection: { packageId, version: '1.0.0', configurationRevision: 0 },
      },
    });
    assert.equal(enableRes.statusCode, 200, `${instanceId} enable: ${enableRes.body}`);
    assert.equal(enableRes.json<PluginBuildView>().observed, 'active');
    const disableRes = await node.app.inject({
      method: 'PATCH',
      url: `/api/plugin-builds/${instanceId}`,
      headers,
      payload: {
        operationId: randomUUID(),
        expectedRevision: enableRes.json<PluginBuildView>().revision,
        selection: null,
      },
    });
    assert.equal(disableRes.statusCode, 200, `${instanceId} disable: ${disableRes.body}`);
    assert.equal(disableRes.json<PluginBuildView>().observed, 'stopped');
    // Bundled plugins cannot be uninstalled/retired
    const retireRes = await node.app.inject({
      method: 'POST',
      url: `/api/plugin-builds/${instanceId}/retire`,
      headers,
      payload: { operationId: randomUUID(), expectedRevision: disableRes.json<PluginBuildView>().revision },
    });
    assert.equal(retireRes.statusCode, 409);
  }

  // Lark & Feishu Recordings toggle cleanly through the exact same unified PATCH /api/plugin-builds/:id path
  for (const connectorId of ['lark', 'feishu-recordings']) {
    const view = (await node.app.inject({ url: `/api/plugin-builds/${encodeURIComponent('bundled:' + connectorId)}`, headers })).json<PluginBuildView>();
    const off = await node.app.inject({
      method: 'PATCH',
      url: `/api/plugin-builds/${encodeURIComponent('bundled:' + connectorId)}`,
      headers,
      payload: { operationId: randomUUID(), expectedRevision: view.revision, selection: null },
    });
    assert.equal(off.statusCode, 200);
    assert.equal(off.json<PluginBuildView>().observed, 'stopped');
    const on = await node.app.inject({
      method: 'PATCH',
      url: `/api/plugin-builds/${encodeURIComponent('bundled:' + connectorId)}`,
      headers,
      payload: { operationId: randomUUID(), expectedRevision: off.json<PluginBuildView>().revision, selection: { packageId: `mote.connector.${connectorId}`, version: '1', configurationRevision: 0 } },
    });
    assert.equal(on.statusCode, 200);
    assert.equal(on.json<PluginBuildView>().observed, 'active');
  }

  // Feishu Session official package is in the same catalog and probes through the same service loader
  const catalog = (await node.app.inject({ url: '/api/plugins', headers })).json<{ catalog: Array<{ packageId?: string }> }>();
  assert.ok(catalog.catalog.some(item => item.packageId === 'mote.official.feishu-session'));
});
