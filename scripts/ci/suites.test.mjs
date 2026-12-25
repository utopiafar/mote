import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scopes, automaticTasks, selectScopes } from './select.mjs';
import { taskPlan, manualPlan, serverFiles, listTests, scaleFiles, largeMemoryCase, manualScopes, verifyInventory, automaticSkipPattern, manualCases } from './suites.mjs';
import { verifyGate } from './gate.mjs';

test('actual Central consumers build shared and agent libraries first', () => {
  for (const task of ['web', 'desktop', 'desktop-contract', 'server-build', 'server-contract', 'server-1', 'server-2', 'server-3', 'server-4']) {
    assert.deepEqual(taskPlan(task).slice(0, 2).map(step => step.args.at(-1)), ['@mote/shared', '@mote/agent']);
  }
});

test('tooling-only checks do not require app builds', () => {
  assert.ok(!taskPlan('tooling').some(step => step.command === 'npm'), 'tooling-only checks must not require app builds');
});

test('both Web test commands isolate PostgreSQL before loading tsx', async () => {
  const { spawnSync } = await import('node:child_process');
  const {scripts} = JSON.parse(readFileSync('apps/web/package.json', 'utf8'));
  const preload = ['--import', '../server/scripts/test-environment.mjs'];
  for (const name of ['test', 'test:file']) {
    assert.deepEqual(scripts[name].split(' ').slice(0, 6), ['node', ...preload, '--import', 'tsx', '--test'], name);
  }
  // Run only the preload. This check needs neither app dependencies nor a database.
  const probe = spawnSync(process.execPath, [...preload, '--eval',
    'if (process.env.MOTE_DATABASE_URL || process.env.PGHOSTADDR) process.exitCode = 1',
  ], { cwd: 'apps/web', env: { MOTE_DATABASE_URL: 'postgresql:///%00?host=%2Fdev%2Fnull', PGHOSTADDR: 'invalid' } });
  assert.equal(probe.status, 0);
});

