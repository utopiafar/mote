import {openTestStore} from './helpers/pg-test-harness.js';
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

async function waitFor(check: () => boolean|Promise<boolean>, description: string) {
  const until = Date.now() + 5000;
  while (!await check()) {assert.ok(Date.now() < until, description); await delay(5);}
}

async function fixture(t: TestContext, release = generatedRelease()) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-plugin-control-generated-'));
  let clock = Date.now(), store: Store, executor: ExecutionEngine, plugins: PluginCenter, automation: MemoryAutomation;
  async function open() {
    store = await openTestStore(directory); executor = new ExecutionEngine(store, () => clock);
    plugins = new PluginCenter(store, executor, new GitHubPluginReleases(join(directory, 'packages'), release.transport), testPluginControl(store));
    plugins.connectorHost = {install: async () => {}, restart: async () => {}, uninstall: async () => {}, inventory: () => []};
    automation = new MemoryAutomation(store, () => clock);await automation.initialize();
  }
  async function close() {await executor.close(); await plugins.close(); await store.close();}
  await open(); t.after(async () => {await close(); rmSync(directory, {recursive: true, force: true});});
  return {
    directory, release, get store() {return store;}, get executor() {return executor;}, get plugins() {return plugins;}, get automation() {return automation;},
    async advance() {clock += 1001; await executor.tick();}, async restart() {await close(); await open();},
    configuration(label = 'one') {return {label};},
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const pluginCommand = async (f: Fixture) => ({operationId: randomUUID(), expectedRevision: await f.plugins.revision()});
const instanceCommand = async (f: Fixture, id: string) => ({operationId: randomUUID(), expectedRevision: (await f.plugins.instanceView(id)).revision});
const automationCommand = async (f: Fixture) => ({operationId: randomUUID(), expectedRevision: (await f.automation.view()).revision});

async function install(f: Fixture) {
  const preview = await f.plugins.resolve({repository: f.release.repository, tag: f.release.tag});
  const command = {...await pluginCommand(f), previewId: preview.id};
  await f.plugins.install(command);
  await waitFor(async () => (await f.plugins.view()).packages[0]?.state !== 'installing', 'generated release installation settles');
  assert.equal((await f.plugins.view()).packages[0]?.state, 'installed');
  return {preview, command, packageId: (await f.plugins.view()).packages[0]!.id};
}

test('releases without supported ingress/processing service contributions or calendar.manage are rejected before install', async t => {
  const invalidService = generatedRelease({contributions: [], capabilities: ['repository']});
  const f1 = await fixture(t, invalidService);
  await assert.rejects(f1.plugins.resolve({repository: invalidService.repository, tag: invalidService.tag}), /runtime that this host does not provide/);

  const retiredWorker = generatedRelease({runtime: 'worker', contributions: [], capabilities: ['repository', 'retrieval']});
  const f2 = await fixture(t, retiredWorker);
  await assert.rejects(f2.plugins.resolve({repository: retiredWorker.repository, tag: retiredWorker.tag}), /runtime that this host does not provide/);
});

test('a generated service plugin installs and follows the same enable, disable, draining and uninstall states as a native build', async t => {
  const f = await fixture(t);
  const preview = await f.plugins.resolve({repository: f.release.repository, tag: f.release.tag});
  assert.equal(preview.runtime, 'service');
  await f.plugins.install({...await pluginCommand(f), previewId: preview.id});
  await waitFor(async () => (await f.plugins.view()).packages[0]?.state === 'installed', 'generated service install settles');
  const pkg = (await f.plugins.view()).packages[0]!;
  assert.equal(pkg.runtime, 'service');
  assert.equal((await f.plugins.buildView(pkg.id)).package, true, 'the installed release is the build source');
  assert.equal((await f.plugins.store.db.get("SELECT count(*) AS count FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname IN ('plugin_packages','plugin_instances','plugin_retired_instances')"))!.count, 0, 'service packages use the build/instance table');

  const instance = await f.plugins.configure(undefined, {...await pluginCommand(f), packageId: pkg.id, name: 'Generated service plugin', scope: 'default', configuration: f.configuration()});
  let build = await f.plugins.buildView(instance.id);
  assert.equal(build.runtime, 'service');
  assert.equal(build.version, '1.0.0');
  assert.equal(build.observed, 'stopped');
  assert.equal(build.desired, null);

  await f.plugins.action(instance.id, 'check', await instanceCommand(f, instance.id));
  await waitFor(async () => (await f.plugins.instanceView(instance.id)).observed !== 'checking', 'generated service capability check settles');
  assert.equal((await f.plugins.instanceView(instance.id)).observed, 'ready');
  build = await f.plugins.buildView(instance.id);
  assert.equal(build.observed, 'stopped', 'a checked build is not active before enable');
  await f.plugins.action(instance.id, 'enable', await instanceCommand(f, instance.id));
  await waitFor(async () => (await f.plugins.buildView(instance.id)).observed === 'active', 'generated service plugin becomes active');
  build = await f.plugins.buildView(instance.id);
  assert.equal(build.observed, 'active');
  assert.equal(build.desired?.version, '1.0.0');
  assert.ok(build.active);

  await f.plugins.action(instance.id, 'disable', await instanceCommand(f, instance.id));
  build = await f.plugins.buildView(instance.id);
  assert.equal(build.observed, 'stopped');
  assert.equal(build.desired, null);

  await f.plugins.action(instance.id, 'enable', await instanceCommand(f, instance.id));
  await waitFor(async () => (await f.plugins.buildView(instance.id)).observed === 'active', 'generated service plugin re-activates');
  f.plugins.references = id => id === instance.id ? ['Active sync retains this instance'] : [];
  await f.plugins.action(instance.id, 'disable', await instanceCommand(f, instance.id));
  build = await f.plugins.buildView(instance.id);
  assert.equal(build.observed, 'draining');
  assert.ok(build.active, 'a retained reference keeps the activation visible while draining');
  await assert.rejects(async () => await f.plugins.uninstall(pkg.id, await pluginCommand(f)), /Disable and migrate/);
  await assert.rejects(f.plugins.retireBuild(instance.id, await pluginCommand(f)), /Disable and release references/);
  assert.equal((await f.plugins.buildView(instance.id)).retired, false);
  f.plugins.references = () => [];
  await f.plugins.action(instance.id, 'enable', await instanceCommand(f, instance.id));
  await waitFor(async () => (await f.plugins.buildView(instance.id)).observed === 'active', 'generated service plugin re-enables before retire');
  await f.plugins.action(instance.id, 'disable', await instanceCommand(f, instance.id));
  await f.plugins.retireBuild(instance.id, await pluginCommand(f));
  assert.equal((await f.plugins.buildView(instance.id)).retired, true);
  await f.plugins.uninstall(pkg.id, await pluginCommand(f));
  assert.equal((await f.plugins.view()).packages.length, 0);
  assert.equal((await f.plugins.buildView(pkg.id)).retired, true);
});

test('fixed GitHub preview, install and lost-response replay remain durable across restart', async t => {
  const f = await fixture(t), {preview, command, packageId} = await install(f);
  assert.deepEqual(preview.source, {repository: f.release.repository, tag: f.release.tag, commit: f.release.commit, digest: f.release.manifest.archive.sha256});
  assert.ok(preview.capabilities.every(capability => capability.state === 'unknown'));
  const downloads = f.release.downloads(), revision = await f.plugins.revision();
  await f.plugins.install(command); assert.equal(await f.plugins.revision(), revision); assert.equal(f.release.downloads(), downloads);
  await f.restart(); await f.plugins.install(command); assert.equal((await f.plugins.view()).packages[0]!.id, packageId); assert.equal(f.release.downloads(), downloads);
  const create = {...await pluginCommand(f), packageId, name: 'Generated instance', scope: 'default', configuration: f.configuration()};
  const instance = await f.plugins.configure(undefined, create);
  assert.deepEqual(await f.plugins.configure(undefined, create), instance); assert.equal((await f.plugins.view()).instances.length, 1);
  assert.equal(instance.desired, false); assert.ok(instance.capabilities.every(value => value.state === 'unknown'));
  await assert.rejects(async () => await f.plugins.action(instance.id, 'enable', await instanceCommand(f, instance.id)), /unavailable/);
  const check = await instanceCommand(f, instance.id); await f.plugins.action(instance.id, 'check', check);
  await waitFor(async () => (await f.plugins.instanceView(instance.id)).observed !== 'checking', 'generated service check completes');
  await f.plugins.action(instance.id, 'check', check);
  const enable = await instanceCommand(f, instance.id); await f.plugins.action(instance.id, 'enable', enable); await f.plugins.action(instance.id, 'enable', enable);
  await waitFor(async () => (await f.plugins.instanceView(instance.id)).observed === 'ready', 'generated service enable settles');
  assert.equal((await f.plugins.instanceView(instance.id)).desired, true);
  await f.restart(); assert.equal((await f.plugins.instanceView(instance.id)).desired, true);
});

test('scope, undeclared credentials, missing model references, revisions and reused intents cannot bypass control', async t => {
  const release = generatedRelease({configuration: [
    {id: 'model', label: 'Model profile', type: 'model-profile', required: true},
    {id: 'secret', label: 'Opaque credential reference', type: 'secret-reference'},
  ]}), f = await fixture(t, release), {packageId} = await install(f);
  f.plugins.configurationAllowed = (field, value) => field.id === 'model' ? value === 'generated-existing-profile' : value === 'model:generated-existing-profile';
  const create = async () => ({...await pluginCommand(f), packageId, name: 'Generated references', scope: 'default', configuration: {model: 'generated-existing-profile', secret: 'model:generated-existing-profile'}});
  await assert.rejects(async () => await f.plugins.configure(undefined, {...await create(), scope: 'another-owner'}));
  await assert.rejects(async () => await f.plugins.configure(undefined, {...await create(), configuration: {model: 'missing-profile'}}), /unavailable/);
  await assert.rejects(async () => await f.plugins.configure(undefined, {...await create(), configuration: {model: 'generated-existing-profile', secret: 'plaintext-generated-not-a-secret'}}), /unavailable/);
  await assert.rejects(async () => await f.plugins.configure(undefined, {...await create(), configuration: {...(await create()).configuration, apiKey: 'undeclared'}}), /Unknown/);
  assert.equal((await f.plugins.view()).instances.length, 0);
  const intent = await create(), instance = await f.plugins.configure(undefined, intent), current = await f.plugins.revision();
  await assert.rejects(async () => await f.plugins.configure(undefined, {...intent, name: 'Changed payload'}), /identity conflict/);
  await assert.rejects(async () => await f.plugins.configure(instance.id, {...await create(), expectedRevision: instance.revision + 20}), /changed/);
  assert.equal(await f.plugins.revision(), current); assert.equal((await f.plugins.instanceView(instance.id)).secretStatus.secret, true);
  assert.ok(!JSON.stringify(await f.plugins.view()).includes('plaintext-generated-not-a-secret'));
});

test('pause drains existing source authority, resume never authorizes the gap, and immediate stop revokes the old work', async t => {
  const f = await fixture(t), grants = new MemoryInputAuthorization(f.store, async () => await f.automation.accepting()), sources = new SourceStore(f.store, undefined, grants);
  await sources.register({id: 'generated', name: 'Generated admission', kind: 'custom', deviceId: 'generated', platform: 'import'});
  const receive = (externalId: string) => sources.upsert('generated', {externalId, revision: '1', observedAt: '2026-10-12T00:00:00Z', text: 'Generated ' + externalId, kind: 'message', layer: 'original'});
  const old = await receive('before-pause'); let running = 1;
  f.automation.counts = () => ({queued: 0, running, checkpointed: 0, resultUnknown: 0});
  const pause = await automationCommand(f); assert.equal((await f.automation.command('pause', pause)).state, 'draining');
  await f.automation.command('pause', pause); assert.equal(await grants.available('generated', old.id), true);
  const gap = await receive('paused-gap'); assert.equal(await grants.available('generated', gap.id), false);
  running = 0; assert.equal((await f.automation.view()).state, 'paused');
  const generation = (await f.automation.state()).generation;
  await f.automation.command('resume', await automationCommand(f)); assert.equal((await f.automation.state()).generation, generation + 1);
  assert.equal(await grants.available('generated', old.id), true); assert.equal(await grants.available('generated', gap.id), false);
  assert.equal((await receive('paused-gap')).id, gap.id); assert.equal(await grants.available('generated', gap.id), false);
  const next = await receive('after-resume'); assert.equal(await grants.available('generated', next.id), true);
  f.automation.onStop = async () => {await f.store.db.run('UPDATE memory_input_authorizations SET revoked_at=now() WHERE authorized=true AND revoked_at IS NULL');};
  await f.automation.command('stop', await automationCommand(f)); assert.equal(await grants.available('generated', old.id), false); assert.equal(await grants.available('generated', next.id), false);
  await f.restart(); assert.equal((await f.automation.view()).state, 'paused'); assert.equal((await f.automation.state()).desired, false);
});

test('reviewed archives reject substituted bytes, traversal paths and assets outside the selected release', async t => {
  const f = await fixture(t), release = await f.plugins.releases.resolve({repository: f.release.repository, tag: f.release.tag});
  f.release.mutateArchive(); await assert.rejects(f.plugins.releases.install(release), /changed after review/);
  const traversal = generatedRelease({entries: {'plugin.mjs': strToU8(generatedService), '../escape.mjs': strToU8('generated')}});
  await assert.rejects(new GitHubPluginReleases(join(f.directory, 'traversal'), traversal.transport).resolve({repository: traversal.repository, tag: traversal.tag}), /Invalid package path|archive is invalid/);
  const outside = generatedRelease({outsideAsset: true});
  await assert.rejects(new GitHubPluginReleases(join(f.directory, 'outside'), outside.transport).resolve({repository: outside.repository, tag: outside.tag}), /outside the selected/);
});

test('reusing a pinned cached archive verifies executable file bytes, not merely its digest lock', async t => {
  const f = await fixture(t), release = await f.plugins.releases.resolve({repository: f.release.repository, tag: f.release.tag});
  const directory = await f.plugins.releases.install(release), entry = join(directory, 'plugin.mjs');
  writeFileSync(entry, '// Generated tampering regression\n');
  await assert.rejects(f.plugins.releases.install(release), /integrity|changed|tamper/i);
  assert.notEqual(readFileSync(entry, 'utf8'), generatedService, 'test really substituted the cached executable');
});

test('an explicitly retried failed install of the same reviewed artifact schedules fresh execution', async t => {
  const f = await fixture(t), preview = await f.plugins.resolve({repository: f.release.repository, tag: f.release.tag});
  f.release.failNextDownload(); const failedIntent = {...await pluginCommand(f), previewId: preview.id}; await f.plugins.install(failedIntent);
  await waitFor(async () => (await f.plugins.view()).packages[0]?.state === 'failed', 'generated download failure settles');
  await f.plugins.install(failedIntent); assert.equal((await f.plugins.view()).packages[0]!.state, 'failed', 'lost-response replay must not invent a new retry intent');
  const retried = await f.plugins.install({...await pluginCommand(f), previewId: preview.id});
  assert.equal(retried.packages[0]!.state, 'installing', 'explicit retry must not return the permanently failed package unchanged');
  await waitFor(async () => (await f.plugins.view()).packages[0]?.state !== 'installing', 'explicit installation retry settles');
  assert.equal((await f.plugins.view()).packages[0]!.state, 'installed');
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
      connectorService:{runtime:'service',factoryExports:['apply','connector','default'],surfaces:['ingress'],supportedCapabilities:['source.connector']},
      processingService:{runtime:'service',factoryExports:['apply','backendPlugin','outboundExport','default'],surfaces:['processing'],supportedCapabilities:['processing.pack','outbound.export']},
      agentRuntimeService:{runtime:'service',factoryExports:['apply','cliRuntimeDriver','default'],surfaces:['agent'],supportedCapabilities:['agent.runtime','agent.runtime.query','agent.runtime.import','agent.tools','agent.plugin']},
    });
    assert.ok(!discovery.body.includes(directory),'discovery never exposes private installation paths');
    const binding = await node.app.inject({url: '/api/memory-spaces/default/binding', headers: headers(token)});
    assert.equal(binding.statusCode, 200);
    assert.equal(binding.json().activePlan.id, 'mote.builtin');
  }
  assert.equal((await node.pluginCenter.view()).packages.length,0,'host ABI discovery does not require an installed package');
  const invitation=await node.app.inject({method:'POST',url:'/api/connections/collector-invitations',headers:headers(owner),payload:{serverUrl:'http://127.0.0.1:47832',label:'Generated restricted collector'}});
  assert.equal(invitation.statusCode,200);
  const collector=await node.app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invitation.json().invitation.code,deviceId:'generated-collector',deviceName:'Generated collector',platform:'android'}});
  assert.equal(collector.statusCode,200);
  for(const method of ['GET','HEAD'] as const){
    assert.equal((await node.app.inject({method,url:'/api/plugins/host-capabilities',headers:headers(collector.json().token)})).statusCode,403);
    assert.equal((await node.app.inject({method,url:'/api/plugins/host-capabilities',headers:headers(readToken)})).statusCode,403);
  }
  const initial = await node.memoryBindingControl.port.view(), pause = {operationId: randomUUID(), expectedRevision: initial.revision};
  const request = (action: string, payload: unknown) => node.app.inject({method: 'POST', url: '/api/memory-spaces/default/binding/' + action, headers: headers(session.token), payload});
  assert.equal((await request('pause', pause)).statusCode, 200);
  assert.equal((await request('pause', pause)).json().revision, (await node.memoryBindingControl.port.view()).revision);
  assert.equal((await request('resume', {operationId: randomUUID(), expectedRevision: initial.revision})).statusCode, 409);
  const revision = (await node.memoryBindingControl.port.view()).revision;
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
  const release = generatedRelease({entries}), f = await fixture(t, release);
  await assert.rejects(f.plugins.releases.resolve({repository: release.repository, tag: release.tag}), /resource budget/);
  assert.equal((await f.plugins.view()).packages.length, 0, 'oversized metadata never reaches installation');
});

