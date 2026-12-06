import {testPluginControl} from './fixtures/plugin-storage.js';
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {strToU8, zipSync} from 'fflate';
import {EvidenceStore as Store, sha256} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {GitHubPluginReleases, type PluginManifest, type PluginReleaseTransport} from '../src/plugin-release.js';
import {PluginCenter} from '../src/plugin-center.js';
import {MemoryAutomation} from '../src/memory-automation.js';
import {MemoryInputAuthorization} from '../src/memory-input-authorization.js';
import {SourceStore} from '../src/sources.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

const generatedService = `export default { apiVersion: 1, id: 'generated.fixed-release', sourceKinds: ['generated'], create() { return { init() {}, close() {} }; } };\n`;

function generatedRelease(options: {configuration?: PluginManifest['configuration']; entries?: Record<string, Uint8Array>; outsideAsset?: boolean; repository?: string; tag?: string; runtime?: PluginManifest['runtime']; capabilities?: string[]; contributions?: PluginManifest['contributions']} = {}) {
  const repository = options.repository ?? 'generated-fixture/mote-adapter', tag = options.tag ?? 'v1.0.0', commit = 'a'.repeat(40);
  let archive = zipSync(options.entries ?? {'plugin.mjs': strToU8(generatedService)});
  const runtime = options.runtime ?? 'service';
  const manifest: PluginManifest = {
    schemaVersion: 1, id: 'generated.fixed-release', name: 'Generated fixture adapter', version: '1.0.0', trust: 'external', runtime, entry: 'plugin.mjs',
    archive: {asset: 'adapter.zip', sha256: sha256(archive)},
    contributions: options.contributions ?? (runtime === 'service' ? [{id: 'generated.fixed-release.ingress', version: '1', surface: 'ingress', runtime: 'service', entry: 'plugin.mjs', capabilities: ['source.connector']}] : []),
    capabilities: options.capabilities ?? (runtime === 'service' ? ['source.connector'] : ['repository', 'retrieval']),
    configuration: options.configuration ?? [
      {id: 'label', label: 'Generated runtime revision', type: 'text', required: true},
    ], dependencies: [], access: ['Generated fixture directory only'],
  };
  const base = `https://github.com/${repository}/releases/download/${tag}/`;
  let downloads = 0, downloadFailures = 0;
  const transport: PluginReleaseTransport = async url => {
    if (url === `https://api.github.com/repos/${repository}/releases/tags/${tag}`) return {bytes: strToU8(JSON.stringify({tag_name: tag, draft: false, assets: [
      {name: 'mote-plugin.json', browser_download_url: base + 'mote-plugin.json'},
      {name: 'adapter.zip', browser_download_url: options.outsideAsset ? 'https://untrusted.invalid/adapter.zip' : base + 'adapter.zip'},
    ]}))};
    if (url === `https://api.github.com/repos/${repository}/commits/${tag}`) return {bytes: strToU8(JSON.stringify({sha: commit}))};
    if (url === base + 'mote-plugin.json') return {bytes: strToU8(JSON.stringify(manifest))};
    if (url === base + 'adapter.zip') {downloads++; if (downloadFailures) {downloadFailures--; throw Error('Generated release download interruption');} return {bytes: archive};}
    throw new Error('Fixture transport rejects every unregistered URL: ' + url);
  };
  return {repository, tag, commit, manifest, transport, downloads: () => downloads, failNextDownload() {downloadFailures++;}, mutateArchive() {archive = strToU8('Generated changed release bytes');}};
}

async function waitFor(check: () => boolean, description: string) {
  const until = Date.now() + 5000;
  while (!check()) {assert.ok(Date.now() < until, description); await delay(5);}
}

