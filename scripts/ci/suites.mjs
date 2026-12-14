import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { serverFiles, scaleFiles } from './server-tests.mjs';
export { serverFiles, scaleFiles } from './server-tests.mjs';
import { largeMemoryCase, manualCases, manualFiles, automaticSkipPattern, escapePattern } from './partitions.mjs';
export { largeMemoryCase, manualCases, manualFiles, automaticSkipPattern } from './partitions.mjs';
import { specialistScopes } from './manual-selection.mjs';

// These cases remain in their original files with unchanged assertions, scales and timeouts.
// Exact case selection keeps short authorization/cancellation coverage automatic.
export const node = (...args) => ({ command: process.execPath, args });
export const npm = (...args) => ({ command: 'npm', args: ['run', ...args] });
export function listTests(directory, suffix, root = '.') {
  try {
    const files = readdirSync(resolve(root, directory)).filter(name => name.endsWith(suffix)).sort().map(name => `${directory}/${name}`);
    if (!files.length && directory !== 'scripts/ci') throw Error(`No tests found in ${directory}`);
    return files;
  }
  catch (error) { if (directory === 'scripts/ci' && error.code === 'ENOENT') return []; throw error; }
}
const server = (files, ...options) => {
  if (!files.length) throw Error('An empty server partition cannot run as a successful check');
  const timeout = options.find(option => option.startsWith('--test-timeout=')) ?? '--test-timeout=120000';
  // Keep the original case deadlines and scales. Four simultaneous archive
  // fixtures can starve a bounded 30-second coordinator case on CI workers.
  const concurrency = options.find(option => option.startsWith('--test-concurrency=')) ?? '--test-concurrency=2';
  return node('--import', 'tsx', '--test', concurrency, timeout, ...options.filter(option => !/^--test-(timeout|concurrency)=/.test(option)), ...files);
};
const sharedBuild = () => npm('build', '-w', '@mote/shared');
const agentBuild = () => npm('build', '-w', '@mote/agent');
const libs = () => [sharedBuild(), agentBuild()];
// Server runtime adapters consume plugin-host; its project references build plugin-api.
const serverLibs = () => [npm('build', '-w', '@mote/plugin-host'), ...libs()];
// These exercise real recovery and HTTP deadlines. Give them exclusive use
// of the verification runner so unrelated fixtures cannot use their CPU budget.
const centralTimingFiles = [
  'apps/server/test/assistant-suggestion-context.test.ts', 'apps/server/test/assistant-task-journey.test.ts',
  'apps/server/test/memory-processing-health.test.ts', 'apps/server/test/plugin-official-feishu-sync.test.ts',
  'apps/server/test/plugin-official-notion-connector.test.ts',
];
const centralServerShard = (root, shard) => [server(serverFiles(shard, root).filter(file => !centralTimingFiles.includes(file)), '--test-skip-pattern', automaticSkipPattern)];
const centralChecks = {
  'central-workspaces': () => [npm('test', '-w', '@mote/shared', '-w', '@mote/agent', '-w', '@mote/web')],
  'central-server-1': root => centralServerShard(root, 1),
  'central-server-2': root => centralServerShard(root, 2),
  'central-server-3': root => centralServerShard(root, 3),
  'central-server-4': root => centralServerShard(root, 4),
  'central-server-timing': () => [server(centralTimingFiles, '--test-concurrency=1', '--test-skip-pattern', automaticSkipPattern)],
  'central-release-tools': root => [
    node('--test', ...listTests('scripts/release', '.test.mjs', root), ...listTests('scripts/ci', '.test.mjs', root)),
    node('scripts/test-central-runner.mjs'),
  ],
};
export function taskPlan(task, root = '.', selectedServer = ['all']) {
  if (task === 'central-units') return Object.values(centralChecks).flatMap(checks => checks(root));
  if (Object.hasOwn(centralChecks, task)) return centralChecks[task](root);
  if (task === 'integration-units') return [
    npm('test', '-w', '@mote/shared', '-w', '@mote/agent', '-w', '@mote/desktop', '-w', '@mote/web'),
    ...[1, 2, 3, 4].map(shard => server(serverFiles(shard, root), '--test-skip-pattern', automaticSkipPattern)),
    node('--test', ...listTests('scripts/release', '.test.mjs', root), ...listTests('scripts/ci', '.test.mjs', root), 'scripts/media-workers.test.mjs', 'scripts/security-tests.mjs', 'ops/reset-mvp-vault.test.mjs'),
    node('--import', 'tsx', '--test', 'scripts/client.test.ts'), node('scripts/test-central-runner.mjs'),
  ];
  if (task === 'tooling') return [node('--test', ...listTests('scripts/ci', '.test.mjs', root), ...listTests('scripts/release', '.test.mjs', root))];
  if (task === 'i18n') return [sharedBuild(), npm('check:i18n'), node('--test', 'packages/shared/test/i18n.test.mjs')];
  if (task === 'shared') return [sharedBuild(), npm('test', '-w', '@mote/shared')];
  if (task === 'web') return [npm('build', '-w', '@mote/plugin-host'), ...libs(), npm('build', '-w', '@mote/web'), npm('test', '-w', '@mote/web')];
  if (task === 'web-contract') return [sharedBuild(), node('--import', 'tsx', '--test', 'apps/web/test/api.test.ts')];
  if (task === 'agent' || task === 'agent-contract') return [...libs(), node('--test', ...(task === 'agent' ? listTests('packages/agent/test', '.test.mjs', root) : ['packages/agent/test/task-context.test.mjs', 'packages/agent/test/tool-contributions.test.mjs']))];
  if (task === 'server-build') return [...serverLibs(), node('--test', 'packages/plugin-host/test/lifecycle.test.mjs'), npm('build', '-w', '@mote/server')];
  if (/^server-[1-4]$/.test(task)) return [...serverLibs(), server(serverFiles(Number(task.at(-1)), root, selectedServer), '--test-skip-pattern', automaticSkipPattern)];
  if (task === 'server-contract') return [...serverLibs(), npm('build', '-w', '@mote/server'), server(['apps/server/test/connections.test.ts', 'apps/server/test/runtime-listener.test.ts']), node('scripts/test-central-runner.mjs')];
  if (task === 'desktop' || task === 'desktop-contract') {
    const plan = [npm('build', '-w', '@mote/plugin-host'), ...libs()];
    if (task === 'desktop') plan.push(npm('typecheck', '-w', '@mote/desktop'), npm('build', '-w', '@mote/desktop'), npm('test', '-w', '@mote/desktop'));
    else plan.push(npm('test', '-w', '@mote/desktop', '--', 'test/connection-binding.test.ts', 'test/coding-transport-compatibility.test.ts', 'test/central-navigation.test.ts'));
    return plan;
  }
  throw Error(`Unknown check task: ${task}`);
}

