import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  createAgent,
  AgentProviderError,
  startEphemeralMcpToolBridge,
  validateCliRuntimeDriver,
} from '../dist/index.js';
import {createHttpConversation} from '../dist/models/http-runner.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function openAiToolTurn(calls) {
  return new Response(
    JSON.stringify({
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: calls.map((c, idx) => ({
            id: c.id ?? `call_${idx}`,
            type: 'function',
            function: {name: c.name, arguments: JSON.stringify(c.args ?? {})},
          })),
        },
      }],
      usage: {prompt_tokens: 100, completion_tokens: 20},
    }),
    {status: 200, headers: {'content-type': 'application/json'}},
  );
}

function openAiTextTurn(text, usage = {prompt_tokens: 100, completion_tokens: 20}) {
  return new Response(
    JSON.stringify({
      choices: [{finish_reason: 'stop', message: {role: 'assistant', content: text}}],
      usage,
    }),
    {status: 200, headers: {'content-type': 'application/json'}},
  );
}

test('http-runner executes parallel read-only tool calls concurrently, preserves order, and serializes stateful tools', async () => {
  let turn = 0;
  let active = 0;
  let maxConcurrent = 0;
  const startedOrder = [];
  const bodies = [];
  const overlapWithSerial = [];

  const conv = createHttpConversation({
    protocol: 'openai-completions',
    model: 'fixture',
    apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:9999/v1',
    systemPrompt: 'System',
    tools: [
      {name: 'search_context', description: 'search', inputSchema: {type: 'object'}, version: '1', fingerprint: 'a'},
      {name: 'timeline', description: 'timeline', inputSchema: {type: 'object'}, version: '1', fingerprint: 'b'},
      {name: 'overview', description: 'overview', inputSchema: {type: 'object'}, version: '1', fingerprint: 'c'},
      {name: 'read_image', description: 'image', inputSchema: {type: 'object'}, version: '1', fingerprint: 'd'},
    ],
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      if (turn++ === 0) {
        return openAiToolTurn([
          {id: 'c1', name: 'search_context', args: {delay: 60}},
          {id: 'c2', name: 'timeline', args: {delay: 20}},
          {id: 'c3', name: 'overview', args: {delay: 40}},
          {id: 'c4', name: 'read_image', args: {delay: 25}},
          {id: 'c5', name: 'search_context', args: {delay: 20}},
        ]);
      }
      return openAiTextTurn('all done');
    },
    executeTool: async (call) => {
      active++;
      if (call.name === 'read_image') overlapWithSerial.push(active);
      else maxConcurrent = Math.max(maxConcurrent, active);
      startedOrder.push(call.callId);
      await sleep(Number(call.arguments.delay ?? 20));
      active--;
      return {text: JSON.stringify({callId: call.callId, tool: call.name})};
    },
  });

  const outcome = await conv.run('Run tools', new AbortController().signal);
  assert.equal(outcome.terminal.kind, 'completed');
  assert.equal(outcome.candidate.text, 'all done');
  assert.equal(maxConcurrent, 3, 'first three read-only calls should execute concurrently');
  assert.deepEqual(overlapWithSerial, [1], 'read_image must run exclusively with no concurrent siblings');

  const toolMessages = bodies[1].messages.filter(m => m.role === 'tool');
  assert.deepEqual(
    toolMessages.map(m => m.tool_call_id),
    ['c1', 'c2', 'c3', 'c4', 'c5'],
    'tool results must be returned in exact model call order despite different completion speeds',
  );
});

