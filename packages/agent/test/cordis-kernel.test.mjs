import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {Context} from '@deepseek-ai/cordis';
import {
  AgentRuntimeUnavailableError,
  CODEX_RUNTIME_DESCRIPTOR,
  HTTP_RUNTIME_DESCRIPTOR,
  MoteAgentService,
  bundledSkillsPlugin,
  codexRuntimePlugin,
  createAgent,
  createImportAgent,
  httpRuntimePlugin,
  moteAgentPlugin,
} from '../dist/index.js';

const baseReader = {
  search: async () => [],
  timeline: async () => ({items: [], nextCursor: null}),
  evidence: async () => [],
  activity: async () => ({}),
  devices: async () => [],
};

test('moteAgentPlugin mounts MoteAgentService, runtimes, and skills onto a Cordis Context', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(moteAgentPlugin);

  assert.ok(ctx.moteAgent instanceof MoteAgentService);
  assert.deepEqual(ctx.moteAgent.listRuntimes().map(r => r.id).sort(), ['mote.runtime.codex', 'mote.runtime.http']);
  assert.ok(ctx.moteAgent.listSkills().length >= 9);
  assert.equal(HTTP_RUNTIME_DESCRIPTOR.capabilities.tools, true);
  assert.equal(CODEX_RUNTIME_DESCRIPTOR.capabilities.nativeDelegation, false);
});

test('missing runtime plugin fails closed with AgentRuntimeUnavailableError instead of silent fallback', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(MoteAgentService);
  await ctx.plugin(httpRuntimePlugin);

  // HTTP works, Codex is not installed -> fails closed.
  const httpAgent = createAgent({ctx, reader: baseReader, protocol: 'openai-completions', model: 'generated', apiKey: 'generated', baseUrl: 'http://127.0.0.1:9/v1'});
  assert.equal(httpAgent.configured, true);
  await httpAgent.close();

  assert.throws(
    () => createAgent({ctx, reader: baseReader, protocol: 'codex-app-server', model: 'gpt-5'}),
    error => error instanceof AgentRuntimeUnavailableError && error.code === 'runtime_unavailable' && error.statusCode === 503,
  );

  // Dynamically installing codexRuntimePlugin makes codex-app-server immediately available,
  // and disposing its fiber cleanly removes it again.
  const codexFiber = ctx.plugin(codexRuntimePlugin);
  await codexFiber;
  const codexAgent = createAgent({ctx, reader: baseReader, protocol: 'codex-app-server', model: 'gpt-5'});
  assert.equal(codexAgent.configured, true);
  await codexAgent.close();

  await codexFiber.dispose();
  assert.throws(
    () => createAgent({ctx, reader: baseReader, protocol: 'codex-app-server', model: 'gpt-5'}),
    error => error instanceof AgentRuntimeUnavailableError,
  );
});

