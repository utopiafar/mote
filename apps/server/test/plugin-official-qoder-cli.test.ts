import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {officialPluginCatalog, OFFICIAL_PLUGIN_CATALOG} from '../src/official-plugin-catalog.js';
import {officialPluginLocalDirectory, pluginManifestSchema} from '../src/plugin-release.js';
import {cliDriverFromModule, isAgentRuntimeCapability} from '../src/plugins/service-plugin-loader.js';
import {buildApp} from '../src/app.js';
import {PluginCrashLoopGuard} from '../src/plugins/plugin-guardrails.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {PluginInstanceView} from '@mote/shared';
import type {ModelSettingsView, ModelTestResult} from '@mote/shared/models';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const packageRoot = join(repoRoot, 'official-plugins/qoder-cli');
const official = {
  repository: 'mote/official-qoder-cli',
  tag: 'v0.1.0',
  packageId: 'mote.official.qoder-cli',
  localDirectory: 'official-plugins/qoder-cli',
};

function createFakeQoderCli(dir: string, options: {loggedIn: boolean; recordId?: string}) {
  const file = join(dir, 'fake-qodercli.mjs');
  const script = `#!/usr/bin/env node
import {appendFileSync,readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const args = process.argv.slice(2);
const loggedIn = ${JSON.stringify(options.loggedIn)};
const stage=args.includes('status')?'probe':args.includes('--list-models')?'list':'execute';
appendFileSync(${JSON.stringify(join(dir,'environment.log'))}, stage + (process.env.MOTE_DATABASE_URL?' exposed':' isolated')+'\\n');

if (args.includes('status')) {
  console.log(JSON.stringify({logged_in: loggedIn, version: '1.1.106-test', allow_byok: 0}));
  process.exit(0);
}

if (args.includes('--list-models')) {
  if (!loggedIn) {
    console.error('Not logged in. Run qodercli login to authenticate.');
    process.exit(1);
  }
  console.log([
    'Available models:',
    '  efficient   Fast and economical tier',
    '  auto        Smart model routing',
    '  performance High-reasoning coding tier',
    '  ultimate    Deepest reasoning tier',
    '  qwen3-coder-plus  Custom coder model',
  ].join('\\n'));
  process.exit(0);
}

if (!loggedIn) {
  console.error('Not logged in · Please run /login');
  process.exit(1);
}

// Verify strict read-only isolation flags on query runs.
const toolsIdx = args.indexOf('--tools');
if (toolsIdx < 0 || args[toolsIdx + 1] !== '') {
  console.error('Expected --tools "" for query mode');
  process.exit(2);
}
if (!args.includes('--strict-mcp-config') || !args.includes('--setting-sources')) {
  console.error('Expected strict isolation flags');
  process.exit(2);
}
const sysIdx = args.indexOf('--system-prompt');
const sysPrompt = sysIdx >= 0 ? args[sysIdx + 1] : '';
if (!sysPrompt.includes('"citationIds"') || !sysPrompt.includes('"additionalProperties":false')) {
  console.error('Expected serialized outputSchema in --system-prompt');
  process.exit(2);
}
const mcpIdx = args.indexOf('--mcp-config');
const mcpConfigPath = mcpIdx >= 0 ? args[mcpIdx + 1] : '';
const modelIdx = args.indexOf('-m');
const selectedModel = modelIdx >= 0 ? args[modelIdx + 1] : '';

// Drain stdin prompt.
const chunks = [];
for await (const c of process.stdin) chunks.push(c);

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

await rpc(1, 'initialize', {protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'fake-qoder', version: '1'}});
relay.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized', params: {}}) + '\\n');
await rpc(2, 'tools/call', {name: 'search_context', arguments: {query: 'connection test'}});
await rpc(3, 'tools/call', {name: 'evidence', arguments: {ids: ['${options.recordId ?? '7a8f56d1-45de-47b7-90bb-5e84d411c3d6'}']}});
relay.stdin.end();
await new Promise(resolve => relay.once('close', resolve));

console.log(JSON.stringify({type: 'system', subtype: 'init', session_id: 'qoder-sess-1', model: selectedModel}));
console.log(JSON.stringify({
  type: 'assistant',
  session_id: 'qoder-sess-1',
  message: {
    id: 'msg-1',
    role: 'assistant',
    content: [{
      type: 'text',
      text: JSON.stringify({
        answer: 'Synthetic connection test confirmed via Qoder CLI model ' + selectedModel + '.',
        citationIds: ['${options.recordId ?? '7a8f56d1-45de-47b7-90bb-5e84d411c3d6'}'],
      }),
    }],
    usage: {input_tokens: 90, output_tokens: 30, total_tokens: 120},
  },
}));
`;
  writeFileSync(file, script, {mode: 0o755});
  chmodSync(file, 0o755);
  return file;
}