test('full createAgent runs parallel read-only context tools concurrently and merges all staged receipts cleanly', async () => {
  const recA = {id: '11111111-1111-4111-8111-111111111111', capturedAt: '2026-09-15T00:00:00Z', appName: 'AppA', deviceId: 'dev1', sourceType: 'note', ocrText: 'Alpha evidence body'};
  const recB = {id: '22222222-2222-4222-8222-222222222222', capturedAt: '2026-09-15T01:00:00Z', appName: 'AppB', deviceId: 'dev1', sourceType: 'note', ocrText: 'Beta evidence body'};
  let inFlight = 0;
  let peakInFlight = 0;
  const enter = async fn => {
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    await sleep(50);
    try { return await fn(); } finally { inFlight--; }
  };

  const reader = {
    search: ({query}) => enter(() => query === 'alpha' ? [recA] : [recB]),
    timeline: () => enter(() => ({items: [recA, recB], nextCursor: null})),
    evidence: async ({ids}) => [recA, recB].filter(r => ids.includes(r.id)),
    activity: async () => ({}),
    devices: async () => [],
  };

  let step = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, {'content-type': 'application/json'});
    if (step++ === 0) {
      res.end(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {id: 'call_a', type: 'function', function: {name: 'search_context', arguments: JSON.stringify({query: 'alpha'})}},
              {id: 'call_b', type: 'function', function: {name: 'search_context', arguments: JSON.stringify({query: 'beta'})}},
              {id: 'call_t', type: 'function', function: {name: 'timeline', arguments: JSON.stringify({})}},
            ],
          },
        }],
      }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: JSON.stringify({
            answer: `Found Alpha [${recA.id}] and Beta [${recB.id}].`,
            citationIds: [recA.id, recB.id],
          }),
        },
      }],
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const agent = createAgent({
    reader,
    protocol: 'openai-completions',
    model: 'fixture',
    apiKey: 'synthetic-key',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
  });
  try {
    const answer = await agent.query({question: 'Summarize alpha and beta'});
    assert.ok(peakInFlight >= 2, `expected parallel staged context reads, got peak=${peakInFlight}`);
    assert.deepEqual(new Set(answer.citations.map(c => c.id)), new Set([recA.id, recB.id]));
    assert.equal(answer.trace.length, 3);
  } finally {
    await agent.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('http-runner retries transient mid-run 503/429 and network errors in-place while preserving turn 1 and honoring long Retry-After', async () => {
  let fetchCount = 0;
  let authCount = 0;
  let toolExecutions = 0;

  const conv = createHttpConversation({
    protocol: 'openai-completions',
    model: 'fixture',
    apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:9999/v1',
    systemPrompt: 'System',
    tools: [{name: 'search_context', description: 'search', inputSchema: {type: 'object'}, version: '1', fingerprint: 'a'}],
    maxTurnRetries: 2,
    retryBaseDelayMs: 10,
    authorizeRequest: () => { authCount++; },
    fetchImpl: async () => {
      fetchCount++;
      if (fetchCount === 1) return openAiToolTurn([{id: 'c1', name: 'search_context', args: {query: 'q'}}]);
      if (fetchCount === 2) return new Response('unavailable', {status: 503});
      if (fetchCount === 3) throw new TypeError('ECONNRESET');
      return openAiTextTurn('recovered after retries');
    },
    executeTool: async () => {
      toolExecutions++;
      return {text: '{"ok":true}'};
    },
  });

  const outcome = await conv.run('Test recovery', new AbortController().signal);
  assert.equal(outcome.terminal.kind, 'completed');
  assert.equal(outcome.candidate.text, 'recovered after retries');
  assert.equal(toolExecutions, 1, 'turn 1 tool execution must not be lost or repeated');
  assert.equal(fetchCount, 4, 'turn 1 (1) + turn 2 (503 -> network -> 200)');
  assert.equal(authCount, 4, 'authorizeRequest must be re-checked before every retry');

  // Long Retry-After (> 5000ms) must propagate immediately without inline retry.
  let longCalls = 0;
  const longConv = createHttpConversation({
    protocol: 'openai-completions',
    model: 'fixture',
    apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:9999/v1',
    systemPrompt: 'System',
    tools: [],
    maxTurnRetries: 2,
    retryBaseDelayMs: 10,
    fetchImpl: async () => {
      longCalls++;
      return new Response('slow down', {status: 429, headers: {'retry-after': '13'}});
    },
    executeTool: async () => ({text: '{}'}),
  });
  await assert.rejects(
    longConv.run('Rate limited', new AbortController().signal),
    error => error instanceof AgentProviderError && error.details.code === 'rate_limited' && error.details.retryAfterMs === 13000,
  );
  assert.equal(longCalls, 1);
});

test('http-runner attaches Anthropic prompt caching breakpoints without mutating DeepSeek or stored messages', async () => {
  const anthropicBodies = [];
  let turn = 0;
  const conv = createHttpConversation({
    protocol: 'anthropic-messages',
    model: 'claude-sonnet-4-5',
    apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:9999',
    systemPrompt: 'Stable system instructions',
    tools: [
      {name: 'search_context', description: 'search', inputSchema: {type: 'object'}, version: '1', fingerprint: 'a'},
      {name: 'timeline', description: 'timeline', inputSchema: {type: 'object'}, version: '1', fingerprint: 'b'},
    ],
    fetchImpl: async (_url, init) => {
      anthropicBodies.push(JSON.parse(init.body));
      const idx = turn++;
      if (idx < 2) {
        return new Response(
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [{type: 'tool_use', id: `tu_${idx}`, name: 'search_context', input: {q: idx}}],
            usage: {input_tokens: 400, output_tokens: 30, cache_read_input_tokens: idx > 0 ? 300 : 0},
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }
      return new Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{type: 'text', text: 'cached final'}],
          usage: {input_tokens: 500, output_tokens: 20, cache_read_input_tokens: 400},
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    },
    executeTool: async call => ({text: JSON.stringify({id: call.callId})}),
  });

  const outcome = await conv.run('Multi-turn caching check', new AbortController().signal);
  assert.equal(outcome.terminal.kind, 'completed');
  assert.equal(anthropicBodies.length, 3);

  // Turn 1: system & last tool carry cache_control; first user message unchanged.
  assert.deepEqual(anthropicBodies[0].system, [{type: 'text', text: 'Stable system instructions', cache_control: {type: 'ephemeral'}}]);
  assert.equal(anthropicBodies[0].tools[0].cache_control, undefined);
  assert.deepEqual(anthropicBodies[0].tools[1].cache_control, {type: 'ephemeral'});
  assert.equal(typeof anthropicBodies[0].messages[0].content, 'string');

  // Turn 3 (3 user messages at indices 0, 2, 4): index 0 has NO stale cache_control, indices 2 and 4 DO.
  const turn3 = anthropicBodies[2];
  assert.equal(typeof turn3.messages[0].content, 'string', 'stored user message 0 must not carry stale cache_control');
  assert.deepEqual(turn3.messages[2].content.at(-1).cache_control, {type: 'ephemeral'});
  assert.deepEqual(turn3.messages[4].content.at(-1).cache_control, {type: 'ephemeral'});

  // DeepSeek protocol keeps plain string system and plain tools.
  const deepseekBodies = [];
  const dsConv = createHttpConversation({
    protocol: 'deepseek',
    model: 'deepseek-chat',
    apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:9999',
    systemPrompt: 'Plain system',
    tools: [{name: 'search_context', description: 'search', inputSchema: {type: 'object'}, version: '1', fingerprint: 'a'}],
    fetchImpl: async (_url, init) => {
      deepseekBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({stop_reason: 'end_turn', content: [{type: 'text', text: 'ok'}]}),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    },
    executeTool: async () => ({text: '{}'}),
  });
  await dsConv.run('Hello', new AbortController().signal);
  assert.equal(deepseekBodies[0].system, 'Plain system');
  assert.equal(deepseekBodies[0].tools[0].cache_control, undefined);
});

test('http-runner calibrates token factor from real usage, proactively compacts old bulky tool results, and restores context headroom', async () => {
  const bodies = [];
  const headrooms = [];
  let turn = 0;

  const bulkyPayload1 = JSON.stringify({data: '中文上下文数据测试内容。'.repeat(500)});
  const bulkyPayload2 = JSON.stringify({data: '第二轮大体积检索数据。'.repeat(500)});
  const freshPayload3 = JSON.stringify({data: '最新一轮未发送工具数据。'.repeat(500)});

  const conv = createHttpConversation({
    protocol: 'openai-completions',
    model: 'fixture',
    apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:9999/v1',
    contextWindow: 14_000,
    maxTokens: 1_000,
    systemPrompt: 'System instructions '.repeat(40),
    tools: [{name: 'search_context', description: 'search', inputSchema: {type: 'object'}, version: '1', fingerprint: 'a'}],
    proactiveCompactionMinChars: 2_000,
    onContextHeadroom: remaining => headrooms.push(remaining),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const idx = turn++;
      // Report plausible real usage (~0.62x of conservative Chinese estimate on turns 1+).
      if (idx === 0) return openAiToolTurn([{id: 'c1', name: 'search_context', args: {step: 1}}]);
      if (idx === 1) {
        return new Response(
          JSON.stringify({
            choices: [{finish_reason: 'tool_calls', message: {role: 'assistant', content: null, tool_calls: [{id: 'c2', type: 'function', function: {name: 'search_context', arguments: '{"step":2}'}}]}}],
            usage: {prompt_tokens: 5500, completion_tokens: 40},
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }
      if (idx === 2) {
        return new Response(
          JSON.stringify({
            choices: [{finish_reason: 'tool_calls', message: {role: 'assistant', content: null, tool_calls: [{id: 'c3', type: 'function', function: {name: 'search_context', arguments: '{"step":3}'}}]}}],
            usage: {prompt_tokens: 10500, completion_tokens: 40},
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }
      return openAiTextTurn('compacted ok', {prompt_tokens: 7000, completion_tokens: 30});
    },
    executeTool: async call => {
      if (call.arguments.step === 1) return {text: bulkyPayload1};
      if (call.arguments.step === 2) return {text: bulkyPayload2};
      return {text: freshPayload3};
    },
  });

  const outcome = await conv.run('Analyze Chinese archive', new AbortController().signal);
  assert.equal(outcome.terminal.kind, 'completed');
  assert.equal(bodies.length, 4);

  // Calibration factor moved below 1.0 toward real Chinese token ratio.
  const factor = conv.getCalibrationFactor();
  assert.ok(factor < 0.95 && factor >= 0.45, `expected calibrated factor in [0.45, 0.95), got ${factor}`);

  // Turn 4 (after turns 2+3 delivered bulkyPayload1 + bulkyPayload2, plus unsent freshPayload3):
  // older delivered bulky results were proactively compacted while unsent freshPayload3 stayed intact!
  const turn4Tools = bodies[3].messages.filter(m => m.role === 'tool');
  assert.match(turn4Tools[0].content, /Previously delivered tool result omitted/, 'oldest delivered bulky tool result should be compacted proactively');
  assert.match(turn4Tools[1].content, /Previously delivered tool result omitted/, 'second delivered bulky tool result should also be compacted proactively');
  assert.equal(turn4Tools[2].content, freshPayload3, 'newest unsent tool result must never be compacted');

  // Headroom jumped back up immediately after proactive compaction freed bulkyPayload1.
  assert.ok(headrooms.length >= 4);
  assert.ok(headrooms[2] > headrooms[1], `expected headroom to recover right after compaction: ${JSON.stringify(headrooms)}`);
  assert.ok(headrooms.at(-1) > 0, `expected positive headroom after second compaction: ${JSON.stringify(headrooms)}`);
});

test('CLI MCP bridge supports direct HTTP transport config without stdio relay and driver validation checks mcpTransport', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mote-mcp-http-'));
  t.after(() => rm(dir, {recursive: true, force: true}));

  const calls = [];
  const bridge = await startEphemeralMcpToolBridge({
    definitions: [{name: 'search_context', description: 'search', inputSchema: {type: 'object'}, version: '1', fingerprint: 'fp'}],
    invoke: async (name, args, _callId, send) => {
      calls.push({name, args});
      await send({text: JSON.stringify({hits: 2})});
    },
  });
  t.after(() => bridge.close());

  const httpConfigPath = await bridge.writeMcpConfig(dir, 'mcp-http.json', 'http');
  const httpConfig = JSON.parse(await readFile(httpConfigPath, 'utf8'));
  const entry = httpConfig.mcpServers.mote;
  assert.equal(entry.type, 'http');
  assert.equal(entry.url, bridge.url);
  assert.equal(entry.headers.Authorization, `Bearer ${bridge.token}`);
  assert.equal(entry.command, undefined, 'HTTP transport must not spawn stdio relay');

  // Call the bridge directly using only the config URL + headers.
  const initRes = await fetch(entry.url, {
    method: 'POST',
    headers: {'content-type': 'application/json', ...entry.headers},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2024-11-05'}}),
  });
  assert.equal(initRes.status, 200);
  const callRes = await fetch(entry.url, {
    method: 'POST',
    headers: {'content-type': 'application/json', ...entry.headers},
    body: JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'search_context', arguments: {query: 'direct'}}}),
  });
  assert.equal(callRes.status, 200);
  const rpcResult = await callRes.json();
  assert.equal(rpcResult.result.content[0].text, '{"hits":2}');
  assert.deepEqual(calls, [{name: 'search_context', args: {query: 'direct'}}]);

  // Driver validator accepts 'http' / 'stdio' and rejects unknown transport.
  const baseDriver = {
    apiVersion: 1,
    id: 'test.cli.driver',
    name: 'Test CLI',
    description: 'Test CLI driver',
    capabilities: {tools: true, images: false, importWorkspace: false, mcpTransport: 'http'},
    probe: async () => ({ok: true}),
    buildInvocation: () => ({command: 'echo', args: []}),
  };
  assert.equal(validateCliRuntimeDriver(baseDriver).capabilities.mcpTransport, 'http');
  assert.throws(
    () => validateCliRuntimeDriver({...baseDriver, capabilities: {...baseDriver.capabilities, mcpTransport: 'websocket'}}),
    /mcpTransport/,
  );
});

const overflowPrompt = JSON.stringify({
  taskId: 'generated', request: 'Retain the current question',
  conversation: {turns: [{question: 'prior', answer: 'older content '.repeat(1200)}]},
});
const anthropicStop = 'model_context_window_exceeded';
const overflowResponses = [
  ['anthropic-messages', '400 prompt too long', () => Response.json({error: {type: 'invalid_request_error', message: 'prompt is too long: 12345 tokens'}}, {status: 400})],
  ['anthropic-messages', 'stop reason', () => Response.json({content: [{type: 'text', text: 'incomplete'}], stop_reason: anthropicStop})],
  ['anthropic-messages', 'streamed stop reason', () => new Response([
    {type: 'content_block_start', index: 0, content_block: {type: 'text', text: ''}},
    {type: 'content_block_delta', index: 0, delta: {type: 'text_delta', text: 'incomplete'}},
    {type: 'message_delta', delta: {stop_reason: anthropicStop}},
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {headers: {'content-type': 'text/event-stream'}})],
  ['openai-completions', '400 message only', () => Response.json({error: {message: 'This model’s maximum context length is 8192 tokens'}}, {status: 400})],
  ['openai-completions', '422 plain text', () => new Response('context window exceeded', {status: 422})],
];
for (const [protocol, name, overflow] of overflowResponses) {
  test(protocol + ' reduces history and reauthorizes once on ' + name, async () => {
    const bodies = [], deltas = [];
    let authorizations = 0;
    const conv = createHttpConversation({
      protocol, model: 'fixture', apiKey: 'generated', systemPrompt: 'System', tools: [],
      authorizeRequest: async () => { authorizations++; },
      onTextDelta: delta => deltas.push(delta), onTextReset: () => deltas.push('reset'),
      fetchImpl: async (_url, init) => {
        bodies.push(init.body);
        if (bodies.length === 1) return overflow();
        return protocol === 'anthropic-messages'
          ? Response.json({content: [{type: 'text', text: 'complete'}], stop_reason: 'end_turn'})
          : openAiTextTurn('complete');
      },
    });
    const result = await conv.run(overflowPrompt, new AbortController().signal);
    assert.equal(result.candidate.text, 'complete');
    assert.equal(bodies.length, 2);
    assert.equal(authorizations, 2);
    assert.ok(bodies[1].length < bodies[0].length);
    assert.match(bodies[1], /Retain the current question/);
    assert.doesNotMatch(bodies[1], /older content/);
    if (name === 'streamed stop reason') assert.deepEqual(deltas.slice(0, 2), ['incomplete', 'reset']);
  });
}

test('HTTP preserves only typed overflow details after one failed recovery and leaves ordinary 400 errors alone', async () => {
  for (const overflow of [true, false]) {
    let attempts = 0;
    const conv = createHttpConversation({
      protocol: 'openai-completions', model: 'fixture', apiKey: 'generated', systemPrompt: 'System', tools: [], taskKind: 'memory',
      fetchImpl: async () => {
        attempts++;
        const message = (overflow ? 'Too many tokens' : 'Invalid tool name') + ' private generated content';
        return Response.json({error: {message}}, {status: 400, headers: {'x-request-id': 'generated-trace'}});
      },
    });
    await assert.rejects(conv.run(overflowPrompt, new AbortController().signal), error => {
      assert.ok(error instanceof AgentProviderError);
      assert.equal(error.diagnostic.code, overflow ? 'context_length_exceeded' : undefined);
      assert.equal(error.diagnostic.httpStatus, 400);
      assert.equal(error.diagnostic.upstreamRequestId, 'generated-trace');
      assert.doesNotMatch(error.message + JSON.stringify(error.diagnostic), /private generated/);
      return true;
    });
    assert.equal(attempts, overflow ? 2 : 1);
  }
});

test('a 65,536 token output ceiling uses the chat reserve for 80% and 55% compaction', async () => {
  const bodies = [];
  const conv = createHttpConversation({
    protocol: 'openai-completions', model: 'fixture', apiKey: 'generated', contextWindow: 100000, maxTokens: 65536,
    systemPrompt: 'System', tools: [{name: 'search_context', description: 'search', inputSchema: {type: 'object'}}],
    fetchImpl: async (_url, init) => {
      bodies.push(init.body);
      const step = bodies.length;
      return step <= 3 ? openAiToolTurn([{id: 'read-' + step, name: 'search_context', args: {step}}]) : openAiTextTurn('done');
    },
    executeTool: async call => ({text: 'result-' + call.arguments.step + '-' + 'x'.repeat(55000)}),
  });
  await conv.run('Run tools', new AbortController().signal);
  assert.equal(bodies.length, 4);
  assert.match(bodies[2], /result-1-/);
  assert.match(bodies[2], /result-2-/);
  assert.doesNotMatch(bodies[3], /result-[12]-/);
  assert.match(bodies[3], /result-3-/);
  assert.match(bodies[3], /Previously delivered tool result omitted/);
});