test('the former fixed repository and tag now install through the same third-party manifest and checksum path', async t => {
  // The old distribution coordinates are assembled so this fixture proves
  // there is no host-side name branch without reintroducing them as literals.
  const legacy = [
    {repository: ['mem', '0ai/', 'mem', '0'].join(''), tag: ['ts-v', '3.3.1'].join('')},
    {repository: ['vectorize-io/', 'hind', 'sight'].join(''), tag: ['v', '0.10.2'].join('')},
  ];
  const f = await fixture(t, generatedRelease({repository: legacy[0]!.repository, tag: legacy[0]!.tag}));
  const releases = await f.plugins.releases.resolve({repository: legacy[0]!.repository, tag: legacy[0]!.tag});
  assert.equal(releases.manifest.trust, 'external');
  assert.equal(releases.preview.source.digest, f.release.manifest.archive.sha256);
  assert.equal(Object.hasOwn(releases, 'hostAdapter'), false, 'the resolved release carries no fixed host adapter');
  const preview = await f.plugins.resolve({repository: legacy[0]!.repository, tag: legacy[0]!.tag});
  await f.plugins.install({...await pluginCommand(f), previewId: preview.id});
  await waitFor(async () => (await f.plugins.view()).packages[0]?.state === 'installed', 'legacy-coordinate release installs as an ordinary package');
  const record = JSON.parse(String((await f.store.db.get("SELECT metadata_json::text AS json FROM plugin_control_state WHERE kind='plugin_build_instance' AND (metadata_json#>>'{kind}')='package'"))!.json));
  assert.equal(Object.hasOwn(record.package, 'hostAdapter'), false, 'the durable package record has no fixed host adapter');
  assert.deepEqual((await f.plugins.view()).packages[0]!.source, releases.preview.source);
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

test('upgrading to a new digest auto-retires disabled unreferenced siblings while preserving rollback and live connector ownership', async t => {
  const v1 = generatedRelease({
    tag: 'v1.0.0',
    entries: {'plugin.mjs': strToU8(`export default { apiVersion: 1, id: 'generated.fixed-release', sourceKinds: ['generated'], create() { return { init() {}, close() {} }; } };\n// rev 1\n`)},
  });
  const v2 = generatedRelease({
    tag: 'v1.0.1',
    entries: {'plugin.mjs': strToU8(`export default { apiVersion: 1, id: 'generated.fixed-release', sourceKinds: ['generated'], create() { return { init() {}, close() {} }; } };\n// rev 2\n`)},
  });
  const v3 = generatedRelease({
    tag: 'v1.0.2',
    entries: {'plugin.mjs': strToU8(`export default { apiVersion: 1, id: 'generated.fixed-release', sourceKinds: ['generated'], create() { return { init() {}, close() {} }; } };\n// rev 3\n`)},
  });
  const otherRepo = generatedRelease({
    repository: 'generated-other/mote-adapter',
    tag: 'v1.0.0',
    entries: {'plugin.mjs': strToU8(`export default { apiVersion: 1, id: 'generated.fixed-release', sourceKinds: ['generated'], create() { return { init() {}, close() {} }; } };\n// other repo\n`)},
  });
  const releasesByKey = [v1, v2, v3, otherRepo];
  const combinedTransport: PluginReleaseTransport = async url => {
    for (const candidate of releasesByKey) {
      if (url.includes(`/${candidate.repository}/`) && url.includes(candidate.tag)) return candidate.transport(url);
    }
    throw new Error('Unexpected fixture URL: ' + url);
  };
  const f = await fixture(t, {...v1, transport: combinedTransport});
  const stoppedConnectors: string[] = [];
  const retiredIds: string[] = [];
  const installedConnectors = new Set<string>();
  f.plugins.connectorHost = {
    install: async manifest => { installedConnectors.add(manifest.id); },
    known: id => installedConnectors.has(id),
    restart: async id => { installedConnectors.add(id); },
    stop: async id => { stoppedConnectors.push(id); },
    inventory: () => [...installedConnectors].map(id => ({id, active: true})),
  };
  f.plugins.retired = id => { retiredIds.push(id); };

  const installTag = async (repository: string, tag: string) => {
    const preview = await f.plugins.resolve({repository, tag});
    const pkgId = `generated.fixed-release@${preview.source.digest}`;
    await f.plugins.install({...await pluginCommand(f), previewId: preview.id});
    await waitFor(async () => (await f.plugins.view()).packages.some(p => p.id === pkgId && p.state === 'installed'), `install ${repository}@${tag} settles`);
    return pkgId;
  };
  const configureAndEnable = async (packageId: string, name: string) => {
    const inst = await f.plugins.configure(undefined, {...await pluginCommand(f), packageId, name, scope: 'default', configuration: f.configuration()});
    await f.plugins.action(inst.id, 'check', await instanceCommand(f, inst.id));
    await waitFor(async () => (await f.plugins.instanceView(inst.id)).observed === 'ready', `check ${name} completes`);
    await f.plugins.action(inst.id, 'enable', await instanceCommand(f, inst.id));
    await waitFor(async () => (await f.plugins.buildView(inst.id)).observed === 'active', `enable ${name} settles`);
    return inst.id;
  };

  // 1. Different repository with the same manifest.id is never retired by sibling upgrades.
  const otherPkgId = await installTag(otherRepo.repository, otherRepo.tag);
  const v1PkgId = await installTag(v1.repository, v1.tag);
  const v1InstId = await configureAndEnable(v1PkgId, 'Generated v1');
  assert.equal((await f.plugins.view()).packages.some(p => p.id === otherPkgId), true, 'other repository package stays untouched');

  // 2. Blue-green upgrade: installing v2 keeps active v1 alive.
  const v2PkgId = await installTag(v2.repository, v2.tag);
  assert.deepEqual((await f.plugins.view()).packages.map(p => p.id).sort(), [otherPkgId, v1PkgId, v2PkgId].sort());

  // Enable v2 while v1 is still enabled -> v1 stays alive until disabled.
  const v2InstId = await configureAndEnable(v2PkgId, 'Generated v2');
  assert.equal((await f.plugins.buildView(v1PkgId)).retired, false, 'active v1 is not retired before owner disables it');

  // Retaining a reference on v1 prevents retirement while draining.
  f.plugins.references = id => id === v1InstId ? ['Retained reference'] : [];
  await f.plugins.action(v1InstId, 'disable', await instanceCommand(f, v1InstId));
  assert.equal((await f.plugins.buildView(v1InstId)).observed, 'draining');
  assert.equal((await f.plugins.buildView(v1PkgId)).retired, false, 'draining v1 is not auto-retired while referenced');

  // Re-enable, release references, then disable v1 while v2 is active -> v1 auto-retires without stopping v2's live connector.
  f.plugins.references = () => [];
  await f.plugins.action(v1InstId, 'enable', await instanceCommand(f, v1InstId));
  await waitFor(async () => (await f.plugins.buildView(v1InstId)).observed === 'active', 'v1 re-activates');
  stoppedConnectors.length = 0;
  await f.plugins.action(v1InstId, 'disable', await instanceCommand(f, v1InstId));
  await waitFor(() => retiredIds.includes(v1InstId), 'v1 retired callback fires');
  assert.equal((await f.plugins.buildView(v1PkgId)).retired, true, 'superseded v1 package is auto-retired on disable');
  assert.equal((await f.plugins.buildView(v1InstId)).retired, true, 'superseded v1 instance is auto-retired on disable');
  assert.deepEqual(stoppedConnectors, [], 'disabling superseded v1 does not stop the shared live connector owned by v2');
  assert.deepEqual((await f.plugins.view()).packages.map(p => p.id).sort(), [otherPkgId, v2PkgId].sort());

  // 3. Stop-first upgrade preserves rollback until v3 actually becomes ready.
  const v3PkgId = await installTag(v3.repository, v3.tag);
  await f.plugins.action(v2InstId, 'disable', await instanceCommand(f, v2InstId));
  assert.equal((await f.plugins.buildView(v2PkgId)).retired, false, 'v2 stays unretired for rollback until v3 has an active instance');
  assert.equal((await f.plugins.buildView(v2InstId)).retired, false);
  const v3InstId = await configureAndEnable(v3PkgId, 'Generated v3');
  assert.equal((await f.plugins.buildView(v2PkgId)).retired, true, 'v2 auto-retires once v3 becomes ready');
  assert.equal((await f.plugins.buildView(v2InstId)).retired, true);
  assert.ok(retiredIds.includes(v2InstId));
  assert.deepEqual((await f.plugins.view()).packages.map(p => p.id).sort(), [otherPkgId, v3PkgId].sort());

  // 4. Disabling the sole remaining digest of a package does not auto-retire it; reinstalling an older digest when v3 is disabled retires v3 on install.
  await f.plugins.action(v3InstId, 'disable', await instanceCommand(f, v3InstId));
  assert.equal((await f.plugins.buildView(v3PkgId)).retired, false, 'sole installed package is not retired when disabled');
  const reinstalledV1PkgId = await installTag(v1.repository, v1.tag);
  assert.equal(reinstalledV1PkgId, v1PkgId);
  await waitFor(() => retiredIds.includes(v3InstId), 'v3 retired callback fires after new install commits');
  assert.equal((await f.plugins.buildView(v3PkgId)).retired, true, 'disabled v3 auto-retires when a new digest finishes installing');
  assert.equal((await f.plugins.buildView(v3InstId)).retired, true);
  assert.deepEqual((await f.plugins.view()).packages.map(p => p.id).sort(), [otherPkgId, v1PkgId].sort());
});

test('upgrade activation fault isolation: failed activation keeps predecessor connector, commit failure rolls back retirements, throwing observer keeps replacement active, and selectBuild replay is idempotent', async t => {
  const v1 = generatedRelease({
    tag: 'v1.0.0',
    entries: {'plugin.mjs': strToU8(`export default { apiVersion: 1, id: 'generated.fixed-release', sourceKinds: ['generated'], create() { return { init() {}, close() {} }; } };\n// fault rev 1\n`)},
  });
  const v2 = generatedRelease({
    tag: 'v1.0.1',
    entries: {'plugin.mjs': strToU8(`export default { apiVersion: 1, id: 'generated.fixed-release', sourceKinds: ['generated'], create() { return { init() {}, close() {} }; } };\n// fault rev 2\n`)},
  });
  const v3 = generatedRelease({
    tag: 'v1.0.2',
    entries: {'plugin.mjs': strToU8(`export default { apiVersion: 1, id: 'generated.fixed-release', sourceKinds: ['generated'], create() { return { init() {}, close() {} }; } };\n// fault rev 3\n`)},
  });
  const releasesByKey = [v1, v2, v3];
  const combinedTransport: PluginReleaseTransport = async url => {
    for (const candidate of releasesByKey) {
      if (url.includes(`/${candidate.repository}/`) && url.includes(candidate.tag)) return candidate.transport(url);
    }
    throw new Error('Unexpected fixture URL: ' + url);
  };
  const f = await fixture(t, {...v1, transport: combinedTransport});
  const stoppedConnectors: string[] = [];
  const installedConnectors = new Set<string>();
  let failNextRestart = false;
  f.plugins.connectorHost = {
    install: async manifest => { installedConnectors.add(manifest.id); },
    known: id => installedConnectors.has(id),
    restart: async id => {
      if (failNextRestart) { failNextRestart = false; throw new Error('injected_restart_failure'); }
      installedConnectors.add(id);
    },
    stop: async id => { stoppedConnectors.push(id); },
    inventory: () => [...installedConnectors].map(id => ({id, active: true})),
  };

  const installTag = async (tag: string) => {
    const preview = await f.plugins.resolve({repository: v1.repository, tag});
    const pkgId = `generated.fixed-release@${preview.source.digest}`;
    await f.plugins.install({...await pluginCommand(f), previewId: preview.id});
    await waitFor(async () => (await f.plugins.view()).packages.some(p => p.id === pkgId && p.state === 'installed'), `install ${tag} settles`);
    return pkgId;
  };
  const configureAndCheck = async (packageId: string, name: string) => {
    const inst = await f.plugins.configure(undefined, {...await pluginCommand(f), packageId, name, scope: 'default', configuration: f.configuration()});
    await f.plugins.action(inst.id, 'check', await instanceCommand(f, inst.id));
    await waitFor(async () => (await f.plugins.instanceView(inst.id)).observed === 'ready', `check ${name} completes`);
    return inst.id;
  };

  // 1. Failed activation of v2 must NOT stop the live connector owned by active v1.
  const v1PkgId = await installTag(v1.tag);
  const v1InstId = await configureAndCheck(v1PkgId, 'Fault v1');
  await f.plugins.action(v1InstId, 'enable', await instanceCommand(f, v1InstId));
  await waitFor(async () => (await f.plugins.buildView(v1InstId)).observed === 'active', 'v1 becomes active');

  const v2PkgId = await installTag(v2.tag);
  const v2InstId = await configureAndCheck(v2PkgId, 'Fault v2');
  stoppedConnectors.length = 0;
  failNextRestart = true;
  await f.plugins.action(v2InstId, 'enable', await instanceCommand(f, v2InstId));
  await waitFor(async () => (await f.plugins.instanceView(v2InstId)).observed === 'blocked', 'failed v2 settles to blocked');
  assert.deepEqual(stoppedConnectors, [], 'failed replacement activation must not stop the connector still owned by v1');
  assert.equal((await f.plugins.buildView(v1PkgId)).retired, false, 'v1 stays unretired after v2 activation failure');
  assert.equal((await f.plugins.buildView(v1InstId)).observed, 'active');

  // 2. Persistence failure during readiness+retirement commit rolls back v1 retirement atomically.
  await f.plugins.action(v1InstId, 'disable', await instanceCommand(f, v1InstId));
  assert.equal((await f.plugins.buildView(v1PkgId)).retired, false, 'v1 stays available for rollback before v2 succeeds');
  // Re-verify v2 so enable is allowed after prior blocked state.
  await f.plugins.action(v2InstId, 'check', await instanceCommand(f, v2InstId));
  await waitFor(async () => (await f.plugins.instanceView(v2InstId)).observed === 'ready', 'v2 re-check completes');
  // Trigger aborts bump() ONLY after retireSupersededPackages has marked v1 retired inside the transaction.
  // Because ROLLBACK un-retires v1, the catch block's subsequent blocked-state bump succeeds cleanly.
  await f.store.db.exec(`CREATE FUNCTION fail_plugin_bump() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.key='plugin-center-revision' AND EXISTS (SELECT 1 FROM plugin_control_state WHERE id='pbi:${v1PkgId}' AND kind='plugin_build_instance' AND (metadata_json->>'retired')::boolean) THEN RAISE EXCEPTION 'injected_commit_failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_plugin_bump BEFORE UPDATE ON runtime_state FOR EACH ROW EXECUTE FUNCTION fail_plugin_bump();`);
  await f.plugins.action(v2InstId, 'enable', await instanceCommand(f, v2InstId));
  await waitFor(async () => (await f.plugins.instanceView(v2InstId)).observed === 'blocked' && (await f.plugins.instanceView(v2InstId)).issues.includes('injected_commit_failure'), 'v2 rolls back commit failure to blocked');
  await f.store.db.exec(`DROP TRIGGER fail_plugin_bump ON runtime_state; DROP FUNCTION fail_plugin_bump();`);
  assert.equal((await f.plugins.buildView(v1PkgId)).retired, false, 'atomic transaction rollback leaves v1 unretired when readiness commit fails');
  assert.equal((await f.plugins.buildView(v1InstId)).retired, false);

  // 3. Throwing retired observer runs post-commit outside activation cleanup so v2 stays active.
  let observerCalls = 0;
  f.plugins.retired = () => { observerCalls++; throw new Error('injected_observer_failure'); };
  await f.plugins.action(v2InstId, 'check', await instanceCommand(f, v2InstId));
  await waitFor(async () => (await f.plugins.instanceView(v2InstId)).observed === 'ready', 'v2 check completes before observer test');
  stoppedConnectors.length = 0;
  await f.plugins.action(v2InstId, 'enable', await instanceCommand(f, v2InstId));
  await waitFor(async () => (await f.plugins.buildView(v2InstId)).observed === 'active', 'v2 stays active despite throwing retired observer');
  assert.equal(observerCalls, 1, 'post-commit retired observer was invoked once');
  assert.equal((await f.plugins.buildView(v1PkgId)).retired, true, 'v1 retired atomically with v2 readiness');
  assert.equal((await f.plugins.instanceView(v2InstId)).desired, true, 'observer error never rolls back or disables v2');
  assert.deepEqual(stoppedConnectors, [], 'observer error never triggers connector stop on active v2');

  // 4. selectBuild disable retires superseded sibling and idempotent replay returns the same retired view.
  f.plugins.retired = undefined;
  const v3PkgId = await installTag(v3.tag);
  const v3InstId = await configureAndCheck(v3PkgId, 'Fault v3');
  await f.plugins.action(v3InstId, 'enable', await instanceCommand(f, v3InstId));
  await waitFor(async () => (await f.plugins.buildView(v3InstId)).observed === 'active', 'v3 becomes active');
  const selectDisable = {operationId: randomUUID(), expectedRevision: (await f.plugins.buildView(v2InstId)).revision, selection: null};
  const disabled = await f.plugins.selectBuild(v2InstId, selectDisable);
  assert.equal(disabled.retired, true, 'selectBuild disable auto-retires superseded v2');
  assert.equal((await f.plugins.buildView(v2PkgId)).retired, true);
  const replayed = await f.plugins.selectBuild(v2InstId, selectDisable);
  assert.deepEqual(replayed, disabled, 'replaying selectBuild disable is idempotent');
  assert.deepEqual((await f.plugins.view()).packages.map(p => p.id), [v3PkgId]);

  // 5. Idempotent replay of action('disable') after auto-retire returns the same view without error.
  const v1AgainPkgId = await installTag(v1.tag);
  const v1AgainInstId = await configureAndCheck(v1AgainPkgId, 'Fault v1 replay');
  await f.plugins.action(v1AgainInstId, 'enable', await instanceCommand(f, v1AgainInstId));
  await waitFor(async () => (await f.plugins.buildView(v1AgainInstId)).observed === 'active', 'reinstalled v1 becomes active');
  const actionDisable = await instanceCommand(f, v3InstId);
  const firstDisabledView = await f.plugins.action(v3InstId, 'disable', actionDisable);
  assert.equal((await f.plugins.buildView(v3PkgId)).retired, true, 'v3 auto-retired on action disable');
  const replayedActionView = await f.plugins.action(v3InstId, 'disable', actionDisable);
  assert.deepEqual(replayedActionView, firstDisabledView, 'replaying action disable after auto-retire is idempotent');
});