// A local entrypoint and a manual workflow share this inventory. No live models/devices.
export const manualScopes = specialistScopes;
export function manualPlan(suite, scope = 'all', root = '.') {
  if (!manualScopes[suite] || (scope !== 'all' && !manualScopes[suite].includes(scope))) throw Error(`Invalid manual suite/scope: ${suite}/${scope}`);
  const selected = scope === 'all' ? manualScopes[suite] : [scope], plan = [];
  for (const name of selected) {
    for (const item of [...manualCases, ...manualFiles].filter(item => item.suite === suite && item.scope === name)) {
      plan.push(server([item.file], `--test-timeout=${item.fileTimeout}`, ...(item.name ? ['--test-name-pattern', `^${escapePattern(item.name)}$`] : [])));
    }
    if (suite === 'recovery') {
      if (name === 'process') plan.push(node('scripts/test-central-process-lifecycle.mjs'));
      if (name === 'arrivals') plan.push(node('--import', 'tsx', '--test', 'scripts/material-load-arrivals.test.cjs', 'scripts/material-load-recovery.test.cjs'));
    }
    if (suite === 'benchmark' && name !== 'guards') plan.push(node('--import', 'tsx', `scripts/benchmark-${{ sync: 'sync-scale', harness: 'harness-startup' }[name] ?? name}.ts`));
  }
  return plan;
}

