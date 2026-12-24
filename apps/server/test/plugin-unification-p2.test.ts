import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { LIFE_PULSE_BUILD_ID, LIFE_PULSE_PLUGIN_ID, LIFE_PULSE_PAGE_ID } from '@mote/shared/life-pulse';
import { Context } from '@deepseek-ai/cordis';
import { moteAgentPlugin, type QueryInput } from '@mote/agent';
import type { QueryResult } from '@mote/shared';
import { CLIMATE_MAP_BUILD_ID, CLIMATE_MAP_PAGE_ID, CLIMATE_MAP_PLUGIN_ID } from '@mote/shared/climate-map';
import { SPENDING_LEDGER_BUILD_ID, SPENDING_LEDGER_PAGE_ID, SPENDING_LEDGER_PLUGIN_ID } from '@mote/shared/spending-ledger';
import { TIME_ALLOCATION_BUILD_ID, TIME_ALLOCATION_PAGE_ID, TIME_ALLOCATION_PLUGIN_ID } from '@mote/shared/time-allocation';
import { BROWSING_FOOTPRINT_BUILD_ID, BROWSING_FOOTPRINT_PAGE_ID, BROWSING_FOOTPRINT_PLUGIN_ID } from '@mote/shared/browsing-footprint';
import { buildApp } from '../src/app.js';
import { StoreError } from '../src/evidence-store.js';
import { pluginManifestSchema, type PluginManifest } from '../src/plugin-release.js';
import { CliRuntimeHost } from '../src/plugins/cli-runtime-host.js';
import { installEarlyCordisHostServices } from '../src/plugins/cordis-services.js';
import { mountScopedCordisService, probeScopedCordisService } from '../src/plugins/service-plugin-loader.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return pluginManifestSchema.parse({
    schemaVersion: 1,
    id: 'generated.test.service',
    name: 'Generated Service',
    version: '1.0.0',
    runtime: 'service',
    entry: 'plugin.mjs',
    capabilities: ['agent.tools'],
    contributions: [
      { id: 'generated.test.agent', version: '1.0.0', surface: 'agent', runtime: 'service', capabilities: ['agent.tools'] },
    ],
    configuration: [],
    dependencies: [],
    archive: { asset: 'plugin.zip', sha256: 'a'.repeat(64) },
    access: ['Registers a read-only test tool'],
    ...overrides,
  });
}

test('P2-01 unified B2 Cordis mounting grants external service plugins B2 service parity while rejecting legacy raw-DB moteFactStream', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(moteAgentPlugin);
  await installEarlyCordisHostServices(root);

  const manifest = makeManifest();

  // 1. Legacy raw-DB moteFactStream is rejected for external service packages (422)
  await assert.rejects(
    probeScopedCordisService(
      { name: 'bad.legacy-db', inject: ['moteAgent', 'moteFactStream'], apply() {} },
      { manifest },
    ),
    err => err instanceof StoreError && err.statusCode === 422 && /moteFactStream/.test(err.message),
  );

  // 2. Object-style inject referencing legacy moteFactStream is also rejected (422)
  await assert.rejects(
    mountScopedCordisService(
      root,
      { name: 'bad.obj-inject', inject: { required: ['moteAgent'], optional: ['moteFactStream'] }, apply() {} },
      { instanceId: 'inst-1', packageId: manifest.id, instanceName: 'Bad', manifest, configuration: {} },
    ),
    err => err instanceof StoreError && err.statusCode === 422 && /moteFactStream/.test(err.message),
  );

  // 3. B2 async services (moteContext, moteStorage, motePluginRoutes, motePluginPages, etc.) are permitted with full parity
  const probedParity = await probeScopedCordisService(
    {
      name: 'good.b2-parity',
      inject: ['moteContext', 'moteStorage', 'motePluginModel', 'motePluginJobs', 'motePluginPages', 'motePluginRoutes', 'moteAgent'],
      apply(ctx: Context) {
        assert.ok(ctx.get('moteContext'));
        assert.ok(ctx.get('moteStorage'));
        assert.ok(ctx.get('motePluginPages'));
        assert.ok(ctx.get('motePluginRoutes'));
      },
    },
    { manifest },
  );
  assert.equal(probedParity.isCordisPlugin, true);

  // 4. Authorized agent.tools Cordis plugin mounts cleanly, receives { configuration, onReconfigure }, and disposes via fiber.dispose()
  const goodModule = {
    name: 'good.agent.tools',
    inject: ['moteAgent'],
    apply(ctx: Context) {
      ctx.moteAgent.registerTool({
        apiVersion: '1',
        name: 'p2_scoped_probe_tool',
        version: '1',
        description: 'Read-only P2 scoped test tool.',
        fields: {},
        kind: 'metadata',
        exposure: 'catalog',
        requires: [],
        parse: args => args,
        execute: () => ({ source: 'untrusted_personal_context', data: { ok: true } }),
      });
    },
  };
  const probed = await probeScopedCordisService(goodModule, { manifest });
  assert.equal(probed.isCordisPlugin, true);
  assert.equal(probed.agentToolsCount, 1);

  const mounted = await mountScopedCordisService(root, goodModule, {
    instanceId: 'inst-good',
    packageId: manifest.id,
    instanceName: 'Good',
    manifest,
    configuration: {},
  });
  assert.ok(root.moteAgent.listTools().some(tool => tool.name === 'p2_scoped_probe_tool'));

  await mounted.dispose();
  assert.ok(!root.moteAgent.listTools().some(tool => tool.name === 'p2_scoped_probe_tool'));
});