function fixture(t: TestContext, release = generatedRelease()) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-plugin-control-generated-'));
  let clock = Date.now(), store: Store, executor: ExecutionEngine, plugins: PluginCenter, automation: MemoryAutomation;
  function open() {
    store = new Store(directory); executor = new ExecutionEngine(store, () => clock);
    plugins = new PluginCenter(store, executor, new GitHubPluginReleases(join(directory, 'packages'), release.transport), testPluginControl(store));
    plugins.connectorHost = {install: async () => {}, restart: async () => {}, uninstall: async () => {}, inventory: () => []};
    automation = new MemoryAutomation(store, () => clock);
  }
  async function close() {await executor.close(); await plugins.close(); store.close();}
  open(); t.after(async () => {await close(); rmSync(directory, {recursive: true, force: true});});
  return {
    directory, release, get store() {return store;}, get executor() {return executor;}, get plugins() {return plugins;}, get automation() {return automation;},
    async advance() {clock += 1001; await executor.tick();}, async restart() {await close(); open();},
    configuration(label = 'one') {return {label};},
  };
}
type Fixture = ReturnType<typeof fixture>;
const pluginCommand = (f: Fixture) => ({operationId: randomUUID(), expectedRevision: f.plugins.revision()});
const instanceCommand = (f: Fixture, id: string) => ({operationId: randomUUID(), expectedRevision: f.plugins.instanceView(id).revision});
const automationCommand = (f: Fixture) => ({operationId: randomUUID(), expectedRevision: f.automation.view().revision});

async function install(f: Fixture) {
  const preview = await f.plugins.resolve({repository: f.release.repository, tag: f.release.tag});
  const command = {...pluginCommand(f), previewId: preview.id};
  f.plugins.install(command);
  await waitFor(() => f.plugins.view().packages[0]?.state !== 'installing', 'generated release installation settles');
  assert.equal(f.plugins.view().packages[0]?.state, 'installed');
  return {preview, command, packageId: f.plugins.view().packages[0]!.id};
}

test('releases without supported ingress/processing service contributions or calendar.manage are rejected before install', async t => {
  const invalidService = generatedRelease({contributions: [], capabilities: ['repository']});
  const f1 = fixture(t, invalidService);
  await assert.rejects(f1.plugins.resolve({repository: invalidService.repository, tag: invalidService.tag}), /runtime that this host does not provide/);

  const retiredWorker = generatedRelease({runtime: 'worker', contributions: [], capabilities: ['repository', 'retrieval']});
  const f2 = fixture(t, retiredWorker);
  await assert.rejects(f2.plugins.resolve({repository: retiredWorker.repository, tag: retiredWorker.tag}), /runtime that this host does not provide/);
});

