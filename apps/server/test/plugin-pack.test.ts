import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {zipSync} from 'fflate';
import {packPlugin} from '../../../scripts/plugin-pack.mjs';
import {releaseCompatibilityFailures, validatePackage} from '../../../scripts/plugin-validate.mjs';
import {GitHubPluginReleases, pluginManifestSchema, validatePluginArchive} from '../src/plugin-release.js';
import type {PluginManifest} from '../src/plugin-release.js';

const manifest = {
  schemaVersion: 1, id: 'generated.pack', name: 'Generated pack', version: '1.0.0', trust: 'official',
  runtime: 'service', entry: 'main.mjs', archive: {asset: 'plugin.zip', sha256: '0'.repeat(64)},
  contributions: [{id: 'generated.pack.ingress', version: '1', surface: 'ingress', runtime: 'service', entry: 'main.mjs', capabilities: ['source.connector']}],
  capabilities: ['source.connector'], configuration: [], dependencies: [], access: ['generated fixture only'],
} satisfies PluginManifest;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'mote-plugin-pack-'));
  const payload = join(directory, 'payload'), out = join(directory, 'out');
  mkdirSync(payload);
  writeFileSync(join(payload, 'main.mjs'), 'export default { kind: "generated-ingress" };\n');
  writeFileSync(join(payload, 'extra.json'), '{"generated":true}\n');
  writeFileSync(join(directory, 'mote-plugin.json'), JSON.stringify(manifest));
  return {directory, payload, out};
}

test('pack produces a deterministic external manifest and ZIP payload without a manifest self-reference', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  const first = await packPlugin({manifestPath: join(f.directory, 'mote-plugin.json'), payload: f.payload, out: f.out, manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive});
  const secondOut = join(f.directory, 'out2');
  const second = await packPlugin({manifestPath: join(f.directory, 'mote-plugin.json'), payload: f.payload, out: secondOut, manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive});
  assert.equal(first.digest, second.digest);
  assert.deepEqual(readFileSync(first.zipPath), readFileSync(second.zipPath));
  assert.ok(first.entries.includes('main.mjs') && first.entries.includes('extra.json'));
  assert.ok(!first.entries.includes('mote-plugin.json'));
  assert.equal(first.manifest.archive.sha256, first.digest);
  assert.doesNotThrow(() => validatePluginArchive(readFileSync(first.zipPath), first.manifest));
});

test('ZIP bytes are independent of the packing timezone and the consumer budget is enforced', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  const child = join(f.directory, 'pack-child.mjs');
  const packUrl = pathToFileURL(new URL('../../../scripts/plugin-pack.mjs', import.meta.url).pathname).href;
  const releaseUrl = pathToFileURL(new URL('../src/plugin-release.ts', import.meta.url).pathname).href;
  writeFileSync(child, `import {packPlugin} from ${JSON.stringify(packUrl)};\nimport {pluginManifestSchema, validatePluginArchive} from ${JSON.stringify(releaseUrl)};\nconst result=await packPlugin({manifestPath:process.argv[2],payload:process.argv[3],out:process.argv[4],manifestSchema:pluginManifestSchema,validateArchive:validatePluginArchive});\nconsole.log(result.digest);\n`);
  const digests = ['America/Los_Angeles', 'UTC'].map((tz, index) => execFileSync(process.execPath, ['--import', 'tsx', child, join(f.directory, 'mote-plugin.json'), f.payload, join(f.directory, 'tz-' + index)], {env: {...process.env, TZ: tz}, encoding: 'utf8'}).trim());
  assert.equal(digests[0], digests[1]);
  writeFileSync(join(f.payload, 'oversized.mjs'), '');
  truncateSync(join(f.payload, 'oversized.mjs'), 65 * 1024 * 1024);
  await assert.rejects(packPlugin({manifestPath: join(f.directory, 'mote-plugin.json'), payload: f.payload, out: join(f.directory, 'budget-out'), manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive}), /resource budget/);
});