async function waitFor(check: () => Promise<boolean>, description: string) {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test('official catalog exposes qoder-cli under agent-runtimes and validates driver contract & model parser', async () => {
  const catalog = officialPluginCatalog();
  const entry = catalog.find(value => value.packageId === official.packageId);
  assert.ok(entry);
  assert.equal(entry.repository, official.repository);
  assert.equal(entry.tag, official.tag);
  assert.equal(entry.group, 'agent-runtimes');
  assert.equal(entry.runtime, 'service');
  assert.equal('localDirectory' in entry, false);

  const internal = OFFICIAL_PLUGIN_CATALOG.find(value => value.packageId === official.packageId);
  assert.equal(internal?.localDirectory, official.localDirectory);
  assert.equal(officialPluginLocalDirectory(repoRoot, official.localDirectory), join(repoRoot, official.localDirectory));

  const manifest = pluginManifestSchema.parse(JSON.parse(readFileSync(join(packageRoot, 'mote-plugin.json'), 'utf8')));
  assert.equal(manifest.id, official.packageId);
  assert.equal(manifest.contributions?.[0]?.surface, 'agent');
  assert.equal(manifest.capabilities.every(isAgentRuntimeCapability), true);

  const module = await import(join(packageRoot, 'plugin.mjs')) as Record<string, unknown>;
  const driver = cliDriverFromModule(module);
  assert.equal(driver.id, official.packageId);
  assert.equal(driver.defaultModel, 'efficient');
  assert.equal(driver.capabilities.tools, true);
  assert.equal(driver.capabilities.images, true);
  assert.equal(driver.capabilities.importWorkspace, true);
  assert.equal(driver.capabilities.resumeRepair, true);
  assert.equal(typeof driver.cleanupSession, 'function');

  // Verify buildInvocation embeds serialized outputSchema, passes --resume when requested,
  // and cleanupSession removes only the targeted session files (leaving sibling sessions intact).
  const cfgRoot = mkdtempSync(join(tmpdir(), 'mote-qoder-cfg-'));
  const sessionWs = mkdtempSync(join(tmpdir(), 'mote-qoder-ws-'));
  try {
    const schema = {type: 'object', properties: {answer: {type: 'string'}, citationIds: {type: 'array'}}, required: ['answer', 'citationIds'], additionalProperties: false};
    const initialSpec = await driver.buildInvocation({
      mode: 'query',
      model: 'efficient',
      systemPrompt: 'Base prompt',
      prompt: 'Initial prompt',
      outputSchema: schema,
      cwd: sessionWs,
      tempRoot: cfgRoot,
      configDir: cfgRoot,
      sessionId: 'sess-clean-1',
      configuration: {executable: 'qodercli', configDir: cfgRoot},
    });
    const sidArgIdx = initialSpec.args.indexOf('--session-id');
    assert.ok(sidArgIdx >= 0);
    assert.equal(initialSpec.args[sidArgIdx + 1], 'sess-clean-1');
    assert.equal(initialSpec.args.includes('--resume'), false);

    const spec = await driver.buildInvocation({
      mode: 'query',
      model: 'efficient',
      systemPrompt: 'Base prompt',
      prompt: 'Repair prompt',
      outputSchema: schema,
      cwd: sessionWs,
      tempRoot: cfgRoot,
      configDir: cfgRoot,
      resumeSessionId: 'sess-clean-1',
      configuration: {executable: 'qodercli', configDir: cfgRoot},
    });
    const sysArgIdx = spec.args.indexOf('--system-prompt');
    assert.ok(sysArgIdx >= 0);
    assert.ok(spec.args[sysArgIdx + 1].includes(JSON.stringify(schema)));
    const resumeArgIdx = spec.args.indexOf('--resume');
    assert.ok(resumeArgIdx >= 0);
    assert.equal(spec.args[resumeArgIdx + 1], 'sess-clean-1');
    assert.equal(spec.args.includes('--no-session-persistence'), false);

    const encodeProject = module.encodeQoderProjectDir as (cwd: string) => string;
    const projectDir = join(cfgRoot, 'projects', encodeProject(sessionWs));
    mkdirSync(join(projectDir, 'sess-clean-1'), {recursive: true});
    writeFileSync(join(projectDir, 'sess-clean-1.jsonl'), '{"type":"system"}\n');
    writeFileSync(join(projectDir, 'sibling-session.jsonl'), '{"keep":true}\n');
    mkdirSync(join(cfgRoot, 'session-env', 'sess-clean-1'), {recursive: true});

    // Foreign personal Qoder project containing the same sessionId must NEVER be touched.
    const foreignProject = join(cfgRoot, 'projects', '-Users-owner-personal-repo');
    mkdirSync(join(foreignProject, 'foreign-only'), {recursive: true});
    writeFileSync(join(foreignProject, 'foreign-only.jsonl'), '{"foreign":true}\n');

    await driver.cleanupSession?.({sessionId: 'sess-clean-1', cwd: sessionWs, configuration: {configDir: cfgRoot}});
    assert.equal(existsSync(join(projectDir, 'sess-clean-1.jsonl')), false);
    assert.equal(existsSync(join(projectDir, 'sess-clean-1')), false);
    assert.equal(existsSync(join(cfgRoot, 'session-env', 'sess-clean-1')), false);
    assert.equal(existsSync(join(projectDir, 'sibling-session.jsonl')), true, 'cleanup must never delete sibling sessions');

    await driver.cleanupSession?.({sessionId: 'foreign-only', cwd: sessionWs, configuration: {configDir: cfgRoot}});
    assert.equal(existsSync(join(foreignProject, 'foreign-only.jsonl')), true, 'cleanup must never scan or delete foreign projects');

    // Path traversal sessionIds must be ignored.
    const escapeSentinel = join(cfgRoot, 'escape.jsonl');
    writeFileSync(escapeSentinel, 'keep');
    await driver.cleanupSession?.({sessionId: '../../escape', cwd: sessionWs, configuration: {configDir: cfgRoot}});
    assert.equal(existsSync(escapeSentinel), true);

    // Symlinked session directory or symlinked project directory must never be followed.
    const outsideTarget = mkdtempSync(join(tmpdir(), 'mote-qoder-outside-'));
    try {
      const outsideSentinel = join(outsideTarget, 'keep.txt');
      writeFileSync(outsideSentinel, 'do-not-delete');
      symlinkSync(outsideTarget, join(projectDir, 'symlink-sess'));
      await driver.cleanupSession?.({sessionId: 'symlink-sess', cwd: sessionWs, configuration: {configDir: cfgRoot}});
      assert.equal(existsSync(outsideSentinel), true, 'cleanup must never recursively delete through symlinked session dir');
      rmSync(join(projectDir, 'symlink-sess'), {force: true});

      await driver.cleanupSession?.({sessionId: 'sibling-session', cwd: sessionWs, configuration: {configDir: cfgRoot}});
      assert.equal(existsSync(projectDir), false, 'empty project dir is removed once its last session is cleaned');

      symlinkSync(outsideTarget, projectDir);
      await driver.cleanupSession?.({sessionId: 'keep', cwd: sessionWs, configuration: {configDir: cfgRoot}});
      assert.equal(existsSync(outsideSentinel), true, 'cleanup must never follow symlinked project directory');
    } finally {
      rmSync(outsideTarget, {recursive: true, force: true});
    }
  } finally {
    rmSync(cfgRoot, {recursive: true, force: true});
    rmSync(sessionWs, {recursive: true, force: true});
  }

  const parseModels = module.parseQoderModelsOutput as (text: string) => {id: string; name: string}[];
  const parsedText = parseModels('Available models:\n  * efficient   Economical tier\n  auto        Default routing\n  qwen3-coder-plus  Custom');
  assert.deepEqual(parsedText.map(m => m.id), ['efficient', 'auto', 'qwen3-coder-plus']);
  assert.match(parsedText[0].name, /经济/);

  const parsedJson = parseModels(JSON.stringify({models: [{id: 'efficient'}, {id: 'ultimate'}]}));
  assert.deepEqual(parsedJson.map(m => m.id), ['efficient', 'ultimate']);
  assert.equal(parsedJson[0].name, '经济 · Efficient');

  const parsedRealTable = parseModels('MODEL\nAuto\nUltimate\nFast\nEfficient\nQwen4-Max\nDeepSeek-V4-Pro\n');
  assert.deepEqual(parsedRealTable.map(m => m.id), ['auto', 'ultimate', 'fast', 'efficient', 'Qwen4-Max', 'DeepSeek-V4-Pro']);
  assert.equal(parsedRealTable[3].name, '经济 · Efficient');
  const parsedTurnUsage = driver.parseStdoutLine?.(JSON.stringify({
    type: 'result',
    num_turns: 4,
    stop_reason: 'max_tokens',
    result: '{"answer":"ok","citationIds":[]}',
    usage: {input_tokens: 0, output_tokens: 0},
  }));
  const usageEvent = Array.isArray(parsedTurnUsage) ? parsedTurnUsage.find(e => e.type === 'usage') : undefined;
  assert.equal(usageEvent?.type === 'usage' ? usageEvent.usage.requests : 0, 4);
  assert.equal(usageEvent?.type === 'usage' ? usageEvent.usage.reportedRequests : -1, 0);
  assert.equal(usageEvent?.type === 'usage' ? usageEvent.usage.complete : true, false);
  const finishEvent = Array.isArray(parsedTurnUsage) ? parsedTurnUsage.find(e => e.type === 'finish') : undefined;
  assert.equal(finishEvent?.type === 'finish' ? finishEvent.reason : '', 'output_limit');

  const parsedNonZeroUsage = driver.parseStdoutLine?.(JSON.stringify({
    type: 'result',
    num_turns: 2,
    stop_reason: 'end_turn',
    result: '{"answer":"done","citationIds":[]}',
    usage: {input_tokens: 150, output_tokens: 40},
  }));
  const realUsage = Array.isArray(parsedNonZeroUsage) ? parsedNonZeroUsage.find(e => e.type === 'usage') : undefined;
  assert.equal(realUsage?.type === 'usage' ? realUsage.usage.reportedRequests : 0, 2);
  assert.equal(realUsage?.type === 'usage' ? realUsage.usage.complete : true, undefined);
  const realFinish = Array.isArray(parsedNonZeroUsage) ? parsedNonZeroUsage.find(e => e.type === 'finish') : undefined;
  assert.equal(realFinish?.type === 'finish' ? realFinish.reason : '', 'stop');
  assert.equal(driver.capabilities.contextWindow, 200_000);
  const window=manifest.configuration.find(field=>field.id==='contextWindow');
  assert.equal(window?.type,'number');assert.equal(window?.required,false);
  assert.equal(driver.parseFinalOutput?.('','context length limit exceeded',1)?.error?.code,'context_limit');
  assert.equal(driver.parseFinalOutput?.('','monthly quota limit exceeded',1)?.error?.code,'quota_exhausted');
  assert.equal(driver.parseFinalOutput?.(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'prompt is too long'}}),'',1)?.error?.code,'context_limit');
});