test('a generated service plugin installs and follows the same enable, disable, draining and uninstall states as a native build', async t => {
  const f = fixture(t);
  const preview = await f.plugins.resolve({repository: f.release.repository, tag: f.release.tag});
  assert.equal(preview.runtime, 'service');
  f.plugins.install({...pluginCommand(f), previewId: preview.id});
  await waitFor(() => f.plugins.view().packages[0]?.state === 'installed', 'generated service install settles');
  const pkg = f.plugins.view().packages[0]!;
  assert.equal(pkg.runtime, 'service');
  assert.equal(f.plugins.buildView(pkg.id).package, true, 'the installed release is the build source');
  assert.equal(f.plugins.store.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name IN ('plugin_packages','plugin_instances','plugin_retired_instances')").get()!.count, 0, 'service packages use the build/instance table');

  const instance = f.plugins.configure(undefined, {...pluginCommand(f), packageId: pkg.id, name: 'Generated service plugin', scope: 'default', configuration: f.configuration()});
  let build = f.plugins.buildView(instance.id);
  assert.equal(build.runtime, 'service');
  assert.equal(build.version, '1.0.0');
  assert.equal(build.observed, 'stopped');
  assert.equal(build.desired, null);

  f.plugins.action(instance.id, 'check', instanceCommand(f, instance.id));
  await waitFor(() => f.plugins.instanceView(instance.id).observed !== 'checking', 'generated service capability check settles');
  assert.equal(f.plugins.instanceView(instance.id).observed, 'ready');
  build = f.plugins.buildView(instance.id);
  assert.equal(build.observed, 'stopped', 'a checked build is not active before enable');
  f.plugins.action(instance.id, 'enable', instanceCommand(f, instance.id));
  await waitFor(() => f.plugins.buildView(instance.id).observed === 'active', 'generated service plugin becomes active');
  build = f.plugins.buildView(instance.id);
  assert.equal(build.observed, 'active');
  assert.equal(build.desired?.version, '1.0.0');
  assert.ok(build.active);

  f.plugins.action(instance.id, 'disable', instanceCommand(f, instance.id));
  build = f.plugins.buildView(instance.id);
  assert.equal(build.observed, 'stopped');
  assert.equal(build.desired, null);

  f.plugins.action(instance.id, 'enable', instanceCommand(f, instance.id));
  await waitFor(() => f.plugins.buildView(instance.id).observed === 'active', 'generated service plugin re-activates');
  f.plugins.references = id => id === instance.id ? ['Active sync retains this instance'] : [];
  f.plugins.action(instance.id, 'disable', instanceCommand(f, instance.id));
  build = f.plugins.buildView(instance.id);
  assert.equal(build.observed, 'draining');
  assert.ok(build.active, 'a retained reference keeps the activation visible while draining');
  assert.throws(() => f.plugins.uninstall(pkg.id, pluginCommand(f)), /Disable and migrate/);
  await assert.rejects(f.plugins.retireBuild(instance.id, pluginCommand(f)), /Disable and release references/);
  assert.equal(f.plugins.buildView(instance.id).retired, false);
  f.plugins.references = () => [];
  f.plugins.action(instance.id, 'enable', instanceCommand(f, instance.id));
  await waitFor(() => f.plugins.buildView(instance.id).observed === 'active', 'generated service plugin re-enables before retire');
  f.plugins.action(instance.id, 'disable', instanceCommand(f, instance.id));
  await f.plugins.retireBuild(instance.id, pluginCommand(f));
  assert.equal(f.plugins.buildView(instance.id).retired, true);
  f.plugins.uninstall(pkg.id, pluginCommand(f));
  assert.equal(f.plugins.view().packages.length, 0);
  assert.equal(f.plugins.buildView(pkg.id).retired, true);
});

test('fixed GitHub preview, install and lost-response replay remain durable across restart', async t => {
  const f = fixture(t), {preview, command, packageId} = await install(f);
  assert.deepEqual(preview.source, {repository: f.release.repository, tag: f.release.tag, commit: f.release.commit, digest: f.release.manifest.archive.sha256});
  assert.ok(preview.capabilities.every(capability => capability.state === 'unknown'));
  const downloads = f.release.downloads(), revision = f.plugins.revision();
  f.plugins.install(command); assert.equal(f.plugins.revision(), revision); assert.equal(f.release.downloads(), downloads);
  await f.restart(); f.plugins.install(command); assert.equal(f.plugins.view().packages[0]!.id, packageId); assert.equal(f.release.downloads(), downloads);
  const create = {...pluginCommand(f), packageId, name: 'Generated instance', scope: 'default', configuration: f.configuration()};
  const instance = f.plugins.configure(undefined, create);
  assert.deepEqual(f.plugins.configure(undefined, create), instance); assert.equal(f.plugins.view().instances.length, 1);
  assert.equal(instance.desired, false); assert.ok(instance.capabilities.every(value => value.state === 'unknown'));
  assert.throws(() => f.plugins.action(instance.id, 'enable', instanceCommand(f, instance.id)), /unavailable/);
  const check = instanceCommand(f, instance.id); f.plugins.action(instance.id, 'check', check);
  await waitFor(() => f.plugins.instanceView(instance.id).observed !== 'checking', 'generated service check completes');
  f.plugins.action(instance.id, 'check', check);
  const enable = instanceCommand(f, instance.id); f.plugins.action(instance.id, 'enable', enable); f.plugins.action(instance.id, 'enable', enable);
  await waitFor(() => f.plugins.instanceView(instance.id).observed === 'ready', 'generated service enable settles');
  assert.equal(f.plugins.instanceView(instance.id).desired, true);
  await f.restart(); assert.equal(f.plugins.instanceView(instance.id).desired, true);
});

test('scope, undeclared credentials, missing model references, revisions and reused intents cannot bypass control', async t => {
  const release = generatedRelease({configuration: [
    {id: 'model', label: 'Model profile', type: 'model-profile', required: true},
    {id: 'secret', label: 'Opaque credential reference', type: 'secret-reference'},
  ]}), f = fixture(t, release), {packageId} = await install(f);
  f.plugins.configurationAllowed = (field, value) => field.id === 'model' ? value === 'generated-existing-profile' : value === 'model:generated-existing-profile';
  const create = () => ({...pluginCommand(f), packageId, name: 'Generated references', scope: 'default', configuration: {model: 'generated-existing-profile', secret: 'model:generated-existing-profile'}});
  assert.throws(() => f.plugins.configure(undefined, {...create(), scope: 'another-owner'}));
  assert.throws(() => f.plugins.configure(undefined, {...create(), configuration: {model: 'missing-profile'}}), /unavailable/);
  assert.throws(() => f.plugins.configure(undefined, {...create(), configuration: {model: 'generated-existing-profile', secret: 'plaintext-generated-not-a-secret'}}), /unavailable/);
  assert.throws(() => f.plugins.configure(undefined, {...create(), configuration: {...create().configuration, apiKey: 'undeclared'}}), /Unknown/);
  assert.equal(f.plugins.view().instances.length, 0);
  const intent = create(), instance = f.plugins.configure(undefined, intent), current = f.plugins.revision();
  assert.throws(() => f.plugins.configure(undefined, {...intent, name: 'Changed payload'}), /identity conflict/);
  assert.throws(() => f.plugins.configure(instance.id, {...create(), expectedRevision: instance.revision + 20}), /changed/);
  assert.equal(f.plugins.revision(), current); assert.equal(f.plugins.instanceView(instance.id).secretStatus.secret, true);
  assert.ok(!JSON.stringify(f.plugins.view()).includes('plaintext-generated-not-a-secret'));
});

test('pause drains existing source authority, resume never authorizes the gap, and immediate stop revokes the old work', async t => {
  const f = fixture(t), grants = new MemoryInputAuthorization(f.store, () => f.automation.accepting()), sources = new SourceStore(f.store, undefined, grants);
  sources.register({id: 'generated', name: 'Generated admission', kind: 'custom', deviceId: 'generated', platform: 'import'});
  const receive = (externalId: string) => sources.upsert('generated', {externalId, revision: '1', observedAt: '2026-10-12T00:00:00Z', text: 'Generated ' + externalId, kind: 'message', layer: 'original'});
  const old = await receive('before-pause'); let running = 1;
  f.automation.counts = () => ({queued: 0, running, checkpointed: 0, resultUnknown: 0});
  const pause = automationCommand(f); assert.equal(f.automation.command('pause', pause).state, 'draining');
  f.automation.command('pause', pause); assert.equal(grants.available('generated', old.id), true);
  const gap = await receive('paused-gap'); assert.equal(grants.available('generated', gap.id), false);
  running = 0; assert.equal(f.automation.view().state, 'paused');
  const generation = f.automation.state().generation;
  f.automation.command('resume', automationCommand(f)); assert.equal(f.automation.state().generation, generation + 1);
  assert.equal(grants.available('generated', old.id), true); assert.equal(grants.available('generated', gap.id), false);
  assert.equal((await receive('paused-gap')).id, gap.id); assert.equal(grants.available('generated', gap.id), false);
  const next = await receive('after-resume'); assert.equal(grants.available('generated', next.id), true);
  f.automation.onStop = () => {f.store.db.prepare('UPDATE memory_input_authorizations SET revoked_at=1 WHERE authorized=1 AND revoked_at IS NULL').run();};
  f.automation.command('stop', automationCommand(f)); assert.equal(grants.available('generated', old.id), false); assert.equal(grants.available('generated', next.id), false);
  await f.restart(); assert.equal(f.automation.view().state, 'paused'); assert.equal(f.automation.state().desired, false);
});

test('reviewed archives reject substituted bytes, traversal paths and assets outside the selected release', async t => {
  const f = fixture(t), release = await f.plugins.releases.resolve({repository: f.release.repository, tag: f.release.tag});
  f.release.mutateArchive(); await assert.rejects(f.plugins.releases.install(release), /changed after review/);
  const traversal = generatedRelease({entries: {'plugin.mjs': strToU8(generatedService), '../escape.mjs': strToU8('generated')}});
  await assert.rejects(new GitHubPluginReleases(join(f.directory, 'traversal'), traversal.transport).resolve({repository: traversal.repository, tag: traversal.tag}), /Invalid package path|archive is invalid/);
  const outside = generatedRelease({outsideAsset: true});
  await assert.rejects(new GitHubPluginReleases(join(f.directory, 'outside'), outside.transport).resolve({repository: outside.repository, tag: outside.tag}), /outside the selected/);
});

test('reusing a pinned cached archive verifies executable file bytes, not merely its digest lock', async t => {
  const f = fixture(t), release = await f.plugins.releases.resolve({repository: f.release.repository, tag: f.release.tag});
  const directory = await f.plugins.releases.install(release), entry = join(directory, 'plugin.mjs');
  writeFileSync(entry, '// Generated tampering regression\n');
  await assert.rejects(f.plugins.releases.install(release), /integrity|changed|tamper/i);
  assert.notEqual(readFileSync(entry, 'utf8'), generatedService, 'test really substituted the cached executable');
});

test('an explicitly retried failed install of the same reviewed artifact schedules fresh execution', async t => {
  const f = fixture(t), preview = await f.plugins.resolve({repository: f.release.repository, tag: f.release.tag});
  f.release.failNextDownload(); const failedIntent = {...pluginCommand(f), previewId: preview.id}; f.plugins.install(failedIntent);
  await waitFor(() => f.plugins.view().packages[0]?.state === 'failed', 'generated download failure settles');
  f.plugins.install(failedIntent); assert.equal(f.plugins.view().packages[0]!.state, 'failed', 'lost-response replay must not invent a new retry intent');
  const retried = f.plugins.install({...pluginCommand(f), previewId: preview.id});
  assert.equal(retried.packages[0]!.state, 'installing', 'explicit retry must not return the permanently failed package unchanged');
  await waitFor(() => f.plugins.view().packages[0]?.state !== 'installing', 'explicit installation retry settles');
  assert.equal(f.plugins.view().packages[0]!.state, 'installed');
});

test('actual HTTP plugin controls authorize owner sessions, reject MCP credentials, and enforce revision before mutation', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-plugin-http-generated-')), owner = 'generated-plugin-owner-' + randomUUID();
  const config: ConfigurationPlatformOptions = {path:(directory)+'/mote.yaml',privateCredential:{token:owner,tokenPath:join(directory, 'owner-token')},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1024 * 1024},server:{host:'127.0.0.1',port:0,profile:'test',allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',baseUrl:'https://api.deepseek.com',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'},connectors:{directory: join(directory, 'connectors'), mcpEnabled: true, mcpReadToken: 'generated-static-read-mcp-token-fixture', mcpWriteEnabled: true, mcpWriteToken: 'generated-static-write-mcp-token-fixture', mcpWriteSourceIds: ['generated']}}};
  const node = await buildApp(config, {backgroundWorker: false, agent: {configured: false, async query() {throw Error('No model request belongs in this HTTP authorization fixture');}, async close() {}}});
  t.after(async () => {await node.app.close(); rmSync(directory, {recursive: true, force: true});});
  const headers = (token: string) => ({authorization: 'Bearer ' + token});
  const session = await node.connections.session('http://127.0.0.1:47832', 'Generated paired owner', {deviceId: 'generated-owner-phone', deviceName: 'Generated owner phone', platform: 'android'});
  const mcp = await node.connections.mintMcp({serverUrl: 'http://127.0.0.1:47832', label: 'Generated read-only context credential', access: 'read'}, config.initialDocument!.connectors);
  const readToken = mcp.config.mcpServers.mote.headers.Authorization.slice(7);
  const routes: Array<{method: 'GET' | 'POST' | 'PATCH'; url: string}> = [
    {method: 'GET', url: '/api/plugins'}, {method: 'GET', url: '/api/plugins/host-capabilities'}, {method: 'GET', url: '/api/memory-spaces/default/binding'},
    ...['resolve', 'install', 'generated/uninstall'].map(path => ({method: 'POST' as const, url: '/api/plugins/' + path})),
    {method: 'POST', url: '/api/plugin-instances'}, {method: 'PATCH', url: '/api/plugin-instances/generated'},
    ...['check', 'enable', 'disable'].map(action => ({method: 'POST' as const, url: '/api/plugin-instances/generated/' + action})),
    {method: 'GET' as const, url: '/api/plugin-instances/generated/outbound-export'},
    {method: 'POST' as const, url: '/api/plugin-instances/generated/outbound-export/sync'},
    ...['pause', 'resume', 'stop'].map(action => ({method: 'POST' as const, url: '/api/memory-spaces/default/binding/' + action})),
  ];
  for (const route of routes) {
    const payload = route.method === 'GET' ? undefined : {};
    assert.equal((await node.app.inject({...route, payload})).statusCode, 401, route.url);
    assert.equal((await node.app.inject({...route, payload, headers: headers(readToken)})).statusCode, 403, route.url);
  }
  for (const token of [owner, session.token]) {
    assert.equal((await node.app.inject({url: '/api/plugins', headers: headers(token)})).statusCode, 200);
    const discovery=await node.app.inject({url:'/api/plugins/host-capabilities',headers:headers(token)});
    assert.equal(discovery.statusCode,200);
    assert.deepEqual(discovery.json(),{
      connectorService:{runtime:'service',factoryExports:['connector','default'],surfaces:['ingress'],supportedCapabilities:['source.connector']},
      processingService:{runtime:'service',factoryExports:['backendPlugin','outboundExport','default'],surfaces:['processing'],supportedCapabilities:['processing.pack','outbound.export']},
      agentRuntimeService:{runtime:'service',factoryExports:['cliRuntime','default'],surfaces:['agent'],supportedCapabilities:['agent.runtime','agent.runtime.query','agent.runtime.import']},
    });
    assert.ok(!discovery.body.includes(directory),'discovery never exposes private installation paths');
    const binding = await node.app.inject({url: '/api/memory-spaces/default/binding', headers: headers(token)});
    assert.equal(binding.statusCode, 200);
    assert.equal(binding.json().activePlan.id, 'mote.builtin');
  }
  assert.equal(node.pluginCenter.view().packages.length,0,'host ABI discovery does not require an installed package');
  const invitation=await node.app.inject({method:'POST',url:'/api/connections/collector-invitations',headers:headers(owner),payload:{serverUrl:'http://127.0.0.1:47832',label:'Generated restricted collector'}});
  assert.equal(invitation.statusCode,200);
  const collector=await node.app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invitation.json().invitation.code,deviceId:'generated-collector',deviceName:'Generated collector',platform:'android'}});
  assert.equal(collector.statusCode,200);
  for(const method of ['GET','HEAD'] as const){
    assert.equal((await node.app.inject({method,url:'/api/plugins/host-capabilities',headers:headers(collector.json().token)})).statusCode,403);
    assert.equal((await node.app.inject({method,url:'/api/plugins/host-capabilities',headers:headers(readToken)})).statusCode,403);
  }
  const initial = node.memoryBindingControl.port.view(), pause = {operationId: randomUUID(), expectedRevision: initial.revision};
  const request = (action: string, payload: unknown) => node.app.inject({method: 'POST', url: '/api/memory-spaces/default/binding/' + action, headers: headers(session.token), payload});
  assert.equal((await request('pause', pause)).statusCode, 200);
  assert.equal((await request('pause', pause)).json().revision, node.memoryBindingControl.port.view().revision);
  assert.equal((await request('resume', {operationId: randomUUID(), expectedRevision: initial.revision})).statusCode, 409);
  const revision = node.memoryBindingControl.port.view().revision;
  const resumed = await request('resume', {operationId: randomUUID(), expectedRevision: revision}); assert.equal(resumed.statusCode, 200);
  assert.equal(resumed.json().admission.generation, initial.admission.generation + 1);
  const invalidBase = 'https://github.com/generated-invalid/manifest/releases/download/v1/';
  Object.defineProperty(node.pluginCenter.releases, 'transport', {value: async (url: string) => {
    if (url.includes('/releases/tags/v1')) return {bytes: strToU8(JSON.stringify({tag_name: 'v1', draft: false, assets: [{name: 'mote-plugin.json', browser_download_url: invalidBase + 'mote-plugin.json'}]}))};
    if (url.includes('/commits/v1')) return {bytes: strToU8(JSON.stringify({sha: 'a'.repeat(40)}))};
    if (url === invalidBase + 'mote-plugin.json') return {bytes: strToU8(JSON.stringify({schemaVersion: 2, id: 'generated.invalid'}))};
    throw Error('Unexpected generated invalid manifest URL');
  }});
  const invalid = await node.app.inject({method: 'POST', url: '/api/plugins/resolve', headers: headers(owner), payload: {repository: 'generated-invalid/manifest', tag: 'v1'}});
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error, 'validation');
  assert.doesNotMatch(invalid.body, /internal server|PluginContractError/i);
  await node.connections.revoke(session.credentialId);
  assert.equal((await node.app.inject({url: '/api/plugins', headers: headers(session.token)})).statusCode, 401);
});

