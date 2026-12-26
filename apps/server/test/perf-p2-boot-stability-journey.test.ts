import {InsightSchedule} from '../src/insight-runs.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ServerDiagnostics } from '../src/diagnostics.js';
import { EvidenceStore } from '../src/evidence-store.js';
import { ExecutionEngine } from '../src/execution-engine.js';
import { InsightAutoAnalyzer } from '../src/plugins/insight-auto-analyzer.js';

test('boot stability: ServerDiagnostics loads 50,000 historical log lines in < 1.5s while preserving priority retention', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mote-boot-diag-50k-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const instanceId = randomUUID();
  const baseMs = Date.parse('2026-12-21T00:00:00.000Z');
  const lines: string[] = [];
  const totalLines = 50_000;
  let errorCount = 0;
  let warnCount = 0;
  for (let seq = 1; seq <= totalLines; seq++) {
    const isError = seq % 500 === 0; // 100 errors
    const isWarn = !isError && seq % 200 === 0; // 200 warns
    if (isError) errorCount++;
    if (isWarn) warnCount++;
    const level = isError ? 'error' : isWarn ? 'warn' : 'info';
    const event = isError ? 'agent.failed' : isWarn ? 'request.event_loop_stall' : 'request.completed';
    const at = new Date(baseMs + seq * 10).toISOString();
    lines.push(JSON.stringify({
      seq,
      at,
      instanceId,
      event,
      level,
      stage: isError ? 'agent' : 'request',
      durationMs: 12,
      statusCode: 200,
    }));
  }
  await writeFile(join(dir, 'central.info.2026-12-21.001.ndjson'), `${lines.join('\n')}\n`, 'utf8');

  const logger = new ServerDiagnostics({
    directory: dir,
    maxEntries: 2000,
    now: () => new Date(baseMs + totalLines * 10 + 1000),
  });
  t.after(async () => { await logger.close(); });

  const startedAt = performance.now();
  await logger.init();
  const elapsedMs = performance.now() - startedAt;

  const snap = logger.snapshot();
  assert.equal(snap.lastSeq, totalLines);
  assert.equal(snap.retainedEvents, 2000);
  assert.ok(elapsedMs < 1500, `Expected 50k-line diagnostics.init() < 1500ms, got ${elapsedMs.toFixed(1)}ms`);

  // Verify priority retention across ALL 2,000 retained entries via paginated events():
  // all 100 errors and all 200 warns must survive ahead of older info lines.
  const retained = [];
  let cursor = 0;
  while (true) {
    const page = logger.events(cursor, 500);
    if (!page.items.length) break;
    retained.push(...page.items);
    if (page.nextSeq <= cursor) break;
    cursor = page.nextSeq;
  }
  assert.equal(retained.length, 2000);
  const retainedErrors = retained.filter(e => e.level === 'error').length;
  const retainedWarns = retained.filter(e => e.level === 'warn').length;
  assert.equal(retainedErrors, errorCount);
  assert.equal(retainedWarns, warnCount);
  // Newest info entry (seq=49999) must be preserved, oldest info (seq=1) evicted.
  assert.ok(retained.some(e => e.seq === totalLines - 1));
  assert.ok(!retained.some(e => e.seq === 1));
  console.log(`BOOT_DIAG_50K_LOAD_MS=${elapsedMs.toFixed(1)}`);
});

test('boot stability: InsightAutoAnalyzer defers notifyEnabled during startup grace window and scans immediately after', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mote-boot-auto-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const store = await openTestStore(dir);
  t.after(async () => await store.close());
  const executor = new ExecutionEngine(store);
  t.after(async () => { await executor.close(); });

  let planCalls = 0;
  const analyzer = new InsightAutoAnalyzer({
    schedule:new InsightSchedule(store,executor),
    isModelConfigured: () => true,
    isBackgroundAuthorized: () => true,
    enabled: true,
    startupDelayMs: 120,
  });
  t.after(() => analyzer.close());

  const reg = analyzer.register({
    pluginId: 'mote.boot-test',
    isActive: () => true,
    getAutoConfig: () => ({ autoAnalyze: true, autoAnalyzeIntervalHours: 24, backfillDays: 1 }),
    resolveTimeZone: async () => 'UTC',
    planDay: async () => {
      planCalls++;
      return { hasEvidence: false, ownerLocked: false, inputHash: 'empty', evidenceIds: [] };
    },
    runAutoDay: async () => {},
  });

  // During initial startup grace window, notifyEnabled() must NOT launch synchronous boot scan.
  reg.notifyEnabled();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(planCalls, 0, 'notifyEnabled() must defer to startupTimer during startup grace window');

  // After startupDelayMs elapses, startupTimer runs scanAll(false) cleanly.
  await new Promise(resolve => setTimeout(resolve, 140));
  assert.equal(planCalls, 1, 'startupTimer should execute initial scan after grace window');

  // Post-startup runtime toggle (startupTimer === null) runs scanPlugin immediately when forced/due.
  await store.db.run('DELETE FROM plugin_insight_auto_runs WHERE plugin_id = $1', ['mote.boot-test']);
  reg.notifyEnabled();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(planCalls, 2, 'post-startup notifyEnabled() should scan immediately');
});