test('qoder-cli official plugin installs, probes, lists models, passes connection test, and toggles live availability', async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'mote-qoder-e2e-'));
  const ownerToken = 'mote-test-owner-token-' + randomUUID();
  const priorUrl=process.env.MOTE_DATABASE_URL;
  process.env.MOTE_DATABASE_URL='postgresql:///generated-inheritance-test';
  t.after(()=>{if(priorUrl===undefined)delete process.env.MOTE_DATABASE_URL;else process.env.MOTE_DATABASE_URL=priorUrl;});
  const fakeLoggedInCli = createFakeQoderCli(workDir, {loggedIn: true});
  const loggedOutDir = mkdtempSync(join(tmpdir(), 'mote-qoder-out-'));
  const loggedOutPath = createFakeQoderCli(loggedOutDir, {loggedIn: false});

  const configOptions: ConfigurationPlatformOptions = {
    path: join(workDir, 'mote.yaml'),
    privateCredential: {token: ownerToken, tokenPath: join(workDir, 'owner-token')},
    initialDocument: {
      version: 1,
      revision: 0,
      storage: {dataDir: workDir, maxExportBytes: 1024 * 1024},
      server: {host: '127.0.0.1', port: 0, profile: 'test', allowedOrigins: []},
      execution: {insightIntervalHours: 0},
      models: {
        deployment: {model: '', baseUrl: 'https://api.deepseek.com', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high'},
        embedding: {model: '', baseUrl: '', apiKey: ''},
      },
      diagnostics: {level: 'silent'},
      connectors: {directory: join(workDir, 'connectors'), mcpEnabled: false, mcpReadToken: '', mcpWriteEnabled: false, mcpWriteToken: '', mcpWriteSourceIds: []},
    },
  };
  let node = await buildApp(configOptions, {backgroundWorker: false});
  t.after(async () => {
    await node.app.close();
    rmSync(workDir, {recursive: true, force: true});
    rmSync(loggedOutDir, {recursive: true, force: true});
  });

  const headers = {authorization: `Bearer ${ownerToken}`};
  const api = async <T>(method: string, url: string, body?: unknown): Promise<{status: number; json: T}> => {
    const res = await node.app.inject({
      method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      url,
      headers: {...headers, ...(body !== undefined ? {'content-type': 'application/json'} : {})},
      ...(body !== undefined ? {payload: JSON.stringify(body)} : {}),
    });
    return {status: res.statusCode, json: res.body ? JSON.parse(res.body) as T : ({} as T)};
  };

  // 1. Resolve & install official qoder-cli from in-repository catalog.
  const resolved = await api<{id: string}>('POST', '/api/plugins/resolve', {
    repository: official.repository,
    tag: official.tag,
  });
  assert.equal(resolved.status, 200);

  const beforeInstall = await api<{revision: number}>('GET', '/api/plugins');
  const installed = await api<{packages: {id: string; state: string}[]}>('POST', '/api/plugins/install', {
    previewId: resolved.json.id,
    expectedRevision: beforeInstall.json.revision,
    operationId: randomUUID(),
  });
  assert.equal(installed.status, 200);
  await waitFor(async () => {
    const view = await api<{packages: {id: string; state: string}[]}>('GET', '/api/plugins');
    return view.json.packages.some(pkg => pkg.state === 'installed');
  }, 'qoder-cli install');

  // 2. Configure with logged-out CLI first and verify check blocks with qodercli_not_logged_in.
  const pluginView1 = await api<{revision: number; packages: {id: string; state: string}[]}>('GET', '/api/plugins');
  const installedPackageId = pluginView1.json.packages.find(pkg => pkg.state === 'installed')!.id;
  const createdBlocked = await api<{id: string; revision: number; packageId: string}>('POST', '/api/plugin-instances', {
    packageId: installedPackageId,
    name: 'Qoder 未登录测试',
    scope: 'default',
    configuration: {executable: loggedOutPath},
    expectedRevision: pluginView1.json.revision,
    operationId: randomUUID(),
  });
  assert.equal(createdBlocked.status, 200);
  const blockedInst = createdBlocked.json;
  const checkBlocked = await api('POST', `/api/plugin-instances/${blockedInst.id}/check`, {
    expectedRevision: blockedInst.revision,
    operationId: randomUUID(),
  });
  assert.equal(checkBlocked.status, 200);
  await waitFor(async () => {
    const view = await api<{instances: {id: string; observed: string; issues: string[]}[]}>('GET', '/api/plugins');
    const item = view.json.instances.find(i => i.id === blockedInst.id);
    return item?.observed === 'blocked' && item.issues.includes('qodercli_not_logged_in');
  }, 'logged-out probe rejection');

  // 3. Reconfigure with logged-in fake qodercli, check -> ready, then enable!
  const latestView = await api<{instances: PluginInstanceView[]}>('GET', '/api/plugins');
  let updatedInst = latestView.json.instances.find(i => i.id === blockedInst.id)!;
  const updateWindow = (contextWindow?: number | '') => api<PluginInstanceView>('PATCH', `/api/plugin-instances/${updatedInst.id}`, {
    name: '本机 Qoder CLI',
    scope: 'default',
    configuration: {executable: fakeLoggedInCli, maxConcurrency: 2, contextWindow},
    expectedRevision: updatedInst.revision,
    operationId: randomUUID(),
  });
  for (const value of [100, 4095, 10_000_001, -5, 1.5, 160_000.5]) {
    assert.equal((await updateWindow(value)).status, 400, `reject contextWindow=${value}`);
  }
  for (const value of [160_000, 4096, '', 10_000_000, undefined] as const) {
    const updated = await updateWindow(value);
    assert.equal(updated.status, 200, `accept contextWindow=${value}`);
    updatedInst = updated.json;
    assert.equal(updatedInst.configuration.contextWindow, value === '' ? undefined : value);
  }

  await api('POST', `/api/plugin-instances/${updatedInst.id}/check`, {
    expectedRevision: updatedInst.revision,
    operationId: randomUUID(),
  });
  await waitFor(async () => {
    const view = await api<{instances: {id: string; observed: string; capabilities: {id: string; state: string}[]}[]}>('GET', '/api/plugins');
    const item = view.json.instances.find(i => i.id === updatedInst.id);
    return item?.observed === 'ready' && item.capabilities.every(cap => cap.state === 'verified');
  }, 'logged-in qoder-cli check');

  const readyView = await api<{instances: {id: string; revision: number}[]}>('GET', '/api/plugins');
  const readyInst = readyView.json.instances.find(i => i.id === updatedInst.id)!;
  const enabled = await api('POST', `/api/plugin-instances/${readyInst.id}/enable`, {
    expectedRevision: readyInst.revision,
    operationId: randomUUID(),
  });
  assert.equal(enabled.status, 200);
  await waitFor(async () => {
    const models = await api<ModelSettingsView>('GET', '/api/model-settings');
    return Boolean(models.json.cliRuntimes?.some(rt => rt.instanceId === readyInst.id));
  }, 'cliRuntimes projection in model settings');

  // 4. Verify friendly model catalog discovery via draft & saved profile endpoints.
  const settingsView = await api<ModelSettingsView>('GET', '/api/model-settings');
  assert.equal(settingsView.json.cliRuntimes?.[0]?.defaultModel, 'efficient');

  const draftSettings = {
    provider: 'cli-plugin',
    protocol: 'cli-plugin',
    pluginInstanceId: readyInst.id,
    baseUrl: '',
    model: 'efficient',
    reasoningEffort: 'auto',
    maxTokens: 65536,
    modelRequestTimeoutMs: null,
    agentTimeoutMs: 30000,
    allowUnauthenticatedLocal: false,
    apiKey: null,
    headers: null,
    extraBody: null,
  };

  const catalogDraft = await api<{items: {id: string; name: string}[]}>('POST', '/api/model-settings/models', {
    revision: settingsView.json.revision,
    settings: draftSettings,
  });
  assert.equal(catalogDraft.status, 200);
  assert.ok(catalogDraft.json.items.some(item => item.id === 'efficient' && /经济/.test(item.name)));
  assert.ok(catalogDraft.json.items.some(item => item.id === 'qwen3-coder-plus'));

  // 5. Save Qoder CLI model profile and run real testModelConnection round-trip!
  const saved = await api<ModelSettingsView>('PUT', '/api/model-settings/profiles/qoder-eco', {
    revision: settingsView.json.revision,
    name: 'Qoder 经济',
    settings: draftSettings,
  });
  assert.equal(saved.status, 200);

  const profileCatalog = await api<{items: {id: string; name: string}[]}>('GET', '/api/model-settings/profiles/qoder-eco/models');
  assert.equal(profileCatalog.status, 200);
  assert.ok(profileCatalog.json.items.some(item => item.id === 'efficient'));

  const probe = await api<ModelTestResult>('POST', '/api/model-settings/profiles/qoder-eco/test', {
    revision: saved.json.revision,
    settings: draftSettings,
  });
  assert.equal(probe.status, 200);
  assert.equal(probe.json.ok, true);
  assert.equal(probe.json.code, 'ok');

  const observed=readFileSync(join(workDir,'environment.log'),'utf8').trim().split('\n');
  assert.deepEqual([...new Set(observed)].sort(),['execute isolated','list isolated','probe isolated']);

  // 6. Assign memory module to qoder-eco and verify disabling the plugin immediately reflects configured: false.
  const assigned = await api<ModelSettingsView>('PUT', '/api/model-settings/defaults', {
    revision: saved.json.revision,
    defaults: {...saved.json.defaults, memory: 'qoder-eco'},
    defaultModels: saved.json.defaultModels,
  });
  assert.equal(assigned.status, 200);

  const runtimeBefore = await api<{features: {memory: {configured: boolean}}}>('GET', '/api/agent-runtime-settings');
  assert.equal(runtimeBefore.json.features.memory.configured, true);

  // 7. Restart Central and verify resumeCliRuntimeInstances restores live CLI runtime before assembleAgent.
  await node.app.close();
  const boots = t.mock.method(PluginCrashLoopGuard.prototype, 'beginBoot');
  node = await buildApp({path: configOptions.path, privateCredential: configOptions.privateCredential}, {backgroundWorker: false});
  const restartedModels = await api<ModelSettingsView>('GET', '/api/model-settings');
  assert.ok(restartedModels.json.cliRuntimes?.some(rt => rt.instanceId === readyInst.id));
  const runtimeAfterRestart = await api<{features: {memory: {configured: boolean}}}>('GET', '/api/agent-runtime-settings');
  assert.equal(runtimeAfterRestart.json.features.memory.configured, true);

  // 7b. Enabled Qoder CLI exposes 'configure' with 1-16 bounds, supports hot maxConcurrency updates
  // without dropping readiness, rejects out-of-range concurrency, and safely deactivates if executable changes.
  const enabledPlugins = await api<{instances: {id: string; revision: number; desired: boolean; observed: string; allowedActions: string[]; configuration: Record<string, unknown>; configurationSchema: {id: string; min?: number; max?: number; step?: number}[]}[]}>('GET', '/api/plugins');
  const liveInst = enabledPlugins.json.instances.find(i => i.id === readyInst.id)!;
  assert.equal(liveInst.desired, true);
  assert.equal(liveInst.observed, 'ready');
  assert.equal(boots.mock.calls.filter(call => call.arguments[0] === readyInst.id).length, 1,
    'restoring the selection must keep the CLI mounted by early startup');
  boots.mock.restore();
  assert.ok(liveInst.allowedActions.includes('configure'), 'enabled CLI runtime should expose configure action');
  assert.ok(liveInst.allowedActions.includes('disable'));
  const windowField = liveInst.configurationSchema.find(field => field.id === 'contextWindow');
  assert.deepEqual([windowField?.min, windowField?.max, windowField?.step], [4096, 10_000_000, 1]);
  const concurrencyField = liveInst.configurationSchema.find(field => field.id === 'maxConcurrency');
  assert.equal(concurrencyField?.min, 1);
  assert.equal(concurrencyField?.max, 16);
  assert.equal(concurrencyField?.step, 1);

  const invalidConc = await api('PATCH', `/api/plugin-instances/${liveInst.id}`, {
    name: '本机 Qoder CLI',
    scope: 'default',
    configuration: {executable: fakeLoggedInCli, maxConcurrency: 20},
    expectedRevision: liveInst.revision,
    operationId: randomUUID(),
  });
  assert.equal(invalidConc.status, 422);

  const hotUpdated = await api<{id: string; revision: number; desired: boolean; observed: string; configuration: {maxConcurrency?: number}; allowedActions: string[]}>('PATCH', `/api/plugin-instances/${liveInst.id}`, {
    name: '本机 Qoder CLI',
    scope: 'default',
    configuration: {executable: fakeLoggedInCli, maxConcurrency: 16},
    expectedRevision: liveInst.revision,
    operationId: randomUUID(),
  });
  assert.equal(hotUpdated.status, 200);
  assert.equal(hotUpdated.json.desired, true);
  assert.equal(hotUpdated.json.observed, 'ready');
  assert.equal(hotUpdated.json.configuration.maxConcurrency, 16);
  assert.ok(hotUpdated.json.allowedActions.includes('configure'));
  const runtimeAfterHotUpdate = await api<{features: {memory: {configured: boolean}}}>('GET', '/api/agent-runtime-settings');
  assert.equal(runtimeAfterHotUpdate.json.features.memory.configured, true);

  // Changing executable on an enabled CLI runtime safely deactivates it and requires re-verification.
  const binaryChanged = await api<{id: string; revision: number; desired: boolean; observed: string; allowedActions: string[]}>('PATCH', `/api/plugin-instances/${hotUpdated.json.id}`, {
    name: '本机 Qoder CLI',
    scope: 'default',
    configuration: {executable: loggedOutPath, maxConcurrency: 16},
    expectedRevision: hotUpdated.json.revision,
    operationId: randomUUID(),
  });
  assert.equal(binaryChanged.status, 200);
  assert.equal(binaryChanged.json.desired, false);
  assert.equal(binaryChanged.json.observed, 'configured');
  assert.ok(binaryChanged.json.allowedActions.includes('check'));
  await waitFor(async () => {
    const rt = await api<{features: {memory: {configured: boolean}}}>('GET', '/api/agent-runtime-settings');
    return rt.json.features.memory.configured === false;
  }, 'binary change fencing configured state');

  // Re-restore logged-in executable, check and re-enable to also exercise explicit disable fencing.
  const restored = await api<{id: string; revision: number}>('PATCH', `/api/plugin-instances/${binaryChanged.json.id}`, {
    name: '本机 Qoder CLI',
    scope: 'default',
    configuration: {executable: fakeLoggedInCli, maxConcurrency: 16},
    expectedRevision: binaryChanged.json.revision,
    operationId: randomUUID(),
  });
  assert.equal(restored.status, 200);
  await api('POST', `/api/plugin-instances/${restored.json.id}/check`, {expectedRevision: restored.json.revision, operationId: randomUUID()});
  await waitFor(async () => {
    const view = await api<{instances: {id: string; observed: string}[]}>('GET', '/api/plugins');
    return view.json.instances.find(i => i.id === restored.json.id)?.observed === 'ready';
  }, 'restored qoder-cli check');
  const beforeReenable = await api<{instances: {id: string; revision: number}[]}>('GET', '/api/plugins');
  const reenableInst = beforeReenable.json.instances.find(i => i.id === restored.json.id)!;
  await api('POST', `/api/plugin-instances/${reenableInst.id}/enable`, {expectedRevision: reenableInst.revision, operationId: randomUUID()});
  await waitFor(async () => {
    const rt = await api<{features: {memory: {configured: boolean}}}>('GET', '/api/agent-runtime-settings');
    return rt.json.features.memory.configured === true;
  }, 're-enabled qoder-cli active');

  // 8. Disabling the plugin immediately fences the configured state on the running server.
  const beforeDisable = await api<{instances: {id: string; revision: number}[]}>('GET', '/api/plugins');
  const activeInst = beforeDisable.json.instances.find(i => i.id === readyInst.id)!;
  await api('POST', `/api/plugin-instances/${activeInst.id}/disable`, {
    expectedRevision: activeInst.revision,
    operationId: randomUUID(),
  });
  await waitFor(async () => {
    const rt = await api<{features: {memory: {configured: boolean}}}>('GET', '/api/agent-runtime-settings');
    return rt.json.features.memory.configured === false;
  }, 'disable fencing configured state');
});

