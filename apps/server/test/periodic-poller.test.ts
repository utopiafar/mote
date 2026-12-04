import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {activePeriodicPollerStats, schedulePeriodicTask} from '../src/periodic-poller.js';

test('tasks sharing an interval ride one bucket, isolate failures, prevent overlap and clean up completely', async () => {
  const before = activePeriodicPollerStats().get(20) ?? 0;
  let aRuns = 0, bRuns = 0, overlaps = 0, inFlight = false;
  const stopA = schedulePeriodicTask(20, async () => {
    if (inFlight) overlaps++;
    inFlight = true;
    aRuns++;
    await delay(35);
    inFlight = false;
  });
  const stopB = schedulePeriodicTask(20, () => {
    bRuns++;
    throw new Error('generated task error');
  });
  assert.equal(activePeriodicPollerStats().get(20), before + 2);
  await delay(90);
  stopA();
  stopB();
  stopA();
  const afterA = aRuns, afterB = bRuns;
  assert.ok(afterA >= 1, 'slow task ran');
  assert.ok(afterB >= 2, 'sibling task continued running despite throwing');
  assert.equal(overlaps, 0, 'slow task never overlapped itself');
  assert.equal(activePeriodicPollerStats().get(20) ?? 0, before);
  await delay(50);
  assert.equal(aRuns, afterA);
  assert.equal(bRuns, afterB);
});
