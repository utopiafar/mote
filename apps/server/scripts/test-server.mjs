import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// Keep the long PostgreSQL workloads and cold latency probes off competing
// test processes. Retain each journey's own parallel clients and deadlines.
const serial = new Set([
  'assistant-task-journey', 'batch-processing', 'image-processing', 'import-media', 'memory-pipeline',
  'memory-processing-health', 'memory-prompt-slimming', 'persona-memory',
  'perf-p2-materialized-daily-journey', 'processing-recovery-health', 'sync-ingress',
].map(name => name + '.test.ts'));
const batches = new Map([[1, []], [4, []]]);
for (const file of readdirSync('test').sort()) {
  if (!file.endsWith('.test.ts')) continue;
  batches.get(serial.has(file) ? 1 : 4).push('test/' + file);
}

for (const [concurrency, files] of batches) {
  if (!files.length) continue;
  const { status, error, signal } = spawnSync(process.execPath, [
    '--import', './scripts/test-environment.mjs', '--import', 'tsx', '--test',
    '--test-concurrency=' + concurrency, '--test-timeout=120000', ...process.argv.slice(2), ...files,
  ], { stdio: 'inherit' });
  if (error) throw error;
  if (signal) throw new Error('Server tests interrupted by ' + signal);
  if (status !== 0) process.exitCode = status;
}