test('pack rejects an output symlink resolving into the payload', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  mkdirSync(join(f.payload, 'release'));
  const outside = join(f.directory, 'outside');
  symlinkSync(f.payload, outside);
  await assert.rejects(packPlugin({manifestPath: join(f.directory, 'mote-plugin.json'), payload: f.payload, out: outside, manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive}), /outside the payload/);
});

test('validatePackage accepts matching bytes and rejects a tampered ZIP', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  const packed = await packPlugin({manifestPath: join(f.directory, 'mote-plugin.json'), payload: f.payload, out: f.out, manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive});
  const contract = {pluginManifestSchema, validatePluginArchive};
  assert.equal((await validatePackage({manifestPath: packed.manifestPath, zipPath: packed.zipPath, releaseContract: contract})).ok, true);
  const tampered = join(f.directory, 'tampered.zip');
  writeFileSync(tampered, Buffer.concat([readFileSync(packed.zipPath), Buffer.from([0])]));
  const result = await validatePackage({manifestPath: packed.manifestPath, zipPath: tampered, releaseContract: contract});
  assert.equal(result.ok, false);
  assert.ok(result.failures.some(failure => failure.code === 'digest_mismatch'));
});

test('validatePackage names a missing capability or dependency declaration and its fix', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  const omitted = {...manifest, capabilities: [], contributions: [
    {id: 'generated.pack.processor', version: '1', surface: 'processing' as const, runtime: 'service' as const, entry: 'main.mjs',
      requires: [{kind: 'service' as const, id: 'generated.reader', version: '1'}], capabilities: ['processing.pack']},
  ]};
  writeFileSync(join(f.directory, 'mote-plugin.json'), JSON.stringify(omitted));
  const packed = await packPlugin({manifestPath: join(f.directory, 'mote-plugin.json'), payload: f.payload, out: f.out, manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive});
  const result = await validatePackage({manifestPath: packed.manifestPath, zipPath: packed.zipPath, releaseContract: {pluginManifestSchema, validatePluginArchive}});
  assert.equal(result.ok, false);
  const dependency = result.failures.find(failure => failure.code === 'missing_dependency');
  assert.ok(dependency, 'the omitted service requirement produces a missing-dependency diagnostic');
  assert.equal(dependency.contributionId, 'generated.pack.processor');
  assert.deepEqual(dependency.dependency, {kind: 'service', id: 'generated.reader', version: '1'});
  assert.match(String(dependency.message), /"generated\.reader"/);
  assert.match(String(dependency.remediation), /"generated\.reader"/);
  const capability = result.failures.find(failure => failure.code === 'undeclared_capability');
  assert.ok(capability, 'the omitted package-level capability produces an undeclared-capability diagnostic');
  assert.equal(capability.capability, 'processing.pack');
  assert.equal(capability.contributionId, 'generated.pack.processor');
  assert.match(String(capability.message), /processing\.pack/);
  assert.match(String(capability.remediation), /"capabilities"/);
});

test('pack rejects an output tree inside the payload and an invalid calendar declaration', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  await assert.rejects(packPlugin({manifestPath: join(f.directory, 'mote-plugin.json'), payload: f.payload, out: join(f.payload, 'dist'), manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive}), /outside the payload/);
  writeFileSync(join(f.directory, 'bad.json'), JSON.stringify({...manifest, runtime: 'worker', capabilities: ['calendar.manage']}));
  await assert.rejects(packPlugin({manifestPath: join(f.directory, 'bad.json'), payload: f.payload, out: join(f.directory, 'bad-out'), manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive}));
});

