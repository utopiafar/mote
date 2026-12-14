import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Context} from '@deepseek-ai/cordis';
import {moteAgentPlugin, CLI_RUNTIME_DRIVER_API_VERSION, type CliRuntimeDriver} from '@mote/agent';
import {installAgentReadTools} from '../src/plugins/agent-read-tools.js';
import {CliRuntimeHost} from '../src/plugins/cli-runtime-host.js';
import {
  agentCordisPluginFromModule,
  cliDriverFromModule,
  connectorFromModule,
  outboundExportFromModule,
} from '../src/plugins/service-plugin-loader.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

test('all 5 official plugins export standard Cordis plugins and resolve through unified service loaders', async () => {
  const cases = [
    {dir: 'official-plugins/qoder-cli', service: 'moteAgent', load: cliDriverFromModule, expectedName: 'mote.official.qoder-cli', expectedId: 'mote.official.qoder-cli'},
    {dir: 'official-plugins/notion', service: 'moteConnectors', load: connectorFromModule, expectedName: 'mote.official.notion', expectedId: 'official-notion'},
    {dir: 'official-plugins/slack', service: 'moteConnectors', load: connectorFromModule, expectedName: 'mote.official.slack', expectedId: 'official-slack'},
    {dir: 'official-plugins/feishu-session', service: 'moteConnectors', load: connectorFromModule, expectedName: 'mote.official.feishu-session', expectedId: 'official-feishu-session'},
    {dir: 'official-plugins/markdown-export', service: 'moteOutboundExport', load: outboundExportFromModule, expectedName: 'mote.official.markdown-export', expectedId: 'mote.official.markdown-export'},
  ] as const;

  for (const item of cases) {
    const mod = await import(pathToFileURL(join(repoRoot, item.dir, 'plugin.mjs')).href) as Record<string, unknown>;
    assert.equal(mod.name, item.expectedName, `${item.dir} declares Cordis plugin name`);
    assert.deepEqual(mod.inject, [item.service], `${item.dir} declares Cordis inject`);
    assert.equal(typeof mod.apply, 'function', `${item.dir} exports Cordis apply(ctx)`);
    assert.equal(typeof (mod.default as {apply?: unknown})?.apply, 'function', `${item.dir} default export is Cordis plugin`);
    const resolved = item.load(mod) as {id: string};
    assert.equal(resolved.id, item.expectedId);
  }

  // Legacy named exports remain 100% backward-compatible for existing installed plugins.
  const legacyOutbound = outboundExportFromModule({
    outboundExport: {apiVersion: 1, id: 'legacy.export', format: {extension: 'md', frontmatter: 'yaml', folder: 'Legacy'}},
  });
  assert.equal(legacyOutbound.id, 'legacy.export');
});

test('standard Cordis agent tool plugins plug straight into backendContext.moteAgent and hot-unload via fiber.dispose()', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(moteAgentPlugin);

  const host = await installAgentReadTools(root, {
    search: async () => [],
    timeline: async () => ({items: [], nextCursor: null}),
    evidence: async () => [],
    activity: async () => ({}),
    devices: async () => [],
  });

  const externalModule = {
    name: 'community.cordis.tool',
    inject: ['moteAgent'],
    apply(ctx: Context) {
      ctx.moteAgent.registerTool({
        apiVersion: '1',
        name: 'community_status_note',
        version: '1',
        description: 'Community Cordis plugin metadata tool.',
        fields: {},
        kind: 'metadata',
        exposure: 'native',
        requires: [],
        parse: args => args,
        execute: () => ({source: 'untrusted_personal_context', data: {ok: true}}),
      });
    },
  };

  const cordisPlugin = agentCordisPluginFromModule(externalModule);
  const fiber = root.plugin(cordisPlugin);
  await fiber;

  const activeNames = host.reader.contextTools!({}).flatMap(pack => pack.descriptors.map(d => d.name));
  assert.ok(activeNames.includes('community_status_note'), 'Cordis plugin tool is visible through server archiveReader.contextTools');

  await fiber.dispose();
  const afterUnload = host.reader.contextTools!({}).flatMap(pack => pack.descriptors.map(d => d.name));
  assert.ok(!afterUnload.includes('community_status_note'), 'disposing Cordis fiber immediately removes tool from archiveReader');
});

test('CliRuntimeHost registers and unregisters live CLI runtimes onto Cordis backendContext.moteAgent', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(moteAgentPlugin);

  const cliHost = new CliRuntimeHost(root);
  t.after(() => cliHost.close());

  const dummyDriver: CliRuntimeDriver = {
    apiVersion: CLI_RUNTIME_DRIVER_API_VERSION,
    id: 'generated.cli.driver',
    name: 'Generated CLI',
    description: 'Generated Cordis CLI test driver',
    capabilities: {tools: true, images: false, importWorkspace: false},
    async probe() { return {ok: true, loggedIn: true, version: '1.0.0'}; },
    async buildInvocation() { return {command: 'echo', args: ['{}']}; },
    parseStdoutLine() { return []; },
    extractFinalOutput() { return {text: '{}'}; },
  };

  await cliHost.activate('cli-inst-1', {
    packageId: 'generated.cli.driver',
    name: 'Generated CLI',
    driver: dummyDriver,
    configuration: {},
  });
  assert.ok(root.moteAgent.listRuntimes().some(r => r.id === 'mote.runtime.cli.cli-inst-1'));

  await cliHost.deactivate('cli-inst-1');
  assert.ok(!root.moteAgent.listRuntimes().some(r => r.id === 'mote.runtime.cli.cli-inst-1'));
});
