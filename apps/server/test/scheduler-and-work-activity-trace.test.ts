import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { ExecutionEngine, ExecutionFailure } from '../src/execution-engine.js';
import { ActivityProjection, registerActivity } from '../src/activity.js';
import { CentralScheduler } from '../src/scheduler.js';
import { SourceStore } from '../src/sources.js';

function makeDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'mote-scheduler-trace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('T5-3-01 CentralScheduler registers named tasks, shares interval buckets, isolates errors, and cleans up', async () => {
  const sched = new CentralScheduler();
  let okRuns = 0;
  let errRuns = 0;
  const stopOk = sched.register('test.ok', 30, () => { okRuns++; });
  const stopErr = sched.register('test.err', 30, () => {
    errRuns++;
    throw new Error('boom');
  });
  try {
    assert.equal(sched.list().length, 2);
    assert.equal(sched.bucketStats().get(30), 2, 'same-period tasks share one OS timer bucket');
    await sleep(95);
    assert.ok(okRuns >= 1, 'ok task ran');
    assert.ok(errRuns >= 1, 'error task ran');
    const errInfo = sched.list().find(t => t.name === 'test.err')!;
    assert.equal(errInfo.lastError, 'boom');
    assert.ok(errInfo.errors >= 1);
  } finally {
    stopOk();
    stopErr();
  }
  assert.equal(sched.list().length, 0);
});

test('T5-3-02 ExecutionEngine stores subject_item_id and /api/work-activity traces transcribe -> index -> memory -> followup -> insight with blockedReason & backoff', async t => {
  const dir = makeDir(t);
  const store = await openTestStore(dir);
  const sources = new SourceStore(store);
  const engine = new ExecutionEngine(store);
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  const subjectId = 'item-audio-42';
  let memoryAttempts = 0;
  const noopHandler = (kind: string, failTransient = false) =>
    engine.register({
      kind,
      pool: 'default',
      concurrency: () => 2,
      validate: () => true,
      execute: async () => {
        if (failTransient) {
          memoryAttempts++;
          throw new ExecutionFailure('blocked', 'model_quota_exhausted', 60_000);
        }
        return { ok: true };
      },
      commit: () => {},
      classify: err => (err instanceof ExecutionFailure ? err : new ExecutionFailure('permanent', 'failed')),
    });

  noopHandler('file.transcribe');
  noopHandler('material.index');
  noopHandler('memory.extract', true);
  noopHandler('assistant.followup');
  noopHandler('plugin.insight.auto');

  const s1 = await engine.enqueue('op-1', 'file.transcribe', { captureId: subjectId });
  assert.equal((await engine.get(s1))!.subjectItemId, subjectId);
  const s2 = await engine.enqueue('op-1', 'material.index', { itemId: subjectId });
  const s3 = await engine.enqueue('op-1', 'memory.extract', { subjectItemId: subjectId });
  const s4 = await engine.enqueue('op-1', 'assistant.followup', { itemId: subjectId }, { dependencies: [s3] });
  const backoffAt = Date.now() + 120_000;
  const s5 = await engine.enqueue('op-1', 'plugin.insight.auto', { subjectItemId: subjectId }, { initial: { state: 'waiting', attempts: 1, availableAt: backoffAt } });

  await engine.drain([s1, s2, s3]);
  assert.equal(memoryAttempts, 1);

  const activity = new ActivityProjection(store, engine, sources);
  const app = Fastify();
  registerActivity(app, activity, () => false);
  await app.ready();
  t.after(() => app.close());

  const res = await app.inject(`/api/work-activity/subject/${subjectId}`);
  assert.equal(res.statusCode, 200, res.body);
  const trace = res.json();
  assert.equal(trace.subjectItemId, subjectId);
  assert.equal(trace.overallState, 'blocked');
  assert.equal(trace.blockedReason, 'model_quota_exhausted');
  const byStage = Object.fromEntries(trace.stages.map((s: { stage: string }) => [s.stage, s]));
  assert.equal(byStage.transcribe.state, 'succeeded');
  assert.equal(byStage.index.state, 'succeeded');
  assert.equal(byStage.memory.state, 'blocked');
  assert.equal(byStage.memory.blockedReason, 'model_quota_exhausted');
  assert.ok(byStage.memory.attempts >= 1);
  assert.equal(byStage.followup.state, 'blocked');
  assert.equal(byStage.insight.state, 'waiting');
  assert.equal(byStage.insight.nextRunAt, new Date(backoffAt).toISOString());

  // Query parameter form matches
  const resQ = await app.inject(`/api/work-activity?subjectItemId=${subjectId}`);
  assert.equal(resQ.statusCode, 200);
  assert.deepEqual(resQ.json(), trace);
  assert.ok(s4 && s5);
});