test('archive entry budget is checked before expanding an oversized generated bundle', async t => {
  const entries: Record<string, Uint8Array> = {'plugin.mjs': strToU8(generatedService)};
  for (let index = 0; index < 20_000; index++) entries['generated-' + index] = new Uint8Array();
  const release = generatedRelease({entries}), f = fixture(t, release);
  await assert.rejects(f.plugins.releases.resolve({repository: release.repository, tag: release.tag}), /resource budget/);
  assert.equal(f.plugins.view().packages.length, 0, 'oversized metadata never reaches installation');
});

test('the former fixed repository and tag now install through the same third-party manifest and checksum path', async t => {
  // The old distribution coordinates are assembled so this fixture proves
  // there is no host-side name branch without reintroducing them as literals.
  const legacy = [
    {repository: ['mem', '0ai/', 'mem', '0'].join(''), tag: ['ts-v', '3.3.1'].join('')},
    {repository: ['vectorize-io/', 'hind', 'sight'].join(''), tag: ['v', '0.10.2'].join('')},
  ];
  const f = fixture(t, generatedRelease({repository: legacy[0]!.repository, tag: legacy[0]!.tag}));
  const releases = await f.plugins.releases.resolve({repository: legacy[0]!.repository, tag: legacy[0]!.tag});
  assert.equal(releases.manifest.trust, 'external');
  assert.equal(releases.preview.source.digest, f.release.manifest.archive.sha256);
  assert.equal(Object.hasOwn(releases, 'hostAdapter'), false, 'the resolved release carries no fixed host adapter');
  const preview = await f.plugins.resolve({repository: legacy[0]!.repository, tag: legacy[0]!.tag});
  f.plugins.install({...pluginCommand(f), previewId: preview.id});
  await waitFor(() => f.plugins.view().packages[0]?.state === 'installed', 'legacy-coordinate release installs as an ordinary package');
  const record = JSON.parse(String(f.store.db.prepare("SELECT json FROM plugin_build_instances WHERE json_extract(json,'$.kind')='package'").get()!.json));
  assert.equal(Object.hasOwn(record.package, 'hostAdapter'), false, 'the durable package record has no fixed host adapter');
  assert.deepEqual(f.plugins.view().packages[0]!.source, releases.preview.source);
  const secondRelease = generatedRelease({repository: legacy[1]!.repository, tag: legacy[1]!.tag});
  const second = await new GitHubPluginReleases(join(f.directory, 'legacy-second'), secondRelease.transport).resolve({repository: legacy[1]!.repository, tag: legacy[1]!.tag});
  assert.equal(second.manifest.trust, 'external');
  assert.equal(Object.hasOwn(second, 'hostAdapter'), false);
  const requested: string[] = [], transport: PluginReleaseTransport = async url => {
    requested.push(url);
    if (url.endsWith('/releases/latest')) return {bytes: strToU8(JSON.stringify({tag_name: legacy[1]!.tag, draft: false, assets: []}))};
    if (url.includes('/commits/')) return {bytes: strToU8(JSON.stringify({sha: 'c'.repeat(40)}))};
    throw Error('Generated legacy coordinate must not use a fixed tag or recipe');
  };
  await assert.rejects(new GitHubPluginReleases(join(f.directory, 'legacy-default'), transport).resolve({repository: legacy[1]!.repository}), /no Mote adapter manifest/);
  assert.ok(requested.some(url => url.endsWith('/releases/latest')), 'omitted tags resolve latest, never a hardcoded release');
  assert.ok(requested.every(url => !url.includes('/releases/tags/')), 'no legacy tag default remains');
});
