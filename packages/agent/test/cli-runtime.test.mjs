import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  AgentNotConfiguredError,
  AgentProviderError,
  createAgent,
  createImportAgent,
  validateCliRuntimeDriver,
} from '../dist/index.js';
import {generatedImageRead} from './image-region-fixture.mjs';

function createFakeCliScript(dir, body) {
  const file = join(dir, 'fake-cli.mjs');
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, {mode: 0o755});
  chmodSync(file, 0o755);
  return file;
}

function makeFakeDriver(scriptPath, extraCaps = {}) {
  return validateCliRuntimeDriver({
    apiVersion: 1,
    id: 'test.fake.cli',
    name: 'Fake CLI',
    description: 'Generated fake CLI runtime for automated contract tests.',
    defaultModel: 'efficient',
    capabilities: {
      tools: true,
      images: false,
      importWorkspace: true,
      resumeRepair: false,
      ...extraCaps,
    },
    async probe() {
      return {ok: true, loggedIn: true, version: '1.0.0-test'};
    },
    buildInvocation(req) {
      const args = [scriptPath, req.mode, req.model, req.cwd, req.mcp?.configPath ?? ''];
      return {command: process.execPath, args, cwd: req.cwd, stdin: req.prompt};
    },
    parseStdoutLine(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return undefined;
      const obj = JSON.parse(trimmed);
      if (obj.type === 'session') return {type: 'session', sessionId: obj.sessionId};
      if (obj.type === 'usage') return {type: 'usage', usage: obj.usage};
      if (obj.type === 'text') return {type: 'text', text: obj.text, mode: 'replace'};
      if (obj.type === 'error') return {type: 'error', code: obj.code, retryAfterMs: obj.retryAfterMs};
      return undefined;
    },
  });
}

const recordId = '7a8f56d1-45de-47b7-90bb-5e84d411c3d6';
const record = {
  id: recordId,
  capturedAt: '2026-12-01T00:00:00.000Z',
  appName: 'Generated CLI Fixture',
  ocrText: 'Synthetic fixture proving ephemeral MCP bridge evidence receipts work end to end.',
};
const reader = {
  search: async () => [record],
  timeline: async () => ({items: [record], nextCursor: null, totalCount: 1}),
  evidence: async args => (args.ids.includes(recordId) ? [record] : []),
  activity: async () => ({captures: 0}),
  devices: async () => [],
  sources: async () => [],
  sourceItems: async () => ({items: [], nextCursor: null, totalCount: 0}),
  sourceHistory: async () => [],
  memories: async () => ({items: []}),
};