export function testNames(file, root = '.') {
  const text = readFileSync(resolve(root, file), 'utf8');
  const tests = [];
  for (const match of text.matchAll(/(^|\n)([ \t]*)(?:test|it|describe|suite)(?:\.(only|skip|todo))?\s*\(\s*(['"`])((?:\\.|(?!\4).)*)\4/g)) {
    const [, , indent, modifier, quote, raw] = match;
    const isSuite = /(?:describe|suite)\b/.test(match[0]);
    const name = quote === '`' && raw.includes('${') ? null : raw.replace(/\\(.)/g, '$1');
    tests.push({ kind: isSuite ? 'suite' : 'test', ...(modifier ? { modifier } : {}), name, topLevel: indent.length === 0 });
  }
  return tests;
}
export function verifyManualOnly(file, declared, root = '.') {
  if (testNames(file, root).some(test => test.kind !== 'test' || test.modifier || !test.name || !declared.includes(test.name))) throw Error(`Manual-only file has unclassified or modified registrations: ${file}`);
}
export function memoryCaseNames(root = '.') {
  const names = testNames('apps/server/test/memory-read-batch.test.ts', root);
  if (names.some(test => test.kind !== 'test' || test.modifier || test.name === null || !test.topLevel) || names.filter(test => test.name === largeMemoryCase).length !== 1) throw Error('Memory case partition requires reviewed, literal top-level test names');
  return names.map(test => test.name);
}
export function verifyInventory(root = '.') {
  const shards = [1, 2, 3, 4].flatMap(shard => serverFiles(shard, root));
  const actual = listTests('apps/server/test', '.test.ts', root);
  if (new Set(shards).size !== shards.length || JSON.stringify([...shards, ...scaleFiles].sort()) !== JSON.stringify(actual)) throw Error('Server shards omit or duplicate test files');
  const memoryNames = memoryCaseNames(root);
  if (new Set(manualCases.map(item => `${item.file}:${item.name}`)).size !== manualCases.length) throw Error('Duplicate manual case');
  const declarations = actual.flatMap(file => testNames(file, root).map(test => ({ ...test, file })));
  for (const item of manualCases) {
    if (!manualScopes[item.suite]?.includes(item.scope)) throw Error(`Unknown manual scope: ${item.suite}/${item.scope}`);
    if (declarations.filter(test => test.name === item.name).length !== 1) throw Error(`Manual test name must be globally unique: ${item.name}`);
    const matches = testNames(item.file, root).filter(test => test.name === item.name);
    if (matches.length !== 1 || matches[0].kind !== 'test' || matches[0].modifier || !matches[0].topLevel) throw Error(`Manual case must remain unique, literal and top-level: ${item.file}: ${item.name}`);
  }
  for (const file of scaleFiles.filter(file => !manualFiles.some(item => item.file === file))) {
    const declared = manualCases.filter(item => item.file === file).map(item => item.name);
    verifyManualOnly(file, declared, root);
  }
  for (const suite of Object.keys(manualScopes)) for (const step of manualPlan(suite, 'all', root)) {
    for (const file of step.args.filter(arg => /\.(?:ts|cjs)$/.test(arg))) readFileSync(resolve(root, file));
  }
  return { serverFiles: actual.length, automaticFiles: shards.length, manualOnlyFiles: scaleFiles.length, partitionedManualCases: manualCases.length, automaticMemoryCases: memoryNames.length - 1, manualMemoryCases: 1 };
}