test('archive validation rejects traversal, missing entries and tampered payloads', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  const packed = await packPlugin({manifestPath: join(f.directory, 'mote-plugin.json'), payload: f.payload, out: f.out, manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive});
  const zip = readFileSync(packed.zipPath);
  const tampered = Buffer.from(zip); tampered[tampered.length - 1] ^= 1;
  assert.notEqual(createHash('sha256').update(tampered).digest('hex'), packed.digest);
  assert.throws(() => validatePluginArchive(zipSync({'../escape.mjs': new Uint8Array([0])}), packed.manifest));
  assert.throws(() => validatePluginArchive(zipSync({'other.mjs': new Uint8Array([0])}), packed.manifest));
});

test('service validation accepts Central surfaces and rejects empty or incompatible contributions', () => {
  assert.deepEqual(releaseCompatibilityFailures(manifest), []);
  for (const surface of ['ingress', 'processing', 'agent', 'page', 'command', 'action', 'panel', 'settings']) {
    assert.deepEqual(releaseCompatibilityFailures({...manifest, contributions: [{...manifest.contributions[0], surface}]}), [], surface);
  }
  assert.deepEqual(releaseCompatibilityFailures({...manifest, contributions: []}).map(failure => failure.code), ['unsupported_runtime']);
  assert.deepEqual(releaseCompatibilityFailures({
    ...manifest, runtime: 'worker', contributions: [], capabilities: ['calendar.manage'], actionCapabilities: ['calendar.manage'],
  }), []);
  assert.deepEqual(releaseCompatibilityFailures({
    ...manifest, runtime: 'worker', contributions: [], capabilities: ['repository', 'retrieval'],
  }).map(failure => failure.code), ['unsupported_runtime']);
  assert.deepEqual(releaseCompatibilityFailures({
    ...manifest, runtime: 'worker', contributions: [], capabilities: [],
  }).map(failure => failure.code), ['unsupported_runtime']);
  assert.deepEqual(releaseCompatibilityFailures({
    ...manifest, runtime: 'service',
    contributions: [{id: 'generated.processing', version: '1', surface: 'processing', runtime: 'service', entry: 'plugin.mjs', capabilities: ['processing.pack']}],
    capabilities: ['processing.pack'],
  }), []);
  assert.deepEqual(releaseCompatibilityFailures({...manifest,runtime:'service',contributions:[{id:'generated.domain',version:'1',surface:'data',runtime:'service',entry:'plugin.mjs'}]}).map(failure=>failure.code),['unsupported_runtime']);
  assert.deepEqual(releaseCompatibilityFailures({...manifest,runtime:'service',contributions:[{id:'generated.page',version:'1',surface:'page',runtime:'host'}]}).map(failure=>failure.code),['unsupported_runtime']);
  assert.deepEqual(releaseCompatibilityFailures({...manifest,runtime:'service',contributions:[{id:'generated.agent',version:'1',surface:'agent',runtime:'native',entry:'plugin.mjs'}]}).map(failure=>failure.code),['unsupported_runtime']);
  assert.deepEqual(releaseCompatibilityFailures({...manifest,runtime:'service',contributions:[{id:'generated.data',version:'1',surface:'data',runtime:'host'}]}).map(failure=>failure.code),['unsupported_runtime']);
  assert.deepEqual(releaseCompatibilityFailures({...manifest,runtime:'service',contributions:[
    {id:'generated.ingress',version:'1',surface:'ingress',runtime:'service',entry:'plugin.mjs',capabilities:['source.connector']},
    {id:'generated.page',version:'1',surface:'page',runtime:'host'},
  ]}).map(failure=>failure.code),['unsupported_runtime']);
});