test('direct Server and Web test plans isolate PostgreSQL before loading tsx', () => {
  const plans = ['central-units', 'integration-units', 'server-1', 'server-2', 'server-3', 'server-4', 'server-contract', 'web-contract'].flatMap(task => taskPlan(task));
  plans.push(...Object.keys(manualScopes).flatMap(suite => manualPlan(suite)));
  for (const {args} of plans) {
    const file = args.find(arg => /^apps\/(server|web)\/test\//.test(arg));
    if (file) assert.deepEqual(args.slice(0, 5), ['--import', './apps/server/scripts/test-environment.mjs', '--import', 'tsx', '--test'], file);
  }
});

test('the parallel Central release runs the whole Central plan and each automatic Server file once', () => {
  const stages = ['central-workspaces', 'central-server-1', 'central-server-2', 'central-server-3', 'central-server-4', 'central-server-timing', 'central-release-tools'];
  assert.deepEqual(stages.flatMap(stage => taskPlan(stage)), taskPlan('central-units'));
  const serverStages = stages.filter(stage => stage.startsWith('central-server-'));
  const files = serverStages.flatMap(stage => taskPlan(stage)[0].args.filter(arg => arg.startsWith('apps/server/test/')));
  assert.deepEqual(files.sort(), [1, 2, 3, 4].flatMap(shard => serverFiles(shard)).sort());
  const timing = taskPlan('central-server-timing')[0].args;
  assert.ok(timing.includes('--test-concurrency=1'));
  assert.ok(timing.includes('--test-timeout=120000'));
  assert.deepEqual(timing.filter(arg => arg.endsWith('.test.ts')), [
    'apps/server/test/assistant-suggestion-context.test.ts', 'apps/server/test/assistant-task-journey.test.ts',
    'apps/server/test/memory-processing-health.test.ts', 'apps/server/test/plugin-official-feishu-sync.test.ts',
    'apps/server/test/plugin-official-notion-connector.test.ts',
  ]);
});



test('Server shards plus explicit scale cases cover the original glob once, with all short Memory guards automatic', () => {
  const inventory = verifyInventory();
  assert.equal(inventory.serverFiles, listTests('apps/server/test', '.test.ts').length);
  const automatic = [1, 2, 3, 4].flatMap(shard => serverFiles(shard));
  assert.deepEqual([...automatic, ...scaleFiles].sort(), listTests('apps/server/test', '.test.ts'));
  assert.equal(automatic.filter(path => path.endsWith('memory-read-batch.test.ts')).length, 1);
  assert.ok(automatic.includes('apps/server/test/read-model-performance.test.ts'), 'bounded correctness stays automatic despite the historical filename');
  assert.ok(automatic.includes('apps/server/test/execution-recovery-window.test.ts'), 'short restart/retry coverage stays automatic');
  for (const shard of [1, 2, 3, 4]) {
    const check = taskPlan(`server-${shard}`).at(-1);
    assert.ok(check.args.includes('--test-concurrency=2'), 'bounded archive deadlines retain a two-file resource budget without dropping coverage');
    assert.ok(check.args.includes('--test-timeout=120000'));
    assert.equal(check.args[check.args.indexOf('--test-skip-pattern') + 1], automaticSkipPattern);
  }
  const memory = manualPlan('scale', 'memory').find(step => step.args.at(-1) === 'apps/server/test/memory-read-batch.test.ts');
  assert.equal(memory.args[memory.args.indexOf('--test-name-pattern') + 1], `^${largeMemoryCase}$`);
  const original = readFileSync('apps/server/test/memory-read-batch.test.ts', 'utf8');
  assert.ok(original.includes('{timeout:240000}'));
  assert.ok(original.includes('length:4097'));
});
test('every automatic plan excludes the long file and large case, while manual scopes retain the union', () => {
  for (const event of ['pull_request', 'push', 'local']) for (const task of automaticTasks({ scopes }, event).tasks) {
    const checks = taskPlan(task);
    assert.ok(!JSON.stringify(checks).includes('query-large-lineage-http.test.ts'));
    assert.ok(!checks.some(step => step.args.some(arg => /benchmark-|test-heldout-memory-|test:e2e|test:media-e2e|check:local|check:central/.test(arg))));
  }
  for (const [suite, names] of Object.entries(manualScopes)) assert.deepEqual(names.flatMap(name => manualPlan(suite, name)), manualPlan(suite));
  assert.throws(() => manualPlan('scale', 'typo')); assert.throws(() => taskPlan('typo')); assert.throws(() => serverFiles(0));
});
test('required gate rejects selection failure, failed/cancelled jobs and an unexpected skip', () => {
  const needs = { affected: { result: 'success', outputs: { node: 'true', android: 'false', android_contract: 'false' } }, regressions: { result: 'success' }, android: { result: 'skipped' } };
  verifyGate(needs);
  for (const result of ['failure', 'cancelled', 'skipped', undefined]) assert.throws(() => verifyGate({ ...needs, regressions: { result } }));
  for (const result of ['failure', 'cancelled', 'skipped']) assert.throws(() => verifyGate({ ...needs, affected: { ...needs.affected, result } }));
  assert.throws(() => verifyGate({ ...needs, affected: { result: 'success', outputs: {} } }));
  verifyGate({ ...needs, affected: { result: 'success', outputs: { node: 'false', android: 'false', android_contract: 'false' } }, regressions: { result: 'skipped' } });
  assert.throws(() => verifyGate({ ...needs, android: { result: 'success' } }));
  const contract = { ...needs, affected: { result: 'success', outputs: { node: 'true', android: 'false', android_contract: 'true' } }, android: { result: 'success' } };
  verifyGate(contract);
  for (const result of ['failure', 'cancelled', 'skipped', undefined]) assert.throws(() => verifyGate({ ...contract, android: { result } }));
  for (const value of [undefined, '', 'typo']) assert.throws(() => verifyGate({ ...contract, affected: { ...contract.affected, outputs: { ...contract.affected.outputs, android_contract: value } } }));
  verifyGate({ ...contract, affected: { result: 'success', outputs: { node: 'true', android: 'true', android_contract: 'false' } } });
});

test('real Node name filters partition actual Memory names, nested descriptions and dynamic test names without omission or duplication', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { memoryCaseNames } = await import('./suites.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'mote-ci-case-partition-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = join(directory, 'names.test.mjs');
  const names = memoryCaseNames();
  writeFileSync(fixture, `import {test,describe} from 'node:test';\nimport {appendFileSync} from 'node:fs';\nconst hit=name=>appendFileSync(process.env.MOTE_GENERATED_MARKER,JSON.stringify(name)+'\\n');\n${names.map(name => `test(${JSON.stringify(name)},()=>hit(${JSON.stringify(name)}));`).join('\n')}\ndescribe('nested suite',()=>test('bounded nested guard',()=>hit('nested full name')));\nfor(const suffix of ['one','two'])test('dynamic '+suffix,()=>hit('dynamic '+suffix));\n`);
  const hits = [];
  for (const mode of ['automatic', 'manual']) {
    const marker = join(directory, mode);
    const args = ['--test', mode === 'automatic' ? '--test-skip-pattern' : '--test-name-pattern', `^${largeMemoryCase}$`, fixture];
    const env = { ...process.env, MOTE_GENERATED_MARKER: marker }; delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const ran = readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    if (mode === 'manual') assert.deepEqual(ran, [largeMemoryCase]);
    else assert.deepEqual(ran.sort(), [...names.filter(name => name !== largeMemoryCase), 'nested full name', 'dynamic one', 'dynamic two'].sort());
    hits.push(...ran);
  }
  assert.deepEqual(hits.sort(), [...names, 'nested full name', 'dynamic one', 'dynamic two'].sort());
  assert.equal(new Set(hits).size, hits.length);
});

test('nested/dynamic Memory definitions fail inventory validation instead of silently dropping a scale case', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { memoryCaseNames } = await import('./suites.mjs');
  // Use this repository's dependency loader while replacing only the source inventory.
  const root = mkdtempSync(join(process.cwd(), '.mote-case-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'apps/server/test'), { recursive: true });
  for (const source of [`describe('nested',()=>test('${largeMemoryCase}',()=>{}));`, `const dynamic='${largeMemoryCase}'; test(dynamic,()=>{});`]) {
    writeFileSync(join(root, 'apps/server/test/memory-read-batch.test.ts'), source);
    assert.throws(() => memoryCaseNames(root), /literal top-level|changed/);
  }
});

test('all mixed-file heavy cases partition through the actual automatic regex and manual commands exactly once', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process'); const { testNames } = await import('./suites.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'mote-ci-all-partitions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = join(directory, 'partition.test.mjs');
  const declarations = [...new Set(manualCases.map(item => item.file))].flatMap(file => testNames(file).filter(test => test.name).map(test => ({ file, name: test.name })));
  const keys = declarations.map(item => `${item.file}:${item.name}`);
  writeFileSync(fixture, `import {test} from 'node:test';import {appendFileSync} from 'node:fs';\n${declarations.map((item, index) => `test(${JSON.stringify(item.name)},()=>appendFileSync(process.env.MOTE_GENERATED_MARKER,${JSON.stringify(JSON.stringify(keys[index])+'\n')}));`).join('\n')}`);
  const partitions = [{ pattern: automaticSkipPattern, flag: '--test-skip-pattern' }, ...manualCases.map(item => ({ pattern: manualPlan(item.suite, item.scope).find(step => step.args.at(-1) === item.file).args.at(-2), flag: '--test-name-pattern' }))];
  const combined = [];
  for (const [index, partition] of partitions.entries()) {
    const marker = join(directory, `hits-${index}`), env = { ...process.env, MOTE_GENERATED_MARKER: marker }; delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', partition.flag, partition.pattern, fixture], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const ran = readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    if (index > 0) assert.equal(ran.length, 1);
    combined.push(...ran);
  }
  assert.deepEqual(combined.sort(), keys.sort()); assert.equal(new Set(combined).size, combined.length);
});

test('manual-only inventory rejects newly unclassified it or modified registration forms', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path'); const { verifyManualOnly, testNames } = await import('./suites.mjs');
  const root = mkdtempSync(join(process.cwd(), '.mote-registration-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'test'));
  const file = 'test/registration.test.ts', known = 'Generated declared manual case';
  for (const extra of [`it('new it',()=>{});`, `test.only('new only',()=>{});`]) {
    writeFileSync(join(root, file), `import test,{it} from 'node:test';\ntest('${known}',()=>{});\n${extra}`);
    assert.equal(testNames(file, root).length, 2, extra);
    assert.throws(() => verifyManualOnly(file, [known], root), /unclassified|modified/, extra);
  }
});

test('Web regression preparation builds the Agent runtime needed by real Server fixtures before testing', () => {
  const plan = taskPlan('web');
  const build = workspace => plan.findIndex(step => step.command === 'npm' && step.args[0] === 'run' && step.args[1] === 'build' && step.args.includes(workspace));
  const webTests = plan.findIndex(step => step.command === 'npm' && step.args[1] === 'test' && step.args.includes('@mote/web'));
  assert.ok(build('@mote/shared') >= 0, 'Agent and Web build against Shared outputs');
  assert.ok(build('@mote/agent') >= 0, 'Web fixtures import Server modules which load @mote/agent/dist');
  assert.ok(build('@mote/shared') < build('@mote/agent'));
  assert.ok(build('@mote/agent') < build('@mote/web'));
  assert.ok(build('@mote/web') < webTests);
  assert.ok(!plan.some(step => step.args.includes('test') && (step.args.includes('@mote/agent') || step.args.includes('@mote/server'))));
  assert.deepEqual(taskPlan('web-contract').filter(step => step.command === 'npm').map(step => step.args), [['run', 'build', '-w', '@mote/shared']]);
});

test('Desktop plans build the Agent runtime before the real browser authentication contract', () => {
  for (const task of ['desktop', 'desktop-contract']) {
    const plan = taskPlan(task);
    const build = workspace => plan.findIndex(step => step.command === 'npm' && step.args[1] === 'build' && step.args.includes(workspace));
    const desktopTests = plan.findIndex(step => step.command === 'npm' && step.args[1] === 'test' && step.args.includes('@mote/desktop'));
    assert.ok(build('@mote/shared') >= 0, 'Agent and Desktop consume compiled Shared contracts');
    assert.ok(build('@mote/agent') >= 0, 'Desktop browser authentication fixtures import the real Server and Agent runtime');
    assert.ok(build('@mote/shared') < build('@mote/agent'));
    assert.ok(build('@mote/agent') < desktopTests, `${task} must prepare Agent before its consumer runs`);
    assert.ok(!plan.some(step => step.args.includes('test') && (step.args.includes('@mote/agent') || step.args.includes('@mote/server'))));
  }
  const contracts = taskPlan('desktop-contract').find(step => step.args.includes('@mote/desktop'));
  assert.ok(contracts.args.includes('test/central-navigation.test.ts'), 'The light Desktop contract selection exercises the current browser ticket entry');
  assert.ok(contracts.args.includes('test/connection-binding.test.ts'));
  assert.ok(contracts.args.includes('test/coding-transport-compatibility.test.ts'));
});

test('Server contracts build the runnable Central release before update and rollback process fixtures', () => {
  const plan = taskPlan('server-contract');
  const build = workspace => plan.findIndex(step => step.command === 'npm' && step.args[1] === 'build' && step.args.includes(workspace));
  assert.ok(build('@mote/server') >= 0, 'Clean CI runners need the compiled Server entrypoint and configuration capability markers');
  assert.ok(build('@mote/shared') < build('@mote/agent'));
  assert.ok(build('@mote/agent') < build('@mote/server'));
  for (const consumer of ['scripts/test-central-runner.mjs']) {
    const run = plan.findIndex(step => step.args.includes(consumer));
    assert.ok(run > build('@mote/server'), `${consumer} must run after the selected Server release is built`);
  }
});



