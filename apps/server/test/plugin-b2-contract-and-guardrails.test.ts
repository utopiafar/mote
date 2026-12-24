import {openTestStore} from './helpers/pg-test-harness.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { Context } from '@deepseek-ai/cordis';
import { moteAgentPlugin } from '@mote/agent';
import { EvidenceStore, StoreError } from '../src/evidence-store.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { ExecutionEngine } from '../src/execution-engine.js';
import { PluginCenter, type BundledCordisConfig } from '../src/plugin-center.js';
import { createVaultPluginControlStore } from '../src/plugin-control-storage.js';
import { GitHubPluginReleases, pluginManifestSchema, validatePluginArchive } from '../src/plugin-release.js';
import { installEarlyCordisHostServices, installInsightCordisHostServices } from '../src/plugins/cordis-services.js';
import { PluginCircuitBreaker, PluginCrashLoopGuard, assertNoNativeAddons } from '../src/plugins/plugin-guardrails.js';
import { PluginStorageEngine, type PluginStorageScope } from '../src/plugins/plugin-storage.js';
import { mountScopedCordisService, probeScopedCordisService } from '../src/plugins/service-plugin-loader.js';

test('T2-1-01 external Cordis service plugin accesses full B2 async services, hot-reconfigures via onReconfigure, and disposes atomically', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-t2-1-parity-'));
  const store = await openTestStore(dir);
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });

  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(moteAgentPlugin);
  await installEarlyCordisHostServices(root);
  const breaker = new PluginCircuitBreaker();
  const facts = new FactStreamReader(store);
  const services = await installInsightCordisHostServices(root, {
    factStream: { db: store.db, facts, defaultTimeZone: () => 'UTC' },
    model: {
      isConfigured: () => false,
      queryInteractive: async () => { throw new StoreError('no model', 503); },
      queryAutomatic: async () => { throw new StoreError('no model', 503); },
    },
    routes: { ownerGuard: () => {} },
    circuitBreaker: breaker,
  });

  const manifest = pluginManifestSchema.parse({
    schemaVersion: 1,
    id: 'generated.external.insight',
    name: 'Generated External Insight',
    version: '1.0.0',
    runtime: 'service',
    entry: 'plugin.mjs',
    capabilities: ['insight.page', 'agent.tools'],
    contributions: [
      { id: 'generated.external.page', version: '1.0.0', surface: 'page', runtime: 'service', capabilities: ['insight.page'] },
      { id: 'generated.external.agent', version: '1.0.0', surface: 'agent', runtime: 'service', capabilities: ['agent.tools'] },
    ],
    configuration: [{ id: 'label', label: 'Label', type: 'text' }],
    dependencies: [],
    archive: { asset: 'plugin.zip', sha256: 'a'.repeat(64) },
    access: ['Reads normalized context and stores plugin-private state'],
  });

  const seenConfigs: string[] = [];
  let activeLabel = 'initial';
  const pluginModule = {
    name: 'generated.external.insight',
    inject: ['moteContext', 'moteStorage', 'motePluginModel', 'motePluginJobs', 'motePluginPages', 'motePluginRoutes', 'moteAgent'],
    async apply(ctx: Context, cfg: BundledCordisConfig) {
      activeLabel = String(cfg.configuration.label ?? 'default');
      seenConfigs.push(activeLabel);
      cfg.onReconfigure(next => {
        activeLabel = String(next.label ?? 'default');
        seenConfigs.push(activeLabel);
      });

      const storage = ctx.moteStorage as unknown as PluginStorageScope;
      await storage.set('greeting', { text: activeLabel });
      const tz = await ctx.moteContext.defaultTimeZone();
      assert.equal(tz, 'UTC');

      ctx.motePluginPages.registerPage({
        pageId: 'generated.external.page',
        packageId: manifest.id,
        buildId: 'inst-ext-1',
        route: '/plugins/generated-external',
        label: () => activeLabel,
        group: 'insight',
      });

      ctx.motePluginRoutes.registerEndpoint(manifest.id, {
        method: 'GET',
        path: '/api/plugins/generated-external/status',
        handler: async () => ({
          status: 200,
          body: { label: activeLabel, stored: await storage.get('greeting') },
        }),
      });

      ctx.moteAgent.registerTool({
        apiVersion: '1',
        name: 'generated_external_summary',
        version: '1',
        description: 'Read-only external summary tool.',
        fields: {},
        kind: 'metadata',
        exposure: 'catalog',
        requires: [],
        parse: args => args,
        execute: () => ({ source: 'untrusted_personal_context', data: { label: activeLabel } }),
      });
    },
  };

  const probed = await probeScopedCordisService(pluginModule, { manifest, configuration: { label: 'probe' } });
  assert.equal(probed.isCordisPlugin, true);
  assert.equal(probed.pagesCount, 1);
  assert.equal(probed.endpointsCount, 1);
  assert.equal(probed.agentToolsCount, 1);

  const mounted = await mountScopedCordisService(root, pluginModule, {
    instanceId: 'inst-ext-1',
    packageId: manifest.id,
    instanceName: 'External Insight',
    manifest,
    configuration: { label: 'v1' },
  });
  assert.equal(mounted.supportsReconfigure, true);
  assert.equal(services.pages.isPageActive('generated.external.page'), true);
  assert.ok(root.moteAgent.listTools().some(tool => tool.name === 'generated_external_summary'));

  const res1 = await services.routes.invokeEndpoint({
    method: 'GET',
    path: '/api/plugins/generated-external/status',
    params: {},
    query: {},
    body: undefined,
    headers: {},
  });
  assert.deepEqual(res1.body, { label: 'v1', stored: { text: 'v1' } });

  // Hot reconfigure without tearing down fiber or re-running apply
  const applied = await mounted.reconfigure({ label: 'v2' });
  assert.equal(applied, true);
  const res2 = await services.routes.invokeEndpoint({
    method: 'GET',
    path: '/api/plugins/generated-external/status',
    params: {},
    query: {},
    body: undefined,
    headers: {},
  });
  assert.deepEqual(res2.body, { label: 'v2', stored: { text: 'v1' } });
  assert.deepEqual(seenConfigs, ['probe', 'v1', 'v2']);

  // Disposing atomically tears down page, endpoint, and agent tool
  await mounted.dispose();
  assert.equal(services.pages.isPageActive('generated.external.page'), false);
  assert.ok(!root.moteAgent.listTools().some(tool => tool.name === 'generated_external_summary'));
  await assert.rejects(
    services.routes.invokeEndpoint({
      method: 'GET',
      path: '/api/plugins/generated-external/status',
      params: {},
      query: {},
      body: undefined,
      headers: {},
    }),
    err => err instanceof StoreError && err.statusCode === 404,
  );
});

