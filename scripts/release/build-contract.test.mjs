import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const readJson = rel => JSON.parse(readFileSync(join(repoRoot, rel), 'utf8'));

function collectMjs(dir, base = dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...collectMjs(full, base));
    else if (entry.name.endsWith('.mjs')) found.push(relative(base, full));
  }
  return found.sort();
}

test('leaf app build and typecheck tsconfigs never diverge on declaration emit', () => {
  const serverBuild = readJson('apps/server/tsconfig.json');
  const serverCheck = readJson('apps/server/tsconfig.check.json');
  assert.equal(serverBuild.compilerOptions?.declaration, false, 'apps/server/tsconfig.json must disable declaration emit so typecheck matches build');
  assert.equal(serverCheck.compilerOptions?.declaration, false);

  const desktopBuild = readJson('apps/desktop/tsconfig.json');
  const desktopCheck = readJson('apps/desktop/tsconfig.check.json');
  assert.notEqual(desktopBuild.compilerOptions?.declaration, true, 'apps/desktop/tsconfig.json must not enable declaration emit');
  assert.equal(desktopCheck.compilerOptions?.declaration, false);
});

test('workspace libraries stay aligned with tsconfig.base.json and pretest build contracts', () => {
  const rootPkg = readJson('package.json');
  const agentTs = readJson('packages/agent/tsconfig.json');
  const agentPkg = readJson('packages/agent/package.json');
  assert.equal(agentTs.extends, '../../tsconfig.base.json');
  assert.equal(agentPkg.devDependencies['@types/node'], rootPkg.devDependencies['@types/node']);
  assert.equal(agentPkg.scripts.build, 'tsc -b --stopBuildOnErrors');

  for (const pkgPath of ['packages/plugin-api/package.json', 'packages/plugin-host/package.json', 'packages/shared/package.json']) {
    const pkg = readJson(pkgPath);
    assert.equal(pkg.scripts.pretest, 'npm run build', `${pkgPath} must build before running tests`);
  }
});

test('@mote/shared exports expose uniform ESM/CJS conditions and matching typesVersions', () => {
  const shared = readJson('packages/shared/package.json');
  const typesVersions = shared.typesVersions?.['*'] ?? {};
  for (const [subpath, target] of Object.entries(shared.exports ?? {})) {
    assert.equal(typeof target, 'object', `${subpath} export must be a condition map`);
    for (const condition of ['types', 'import', 'require', 'default']) {
      assert.equal(typeof target[condition], 'string', `@mote/shared export ${subpath} is missing "${condition}"`);
    }
    if (subpath !== '.') {
      const key = subpath.replace(/^\.\//, '');
      const expectedType = target.types.replace(/^\.\//, '');
      assert.deepEqual(typesVersions[key], [expectedType], `@mote/shared typesVersions["*"]["${key}"] must match exports["${subpath}"].types`);
    }
  }
});

test('server, web, and desktop scripts align build dependencies and incremental contracts', () => {
  const serverPkg = readJson('apps/server/package.json');
  assert.match(serverPkg.scripts.predev, /packages\/plugin-host/, 'server predev must build plugin-host');
  assert.match(serverPkg.scripts.predev, /packages\/agent/, 'server predev must build agent');
  assert.equal(serverPkg.scripts.build, 'tsc -b --stopBuildOnErrors && node scripts/build-assets.mjs');

  const webPkg = readJson('apps/web/package.json');
  assert.ok(webPkg.devDependencies?.['@mote/agent'], '@mote/web tests import @mote/agent');
  assert.ok(webPkg.devDependencies?.['@mote/plugin-host'], '@mote/web tests import @mote/plugin-host');
  assert.match(webPkg.scripts.pretest ?? '', /packages\/plugin-host.*packages\/agent/, '@mote/web pretest must prepare library outputs');

  const desktopPkg = readJson('apps/desktop/package.json');
  assert.doesNotMatch(desktopPkg.scripts.build, /rmSync/, '@mote/desktop build must preserve incremental tsbuildinfo');
  assert.match(desktopPkg.scripts.package, /npm run clean/, '@mote/desktop package must perform a clean build');

  const rootPkg = readJson('package.json');
  assert.match(rootPkg.scripts['check:local'], /build:central/, 'check:local must verify Central build outputs');
});

test('compiled server dist mirrors every src .mjs runtime asset and loads in pure Node', async t => {
  const distDir = join(repoRoot, 'apps/server/dist');
  if (!existsSync(join(distDir, 'deployment-contract.json'))) {
    t.skip('apps/server/dist not built yet in this checkout');
    return;
  }
  for (const rel of collectMjs(join(repoRoot, 'apps/server/src'))) {
    assert.ok(existsSync(join(distDir, rel)), `Missing compiled runtime asset apps/server/dist/${rel}`);
  }
  const mod = await import(pathToFileURL(join(distDir, 'app.js')).href);
  assert.equal(typeof mod.buildApp, 'function');
});
