import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {ConnectorHost} from '../src/connectors/registry.js';

const externalManifest = {
  apiVersion: 1 as const,
  id: 'example-external-source',
  statusKey: 'example-external-source',
  sourceKinds: [{
    kind: 'example.external-source',
    capabilities: { lifecycle: 'external-push' as const, discovery: 'explicit-selection' as const, listening: 'none' as const, readOriginal: 'none' as const, synchronization: 'push-only' as const, externalWrite: false },
  }],
  create(ctx: any) {
    if (!ctx.state) throw Error('The Central host did not provide instance state');
    let launches = 0;
    return {
      async init() {
        const current = await ctx.state.get('launches');
        launches = (typeof current?.value === 'number' ? current.value : 0) + 1;
        if (current) await ctx.state.compareAndSet('launches', current.revision, launches);
        else await ctx.state.compareAndSet('launches', null, launches);
      },
      status() { return { ready: true, source: 'example-external-source', launches }; },
      configure(host: any) {
        host.ownerRoute({ method: 'GET', path: '/api/connectors/example-external-source/status', handler: () => ({ ready: true, source: 'example-external-source', launches }) });
      },
    };
  },
};
const token = 'generated-state-owner-token';
const headers = {authorization: `Bearer ${token}`};

function config(dataDir: string): ConfigurationPlatformOptions {
  return {path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'},connectors:{
      directory: join(dataDir, 'connectors'),
      mcpEnabled: false, mcpReadToken: '', mcpWriteEnabled: false, mcpWriteToken: '', mcpWriteSourceIds: [],
      googleClientId: '', googleClientSecret: '', googleRedirectUri: '', syncIntervalMs: 900_000, allowLocalMcp: false,
    }}};
}

test('the external sample reads and writes host-bound state across restart and disable', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-external-plugin-state-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const launches = async () => {
    const node = await buildApp(config(directory), {backgroundWorker: false, connectorManifests: [externalManifest]});
    try {
      const response = await node.app.inject({url: '/api/connectors/status', headers});
      assert.equal(response.statusCode, 200, response.body);
      const status = response.json() as Record<string, {launches?: number}>;
      return {node, count: status['example-external-source']?.launches};
    } catch (error) { await node.app.close(); throw error; }
  };

  const first = await launches();
  assert.equal(first.count, 1, 'the host-bound state starts empty and records the first launch');
  try {
    await first.node.featureServices.connectors.stop('example-external-source');
    const stopped = await first.node.app.inject({url: '/api/connectors/status', headers});
    assert.equal((stopped.json() as Record<string, unknown>)['example-external-source'], undefined, 'the disabled instance exposes no status');
  } finally { await first.node.app.close(); }

  const second = await launches();
  try { assert.equal(second.count, 2, 'restart reads the state written before; disable did not clear it'); }
  finally { await second.node.app.close(); }

  const third = await launches();
  try { assert.equal(third.count, 3, 'the same instance identity continues its state across another restart'); }
  finally { await third.node.app.close(); }
});

test('a running server installs, stops and re-enables one connector without touching siblings', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-connector-hot-'));
  const node = await buildApp(config(directory), { backgroundWorker: false, connectorManifests: [externalManifest] });
  t.after(async () => { try { await node.app.close(); } finally { rmSync(directory, { recursive: true, force: true }); } });
  const connectors = node.featureServices.connectors;
  const route = '/api/connectors/generated-hot';
  const callback = `/oauth/google/callback?state=generated.${'a'.repeat(24)}&code=generated-code`;
  const manifest = {
    apiVersion: 1 as const, id: 'generated-hot-connector', statusKey: 'generated-hot',
    sourceKinds: [{ kind: 'generated.hot-source', capabilities: { lifecycle: 'external-push' as const, discovery: 'explicit-selection' as const, listening: 'none' as const, readOriginal: 'none' as const, synchronization: 'push-only' as const, externalWrite: false as const } }],
    create: () => ({
      status: () => ({ ready: true }),
      configure: (host: ConnectorHost) => {
        host.ownerRoute({ method: 'GET', path: route, handler: () => ({ hot: true }) });
        host.oauthCallback({ path: '/oauth/google/callback', statePrefix: 'generated.', complete: async () => {}, successMessage: 'Generated connected', failureMessage: 'Generated rejected' });
      },
    }),
  };
  await connectors.install(manifest);
  assert.deepEqual((await node.app.inject({ url: route, headers })).json(), { hot: true });
  assert.equal((await node.app.inject(callback)).body, 'Generated connected');
  assert.equal((await node.app.inject({ url: '/api/connectors/example-external-source/status', headers })).statusCode, 200, 'the sibling connector is unaffected by the install');

  await connectors.stop('generated-hot-connector');
  assert.equal((await node.app.inject({ url: route, headers })).statusCode, 404);
  assert.ok([400, 404].includes((await node.app.inject(callback)).statusCode), 'the callback is unavailable without the stopped activation');
  assert.equal((await node.app.inject({ url: '/api/connectors/example-external-source/status', headers })).statusCode, 200, 'the sibling connector is unaffected by the stop');

  await connectors.restart('generated-hot-connector');
  assert.deepEqual((await node.app.inject({ url: route, headers })).json(), { hot: true });
  assert.equal((await node.app.inject(callback)).body, 'Generated connected');

  await connectors.stop('example-external-source');
  assert.equal((await node.app.inject({ url: '/api/connectors/example-external-source/status', headers })).statusCode, 404);
  assert.deepEqual((await node.app.inject({ url: route, headers })).json(), { hot: true }, 'stopping a sibling leaves the hot connector serving');
});