test('official Qoder service validates and macOS sidecars do not change the packed payload', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  const manifestPath = fileURLToPath(new URL('../../../official-plugins/qoder-cli/mote-plugin.json', import.meta.url));
  writeFileSync(join(f.payload, 'plugin.mjs'), readFileSync(new URL('../../../official-plugins/qoder-cli/plugin.mjs', import.meta.url)));
  mkdirSync(join(f.payload, 'assets'));
  writeFileSync(join(f.payload, 'assets/.visible-to-plugin'), 'declared data');
  const pack = () => packPlugin({manifestPath, payload: f.payload, out: f.out, manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive});
  const clean = await pack();
  writeFileSync(join(f.payload, '._plugin.mjs'), 'metadata');
  writeFileSync(join(f.payload, 'assets/.DS_Store'), 'metadata');
  const packed = await pack();
  assert.equal(packed.digest, clean.digest);
  assert.deepEqual(packed.entries, ['assets/.visible-to-plugin', 'extra.json', 'main.mjs', 'plugin.mjs']);
  const result = await validatePackage({manifestPath: packed.manifestPath, zipPath: packed.zipPath, releaseContract: {pluginManifestSchema, validatePluginArchive}});
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test('a packed release is accepted by the real GitHubPluginReleases resolve/install/verify consumer', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  const packed = await packPlugin({manifestPath: join(f.directory, 'mote-plugin.json'), payload: f.payload, out: f.out, manifestSchema: pluginManifestSchema, validateArchive: validatePluginArchive});
  const zip = readFileSync(packed.zipPath), manifestBytes = readFileSync(packed.manifestPath);
  const base = 'https://github.com/generated/pack/releases/download/v1/';
  const commit = 'a'.repeat(40);
  const releases = new GitHubPluginReleases(join(f.directory, 'packages'), async url => {
    if (url === 'https://api.github.com/repos/generated/pack/releases/tags/v1') return {bytes: new TextEncoder().encode(JSON.stringify({tag_name: 'v1', draft: false, assets: [{name: 'mote-plugin.json', browser_download_url: base + 'mote-plugin.json'}, {name: 'plugin.zip', browser_download_url: base + 'plugin.zip'}]}))};
    if (url === 'https://api.github.com/repos/generated/pack/commits/v1') return {bytes: new TextEncoder().encode(JSON.stringify({sha: commit}))};
    if (url === base + 'mote-plugin.json') return {bytes: manifestBytes};
    if (url === base + 'plugin.zip') return {bytes: zip};
    throw Error('Unexpected generated release URL');
  });
  const release = await releases.resolve({repository: 'generated/pack', tag: 'v1'});
  assert.equal(release.preview.source.digest, packed.digest);
  const installed = await releases.install(release);
  releases.verifyInstalled(installed, packed.digest, release.manifest);
  assert.equal(readFileSync(join(installed, 'main.mjs'), 'utf8').includes('generated-ingress'), true);
  const verify = () => releases.verifyInstalled(installed, packed.digest, release.manifest, true);
  mkdirSync(join(installed, 'nested'));
  writeFileSync(join(installed, 'nested/.DS_Store'), 'metadata');
  writeFileSync(join(installed, '._main.mjs'), 'metadata');
  assert.doesNotThrow(verify);
  assert.equal(await releases.install(release), installed);
  writeFileSync(join(installed, 'nested/.extra.mjs'), 'unexpected');
  assert.throws(verify, {statusCode: 409});
  rmSync(join(installed, 'nested/.extra.mjs'));
  symlinkSync(join(installed, 'main.mjs'), join(installed, '._link'));
  assert.throws(verify, {statusCode: 409});
  rmSync(join(installed, '._link'));
  writeFileSync(join(installed, 'main.mjs'), 'changed');
  assert.throws(verify, {statusCode: 409});
});

test('a sidecar name explicitly present in the installed archive retains its digest check', t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  const entry = '._declared';
  const bytes = new TextEncoder().encode('declared payload');
  const archive = zipSync({[entry]: bytes});
  const digest = createHash('sha256').update(archive).digest('hex');
  const declared = {...manifest, entry, contributions: [{...manifest.contributions[0], entry}], archive: {...manifest.archive, sha256: digest}};
  mkdirSync(f.out);
  writeFileSync(join(f.out, 'mote-install-lock.json'), JSON.stringify({digest}));
  writeFileSync(join(f.out, 'mote-source.zip'), archive);
  writeFileSync(join(f.out, entry), bytes);
  const releases = new GitHubPluginReleases(f.directory);
  const verify = () => releases.verifyInstalled(f.out, digest, declared, true);
  assert.doesNotThrow(verify);
  writeFileSync(join(f.out, entry), 'changed');
  assert.throws(verify, {statusCode: 409});
});