test('T2-1-02 PluginStorageEngine isolates plugin partitions, supports range queries, atomic batch, and rejects non-JSON', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-t2-1-storage-'));
  const store = await openTestStore(dir);
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });

  const engine = new PluginStorageEngine(store.db);
  const scopeA = engine.scope('plugin.alpha');
  const scopeB = engine.scope('plugin.beta');

  await scopeA.set('2026-12-01', { score: 10 }, 'days');
  await scopeA.set('2026-12-05', { score: 50 }, 'days');
  await scopeA.set('2026-12-10', { score: 90 }, 'days');
  await scopeB.set('2026-12-05', { score: 999 }, 'days');

  assert.deepEqual(await scopeA.get('2026-12-05', 'days'), { score: 50 });
  assert.deepEqual(await scopeB.get('2026-12-05', 'days'), { score: 999 });
  assert.equal(await scopeB.get('2026-12-01', 'days'), null);

  const range = await scopeA.list<{ score: number }>({ namespace: 'days', gte: '2026-12-02', lte: '2026-12-09' });
  assert.deepEqual(range.map(r => r.key), ['2026-12-05']);

  await assert.rejects(
    scopeA.batch([
      { type: 'set', namespace: 'days', key: '2026-12-12', value: { score: 12 } },
      { type: 'set', namespace: 'days', key: 'bad', value: undefined },
    ]),
    err => err instanceof StoreError && err.statusCode === 400,
  );
  assert.equal(await scopeA.get('2026-12-12', 'days'), null, 'failed batch rolled back atomically');

  const deleted = await scopeA.deleteRange({ namespace: 'days', lt: '2026-12-06' });
  assert.equal(deleted, 2);
  assert.equal((await scopeA.list({ namespace: 'days' })).length, 1);
  assert.equal((await scopeB.list({ namespace: 'days' })).length, 1, 'plugin.beta untouched');
});