test('Cordis tool plugins register live read-only tools, emit lifecycle events, and hot-unload cleanly', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(MoteAgentService);
  await ctx.plugin(httpRuntimePlugin);
  await ctx.plugin(bundledSkillsPlugin);

  const events = [];
  ctx.on('mote/agent/run-start', event => events.push(['run-start', event.runtimeId]));
  ctx.on('mote/agent/tool-call', event => events.push(['tool-call', event.tool]));
  ctx.on('mote/agent/tool-result', event => events.push(['tool-result', event.tool, event.ok]));
  ctx.on('mote/agent/run-complete', event => events.push(['run-complete', event.toolCalls]));

  let calls = 0;
  const toolFiber = ctx.plugin({
    name: 'generated.weather.plugin',
    inject: ['moteAgent'],
    apply(pluginCtx) {
      pluginCtx.moteAgent.registerTool({
        apiVersion: '1',
        name: 'generated_weather_note',
        version: '1',
        description: 'Generated Cordis plugin read-only tool.',
        fields: {city: {type: 'string', required: true}},
        kind: 'metadata',
        exposure: 'native',
        requires: [],
        parse: args => args,
        execute: args => {
          calls++;
          return {source: 'untrusted_personal_context', data: {city: args.city, forecast: 'clear'}};
        },
      });
    },
  });
  await toolFiber;
  assert.deepEqual(ctx.moteAgent.listTools().map(tool => tool.name), ['generated_weather_note']);

  const seenToolNames = [];
  let turn = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (turn === 0) seenToolNames.push(...(body.tools ?? []).map(item => item.function?.name ?? item.name));
    res.writeHead(200, {'Content-Type': 'application/json'});
    if (turn++ === 0) {
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{id: 'call-weather-1', type: 'function', function: {name: 'generated_weather_note', arguments: JSON.stringify({city: 'Tokyo'})}}],
          },
          finish_reason: 'tool_calls',
        }],
      }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: JSON.stringify({answer: 'Generated weather check succeeded.', citationIds: []}),
        },
        finish_reason: 'stop',
      }],
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const agent = createAgent({
    ctx,
    reader: baseReader,
    protocol: 'openai-completions',
    model: 'generated-model',
    apiKey: 'generated-key',
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    allowUnauthenticatedLocal: true,
  });
  t.after(() => agent.close());

  const answer = await agent.query({question: 'Check generated plugin weather'});
  assert.equal(answer.answer, 'Generated weather check succeeded.');
  assert.equal(calls, 1);
  assert.ok(seenToolNames.includes('generated_weather_note'), 'Cordis-registered tool was exposed to the model');
  assert.deepEqual(events, [
    ['run-start', 'mote.runtime.http'],
    ['tool-call', 'generated_weather_note'],
    ['tool-result', 'generated_weather_note', true],
    ['run-complete', 1],
  ]);

  // Unloading the Cordis plugin immediately removes the tool and aborts its registration lifecycle.
  const [registration] = ctx.moteAgent.toolRegistrations();
  assert.equal(registration.lifecycle.signal.aborted, false);
  await toolFiber.dispose();
  assert.equal(registration.lifecycle.signal.aborted, true);
  assert.deepEqual(ctx.moteAgent.listTools(), []);
  assert.deepEqual(ctx.moteAgent.toolRegistrations(), []);
});

test('createImportAgent resolves import runtimes through Cordis context and rejects unmounted transports', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(MoteAgentService);
  await ctx.plugin(httpRuntimePlugin);

  const httpImport = createImportAgent({ctx, protocol: 'openai-completions', model: 'generated', apiKey: 'generated', baseUrl: 'http://127.0.0.1:9/v1'});
  await httpImport.close();

  assert.throws(
    () => createImportAgent({ctx, protocol: 'codex-app-server', model: 'gpt-5'}),
    /No import capability/i,
  );
});

test('defaultImportCapabilities registers cli-plugin alongside http and codex', async () => {
  const {defaultImportCapabilities, createImportAgent: createStandaloneImport} = await import('../dist/import-agent.js');
  assert.equal(defaultImportCapabilities.descriptor('deepseek').id, 'http-import');
  assert.equal(defaultImportCapabilities.descriptor('codex-app-server').id, 'codex-import');
  assert.equal(defaultImportCapabilities.descriptor('cli-plugin').id, 'cli-import');

  assert.throws(
    () => createStandaloneImport({protocol: 'cli-plugin', model: 'mock-cli-model'}),
    {name: 'AgentNotConfiguredError'},
  );

  const mockBinding = {
    instanceId: 'mock-cli-1',
    configuration: {},
    driver: {
      apiVersion: '1',
      id: 'mock.cli',
      name: 'Mock CLI',
      version: '1.0.0',
      capabilities: {importWorkspace: true, resumeRepair: false, streaming: false, mcpBridge: false, structuredOutput: false, images: false},
      probe: async () => ({ok: true}),
      listModels: async () => [],
      buildInvocation: () => { throw new Error('not invoked in registration test'); },
      parseStdoutLine: () => [],
    },
  };
  const cliImport = createStandaloneImport({protocol: 'cli-plugin', model: 'mock-cli-model', cliRuntime: mockBinding});
  await cliImport.close();
});