test('GitHubPluginReleases rejects removed service and worker memory runtimes during resolve and PluginCenter blocks upgraded persisted instances on restart', async t => {
  const f = fixture();
  t.after(() => rmSync(f.directory, {recursive: true, force: true}));
  const zip = zipSync({'plugin.mjs': new TextEncoder().encode('export default {};'), 'page.html': new TextEncoder().encode('<p>generated</p>')});
  const digest = createHash('sha256').update(zip).digest('hex');
  const commit = 'b'.repeat(40);
  const base = 'https://github.com/generated/retired/releases/download/v1/';
  const retiredManifests: PluginManifest[] = [
    {...manifest, id: 'generated.domain', runtime: 'service', entry: 'plugin.mjs', archive: {asset: 'plugin.zip', sha256: digest}, capabilities: ['domain.read'], contributions: [{id: 'generated.domain', version: '1', surface: 'data', runtime: 'service', entry: 'plugin.mjs', capabilities: ['domain.read']}]},
    {...manifest, id: 'generated.page', runtime: 'service', entry: 'plugin.mjs', archive: {asset: 'plugin.zip', sha256: digest}, capabilities: ['page.view'], contributions: [{id: 'generated.page', version: '1', surface: 'page', runtime: 'host', entry: 'page.html', capabilities: ['page.view']}]},
    {...manifest, id: 'generated.native', runtime: 'service', entry: 'plugin.mjs', archive: {asset: 'plugin.zip', sha256: digest}, capabilities: ['agent.native'], contributions: [{id: 'generated.native', version: '1', surface: 'agent', runtime: 'native', entry: 'plugin.mjs', capabilities: ['agent.native']}]},
    {...manifest, id: 'generated.mixed', runtime: 'service', entry: 'plugin.mjs', archive: {asset: 'plugin.zip', sha256: digest}, capabilities: ['source.connector', 'page.view'], contributions: [
      {id: 'generated.ingress', version: '1', surface: 'ingress', runtime: 'service', entry: 'plugin.mjs', capabilities: ['source.connector']},
      {id: 'generated.page', version: '1', surface: 'page', runtime: 'host', entry: 'page.html', capabilities: ['page.view']},
    ]},
    {...manifest, id: 'generated.memory-worker', runtime: 'worker', entry: 'plugin.mjs', archive: {asset: 'plugin.zip', sha256: digest}, capabilities: ['repository', 'retrieval'], contributions: []},
  ];
  for (const candidate of retiredManifests) {
    const releases = new GitHubPluginReleases(join(f.directory, 'packages'), async url => {
      if (url === 'https://api.github.com/repos/generated/retired/releases/tags/v1') return {bytes: new TextEncoder().encode(JSON.stringify({tag_name: 'v1', draft: false, assets: [{name: 'mote-plugin.json', browser_download_url: base + 'mote-plugin.json'}, {name: 'plugin.zip', browser_download_url: base + 'plugin.zip'}]}))};
      if (url === 'https://api.github.com/repos/generated/retired/commits/v1') return {bytes: new TextEncoder().encode(JSON.stringify({sha: commit}))};
      if (url === base + 'mote-plugin.json') return {bytes: new TextEncoder().encode(JSON.stringify(candidate))};
      if (url === base + 'plugin.zip') return {bytes: zip};
      throw Error('Unexpected generated release URL');
    });
    await assert.rejects(() => releases.resolve({repository: 'generated/retired', tag: 'v1'}), /runtime that this host does not provide/);
  }

  // Simulate an upgraded vault containing persisted enabled domain-only, mixed, and external memory worker instances.
  const {EvidenceStore} = await import('../src/evidence-store.js');
  const {ExecutionEngine} = await import('../src/execution-engine.js');
  const {PluginCenter} = await import('../src/plugin-center.js');
  const {createVaultPluginControlStore} = await import('../src/plugin-control-storage.js');
  const vaultDir = join(f.directory, 'vault');
  const store = await openTestStore(vaultDir);
  const executor = new ExecutionEngine(store);
  const control = createVaultPluginControlStore(store, () => {});
  const releases = new GitHubPluginReleases(join(vaultDir, 'plugins'));
  const center = new PluginCenter(store, executor, releases, control);
  t.after(async () => { await center.close(); await executor.close(); await store.close(); });

  for (const [idx, candidate] of [retiredManifests[0]!, retiredManifests[3]!, retiredManifests[4]!].entries()) {
    const pkgId = `${candidate.id}@${digest}`;
    const instId = `inst-${idx}`;
    const source = {repository: 'generated/retired', tag: 'v1', commit, digest};
    await control.saveBuild({
      id: pkgId, packageId: pkgId, version: candidate.version, installationId: `install-${idx}`, revision: 1, desired: null, retired: false, observed: 'stopped', blockers: [], operationId: `op-pkg-${idx}`, kind: 'package',
      package: {installationId: `install-${idx}`, previewId: `prev-${idx}`, manifest: candidate, view: {id: pkgId, name: candidate.name, version: candidate.version, source, runtime: candidate.runtime, state: 'installed', desired: false, observed: 'installed', issues: [], instanceIds: [instId], allowedActions: []}},
    });
    const selection = {packageId: pkgId, version: candidate.version, configurationRevision: 1};
    await control.saveBuild({
      id: instId, packageId: pkgId, version: candidate.version, installationId: `install-${idx}`, revision: 1, desired: selection, retired: false, observed: 'active', activeSelection: selection, blockers: [], operationId: `op-inst-${idx}`, kind: 'instance',
      instance: {view: {id: instId, packageId: pkgId, name: candidate.name, scope: 'default', revision: 1, configurationSchema: [], configuration: {}, secretStatus: {}, capabilities: candidate.capabilities.map(id => ({id, state: 'verified' as const})), desired: true, observed: 'ready', issues: [], allowedActions: ['disable']}},
    });
  }

  await center.startBuilds();
  const domainView = await center.instanceView('inst-0');
  assert.equal(domainView.observed, 'blocked');
  assert.equal(domainView.desired, false);
  assert.equal(domainView.capabilities[0]?.state, 'unsupported');
  assert.ok(domainView.issues.includes('unsupported_contribution:generated.domain'));

  const mixedView = await center.instanceView('inst-1');
  assert.equal(mixedView.observed, 'blocked');
  assert.equal(mixedView.desired, false);
  assert.equal(mixedView.capabilities.find(c => c.id === 'page.view')?.state, 'unsupported');
  assert.ok(mixedView.issues.includes('unsupported_contribution:generated.page'));

  const workerView = await center.instanceView('inst-2');
  assert.equal(workerView.observed, 'blocked');
  assert.equal(workerView.desired, false);
  assert.ok(workerView.capabilities.every(c => c.state === 'unsupported'));
  assert.ok(workerView.issues.includes('unsupported_runtime'));

  // A subsequent restart must stay idempotent without bumping revision again.
  const rev0 = domainView.revision, rev1 = mixedView.revision, rev2 = workerView.revision;
  await center.close();
  const center2 = new PluginCenter(store, executor, releases, control);
  t.after(() => center2.close());
  await center2.startBuilds();
  assert.equal((await center2.instanceView('inst-0')).revision, rev0);
  assert.equal((await center2.instanceView('inst-1')).revision, rev1);
  assert.equal((await center2.instanceView('inst-2')).revision, rev2);
});