test('cli-plugin runtime bridges HostToolPort through ephemeral MCP, records citations and usage, and tears down cleanly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-cli-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  const script = createFakeCliScript(dir, `
    import {spawn} from 'node:child_process';
    import {readFileSync} from 'node:fs';
    import {createInterface} from 'node:readline';

    const [, , mode, model, cwd, mcpConfigPath] = process.argv;
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const prompt = Buffer.concat(chunks).toString('utf8');
    if (!prompt.trim()) process.exit(2);

    const cfg = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
    const server = cfg.mcpServers.mote;
    const relay = spawn(server.command, server.args, {env: {...process.env, ...server.env}, stdio: 'pipe'});
    const rl = createInterface({input: relay.stdout});
    const pending = new Map();
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    });
    const rpc = (id, method, params) => new Promise(resolve => {
      pending.set(id, resolve);
      relay.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\\n');
    });

    await rpc(1, 'initialize', {protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'fake-cli', version: '1'}});
    relay.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized', params: {}}) + '\\n');
    const tools = await rpc(2, 'tools/list', {});
    if (!tools.result.tools.some(item => item.name === 'evidence')) process.exit(3);
    const searchRes = await rpc(3, 'tools/call', {name: 'search_context', arguments: {query: 'fixture'}});
    const evRes = await rpc(4, 'tools/call', {name: 'evidence', arguments: {ids: ['${recordId}']}});
    relay.stdin.end();
    await new Promise(resolve => relay.once('close', resolve));

    console.log(JSON.stringify({type: 'session', sessionId: 'sess-fake-1'}));
    console.log(JSON.stringify({type: 'usage', usage: {inputTokens: 120, outputTokens: 45, totalTokens: 165}}));
    console.log(JSON.stringify({
      type: 'text',
      text: JSON.stringify({
        answer: 'Confirmed via MCP bridge with model ' + model + ' in mode ' + mode + '.',
        citationIds: ['${recordId}'],
      }),
    }));
  `);

  const driver = makeFakeDriver(script);
  const usages = [];
  const agent = createAgent({
    reader,
    provider: 'cli-plugin',
    protocol: 'cli-plugin',
    pluginInstanceId: 'inst-fake-1',
    model: 'efficient',
    cliRuntime: {
      instanceId: 'inst-fake-1',
      packageId: 'test.fake.cli',
      driver,
      configuration: {},
    },
    agentTimeoutMs: 15_000,
  });
  t.after(() => agent.close());

  assert.equal(agent.configured, true);
  const answer = await agent.query({
    question: 'Verify MCP tool round-trip and cite the synthetic fixture record.',
    onUsage: usage => usages.push(usage),
  });

  assert.match(answer.answer, /Confirmed via MCP bridge with model efficient/);
  assert.equal(answer.citations.length, 1);
  assert.equal(answer.citations[0].id, recordId);
  assert.ok(answer.trace.some(call => call.tool === 'search_context'));
  assert.ok(answer.trace.some(call => call.tool === 'evidence'));
  assert.equal(usages.length, 1);
  assert.equal(usages[0].totalTokens, 165);
});

test('cli-plugin runtime supports stateless Host bounded output repair', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-cli-repair-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const counterFile = join(dir, 'count.txt');

  const script = createFakeCliScript(dir, `
    import {existsSync, readFileSync, writeFileSync} from 'node:fs';
    import {spawn} from 'node:child_process';
    import {createInterface} from 'node:readline';

    const mcpConfigPath = process.argv[5];
    const count = existsSync(${JSON.stringify(counterFile)}) ? Number(readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0;
    writeFileSync(${JSON.stringify(counterFile)}, String(count + 1));

    if (count === 0) {
      const cfg = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
      const server = cfg.mcpServers.mote;
      const relay = spawn(server.command, server.args, {env: {...process.env, ...server.env}, stdio: 'pipe'});
      const rl = createInterface({input: relay.stdout});
      const pending = new Map();
      rl.on('line', line => { const msg = JSON.parse(line); if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } });
      const rpc = (id, method, params) => new Promise(resolve => { pending.set(id, resolve); relay.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\\n'); });
      await rpc(1, 'initialize', {protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'fake', version: '1'}});
      await rpc(2, 'tools/call', {name: 'search_context', arguments: {query: 'fixture'}});
      await rpc(3, 'tools/call', {name: 'evidence', arguments: {ids: ['${recordId}']}});
      relay.stdin.end();
      await new Promise(resolve => relay.once('close', resolve));
      console.log(JSON.stringify({type: 'text', text: 'not valid json on first attempt'}));
    } else {
      console.log(JSON.stringify({type: 'text', text: JSON.stringify({answer: 'Repaired JSON answer.', citationIds: ['${recordId}']})}));
    }
  `);

  const agent = createAgent({
    reader,
    provider: 'cli-plugin',
    protocol: 'cli-plugin',
    pluginInstanceId: 'inst-repair',
    model: 'efficient',
    cliRuntime: {instanceId: 'inst-repair', packageId: 'test.fake.cli', driver: makeFakeDriver(script), configuration: {}},
    agentTimeoutMs: 15_000,
  });
  t.after(() => agent.close());

  const answer = await agent.query({question: 'Read the fixture and answer in JSON.'});
  assert.equal(answer.answer, 'Repaired JSON answer.');
  assert.equal(readFileSync(counterFile, 'utf8'), '2');
});

test('cli-plugin runtime maps auth_required and rate_limited driver errors cleanly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-cli-err-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  const authScript = createFakeCliScript(dir, `console.log(JSON.stringify({type: 'error', code: 'auth_required'})); process.exit(1);`);
  const authAgent = createAgent({
    reader,
    provider: 'cli-plugin',
    protocol: 'cli-plugin',
    pluginInstanceId: 'inst-auth',
    model: 'efficient',
    cliRuntime: {instanceId: 'inst-auth', packageId: 'test.fake.cli', driver: makeFakeDriver(authScript), configuration: {}},
    agentTimeoutMs: 10_000,
  });
  t.after(() => authAgent.close());
  await assert.rejects(() => authAgent.query({question: 'Check auth'}), AgentNotConfiguredError);

  const rlScript = createFakeCliScript(dir, `console.log(JSON.stringify({type: 'error', code: 'rate_limited', retryAfterMs: 45000})); process.exit(1);`);
  const rlAgent = createAgent({
    reader,
    provider: 'cli-plugin',
    protocol: 'cli-plugin',
    pluginInstanceId: 'inst-rl',
    model: 'efficient',
    cliRuntime: {instanceId: 'inst-rl', packageId: 'test.fake.cli', driver: makeFakeDriver(rlScript), configuration: {}},
    agentTimeoutMs: 10_000,
  });
  t.after(() => rlAgent.close());
  await assert.rejects(
    () => rlAgent.query({question: 'Check rate limit'}),
    error => error instanceof AgentProviderError && error.details.code === 'rate_limited' && error.details.retryAfterMs === 45_000,
  );
});

test('cli-plugin import capability runs in the private workspace without MCP archive tools', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-cli-import-'));
  const workspace = mkdtempSync(join(tmpdir(), 'mote-cli-ws-'));
  t.after(() => {
    rmSync(dir, {recursive: true, force: true});
    rmSync(workspace, {recursive: true, force: true});
  });

  const script = createFakeCliScript(dir, `
    import {writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    const [, , mode, , cwd, mcpConfigPath] = process.argv;
    if (mode !== 'import' || mcpConfigPath) process.exit(4);
    const recordsPath = join(cwd, 'records.jsonl');
    writeFileSync(recordsPath, JSON.stringify({kind: 'note', title: 'Imported', text: 'Hello'}) + '\\n');
    console.log(JSON.stringify({
      type: 'text',
      text: JSON.stringify({summary: 'Imported 1 synthetic record.', recordsPath: 'records.jsonl', warnings: [], reviewDecision: null}),
    }));
  `);

  const importer = createImportAgent({
    provider: 'cli-plugin',
    protocol: 'cli-plugin',
    pluginInstanceId: 'inst-import',
    model: 'efficient',
    cliRuntime: {instanceId: 'inst-import', packageId: 'test.fake.cli', driver: makeFakeDriver(script), configuration: {}},
    agentTimeoutMs: 15_000,
  });
  t.after(() => importer.close());

  const result = await importer.prepare({
    workspace,
    inputPaths: ['sample.txt'],
    instruction: 'Import sample file',
    helperPath: join(workspace, 'helper.mjs'),
    manifestSchema: {},
  });
  assert.equal(result.summary, 'Imported 1 synthetic record.');
  assert.equal(result.recordsPath, 'records.jsonl');
});

test('cli-plugin runtime delivers MCP image blocks and confirms Host imageReadReceipts only when images capability is enabled', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-cli-img-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  const fakePngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
  const fakePngBase64 = fakePngBytes.toString('base64');
  const imageRecord = {
    ...record,
    sourceType: 'screen',
    blobHash: 'a'.repeat(64),
    metadata: {mimeType: 'image/png', imageAvailable: true},
  };
  const imageReader = {
    ...reader,
    search: async () => [imageRecord],
    timeline: async () => ({items: [imageRecord], nextCursor: null, totalCount: 1}),
    evidence: async args => (args.ids.includes(recordId) ? [imageRecord] : []),
    readImage: async args => generatedImageRead(fakePngBytes, args),
  };

  const script = createFakeCliScript(dir, `
    import {spawn} from 'node:child_process';
    import {readFileSync} from 'node:fs';
    import {createInterface} from 'node:readline';

    const mcpConfigPath = process.argv[5];
    for await (const _ of process.stdin) {}
    const cfg = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
    const server = cfg.mcpServers.mote;
    const relay = spawn(server.command, server.args, {env: {...process.env, ...server.env}, stdio: 'pipe'});
    const rl = createInterface({input: relay.stdout});
    const pending = new Map();
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    });
    const rpc = (id, method, params) => new Promise(resolve => {
      pending.set(id, resolve);
      relay.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\\n');
    });

    await rpc(1, 'initialize', {protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'fake', version: '1'}});
    const list = await rpc(2, 'tools/list', {});
    const toolNames = (list.result?.tools ?? []).map(t => t.name);
    if (!toolNames.includes('read_image')) {
      console.log(JSON.stringify({type: 'text', text: JSON.stringify({answer: 'NO_READ_IMAGE_TOOL', citationIds: []})}));
      relay.stdin.end();
      await new Promise(resolve => relay.once('close', resolve));
      process.exit(0);
    }

    await rpc(3, 'tools/call', {name: 'search_context', arguments: {query: 'fixture'}});
    await rpc(4, 'tools/call', {name: 'evidence', arguments: {ids: ['${recordId}']}});
    const imgRes = await rpc(5, 'tools/call', {name: 'read_image', arguments: {id: '${recordId}'}});
    const content = imgRes.result?.content ?? [];
    const imgBlock = content.find(block => block.type === 'image');
    relay.stdin.end();
    await new Promise(resolve => relay.once('close', resolve));

    if (!imgBlock || imgBlock.mimeType !== 'image/png' || imgBlock.data !== '${fakePngBase64}') {
      console.error('Missing or invalid MCP image block:', JSON.stringify(imgRes));
      process.exit(3);
    }
    console.log(JSON.stringify({
      type: 'text',
      text: JSON.stringify({answer: 'Saw MCP image pixels cleanly.', citationIds: ['${recordId}']}),
    }));
  `);

  // 1. When driver declares images: false, read_image must NOT be exposed.
  const noImgAgent = createAgent({
    reader: imageReader,
    provider: 'cli-plugin',
    protocol: 'cli-plugin',
    pluginInstanceId: 'inst-no-img',
    model: 'efficient',
    cliRuntime: {instanceId: 'inst-no-img', packageId: 'test.fake.cli', driver: makeFakeDriver(script, {images: false}), configuration: {}},
    agentTimeoutMs: 15_000,
  });
  t.after(() => noImgAgent.close());
  const noImgAnswer = await noImgAgent.query({question: 'Inspect image'});
  assert.equal(noImgAnswer.answer, 'NO_READ_IMAGE_TOOL');
  assert.deepEqual(noImgAnswer.imageReadReceipts ?? [], []);

  // 2. When driver declares images: true, read_image delivers MCP image block and confirms Host receipt.
  const imgAgent = createAgent({
    reader: imageReader,
    provider: 'cli-plugin',
    protocol: 'cli-plugin',
    pluginInstanceId: 'inst-img',
    model: 'efficient',
    cliRuntime: {instanceId: 'inst-img', packageId: 'test.fake.cli', driver: makeFakeDriver(script, {images: true}), configuration: {}},
    agentTimeoutMs: 15_000,
  });
  t.after(() => imgAgent.close());
  const imgAnswer = await imgAgent.query({question: 'Inspect image'});
  assert.equal(imgAnswer.answer, 'Saw MCP image pixels cleanly.');
  assert.equal(imgAnswer.citations.length, 1);
  assert.equal(imgAnswer.citations[0].id, recordId);
  assert.ok(imgAnswer.trace.some(call => call.tool === 'read_image'));
  assert.ok((imgAnswer.imageReadReceipts?.length ?? 0) >= 1, 'Host must record imageReadReceipts after confirmed MCP delivery');
  assert.equal(imgAnswer.imageReadReceipts?.[0]?.id, recordId);
});