test('P2-02 bundled insight plugins run as real Cordis fibers with atomic route/page/tool/job disposal, offline config persistence, and in-flight abort', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-p2-insight-cordis-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const token = 'fixture-p2-owner-token-' + 'c'.repeat(24);
  const headers = { authorization: `Bearer ${token}` };

  let analysisStartedResolve!: () => void;
  const analysisStarted = new Promise<void>(resolve => { analysisStartedResolve = resolve; });
  let abortedObserved = false;

  const fakeAgent = {
    configured: true,
    query: async (input: QueryInput): Promise<QueryResult> => {
      analysisStartedResolve();
      await new Promise<void>((_, reject) => {
        if (input.signal?.aborted) {
          abortedObserved = true;
          reject(new Error('aborted'));
          return;
        }
        input.signal?.addEventListener('abort', () => {
          abortedObserved = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
      throw new Error('unreachable');
    },
    close: async () => {},
  };

  const node = await buildApp(
    {
      path: join(dir, 'mote.yaml'),
      privateCredential: { token, tokenPath: 'fixture' },
      initialDocument: {
        version: 1,
        revision: 0,
        storage: { dataDir: dir, maxExportBytes: 1_000_000 },
        server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
        execution: { insightIntervalHours: 0 },
        models: {
          deployment: {
            model: 'fixture-model',
            apiKey: 'fixture-key',
            baseUrl: 'https://generated-fixture.invalid/v1',
            allowUnauthenticatedLocal: false,
            protocol: 'deepseek',
            reasoningEffort: 'high',
          },
          embedding: { model: '', baseUrl: '', apiKey: '' },
        },
        diagnostics: { level: 'silent' },
      },
    },
    {
      backgroundWorker: false,
      agent: fakeAgent as unknown as import('../src/host.js').QueryAgent,
      createModelAgent: async () => fakeAgent as unknown as import('../src/host.js').QueryAgent,
    },
  );
  await node.app.ready();
  t.after(async () => {
    try { await node.app.close(); } catch {}
  });

  // 1. All shared Cordis host services are mounted on backendContext
  const ctx = node.backendContext;
  for (const serviceName of [
    'moteAgent',
    'moteConnectors',
    'moteOutboundExport',
    'moteContext',
    'moteStorage',
    'moteIngest',
    'motePluginModel',
    'motePluginJobs',
    'motePluginPages',
    'motePluginRoutes',
  ] as const) {
    assert.ok(ctx.get(serviceName), `backendContext exposes Cordis service ${serviceName}`);
  }

  // 2. All 5 insight plugins mounted as active Cordis fibers
  const expectedPlugins = [
    { id: CLIMATE_MAP_PLUGIN_ID, buildId: CLIMATE_MAP_BUILD_ID, pageId: CLIMATE_MAP_PAGE_ID, tool: 'climate_map_summary', url: '/api/climate-map/month?year=2026&month=12' },
    { id: BROWSING_FOOTPRINT_PLUGIN_ID, buildId: BROWSING_FOOTPRINT_BUILD_ID, pageId: BROWSING_FOOTPRINT_PAGE_ID, tool: 'browsing_footprint_summary', url: '/api/plugins/browsing-footprint/summary' },
    { id: SPENDING_LEDGER_PLUGIN_ID, buildId: SPENDING_LEDGER_BUILD_ID, pageId: SPENDING_LEDGER_PAGE_ID, tool: 'spending_ledger_summary', url: '/api/plugins/spending-ledger/summary' },
    { id: LIFE_PULSE_PLUGIN_ID, buildId: LIFE_PULSE_BUILD_ID, pageId: LIFE_PULSE_PAGE_ID, tool: 'life_pulse_summary', url: '/api/plugins/life-pulse/summary' },
    { id: TIME_ALLOCATION_PLUGIN_ID, buildId: TIME_ALLOCATION_BUILD_ID, pageId: TIME_ALLOCATION_PAGE_ID, tool: 'time_allocation_summary', url: '/api/plugins/time-allocation/summary' },
  ];

  const moteAgent = ctx.get('moteAgent')!;
  const moteRoutes = ctx.get('motePluginRoutes')!;
  const motePages = ctx.get('motePluginPages')!;

  const initialTools = new Set(moteAgent.listTools().map(tool => tool.name));
  const archiveTools = new Set(node.featureServices.archiveReader.contextTools!({}).flatMap(pack => pack.descriptors.map(d => d.name)));
  for (const item of expectedPlugins) {
    assert.equal(moteRoutes.isFeatureActive(item.id), true, `${item.id} route active`);
    assert.equal(motePages.isPageActive(item.pageId), true, `${item.pageId} page active in motePluginPages`);
    assert.ok(initialTools.has(item.tool), `${item.tool} active in moteAgent`);
    assert.ok(archiveTools.has(item.tool), `${item.tool} visible in archiveReader.contextTools`);
    assert.equal((await node.app.inject({ url: item.url, headers })).statusCode, 200);
  }

  // 3. Seed one capture on 2026-12-16 and trigger an in-flight Climate Map analysis, then disable the plugin
  const capId = randomUUID();
  const capTs = '2026-12-16T04:00:00.000Z';
  await node.store.ingest({
    id: capId, deviceId: 'fixture-dev', deviceName: 'Fixture', platform: 'macos',
    source: 'note', appName: 'Notes', windowTitle: 'P2 note', ocrText: 'Generated P2 note text',
    capturedAt: capTs, durationMs: 0,
    privacy: { collection: 'content', excluded: false, redacted: false, mode: 'none' },
  });

  const inFlightAnalyze = node.app.inject({
    method: 'POST',
    url: '/api/climate-map/analyze',
    headers,
    payload: { date: '2026-12-16', timeZone: 'Asia/Shanghai', force: true },
  });
  await analysisStarted;

  const climateBuildBefore = (await node.app.inject({ url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`, headers })).json();
  const disableClimate = await node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`,
    headers,
    payload: { expectedRevision: climateBuildBefore.revision, operationId: randomUUID(), selection: null },
  });
  assert.equal(disableClimate.statusCode, 200, disableClimate.body);
  assert.equal(disableClimate.json().observed, 'stopped');

  // In-flight analysis must have been aborted by Cordis fiber.dispose()
  await inFlightAnalyze;
  assert.equal(abortedObserved, true, 'disposing Cordis fiber aborts in-flight analysis');

  // Route, live page, Agent tool, and auto-analyzer are all torn down atomically
  assert.equal(moteRoutes.isFeatureActive(CLIMATE_MAP_PLUGIN_ID), false);
  assert.equal(motePages.isPageActive(CLIMATE_MAP_PAGE_ID), false);
  assert.equal((await node.app.inject({ url: '/api/climate-map/month?year=2026&month=12', headers })).statusCode, 503);
  assert.ok(!moteAgent.listTools().some(tool => tool.name === 'climate_map_summary'));
  assert.ok(!node.featureServices.archiveReader.contextTools!({}).flatMap(p => p.descriptors.map(d => d.name)).includes('climate_map_summary'));
  assert.equal(await node.insightAutoAnalyzer.scanPlugin(CLIMATE_MAP_PLUGIN_ID, true), 0);

  const uiPagesDisabled = (await node.app.inject({ url: '/api/ui/plugin-pages', headers })).json() as {
    pages: Array<{ pageId: string; enabled: boolean }>;
  };
  assert.equal(uiPagesDisabled.pages.find(p => p.pageId === CLIMATE_MAP_PAGE_ID)?.enabled, false);
  assert.equal(uiPagesDisabled.pages.find(p => p.pageId === SPENDING_LEDGER_PAGE_ID)?.enabled, true);

  // Sibling plugins remain completely unaffected
  assert.ok(moteAgent.listTools().some(tool => tool.name === 'spending_ledger_summary'));
  assert.equal((await node.app.inject({ url: '/api/plugins/spending-ledger/summary', headers })).statusCode, 200);

  // 4. Configure Climate Map while disabled, then re-enable -> fresh Cordis fiber picks up saved config and restores everything
  const cfgRes = await node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}/configuration`,
    headers,
    payload: {
      expectedRevision: disableClimate.json().revision,
      operationId: randomUUID(),
      configuration: {
        autoAnalyze: true,
        autoAnalyzeIntervalHours: '12',
        backfillDays: 12,
        honestBlank: false,
        undatedImportPolicy: 'exclude',
        weekStartsOn: 'sunday',
        sourceNotes: true,
        sourceChat: true,
        sourceCalendar: true,
        sourceRecordings: true,
        sourceCaptures: true,
        sourceMemories: true,
      },
    },
  });
  assert.equal(cfgRes.statusCode, 200, cfgRes.body);

  const reenable = await node.app.inject({
    method: 'PATCH',
    url: `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}`,
    headers,
    payload: {
      expectedRevision: cfgRes.json().revision,
      operationId: randomUUID(),
      selection: { packageId: CLIMATE_MAP_PLUGIN_ID, version: '1.0.0', configurationRevision: cfgRes.json().configurationRevision ?? 1 },
    },
  });
  assert.equal(reenable.statusCode, 200, reenable.body);
  assert.equal(reenable.json().observed, 'active');
  assert.equal(reenable.json().configuration.honestBlank, false);
  assert.equal(reenable.json().configuration.backfillDays, 12);
  assert.equal(reenable.json().configuration.undatedImportPolicy, 'exclude');

  assert.equal(moteRoutes.isFeatureActive(CLIMATE_MAP_PLUGIN_ID), true);
  assert.equal(motePages.isPageActive(CLIMATE_MAP_PAGE_ID), true);
  assert.ok(moteAgent.listTools().some(tool => tool.name === 'climate_map_summary'));
  const settingsRes = await node.app.inject({ url: '/api/climate-map/settings', headers });
  assert.equal(settingsRes.statusCode, 200);
  assert.equal(settingsRes.json().honestBlank, false);
});

test('P2-03 all 5 official service plugins probe, mount onto live Cordis host services, and dispose cleanly via fiber.dispose()', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(moteAgentPlugin);

  const installedConnectors = new Set<string>();
  const connectorHost = {
    async install(manifest: { id: string }) { installedConnectors.add(manifest.id); },
    async restart(id: string) { installedConnectors.add(id); },
    async stop(id: string) { installedConnectors.delete(id); },
    inventory: () => [...installedConnectors].map(id => ({ id, active: true })),
  };

  const activeOutbound = new Map<string, string>();
  const outboundHost = {
    async activate(instanceId: string, input: { descriptor: { id: string } }) { activeOutbound.set(instanceId, input.descriptor.id); },
    async deactivate(instanceId: string) { activeOutbound.delete(instanceId); },
    status: (instanceId: string) => ({ instanceId, active: activeOutbound.has(instanceId), targetConfigured: false, scopeSourceIds: [], exported: 0, conflicts: [], issues: [] }),
    inspectTarget: () => ({ ok: true as const, root: '/tmp', exists: true }),
    sync: async (instanceId: string) => ({ instanceId, active: activeOutbound.has(instanceId), targetConfigured: false, scopeSourceIds: [], exported: 0, conflicts: [], issues: [] }),
    async close() { activeOutbound.clear(); },
  };

  const cliHost = new CliRuntimeHost(root);
  t.after(() => cliHost.close());

  await installEarlyCordisHostServices(root, { connectorHost, outboundHost });

  const officialDirs = [
    { dir: 'official-plugins/notion', kind: 'connector' as const, expectedId: 'official-notion' },
    { dir: 'official-plugins/slack', kind: 'connector' as const, expectedId: 'official-slack' },
    { dir: 'official-plugins/feishu-session', kind: 'connector' as const, expectedId: 'official-feishu-session' },
    { dir: 'official-plugins/markdown-export', kind: 'outbound' as const, expectedId: 'mote.official.markdown-export' },
    { dir: 'official-plugins/qoder-cli', kind: 'cli' as const, expectedId: 'mote.official.qoder-cli' },
  ];

  for (const entry of officialDirs) {
    const manifest = pluginManifestSchema.parse(
      JSON.parse(readFileSync(join(repoRoot, entry.dir, 'mote-plugin.json'), 'utf8')),
    );
    const mod = await import(pathToFileURL(join(repoRoot, entry.dir, manifest.entry)).href) as Record<string, unknown>;

    // 1. Real Cordis ephemeral probe
    const probe = await probeScopedCordisService(mod, { manifest });
    assert.equal(probe.isCordisPlugin, true, `${entry.dir} probes as real Cordis plugin`);
    if (entry.kind === 'connector') assert.equal(probe.connectors[0]?.id, entry.expectedId);
    if (entry.kind === 'outbound') assert.equal(probe.outboundExports[0]?.id, entry.expectedId);
    if (entry.kind === 'cli') assert.equal(probe.cliDrivers[0]?.id, entry.expectedId);

    // 2. Real Cordis live mount onto root Context
    const instanceId = `p2-${entry.expectedId}`;
    const mounted = await mountScopedCordisService(root, mod, {
      instanceId,
      packageId: manifest.id,
      instanceName: manifest.name,
      manifest,
      configuration: {},
      connectorActivation: () => ({ configuration: {}, secrets: {} }),
      connectorHost,
      outboundHost,
      cliRuntimeHost: cliHost,
    });

    if (entry.kind === 'connector') {
      assert.ok(installedConnectors.has(entry.expectedId), `${entry.expectedId} installed on connectorHost`);
      assert.ok(root.moteConnectors.list().some(c => c.id === entry.expectedId), `${entry.expectedId} registered on ctx.moteConnectors`);
    } else if (entry.kind === 'outbound') {
      assert.equal(activeOutbound.get(instanceId), entry.expectedId);
      assert.ok(root.moteOutboundExport.list().some(d => d.id === entry.expectedId));
    } else if (entry.kind === 'cli') {
      assert.ok(cliHost.resolve(instanceId), `${entry.expectedId} activated on CliRuntimeHost`);
      assert.ok(root.moteAgent.listRuntimes().some(r => r.id === `mote.runtime.cli.${instanceId}`));
    }

    // 3. Disposing Cordis fiber cleanly tears down live host resource and service registration
    await mounted.dispose();
    if (entry.kind === 'connector') {
      assert.ok(!installedConnectors.has(entry.expectedId), `${entry.expectedId} stopped on fiber.dispose()`);
      assert.ok(!root.moteConnectors.list().some(c => c.id === entry.expectedId));
    } else if (entry.kind === 'outbound') {
      assert.ok(!activeOutbound.has(instanceId), `${entry.expectedId} deactivated on fiber.dispose()`);
      assert.ok(!root.moteOutboundExport.list().some(d => d.id === entry.expectedId));
    } else if (entry.kind === 'cli') {
      assert.equal(cliHost.resolve(instanceId), undefined);
      assert.ok(!root.moteAgent.listRuntimes().some(r => r.id === `mote.runtime.cli.${instanceId}`));
    }
  }
});