test('T2-1-03 guardrails: crash-loop auto-disable, .node binary rejection, circuit breaker trip, and stall monitor', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-t2-1-guardrails-'));
  const store = await openTestStore(dir);
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });

  // 1. Crash-loop guard: 2 hard crashes (beginBoot without finishBoot) disable on 3rd boot
  const guard = new PluginCrashLoopGuard(store.db, { maxCrashes: 2 });
  await guard.beginBoot('crashy.plugin');
  // Simulated hard process exit #1 (no finishBoot/abortBoot)
  await guard.beginBoot('crashy.plugin');
  assert.equal((await guard.state('crashy.plugin')).consecutiveCrashes, 1);
  // Simulated hard process exit #2 -> 3rd boot throws & marks disabled
  await assert.rejects(async () => await guard.beginBoot('crashy.plugin'), /repeated startup crashes/);
  assert.equal(await guard.isDisabled('crashy.plugin'), true);
  await guard.reset('crashy.plugin');
  assert.equal(await guard.isDisabled('crashy.plugin'), false);
  await guard.beginBoot('crashy.plugin');
  await guard.finishBoot('crashy.plugin');
  assert.equal((await guard.state('crashy.plugin')).consecutiveCrashes, 0);

  // Verify PluginCenter skips crash-disabled bundled plugin during startBuilds() without failing host startup
  const executor = new ExecutionEngine(store);
  t.after(async () => { await executor.close(); });
  const control = createVaultPluginControlStore(store, () => {});
  const releases = new GitHubPluginReleases(join(dir, 'plugins'));
  const center = new PluginCenter(store, executor, releases, control);
  t.after(async () => { await center.close(); });
  center.agentContext = new Context();
  await center.crashGuard.beginBoot('build.crashy');
  await center.crashGuard.beginBoot('build.crashy');
  await center.registerPlugin({
    id: 'build.crashy',
    packageId: 'pkg.crashy',
    name: 'Crashy',
    version: '1.0.0',
    defaultEnabled: true,
    cordisPlugin: { name: 'pkg.crashy', apply() {} },
  });
  await center.startBuilds();
  const view = await center.buildView('build.crashy');
  assert.equal(view.observed, 'blocked');
  assert.ok(view.blockers.includes('crash_loop_disabled'));

  // 2. Native .node addon rejection in archive validation
  assert.throws(() => assertNoNativeAddons(['plugin.mjs', 'lib/binding.node']), err => err instanceof StoreError && err.statusCode === 422);
  const badZip = zipSync({ 'plugin.mjs': strToU8('export default {};'), 'addon.node': strToU8('ELF') });
  const badManifest = pluginManifestSchema.parse({
    schemaVersion: 1,
    id: 'generated.native.addon',
    name: 'Native Addon',
    version: '1.0.0',
    runtime: 'service',
    entry: 'plugin.mjs',
    capabilities: ['agent.tools'],
    contributions: [{ id: 'generated.native.c', version: '1', surface: 'agent', runtime: 'service' }],
    configuration: [],
    dependencies: [],
    archive: { asset: 'plugin.zip', sha256: createHash('sha256').update(badZip).digest('hex') },
    access: ['test'],
  });
  assert.throws(() => validatePluginArchive(badZip, badManifest), err => err instanceof StoreError && err.statusCode === 422 && /\.node/.test(err.message));

  // 3. Circuit breaker trip + 4. Sync stall monitor
  let clock = 0;
  const tripped: string[] = [];
  const stalls: Array<{ pluginId: string; durationMs: number; label: string }> = [];
  const breaker = new PluginCircuitBreaker({
    failureThreshold: 3,
    stallThresholdMs: 500,
    now: () => clock,
    onTrip: pluginId => { tripped.push(pluginId); },
    onStall: (pluginId, durationMs, label) => { stalls.push({ pluginId, durationMs, label }); },
  });

  await breaker.run('slow.plugin', 'route:GET:/slow', () => {
    clock += 650;
    return 'ok';
  });
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0]?.pluginId, 'slow.plugin');
  assert.equal(stalls[0]?.durationMs, 650);

  for (let i = 0; i < 3; i++) {
    await assert.rejects(breaker.run('flaky.plugin', 'route:POST:/fail', async () => { throw new Error('boom'); }), /boom/);
  }
  assert.deepEqual(tripped, ['flaky.plugin']);
  assert.equal(breaker.isTripped('flaky.plugin'), true);
  await assert.rejects(
    breaker.run('flaky.plugin', 'route:POST:/fail', async () => 'recovered'),
    err => err instanceof StoreError && err.statusCode === 503,
  );
  breaker.reset('flaky.plugin');
  assert.equal(await breaker.run('flaky.plugin', 'route:POST:/fail', async () => 'recovered'), 'recovered');
  assert.ok(randomUUID());
});