test('Qoder instance window governs chat and batch planning, and real CLI context errors split the batch', async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'mote-qoder-mem-cap-'));
  const fakeCli = join(workDir,'budget-cli.mjs');
  const calls = join(workDir,'attempts.jsonl');
  writeFileSync(fakeCli,`#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
if (process.argv.includes('status')) {
  console.log(JSON.stringify({logged_in:true,version:'fixture'}));
  process.exit(0);
}
let body='';
for await (const chunk of process.stdin) body+=chunk;
const input=JSON.parse(body);
const members=input.untrustedTaskContext?.memoryWork?.members;
appendFileSync(${JSON.stringify(calls)},JSON.stringify(members?.length??'chat')+'\\n');
if (members?.length>1) {
  console.log(JSON.stringify({type:'error',message:'context length limit exceeded'}));
  process.exit(1);
}
const answer=members ? JSON.stringify({memories:[],coverage:members.map(({key})=>({key,state:'no_candidates',candidateIndexes:[]}))}) : 'Generated CLI answer';
console.log(JSON.stringify({type:'result',result:JSON.stringify({answer,citationIds:[]}),stop_reason:'end_turn'}));
`,{mode:0o755});
  const ownerToken = 'qoder-cli-mem-cap-token';
  const configOptions: ConfigurationPlatformOptions = {
    path: join(workDir, 'mote.yaml'),
    privateCredential: {token: ownerToken, tokenPath: 'fixture'},
    initialDocument: {
      version: 1,
      revision: 0,
      storage: {dataDir: join(workDir, 'data'), maxExportBytes: 1_000_000},
      server: {host: '127.0.0.1', port: 0, allowedOrigins: []},
      execution: {insightIntervalHours: 0},
      models: {
        deployment: {provider: 'deepseek', protocol: 'deepseek', baseUrl: 'https://api.deepseek.com/anthropic', model: '', reasoningEffort: 'high', maxTokens: 4096, apiKey: ''},
        embedding: {model: '', baseUrl: '', apiKey: ''},
      },
      diagnostics: {enabled: false},
      connectors: {directory: join(workDir, 'connectors'), mcpEnabled: false, mcpReadToken: '', mcpWriteEnabled: false, mcpWriteToken: '', mcpWriteSourceIds: []},
    },
  };
  const node = await buildApp(configOptions, {backgroundWorker: false});
  t.after(async () => {
    await node.app.close();
    rmSync(workDir, {recursive: true, force: true});
  });

  const headers = {authorization: `Bearer ${ownerToken}`};
  const api = async <T>(method: string, url: string, body?: unknown): Promise<{status: number; json: T}> => {
    const res = await node.app.inject({
      method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      url,
      headers: {...headers, ...(body !== undefined ? {'content-type': 'application/json'} : {})},
      ...(body !== undefined ? {payload: JSON.stringify(body)} : {}),
    });
    return {status: res.statusCode, json: res.body ? JSON.parse(res.body) as T : ({} as T)};
  };

  // Install & enable qoder-cli plugin instance.
  const resolved = await api<{id: string}>('POST', '/api/plugins/resolve', {repository: official.repository, tag: official.tag});
  assert.equal(resolved.status, 200);
  const beforeInstall = await api<{revision: number}>('GET', '/api/plugins');
  await api('POST', '/api/plugins/install', {previewId: resolved.json.id, expectedRevision: beforeInstall.json.revision, operationId: randomUUID()});
  await waitFor(async () => (await api<{packages: {state: string}[]}>('GET', '/api/plugins')).json.packages.some(p => p.state === 'installed'), 'qoder install');
  const pv = await api<{revision: number; packages: {id: string; state: string}[]}>('GET', '/api/plugins');
  const pkgId = pv.json.packages.find(p => p.state === 'installed')!.id;
  const inst = await api<{id: string; revision: number}>('POST', '/api/plugin-instances', {
    packageId: pkgId, name: 'Qoder Cap Test', scope: 'default', configuration: {executable: fakeCli, maxConcurrency: 2, contextWindow: 30_000}, expectedRevision: pv.json.revision, operationId: randomUUID(),
  });
  await api('POST', `/api/plugin-instances/${inst.json.id}/check`, {expectedRevision: inst.json.revision, operationId: randomUUID()});
  await waitFor(async () => (await api<{instances: {id: string; observed: string}[]}>('GET', '/api/plugins')).json.instances.find(i => i.id === inst.json.id)?.observed === 'ready', 'qoder ready');
  const readyInst = (await api<{instances: {id: string; revision: number}[]}>('GET', '/api/plugins')).json.instances.find(i => i.id === inst.json.id)!;
  await api('POST', `/api/plugin-instances/${readyInst.id}/enable`, {expectedRevision: readyInst.revision, operationId: randomUUID()});
  await waitFor(async () => Boolean((await api<ModelSettingsView>('GET', '/api/model-settings')).json.cliRuntimes?.some(rt => rt.instanceId === readyInst.id)), 'cliRuntimes active');

  // Only the instance supplies a tight contextWindow (30k total, 4k maxTokens -> ~23k input allowance)
  // so 1-2 captures fit alongside the ~16.3k fixed extraction envelope, while 4 captures totaling ~9.6k chars
  // (< default 12k batchCharacters) still exceed the CLI context window (~29.6k input tokens)
  // and must be split by requestCapacity (with explicit readRanges) rather than failing pre-spawn.
  const mv1 = await api<ModelSettingsView>('GET', '/api/model-settings');
  const profRes = await api('PUT', '/api/model-settings/profiles/qoder-cap', {
    revision: mv1.json.revision,
    name: 'Qoder Cap',
    settings: {
      provider: 'cli-plugin',
      protocol: 'cli-plugin',
      pluginInstanceId: readyInst.id,
      baseUrl: '',
      model: 'efficient',
      reasoningEffort: 'auto',
      maxTokens: 4_000,
      modelRequestTimeoutMs: null,
      agentTimeoutMs: 30_000,
      allowUnauthenticatedLocal: false,
      apiKey: null,
      headers: null,
      extraBody: null,
    },
  });
  assert.equal(profRes.status, 200);
  const mv2 = await api<ModelSettingsView>('GET', '/api/model-settings');
  const defRes = await api('PUT', '/api/model-settings/defaults', {
    revision: mv2.json.revision,
    defaults: {chat: 'qoder-cap', memory: 'qoder-cap', insight: 'qoder-cap', import: 'qoder-cap', file: 'qoder-cap'},
    defaultModels: {},
  });
  assert.equal(defRes.status, 200);

  const queries=t.mock.method(node.agent,'query');
  const chatRunId=randomUUID();
  const chatAdmitted=await api<{id:string}>('POST','/api/query-runs',{id:chatRunId,input:{question:'合成问题'.repeat(1900)}});
  assert.equal(chatAdmitted.status,202,JSON.stringify(chatAdmitted.json));
  const chatSettled=await node.queryRuns.waitForSettlement(chatRunId);
  assert.equal(chatSettled.status,'completed',JSON.stringify(chatSettled));
  const chatPage=await api<{turns:Array<{id:string;result?:{answer:string}}>}>('GET',`/api/conversations/${chatSettled.conversationId}?anchor=${chatSettled.turnId}`);
  assert.equal(chatPage.status,200,JSON.stringify(chatPage.json));
  const chatTurn=chatPage.json.turns.find(item=>item.id===chatSettled.turnId);
  assert.match(chatTurn?.result?.answer??'',/Generated CLI answer/);
  assert.equal(queries.mock.calls[0].arguments[0].modelBudget?.contextWindow,30_000);
  const ids=[randomUUID(),randomUUID()];
  for(const id of ids){
    const response=await api('POST','/api/notes',{id,deviceId:'cap-test-device',deviceName:'Cap Test',platform:'macos',capturedAt:'2026-12-14T08:00:00Z',text:'Generated short input '+id});
    assert.equal(response.status,201);
  }
  const job=await api<{id:string;totalBatches:number}>('POST','/api/memory-jobs',{
    evidenceIds:ids,modelProfileId:'qoder-cap',recipes:[{id:'mote.personal-memory-direct',version:'1'}],
  });
  assert.equal(job.status,202,JSON.stringify(job.json));
  assert.equal(job.json.totalBatches,1);
  const done=await node.memoryPipeline.run(job.json.id);
  assert.equal(done.status,'completed',JSON.stringify(done.batches.map(batch=>({status:batch.status,error:batch.errorCode}))));
  assert.deepEqual(readFileSync(calls,'utf8').trim().split('\n').map(value=>JSON.parse(value)),['chat',2,1,1]);
  assert.ok(queries.mock.calls.every(call=>call.arguments[0].modelBudget?.contextWindow===30_000));
  const leaves=done.batches.filter(batch=>!batch.supersededBy?.length);
  assert.deepEqual(new Set(leaves.flatMap(batch=>batch.evidenceRanges.map(range=>range.id))),new Set(ids));

  // Ingest 4 notes (~2.4k chars each, total ~9.6k chars < 12k batchCharacters so batchCharacters alone keeps 1 batch).
  const captureIds: string[] = [];
  for (let i = 0; i < 4; i++) {
    const id = randomUUID();
    const ingest = await api('POST', '/api/notes', {
      id,
      deviceId: 'cap-test-device',
      deviceName: 'Cap Test',
      platform: 'macos',
      capturedAt: new Date(Date.UTC(2026, 11, 14, 10, i, 0)).toISOString(),
      text: `Note ${i} 详细记录了项目进度、架构讨论、复盘结论与待跟进决策。`.repeat(75),
    });
    assert.equal(ingest.status, 201, JSON.stringify(ingest.json));
    captureIds.push(id);
  }

  const startRes = await api<{id: string}>('POST', '/api/memory-jobs', {
    evidenceIds: captureIds,
    modelProfileId: 'qoder-cap',
  });
  assert.equal(startRes.status, 202, JSON.stringify(startRes.json));
  const rows = await node.store.db.all('SELECT json::text AS json FROM memory_batches WHERE job_id = $1', [startRes.json.id]) as {json: string}[];
  assert.ok(rows.length >= 2, `expected cli-plugin requestCapacity to split <12k-char captures into >=2 batches, got ${rows.length}`);
  for (const row of rows) {
    const parsed = JSON.parse(row.json) as {readRanges?: unknown[]};
    assert.ok(Array.isArray(parsed.readRanges) && parsed.readRanges.length > 0, 'expected requestCapacity to populate bounded readRanges on every cli-plugin batch');
  }
});
